/**
 * Regression tests for the trigger's feed-creation invariant: **an Atria account
 * never ends up with two feeds of the same name for one trigger node.**
 *
 * The node used to rely on `createdFeedId` in workflow static data as the only
 * memory of the feed it created. n8n persists that map on activation and after
 * production executions, so a deferred registration, a workflow that never
 * delivers, or an import into a second instance loses it — and every such
 * activation POSTed another feed under the same name (the 0.2.4 bug report: four
 * identical feeds after a few publishes on n8n Cloud). `resolveFeed` now asks
 * Atria for the name on every activation and adopts what it finds, so these
 * tests drive the service against a fake `/feeds` API and count the feeds left
 * behind.
 *
 * Run with `npm run test:unit` (needs `npm run build` first — the tests import
 * the compiled service from `dist/`).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { TriggerRegistrationService } = require(
	'../dist/nodes/AtriaTrigger/services/Registration.service.js',
);
const { CREATED_FEED_MARKER } = require('../dist/nodes/Shared/constants.js');
const { feedDescription, feedBelongsToNode } = require('../dist/nodes/Shared/lib/feed-ownership.js');
const {
	readStreamKeys,
	detectFilterShapeMismatch,
} = require('../dist/nodes/Shared/lib/filter-shape.js');

const BASE = 'https://atria.test/api/v1';
const WEBHOOK_URL = 'https://n8n.test/webhook/dfc4c7ac/atria';

const DEFAULTS = {
	feedSource: 'create',
	createName: 'n8n-prod-feed',
	createNetworkId: 'ethereum-mainnet',
	createDataType: 'BlockWithLogs',
	createFilterCode: 'function main(stream) { return stream; }',
	createStartFrom: 'latest',
	createStartBlock: 0,
	options: {},
};

/** A feed as the API returns it: block heights as strings, an ISO `createdAt`. */
const feedRow = (over) => ({
	id: over.id,
	name: over.name,
	status: over.status ?? 'Stopped',
	version: '1.0',
	description: over.description ?? null,
	networkId: over.networkId ?? 'ethereum-mainnet',
	dataType: over.dataType ?? 'BlockWithLogs',
	startBlock: over.startBlock ?? null,
	endBlock: null,
	errorHandling: 'ContinueOnError',
	filterCode: over.filterCode ?? 'function main(stream) { return stream; }',
	functionCode: null,
	outputIds: over.outputIds ?? [],
	tagIds: [],
	blockDelay: 0,
	createdAt: over.createdAt,
});

/**
 * Minimal stand-in for the Atria Cloud REST API: `/feeds` and `/outputs` with the
 * OData query params the node uses (`$filter` on `tolower(name)` and on
 * `outputIds/any(…)`, plus the `search`/`top` fallback), and the webhook URL the
 * node probes with its own request.
 *
 * `supportsFilter: false` models an older deployment that rejects `$filter` with
 * a 400, which is the path `requestFiltered()` falls back on.
 */
function fakeAtria({ feeds = [], outputs = [], supportsFilter = true, appear } = {}) {
	const store = { feeds: [...feeds], outputs: [...outputs] };
	const calls = [];
	const reads = { feeds: 0, outputs: 0 };
	let seq = 0;
	const nextId = () => `01feed-${String(++seq).padStart(4, '0')}`;
	const clock = () => new Date(Date.UTC(2026, 10, 3, 12, 0, seq)).toISOString();

	const nameMatch = (feed, wanted) =>
		String(feed.name ?? '').trim().toLowerCase() === String(wanted).trim().toLowerCase();

	const route = (path) => {
		let m;
		if (path === '/feeds' || path === '/outputs') return [path.slice(1), undefined, undefined];
		if ((m = path.match(/^\/(feeds|outputs)\/([^/]+)$/))) return [m[1], m[2], undefined];
		if ((m = path.match(/^\/feeds\/([^/]+)\/(start|pause)$/))) return ['feeds', m[1], m[2]];
		return [undefined];
	};

	async function httpRequest(options) {
		const { method, url, body = {}, qs = {} } = options;
		const [collection, id, action] = route(String(url).replace(BASE, ''));
		calls.push({ method, collection, id, action, body, qs });

		if (!collection && String(url) === WEBHOOK_URL && method === 'POST') {
			return { received: true }; // the node's self-probe
		}
		if (!collection) throw new Error(`unrouted request ${method} ${url}`);

		const list = collection === 'feeds' ? store.feeds : store.outputs;

		if (method === 'GET') {
			if (id) {
				const row = list.find((entry) => entry.id === id);
				if (!row) throw Object.assign(new Error('Not Found'), { statusCode: 404 });
				return row;
			}
			const filter = String(qs.$filter ?? '');
			if (filter && !supportsFilter) {
				throw Object.assign(new Error('Bad Request'), { statusCode: 400 });
			}
			let items = list;
			if (filter.includes('tolower(name)')) {
				const wanted = filter.match(/tolower\('(.*)'\)\s*$/)?.[1] ?? '';
				items = items.filter((row) => nameMatch(row, wanted));
			} else if (filter.includes('outputIds/any')) {
				const wanted = filter.match(/eq '(.*)'/)?.[1] ?? '';
				items = items.filter((row) => (row.outputIds ?? []).includes(wanted));
			} else if (qs.search) {
				items = list.filter((row) => String(row.name).toLowerCase().includes(String(qs.search).toLowerCase()));
			}
			if (qs.top) items = items.slice(0, Number(qs.top));
			reads[collection] += 1;
			// A hook for the window between a lookup and the write it authorises: it runs
			// *after* this response was computed, so what it stores is visible to the next
			// read — which is how a feed appearing mid-activation gets modelled.
			if (appear) appear({ store, collection, read: reads[collection], qs });
			return { items, totalCount: items.length };
		}

		if (method === 'POST' && !id) {
			const row = collection === 'feeds' ? feedRow({ ...body, id: nextId(), createdAt: clock() }) : {
				id: nextId(),
				name: body.name,
				description: body.description ?? null,
				type: body.type,
				config: body.config ?? {},
				createdAt: clock(),
			};
			list.push(row);
			return row;
		}

		if (method === 'PUT') {
			const row = list.find((entry) => entry.id === id);
			if (!row) throw Object.assign(new Error('Not Found'), { statusCode: 404 });
			Object.assign(row, body, { id: row.id, createdAt: row.createdAt });
			return row;
		}

		if (method === 'DELETE') {
			const index = list.findIndex((entry) => entry.id === id);
			if (index > -1) list.splice(index, 1);
			return undefined;
		}

		if (method === 'POST' && (action === 'start' || action === 'pause')) {
			const row = list.find((entry) => entry.id === id);
			if (!row) throw Object.assign(new Error('Not Found'), { statusCode: 404 });
			row.status = action === 'start' ? 'Running' : 'Stopped';
			return null;
		}

		throw new Error(`unrouted request ${method} ${url}`);
	}

	return {
		store,
		calls,
		httpRequest,
		feedsNamed: (name) => store.feeds.filter((feed) => nameMatch(feed, name)),
		outputsNamed: (name) => store.outputs.filter((output) => nameMatch(output, name)),
	};
}

