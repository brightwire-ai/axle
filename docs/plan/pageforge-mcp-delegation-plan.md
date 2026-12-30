# PageForge MCP, Module, and Specialist Delegation: implementation plan

| Field | Value |
|---|---|
| Status | draft (revised after P0) |
| Author | Hub-admin assistant session (Antigravity) |
| Reviewer(s) | Hub owner; independent reviewer on follow-on PRs |
| PRD | `docs/prd/drawio-diagram-editing-prd.md` (v0.10), `docs/prd/pageforge-2-prd.md`, `docs/prd/specialist-cohort-architecture-prd.md` |
| Date | 2026-12-30 |
| Cost estimate | dev: ~USD 180-320 LLM/runner + 3-5 human hours · run: ~USD 3-8/month hub `mcp-pageforge` pod (section 7) |

## 1. Summary

This plan closes the remaining MCP, delegation, skill, and module-packaging gaps in PageForge 2.0 Track A (Editable Diagrams with draw.io + Mermaid) by working backwards from six real end-user marketing workflows (UC1-UC6) plus compatibility with future Track B brand collateral (UC7). Today, the core Track A plumbing exists (Pulse `/pageforge`, static Apache-2.0 `drawio-editor`, `/v1/drawio`, Control API `/pageforge/*`, `mcp-drawio`, and the `pageforge` specialist template), but `mcp-drawio` is unwired from any agent, `main` can bypass the `pageforge` specialist via raw `control_api_request`, there is no `pageforge-module` skill, downstream seats have no PNG/SVG export helper, and `check-specialist-templates.py` fails on `pageforge/`. This plan introduces one dedicated hub MCP server (`mcp-pageforge`) wrapping Control API and the zero-egress internal `mcp-drawio` helper, registers `DATA_DOMAINS.pageforge` (`exclusivity: 'exclusive-write'`), enforces server-side write exclusivity and a tool-level 3-iteration render-fix cap, ships the `pageforge-module` skill and `pageforge_fetch_image` workspace bridge contract, and makes enabling PageForge on any new spoke a single module toggle plus one specialist commissioning call.

## 2. Current state (verified)

Verified against `axle` `main` at `8f8f8880` (2026-12-30).

