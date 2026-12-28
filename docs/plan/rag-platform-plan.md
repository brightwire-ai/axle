# RAG platform plan: hybrid retrieval, connectors, parse service, evaluation

> Current acceptance: [October 1 fleet and connector audit](../status/2026-10-01-rag-platform.md).
> The dated implementation and pending lists below are historical; use the latest audit for live state.

| Field | Value |
|---|---|
| Status | v0.5, **P0-P2 verified on Tenant A and Tenant D; Brightwire runtime live, Drive access pending** (2026-09-27; RP-D6 replaces RP-D2..RP-D4). Casey accepted the PRD recommendations and delegated execution to the operator seat, including tested merges and releases |
| Date | 2026-09-26 |
| Author | operator seat (this Mac) for Casey |
| Executor | the operator seat (Claude Code on Casey's Mac), not the hub agents (the hub gateway is being rebuilt; do not touch `charts/axle-hub` gateway or agent templates or the hub pack) |
| Brief | Casey 2026-09-26: confirm the RAG is best practice, make Drive and SharePoint indexing work for every document type, decide on chat threads, open source and cloud tools, then plan; "don't start the work" |
| Parent | `docs/prd/rag-platform-prd.md` v0.2 (decisions R-D1..R-D14 accepted); platform PRD §14.2, §15, §16, §20; `docs/plan/platform-improvement-backlog.md` M4, P5, P10 |
| Patterns reused | module contract and hooks (`modules/rag-api`, `docs/runbooks/module-authoring.md` §8-9); hub per-server SecretStore + per-tenant optional ExternalSecrets (`charts/axle-hub/templates/mcp/servers.yaml`); `ci/push-dev.sh` dev prerelease + fleet pin PR; canary = `tenant-a-energy` (ADR-007); Control API request kinds (`services/control-api/src/requests.js`); sidecar telemetry body (`services/control-api/src/telemetry.js`); Pulse admin tabs (`services/pulse/app/admin/admin-panel.tsx`) |
| Sources read | `services/rag-api`, `services/rag-indexer`, `modules/rag-api`, `services/gateway-image/tools/rag-mcp.py`, `charts/axle-spoke` (`configmaps.yaml` 124-130, `networkpolicies.yaml` 110, `deployment-gateway.yaml` 367), `services/mcp/{gdrive,sharepoint}`, `charts/axle-hub/templates/mcp/servers.yaml`, `services/control-api/src/{requests,telemetry}.js`, `schema.sql`, `services/pulse/lib/control-api.ts`, `terraform/gcp/modules/identities/variables.tf`, fleet `hub/values.yaml` (`mcp.servers.*`, `governedGateway.tenants.*`), `versions.yaml`, `docs/migration/*-data-import.md`; GitHub `your-org/infra-config` `rag-indexer/src/sources/{drive,sharepoint,fireflies}.js`, `extractors/{pdf,pdf-ocr}.js`; live: indexer CronJob status on eight spokes, brightwire `/documents` (969 docs, 36 embedded), Secret Manager names (`int--sharepoint--{tenant-c,tenant-d}`, `int--fireflies--brightwire`, no `int--gdrive--*`) |
| Cost estimate | dev P0-P2 + closeout (RG00-RG12, RG15): **estimate 1 350 USD, cap 2 025 USD**; P3 adds 210 USD (section 8); run: rerank a few USD/tenant/month, parse compute only while indexing Jobs run, embeddings under 1 USD per full re-index |

## Workspace governance dependency (2026-09-28)

The [Workspace capabilities PRD](../prd/workspace-agent-capabilities-prd.md) and the amended
[RAG permissions contract](../prd/rag-platform-prd.md#53-permissions) supersede the assumption that recorded ACLs
and tenant isolation alone permit restricted-source activation. This plan's existing completion claims cover its
historical scope only. Restricted employee mail/calendar or private documents require authenticated user/persona
filtering across every retrieval path, isolated ingestion authority, and explicit CRM release/retention policies.
That work will be specified in future implementation plans; it is not marked implemented or added to completed
cards here. Until then, shared corpora must contain only content approved for their full audience.

## Completion audit (2026-09-27)

Execution remains authorized, including tested PR merges. This document is an implementation plan,
not a completion certificate. RP-D6 supersedes the hub-worker references in the original task breakdown;
Docling is a native Job sidecar, not a shared hub deployment.

Completed acceptance work:

1. Connector completeness safeguards and Drive pagination are released. A live tenant-a GCS run kept
   28 unchanged documents, skipped four expected files, reconciled zero and had no source failures.
2. The bounded, allowlisted Drive binary download and native Sheets/Slides exports are released in
   signed `mcp-gdrive` and `rag-indexer` images. The live Drive attempt failed closed before reading
   data because no `int--gdrive--tenant-a-energy--*` credentials exist.
3. The telemetry chain is live on tenant-a: `rag-api /status` -> sidecar `body.documents` -> Control API
   latest telemetry -> Pulse Documents route. Pulse reads version 0.4.1, 28 searchable documents,
   source status for `gcs` and `gdrive`, and 22 eval questions.
4. An earlier fleet promotion moved the signed release to Brightwire and Tenant D. Tenant D's
   first governed SharePoint run listed 20 files, indexed 13 across PDF, DOCX, PPTX, Markdown and text,
   skipped seven expected/non-parseable files, and completed without truncation or source error. A
   second run indexed zero and kept all 13 documents unchanged with no reconciliation deletes. A
   hybrid+rerank query returned the intended SharePoint agreement in all five top results.
5. Brightwire's delegated identity and folder allowlist are mounted. Acceptance corrected the VPC DNS
   route for Workspace APIs (Private VIP instead of Restricted VIP) and enabled the five project APIs.
   The connector now reaches Drive, but the configured identity receives 404 for the allowlisted
   Shared Drive/folder. The partial listing guard prevented reconciliation and no content was read.

Remaining acceptance work, in dependency order:

1. Share Brightwire's configured folder with its delegated service account, or add a valid Workspace
   `DWD_SUBJECT`, then rerun Drive acceptance. Configure Tenant A's identity and allowlist separately.
   Their scheduled connectors remain disabled until a complete listing succeeds.
2. Observe the first scheduled Tenant D run, then roll retrieval and eval through the remaining
   roster via `versions.yaml`, tracking source activation separately.
3. Implement and verify the P3 opt-in conversation connectors and Open WebUI integration after the
   tenant chooses sources and transcript/channel consent.
4. Purge legacy NULL-vector rows only after a connector rebuilds them.

Do not infer completion from merged code or from synthetic eval results alone. The earlier status note
attributed a production-ingestion rejection to a specific reason that the classifier did not supply;
record the actual rejection separately from ordinary release authorization.

## 0. Summary and execution rules

**What is built.** Hybrid retrieval, rerank, structure-aware chunks, eval, governed Drive/SharePoint/Fireflies
connectors, and Docling/OCR run on the existing per-tenant RAG module. Connector CronJobs use the same
`rag-indexer` image as the docs-bucket job and call credential-holding MCP servers through the governed gateway.
Docling is a loopback sidecar of each indexing Job. Curated conversation sources and the Open WebUI tool server
remain P3.

**Implementation decisions.** RP-D1 and RP-D5 remain current; RP-D6 supersedes the original RP-D2 through RP-D4 proposal:

| # | Decision | Why |
|---|---|---|
| RP-D1 | **One indexer image.** The connector sources (`gdrive`, `sharepoint`, `fireflies`, later `mattermost`, `teams`) are added to `services/rag-indexer/src/sources/` and env-gated, as the legacy image was. Spokes keep running `RAG_SOURCES=gcs`; the hub runs the connector sources per tenant. | One code path, one test suite, one digest to pin; the legacy sources port almost verbatim. |
| RP-D2 | **Connector credentials stay in the MCP servers.** The hub-side indexer does not receive `int--gdrive--*`, `int--sharepoint--*` or `int--fireflies--*`. `mcp-gdrive`, `mcp-sharepoint` and `mcp-fireflies` gain an **internal export endpoint** (`GET /internal/tenants/{slug}/items?cursor=`, `GET /internal/tenants/{slug}/items/{id}/content`) that streams listing pages and bytes, enforces the same folder and site allowlists, and is reachable only from the ingest CronJob pods (network policy) with a shared internal token. | PRD §15 (credentials mounted only into MCP servers) holds without a second IAM prefix grant per tenant; allowlist logic is not duplicated; audit stays in one place. Alternative kept in reserve: an `ingest` identity with IAM conditions on the three prefixes (needs Terraform). |
| RP-D3 | **New chart `charts/axle-ingest`** (platform namespace, its own bootstrap Application) holds the hub-side CronJobs and the parse service. | Keeps the work out of `charts/axle-hub`, which the gateway rebuild is republishing; ingest changes pin independently. |
| RP-D4 | **Hub-to-spoke path.** Ingest CronJobs call the tenant's `rag-api` Service across namespaces (`rag-api.spoke-<slug>.svc:8100`) with a copy of the tenant token minted as `int--ingest--<slug>--RAG_API_TOKEN` (the `ingest` server's own prefix). `modules/rag-api` gains `indexer.ingressFrom.platformPodLabels`; `charts/axle-platform` egress `toTenantNamespaces` gains port 8100. | Same shape as `mcp-akaunting` reaching a module on 8080. |
| RP-D5 | **Telemetry through the sidecar.** `rag-api` exposes `GET /status` (sync state per source, last eval, counts); the spoke sidecar polls it and adds `body.documents` to the telemetry it already posts; Pulse reads the latest telemetry. No new Control API route for ingest state. | The sidecar already has the tenant token and the post loop; module pods have no Control API credential. |
| RP-D6 (v0.3, replaces RP-D2, RP-D3, RP-D4) | **Connectors are governed MCP clients in the spoke.** The connector sources run as CronJobs of the module (`connectors.<name>.enabled`, indexer image, `RAG_SOURCES=<name>`) in the tenant namespace and call the tenant's MCP servers (`fireflies`, `sharepoint`, `gdrive`) through the governed gateway with a tenant JWT the Control API mints from `tenant--<slug>--CONTROL_API_TOKEN` (`POST /api/tenants/<slug>/mcp-token`, the sidecar's path). No `charts/axle-ingest`, no `ingest` identity, no `int--ingest--*` secret, no internal export endpoint and no hub-chart change. | Verified 2026-09-27: the governed gateway and the Control API admit every pod of a tenant namespace on 8080, and a stateless `tools/call` with a minted JWT returns brightwire's Fireflies transcripts. Credentials stay in the MCP servers (PRD 15) and ingestion goes through the same tool policy, rate limit and audit log as the agents. The RP-D2 endpoints would have needed the hub chart's MCP NetworkPolicy changed while the gateway rebuild republishes that chart. Drive listing pagination and the bounded `gdrive_download_file` read tool are implemented; Sheets/Slides export to XLSX/PPTX and binary documents pass through the parse sidecar. |

