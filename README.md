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