/** The `IHookFunctions` n8n hands to `webhookMethods`, and nothing else. */
function fakeHook({ api, params = {}, staticData, node = { id: 'node-1', name: 'Atria Trigger' }, workflow = { id: 'wf-1', name: 'Whale Watch' } }) {
	const resolved = { ...DEFAULTS, ...params };
	return {
		getNode: () => node,
		getWorkflow: () => workflow,
		getNodeParameter: (name, fallback) => (name in resolved ? resolved[name] : fallback),
		getWorkflowStaticData: () => staticData,
		getNodeWebhookUrl: () => WEBHOOK_URL,
		getCredentials: async () => ({ apiKey: 'test-key', baseUrl: BASE }),
		helpers: { httpRequest: api.httpRequest },
		logger: { info: () => {}, warn: () => {}, error: () => {} },
	};
}

const activate = async (hook) => {
	const service = new TriggerRegistrationService(hook);
	if (await service.checkExists()) return;
	await service.create();
};

test('an activation with no static data at all creates the feed once and adopts it after', async () => {
	const api = fakeAtria();
	// static data starts empty, exactly as it does on a fresh import or after a
	// registration whose write n8n never persisted
	await activate(fakeHook({ api, staticData: {} }));
	assert.equal(api.feedsNamed(DEFAULTS.createName).length, 1);
	assert.equal(api.outputsNamed('n8n Atria Trigger - Whale Watch').length, 1);

	// …and the second activation sees the feed by name, not by remembered id
	await activate(fakeHook({ api, staticData: {} }));
	await activate(fakeHook({ api, staticData: {} }));
	const feeds = api.feedsNamed(DEFAULTS.createName);
	assert.equal(feeds.length, 1, `expected one feed, got ${feeds.map((f) => f.id).join(', ')}`);
	assert.equal(feeds[0].status, 'Running');
});

test('four republishes that each lose their static data still leave one feed', async () => {
	const api = fakeAtria();
	for (let i = 0; i < 4; i++) await activate(fakeHook({ api, staticData: {} }));
	assert.equal(api.feedsNamed(DEFAULTS.createName).length, 1);
});

test('a retained createdFeedId is reused, and edited parameters rewrite it', async () => {
	const api = fakeAtria();
	const staticData = {};
	await activate(fakeHook({ api, staticData }));
	const feed = api.feedsNamed(DEFAULTS.createName)[0];
	const createdFeedId = staticData[`atriaTriggerWebhook:${'Atria Trigger'}`]?.createdFeedId;
	assert.equal(createdFeedId, feed.id, 'the state must remember the feed it made');

	// A normal re-activation with intact state must not rewrite a Running feed:
	// a PUT redeploys it server-side, so this is the difference between a no-op and
	// a needless restart.
	const putsBefore = api.calls.filter((c) => c.method === 'PUT' && c.collection === 'feeds').length;
	await activate(fakeHook({ api, staticData }));
	assert.equal(
		api.calls.filter((c) => c.method === 'PUT' && c.collection === 'feeds').length,
		putsBefore,
	);

	// Edited filter code, with the same intact state, must reach the same feed.
	const params = { createFilterCode: 'function main(stream) { return 1; }' };
	await activate(fakeHook({ api, staticData, params }));
	const after = api.feedsNamed(DEFAULTS.createName);
	assert.equal(after.length, 1);
	assert.equal(after[0].filterCode, params.createFilterCode);
});

test('concurrent activations of the same node create one feed', async () => {
	const api = fakeAtria();
	// Three passes in flight at once: a deferred registration retry alongside a
	// republish. None of them has state, so only the name lock can keep them down
	// to one feed.
	await Promise.all([
		activate(fakeHook({ api, staticData: {} })),
		activate(fakeHook({ api, staticData: {} })),
		activate(fakeHook({ api, staticData: {} })),
	]);
	assert.equal(api.feedsNamed(DEFAULTS.createName).length, 1);
});

