# RAG platform: status 2026-09-27

> Current acceptance: [October 1 fleet and connector audit](2026-10-01-rag-platform.md).
> The dated implementation and pending lists below are historical; use the latest audit for live state.

Casey accepted the PRD recommendations on 2026-09-27 and delegated execution to the operator
seat. PRD `docs/prd/rag-platform-prd.md` v0.2, plan `docs/plan/rag-platform-plan.md` v0.3,
runbook `docs/runbooks/rag.md`. EPIC: Planka board "RAG platform", card RG00.

## Built

| Card | What | PR |
|---|---|---|
| — | PRD + plan v0.2 (rerank through LiteLLM, the `min_score` rule, eval on every spoke, Fireflies behind its MCP server) | earlier change |
| RG01–RG06 | rag-api 0.4.0 (schema v3, hybrid search, rerank slot, `/status`, `/eval`, purge, rename dedupe) and rag-indexer 0.3.0 (chunker v2, extractors, excludes); `build.yaml` for both | earlier change |
| RG02 | Rerank path: Discovery Engine API + `roles/discoveryengine.viewer` on `llm-proxy@` (applied); `semantic-ranker` in the catalog and tenant tier; 14 tenant keys synced | earlier change |
| RG02 | rag-api 0.4.1: rerank the union of both legs' heads; document-level eval; stale questions skipped | earlier change |
| RG05/RG06 | rag-mcp 0.2 (filters, citations, `rag_fetch_document`) and sidecar `body.documents` | earlier change |
| RG06 | Skill rag-search 2.0.0 | earlier change |
| — | Module chart: search/rerank/eval CronJob/verify v2/purge, connectors, parse sidecar; probe fix | earlier change |
| RG08–RG10 | Governed connectors fireflies, sharepoint and gdrive (plan v0.3 RP-D6), plus the parse client; rag-indexer 0.4.0 | earlier change |
| RG12 | Parse service (Docling, OCR, models baked in) | earlier change |
| RG11 | Pulse Documents tab, `rag-source` request kind | earlier change |
| — | CI flake fix in the planka chart tests | earlier change |
| RG08 | Drive listing pagination, reconciliation guards, bounded binary download and Sheets/Slides export; rag-indexer 0.4.1 | earlier change |
| RG05/RG11 | Reproducible signed Pulse release pipeline and live Documents telemetry canary | earlier change |

## Verified on the canary (tenant-a)

- Upgrade: pre-upgrade backup, migration to v3 (66 documents, 0 duplicates), and verify v2 green (v1 contract; lexical and hybrid probes with citations; `/status`).
- Chunker v2 re-index: 27 documents. Generated player renderings and wiki scaffolding are excluded (14) and reconciled out of the corpus.
- Parse sidecar (Docling) on the cluster: ready in 53 s. It converted a DOCX with a table, an XLSX (2 tables), a PPTX, a two-page PDF and a scanned PDF (OCR, 4.5 s). Photos with no text are skipped as `ocr_empty`. Search through the full path (hybrid + rerank) returns each sample as the top hit: the scanned PDF's OCR'd sentence, an XLSX price, a PPTX bullet and a DOCX table row.
- rag-indexer 0.4.1 canary : signed digest
  `sha256:efe2306c473d53d0dab70f088ec489b653bf13802af270622342ec01b7427494`.
  The live GCS run found 32 indexable objects (14 excluded), kept 28 unchanged, skipped four
  expected image/short-content files, reconciled zero, and completed with zero source failures.
  The post-upgrade eval reproduced recall@5 1.00 and hybrid+rerank MRR 0.9242 with zero errors.
- Governed Drive release : signed mcp-gdrive digest
  `sha256:71d2b585c29b43a8621641a86997f3bbc81bc79db06f7b0b98f038c60b142d05`.
  A live connector attempt failed closed before any Drive read: Secret Manager has no
  `int--gdrive--tenant-a--DWD_GSA_EMAIL` or `FOLDER_ALLOWLIST`. A follow-up fleet change disabled the schedule again.
- Documents telemetry : axle-spoke `0.0.0-dev.20260927164709`, signed sidecar
  `sha256:5e13c8846ee87b25a84d5dc3f5cd8ef5de7c30c2d6dfb215b8653dec89a1eef5`, and signed Pulse
  `sha256:1b88fb7aee08f7d78041e4e17dfffc9d166885d657b2e0becb25ffb973660914` are live and Ready.
  The latest Control API telemetry contains RAG 0.4.1 totals (28 searchable documents, 107 embedded chunks),
  `gcs` and failed-closed `gdrive` source status, 22 questions and all four eval runs. The Pulse image contains the
  `/api/admin/documents` route and its tenant token reads the same record successfully.

