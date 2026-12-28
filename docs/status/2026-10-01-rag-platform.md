# RAG platform acceptance — 2026-10-01

This supersedes the pending rollout and connector assertions in
[the September 27 status](2026-09-27-rag-platform.md). Implementation authority remains
[the RAG plan](../plan/rag-platform-plan.md); restricted-source activation is governed
by [Workspace permissions](../prd/workspace-agent-capabilities-prd.md).

## Fleet verified live

All eight RAG Argo Applications are Synced and Healthy. Seven active tenants report
RAG 0.4.3 and successful October 1 bucket indexing; the retired `canary` schedules
remain suspended. The shared module pin is `0.0.0-dev.20261001172242`,
including the latest parser and guarded indexer. The old sidecar dependency
is no longer a blocker.

| Tenant | Searchable documents | Embedded chunks | Connector evidence |
|---|---:|---:|---|
| tenant-a | 28 | 107 | Bucket run succeeded; Drive remains unconfigured/off |
| brightwire | 1043 | 11052 | Scheduled Drive run succeeded 07:35 UTC; 1516 items, 4 indexed, 934 unchanged, 578 skips |
| tenant-b | 9 | 34 | Bucket run succeeded |
| tenant-c | 2527 | 172244 | Complete SharePoint acceptance run succeeded 17:39 UTC; 6383 items, 2507 unchanged, 3876 skips, 251 reconciled |
| tenant-d | 17 | 82 | SharePoint fails closed; latest successful sync remains September 28 |
| tenant-e | 9 | 33 | Bucket run succeeded |
| tenant-f | 12 | 77 | Scheduled Drive run succeeded 07:26 UTC; one unchanged approved source document |

Counts are snapshots, not a promise that every provider file is indexable. Brightwire's
morning Drive run still reported three `tool_error` and one `fetch_failed` skip while
`error` was null; it predates the newest shared indexer pin. Confirm the next scheduled
run's failure classification and inspect those files before claiming complete coverage.
Tenant C's 251 reconciled rows and its October 2 automatic run remain follow-ups
from the Workspace pilot session. Do not repeat deletion or purge legacy rows to make
counts match.

The Tenant A Pulse pod successfully read `/api/tenants/tenant-a/telemetry?history=1`
with its own tenant credential: HTTP 200, RAG 0.4.3, 28 documents/107 chunks, October 1
sync state and all four evaluation modes. The Documents telemetry backend is populated.

## Retrieval evidence

Tenant A's October 1 synthetic set (22 questions) reports vector recall@5 1.0 / MRR 0.8371,
hybrid 1.0 / 0.7970, and hybrid+rerank 1.0 / 0.8523. Rerank is enabled only on Tenant A.
Other active spokes have hybrid retrieval and nightly evaluations, but their current
runtime provider is `none`. Fleet image promotion is complete; it must not be described
as fleet-wide rerank or quality acceptance. Latest synthetic hybrid recall ranges from
0.475 (Tenant C) to 1.0; held-out tenant questions are still needed for a quality gate.

## Tenant D access blocker

Both the October 1 scheduled run and `rag-sharepoint-accept-20261001`, created from the
current CronJob template, failed with `This turn has no Microsoft user on it, so files
stay closed.` The source reported zero items and retained its September 28 `last_ok_at`.
The live governed SharePoint 0.6.1 release supports `tenantPolicy.openSites` for explicitly
approved firm-wide sites, but Tenant D lists none. Membership enforcement stays
on. Site approval is required before adding `openSites`; private matter sites require
Workspace user-level retrieval authorization instead of an unattended shared-corpus bypass.

## Fireflies activation

A fleet change implements the explicitly authorized Brightwire rollout: the governed Fireflies
connector runs daily at 07:40 UTC, with a seven-day window and list limit 50. The first live
Job `rag-fireflies-accept-20261001` succeeded at 18:23 UTC: 12 transcripts indexed, zero
skips, zero reconciliation deletes, and `/status.sources.fireflies.last_ok_at` advanced.
A meeting-title query in `collection=meetings` returned five hits, matched the indexed
meeting and carried five `https://app.fireflies.ai/view/` citations. The incremental repeat `rag-fireflies-incremental-20261001` succeeded at 18:27 UTC:
zero indexed, 12 unchanged, zero skips/deletes. Gateway audit confirms tenant-scoped
read-tier list/get calls; Pulse telemetry reports 12 meeting documents and 332 chunks. No Teams/Mattermost or private Workspace source was activated.

## Chat integration (RG14)

An Axle change merged RAG 0.4.4's read-only search/list/fetch schema and default-off network
opt-ins. Build-images run 36904629601 published and verified the image signature/provenance:
`sha256:10aa026daf66252db847a4d88257772ed27cc1f8147f8cb6b934add247a6b6f7`.
A fleet change pins the Tenant A RAG and Chat charts to `0.0.0-dev.20261001181004` and the new RAG
image; both Argo Applications are Synced/Healthy with succeeded operations. The other
spokes retain the shared RAG 0.4.3 release above.

