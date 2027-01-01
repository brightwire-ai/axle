# parse

Document conversion for the RAG indexer (`docs/plan/rag-platform-plan.md` RG12, PRD §5.2 L2).
Bytes in, structured markdown out, with [Docling](https://github.com/docling-project/docling):
PDF (text layer, and OCR for scanned pages with RapidOCR), DOCX, PPTX, XLSX, HTML and images,
with layout analysis and table structure.

It runs as a **native sidecar** of the `module-rag-api` indexer and connector Jobs
(`indexer.parse.enabled`). It listens on `127.0.0.1:8200` and exists only while a Job runs, so a
document never leaves the tenant namespace. The indexer's `src/parse.js` sends PDF, office and
image files to it and falls back to its own pdf-parse / mammoth extractors when a PDF or DOCX
fails here.

| Endpoint | |
|---|---|
| `GET /healthz` | `{ok, version, converter: ready\|loading}` |
| `POST /convert` | raw bytes plus `X-File-Name`. Returns `{markdown, pages: [{page, markdown}], page_count, tables, status, method, warnings, elapsed_ms}`, or `{reason}`: `bad_request` 400, `over_size` 413, `unsupported` 415, `empty` / `over_pages` 422, `timeout` 504, `convert_failed` 500 |

Env: `PARSE_MAX_BYTES` (25 MiB), `PARSE_MAX_PAGES` (200), `PARSE_MAX_OUTPUT_CHARS` (2 million), `PARSE_TIMEOUT_S` (120),
`PARSE_OCR` (1), `PARSE_TABLES` (1).

`POST /convert` enforces `PARSE_MAX_BYTES` while the body streams: a `Content-Length` above the
cap is refused with 413 `over_size`, and a body that grows past the cap is stopped at that point.

The models are baked into the image at build time, since pods have no outbound HTTPS. The image
is about 5 GB: CPU torch plus about 1.4 GB of models.

## Build and test

```
docker build -t parse-local services/parse      # the test stage runs tests/test_api.py and the golden
                                                # conversions (tests/test_golden.py) offline
gcloud builds submit --project <p> --service-account projects/<p>/serviceAccounts/cloud-build@<p>.iam.gserviceaccount.com \
  --config services/parse/cloudbuild.yaml --substitutions=_TAG=dev-<sha>,_REVISION=<sha>,_KMS_KEY=gcpkms://... .
```

The golden fixtures in `tests/fixtures/` are a text PDF (pages kept), a scanned PDF (the text is
found by OCR), a DOCX with a table (rows kept as markdown), a PPTX (one section per slide) and an
XLSX (one table per sheet).
