# RAG platform PRD: tenant document memory, connectors and retrieval quality

- **Status:** v0.2, 2026-09-27. The body records that the recommendations were accepted that day.

> Current acceptance: [October 1 fleet and connector audit](../status/2026-10-01-rag-platform.md).
> The dated implementation and pending lists below are historical; use the latest audit for live state.

v0.2, 2026-09-27. Written by the operator seat for Casey after the RAG review of 2026-09-26. Casey accepted the
recommendations on 2026-09-27 and delegated execution to the operator seat ("proceed with implementation, don't stop
for human gates"); decisions R-D1..R-D14 are **taken** as recommended, with the v0.2 amendments below. The
implementation plan is `docs/plan/rag-platform-plan.md`. Status as built: `docs/status/2026-09-27-rag-platform.md`,
runbook `docs/runbooks/rag.md`.

v0.2 amendments (review of v0.1, 2026-09-27):

1. Rerank goes through LiteLLM (`POST /rerank`, model `vertex_ai/semantic-ranker-default@latest`) on the tenant key,
   not a direct Discovery Engine call from the spoke pod: §16 and §5.4 keep every model call on the budget plane, and
   spoke pods need no Google egress. Verified: LiteLLM 1.102 ships the Vertex rerank transformation; Discovery Engine
   is not enabled in the project and `roles/discoveryengine.viewer` on the `llm-proxy` identity carries
   `discoveryengine.rankingConfigs.rank` (Terraform).
2. `min_score` keeps its v1 meaning (cosine) only in `vector` mode. In `hybrid` and `lexical` modes a chunk found by
   the lexical leg is never dropped by `min_score`, otherwise exact-term hits with a weak embedding match are fused
   and then discarded.
3. Card numbering in §8 follows the implementation plan.
4. Golden sets are seeded on every active spoke (synthetic questions generated from each tenant's own corpus, plus an
   optional curated file in the content repo), so the P0 exit "recall@5 on every spoke" is measurable.
5. Connector credentials stay in the MCP servers for every connector, Fireflies included (`mcp-fireflies` gets the
   same internal export endpoint as `mcp-gdrive` and `mcp-sharepoint`).
6. The Document AI parse provider needs Google API egress from the parse pod (Private Google Access range only);
   the Docling default needs none.
7. Verified 2026-09-27: LiteLLM forwards `input_type` / `task_type` to Vertex embeddings. Vertex embeds with
   `RETRIEVAL_QUERY` when no task type is sent, so today's documents were embedded as queries; turning task types on
   needs a forced re-index per tenant (cheap, §5.4).

Relates to: platform PRD §14.2 (modules), §15 (integration plane: connector credentials stay hub-side), §16 (LiteLLM
is the only model path), §20 (tenant state backups); `docs/runbooks/agent-memory.md` (the four memory planes);
`docs/plan/platform-improvement-backlog.md` items M4 (OCR and connectors) and P10 (e-mail and ingest workers);
`docs/status/2026-09-21-modules-rag-docs-books.md` (module as shipped).

## Workspace governance amendment (2026-09-28)

The [Axle Workspace capabilities PRD](workspace-agent-capabilities-prd.md) supersedes the deferral of
per-user/persona permission enforcement in section 5.3 and R-D11. This is a new requirement, not a claim that
restricted retrieval is implemented. Existing tenant-wide corpora must contain only content explicitly approved
for their full tenant audience. Restricted employee mail, calendar details and private documents may not be
activated in that shared corpus until authenticated audience enforcement covers search, fetch, list, citations,
caches and derived memory. Organization-wide ingestion, interactive retrieval and CRM publication are separate
authorities. Future Workspace implementation plans will define this work; the existing RAG plan does not authorize
broader source activation by itself.

## Implementation reconciliation (2026-09-27)

The implemented topology is authoritative over the original hub-worker proposal below: governed MCP connector CronJobs run in the tenant namespace (plan RP-D6), and Docling runs as a loopback-only native sidecar of each indexing Job. Connector credentials remain in the governed MCP servers. No axle-ingest chart or internal export endpoint is required.

P0-P2 are implemented and verified on Tenant A plus Tenant D. Drive download/export, pagination and
reconciliation guards are released, and the Documents telemetry chain is live through Pulse. Tenant D's
governed SharePoint connector indexed 13 live documents from a 20-file crawl and passed a hybrid+rerank retrieval
check; its second crawl kept all 13 unchanged and made no reconciliation deletes. Brightwire runs the same signed
RAG/parse release. Its identity and allowlist are mounted, Workspace APIs now use the Private VIP and the project APIs
are enabled, but Drive returns 404 for the allowlisted Shared Drive/folder because the configured identity cannot see
it. The partial-listing guard prevented reconciliation, no content was read and no recurring Drive schedule exists.
Remaining-roster rollout and P3 are outstanding. P4 remains a separate follow-up. Small synthetic
canary evaluations and the live retrieval smoke test are not held-out evidence of general retrieval gains.

## 1. Trigger

Casey asked on 2026-09-26 whether the RAG architecture is best practice, whether Google Drive and SharePoint documents
(PDFs, Google Docs) are indexed correctly, whether chat threads (Mattermost, Open WebUI, Microsoft Teams) should be
indexed too, whether an open-source RAG system should be adopted instead of building, and whether GCP or Azure tools
should be used. The review found:

- Nothing on Axle indexes Drive, SharePoint, Fireflies or e-mail. The `rag-indexer` image registers two sources,
  `gcs` (the tenant docs bucket) and `files`; the legacy `infra-config/rag-indexer` had five (`drive`, `sharepoint`,
  `fireflies`, `docs`, `files`) and a tesseract OCR ladder. The platform PRD moved connector credentials hub-side
  (§15) and the workers were never rebuilt there.
- The legacy corpora were restored at migration with their chunk vectors nulled on purpose (`sanitize-dump.py
  --null-column public.chunks:embedding`, because the legacy vectors were OpenAI `text-embedding-3-small` at 1536
  dimensions). Brightwire's database holds 969 documents (528 Drive, 146 Gmail, 124 Fireflies, 134 gcp-admin-docs,
  36 docs bucket); only the 36 docs-bucket documents have vectors. The `/search` predicate `1 - (embedding <=> q) >=
  min_score` is NULL for the rest, so they never match, while `rag_list_documents` still lists them. The
  "re-embed pending" follow-up in fleet `docs/migration/brightwire-data-import.md` was not done. Tenant F holds
  2 103 such documents.
