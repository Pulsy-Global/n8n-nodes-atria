/**
 * Live end-to-end check of the **shipped node**, not of the service in isolation.
 *
 * `trigger-feed-identity.test.mjs` drives `TriggerRegistrationService` against a fake
 * request function. That proves the lifecycle logic, but it cannot see the layer a
 * community node actually fails on: the descriptor's parameter defaults as n8n
 * resolves them, the OData literal after real URL encoding, the server's own
 * validation limits, the webhook route not being served while a workflow is
 * published, and the traffic Atria sends back at it. So this file boots two HTTP
 * servers — one speaking the Atria REST surface (`MaxLength` checks, `$filter`
 * evaluation, the output probe), one playing an n8n instance (webhook routes plus
 * static data) — and runs the real `AtriaTrigger` class through
 * `webhookMethods.checkExists/create/delete` exactly the way `ActiveWebhooks` does.
 *
 * Run with `npm run test:unit` (needs `npm run build` first — the tests import the
 * compiled node from `dist/`).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const axios = require('axios');
const { NodeHelpers } = require('n8n-workflow');
const { AtriaTrigger } = require('../dist/nodes/AtriaTrigger/AtriaTrigger.node.js');
const { legacyFeedDescription, feedDescription } = require('../dist/nodes/Shared/lib/feed-ownership.js');

const trigger = new AtriaTrigger();
const DESCRIPTION = trigger.description;
const API_KEY = 'test-api-key';
const DATA_TYPES = ['BlockWithTransactions', 'BlockWithLogs', 'BlockWithTraces'];

/** The filter from the bug report: native transfers, i.e. `stream.block`. */
const BLOCK_FILTER = 'function main(stream) {\n\tconst transfers = (stream.block?.transactions ?? [])\n\t\t.filter((tx) => tx.to && WHALES.includes(tx.to.toLowerCase()));\n\treturn transfers.length ? { nativeTransfers: transfers } : null;\n}';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const clone = (value) => structuredClone(value ?? {});

// ---------------------------------------------------------------------------
// The Atria Cloud stand-in
// ---------------------------------------------------------------------------

/**
 * A stand-in for the Atria Cloud REST API that enforces what the real service
 * enforces: the API key, `MaxLength(255)` on names and `MaxLength(500)` on
 * descriptions, `$filter` evaluation (including the doubled-quote OData escape), and
 * a webhook probe against the output URL while an output is saved. `rules` lets a
 * test model another deployment: `filter: false` answers every `$filter` with a 400,
 * `auth: 'reject'` answers every request with a 401.
 */
