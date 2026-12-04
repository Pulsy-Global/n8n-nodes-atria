/**
 * Atria Cloud API model constants shared by both nodes and the shared services.
 */

/** `top` used by `loadOptions` loaders, which fetch in a single request. */
export const LOAD_OPTIONS_TOP = 200;

/** Atria feed data types. */
export const DATA_TYPES = ['BlockWithTransactions', 'BlockWithLogs', 'BlockWithTraces'];

/** Feed statuses that mean "already running" — `ensureStarted`/`pauseIfActive` then do nothing. */
export const ACTIVE_FEED_STATUSES = ['Running', 'Pending'];

/** Version stamped on feeds the Atria Trigger creates. */
export const CREATED_FEED_VERSION = '1.0';

/**
 * Prefix of the `description` an Atria Trigger writes into the feed it creates.
 * Doubles as the ownership marker: a node that lost its workflow static data
 * finds "its" feed again through this text, which is what keeps it from POSTing
 * a second feed under the same name. See `Shared/lib/feed-ownership.ts`.
 */
export const CREATED_FEED_MARKER = 'Created by n8n Atria Trigger';

/**
 * Prefix of the machine-readable ownership token inside that description (see
 * `Shared/lib/feed-ownership.ts`). Kept short and id-only so it survives a node
 * or workflow rename and stays readable when a user edits the prose around it.
 */
export const CREATED_FEED_TOKEN = 'n8n-atria';

/**
 * Error handling of trigger-created feeds: keep processing later blocks when the
 * filter code throws, instead of stopping the whole feed on the first bad block.
 */
export const CREATED_FEED_ERROR_HANDLING = 'ContinueOnError';

/** Default per-request delivery timeout for webhook outputs, in seconds. */
export const DEFAULT_TIMEOUT_SECONDS = 10;

/** `top` when searching outputs by exact name. */
export const OUTPUT_SEARCH_TOP = 50;

/** `top` when scanning feeds for one attached to a given output. */
export const FEED_LOOKUP_TOP = 100;

/**
 * `top` for the by-name feed lookup that guards `create` mode against duplicate
 * names. The `$filter` request needs no cap; this bounds only the degraded
 * `$search` fallback on deployments without `$filter` support.
 */
export const FEED_NAME_SEARCH_TOP = 100;

/**
 * Fallback network ids used when `GET /config/networks` is unavailable
 * (Bearer-only for API keys). Doubles as the supported-chains allowlist —
 * `NetworkService` filters live API results through these values, so this is
 * the single place to add or remove a chain.
 */
export const NETWORK_FALLBACKS: { name: string; value: string }[] = [
	{ name: 'Ethereum — Mainnet', value: 'ethereum-mainnet' },
	{ name: 'Ethereum — Sepolia', value: 'ethereum-sepolia' },
	{ name: 'Polygon — Mainnet', value: 'polygon-mainnet' },
];