| Area | Today | Source |
|---|---|---|
| `mcp-drawio` hub server | Exists, Apache-2.0 offline wrapper with 3 read tools (`drawio_get_reference`, `drawio_search_shapes`, `drawio_validate_and_repair`) and strict `egress: []` NetworkPolicy, but unwired from `DATA_DOMAINS`, `PAGEFORGE_TOOLS`, and `packs/spoke-base/defaults/agents.local.json5`. | `axle:services/mcp/drawio/src/server.ts`; `axle:charts/axle-hub/templates/mcp/drawio-network.yaml` |
| Control API PageForge routes | Serves `/api/tenants/:slug/pageforge/{folders,assets,assets/move,diagrams,diagrams/:id,mermaid,mermaid/:id,resolve-url}` with optimistic concurrency (`ifNoneMatch` / `ifMatch`), auto-rendering Mermaid SVG+PNG on save, and content-free audit. **Missing:** PNG/SVG export endpoint, server-side write exclusivity, and dedicated `mcp-pageforge` internal service principal. | `axle:services/control-api/src/pageforge.js`; `axle:services/control-api/src/app.js`; `axle:services/control-api/src/auth.js` |
| Cohort Engine (`DATA_DOMAINS`) | Byte-identical table in `control-api` and `sidecar` covers `workspace`, `sharepoint`, `gdrive`, `books`, `bank`, `crm`, `gmail`, `gcal`, and `outlook`. **Missing:** `pageforge`. The `pageforge` specialist receives `edit`, `ls`, `view_image`, `brand_profile_get`, `control_api_request` via a hardcoded `if (spec?.id === 'pageforge')` branch. | `axle:services/control-api/src/specialists.js`; `axle:services/sidecar/src/specialists.js` |
| Specialist redirect & directory | `plugins/policy-engine/dist/specialist-redirect.js` redirects non-owner `<server>__<tool>` MCP calls when an active claim exists. Sidecar routes the live Specialist Directory through `AGENTS.md` (`#253`). Raw `control_api_request` calls bypass both `stripExclusiveTools` and `specialistRedirects`. | `axle:plugins/policy-engine/dist/specialist-redirect.js`; `axle:services/sidecar/src/specialists.js` |
| Specialist template & checker | `templates/pageforge/template.json` has `exclusiveDomains: []`, `body.canSpawn: []`, omits `mermaid`, and directs the seat to raw `control_api_request` paths. `packs/tools/check-specialist-templates.py` exits `1` on `pageforge` (`body.canSpawn must hold ['engineering', 'reviewer']`). `runtime-specialists/SKILL.md` and `templates/README.md` omit `pageforge` from their tables. | `axle:packs/spoke-base/skills/runtime-specialists/templates/pageforge/template.json`; `axle:packs/tools/check-specialist-templates.py`; `axle:packs/spoke-base/skills/runtime-specialists/SKILL.md` |
| Skills | No `pageforge-module` skill in `packs/spoke-base/skills/`. Retired `marketing-pageforge-author` stub still tells agents that no live `mcp-pageforge` server exists. Downstream skills (`website-module`, `mermaid`, `google-docs`) have no PageForge export/handoff instructions. | `axle:packs/departments/marketing/skills/marketing-pageforge-author/SKILL.md`; `axle:packs/spoke-base/skills/website-module/SKILL.md` |
| Pulse module toggle & chart | `services/pulse/lib/modules.ts` gates `/pageforge` solely on `FEATURE_PAGEFORGE=true`, ignoring `pageforge` in `PULSE_MODULES`. `charts/axle-spoke/templates/pulse.yaml` renders `PULSE_DRAWIO_EDITOR_URL` only when `pulse.config.drawioEditorUrl` is set separately from `drawioEditor.hostname`. `modules/pageforge/` has no `module.yaml`. | `axle:services/pulse/lib/modules.ts`; `axle:charts/axle-spoke/templates/pulse.yaml`; `axle:modules/pageforge/` |
| Spoke `control-api` plugin | Declares `control_api_request`, `lesson_file`, `site_preview_push`, `diagram_render`, and `gdrive_doc_insert_image` in `openclaw.plugin.json`; runtime JS bundle is packaged in `agent-packs`. **Missing:** `pageforge_fetch_image` tool declaration. | `axle:packs/spoke-base/plugins/control-api/openclaw.plugin.json` |

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| Q1 | Should PageForge have a dedicated hub MCP server (`mcp-pageforge`) alongside the `pageforge` specialist? | Determines whether Cohort Engine (`DATA_DOMAINS`, `stripExclusiveTools`, `specialistRedirects`) works natively | Yes: a thin `mcp-pageforge` hub server calls Control API over cluster-internal HTTP and proxies offline XML tools to `mcp-drawio` (`egress: []`), matching `mcp-github` and `mcp-planka`. | answered |
| Q2 | How does `mcp-pageforge` authenticate to Control API without tenant tokens? | Prevents cross-tenant impersonation and keeps tokens off spoke pods | Dedicated internal credential (`MCP_PAGEFORGE_TOKEN` / `MCP_PAGEFORGE_TOKEN_FILE`) restricted by `mcpPageforgeRouteScope()` to `/api/tenants/:slug/pageforge(/*)` and `/api/tenants/:slug/render/(drawio|diagram)` with `X-Axle-Tenant === :slug` and validated `X-Axle-Persona`. Mirrors `mcpGithubRouteScope` and `mcpPlankaRouteScope`. | answered |
| Q3 | Can `mcp-drawio` stay strictly zero-egress? | Preserves N1/N6 isolation for untrusted draw.io XML parsing | Yes: `drawio-network.yaml` keeps `egress: []` and admits ingress from `governed-gateway` and `mcp-pageforge` only. | answered |
| Q4 | How do downstream seats embed verified PageForge diagrams into memos, decks, and websites without putting base64 in model context? | Keeps token costs low and reuses existing `gdrive_doc_insert_image` / `write_pptx.py` / `site_preview_push` tools | Control API `GET /api/tenants/:slug/pageforge/:kind/:id/export?format=png|svg` returns cached or on-demand rendered bytes (capped at 2 MiB); spoke plugin tool `pageforge_fetch_image` saves to workspace `diagrams/pageforge-<id>-<rev>.<ext>`. | answered |
| Q5 | Where does the spoke `control-api` OpenClaw plugin JS source live? | Scopes Phase 3a cleanly between `axle` and `agent-packs` | `axle` ships `packs/spoke-base/plugins/control-api/openclaw.plugin.json` (manifest contract); the JS runtime implementation ships in `agent-packs` (Phase 5 follow-up). | answered |
| Q6 | Does `governed-gateway` pass through MCP `image` content blocks? | Required for native 2x PNG previews on `pageforge_diagram_render` and `pageforge_mermaid_render` | Yes: verified in `axle:services/governed-gateway/src/server.ts` — only `tools/list` is buffered/filtered; `tools/call` responses are piped directly (`upRes.pipe(res)`), so native MCP `{ type: 'image', mimeType: 'image/png', data }` blocks pass through untouched. | answered |