function createAtriaServer(rules = {}) {
	const config = { probeOutputs: true, filter: true, auth: 'check', ...rules };
	const store = { feeds: [], outputs: [] };
	const log = [];
	let seq = 0;
	const stamp = () => new Date(Date.UTC(2026, 10, 5, 9, 0, ++seq)).toISOString();

	const server = http.createServer(async (req, res) => {
		const url = new URL(req.url, 'http://atria.local');
		const path = url.pathname;
		const qs = Object.fromEntries(url.searchParams.entries());
		const body = await readBody(req);
		log.push({ method: req.method, path, qs, body });
		const reply = (status, payload) => {
			res.writeHead(status, { 'content-type': 'application/json' });
			res.end(payload === undefined ? '' : JSON.stringify(payload));
		};
		const invalid = (errors) =>
			reply(400, {
				type: 'https://tools.ietf.org/html/rfc9110#section-15.5.1',
				title: 'One or more validation errors occurred.',
				status: 400,
				errors,
			});

		if (config.auth === 'reject' || (config.auth === 'check' && req.headers['x-api-key'] !== API_KEY)) {
			return reply(401, { title: 'Unauthorized' });
		}

		const match = path.match(/^\/v1\/(feeds|outputs)(?:\/([^/]+))?(?:\/(start|pause))?$/);
		if (!match) return reply(404, { title: 'Resource not found' });
		const [, collection, rawId, action] = match;
		const id = rawId === undefined ? undefined : decodeURIComponent(rawId);
		const rows = collection === 'feeds' ? store.feeds : store.outputs;

		if (req.method === 'GET' && id) {
			const row = rows.find((entry) => entry.id === id);
			return row ? reply(200, shape(row, collection)) : reply(404, { title: 'Not Found' });
		}

		if (req.method === 'GET' && !id) {
			if (qs.$filter !== undefined && !config.filter) {
				return invalid({ $filter: ['Unknown query parameter'] });
			}
			let items = rows;
			if (qs.$filter !== undefined) {
				const test = parseFilter(qs.$filter);
				if (!test) return invalid({ $filter: ['Unsupported or malformed expression'] });
				items = items.filter(test);
			} else if (qs.search !== undefined) {
				items = items.filter((row) =>
					String(row.name).toLowerCase().includes(String(qs.search).toLowerCase()),
				);
			}
			const top = qs.top ?? qs.$top;
			if (top !== undefined) items = items.slice(0, Number(top));
			return reply(200, {
				items: items.map((row) => shape(row, collection)),
				totalCount: items.length,
			});
		}

		if (req.method === 'POST' && action) {
			const row = rows.find((entry) => entry.id === id);
			if (!row) return reply(404, { title: 'Not Found' });
			row.status = action === 'start' ? 'Running' : 'Stopped';
			return reply(200, undefined);
		}

		if (req.method === 'DELETE') {
			const index = rows.findIndex((entry) => entry.id === id);
			if (index === -1) return reply(404, { title: 'Not Found' });
			rows.splice(index, 1);
			return reply(200, undefined);
		}

		if (req.method === 'POST' || req.method === 'PUT') {
			const errors = validate(collection, body);
			if (errors) return invalid(errors);

			// Atria verifies the URL before it stores an output: publishing a workflow
			// whose route does not answer is what forces the node's deferred path.
			if (collection === 'outputs' && config.probeOutputs && body?.config?.url) {
				if (!(await probe(body.config.url))) {
					return invalid({ 'config.url': ['The webhook URL is not reachable.'] });
				}
			}

			if (req.method === 'POST') {
				const id = `01${collection === 'feeds' ? 'FEED' : 'OUT'}-${String(++seq).padStart(4, '0')}`;
				const row = entity(collection, body, id, stamp());
				rows.push(row);
				return reply(201, shape(row, collection));
			}
			const row = rows.find((entry) => entry.id === id);
			if (!row) return reply(404, { title: 'Not Found' });
			const next = entity(collection, body, row.id, row.createdAt);
			// the write DTO carries no runtime state: updating a feed never stops it
			if (body.status === undefined) next.status = row.status;
			Object.assign(row, next);
			return reply(200, shape(row, collection));
		}

		return reply(405, { title: 'Method not allowed' });
	});

	/** The delivery worker posting a feed's results to every attached output. */
	async function deliver(feedId, payload, headers = {}) {
		const feed = store.feeds.find((entry) => entry.id === feedId);
		const targets = store.outputs.filter((output) => feed.outputIds.includes(output.id));
		for (const output of targets) {
			await axios
				.post(output.config.url, payload, {
					headers: { 'content-type': 'application/json', 'x-atria-feed-id': feed.id, ...headers },
					validateStatus: () => true,
				})
				.catch(() => undefined);
		}
		return targets.length;
	}

	/** Resolves once a request matching `predicate` reached this server. */
	async function waitFor(predicate, timeoutMs = 9000) {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (predicate({ store, log })) return true;
			await sleep(25);
		}
		return false;
	}

	const stand = {
		store,
		log,
		rules: config,
		baseUrl: '',
		deliver,
		waitFor,
		feedsNamed: (name) => store.feeds.filter((feed) => sameName(feed.name, name)),
		/** Reads that took the `$search` fallback, i.e. where `$filter` was unusable. */
		fallbackReads: () => log.filter((call) => call.method === 'GET' && call.qs.search !== undefined),
		writes: (method, path) => log.filter((call) => call.method === method && call.path === path),
		start: () =>
			new Promise((resolve) => {
				server.listen(0, '127.0.0.1', () => {
					stand.baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
					resolve(stand.baseUrl);
				});
			}),
		stop: () => new Promise((resolve) => server.close(resolve)),
	};
	return stand;
}

function entity(collection, body, id, createdAt) {
	if (collection === 'feeds') {
		return {
			id,
			createdAt,
			name: body.name,
			description: body.description ?? null,
			version: body.version,
			status: body.status ?? 'Stopped',
			networkId: body.networkId,
			dataType: body.dataType,
			errorHandling: body.errorHandling,
			startBlock: body.startBlock ?? null,
			filterCode: body.filterCode ?? null,
			functionCode: body.functionCode ?? null,
			blockDelay: body.blockDelay ?? 0,
			outputIds: [...(body.outputIds ?? [])],
			tagIds: [...(body.tagIds ?? [])],
		};
	}
	return {
		id,
		createdAt,
		name: body.name,
		description: body.description ?? null,
		type: body.type,
		config: clone(body.config ?? {}),
	};
}

/** What the API hands back: the DTO, with block heights as strings. */
function shape(row, collection) {
	if (collection !== 'feeds') return clone(row);
	return { ...row, startBlock: row.startBlock === null ? null : String(row.startBlock), endBlock: null };
}

const sameName = (left, right) =>
	String(left ?? '').trim().toLowerCase() === String(right ?? '').trim().toLowerCase();

function validate(collection, body) {
	const errors = {};
	const name = String(body?.name ?? '');
	if (!name.trim()) errors.name = ['The Name field is required.'];
	else if (name.length > 255) errors.name = ['The field Name exceeds maximum length of 255.'];
	if (String(body?.description ?? '').length > 500) {
		errors.description = ['The field Description exceeds maximum length of 500.'];
	}
	if (collection === 'feeds') {
		if (!body?.networkId) errors.networkId = ['The NetworkId field is required.'];
		if (!DATA_TYPES.includes(body?.dataType)) {
			errors.dataType = [`Unknown data type "${body?.dataType}".`];
		}
	} else if (body?.type !== 'Webhook' && body?.type !== 'Console') {
		errors.type = [`Unknown output type "${body?.type}".`];
	}
	return Object.keys(errors).length ? errors : undefined;
}

/**
 * The OData subset the node sends. A literal escapes an embedded `'` by doubling it,
 * so a well-formed filter must survive `unescape → escape` unchanged — a filter that
 * does not is a syntax error, which the real parser rejects with a 400. Getting the
 * escaping wrong therefore cannot silently match nothing: the node falls back to
 * `$search`, and the tests assert that this never happens.
 */