- The `rag-search` skill tells agents the corpus includes "ingested Drive or SharePoint files". It does not.
- At query time the governed servers do not fill the gap: `mcp-gdrive` `gdrive_get_doc` exports Google Docs to
  text but answers "binary or non-text file: content not exported" for PDF and DOCX; `mcp-sharepoint`
  `sharepoint_download_file` returns base64 for anything that is not UTF-8 text.
- Retrieval is a single cosine top-k over 2 000-character fixed windows with no lexical leg, no reranking, no
  metadata filter and no evaluation set.

## 2. What exists today

| Piece | State | Where |
|---|---|---|
| `rag-api` module | FastAPI + psycopg2 + pgvector 0.3.0; per-tenant database `<slug>_rag` and role; bearer auth mandatory; embeddings through LiteLLM on the tenant key (`text-embedding-005`, 768 dims); HNSW cosine index; NUL/surrogate sanitization; dimension guard; backup, migrate, verify and restore hooks; `/ingest`, `/search`, `/documents`, `DELETE /documents/{id}` | `services/rag-api`, `modules/rag-api` |
| `rag-indexer` CronJob | Node 22, daily 08:00 UTC per spoke, sources `gcs` + `files`; text-layer PDF (pdf-parse) and DOCX (mammoth); md/txt/json/yaml/csv/html; chunk 2 000 chars / 200 overlap, 50-char floor; incremental by content hash; guarded reconcile; status JSON to /tmp | `services/rag-indexer`, `modules/rag-api/chart/templates/cronjob-indexer.yaml` |
| Agent surface | stdio MCP shim `rag-mcp` in the gateway image: `rag_search` (query, top_k, min_score), `rag_list_documents`; `gateway.memory.rag.enabled: true` on all eight spokes | `services/gateway-image/tools/rag-mcp.py`, spoke-base skill `rag-search` |
| Corpus feed | Content repo `publish` workflow → `gs://<project>-<slug>-docs/documents/` (wiki, product wiki, showcase HTML); buckets hold md, html, json, txt and assets; no PDFs or Google Docs anywhere | `docs/runbooks/spoke-wiki.md` |
| Live state (2026-09-26) | CronJobs green on all seven active spokes; corpora are 12 to 37 embedded documents each plus the dead legacy rows | indexer job logs |
| Governed connectors | `mcp-gdrive` (read + write, folder allowlist, Docs export), `mcp-sharepoint` (18 tools, Graph app-only, site allowlist), `mcp-fireflies`, `mcp-gmail`, `mcp-outlook`, `mcp-ms-teams` all hub-side | `services/mcp/*`, fleet `hub/values.yaml` |
| Other memory planes | memorySearch (sqlite-vec over MEMORY.md, memory files and session transcripts), MemPalace (verbatim drawers, knowledge graph); Open WebUI has its own Chroma store for user uploads | `docs/runbooks/agent-memory.md` |
| Legacy reference | `infra-config/rag-indexer` (five sources, OCR, per-tenant `rag/profiles/*.yaml`), `infra-config/vm/rag-api` (same HTTP contract) | GitHub `your-org/infra-config` |

