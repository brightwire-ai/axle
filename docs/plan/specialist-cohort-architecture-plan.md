# Specialist Cohort Engine, Mail & Calendar Seats, and Opt-In `gmail_delete_draft`: implementation plan

| Field | Value |
|---|---|
| Status | draft v0.1 (ready for review; implements merged PRs `#2063`, `#2069`, `#2070`) |
| Author | Architecture & engineering session |
| Reviewer(s) | Independent reviewer (`docs/**` routine); Core Owner for Red TCB units (`SC01`, `SC06`, `SC07`) |
| PRD | `docs/prd/specialist-cohort-architecture-prd.md` (`#2063`), `docs/adr/ADR-020-mail-calendar-specialist-seat.md` (`#2069`), `docs/prd/gmail-delete-draft-prd.md` (`#2070`) |
| Date | 2026-12-10 |
| Cost estimate | dev: ~\$405 LLM + 3–4 engineer-days across `SC01`–`SC10` · run: \$0 new hub services; ≤ \$5/run eval workflow (Section 7) |

---

## 1. Summary

This plan implements the three merged specifications — the **Specialist Cohort Engine PRD** (`#2063`), **ADR-020 Mail and Calendar specialist seat** (`#2069`), and **Opt-in `gmail_delete_draft` PRD** (`#2070`) — as eleven small, independently verifiable units (`SC00`–`SC10`) plus an explicit handoff gate (`SC11`) to `docs/plan/specialist-scaling-plan.md`. Every runtime behavior change lands behind a default-off flag, separates Red TCB diffs (`services/governed-gateway/`, `services/mcp/gmail/`, `.github/workflows/`) from Yellow engine diffs (`control-api`, `sidecar`, `plugins/`, `charts/axle-spoke/`), and proves the provider-neutral cohort engine live on the primary M365 feature testbed (`ADR-017`) using the Outlook Mail & Calendar specialist before soaking Gmail-specific deltas on a Google Workspace canary spoke.

---

## 2. Current state (verified)

Verified directly against `brightwire-ai/axle` `main` (commit `7a67d82`, 2026-12-10).

| Area | Today | Source |
|---|---|---|
| **Control API specialist registry** | `DATA_ACCESS` is frozen to `['workspace', 'sharepoint', 'gdrive', 'books', 'bank']` (`specialists.js:46`). `ensureSiteSeat` passes `dataAccess: ent.dataAccess` (`:1587`), over-granting `books`/`bank` onto `website`. `maxPersonas` defaults to `8` (`:390`). `toolsFor` (`:948`) duplicates `services/sidecar/src/specialists.js:159`. | `brightwire-ai/axle:services/control-api/src/specialists.js:46,390,948,1587` |
| **Template catalog & drift** | `services/sidecar/src/templates.js` (`scanTemplates`, `compactTemplate`) and `services/control-api/src/specialist-templates.js` (`sanitizeTemplateCatalog`, `computeTemplateDrift`) validate `body`, `documentSkills`, and top-level `crons`, with no `defaultDataAccess`, `exclusiveDomains`, or `laneContract`. | `brightwire-ai/axle:services/sidecar/src/templates.js:149,247`, `brightwire-ai/axle:services/control-api/src/specialist-templates.js:212,380` |
| **Sidecar projection & `SPECIALISTS.md`** | `applySpecialistRegistry` (`:391`) projects per-seat clients for `sharepoint`, `gdrive`, `akaunting`, `mercury`, `planka`; appends `sharepoint-<id>__*`/`gdrive-<id>__*` to `main.tools.allow` (`:514-537`); never modifies `tools.deny` on `main` or pack personas; writes multi-line blocks to `SPECIALISTS.md` hard-sliced at `SPECIALISTS_MD_MAX = 1500` (`:22,278-306,645-659`). | `brightwire-ai/axle:services/sidecar/src/specialists.js:22,278-306,391,505-539,645-659` |
| **Spoke boot order & bootstrap files** | OpenClaw auto-injects 7 bootstrap files (`AGENTS.md`, `SOUL.md`, `IDENTITY.md`, `USER.md`, `TOOLS.md`, `HEARTBEAT.md`, `MEMORY.md`, `values.yaml:385-392`), not `SPECIALISTS.md`. *(Update 2026-12-30, OpenClaw `2026.10.35`: `TOOLS.md` and `HEARTBEAT.md` are retired from `WORKSPACE_BOOTSTRAP_FILENAMES`; `compose-config` preserves and sidecar reconciles the marker-delimited `## Specialists` block in `AGENTS.md`.)* `compose-config` runs `pack.refreshPersonaFiles` (`deployment-gateway.yaml:370-374`) and `pack.refreshPersonaPolicy` (`:525-636`) before the native sidecar initContainer runs `reconcileSpecialists()` and signals `/axle/boot-sync/sidecar = ready` (`:886,1187-1201`). | `brightwire-ai/axle:charts/axle-spoke/values.yaml:385-392`, `brightwire-ai/axle:charts/axle-spoke/templates/deployment-gateway.yaml:370-374,525-636,886,1187-1201` |
| **Governed Gateway `SpecialistRoster`** | `SpecialistRoster` (`roster.ts:21-91`) polls `GET /api/tenants/:slug/specialists?status=active` every 30s, parses `{ id, status }` only, and retains `previous` (`[]` on cold start) on error. `decidePersona` (`policy.ts:163-188`) admits header-less v1 requests unconditionally. `gmail-attachment.ts:58-67` forwards `x-axle-actor`/`x-axle-persona` without an internal-loopback tag or `x-axle-turn`. | `brightwire-ai/axle:services/governed-gateway/src/roster.ts:21-91`, `brightwire-ai/axle:services/governed-gateway/src/policy.ts:163-188`, `brightwire-ai/axle:services/governed-gateway/src/gmail-attachment.ts:58-67` |
| **`mcp-gmail` v0.3.1** | 10 tools (`tools.yaml`), `DRAFT_ALLOWED_SCOPES = ['https://www.googleapis.com/auth/gmail.compose']` (`policy.ts:42`), `draftsCall` accepts `'POST' \| 'PUT'` (`drafts.ts:287`), `TENANT_POLICY_KEYS = ['mailDrafts', 'draftMailboxes']` (`tenant-policy.ts:24`), `draft-only.test.ts` bans any `*delete*` tool and any HTTP `DELETE`. Hub schema `$defs.gmailTenantPolicy` uses `additionalProperties: false`. | `brightwire-ai/axle:services/mcp/gmail/{tools.yaml,src/drafts.ts,src/tenant-policy.ts,src/test/draft-only.test.ts}`, `brightwire-ai/axle:charts/axle-hub/values.schema.json:808-830` |
| **`plugins/` & eval workflows** | `plugins/policy-engine/dist/index.js:334` hooks `before_tool_call`. No `plugins/specialist-router` exists yet. `.github/workflows/sf-eval.yml` exists on `main` as the pattern for labelled/scheduled model-credential eval workflows. | `brightwire-ai/axle:plugins/policy-engine/dist/index.js:334`, `brightwire-ai/axle:.github/workflows/sf-eval.yml` |
| **Specialist Scaling plan cards** | `SS10` shipped; `SS30`–`SS83` (`requestSessions`, `SS33` single delegation skill, `SS50`–`SS56` cross-server identity & `actorAcl`, `SS70` department-pack templates) remain planned in `docs/plan/specialist-scaling-plan.md`. | `brightwire-ai/axle:docs/plan/specialist-scaling-plan.md:181-198` |