function parseFilter(filter) {
	let match = filter.match(/^tolower\(name\) eq tolower\('(.*)'\)$/s);
	if (match) {
		const name = unescapeLiteral(match[1]);
		return name === undefined ? undefined : (row) => sameName(row.name, name);
	}
	match = filter.match(/^name eq '(.*)'$/s);
	if (match) {
		const name = unescapeLiteral(match[1]);
		return name === undefined ? undefined : (row) => String(row.name) === name;
	}
	match = filter.match(/^outputIds\/any\(\w+:\w* eq '(.*)'\)$/s);
	if (match) {
		const id = unescapeLiteral(match[1]);
		return id === undefined ? undefined : (row) => (row.outputIds ?? []).includes(id);
	}
	return undefined;
}

const unescapeLiteral = (raw) => {
	const value = raw.replace(/''/g, "'");
	return value.replace(/'/g, "''") === raw ? value : undefined;
};

/** Atria's probe: a POST the URL must answer for an output to be saved. */
async function probe(url) {
	try {
		const response = await axios.post(
			url,
			{ probe: true },
			{ headers: { 'content-type': 'application/json', 'x-atria-probe': '1' }, validateStatus: () => true },
		);
		return response.status >= 200 && response.status < 300;
	} catch {
		return false;
	}
}

function readBody(req) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		req.on('data', (chunk) => chunks.push(chunk));
		req.on('end', () => {
			const raw = Buffer.concat(chunks).toString('utf8');
			if (!raw) return resolve(undefined);
			try {
				resolve(JSON.parse(raw));
			} catch {
				reject(new Error(`invalid JSON body: ${raw.slice(0, 120)}`));
			}
		});
		req.on('error', reject);
	});
}

// ---------------------------------------------------------------------------
// The n8n instance stand-in
// ---------------------------------------------------------------------------

/**
 * Plays n8n: the webhook routes — production answered only while the workflow is
 * active, which is the entire reason the node registers in the background — and the
 * deliveries, which run the node's own `webhook()` handler.
 */
function createN8nServer() {
	const served = new Set();
	const routes = new Map();
	const state = { executions: [], probes: 0, instanceUrl: '' };

	const server = http.createServer(async (req, res) => {
		const url = new URL(req.url, 'http://n8n.local');
		const match = url.pathname.match(/^\/(webhook|webhook-test)\/([^/]+)\/atria$/);
		const reply = (status, payload) => {
			res.writeHead(status, { 'content-type': 'application/json' });
			res.end(JSON.stringify(payload ?? {}));
		};
		if (!match || req.method !== 'POST') return reply(404, { code: 404 });
		const [, kind, webhookId] = match;
		// an unregistered route is a 404 page, exactly as n8n answers it
		if (!served.has(webhookId)) return reply(404, { code: 404 });

		const route = routes.get(webhookId);
		if (!route) return reply(404, { code: 404 });

		const body = await readBody(req);
		const headers = Object.fromEntries(
			Object.entries(req.headers).filter(([name]) => !['content-length', 'host'].includes(name)),
		);
		if (String(req.headers['x-atria-probe'] ?? '').length > 0 || body?.probe === true) {
			state.probes += 1;
		}

		const result = await trigger.webhook.call(route.webhookContext(headers, body));
		if (result?.workflowData) {
			state.executions.push(...result.workflowData.flat());
			return reply(200, { received: true });
		}
		return reply(200, result?.webhookResponse ?? {});
	});

	return {
		state,
		routes,
		serve: (webhookId, serving) => {
			if (serving) served.add(webhookId);
			else served.delete(webhookId);
		},
		start: () =>
			new Promise((resolve) => {
				server.listen(0, '127.0.0.1', () => {
					state.instanceUrl = `http://127.0.0.1:${server.address().port}`;
					resolve(state.instanceUrl);
				});
			}),
		stop: () => new Promise((resolve) => server.close(resolve)),
	};
}

// ---------------------------------------------------------------------------
// Driving the node
// ---------------------------------------------------------------------------

function makeNode(parameters, name) {
	return {
		id: 'node-1',
		name: name ?? 'Atria Trigger',
		type: 'n8n-nodes-atria.atriaTrigger',
		typeVersion: 1,
		webhookId: 'dfc4c7ac-1111-2222-3333-444444444444',
		position: [0, 0],
		parameters: {
			feedSource: 'create',
			createName: 'n8n-prod-feed',
			createNetworkId: 'ethereum-mainnet',
			createDataType: 'BlockWithLogs',
			createFilterCode: 'function main(stream) { return stream; }',
			createStartFrom: 'latest',
			options: {},
			...parameters,
		},
	};
}

/**
 * One workflow's side of both stands. `publish()`/`unpublish()` walk the hook-method
 * sequence n8n's `ActiveWebhooks` uses — `checkExists`, then `delete` when something
 * is registered, then `create` — over static data that follows n8n's persistence: it
 * is stored when the activation ends, so whatever the background registration writes
 * afterwards is lost. `testRun()` is "Listen for Test Event", where n8n hands the
 * node the `/webhook-test/` URL instead.
 */