## 3. Gaps found

1. **No connectors.** Drive, SharePoint/OneDrive, Fireflies, Gmail/Outlook and Teams transcripts are not ingested
   (backlog M4, P10). The docs bucket is the only feed, so the RAG holds what the content repo publishes and
   nothing a customer keeps in their own document system.
2. **Dead legacy rows.** About 2 900 restored documents across brightwire, tenant-f, tenant-c and
   tenant-a-energy have NULL vectors: unsearchable, but listed, counted by the incremental sync and backed up daily.
3. **Dense-only retrieval.** Exact terms (names, SKUs, dates, clause numbers) rank poorly; no BM25 leg, no
   reciprocal-rank fusion, no reranker, no `collection` filter, no per-document diversity cap.
4. **Naive chunking.** Fixed character windows cut headings, tables and pages; chunks carry no title or section
   context, so embeddings and citations are weaker than they need to be.
5. **Symmetric embeddings.** Vertex embedding models accept `RETRIEVAL_DOCUMENT` / `RETRIEVAL_QUERY` task types;
   the OpenAI-compatible call sends none.
6. **No OCR, thin format coverage.** Scanned PDFs are skipped (`pdf_empty_text`); no PPTX, XLSX, Google Sheets or
   Slides; images and diagrams are ignored.
7. **No quality measurement.** The verify hook proves the pipeline works on one probe document; nothing measures
   recall on real questions, so regressions and model swaps are unmeasured.
8. **No ingestion visibility.** The status JSON dies with the pod; the Control API and Pulse show nothing about
   what is indexed, when, or what failed.
9. **Small defects.** A renamed document with the same source gets a new id and the old row is never reconciled
   (duplicates); `wiki/README.md` and `wiki/_category_.json` rank beside real pages; the skill text is wrong.
10. **Chat is not a source, and should not become one by accident.** Nothing indexes Mattermost, Open WebUI or Teams
    threads. That is the right default today (see §4.1), but there is no designed path for the parts of chat that
    are worth keeping (meeting transcripts, decisions, pinned posts).

## 4. Casey's three questions and the market (2026-09-26)

### 4.1 Should the RAG index Mattermost, Open WebUI and Teams threads?

Not wholesale. Recommended position:

| Source | Index? | Why |
|---|---|---|
| Agent conversations (the personas' own sessions) | Already covered | memorySearch indexes `sessions`; MemPalace holds verbatim episodes. Duplicating them into RAG adds noise to document retrieval. |
| Mattermost public channels | Opt-in per channel, thread-level, `conversations` collection | Decisions and context live there, but DMs and private channels carry consent and permission problems, and raw chat drowns documents in a shared ranking. A tenant admin lists the channels; the ingest worker indexes threads (root post plus replies as one document) with channel, author and permalink metadata. Retrieval keeps `conversations` as a separate collection the agent must ask for. |
| Mattermost DMs and private channels | No | Consent; per-user permissions the RAG cannot trim today. |
| Microsoft Teams meeting transcripts | Yes, with the tenant's transcript consent (already required for the Teams bots plan) | Same value as Fireflies; the legacy hub had ambient listening and transcript access for this reason. One document per meeting: summary, action items, transcript. |
| Teams channel messages | Opt-in per channel, same shape as Mattermost | Same reasoning; Graph delta on channel messages. |
| Open WebUI chats | No | Personal conversations of individual users. The right integration is the reverse: register `rag-api` as an Open WebUI tool server so chat users can query the tenant corpus (§5.6). Open WebUI's own knowledge base stays for a user's private uploads. |
| Fireflies transcripts | Yes | Legacy source; the `mcp-fireflies` credentials already exist hub-side. |

The principle: RAG is for **documents and durable records**; chat enters it as curated records (transcripts,
decision threads) with provenance, not as a firehose. The agents already have a conversational memory plane.

### 4.2 Adopt an open-source RAG system or build our own?

Candidates reviewed:

| Option | What it is | Fit |
|---|---|---|
| **Onyx** (ex-Danswer, MIT) | Full enterprise search and chat product: 40+ connectors (Drive, SharePoint, Teams, Slack, Gmail, Confluence, ...), hybrid search on Vespa or OpenSearch, reranking, permission mirroring, its own chat UI and agents | Strongest connector library in the open-source space, but it is a second agent platform with its own UI, its own model calls and a heavy per-instance stack (search engine, Postgres, Redis, object store, model servers). Per-tenant it multiplies cost by the number of spokes; shared it breaks the per-tenant database and backup contract and the LiteLLM-only model path. Useful as a **reference implementation** for connector behaviour (delta sync, permission sync), not as the engine. |
| **RAGFlow** (Apache-2.0) | Document-centric RAG with DeepDoc layout parsing, Elasticsearch or Infinity, MySQL, MinIO, Redis | Best-in-class parsing of tables and layouts, but the same heavy multi-service footprint and another store outside pgvector. |
| **LlamaIndex / Haystack** (MIT / Apache-2.0) | Python frameworks: loaders, node parsers, retrievers, rerankers, evaluation | Libraries, not services. Usable inside `rag-api` for chunking, hybrid retrieval and evaluation without changing where data lives. LlamaIndex has the larger footprint; Haystack the stricter pipeline model. |
| **Docling** (IBM, MIT) and **Unstructured** (Apache-2.0 library) | Document conversion: PDF (text and OCR), DOCX, PPTX, XLSX, HTML, images → structured markdown with headings and tables | Replaces the hand-written pdf-parse + mammoth extractors with layout-aware output; runs as a stateless parse service. Docling's models make the image a few GB, which argues for one hub-side service, not one per tenant. |
| **Open WebUI built-in RAG** | Chroma per instance, document uploads, web search | Per-user uploads only; no connectors; not tenant-wide. |
| **Keep and extend our own** | `rag-api` + pgvector + indexer | Thin (about 1 000 lines), already integrated with the module contract (per-tenant DB, hooks, backup, verify), the governed gateway and LiteLLM. Missing pieces are well understood and small: hybrid + rerank in SQL and one API call, structure-aware chunking, connector workers. |

**Recommendation: build thin, borrow deep.** Keep `rag-api` and pgvector as the tenant store and retrieval API (they
carry the isolation, backup and audit properties the platform PRD requires). Add hybrid retrieval, reranking and
evaluation inside it, using LlamaIndex or Haystack components only where they save code. Adopt Docling for
parsing as a hub-side service. Port the legacy connector sources (Drive, SharePoint, Fireflies) into hub-side ingest
workers, using Onyx's connectors as the behavioural reference for delta sync and permission metadata. Do not adopt
Onyx or RAGFlow as the engine: both would be a second platform beside the OpenClaw personas, outside the LiteLLM
path, with a per-tenant footprint the `lite` profile cannot carry.

### 4.3 Should we use GCP or Azure managed tools?

Yes, as **pluggable providers behind our own API**, not as the index.

| Cloud service | Use | Why not more |
|---|---|---|
| Vertex AI embeddings (`text-embedding-005` today; `gemini-embedding-001` as the upgrade path) | Yes, through LiteLLM as now; pass asymmetric task types | Already the model path. |
| Vertex AI Ranking API (semantic reranker) | Yes, as the default rerank provider on GCP; stateless, per-query priced, no index to build | A cross-encoder served through LiteLLM is the open-source and AKS fallback. |
| Document AI Layout Parser and OCR | Yes, as the parse provider for scanned and complex PDFs when Docling's local OCR is insufficient; per-page priced | Docling stays the default so the open-source form works offline. |
| Vertex AI Search / Agent Search data stores with Drive and SharePoint connectors | No | Connectors are preview with uneven maturity; the index lives in Google's data store outside the tenant database, backup and audit contract; Google-only, so it breaks AKS parity and the open-source form; per-data-store pricing per tenant. Revisit when connectors are GA and if a customer asks for Gemini Enterprise specifically. |
| Vertex AI RAG Engine | No | Same reasons: a managed corpus outside pgvector; ties the platform to one cloud. |
| Cloud SQL pgvector (current) | Keep | HNSW is adequate at this scale; AlloyDB ScaNN is not needed below millions of chunks. |
| Azure AI Search with the SharePoint indexer | No for now | Indexer is preview; index outside the tenant database; only relevant on an AKS deployment. Candidate provider for the Azure form later. |
| Microsoft 365 Copilot Retrieval API | Evaluate, do not depend on | Query-time retrieval over SharePoint and OneDrive with the caller's permissions and no index copy is attractive for M365 tenants, but it needs Copilot licences per user and runs as a delegated user, which does not fit app-only agent principals. Track as a future "federated live retrieval" provider for licensed tenants. |
| Azure Document Intelligence | Later | Parse provider for the Azure form, same slot as Document AI. |

Principle: **data stays in the tenant's database; models and stateless enrichment (embed, rerank, parse) are
providers behind LiteLLM or a provider flag, with an open-source default for every slot.** This keeps the three
deployment forms (Brightwire Cloud, Axle Enterprise, Open Source) on one code path and keeps AKS possible.

## 5. Architecture

### 5.1 Principle

One retrieval API per tenant, fed by governed connectors, measured by a golden set. Every layer has an open-source
default and an optional cloud provider. Nothing leaves the tenant's database except a query and the chunks it needs
reranked.

### 5.2 Seven layers

```
 sources ──> ingest workers (hub, per tenant) ──> parse service (hub) ──> chunker ──> rag-api (spoke) ──> agents
   │             Drive changes / Graph delta /        Docling, OCR,        structure-   pgvector +          rag_search,
   │             Fireflies / Teams / Mattermost       Document AI           aware,       tsvector, hybrid   rag_fetch,
   │             docs bucket (spoke CronJob, as now)  (provider flag)      token-bound  + rerank            Open WebUI
   └── sync state + telemetry ──> Control API ──> Pulse "Documents" tab        evaluation: golden set, nightly recall
```

**L1 Sources and connectors.** Hub-side ingest worker per tenant (the planned chart `charts/axle-ingest` is not in `charts/` on this repository; current charts are `axle-argocd-bootstrap`, `axle-hub`, `axle-platform`, and `axle-spoke`. One CronJob per tenant
and source, identity `ingest`). The ingest worker never holds a connector credential: it reads listings and bytes
from an internal export endpoint of the governed MCP server (`mcp-gdrive`, `mcp-sharepoint`, `mcp-fireflies`), which
keeps the `int--<server>--<slug>--*` secrets and allowlists as PRD §15 requires.
Sources: `gdrive` (Docs, Sheets, Slides exported; PDF, DOCX, PPTX, XLSX downloaded; folder allowlist shared with
`mcp-gdrive`; incremental through the Drive changes API with a stored page token), `sharepoint` (sites and drives
from the allowlist; Graph delta links per drive), `fireflies` (since-days window, policy file), `teams` (meeting
transcripts; opt-in channels), `mattermost` (opt-in public channels, thread as document), `gcs` (unchanged, stays in
the spoke because it needs no external credential). Each connector writes documents with a stable `source` URI
(`gdrive://<id>`, `sharepoint://<drive>/<item>`, `mm://<team>/<channel>/<root>`), a web link, title, modified time,
author, a collection name and an ACL summary (`visibility: tenant | restricted`, principal hashes).

**L2 Parse service.** One stateless hub service (`services/parse`), bytes in, structured markdown out: Docling for
PDF, DOCX, PPTX, XLSX, HTML and images with local OCR; `provider: documentai` switches scanned PDFs to Document AI
Layout Parser (the parse pod then needs egress to the Private Google Access range; Docling needs no egress); the old
pdf-parse and mammoth path stays as the `lite` fallback. Size, page and time caps per
document; a skip taxonomy (`over_size`, `ocr_empty`, `unsupported`) carried into telemetry as the legacy ladder did.

**L3 Chunking.** Structure-aware: split on headings and paragraphs, keep tables and lists whole, bound by tokens
(target 400 to 512 tokens, overlap one sentence), prefix every chunk with a context header (`Title > Section >
Subsection`), record `section_path`, `page`, `chunk_index`. Short documents stay one chunk. Same code for every
source, in the indexer image and the ingest workers.

**L4 Index.** `rag-api` schema v2: `chunks` gains `tsv tsvector` (generated column, GIN index), `section_path`,
`page`, `token_count`; `documents` gains `url`, `title`, `modified_at`, `updated_at`, `acl jsonb`, `sync_run_id`;
new `sync_state` (per source: cursor, last run, counts) and `eval_questions`. Embeddings stay through LiteLLM with
task types (`RETRIEVAL_DOCUMENT` on ingest, `RETRIEVAL_QUERY` on search) when the proxy forwards them (verify in P0;
LiteLLM exposes Vertex `task_type`). Model swap (`gemini-embedding-001`, 768 to 3 072 dims) is a re-index behind the
existing dimension guard, done per tenant when the eval set shows a gain.

**L5 Retrieval.** `/search` v2 keeps the v1 fields and adds `mode` (`hybrid` default, `vector`, `lexical`),
`filters` (`collection`, `source_prefix`, `modified_after`), `rerank` (bool), `per_document` cap and returns
`citations` (url, title, section, page). Pipeline: vector top-50 and BM25 top-50 → reciprocal-rank fusion (k=60) →
optional rerank of the fused top-20 (Vertex Ranking API, or a cross-encoder through LiteLLM, or none) → diversity
cap → `top_k`. `min_score` filters on the cosine `score` in `vector` mode only; in `hybrid` and
`lexical` modes a chunk the lexical leg found is kept whatever its cosine. Rerank is a LiteLLM `/rerank` call on the
tenant key (Vertex ranker on GCP, a cross-encoder model on other forms). Latency budget 800 ms p95 without rerank, 1.5 s with. New `GET /documents/{id}` (full text, chunk
neighbours) and `GET /sync` (state per source).

**L6 Agent surface.** `rag_search` gains `collection`, `modified_after`, `rerank` and returns citations;
new `rag_fetch_document(id, chunk_range)`; `rag_list_documents` gains paging and filters, and hides documents with
no vectors. The `rag-search` skill is rewritten (collections, citations, when to ask for `conversations`). `rag-api`
is registered as an Open WebUI tool server so end users query the same corpus. Tool descriptions state what is
indexed and when it was last synced.

**L7 Quality and operations.** Golden set per tenant (20 to 50 question → expected document pairs, seeded from the
wiki and grown by the personas' misses), a nightly eval Job reporting recall@5, MRR and answer-coverage to Control
API telemetry; a `documents` telemetry record per sync run (per source: indexed, unchanged, skipped by reason,
duration); a Pulse "Documents" tab (sources, last sync, counts, failures, force-resync request); Control API request
kind `rag-source` for adding or changing a connector (fleet PR + secrets checklist, like the Drive checklist in
`docs/runbooks/spoke-documents.md`).

### 5.3 Permissions

Tenant-level isolation (per-tenant database and key) remains necessary but is sufficient only for content
explicitly approved for all intended tenant readers. ACL metadata storage is not authorization enforcement.
Restricted content must remain excluded or quarantined from the shared corpus until the Workspace requirements
below are implemented; an `ingest.restricted: index` setting alone must not make it tenant-visible.

The [Workspace PRD](workspace-agent-capabilities-prd.md), especially F10-F17 and N03/N06/N07, requires:

- Separate authenticated ingestion workloads, interactive requester/persona authority, and CRM processing mandates.
- ACL/audience filtering before lexical/vector candidate selection, reranking or model context, plus equivalent
  enforcement on direct fetch, lists, citations, previews, exports, counts and caches.
- Inherited restrictions on summaries, embeddings and derived facts; broader CRM publication only through explicit
  field/audience release policies. A source citation never grants access to its private source.
- Permission freshness, revocation, deletion and retention propagation across indexes, other memory planes and
  restored backups. Unknown/stale ACL semantics fail closed.
- Authenticated user context for human queries and explicit resource-scoped mandates for background personas;
  tenant tokens and caller-selected persona names alone are insufficient for restricted access.

Chat sources remain opt-in per channel (§4.1); this amendment does not enable DMs or expand conversation scope.
Source connectors do not mutate their sources. Any CRM publication is a separately governed write capability.
The current implementation and historical acceptance evidence above do not yet prove these new controls.

### 5.4 Cost

Embeddings: one pass over a tenant corpus of 10 000 chunks at 400 tokens is about 4 M tokens; at Vertex list price
that is under one dollar, so re-indexing is cheap and should be routine. Rerank: per-query priced; on by default for
agent searches (a few thousand per tenant per month), off for eval sweeps unless measuring it. Parse: Docling is CPU
time on the hub (one shared service, bursty); Document AI is per page and opt-in per tenant. All model calls stay on
the tenant's LiteLLM key so the budget control plane sees them.

## 6. Phases

| Phase | Scope | Exit criterion |
|---|---|---|
| **P0 Retrieval quality and cleanup** | Hybrid search + RRF, rerank provider slot (Vertex Ranking API, LiteLLM cross-encoder, none), structure-aware chunking with context headers, task-typed embeddings, golden set + eval Job, hide or purge the NULL-vector rows, rename reconcile fix, skill and tool text fixes | Eval recall@5 reported on all spokes; brightwire and tenant-f list only searchable documents; a "Siemens Remote Services" style exact-term query hits the right document |
| **P1 Connectors** | Hub-side ingest worker chart; `gdrive` (Docs/Sheets/Slides export, PDF, DOCX; changes API) and `sharepoint` (Graph delta) sources ported from legacy with ACL metadata; `fireflies`; `sync_state`; `documents` telemetry; Pulse "Documents" tab; `rag-source` request kind | Brightwire Drive folder and Tenant D SharePoint site indexed incrementally; the personas cite Drive PDFs |
| **P2 Parse service** | `services/parse` with Docling (PDF text + OCR, DOCX, PPTX, XLSX, HTML, images), Document AI provider flag, skip taxonomy; indexer and workers call it | Scanned PDF and a PPTX deck searchable on the canary; skip reasons visible in telemetry |
| **P3 Conversations** | Teams meeting transcripts, opt-in Teams and Mattermost channels as `conversations`; Open WebUI tool server | A decision made in a Mattermost thread is retrievable with its permalink; Open WebUI users can query the corpus |
| **P4 Providers and forms** | `gemini-embedding-001` evaluation and per-tenant re-index; Azure providers (Document Intelligence, cross-encoder) for AKS parity; Copilot Retrieval API spike for licensed M365 tenants | Eval shows the embedding swap gain or the swap is dropped; provider matrix documented |

P0 is independent of any Casey-only step. P1 needs, per tenant, the Drive or SharePoint identity and allowlist
already described in `docs/runbooks/spoke-documents.md` §2 and §3 (the same secrets the governed servers use, no new
ones for Google; SharePoint needs `Sites.Selected` grants on the indexed sites).

## 7. Decisions (proposed)

| # | Decision | Recommendation |
|---|---|---|
| R-D1 | Engine: keep and extend `rag-api` + pgvector rather than adopt Onyx or RAGFlow | Keep; Onyx as connector reference only |
| R-D2 | Retrieval: hybrid (vector + BM25, RRF) with an optional rerank provider, default on for agent queries | Yes |
| R-D3 | Rerank provider on GCP: Vertex AI Ranking API **served through LiteLLM `/rerank`** on the tenant key; open-source and AKS fallback: a cross-encoder model behind the same LiteLLM route | Yes (v0.2) |
| R-D4 | Parsing: Docling as a loopback sidecar of each indexing Job; Document AI remains an opt-in provider slot for scanned PDFs | Yes; reconciled to the deployed topology |
| R-D5 | Connectors run as tenant-module CronJobs and call credential-holding MCP servers through the governed gateway (plan RP-D6); no internal export endpoint or second credential mount | Yes; v0.2 proposal superseded by RP-D6 |
| R-D6 | Sources in scope: docs bucket, Google Drive, SharePoint/OneDrive, Fireflies, Teams transcripts; opt-in Teams and Mattermost channels; not Open WebUI chats, DMs or private channels | Yes |
| R-D7 | Legacy NULL-vector rows: purge (the connectors rebuild them) rather than re-embed the stored text | Purge, after P1 connectors exist for that tenant; hide from listing in P0 |
| R-D8 | Embedding model: stay on `text-embedding-005` for P0-P3; evaluate `gemini-embedding-001` in P4 against the golden set | Yes |
| R-D9 | Managed indexes (Vertex AI Search, Vertex RAG Engine, Azure AI Search) are not used as the tenant index | Yes |
| R-D10 | Copilot Retrieval API: spike only, for tenants with Copilot licences | Yes |
| R-D11 | Tenant isolation for explicitly tenant-visible corpora; per-user/persona and source-ACL enforcement is a prerequisite for restricted Workspace content, including employee mail/calendar and derived memory | Amended 2026-09-28 by the Workspace capabilities PRD; implementation pending |
| R-D12 | Quality gate: a golden set per tenant and a nightly eval Job are part of the module's verification, not optional | Yes |
| R-D13 | Open WebUI: register `rag-api` as a tool server; do not index its chats | Yes |
| R-D14 | Order: P0 → P1 → P2 → P3 → P4; P1 gdrive before sharepoint (brightwire is the canary, Tenant D the first M365 tenant) | Yes |

## 8. Work, as cards

Card numbers follow `docs/plan/rag-platform-plan.md` §4 (the plan is authoritative for scope and definitions of done).

- **RG00 EPIC** RAG platform (this PRD, decisions, phase gates).
- **RG01** `rag-api` schema v2 (tsvector, metadata, `sync_state`, `eval_questions`, `eval_runs`) with the migration hook.
- **RG02** Hybrid `/search` v2 with RRF, filters, citations, diversity cap; rerank through LiteLLM; task-typed embeddings behind a flag.
- **RG03** Structure-aware chunker with context headers.
- **RG04** Golden set (synthetic seed on every spoke + curated file), `POST /eval/run`, nightly eval Job.
- **RG05** `/status`, `/documents` v2, `/sync`, maintenance purge; sidecar `body.documents`.
- **RG06** Defects and surface: rename dedupe and the unique `source` index, wiki exclusions, `rag-mcp` v0.2, skill rewrite.
- **RG07** `charts/axle-ingest` (not present under `charts/` in this repository), the `ingest` identity and the hub-to-spoke path.
- **RG08** `mcp-gdrive` internal export endpoint + `gdrive` source.
- **RG09** `mcp-sharepoint` internal export endpoint + `sharepoint` source.
- **RG10** `mcp-fireflies` internal export endpoint + `fireflies` source.
- **RG11** Pulse "Documents" tab and `rag-source` request kind.
- **RG12** `services/parse` (Docling, OCR, Document AI flag, caps, skip taxonomy).
- **RG13** Teams transcripts and opt-in channel connectors; Mattermost thread connector.
- **RG14** Open WebUI tool server registration.
- **RG15** Closeout: runbook, wiki, backlog, status note. P4 (`gemini-embedding-001`, Azure providers, Copilot Retrieval spike) is not carded.

## 9. Sources

Internal: `services/rag-api`, `services/rag-indexer`, `modules/rag-api`, `services/gateway-image/tools/rag-mcp.py`,
`services/mcp/gdrive`, `services/mcp/sharepoint`, `docs/runbooks/agent-memory.md`, `docs/runbooks/spoke-documents.md`,
`docs/runbooks/spoke-wiki.md`, `docs/plan/platform-improvement-backlog.md` (M4, P5, P10), fleet
`docs/migration/*-data-import.md`, GitHub `your-org/infra-config` (`rag-indexer/src/sources/*.js`,
`rag-indexer/src/extractors/pdf-ocr.js`, `rag/profiles/*.yaml`, `docs/rag-profile-schema-design.md`).

External (read 2026-09-26):
- Google Cloud, "Improve search and RAG quality with ranking API" — https://docs.cloud.google.com/generative-ai-app-builder/docs/ranking
- Google Cloud, "Use Document AI layout parser with Vertex AI RAG Engine" — https://docs.cloud.google.com/vertex-ai/generative-ai/docs/rag-engine/layout-parser-integration
- Google Cloud, "Create a search data store" (connector status) — https://docs.cloud.google.com/generative-ai-app-builder/docs/create-data-store-es
- Microsoft Learn, "SharePoint in Microsoft 365 indexer (preview)" — https://learn.microsoft.com/en-us/azure/search/search-how-to-index-sharepoint-online
- Microsoft Learn, "Microsoft 365 Copilot Retrieval API overview" — https://learn.microsoft.com/en-us/microsoft-365/copilot/extensibility/api/ai-services/retrieval/overview
- Onyx, repository and connector list — https://github.com/onyx-dot-app/onyx
- ParadeDB, "Hybrid search in PostgreSQL: the missing manual" — https://www.paradedb.com/blog/hybrid-search-in-postgresql-the-missing-manual
- "Building hybrid search for RAG: pgvector + full-text search with RRF" — https://dev.to/lpossamai/building-hybrid-search-for-rag-combining-pgvector-and-full-text-search-with-reciprocal-rank-fusion-6nk
- Framework comparisons (LlamaIndex, Haystack, RAGFlow) — https://www.firecrawl.dev/blog/best-open-source-rag-frameworks
