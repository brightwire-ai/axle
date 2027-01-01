# PageForge 2.0 unified workspace (Editable Diagrams + Collateral): implementation plan

| Field | Value |
|---|---|
| Status | draft (revised after P0 and `#2632` review) — awaiting hub owner review before implementation |
| Author | Hub-admin assistant session (Antigravity) with the hub owner |
| Reviewer(s) | Hub owner (plan review & approval); independent reviewer on subsequent PRs |
| PRD | `docs/prd/pageforge-2-prd.md`, `docs/prd/drawio-diagram-editing-prd.md` (v0.10) |
| Date | 2026-12-22 |
| Cost estimate | dev: Track A ~USD 1,100–1,900 LLM/runner + 15–22 human hours · Track B pilot/module ~USD 300–500 + designer fee · run: ~USD 5–15/mo (Track A testbed), ~USD 10–15/mo per opted-in spoke (Track B) (section 7) |

## 1. Summary

This plan consolidates **Editable Diagrams with draw.io** (`docs/prd/drawio-diagram-editing-prd.md` v0.10) and **PageForge 2.0** (`docs/prd/pageforge-2-prd.md`, `docs/reviews/pageforge-2-approach-audit.md`) into one unified spoke visual-assets and collateral workspace in Pulse at `/pageforge`, gated by `featureFlags.pageforge` (default off). End users get one easy-to-use, **structured folder browser** where **any signed-in tenant user** can open **interactive draw.io diagrams** (click, drag, edit, save, pop out), view **rendered Mermaid diagrams**, and review **marketing/collateral assets** — with one-click **Download** and **Copy Link** actions so users can paste stable PageForge URLs into agent chat (`"Update this"`) and agents can reply with clickable PageForge links. Execution is split into two independent tracks: **Track A (Diagrams: draw.io + Mermaid workspace)** proceeds immediately through evaluation closure and testbed build, while **Track B (Brand Collateral / Brochures)** remains gated by the 4-week human-designer pilot (`C10`/`C11`/`C12`) approved on 2026-11-19. Nothing in this plan authorizes code edits, fleet pins, or flag flips until the hub owner reviews and approves this plan and tracking issue `#2632`.

### Owner decisions locked (2026-12-20 & 2026-12-22)

1. **Unified Pulse surface & `#2298` scope (2026-12-20, refined 2026-12-22):** Replace legacy HTML PageForge in place with PageForge 2.0 under `featureFlags.pageforge` (default off). Unblock `#2298` to delete **only** the legacy HTML PageForge routes, UI, and helpers — including `/api/pageforge/list` and `/pageforge/preview` (which import legacy `lib/pageforge/*` helpers), plus `upload`, `rename`, `move`, `folders`, `documents`, `brand-kits`, `services/pulse/components/pageforge/*`, `services/pulse/lib/pageforge/*`, and legacy HTML browser behavior in `services/pulse/app/pageforge/*` — while **retaining** `featureFlags.pageforge` (default off), the `/pageforge` route shell, and `/wiki` intact.
2. **End-user workspace UX & pop-out (2026-12-20, expanded 2026-12-22):**
   - `/pageforge` is a **structured logical folder browser** over stable ID-based URLs (moving an asset between folders never breaks links already pasted in chat and keeps N4 ID-only security intact).
   - Supports **interactive draw.io diagrams** (`/pageforge/diagrams/[id]`, framing a platform-served, digest-pinned static draw.io webapp built from Apache-2.0 `jgraph/drawio` `draw.war` — zero files from GPL-3.0 `jgraph/docker-drawio` — on its own separate cookie-free origin), **Mermaid diagrams** (`/pageforge/mermaid/[id]`, viewing `.mmd` source + rendered SVG/PNG from `services/render` `/v1/mermaid`), and **marketing/collateral assets** (`/pageforge/collateral/[id]`, Track B).
   - Every asset provides one-click **Download** and **Copy Link** buttons. Agents accept pasted PageForge URLs in chat (extracting the validated ID server-side) and reply with clickable PageForge URLs.
   - A **"Pop out / Fullscreen"** action on `/pageforge/diagrams/[id]` opens `/pageforge/diagrams/[id]?fullscreen=1` in a new browser tab — full-viewport Pulse chrome wrapping the same cross-origin editor iframe, preserving SSO, save-bridge security, and revision history with no standalone app. Both regular and pop-out links open Pulse, never the raw editor host.
3. **Human editing roles vs. external publish (2026-12-22):** Viewing, folder organization, interactive draw.io editing/saving, revision restore, and downloads are open to **any signed-in tenant user** in the spoke realm (excluding read-only operator/viewer tickets). External collateral publish (`collateral-publish`) remains strictly **`spoke-admin`** (`spoke-admins` group) or **`hub-admin`** with version-specific human approval — never `pulse-admins` or agents.
4. **Decoupled two-track execution (2026-12-20):** Track A proceeds immediately on the unified PageForge 2.0 spine without waiting on Track B (`C10`/`C11`/`C12`). Per the 2026-11-19 approach audit (`docs/reviews/pageforge-2-approach-audit.md` §§3–4), `C11 Go` keeps the pilot workflow only; building `C14`–`C17` requires a **separate explicit owner decision** after `C11 Go`.
5. **T2 pass rule aligned (2026-12-22):** Standardized to **`≥ 52/57` total across the 3 synthetic drawings** (strict 100% on `.drawio` XML inputs — already 36/36 — and tolerant of minor visual ambiguity on the raster PNG sample), amended in `docs/prd/drawio-diagram-editing-prd.md` §8.1 to match before grading sample B.
6. **Board & issue consolidation (2026-12-20):** Track all unified work on one `PageForge 2.0` Planka board (`9000000000000001074`) under `EPIC — PageForge 2.0` (`9000000000000001075`) and GitHub `#2632`. `LO-DRAWIO` (`9000000000000001172`) is in Done and the obsolete `PageForge module` board (`9000000000000001023`) is archived as superseded.
7. **Single PageForge specialist for v1 (2026-12-22):** Ship **one** `pageforge` runtime-specialist catalog template (default off, explicitly commissioned via `main`); run independent cross-model visual review as a **bounded review pass/tool** rather than a second persistent seat; defer multi-agent marketing bench architecture while multi-agent research continues. Default interaction is `main` delegating via `delegate_to_specialist` (an optional bound channel remains opt-in), and the testbed batch focuses on Track A visual assets while customer-facing brochures stay behind `C12`.