function createWorkflow({ api, n8n, parameters = {}, nodeName, workflowName = 'Whale Watch' }) {
	const node = makeNode(parameters, nodeName);
	const workflow = { id: 'wf-1', name: workflowName };
	let persisted = {};

	const productionUrl = NodeHelpers.getNodeWebhookUrl(
		`${n8n.state.instanceUrl}/webhook`,
		workflow.id,
		node,
		'atria',
		false,
	);
	const testUrl = NodeHelpers.getNodeWebhookUrl(
		`${n8n.state.instanceUrl}/webhook-test`,
		workflow.id,
		node,
		'atria',
		false,
	);

	const resolveParameters = () =>
		NodeHelpers.getNodeParameters(DESCRIPTION.properties, node.parameters, true, false, node, DESCRIPTION);

	function hookFunctions(staticData, { testMode = false, logs = [] } = {}) {
		const resolved = resolveParameters();
		return {
			logs,
			getNode: () => node,
			getWorkflow: () => workflow,
			getNodeParameter: (name, fallback) => {
				const value = NodeHelpers.getParameterValueByPath(resolved, name);
				return value === undefined || value === null ? fallback : value;
			},
			getWorkflowStaticData: () => staticData,
			getNodeWebhookUrl: () => (testMode ? testUrl : productionUrl),
			getCredentials: async () => ({ apiKey: API_KEY, baseUrl: api.baseUrl }),
			helpers: { httpRequest: httpRequest },
			logger: {
				info: (message, details) => logs.push(['info', message, details]),
				warn: (message, details) => logs.push(['warn', message, details]),
				error: (message, details) => logs.push(['error', message, details]),
			},
		};
	}

	// deliveries to this node's route run its `webhook()` handler
	n8n.routes.set(node.webhookId, {
		webhookContext: (headers, body) => {
			const resolved = resolveParameters();
			return {
				getHeaderData: () => headers,
				getBodyData: () => body,
				getNode: () => node,
				getNodeParameter: (name, fallback) => {
					const value = NodeHelpers.getParameterValueByPath(resolved, name);
					return value === undefined || value === null ? fallback : value;
				},
			};
		},
	});

	const methods = trigger.webhookMethods.default;

	return {
		node,
		workflow,
		api,
		n8n,
		logs: [],
		productionUrl,
		get staticData() {
			return persisted;
		},
		set staticData(value) {
			persisted = clone(value);
		},
		serveRoute: (serving) => n8n.serve(node.webhookId, serving),

		async publish({ serving = true, persist = true, sequence = 'delete-then-create' } = {}) {
			n8n.serve(node.webhookId, serving);
			const activation = clone(persisted);
			const hook = hookFunctions(activation, { logs: this.logs });
			// `ActiveWebhooks.addTrigger` asks `checkExists` first. This harness defaults
			// to the harsher reading of what follows — delete and register again — since
			// `sequence: 'skip-create'` models the case where n8n considers the
			// registration complete and never calls `create` at all. Both must end in one
			// feed and one output, and both have to leave teardown something to clean up.
			if (await methods.checkExists.call(hook)) {
				if (sequence === 'delete-then-create') await methods.delete.call(hook);
				else return { result: true, hook };
			}
			const result = await methods.create.call(hook);
			if (persist) persisted = clone(activation);
			// the activation is over: a background pass gets a fresh copy of what is
			// stored, and its writes never reach the database
			hook.getWorkflowStaticData = () => clone(persisted);
			return { result, hook };
		},

		async unpublish({ persist = true } = {}) {
			n8n.serve(node.webhookId, false);
			const hook = hookFunctions(clone(persisted), { logs: this.logs });
			if (await methods.checkExists.call(hook)) await methods.delete.call(hook);
			if (persist) persisted = hook.getWorkflowStaticData();
			return hook;
		},

		/** "Listen for Test Event": the same methods with the test URL in place. */
		async testRun() {
			const hook = hookFunctions(clone(persisted), { testMode: true, logs: this.logs });
			if (await methods.checkExists.call(hook)) await methods.delete.call(hook);
			return methods.create.call(hook);
		},

		async deliver(payload, headers) {
			const feed = api.store.feeds.find((entry) => entry.status === 'Running');
			assert.ok(feed, 'no running feed to deliver from');
			return api.deliver(feed.id, payload, headers);
		},
	};
}

/** `helpers.httpRequest` as n8n implements it: axios, body only, 4xx as an error. */
async function httpRequest(options) {
	const response = await axios.request({
		method: options.method,
		url: options.url,
		params: options.qs,
		data: options.body,
		headers: options.headers,
		timeout: 4000,
		validateStatus: () => true,
	});
	if (response.status >= 400) {
		const data = response.data;
		const detail =
			(data && typeof data === 'object' ? data.detail ?? data.title ?? firstError(data.errors) : undefined) ??
			`status code ${response.status}`;
		const error = new Error(`request to ${options.url} failed, reason: ${detail}`);
		error.httpStatusCode = response.status;
		error.statusCode = response.status;
		error.description = detail;
		error.context = { request: { qs: options.qs }, response: { body: data } };
		throw error;
	}
	return response.data === '' ? undefined : response.data;
}

const firstError = (errors) =>
	errors && typeof errors === 'object'
		? Object.entries(errors)
				.map(([field, messages]) => `${field}: ${[].concat(messages).join(', ')}`)
				.join('; ')
		: undefined;