The deployed Open WebUI adapter discovered exactly `rag_search`, `rag_list_documents`
and `rag_fetch_document`, returned five search hits with citations and fetched a matching
passage. Live reader-token checks returned 403 for dry-run purge and unembedded listing,
and 404 for a known hidden legacy document. All 53 local RAG tests (including real
Postgres/pgvector) and both chart suites passed before release.

The registration helper now verifies the connection's read grant for ordinary tenant users.
Tenant A's Chat user table is empty: preflight reports `admin_ready: false`, `registered: false`.
The first administrator must sign in through SSO before the helper can register `axle-rag`
through the admin API. It creates no administrator and changes no roles. A real Chat answer
with a tool call/citation and persistence after restart remain acceptance work; direct
adapter verification alone is not that evidence.

## Additional Drive correction

The morning logs identified the four operational skips: three 53–62 MB PDFs exceeded the
server's 25 MiB download cap, and one XLSX read failed transiently. A separate routing defect
sent extensionless native Sheets/Slides to `gdrive_get_doc` instead of the available export
tool. RAG indexer 0.4.9 fixes MIME-based native export routing, treats byte-cap refusals as
`over_size`, and retries transient reads with a finite bound while preserving permission
errors as source failures. All 92 indexer tests pass, including both native formats,
authorization failures, byte caps and retry exhaustion. Normal build-images run 36907523526
signed and verified `sha256:3af8ff5a32b41b09d0d3fcaefa21b559cf2fc79db36df0caf18271c585148a57`.
The module defaults now pin that image; live canary and Drive acceptance remain pending;
the existence of the server export tool alone did not prove native-file ingestion.

## Teams implementation prepared

Indexer 0.5.0 and mcp-ms-teams 0.4.0 add opt-in channel threads, structured root/reply
pages, bounded reply pagination and a default-off chart contract. Explicit full-audience
approval and exact channel ids are mandatory. MCP 0.4.1 adds an explicit
`openChannels` policy for approved standard-channel reads while retaining actor
enforcement on other reads and all writes; no tenant policy is changed.
One root plus replies becomes a cited `conversations` document, excluded from default
search. No tenant is enrolled and no live thread acceptance is claimed. See the Teams
section of [the runbook](../runbooks/rag.md#7-teams-channel-threads-rg13-disabled-until-enrollment).

## Mattermost implementation prepared

The default-off governed reader and indexer 0.5.1 implement public-channel threads,
complete bounded reads, signed tenant selection and independent source allowlists.
Provider credentials stay server-side; private/group/DM channels and arbitrary post
lookups are refused. Module ingress is separately opt-in. Deployment, channel approval,
and live acceptance remain pending; [the package runbook](../../services/mcp/mattermost/README.md)
records the exact enrollment contract.

## Remaining source decisions
- RG13 Teams/Mattermost ingestion needs an explicit public-channel allowlist and transcript
  consent. Teams has transcript reads and join-URL lookup, but no approved meeting discovery
  feed. The governed Mattermost reader and thread connector are prepared, but the provider is not yet deployed or enrolled.
  Do not put provider bot credentials into the RAG worker as a shortcut.
- Tenant A Drive identity/allowlist remains a separate enrollment decision.
- Legacy unembedded rows remain hidden (29 on Tenant A; 125 on Tenant C at this audit).
  They are not purged without proving the corresponding source was rebuilt.


## Native export acceptance follow-up (20:06 UTC)

Brightwire's 0.4.9 Job `rag-native-drive-accept-20261001` correctly failed source health:
1516 items, five indexed, 938 unchanged, 573 skips, zero reconciliation deletes.
Newly supported Slides exposed Unicode filename headers that Fetch rejects before
parsing. Indexer 0.5.2 fixes only that transport filename, preserving
original titles and citations; all 104 tests pass. Build 36919013544 signed and
verified `sha256:be54b056ae1f2956bb3f590473f0d6900cb074c660bcf641bccbc92920bf2a2e`.

The archived `bill_determinant_example_20250302.xlsx` also OOM-killed the parser
twice at 4 GiB. A separate read-only metadata Job found 20,455,349 compressed bytes
and 166,382,434 expanded bytes, including a 159,916,900-byte worksheet. Brightwire's
next acceptance uses a 16 MiB parser input cap: this workbook is an explicit
`parse_size` skip; PDF/DOCX retain their text fallback. No extra memory or repeated
index mutations are required to inspect the source. Canary soak and corrected live
acceptance remain required before claiming this issue closed.


## Chat scope enforcement follow-up

The Workspace access-scope extension exposed a regression: the derived Chat reader
credential could assert `access.all` or a site scope. API 0.4.5 rejects
that expansion on search/list/fetch and removes those controls from Chat's schema.
A real Postgres/pgvector test with synthetic restricted/public rows failed before
the fix; all 56 API tests pass afterward. Trusted rag-mcp person-scoped requests
retain their server-credential path. No production restricted data was accessed.
Build 36921632067 signed and verified
`sha256:f9d62ebdff9c6cf9de50f0b6bdab8f90c5ab102d7f89f55f6e0159619085ad72`;
 canaries this image before final promotion.
