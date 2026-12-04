# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow [semver](https://semver.org).

## [Unreleased]

## [0.2.4] - 2026-12-04

### Fixed

- **Atria Trigger: "Create New Feed" could no longer leave two feeds with the same name.**
  The feed id in workflow static data was the only memory of the feed a node created, and
  n8n persists that map on activation and after production executions — so a registration
  that ran in the background after activation, a workflow whose feed delivered nothing, or
  an import into a second instance lost it, and every later activation POSTed another feed
  under the same name. Reported as four identical feeds after a few publishes on n8n Cloud.
  `resolveFeed()` now asks Atria for the name on **every** create-mode activation and adopts
  what it finds; static data is a fast path rather than the guarantee. Feeds created by
  0.2.1–0.2.3 are adopted through the legacy `Created by n8n Atria Trigger (workflow: …)`
  description, so an account already holding strays converges on one feed.
- **Atria Trigger: teardown detached only the first feed on the output.** `deactivate()`
  used `findAttachedToOutput()`, which returns one match, so a leftover same-name feed kept a
  webhook output that was about to be deleted. `listAttachedToOutput()` detaches all of them.
- **Atria Trigger: a feed this node created could survive being left behind.** Two paths dropped
  `createdFeedId` while the feed kept running and stayed attached to this node's output — switching
  *Feed Source* to "An Existing Feed", and adopting a foreign name through the conflict option.
  Since the abandoned feed keeps the old name, no later by-name lookup reaches it, so nothing would
  ever stop it and it delivered beside the feed now in use (double events). Both paths now retire
  it: paused, never deleted, and reported in the log. Selecting the node's *own* feed under
  "Existing Feed" keeps the id, so teardown still pauses it.
- **Atria Trigger: an activation n8n thought was missing never got torn down.** `checkExists()`
  answered "not registered" whenever the feed was not this node's own — every adopt through
  *Feed Name Conflict*, and the existing-feed case with no state. n8n calls the delete hook only
  when that answer is "registered", so switching such a workflow off left its webhook output in
  Atria permanently, POSTing at a URL that no longer served the workflow. The answer now describes
  the **registration** (an existing output at the right URL) rather than the ownership, and reports
  "not registered" only when the node's parameters actually changed and `create()` has to re-resolve
  or rewrite something. Parameters are stored for adopted feeds as well, which also stops an adopted
  name being deleted and re-registered on every republish.
- **Atria Trigger: a failed activation could leave an output behind.** Validation happened after the
  first write: a missing feed selection, an unknown feed id or a rejected update in *An Existing
  Feed* mode threw without removing the output that had just been created, and n8n does not run the
  teardown hook after a failed activation. All create-mode parameters (name, network, start block,
  filter shape) are now checked **before** any request is sent, and every failure in the
  existing-feed path rolls back the output this activation created.
- **Atria Trigger: teardown after total amnesia left a self-created feed running.** With no
  registration state at all, `deactivate()` had no id to pause and deleted only the output, so the
  feed kept POSTing at a URL that no longer existed. It now recognises its own feeds among those
  attached to the output through the ownership token, pauses the ones nothing else consumes, and
  writes the recovered id back into static data.

### Added

- **Ownership token in the feed description** (`Shared/lib/feed-ownership.ts`):
  `[n8n-atria wf=<workflow id>|node=<node id>]`, built from ids so renaming the workflow or
  the node no longer orphans the feed. This is what a node with amnesia recognises its feed by.
- **`Options → Feed Name Conflict`** for the case where a name is held by a feed this node did
  not create: **Fail Activation** (default) stops with an error naming the feed id, network and
  status; **Use Existing Feed** attaches this output and leaves the other feed's filter code,
  network and cursor untouched. Neither creates a second feed. The policy also decides the narrow
  case where the foreign feed appears *between* the lookup and the create — the re-read inside the
  name lock hands it to the same code instead of refusing outright, so the answer does not depend
  on when the other writer got there.