## 2. Current state (verified)

Verified against `brightwire-ai/axle` `main` at `1be982bc` (2026-12-20) and `#2632` review checks (2026-12-22).

| Area | Today | Source |
|---|---|---|
| Pulse `/pageforge` UI & API | Legacy HTML document browser (`services/pulse/app/pageforge/page.tsx`, `preview/page.tsx`), components under `services/pulse/components/pageforge/`, storage/auth helpers under `services/pulse/lib/pageforge/`, and API routes `brand-kits`, `documents`, `folders`, `list`, `move`, `rename`, `upload`. Both `/api/pageforge/list` and `/pageforge/preview` import legacy `lib/pageforge/*` helpers. Dead `mupdf`/PDF/PNG path was removed in `#1769`. | `brightwire-ai/axle:services/pulse/app/pageforge/page.tsx`; `brightwire-ai/axle:services/pulse/app/pageforge/preview/page.tsx`; `brightwire-ai/axle:services/pulse/app/api/pageforge/list/route.ts`; `brightwire-ai/axle#1769` |
| Feature flag, nav & link-out leak | `FEATURE_PAGEFORGE` (`featureFlags.pageforge`) is off by default; nav item `/pageforge` appears only when enabled. **Verified hazard:** `getServiceUrls()` collects every `<KEY>_URL` env var except an explicit skip list, and `buildNavItems()` renders it under `More` even with `pageforge: false` — so `serviceUrls.pulseDrawioEditor` (`PULSE_DRAWIO_EDITOR_URL`) would leak a `"Pulse-drawio-editor"` link-out unless excluded or moved out of `serviceUrls`. | `brightwire-ai/axle:services/pulse/lib/modules.ts`; `brightwire-ai/axle:services/pulse/lib/nav.ts` |
| Pulse config schema (`buckets.assets`) | `schemas/pulse-config.json` sets `buckets.additionalProperties: false` and permits only `dashboards`, `datasets`, and `docs` — it **rejects `buckets.assets` today**. | `brightwire-ai/axle:schemas/pulse-config.json` |
| Storage preconditions | Pulse's `ObjectFile.save` in `services/pulse/lib/objects/index.ts` has no write precondition. However, the canonical SDK-free store client `tools/objects/node/objects.js` **already implements** `put(url, body, { ifNoneMatch, ifMatch })` and `isPreconditionFailed` (`409`/`412`) on both GCS and Azure Blob. | `brightwire-ai/axle:services/pulse/lib/objects/index.ts`; `brightwire-ai/axle:tools/objects/node/objects.js` |
| Pulse human roles | `services/pulse/lib/auth.ts` maps Keycloak `client-<slug>` realm groups (`pulse-admins`, `spoke-admins`, `pulse-viewers`) and flags read-only operator/viewer tickets (`operator: true`, `roles: ['pulse-viewer']`). | `brightwire-ai/axle:services/pulse/lib/auth.ts` |
| Shared render service & Control API | `services/render` serves `/v1/mermaid` and `/v1/html` with Chromium geometry checks and JWT auth. `RenderService` implements `diagram()` and `html()` only. No `/v1/drawio` route or client exists on `main`. | `brightwire-ai/axle:services/render/src/server.js`; `brightwire-ai/axle:services/control-api/src/renderservice.js` |
| Sandbox workflow (`#1909`) | `.github/workflows/test-tenant-a.yml` sandbox deploy and smoke steps are still TODO (`#1909`). Live branch-build trials require either a working `#1909` path or an explicit owner-approved trial exception. | `brightwire-ai/axle:.github/workflows/test-tenant-a.yml`; `brightwire-ai/axle#1909` |
| `modules/pageforge/` workshop | Phase 1a spike code only: collateral spec validator, Typst generator, D2 marker-bake and arrow/label checks, 17-row independent PDF/raster checker, defect corpus, and rejected round-1 wireframes. No `module.yaml`, `chart/`, or `mcp-pageforge`. | `brightwire-ai/axle:modules/pageforge/README.md` |
| draw.io code & spikes | None on `main`. PRD (`v0.8` → `v0.9` → `v0.10`) merged via `#2131`/`#2265`. Draft spike PRs `#2157` (T3), `#2150` (T4), and `#2151` (T5) closed 2026-12-20 pending clean re-implementation from `main`. **T0 pass**, **T1 pass w/ overlap defect**, **T2 partial** (36/36 `.drawio`; PNG sample unrun), **T3 partial** (local server passed; seat step 5 unrun), **T4 R1 failed**, **T5 R1 blocked**. | `brightwire-ai/axle:docs/prd/drawio-diagram-editing-prd.md`; `brightwire-ai/axle#2143`; `brightwire-ai/axle#2144`; `brightwire-ai/axle#2145` |
| PageForge 2.0 brochure track | Approach audit decided 2026-11-19: `C04` rejected (PR `#1422` stays draft), `C08` and `C14`–`C17` paused, `C09` optional before-evidence, `C10`/`C11`/`C12` re-scoped into a 4-week human-designer pilot (blocked on named designer + 3 claims files). | `brightwire-ai/axle:docs/reviews/pageforge-2-approach-audit.md`; `brightwire-ai/axle#1535` |
| Spoke Pulse cleanup `#2298` | Held 2026-12-15 awaiting PageForge disposition. Unblocked by Decision 1 above (legacy HTML routes only, including `/api/pageforge/list` and `/pageforge/preview`). | `brightwire-ai/axle#2298` |

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| Q1 | Supported agent MCP interface for draw.io? | Enables server-side layout & shape search (D13) | Yes: `jgraph/drawio-mcp` (Apache-2.0). `docs/prd/drawio-diagram-editing-prd.md` §3.1 | answered |
| Q2 | Plain MCP client response (no inline widget)? | Chat channels cannot render MCP Apps widgets | Full `.drawio` XML + edit URL, no preview image (T0). | answered |
| Q3 | Self-hosted `drawio-mcp` with outbound denied? | Zero-egress tenant safety (N1, N6) | Local run passed all 4 tools; 2 outbound paths disableable (`DRAWIO_ICON_SERVICE_URL=off`, local `LIBAVOID_PATH`). Gateway/render must bound compression, nesting depth, and labels. Live cluster + seat step pending (`D04`, gated on `D02` for step 5). | open (D04) |
| Q4 | Can agents write/read `.drawio` unaided? | Fallback (O1) & intake skill | T1 passed w/ overlap defect; T2 `.drawio` samples 36/36. PNG sample (21 items) unrun; aligned rule `≥ 52/57` (`D01`). | open (D01) |
| Q5 | Visual verification before sending links? | Required by D12 and N7 | Requires T4 R2 (`D02`) with real-Chromium tests, preview fidelity vs. embedded editor, and Control API client. | open (D02) |
| Q6 | Where do end users browse, edit, and share assets? | Resolves `#2298`, `#2145`, and PageForge 2.0 UX | Decided 2026-12-20/22: unified `/pageforge` structured folder browser (draw.io + Mermaid + collateral), Download, Copy Link, `?fullscreen=1` pop-out, open editing for any signed-in tenant user. | answered |
| Q7 | Do draw.io SVG exports survive Typst? | Track A → Track B integration (D4) | Believed not (`foreignObject` HTML labels dropped); tested in T6 when Track B resumes. | open (Track B) |
| Q8 | Apache-2.0 license compatibility? | Blocks bundling or public release | `jgraph/drawio` & `jgraph/drawio-mcp` are Apache-2.0; stencil term restricts Atlassian only. Zero files from GPL-3.0 `jgraph/docker-drawio`. Counsel check precedes broad/public rollout (D16). | answered (counsel pre-rollout) |
| Q9 | Demand beyond the testbed? | Gates rollout beyond testbed | T7 (≥ 2/3 users on another deployment naming a diagram) (`D06`). | open (D06) |
| Q10 | Storage for instant save + agent read + concurrency? | Prevents chat-limit failures, collisions, and lost writes | Dedicated `buckets.assets` (`PULSE_ASSETS_BUCKET`) using `tools/objects/node/objects.js` create-only revisions (`ifNoneMatch`) + atomic conditional pointer (`ifMatch`), retention policy (section 4.3). | answered (D03/D05) |
| Q11 | Can Pulse frame self-hosted draw.io safely? | Eliminates third-party egress & sandbox escape | Local prototype verified `jgraph/drawio` v32.8.8 `draw.war` (~147 MB unpacked, Apache-2.0) runs offline in a cross-origin iframe with `connect-src 'self'`. Needs formal T5 R2 (`D03`). | open (D03) |
| Q12 | How do agents save/read assets and resolve pasted links? | Enables `"Update <url>"` and clickable chat links | Governed gateway / Control API tools accepting `assetId` or pasted `/pageforge/.../<id>` URLs and returning byte-stable data + `/pageforge/.../<id>` links. | answered (D03/D05) |
| Q13 | Which seat draws & how to avoid prior marketing bench failures? | Prevents 7-seat thrash, FIX14, and tool bloat | **Decided 2026-12-22:** Single `pageforge` runtime-specialist template (default off, explicit commissioning via `main`) with a bounded cross-model visual review pass/tool, hard-enforced fix caps, machine checks first, and single critic vocabulary (section 4.5). Multi-agent marketing bench topology deferred while architecture research continues. T8a measures against `main`. | answered (T8a gate) |
| Q14 | Can the drawing seat's model lane inspect images? | Required by N7 | Testbed spoke gateway currently lacks a registered vision model id; tested in T4 (c) (`D02`). | blocked-human / config (D02) |

