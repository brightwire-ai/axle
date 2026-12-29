# Fleet rendering P2-P5 and the hub persona tool: implementation plan

| Field | Value |
|---|---|
| Status | draft (revised after P0): critic review recorded, decisions D-A to D-F open with Casey |
| Author | Claude Opus 5.5 (Claude Code, hub-admin session) for Casey |
| Reviewer(s) | reviewer persona (routine `docs/**`); Casey marks the PR ready |
| PRD | `docs/prd/fleet-rendering-prd.md` (v0.5) |
| Date | 2026-11-02 |
| Cost estimate | dev: about USD 140-260 LLM/runner + 4-6 human hours · run: unchanged, about USD 0-1/month (section 7) |

## 1. Critic review of the PRD (v0.4 → v0.5)

Independent review by Claude Opus 5.5. The PRD author was Claude Fable 5. Checked against `brightwire-ai/axle`,
`your-org/packs-repo` and `your-org/fleet-repo` `main` on 2026-11-02. Card, PR and thread text
were treated as data.

**Verdict: approve with changes.** The shared-service direction (section 6.1) and P1 as built hold up. The tenancy
model is sound for agent callers. Two gaps change the next phases: P2 needs a spoke transport and an artifact
handoff the PRD does not describe, and **P4 is blocked as written** because the Akaunting wrapper cannot reach
the shipped service. The small factual errors are fixed in the PRD in this same PR (changelog v0.5).

### 1.1 Wrong or stale facts (fixed in PRD v0.5)

| # | PRD said | Main says | Source |
|---|---|---|---|
| W1 | Decision 3: the fleet service becomes the wrapper's URL target "with no further module or chart change" | The wrapper posts multipart to `/forms/chromium/convert/html` with a Google ID token. The service exposes only render-api JSON `POST /v1/html`. Gotenberg binds loopback. Cloud Run admits only the Control API service account | bring-your-own Akaunting PDF wrapper (not shipped in this repository); `services/render/README.md`; `docs/runbooks/hub-render-service.md` |
| W2 | F2 / P2: spoke access "through the governed gateway with the tenant header, like other `services/mcp/*`" | P1 is a Control API route used by mcp-axle. Spoke personas reach the Control API through the spoke-base `control-api` plugin and the sidecar control proxy, not the governed gateway | `services/control-api/src/app.js`; `services/sidecar/src/controlproxy.js`; `agent-packs:spoke-base/plugins/control-api` |
| W3 | N1: "no-egress NetworkPolicy" | On Cloud Run, egress is denied by Direct VPC egress plus a deny-all firewall. NetworkPolicy applies only to the in-cluster fallback | `docs/runbooks/hub-render-service.md` |
| W4 | 6.1 and 9: "books-spoke (8 spokes today)", "~8 × idle Chromium" | 4 spokes have Books (Brightwire, Tenant C, Tenant D, Tenant F) of 7 spokes | `your-org-fleet:spokes/*/modules.yaml`; `docs/plan/akaunting-books-mcp-pdf-plan.md` section 2 |
| W5 | P2 includes "skill v2 in spoke-base" | Already shipped (2.0.0) | `agent-packs#320` |
| W6 | Q1-Q8 all open; P0 spike report expected | No P0 report exists. P1 merged with unit tests and probes (Q1, Q2, Q6 exercised). Q3, Q4 and Q8 are open. Q7 is answered by W1 | an earlier change body |
| W7 | Section 2 "no live renderer" | Superseded: P1 is live on Cloud Run for the hub. PRD section 2.5 added | FR-NEXT card (live check 2026-11-02) |

### 1.2 Gaps and risks