/** Boots both stands, hands them over, and always shuts them down again. */
async function withStand(run, rules) {
	const api = createAtriaServer(rules);
	const n8n = createN8nServer();
	await api.start();
	await n8n.start();
	try {
		await run({ api, n8n });
	} finally {
		await Promise.all([api.stop(), n8n.stop()]);
	}
}

const fails = async (promise) =>
	promise.then(
		() => undefined,
		(error) => error,
	);

// ---------------------------------------------------------------------------
// The scenarios
// ---------------------------------------------------------------------------

test('the whole node over HTTP: five cloud publishes, still one feed', async () => {
	await withStand(async ({ api, n8n }) => {
		const workflow = createWorkflow({ api, n8n });

		// the first publish is the cloud one: n8n activates the workflow before its
		// production route answers, so Atria would refuse the output and the node
		// defers the registration to its background retry loop
		await workflow.publish({ serving: false });
		assert.equal(api.store.feeds.length, 0, 'nothing is written while the route is down');
		workflow.serveRoute(true);
		assert.ok(await api.waitFor(({ store }) => store.outputs.length === 1), 'the background registration never reached Atria');

		// four republishes, each losing whatever that background pass wrote
		for (let i = 0; i < 4; i += 1) await workflow.publish();

		const feeds = api.feedsNamed('n8n-prod-feed');
		assert.equal(feeds.length, 1, `feeds: ${feeds.map((feed) => feed.id).join(', ')}`);
		assert.equal(feeds[0].status, 'Running');
		assert.equal(api.store.outputs.length, 1, 'exactly one webhook output for the node');
		assert.deepEqual(feeds[0].outputIds, api.store.outputs.map((output) => output.id));
		assert.equal(api.writes('POST', '/v1/feeds').length, 1, 'exactly one feed was ever POSTed');
	});
});

test('a delivery runs the workflow once, Atria’s probe not at all', async () => {
	await withStand(async ({ api, n8n }) => {
		const workflow = createWorkflow({ api, n8n });
		await workflow.publish();
		assert.ok(n8n.state.probes > 0, 'the output was probed while saving');
		assert.equal(n8n.state.executions.length, 0, 'a probe must not start an execution');

		const payload = { blockNumber: '23456789', nativeTransfers: [{ from: '0xa', to: '0xb', rawAmount: '1' }] };
		assert.equal(await workflow.deliver(payload), 1, 'delivered to the single output');
		assert.equal(n8n.state.executions.length, 1);
		assert.deepEqual(n8n.state.executions[0].json, payload);
		assert.equal(n8n.state.executions[0].json.headers, undefined, 'no headers unless asked for');

		// the same workflow with Options › Include Delivery Headers
		workflow.node.parameters.options = { includeHeaders: true };
		await workflow.publish();
		await workflow.deliver({ blockNumber: '23456790' }, { 'user-agent': 'atria-delivery' });
		assert.deepEqual(n8n.state.executions.at(-1).json.headers, { 'x-atria-feed-id': api.store.feeds[0].id });
	});
});

test('the descriptor default n8n fills in is what the Data Type check sees', async () => {
	await withStand(async ({ api, n8n }) => {
		// the reported setup: the native-transfer filter, and no `createDataType` key in
		// the stored parameters at all, so n8n resolves the descriptor's default
		const workflow = createWorkflow({ api, n8n, parameters: { createFilterCode: BLOCK_FILTER } });
		delete workflow.node.parameters.createDataType;

		const error = await fails(workflow.publish().then(({ hook }) => hook));
		assert.ok(error, 'a filter that cannot match its Data Type must not activate');
		assert.match(error.message, /never delivers/);
		assert.match(error.message, /BlockWithTransactions/);
		assert.equal(api.log.length, 0, 'nothing at all was sent to Atria');
		assert.equal(api.store.feeds.length, 0);
		assert.equal(api.store.outputs.length, 0, 'a failed activation leaves no output behind');

		// the same node with the type the filter was written for registers normally
		workflow.node.parameters.createDataType = 'BlockWithTransactions';
		await workflow.publish();
		const feeds = api.feedsNamed('n8n-prod-feed');
		assert.equal(feeds.length, 1);
		assert.equal(feeds[0].dataType, 'BlockWithTransactions');
		assert.equal(feeds[0].errorHandling, 'ContinueOnError');
		assert.equal(feeds[0].startBlock, null, 'Latest Block sends no backfill block');
	});
});

test('names that need OData escaping still find their feed over the wire', async () => {
	for (const name of ["whale +100% & 'feed'", 'кит-2026 %50', 'a&b=c?d#e', '  padded  ']) {
		await withStand(async ({ api, n8n }) => {
			const workflow = createWorkflow({ api, n8n, parameters: { createName: name } });
			await workflow.publish();
			await workflow.publish();
			await workflow.publish();
			assert.equal(api.feedsNamed(name).length, 1, `${name}: ${api.feedsNamed(name).length} feeds`);
			assert.equal(
				api.fallbackReads().length,
				0,
				`${name}: the $search fallback ran, so $filter did not survive the wire`,
			);
		});
	}
});