### 3.2 What was read

- `brightwire-ai/axle:docs/prd/drawio-diagram-editing-prd.md` (v0.8 → v0.10), `docs/prd/pageforge-2-prd.md`, `docs/prd/pageforge-module-prd.md`, `docs/reviews/pageforge-2-approach-audit.md`, `docs/plans/pageforge-implementation-plan.md` (superseded).
- Prior marketing bench forensic records: `docs/prd/pageforge-collateral-prd.md` §2.3, `docs/plans/pageforge-quality-redesign.md` §1.2, `docs/prd/specialist-cohort-architecture-prd.md`, `packs/departments/marketing/pack.yaml`, `packs/departments/marketing/skills/marketing-team-collaboration/SKILL.md`.
- Code verified for `#2632` review: `schemas/pulse-config.json`, `tools/objects/node/objects.js`, `services/pulse/lib/objects/index.ts`, `services/pulse/lib/auth.ts`, `services/pulse/lib/modules.ts`, `services/pulse/lib/nav.ts`, `services/pulse/app/api/pageforge/list/route.ts`, `services/pulse/app/pageforge/preview/page.tsx`, `services/render/src/server.js`, `services/control-api/src/renderservice.js`, `charts/axle-spoke/templates/pulse.yaml`, `.github/workflows/test-tenant-a.yml`.
- GitHub `#2143`, `#2144`, `#2145`, `#2298`, `#2632` (both review comments), `#1909`, closed draft PRs `#2150`/`#2151`/`#2157`.

### 3.3 Findings that change the plan

