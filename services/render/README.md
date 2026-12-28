# Hub render service (`render`)

Phase 1 of the fleet-rendering PRD (`docs/prd/fleet-rendering-prd.md`): one shared, hub-hosted renderer for
Mermaid -> SVG/PNG and HTML -> PDF, so agents and modules stop installing their own browsers. Tenant-site
screenshots stay per spoke and are not this service.

The supported deployment is one Cloud Run service with the same two containers (scale to zero, internal
ingress). The in-cluster pod (`charts/axle-hub` `render.enabled`, namespace `render`) is the fallback and
stays off. Both are in `docs/runbooks/hub-render-service.md`.

The two containers:

| Container | Image | Job |
|---|---|---|
| `render-api` | this directory (`render`) | Auth, validation, the fair queue, audit; Mermaid through `@mermaid-js/mermaid-cli` on Debian Chromium; geometry checks; PDF page previews (poppler) |
| `gotenberg` | upstream `gotenberg/gotenberg` 8 `-chromium` variant (no LibreOffice), pinned by digest | HTML -> PDF only, bound to `127.0.0.1:3000`, page JavaScript off, `file:///tmp` allow list, remote downloads and webhooks off |

Only the Control API calls it (`POST /api/tenants/<slug>/render/{diagram,html}`); agents reach it through the
Axle MCP tools `diagram_render` and `html_render`.

## API

| Route | Body | Answer |
|---|---|---|
| `POST /v1/mermaid` | `tenant`, `source` (≤ 64 KiB), `format` `png`\|`svg`, `scale` 1\|2, `theme` `default`\|`neutral`\|`brand` + `brand` (brand.json `diagram` block), `layout` `dagre`\|`elk`, `background`, `maxEdge`, `maxNodes` | `artifact` (base64), `preview` (PNG, longest side ≤ 1200 px), `checks[]`, `summary`, `sourceSha256`, timings, engine versions |
| `POST /v1/html` | `tenant`, `html` (≤ 10 MiB, self-contained), `paper`, `landscape`, `marginsIn`, `printBackground`, `preferCssPageSize`, `scale`, `previews` (0-10) | `artifact` (PDF, base64, `pages`), `previews[]` (page PNGs), timings, engine versions |
| `GET /healthz`, `GET /readyz` | | liveness; readiness includes Gotenberg |

Errors are `{error, code, details?}` with `code` one of `invalid_request`, `too_large`, `unauthorized`,
`forbidden`, `tenant_mismatch`, `external_reference`, `parse_error`, `canvas_too_large`, `busy`, `timeout`,
`engine_unavailable`.

### Geometry checks (the deterministic half of the visual-QA gate)

Measured from the rendered SVG's DOM with page JavaScript off. Errors: `node_overlap`, `label_clipped`,
`label_overflow`, `canvas_too_large`. Warnings: `edge_label_overlap`, `edge_crossing`, `too_many_nodes`. The
authoring agent's vision pass on `preview` comes after these, then SHIP / FIX / ESCALATE (3-round cap) per the
mermaid skill.

## Security model

- **Identity.** Every call carries a short-lived EdDSA JWT minted by the Control API with its tenant JWT key
  (`iss axle-control-api`, `aud axle-render`, `sub tenant:<slug>`, `caller agent|module`, `actor`). render-api
  holds only the public key. A body `tenant` that differs from the token's is `403 tenant_mismatch`, so a leaked
  per-tenant credential renders only as its own tenant. Agent tokens live at most 10 minutes, module tokens at
  most 90 days.
- **Audit.** One JSON line per `render.performed` / `render.refused` on stdout (tenant, caller, actor, jti,
  sizes, `sourceSha256`, timings, check counts), and the Control API appends `render.performed` to its audit
  log. Never content.
- **Stateless.** A fresh incognito browser context per Mermaid call (Gotenberg 8 does the same per
  conversion), no cache, nothing on disk beyond per-call scratch in `/tmp` that is always removed.
- **No egress.** Mermaid runs with DNS mapped to nothing and a dead proxy; SVG output is sanitised in a
  JS-disabled page that aborts every non-`data:` request, then re-checked in Node (fail closed). HTML inputs with
  any fetchable reference that is not `data:` or `#fragment` are refused with `422 external_reference` before
  Gotenberg sees them. The `render` namespace NetworkPolicy allows no egress at all and ingress only from the
  Control API.
- **Fonts are baked in.** render-api: Inter, Open Sans, Noto Sans/Serif, Liberation, DejaVu (the closed brand
  set). Gotenberg: its own set (Liberation, DejaVu, Noto, Carlito/Caladea). HTML documents that need a brand font
  Gotenberg lacks (Inter) embed it as a `data:` `@font-face`.
- **Fairness.** One queue: 2 concurrent renders, 1 per tenant, module (batch) callers never take the reserved
  interactive slot, bounded queues with `busy` (429 per tenant / 503 overall).

## Configuration

| Env | Default | |
|---|---|---|
| `RENDER_JWT_PUBLIC_KEYS_FILE` | required | PEM, one or more Ed25519 SPKI keys (rotation) |
| `CHROMIUM_PATH` | `/usr/bin/chromium` | |
| `GOTENBERG_URL` | `http://127.0.0.1:3000` | |
| `RENDER_CONCURRENCY`, `RENDER_TENANT_CONCURRENCY`, `RENDER_RESERVE_INTERACTIVE` | 2, 1, 1 | |
| `RENDER_QUEUE_MAX`, `RENDER_TENANT_QUEUE_MAX`, `RENDER_QUEUE_WAIT_MS` | 32, 8, 30000 | |
| `RENDER_MERMAID_TIMEOUT_MS`, `RENDER_HTML_TIMEOUT_MS` | 30000, 60000 | |
| `RENDER_AGENT_TOKEN_MAX_SECONDS`, `RENDER_MODULE_TOKEN_MAX_DAYS` | 600, 90 | |
| `RENDER_PREVIEW_MAX_PAGES`, `RENDER_BROWSER_MAX_USES` | 10, 200 | |
| `RENDER_HTML_DISABLED` | unset | `1` serves Mermaid only (no Gotenberg container) |

## Development

```sh
npm ci                                              # downloads puppeteer's Chrome unless PUPPETEER_SKIP_DOWNLOAD=true
npm test                                            # unit tests, no browser
CHROMIUM_PATH=$(command -v chromium) npm run selftest   # real Chromium, offline
python3 .github/scripts/build_service.py render --revision dev --tag render:dev   # what CI runs (from the repo root)
```