test('the 500-character description limit is met with a long workflow name', async () => {
	const longName = 'Whale Watch — Ethereum mainnet production digest pipeline'.repeat(3); // 183 chars
	await withStand(async ({ api, n8n }) => {
		const workflow = createWorkflow({ api, n8n, workflowName: longName, nodeName: 'Atria Trigger (prod)' });
		assert.ok(longName.length > 150, 'the fixture should be long enough to matter');
		await workflow.publish();
		await workflow.publish();

		const feeds = api.feedsNamed('n8n-prod-feed');
		assert.equal(feeds.length, 1, 'an over-long description must not hide the feed');
		assert.ok(feeds[0].description.length <= 500, feeds[0].description.length);
		assert.match(feeds[0].description, /\[n8n-atria wf=wf-1\|node=node-1\]/);
		assert.ok(api.store.outputs[0].description.length <= 500);
	});
});

test('a republish never duplicates the feed and never drifts its config', async () => {
	await withStand(async ({ api, n8n }) => {
		// a backfill feed: the node must not lose the start block it wrote
		const workflow = createWorkflow({
			api,
			n8n,
			parameters: { createStartFrom: 'block', createStartBlock: 21000000 },
		});
		await workflow.publish();
		const feed = api.feedsNamed('n8n-prod-feed')[0];
		const wanted = {
			name: feed.name,
			networkId: feed.networkId,
			dataType: feed.dataType,
			filterCode: feed.filterCode,
			version: feed.version,
			errorHandling: feed.errorHandling,
		};

		// n8n's republish deletes the output and creates a new one, so the feed is
		// rewritten twice — detached and re-attached. What must never change is *what*
		// the feed runs, and no second feed may appear.
		await workflow.publish();
		await workflow.publish();
		assert.equal(api.feedsNamed('n8n-prod-feed').length, 1);
		assert.equal(api.writes('POST', '/v1/feeds').length, 1, 'one POST ever');
		assert.equal(api.store.outputs.length, 1, 'one output ever');
		assert.deepEqual(
			feed.outputIds,
			api.store.outputs.map((output) => output.id),
			'the feed points at exactly the live output, no stale ids',
		);
		for (const call of api.log.filter((entry) => entry.method === 'PUT' && entry.path === `/v1/feeds/${feed.id}`)) {
			for (const [field, value] of Object.entries(wanted)) {
				assert.equal(call.body[field], value, `${field} drifted on republish`);
			}
		}
		assert.equal(feed.startBlock, 21000000, 'the backfill block the node wrote stays');

		// editing the filter code does reach the same feed
		workflow.node.parameters.createFilterCode = 'function main(stream) { return null; }';
		await workflow.publish();
		const feeds = api.feedsNamed('n8n-prod-feed');
		assert.equal(feeds.length, 1);
		assert.equal(feeds[0].filterCode, 'function main(stream) { return null; }');
	});
});

test('deactivating before the route is served cancels the background registration', async () => {
	await withStand(async ({ api, n8n }) => {
		const workflow = createWorkflow({ api, n8n });
		await workflow.publish({ serving: false });
		assert.equal(api.store.outputs.length, 0, 'nothing is registered while the route is down');
		await workflow.unpublish();
		await sleep(3500); // one full retry interval
		assert.equal(api.store.outputs.length, 0, 'a cancelled loop must not create an output');
		assert.equal(api.store.feeds.length, 0);
	});
});

test('a test-event run registers nothing and breaks nothing', async () => {
	await withStand(async ({ api, n8n }) => {
		const workflow = createWorkflow({ api, n8n });
		await workflow.publish();
		const writes = api.log.length;

		// "Listen for Test Event": n8n hands the node the /webhook-test/ URL
		assert.equal(await workflow.testRun(), true);
		assert.equal(api.log.length, writes, 'a test run must not touch Atria');
		assert.equal(workflow.logs.some(([level, message]) => level === 'info' && /manual execution/i.test(message)), true);

		// …and it did not tear down the registration of the active workflow
		assert.equal(api.store.outputs.length, 1);
		assert.equal(api.feedsNamed('n8n-prod-feed')[0].status, 'Running');
	});
});

test('existing-feed mode attaches without rewriting the feed', async () => {
	await withStand(async ({ api, n8n }) => {
		const foreign = {
			id: '01FEED-7777',
			createdAt: '2026-10-01T00:00:00.000Z',
			name: 'Hand-made feed',
			description: 'Hand-made in the dashboard',
			version: '1.0',
			status: 'Stopped',
			networkId: 'ethereum-mainnet',
			dataType: 'BlockWithLogs',
			errorHandling: 'StopOnError',
			startBlock: 21000000,
			filterCode: 'function main(stream) { return stream; }',
			functionCode: null,
			blockDelay: 0,
			outputIds: [],
			tagIds: [],
		};
		api.store.feeds.push(foreign);

		const workflow = createWorkflow({
			api,
			n8n,
			parameters: { feedSource: 'existing', feedId: { __rl: true, mode: 'id', value: foreign.id } },
		});
		foreign.status = 'Running'; // the owner started it in the dashboard
		await workflow.publish();

		assert.equal(api.store.feeds.length, 1, 'no feed created in existing mode');
		assert.deepEqual(foreign.outputIds, api.store.outputs.map((output) => output.id));
		assert.equal(foreign.filterCode, 'function main(stream) { return stream; }');
		assert.equal(foreign.startBlock, 21000000, 'the cursor the owner set stays');

		await workflow.deliver({ blockNumber: '1' });
		assert.equal(n8n.state.executions.length, 1, 'deliveries of the user’s feed trigger the workflow');

		await workflow.unpublish();
		assert.deepEqual(foreign.outputIds, [], 'teardown detaches the output it created');
		assert.equal(foreign.status, 'Running', 'a feed this node did not create keeps running');
		assert.equal(api.store.outputs.length, 0);
	});
});

