# RAG: tenant document memory (rag-api module)

How a spoke's documents become searchable for its agents, and how to add a source, resync,
read the eval, and fix the common failures. Design: `docs/prd/rag-platform-prd.md` (v0.2),
plan `docs/plan/rag-platform-plan.md` (v0.3). Current acceptance: [2026-10-01 fleet audit](../status/2026-10-01-rag-platform.md).

Verified on: tenant-a (canary), 2026-09-27. rag-indexer 0.4.1 digest
`sha256:efe2306c473d53d0dab70f088ec489b653bf13802af270622342ec01b7427494`;
Documents telemetry verified through sidecar, Control API and Pulse.

## 1. The pieces

| Piece | Where | What it does |
|---|---|---|
| `rag-api` 0.4.x | `services/rag-api`, module `modules/rag-api` | Per-tenant Postgres + pgvector (schema v3). `/search` v2 is hybrid: vector plus IDF-weighted lexical, weighted RRF (lexical weight 0.5, k=60), optional rerank through LiteLLM `/rerank`, a cap of 3 chunks per document, filters, and citations. Also `/status`, `/eval/*` and `/maintenance/purge-unembedded`. |
| `rag-indexer` 0.4.x | `services/rag-indexer` | One image for every source. `gcs` reads the docs bucket. `fireflies`, `sharepoint` and `gdrive` are governed connectors. It also runs the nightly eval (`src/eval.js`) and uses chunker v2 (heading paths, whole tables, a `Title > Section` header, pages). |
| `parse` | `services/parse` | Docling: PDF text plus OCR, DOCX, PPTX, XLSX and images to markdown by page. It runs as a native sidecar of the indexer and connector Jobs (`indexer.parse.enabled`). |
| `rag-mcp` 0.2 | `services/gateway-image/tools/rag-mcp.py` | The agents' tools: `rag_search` (filters, citations), `rag_fetch_document` and `rag_list_documents`. The tool description lists the tenant's collections. |
| Skill | agent-packs `spoke-base/skills/rag-search` 2.0.0 | Keep exact terms, judge hits by their content, fetch before quoting, cite, and never claim a source the tenant does not have. |
| Rerank | fleet `bootstrap/values/llm-proxy.yaml` `semantic-ranker` → `vertex_ai/semantic-ranker-default@latest`. Terraform: `discoveryengine.googleapis.com` and `roles/discoveryengine.viewer` on `llm-proxy@` | Tenant keys need `semantic-ranker` in their model list (`policies/model-allowlist.yaml`, then the key sync). |

Collections: `docs` (the bucket), `drive`, `sharepoint`, `meetings` (Fireflies), and
`conversations`. `conversations` is opt-in and only searched when a request names it.

## 2. Turning features on for a spoke (fleet `spokes/<slug>/modules.yaml`, rag-api `values`)

```yaml
rerank: { provider: litellm }          # needs semantic-ranker on the tenant key
indexer:
  parse: { enabled: true }             # + parseImage (chart default once pinned)
connectors:
  fireflies: { enabled: true, sinceDays: 90 }
  sharepoint: { enabled: true, sites: "https://<tenant>.sharepoint.com/sites/<site>" }
  gdrive: { enabled: true }
embedding: { taskTypes: false }        # true re-embeds the corpus (embed profile changes)
maintenance: { purgeUnembedded: false }  # true once: the verify hook purges legacy NULL-vector rows
```

A connector needs the tenant registered for that server on the hub (fleet `hub/values.yaml`
`governedGateway.tenants.<slug>.servers`) and the server's `int--<server>--<slug>--*` secrets. The
module reads only `tenant--<slug>--CONTROL_API_TOKEN`, and uses it to mint the tenant JWT. Drive
uses the governed `gdrive_download_file` read tool for bounded binary downloads. Google Sheets and
Slides export as XLSX/PPTX; PDFs, Office files and images pass through the parse sidecar. Listings
follow `nextPageToken`, and reconciliation runs only after a complete crawl.

## 3. Operations

