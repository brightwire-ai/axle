# Document reading plan: long PDFs, scanned pages and page inspection for spoke agents

| Field | Value |
|---|---|
| Status | v0.2 draft, decisions D1-D7 pending on Planka (RAG platform board, card DR00); v0.2 adds section 10 (legacy platform lessons) and D7 |
| Date | 2026-09-30 |
| Author | operator seat (Claude Code on Casey's Mac) for Casey |
| Brief | Casey 2026-09-30: spoke agents "will need to review long PDFs and sometimes deal with PDFs that are scans, say a signature page ... some sort of image recognition process ... proceed with planning" |
| Parent | `docs/plan/rag-platform-plan.md` (RG12 parse service, RP-D6), `docs/prd/rag-platform-prd.md` §5.2; `services/mcp/sharepoint` 0.5.1 (`sharepoint_get_doc`, an earlier change / #567) |
| Sources read | `services/mcp/sharepoint/src/{server,document}.ts`, `services/parse/README.md` + `Dockerfile`, `services/rag-indexer/src/parse.js`, `modules/rag-api/chart/values.yaml` (`indexer.parse`), `docs/status/2026-09-27-rag-platform.md` (parse timings), `charts/axle-hub/templates/mcp/servers.yaml` (MCP egress policy), OpenClaw 2026.9.5 `agents/tool-images` (1200 px / 5 MB image cap), EC gateway log (`pdf` core tool unavailable on spokes), hub audit rows for EC 2026-09-30 |
| Cost estimate | dev DR01-DR06: **estimate 900 USD, cap 1 400 USD** (section 7); run: option O1 about 50-70 USD/month for one shared parse replica, option O2 about 1.50 USD per 1 000 pages, page images about 0.01 USD per page at Opus 5.5 rates |

## 1. Problem

Spoke assistants (Tenant D first) must answer questions about documents in SharePoint that are:

1. **Long**: contracts, discovery bundles, filings of 100-500 pages. `sharepoint_get_doc` returns at most
   `SHAREPOINT_MAX_DOC_CHARS` (100 000 characters, roughly 30-40 pages) with `truncated=true`; the agent
   cannot ask for "pages 120-140" or "where does it mention indemnity".
2. **Scanned**: no text layer (a signed agreement scanned to PDF, a fax, a photo saved as PDF). Since 0.5.1 the
   tool returns the first four pages as pictures the model reads directly; page five onward is invisible, and a
   60-page scan would cost about 100 000 input tokens if it were all sent as pictures.
3. **Visual**: "is the signature page signed, by whom, dated when", stamps, handwritten margins. OCR text cannot
   answer "is it signed"; only looking at the page can. The agent needs to request specific pages as pictures.

The same three needs will appear for Google Drive (`gdrive_get_doc` answers "metadata only" for binaries) and
for files attached in Teams (OpenClaw's built-in `pdf` tool is listed in the EC allowlist but is
"unavailable in the current runtime", so attachments reach the agent as paths it cannot open).

## 2. What exists today (2026-09-30)

| Piece | State | Gap |
|---|---|---|
| `sharepoint_get_doc` (mcp-sharepoint 0.5.1, hub) | Word/PowerPoint/Excel/text-layer PDF as text (100k chars), text-less PDF as up to 4 page images (tall pages in 1200 px strips), 12 MiB image budget | no page selection, no search inside a document, no OCR |
| `services/parse` (Docling + RapidOCR, models baked in, 5 GB image) | Converts PDF (OCR for scanned pages), DOCX, PPTX, XLSX, images to markdown per page; measured 4.5 s for a scanned page, 53 s cold start; 4 GiB memory request = limit | runs only as a native sidecar of RAG indexer Jobs (RP-D6); no long-running endpoint for tools |
| RAG connector (EC: SharePoint via governed gateway) | indexes SharePoint documents, OCR through the parse sidecar; `rag_search` finds passages across documents | chunk retrieval, not "read this file"; only sources the tenant enrolled; hours of latency |
| OpenClaw tool images | MCP `image` blocks become model images; resized to 1200 px / 5 MB | the model reads a picture per call; no OCR text, no page addressing |
| Model vision | Opus 5.5 reads a 1200 px page image for about 1 600-1 900 input tokens (about 0.007 USD) | fine for a handful of pages; not for 300-page scans |

## 3. Options for scanned pages (OCR)

| # | Option | Quality | Cost and footprint | Data boundary | Verdict |
|---|---|---|---|---|---|
| O1 | **Docling parse service as a shared hub Deployment** (platform namespace, `services/parse` image, one replica, called by `mcp-sharepoint` / `mcp-gdrive` over the cluster network) | high: layout, tables, RapidOCR; already tested on real scans | about 50-70 USD/month idle (1-2 vCPU, 4 GiB on Autopilot); 4.5 s per scanned page, so a 200-page scan is about 15 minutes and must run asynchronously (section 5) | bytes stay in the cluster; the hub MCP servers already hold the bytes, so no new boundary is crossed (RP-D6's "never leaves the namespace" argument covered indexing Jobs in the tenant namespace, not the hub-side reader path) | **recommended default** |
| O2 | **Google Document AI (Enterprise Document OCR)** called by the MCP server through the platform egress allowlist | highest, including handwriting and low-quality faxes; about 1-2 s per page | 1.50 USD per 1 000 pages, no idle cost; Terraform: API, processor, Workload Identity role, egress host `documentai.googleapis.com` | document bytes go to a Google API inside the same GCP project that already runs Vertex inference on the extracted text; Google Cloud DPA covers it; some tenants may still object | **recommended escalation** for handwriting-heavy tenants, behind a per-tenant flag; not the default |
| O3 | tesseract.js inside `mcp-sharepoint` (WASM, language data bundled) | lowest; poor on handwriting, skew and faxes | no infrastructure; 3-8 s per page on the MCP pod's CPU, blocks the event loop unless moved to worker threads | in-cluster | rejected: quality below what a law firm needs, and it would need its own async design anyway |
| O4 | model vision on page images (what 0.5.1 does) | reads print and handwriting, answers visual questions (signed? stamped?) | about 0.007 USD per page at Opus 5.5 input rates; context grows by about 1 800 tokens per page | pages go to the model that already sees the text | **kept for page inspection**, capped per call; not the path for reading a long scan |

## 4. Options for long documents

| # | Option | Verdict |
|---|---|---|
| L1 | Raise the character cap | no: 300 pages is about 700k characters; the turn's context and cost explode |
| L2 | **Page addressing in `sharepoint_get_doc`**: `page_from` / `page_to` (text-layer PDF via pdf-parse per page; OCR'd PDF via the cached per-page markdown), `find` (case-insensitive terms, returns page numbers with a line of context), `render_pages` (explicit pages as pictures regardless of text layer, cap 4 per call) and a default first call that returns an **outline** (page count, characters, per-page first heading or line for the first 40 pages) | **recommended**; the agent navigates like a person with a table of contents |
| L3 | Per-document RAG on demand (index the file into `rag-api` and search it) | later: DR06 evaluates whether `find` is enough; the RAG connector already covers enrolled libraries |
| L4 | Summarise the whole document with a sub-agent chain | later, on top of L2; not a platform feature |

## 5. Design (recommendation)

1. **One reader contract** in `mcp-sharepoint` first, mirrored to `mcp-gdrive`: `get_doc(site_id, drive_id, item_id, page_from?, page_to?, find?, render_pages?, max_chars?)`.
   - No page arguments: outline + first pages up to `max_chars` (unchanged behaviour for short files).
   - `page_from`/`page_to`: at most 20 pages per call, 100k characters.
   - `find`: up to 50 hits, `page: line` form; works on text-layer and OCR'd text.
   - `render_pages`: up to 4 pages (tall pages in strips) as MCP image blocks, 12 MiB budget; this is the signature-page path.
   - A text-less PDF with no page arguments keeps today's behaviour (first 4 pages as pictures) **and** starts OCR (next point) when the document has more than 4 pages.
2. **OCR through the parse service (O1)** for PDFs without a text layer, and optionally for every PDF when `PARSE_ALWAYS=1` (Docling's layout and tables beat pdf-parse's text order): `mcp-sharepoint` posts the bytes to `http://parse.platform:8200/convert` (same client contract as `services/rag-indexer/src/parse.js`, same 20 MiB / 200 page caps).
   - **Synchronous** up to `PARSE_SYNC_PAGES` (default 20, about 90 s worst case); the MCP call waits.
   - **Asynchronous** above that: the tool answers `status=converting pages=N eta_s=…` and the agent re-asks; conversion runs in the parse service's queue (one worker, bounded queue, per-tenant fairness).
   - **Cache** the per-page markdown by `(tenant, driveItem id, eTag)` in the tenant docs bucket (`gs://example-project-b-<slug>-docs/parse-cache/…`, the bucket the RAG indexer already uses) with a 30-day TTL, so a 200-page scan is converted once, not per question. The hub parse service writes only to that tenant's prefix through the existing per-tenant GSA binding (D5).
3. **Parse service as a platform Deployment**: `charts/axle-hub` (or `charts/axle-platform`) gains `parse: {enabled, image, resources, replicas: 1, queue: {maxJobs, maxPagesPerJob}}`; NetworkPolicy admits only `mcp-sharepoint` and `mcp-gdrive` pods; readiness gate waits for the model load (53 s). The existing Job-sidecar mode stays for the RAG indexer (RP-D6 unchanged).
4. **Document AI (O2)** behind `int--documentai--<slug>--ENABLED` per tenant (D1): when set, scanned pages go to Document AI instead of RapidOCR; the rest of the pipeline (cache, paging, `find`) is identical.
5. **Teams attachments (DR04)**: the spoke-side path is separate from SharePoint: OpenClaw hands the attachment as a file path in the gateway pod and the core `pdf` tool is not available in this runtime. Options: (a) upload the attachment to the tenant's SharePoint "Assistant inbox" folder through `sharepoint_upload_file` and read it with `get_doc`, or (b) a spoke plugin tool `read_attachment` that posts the bytes to the hub reader. Decide after a one-day spike (D4).
6. **Persona wording**: main's AGENTS.md gets a "long and scanned documents" paragraph: outline first, then `find` or page ranges; ask for the signature page as a picture when the question is about signatures, dates or stamps; say how many pages were read.

## 6. Work breakdown

| Card | Scope | Depends on | Estimate |
|---|---|---|---|
| DR00 | EPIC: this plan, decisions D1-D6 | - | 0.5 d |
| DR01 | `sharepoint_get_doc` paging: outline, `page_from`/`page_to`, `find`, `render_pages` (text-layer PDFs and Office text); tests with generated multi-page files | - | 1.5 d |
| DR02 | Parse service as a platform Deployment (chart, NetworkPolicy, readiness, fleet pin); `mcp-sharepoint` synchronous OCR path with the shared client; test on the EC screenshot PDF and a real scan | D1, D5 | 2 d |
| DR03 | Async conversion + per-tenant cache in the docs bucket; `status=converting`; TTL and size caps; Pulse Documents tab shows conversions | DR02, D2 | 2 d |
| DR04 | Teams attachment spike and implementation (a or b) | D4 | 1.5 d |
| DR05 | `gdrive_get_doc` parity (paging, OCR through the same service) | DR01-DR03 | 1 d |
| DR06 | Evaluation set: 10 documents (long text-layer contract, 60-page scan, signed and unsigned signature pages, fax, handwritten margin, mixed) with expected answers; run on EC test folder and tenant-a Drive; success = correct page cited, signature question answered, no truncation surprises | DR01-DR05, D6 | 1 d |

Sequence: DR01 (immediately useful, no infrastructure) → DR02 → DR03 → DR05 → DR04 → DR06.

## 7. Cost

- Dev: 9.5 seat-days at the RAG plan's rate assumptions ≈ 900 USD estimate, 1 400 USD cap (async and cache in DR03 carry the risk).
- Run: O1 one parse replica 1 vCPU / 4 GiB on Autopilot ≈ 50-70 USD/month; O2 1.50 USD per 1 000 pages; page images ≈ 0.007 USD per page (Opus 5.5 input 4 USD/MTok, about 1 800 tokens per 1200 px page). A 300-page scan read once through O1 costs compute only; through O4 it would be about 2 USD per question.

## 8. Decisions for Casey (on the Planka card)

| # | Question | Recommendation |
|---|---|---|
| D1 | OCR engine: O1 Docling in-cluster, O2 Document AI, or O1 default + O2 per-tenant flag | O1 default, O2 as a per-tenant flag |
| D2 | Where converted text is cached and for how long | tenant docs bucket, `parse-cache/` prefix, 30-day TTL, 50 MB per document cap |
| D3 | Page-image budget per call and per turn | 4 pages per call (today), persona told to ask for specific pages; no per-turn cap beyond the LLM budget |
| D4 | Teams attachments: SharePoint inbox folder (a) or spoke `read_attachment` tool (b) | spike first, lean (a) because it reuses the governed path and keeps the file where the firm can see it |
| D5 | Parse service placement: (a) shared hub Deployment, (b) one per tenant, (c) shared Cloud Run service with scale-to-zero (the legacy `pageforge-pdf` pattern, section 10) | (c) if the cold start is acceptable (measure: Docling loads models in about 53 s), else (a); per-tenant only if a contract requires it |
| D6 | Canary: EC test folder (only live SharePoint reader with a human who can retest) vs tenant-a Drive after DR05 | EC test folder with Casey's known-content files, then tenant-a Drive |
| D7 | Signature questions: read digital signatures from the PDF itself (`/Sig` fields: signer, time, tamper state) and, for tenants with the Sign (Documenso) module, answer from its API; pictures only for wet-ink scans | yes to both; adds DR01b (0.5 d) and a Documenso tool once that module is live |

## 9. Out of scope

Editing PDFs, filling forms, signing; OCR of images posted in Teams channels (covered by Teams image scopes, ticket f77172b3); redaction.

## 10. Lessons from the legacy platform (example-project-a, read 2026-09-30)

| Legacy fact | Where | What it changes here |
|---|---|---|
| The legacy RAG indexer had an in-process **OCR ladder**: text layer under `PDF_TEXT_MIN_CHARS` (50) → `pdftoppm` at 200 dpi → `tesseract` (eng only), capped at 20 pages, 25 MB, 120 s, with a skip taxonomy `ocr_empty` / `ocr_failed` / `over_pages` / `over_size`. Axle dropped it for Docling + RapidOCR on purpose (`services/rag-indexer/src/extractors/pdf.js`). | `infra-config` `rag-indexer/src/extractors/{pdf,pdf-ocr}.js`, image `rag-indexer:20260726-p1-ocr` | Keep the **ladder idea** (a thin text layer counts as a scan, not only an empty one: DR01 uses a per-page threshold, not "no text at all") and the **skip taxonomy** in the tool's messages. Do not bring tesseract back (O3 stays rejected). The 20-page cap confirms that long scans need the async path (DR03). |
| In practice the legacy OCR mostly met photos: the last Tenant F run (2026-09-27) skipped family photos as `ocr_empty` and mislabelled non-PDFs as `ocr_failed`; tenant-b never enabled OCR. | legacy Cloud Logging, `client-tenant-f` | Photos-as-PDF are the model-vision case (O4, shipped in 0.5.1), not an OCR case; DR06's evaluation set must include them so the reader routes them to pictures, not to a 20-page OCR wait. |
| **Shared PDF service on Cloud Run** (`pageforge-pdf`, Gotenberg 8): `--ingress=internal`, `--min-instances=0`, `--max-instances=3`, 1 CPU / 1 GiB, 120 s timeout, 20 MB payload; callers mint an OIDC token from the metadata server with the service URL as audience, each spoke GSA gets `roles/run.invoker`; gateway egress needed `.run.app` in the squid ACL. Verified from GKE pods and the tenant-a gateway. | `infra-config` `cloudrun/pageforge-pdf.md`, Cloud Run `pageforge-pdf` still deployed | Option (c) for D5: run Docling on Cloud Run with scale-to-zero instead of an always-on 4 GiB hub pod; idle cost drops to zero, a 200-page job scales out. Cost of that pattern: a 53 s model cold start on the first request (mitigate with `--min-instances=1` during business hours or a warmer), a 5 GB image (Cloud Run allows it), and the hub MCP servers' egress list must name the `run.app` host. Reuse the invoker-per-GSA and OIDC audience wiring as written. |
| **Documenso** (e-signature) ran on the Brightwire spoke with a webhook receiver logging `DOCUMENT_COMPLETED` events; PDFs are sealed with the tenant's PKCS#12 certificate. Axle has `modules/documenso` (dark, backlog item 47). | `infra-config` `k8s/modules/documenso/*`, axle `modules/documenso/module.yaml` | For "is it signed": a document signed on-platform carries a **digital signature** the reader can verify from the bytes (signer, time, whether the file changed since), and the Sign module's API is the authoritative status. D7 adds `signatures` to the reader output (DR01b) and, once the module is live, a `sign_status` tool. Pictures (O4) remain the path for wet-ink scans from outside. |
| The legacy gateway image shipped `imagemagick` and Python and agents had `exec`, so they converted and inspected files themselves; there was no PDF-reading skill, only `rag-search`. Axle denies `exec` on spokes. | `infra-config` `images/openclaw-gateway/Dockerfile`, `k8s/spoke-template/base/rag-search-skill` | Confirms the design: everything an agent could once do with `exec` must be a governed tool (`get_doc` paging, `render_pages`, OCR service). Also confirms "index then search" as the complement for long libraries: DR06 checks that the EC SharePoint connector covers the folders people ask about. |
| Legacy docs buckets used a **lifecycle rule** for soft-delete aging (`cloudrun/trash-lifecycle.json`). | `infra-config` | D2's `parse-cache/` TTL is a bucket lifecycle rule on the prefix, not application code. |
| Neither Document AI nor the Vision API was ever enabled in the legacy project. | `gcloud services list` on `example-project-a` | O2 has no prior art or quality data in this organisation; if chosen it starts from Terraform and a measured trial (DR06 set). |
