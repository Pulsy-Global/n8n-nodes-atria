# n8n-nodes-atria

[Atria](https://atria.pulsy.app) community nodes for [n8n](https://n8n.io): manage blockchain data
feeds, and let feed results start your workflows.

**Atria** is a platform for building and deploying blockchain data feeds — small modules that
extract specific data from blockchain blocks and stream it to your chosen destinations.

## Nodes

### Atria (action node)

| Resource | Operations |
| --- | --- |
| **Feed** | list, get, update, delete, start, pause, test (dry-run on a block), get results |
| **Output** | list, get, create webhook output, update, delete |
| **Library** | list templates, get template (includes `filterConfig`/`functionConfig` shapes) |

Feed / Output / Template are selected by id (n8n resource-locator fields with UUID validation —
copy the id from the Atria dashboard). Every operation that returns a full resource
offers a **Simplify** switch that trims the response to the few fields workflows actually read
(the multi-KB filter/function code and delivery plumbing are dropped).

Feeds are created in the [Atria dashboard](https://atria.pulsy.app) — or inline by the Atria
Trigger's *Feed Source → Create New Feed* mode. The action node manages existing feeds, their
outputs and the template library.

### Atria Trigger (webhook trigger)

Starts the workflow whenever an Atria feed delivers a new result.

**Feed Source → Existing Feed** attaches to an existing feed (entered by id). On **activation**
the node automatically:

1. creates a dedicated webhook output pointing at the workflow's production webhook URL;
2. attaches it to the selected feed (existing outputs are preserved);

On **deactivation** it detaches and deletes the output again. The feed itself is never
modified otherwise, and never started or paused from here.

**Feed Source → Create New Feed** lets you define the feed inline instead: *Feed Name*,
*Network*, *Data Type*, *Filter Code* (JavaScript run against each block — return the data
to deliver, or `null` to skip) and *Start From*, either *Latest Block* (default) or
*Specific Block* for a backfill. On activation the
node creates the webhook output, creates the feed with that code, attaches the output and
starts the feed. Re-activating after editing the parameters updates the same feed (keeping
its cursor); on deactivation the feed is paused but never deleted. Created feeds use
`ContinueOnError` handling, so a block the filter code throws on does not stop the feed.

**A feed name is exclusive to the node that took it.** Before creating anything, an
activation asks Atria for a feed with that name and adopts what it finds, so republishing,
restarting the instance or losing workflow static data can never leave two same-name feeds
behind. Ownership travels in the feed's `description` as a token —
`Created by n8n Atria Trigger (workflow: …, node: …) [n8n-atria wf=<workflow id>|node=<node id>]`
— built from ids, so renaming the workflow or the node does not orphan the feed. If the name
is held by a feed this node did not create, activation stops with an error naming it; set
*Options → Feed Name Conflict* to **Use Existing Feed** to share that feed on purpose (the
node attaches its output and leaves its filter code, network and cursor alone). The same
decision covers a feed that takes the name *while* the activation is running — the second
look-up under the name lock goes through the option too, so the outcome does not depend on
timing. Duplicates
left behind by older releases are not deleted: the oldest is adopted and the rest are paused
when nothing else consumes them, otherwise they are reported in the activation log.

**Data Type decides what `main(stream)` receives**, and an activation checks the filter code
against it: `BlockWithTransactions` → `stream.block` (transactions, withdrawals, block header),
`BlockWithLogs` → `stream.logs`, `BlockWithTraces` → `stream.traces`, and `stream.metadata`
(`networkId`, `blockNumber`, `isReorg`) for all three. A filter that reads only a part the selected
type never delivers — the usual `stream.block.transactions` under the default `BlockWithLogs` —
would produce a feed that runs happily and returns `null` forever, so the node refuses to create or
rewrite it and says which Data Type the code was written for. Filters that touch nothing
type-specific (`return stream;`) or both shapes (`stream.logs ?? stream.block.logs`) activate as
they are.

Each trigger item contains the delivery payload:

```json
{
	"feedId": "…",
	"data": { "…your feed output…" },
	"blockNumber": "21000001",
	"isTestExecution": false,
	"deployId": "…",
	"dataSizeBytes": 123
}
```

Enable *Options → Include Delivery Headers* to also expose the `X-Atria-Feed-Id` /
`X-Atria-Test-Execution` headers on the item.

## Upgrading to 0.2.4

Nothing in the parameters changed shape, so existing workflows load as they did. Four visible
behaviour changes, all in the trigger's activation:

- **Same-name feeds converge on the next activation.** If the account holds duplicates under the
  node's feed name — the usual result of republishing on 0.2.1–0.2.3, where the background
  registration lost the feed id — the oldest is adopted and the others are **paused**, not deleted.
  A duplicate that also serves another workflow's output is left running and only reported in the
  activation log, so a second environment on the same account is not silently stopped. Expect the
  executions to go from one-per-block-per-duplicate to one per block.
- **A misconfigured Data Type now fails the activation** instead of creating a feed that returns
  `null` for every block. If the workflow used to trigger nothing, this is why: the error names the
  Data Type the filter was actually written for.
- **A name held by somebody else's feed fails the activation** rather than creating a second feed
  under it. Choose *Options → Feed Name Conflict → Use Existing Feed* to share it deliberately.
- **An activation that fails leaves nothing behind.** All parameters are validated before the first
  request, and the existing-feed path deletes the output it had just created when the feed step
  fails. Outputs left over from earlier failed activations are not reclaimed automatically — one
  manual delete in Atria per stale output, or `npm run atria:inspect` lists them.

After updating the package, reactivate (unpublish/publish) each workflow that uses the trigger: the
new code loads when n8n (re)builds its node registry, which a self-hosted instance does on restart
(or via `POST /rest/dev/reload`) and a Cloud instance does when the update finishes — if the node
still shows the old parameters there, restart the instance from the Cloud dashboard.

To check an instance whose logs you cannot read, compare the account before and after:

```sh
# before republishing
ATRIA_API_KEY=… npm run atria:inspect -- --snapshot /tmp/before.json
# after — exit 1 means a duplicate name came back
ATRIA_API_KEY=… npm run atria:inspect -- --baseline /tmp/before.json
```

## Setup

1. In the Atria dashboard, create an **API key** (Account → API Keys) with the scopes you need:
   `feeds.read`, `feeds.manage`, `outputs.read`, `outputs.manage`.
2. In n8n, create a credential of type **Atria API**:
   - *API Key*: the key from step 1 (sent as `X-API-KEY` header)
   - *Base URL*: `https://atria.pulsy.app/api` (production) or `https://atria-dev.pulsy.works/api` (development)

> **Note for the trigger:** your n8n instance must have a reachable *Webhook URL* configured
> (Settings → n8n hosting), because Atria delivers results to it over the public internet.
> Self-hosted n8n behind a tunnel works too (e.g. Cloudflare Tunnel / ngrok for evaluation).

## Quick start: "alert me on big USDT transfers"

1. In the Atria dashboard, create (or note the id of) the feed you want to listen to — e.g. an
   ERC-20 large-transfers feed.
2. Add the **Atria Trigger** node and enter that feed's id in the *Feed* field (copy it from
   the dashboard URL or the feed's detail page).
3. Activate the workflow — the node wires a webhook output onto the feed for you.
4. Connect the trigger to Slack / Telegram / HTTP Request / whatever you like.

Every matching blockchain event now runs the workflow.

> A complete importable scenario ships with the package:
> `examples/atria-large-erc20-transfers-digest-workflow.json` (see the next section).

## Full workflow example

Importable, template-ready graph with sticky-note setup docs (`examples/description.md`):

| Workflow | File | Pattern |
| --- | --- | --- |
| 🐋 Large ERC-20 Transfers Digest | `examples/atria-large-erc20-transfers-digest-workflow.json` | created ERC-20 feed → valuation + safety + labels → Sheets ledger → hourly AI digest → weekly archiving |

It assumes the feed fields from the ERC-20 transfers example (`from`, `to`, `amount`,
`tokenSymbol`, `txHash`) and marks every user-specific value as `REPLACE_WITH_*`. It also uses
Google Sheets, Telegram and the AI Agent (langchain) nodes, so those must be available in your
n8n instance (or delete those branches after import).

## Recipes with the action node

- **Delivery audit**: *Feed: Get Results* on a production feed to inspect recent payloads without
  wiring a workflow.
- **Run-window control**: Schedule → *Feed: Start* in the morning → *Feed: Pause* at night, with a
  *Feed: Get* in between to log the status.
- **Safe code iteration**: *Feed: Test* against one block with `executeOutputs: false` before
  applying the codes to your feed in Atria.
- **Custom delivery endpoints**: *Output: Create* (e.g. pointing at webhook.site while
  debugging) → *Feed: Update* with *Replace Outputs*.

## Local development (running this package in n8n)

`~/.n8n` is **created automatically by n8n on first start** — you don't make it yourself.
The fastest loop is Docker with your working tree bind-mounted as a custom-node package:

```bash
mkdir -p ~/.n8n/nodes/node_modules
cd ~/Projects/n8n-nodes-atria && npm install && npm run build

docker run -d --name n8n-atria-dev -p 5678:5678 \
  -e N8N_DEV_RELOAD=true \
  -v ~/.n8n:/home/node/.n8n \
  -v ~/Projects/n8n-nodes-atria:/home/node/.n8n/nodes/node_modules/n8n-nodes-atria \
  docker.io/n8nio/n8n:latest
```

n8n's `CustomDirectoryLoader` picks up everything in `~/.n8n/nodes/node_modules/` at startup —
no npm publish, install, or `npm link` needed. With `N8N_DEV_RELOAD=true` the node descriptions
hot-reload when you rebuild (`npm run dev` = tsc watch; run `npm run build` once more after
touching `.svg` files so postbuild copies them into `dist/`).

Verify the package registered:

```bash
docker exec n8n-atria-dev n8n export:nodes --output=/tmp/nodes.json
docker exec n8n-atria-dev grep -o 'n8n-nodes-atria[a-zA-Z.]*' /tmp/nodes.json | sort -u
# → n8n-nodes-atria.atria / n8n-nodes-atria.atriaTrigger
```

Then open http://localhost:5678, create the owner account, and search the node palette for "Atria".

If you prefer running n8n via npm on the host instead of Docker (`npx n8n`), the classic
`npm link` flow works too — but the Docker image may fail to build native deps on very new
Node versions, which is why Docker is the recommended path here.

## Testing the trigger end-to-end

- `npm run atria:inspect` prints a **read-only** report of the Atria account
  (`ATRIA_API_KEY=… npm run atria:inspect -- --name n8n`): feeds, outputs, which names are
  duplicated, which feed a 0.2.4 node would adopt and pause, whether a feed's filter code can
  return anything for its Data Type, and whether the deployment answers `$filter`. It refuses any
  method other than GET, so it cannot change anything.
- To verify a run on an instance whose logs you cannot read (a Cloud instance), snapshot the
  account before and diff it after:

  ```sh
  ATRIA_API_KEY=… npm run atria:inspect -- --snapshot /tmp/before.json
  # publish / republish / reactivate the workflow
  ATRIA_API_KEY=… npm run atria:inspect -- --baseline /tmp/before.json
  ```

  The diff lists feeds and outputs created or deleted, status transitions, output attach/detach and
  any configuration drift, and **exits 1** if a feed appeared under a name the snapshot already had
  — the duplicate-feed regression as a command with an exit code.
- `npm run test:unit` drives the registration lifecycle against a fake `/feeds` + `/outputs`
  API — including the cases that used to duplicate a feed (republish with no static data,
  concurrent activations, foreign names, legacy strays).
- `npm run build && node --test test/node-live-lifecycle.test.mjs` runs the **compiled node**
  against two real HTTP servers — an Atria REST stand-in (its `MaxLength` limits, `$filter`
  evaluation, the save-time probe of the webhook URL) and an n8n stand-in (the production route is
  served only while the workflow is active, deliveries run the node's `webhook()` handler, static
  data follows n8n's persistence, so a background registration's writes are lost). Five publishes
  with that failure mode still leave exactly one feed and one output.
- Production mode: activating the workflow registers the output automatically (check the feed's
  outputs in the Atria dashboard afterwards).
- Test mode ("Listen for test event"): the node deliberately registers **nothing** in Atria for
  the one-shot `webhook-test/...` URL — Atria's save-time probe would consume the single waiting
  slot, and the URL expires seconds later. While the node is listening, post a sample payload to
  the test URL to inspect the item shape, e.g.:

  ```bash
  curl -X POST -H 'Content-Type: application/json' \
    -d '{"feedId":"…","data":{"from":"0x…","amount":"1500"},"blockNumber":"21000001","isTestExecution":true}' \
    "<the webhook-test URL shown in the node>"
  ```

  The exception: if *Options → Delivery URL* points at an external URL, the node does register
  that URL even for a test execution (and cleans it up when the test ends).

## Known limitations

- Only webhook outputs can be created (Atria currently delivers to webhook targets only).
- Created feeds are configured from the trigger's minimal parameter set — networks come from
  `GET /config/networks` and fall back to the bundled list when that endpoint rejects API keys.
- No HMAC signing of deliveries yet (Atria doesn't sign webhook payloads). Use a custom header as a
  shared secret and verify it downstream if you need authentication.
- Test mode ("Listen for test event") registers nothing in Atria unless *Options → Delivery URL*
  points outside this n8n instance. See "Testing the trigger end-to-end" above.

## License

MIT © 2026 Pulsy Labs LLC — see [LICENSE.md](LICENSE.md).

This package talks to Atria over its public REST API and contains no Atria server code, so the
node's license is independent from the Atria platform license.
