import type { FeedDto } from './dtos';
import { CREATED_FEED_MARKER, CREATED_FEED_TOKEN } from '../constants';

/**
 * Ownership of an Atria Trigger's self-created feed.
 *
 * The invariant this exists for: **an account must never hold two feeds with the
 * same name for the same trigger node.** A feed id kept in workflow static data
 * cannot guarantee it — n8n persists that map on activation and after production
 * executions, so a trigger that never delivers (or a deferred registration that
 * writes after activation) loses it, and every later activation would POST
 * another feed under the same name. Identity therefore also travels *in Atria*,
 * as a token inside the feed description, so a node with amnesia can recognise
 * the feed it made before.
 *
 * The token is built from ids (workflow id, node id) rather than names, so
 * renaming a workflow or a node does not orphan the feed.
 */

/** One trigger node, as far as feed ownership is concerned. */
export type FeedOwner = {
	workflowId: string;
	/** `INode.id` — stable across node renames; falls back to the node name. */
	nodeId: string;
	nodeName: string;
	workflowName: string;
};

/**
 * Machine-readable part of the feed description. Square brackets and `|` keep it
 * distinguishable from prose a user might type around it, and it stays well
 * inside the 500-character limit on `description`.
 */
export function feedOwnershipToken(owner: FeedOwner): string {
	return `[${CREATED_FEED_TOKEN} wf=${owner.workflowId || 'workflow'}|node=${
		owner.nodeId || owner.nodeName || 'node'
	}]`;
}

/** `MaxLength` on `CreateFeedDto.Description` server-side. */
const DESCRIPTION_LIMIT = 500;

/**
 * The full description written into a feed this node creates or adopts. The
 * prose part is what a human reads; the token at the end is what the node reads.
 * Workflow and node names are unbounded user text, so when the two together
 * would pass the API's 500-character limit, the prose is cut and the token — the
 * part ownership depends on — is kept whole.
 */
export function feedDescription(owner: FeedOwner): string {
	const token = feedOwnershipToken(owner);
	const prose = `${CREATED_FEED_MARKER} (workflow: ${owner.workflowName}, node: ${owner.nodeName})`;
	const room = DESCRIPTION_LIMIT - token.length - 1;
	if (room <= 0) return token.slice(0, DESCRIPTION_LIMIT);
	return `${prose.slice(0, room)} ${token}`;
}

/**
 * The pre-0.2.4 description, which carried no token and only the workflow name.
 * Feeds created by those releases are still adopted by name+marker match; the
 * exact comparison keeps a hand-written description from looking like ours.
 */
export function legacyFeedDescription(owner: FeedOwner): string {
	return `${CREATED_FEED_MARKER} (workflow: ${owner.workflowName})`;
}

/** Whether the description carries this node's token (any position). */
export function feedHasToken(feed: FeedDto, token: string): boolean {
	return (feed.description ?? '').includes(token);
}

/**
 * Whether a feed found by name belongs to this node: its own token, or the
 * legacy marker of this workflow from a release that had no token yet.
 */
export function feedBelongsToNode(feed: FeedDto, owner: FeedOwner): boolean {
	const description = feed.description ?? '';
	return (
		feedHasToken(feed, feedOwnershipToken(owner)) ||
		description.trim() === legacyFeedDescription(owner).trim()
	);
}

/** Case-insensitive name equality — the sense in which two feeds "have the same name". */
export function sameFeedName(a: string, b: string): boolean {
	return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/**
 * Stable ordering of same-name candidates: oldest first, id as the tie-break, so
 * the choice of which duplicate survives does not depend on which activation
 * happened to ask.
 */
export function oldestFirst(feeds: FeedDto[]): FeedDto[] {
	return [...feeds].sort(
		(a, b) =>
			String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) ||
			String(a.id).localeCompare(String(b.id)),
	);
}

/** The oldest of the given feeds, or `undefined` for an empty list. */
export function preferOldest(feeds: FeedDto[]): FeedDto | undefined {
	return oldestFirst(feeds)[0];
}
