/**
 * Per-key in-process async mutex.
 *
 * The Atria Trigger can reach the same piece of external state twice at once —
 * the deferred registration loop alongside a manual "Execute workflow", or two
 * nodes in one workflow — and a check-then-POST across an `await` is not atomic.
 * Serialising by key closes that window inside a process. It does not claim
 * anything across instances (n8n in queue mode has several): there the name
 * lookup in front of every POST is what keeps duplicates out.
 */

const chains = new Map<string, Promise<unknown>>();

export async function withKeyLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
	const previous = chains.get(key) ?? Promise.resolve();
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const tail = previous.then(() => gate);
	chains.set(key, tail);

	await previous.catch(() => undefined);
	try {
		return await fn();
	} finally {
		release();
		// Drop the entry once we are still the tail (nobody queued behind us), so a
		// long-lived process does not accumulate keys.
		if (chains.get(key) === tail) chains.delete(key);
	}
}

/** Test seam: whether a lock chain is currently held for `key`. */
export function isKeyLocked(key: string): boolean {
	return chains.has(key);
}