### 3.2 What was read

- `axle:docs/plan/pageforge-2-unified-plan.md` — Track A/B split, N4/N5/N6/N7 guardrails, §4.4 write exclusivity, §4.5 3-iteration cap and specialist rules.
- `axle:docs/prd/drawio-diagram-editing-prd.md` — v0.10 evaluation criteria, 5-step human+agent loop, D1-D18 decisions.
- `axle:services/control-api/src/pageforge.js`, `auth.js`, `specialists.js` — current PageForge store, `mcpGithub`/`mcpPlanka` auth scope pattern, and `DATA_DOMAINS` contract.
- `axle:services/sidecar/src/specialists.js` — byte-identical `DATA_DOMAINS`, `stripExclusiveTools`, and `AGENTS.md` Specialist Directory injection (`#253`).
- `axle:services/mcp/drawio/src/server.ts` and `hardening.ts` — 3 offline draw.io tools and N6 XML validation/repair.
- `axle:services/mcp/github/src/control-api.ts` — typed internal Control API client pattern.
- `axle:charts/axle-hub/templates/mcp/{servers,drawio-network}.yaml` and `control-api/networkpolicy.yaml` — Hub MCP Deployment, `platformSecrets`, and NetworkPolicy patterns.
- `axle:charts/axle-hub/tests/test_mcp_github.sh` — combined Helm render test pattern for internal MCP servers.
- `axle:packs/spoke-base/skills/runtime-specialists/{SKILL.md,templates/README.md,templates/pageforge/template.json}` and `packs/tools/check-specialist-templates.py`.
- `axle:packs/spoke-base/skills/{website-module,mermaid,office-documents}/SKILL.md`, `packs/spoke-base/groups/google-workspace/skills/{google-docs,google-slides}/SKILL.md`, `packs/spoke-base/groups/office/skills/powerpoint-docs/SKILL.md`.
- `axle:services/pulse/lib/modules.ts` — Pulse feature/module gating.

### 3.3 Findings that change the plan

- The `spoke-base` `control-api` plugin in `axle` ships only `openclaw.plugin.json` and `package.json`; its runtime JS lives in `agent-packs`. Phase 3a therefore declares the `pageforge_fetch_image` contract in `axle`, while runtime plugin bundling lands in Phase 5 (`agent-packs`).
- `services/control-api/src/pageforge.js` already stores optional revision `.png`/`.svg` blobs alongside `.drawio`/`.mmd` and uses `fillObjectUrl` from `./cloud/objects/url.js`. The new `export` endpoint reuses those exact keys and renders on demand only when a human edited `.drawio` in Pulse without generating a preview PNG.
- `charts/axle-hub/templates/mcp/servers.yaml` already supports `platformSecrets` out of the box (used by `mcp-github`), so `mcp-pageforge` needs no custom Secret plumbing in `servers.yaml`.

### 3.4 Exit

`plan_ok` — all design decisions resolved for Phases 0-4 in `axle`; Phase 5 (`agent-packs` + fleet rollout + testbed live verify) is documented cleanly as downstream follow-up.

## 4. Target design

### 4.1 End-user marketing use cases (working backwards)