| Task | Command (tenant namespace `spoke-<slug>`) |
|---|---|
| Force an index run | `kubectl -n spoke-<slug> create job --from=cronjob/rag-indexer rag-indexer-manual-$(date +%s)` |
| Resync one connector | `kubectl -n spoke-<slug> create job --from=cronjob/rag-connector-<source> rag-connector-manual-$(date +%s)` |
| Run the eval now | `kubectl -n spoke-<slug> create job --from=cronjob/rag-eval rag-eval-manual-$(date +%s)` (seeds a synthetic golden set when the tenant has none) |
| Read results | Job logs: `gcs: indexed= skipped= unchanged= reconciled=`, `skip <path>: <reason>`, and `rag.eval.run` lines with recall@5, MRR and p95 per configuration |
| Status | `GET /status` (sidecar telemetry `body.documents`): collections, sources (`sync_state`), and the last eval runs |
| Re-embed after a model or task-type change | Nothing to run. The next index run re-embeds every document whose `embed_profile` differs. |

Acceptance evidence must include the connector Job's final count line, `/status` source state, a
collection-filtered retrieval that names the intended document, and the governed-gateway read-tier audit.
For an incremental check, run the connector again and confirm unchanged content is not re-embedded and
reconciliation remains guarded when the listing is empty, partial or truncated.
For a scheduled full connector crawl, an unavailable index listing, failed provider read, failed ingest,
or failed orphan deletion fails the source report and leaves `last_ok_at` unchanged. Inspect
operational `skip_reasons` and `reconcile_failed` before treating a completed Job as coverage evidence.

Curated eval questions: a content repo file `documents/rag-eval.yaml`
(`questions: [{question, expected: <path under documents/>}]`), loaded as origin `curated`.

## 4. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Indexer Job never starts; the parse sidecar fails its startup probe with 404 | An `httpGet` probe with `host: 127.0.0.1` targets the node (fixed in #402) | Use chart ≥ `0.0.0-dev.20260927043857` |
| `skip <file>: ocr_empty` | Scanned page or photo with no text after OCR | Expected for photos. For a real document, check the scan quality. |
| `skip <file>: invalid_document` | Downloaded DOCX bytes cannot be decoded by the local ZIP/XML extractor | Inspect the source document; the full crawl records the skip without treating it as a provider outage. |
| `skip <file>: parse_timeout` | The local Docling conversion exceeded its per-document deadline | The source read succeeded; inspect the file and parser limits, then decide whether to retry with a larger budget. |
| Connector Job pod is preempted (`DisruptionTarget: PreemptionByScheduler`) | `safe-to-evict=false` only blocks autoscaler eviction, not scheduler preemption | The connector chart allows one Job retry by default; verify the replacement pod completes and `/sync.last_ok_at` advances before counting the run. |
| `skip <file>: over_size` (gdrive) | File or export exceeds the worker/server download byte cap (default 25 MiB) | Expected bounded skip; review the source or raise both caps deliberately. This is separate from the parser memory/size cap. |
| `skip <file>: binary_not_exported` (gdrive) | The deployed mcp-gdrive lacks `gdrive_download_file`, or Drive cannot export the file | Upgrade the server, confirm the governed policy exposes the tool, then rerun the connector |
| `rerank_error` in `retrieval` | LiteLLM `/rerank` failed or the key lacks `semantic-ranker` | Sync the key allowlist. Search falls back to the fused order. |
| A connector fails with `mcp-token mint -> HTTP 401` | `tenant--<slug>--CONTROL_API_TOKEN` is missing or rotated | Re-mint it (Control API tokens runbook) |
| Drive says `gdrive not configured for this tenant` | The tenant has no delegated identity secret; a folder allowlist is also required before reads | Create `int--gdrive--<slug>--DWD_GSA_EMAIL` (or `SERVICE_ACCOUNT_JSON`) and `FOLDER_ALLOWLIST`, share the folder, then enable the connector. It fails closed before reads. |
| Drive returns `not available on Google's Restricted VIPs` | The private `googleapis.com` zone routes Workspace APIs to `restricted.googleapis.com`, which supports only VPC-SC services | Keep the restricted wildcard for cloud APIs, but add exact Drive/Docs/Sheets/Gmail/Calendar records to `private.googleapis.com` (`199.36.153.8/30`); see `terraform/gcp/modules/network`. |
| SharePoint DOCX reports `uncompressed data size mismatch` | The file is not a valid ZIP-based DOCX (often a small access-test placeholder) | Open and re-save it as a real DOCX, or remove it from the indexed library. Other files continue and the skip is recorded as `fetch_failed`. |
| `parse` sidecar repeatedly OOMKills during a connector crawl | A compact scanned PDF or Office file can expand far beyond its download size in Docling. | Lower `indexer.parse.maxBytes` for the affected tenant, which sets the same preflight cap in the indexer and sidecar. PDFs and DOCX files above the cap use the in-image text fallback where possible; other large formats are counted as skips. Review skip counts and rerun targeted files with a larger parser after the main crawl. |
| Tool error `denied by policy` | The tenant isn't allowed that server or tool on the governed gateway | fleet `hub/values.yaml` tenant servers and tool policy |
| `rag_list_documents` shows fewer documents than before 0.4.0 | Legacy rows restored with NULL vectors are hidden | `?include_unembedded=true` shows them. Purge them once a connector has rebuilt them (R-D7). |
| Duplicated hits from generated decks | PageForge `*.motion.html` / `*.scene.html` renderings | Excluded by default since indexer 0.4.0 (`indexer.exclude` overrides) |