test('a name held by a foreign feed is refused, not duplicated', async () => {
	const api = fakeAtria({
		feeds: [
			feedRow({
				id: 'someone-elses-feed',
				name: DEFAULTS.createName,
				description: 'Hand-made in the dashboard',
				status: 'Running',
				createdAt: '2026-01-01T00:00:00.000Z',
			}),
		],
	});
	await assert.rejects(() => activate(fakeHook({ api, staticData: {} })), (error) =>
		/already exists/.test(error.message),
	);
	assert.equal(api.feedsNamed(DEFAULTS.createName).length, 1, 'no second feed was created');
	// the foreign feed is untouched: no rewrite, no restart, no output attached
	assert.deepEqual(api.store.feeds[0].outputIds, []);
	assert.equal(api.store.feeds[0].description, 'Hand-made in the dashboard');
	// and the output this call made is rolled back rather than left orphaned
	assert.equal(api.store.outputs.length, 0);
});

test('the adopt option attaches to a foreign feed without reconfiguring it', async () => {
	const foreign = feedRow({
		id: 'shared-feed',
		name: DEFAULTS.createName,
		description: 'Hand-made in the dashboard',
		filterCode: 'function main(stream) { return null; }',
		networkId: 'polygon-mainnet',
		createdAt: '2026-01-01T00:00:00.000Z',
	});
	const api = fakeAtria({ feeds: [foreign] });
	const staticData = {};
	await activate(
		fakeHook({ api, staticData, params: { options: { feedNameConflict: 'adopt' } } }),
	);
	const after = api.feedsNamed(DEFAULTS.createName);
	assert.equal(after.length, 1);
	assert.equal(after[0].filterCode, foreign.filterCode, 'the owner’s filter code survives');
	assert.equal(after[0].networkId, 'polygon-mainnet');
	assert.equal(after[0].description, foreign.description);
	assert.equal(after[0].status, 'Running');
	// teardown must not pause a feed this node does not own
	assert.equal(
		staticData['atriaTriggerWebhook:Atria Trigger'].createdFeedId,
		undefined,
		'an adopted feed is not remembered as ours to pause',
	);
	assert.equal(after[0].outputIds.length, 1);
});

/**
 * The name lock re-reads before it creates, and that re-read can be the first time a
 * foreign feed is seen at all — the window between the two lookups is where a second
 * workflow's activation, or a dashboard create, lands. The conflict policy has to
 * decide it, not the lock: otherwise "Use Existing Feed" works most of the time and
 * fails the rest, which is the same class of bug as the duplicate feeds were.
 */
const foreignAppearOnSecondRead = (foreign) => ({ store, collection, read }) => {
	if (collection === 'feeds' && read === 1) store.feeds.push(foreign);
};

test('a foreign name appearing inside the lock window still fails under the fail policy', async () => {
	const api = fakeAtria({ appear: foreignAppearOnSecondRead(feedRow({
		id: 'late-foreign',
		name: DEFAULTS.createName,
		description: 'Hand-made in the dashboard',
		createdAt: '2026-01-01T00:00:00.000Z',
		status: 'Running',
	})) });
	await assert.rejects(() => activate(fakeHook({ api, staticData: {} })), (error) =>
		/already exists/.test(error.message),
	);
	const feeds = api.feedsNamed(DEFAULTS.createName);
	assert.equal(feeds.length, 1, 'the race must not end in a second feed');
	assert.equal(feeds[0].id, 'late-foreign');
});

test('a foreign name appearing inside the lock window is adopted under the adopt policy', async () => {
	const foreign = feedRow({
		id: 'late-foreign',
		name: DEFAULTS.createName,
		description: 'Hand-made in the dashboard',
		filterCode: 'function main(stream) { return null; }',
		networkId: 'polygon-mainnet',
		createdAt: '2026-01-01T00:00:00.000Z',
		status: 'Running',
	});
	const api = fakeAtria({ appear: foreignAppearOnSecondRead(foreign) });
	const staticData = {};
	await activate(
		fakeHook({ api, staticData, params: { options: { feedNameConflict: 'adopt' } } }),
	);
	const feeds = api.feedsNamed(DEFAULTS.createName);
	assert.equal(feeds.length, 1, 'the race must not end in a second feed');
	assert.equal(feeds[0].id, 'late-foreign');
	assert.equal(feeds[0].filterCode, foreign.filterCode, "the other owner's filter survives");
	assert.equal(feeds[0].networkId, 'polygon-mainnet');
	assert.deepEqual(feeds[0].outputIds, api.store.outputs.map((output) => output.id), 'this node’s output is attached');
	// adopted, so not remembered as ours to pause
	assert.equal(staticData['atriaTriggerWebhook:Atria Trigger'].createdFeedId, undefined);
});

