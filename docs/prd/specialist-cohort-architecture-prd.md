# Specialist Cohort Engine: product requirements

<!--
Template: docs/templates/prd-template.md.
v0.2 restructured after independent critic review on a pull request into three focused documents:
  1. This PRD: Specialist Cohort Engine (no ADR-009 / SS-D5 reversal required).
  2. Companion ADR proposal: docs/adr/ADR-020-mail-calendar-specialist-seat.md
     (proposed targeted reversal of ADR-009 Decision 8 / SS-D5 and narrowing of SS-R9).
  3. Companion feature PRD: docs/prd/gmail-delete-draft-prd.md (standalone opt-in draft delete).
Every factual claim about current state cites an audited file, PR, or ADR.
-->

| Field | Value |
|---|---|
| Status | draft v0.2 (revised after critic review on `brightwire-ai/axle#2063`; restructured to engine-only scope). v0.3 direction recorded by the owner decision on #2758 (2026-12-25); see the [ADR-009](../adr/ADR-009-gateway-agent-shape.md) amendment of that date |
| Author | Architecture research session, for Core Owner review |
| Critic | Independent reviewer (`brightwire-ai/axle#2063` critic pass, 2026-12-10) |
| Plan | `docs/plan/specialist-cohort-architecture-plan.md` (to be drafted after critic sign-off on v0.2) |
| Companion docs | `docs/adr/ADR-020-mail-calendar-specialist-seat.md` (Mail & Calendar seat decision); `docs/prd/gmail-delete-draft-prd.md` (standalone opt-in draft delete) |
| Date | 2026-12-10 |
| Cost estimate | dev: ~\$280–\$380 LLM + 2–3 engineer-days (engine + delegation + gateway enforcement) · run: \$0 new hub services (Section 9) |

---

## 1. Problem and goals

Enterprise spokes perform complex, multi-step work across many tools and domains. Axle's runtime-specialist subsystem (`docs/plan/runtime-specialists-plan.md`) already supports creating specialist seats in Postgres and projecting them into OpenClaw, **but four concrete engine defects currently prevent spokes from isolating tools cleanly onto specialists and making `main` a reliable delegator**:

1. **Entitlement over-grant on template creation:** `ensureSiteSeat` passes `dataAccess: ent.dataAccess` verbatim (`brightwire-ai/axle:services/control-api/src/specialists.js:1587`), granting *every* connected spoke source (including `books` and `bank`) onto unrelated seats such as `website`. `template.json` has no way to declare which domains a template actually wants or claims.
2. **Hardcoded `DATA_ACCESS` & no non-owner tool stripping:** `DATA_ACCESS` is frozen to five values with ad-hoc per-domain branches, and the sidecar never strips claimed domain tools from `main`, pack personas (such as `engineering`), or sibling seats. Worse, the sidecar *appends* specialist document clients onto `main.tools.allow` (`services/sidecar/src/specialists.js:514-537`), and `main` / pack personas still reach base MCP clients freely.
3. **Pull-based specialist discovery (`SPECIALISTS.md` is not auto-injected):** OpenClaw auto-injects seven workspace bootstrap files (`AGENTS.md`, `SOUL.md`, `IDENTITY.md`, `USER.md`, `TOOLS.md`, `HEARTBEAT.md`, `MEMORY.md` — `charts/axle-spoke/values.yaml:385-392`), **not** `SPECIALISTS.md`. *(Update 2026-12-30, OpenClaw `2026.10.35`: `TOOLS.md` and `HEARTBEAT.md` are retired from `WORKSPACE_BOOTSTRAP_FILENAMES`; the directory now lives in `AGENTS.md`, see `F6`/`D3`.)* Relying on `main` to call `read("SPECIALISTS.md")` fails on turn 1 and after compaction: once a domain's tools are stripped from `main`, `main` falsely tells users *"I don't have a tool for that."*
4. **No server-side base-client enforcement in `governed-gateway`:** `governed-gateway` enforces `tenants.<slug>.servers` tenant-wide and allows header-less v1 requests unconditionally (`services/governed-gateway/src/policy.ts:169`), giving operators no server-side block against base-client calls to an exclusively claimed domain.

This PRD fixes those four **provider-neutral cohort engine** gaps without reversing `ADR-009` Decision 8 (`SS-D5`) or `SS-R9`. Whether Mail & Calendar becomes an exclusive specialist seat is decided separately in `docs/adr/ADR-020-mail-calendar-specialist-seat.md`; opt-in `gmail_delete_draft` is specified separately in `docs/prd/gmail-delete-draft-prd.md`.

| Goal | Evidence of success |
|---|---|
| **G1 Accurate tool isolation (zero claimed-domain leakage)** | On any spoke with an active specialist claiming exclusive domain(s) (e.g., `bank`, `books`, or any domain enabled under `ADR-020`), **zero** tools in that domain's exclusive scope remain effective (`tools.effective`) on `main`, pack personas, or sibling runtime seats; `ensureSiteSeat` grants only the template's declared `defaultDataAccess ∩ ent.dataAccess`. |
| **G2 Reliable, compaction-proof delegation on `main`** | `main` sees every active specialist on **every turn** (turn 1 and post-`/compact`) via an auto-injected prompt directory (`F6`) and a typed enum-backed `delegate_to_specialist` tool (`F7`), verified by a 60+ prompt routing eval (`F9`) achieving ≥ 95% routing accuracy and **0%** false *"I don't have a tool for that"* refusals for claimed domains. |
| **G3 Base-client defense-in-depth at `governed-gateway`** | With `governedGateway.specialistEnforcement.enabled: true`, `governed-gateway` blocks (HTTP 403) base-client and header-less v1 calls to exclusively claimed servers/write tiers from non-owner personas, with an explicit fail-closed cold-start policy (recognizing that per-seat `<server>-<id>` client isolation inside the gateway pod still relies on OpenClaw tool policy until RS31 lands). |
| **G4 Reusable, finer-grained domain projection (zero pack forks)** | Table-driven `DATA_DOMAINS` supports both **exclusive-all** and **shared-read / exclusive-write** modes so cross-cutting read jobs (such as `mailCrmIngest`) do not deadlock against domain owners, and retiring a seat cleanly restores prior tool posture. |
| **G5 Clean coordination with `specialist-scaling-plan.md`** | Every shared surface (`laneContract`, 12-seat directory, delegation skill, request sessions) explicitly references and extends — rather than duplicates — cards `SS30`, `SS33`, `SS50`, and `SS70`. |
| **G6 Safe, reversible, default-off rollout** | All new enforcement flags default to `false`, existing test suites pass unchanged with defaults, and all core docs/code pass `make lint` (`layering` and `doc-lint`). |

