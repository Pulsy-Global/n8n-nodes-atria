/**
 * What the feed runtime actually hands to the filter code, per Data Type.
 *
 * These shapes are not a guess: they are the JSON the ingestor serialises for
 * each `AtriaDataType` (`Atria.Feed.Ingestor/Networks/Evm/Contracts/…`) —
 * `BlockWithTransactions` is `{ metadata, block }`, `BlockWithLogs` is
 * `{ metadata, logs }`, `BlockWithTraces` is `{ metadata, traces }`. `metadata`
 * (`networkId`, `blockNumber`, `isReorg`) exists in all three, so it says nothing
 * about which type a filter was written for; `block`, `logs` and `traces` do.
 *
 * The trigger uses this to refuse an activation whose filter code reads a part of
 * the payload the selected Data Type never delivers. Such a feed is not broken in
 * any visible way: it runs, `main(stream)` returns `null` for every block because
 * the property it reads does not exist, and the workflow simply never fires —
 * which is far harder to diagnose from the outside than an error at activation.
 */

/** Top-level properties of the object passed to `main(stream)`, per Data Type. */
export const STREAM_SHAPE: Record<string, readonly string[]> = {
	BlockWithTransactions: ['metadata', 'block'],
	BlockWithLogs: ['metadata', 'logs'],
	BlockWithTraces: ['metadata', 'traces'],
};

/**
 * Which Data Type is the only one that delivers a given top-level property.
 * Deliberately excludes `metadata`, which every type has.
 */
const STREAM_KEY_OWNER: Record<string, string> = {
	block: 'BlockWithTransactions',
	logs: 'BlockWithLogs',
	traces: 'BlockWithTraces',
};

/** A JavaScript identifier, which is all a regex can safely be built from. */
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

/**
 * Comments removed, strings kept. A filter that merely mentions another shape in a
 * comment (`// was stream.block.transactions`) must not read as a use of it. The
 * stripping is deliberately naive: a line lost to a `'…//…'` inside a string can
 * only ever hide a key, i.e. cost a report, never invent one.
 */
function withoutComments(code: string): string {
	return code.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

/**
 * Names the filter code receives its payload under. `main(stream)` is the
 * documented form and the one the templates use; a differently named parameter is
 * followed too, and `stream` is kept as an alias because filter code often carries
 * helper functions that name it directly.
 */
function parameterNames(code: string): string[] {
	const names = new Set<string>(['stream']);
	const patterns = [
		/function\s+main\s*\(\s*([^)]*)\)/g,
		/(?:const|let|var)\s+main\s*=\s*(?:async\s+)?(?:function\s*)?\(\s*([^)]*)\)/g,
		/(?:const|let|var)\s+main\s*=\s*(?:async\s+)?([A-Za-z_$][\w$]*)\s*=>/g,
		/main\s*[:(]\s*(?:async\s+)?(?:function\s*)?\(\s*([^)]*)\)/g,
	];
	for (const pattern of patterns) {
		for (const match of code.matchAll(pattern)) {
			const raw = (match[1] ?? '').trim();
			// A destructured parameter (`main({ block })`) is read by the destructuring
			// scan instead; there is no name to follow here.
			if (IDENTIFIER.test(raw)) names.add(raw);
		}
	}
	return Array.from(names);
}

/** The first bound name in a destructuring list: `{ logs }`, or `{ logs: all }`. */
function entryKey(list: string | undefined): string | undefined {
	for (const entry of (list ?? '').split(',')) {
		const key = entry.split(':')[0]?.trim();
		if (key && IDENTIFIER.test(key)) return key;
	}
	return undefined;
}

/**
 * Every top-level property of the payload the code touches: `x.logs`, `x?.logs`,
 * `x['logs']`, `const { logs } = x`, and a destructured `main({ logs })`. Anything
 * computed at runtime (`x[key]`) stays invisible here on purpose — the check must
 * only report a mismatch it is certain about.
 */
export function readStreamKeys(code: string): Set<string> {
	const keys = new Set<string>();
	const source = withoutComments(code);
	if (!source.trim()) return keys;

	for (const name of parameterNames(source)) {
		const dot = new RegExp(`\\b${name}\\s*\\??\\.\\s*([A-Za-z_$][\\w$]*)`, 'g');
		const bracket = new RegExp(`\\b${name}\\s*\\[\\s*['"]([^'"]+)['"]\\s*\\]`, 'g');
		// `[^{}]` so the match starts at the *inner* braces: a function body's opening
		// brace would otherwise swallow `const { logs } = stream` whole.
		const destructure = new RegExp(`\\{([^{}]*)\\}\\s*=\\s*${name}\\b`, 'g');

		for (const match of source.matchAll(dot)) keys.add(match[1] as string);
		for (const match of source.matchAll(bracket)) keys.add(match[1] as string);
		for (const match of source.matchAll(destructure)) {
			const key = entryKey(match[1]);
			if (key) keys.add(key);
		}
	}

	for (const match of source.matchAll(/function\s+main\s*\(\s*\{([^}]*)\}/g)) {
		const key = entryKey(match[1]);
		if (key) keys.add(key);
	}

	return keys;
}

/** What the check found wrong, phrased for an error message. */
export type FilterShapeMismatch = {
	dataType: string;
	/** Properties the code reads that this Data Type never delivers. */
	foreign: string[];
	/** The Data Type that would deliver them (for the first foreign key). */
	expected: string;
};

/**
 * Whether the filter code is written for a different Data Type than the one it will
 * run under.
 *
 * Only a *total* mismatch is reported: if the code touches anything the selected
 * type does deliver, the feed can produce results and the activation proceeds — the
 * case of deliberately defensive filters (`stream.logs ?? stream.block?.logs`).
 * Silence also covers code that reads nothing type-specific (`return stream;`),
 * which is valid under every type.
 */
export function detectFilterShapeMismatch(
	dataType: string,
	filterCode: string,
): FilterShapeMismatch | undefined {
	const shape = STREAM_SHAPE[dataType];
	if (!shape) return undefined; // an unknown type: no claim about its payload

	const keys = [...readStreamKeys(filterCode)];
	const foreign = keys.filter((key) => !shape.includes(key) && STREAM_KEY_OWNER[key]);
	if (!foreign.length) return undefined;

	const readsOwnShape = keys.some((key) => key !== 'metadata' && shape.includes(key));
	if (readsOwnShape) return undefined;

	return { dataType, foreign, expected: STREAM_KEY_OWNER[foreign[0] as string] as string };
}