**Rules for the executing session** (from the platform's operating memory; they are not optional):

1. Work in a dedicated worktree per card (`~/axle-wt-<card>` from `origin/main`); never switch branches in
   `~/axle-work/axle`, `~/axle-work/your-org-fleet`, `~/axle-work/agent-packs`. Commit before switching. Never leave
   local `main` ahead of `origin/main`.
2. Push with `GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=url.https://github.com/.insteadOf GIT_CONFIG_VALUE_0=git@github.com:
   GIT_CONFIG_KEY_1=credential.helper GIT_CONFIG_VALUE_1='!gh auth git-credential'`; author commits as
   your own GitHub identity.
3. **Service tests run in `build-images`** (ADR-008 (3) amendment): a service with `services/<svc>/build.yaml` is
   tested, built and smoke-checked on every PR that touches it, and published and signed on `main`. RG01 adds
   manifests for `rag-api` and `rag-indexer` (RG12 for `parse`). Still run the tests locally before every push and
   paste the result in the PR body.
4. Images: `build-images` publishes `dev-<sha7>` on merge; the hand build is the break-glass path: `gcloud builds submit --project example-project-b
   --service-account=projects/example-project-b/serviceAccounts/cloud-build@example-project-b.iam.gserviceaccount.com
   --config services/<name>/cloudbuild.yaml --substitutions=_TAG=dev-<short>,_REVISION=<sha>,_KMS_KEY=gcpkms://projects/example-project-b/locations/us-central1/keyRings/axle/cryptoKeys/cosign/cryptoKeyVersions/1 .`
   from a detached worktree at `origin/main` after the code PR merged. Record the digest in `modules/rag-api/module.yaml`
   and `chart/values.yaml` in a follow-up PR (digest pins are reviewed diffs).
5. Charts: `bash ci/push-dev.sh module-rag-api` (and `axle-ingest`, `axle-platform` when touched) with
   `VERSION=0.0.0-dev.$(date -u +%Y%m%d%H%M%S)`, a private fleet worktree as `FLEET_DIR`, bash 5 and GNU coreutils,
   sed and grep on `PATH` (memory `mac-toolchain-for-axle-ci-scripts`). The script opens the fleet pin PR.
6. Canary first: the module candidate lands on `spokes/tenant-a-energy/modules.yaml` (`version:` override), soaks one
   window with green telemetry, then `versions.yaml modules.rag-api` in roster order.
7. **Human-only steps.** Since 2026-09-27 the seat performs the section 6 steps it has the access for (targeted
   Terraform apply as casey@, Secret Manager writes, fleet merges). Steps that need a person in another admin console
   (Google Workspace sharing, Entra consent, Teams transcript consent) go on the EPIC card as a checklist with
   commands, never into repo docs or PR descriptions.
8. Merge per `policies/merge-classes.yaml`; a code PR needs green CI plus the pasted local test run. Do not merge
   fleet PRs that touch tenants other than `tenant-a-energy` without the soak.
9. Agent-pack edits are limited to `spoke-base/skills/rag-search/**` and the pack version bump (RG06); the hub pack is
   untouched.

## 1. Baseline (verified 2026-09-26)

See the PRD §1-3 for the evidence. The facts this plan builds on:

- `rag-api` 0.3.0: pgvector `chunks(embedding vector(768))`, HNSW, single cosine query; `/ingest` replaces a document's
  chunks; `doc_id = sha256(name:source)[:16]`; `/documents` lists everything including rows whose chunks have NULL
  vectors.
- `rag-indexer` 0.2.0: `REGISTRY = { gcs, files }`; `chunkText` 2 000/200 chars; `computeContentHash`; `mapPool`;
  `withTimeout`; `ragClient` with `computeOrphans` scoped by collection. Tests: `test/*.test.js` (node:test).
- Legacy `infra-config/rag-indexer`: `drive.js` (JWT/DWD or shared drive, export matrix, incremental, reconcile),
  `sharepoint.js` (Graph client-credentials, site allowlist, delta-less crawl with depth and file caps, path
  excludes), `fireflies.js` (GraphQL, since-days, policy file), `extractors/pdf-ocr.js` (poppler + tesseract ladder).
- Governed servers: `mcp-gdrive` (Node/TS, `drive.ts` `getDocText` exports Docs as text/plain, allowlist walk
  `assertWithinAllowlist`), `mcp-sharepoint` (`graph.ts` `downloadItem` with `MAX_DOWNLOAD_BYTES`, `searchSite`,
  `listFolder`). Neither is deployed for Drive yet: `mcp.servers.gdrive` is absent from fleet `hub/values.yaml` and
  no `int--gdrive--*` secret exists. SharePoint is registered for `canary` and `tenant-c`; secrets exist for
  `tenant-c` and `tenant-d`. Fireflies: `brightwire`.
- Spoke wiring: `gateway.memory.rag.enabled: true` on all eight spokes renders the `rag` stdio server from
  `/axle/bin/rag-mcp` with `RAG_URL` and `${RAG_API_TOKEN}` (`charts/axle-spoke/templates/configmaps.yaml:124`).
- Docs buckets hold md, html, json, txt and assets only. No PDF or Google Doc reaches any index today.

## 2. Target design, as it lands in the repo

### 2.1 `services/rag-api` (Python)

| Change | Detail |
|---|---|
| Schema v2 (`app/schema.py`, `SCHEMA_VERSION = 2`) | `chunks`: `tsv tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED` + GIN index `chunks_tsv_idx`; `section_path text`, `page int`, `token_count int`. `documents`: `title text`, `url text`, `modified_at timestamptz`, `updated_at timestamptz DEFAULT now()`, `acl jsonb DEFAULT '{}'`, `sync_run_id text`. The unique index on `source` is **not** part of RG01: it lands with the dedupe in RG06 (schema v3). New `sync_state(source_name text PK, cursor text, last_run_at, last_ok_at, counts jsonb, error text)`, `eval_questions(id serial, question text, expected_source text, expected_doc_name text, tags jsonb, created_at)`, `eval_runs(id, ran_at, recall_at_5 numeric, mrr numeric, n int, mode text, rerank bool, details jsonb)`. All idempotent `ALTER ... ADD COLUMN IF NOT EXISTS`; the dimension guard stays. `rag_schema` gets one row per version. |
| `/search` v2 (`app/main.py`) | Request adds `mode: hybrid\|vector\|lexical` (default hybrid), `filters: {collection?, source_prefix?, modified_after?}`, `rerank: bool` (default from `RAG_RERANK_DEFAULT`), `per_document: int` (default 3), `candidates: int` (default 50). Pipeline: vector top-N and `plainto_tsquery`/`websearch_to_tsquery` top-N as two CTEs with `row_number()`, fused by `sum(1.0/(60+rank))`, optional rerank of the fused top-20 through the provider, diversity cap, `top_k`. Response keeps every v1 field and adds `citation: {url, title, section_path, page}` and `retrieval: {mode, fused_rank, lexical, rerank_score?}`. `score` stays the cosine similarity (computed for every returned chunk). `min_score` applies to `score` in `vector` mode; in `hybrid` and `lexical` modes a chunk found by the lexical leg bypasses it, so an exact-term hit with a weak embedding match is never fused and then dropped. |
| Rerank provider (`app/rerank.py`) | `RAG_RERANK_PROVIDER=none\|litellm`. `litellm`: `POST {EMBEDDING_BASE_URL}/rerank` (Cohere shape) with `RAG_RERANK_MODEL` (default `semantic-ranker`) on the tenant key; the LiteLLM catalog maps `semantic-ranker` to `vertex_ai/semantic-ranker-default@latest` (verified 2026-09-27: LiteLLM 1.102 ships the Vertex rerank transformation; needs `discoveryengine.googleapis.com` enabled and `roles/discoveryengine.viewer` on the `llm-proxy` GSA, Terraform). No direct Discovery Engine call from the spoke: every model call stays on the tenant key and the budget plane (PRD §16), and spoke pods need no Google egress. Timeout 2 s; on provider error return the fused order and set `retrieval.rerank_error`. |
| Embeddings task types | `EMBEDDING_TASK_TYPES=1` sends `extra_body={"input_type": "RETRIEVAL_DOCUMENT"}` on ingest and `RETRIEVAL_QUERY` on search. Verified 2026-09-27 that LiteLLM forwards it (the vectors change). Vertex's default is `RETRIEVAL_QUERY`, so the current corpus was embedded as queries: enabling the flag needs a forced re-index of that tenant, and the eval decides per tenant. |
| Listing and maintenance | `/documents` adds `embedded_chunks`, `?collection=`, `?include_unembedded=false` (default false) and paging (`limit`, `offset`); `GET /documents/{id}` with `?chunks=a-b`; `GET /status` (per-source `sync_state`, counts per collection, last `eval_runs`, version, model); `POST /maintenance/purge-unembedded` (auth; deletes documents with zero embedded chunks; returns count; logged); `POST /sync/{source}` upsert of `sync_state` (used by the indexer). |
| Eval | `POST /eval/questions` (bulk upsert from a YAML shipped by the tenant content repo or seeded by RG05), `POST /eval/run` (runs every question through `/search` in the requested mode, writes `eval_runs`, returns the summary). |
| Tests | `tests/test_search_hybrid.py` (RRF math on fixtures, filters, diversity cap, v1 compatibility), `tests/test_rerank.py` (providers mocked, error fallback), `tests/test_schema_v2.py` (idempotent apply on a v1 database), `tests/test_maintenance.py`, `tests/test_eval.py`. Existing `test_auth`, `test_sanitize`, `test_schema` stay green. |

### 2.2 `services/rag-indexer` (Node)

| Change | Detail |
|---|---|
| Chunker v2 (`src/chunk.js`) | Input is markdown-ish text plus `{title, sourceUrl}`. Split on headings (`#`..`######`), then paragraphs; tables (`|` blocks) and fenced code stay whole; merge small siblings up to `RAG_CHUNK_TOKENS` (default 450, 4-chars-per-token estimate unless `RAG_TOKENIZER=tiktoken` is set), one-sentence overlap; every chunk is `"${title} > ${sectionPath}\n\n${body}"`; returns `[{text, sectionPath, page?, tokenCount}]`. `chunkText()` keeps its signature for callers and tests by returning the texts; a new `chunkDocument()` returns the objects. Floor 50 chars stays. |
| Ingest payload | `ragClient.buildIngestPayload` accepts chunk objects and passes `section_path`, `page`, `token_count`, plus document `title`, `url`, `modified_at`, `acl`. |
| Sources (RP-D1) | `src/sources/gdrive.js`: lists through the `mcp-gdrive` internal endpoint (RP-D2) with the Drive changes cursor stored in `sync_state`; export matrix: Docs → `text/plain`, Sheets → `text/csv` per sheet, Slides → `text/plain`, PDF/DOCX/PPTX/XLSX → bytes → parse service (P2) or the in-image extractors (P1); `source = gdrive://<fileId>`, `collection = drive`, `url = webViewLink`, `acl` from `permissions` summary. `src/sources/sharepoint.js`: Graph delta per drive through the `mcp-sharepoint` internal endpoint; `source = sharepoint://<driveId>/<itemId>`; `collection = sharepoint`. `src/sources/fireflies.js`: reads transcripts through the `mcp-fireflies` internal endpoint (same pattern; no API key in the CronJob). `src/sources/mattermost.js`, `src/sources/teams.js` (P3): thread = document. |
| Parse client (`src/parse.js`) | `PARSE_URL` set → POST bytes with `Content-Type` and file name, receive markdown + metadata; unset → in-image `extractors/` (pdf-parse, mammoth) as today. Skip taxonomy carried into the run status. |
| Run status | Every source upserts `sync_state` through `POST /sync/{source}` (cursor, counts by outcome and skip reason, duration, error). `run.js` unchanged otherwise. |
| Reconcile and rename | Orphan detection unchanged; the rename duplicate is closed server-side (RG06). |
| Tests | Extend `test/chunk.test.js` (headings, tables, overlap, header prefix, token bound), add `test/sources/gdrive.test.js`, `sharepoint.test.js` (fixtures from the legacy tests plus internal-endpoint fixtures), `test/parse.test.js`, `test/sync-state.test.js`. |

### 2.3 Internal export endpoints in `mcp-gdrive`, `mcp-sharepoint` and `mcp-fireflies` (RP-D2, superseded by RP-D6 in v0.3; kept for the record)

Both servers already run one HTTP process per server behind the governed gateway. Add a second listener (or a
path prefix guarded by `INTERNAL_TOKEN` and source pod labels through network policy) with:

- `GET /internal/tenants/{slug}/changes?cursor=` → `{items: [{id, name, mimeType, modifiedTime, webViewLink,
  parents, size, permissionsSummary, removed?}], nextCursor}`. Drive: `changes.list` with `pageToken`, first run
  `changes.getStartPageToken` plus a full listing of the allowlisted folders; SharePoint: `delta` per drive in the
  site allowlist.
- `GET /internal/tenants/{slug}/items/{id}/content?export=<mime>` → streamed bytes with `Content-Type`,
  `Content-Length`, `X-Axle-Text-Source: google-doc|media`, subject to the same allowlist walk
  (`assertWithinAllowlist`) and size caps; no write verbs.
- Audit: one line per call in the server log with tenant, tool-equivalent name and item id, never content.
- Tests: `services/mcp/gdrive/src/test/internal.test.ts`, `services/mcp/sharepoint/src/test/internal.test.ts`
  (allowlist refusal, cursor round trip, size cap, token required).

### 2.4 `services/parse` (Python, P2)

FastAPI, `POST /convert` (multipart or raw bytes with `X-File-Name`), Docling with local OCR (`easyocr` or
`rapidocr` as Docling supports), caps `PARSE_MAX_BYTES` (25 MiB), `PARSE_MAX_PAGES` (200), `PARSE_TIMEOUT_S` (120);
response `{markdown, pages, method: text|ocr|layout, tables: n, warnings[]}`; `PARSE_PROVIDER=docling|documentai`
with Document AI Layout Parser behind Workload Identity (needs-apply role) for scanned PDFs when set; only then does
the parse NetworkPolicy open egress to the Private Google Access range (`network.googleApis.cidrs`, port 443), and
Docling alone needs no egress. Image is a
few GB (models baked at build, no runtime downloads: the platform has no outbound HTTPS from pods without the
egress proxy). Runs as one Deployment in the platform namespace via `charts/axle-ingest`; reachable from the
ingest CronJobs and from spoke `rag-indexer` CronJobs (spoke egress rule to platform port 8200 in
`charts/axle-spoke/templates/networkpolicies.yaml`, values `gateway.memory.rag.parseUrl`). Tests: golden files
(a text PDF, a scanned PDF, a DOCX with a table, a PPTX, an XLSX) with expected headings and table counts.

### 2.5 `charts/axle-ingest` (RP-D3, superseded by RP-D6 in v0.3; kept for the record)

Values: `tenants.<slug>.sources: {gdrive: {enabled, schedule, collection}, sharepoint: {...}, fireflies: {...}}`,
`image` (the `rag-indexer` digest), `parse: {enabled, image, resources, provider}`, `ragApiPort: 8100`,
`internalEndpoints: {gdrive: http://mcp-gdrive.platform.svc:<port>, sharepoint: ...}`, `secrets.storeName`.
Templates: ServiceAccount `ingest` (GSA `ingest@<project>` from Terraform `mcp_servers`-style list or a new
`hub_workloads` entry, needs-apply), SecretStore reading `int--ingest--*`, one ExternalSecret per tenant for
`int--ingest--<slug>--RAG_API_TOKEN` (optional mount, "not configured" degrades that tenant only), one CronJob per
(tenant, source) with `concurrencyPolicy: Forbid`, `activeDeadlineSeconds`, `RAG_SOURCES=<source>`,
`RAG_API_URL=http://rag-api.spoke-<slug>.svc:8100`, `PARSE_URL`, `GDRIVE_INTERNAL_URL`, `INTERNAL_TOKEN` from a
platform secret; NetworkPolicies (egress to `spoke-<slug>` port 8100, to `mcp-gdrive`/`mcp-sharepoint` internal
port, to `parse`; no other egress); the `parse` Deployment and Service. Bootstrap: `charts/axle-argocd-bootstrap`
gains `application-ingest.yaml` on the `axle-platform` pattern; fleet gets `bootstrap/axle-ingest.yaml` and
`bootstrap/values/axle-ingest.yaml`. Tests: `charts/axle-ingest/tests/*.sh` on the `charts/axle-spoke/tests`
harness (`lib.sh`): render defaults, a tenant with two sources, no tenant identifiers in the chart, network
policy shape.

### 2.6 `modules/rag-api` chart

`indexer.ingressFrom.platformPodLabels` (admits the ingest CronJob pods and `open-webui` pods from values),
`maintenance.purgeUnembedded: false` (when true the PostSync verify hook calls the maintenance endpoint once and
records the count), `eval.enabled: true` + `eval.schedule` (nightly CronJob `rag-eval` calling `POST /eval/run`),
`rerank: {provider, model}`, `embedding.taskTypes: false`, `indexer.parseUrl`. `verify.sh` gains: hybrid search
returns the probe as the top hit in `hybrid` and `lexical` modes, `/status` answers, and, when
`maintenance.purgeUnembedded`, the purge ran. `data-contract.yaml`: `sync_state`, `eval_*` added to the database
description (same backup).

### 2.7 Agent surface

`rag-mcp.py` v0.2: `rag_search` accepts `collection`, `modified_after`, `mode`, `rerank`; result rows carry
`citation`; `rag_fetch_document(document_id, chunk_range?)`; `rag_list_documents(collection?, limit?)` hides
unembedded rows; tool descriptions state the collections that exist (from `/status`) and the last sync time.
Skill `spoke-base/skills/rag-search/SKILL.md` rewritten: what is indexed (collections, sync times), citations,
`conversations` opt-in, no claim about Drive or SharePoint until the tenant has that source; eval fixture updated.
Open WebUI (P3): `modules/open-webui` values `toolServers: [{name: rag, url: http://rag-api:8100, openapi:
/openapi.json, auth: bearer <tenant--<slug>--RAG_API_TOKEN>}]` rendered into `TOOL_SERVER_CONNECTIONS`; `rag-api`
`openapi.json` limited to `/search` and `/documents` for that consumer (a `x-openwebui` tag filter).

### 2.8 Telemetry and Pulse (RP-D5)

Sidecar (`services/sidecar`): when `RAG_STATUS_URL` is set, fetch `/status` with the module token on each
telemetry tick and add `body.documents = {collections: {...counts}, sources: {...sync_state}, eval: {...last}}`
(bounded to 8 KiB). Control API: no route change (telemetry `body` is already stored). Pulse admin: a
"Documents" tab in `admin-panel.tsx` reading the latest telemetry (`lib/control-api.ts` already fetches it):
per-source last sync, counts, skip reasons, eval recall, and a "request a resync or a new source" button that
files a `rag-source` request (`REQUEST_KINDS` += `rag-source`, payload `{source, action: enable|resync|disable,
config}`, `needs-human` by default; the applier is a fleet PR to `bootstrap/values/axle-ingest.yaml`, RG11).

## 3. Deployment order

1. **P0** ships as `module-rag-api` chart + `rag-api` and `rag-indexer` images; canary `tenant-a-energy`, then fleet.
   Terraform (targeted): `discoveryengine.googleapis.com` and `roles/discoveryengine.viewer` on `llm-proxy`; fleet
   LiteLLM catalog gains `semantic-ranker`, tenant keys gain it in their model list. Rerank `provider: none` until
   that path answers, then `litellm` on the canary.
2. **P1** adds `charts/axle-ingest` (bootstrap Application), the internal endpoints in `mcp-gdrive` and
   `mcp-sharepoint` (new server digests, hub pin PR), the `ingest` identity (Terraform needs-apply), `int--ingest--
   <slug>--RAG_API_TOKEN` (mint script extension `tools/migrate/mint-tenant-secrets.sh`, run by Casey), platform
   egress to spoke port 8100, module `ingressFrom`. First tenants: SharePoint on `tenant-d` or
   `tenant-c` (secrets exist; Casey confirms which) and Fireflies on `brightwire`; Drive on `brightwire`
   once the Drive checklist in `docs/runbooks/spoke-documents.md` §2 is done (identity, folder, four secrets, hub
   registration of `mcp-gdrive`, which is not deployed today).
3. **P2** adds the `parse` Deployment to `axle-ingest` and the spoke egress rule; `indexer.parseUrl` on the canary.
4. **P3** adds Teams and Mattermost sources (Mattermost through the module's REST API with a bot token minted as
   `int--ingest--<slug>--MATTERMOST_TOKEN`; Teams through `mcp-ms-teams` internal endpoint or Graph with the
   existing per-tenant application), the Open WebUI tool server values, and the `conversations` collection in the
   skill.
5. **P4** (not carded here): `gemini-embedding-001` eval and re-index runbook; Azure provider matrix; Copilot
   Retrieval API spike.

## 4. TDD implementation plan

Estimates use the house convention (USD, hours; budget or premium lane; risk R0 none, R1 recoverable, R2 tenant
visible).

### 4.1 P0 Retrieval quality and cleanup (RG01-RG06)

| # | Unit (tests first) | OWNS | Definition of done | Est. |
|---|---|---|---|---|
| RG00 | **EPIC + decision card**: PRD decisions R-D1..R-D14 and RP-D1..RP-D5 on one card; Casey-only checklist (section 6) on the card; this plan linked | Planka platform board | Card exists with the two decision tables and the checklist; every later card links it | 10 USD, 1 h; budget; R0 |
| RG01 | **Schema v2 + migration**: columns, GIN index, `sync_state`, `eval_questions`, `eval_runs`, `rag_schema` v2 row, idempotent on v1 and on fresh; `build.yaml` manifests for `rag-api` and `rag-indexer` | `services/rag-api/app/schema.py`, `app/migrate.py`, `tests/test_schema_v2.py`, `modules/rag-api/migrations/migrate.md`, `data-contract.yaml`, `services/{rag-api,rag-indexer}/build.yaml` | (1) `test_schema_v2`: apply on a v1 fixture database adds every column and index, second apply is a no-op, dimension guard still refuses a change (2) migrate hook runs green on the canary with the restored corpus present (3) `verify.sh` unchanged and green | 60 USD, 6 h; premium; R1 |
| RG02 | **Hybrid `/search` v2 + rerank slot**: RRF SQL, filters, diversity cap, citations, `RAG_RERANK_PROVIDER` `none`/`litellm`, task-typed embeddings behind a flag; Terraform Discovery Engine API + role, LiteLLM catalog `semantic-ranker` | `services/rag-api/app/main.py`, `app/rerank.py`, `tests/test_search_hybrid.py`, `tests/test_rerank.py`, `modules/rag-api/chart/{values.yaml,templates/_rag.tpl}` (`rerank.*`, `embedding.taskTypes`) | (1) Tests first: a fixture corpus where an exact term ("SICHARGE") is found by `hybrid` and `lexical` and missed by `vector`, and survives `min_score: 0.4` in `hybrid`; RRF ranks a document present in both lists above one present in one; `per_document` cap holds; v1 request bodies still validate and v1 fields are unchanged (2) rerank providers mocked: order changes by provider score, provider error → fused order + `rerank_error` (3) p95 under 800 ms without rerank on the brightwire corpus (measured with `ab` or a loop through a port-forward, pasted in the PR) (4) `/openapi.json` documents v2 | 140 USD, 16 h; premium; R1 |
| RG03 | **Structure-aware chunker with context headers** in the indexer; payload carries section, page, token count, title, url, acl | `services/rag-indexer/src/chunk.js`, `src/ragClient.js`, `src/sources/gcs.js` (title from front matter or first heading, url from the Docs site when known), `test/chunk.test.js`, `test/ragClient.test.js` | (1) Tests first: headings become section paths, a markdown table is never split, chunks are bounded by the token estimate, the header prefix is present, the 50-char floor and multibyte safety tests stay green (2) Re-index of the canary bucket produces more, smaller chunks and `rag_search` citations show `section_path` (3) `computeContentHash` unchanged so unchanged documents stay `unchanged` | 70 USD, 8 h; premium; R1 |
| RG04 | **Eval set + nightly eval Job**: question format (optional curated YAML in the content repo `documents/rag-eval.yaml`, ingested by the `gcs` source into `eval_questions`), synthetic seed on **every active spoke** (`tools/rag/seed-eval.py`: samples embedded documents, asks a LiteLLM model on the tenant key for one paraphrased question per sampled chunk, posts them with `tags.origin: synthetic`), `POST /eval/run`, `eval_runs`, `rag-eval` CronJob | `services/rag-api/app/eval.py`, `tests/test_eval.py`, `services/rag-indexer/src/sources/gcs.js` (eval file), `modules/rag-api/chart/templates/cronjob-eval.yaml`, `tools/rag/seed-eval.py` | (1) Tests first: recall@5 and MRR computed correctly on fixtures; a run in each mode writes one `eval_runs` row (2) Nightly Job green on the canary; `/status` shows the last run (3) Baseline numbers for `vector`, `hybrid`, `hybrid+rerank` recorded on the EPIC card before RG02 merges to the fleet (the gate for R-D2) | 90 USD, 10 h; premium; R1 |
| RG05 | **`/status`, `/documents` v2, `/sync`, maintenance purge**; sidecar `body.documents`; chart `maintenance.purgeUnembedded` + verify | `services/rag-api/app/main.py`, `tests/test_maintenance.py`, `tests/test_status.py`, `services/sidecar/**` (telemetry tick), `modules/rag-api/chart/{values.yaml,files/verify.sh}` | (1) Tests first: `/documents` hides unembedded rows by default and shows them with the flag; purge deletes exactly those and returns the count; `/status` shape frozen by a schema test (2) Sidecar test: telemetry body gains `documents` when `RAG_STATUS_URL` is set and is unchanged otherwise (3) On brightwire: `rag_list_documents` returns 36, `include_unembedded` returns 969; purge **not** run on brightwire until P1 connectors exist for it (R-D7); run on `tenant-a-energy` (29 rows) as the drill | 80 USD, 9 h; premium; R2 |
| RG06 | **Defects and surface**: rename dedupe by `source` on ingest plus the unique `source` index (schema v3), exclude `_category_.json` and `README.md` under `wiki/` from the `gcs` source, `rag-mcp` v0.2 (filters, citations, `rag_fetch_document`), skill rewrite, spoke-base pack bump, gateway image rebuild for the shim | `services/rag-api/app/main.py` (ingest dedupe), `services/rag-indexer/src/sources/gcs.js` (exclusions), `services/gateway-image/tools/rag-mcp.py` (+ a `test_rag_mcp.py` with a fake server), `agent-packs/spoke-base/skills/rag-search/{SKILL.md,fixtures/rag-search.eval.yaml}`, `spoke-base/pack.yaml` version | (1) Tests first: ingesting the same `source` with a new name leaves one document; the two wiki files are skipped with reason `excluded` (2) `rag-mcp` unit test covers the three tools and the error path (3) Skill eval fixture passes; pack validates (`validate-pack.py`); `tenant-a-energy` recomposed for the soak (ADR-007 (5)) (4) The skill no longer claims Drive or SharePoint | 70 USD, 8 h; premium; R1 |

**P0 exit**: eval recall@5 reported on every spoke; hybrid + rerank beats vector on both seed sets (numbers on the
card); `rag_list_documents` lists only searchable documents; chart `module-rag-api` promoted in `versions.yaml`.

### 4.2 P1 Connectors (RG07-RG11)

| # | Unit (tests first) | OWNS | Definition of done | Est. |
|---|---|---|---|---|
| RG07 | **`charts/axle-ingest`** + bootstrap Application + fleet values; `ingest` identity (Terraform, needs-apply); `int--ingest--<slug>--RAG_API_TOKEN` minting in `mint-tenant-secrets.sh`; `modules/rag-api` `indexer.ingressFrom.platformPodLabels`; platform egress to spoke 8100 | `charts/axle-ingest/**`, `charts/axle-argocd-bootstrap/templates/application-ingest.yaml`, `charts/axle-platform` (egress values), `terraform/gcp/modules/identities` (`hub_workloads` or `mcp_servers` entry `ingest`), `tools/migrate/mint-tenant-secrets.sh`, fleet `bootstrap/axle-ingest.yaml`, `bootstrap/values/axle-ingest.yaml` | (1) Chart tests first: render defaults, two tenants with different sources, no tenant identifiers in the chart, NetworkPolicy egress limited to the three destinations (2) Terraform plan attached to the needs-apply PR names only the new identity, binding and secret condition (3) A CronJob with `RAG_SOURCES=gcs` (bucket of the canary) run from the platform namespace reaches the canary `rag-api` and indexes: proves the cross-namespace path before any connector exists | 120 USD, 14 h; premium; R1 |
| RG08 | **`mcp-gdrive` internal export endpoint + `gdrive` source**: changes cursor, export matrix (Docs, Sheets, Slides, PDF, DOCX, PPTX, XLSX), ACL summary, `sync_state`; register `mcp-gdrive` on the hub (fleet `mcp.servers.gdrive`, first tenant per Casey) | `services/mcp/gdrive/src/{internal.ts,server.ts,drive.ts}`, `src/test/internal.test.ts`, `services/rag-indexer/src/sources/gdrive.js`, `test/sources/gdrive.test.js`, `charts/axle-ingest` values, fleet `hub/values.yaml` (`mcp.servers.gdrive`), `docs/runbooks/spoke-documents.md` (section "indexing") | (1) Tests first: allowlist refusal on the internal endpoint, cursor round trip on a fixture change feed, export mime per type, removed items produce deletes, size cap (2) On the first Drive tenant: a Google Doc, a PDF and a DOCX in the allowlisted folder are indexed with `url` = webViewLink; editing the Doc changes exactly that document on the next run; moving a file out deletes it (3) `rag_search` cites the PDF by title and page | 180 USD, 20 h; premium; R2 |
| RG09 | **`mcp-sharepoint` internal endpoint + `sharepoint` source**: Graph delta per drive, site allowlist, path excludes, `Sites.Selected` | `services/mcp/sharepoint/src/{internal.ts,server.ts,graph.ts}`, `src/test/internal.test.ts`, `services/rag-indexer/src/sources/sharepoint.js`, `test/sources/sharepoint.test.js`, fleet `hub/values.yaml` (tenants), `charts/axle-ingest` values | (1) Tests first: delta token persistence, allowlist and exclude behaviour ported from the legacy tests, size cap (2) On the first M365 tenant: a DOCX and a PDF in the allowlisted site indexed; delta run after an edit re-indexes one document (3) Skip reasons visible in `/status` | 150 USD, 16 h; premium; R2 |
| RG10 | **`mcp-fireflies` internal endpoint + `fireflies` source** (`since days`, policy file, `meetings` collection, transcript as document with summary first) | `services/mcp/fireflies/src/internal.*`, tests, `services/rag-indexer/src/sources/fireflies.js`, `test/sources/fireflies.test.js`, `charts/axle-ingest` values | (1) Tests first from the legacy fixtures (2) brightwire meetings of the last 7 days indexed nightly; a meeting title query returns the transcript with its Fireflies URL | 50 USD, 6 h; premium; R1 |
| RG11 | **Pulse "Documents" tab + `rag-source` request kind** (needs-human; applier = fleet PR to `bootstrap/values/axle-ingest.yaml` with `owns` limited to that file) | `services/pulse/app/admin/admin-panel.tsx`, `lib/control-api-types.ts`, `services/control-api/src/requests.js`, `src/fleet.js` (applier), `openapi.yaml`, tests in both | (1) Tests first: request validation (source enum, action enum), applier edits only the ingest values file (2) Component test renders sources, counts, skip reasons, eval from a telemetry fixture (3) Casey can see "last sync per source" per tenant without `kubectl` | 90 USD, 10 h; premium; R1 |

**P1 exit**: one Google Workspace tenant and one M365 tenant index incrementally from their own document systems;
brightwire Fireflies flows nightly; after the connectors run for brightwire, `maintenance.purgeUnembedded` removes
the legacy rows (R-D7) and the count is on the card.

### 4.3 P2 Parse service (RG12)

| # | Unit (tests first) | OWNS | Definition of done | Est. |
|---|---|---|---|---|
| RG12 | **`services/parse`** (Docling, OCR, caps, skip taxonomy, `documentai` provider flag) + `parse` Deployment in `axle-ingest` + indexer `parse.js` + spoke egress rule + `indexer.parseUrl` | `services/parse/**` (app, tests, Dockerfile, cloudbuild.yaml), `services/rag-indexer/src/parse.js`, `test/parse.test.js`, `charts/axle-ingest/templates/parse-*.yaml`, `charts/axle-spoke/templates/networkpolicies.yaml` (+ test), `modules/rag-api/chart/values.yaml` | (1) Golden tests first: text PDF (headings kept), scanned PDF (OCR text found), DOCX with a table (table rows preserved as markdown), PPTX (one section per slide), XLSX (one table per sheet); over-size and over-pages return the taxonomy codes (2) Image builds without network at runtime (models baked); smoke as non-root read-only (3) On the canary: a scanned PDF placed in the docs bucket is searchable the next morning; `/status` shows `method: ocr` counts (4) p95 parse time per 10-page PDF under 20 s on the hub | 200 USD, 22 h; premium; R1 |

### 4.4 P3 Conversations and Open WebUI (RG13-RG14)

| # | Unit (tests first) | OWNS | Definition of done | Est. |
|---|---|---|---|---|
| RG13 | **Teams transcripts, opt-in Teams and Mattermost channels** as the `conversations` collection; thread = document; permalinks; per-channel allowlist in `axle-ingest` values; skill section on `conversations` | `services/rag-indexer/src/sources/{teams,mattermost}.js`, tests, `services/mcp/ms-teams` (internal transcript endpoint or Graph in the source, decide in the card), `charts/axle-ingest` values, `agent-packs/spoke-base/skills/rag-search/SKILL.md` | (1) Tests first: a thread with replies becomes one document with the root permalink; channels outside the allowlist are never listed; DMs are impossible by construction (no DM API path) (2) On tenant-a-energy: a decision posted in an allowlisted channel is retrievable with `collection: conversations` and not without it (3) A Teams meeting transcript indexed after the tenant's transcript consent | 150 USD, 16 h; premium; R2 |
| RG14 | **Open WebUI tool server** to `rag-api` (`TOOL_SERVER_CONNECTIONS`), `openapi.json` subset, module ingress from open-webui pods | `modules/open-webui/chart/{values.yaml,templates/deployment.yaml}` + tests, `services/rag-api/app/main.py` (openapi tags), `modules/rag-api/chart/values.yaml` | (1) Chart tests first: env rendered only when `toolServers` set; token from the Secret, never inline (2) On tenant-a-energy Chat: a user question "search our documents for X" calls the tool and the answer cites a wiki page (3) Documented in `docs/runbooks/chat-module.md` | 60 USD, 7 h; premium; R1 |

### 4.5 Closeout (required)

| # | Unit | OWNS | Definition of done | Est. |
|---|---|---|---|---|
| RG15 | **Runbook, wiki, backlog, PRD amendment, retro**: `docs/runbooks/rag.md` (sources, adding a tenant source, resync, eval, troubleshooting table), product wiki page via `wiki-upkeep`, backlog M4/P5/P10 lines updated, PRD §2 "what exists" refreshed, `docs/status/<date>-rag-platform.md` with the eval numbers before and after | `docs/runbooks/rag.md`, `docs/plan/platform-improvement-backlog.md`, `docs/prd/rag-platform-prd.md`, `docs/status/*` | Runbook has "verified on" dates; status note links every PR and the eval table; retro lists what the next connector needs | 40 USD, 5 h; budget; R0 |

## 5. Phase summary (execution lock)

| Phase | Cards | Gate to the next phase |
|---|---|---|
| P0 | RG00-RG06 | Eval numbers on the card show hybrid (+rerank) beats vector on both seed sets; chart promoted fleet-wide; no red telemetry for one soak window |
| P1 | RG07-RG11 | Two tenants indexing from Drive or SharePoint; brightwire legacy rows purged; Pulse shows sync state |
| P2 | RG12 | Scanned PDF and PPTX searchable on the canary; parse p95 within budget |
| P3 | RG13-RG14 | `conversations` collection live on tenant-a-energy; Chat tool server verified |
| Closeout | RG15 | Runbook, wiki, status note merged |

Order inside P0: RG01 → RG02 and RG03 in parallel → RG04 → RG05 → RG06. RG04's baseline must be recorded before
RG02 reaches the fleet. Inside P1: RG07 first (the path), then RG08/RG09 in whichever order Casey's checklist
unblocks, RG10 any time after RG07, RG11 last.

## 6. Access-gated steps (names only; commands go on the EPIC card)

The seat performs 2, 3 and 6 itself since 2026-09-27; 4, 5 and 7 need a person in the Workspace, Entra or Teams
admin console and stay on the card.

1. Done 2026-09-27: Casey accepted the recommendations and delegated execution.
2. Terraform needs-apply (RG07): the `ingest` identity, Workload Identity binding `platform/ingest`, IAM condition
   on `int--ingest--*`; (RG02) `discoveryengine.googleapis.com` and `roles/discoveryengine.viewer` on the `llm-proxy` GSA; (RG12,
   optional) Document AI role for the parse identity.
3. Mint `int--ingest--<slug>--RAG_API_TOKEN` per tenant with the extended mint script (RG07).
4. Google Drive first tenant (RG08): the checklist in `docs/runbooks/spoke-documents.md` §2 (folder, identity mode,
   four `int--gdrive--<slug>--*` secrets, `mcp-gdrive` image digest and hub registration). Not done for any tenant
   today.
5. SharePoint first tenant (RG09): confirm `tenant-d` or `tenant-c`, `Sites.Selected` grant on the
   indexed site, `SITE_ALLOWLIST` value.
6. Fleet PR merges outside the merge classes the seat may merge alone (hub `mcp.servers` changes, Terraform,
   bootstrap Applications).
7. Teams transcript consent per tenant before RG13.

## 7. Risks

| Risk | Mitigation |
|---|---|
| Hub gateway rebuild republishes `charts/axle-hub` while P1 needs `mcp.servers.gdrive` registered | The registration is a values-only fleet change; the internal endpoints ship as new server digests pinned in fleet values, not chart template changes. If the rebuild also changes `templates/mcp/servers.yaml`, rebase RG08/RG09's fleet PR after it. |
| LiteLLM does not forward `task_type` or has no `/rerank` for Vertex | Both verified present on 1.102 (2026-09-27). Both stay flags defaulting to off/`none`; the eval decides; P4 owns the fallback providers. |
| Synthetic eval questions overlap the chunk wording and flatter lexical search | The seed prompt asks for a paraphrase without the chunk's rare terms; curated questions from the content repo carry `tags.origin: curated` and are reported separately. |
| Docling image size and CPU on the hub | One shared Deployment with limits; caps per document; `lite` spokes keep the in-image extractors by leaving `parseUrl` empty. |
| Purging legacy rows loses content a persona relied on | Purge only after the tenant's connectors have run (R-D7); pre-upgrade `pg_dump` hook keeps a copy; count recorded on the card. |
| Cross-namespace ingest path widens the network baseline | Egress limited to `spoke-<slug>` port 8100 from pods labelled `axle.dev/component: ingest`; ingress on the module admits those labels only; both covered by chart tests. |
| `mcp-gdrive` is not deployed; its registration belongs to the Google Workspace parity plan (an earlier change) | RG08 ships the internal endpoint code in `mcp-gdrive` and the `gdrive` source with fixture tests; the live Drive run waits for the #379 deploy (GW cards) and is not duplicated here. |
| Chat sources index something private | No DM API path exists in the sources; channel allowlists are explicit in fleet values; `acl.visibility` recorded; R-D6. |

## 8. Cost

| Phase | Cards | Dev USD | Hours |
|---|---|---|---|
| P0 | RG00-RG06 | 520 | 58 |
| P1 | RG07-RG11 | 590 | 66 |
| P2 | RG12 | 200 | 22 |
| P3 | RG13-RG14 | 210 | 23 |
| Closeout | RG15 | 40 | 5 |
| **Total** | | **1 560** (cap 1.5× = 2 340) | 174 |

The summary line in the header (1 350 / 2 025) is P0-P2 plus closeout, the scope this plan recommends approving
first; P3 is approved separately after P1 shows the connectors working.

## 9. Sources

`docs/prd/rag-platform-prd.md` §9 lists the external sources. Internal files are in the header table. Legacy
sources to port: `your-org/infra-config` `rag-indexer/src/sources/drive.js` (210 lines), `sharepoint.js`,
`fireflies.js` (316 lines), `extractors/pdf-ocr.js`, `rag-indexer/test/*.test.js`.


### RG13 implementation clarification (2026-10-01)

Teams and Mattermost channel ingestion now follow RP-D6: default-off connector Jobs
in the RAG module call governed MCP readers. The earlier P3 direct Mattermost bot-token
proposal and `charts/axle-ingest` path are superseded. Mattermost credentials stay in
`services/mcp/mattermost`; its module ingress is a separate default-off opt-in. Both
sources require exact approved public channels and store one root plus replies in
`conversations`, excluded from ordinary document search. Teams actor enforcement is
unchanged. Tenant enrollment/live acceptance and Teams transcript discovery/consent
remain open; source-scoped revocation/retention is not a cross-provider reconcile.