1. **Logic is reliable, geometry is not (T1 & T2 edit overlap):** Spoke agents must not receive drawing tools before T4 (a)/(b) pass in real Chromium. `D04` is therefore split: isolated server tests run after `D00`, while **step 5 (testbed seat tool grant) waits on `D02`**.
2. **Menu link-out leak (`serviceUrls.pulseDrawioEditor`):** `getServiceUrls()` + `buildNavItems()` expose `PULSE_DRAWIO_EDITOR_URL` as a raw menu link even when `pageforge` is off. `D03` must exclude it (or use a non-`serviceUrls` chart value) and test both flag states.
3. **`buckets.assets` schema gap & atomic preconditions:** `schemas/pulse-config.json` rejects `buckets.assets` today, and Pulse's `ObjectFile.save` lacks preconditions. `D03` adds `buckets.assets` (plus an explicit server-side staging prefix mapping for spikes before Terraform provisions `assets`) and reuses `tools/objects/node/objects.js` `ifNoneMatch` / `ifMatch` semantics rather than "last save wins".
4. **Legacy cleanup completeness (`#2298`):** `/api/pageforge/list` and `/pageforge/preview` import legacy `lib/pageforge/*` helpers and must be included in `#2298` deletion scope alongside the other legacy HTML routes.
5. **No-MCP fallback & `#1909` testbed path:** `.github/workflows/test-tenant-a.yml` sandbox deploy/smoke steps are still TODO (`#1909`). Live branch trials require either `#1909` or a directly authorized owner exception. On the no-MCP fallback path, **T1, T4 (with preview fidelity + working preview route), and T5 remain mandatory**.
6. **Prior multi-seat marketing bench failure modes:** Historical records identify three failure clusters — **coordination** (7 seats, 8 hand-offs, 5 verdict vocabularies, prose-only caps running to `FIX14`, heartbeat spam, claimed pins not on disk, held parent dispatching child cards, contradictory skill metadata), **execution** (hand-written HTML, 6,587-line skill, stripped Paged.js, unembedded fonts, 3 disagreeing brand sources, shared `documents/` bucket), and **visual inspection** (4 seats sharing one `marketing-vision` alias hard-pinned to retiring `gemini-2.5-pro`, vision grading corrupted browser pixels before deterministic checks, missing >25 MB gold PDFs). Section 4.5 embeds structural guardrails against every one of these.

### 3.4 Exit

`plan_ok` — all plan decisions locked (including single `pageforge` specialist for v1); ready for PR `#2678` merge and `D00` kickoff upon hub owner go-ahead.

## 4. Target design

```mermaid
flowchart LR
  User["Any signed-in\ntenant user"] -->|"Keycloak SSO"| Pulse["Pulse /pageforge\n(structured folders,\nCopy Link, Download)"]
  Pulse -->|"iframe (no creds)\npostMessage save bridge"| Editor["Static draw.io webapp\n(drawio.example.com, Apache-2.0\ndraw.war, connect-src 'self')"]
  Pulse -->|"Create-only revisions\n+ ifMatch current.json"| Assets["Tenant assets bucket\n(diagrams/, mermaid/,\ncollateral/, folders)"]
  Agent["PageForge / Diagrams\nspecialist (or main)"] -->|"pageforge_* tools\n(accepts ID or URL)"| GW["Governed gateway /\nControl API"]
  GW -->|"Read/save by assetId\n(ifNoneMatch/ifMatch)"| Assets
  GW -->|"Layout / shapes"| MCP["drawio-mcp\n(egress-denied namespace)"]
  GW -->|"POST /v1/mermaid &\nPOST /v1/drawio"| Render["services/render\n(Chromium, no egress)"]
  GW -.->|"Track B (after separate\nowner decision): Typst + D2"| PFWorker["modules/pageforge\ncollateral worker"]
  PFWorker -.-> Assets
```

### 4.1 Pulse UI surface (`/pageforge`)

Gated by `featureFlags.pageforge` (default off; middleware returns `404` when off; never under `PUBLIC_PATHS` or `/kiosk`):

- `/pageforge` — **Structured folder-and-asset browser** (list/grid views, search, create/rename/move logical folders, upload/create asset). Assets carry **stable ID-based URLs**, so moving an item between folders never breaks links already pasted in chat.
- `/pageforge/diagrams/[id]` — Interactive **draw.io** editor host (click, drag, relabel, save), revision history & restore drawer, **Download** (`.drawio` + PNG preview), **Copy Link** (copies stable Pulse URL), and **"Pop out / Fullscreen"** opening `/pageforge/diagrams/[id]?fullscreen=1` in a new browser tab (same SSO, iframe, and save bridge — no standalone app).
- `/pageforge/mermaid/[id]` — **Mermaid** asset viewer showing rendered SVG/PNG (from `services/render` `/v1/mermaid`) alongside `.mmd` source, revision history & restore, **Download** (`.svg` / `.png` / `.mmd`), and **Copy Link**.
- `/pageforge/collateral/[id]` — **Marketing / collateral** asset viewer (PDF/PNG preview + `checks.json` summary + Download + Copy Link; hidden until Track B is enabled by separate owner decision).
- `/api/pageforge/{folders,assets,diagrams,mermaid}/**` — Authenticated BFF routes.
- **No raw editor link-out:** Exclude `PULSE_DRAWIO_EDITOR_URL` from `getServiceUrls()` / `buildNavItems()` (or move it to a dedicated non-`serviceUrls` chart value). Unit tests verify zero `"Pulse-drawio-editor"` menu items with both `featureFlags.pageforge: false` and `true`. Both regular and `?fullscreen=1` links always open Pulse.

### 4.2 Static draw.io editor origin

- Separate cookie-free origin (e.g., `drawio.example.com`), never Pulse's own origin; Pulse refuses to frame an editor whose origin equals `PULSE_PUBLIC_URL`'s origin and shows `"editor not configured"` when unset.
- Built from upstream Apache-2.0 `jgraph/drawio` release asset (`draw.war`, pinned by digest); **zero** files copied from GPL-3.0 `jgraph/docker-drawio`. Third-party stencil notice recorded in image notices (D16).
- Small read-only Kubernetes Deployment + Service + Ingress/Route: non-root, read-only root filesystem, no service-account token, resource limits.
- Response headers: `Content-Security-Policy: connect-src 'self'; frame-ancestors https://pulse.example.com; ...` (exact `'unsafe-inline'`/`'unsafe-eval'` requirements measured and recorded in `D03`).
- Embed query flags: `embed=1&proto=json&offline=1&stealth=1&gapi=0&db=0&od=0&tr=0&gh=0&gl=0`.

### 4.3 Shared storage contract & atomic concurrent saves (D3 + revised D10)

