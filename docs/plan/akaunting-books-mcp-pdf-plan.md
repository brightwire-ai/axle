# Akaunting MCP access and invoice PDF: implementation plan

| Field | Value |
|---|---|
| Status | decisions locked (Casey 2026-10-24); draft until a human marks the PR ready |
| Author | Carlos (main) |
| Reviewer(s) | reviewer persona (routine `docs/**`); Casey marks the PR ready |
| PRD | none: no accounting-module PRD. Parent contract is platform PRD section 14.2 |
| Date | 2026-10-23 |
| Cost estimate | dev: about 24 USD LLM plus 2 human hours (guess) · run: under 20 USD/month incremental (guess) (section 7) |

## 1. Summary

Casey asked on 2026-10-23 that every spoke which uses the accounting module have full access to the Akaunting MCP server, and that invoices export as proper PDF documents. Today the server manifest already lists the full tool set, and the image already contains the legacy Chromium PDF overlay, but the Books pod cannot reach a renderer and at least one live report saw only a short read-only tool list. This plan makes the manifest the tool list for every opted-in spoke, and turns the existing shared renderer on through chart values, egress, and a human invoker grant. It does not invent a fix for the doubled document-header defect, and it does not correct any stored document.

On 2026-10-24, in #akaunting-books, Casey confirmed that a PDF downloaded from the current Brightwire accounting module was a poor result and was not produced by the legacy Chromium path, and told the plan to be finalized. Q5 and Q6 are answered and locked below (section 3.1); the evidence chain behind Casey's confirmation is section 3.5.

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Module contract | Books is Akaunting, opted in per spoke. Agents are specified to reach it through mcp-akaunting. The manifest still says tool-surface registration is pending a hub identity grant. | bring-your-own Akaunting module manifest (not shipped in this repository) |
| Platform PRD | Section 14.2 names books (Akaunting) as a module. There is no accounting-module PRD under `docs/prd/`. | `brightwire-ai/axle:docs/prd/axle-platform-prd.md` |
| MCP manifest | 33 tools: read, write, financial, and destructive. The governed gateway refuses any tool not listed. A chart copy must match this file. | `brightwire-ai/axle:services/mcp/akaunting/tools.yaml` |
| Server gates | Write, ledger, and settings gates exist and default off. Version string on main is 0.4.2. | `brightwire-ai/axle:services/mcp/akaunting/src/server.ts` |
| One spoke's live filter | Tenant C's spoke values list every manifest tool, including create, update, delete, ledger, and settings. The comment says this entry is the live filter because the pack seed applies only on first boot. | `your-org/fleet-repo:spokes/tenant-c/values.yaml` |
| Pack seeds | The Tenant C and Brightwire pack seeds include `akaunting_create_invoice` in the Akaunting filter. A search of the packs repo did not find the same client on the other Books spokes. | `your-org/packs-repo:tenants/tenant-c/defaults/mcp.local.json5`, `your-org/packs-repo:tenants/example/defaults/mcp.local.json5` |
| Same-day report | Hub support request `00000000-0000-0000-0000-000000000006` (open) reported that agents on one Books spoke saw only read tools even though the hub write flags were on. That contradicts the current Tenant C values file, so the running gateway must be checked rather than assumed. | Control API request `00000000-0000-0000-0000-000000000006` |
| Who has Books | Opted in: Brightwire, Tenant C, Tenant D, Tenant F. Not opted in: Tenant A (archived). TENANT_B and Tenant E comments say Akaunting was scaled to zero or not carried. | `your-org/fleet-repo:spokes/example/modules.yaml`, `your-org/fleet-repo:spokes/tenant-c/modules.yaml`, `your-org/fleet-repo:spokes/tenant-d/modules.yaml`, `your-org/fleet-repo:spokes/tenant-f/modules.yaml`, `your-org/fleet-repo:spokes/tenant-a/modules.yaml` |
| PDF overlay in the image | The module image copies the legacy Gotenberg wrapper and enables it only when the engine env is set. On any error it falls back to DomPDF. | bring-your-own Akaunting module image (not shipped in this repository) |
| Chart env | Application env has no PDF keys. `akaunting.extraEnv` defaults to empty and is appended last. | bring-your-own Akaunting module chart (not shipped in this repository) |
| App egress | The Books pod may leave only for Keycloak and, if set, the mail relay. The metadata server and cloud APIs are on the hook policy, not the app. A renderer call and a token mint from the app pod are both denied. | bring-your-own Akaunting module network policy (not shipped in this repository) |
| Legacy renderer | Live on the legacy Brightwire install (2026-07-10): engine `gotenberg`, shared Chromium service, CSS inlined from disk, DomPDF font hack stripped. Fleet rollout was called a separate project. The colored banner is the invoice template, not the renderer. | `your-org/gcp-admin-docs:docs/runbooks/akaunting-pdf-gotenberg.md`, `your-org/infra-config:k8s/brightwire/akaunting.yaml` |
| Fleet PDF switch | A search of the fleet repo found no PDF engine setting. | `your-org/fleet-repo` search `AKAUNTING_PDF OR pageforge OR gotenberg` (no hits, 2026-10-23) |

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| Q1 | Does the MCP server already implement the full action set? | If not, this plan would be a server port. | Yes. The manifest lists create, update, delete, ledger, and settings tools. Gates default off. | answered |
| Q2 | Why would an agent still see only reads? | The support report and the current filter disagree. | The Tenant C values file lists the full manifest. The pack seed is not what the running gateway uses after first boot. Server gates default off. The live `tools/list` was not read in this research. | answered for the file; live list is unit 1 |
| Q3 | Is the PDF code already in the Axle image? | If not, this plan would port the wrapper. | Yes. The image builds the legacy overlay. The chart never sets the engine, and app egress cannot reach a renderer or the metadata server. | answered |
| Q4 | Which spokes are in scope? | "Every spoke that uses the module." | The four opted-in spokes in section 2. Spokes without Books are out of scope. No Azure Books opt-in was found. | answered |
| Q5 | Does full access include financial and destructive tools for every persona? | Those tiers are policy, not a missing feature. | Yes, locked by Casey in #akaunting-books on 2026-10-24: the full Akaunting manifest is listed on every Books spoke, and financial and destructive tiers stay on the existing gateway policy. This plan does not widen who may delete or post a payment. | answered |
| Q6 | New renderer, or the existing shared one? | A new service is IAM, cost, and a different design. | Reuse the existing shared Chromium renderer, locked by Casey in #akaunting-books on 2026-10-24: no PDF engine inside the accounting module and no new always-on service. The spoke builds the HTML. A human grants invoke. DomPDF stays the fallback when the engine is unset or the call fails. | answered |