---

## 2. Current state (verified)

Verified against `brightwire-ai/axle` `main` (and critic-verified against `your-org/packs-repo` `main`) on 2026-12-10.

| Area | Today | Source |
|---|---|---|
| **Runtime specialist registry & lifecycle** | Postgres `spoke_specialists` table, CRUD/approve/retire routes, Pulse `/specialists` & `/fleet/<slug>/specialists`, sidecar projection into `agents.local.json5`, `mcp.local.json5`, `agent-to-agent.local.json5`, `bindings.local.json5`, `specialist-crons.json`, and boot sync via native sidecar initContainer. Default `maxPersonas` is `8` (`lite` profile sets `4`), matching `SS-D6` (`main` plus ~8 seats). | `brightwire-ai/axle:services/control-api/src/specialists.js:390`, `brightwire-ai/axle:services/sidecar/src/specialists.js`, `brightwire-ai/axle:charts/axle-spoke/values.yaml:1053`, `brightwire-ai/axle:docs/prd/gateway-templates-prd.md:546` |
| **Supported `DATA_ACCESS` values** | Frozen to `['workspace', 'sharepoint', 'gdrive', 'books', 'bank']`. `books` (38 tools) and `bank` (8 tools) project per-seat loopback clients (`akaunting-<id>`, `mercury-<id>`) verified by manifest parity tests. | `brightwire-ai/axle:services/control-api/src/specialists.js:46`, `brightwire-ai/axle#1467` |
| **Template over-grant bug** | `ensureSiteSeat` passes `dataAccess: ent.dataAccess`, granting every connected spoke source (including `books` and `bank`) onto `website`. `template.json` lacks `defaultDataAccess`, `exclusiveDomains`, and `laneContract`. | `brightwire-ai/axle:services/control-api/src/specialists.js:1587`, `brightwire-ai/axle:services/sidecar/src/templates.js:26-35` |
| **`main` & pack-persona tool baseline (`tools.effective`)** | On `agent-packs` `main`, `spoke-base` `main` allows `mempalace/*` (~45 tools), `gdrive/*` (40), `planka/*`, `planka-main/*`, `rag/*`, `mail/*`, and web tools (over 100 effective tools before any spoke-added servers); pack personas such as `engineering` also allow base MCP clients (e.g., `gdrive/*`). `main` carries child-overlap tools in `defaults/agents.local.json5`. | Critic audit of `your-org/packs-repo` `main` (`#2063`), `brightwire-ai/axle:docs/prd/context-management-prd.md:55,120-131`, `brightwire-ai/axle:docs/status/2026-09-29-gateway-templates-p1.md:31-33` |
| **Sidecar `main` tool handling & boot overwrites** | Sidecar appends `sharepoint-<id>__*`/`gdrive-<id>__*` to `main.tools.allow` when non-empty, never strips base tools, and never writes `tools.deny` on `main` or pack personas. On boot, `compose-config` runs `pack.refreshPersonaFiles` (rewriting pack-owned files like `AGENTS.md`, `deployment-gateway.yaml:370-374`) and `pack.refreshPersonaPolicy` (overwriting pack `tools`/`subagents`, lines `525-636`) before the native sidecar initContainer runs `reconcileSpecialists()`. | `brightwire-ai/axle:services/sidecar/src/specialists.js:505-539`, `brightwire-ai/axle:charts/axle-spoke/templates/deployment-gateway.yaml:370-374,525-636,886,1187-1201` |
| **Bootstrap files vs. `SPECIALISTS.md`** | OpenClaw auto-injects **seven** workspace bootstrap files into the system prompt: `AGENTS.md`, `SOUL.md`, `IDENTITY.md`, `USER.md`, `TOOLS.md`, `HEARTBEAT.md`, and `MEMORY.md` (`charts/axle-spoke/values.yaml:385-392`). *(Update 2026-12-30, OpenClaw `2026.10.35`: `TOOLS.md` and `HEARTBEAT.md` are retired from `WORKSPACE_BOOTSTRAP_FILENAMES`; the directory now lives in `AGENTS.md`, see `F6`/`D3`.)* `SPECIALISTS.md` is **not** auto-injected; sidecar writes multi-line blocks to `workspace/main/SPECIALISTS.md` and hard-slices at `SPECIALISTS_MD_MAX = 1500` chars. `validate-pack.py` caps `main`'s pack bootstrap at 8K chars (`gateway-templates-prd.md` F6). | `brightwire-ai/axle:charts/axle-spoke/values.yaml:385-392`, `brightwire-ai/axle:services/sidecar/src/specialists.js:22,278-306,645-659`, `brightwire-ai/axle:docs/prd/gateway-templates-prd.md:47,131` |
| **`governed-gateway` persona & roster handling** | `decidePersona` validates `X-Axle-Persona` against `tenants.<slug>.personas ∪ runtimePersonas` (30s TTL poll), but absent `X-Axle-Persona` passes unconditionally (`v1` path). `X-Axle-Persona` is set by `mcp.local.json5` loopback client headers (`sidecar/src/specialists.js:472`) and forwarded by `mcpjwt.js:189` (RS31 cryptographic binding remains open). On a failed poll, `SpecialistRoster` retains the last good list — which is empty on a cold start. | `brightwire-ai/axle:services/governed-gateway/src/policy.ts:30-115,152-188`, `brightwire-ai/axle:services/governed-gateway/src/roster.ts:21-91`, `brightwire-ai/axle:services/sidecar/src/mcpjwt.js:189-214` |
| **Cross-cutting platform crons (`mailCrmIngest`)** | `charts/axle-spoke/templates/configmaps.yaml:605-617` grants `mailCrmIngest` (default `agent: main`) **both** mail read tools (`gmail__*` or `outlook__*`) and CRM read/write tools (`crm__crm_list_objects`…`crm__crm_create_note` in `apply` mode). Coarse per-server exclusivity would break this job when `sales` owns `crm` or a mail seat owns mail. | `brightwire-ai/axle:charts/axle-spoke/templates/configmaps.yaml:605-617` |
| **Specialist Scaling plan overlap** | Only Phase 1 `SS10` is shipped. Cards `SS30` (request sessions spike), `SS33` (one delegation skill), `SS50`–`SS56` (identity rules + per-person ACLs), and `SS70` (`laneContract` + 12-seat `SPECIALISTS.md` + department-pack templates) are planned in `docs/plan/specialist-scaling-plan.md`. | `brightwire-ai/axle:docs/plan/specialist-scaling-plan.md:181-198`, `brightwire-ai/axle:services/control-api/src/directives.js:1249-1260` |