- **Schema & staging prefix (`D03` vs `D05`):** `D03` adds optional `buckets.assets` to `schemas/pulse-config.json` (rendered as `PULSE_ASSETS_BUCKET`, `<prefix>-<slug>-assets`; never `documents/`, which feeds Docusaurus and RAG) **and** defines an explicit server-side staging prefix mapping (`PULSE_PAGEFORGE_PREFIX`, e.g., isolated non-synced prefix on the testbed bucket verified free of delete-unmatched sync jobs) for running T5 before Terraform provisions `assets`. Live testbed enablement stays in `D05`.
- **Object layout (logical folders separate from ID-keyed assets):**
  - `folders/index.json` — Logical folder hierarchy + `{ assetId -> folderPath, kind, title }` (updated with `ifMatch`). Moving an asset updates `folders/index.json` only — asset IDs and URLs never change.
  - `diagrams/<id>/revisions/<revId>.drawio` — **Create-only** immutable XML object (`ifNoneMatch: true`).
  - `diagrams/<id>/current.json` — Pointer `{ revId, updatedAt, updatedBy, actorKind, byteLength, sha256 }` updated with **atomic version-conditional write** (`ifMatch: <observedVersion>` via `tools/objects/node/objects.js`).
  - `mermaid/<id>/revisions/<revId>.{mmd,svg,png}` + `mermaid/<id>/current.json` — Same create-only + `ifMatch` contract.
  - `collateral/<kind>/<asset>/<version>/` + `published/<asset>/` — Track B only (separate owner decision after `C11 Go`).
- **Concurrency & restore contract (replaces "last save wins"):**
  - Both Pulse **and** the agent client use `tools/objects/node/objects.js` create-only revisions (`ifNoneMatch`) + conditional pointer updates (`ifMatch`) for **both saves and restores**.
  - Two simultaneous saves (or a restore racing a save) from the same base revision produce: **one `200` winner**, **one recoverable `409 Conflict`** carrying the current revision metadata so the user/agent can reload or re-save, **both immutable revision objects preserved**, and **zero false-success audit rows** on the losing write.
  - A cut-off save leaves the previous `current.json` intact.
- **Retention policy:** Keep at least the **last 50 revisions or 90 days** per asset (whichever retains more); never delete the revision referenced by `current.json`. Document exact pruning behavior in `D03`.

### 4.4 Authorization, save bridge, and publish separation (N4, N5, PageForge 2.0 G4)