test('legacy duplicates from before 0.2.4 are adopted once and the strays paused', async () => {
	// The reported state of the world: four feeds, one name, all marked only with
	// the pre-token description this node used to write.
	const legacy = { workflowName: 'Whale Watch' };
	const legacyDescription = `${CREATED_FEED_MARKER} (workflow: ${legacy.workflowName})`;
	const api = fakeAtria();
	const output = {
		id: 'out-1',
		name: 'n8n Atria Trigger - Whale Watch',
		description: 'older registration',
		type: 'Webhook',
		config: { url: WEBHOOK_URL },
		createdAt: '2026-01-01T00:00:00.000Z',
	};
	api.store.outputs.push(output);
	for (let i = 0; i < 4; i++) {
		api.store.feeds.push(
			feedRow({
				id: `legacy-${i}`,
				name: DEFAULTS.createName,
				description: legacyDescription,
				outputIds: [output.id],
				status: 'Running',
				createdAt: `2026-11-0${i + 1}T00:00:00.000Z`,
			}),
		);
	}
	await activate(fakeHook({ api, staticData: {} }));

	const feeds = api.feedsNamed(DEFAULTS.createName);
	assert.equal(feeds.length, 4, 'nothing is deleted');
	// the oldest keeps the name and gets the ownership token stamped on it
	const driven = feeds.find((feed) => feed.description.includes('wf=wf-1'));
	assert.equal(driven.id, 'legacy-0');
	assert.equal(driven.status, 'Running');
	// the three strays are paused, so only one feed delivers to this output
	const strays = feeds.filter((feed) => !feed.description.includes('wf=wf-1'));
	assert.equal(strays.length, 3);
	assert.deepEqual(
		strays.map((feed) => feed.status),
		['Stopped', 'Stopped', 'Stopped'],
	);
	// and a later activation with no state again cannot slip past the token
	await activate(fakeHook({ api, staticData: {} }));
	assert.equal(api.feedsNamed(DEFAULTS.createName).length, 4);
	const restamped = api.feedsNamed(DEFAULTS.createName).find((feed) => feed.id === 'legacy-0');
	assert.ok(restamped.description.includes('wf=wf-1'), 'the token survives a second activation');
});

test('a legacy feed serving another output is adopted, not duplicated', async () => {
	// Two environments on one Atria account, both from the pre-token release: the
	// marker says only "workflow: Whale Watch", so the older feed is claimed by
	// whichever node activates first and both outputs hang off that one feed. No
	// second feed is created, and the output of the other environment stays on it.
	const legacyDescription = `${CREATED_FEED_MARKER} (workflow: Whale Watch)`;
	const api = fakeAtria({
		outputs: [
			{
				id: 'out-1',
				name: 'n8n Atria Trigger - Whale Watch',
				description: 'older registration',
				type: 'Webhook',
				config: { url: WEBHOOK_URL },
				createdAt: '2026-01-01T00:00:00.000Z',
			},
		],
		feeds: [
			feedRow({
				id: 'other-instance-feed',
				name: DEFAULTS.createName,
				description: legacyDescription,
				outputIds: ['out-of-the-other-instance'],
				status: 'Running',
				createdAt: '2026-11-05T00:00:00.000Z',
			}),
			feedRow({
				id: 'our-older-feed',
				name: DEFAULTS.createName,
				description: legacyDescription,
				outputIds: ['out-1'],
				status: 'Running',
				createdAt: '2026-11-01T00:00:00.000Z',
			}),
		],
	});
	await activate(fakeHook({ api, staticData: {} }));

	const feeds = api.feedsNamed(DEFAULTS.createName);
	assert.equal(feeds.length, 2, 'no third feed was created');
	// the oldest legacy feed is driven, and this node's output is attached to it
	const driven = feeds.find((feed) => feed.id === 'our-older-feed');
	assert.ok(driven.description.includes('wf=wf-1'), 'the token is stamped on the driven feed');
	assert.deepEqual(driven.outputIds, ['out-1']);
	assert.equal(api.store.outputs.length, 1, 'the existing output is reused');
	// the feed serving another environment is left running: pausing it would take
	// that instance down, so it is only reported
	assert.equal(feeds.find((feed) => feed.id === 'other-instance-feed').status, 'Running');
});

test('a renamed feed in the node moves the same feed instead of making a new one', async () => {
	const api = fakeAtria();
	const staticData = {};
	await activate(fakeHook({ api, staticData }));
	const feed = api.feedsNamed(DEFAULTS.createName)[0];

	// The user edits Feed Name; the state is intact, so this is a rename of the
	// feed the node already owns rather than a fresh create.
	await activate(
		fakeHook({ api, staticData, params: { createName: 'n8n-prod-feed-v2' } }),
	);
	assert.equal(api.feedsNamed(DEFAULTS.createName).length, 0);
	const renamed = api.feedsNamed('n8n-prod-feed-v2');
	assert.equal(renamed.length, 1);
	assert.equal(renamed[0].id, feed.id, 'same feed, new name');
});

test('renaming onto a name a foreign feed holds does not steal it', async () => {
	const api = fakeAtria();
	const staticData = {};
	await activate(fakeHook({ api, staticData }));
	const ours = api.feedsNamed(DEFAULTS.createName)[0];

	api.store.feeds.push(
		feedRow({
			id: 'foreign-feed',
			name: 'taken-name',
			description: 'another workflow’s feed',
			status: 'Running',
			createdAt: '2026-01-02T00:00:00.000Z',
		}),
	);
	await assert.rejects(
		() => activate(fakeHook({ api, staticData, params: { createName: 'taken-name' } })),
		(error) => /already exists/.test(error.message),
	);
	assert.equal(api.feedsNamed('taken-name').length, 1);
	assert.equal(api.store.feeds.find((feed) => feed.id === 'foreign-feed').description, 'another workflow’s feed');
	// our own feed keeps the name it had — it was not rewritten onto theirs
	assert.equal(api.store.feeds.find((feed) => feed.id === ours.id).name, DEFAULTS.createName);
});

test('dedup still holds on a deployment without $filter support', async () => {
	const api = fakeAtria({ supportsFilter: false });
	await activate(fakeHook({ api, staticData: {} }));
	await activate(fakeHook({ api, staticData: {} }));
	await activate(fakeHook({ api, staticData: {} }));
	// the $search fallback finds the row, so no third feed is POSTed
	assert.equal(api.feedsNamed(DEFAULTS.createName).length, 1);
});