- **Same-name writes are serialised in-process** (`Shared/lib/lock.ts`): a deferred
  registration retry running beside a second activation, or two nodes with one name, used to
  pass the same "no such feed" read and both POST. The lock re-reads inside itself.
- **The filter code is checked against the Data Type** (`Shared/lib/filter-shape.ts`). A feed whose
  filter reads a payload the selected type never delivers is not visibly broken: it runs, `main()`
  returns `null` for every block and the workflow never fires. The shapes are read off the ingestor
  contracts (`BlockWithTransactions` → `stream.block`, `BlockWithLogs` → `stream.logs`,
  `BlockWithTraces` → `stream.traces`, `stream.metadata` for all three), and create-mode activation
  now fails with the Data Type the code was actually written for, instead of writing that feed.
  Deliberately quiet about anything it cannot be certain of: a filter reading nothing
  type-specific (`return stream;`), one also reading its own shape (`stream.logs ?? stream.block…`),
  a computed key (`stream[key]`) or a comment naming another shape. Adoption through
  *Feed Name Conflict* is not checked — an adopted feed runs its owner's filter, not this one.
- **Unit tests for the lifecycle** (`test/trigger-feed-identity.test.mjs`, `npm run test:unit`):
  a fake `/feeds` + `/outputs` API with the OData queries and the `$search` fallback, driven by
  the real `TriggerRegistrationService`. Thirty-one cases: the reported four-publish sequence,
  concurrent activations, foreign names (including one that appears only in the re-read inside the
  name lock, under both conflict policies), legacy strays, the filter-shape report, and both cases
  from the n8n node review (a transient `checkExists()` failure and the deferred registration, each
  asserted to keep the retained id and end with one feed), plus the retire/teardown paths above.
- **`npm run atria:inspect`** (`scripts/inspect-atria.mjs`): a read-only account report — feeds,
  outputs, duplicated names with the feed 0.2.4 would adopt, per-feed filter/Data Type verdicts,
  idle outputs nothing delivers to, and whether the deployment answers `$filter`. The request helper
  only issues GETs. Written because a duplicate-feed report cannot be reproduced from the workflow
  JSON: the answer lives in the account. `--snapshot <file>` plus a later `--baseline <file>`
  prints everything a run changed — feeds/outputs created or deleted, status transitions, output
  attach/detach, configuration drift — and exits 1 when a feed reappeared under a name the snapshot
  already had, which is how the fix is checked on a Cloud instance without access to its logs.
