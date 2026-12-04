#!/usr/bin/env node
/**
 * Read-only report of an Atria Cloud account: what feeds and webhook outputs exist,
 * which names are duplicated, which feed would win under 0.2.4's adoption rules, and
 * whether a feed's filter code can produce anything for its Data Type.
 *
 * It exists because a duplicate-feed report cannot be reproduced from the workflow
 * JSON alone — the answer lives in the account. Nothing here writes: the request
 * helper refuses any method other than GET, so running it is always safe.
 *
 *   ATRIA_API_KEY=… npm run atria:inspect
 *   ATRIA_API_KEY=… ATRIA_BASE_URL=https://atria-dev.pulsy.works/api npm run atria:inspect -- --name n8n
 *   ATRIA_API_KEY=… npm run atria:inspect -- --feed 01HC77WPEZ63G9Q3J4R7TKB9Z7   # one feed, full body
 *   ATRIA_API_KEY=… npm run atria:inspect -- --json                              # raw dump
 *
 * Before/after a run of the real node (the check that belongs to a Cloud instance,
 * where n8n's own logs are not readable):
 *
 *   ATRIA_API_KEY=… npm run atria:inspect -- --snapshot /tmp/before.json
 *   …publish/republish the workflow…
 *   ATRIA_API_KEY=… npm run atria:inspect -- --baseline /tmp/before.json
 *
 * `--baseline` prints what the account gained or lost since the snapshot and exits 1
 * if a name that already existed was recreated — the duplicate-feed regression itself.
 *
 * Base URL defaults to production; it is the same value as the n8n credential's
 * "Base URL" (the API version is part of it).
 */
import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';
import { readFile, writeFile } from 'node:fs/promises';

const require = createRequire(import.meta.url);

const DEFAULT_BASE_URL = 'https://atria.pulsy.app/api';
const TOKEN_MARKER = /\[\s*n8n-atria\s+wf=([^|\]]+)\|node=([^\]]+)\]/i;
const LEGACY_MARKER = /created by n8n atria trigger/i;

const { values: options } = parseArgs({
	options: {
		name: { type: 'string', short: 'n' },
		feed: { type: 'string' },
		output: { type: 'string' },
		top: { type: 'string' },
		snapshot: { type: 'string' },
		baseline: { type: 'string' },
		json: { type: 'boolean' },
		help: { type: 'boolean' },
	},
});

if (options.help) {
	console.log(await readHelp());
	process.exit(0);
}