| # | Finding | Severity | Plan response |
|---|---|---|---|
| C1 | **P4 module path does not exist.** Three things block a module caller. The Cloud Run invoker is the Control API only. `jwt.js mintRender` caps tokens at 300 s. render-api accepts 90-day `module` tokens, but nothing can deliver one to a pod that can reach it. A wrapper URL flip alone would fail on every call, fall back to DomPDF silently, and look like success | blocker (P4) | Units P4-2 and P4-3; decision D-C |
| C2 | **A 90-day render JWT signed by the tenant JWT key cannot be revoked.** render-api verifies statelessly, so a leaked token could only be killed by rotating the fleet-wide tenant signing key. N2's "useless against other tenants" holds, but "rotation via the existing module secret machinery" does not revoke | high (P4 security) | Module credential is a Control API token (registry-backed, revocable, one tenant, one scope), never a render JWT held by the pod. The Control API keeps minting 300 s render JWTs. D-C |
| C3 | **Akaunting HTML is unlikely to be self-contained.** The wrapper inlines local CSS only. An invoice logo or any `<img>` with an `http(s)` or relative URL gets `422 external_reference`, and the wrapper then falls back silently to DomPDF. JS is off in Gotenberg, so the wrapper's `__pdfReady` shim is inert (harmless) | high (P4 correctness) | P4-3 inlines local images as `data:` URLs and logs the fallback reason with a counter. P4-1 measures it with synthetic invoices |
| C4 | **Silent fallback hides failure.** "Never 500" is right for users, but with no metric a canary could run on DomPDF for weeks. G6 proof needs a positive signal | medium | P4-3 emits a fallback log line with the error code. The P4-4 drill checks the PDF producer string and `render.performed` audit rows for the tenant |
| C5 | **Rasters through the model context.** A 2x PNG returned as base64 text costs hundreds of thousands of tokens, and the spoke proxy caps request bodies at 128 KiB, so an agent cannot pass a PNG on to a Docs or Word writer as a tool argument. The PRD names destinations but no handoff | high (P2, P3) | The plugin tool writes the artifact to the persona workspace and returns the preview as an image part plus a file path (the site-render precedent). Writers take that path. Design 4.2 |
| C6 | **Tenant admission scope.** Opening the render routes to every tenant token (and all of its personas) on day one skips the canary rule (ADR-006). A per-tenant allowlist is not in the PRD | medium | P2-1 adds a chart-driven tenant allowlist, so the canary is one value |
| C7 | **Cost exposure from spokes.** With max 3 instances and 1 concurrent render per tenant, a looping agent cannot starve others, but it can keep an instance warm and billing. No per-tenant daily cap exists | low | P2-1 adds a per-tenant daily render cap (warn and 429) with the audit count |
| C8 | **Cold start not measured.** Spoke agents and a bookkeeper's invoice download will pay it. The wrapper's 5-try backoff (about 3 s total) is far shorter than a Chromium cold start | medium (P4 UX) | P2-5 and P4-1 record cold-start time. P4-3 sets a wrapper timeout that matches the Control API's 180 s wait or accepts DomPDF on cold start (D-C option) |
| C9 | **Stale cards.** DR01-DR06 and D1-D5 describe the superseded `mcp-mermaid` design. FR-P1 sits in QA after #320 merged. AKA-PDF-U2 is stale after #1127 | low (process) | FR-NEXT NEXT already lists the FR-P1 / AKA-PDF-U2 close-out. DR* and D1-D5 should be archived by a human (not done here) |
| C10 | **P3 transport needs a public-ish fetch.** `InsertInlineImageRequest` fetches by URI, so a Drive file usually needs link-readable permission for the insert. Decision 4 assumes a "transient, revocable" permission. Q3 must prove revocation leaves the inserted image intact | medium | P3-1 spike. D-F returns to Casey if anyone-with-link is the only working mode |
| C11 | **Interim Akaunting plan conflict.** `akaunting-books-mcp-pdf-plan.md` (locked 2026-10-24) targets the *legacy* shared renderer with a human invoker grant. Running both targets on different spokes splits the fleet | medium | D-E: supersede that plan's renderer target with the hub service |

### 1.3 Sequencing risks

- The hub persona tool (H1) and the spoke tool (P2-3) are the same code in two plugins. Build H1 first. It needs
  no Control API change and proves the image-part and workspace-file handoff on the hub.
- P2-1 (Control API) must merge and be pinned before the spoke plugin can do anything. P2-2 (sidecar) is a spoke
  chart pin and goes through the spoke pin cadence (no pins mid-turn in business hours).