### 3.2 What was read

- `brightwire-ai/axle:docs/templates/plan-template.md` — headings kept below.
- `brightwire-ai/axle:docs/plan/` — no sibling Akaunting or books plan.
- `brightwire-ai/axle:docs/prd/` — no accounting-module PRD. `pageforge-module-prd.md` is a different product.
- `brightwire-ai/axle:services/mcp/akaunting/tools.yaml` — the 33-tool manifest and tiers.
- `brightwire-ai/axle:services/mcp/akaunting/src/server.ts` — gates default off; version 0.4.2.
- bring-your-own Akaunting module manifest (not shipped in this repository) — agent surface still marked pending registration.
- bring-your-own Akaunting module chart values (not shipped in this repository) — `extraEnv` empty; no PDF keys.
- bring-your-own Akaunting module chart template (not shipped in this repository) — env list has no PDF engine.
- bring-your-own Akaunting module network policy (not shipped in this repository) — app egress is Keycloak and optional mail only.
- bring-your-own Akaunting module image (not shipped in this repository) — overlay copied from the legacy image.
- bring-your-own Akaunting PDF wrapper (not shipped in this repository) — engine flag, fallback, CSS inline.
- `your-org/gcp-admin-docs:docs/runbooks/akaunting-pdf-gotenberg.md` — why DomPDF was replaced, how to verify, template vs engine.
- `your-org/infra-config:k8s/brightwire/akaunting.yaml` — legacy engine set to the shared renderer.
- `your-org/fleet-repo:spokes/tenant-c/values.yaml` — full tool filter, called the live one.
- `your-org/fleet-repo:spokes/{brightwire,tenant-c,tenant-d,tenant-f,tenant-a}/modules.yaml` — who opts in.
- `your-org/packs-repo:tenants/tenant-c/defaults/mcp.local.json5` and `tenants/example/defaults/mcp.local.json5` — seed includes create invoice.
- `brightwire-ai/axle:docs/status/2026-09-21-modules-rag-docs-books.md` — module landed under PRD 14.2; not a PDF or MCP spec.
- Control API request `00000000-0000-0000-0000-000000000006` — open report of a short tool list. No document body is copied here.
- Memory search on 2026-10-23 found no prior decision on this PDF or tool-filter plan.