| # | End-user workflow | Ideal UX | Required capability |
|---|---|---|---|
| UC1 | **Create an editable diagram** (adoption path, architecture, sales process) | User asks `main` -> `main` delegates to `pageforge` -> user gets a clickable Pulse `/pageforge/diagrams/<id>` link already checked for overlaps/clipping in the target folder. | `delegate_to_specialist` + `DATA_DOMAINS.pageforge` + `mcp-pageforge` (shapes, XML validation, render check, native 2x PNG preview, atomic save). |
| UC2 | **Human edits in Pulse, then agent updates colors/steps** | User edits visually, clicks **Copy Link**, pastes URL in chat -> `pageforge` preserves human layout, applies requested edits, re-verifies, saves a new immutable revision, returns the **same** stable URL. | `pageforge_resolve_url` + `pageforge_diagram_read` (`version`) + atomic `expectedVersion` save (`ifMatch`, recoverable `409`). |
| UC3 | **Turn whiteboard photo / Lucidchart export into editable diagram** | User attaches PNG sketch or `.drawio` export -> `pageforge` extracts shapes/labels/edges and saves clean editable `.drawio`. | O1 intake rules in `pageforge-module` skill (closes `D01` after T2 PNG sample eval). |
| UC4 | **Reuse diagram on the website** | User says "put that diagram on the Services page" -> `main` fans out to `website` with the PageForge link -> `website` reads verified diagram / SVG/PNG and pushes a preview. | Read-only `pageforge__*` tools on `website` + `pageforge_fetch_image` -> `site_preview_push` (`site/media/diagrams/`). |
| UC5 | **Insert diagram into Google Doc memo or Word report** | User says "insert that diagram under 'How It Works'" -> verified 2x PNG inserted directly under that heading; editable source stays in PageForge. | Control API `export` route + `pageforge_fetch_image` writing to workspace `diagrams/` -> `gdrive_doc_insert_image` (or `word-docs` `!image`). |
| UC6 | **Insert diagram into presentations** | Day 1: `pageforge_fetch_image` + `powerpoint-docs` (`write_pptx.py` `!image`) + 1-click Pulse Download. Follow-on (Phase 3b): native `gdrive_slides_insert_image` + `office_document_save` inline `diagrams/*.png`. | Control API `export` + `pageforge_fetch_image` (Phase 3a); `mcp-gdrive` & `office-documents` follow-on (Phase 3b). |
| UC7 | **Branded 2-page brochure / one-pager (Track B, decoupled)** | Remains gated by `C10`-`C12` designer pilot + separate owner decision (`C14`-`C17`). | Reuses the exact same `mcp-pageforge`, `DATA_DOMAINS.pageforge`, `pageforge` specialist, `/pageforge` workspace, and tenant `assets` bucket. |

### 4.2 Architecture

```mermaid
flowchart LR
  User["Spoke User\n(Chat + Pulse)"] -->|"Ask / paste link"| Main["main seat\n(pageforge-module skill,\nread-only pageforge tools)"]
  User -->|"Browse, edit,\nDownload, Copy Link"| Pulse["Pulse /pageforge\n(PULSE_MODULES or\nFEATURE_PAGEFORGE)"]
  Pulse -->|"Cross-origin iframe\n(cookie-free)"| Editor["drawio-editor\n(Apache-2.0 draw.war)"]
  Main -->|"delegate_to_specialist\n(stripExclusiveTools +\nspecialistRedirects)"| PF["pageforge specialist\n(exclusive-write on\nDATA_DOMAINS.pageforge)"]
  Main -->|"1-hop fan-out\n(PageForge URL/ID)"| Web["website specialist\n(read-only pageforge tools)"]
  Main -->|"pageforge_fetch_image\n-> gdrive_doc_insert_image /\nwrite_pptx.py / site"| Docs["Memos, Decks,\nWebsite"]
  PF -->|"pageforge-pageforge__*\n(read + write + render)"| GW["governed-gateway"]
  Main -->|"8 read-only pageforge_*\ntools (no wildcard)"| GW
  Web -->|"pageforge__*\n(read-only)"| GW
  GW --> MCPPF["mcp-pageforge\n(egress: control-api +\nmcp-drawio + DNS only)"]
  MCPPF -->|"Offline XML ref / shapes /\nN6 validate & repair"| MCPDraw["mcp-drawio\n(egress: [] zero-egress)"]
  MCPPF -->|"Internal token +\nX-Axle-Tenant/Persona"| Ctrl["Control API"]
  Ctrl --> Render["services/render\n(/v1/drawio, /v1/mermaid)"]
  Ctrl --> Assets["Tenant assets bucket\n(ifNoneMatch / ifMatch)"]
  Pulse --> Assets
```