test('a feed id that no longer exists fails with the server’s own answer', async () => {
	await withStand(async ({ api, n8n }) => {
		const workflow = createWorkflow({
			api,
			n8n,
			parameters: { feedSource: 'existing', feedId: { __rl: true, mode: 'id', value: '00000000-0000-0000-0000-000000000000' } },
		});
		const error = await fails(workflow.publish().then(({ hook }) => hook));
		assert.ok(error, 'a missing feed must fail the activation');
		assert.match(error.message, /not found/i);
		assert.equal(api.store.outputs.length, 0, 'the output created first is rolled back');
	});
});

test('an older deployment without $filter support still gets one feed', async () => {
	await withStand(
		async ({ api, n8n }) => {
			const workflow = createWorkflow({ api, n8n });
			await workflow.publish();
			await workflow.publish();
			assert.equal(api.feedsNamed('n8n-prod-feed').length, 1);
			assert.ok(api.fallbackReads().length > 0, 'the $search fallback should have been used');
		},
		{ filter: false },
	);
});

test('a rejected api key creates nothing at all', async () => {
	await withStand(
		async ({ api, n8n }) => {
			const workflow = createWorkflow({ api, n8n });
			const error = await fails(workflow.publish().then(({ hook }) => hook));
			assert.ok(error, 'a 401 must fail the activation');
			assert.match(error.message, /Unauthorized|401/);
			assert.equal(api.store.feeds.length, 0, 'a failed read must never end in a new feed');
			assert.equal(api.store.outputs.length, 0);
		},
		{ auth: 'reject' },
	);
});

test('the four duplicate feeds of an older release settle on one publish', async () => {
	await withStand(async ({ api, n8n }) => {
		// the state the 0.2.3 bug left behind in the cloud account: four feeds with one
		// name, all running into one webhook output, none carrying the ownership token,
		// and the workflow's static data lost
		const workflow = createWorkflow({ api, n8n });
		const legacy = legacyFeedDescription({
			workflowId: 'wf-1',
			nodeId: 'node-1',
			nodeName: 'Atria Trigger',
			workflowName: 'Whale Watch',
		});
		const output = {
			id: '01OUT-0001',
			createdAt: '2026-10-01T00:00:00.000Z',
			name: 'n8n Atria Trigger - Whale Watch',
			description: legacy,
			type: 'Webhook',
			config: { url: workflow.productionUrl, method: 'Post', timeoutSeconds: 10 },
		};
		api.store.outputs.push(output);
		api.store.feeds.push(
			...['a', 'b', 'c', 'd'].map((letter, index) => ({
				id: `01FEED-legacy-${letter}`,
				createdAt: `2026-10-0${index + 1}T00:00:00.000Z`,
				name: 'n8n-prod-feed',
				description: legacy,
				version: '1.0',
				status: 'Running',
				networkId: 'ethereum-mainnet',
				dataType: 'BlockWithLogs',
				errorHandling: 'ContinueOnError',
				startBlock: null,
				filterCode: 'function main(stream) { return stream; }',
				functionCode: null,
				blockDelay: 0,
				outputIds: [output.id],
				tagIds: [],
			})),
		);

		await workflow.publish();

		assert.equal(api.store.feeds.length, 4, 'the node deletes nothing');
		assert.equal(api.writes('POST', '/v1/feeds').length, 0, 'and creates nothing');
		const running = api.store.feeds.filter((feed) => feed.status === 'Running');
		assert.equal(running.length, 1, `left running: ${running.map((feed) => feed.id).join(', ')}`);
		assert.equal(running[0].id, '01FEED-legacy-a', 'the oldest duplicate is the one adopted');
		assert.equal(api.store.outputs.length, 1, 'the existing output is reused, not duplicated');
		assert.deepEqual(running[0].outputIds, [output.id]);

		// each block now arrives once instead of four times
		await workflow.deliver({ blockNumber: '23456789' });
		assert.equal(n8n.state.executions.length, 1);
		workflow.staticData = {};
		await workflow.publish();
		assert.equal(api.store.feeds.filter((feed) => feed.status === 'Running').length, 1);

		// and deactivating detaches every feed: a same-name leftover must not keep
		// POSTing at a URL that is about to disappear
		await workflow.unpublish();
		assert.equal(api.store.outputs.length, 0);
		for (const feed of api.store.feeds) {
			assert.deepEqual(feed.outputIds, [], `${feed.id} still points at the deleted output`);
		}
	});
});