---

## 3. P0 preliminary research

### 3.1 Questions this PRD depends on

| # | Question | Answer (with source) | Status |
|---|---|---|---|
| **Q1** | Why did `website` receive Mercury `bank` tools, and how do we fix it generally? | `ensureSiteSeat` passed `dataAccess: ent.dataAccess` (`services/control-api/src/specialists.js:1587`). Fix: `template.json` declares `defaultDataAccess` and `exclusiveDomains`, and auto-provisioning computes `template.defaultDataAccess ∩ ent.dataAccess`. | answered |
| **Q2** | Why does `main` fail to delegate reliably once tools are stripped? | OpenClaw auto-injects 7 bootstrap files (`AGENTS.md`, `SOUL.md`, `IDENTITY.md`, `USER.md`, `TOOLS.md`, `HEARTBEAT.md`, `MEMORY.md` — `values.yaml:385-392`), NOT `SPECIALISTS.md`. *(Update 2026-12-30, OpenClaw `2026.10.35`: `TOOLS.md` and `HEARTBEAT.md` are retired from `WORKSPACE_BOOTSTRAP_FILENAMES`; the directory now lives in `AGENTS.md`, see `F6`/`D3`.)* Writing the directory into an auto-injected file (`TOOLS.md`, now `AGENTS.md`) or prompt hook + exposing an enum-backed `delegate_to_specialist` tool makes specialist awareness compaction-proof. | answered |
| **Q3** | Does injecting the directory into `AGENTS.md` collide with `pack.refreshPersonaFiles` and `validate-pack.py`? | Yes (`deployment-gateway.yaml:370-374`). Using sidecar-owned `workspace/main/TOOLS.md` on Axle's pinned OpenClaw build (and a `before_prompt_build` plugin hook on newer OpenClaw builds where `TOOLS.md` is retired) avoids pack-file clobbering completely, while reserving 1,500 chars inside `main`'s 8K bootstrap budget. | answered |
| **Q4** | What happens to pack personas (like `engineering`) if we only strip `main`? | Pack personas still share base MCP clients (e.g., `engineering` allows `gdrive/*`). Stripping MUST apply to **every non-owner persona** (both `main`, pack personas, and sibling runtime seats), and `main.tools.deny` must block both base (`<server>__*`) and per-seat (`<server>-<id>__*`) patterns when `allow` is absent or `["*"]`. | answered |
| **Q5** | Why did coarse per-server exclusivity break `mailCrmIngest`? | `mailCrmIngest` needs mail reads + CRM reads/writes (`configmaps.yaml:608-611`). Making `DATA_DOMAINS` exclusivity mode-aware (`exclusive-all` vs. `exclusive-write` with shared read) prevents deadlocking read-only ingest jobs against write-owning specialists. | answered |
| **Q6** | What does `governed-gateway` enforcement actually stop before RS31 lands, and how should cold-start failures behave? | Before RS31, `governed-gateway` stops **base-client and header-less v1** calls from non-owners (while OpenClaw `tools.deny` stops `main` from calling the owner's `<server>-<id>` client). On cold start when Control API is unreachable, `governed-gateway` MUST **fail closed (503)** for enforcement-enabled tenants rather than failing open for base clients. | answered |
| **Q7** | How does this PRD avoid duplicating `specialist-scaling-plan.md`? | Explicitly coordinates ownership: `F2`/`F6` implement and amend `SS70`'s `laneContract` and compact directory; `F7` extends `SS33`'s delegation surface and targets `SS30` request sessions once available; `SS50`–`SS56` retain ownership of cross-server identity rules (`actorFormat` and per-person ACLs). | answered |

### 3.2 What was read

- `brightwire-ai/axle:services/control-api/src/{specialists.js,specialist-templates.js,directives.js}` — `DATA_ACCESS`, `maxPersonas`, `ensureSiteSeat`, template validation.
- `brightwire-ai/axle:services/sidecar/src/{specialists.js,templates.js,overlay.js,mcpjwt.js}` — Overlay projection, `main.tools.allow`, `SPECIALISTS.md`, persona header forwarding.
- `brightwire-ai/axle:services/governed-gateway/src/{policy.ts,roster.ts,passthrough.ts,server.ts}` — `decidePersona`, `SpecialistRoster` TTL/failure behavior, `personaOverrides`.
- `brightwire-ai/axle:charts/axle-spoke/{values.yaml,templates/configmaps.yaml,templates/deployment-gateway.yaml}` — Bootstrap files (`:385-392`), `refreshPersonaFiles` (`:370-374`), `refreshPersonaPolicy` (`:525-636`), `mailCrmIngest` (`:605-617`), native sidecar boot sync.
- `brightwire-ai/axle:docs/plan/{runtime-specialists-plan.md,specialist-scaling-plan.md}` & `docs/prd/{gateway-templates-prd.md,context-management-prd.md,website-module-and-website-specialist-prd.md,accounting-specialist-prd.md,sales-specialist-prd.md}` — Existing contracts, `SS-D6`, `SS30`/`SS33`/`SS50`/`SS70`, 8K `main` bootstrap cap.
- `brightwire-ai/axle#2063` critic review (audited against `your-org/packs-repo` `main`) — `spoke-base` `main` effective tool baseline (`mempalace/*` 45, `gdrive/*` 40, etc.), `pack.refreshPersonaFiles`, and `TOOLS.md` bootstrap behavior.

### 3.3 Exit

**`ready_for_critic_recheck`** — All blocking engine findings from the `#2063` v0.1 critic review are incorporated, ADR-009 reversal and `gmail_delete_draft` are cleanly split into companion docs, and `specialist-scaling-plan.md` ownership boundaries are explicit. Ready for critic re-review before drafting `docs/plan/specialist-cohort-architecture-plan.md`.

---

## 4. Users and scenarios

### Scenario 1: Clean entitlement isolation when auto-provisioning or installing templates
An operator enables the Website module on a spoke that also has Books (`akaunting`) and Bank (`mercury`) connected.
- `ensureSiteSeat` reads `website/template.json` (`defaultDataAccess: ["workspace", "sharepoint", "gdrive"]`) and intersects with spoke entitlement.
- The `website` seat receives only `workspace` + connected document sources — **never** `books` or `bank`.

### Scenario 2: Exclusive tool stripping across `main`, pack personas, and sibling seats
A spoke installs a specialist claiming an exclusive domain (e.g., `bank` with `exclusivity: "exclusive-all"`, or `books` with `exclusivity: "exclusive-write"`).
- Sidecar creates the owner's per-seat loopback client (`<server>-<id>`), removes the exclusive tool patterns from `tools.allow` and adds them — plus the owner's `<server>-<id>__*` pattern — to sidecar-managed `tools.deny` on **`main` AND every pack persona AND every non-owner runtime seat**.
- On an `exclusive-write` claim, an entitled non-owner (a pack persona or runtime seat with a read grant) keeps that claim's write tools on its tool list only when `policy.specialistRedirects` is explicitly enabled, so `before_tool_call` can redirect to the owning seat. With redirects off (default), those write tools stay denied (fail-closed). Delete tools, denied tools, the owner client, personas without a read grant, exclusive-all claims, and `main` always stay stripped. The governed-gateway HTTP 403 remains the execution backstop.
- On pod reboot with both `pack.refreshPersonaFiles` and `pack.refreshPersonaPolicy` enabled, the native sidecar initContainer re-applies stripping and the prompt directory before OpenClaw starts.
- Retiring the seat cleanly removes the sidecar-managed denies and restores the pack baseline.

### Scenario 3: Compaction-proof delegation from `main`
A user asks `main` for work owned by an installed specialist (immediately on turn 1, or in a long thread right after `/compact`).
- `main` sees the compact Specialist Directory in its auto-injected `TOOLS.md` (and sees the active specialist IDs directly in the `delegate_to_specialist` tool enum).
- `main` delegates immediately with a structured handoff packet (`objective`, `context`, `expected_output`) and never replies *"I don't have a tool for that."*
- If a model still attempts a denied claimed tool, `policy-engine`'s `before_tool_call` hook returns a structured redirect naming the owning specialist.

### Scenario 4: Cross-cutting read job coexisting with write-owning specialists
A spoke runs `mailCrmIngest` (reading mail and writing/reporting CRM updates) while `sales` owns `crm` writes or a future mail seat owns mail drafts (`ADR-020`).
- Because `DATA_DOMAINS` supports **shared-read / exclusive-write** (`exclusivity: "exclusive-write"`) in addition to `exclusive-all`, read-only grants on declared platform crons do not deadlock against write-owning specialists unless a domain explicitly demands `exclusive-all`.

---

## 5. Requirements

### 5.1 Functional requirements — Cohort Engine (no ADR reversal)

| # | Requirement | Priority | Acceptance |
|---|---|---|---|
| **F1** | **Table-driven `DATA_DOMAINS` with granular exclusivity:** Replace ad-hoc `DATA_ACCESS` conditionals in Control API and Sidecar with a shared declarative `DATA_DOMAINS` table covering existing domains (`workspace`, `sharepoint`, `gdrive`, `books`, `bank`) plus extensible descriptors (`crm`, and `gmail`/`gcal`/`outlook` ready for `ADR-020`). Each domain declares: hub `server`, entitlement check, explicit manifest-parity `readTools` / `writeTools` / `deleteTools` lists, `exclusivity` (`"none"` \| `"exclusive-write"` \| `"exclusive-all"`), `stripPatterns` (split by `read` vs. `write`/`all`), and `allowSpawnOverlapOnMain` (default `false` for non-document domains). | must | Control API and Sidecar `toolsFor` outputs are byte-identical; manifest parity tests assert every domain's frozen tool lists equal `services/mcp/<server>/tools.yaml` with zero drift. |
| **F2** | **Template-declared `defaultDataAccess`, `exclusiveDomains`, and `laneContract` (extends `SS70`):** Extend `template.json` validation (`services/sidecar/src/templates.js`, `services/control-api/src/specialist-templates.js`) with `defaultDataAccess`, optional `exclusiveDomains`, and required `laneContract` (`owns`, `doesNotOwn`, `handoffRule`, `toolPosture`). Fix `ensureSiteSeat` (`services/control-api/src/specialists.js:1587`) to grant `template.defaultDataAccess ∩ ent.dataAccess`, never raw `ent.dataAccess`. | must | Auto-provisioning `website` on a spoke with `books` + `bank` grants only `workspace` + connected docs (zero `books`/`bank`). Pack/sidecar validator refuses templates missing `laneContract` once schema v2 is enabled (coordinated with `SS70`). |
| **F3** | **Registry ownership conflict checks:** When an active specialist holds an exclusive claim (`exclusive-all` or `exclusive-write`) on a domain, Control API refuses (HTTP 409) creating/updating a second active specialist claiming the same exclusive scope unless the first is retired or releases it. Under `exclusive-write`, non-owner seats and declared crons may still hold `readTools` if entitled; under `exclusive-all`, no non-owner seat may hold read or write tools for that domain. | must | Unit tests prove: (a) duplicate `exclusive-all` or `exclusive-write` claim returns 409; (b) `exclusive-write` admits read-only non-owner grants while rejecting write `extraTools`; (c) retiring the owner releases the claim cleanly. |
| **F4** | **Automatic tool stripping across EVERY non-owner persona (boot-safe & reversible):** Behind default-off `sidecar.stripExclusiveToolsFromMain: false` (naming: `sidecar.stripExclusiveTools: false` to reflect all non-owner personas), Sidecar reconciliation strips every claimed exclusive domain's patterns — **plus the owner's per-seat client `<server>-<id>__*` and `<server>-<id>/*`** — from `tools.allow` and adds them to sidecar-managed `tools.deny` on **`main`, every pack persona (e.g., `engineering`, `reviewer`), and every non-owner runtime seat**. On an `exclusive-write` claim, an entitled non-owner keeps the claim's write tools on its tool list only when `policy.specialistRedirects` is explicitly enabled so F8 can redirect; with redirects off (default), those write tools stay denied (fail-closed). Delete tools, denied tools, the owner client, exclusive-all claims, personas without a read grant, and `main` always stay stripped. Optional flag `sidecar.dropClaimedBaseClients: false` removes the base MCP client from `mcp.local.json5` when a domain is `exclusive-all` and has no non-owner consumers. Must run during native-sidecar boot sync *after* `compose-config` (`refreshPersonaFiles` + `refreshPersonaPolicy`). | must | Sidecar + spoke chart tests prove: (a) `main` with explicit `tools.allow`, `main` with `tools.allow: ["*"]`, `main` with omitted `tools.allow`, and pack persona `engineering` are all denied both base `<server>__*` and owner `<server>-<id>__*` where the claim is exclusive-all or the persona has no read grant; an entitled non-owner keeps claimed write tools visible only when `policy.specialistRedirects` is enabled, keeps them denied (fail-closed) when redirects are off, and always denies delete tools, denied tools, and the owner client; (b) rebooting with `pack.refreshPersonaPolicy: true` preserves stripping; (c) retiring the owner removes only sidecar-managed denies and restores pack defaults; (d) non-owner `extraTools` cannot bypass an exclusive claim. |

### 5.2 Functional requirements — `main` Delegation & Prompt Awareness

| # | Requirement | Priority | Acceptance |
|---|---|---|---|
| **F6** | **Auto-injected, compaction-proof Specialist Directory (extends `SS70`):** Render the compact Specialist Directory into **sidecar-owned `workspace/main/TOOLS.md`** (one of OpenClaw's 7 auto-injected bootstrap files, avoiding clobbering by `pack.refreshPersonaFiles` on `AGENTS.md`; on future OpenClaw builds that retire `TOOLS.md`, migrate to a `before_prompt_build` plugin hook). Keep `workspace/main/SPECIALISTS.md` as a compatibility mirror. Format: single compact 3-column table (`Seat \| Owns \| Do not send`) + 1-line anti-refusal rule, **strict per-row cap (≤ 95 chars/row)** so up to 12 seats fit inside **≤ 1,500 chars** with zero silent hard-slicing. Reserve 1,500 chars inside `validate-pack.py`'s 8K `main` bootstrap budget (so pack `AGENTS.md` + `SOUL.md` + `IDENTITY.md` stay ≤ 6,500 chars). Detailed per-seat playbooks live in `workspace/main/specialists/<id>.md` (read on demand). **Update (2026-12-30, OpenClaw `2026.10.35`):** `TOOLS.md` is retired from `WORKSPACE_BOOTSTRAP_FILENAMES` and merged into `AGENTS.md` by `doctor --fix`, so the sidecar now maintains the directory inside a marker-delimited `## Specialists` block in `AGENTS.md` / `main/AGENTS.md` (preserved across `compose-config`'s `refreshPersonaFiles` refresh and reloaded per turn). | must | Boot-order test proves `pack.refreshPersonaFiles: ["AGENTS.md"]` preserves the managed directory block and sidecar boot sync refreshes it before OpenClaw starts; legacy `doctor --fix` empty-roster blocks and stale sidecar `TOOLS.md` files are removed; 12 seats render ≤ 1,500 chars with zero truncation; `validate-pack.py` accounts for the 1,500-char runtime reservation. |
| **F7** | **Typed `delegate_to_specialist` OpenClaw plugin tool (extends `SS33` / targets `SS30`):** Ship a default-off Axle OpenClaw plugin exposing `delegate_to_specialist({ specialist, objective, context, expected_output, follow_up_key? })` whose `specialist` `enum` is dynamically populated from `specialists.local.json5` (reusing the same concise routing descriptions as `F6` — one single source of routing text, no drift). Underneath, wraps durable peer handoff (`sessions_send` with `timeoutSeconds: 0` today; Phase 3 `SS30` request sessions `agent:<seat>:req:<id>` when enabled). Document whether enum refresh requires gateway reload or restart on Axle's pinned OpenClaw build during Phase 2 spike. | must | Plugin tests prove: enum matches active seats in `specialists.local.json5`; invalid seat IDs fail validation before dispatch; structured handoff packet matches `SS33` format; `main` sees active specialists directly in its tool list. |
| **F8** | **Self-correcting redirect hints in `policy-engine`:** When `plugins/policy-engine` `before_tool_call` intercepts a call to a tool claimed exclusively by another active specialist, return a structured redirect message naming the owning `agentId` and `delegate_to_specialist(specialist="<id>", ...)`. Sidecar leaves claimed write tools on an entitled non-owner's tool list only while this hook is explicitly enabled; with the hook off (default), those write tools stay denied (fail-closed). The governed-gateway HTTP 403 remains the execution backstop. | should | `plugins/policy-engine` unit test verifies calling a claimed write tool from an entitled non-owner returns `block: true` and a redirect naming the owning seat, and that an exclusive-write read and the owning seat's own call are left alone. |
| **F9** | **Delegation routing eval suite (scheduled / labelled workflow):** Build a sealed routing eval suite of **≥ 60 prompts** (covering direct `main` answers, single-specialist delegations, negative/non-owner edge cases, and multi-specialist parallel fan-outs from `main`). Define explicit non-deterministic pass criteria: run against the spoke's `plan` lane (and `litellm/default` baseline), **3 runs per prompt**, pass rule **≥ 95% routing accuracy across all 180 runs AND 0% false *"I don't have a tool for that"* refusals** on claimed domains. Runs in a labelled/scheduled GitHub Actions workflow with model credentials (modeled on `.github/workflows/sf-eval.yml`), never blocking fork CI. | must | Eval workflow runs end-to-end with recorded pass/fail counts and bounded per-run LLM cost (≤ \$5/run); report artifacts record per-category accuracy. |

### 5.3 Functional requirements — Governed Gateway Base-Client Enforcement

| # | Requirement | Priority | Acceptance |
|---|---|---|---|
| **F10** | **Server-side base-client ownership enforcement in `governed-gateway`:** Enrich `GET /api/tenants/:slug/specialists?status=active` (already polled every 30s by `SpecialistRoster`) with each active seat's `claimedDomains` (domain, server, `exclusivity`, approved capability flags). Behind default-off `governedGateway.specialistEnforcement.enabled: false`, `governed-gateway` returns HTTP 403 (`persona_server_denied`) when a non-owner persona — or a header-less v1 caller — invokes tools in a claimed exclusive scope on that server. **Cold-start failure mode:** when `specialistEnforcement.enabled: true` and Control API is unreachable on cold start (no cached roster), `governed-gateway` MUST **fail closed (HTTP 503 `roster_unavailable`)** for that tenant rather than failing open for base callers; once warm, retain last-good claims with a staleness alert metric. **Header-less caller inventory:** before enabling on any tenant, operators migrate or explicitly allowlist every header-less caller that would otherwise receive 403: (1) pack personas on spokes with `mcpPersonaClients.enabled: false`, (2) platform crons using base clients (e.g., `mailCrmIngest` on `main`), and (3) internal loopback hops (`gmail-attachment.ts`, explicitly tagged with an internal-loopback marker). | must | `services/governed-gateway` tests prove: (a) non-owner persona and header-less v1 calls to an exclusively claimed server receive 403; (b) `exclusive-write` permits read tools on non-owners while denying write/delete tools; (c) cold-start Control API outage returns 503 (never fails open); (d) warm cache outage retains last-good enforcement and increments staleness metric; (e) tagged internal loopback passes when authorized. |

### 5.4 Coordination with `specialist-scaling-plan.md`

To ensure two plans never own the same units:
- **`SS70` (`laneContract` + 12-seat directory):** `F2` and `F6` implement the `laneContract` validation and compact 12-seat prompt directory in `TOOLS.md` / `SPECIALISTS.md`; `SS70` retains department-pack template composition and per-cron model lane wiring.
- **`SS30` / `SS33` (request sessions + single delegation skill):** `F7` (`delegate_to_specialist`) wraps the single delegation contract of `SS33` and switches transparently to `SS30`'s request session target once `SS30`–`SS31` land.
- **`SS50`–`SS56` (identity rules + per-person ACLs):** This engine PRD intentionally does **not** pre-empt `SS50`'s open identity-stamp design (`actorFormat`, group claims, mailbox mapping). Per-person mailbox ACLs stay owned by `SS50`–`SS56` and are referenced as a multi-user rollout gate in `ADR-020`.

### 5.5 Non-functional requirements

| # | Requirement | Priority | Acceptance |
|---|---|---|---|
| **N1** | **Layering law:** Zero tenant slugs, tenant hostnames, or customer project IDs in core code, schemas, templates, or docs. | must | `make lint` (`lint-layering` and `doc_lint.py`) passes with zero findings. |
| **N2** | **Default-off safety:** Every new switch (`sidecar.stripExclusiveTools`, `sidecar.dropClaimedBaseClients`, `governedGateway.specialistEnforcement.enabled`, `delegate_to_specialist` plugin) defaults to `false`. | must | Existing Control API, Sidecar, Governed Gateway, and Helm chart test suites pass unchanged with defaults. |
| **N3** | **TCB merge discipline:** `services/governed-gateway/**` and chart security templates stay in isolated Red PRs requiring Core Owner approval (`.github/CODEOWNERS`, `.github/tier-rules.yml`). Docs-only PRs remain `tier:green` (while any `ADR-009` reversal in `ADR-020` requires Core Owner approval). | must | PRs cleanly separate Green docs, Yellow engine changes, and Red gateway TCB changes. |
| **N4** | **Honest baseline & measurable tool reduction:** Before enabling `stripExclusiveTools` on a spoke, record `main`'s pre-change `tools.effective` count (from spoke diagnostics / `agents.local.json5`) and verify post-change `tools.effective` drops by the exact count of stripped tools (without claiming reductions from out-of-scope servers like `mempalace` or `gdrive`). | must | Pre/post `tools.effective` counts recorded on canary acceptance. |
| **N5** | **Audit completeness:** Every exclusive claim conflict, `persona_server_denied` 403, and cold-start 503 emits structured audit telemetry without leaking credentials or message bodies. | must | Control API and Governed Gateway tests assert audit payloads. |
| **N6** | **Roster size stays aligned with `SS-D6`:** Target roster stays `main` plus ~8 seats (`maxPersonas` default `8`, `lite` `4`) within the existing 6 GiB `standard` pod profile. Raising `maxPersonas` is out of scope for this PRD (see `specialist-scaling-plan.md` Phase 8 `SS80`–`SS81`). | must | No default `maxPersonas` or profile memory increase in this PRD. |

### 5.6 Out of scope

| # | Exclusion | Where it lives |
|---|---|---|
| **X1** | out of scope: Reversing `ADR-009` Decision 8 (`SS-D5`) or narrowing `SS-R9` for Mail & Calendar seats. | `docs/adr/ADR-020-mail-calendar-specialist-seat.md` |
| **X2** | out of scope: Adding `gmail_delete_draft` or changing `mcp-gmail` draft/delete policies. | `docs/prd/gmail-delete-draft-prd.md` |
| **X3** | out of scope: Trimming `mempalace/*` (45 tools) or splitting `gdrive/*` (40 tools) off `main`. | `docs/prd/context-management-prd.md` and future domain templates |
| **X4** | out of scope: Cross-server identity stamp format (`actorFormat`) and per-person ACLs (`mcp-gmail`, `mcp-outlook`, `mcp-gdrive`, `mcp-crm`, `mcp-akaunting`). | `docs/plan/specialist-scaling-plan.md` Phase 5 (`SS50`–`SS56`) |
| **X5** | out of scope: Per-request sessions (`SS30`–`SS35`), `session.dmScope` (`SS40`–`SS43`), and larger pod profiles (`SS80`–`SS81`). | `docs/plan/specialist-scaling-plan.md` |
| **X6** | out of scope: Multi-hop (2-hop) `actorPassthrough`, department-lead sub-directories, and dynamic `X-Axle-Persona` header injection for >15 seats. | Informative future trajectory in Appendix A (not part of Phases 1–3 acceptance) |

---

## 6. Decisions and alternatives

| # | Decision | Chosen | Alternatives rejected and why |
|---|---|---|---|
| **D1** | **Exclusivity granularity** | Support three modes per `DATA_DOMAINS` entry: `"none"`, `"exclusive-write"` (shared reads permitted for entitled non-owners/crons), and `"exclusive-all"`. | **Per-server all-or-nothing exclusivity:** Breaks cross-cutting read jobs like `mailCrmIngest` (which needs mail read + CRM read/write) whenever `sales` owns `crm` or a mail seat owns mail. |
| **D2** | **Who gets stripped when a domain is claimed** | Strip **every non-owner persona** (`main`, pack personas such as `engineering`, and sibling runtime seats), denying both base `<server>__*` and owner `<server>-<id>__*` patterns; optional `dropClaimedBaseClients` removes the base client altogether for `exclusive-all` domains. | **Strip `main` only:** Leaves pack personas holding base MCP clients (`engineering` → `gdrive/*`), defeating isolation. |
| **D3** | **Prompt home for the auto-injected Specialist Directory** | Sidecar-owned **`workspace/main/TOOLS.md`** (one of OpenClaw's 7 auto-injected bootstrap files, untouched by `pack.refreshPersonaFiles` on `AGENTS.md`), migrating to a `before_prompt_build` plugin hook on newer OpenClaw builds that retire `TOOLS.md`. Single routing text source shared with `delegate_to_specialist` enum; 1,500 chars reserved inside `validate-pack.py`'s 8K `main` budget. **Superseded (2026-12-30, OpenClaw `2026.10.35`):** OpenClaw retired `TOOLS.md` from `WORKSPACE_BOOTSTRAP_FILENAMES` and merges it into `AGENTS.md` via `doctor --fix`; the sidecar now maintains a marker-delimited `## Specialists` block in `AGENTS.md` / `main/AGENTS.md` (preserved by `compose-config` across `pack.refreshPersonaFiles` refreshes and reloaded per turn). | **Keep pull-based `SPECIALISTS.md`:** Not auto-injected; lost on turn 1 and after compaction. **Inject into pack-owned `AGENTS.md`:** Wiped on boot by `pack.refreshPersonaFiles` (`deployment-gateway.yaml:370-374`). |
| **D4** | **Honest security boundary for `governed-gateway` (`G3` / `F10`)** | State plainly: until RS31 (cryptographic caller-to-persona binding) lands, `governed-gateway` enforcement blocks **base-client and header-less v1 calls** from non-owners, while OpenClaw `tools.deny` + `overlay.js` prevents `main` from invoking the owner's `<server>-<id>` client. | **Claim `governed-gateway` alone prevents `<server>-<id>` spoofing:** False today because `X-Axle-Persona` comes from `mcp.local.json5` (`sidecar/src/specialists.js:472`, `mcpjwt.js:189`). |
| **D5** | **`SpecialistRoster` cold-start failure mode** | **Fail closed (HTTP 503 `roster_unavailable`)** on cold start when Control API is unreachable for tenants with `specialistEnforcement.enabled: true`; once warm, retain last-good claims with a staleness alert metric. | **Fail open on cold start (empty roster):** Lets base callers bypass exclusivity during a Control API outage while simultaneously refusing the legitimate owner persona. |
| **D6** | **Delegation interface & eval rigor** | Require both `F6` (prompt directory) and `F7` (`delegate_to_specialist` enum tool) + `F9` (≥ 60-prompt, 3-run eval in a labelled/scheduled workflow like `sf-eval.yml`) as `must` so `G2`'s evidence is fully backed. | **Keep `F7`/`F9` as `should` or 20-prompt "deterministic" eval:** 1 miss out of 20 is 5%; LLM routing is non-deterministic and needs a multi-run sealed suite with a defined workflow and budget. |

---

## 7. Risks and guardrails

| Risk | Impact | Mitigation / Guardrail |
|---|---|---|
| **1. `pack.refreshPersonaFiles` or `refreshPersonaPolicy` clobbering on boot** | Stripped `tools.deny` or prompt directory disappears after pod restart. | Directory lives in sidecar-owned `TOOLS.md` (not `AGENTS.md`), and native sidecar boot sync runs `reconcileSpecialists()` *after* `compose-config` and *before* `gateway` starts (`deployment-gateway.yaml:886,1187-1201`); verified by explicit boot-order tests. (Updated 2026-12-30 for OpenClaw `2026.10.35`: the directory now lives in a marker-delimited `## Specialists` block in `AGENTS.md`, preserved by `compose-config` across `refreshPersonaFiles` and reconciled by the sidecar before the gateway starts.) |
| **2. Header-less callers unexpectedly receiving 403 when `specialistEnforcement` flips on** | Pack personas (without `mcpPersonaClients`), `mailCrmIngest` on `main`, or `gmail-attachment.ts` loopback break. | `specialistEnforcement` is default off; F10 requires migrating or tagging every header-less caller (pre-enablement checklist) before turning the flag on per tenant. |
| **3. Control API outage during `governed-gateway` cold start** | Tenants with `specialistEnforcement.enabled: true` get 503 on claimed servers until Control API responds. | Intentional fail-closed posture (D5) paired with Control API HA and warm-cache retention after first successful poll; disabling the flag restores v1 behavior immediately. |
| **4. RS31 caller-to-persona binding gap** | A compromised gateway process could theoretically present another persona's `X-Axle-Persona` header. | OpenClaw `tools.deny` + `overlay.js` blocks `main` from reaching `<server>-<id>` or editing `mcp.local.json5`; RS31 remains tracked separately. |
| **5. Rollback** | Any regression disrupts specialist delegation or tool availability. | Set `sidecar.stripExclusiveTools: false` and `governedGateway.specialistEnforcement.enabled: false` (or retire the claiming specialist) to restore prior behavior on the next reconcile/restart with zero data loss. |

---

## 8. Rollout and verification

Follows `ADR-017` (M365 feature testbed first for shared platform changes; GCP canary only for GCP-specific deltas) and `MAINTAINER.md` merge classes.

| Phase | Scope & Repos | Merge Class | Verification & Gate |
|---|---|---|---|
| **Phase 0 — PRD Sign-Off & Plan** | Finalize this PRD (`v0.2` critic pass) and draft `docs/plan/specialist-cohort-architecture-plan.md` (strictly aligned with `SS30`/`SS33`/`SS50`/`SS70`). | Green (`docs/**`) | Critic verdict `approve`; `make lint` green. |
| **Phase 1 — Cohort Engine (`control-api`, `sidecar`, `charts/axle-spoke`)** | `DATA_DOMAINS` table with `none` / `exclusive-write` / `exclusive-all`; fix `ensureSiteSeat` via `defaultDataAccess`; `sidecar.stripExclusiveTools` across `main`, pack personas, and sibling seats; `TOOLS.md` 12-seat directory (≤ 1,500 chars) + `validate-pack.py` 1,500-char budget reservation. | Yellow (non-TCB) | Unit tests for manifest parity, `ensureSiteSeat` non-leakage, `main.tools.allow` omitted/`["*"]`/explicit + pack persona stripping, `refreshPersonaFiles` + `refreshPersonaPolicy` boot order, and retire restore; `make lint test` green. |
| **Phase 2 — Delegation Tool & Eval Harness (`plugins/`, `.github/workflows/`)** | `delegate_to_specialist` dynamic enum plugin (`F7`, including reload-vs-restart verification on pinned OpenClaw), `policy-engine` redirect hints (`F8`), and 60+ prompt labelled/scheduled routing eval workflow (`F9`). | Yellow (plugins) + **Red (`.github/workflows/`)** | Plugin tests + 180-run eval pass (≥ 95% routing accuracy, 0% false *"no tool"* refusals). |
| **Phase 3 — Governed Gateway Base-Client Enforcement (`services/governed-gateway/`, `charts/axle-hub`)** | Enriched `SpecialistRoster` payload + default-off `governedGateway.specialistEnforcement.enabled` with fail-closed cold-start 503, warm-cache staleness metric, and internal loopback tagging. | **Red (TCB)** | Gateway unit tests (403 non-owner/header-less, `exclusive-write` read allow, cold-start 503, warm-cache retention); Core Owner review + merge. |
| **Phase 4 — Feature Testbed Proof (`ADR-017`)** | Enable `stripExclusiveTools` + `specialistEnforcement` + `delegate_to_specialist` on the primary feature testbed with an existing exclusive specialist (e.g., `books`/`bank`, or `outlook` if `ADR-020` is approved). Record pre/post `tools.effective` baseline on `main` and pack personas. | Fleet pin | Live testbed proof: (1) pre/post `tools.effective` drops by exact claimed count on `main` and pack personas; (2) turn-1 and post-`/compact` delegation succeeds with zero false refusals; (3) base-client non-owner call returns gateway 403; (4) retire restores pack baseline cleanly. |

---

## 9. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| **Development (LLM spend, runner minutes, human hours)** | ~\$330 LLM + 2–3 engineer-days across Phases 1–3 (Phase 1 ~\$120, Phase 2 ~\$110, Phase 3 ~\$100) | Comparable to `accounting-specialist-plan.md` U3 and `specialist-scaling-plan.md` cards; excludes Mail seat (`ADR-020`) and `gmail_delete_draft`. | 1.5x (~\$495 LLM, 4.5 engineer-days) |
| **Eval workflow run cost** | ~\$2–\$4 per scheduled/labelled 180-run delegation eval | 60 short routing prompts × 3 runs on `plan`/`litellm/default` lane. | \$5/run |
| **Run cost (monthly)** | **\$0 new hub services.** | Reuses existing Control API, Sidecar, Governed Gateway, and spoke pods. | \$0 |
| **Cost avoided / token impact** | Proportional to stripped tools per spoke (measured via N4 `tools.effective` baseline — e.g., ~500 tokens/tool schema per uncached turn per `context-management-prd.md`); eliminates per-tenant pack/policy drift. | Derived from recorded pre/post `tools.effective` delta rather than assumed globally. | — |

---

## 10. Open questions for human & critic review

1. **`TOOLS.md` vs. `before_prompt_build` hook for `F6`:** Confirm starting with sidecar-owned `workspace/main/TOOLS.md` on Axle's pinned OpenClaw build (avoiding `pack.refreshPersonaFiles` collisions with `AGENTS.md`) and migrating to a `before_prompt_build` plugin hook when Axle upgrades to an OpenClaw release that retires `TOOLS.md`.
2. **`delegate_to_specialist` reload semantics (`F7`):** Confirm whether updating `specialists.local.json5` refreshes the plugin tool's `enum` live or requires the existing idle gateway restart (to be verified in a Phase 2 spike before coding).
3. **`dropClaimedBaseClients` default (`F4`):** Confirm keeping `sidecar.dropClaimedBaseClients: false` as a separate opt-in from `sidecar.stripExclusiveTools` so spokes with legacy crons can migrate incrementally.

---

## Appendix A: Future scaling trajectory (informative — non-goals for Phases 1–4)

None of the following is required for Phases 1–4 acceptance, nor does this PRD change `SS-D6`'s `main` + ~8 seats target (`maxPersonas: 8`):

- **3-layer long-term growth:** (1) ~8 persistent cohort seats per gateway (tool/security boundaries + department leads), (2) dozens/hundreds of narrow task skills invoked via ephemeral Tier 2/3 workers under department leads, and (3) horizontal multi-spoke gateways per department when an enterprise outgrows a single 6 GiB pod or memory index.
- **Prerequisites before scaling past ~15 seats or enabling 2-hop delegation (`main` → lead → utility seat):**
  1. Replace static `O(seats × servers)` `<server>-<id>` clients in `mcp.local.json5` with session-injected `X-Axle-Persona` headers over a shared loopback client.
  2. Extend `plugins/litellm-end-user/dist/passthrough.js` (`mintGrant`, currently strictly 1-hop) to support bounded 2-hop attenuated turn grants (`maxHops: 2`, inherited TTL).
  3. Extend Sidecar directory projection to write scoped sub-directories to department leads (not only `main`).

**Not planned under the adopted rules (owner decision on #2758, 2026-12-25; [ADR-009](../adr/ADR-009-gateway-agent-shape.md) decisions 2, 9 and 10):** the "department leads" layer in the first bullet, 2-hop delegation (`main` → lead → utility seat), and the two prerequisites that serve it, items 2 (`maxHops: 2` grants) and 3 (scoped lead sub-directories). A lead is an ownership role, not a routing tier, and no persistent seat is reached through another persistent seat. Departments scale as separate spokes. The text above is kept as the record of the v0.2 proposal.

---

## 11. Sources

- `brightwire-ai/axle:services/control-api/src/{specialists.js,specialist-templates.js,directives.js}` — `DATA_ACCESS`, `maxPersonas`, `ensureSiteSeat`, template validation.
- `brightwire-ai/axle:services/sidecar/src/{specialists.js,templates.js,overlay.js,mcpjwt.js}` — Overlay projection, `main.tools.allow`, `SPECIALISTS.md`, persona header forwarding.
- `brightwire-ai/axle:services/governed-gateway/src/{policy.ts,roster.ts,passthrough.ts,server.ts}` — `decidePersona`, `SpecialistRoster`, `personaOverrides`.
- `brightwire-ai/axle:charts/axle-spoke/{values.yaml,templates/configmaps.yaml,templates/deployment-gateway.yaml}` — 7 bootstrap files (`:385-392`), `refreshPersonaFiles` (`:370-374`), `refreshPersonaPolicy` (`:525-636`), `mailCrmIngest` (`:605-617`), native sidecar boot sync.
- `brightwire-ai/axle:docs/plan/{runtime-specialists-plan.md,specialist-scaling-plan.md}` — Runtime specialists & `SS30`/`SS33`/`SS50`/`SS70`.
- `brightwire-ai/axle:docs/prd/{gateway-templates-prd.md,context-management-prd.md}` — `SS-D6`, 8K `main` bootstrap cap, tool schema token baseline.
- `brightwire-ai/axle:docs/adr/{ADR-009-gateway-agent-shape.md,ADR-017-tenant-a-is-the-feature-testbed.md}` — Agent shape and testbed rule.
- `brightwire-ai/axle#1467` — `books`/`bank` `dataAccess` and manifest parity tests.
- `brightwire-ai/axle#2063` — Critic review (v0.1, 2026-12-10) audited against `axle` and `agent-packs` `main`.

---

## 12. Changelog

- 2026-12-10 — v0.2: Restructured after `#2063` critic review into engine-only PRD (splitting Mail & Calendar seat decision into `ADR-020` and `gmail_delete_draft` into its own PRD). Fixed `G1` baseline, added pack-persona stripping (`F4`), `TOOLS.md` + `refreshPersonaFiles` boot handling (`F6`), `exclusive-write` granularity (`F1`/`F3`), honest `G3`/`F10` RS31 scope + fail-closed cold-start policy, `SS30`/`SS33`/`SS50`/`SS70` ownership mapping, 60-prompt eval rigor (`F9`), and moved long-term scaling to Appendix A.
- 2026-12-10 — v0.1: Initial combined draft PRD.