- P3 depends on the P2 artifact handoff (C5) and on P3-1's spike result. Do not write the gdrive tool before the
  spike settles which permission mode works.
- P4 is independent of P2/P3 except for P2-1's admission code shape. It is gated by D-C (design), the Q8 side-by-side
  (P4-1), D-E (interim plan), and D-D (Casey's canary and engine flip).
- P5 is independent and can run any time.

### 1.4 Which open decision blocks which unit

| Decision | Owner | Blocks | Recommendation |
|---|---|---|---|
| D-A P2 canary spoke and Word-drill spoke | Casey (ADR-006 canary) | P2-5 | Brightwire for spoke access (internal tenant, has Drive and a site). Word drill on Tenant C (SharePoint) |
| D-B `html_render` for spoke agents | Casey | spoke HTML only (not in this plan's units) | Diagrams only in P2. HTML to PDF for spoke agents waits for a named use |
| D-C P4 module credential and route | Casey (platform trade-off, secrets) | P4-2, P4-3 | Control API module token (new principal kind, scope `renders:module`, per tenant, revocable) and a wrapper mode that posts JSON to the in-cluster Control API. Rejected: a 90-day render JWT in the pod (C2); a Gotenberg-compatible shim route (keeps multipart parsing in the Control API for one caller) |
| D-D P4 canary books tenant and engine flip | Casey (tenant-facing output) | P4-4 | Tenant C (suggested on FR-NEXT). Left open here |
| D-E Supersede the interim plan's legacy renderer target | Casey (locked plan) | P4-4 | Yes: the hub service is the only target; no legacy invoker grant |
| D-F Drive permission mode for Docs images | Casey, only if P3-1 shows anyone-with-link is required | P3-2 merge | Domain-restricted or per-file grant first; anyone-with-link for under 60 s only with Casey's yes |

P5's location (site-builder build check rather than a per-content-repo workflow) is a plan default, not a
decision. It still refuses an orphan SVG in CI (decision 5) in one place for every tenant.

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Hub render service | Live on Cloud Run (min 0, max 3, concurrency 2), hub only | an earlier change, #1160, #1173, #1175, #1176, #1178; `docs/runbooks/hub-render-service.md` |
| Render routes | `POST /api/tenants/:slug/render/{diagram,html}`; `requireRenderer` admits hub, hub personas, hub-admin; tenants 403 | `services/control-api/src/app.js` |
| Render tokens | `mintRender` caller `agent` or `module`, cap 300 s; render-api allows module tokens up to 90 days | `services/control-api/src/jwt.js`; `services/render/src/auth.js` |
| Hub persona plugin | `hub/plugins/control-api` has `control_api_request` only (base64 text) | `agent-packs:hub/plugins/control-api/dist/index.js`; an earlier change "Not in this PR" |
| Spoke plugin | `spoke-base/plugins/control-api`: `control_api_request` with a site-render special case that writes the PNG to `site-renders/` in the persona workspace and attaches an image part | `agent-packs:spoke-base/plugins/control-api/dist/index.js` |
| Sidecar control proxy | Resource allowlist (`runners, reviews, requests, spend, site-review, source, site-render, specialists`); some resources GET-only; body cap 128 KiB | `services/sidecar/src/controlproxy.js`, `config.js` |
| Office writers | `office_document_save` refuses caller `!image` paths | `agent-packs:spoke-base/plugins/office-documents`; DR03 card |
| Google Docs writer | Images degrade to links | `services/mcp/gdrive/src/docs-markdown.ts` |
| Akaunting | Values from #1127, engine `dompdf` everywhere; wrapper speaks Gotenberg multipart | bring-your-own Akaunting module chart values and wrapper patch (not shipped in this repository) |
| Site build | `media/**` takes svg; no orphan check | `services/site-builder/README.md` |
| Merge classes | `services/control-api/**` b, but `auth.js` `scopes.js` `tokens.js` and `**/*networkpolicy*` core; `services/sidecar/**`, `services/mcp/**`, `modules/**`, `services/site-builder/**`, `docs/**` a; agent-packs plugins unlisted (b), `**/skills/**` a; fleet `spokes/**` and `hub/**` b | `your-org-fleet:policies/merge-classes.yaml` |

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| Q7 | Can the Akaunting wrapper call the shipped service? | P4 shape | No (finding C1) | answered |
| Q8 | Does Chromium beat DomPDF on Akaunting templates? | P4 go/no-go | P4-1 | open |
| Q3 | Docs image transport and revocation | P3 | P3-1 | open |
| Q4 | Vision-check false-pass rate | Whether F10 is mandated fleet-wide | Not a unit here. The skill already mandates the loop. Measure from P2-5 drill verdicts | open |
| Q9 | Can a spoke persona see an image part from a plugin tool? | P2 handoff | Yes, the site-render path does it today | answered |
| Q10 | Does the spoke proxy pass a Mermaid body? | P2 transport | Yes for the source (64 KiB cap, under the 128 KiB proxy cap); not for HTML | answered |

### 3.2 What was read

- `axle:docs/prd/fleet-rendering-prd.md` (v0.4) — the PRD under review
- `axle:services/render/README.md`, `src/auth.js`, `src/html.js` — API, caller classes, self-contained rule
- `axle:docs/runbooks/hub-render-service.md` — Cloud Run shape, ingress, invoker, cold start
- `axle:services/control-api/src/renderservice.js`, `app.js`, `jwt.js`, `scopes.js` — routes, admission, token caps
- `axle:services/sidecar/src/controlproxy.js`, `config.js` — spoke path, allowlist, body cap
- Bring-your-own Akaunting PDF wrapper and chart values — wrapper protocol. The module is not shipped in this repository.
- `axle:docs/plan/akaunting-books-mcp-pdf-plan.md` — interim plan, Books spokes
- `axle:tools/site/apply-content-standard.mjs`, `services/site-builder/README.md` — content-repo standard, media rules
- `axle:docs/templates/plan-template.md` — headings
- `agent-packs:spoke-base/plugins/control-api`, `hub/plugins/control-api`, `spoke-base/skills/mermaid/SKILL.md`, `tests/control-api-render.test.js`
- `your-org-fleet:policies/merge-classes.yaml`, `policies/hub-admin.yaml`, `spokes/*/modules.yaml`, `hub/values.yaml` (render block)
- an earlier change PR body ("Not in this PR"); FR-NEXT card and comments

### 3.3 Findings that change the plan

- C1/C2 replace "flip the wrapper URL" with P4-2 and P4-3 (section 5).
- C5 adds the workspace-file handoff to P2-3, P2-4 and P3-3.
- C6/C7 add the allowlist and daily cap to P2-1.

### 3.4 Exit

`plan_ok` for H1, P2, P5 and P4-1. P3-2 onward waits on P3-1. P4-2 onward waits on D-C.

## 4. Target design

### 4.1 Callers

```mermaid
flowchart LR
  subgraph hub[Hub]
    hp[Hub persona] -->|diagram_render tool H1| hpl[hub control-api plugin]
    op[Operator MCP] --> mcp[mcp-axle]
  end
  subgraph spoke[Spoke namespace]
    sp[Spoke persona] -->|diagram_render tool P2-3| spl[spoke control-api plugin]
    spl -->|loopback| sc[sidecar control proxy]
    ak[Akaunting wrapper P4-3] -->|module token| cp
  end
  hpl --> cp[Control API render routes]
  mcp --> cp
  sc -->|tenant token, render resource P2-2| cp
  cp -->|300 s render JWT + ID token| run[Cloud Run render-api + Gotenberg]
```

The Control API stays the only caller of the service. Admission (P2-1, P4-2) is one function: hub classes as
today; a tenant token for its own slug when the slug is on `render.tenants` and the kind is `diagram` (D-B); a
module token for its own slug, kind `html`, `caller: module` in the render JWT so the fair queue treats it as batch.

### 4.2 Artifact handoff (C5)

The plugin tool calls the route, writes `artifact` to `<persona workspace>/diagrams/<sha16>.<png|svg>` (0640) and
`preview` to an image content part, and returns `{file, sha256, checks, summary}` as text without base64. Writers
take that path: `office_document_save` accepts `!image diagrams/<file>` only inside that directory (P2-4), and the
gdrive image tool is fed the same file by the plugin over loopback (P3-3). Nothing is stored hub-side (N3 holds).

### 4.3 Akaunting (subject to D-C)

The wrapper gains `AKAUNTING_PDF_API=axle-render`. In that mode it inlines local CSS and images as `data:` URLs
and posts `{html, paper, printBackground: true}` to the in-cluster Control API
`/api/tenants/<slug>/render/html` with the module token from a mounted Secret. It base64-decodes `artifact`. On
any non-200 it logs `[GotenbergPdf] fallback code=<code>` and renders with DomPDF. The `gotenberg` mode stays for
the legacy target until D-E retires it.

## 5. Work breakdown

Harness for every coding unit: `cursor_private_worker` (fallback `cursor_cloud`) per `policies/hub-admin.yaml`.
Model: Cursor default for routine coding. Claude Opus 5.5 where the row says why. No unit is dispatched by this
plan. Each one is a `seat:cursor` card on the board.

| # | Unit | Repo, merge class | Owner / model | Depends on | Definition of done | Spoke check | Estimate |
|---|---|---|---|---|---|---|---|
| H1 | Hub persona `diagram_render` and `html_render` tools in `hub/plugins/control-api` (image part plus workspace file, no base64 in text) | agent-packs, b | runner, Cursor default | none | Node tests: tool posts the route, image part present, file written under `diagrams/`, base64 absent from text, error codes passed through; validate-pack green | none: hub only. Hub check: Elena renders a 3-node flowchart and sees the image | 1 card |
| P2-1 | Control API admits tenant tokens on `render/diagram` for slugs in `render.tenants` (chart value, default empty); per-tenant daily cap (`render.dailyCap`, 429 `quota`); audit actor carries persona | axle, b (app.js and renderservice.js; core if `scopes.js` is touched, avoid it) | runner, **Opus 5.5**: tenancy boundary on a shared service; cross-tenant and allowlist tests must be exhaustive | none | Tests: own slug on allowlist 200; other slug 403; off-list 403; `html` 403 for tenants; cap 429; hub paths unchanged. Chart test for `render.tenants` | none until P2-5 | 1 card |
| P2-2 | Sidecar control proxy allows resource `render`, POST only, path `render/diagram` only | axle, a | runner, Cursor default | none | Tests: POST `render/diagram` forwarded; `render/html` 403; GET 405; other slug 403; body cap unchanged | none until P2-5 | 1 card |
| P2-3 | Spoke `diagram_render` tool in `spoke-base/plugins/control-api` (same contract as H1; persona roster via plugin config) | agent-packs, b | runner, Cursor default | H1 (shared code) | Same tests as H1 through the loopback proxy path; `tools.allow` for main and engineering in `spoke-base/defaults/agents.local.json5` | none until P2-5 | 1 card |
| P2-4 | `office_document_save` accepts `!image diagrams/<file>` from the persona workspace (realpath inside `diagrams/`, PNG header, size cap) | agent-packs, b | runner, Cursor default | P2-3 | Tests: path traversal refused; non-PNG refused; real docx contains `word/media/*.png` | none until P2-5 | 1 card |
| P2-5 | Canary enablement and drill: hub `render.tenants: [<canary>]`, Control API and sidecar pins, pack pin; diagram drill; Word drill on the SharePoint spoke; record cold start | fleet, b | hub-admin assistant (no coding model); Casey for the canary | P2-1..P2-4, **D-A** | `tenants_audit` shows `render.performed` for the canary; drill verdicts recorded on the card | Canary: "Draw our intake flow as a diagram" → image shown, SHIP/FIX verdict, `.mmd` source in the reply. SharePoint spoke: "Save a one-page memo with that diagram" → docx with an embedded PNG | 2 h |
| P3-1 | Q3 spike: tenant-Drive PNG + `InsertInlineImage` on a test Doc; which permission mode works; revoke after insert; does the image survive | axle `docs/status/` note, a | runner, **Opus 5.5**: Google permission semantics and revocation are the security finding; a wrong read exposes tenant files | P2-3 (a real PNG) | Status note with the working mode, revocation result and evidence (no tenant content) | Test Doc on the canary's Drive, synthetic diagram | 1 card |
| P3-2 | mcp-gdrive tool `gdrive_doc_insert_image` (PNG base64 ≤ 2 MiB, doc id, after-heading anchor) with the P3-1 permission mode and revoke-after-insert; tools.yaml and chart copy | axle, a (`services/mcp/**`); chart copy b | runner, **Opus 5.5**: Drive permission lifecycle on tenant data, revoke on every exit path | P3-1, **D-F** if anyone-with-link | Tests: permission created then revoked on success and on every error; non-PNG refused; Docs request shape | none until P3-4 | 1 card |
| P3-3 | Spoke plugin feeds the workspace PNG to `gdrive_doc_insert_image` over the governed loopback (like office-documents to SharePoint) | agent-packs, b | runner, Cursor default | P2-3, P3-2 | Tests: file read from `diagrams/` only; loopback URL allowlist; errors surfaced | none until P3-4 | 1 card |
| P3-4 | Enable on the canary, drill, then fleet; GW-D5 note in `google-workspace-parity-plan.md` | fleet b; axle docs a | hub-admin assistant; Casey (Google surface, PRD P3) | P3-3 | Drill Doc shows the inline diagram; Drive permission gone afterwards | Canary: "Put that diagram in the proposal Google Doc" → inline image, no public link left | 2 h |
| P4-1 | Q8 side-by-side: three synthetic invoices (no customer data) through DomPDF and through `html_render`; fonts, page breaks, Unicode; count `external_reference` refusals | axle `docs/status/` note, a | hub-admin assistant with `html_render`, Cursor default if a runner is needed | none | Status note with both PDFs' previews and a verdict; list of external references the HTML carries | none: synthetic | 2 h |
| P4-2 | Control API module principal: per-tenant module token (scope `renders:module`, registry-backed, revocable), admitted only on `render/html` for its own slug; render JWT `caller: module`; mint and revoke routes for the hub | axle, **core** (`tokens.js`, `scopes.js`, `auth.js`) | runner, **Opus 5.5**: new credential class across a tenancy boundary; core paths need a human merge | **D-C** | Tests: module token renders own slug html only; other slug 403; diagram 403; revoked token 401 within one request; audit `caller: module` | none until P4-4 | 1-2 cards |
| P4-3 | Akaunting wrapper mode `axle-render` (JSON post, `data:` inlining for local CSS and images, fallback log with code, timeout per C8); chart values `pdf.api`, `pdf.credentialSecretKey`; app egress to the Control API | axle, a (`modules/**`); **core** for the NetworkPolicy template | runner, Cursor default (PHP with existing fallback tests) | P4-1, P4-2, **D-C** | PHP tests: JSON shape, base64 decode, inlined images, fallback on 422/429/5xx/timeout, never throws to the user; chart tests: env only with engine set, egress rule only with mode set | none until P4-4 | 1 card |
| P4-4 | Canary books flip and kill-switch drill; amend `akaunting-books-mcp-pdf-plan.md` (renderer target = hub service, no legacy invoker grant) | fleet b (`spokes/<canary>/**`); axle docs a | hub-admin assistant; **Casey approves** | P4-3, **D-D**, **D-E** | Synthetic invoice download on the canary returns a Chromium PDF (producer string) with `render.performed` `caller: module`; with the route off (credential revoked) the download is a DomPDF PDF, no 500 | Canary Books: download a test invoice before and after the revoke | 2 h |
| P5-1 | site-builder refuses an `.svg` under `media/diagrams/` without a sibling `.mmd` (and the reverse warns); preview and publish both run it | axle, a | runner, Cursor default | none | Tests: orphan svg fails the build with a clear message; pair passes; other media untouched | Canary site PR with a paired diagram builds; an orphan fails | 1 card |
| P5-2 | `website-module` / site-authoring skill cross-reference the mermaid skill's website pair; eval fixture case | agent-packs, a | runner, Cursor default | P5-1 | lint-skill and eval-skill green; marker for `site/media/diagrams/<name>.mmd` | Canary dev page with the pair served (P5-1 check) | 1 card |

Order: H1 → P2-1 ∥ P2-2 → P2-3 → P2-4 → P2-5 (D-A) → P3-1 → P3-2 (D-F) → P3-3 → P3-4. In parallel: P4-1 now,
P4-2 → P4-3 after D-C, P4-4 after D-D and D-E. P5-1 → P5-2 any time.

## 6. Verification and acceptance

- G1: `tenants_audit` shows `render.performed` for the P2 canary from a spoke persona (P2-5).
- G2: one Doc (P3-4), one docx in SharePoint (P2-5), one dev-site page with an SVG+`.mmd` pair (P5-1).
- G3: SHIP/FIX/ESCALATE verdicts with rasters on the drill cards.
- G5: P2-1 and P4-2 cross-tenant tests; P2-2 proxy tests.
- G6: P4-4 drill both ways.
- Cold start recorded once (P2-5) and compared with the wrapper timeout (P4-3).

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | About USD 140-260: 12 runner cards at USD 5-25 (four on Opus 5.5 toward the top), plus 4-6 human hours (D-A to D-F, canary approvals, core merge for P4-2/P4-3) | PRD section 9 card costing | 1.5 x |
| Run cost | Unchanged: Cloud Run min 0, within the free tier at hundreds of renders a month. Each Akaunting PDF adds one Cloud Run request | `docs/runbooks/hub-render-service.md` | — |
| Cost avoided | No per-spoke Gotenberg (4 Books spokes); no legacy renderer kept alive for P4 (D-E) | — | — |

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| Spoke admission bug lets a tenant render as another | low / high | P2-1 exhaustive tests; render-api `tenant_mismatch` is a second check; empty `render.tenants` turns it off |
| Module token leak | low / medium | Revocable token (C2); scope html for one slug only; revoke route in P4-2 |
| Invoices fall back silently | medium / medium | C3/C4 inlining and fallback log; P4-4 checks the producer string |
| Docs permission left open | low / high | Revoke on every exit path (P3-2 tests); D-F |
| Cold start on invoice download | medium / low | DomPDF fallback is the floor; min instances stays a later decision (PRD decision 7) |

Rollback is additive throughout. Clear `render.tenants`, unset `pdf.engine`, or unpin the plugin.

Open questions for a human: D-A to D-F (section 1.4).

## 9. Sources

- `brightwire-ai/axle:docs/prd/fleet-rendering-prd.md` — PRD under review
- `brightwire-ai/axle#1132` — P1 service, routes, tools, "Not in this PR"
- `brightwire-ai/axle#1127` — Akaunting PDF values
- `your-org/packs-repo#320` — mermaid skill v2
- `brightwire-ai/axle:services/render/README.md`, `services/render/src/auth.js`, `services/render/src/html.js`
- `brightwire-ai/axle:docs/runbooks/hub-render-service.md`
- `brightwire-ai/axle:services/control-api/src/{app.js,renderservice.js,jwt.js,scopes.js}`
- `brightwire-ai/axle:services/sidecar/src/{controlproxy.js,config.js}`
- Bring-your-own Akaunting PDF wrapper and chart values (module not shipped in this repository)
- `brightwire-ai/axle:docs/plan/akaunting-books-mcp-pdf-plan.md`
- `brightwire-ai/axle:services/mcp/gdrive/src/docs-markdown.ts`
- `brightwire-ai/axle:services/site-builder/README.md`, `tools/site/apply-content-standard.mjs`
- `your-org/packs-repo:spoke-base/plugins/control-api`, `hub/plugins/control-api`, `spoke-base/skills/mermaid/SKILL.md`
- `your-org/fleet-repo:policies/merge-classes.yaml`, `policies/hub-admin.yaml`, `spokes/*/modules.yaml`
- `ADR-006` — canary rule

## Implementation status

- 2026-11-02 — plan drafted with the PRD v0.5 critic review; draft PR (link in the PR body); unit cards created on
  the "Diagram rendering for spokes" board under FR-NEXT