test('a node moved onto another feed stops the one it created', async () => {
	await withStand(async ({ api, n8n }) => {
		// the user switches Feed Source to an existing feed of their own; the feed this
		// node made keeps the old name, so no later lookup would ever reach it again
		const owner = {
			workflowId: 'wf-1',
			nodeId: 'node-1',
			nodeName: 'Atria Trigger',
			workflowName: 'Whale Watch',
		};
		const row = (id, name, description, outputIds) => ({
			id,
			createdAt: `2026-10-0${id.endsWith('users') ? 1 : 2}T00:00:00.000Z`,
			name,
			description,
			version: '1.0',
			status: 'Running',
			networkId: 'ethereum-mainnet',
			dataType: 'BlockWithLogs',
			errorHandling: 'ContinueOnError',
			startBlock: null,
			filterCode: 'function main(stream) { return stream; }',
			functionCode: null,
			blockDelay: 0,
			outputIds,
			tagIds: [],
		});
		const ours = row('01FEED-ours', 'n8n-prod-feed', feedDescription(owner), []);
		const users = row('01FEED-users', 'Hand-made feed', 'Hand-made in the dashboard', []);
		api.store.feeds.push(ours, users);

		const workflow = createWorkflow({ api, n8n });
		workflow.staticData = { 'atriaTriggerWebhook:Atria Trigger': { createdFeedId: ours.id } };
		Object.assign(workflow.node.parameters, {
			feedSource: 'existing',
			feedId: { __rl: true, mode: 'id', value: users.id },
		});
		await workflow.publish();

		assert.equal(ours.status, 'Stopped', 'the abandoned feed is paused, never deleted');
		assert.deepEqual(users.outputIds, api.store.outputs.map((output) => output.id));
		assert.equal(workflow.staticData['atriaTriggerWebhook:Atria Trigger'].createdFeedId, undefined);

		await workflow.deliver({ blockNumber: '1' });
		assert.equal(n8n.state.executions.length, 1, 'and it does not deliver beside the chosen feed');
	});
});

test('adopting a foreign name does not judge the filter code it inherits', async () => {
	await withStand(async ({ api, n8n }) => {
		// the other side of the Data Type check: under "Use Existing Feed" the node
		// writes no configuration at all, so its own mismatched parameters must not
		// block an activation that only attaches an output
		const foreign = {
			id: '01FEED-foreign',
			createdAt: '2026-10-01T00:00:00.000Z',
			name: 'n8n-prod-feed',
			description: 'Hand-made in the dashboard',
			version: '1.0',
			status: 'Running',
			networkId: 'ethereum-mainnet',
			dataType: 'BlockWithTransactions',
			errorHandling: 'StopOnError',
			startBlock: 21000000,
			filterCode: 'function main(stream) { return stream.block.transactions; }',
			functionCode: null,
			blockDelay: 0,
			outputIds: [],
			tagIds: [],
		};
		api.store.feeds.push(foreign);

		const workflow = createWorkflow({
			api,
			n8n,
			parameters: {
				createDataType: 'BlockWithLogs',
				createFilterCode: BLOCK_FILTER,
				options: { feedNameConflict: 'adopt' },
			},
		});
		await workflow.publish();

		assert.equal(api.store.feeds.length, 1, 'no second feed under a taken name');
		assert.equal(foreign.dataType, 'BlockWithTransactions', "the owner's type stays");
		assert.equal(foreign.filterCode, 'function main(stream) { return stream.block.transactions; }');
		assert.deepEqual(foreign.outputIds, api.store.outputs.map((output) => output.id));
		assert.equal(workflow.staticData['atriaTriggerWebhook:Atria Trigger'].createdFeedId, undefined);

		// the feed is not the node's, so teardown only detaches
		await workflow.unpublish();
		assert.equal(foreign.status, 'Running');
		assert.deepEqual(foreign.outputIds, []);
		assert.equal(api.store.outputs.length, 0, 'the output a switched-off workflow no longer needs');
	});
});

test('a registration n8n considers complete still gets torn down and never doubles', async () => {
	await withStand(async ({ api, n8n }) => {
		// The other reading of `ActiveWebhooks`: when `checkExists()` answers "already
		// registered", n8n calls neither `create` nor a second `delete`. That makes the
		// answer load-bearing — a registration reported as missing is a registration
		// nothing will ever clean up.
		const workflow = createWorkflow({ api, n8n });
		await workflow.publish();
		const feed = api.feedsNamed('n8n-prod-feed')[0];
		const outputId = api.store.outputs[0].id;
		const writes = api.log.length;

		await workflow.publish({ sequence: 'skip-create' });
		if (process.env.DUMP_READS) {
			for (const entry of api.log.slice(writes)) console.log(entry.method, entry.path, entry.qs.$filter ?? '');
		}
		assert.deepEqual(
			api.log.slice(writes).filter((entry) => ['POST', 'PUT', 'DELETE'].includes(entry.method)),
			[],
			'an unchanged registration must not write anything to Atria',
		);
		assert.equal(api.feedsNamed('n8n-prod-feed').length, 1);
		assert.equal(api.store.outputs.length, 1);
		assert.equal(feed.status, 'Running');

		await workflow.unpublish();
		assert.equal(api.store.outputs.length, 0, 'teardown ran on the registration as it is');
		assert.deepEqual(feed.outputIds, [], 'and the feed was detached from it');
		assert.equal(feed.status, 'Stopped', 'a self-created feed is paused');

		// reactivating afterwards drives the same feed again
		await workflow.publish();
		assert.equal(api.feedsNamed('n8n-prod-feed').length, 1);
		assert.equal(api.feedsNamed('n8n-prod-feed')[0].id, feed.id);
		assert.equal(api.store.outputs[0].id !== outputId, true, 'a new output for the new run');
	});
});