test('a remembered id never renames our own feed onto a name another of ours holds', async () => {
	// Static data remembers `renamed-away`, while a feed that carries this node's
	// token already answers to the requested name. Driving the remembered id would
	// rename it onto that name and put two of our feeds under it — so the feed that
	// already holds the name wins and the other is paused.
	const owner = { workflowId: 'wf-1', nodeId: 'node-1', nodeName: 'Atria Trigger', workflowName: 'Whale Watch' };
	const description = feedDescription(owner);
	const api = fakeAtria({
		outputs: [
			{
				id: 'out-1',
				name: 'n8n Atria Trigger - Whale Watch',
				description: 'older registration',
				type: 'Webhook',
				config: { url: WEBHOOK_URL },
				createdAt: '2026-01-01T00:00:00.000Z',
			},
		],
		feeds: [
			feedRow({
				id: 'remembered',
				name: 'renamed-away',
				description,
				outputIds: ['out-1'],
				status: 'Running',
				createdAt: '2026-11-01T00:00:00.000Z',
			}),
			feedRow({
				id: 'name-holder',
				name: DEFAULTS.createName,
				description,
				outputIds: ['out-1'],
				status: 'Running',
				createdAt: '2026-11-02T00:00:00.000Z',
			}),
		],
	});
	const staticData = { 'atriaTriggerWebhook:Atria Trigger': { createdFeedId: 'remembered', outputId: 'out-1' } };
	await activate(fakeHook({ api, staticData }));

	assert.equal(api.feedsNamed(DEFAULTS.createName).length, 1, 'nothing was renamed onto it');
	assert.equal(api.store.feeds.find((feed) => feed.id === 'name-holder').status, 'Running');
	assert.equal(api.store.feeds.find((feed) => feed.id === 'remembered').name, 'renamed-away');
	assert.equal(staticData['atriaTriggerWebhook:Atria Trigger'].createdFeedId, 'name-holder');
});

test('a long workflow and node name still fits the API limit', async () => {
	// `description` is capped at 500 characters by CreateFeedDto; names are free
	// text. The token is what ownership reads, so it must survive the cut intact.
	const owner = {
		workflowId: 'wf-long',
		nodeId: 'node-long',
		nodeName: 'N'.repeat(400),
		workflowName: 'W'.repeat(400),
	};
	const description = feedDescription(owner);
	assert.ok(description.length <= 500, `description is ${description.length} characters`);
	assert.ok(
		feedBelongsToNode({ id: 'f', name: 'x', description }, owner),
		'the truncated description is still recognised as ours',
	);
	// and it never mistakes another node's token for ours
	const other = { ...owner, nodeId: 'different-node' };
	assert.equal(feedBelongsToNode({ id: 'f', name: 'x', description }, other), false);
});

test('a node rename keeps the same feed', async () => {
	const api = fakeAtria();
	const staticData = {};
	await activate(fakeHook({ api, staticData, node: { id: 'node-1', name: 'Atria Trigger' } }));
	const feed = api.feedsNamed(DEFAULTS.createName)[0];
	// same node id, new display name, and static data lost along the way
	await activate(fakeHook({ api, staticData: {}, node: { id: 'node-1', name: 'Whale Feed' } }));
	const after = api.feedsNamed(DEFAULTS.createName);
	assert.equal(after.length, 1);
	assert.equal(after[0].id, feed.id);
});

/**
 * The two cases the n8n review reported: state that teardown keeps, and state that
 * a code path forgets to read. Both used to end in a second feed under one name.
 */
test('a transient checkExists failure keeps the retained id and reuses the feed', async () => {
	// `outputs.getById()` failing (5xx, a network blip, an output deleted in the
	// dashboard) must not cost `createdFeedId`, or the create() that follows finds no
	// memory of the feed and POSTs another one.
	const owner = { workflowId: 'wf-1', nodeId: 'node-1', nodeName: 'Atria Trigger', workflowName: 'Whale Watch' };
	const api = fakeAtria({
		feeds: [
			feedRow({
				id: 'feed-retained',
				name: DEFAULTS.createName,
				description: feedDescription(owner),
				status: 'Stopped',
				createdAt: '2026-11-01T00:00:00.000Z',
			}),
		],
	});
	const staticData = {
		'atriaTriggerWebhook:Atria Trigger': { createdFeedId: 'feed-retained', outputId: 'deleted-output' },
	};
	const service = new TriggerRegistrationService(fakeHook({ api, staticData }));
	assert.equal(await service.checkExists(), false, 'a dead output is not a registration');
	assert.deepEqual(
		staticData['atriaTriggerWebhook:Atria Trigger'],
		{ createdFeedId: 'feed-retained' },
		'every other key cleared, the id kept',
	);

	await service.create();
	const feeds = api.feedsNamed(DEFAULTS.createName);
	assert.equal(feeds.length, 1, 'no second feed beside the retained one');
	assert.equal(feeds[0].id, 'feed-retained');
	assert.equal(feeds[0].status, 'Running', 'the paused feed was started again');
	assert.equal(api.store.outputs.length, 1, 'one output recreated for it');
});

test('a deactivation followed by a re-activation drives the same feed', async () => {
	// End to end: teardown keeps only `createdFeedId` and pauses the feed, so the next
	// activation must pick it up again — including the deferred registration path,
	// which `scheduleRegistration` calls with no state argument at all.
	const api = fakeAtria();
	const staticData = {};
	const service = new TriggerRegistrationService(fakeHook({ api, staticData }));
	await service.create();
	const first = api.feedsNamed(DEFAULTS.createName)[0];
	const outputId = first.outputIds[0];

	await service.deactivate();
	assert.equal(first.status, 'Stopped', 'teardown paused the feed');
	assert.equal(api.store.outputs.length, 0, 'teardown deleted the output');
	assert.deepEqual(staticData['atriaTriggerWebhook:Atria Trigger'], { createdFeedId: first.id });

	await new TriggerRegistrationService(fakeHook({ api, staticData })).create();
	const after = api.feedsNamed(DEFAULTS.createName);
	assert.equal(after.length, 1, 'the paused feed was adopted, not left behind');
	assert.equal(after[0].id, first.id);
	assert.equal(after[0].status, 'Running');
	assert.notEqual(after[0].outputIds[0], outputId, 'a fresh output is attached to it');
});