### 4.3 Unified `mcp-pageforge` tool contract (14 tools)

| Tool | Tier | Exclusive? | Backing call |
|---|---|---|---|
| `pageforge_list_folders` | `read` | No | `GET /api/tenants/:slug/pageforge/folders` |
| `pageforge_list_assets` | `read` | No | `GET /api/tenants/:slug/pageforge/assets?folderId=&kind=&q=` |
| `pageforge_resolve_url` | `read` | No | `POST /api/tenants/:slug/pageforge/resolve-url` |
| `pageforge_diagram_read` | `read` | No | `GET /api/tenants/:slug/pageforge/diagrams/:id` |
| `pageforge_mermaid_read` | `read` | No | `GET /api/tenants/:slug/pageforge/mermaid/:id` |
| `pageforge_drawio_reference` | `read` | No | Internal `mcp-drawio` `drawio_get_reference` |
| `pageforge_drawio_search_shapes` | `read` | No | Internal `mcp-drawio` `drawio_search_shapes` |
| `pageforge_drawio_validate` | `read` | No | Internal `mcp-drawio` `drawio_validate_and_repair` |
| `pageforge_create_folder` | `write` | **Yes (`pageforge`)** | `POST /api/tenants/:slug/pageforge/folders` |
| `pageforge_move_asset` | `write` | **Yes (`pageforge`)** | `POST /api/tenants/:slug/pageforge/assets/move` |
| `pageforge_diagram_render` | `write` | **Yes (`pageforge`)** | `POST /api/tenants/:slug/render/drawio` -> compact JSON + native MCP `image` block + 3-iteration cap |
| `pageforge_diagram_save` | `write` | **Yes (`pageforge`)** | `POST`/`PUT /api/tenants/:slug/pageforge/diagrams[/:id]` (atomic `expectedVersion`) |
| `pageforge_mermaid_render` | `write` | **Yes (`pageforge`)** | `POST /api/tenants/:slug/render/diagram` -> compact JSON + native MCP `image` block + 3-iteration cap |
| `pageforge_mermaid_save` | `write` | **Yes (`pageforge`)** | `POST`/`PUT /api/tenants/:slug/pageforge/mermaid[/:id]` (atomic `expectedVersion`) |

### 4.4 Layering and security invariants

- Core contains zero tenant identifiers; tenant slug and bucket/prefix come solely from authenticated server config and gateway-signed headers.
- `mcp-drawio` retains `egress: []`; `mcp-pageforge` egress is restricted strictly to `control-api`, `mcp-drawio`, and DNS.
- `mcp.servers.pageforge` defaults off/commented in `charts/axle-hub/values.yaml` so existing default Helm renders stay unchanged.
- Control API write exclusivity fails closed with HTTP `403` and an actionable `delegate_to_specialist` message whenever an active `pageforge` owner exists on the tenant.

## 5. Work breakdown