| Tenant | Questions | vector R@5 / MRR | hybrid R@5 / MRR | hybrid+rerank R@5 / MRR | p95 hybrid+rerank |
|---|---|---|---|---|---|
| tenant-a (cluster) | 22 | 1.00 / 0.831 | 1.00 / 0.789 | **1.00 / 0.924** | 336 ms |
| brightwire (local, real embeddings and rerank) | 32 | 0.906 / 0.760 | 0.906 / 0.786 | **0.969 / 0.867** | 571 ms |

  Hybrid+rerank improved MRR on both synthetic seed sets; recall tied on tenant-a and improved locally on brightwire. These are smoke results, not a held-out quality gate or fleet-wide acceptance. Plain hybrid without rerank is
  not better than vector on these small corpora (22–33 documents), so rerank stays on wherever the
  key allows it. The lexical leg earns its keep on exact terms (the `SICHARGE` tests) and on larger
  corpora.

## Verified on Tenant D and Brightwire

- Tenant D now runs the signed RAG 0.4.1/indexer 0.4.1 canary release with the Docling
  sidecar and an enabled, daily governed SharePoint connector. Argo reports the RAG Application
  Synced and Healthy. The first live run listed 20 files, indexed 13, skipped six logo images as
  `too_short` and one malformed test DOCX as `fetch_failed`, and completed with `error: null`, no
  truncation and no reconciliation deletes. The indexed set includes PDF, DOCX, PPTX, Markdown and
  text documents; every indexed document has embedded chunks. A second run indexed zero, kept all
  13 documents unchanged by content hash, repeated the seven deterministic skips and reconciled zero.
- A live hybrid+rerank query for the Tenant D initial sole-member agreement returned the
  matching SharePoint DOCX and PDF in all five top results. The governed-gateway audit records the
  connector's SharePoint list and download calls as tenant `tenant-d`, read tier, allowed.
- Brightwire now runs the same signed RAG and parse release, but its Drive schedule remains absent.
  The delegated identity and folder allowlist were added during acceptance. The first read then found
  two platform prerequisites: Workspace APIs were incorrectly routed to Google's Restricted VIP and
  the Drive/Docs/Sheets/Gmail/Calendar APIs were disabled. The live DNS route now sends only Workspace
  API names to the Private VIP, the five APIs are enabled, and Terraform records both changes. The
  connector now reaches Drive, but Drive returns 404 for the allowlisted Shared Drive/folder id. That
  means the configured identity cannot see it; no listing or content read occurred and reconciliation
  remained disabled because the crawl was partial.

## Findings fixed on the way

- Adding `updated_at` with a default stamped every existing row with the same time, so the v3 dedupe could not pick the newer copy. The column is now added without a default.
- The `axle-verify` probe collection was opt-in, which would have failed the v1 verify search.
- Rerank over the fused head only lost vector-confident documents. The fix reranks the union of both legs' heads.
- The parse sidecar's `httpGet` probe with `host: 127.0.0.1` probed the node. The fix is an exec probe.
- build-images: a newer pending push run cancelled the earlier publish (concurrency group). The images were built with Cloud Build.
- Pulse was outside `build-images`, while its Cloud Build source excluded a manifest used by its tests. A follow-up Axle change
  adds the signed pipeline manifest and repairs the break-glass source set; 236 tests plus image, health and readiness
  smoke checks pass.

## Pending

1. **Rollout beyond the tested spokes**: Brightwire and Tenant D now run the canary release;
   promote it through `versions.yaml` for the remaining roster after the scheduled-run soak. Fireflies
   ingestion on Brightwire remains separate. A previous automatic approval review rejected the combined
   production rollout/Fireflies activation action without supplying a reason. Do not treat that as evidence
   that unrelated implementation or release work requires another human gate.
2. **Drive live content acceptance**: share Brightwire's configured folder with
   `gdrive-brightwire@example-project-b.iam.gserviceaccount.com`, or configure `DWD_SUBJECT` for a Workspace
   user who can see it, then rerun the crawl. For Tenant A, supply its delegated identity and folder
   allowlist. Enable each schedule only after a complete listing succeeds. No one-shot attempt read
   Brightwire Drive content.
3. **P3** (conversations: Teams and Mattermost channel threads, Open WebUI tool server). Teams transcripts need a meeting source and transcript consent. Open WebUI keeps tool servers in persistent config, so registration goes through its admin API.
4. Legacy NULL-vector rows stay hidden, not purged (R-D7), until a connector rebuilds them.

## Follow-up audit

The plan and PRD now distinguish the implemented spoke connector/parse-sidecar architecture from the original hub proposal. Drive reconciliation preserves existing documents when a listing has another page, is malformed, or stops at the file cap with folders queued. Binary routing includes PPTX/XLSX/images when parsing is configured. Local suites: mcp-gdrive 66 passed, rag-indexer 60 passed and Pulse 236 passed, zero failures. The indexer and telemetry chain are deployed and verified on Tenant A; SharePoint ingestion and retrieval are live on Tenant D; the signed runtime is live on Brightwire. Drive content acceptance and the other pending items above remain.