test('adopting a foreign name pauses the feed this node owned before', async () => {
	// The node is moved onto a name somebody else holds. Its own feed keeps the old
	// name, so no by-name lookup finds it again: left running it would deliver to this
	// workflow's output next to the adopted feed, doubling every event.
	const owner = { workflowId: 'wf-1', nodeId: 'node-1', nodeName: 'Atria Trigger', workflowName: 'Whale Watch' };
	const api = fakeAtria({
		feeds: [
			feedRow({
				id: 'our-old-feed',
				name: 'n8n-prod-feed',
				description: feedDescription(owner),
				status: 'Running',
				createdAt: '2026-11-01T00:00:00.000Z',
			}),
			feedRow({
				id: 'foreign-feed',
				name: 'shared-feed',
				description: 'Hand-made in the dashboard',
				status: 'Running',
				createdAt: '2026-11-02T00:00:00.000Z',
			}),
		],
	});
	const staticData = { 'atriaTriggerWebhook:Atria Trigger': { createdFeedId: 'our-old-feed' } };
	await activate(
		fakeHook({
			api,
			staticData,
			params: { createName: 'shared-feed', options: { feedNameConflict: 'adopt' } },
		}),
	);

	assert.equal(api.store.feeds.find((feed) => feed.id === 'our-old-feed').status, 'Stopped');
	const adopted = api.store.feeds.find((feed) => feed.id === 'foreign-feed');
	assert.equal(adopted.status, 'Running');
	assert.equal(adopted.outputIds.length, 1);
	assert.equal(staticData['atriaTriggerWebhook:Atria Trigger'].createdFeedId, undefined);
	assert.equal(api.feedsNamed('shared-feed').length, 1);
});

test('switching to an existing feed stops the feed this node created', async () => {
	// No name conflict here: the user selects their own feed, which drops
	// `createdFeedId` from the state. Nothing would ever pause the self-created feed,
	// and it is attached to the very output the workflow still listens on.
	const owner = { workflowId: 'wf-1', nodeId: 'node-1', nodeName: 'Atria Trigger', workflowName: 'Whale Watch' };
	const api = fakeAtria({
		feeds: [
			feedRow({
				id: 'our-created-feed',
				name: 'n8n-prod-feed',
				description: feedDescription(owner),
				status: 'Running',
				createdAt: '2026-11-01T00:00:00.000Z',
			}),
			feedRow({
				id: 'users-feed',
				name: 'My hand-made feed',
				description: 'kept as it is',
				status: 'Stopped',
				createdAt: '2026-11-02T00:00:00.000Z',
			}),
		],
	});
	const staticData = {
		'atriaTriggerWebhook:Atria Trigger': { createdFeedId: 'our-created-feed', outputId: 'out-x' },
	};
	await activate(fakeHook({ api, staticData, params: { feedSource: 'existing', feedId: 'users-feed' } }));

	assert.equal(api.store.feeds.find((feed) => feed.id === 'our-created-feed').status, 'Stopped');
	const chosen = api.store.feeds.find((feed) => feed.id === 'users-feed');
	assert.equal(chosen.status, 'Stopped', 'an existing feed’s lifecycle stays the user’s');
	assert.equal(chosen.outputIds.length, 1, '…while its output is attached');
	assert.equal(staticData['atriaTriggerWebhook:Atria Trigger'].feedId, 'users-feed');
	assert.equal(staticData['atriaTriggerWebhook:Atria Trigger'].createdFeedId, undefined);
});

test('choosing the feed this node created under Existing Feed keeps it pausable', async () => {
	// Same id, so nothing is retired: the state keeps `createdFeedId`, which is what
	// lets teardown pause a feed this node made.
	const owner = { workflowId: 'wf-1', nodeId: 'node-1', nodeName: 'Atria Trigger', workflowName: 'Whale Watch' };
	const api = fakeAtria({
		feeds: [
			feedRow({
				id: 'our-created-feed',
				name: 'n8n-prod-feed',
				description: feedDescription(owner),
				status: 'Running',
				createdAt: '2026-11-01T00:00:00.000Z',
			}),
		],
	});
	const staticData = { 'atriaTriggerWebhook:Atria Trigger': { createdFeedId: 'our-created-feed' } };
	await activate(
		fakeHook({ api, staticData, params: { feedSource: 'existing', feedId: 'our-created-feed' } }),
	);
	assert.equal(api.store.feeds[0].status, 'Running');
	assert.equal(staticData['atriaTriggerWebhook:Atria Trigger'].createdFeedId, 'our-created-feed');

	await new TriggerRegistrationService(fakeHook({ api, staticData })).deactivate();
	assert.equal(api.store.feeds[0].status, 'Stopped', 'teardown still pauses our own feed');
});

/**
 * The Data Type guard: a filter code written for another payload shape produces a
 * feed that runs and delivers nothing, which is the failure mode that cost the
 * 0.2.4 report a day of debugging. `stream.block.*` under `BlockWithLogs` is
 * exactly the combination that was shipped by mistake.
 */