const apiKey = process.env.ATRIA_API_KEY;
if (!apiKey) {
	fail('ATRIA_API_KEY is not set. Export the same key the n8n Atria credential uses.');
}
const baseUrl = (process.env.ATRIA_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
const top = Number(options.top ?? 500);

/** The one HTTP entry point, GET-only by construction. */
async function get(endpoint, query = {}) {
	const url = new URL(`${baseUrl}${endpoint}`);
	for (const [key, value] of Object.entries(query)) {
		if (value !== undefined) url.searchParams.set(key, String(value));
	}
	let response;
	try {
		response = await fetch(url, { headers: { 'X-API-KEY': apiKey, Accept: 'application/json' } });
	} catch (error) {
		fail(`could not reach ${url.origin}: ${error.message}`);
	}
	const text = await response.text();
	let body;
	try {
		body = text ? JSON.parse(text) : undefined;
	} catch {
		body = text;
	}
	if (!response.ok) {
		const detail = body && typeof body === 'object' ? JSON.stringify(body.errors ?? body) : String(body);
		fail(`${response.status} ${response.statusText} for ${url.pathname}: ${detail}`);
	}
	return body;
}

/** The shape check the node itself uses, if the package has been built. */
let detectMismatch;
try {
	({ detectFilterShapeMismatch: detectMismatch } = require('../dist/nodes/Shared/lib/filter-shape.js'));
} catch {
	detectMismatch = undefined;
}

const feeds = await listAll('/feeds');
const outputs = await listAll('/outputs');

if (options.json) {
	console.log(JSON.stringify({ baseUrl, feeds, outputs }, null, 2));
	process.exit(0);
}

if (options.output) {
	const output = await get(`/outputs/${encodeURIComponent(options.output)}`);
	console.log(JSON.stringify(output, null, 2));
	process.exit(0);
}

if (options.feed) {
	const feed = await get(`/feeds/${encodeURIComponent(options.feed)}`);
	console.log(JSON.stringify(feed, null, 2));
	process.exit(0);
}

if (options.snapshot) {
	const payload = { capturedAt: new Date().toISOString(), baseUrl, feeds, outputs };
	await writeFile(options.snapshot, `${JSON.stringify(payload, null, 2)}\n`);
}

const needle = options.name?.trim().toLowerCase();
const shown = needle ? feeds.filter((feed) => String(feed.name).toLowerCase().includes(needle)) : feeds;

console.log(`\nAtria Cloud — read-only (${baseUrl})`);
console.log(`feeds: ${feeds.length}   outputs: ${outputs.length}${needle ? `   filter: "${options.name}"` : ''}\n`);

printTable(
	['id', 'name', 'status', 'network', 'data type', 'start', 'outs', 'created', 'ownership', 'filter'],
	[
		(feed) => feed.id,
		(feed) => feed.name,
		(feed) => feed.status ?? '?',
		(feed) => feed.networkId ?? '?',
		(feed) => feed.dataType ?? '?',
		(feed) => feed.startBlock ?? '—',
		(feed) => (feed.outputIds ?? []).length,
		(feed) => (feed.createdAt ?? '').slice(0, 10),
		(feed) => ownership(feed),
		(feed) => shapeVerdict(feed),
	],
	shown,
);

reportDuplicates(shown);
reportOutputs(outputs, feeds);
if (needle) await probeFilter(options.name);

let duplicatesRecreated = false;
if (options.baseline) {
	duplicatesRecreated = reportDiff(await readSnapshot(options.baseline), feeds, outputs);
}
console.log(
	'\nNothing was changed. A feed is started/paused in the Atria dashboard or by the node when',
	'\nthe workflow is activated; this script only reads.\n',
);

if (options.snapshot) {
	console.log(`Snapshot written to ${options.snapshot} (${feeds.length} feeds, ${outputs.length} outputs).\n`);
}
// An assertion mode, so a Cloud check can be a command with an exit code rather
// than a table to eyeball: only the duplicate regression itself fails the run.
if (duplicatesRecreated) process.exitCode = 1;

// ---------------------------------------------------------------------------

async function listAll(endpoint) {
	const page = await get(endpoint, { top });
	const items = Array.isArray(page) ? page : (page?.items ?? []);
	const total = Array.isArray(page) ? items.length : Number(page?.totalCount ?? items.length);
	if (total > items.length) {
		console.error(
			`note: ${total} ${endpoint} exist, the API returned ${items.length} — raise --top (now ${top}) for a complete report`,
		);
	}
	return items;
}

function ownership(feed) {
	const description = String(feed.description ?? '');
	const token = description.match(TOKEN_MARKER);
	if (token) return `token wf=${token[1].trim()}`;
	if (LEGACY_MARKER.test(description)) return 'legacy marker';
	return description.trim() ? 'foreign' : 'no description';
}

/**
 * Whether this feed's filter can return anything for its Data Type — the same
 * detection the trigger runs before it writes. `?` when the package has not been
 * built (dist/ is gitignored, so a fresh clone needs `npm run build` first).
 */
function shapeVerdict(feed) {
	const code = String(feed.filterCode ?? '');
	if (!code.trim()) return 'no filter';
	if (!detectMismatch) return '?';
	const mismatch = detectMismatch(feed.dataType, code);
	return mismatch ? `MISMATCH reads ${mismatch.foreign.join('/')}` : 'ok';
}

function groupBy(rows, key) {
	const groups = new Map();
	for (const row of rows) {
		const name = key(row);
		if (!groups.has(name)) groups.set(name, []);
		groups.get(name).push(row);
	}
	return groups;
}

function reportDuplicates(feeds) {
	const byName = groupBy(feeds, (feed) => String(feed.name).trim().toLowerCase());
	const duplicates = [...byName.values()].filter((group) => group.length > 1);
	if (!duplicates.length) {
		console.log('\nNo duplicated names.\n');
		return;
	}
	for (const group of duplicates) {
		const sorted = [...group].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
		const running = sorted.filter((feed) => String(feed.status).toLowerCase() === 'running');
		console.log(`\n"${group[0].name}" — ${group.length} feeds with one name`);
		for (const feed of sorted) {
			console.log(
				`  ${feed.id}  ${feed.status ?? '?'}  created ${feed.createdAt ?? '?'}  ` +
					`type ${feed.dataType ?? '?'}  outputs ${(feed.outputIds ?? []).join(', ') || 'none'}  ${ownership(feed)}`,
			);
		}
		console.log(`  → 0.2.4 would adopt ${sorted[0].id} (oldest) and pause the rest, if nothing else uses them`);
		if (running.length > 1) {
			const shared = running
				.flatMap((feed) => feed.outputIds ?? [])
				.filter((id, index, all) => all.indexOf(id) !== index);
			console.log(
				`  ! ${running.length} of them are Running${shared.length ? `, several delivering to the same output ${[...new Set(shared)].join(', ')}` : ''}`,
			);
			console.log('    so each block arrives once per running feed — that is the duplicate executions.');
		}
	}
}

function reportOutputs(outputs, feeds) {
	const byOutput = new Map();
	for (const feed of feeds) {
		for (const id of feed.outputIds ?? []) {
			if (!byOutput.has(id)) byOutput.set(id, []);
			byOutput.get(id).push(feed);
		}
	}
	console.log('\nOutputs');
	printTable(
		['id', 'name', 'type', 'feeds', 'url'],
		[
			(output) => output.id,
			(output) => output.name,
			(output) => output.type ?? '?',
			(output) => (byOutput.get(output.id) ?? []).length,
			(output) => String(output.config?.url ?? output.config ?? '').slice(0, 96),
		],
		outputs,
	);
	const idle = outputs.filter((output) => !(byOutput.get(output.id) ?? []).length);
	if (idle.length) {
		console.log(`\n  ${idle.length} output(s) no feed delivers to — leftovers of removed workflows:`);
		for (const output of idle) {
			console.log(`    ${output.id}  ${output.name}  ${String(output.config?.url ?? '')}`);
		}
		console.log('    The trigger deletes an output it created when the workflow is switched off; a');
		console.log('    leftover needs one manual delete in the dashboard (or PUT /outputs never happens).');
	}
	const dead = feeds.filter((feed) => (feed.outputIds ?? []).some((id) => !outputs.some((o) => o.id === id)));
	if (dead.length) {
		console.log('\n  feed(s) referencing an output id that no longer exists:');
		for (const feed of dead) {
			console.log(`    ${feed.id}  ${feed.name}  ${(feed.outputIds ?? []).join(', ')}`);
		}
	}
}

/**
 * Whether this deployment answers the OData read the node depends on. A 400 here
 * means every activation takes the `$search` fallback, which is name-substring based
 * and therefore weaker at telling duplicates from other feeds.
 */
async function probeFilter(name) {
	const literal = `'${String(name).replace(/'/g, "''")}'`;
	const filter = `tolower(name) eq tolower(${literal})`;
	const url = new URL(`${baseUrl}/feeds`);
	url.searchParams.set('$filter', filter);
	url.searchParams.set('top', '5');
	let response;
	try {
		response = await fetch(url, { headers: { 'X-API-KEY': apiKey, Accept: 'application/json' } });
	} catch (error) {
		console.log(`\n$filter probe: could not reach the API (${error.message})`);
		return;
	}
	const body = await response.json().catch(() => undefined);
	if (!response.ok) {
		console.log(`\n$filter probe: ${filter}\n  ${response.status} — ${JSON.stringify(body?.errors ?? body)}`);
		console.log('  this deployment would get the $search fallback for every lookup.');
		return;
	}
	const items = Array.isArray(body) ? body : (body?.items ?? []);
	console.log(`\n$filter probe: ${filter}\n  ok, ${items.length} feed(s) answered`);
}

/**
 * What the account gained or lost since `--snapshot`, i.e. what one run of the node
 * actually did. The only hard failure is a feed created under a name the snapshot
 * already had — that is the duplicate regression, everything else is information.
 */
function reportDiff(previous, feeds, outputs) {
	const label = options.baseline;
	const stamp = previous.capturedAt ?? 'unknown time';
	console.log(`\nBaseline: ${label} (captured ${stamp}${previous.baseUrl ? `, ${previous.baseUrl}` : ''})`);
	if (previous.baseUrl && previous.baseUrl.replace(/\/+$/, '') !== baseUrl) {
		console.log(`  note: the snapshot came from ${previous.baseUrl}, this run from ${baseUrl}.`);
	}

	const before = { feeds: byId(previous.feeds), outputs: byId(previous.outputs) };
	const after = { feeds: byId(feeds), outputs: byId(outputs) };
	counts('Feeds', before.feeds, after.feeds);
	counts('Outputs', before.outputs, after.outputs);

	const createdFeeds = [...after.feeds.values()].filter((feed) => !before.feeds.has(feed.id));
	const deletedFeeds = [...before.feeds.values()].filter((feed) => !after.feeds.has(feed.id));
	const namesBefore = new Set(previous.feeds.map((feed) => String(feed.name).trim().toLowerCase()));
	const recreated = createdFeeds.filter((feed) => namesBefore.has(String(feed.name).trim().toLowerCase()));

	if (createdFeeds.length) {
		console.log('\nFeeds created since the snapshot');
		for (const feed of createdFeeds) {
			const flag = namesBefore.has(String(feed.name).trim().toLowerCase())
				? '   ← that name already existed: a duplicate'
				: '';
			console.log(`  ${feed.id}  "${feed.name}"  ${feed.status ?? '?'}  created ${feed.createdAt ?? '?'}${flag}`);
		}
	}
	if (deletedFeeds.length) {
		console.log('\nFeeds deleted since the snapshot');
		for (const feed of deletedFeeds) console.log(`  ${feed.id}  "${feed.name}"`);
	}

	const createdOutputs = [...after.outputs.values()].filter((output) => !before.outputs.has(output.id));
	const deletedOutputs = [...before.outputs.values()].filter((output) => !after.outputs.has(output.id));
	if (createdOutputs.length || deletedOutputs.length) {
		console.log('\nOutputs');
		for (const output of createdOutputs) {
			console.log(`  + ${output.id}  "${output.name}"  ${String(output.config?.url ?? '')}`);
		}
		for (const output of deletedOutputs) {
			console.log(`  - ${output.id}  "${output.name}"  ${String(output.config?.url ?? '')}`);
		}
	}

	const changes = [];
	for (const feed of after.feeds.values()) {
		const was = before.feeds.get(feed.id);
		if (!was) continue;
		changes.push(...feedChanges(was, feed));
	}
	if (changes.length) {
		console.log('\nChanged since the snapshot');
		for (const line of changes) console.log(`  ${line}`);
	}

	console.log('\nSummary');
	if (createdFeeds.length === 0) console.log('  ok: no feed was created');
	else console.log(`  ${createdFeeds.length} feed(s) created${recreated.length ? `, ${recreated.length} under an existing name` : ''}`);
	if (deletedFeeds.length === 0) console.log('  ok: no feed was deleted (the node never deletes)');
	const paused = changes.filter((line) => line.includes('→ Stopped')).length;
	const started = changes.filter((line) => line.includes('→ Running')).length;
	if (paused) console.log(`  ${paused} feed(s) stopped`);
	if (started) console.log(`  ${started} feed(s) started`);
	const detached = changes.filter((line) => line.includes('outputs -')).length;
	if (detached) console.log(`  ${detached} feed(s) detached from an output`);
	if (recreated.length) {
		console.log(`\n  FAILED: ${recreated.length} feed(s) recreated under a name that already existed.`);
	}
	return recreated.length > 0;
}

/**
 * A feed's own runtime cursor and tag list move on their own; the fields compared as
 * drift are the ones only this node writes, so a difference there means an activation
 * rewrote configuration it was not asked to.
 */
function feedChanges(was, now) {
	const lines = [];
	const id = `  ${now.id}  "${now.name}"`;
	if (norm(was.status) !== norm(now.status)) lines.push(`${id}  ${was.status ?? '?'} → ${now.status ?? '?'}`);
	const had = new Set(was.outputIds ?? []);
	const has = new Set(now.outputIds ?? []);
	const attached = [...has].filter((outputId) => !had.has(outputId));
	const detached = [...had].filter((outputId) => !has.has(outputId));
	if (attached.length || detached.length) {
		lines.push(`${id}  outputs ${attached.length ? `+${attached.join(',')}` : ''}${attached.length && detached.length ? ' ' : ''}${detached.length ? `-${detached.join(',')}` : ''}`);
	}
	for (const field of ['name', 'networkId', 'dataType', 'version', 'errorHandling', 'blockDelay']) {
		if (!same(was[field], now[field]) && norm(was[field]) !== norm(now[field])) lines.push(`${id}  ${field}  ${fmt(was[field])} → ${fmt(now[field])}`);
	}
	for (const field of ['filterCode', 'functionCode', 'description']) {
		const left = String(was[field] ?? '');
		const right = String(now[field] ?? '');
		if (left !== right) lines.push(`${id}  ${field}  ${left.length} → ${right.length} chars`);
	}
	if (!same(was.startBlock, now.startBlock)) {
		lines.push(`${id}  startBlock ${fmt(was.startBlock)} → ${fmt(now.startBlock)} (cursor, not config)`);
	}
	return lines;
}

function byId(rows) {
	return new Map((rows ?? []).map((row) => [row.id, row]));
}
function norm(value) {
	return String(value ?? '').trim().toLowerCase();
}

function same(left, right) {
	return String(left ?? '') === String(right ?? '');
}
function fmt(value) {
	return value === undefined || value === null || value === '' ? '—' : String(value);
}

function counts(kind, before, after) {
	const created = [...after.keys()].filter((id) => !before.has(id)).length;
	const deleted = [...before.keys()].filter((id) => !after.has(id)).length;
	console.log(`  ${kind}: ${before.size} → ${after.size}   created ${created}   deleted ${deleted}`);
}

async function readSnapshot(file) {
	let raw;
	try {
		raw = await readFile(file, 'utf8');
	} catch (error) {
		fail(`could not read the baseline ${file}: ${error.message}`);
	}
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		fail(`${file} is not JSON: ${error.message}`);
	}
	if (!Array.isArray(parsed.feeds) || !Array.isArray(parsed.outputs)) {
		fail(`${file} is not an inspect snapshot (expected { feeds, outputs }); write one with --snapshot`);
	}
	return parsed;
}

function printTable(headers, accessors, rows) {
	if (!rows.length) {
		console.log('  (none)');
		return;
	}
	const cells = rows.map((row) => accessors.map((get$) => String(get$(row) ?? '')));
	const widths = headers.map((header, index) =>
		Math.max(header.length, ...cells.map((cell) => cell[index].length)),
	);
	const line = (values) => console.log(values.map((value, index) => value.padEnd(widths[index])).join('  '));
	line(headers);
	line(widths.map((width) => '-'.repeat(width)));
	for (const cell of cells) line(cell);
}

function fail(message) {
	console.error(`error: ${message}`);
	process.exit(1);
}

async function readHelp() {
	const fs = await import('node:fs/promises');
	const self = await fs.readFile(new URL(import.meta.url), 'utf8');
	return self.split('*/')[0].split('/**')[1].replace(/^ \* ?/gm, '');
}