- **A live HTTP harness for the shipped node** (`test/node-live-lifecycle.test.mjs`, sixteen cases):
  two real servers — one speaking the Atria REST surface (`MaxLength(255)` names, `MaxLength(500)`
  descriptions, `$filter` evaluation with the OData quote escape, the save-time probe of the webhook
  URL), one playing an n8n instance (production route served only while the workflow is active, the
  node's own `webhook()` handler running deliveries, static data persisted the way n8n persists it) —
  driven through `webhookMethods` with parameters resolved by n8n's `NodeHelpers`, so the descriptor
  defaults and hidden parameters behave as they do in a real instance. Beyond the fake-API suite this
  covers what a unit test cannot: the default `BlockWithLogs` the cloud workflow inherited, names
  that need escaping over the wire, the 500-character description, Atria's probe versus a delivery,
  "Listen for Test Event", and the four duplicate feeds of an older release converging on one.
  Each guarantee was checked by re-breaking it: seven regressions injected into `dist/` (drop the
  by-name read, stop escaping the OData literal, disable the Data Type check, skip the truncation,
  detach only the first feed on teardown, retire nothing, validate after the write) each failed the
  scenario that depends on it.

### Notes

- Packaging: `CHANGELOG.md` now ships inside the tarball, `bugs` points at the GitHub tracker, and
  `package-lock.json` carries the package version instead of a stale one. The published payload is
  otherwise unchanged: `dist/`, `examples/`, `README.md`, `LICENSE.md`.
- Duplicates are never deleted, only adopted (oldest) and paused when nothing else consumes
  them; a stray serving another output is reported in the activation log instead, so a second
  environment on the same Atria account is not silently stopped.
- Two *different n8n instances* can still each create a feed if they activate in the same
  instant: the lock is per process and Atria enforces no name constraint. The next activation
  converges them. A unique index on `(userId, name)` in Atria Cloud would make it impossible
  rather than self-correcting.

## [0.2.3] - 2026-12-02

### Changed

- **Entity selection switched to n8n's Resource Locator component.** The Feed, Output and
  Library Template pickers (action node and trigger) are now single-mode `resourceLocator`
  parameters: the id (a UUID, validated by the editor) is typed or expressed directly — the
  searchable "From List" dropdown is gone — along with all of its scaffolding (the
  `methods.listSearch` handlers, the list-search paging factory, the per-service `searchPage()`
  methods) — since it added a whole-UI round-trip on every
  credential change without a benefit over the dashboard's copy-id flow. The old
  "By ID / From List" string parameters (default = paste a GUID) are gone; values resolve to
  the plain id at runtime.
- **`Simplify` switch on every operation returning a full resource.** Feed Get/Get Many/Get
  Results/Update/Start/Pause, Output Get/Get Many/Create/Update and Library Get/Get Many accept
  *Simplify* and return a ≤10-field shape: multi-KB filter/function code, delivery plumbing and
  output `config.headers` (custom secrets) are dropped; the Output response is flattened to
  url/method/timeout. Default off — existing workflows keep the raw data.

### Fixed

- **Atria Trigger: a transient `checkExists()` error could still duplicate the self-created
  feed.** Its catch-all wiped the whole registration state — including the `createdFeedId`
  that `deactivate()` retains on purpose — so a 5xx or a deleted output made the next
  activation create a second feed. The error path now goes through the same
  `clearRegistrationState()` as teardown: it drops everything else but keeps the id.
- **Atria Trigger: the deferred registration could no longer be stopped.** Publishing and
  deactivating within the retry window (~30 s) let the background loop create the webhook
  output and start the feed *after* teardown — an orphan nothing would ever clean up. The
  loop is now keyed by workflow+node and cancelled from `delete`, both between attempts and
  after the in-flight probe.
- **Atria Trigger: deactivation is best-effort.** A failing feed lookup or output delete no
  longer aborts `webhookMethods.delete` (the failures are logged; a 404 counts as done), and
  a failed `Start` after feed creation rolls the just-created output back.
- **Documentation drift.** Removed the dangling "Feed → Create From Library" hint (the operation
  was retired in 0.1.4), dropped README rows advertising example workflows that never shipped,
  and corrected the trigger sections that contradicted the actual test-webhook behavior
  (n8n *does* run the lifecycle for manual executions; the node itself skips Atria registration
  for the one-shot test URL).

## [0.2.2] - 2026-11-30

### Added

- **Workflow documentation as a build stage.** `scripts/workflow-docs-stage.mjs` owns the
  workflow's `description` and the per-node `notes`, so a rebuild can no longer silently drop
  either. The description states that the ERC-20 feed creation code ships with the workflow (the
  trigger creates and starts the feed itself) and prints the exact payload every stage below it
  reads — `contract`, `from`, `to`, `rawAmount`, `network`, `txHash`. Note: only applied to a node
  that has none, so anything typed on the canvas survives.
- **`wf:example`** (`scripts/export-example-workflow.mjs`): writes the pending graph to
  `examples/atria-large-erc20-transfers-digest-workflow.json` with every instance-specific value
  redacted (credential ids, the spreadsheet id including the `cachedResultUrl` links, the Telegram
  chat id) and refuses to write if any of them survives.

- **Workflow tooling** (`wf:pull` / `wf:build` / `wf:export` / `wf:apply`): the reference
  workflow is refactored into `workflows/*.json` instead of the n8n editor, and the graph is read
  through n8n's own CLI export — never by opening `~/.n8n/database.sqlite` from the host, which
  corrupts the container's WAL view over the macOS bind mount.
- `tg:chat-id` (`scripts/telegram-chat-id.mjs`): reads the token from `TELEGRAM_BOT_TOKEN` and
  lists the chat ids the bot can actually write to, via read-only `getMe`/`getUpdates`.

### Fixed

- **Atria Trigger: the deferred registration path ignored the retained feed id.**
  `deactivate()` deliberately keeps `createdFeedId` in workflow static data so a re-activation
  reuses the same self-created feed (the behavior documented in 0.2.1), but the background
  registration path (`scheduleRegistration` → `registerAtria`) was invoked without that state,
  so every deferred re-activation created a *new* feed and orphaned the paused one.
  `registerAtria` now reads the registration state from static data itself, and teardown clears
  every other create-mode key (`feedId`, `outputId`, `url`, `createdFeedConfig`), retaining only
  `createdFeedId` — with a comment recording why.
- **Hourly digest: `[undefined] P1 · [undefined] P2`.** The Telegram template came from the
  reference, whose window node publishes severity counters; this port published money bands named
  `mega`/`large`/`medium`/`gate`. `Last Hour Events` now also derives `p1`/`p2`/`p3` using the
  reference's `Classify & Score` thresholds, from the columns the ledger really carries.
- **Hourly digest: Telegram 400 `can't parse entities`.** With an empty *Additional Fields*, n8n's
  Telegram node sends `parse_mode: Markdown` (legacy), where every `*` the model emits opens an
  italic entity; an odd count is a hard rejection. The digest node is now set to `HTML` and the
  model's free text is escaped (`&`, `<`, `>`) with `*`/`-` bullets converted to `•`. `chatId` and
  credentials are never rewritten.
- **Builder: a rebuild deleted the canvas tail.** `mergeBranch` now treats everything below
  `Last Hour Events` as canvas-owned: it neither resurrects nodes that were deleted nor orphans
  ones that were added, and it preserves live `id`/`position` while owning node parameters.

## [0.2.1] - 2026-11-09

### Added

- **Atria Trigger: "Create New Feed" feed source.** *Feed Source → Create New Feed* adds *Feed
  Name*, *Network*, *Data Type*, *Filter Code* (JavaScript, edited in the node) and *Start From*
  (*Latest Block*, the default, or *Specific Block* with the block number). On activation the node creates its webhook output, creates the feed with those
  parameters, attaches the output and starts the feed. Re-activating after a parameter change
  writes the new values into the same feed instead of creating a duplicate, and deactivation
  pauses (never deletes) the self-created feed. Created feeds are written with
  `ContinueOnError` handling, no transform function, no end block and no block delay, since
  those have no node parameter.

### Changed

- The trigger's `Feed` parameter is now shown for *Feed Source → Existing Feed* only. Existing
  workflows keep working unchanged: the new `feedSource` parameter defaults to "Existing Feed".

### Removed

- The stale "Known limitations (v0.1)" heading in the README now describes the current state.

## [0.2.0] - 2026-10-05

### Added

- **Demo workflow shipped with the package.** `examples/atria-demo-workflow.json` is now
  included in the npm tarball (`files` → `examples`). After installing the community node it is
  available at `~/.n8n/nodes/node_modules/n8n-nodes-atria/examples/atria-demo-workflow.json`
  and can be imported via *Workflows → Import from File*.

### Changed

- The demo workflow now mirrors the current node set (manual trigger → Get feed; Atria Trigger
  → Edit Fields → HTTP Request) and ships with placeholders instead of real values
  (`REPLACE_WITH_CREDENTIAL_ID`, `REPLACE_WITH_FEED_UUID`, `REPLACE_WITH_YOUR_TOKEN`).

## [0.1.4] - 2026-10-05

### Removed (breaking)

- **Atria Trigger: "Create new feed" and "Create from library" feed sources.** The trigger now
  only attaches to an **existing feed**, selected by search or by pasting its UUID. The
  `feedSource` parameter and all `create*` / `lib*` parameters are gone; workflows that used
  those modes must select a feed UUID after upgrading. Feeds are created and configured in the
  Atria dashboard.
- **Atria node: Feed › Create and Feed › Create From Library operations.** All other feed
  operations (list, get, update, delete, start, pause, test, get results) are unchanged.
- Internals: the shared create-body builders and the now-unused feed create/start-on-registration
  lifecycle code.

### Changed

- On deactivation the trigger only detaches and deletes its own webhook output; it never
  pauses or otherwise modifies the feed.

## [0.1.3] - 2026-10-01

### Added

- **Atria Trigger: "Create From Library" feed source.** With *Feed Source → Create From
  Library* the trigger clones a feed library template (with `Filter Config` /
  `Function Config` JSON parameters), starts the clone on activation and reuses it on later
  activations; switching the selected template re-clones and pauses the superseded feed.
  A feed created this way is still only paused, never deleted, on deactivation.

### Changed

- Community-node verification tooling: `npm run lint` / `npm run lint:fix` via
  `n8n-node` (`@n8n/node-cli`), `npm run test` = build + lint, `eslint.config.mjs` with
  n8n's official community-node rules.
- All lint findings from `@n8n/scan-community-package` fixed: `peerDependencies`
  (`n8n-workflow`), credential icon + "Test" endpoint, `NodeApiError`/`NodeOperationError`
  wrapping, `sleep` instead of `setTimeout`, dynamic-option parameter naming
  ("… Name or ID") descriptions, `NodeConnectionTypes.Main`, `usableAsTool` on the
  action node.

## [0.1.2] - 2026-10-01

### Fixed

- Entity ids from the typed "By ID" parameter mode are now URL-encoded when interpolated into
  API paths, so a value like `../../admin` (or one containing `/ ? #`) can no longer reshape
  the request.
- Exact-output/feed lookups (`findByName`, `findAttachedToOutput`) use a server-side OData
  `$filter` instead of scanning only the first page client-side — on accounts with more
  resources than the page size, trigger activation could create duplicate outputs or miss an
  existing feed attachment. Deployments that reject `$filter` fall back to the previous
  search/top query automatically.
- The trigger's deferred registration retry loop is sequential; a slow probe+register attempt
  could previously overlap with the next timer tick and register the output/feed twice.

### Changed

- Internals: layered architecture (shared per-model services, typed operation registry,
  trigger lifecycle services) and TypeScript `strict` mode with real response DTOs replacing
  pervasive `any` and double casts.
- The action node's Network dropdown now falls back to the bundled network list when the API
  is unreachable (previously trigger-only), and both nodes label entries with the environment id.

## [0.1.1] - 2026-09-29

### Changed

- No functional changes. Released through the GitHub Actions publish workflow so the package
  carries npm provenance (attestation from the CI run instead of a local machine).

## [0.1.0] - 2026-09-29

### Added

- **Atria node** with feed, output and library resources:
  - Feed: list, get, create (custom filter/function code), create from library, update, delete,
    start, pause, test (dry-run against a block), get results.
  - Output: list, get, create/update/delete webhook outputs (URL, HTTP method, custom headers, timeout).
  - Library: list templates and read a template's `filterConfig`/`functionConfig` shapes.
- **Atria Trigger** node that receives feed results and starts the workflow. On activation it creates
  a dedicated webhook output pointing at the workflow and attaches it to the selected feed; on
  deactivation it detaches and deletes it.
- **Atria API credential** (`X-API-KEY` header + configurable base URL).
- Searchable "By ID / From List" dropdowns backed by the Atria REST API (feeds, outputs, libraries,
  tags, networks).
- Local development setup documented (Docker bind-mount into `~/.n8n/nodes/node_modules`).