---

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| **Q1** | Can `SC01` (`gmail_delete_draft`) and `SC02` (`DATA_DOMAINS` + `ensureSiteSeat` fix) execute in parallel? | Maximizes velocity with zero merge conflicts | Yes. `SC01` owns `services/mcp/gmail/**` and `charts/axle-hub/` (`gmail` manifest/schema); `SC02` owns `services/control-api/` and `services/sidecar/` specialist modules. Zero file overlap. | answered |
| **Q2** | Does sidecar boot sync run *after* `pack.refreshPersonaFiles` and `pack.refreshPersonaPolicy`? | Ensures `TOOLS.md` (now `AGENTS.md`'s `## Specialists` block) and non-owner `tools.deny` survive pod restarts | Yes. `compose-config` initContainer runs `refreshPersonaFiles` (`:370`) and `refreshPersonaPolicy` (`:525`), exits, then the native `sidecar` initContainer runs `reconcileSpecialists()` before writing `/axle/boot-sync/sidecar = ready` (`deployment-gateway.yaml:886,1187-1201`). *(Update 2026-12-30, OpenClaw `2026.10.35`: `TOOLS.md` and `HEARTBEAT.md` are retired from `WORKSPACE_BOOTSTRAP_FILENAMES`; `compose-config` preserves and sidecar reconciles the marker-delimited `## Specialists` block in `AGENTS.md`.)* | answered |
| **Q3** | Does `plugins/specialist-router`'s dynamic `enum` refresh live on `specialists.local.json5` change or require gateway restart on pinned OpenClaw `2026.10.35`? | Determines `usableAfter` (`reload` vs. `restart`) when installing a specialist | Not yet verified on pinned OpenClaw `2026.10.35`. Addressed as the first step of unit `SC04` (`docs/status/sc04-specialist-router-reload.md`). | open (SC04) |
| **Q4** | How does `governed-gateway` distinguish an authorized `gmail-attachment.ts` loopback read from a header-less base client when `specialistEnforcement.enabled: true`? | Prevents breaking server-side Gmail→Drive attachment copies (`#1310`) | `gmail-attachment.ts` calls the gateway's own in-process handler/loopback with a trusted internal marker header (stripped on all external ingress in `server.ts` before routing), verified by unit test in `SC07`. | answered |
| **Q5** | How are Control API and Sidecar `DATA_DOMAINS` kept byte-identical without cross-service import drift? | Prevents silent projection mismatch between API and Sidecar | Same proven pattern as `AKAUNTING_TOOLS`/`MERCURY_TOOLS` (`#1467`): mirror the frozen `DATA_DOMAINS` descriptor in both services plus a unit test in `services/control-api/test/` asserting exact deep equality against `services/sidecar/src/specialists.js` AND parity against every `services/mcp/*/tools.yaml`. | answered |

### 3.2 What was read

- `brightwire-ai/axle:docs/prd/specialist-cohort-architecture-prd.md` (`#2063`) — Engine v0.2 requirements (`F1`–`F4`, `F6`–`F10`, `N1`–`N6`, `D1`–`D6`).
- `brightwire-ai/axle:docs/adr/ADR-020-mail-calendar-specialist-seat.md` (`#2069`) — Proposed `SS-D5` reversal, `SS-R9` narrowing, Outlook 5-tool deny list, `exclusive-write` for `mailCrmIngest`, 1-hop fan-out.
- `brightwire-ai/axle:docs/prd/gmail-delete-draft-prd.md` (`#2070`) — 4-layer opt-in `gmail_delete_draft` (`F1`–`F6`, `N1`–`N3`) + optional `allowedDraftRecipientDomains`.
- `brightwire-ai/axle:services/control-api/src/{specialists.js,specialist-templates.js}` — Live registry, `DATA_ACCESS`, `ensureSiteSeat`, `toolsFor`, template drift.
- `brightwire-ai/axle:services/sidecar/src/{specialists.js,templates.js,config.js,main.js}` — Overlay projection, `SPECIALISTS.md`, `scanTemplates`, startup reconcile.
- `brightwire-ai/axle:services/governed-gateway/src/{roster.ts,policy.ts,server.ts,gmail-attachment.ts}` — `SpecialistRoster`, `decidePersona`, attachment loopback.
- `brightwire-ai/axle:services/mcp/gmail/{tools.yaml,src/drafts.ts,src/tenant-policy.ts,src/server.ts,src/test/draft-only.test.ts}` — Draft policy, `draftsCall`, static/runtime invariants.
- `brightwire-ai/axle:services/mcp/outlook/tools.yaml` — Exact 19 Outlook tools (14 allowed + 5 denied in `ADR-020`).
- `brightwire-ai/axle:charts/axle-spoke/{values.yaml,templates/configmaps.yaml,templates/deployment-gateway.yaml}` — Boot order, 7 bootstrap files, `mailCrmIngest`.
- `brightwire-ai/axle:.github/workflows/sf-eval.yml` — Pattern for labelled/scheduled model-credential eval workflows.

### 3.3 Findings that change the plan

- **Three independent tracks unlock immediate parallel execution:** `SC01` (`gmail_delete_draft`) touches only `services/mcp/gmail/` and `charts/axle-hub/`, while `SC02` (`DATA_DOMAINS` + `ensureSiteSeat` fix) touches only `services/control-api/` and `services/sidecar/`. Both can start immediately without blocking each other.
- **Internal loopback marker required in `SC07`:** `gmail-attachment.ts` currently strips no incoming internal marker and sets none; `SC07` MUST strip any client-supplied internal header at HTTP ingress before attaching the trusted loopback marker so an external caller cannot spoof it.
- **`SC04` reload spike gates `SC04` implementation:** Because OpenClaw's plugin tool schema refresh behavior on `2026.10.35` is unverified, `SC04` begins with a short verification check recording whether `delegate_to_specialist` enum updates require `restart` (likely, matching MCP client changes) or live `reload`.

### 3.4 Exit

**`plan_ok`** — `SC01`, `SC02`, `SC03`, `SC05`, `SC06`, and `SC07` are fully specified with exclusive file ownership. `SC04` carries a bounded in-unit reload check; `SC08`–`SC10` execute after their upstream Axle units merge and publish images/charts.

---

## 4. Target design

```mermaid
flowchart LR
  subgraph Track3["Track 3 (Standalone — SC01)"]
    GDD["mcp-gmail v0.4.0<br/>gmail_delete_draft (destructive)<br/>mailDraftDeletes (default false)<br/>allowedDraftRecipientDomains"]
  end

  subgraph Track1["Track 1 (Cohort Engine — SC02..SC07)"]
    DD["SC02: DATA_DOMAINS + exclusivity<br/>(none / exclusive-write / exclusive-all)<br/>+ ensureSiteSeat defaultDataAccess fix"]
    ST["SC03: Sidecar non-owner stripping<br/>(main + pack + runtime seats)<br/>+ TOOLS.md 12-seat directory"]
    DL["SC04-SC06: delegate_to_specialist tool<br/>+ policy-engine redirects<br/>+ 60-prompt eval workflow"]
    GW["SC07: governed-gateway<br/>SpecialistRoster claims +<br/>base-client 403 + cold-start 503"]
    DD --> ST --> DL
    DD --> GW
  end

  subgraph Track2["Track 2 (ADR-020 Mail & Calendar — SC08..SC10)"]
    PK["SC08: agent-packs templates<br/>outlook (5-tool deny) + gmail (gmail+gcal)<br/>+ validate-pack 1.5K reservation"]
    M365["SC09: M365 feature testbed proof<br/>(Outlook Mail & Calendar)"]
    GWS["SC10: Google Workspace canary soak<br/>(Gmail + opt-in gmail_delete_draft)"]
    ST --> PK
    DL --> PK
    GW --> M365
    PK --> M365 --> GWS
    GDD --> GWS
  end
```

### Key behavioral invariants across all units

1. **Table-driven `DATA_DOMAINS` (`SC02`):** Every domain entry defines `{ server, entitlementKey, readTools, writeTools, deleteTools, exclusivity, allowSpawnOverlapOnMain }`:
   - `workspace` (`none`), `sharepoint` (`none`, `allowSpawnOverlapOnMain: true`), `gdrive` (`none`, `allowSpawnOverlapOnMain: true`)
   - `books` (`akaunting`, `exclusive-write`, 38 manifest tools, `booksDeletes` opt-out)
   - `bank` (`mercury`, `exclusive-all`, 8 manifest tools)
   - `crm` (`crm`, `exclusive-write`, 4 read + opt-in 4 write)
   - `gmail` (`gmail`, `exclusive-write`, 6 read + 2 draft write + opt-in `gmail_delete_draft`)
   - `gcal` (`gmail`, `none`, 2 read tools)
   - `outlook` (`outlook`, `exclusive-write`, 12 read + 2 draft write; 5 excluded tools `outlook_send_mail`, `outlook_cancel_event`, `outlook_save_attachment_to_sharepoint`, `outlook_create_event`, `outlook_update_event` denied by default)
2. **Non-owner stripping (`SC03`):** When `AXLE_STRIP_EXCLUSIVE_TOOLS=true` (`sidecar.stripExclusiveTools: true`), Sidecar computes `claimedDenies` for each active exclusive claim (`exclusive-all` denies read + write + delete + owner `<server>-<id>__*` + `<server>-<id>/*`; `exclusive-write` denies write + delete + interactive base patterns for non-owner interactive seats while preserving declared cron read grants) and applies them deterministically onto `main`, every pack persona, and every non-owner runtime seat during reconcile and native-sidecar boot sync. Sidecar tracks its own managed deny list inside `specialists.local.json5` (`managedDenies`) so retiring a specialist removes **only** sidecar-added denies and never drops pack-authored denies.
3. **Compaction-proof `TOOLS.md` directory (`SC03`):** Sidecar writes a single 3-column table (`Seat | Owns | Do not send`, ≤ 95 chars/row, ≤ 1,500 chars total for 12 seats) plus the 1-line anti-refusal rule into `workspace/main/TOOLS.md` (and mirrors `SPECIALISTS.md` for backwards compatibility), with detailed per-seat briefs in `workspace/main/specialists/<id>.md`. *(Update 2026-12-30: on OpenClaw `2026.10.35`, `TOOLS.md` is retired from `WORKSPACE_BOOTSTRAP_FILENAMES` and merged into `AGENTS.md` by `doctor --fix`, so the sidecar now renders this directory into a marker-delimited `## Specialists` block in `AGENTS.md` / `main/AGENTS.md`, strips legacy `doctor --fix` migrated sidecar blocks, and unlinks stale sidecar `TOOLS.md` files.)*
4. **Fail-closed cold-start gateway enforcement (`SC07`):** `SpecialistRoster` parses `{ id, status, claimedDomains }` from `GET /api/tenants/:slug/specialists?status=active` and tracks `warm: boolean`. When `governedGateway.specialistEnforcement.enabled: true` for a tenant and `!warm` on refresh failure, gateway returns **HTTP 503 `roster_unavailable`** (fail closed); once `warm`, stale cache retains last-good enforcement and increments a staleness counter.

---

## 5. Work breakdown

All units start with a failing repro test commit before the fix (`AGENTS.md` playbook).

| # | Unit | Owner / Merge Class | Depends on | Definition of done (machine-checkable) | Spoke check | Estimate |
|---|---|---|---|---|---|---|
| **SC00** | This implementation plan (`docs/plan/specialist-cohort-architecture-plan.md`) | Author / **Green** (`docs/**`) | `#2063`, `#2069`, `#2070` | PR merged with `doc_lint.py` and `ci/lint.sh layering` green | none: documentation | \$0 |
| **SC01** | **Track 3:** Opt-in `gmail_delete_draft` (`tier: destructive`), `mailDraftDeletes` (default `false`), optional `allowedDraftRecipientDomains`, pre-delete `GET /drafts/{id}` receipt, updated `draft-only.test.ts` + hub manifest/schema | Coding agent / **Red (TCB)** | SC00 | `cd services/mcp/gmail && npm ci && npm test` passes (new tests fail before fix); `bash charts/axle-hub/tests/test_mcp.sh` passes; `make lint` green; zero new Google scopes | none until `SC10` (default off) | \$75 · 0.5–1d |
| **SC02** | **Track 1:** Table-driven `DATA_DOMAINS` (`none` \| `exclusive-write` \| `exclusive-all`) in Control API & Sidecar, manifest-parity tests for all manifests (`akaunting`, `mercury`, `gmail`, `outlook`, `crm`), `template.json` `defaultDataAccess`/`exclusiveDomains`/`laneContract`, `ensureSiteSeat` over-grant fix, registry 409 conflict & `extraTools` bypass checks, `spec.gmailDraftDeletes` opt-in (default `false`, admin-approved) | Coding agent / **Yellow** | SC00 | `cd services/control-api && npm test` and `cd services/sidecar && npm test` pass; new tests prove `ensureSiteSeat` never grants `bank`/`books` to `website`, 409 on duplicate exclusive claim, `exclusive-write` allows read grants, and Control API ↔ Sidecar `toolsFor` deep-equal | none: default behavior unchanged for existing seats | \$90 · 1d |
| **SC03** | **Track 1:** Sidecar non-owner tool stripping (`sidecar.stripExclusiveTools: false`, optional `sidecar.dropClaimedBaseClients: false`) across `main`, pack personas, and sibling seats; `TOOLS.md` compact 12-seat directory (≤ 1,500 chars, ≤ 95 chars/row) + `specialists/<id>.md` details; spoke chart values, schema, and boot-order tests (`refreshPersonaFiles` + `refreshPersonaPolicy`) | Coding agent / **Yellow** | SC02 | `cd services/sidecar && npm test` and `make test-charts` pass; tests cover omitted/`["*"]`/explicit `main.tools.allow`, pack persona `engineering` stripped of base + owner `<server>-<id>__*`, boot convergence after `refreshPersonaFiles` + `refreshPersonaPolicy`, retire restore of `managedDenies`, and 12-seat `TOOLS.md` ≤ 1,500 chars | none until `SC09` (flag default off) | \$90 · 1d |
| **SC04** | **Track 1:** Spike (`docs/status/sc04-specialist-router-reload.md`) + `plugins/specialist-router` exposing typed `delegate_to_specialist({ specialist, objective, context, expected_output, follow_up_key? })` with dynamic `enum` from `specialists.local.json5` wrapping durable `sessions_send(timeoutSeconds: 0)` (default off) | Coding agent / **Yellow** | SC02 | Spike records reload vs. restart semantics on pinned OpenClaw; plugin unit tests pass (enum sync, invalid seat rejected, `SS33` handoff packet formatting, default-off no-op) | none until `SC09` (default off) | \$75 · 0.5–1d |
| **SC05** | **Track 1:** `plugins/policy-engine` `before_tool_call` self-correcting redirect hints naming owning specialist + `delegate_to_specialist` when a non-owner attempts a claimed exclusive tool | Coding agent / **Yellow** | SC03, SC04 | `plugins/policy-engine` unit tests prove actionable redirect text for denied claimed tools and zero behavior change for normal denials | none until `SC09` | \$35 · 0.25d |
| **SC06** | **Track 1:** Sealed 60+ prompt delegation routing eval suite (`tools/delegation-eval/`) + labelled/scheduled workflow `.github/workflows/delegation-eval.yml` (modeled on `sf-eval.yml`, 3 runs/prompt, ≥ 95% accuracy, 0% false refusals, ≤ \$5/run) | Coding agent / **Red** (`.github/workflows/`) | SC03, SC04 | Eval CLI unit tests pass offline; workflow dry-run + scheduled run produces pass/fail report JSON within \$5 cap | none: CI eval harness | \$60 · 0.5d |
| **SC07** | **Track 1:** `governed-gateway` base-client ownership enforcement (`governedGateway.specialistEnforcement.enabled: false`): enriched `SpecialistRoster` (`claimedDomains`, `warm` state), 403 `persona_server_denied` for non-owners & header-less v1 callers, `exclusive-write` read allow, fail-closed cold-start HTTP 503 `roster_unavailable`, warm-cache staleness metric, trusted internal-loopback tag in `gmail-attachment.ts` (stripped on external ingress) | Coding agent / **Red (TCB)** | SC02 | `cd services/governed-gateway && npm test`, `cd services/control-api && npm test`, and `make test-charts` pass; tests cover 403 non-owner/header-less, `exclusive-write` read allow, cold-start 503, warm-cache staleness, and spoofed internal-header rejection | none until `SC09` (flag default off) | \$100 · 1d |
| **SC08** | **Track 2 (`agent-packs`):** Ship `outlook` Mail & Calendar template (with explicit 5-tool deny list per `ADR-020`), `gmail` Mail & Calendar template (`gmail`+`gcal`, zero `gdrive`), `validate-pack.py` 1,500-char `TOOLS.md` reservation inside `main`'s 8K cap, `laneContract` check (`SS70` alignment), and slim-`main` anti-refusal delegation skill | Coding agent + human pack review (`your-org/packs-repo`) | SC02, SC03, SC04 | `agent-packs` validator green; both templates carry valid `laneContract`, `defaultDataAccess`, `exclusiveDomains`, and Outlook 5-tool deny list | none until `SC09`/`SC10` | \$50 · 0.5d |
| **SC09** | **Track 2 (M365 Feature Testbed Proof, `ADR-017`):** Enable `stripExclusiveTools`, `specialistEnforcement`, and `delegate_to_specialist` on the primary M365 feature testbed; migrate/verify header-less callers; install `outlook` Mail & Calendar seat; record pre/post `tools.effective` baseline + 10-prompt paired Scenario 1 latency/token benchmark in `docs/status/sc09-m365-cohort-proof.md` | Hub ops / fleet pin + `spoke-verification` | SC03, SC04, SC05, SC07, SC08 | `docs/status/sc09-m365-cohort-proof.md` records: exact `tools.effective` delta on `main` & `engineering`; turn-1 & post-`/compact` delegation PASS; gateway 403 on base-client non-owner call; Outlook 5 denied tools unreachable; retire restores pack baseline | Primary M365 feature testbed: `"Check my recent emails from example.com, check my Thursday afternoon calendar, and draft a reply proposing two times"` → delegated to `outlook`, draft created, zero send/SharePoint write | \$25 · 0.5d |
| **SC10** | **Track 2+3 (Google Workspace Canary Soak):** Enable `mailDraftDeletes: true` on one Google Workspace canary spoke; install `gmail` Mail & Calendar seat; admin-approve `spec.gmailDraftDeletes: true` on Pulse; verify read, calendar lookup, draft create/update, pre-checked `gmail_delete_draft` receipt, `gmail-attachment` loopback, and zero `gdrive` leakage in `docs/status/sc10-google-canary-proof.md` | Hub ops / fleet pin + `spoke-verification` | SC01, SC03, SC07, SC08, SC09 | `docs/status/sc10-google-canary-proof.md` records PASS on all checks including 403 before admin approval, metadata receipt after approval, and zero `gdrive` tools on `gmail` | Google Workspace canary spoke: create test draft → `"Delete the test draft I just created"` → `gmail_delete_draft` succeeds with metadata receipt; `"Delete the original email"` → refused | \$25 · 0.5d |
| **SC11** | **Multi-user personal-mailbox rollout gate (handoff):** Gate multi-person personal-mailbox spokes behind `specialist-scaling-plan.md` Phases 3–5 (`SS30`–`SS35` request sessions, `SS40`–`SS43` `dmScope` + isolation gate, `SS50`–`SS56` `actorFormat` + `actorAcl` 7-day report-mode soak) | Tracked in `specialist-scaling-plan.md` | `SS30`–`SS56`, SC09, SC10 | Zero multi-person personal-mailbox enablement before `SS30`–`SS56` report-mode soak completes | Cross-user personal mailbox test (owned by `SS52`/`SS53`) | tracked in scaling plan |

---

### 5.1 Dispatch brief: Unit SC01 (`mcp-gmail` opt-in `gmail_delete_draft`)

- **Merge class:** Red (TCB: `charts/axle-hub/` manifest/schema + `services/mcp/gmail/` policy/tools).
- **Owns:** `services/mcp/gmail/tools.yaml`, `services/mcp/gmail/src/{drafts.ts,tenant-policy.ts,server.ts}`, `services/mcp/gmail/src/test/{draft-only.test.ts,manifest.test.ts}`, `charts/axle-hub/files/mcp/gmail/tools.yaml`, `charts/axle-hub/values.schema.json`, `charts/axle-hub/tests/test_mcp.sh`.
- **Implementation steps (repro-first):**
  1. Add failing tests in `services/mcp/gmail/src/test/draft-only.test.ts` and `manifest.test.ts` covering: `gmail_delete_draft` registered at `tier: destructive`; `PolicyDeniedError` when `mailDraftDeletes` is omitted/`false` or `mailDrafts` is `false`; 400 on malformed/path-traversal `draft_id`; 404 on missing draft without issuing `DELETE`; valid `GET /users/me/drafts/{id}?format=metadata` followed by `DELETE /users/me/drafts/{id}` returning metadata-only receipt; `allowedDraftRecipientDomains` blocking disallowed recipients; static + runtime assertions proving `DELETE` is only ever called on `/users/me/drafts/` and `/send`, `/messages`, `/threads`, `/trash`, `/modify` remain structurally impossible.
  2. Update `services/mcp/gmail/src/tenant-policy.ts`: add `mailDraftDeletes?: boolean` and `allowedDraftRecipientDomains?: string[]` to `TENANT_POLICY_KEYS`, `TenantPolicy`, `parseTenantPolicy`; add `draftDeleteGate()` and `draftRecipientsGate()`.
  3. Update `services/mcp/gmail/src/drafts.ts` and `server.ts`: add `DRAFT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/`, `deleteDraft()` (strictly `GET` metadata then `DELETE` on `/users/me/drafts/${encodeURIComponent(id)}` using existing `gmail.compose` token only), and register `gmail_delete_draft` in `TOOL_NAMES` / `server.ts`.
  4. Sync `services/mcp/gmail/tools.yaml` and `charts/axle-hub/files/mcp/gmail/tools.yaml` identically (`tier: destructive`), update `$defs.gmailTenantPolicy` in `charts/axle-hub/values.schema.json`, and extend `charts/axle-hub/tests/test_mcp.sh`.
- **VERIFY:**
  - `cd services/mcp/gmail && npm ci && npm test`
  - `bash charts/axle-hub/tests/test_mcp.sh`
  - `make lint`

### 5.2 Dispatch brief: Unit SC02 (`DATA_DOMAINS`, granular exclusivity, `ensureSiteSeat` fix)

- **Merge class:** Yellow.
- **Owns:** `services/control-api/src/{specialists.js,specialist-templates.js}`, `services/control-api/test/**`, `services/sidecar/src/{specialists.js,templates.js}`, `services/sidecar/test/**`.
- **Implementation steps (repro-first):**
  1. Add failing repro tests in `services/control-api/test/` and `services/sidecar/test/` proving: (a) `ensureSiteSeat` on a spoke with `books` + `bank` grants `website` ONLY `template.defaultDataAccess ∩ ent.dataAccess`; (b) creating a second active seat claiming an `exclusive-all` or `exclusive-write` domain returns 409; (c) `exclusive-write` allows read-only non-owner grants while blocking write `extraTools`; (d) `spec.gmailDraftDeletes` defaults to `false`, requires spoke-admin/hub-admin approval, and blocks `extraTools` bypasses (`gmail/gmail_delete_draft`, `gmail/*`, `gmail-*/*`); (e) Outlook default projection denies the 5 `ADR-020` tools (`outlook_send_mail`, `outlook_cancel_event`, `outlook_save_attachment_to_sharepoint`, `outlook_create_event`, `outlook_update_event`).
  2. Replace ad-hoc `DATA_ACCESS` branches in both `services/control-api/src/specialists.js` and `services/sidecar/src/specialists.js` with table-driven `DATA_DOMAINS` (`workspace`, `sharepoint`, `gdrive`, `books`, `bank`, `crm`, `gmail`, `gcal`, `outlook`), including manifest-parity tests reading `services/mcp/{akaunting,mercury,gmail,outlook,crm}/tools.yaml` and a cross-service `toolsFor` deep-equality test.
  3. Extend `services/sidecar/src/templates.js` and `services/control-api/src/specialist-templates.js` with optional `defaultDataAccess`, `exclusiveDomains`, and `laneContract` (`owns`, `doesNotOwn`, `handoffRule`, `toolPosture`), preserving backwards compatibility with existing v1 templates while enforcing `defaultDataAccess` in `ensureSiteSeat`.
- **VERIFY:**
  - `cd services/control-api && npm test`
  - `cd services/sidecar && npm test`
  - `make lint`

### 5.3 Dispatch brief: Unit SC03 (Non-owner tool stripping, `TOOLS.md` directory, spoke chart flags)

- **Merge class:** Yellow.
- **Owns:** `services/sidecar/src/{specialists.js,config.js,main.js}`, `services/sidecar/test/**`, `charts/axle-spoke/{values.yaml,values.schema.json,templates/deployment-gateway.yaml,tests/**}`.
- **Implementation steps (repro-first):**
  1. Add failing tests proving: (a) with `stripExclusiveTools: true`, `main` (with explicit `tools.allow`, `tools.allow: ["*"]`, and omitted `tools.allow`) AND pack persona `engineering` AND sibling runtime seats are all stripped/denied both base `<server>__*` and owner `<server>-<id>__*` patterns; (b) retiring the claiming seat removes only sidecar-managed denies (`managedDenies`) while keeping pack denies intact; (c) `renderToolsMd` renders 12 specialists in ≤ 1,500 chars (3 columns, ≤ 95 chars/row, anti-refusal rule) into `workspace/main/TOOLS.md` plus detailed `workspace/main/specialists/<id>.md` files; (d) boot test with both `pack.refreshPersonaFiles: ["AGENTS.md"]` and `pack.refreshPersonaPolicy: true` preserves both `TOOLS.md` and stripped denies.
  2. Add `sidecar.stripExclusiveTools` (default `false` → `AXLE_STRIP_EXCLUSIVE_TOOLS`) and `sidecar.dropClaimedBaseClients` (default `false` → `AXLE_DROP_CLAIMED_BASE_CLIENTS`) to `charts/axle-spoke/values.yaml`, `values.schema.json`, and `templates/deployment-gateway.yaml`.
  3. Implement non-owner stripping, `managedDenies` persistence in `specialists.local.json5`, and `workspace/main/TOOLS.md` + `specialists/<id>.md` rendering in `services/sidecar/src/specialists.js`.
- **VERIFY:**
  - `cd services/sidecar && npm test`
  - `make test-charts`
  - `make lint`

### 5.4 Dispatch brief: Unit SC07 (`governed-gateway` base-client enforcement + cold-start fail-closed 503)

- **Merge class:** Red (TCB: `services/governed-gateway/`, `charts/axle-hub/` gateway policy/values).
- **Owns:** `services/control-api/src/specialists.js` (active roster serialization), `services/governed-gateway/src/{roster.ts,policy.ts,server.ts,config.ts,types.ts,gmail-attachment.ts}`, `services/governed-gateway/src/test/**`, `charts/axle-hub/{values.yaml,values.schema.json,templates/**,tests/**}`.
- **Implementation steps (repro-first):**
  1. Add failing tests in `services/governed-gateway/src/test/` proving: (a) with `specialistEnforcement.enabled: true` and an active owner for `gmail` (`exclusive-write`), non-owner personas and header-less v1 calls receive HTTP 403 `persona_server_denied` on draft writes while read calls succeed (and on `exclusive-all` like `bank`, read calls also receive 403); (b) cold-start Control API outage returns HTTP 503 `roster_unavailable` (never fails open); (c) warm-cache outage retains last-good enforcement and emits staleness log/metric; (d) `gmail-attachment.ts` loopback succeeds when tagged internally, while an external request spoofing that header is stripped and rejected.
  2. Enrich `GET /api/tenants/:slug/specialists?status=active` response with `claimedDomains: [{ domain, server, exclusivity, draftDeletes? }]`.
  3. Update `SpecialistRoster` (`roster.ts`) to store `{ at, warm, ids, claims }` and return `{ status: 'ok' | 'stale' | 'unavailable', ids, claims }`; enforce claims in `policy.ts`/`server.ts` behind `SPECIALIST_ENFORCEMENT_ENABLED` / `governedGateway.specialistEnforcement.enabled` (default `false`); strip any client-sent internal loopback header on external ingress before `gmail-attachment.ts` attaches its trusted marker.
- **VERIFY:**
  - `cd services/governed-gateway && npm test`
  - `cd services/control-api && npm test`
  - `make test-charts`
  - `make lint`

---

## 6. Verification and acceptance

- **Deterministic CI (every PR):** `make lint test` (covering `layering`, `doc_lint.py`, `test-charts`, `test-services`, `test-python`), plus package-local tests for each touched service (`services/mcp/gmail`, `services/control-api`, `services/sidecar`, `services/governed-gateway`, `plugins/specialist-router`, `plugins/policy-engine`).
- **Delegation eval (`SC06`):** Labelled/scheduled workflow `.github/workflows/delegation-eval.yml` executes 60+ sealed prompts × 3 runs on `plan` and `litellm/default` lanes; passes at ≥ 95% overall routing accuracy and **0%** false *"I don't have a tool for that"* refusals within ≤ \$5/run.
- **M365 feature testbed acceptance (`SC09`, `ADR-017`):** Recorded in `docs/status/sc09-m365-cohort-proof.md` with pre/post `tools.effective` counts on `main` and `engineering`, live turn-1 & post-`/compact` delegation, gateway 403 proof, Outlook 5-tool deny proof, retire restore proof, and paired Scenario 1 latency/token measurements.
- **Google Workspace canary acceptance (`SC10`):** Recorded in `docs/status/sc10-google-canary-proof.md` proving `gmail` read + `gcal` lookup + draft create/update + admin-approved `gmail_delete_draft` receipt + `gmail-attachment` loopback + zero `gdrive` leakage.

---

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| **Development (LLM spend, runner minutes, human hours)** | ~\$405 LLM + 3–4 engineer-days (`SC01` \$75, `SC02` \$90, `SC03` \$90, `SC04` \$75, `SC05` \$35, `SC06` \$60, `SC07` \$100, `SC08` \$50, `SC09`–`SC10` \$50; overlap amortized) | Matches `specialist-cohort-architecture-prd.md` Section 9 + `gmail-delete-draft-prd.md` Section 9. | 1.5x (~\$610 LLM, 6 engineer-days) |
| **Eval workflow (recurring)** | ~\$2–\$4 per scheduled/labelled run | 60 prompts × 3 runs on `plan`/`litellm/default` lane. | \$5/run |
| **Run cost (monthly)** | **\$0 new hub services**; ~0.2 GiB RSS per active specialist within existing 6 GiB `standard` pod | Reuses existing hub/spoke infrastructure and existing `gmail.compose` DWD token. | \$0 |
| **Cost avoided or removed** | Removes claimed-domain tool schemas (~500 tokens/schema per uncached turn) from `main` and pack personas; eliminates per-tenant pack/policy forks and manual Google DWD re-consent. | Measured via `SC09` pre/post `tools.effective` and paired Scenario 1 benchmark. | — |

---

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| **1. `plugins/specialist-router` enum does not hot-reload on pinned OpenClaw** | Medium / Low | Verified in `SC04` spike before coding; if restart is required, specialist install/retire already returns `usableAfter: 'restart'` when MCP clients change (`sidecar/src/specialists.js:676`). |
| **2. Header-less caller hits 403 when `specialistEnforcement` flips on** | Medium / Medium | Default off; `SC09` pre-enablement checklist audits pack personas (`mcpPersonaClients`), `mailCrmIngest`, and `gmail-attachment.ts` loopback before flipping per tenant. Instant rollback via `governedGateway.specialistEnforcement.enabled: false`. |
| **3. Control API outage during `governed-gateway` cold start causes 503** | Low / Medium | Intentional fail-closed posture (`#2063` D5) only on enforcement-enabled tenants; warm cache survives transient outages after startup; instant rollback via flag off. |
| **4. Accidental draft deletion on `gmail_delete_draft`** | Low / Medium | 4-layer fail-closed opt-in (`SC01`), pre-delete `GET /drafts/{id}` check, metadata receipt, disabled on autonomous turns (`SS53`); instant rollback via `mailDraftDeletes: false`. |
| **5. Multi-user personal-mailbox transcript bleed** | High if enabled prematurely / High | Hard gate `SC11`: multi-user personal-mailbox spokes stay blocked until `SS30`–`SS56` complete. |

Open questions for a human:
- **Canonical Mail & Calendar seat ID (`SC08`):** Confirm whether the `agent-packs` template uses a cloud-neutral default seat ID (`mail`) or provider-specific IDs (`outlook` / `gmail`) before `SC08` starts (`SC01`–`SC07` are unaffected).

---

## 9. Sources

- `brightwire-ai/axle:docs/prd/specialist-cohort-architecture-prd.md` (`#2063`) — Cohort Engine PRD v0.2.
- `brightwire-ai/axle:docs/adr/ADR-020-mail-calendar-specialist-seat.md` (`#2069`) — Mail and Calendar specialist seat ADR.
- `brightwire-ai/axle:docs/prd/gmail-delete-draft-prd.md` (`#2070`) — Opt-in `gmail_delete_draft` PRD v0.1.
- `brightwire-ai/axle:docs/plan/specialist-scaling-plan.md` — `SS30`, `SS33`, `SS50`–`SS56`, `SS70` coordination.
- `brightwire-ai/axle:docs/adr/ADR-017-tenant-a-is-the-feature-testbed.md` — Primary M365 feature testbed & GCP-delta soak policy.
- `brightwire-ai/axle:services/control-api/src/{specialists.js,specialist-templates.js}` — Registry, `DATA_ACCESS`, `ensureSiteSeat`, template drift.
- `brightwire-ai/axle:services/sidecar/src/{specialists.js,templates.js}` — Overlay projection, `SPECIALISTS.md`, `scanTemplates`.
- `brightwire-ai/axle:services/governed-gateway/src/{roster.ts,policy.ts,server.ts,gmail-attachment.ts}` — `SpecialistRoster`, `decidePersona`, attachment loopback.
- `brightwire-ai/axle:services/mcp/gmail/{tools.yaml,src/drafts.ts,src/tenant-policy.ts,src/test/draft-only.test.ts}` — Current `mcp-gmail` v0.3.1.
- `brightwire-ai/axle:services/mcp/outlook/tools.yaml` — Outlook 19-tool manifest.
- `brightwire-ai/axle:charts/axle-spoke/{values.yaml,templates/configmaps.yaml,templates/deployment-gateway.yaml}` — Boot order, 7 bootstrap files, `mailCrmIngest`.
- `brightwire-ai/axle:charts/axle-hub/{files/mcp/gmail/tools.yaml,values.schema.json,tests/test_mcp.sh}` — Hub manifest parity & policy schema.
- `brightwire-ai/axle:.github/workflows/sf-eval.yml` — Labelled/scheduled model-credential eval workflow pattern.

---

## Implementation status

- 2026-12-10 — `SC00` merged (`#2079`): implementation plan following `#2063`, `#2069`, and `#2070`.
- 2026-12-10 — `SC01` merged (`#2081`): `mcp-gmail` opt-in `gmail_delete_draft`, `mailDraftDeletes`, `allowedDraftRecipientDomains`, and hub manifest/schema parity.
- 2026-12-10 — `SC02` merged (`#2084`): table-driven `DATA_DOMAINS`, granular exclusivity (`none` / `exclusive-write` / `exclusive-all`), `ensureSiteSeat` `defaultDataAccess` fix, conflict checks, and Outlook 14-allow / 5-deny projection.
- 2026-12-11 — `SC03` merged (`#2098`): Sidecar non-owner exclusive tool stripping (`sidecar.stripExclusiveTools`), reversible `managedDenies`, and compact 12-seat `TOOLS.md` directory.
- 2026-12-11 — `SC07` merged (`#2101`): `governed-gateway` specialist ownership enforcement, cold-start fail-closed HTTP 503, warm-cache staleness telemetry, and verified `gmail-attachment.ts` internal loopback.
- 2026-12-11 — `SC05` merged (`#2108`): default-off `plugins/policy-engine` `before_tool_call` redirect hints naming owning specialist + `delegate_to_specialist`.
- 2026-12-11 — `SC04` merged (`#2107`): `openclaw@2026.10.35` reload spike (`docs/status/sc04-specialist-router-reload.md`), default-off `plugins/specialist-router` (`delegate_to_specialist`), gateway-image staging, and spoke chart opt-in.
- 2026-12-11 — `SC06` merged (`#2109`): sealed 64-prompt routing eval harness (`tools/delegation-eval/`) and split fork-safe PR check (`delegation-eval.yml`) + scheduled live eval workflow (`delegation-eval-live.yml`).
- Remaining cross-repo / live units: `SC08` (`your-org/packs-repo` Mail & Calendar templates + `validate-pack.py` 1.5K reservation), `SC09` (M365 feature testbed proof), `SC10` (Google Workspace canary soak), and `SC11` (multi-user personal-mailbox gate via `specialist-scaling-plan.md`).
- 2026-12-26 — `SC08` is no longer remaining: it shipped in base pack `0.4.107` on 2026-12-11 (changelog in `packs/spoke-base/pack.yaml`). The `outlook` and `gmail` templates are under `packs/spoke-base/skills/runtime-specialists/templates/`, in this repository. `SC09`, `SC10` and `SC11` were not re-checked for this entry.