| # | Unit | Owner | Depends on | Definition of done | Spoke check | Estimate |
|---|---|---|---|---|---|---|
| Phase 0 | Control API `mcp-pageforge` principal, `GET .../export`, and server-side write exclusivity | `ctrl-api` worker | none | `mcpPageforgeRouteScope()` fails closed; `export` serves cached PNG/SVG or renders on demand; non-owner spoke writes return `403` with redirect message when `pageforge` specialist is active; `npm --prefix services/control-api test` green. | none: internal API; verified in Phase 5 | ~USD 30-50 |
| Phase 1 | Dedicated `services/mcp/pageforge` server (14 tools, native image previews, 3-iteration cap) + Hub chart NetworkPolicies & tests | `mcp-server` worker | none (aligns to Phase 0 contract) | `npm --prefix services/mcp/pageforge test` green; `charts/axle-hub/tests/test_mcp_pageforge.sh` and `test_static.sh` green; `mcp-pageforge` in `tools/release/public-allowlist.txt`; `mcp-drawio` stays `egress: []`. | none: disabled by default until hub opt-in | ~USD 60-100 |
| Phase 2 | `DATA_DOMAINS.pageforge`, specialist template v2.0.0, `pageforge-module` skill, `runtime-specialists` docs, checker fix, handoff notes | `cohort-packs` worker | none (aligns to Phase 1 tool names) | Byte-identical `DATA_DOMAINS.pageforge` in `control-api` and `sidecar`; `check-specialist-templates.py --self-test` exits `0`; `stripExclusiveTools` + `specialistRedirects` tests pass; `marketing-pageforge-author` updated; concise handoffs in `website-module`, `mermaid`, `google-docs`. | none: pack source; verified in Phase 5 | ~USD 50-80 |
| Phase 3a | Spoke `control-api` plugin contract (`pageforge_fetch_image`) | `spoke-module` worker | none | `openclaw.plugin.json` declares `pageforge_fetch_image` writing `diagrams/pageforge-<id>-<rev>.<ext>` (<= 2 MiB) via sidecar proxy. | none: runtime JS ships in `agent-packs` (Phase 5) | ~USD 10-20 |
| Phase 3b | *(Follow-on PR)* Native `gdrive_slides_insert_image` + `office_document_save` inline `diagrams/*.png` | follow-on runner | Phase 3a | Google Slides and SharePoint `.docx`/`.pptx` embed PageForge diagrams directly without `exec`. | testbed: insert diagram into Slides & SharePoint `.pptx` | ~USD 40-80 |
| Phase 4 | Pulse module toggle (`PULSE_MODULES` + `FEATURE_PAGEFORGE`), `axle-spoke` auto-derived `PULSE_DRAWIO_EDITOR_URL` + `ENVIRONMENT.md` `PageForge:` line, `docs/runbooks/pageforge-module.md` (`modules/pageforge/module.yaml` deferred to Track B standalone chart) | `spoke-module` worker | none | `services/pulse` typecheck/lint/test green; `charts/axle-spoke` tests verify flag-off, `FEATURE_PAGEFORGE`, and `modules.yaml` `pageforge` enablement; doc lint & layering green. | none: default off; verified in Phase 5 | ~USD 30-50 |
| Phase 4b | *(Optional follow-on)* Bounded cross-model `pageforge_visual_review` tool on `mcp-pageforge` | follow-on runner | Phase 1 | Calls LiteLLM `review` lane on immutable `revId` PNG, returns `SHIP`/`FIX`/`ESCALATE`. | testbed: seeded defect returns `FIX` | ~USD 30-50 |
| Phase 5 | `agent-packs` runtime plugin JS + stale wildcard cleanup + fleet canary rollout (testbed first, then customer spoke) + `D01` PNG sample + `T7`/`D16` gates | hub operator + fleet PRs | Phases 0-4 merged | Testbed passes UC1, UC2 (rev 1 -> 2, identical URL), negative exclusivity (`403` + redirect), UC4, UC5; `D01` graded; `T7` and `D16` cleared before wider customer rollout. | testbed `main` asked for diagram -> delegates to `pageforge` -> returns verified `/pageforge/diagrams/<id>` link; edit & paste back preserves layout | 2-4 human hours |

## 6. Verification and acceptance

- Full repo gate: `make lint test`
- Specialist template gate: `python3 packs/tools/check-specialist-templates.py --self-test`
- New MCP server: `npm --prefix services/mcp/pageforge test`
- Hub chart tests: `bash charts/axle-hub/tests/test_mcp_pageforge.sh && bash charts/axle-hub/tests/test_static.sh`
- Pulse checks: `cd services/pulse && npm run typecheck && npm run lint && npm test`
- Doc & layering checks: `/usr/bin/python3 ci/doc_lint.py && ci/lint.sh layering && /usr/bin/python3 ci/maintainer_policy_lint.py && /usr/bin/python3 ci/hub_admin_kit_lint.py`

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development (Phases 0-4 in `axle`) | ~USD 180-320 LLM/runner, 3-5 human hours | 4 parallel implementation slices + integration verification | 1.5x |
| Run cost (monthly, hub) | ~USD 3-8/month | One small `mcp-pageforge` pod (`egress` restricted to `control-api` + `mcp-drawio`) | — |
| Cost avoided | Eliminates duplicate per-spoke XML/tool wiring and manual base64 workarounds | One Cohort Engine domain (`pageforge`) replaces special-case specialist branching and raw REST path prompting | — |

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| Weakening `mcp-drawio` zero-egress isolation | Low / high | Keep `mcp-drawio` `egress: []`; only admit ingress from `governed-gateway` and `mcp-pageforge`. |
| `governed-gateway` alters or drops MCP `image` blocks | Medium / medium | Verify during Phase 1/5; fall back to compact summary JSON + `export` handle if needed. |
| Existing live `pageforge` specialist drift during cutover | Medium / low | Keep Control API `/pageforge/*` backwards-compatible; update live specialist record in place (preserving ID and `MEMORY.md`). |
| Default-on regression for spokes without PageForge | Low / medium | `mcp.servers.pageforge` stays off/commented in default hub values; Pulse `/pageforge` stays off unless `pageforge` is in `PULSE_MODULES` or `FEATURE_PAGEFORGE=true`. |
| Rollback | Low / low | Disable `mcp.servers.pageforge`, revert fleet pin, remove `pageforge` from `modules.yaml` / set `featureFlags.pageforge: false`; immutable bucket revisions remain intact. |