- Tenant and bucket/prefix come exclusively from server config (`PULSE_TENANT_SLUG`, `PULSE_ASSETS_BUCKET` / `PULSE_PAGEFORGE_PREFIX`); callers supply `assetId` only (`^[a-z0-9][a-z0-9-]{0,63}$`).
- **Human editing roles (real `services/pulse/lib/auth.ts` checks):** **Any signed-in tenant user** with a real Keycloak session in `client-<slug>` (excluding read-only operator/viewer tickets where `operator: true`) may view, create/organize folders, download, edit/save `.drawio` revisions, and restore revisions. External collateral publish (`collateral-publish`) requires **`spoke-admin`** (`spoke-admins` group) or **`hub-admin`** with version-specific human approval — never `pulse-admins` or agents.
- **Agent write exclusivity:** Every seat with the read tool may read/list and resolve pasted `/pageforge/.../<id>` URLs. Only the **single** seat holding the write grant may save new working revisions (enforced server-side, never by prompt). Working saves never constitute external publish.
- Authorize and check `Content-Length` **before** reading the request body; return `400`/`403`/`404` (never `500`) on invalid IDs or denied access.
- Emit content-free structured audit events **after** the store write completes (including `revId`, tenant slug, actor, action, outcome; never XML/copy content; zero false-success rows on `409`).
- Save bridge (`N5`): Pulse checks `event.origin === new URL(editorUrl).origin` (refusing if equal to `PULSE_PUBLIC_URL`'s origin), `event.source === iframe.contentWindow`, strict JSON schema, and active `diagramId` binding. Mutating API calls require `X-Pulse-CSRF: 1` and same-origin verification.
- Out-of-Pulse agent API: governed gateway / Control API endpoints (`pageforge_diagram_{save,read,list}`, `pageforge_mermaid_{save,read}`, `pageforge_folder_{list,move}`, URL-to-ID resolver) returning byte-stable data and clickable `/pageforge/.../<id>` links.

### 4.5 Render checks, preview fidelity, and specialist/team guardrails

- **`services/render` `POST /v1/drawio` + Control API `renderservice.js` `drawio()` client:**
  - Linear, bounded XML parser inside the render timeout; `<object>`/`<UserObject>` support + `assertSafeText`; ancestor-aware `node_overlap`; edge labels excluded from vertex `zero_size`; allowlist-based measured vs. `unmeasured` with `summary.status`; fresh incognito Chromium context (JS/network disabled); N6 caps; 2x PNG preview.
  - **Preview fidelity check (`D02`):** Compare T4 rendered previews against the embedded draw.io editor for routed arrows and edge labels; document any divergence before enabling drawing tools for spokes.
  - **No-MCP fallback:** Even if `drawio-mcp` is excluded, **T1, T4 (including preview fidelity and a working preview route), and T5 remain mandatory**.
- **`jgraph/drawio-mcp` (Apache-2.0, digest-pinned):** Egress-denied hub namespace behind `governed-gateway`, `DRAWIO_ICON_SERVICE_URL=off`, local `LIBAVOID_PATH`, plus gateway/render N6 caps and sanitization.
- **Single `pageforge` specialist template for v1 (2026-12-22):** One runtime-specialist catalog template (`pageforge`, default off, explicitly commissioned via `main`) owning working asset writes (`exclusive-write` on PageForge working assets) for rendered Mermaid and draw.io. Independent cross-model visual review runs as a **bounded review pass/tool** (not a second persistent seat). Default routing is `main` delegating via `delegate_to_specialist` (optional bound channel remains opt-in). Multi-agent marketing team expansion is explicitly deferred while multi-agent architecture research continues.
- **Specialist & team design guardrails (resolving prior multi-seat marketing bench failures):**
  1. **Hard tool-enforced fix caps:** Max 2 `FIX` rounds for collateral / max 3 for diagrams, enforced by the tool/pipeline (never prose-only caps that ran to `FIX14`).
  2. **Machine checks before vision, distinct-family critic:** Deterministic geometry/font/contrast/claims checks block broken artifacts before any vision call. The bounded critic pass runs on a **distinct model family/lane** resolved from the fleet model matrix — never hard-pinned model IDs in skill prose.
  3. **Single critic vocabulary & lean single-seat footprint:** One vocabulary (`SHIP` / `FIX` / `ESCALATE`) and one human-reachable specialist seat — no 7-seat, 8-handoff, 5-vocabulary queue, and no 30-minute heartbeat loops spamming stalled gates.
  4. **Immutable artifact-ID truth:** Every review references an immutable bucket revision ID (`revId`) and rendered preview PNG — never claimed local disk pins, never hand-written HTML, and one `brand.json` v2 contract (never three disagreeing brand sources or shared `documents/` bucket).
  5. **Cohort-engine isolation:** Template declares `laneContract`, `defaultDataAccess`, and `exclusive-write` domains (`docs/prd/specialist-cohort-architecture-prd.md`); delegation uses typed `delegate_to_specialist` with auto-injected `TOOLS.md` directory and parent-card hold checks before dispatching children.

## 5. Work breakdown

Tracked on the `PageForge 2.0` Planka board (`9000000000000001074`) under `EPIC — PageForge 2.0` (`9000000000000001075`). No coding runners are dispatched until the hub owner approves `#2632`.

| # | Unit | Owner | Depends on | Definition of done | Spoke check | Estimate |
|---|---|---|---|---|---|---|
| D00 | Plan review gate & `#2298` legacy HTML PageForge cleanup | Hub owner (review); runner (`#2298`) | none | Owner approves `#2678`/`#2632`; `#2298` deletes legacy HTML routes/UI/helpers **including `/api/pageforge/list` and `/pageforge/preview`** while retaining `featureFlags.pageforge` (default off), `/pageforge` shell, and `/wiki`. `make lint test` green. | none: flag off on all spokes | ~USD 30–60, 1 h human |
| D01 | T2 PNG sample + O1 diagram intake skill | Human (attach sample B) → runner (O1 skill) | none | Sample B (21 items) graded on testbed under the **aligned `≥ 52/57` rule** (strict 100% on `.drawio` XML inputs); if passed, O1 intake skill ships in base pack with eval fixture. | testbed `main`, attach synthetic PNG + `.drawio`, score ≥ 52/57 | ~USD 40–90, 1 h human |
| D02 | T4 Round 2: `services/render` `/v1/drawio`, preview fidelity, Control API client (`#2144`) | Runner (clean branch from `main`) + testbed admin (vision model ID / `RENDER_TENANTS`) | D00 | Fixes all 5 R1 blockers (ancestor-aware overlap, edge labels, `<UserObject>`, allowlist `unmeasured` + `summary.status`, linear bounded parser inside timeout); real-Chromium 12-fixture test + 413/422; **preview fidelity compared against embedded draw.io editor for routed arrows & labels**; `renderservice.js` `drawio()` client; T4 (c) ≥ 5/6 defects + 0 clean fails on vision lane; T4 (d) preview route verified (mandatory even on no-MCP path). | testbed `main` receives 2x PNG preview + `checks[]` for seeded defect and clean fixture | ~USD 150–250, 2–3 h human |
| D03 | T5 Round 2: Pulse `/pageforge` folder browser, Mermaid viewer, draw.io editor + `?fullscreen=1`, atomic saves, Download/Copy Link (`#2145`) | Runner (clean branch from `main`) + hub owner (direct testbed exception or `#1909`) | D00 | `schemas/pulse-config.json` adds `buckets.assets` + server-side staging prefix mapping & fixture/identity; excludes `PULSE_DRAWIO_EDITOR_URL` from `getServiceUrls()`/`buildNavItems()` (unit-tested with flag off & on); structured folder browser + Mermaid viewer + `/pageforge/diagrams/[id]` + `?fullscreen=1` pop-out + Download + Copy Link + agent URL resolver; separate-origin Apache-2.0 `draw.war` manifest (refuses same-origin, "editor not configured" when unset); `tools/objects/node/objects.js` `ifNoneMatch` revisions + `ifMatch` pointer updates for saves & restores + race tests (two tabs & restore-vs-save → one winner, recoverable `409`, both revisions kept, zero false success audit) + retention policy; authz/`Content-Length` before body read; editing open to **any signed-in tenant user** (excl. read-only operator/viewer tickets); measured CSP & egress report. Live testbed enablement stays in `D05`. | testbed spoke Pulse: browse folders, open draw.io & Mermaid, drag/save/reload, pop out `?fullscreen=1`, Download, Copy Link, restore revision, verify race → one winner + 409, outside read byte-stable, N4/N5 negatives refused | ~USD 300–450, 3–4 h human |
| D04 | T3 hardening & testbed seat test: `drawio-mcp` egress-denied behind `governed-gateway` (`#2143`) | Runner + testbed admin (egress-denied namespace) | Steps 1–4: `D00` · **Step 5 (seat grant): `D02` T4 (a)/(b)** | Steps 1–4: `jgraph/drawio-mcp` digest-pinned in egress-denied namespace (`DRAWIO_ICON_SERVICE_URL=off`, local `LIBAVOID_PATH`), N6 caps/sanitization at gateway/render, 4 tools return `200` w/ 0 outbound calls. Step 5 (gated on `D02`): testbed seat generates 7-step flow w/ decision & loop passing T1 rule in 1 attempt; grant removed after test. | testbed seat calls `create_diagram` for synthetic 7-step flow, passes D12 file+render checks | ~USD 100–180, 2 h human |
| D05 | Phase 2 testbed build: live `assets` bucket, governed agent tools, single `pageforge` specialist template | Runner + hub owner (fleet PR for testbed only) | D02, D03, D04 (or O3-no-MCP w/ T1+T4+T5) | Live `PULSE_ASSETS_BUCKET` wired on testbed; governed tools (`pageforge_diagram_{save,read,list}`, `pageforge_mermaid_{save,read}`, `pageforge_folder_{list,move}`, URL-to-ID resolver); **single `pageforge` specialist template** added to catalog (default off, explicit commissioning via `main`, bounded cross-model critic pass, section 4.5 guardrails; multi-agent team deferred); `featureFlags.pageforge: true` on testbed only. | testbed: agent creates diagram + Mermaid, checks pass, replies with clickable `/pageforge/.../<id>` link; user pastes URL back to update | ~USD 400–800, 5–8 h human |
| D06 | T8a acceptance, Track A marketing-asset batch test, T7 & D16 rollout gate | Hub owner + testbed users | D05 | **12 T8a runs** (3 requests × {`pageforge` specialist, `main`} × 2 runs) using **alternating, exclusive write grants** (verifying revoked access on non-writer per N4); **all 12 runs must meet PRD acceptance** before proposing rollout (comparison only picks writer). Run **testbed Track A asset batch exercise** (multiple draw.io, Mermaid, folder organization, Download, Copy Link → chat edit, site/docs reuse; customer-facing brochures remain behind `C12`). Complete T7 (≥ 2/3 users on another deployment) + D16 counsel check before broad/public rollout. | testbed 5-step loop + batch asset test; revoked seat refused write | ~USD 60–100, 2–3 h human |
| C09 | Track B (optional): preserve legacy brochure PDF outside `documents/` | Operator | none (decoupled) | Preserved PDF with hash outside docs/RAG. (`C08` stays paused.) | none: operator task | ~1 h human |
| C10 | Track B: human transcribes 3 claims files | Human (named by hub owner) | none (decoupled) | 3 sourced claims files (source/hash/transcriber/date). | none: input files | human |
| C12 | Track B (main pilot): human designer template, agent copy only | Human designer + agent | C10, designer named | One designer-built 2-page template; agent fills copy slots only from C10 claims files. | none: pilot deliverable | designer fee + ~USD 50 |
| C11 | Track B: blinded 4-week pilot (3 arms × 3 briefs × 3 raters) + Go/Kill decision | 3 raters incl. hub owner | C10, C12 | Blinded scores on all 7 vision rows + send-as-is/AI-built recorded on EPIC. **Go keeps the pilot workflow only** (per approach audit §§3–4). | none: pilot evaluation | ~USD 50–100, human scoring |
| C14–C17 | Track B (requires **separate owner decision** after C11 Go): `modules/pageforge` Typst/D2 worker, `/pageforge/collateral`, `collateral-publish`, T6 + T8b | Runner + hub owner | C11 Go + **separate owner decision** + D05 | Collateral tab mounted in `/pageforge` shell writing `collateral/` & `published/` in shared `assets` bucket; **`spoke-admin` or `hub-admin`** version-specific human `collateral-publish` (never `pulse-admins` or agents); T6 draw.io→D2 bake passes; T8b brochure uses human-edited `.drawio` wireframe. | testbed: human-edited `.drawio` → D2 → Typst PDF → spoke-admin/hub-admin approve | ~USD 300–500, 6–8 h human |

## 6. Verification and acceptance

Standard repository checks run on every PR:

- Docs & layering: `/usr/bin/python3 ci/doc_lint.py && ci/lint.sh layering && /usr/bin/python3 ci/maintainer_policy_lint.py && /usr/bin/python3 ci/hub_admin_kit_lint.py`
- Full repo gate: `make lint test`
- Package-specific suites as touched:
  - `npm --prefix services/render test` (must include real-Chromium 12-fixture test in `D02`)
  - `cd services/pulse && npm run typecheck && npm run lint && npm test` (must include nav-leak tests for both `pageforge` flag states, folder browser, Mermaid viewer, and `ifMatch` concurrency race tests)
  - `pytest modules/pageforge/tests` (Track B)
  - `helm template` and chart tests under `charts/axle-spoke/tests/`

Unified decision gates:

| Gate | Condition | Outcome |
|---|---|---|
| T2 (`D01`) | `≥ 52/57` total across all 3 drawings (strict 100% on `.drawio` XML inputs; aligned with PRD §8.1) | Adopt O1 intake skill in base pack |
| T4 (`D02`) | (a)+(b) catch all 6 seeded defects and 0 clean fixtures in real Chromium; preview fidelity compared vs. embedded editor; (c) ≥ 5/6 defects on vision lane | Required for ANY Track A build (including no-MCP fallback). If (a)/(b) fail: stop Track A build and return to hub owner |
| T5 (`D03`) | Cross-origin editor loads, atomic `ifMatch` saves/restores + recoverable `409`, survives reload, outside read byte-stable, zero menu link-out leak, N4/N5 negatives refused, CSP/egress measured | Required for `/pageforge` workspace (including no-MCP fallback). If fail: stop at O1 and escalate |
| T3 (`D04`) | All 4 MCP tools answer w/ 0 outbound calls; N6 bounded; step 5 (gated on `D02`) meets T1 rule | If pass: include `drawio-mcp` in `D05`. If fail: proceed with O3-without-MCP (**T1, T4 w/ preview route, and T5 remain mandatory**) |
| T8a (`D06`) | **All 12 runs** meet PRD acceptance (alternating exclusive write grants, non-writer refused) | Required before proposing rollout. Comparison over 6 runs each only selects writer (drop D11 specialist if no more first-pass passes, no fewer median fix rounds, and > 1.5× median tokens) |
| T7 + D16 (`D06`) | ≥ 2/3 users on another deployment name a diagram + counsel clears stencil notice | Propose rollout beyond testbed (canary first) |
| Track B Go/Kill (`C11`) | Hub owner send-as-is=yes & AI-built=no on ≥ 2/3 briefs + ≥ 1 other rater agrees + beats plain model | Go **keeps the pilot workflow**; building `C14`–`C17` requires a **separate explicit owner decision**. Kill keeps PageForge 2.0 as Track A workspace only |

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Track A remaining dev (`D00`–`D06`) | ~USD 1,100–1,900 LLM/runner + 15–22 human hours | Cleanup + T2 + spikes (incl. folder/Mermaid/atomic-save UI) + testbed build + 12-run T8a + batch test | 1.5× |
| Track A run cost (testbed) | ~USD 5–15/month | Small `drawio-mcp` + static `draw.war` pod; render Chromium preview compute & specialist turns refined after `D02`/`D04` | — |
| Track B pilot (`C10`–`C12`) | ~USD 100–150 LLM/runner + designer fee + human rating | 3 briefs × 3 arms × 3 raters; 4-week timebox | 1.5× |
| Track B conditional module (`C14`–`C17`) | ~USD 300–500 LLM/runner + 6–8 human hours | Separate owner decision after `C11 Go`; reuses Track A Pulse UI & assets bucket | 1.5× |
| Track B run cost (per opted-in spoke) | ~USD 10–15/month | Per-spoke Typst/D2 render pod + assets storage | — |
| Cost avoided | Duplicate UI/storage migration + third-party diagram licenses | Merging upfront avoids building `/diagrams` only to migrate into PageForge 2.0 later | — |

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| Same-origin iframe sandbox escape | Low / high | Refuse `editorOrigin === pulseOrigin`; separate cookie-free origin `drawio.example.com`; never serve from `/kiosk` or `PUBLIC_PATHS` (N4, N5) |
| Menu link-out leak when PageForge is off | High (if unfixed) / medium | Exclude `PULSE_DRAWIO_EDITOR_URL` from `getServiceUrls()` / `buildNavItems()` and unit-test both flag states (`D03`) |
| Concurrent save/restore overwrite | Medium / high | Create-only revisions (`ifNoneMatch`) + atomic `ifMatch` pointer updates via `tools/objects/node/objects.js`; race tests required (`D03`) |
| Bucket sync job deletes `diagrams/` | Medium / high | Dedicated `buckets.assets` (`PULSE_ASSETS_BUCKET`); staging prefix explicitly verified free of delete-unmatched sync |
| Hostile `.drawio` XML (ReDoS, zip-bomb, XXE, XSS) | Medium / high | Linear bounded parser inside timeout, inflate/depth caps, DTD/XXE refused, `assertSafeText`, JS/network disabled in Chromium (N6) |
| Vision model misses layout defects | Medium / medium | N7 gate: model lane must pass T4 (c) ≥ 5/6 before deployment sends links |
| GPL-3.0 contamination (`jgraph/docker-drawio`) | Low / high | Build strictly from Apache-2.0 `jgraph/drawio` (`draw.war`) & `jgraph/drawio-mcp` (D16) |
| Prior multi-seat marketing bench thrash / FIX14 | Medium / high | Enforced section 4.5 guardrails: hard tool-enforced caps, machine checks first, single critic vocabulary, lean team, immutable artifact IDs |
| Live testbed trial blocked by `#1909` TODOs | Medium / medium | Use explicit owner-approved trial exception on `#2145` or wait for `#1909` to land |
| Rollback of testbed build | Low / low | **Revoke all agent diagram/PageForge tool grants**, flip `featureFlags.pageforge: false`, and revert the fleet PR; immutable revisions stay intact in the bucket |

Open questions for the hub owner (non-blocking rollout inputs; specialist-team questions Q-S1–Q-S3 resolved 2026-12-22 — see Decision 7: single `pageforge` specialist with bounded cross-model critic pass, `main` delegation default, Track A testbed batch while brochures stay behind `C12`):

- **T2 PNG sample (`D01`):** Attach synthetic sample B in chat on the testbed spoke.
- **Testbed branch-build confirmation (`D03`):** Direct owner confirmation on `#2145` for any pre-`#1909` live branch trial.
- **T7 user names (`D06`):** Three users on another deployment who draw diagrams today.
- **D16 counsel check (`D06`):** Review of `jgraph/drawio` stencil notice before broad/public distribution.
- **Track B pilot inputs (`C10`/`C12`):** Name the human designer, confirm 3 briefs, and assign claims file transcription.

## 9. Sources

- `brightwire-ai/axle:docs/prd/drawio-diagram-editing-prd.md` (v0.10), `docs/prd/pageforge-2-prd.md`, `docs/prd/pageforge-module-prd.md`, `docs/prd/pageforge-collateral-prd.md`, `docs/prd/specialist-cohort-architecture-prd.md`
- `brightwire-ai/axle:docs/reviews/pageforge-2-approach-audit.md` (`#1535`), `docs/plans/pageforge-quality-redesign.md`, `docs/plans/pageforge-implementation-plan.md` (superseded)
- `brightwire-ai/axle:packs/departments/marketing/pack.yaml`, `packs/departments/marketing/skills/marketing-team-collaboration/SKILL.md`
- `brightwire-ai/axle:schemas/pulse-config.json`, `tools/objects/node/objects.js`, `services/pulse/lib/{modules,nav,auth,objects/index}.ts`
- `brightwire-ai/axle:services/pulse/app/api/pageforge/list/route.ts`, `services/pulse/app/pageforge/preview/page.tsx`
- `brightwire-ai/axle:services/render/src/server.js`, `services/control-api/src/renderservice.js`, `charts/axle-spoke/templates/pulse.yaml`, `.github/workflows/test-tenant-a.yml`
- `brightwire-ai/axle#1769`, `#1909`, `#2143`, `#2144`, `#2145`, `#2298`, `#2632` (reviews `7899870465`, `7926832427`)

## Implementation status

- 2026-12-20 — Consolidated plan drafted (`draft (revised after P0)`), PR `#2678` opened as draft; GitHub `#2632` created; Planka boards consolidated.
- 2026-12-22 — Revised to address all `#2632` review findings (`buckets.assets` schema + staging prefix, `tools/objects/node/objects.js` `ifNoneMatch`/`ifMatch` atomic writes + retention, `PULSE_DRAWIO_EDITOR_URL` nav-leak exclusion, `/api/pageforge/list` & `/pageforge/preview` in `#2298`, `D04` step 5 gated on `D02`, preview fidelity check, `#1909` note, open editing for any signed-in tenant user, alternating exclusive `T8a` grants + all 12 runs required, grant revocation in rollback, aligned T2 `≥ 52/57`, Track B separate owner decision for `C14`–`C17`), incorporate the unified folder/Mermaid/draw.io/Copy-Link/Download UX vision, and record prior marketing-team failure guardrails.
- 2026-12-22 — Locked Decision 7 (Q-S1–Q-S3 resolved): proceed with a **single `pageforge` specialist** template for v1 (bounded cross-model visual review pass, `main` delegation default, Track A testbed batch while customer-facing brochures remain behind `C12`). Multi-agent marketing team topology deferred pending ongoing multi-agent architecture research. Ready for PR `#2678` merge and `D00` kickoff upon owner go-ahead.