const NATIVE_TRANSFER_FILTER = `
function main(stream) {
  const txs = stream.block.transactions.filter((t) => t.value && BigInt(t.value) > 0n);
  return { count: txs.length, nativeTransfers: txs.map((t) => ({ from: t.from, to: t.to })) };
}
`;

test('a filter reading stream.block under BlockWithLogs fails activation and writes nothing', async () => {
	const api = fakeAtria();
	const params = { createDataType: 'BlockWithLogs', createFilterCode: NATIVE_TRANSFER_FILTER };
	await assert.rejects(
		() => activate(fakeHook({ api, staticData: {}, params })),
		(error) => {
			assert.match(error.message, /never delivers/);
			assert.match(error.message, /BlockWithTransactions/);
			return true;
		},
	);
	assert.equal(api.store.feeds.length, 0, 'no feed was POSTed');
	assert.equal(api.store.outputs.length, 0, 'the output made before the check was rolled back');
});

test('the same filter activates once the Data Type matches', async () => {
	const api = fakeAtria();
	const params = {
		createDataType: 'BlockWithTransactions',
		createFilterCode: NATIVE_TRANSFER_FILTER,
	};
	await activate(fakeHook({ api, staticData: {}, params }));
	const feed = api.feedsNamed(DEFAULTS.createName)[0];
	assert.equal(feed.dataType, 'BlockWithTransactions');
	assert.equal(feed.filterCode, NATIVE_TRANSFER_FILTER);
});

test('logs and traces filters are accepted under their own types', async () => {
	for (const [dataType, filterCode] of [
		['BlockWithLogs', 'function main(stream) { return stream.logs.filter((l) => l.address === USDT); }'],
		['BlockWithTraces', 'function main(stream) { return stream.traces.filter((t) => t.type === "call"); }'],
		['BlockWithTransactions', 'function main(stream) { return stream.block.withdrawals; }'],
	]) {
		const api = fakeAtria();
		await activate(fakeHook({ api, staticData: {}, params: { createDataType: dataType, createFilterCode: filterCode } }));
		assert.equal(api.feedsNamed(DEFAULTS.createName).length, 1, `${dataType} should activate`);
	}
});

test('a filter that touches nothing type-specific is nobody’s business', async () => {
	// The templates that return the whole block, or only `metadata`, are valid under
	// every Data Type, so the guard has to stay silent for them.
	for (const filterCode of [
		'function main(stream) { return stream; }',
		'function main(stream) { return { block: stream.metadata.blockNumber }; }',
		'function main() { return { hello: 1 }; }',
		'function main(stream) { return stream[blockKey]; }',
	]) {
		const api = fakeAtria();
		await activate(
			fakeHook({ api, staticData: {}, params: { createDataType: 'BlockWithLogs', createFilterCode: filterCode } }),
		);
		assert.equal(api.feedsNamed(DEFAULTS.createName).length, 1, `rejected: ${filterCode}`);
	}
});

test('a defensive filter that reads both shapes still activates', async () => {
	const api = fakeAtria();
	const filterCode =
		'function main(stream) { const items = stream.logs ?? stream.block.logs ?? []; return { items }; }';
	await activate(
		fakeHook({ api, staticData: {}, params: { createDataType: 'BlockWithLogs', createFilterCode: filterCode } }),
	);
	assert.equal(api.feedsNamed(DEFAULTS.createName).length, 1);
});

test('an existing feed keeps an old mismatched feed from being rewritten, not from activating', async () => {
	// Adoption writes nothing, so the guard (which reads the node's own config) must
	// not block it — the foreign feed runs its own filter, not this one.
	const api = fakeAtria({
		feeds: [
			feedRow({
				id: 'foreign',
				name: DEFAULTS.createName,
				description: 'Hand-made',
				dataType: 'BlockWithTransactions',
				status: 'Running',
				createdAt: '2026-01-01T00:00:00.000Z',
			}),
		],
	});
	await activate(
		fakeHook({
			api,
			staticData: {},
			params: {
				options: { feedNameConflict: 'adopt' },
				createDataType: 'BlockWithLogs',
				createFilterCode: NATIVE_TRANSFER_FILTER,
			},
		}),
	);
	assert.equal(api.store.feeds.length, 1);
	assert.equal(api.store.feeds[0].dataType, 'BlockWithTransactions', 'the owner’s type survives');
});

test('the guard follows the payload keys, not the words in comments', async () => {
	// A comment naming another shape must not trip it, and a real read under another
	// name (a renamed parameter, destructuring, bracket access) must.
	assert.deepEqual(
		[...readStreamKeys('/* stream.block.transactions */\nfunction main(s) { return s.logs; }')].sort(),
		['logs'],
	);
	assert.deepEqual(
		[...readStreamKeys('// stream.block.transactions\nfunction main(s) { return s.logs; }')].sort(),
		['logs'],
	);
	// and a mismatch the comment mentions is not reported either
	assert.equal(
		detectFilterShapeMismatch(
			'BlockWithLogs',
			'// the old version read stream.block.transactions\nfunction main(stream) { return stream.logs; }',
		),
		undefined,
	);
	assert.deepEqual([...readStreamKeys('function main(payload) { return payload.block.transactions; }')].sort(), [
		'block',
	]);
	assert.deepEqual([...readStreamKeys('function main(stream) { const { logs } = stream; return logs; }')].sort(), [
		'logs',
	]);
	assert.deepEqual([...readStreamKeys('function main(stream) { return stream["traces"]; }')].sort(), ['traces']);
	assert.deepEqual(
		[...readStreamKeys('function main(stream) { const { metadata } = stream; return metadata; }')].sort(),
		['metadata'],
	);
	// and the mismatch decision itself
	assert.ok(detectFilterShapeMismatch('BlockWithLogs', 'function main(s) { return s.block; }'));
	assert.equal(
		detectFilterShapeMismatch('BlockWithTransactions', 'function main(s) { return s.block; }'),
		undefined,
	);
	assert.equal(detectFilterShapeMismatch('BlockWithLogs', 'function main(s) { return s.logs; }'), undefined);
	assert.equal(
		detectFilterShapeMismatch('BlockWithUnknown', 'function main(s) { return s.block; }'),
		undefined,
		'an unknown type is no claim about its payload',
	);
});