### 3.3 Findings that change the plan

- Section 4 does not port the MCP server or the PDF wrapper. Both exist. The work is wiring and proof.
- Section 5 unit 1 starts from a live `tools/list`, because the fleet file and the support report disagree.
- Section 4 does not put a public renderer URL in the app with today's egress. The call would be denied.
- Section 5 does not add Books to spokes that have not opted in.
- The doubled header total is out of scope. No committed patch was found in P0 (prior thread, 2026-10-23). A proper PDF will still show a wrong stored header. Any one-row data correction stays out of scope with it.
- Shared-renderer log retention is an accepted residual of the locked Q6 decision, not a trigger for a redesign (Casey, #akaunting-books, 2026-10-24).

### 3.4 Exit

plan_ok. Q5 and Q6 are answered and locked by Casey in #akaunting-books on 2026-10-24 (section 3.1, evidence in section 3.5), so section 4 stands as written. The plan stays draft until a human marks the PR ready.

### 3.5 Evidence added 2026-10-24 (decisions locked)

Casey reported in #akaunting-books on 2026-10-24 that a PDF downloaded from the current Brightwire accounting module was a poor result and was not produced by the legacy Chromium path, and told the plan to be finalized. The chain below shows why the poor PDF happened: since the legacy Books host redirects to the Axle spoke, the download was served by the spoke's Books deployment, and the spoke never sets a PDF engine, so the wrapper rendered with DomPDF instead of the shared Chromium renderer.

| Step | Fact | Source |
|---|---|---|
| Where the download landed | The legacy Books host redirects to the Axle spoke, so the current Brightwire accounting module is the spoke's Books deployment. | `your-org/fleet-repo:docs/migration/cutover-brightwire.md` |
| Engine setting at the spoke | The Brightwire Books opt-in sets no PDF engine. | `your-org/fleet-repo:spokes/example/modules.yaml` |
| Chart values | `akaunting.extraEnv` is empty; no chart value sets a PDF engine today. | bring-your-own Akaunting module chart values (not shipped in this repository) |
| Wrapper default | An unset engine means DomPDF. | bring-your-own Akaunting PDF wrapper (not shipped in this repository) |
| What the legacy path would have been | The legacy engine setting points at the shared Chromium renderer, so a Chromium-produced PDF is the legacy path, not what Casey downloaded. | `your-org/infra-config:k8s/brightwire/akaunting.yaml` |
| How to tell the two apart | The runbook's verification steps separate a Chromium producer from DomPDF output. | `your-org/gcp-admin-docs:docs/runbooks/akaunting-pdf-gotenberg.md` |
| The report and the direction | Casey confirmed the poor PDF and that it is not the legacy Chromium path, and told the plan to be finalized. | Casey, #akaunting-books, 2026-10-24 |

Conclusion: the poor PDF is the spoke's DomPDF fallback, not a renderer defect. The locked Q6 decision — set the engine, grant invoke, keep DomPDF as the fallback — is the fix. No hostname, address, image digest, secret name, or renderer URL is quoted in this plan.

## 4. Target design

Two independent switches. Either can ship alone.

**MCP.** For every spoke with `akaunting` enabled, the gateway Akaunting client lists exactly the names in `services/mcp/akaunting/tools.yaml`, in both the spoke values (the live filter) and the pack seed (first boot). The chart copy of the manifest stays identical. Hub gates for that spoke allow writes, ledger writes, and settings, matching the manifest. Financial and destructive calls still go through the existing gateway tier policy; this plan does not widen who may delete or post a payment. A spoke that does not enable Books gets no Akaunting client.

**PDF.** Chart values gain an engine (`dompdf` default, or `gotenberg`) and a renderer URL, rendered as the env names the wrapper already reads. Empty URL keeps DomPDF, so a chart merge alone changes nothing. When the engine is `gotenberg`, the app NetworkPolicy allows the metadata server (token mint) and TCP 443 to the renderer addresses supplied by the fleet. The fleet sets the engine and the URL on each of the four Books spokes. A human grants the module identity invoke on the existing shared renderer. No new renderer is built. This is the locked Q6 decision: the renderer stays the existing shared Chromium service, no PDF engine runs inside the accounting module, and no new always-on service is created. The spoke builds the HTML. DomPDF stays the fallback when the engine is unset or the wrapper call fails. Shared-renderer log retention is an accepted residual of this design, not a redesign item. Invoice template and brand color stay per-tenant settings, applied only after unit 1 shows a settings write works, and only where a human names the color. The wrapper's existing CSS inline and DomPDF fallback stay as they are.

Rollback for PDF is the engine value back to `dompdf` and a restart. No image rebuild. Rollback for the tool list is reverting the fleet and pack pulls.

## 5. Work breakdown

| # | Unit | Owner (persona / runner / human) | Depends on | Definition of done (machine-checkable where possible) | Spoke check (spoke, test message, expected result) | Estimate |
|---|---|---|---|---|---|---|
| 1 | Live tool audit, then make every Books spoke's values filter and pack seed equal the manifest | runner for the fleet and pack edits; human merges | Q5 (answered, locked 2026-10-24) | Diff of each opted-in spoke's include-list against `tools.yaml` is empty. Hub gates for those spokes allow writes, ledger, and settings. | tenant-c, then brightwire: ask the spoke main seat to call `akaunting_status` and say whether `akaunting_create_invoice` and `akaunting_create_bill` are in its tool list. Expected: both names present. Do not create a document. | 4 runner-hours, guess |
| 2 | Chart PDF values, env, and app egress only when the engine is gotenberg | runner; human merges | Q6 (answered, locked 2026-10-24) | Chart tests render no PDF env and no new egress when the engine is dompdf or the URL is empty. With both set, the deployment env matches the wrapper's names and the app policy allows the metadata server and the renderer port. Default render stays byte-identical aside from comments. | none: chart-only; no spoke changes until unit 3 | 4 runner-hours, guess |
| 3 | Set the engine and renderer URL on each opted-in spoke | runner for the fleet PR; human for the invoker grant and the merge | 2, Q6 (answered, locked 2026-10-24) | Each Books spoke's module values set the engine to gotenberg and a non-empty URL. A spoke without Books is unchanged. | human: Casey — download one invoice PDF on Tenant C after the pin. Expected: PDF metadata producer is Chromium, not DomPDF, per the legacy runbook. An agent cannot complete a signed-in download. | 2 runner-hours plus one human grant, guess |
| 4 | Module verify compares governed-gateway `tools/list` to the manifest | runner; human merges | 1 | Verify script fails when a manifest name is missing. It does not create or pay a document. | none: the check is the module verify job, not a chat turn. Unit 1 is the spoke proof. | 2 runner-hours, guess |
| 5 | Per-tenant template, only where a human names a brand color | human names the color; a spoke seat calls the settings tool | 1, 3 | Settings read-back shows the invoice template the runbook calls the banner template, and the named color. No other settings keys change. Skipping unit 5 does not block units 1 through 4. | human: Casey — the same downloaded invoice shows the banner. If no color is named, this unit is skipped and the engine-only PDF is still acceptance for unit 3. | 1 human hour, guess |

## 6. Verification and acceptance

- A reviewer opens this plan and checks every current-state row against the cited file.
- After unit 1, `tools/list` on each of the four spokes contains every name in `tools.yaml`. A create tool is listed. No document is created as part of acceptance.
- After unit 3, one invoice PDF from Tenant C has a Chromium producer. DomPDF remains the result when the engine value is `dompdf`.
- Tenant A is not a Books canary. It has not opted in.
- Shared-renderer log retention is an accepted residual of the locked design (Casey, #akaunting-books, 2026-10-24), not an acceptance item.
- Out of scope, and not acceptance: the doubled header defect, any one-row data correction, enabling Books on a spoke that does not have it, and a new renderer.

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development (LLM spend, runner minutes, human hours) | 24 USD LLM and 2 human hours | Guess. Two small runner briefs (chart, fleet or pack) at the usual 8 USD runner cap, plus review and one invoker grant. No priced baseline in the files read. | 1.5 x (36 USD LLM, 3 human hours) |
| Run cost (monthly: compute, storage, egress, third-party) | under 20 USD | Guess. The renderer already exists for the legacy install. This plan adds callers, not a new always-on service. DomPDF fallback means a renderer outage does not add a second stack. | 30 USD |
| Cost avoided or removed | none claimed | DomPDF stays available as fallback. | |

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| Listing financial and destructive tools lets a persona post a payment or delete a document | medium / high if tier policy is wrong | Unit 1 does not change tiers. Acceptance never calls create, pay, or delete. Revert the filter PR. |
| Renderer URL set before egress and invoker | medium / low | Wrapper falls back to DomPDF. Engine stays dompdf until unit 3. Rollback is the engine value. |
| App egress to the renderer is wider than the one host | low / medium | Fleet supplies the addresses. Empty URL renders no new rule. |
| Shared-renderer log retention in the existing renderer | accepted residual | Locked decision (Casey, #akaunting-books, 2026-10-24): accepted residual of the shared-renderer design; no redesign under this plan. |
| PDF shows a doubled header | already observed elsewhere | Out of scope. Do not treat a Chromium producer as proof the total is right. |
| Pack seed and spoke values drift again | medium / medium | Unit 4 fails verify when the live list is short. The values file remains the live filter. |

Open questions for a human:

- Q5: answered and locked (Casey, #akaunting-books, 2026-10-24) — the full manifest is listed on every Books spoke; financial and destructive tiers stay on the existing gateway policy. No widening of who may delete or post a payment.
- Q6: answered and locked (Casey, #akaunting-books, 2026-10-24) — reuse the existing shared Chromium renderer; no PDF engine inside the accounting module and no new always-on service; the spoke builds the HTML; a human grants invoke; DomPDF stays the fallback when the engine is unset or the call fails.
- Whether unit 5 runs, and with which brand color, per spoke. Skip is acceptable and does not block the other units.
- Marking this PR ready. The plan stays draft until a human does.

## 9. Sources

- bring-your-own Akaunting module manifest (not shipped in this repository) — Books module and pending tool-surface note
- `brightwire-ai/axle:docs/prd/axle-platform-prd.md` — section 14.2 names the module; no separate accounting PRD
- `brightwire-ai/axle:services/mcp/akaunting/tools.yaml` — manifest and tiers
- `brightwire-ai/axle:services/mcp/akaunting/src/server.ts` — gates default off
- `your-org/fleet-repo:spokes/tenant-c/values.yaml` — live filter lists the full manifest
- `your-org/packs-repo:tenants/tenant-c/defaults/mcp.local.json5` — seed includes create invoice
- `your-org/packs-repo:tenants/example/defaults/mcp.local.json5` — seed includes create invoice
- `your-org/fleet-repo:spokes/example/modules.yaml` — Books opted in; the opt-in sets no PDF engine (2026-10-24 evidence)
- `your-org/fleet-repo:spokes/tenant-c/modules.yaml` — Books opted in
- `your-org/fleet-repo:spokes/tenant-d/modules.yaml` — Books opted in
- `your-org/fleet-repo:spokes/tenant-f/modules.yaml` — Books opted in
- `your-org/fleet-repo:spokes/tenant-a/modules.yaml` — Books not opted in
- `your-org/fleet-repo:docs/migration/cutover-brightwire.md` — legacy Books host redirects to the Axle spoke (2026-10-24 evidence)
- bring-your-own Akaunting module image (not shipped in this repository) — PDF overlay in the image
- bring-your-own Akaunting PDF wrapper (not shipped in this repository) — engine flag and fallback; unset engine is DomPDF (2026-10-24 evidence)
- bring-your-own Akaunting module chart values (not shipped in this repository) — no PDF values; `extraEnv` empty (2026-10-24 evidence)
- bring-your-own Akaunting module chart template (not shipped in this repository) — no PDF env
- bring-your-own Akaunting module network policy (not shipped in this repository) — app egress cannot reach a renderer
- `your-org/gcp-admin-docs:docs/runbooks/akaunting-pdf-gotenberg.md` — legacy renderer, verify, template vs engine (2026-10-24 evidence)
- `your-org/infra-config:k8s/brightwire/akaunting.yaml` — legacy engine setting is the shared renderer (2026-10-24 evidence)
- `brightwire-ai/axle:docs/status/2026-09-21-modules-rag-docs-books.md` — module build note, not this plan
- Control API request `00000000-0000-0000-0000-000000000006` — open report of a short tool list
- Casey, #akaunting-books, 2026-10-24 — poor Brightwire PDF report, not the legacy Chromium path; direction to finalize; Q5 and Q6 locked

## Implementation status

- 2026-10-23 — plan drafted (P0 research phase). Draft PR from this runner. Not merged.
- 2026-10-24 — Casey confirmed in #akaunting-books that a PDF downloaded from the current Brightwire accounting module was a poor result and was not the legacy Chromium path, and told the plan to be finalized. Q5 and Q6 answered and locked (section 3.1); evidence added (section 3.5). Status: decisions locked (Casey 2026-10-24); draft until a human marks the PR ready.