Open questions for a human:
- Confirm timing for Phase 3b (`gdrive_slides_insert_image` + `office_document_save` inline `diagrams/*.png`) and Phase 4b (`pageforge_visual_review`) after Phase 5 testbed verification.
- Complete `D01` (T2 synthetic PNG sample), `T7` (demand on another deployment), and `D16` (counsel review of `jgraph/drawio` third-party stencil notice) before broad customer rollout.

## 9. Sources

- `axle:docs/plan/pageforge-2-unified-plan.md` — unified Track A/B PageForge 2.0 plan and guardrails.
- `axle:docs/prd/drawio-diagram-editing-prd.md` — v0.10 evaluation PRD and D1-D18 decisions.
- `axle:docs/prd/pageforge-2-prd.md` — Track B collateral PRD.
- `axle:docs/prd/specialist-cohort-architecture-prd.md` — `DATA_DOMAINS`, `exclusive-write`, and `delegate_to_specialist` contracts.
- `axle:services/control-api/src/pageforge.js` — tenant-scoped PageForge object store service.
- `axle:services/control-api/src/auth.js` — `mcpGithubRouteScope` and `mcpPlankaRouteScope` internal credential pattern.
- `axle:services/control-api/src/specialists.js` — Cohort Engine `DATA_DOMAINS` and specialist tool projection.
- `axle:services/sidecar/src/specialists.js` — sidecar mirror of `DATA_DOMAINS`, `stripExclusiveTools`, and `AGENTS.md` Specialist Directory.
- `axle:services/mcp/drawio/src/server.ts` — offline draw.io MCP server.
- `axle:charts/axle-hub/templates/mcp/servers.yaml` — Hub MCP server chart template.
- `axle:charts/axle-hub/tests/test_mcp_github.sh` — combined Helm render test pattern.
- `axle:packs/tools/check-specialist-templates.py` — specialist template validator.
- `axle:services/pulse/lib/modules.ts` — Pulse module and feature flag gating.

## Implementation status

- 2026-12-30 — plan drafted (revised after P0) on branch `pageforge_mcp_delegation_plan`; swarm launched for Phases 0-4.
- 2026-12-30 — Phases 0-4 implemented and integrated on `pageforge_mcp_delegation_plan` (`mcp-pageforge` server, Control API `mcp-pageforge` principal + `export` + write exclusivity + `render.tenants`/`renderDailyCap` enforcement, `DATA_DOMAINS.pageforge`, `templates/pageforge/` v2.0.0 with least-privilege `defaultDataAccess: ["workspace", "pageforge"]` (`gdrive`/`sharepoint` explicit opt-in), read-only 8-tool `main` grant (no wildcard), `pageforge-module` skill, `pageforge_fetch_image` plugin contract, Pulse `PULSE_MODULES` toggle, `axle-spoke` auto-derived editor URL + `ENVIRONMENT.md`, `docs/runbooks/pageforge-module.md`). `modules/pageforge/module.yaml` deferred until Track B adds a standalone `modules/pageforge/chart/` (Track A is deployed chart-only via `charts/axle-hub` and `charts/axle-spoke`). Paired `agent-packs#427` runtime JS merged (`02de055b`). Phase 5 queued for fleet rollout (testbed first) and `D01`/`T7`/`D16` gates.