test('a teardown that has lost its state still stops the feed this node created', async () => {
	// The reviewer's first point, generalised: keeping `createdFeedId` only helps while
	// static data survives. With the key gone entirely, teardown used to delete the
	// output and leave the node's own feed running at a URL that no longer exists.
	// The ownership token identifies that feed without any memory.
	const owner = { workflowId: 'wf-1', nodeId: 'node-1', nodeName: 'Atria Trigger', workflowName: 'Whale Watch' };
	const api = fakeAtria({
		outputs: [
			{
				id: 'out-1',
				name: 'n8n Atria Trigger - Whale Watch',
				type: 'Webhook',
				description: 'older registration',
				config: { url: WEBHOOK_URL },
				createdAt: '2026-01-01T00:00:00.000Z',
			},
		],
		feeds: [
			feedRow({
				id: 'ours',
				name: DEFAULTS.createName,
				description: feedDescription(owner),
				outputIds: ['out-1'],
				status: 'Running',
				createdAt: '2026-11-01T00:00:00.000Z',
			}),
			feedRow({
				id: 'someone-elses',
				name: 'A different feed',
				description: 'Hand-made in the dashboard',
				outputIds: ['out-1', 'other-output'],
				status: 'Running',
				createdAt: '2026-11-02T00:00:00.000Z',
			}),
		],
	});
	const staticData = {};
	await new TriggerRegistrationService(fakeHook({ api, staticData })).deactivate();

	assert.equal(api.store.feeds.find((feed) => feed.id === 'ours').status, 'Stopped');
	assert.deepEqual(api.store.feeds.find((feed) => feed.id === 'ours').outputIds, []);
	// a feed that still serves another output is detached here but left running
	assert.equal(api.store.feeds.find((feed) => feed.id === 'someone-elses').status, 'Running');
	assert.deepEqual(api.store.feeds.find((feed) => feed.id === 'someone-elses').outputIds, [
		'other-output',
	]);
	assert.equal(api.store.outputs.length, 0, 'the output was deleted');
	// and the recovered id is written back, so the next activation has its fast path
	assert.deepEqual(staticData['atriaTriggerWebhook:Atria Trigger'], { createdFeedId: 'ours' });
});

test('the deferred registration reads the state at run time, not at create() time', async () => {
	// `scheduleRegistration` calls back with only the delivery URL. Everything the
	// registration needs has to be re-read when it finally runs — which is exactly
	// what lost the retained `createdFeedId` before, and posted a fresh feed next to
	// the paused one on every re-activation.
	const owner = { workflowId: 'wf-1', nodeId: 'node-1', nodeName: 'Atria Trigger', workflowName: 'Whale Watch' };
	const api = fakeAtria({
		feeds: [
			feedRow({
				id: 'feed-deferred',
				name: DEFAULTS.createName,
				description: feedDescription(owner),
				status: 'Stopped',
				createdAt: '2026-11-01T00:00:00.000Z',
			}),
		],
	});
	const staticData = { 'atriaTriggerWebhook:Atria Trigger': { createdFeedId: 'feed-deferred' } };
	const service = new TriggerRegistrationService(fakeHook({ api, staticData }));

	// the webhook route is not served yet: n8n Cloud publishes take this branch
	let deferred;
	service.webhook.probeOwnUrl = async () => false;
	service.webhook.scheduleRegistration = (key, register) => {
		deferred = register;
	};
	assert.equal(await service.create(), true);
	assert.ok(deferred, 'create() scheduled the registration');
	assert.equal(api.store.outputs.length, 0, 'and registered nothing yet');

	await deferred(WEBHOOK_URL);
	const feeds = api.feedsNamed(DEFAULTS.createName);
	assert.equal(feeds.length, 1, 'the deferred pass found the retained feed instead of POSTing');
	assert.equal(feeds[0].id, 'feed-deferred');
	assert.equal(feeds[0].status, 'Running');
	assert.equal(api.store.outputs.length, 1);
	assert.deepEqual(feeds[0].outputIds, [api.store.outputs[0].id]);
});

test('a foreign feed is detached by teardown, never paused', async () => {
	// Teardown may only stop what this node created. A feed that merely delivered to
	// this output — the user's own, attached under "Existing Feed" — keeps running.
	const api = fakeAtria({
		outputs: [
			{
				id: 'out-1',
				name: 'n8n Atria Trigger - Whale Watch',
				type: 'Webhook',
				description: 'older registration',
				config: { url: WEBHOOK_URL },
				createdAt: '2026-01-01T00:00:00.000Z',
			},
		],
		feeds: [
			feedRow({
				id: 'users-feed',
				name: 'My hand-made feed',
				description: 'Hand-made in the dashboard',
				outputIds: ['out-1'],
				status: 'Running',
				createdAt: '2026-11-01T00:00:00.000Z',
			}),
		],
	});
	await new TriggerRegistrationService(fakeHook({ api, staticData: {} })).deactivate();
	assert.equal(api.store.feeds[0].status, 'Running', 'a feed this node did not create is left alone');
	assert.equal(api.store.outputs.length, 0);
});