## 5. Chat access and restricted-source activation

Open WebUI can use the tenant-approved corpus through RAG 0.4.4's read-only tool surface;
see [Chat registration and verification](chat-module.md#tenant-document-tools-rg14).
Chart opt-ins enable only network reachability. Register the connection through the
Chat admin API after the first administrator SSO sign-in. Search/list/fetch accept the
derived reader credential; ingestion, deletion and maintenance still require the full
API token. Reader list/fetch also exclude hidden unembedded legacy documents.

Tenant D's scheduled SharePoint caller has no Microsoft user identity. With
membership enforcement enabled, an empty `tenantPolicy.openSites` intentionally refuses
its reads. Only explicitly approved firm-wide sites may be added there; do not inject
an administrator's identity into an ingestion worker. Restricted matter sites require
the Workspace identity/ACL path. A failed crawl must retain `last_ok_at` and must not
reconcile; both were observed on October 1.

Indexer 0.5.2 additionally sanitizes only the parser HTTP filename header: Unicode
and control characters cannot be sent as raw header bytes. Original document names,
titles and citation URLs are retained. This fixes native Slides with em-dash titles.

Drive indexer 0.4.9 routes native Sheets/Slides by MIME type, including names without file extensions. Transient read retries are bounded; permission errors remain failures. `GDRIVE_MAX_BYTES` defaults to 25 MiB and never overrides the governed server's independent cap.


## 6. Release verification evidence

The fleet soak uses `tools/migrate/test-spoke.sh`. Module verification Jobs expire by
TTL. For a missing Job, the verifier accepts only a matching successful PostSync hook
in the latest successful Argo operation while the Application remains Synced/Healthy.
A live failed or pending Job takes precedence; a Job lookup error is not evidence of
expiry. Public endpoints and tenant telemetry are checked separately.

## 7. Teams channel threads (RG13, disabled until enrollment)

Indexer 0.5.0 adds `RAG_SOURCES=teams`; it requires mcp-ms-teams 0.4.0 structured
message pages. Publish and pin both signed images before enabling the connector.
`connectors.teams.enabled` defaults to false. Enabling requires
`fullAudienceApproved: true` and an explicit `channels` array of `{team_id, channel_id}`
pairs in the tenant module values. Record the source approval in the existing project
workflow first. The worker validates the same allowlist before any provider call;
there is no wildcard, channel discovery, chat/DM path, provider credential or actor override.
`teams_get_channel` verifies each selected channel before any message listing.
With removal off, private, shared, missing or mismatched channel metadata fails
closed. With `reconcileDeleted` on, a channel verified as private or shared is
treated as withdrawn; missing, mismatched or unreadable metadata still fails the
run and deletes nothing.

Each root and all paged replies become one `teams://` document in the opt-in
`conversations` collection with the root's Teams permalink. Search must name that
collection explicitly. Roots and replies are reread because a root timestamp does not
reliably cover reply edits; a content hash avoids re-embedding unchanged threads.
`maxPages` (50), `maxThreads` (2000), and `maxReplies` (2000) bound each crawl.
A missing/repeated cursor, exhausted page/item cap, denied read, unavailable prior
index, or failed ingest fails source health and does not advance `last_ok_at`.
No incomplete thread is ingested. Removal of deleted or withdrawn `teams://` threads
is opt-in and defaults off (`connectors.teams.reconcileDeleted: false`, rendered as
`TEAMS_RECONCILE_DELETED`). Deletions in the index are permanent. Until a tenant
turns removal on after a dry check, keep the default and use a reviewed
source-scoped removal. When the flag is on, reconcile considers only `teams://`
rows in `conversations`, never another provider's rows. A channel verified as
private or shared leaves its indexed threads out of the live set so they can be
removed; unknown or unreadable channel metadata still fails the run and deletes
nothing. Partial or failed listings skip reconcile. `RAG_RECONCILE=false` still
disables removal.

Dry-run, then enable, per tenant:

1. Set `connectors.reconcileDryRun: true` and `connectors.teams.reconcileDeleted: true`,
   then run the Teams connector. Dry-run (`RAG_RECONCILE_DRY_RUN=true`) logs
   `teams: reconcile dry-run would remove N row(s)` and deletes nothing.
2. Review that count against the threads and channels you intend to drop.
3. Set `connectors.reconcileDryRun` back to false and leave `reconcileDeleted` true
   only after that review. The next complete crawl permanently deletes those index rows.
4. To stop further automatic removal, set `reconcileDeleted` back to false. Rows already
   deleted are not restored by turning the flag off.

For actor-protected tenants, mcp-ms-teams 0.4.1 supports an explicit public-source
policy: keep `mcp.servers.ms-teams.tenantPolicy.<slug>.actorAcl: true` and set
`openChannels` to the same approved `{team_id, channel_id}` pairs (maximum 40).
This permits only channel metadata and message/root/reply reads after a live
`standard` membership-type check. It grants no discovery, membership-list, write
or meeting access. Missing approval, invalid policy, private/shared channels and
provider verification failures remain closed. Publish and pin 0.4.1 before using
this policy; a worker allowlist alone does not grant it. Teams transcript consent
and meeting discovery remain separate RG13 dependencies. No tenant
is enrolled by this implementation. Live thread retrieval, incremental and gateway-audit
acceptance remain required after enrollment.

## 8. Mattermost public threads (RG13, disabled until enrollment)

Indexer 0.5.1 adds `RAG_SOURCES=mattermost` through the governed public-channel MCP
reader. Provider credentials remain in that server; see its
[enrollment contract](../../services/mcp/mattermost/README.md). Publish/pin the signed
reader and indexer images, register the server, and enable the narrowly scoped module
ingress and platform egress before ingestion. None of these tenant grants is automatic.

The RAG module requires `connectors.mattermost.enabled`, `fullAudienceApproved: true`,
and `channels: [<exact public channel id>, ...]`. The server independently enforces its
approved allowlist and channel type on every call. There is no broad channel discovery.
`maxPages` (50) and `maxThreads` (2000) bound listing; incomplete cursors or failed reads
fail source health. Root and replies form one cited `mattermost://<channel>/<root>`
document in `conversations`; ordinary document searches exclude that collection.
The root's short-lived read ticket stays only in worker memory. Content hashes prevent
unchanged re-embedding. Removal of deleted or withdrawn `mattermost://` threads is
opt-in and defaults off (`connectors.mattermost.reconcileDeleted: false`, rendered as
`MATTERMOST_RECONCILE_DELETED`). Deletions in the index are permanent. Until a tenant
turns removal on after a dry check, keep the default and use a reviewed
source-scoped removal. When the flag is on, reconcile considers only `mattermost://`
rows, never another provider's conversation rows. A refused, private, deleted or
unreadable channel fails the run and deletes nothing. Partial or failed listings skip
reconcile. `RAG_RECONCILE=false` still disables removal.

Dry-run, then enable, per tenant: same sequence as Teams, using
`connectors.mattermost.reconcileDeleted` and `connectors.reconcileDryRun`. Dry-run
logs `mattermost: reconcile dry-run would remove N row(s)` and deletes nothing.
Review the count, then turn dry-run off. Turning `reconcileDeleted` off later stops
further automatic removal and does not restore rows already deleted.

After approval/enrollment, verify a real thread's filtered retrieval and permalink,
the incremental repeat, source status and governed read-tier audit. No live acceptance
is claimed by the default-off implementation.

## 9. Per-item SharePoint permissions

Site membership is not an item read. `itemAcl.mode: enforce` drops a restricted
SharePoint or OneDrive row from search, list, fetch and rerank unless an
authoritative check allows the signed-in person on that tenant, site, drive and
item. The default `itemAcl.source` is `unavailable`, so enforce hides every
restricted row. Existing deployments stay on that default. Turn the graph source
on only after the consent below exists:

```yaml
itemAcl:
  mode: enforce
  source: graph
  graph:
    tenantId: "<Entra tenant GUID>"
    clientId: "<app id GUID>"
    proxy: tenant          # or platform, when this spoke has no egress proxy
```

Put the client secret in the tenant secret store as
`tenant--<slug>--RAG_ITEM_ACL_GRAPH_CLIENT_SECRET`. The chart mounts it on the
rag-api Deployment only. The indexer, the connector Jobs and the migrate hook do
not receive it. Do not copy the SharePoint connector secret into this key. The
crawl keeps using mcp-sharepoint with purpose `index`.

The signed-in person is the Entra object id on `X-Axle-Actor`. The gateway stamps
that header from the channel turn, and rag-mcp forwards it. A tool argument cannot
name the person, the access scope, or an index purpose. rag-api is reachable from
the gateway pod; it does not verify the gateway signature itself.

Graph calls use that application credential, not a delegated user token. This
request has no user assertion, so an on-behalf-of call is not available and this
source does not add one. The app reads the drive item, requires the id, drive,
site and Entra tenant to match the indexed row, then reads `/permissions`. An
allow is a `read`, `write` or `owner` role on that object id, or on an Entra
group that `checkMemberGroups` confirms. A classic SharePoint site group, a
sharing link, an email-only grant, or an empty permission collection is
ambiguous and the row stays hidden. Graph omits `inheritedFrom` on library
items, so a missing `inheritedFrom` is not treated as a unique ACL and is not
treated as inheritance either.

An allow or an explicit deny is cached for `itemAcl.ttlSeconds` (default 60,
capped at 300). The allow also expires at that TTL, so a cached grant cannot
outlive it. Ambiguous results and service failures are not cached. There is no
push revocation from Graph. A removed grant is honored on the next check after
the TTL. Restart rag-api to drop the cache immediately. Each Graph call waits
up to `graph.timeoutSeconds` (default 5). A stalled directory makes that search
wait once per restricted item, then hides the row.

These application permissions are required and are not granted by installing
this chart. On an Azure hub deployment the entra module creates one verifier
app per spoke, `<slug>/rag-item-acl`, only when `rag_item_acl_enabled` is on
for that spoke, and it does not consent the app. The client secret is
`tenant--<slug>--RAG_ITEM_ACL_GRAPH_CLIENT_SECRET` in that spoke's vault only.
The manifest lists `Files.Read.All` and `GroupMember.Read.All` on that spoke's
identity ([Entra permissions manifest](entra-consent-manifest.md)). Both are
tenant-wide and independent of the hub SharePoint reader's `Sites.Selected`
role and single-site grant. A person consents them. The generator does not.
Use that spoke's application client id. A shared `rag-item-acl` app from an
earlier plan is left for a person to revoke and delete after every spoke that
used it has switched to its own secret.

| Permission | Why | Do not substitute |
|---|---|---|
| `Files.Read.All` | Least privilege Graph documents for reading a drive item and its permissions. | `Sites.ReadWrite.All`. `Sites.Selected` is the spoke baseline, but those APIs do not list it, and the live probe that returned item permissions was also consented for `Sites.ReadWrite.All`. A 401 or 403 fail-closes. |
| `GroupMember.Read.All` | `checkMemberGroups` for Entra and Microsoft 365 group grants. | `Directory.Read.All`, unless the narrower role is refused. |

No delegated scope. Admin consent is a customer approval. Until it is granted,
leave `source: unavailable` or accept that enforce hides restricted rows.

`graph.proxy: tenant` sends only these calls through the spoke egress proxy and
adds a NetworkPolicy so rag-api may reach that proxy. The proxy allowlist must
already include `graph.microsoft.com` and `login.microsoftonline.com` (the fleet
template's `microsoft-graph` class). `platform` uses the platform egress proxy
instead. With `proxy` empty, set `graph.egressCidrs` only when the pod must open
443 itself. The client refuses any proxy that is not `egress-proxy` inside the
cluster, and it refuses a Graph host other than the Microsoft Graph public,
US, or DE clouds.

This does not close live acceptance. A non-admin session still has to show an
allowed item, a unique-ACL denial, and a denial after the cache TTL once the
credential and consent are in place. Do not invent an actor header or widen a
site grant to make that check pass.
