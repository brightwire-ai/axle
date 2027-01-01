# Spoke project workflow v1: implementation plan

| Field | Value |
|---|---|
| Status | draft (revised after P0) |
| Author | your-org-agent (Claude Fable 5.1), coordinator seat, from a read-only pass over `origin/main` of `axle`, `your-org-fleet`, `agent-packs` and the live hub (2026-09-21) |
| Reviewer(s) | Gabriela (governance; routine `docs/**`); Casey marks ready and merges |
| PRD | `docs/prd/spoke-project-workflow-prd.md` v0.2 (v0.1 merged in an earlier PR; v0.2 in a follow-up PR) |
| Date | 2026-09-21 |
| Cost estimate | dev: about USD 1,080 of agent spend plus about 150 coder-agent hours and 4 Casey hours · run: about USD 18/month (section 7) |
| Board | `Axle platform / Spoke project workflow v1` on the canary Planka (interim; card H01 moves it to the hub Planka): <https://canary-boards.axle.example.com/boards/9000000000000001009> |

## 1. Summary

This plan turns PRD v0.2 into 32 work cards plus an EPIC on one board. It settles the seven P0 research questions
with file and cluster evidence (section 3): the platform's own boards get a hub Planka at
`boards.axle.example.com` reusing `module-planka`, with the canary Planka as the interim home;
persona identity travels as a signed header the governed gateway already has the shape for; card
state is a fenced JSON block plus lists and labels; the watchdog is a no-model sweep inside the
Control API scheduling bounded turns through a new sidecar directive, because the gateway CLI has
no per-run cost cap; mention e-mail is native to Planka 2.1.1 once `SMTP_*` is wired to the
platform relay; project documents follow D16 (SharePoint exists, a Drive MCP server must be built);
the `projects` dataset is produced by a chart CronJob fed from the sweep, not from Pulse and not
from a Planka database role. Every card carries acceptance criteria, tests first, an owner type
(coder, persona, human), dependencies, a development estimate and a budget; phases map to the PRD's
R0–R7 with an added H (hub boards) lane. Execution is card by card by Claude Code coding agents,
with Carlos owning the board and Gabriela reviewing.

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| PRD | v0.1 merged; v0.2 (D7–D16, §4 lessons, §5.6 sweep, §9 skills, §11 R0–R7) on the branch, PR open | earlier axle PRs (v0.1, v0.2) |
| Planka module | Planka 2.1.1 (do not bump past 2.1.x: OIDC removed from Community 2.2); DB `planka_<slug>` created by hand; OIDC client from realm `client-<slug>`; secrets `tenant--<slug>--PLANKA_*` through a namespaced `SecretStore`; no `SMTP_*`; ingress admits `mcp-planka` pods only; API key minted by hand | `brightwire-ai/axle:modules/planka/module.yaml`, `modules/planka/chart/templates/{deployment,secrets}.yaml`, `docs/runbooks/module-authoring.md` |
| mcp-planka | 10 tools (5 read, 4 write, 1 destructive); tenant from signed `X-Axle-Tenant`; creds from files `<slug>__API_KEY`, optional `<slug>__URL` override honoured by the server but not synced by the chart (`credentials.keys: [API_KEY]`); `MCP_PLANKA_ALLOW_WRITES: "false"` fleet-wide; no persona header | `services/mcp/planka/src/{tenants,tenant-header,server}.ts`, `services/mcp/planka/tools.yaml`, `your-org/fleet-repo:hub/values.yaml` |
| Governed gateway | Tenant from hashed static token (`tokens.json`) or Control API JWT (`sub=tenant:<slug>`); policy `tenants.<slug>.servers`; eight spokes listed, `hub` not a tenant; Ed25519 signature over `<tenant>\n<request-id>\n<ms>` | `services/governed-gateway/src/{auth,policy,signing}.ts`, `hub/values.yaml` `governedGateway.tenants` |
| Hub gateway | Slug `hub`; sidecar mints an MCP JWT and runs the loopback proxy `127.0.0.1:8090/mcp/<server>`; `mcp.local.json5` is empty (no remote MCP servers); Carlos's `tools.allow` has no `planka/*`; hub pack pinned 0.1.4 since an earlier fleet PR (0.1.5 adds `planka/*`, earlier packs PR) | live `hub/gateway` pod env and overlay; `agent-packs:hub/pack.yaml`; `hub/agents-values.yaml` |
| Spoke gateways | Same transport; Brightwire's `mcp.local.json5` is also `{}`: no persona on any spoke reaches Planka through MCP today | live `spoke-example/gateway` overlay |
| Control API | Runners: `edit` ops only, hub route and tenant route (`/api/tenants/:slug/runners`, one repo, `wiki/**`, `write`, review forced); reviews with tenant auto-merge for `wiki/**`; directives `restart, reload-config, run-diagnostic, rotate-tokens, pause, resume, apply-overlay-patch`; no scheduler beyond in-process `setInterval` sweeps; `POST /api/tenants/:slug/mcp-token` mints tenant JWTs; an earlier axle PR added read-only repo tools, `RUNNER_REPO_POLICIES.principals/draft/requireSources`, `docs/templates/{plan,prd}-template.md` | `services/control-api/src/{runners,reviews,directives,server,jwt,app}.js`, earlier axle PR |
| Runner image | Node 24, `git`, `gh`; refuses `task.kind != edit`; egress to GitHub, registries and llm-proxy already allowed | `services/runner/src/runner.mjs`, `charts/axle-hub/templates/runners/networkpolicies.yaml` |
| Gateway CLI | `openclaw agent`: `--timeout`, `--model`, `--thinking`, `--deliver`; `openclaw cron add`: `--timeout-seconds`, `--tools`, `--model`, `--light-context`, `--script-tool-budget`; no USD cap on either | `openclaw agent --help`, `openclaw cron add --help` in the hub gateway pod (OpenClaw 2026.9.5) |
| Packs | No `crons:` in the pack schema; `project-planning` §9 mandates board registration through legacy scripts that ship nowhere; fixtures are static marker evals | `agent-packs:schemas/pack.schema.json`, `spoke-base/skills/project-planning/SKILL.md`, `tools/eval-skill.sh` |
| Pulse | Reads `gs://<bucket>/datasets/**` through DuckDB only; `publishDataset()` is the sole write path and no route calls it; no producer CronJob template in any chart | `services/pulse/lib/datasets/{publish,resolve,manifest}.ts`, `docs/runbooks/pulse-tenant-content.md` |
| Documents | `services/mcp/sharepoint` exists (read/write/destructive tiers); no Google Drive server; Brightwire is a Google Workspace spoke | `services/mcp/*`, `docs/plan/skill-triage-2026-09-20.md` |
| Mail | Platform Mailgun relay with a proven module hand-off (Keycloak, Mattermost, Twenty, Akaunting); Planka listed as sending nothing | `docs/runbooks/platform-mail.md` |
| Brightwire Planka | 15 projects; users `orchestrator`, `openclaw-bot`, `coding_agent`, `casey`, `garrett`, `antonio-admin`, 13 persona `boardUser` accounts (underscored names), `axle-admin` | live `GET /api/users` (names only) |

## 3. P0 preliminary research

Bounded to one research pass (three parallel read-only agents plus live cluster checks, no
writes). The plan below was written after this section; status is therefore *draft (revised after
P0)*.

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| (a) | Where do the platform's own project boards live: a hub Planka or Brightwire's Planka reached by Carlos through tenant routing? | Isolation and the layering law; who holds which key | **Hub Planka** at `boards.axle.example.com` in namespace `hub`, DB `planka_hub`, realm `hub`, reusing `module-planka`. Brightwire's Planka is a customer's business system: hub personas holding a tenant's key would cross the tenant boundary the governed gateway exists to enforce (`services/governed-gateway/src/auth.ts` resolves one slug per token; the hub's slug is `hub`). It is **not values-only**: the module chart hardcodes a namespaced `SecretStore` and `tenant--<slug>--` names (`modules/planka/chart/templates/secrets.yaml`), the hub namespace has no ESO store or KSA (`charts/axle-spoke/templates/{secrets,serviceaccounts}.yaml` skip both in hub mode), platform egress to tenant namespaces selects `axle.dev/tenant Exists` and the hub is deliberately unlabelled (`charts/axle-platform/templates/_helpers.tpl`), and the Cloud SQL database plus three secrets are hand steps. Hence **interim home = canary Planka** (`canary-boards`), with card **H01 "Move to hub boards"** as the first Ready card. DNS is a wildcard already (`boards.axle.example.com` resolves to the edge). | answered |
| (b) | Per-persona Planka identities (accounts, tokens, signed header) | PRD 5.5 / D9 | Accounts exist on Brightwire (13 `boardUser` + `coding_agent`). Keys: `int--planka--<slug>--<PERSONA>_API_KEY`, minted by a module hook (C15). Transport: one MCP client entry per persona in `mcp.local.json5` with `X-Axle-Persona`, restricted per persona by the pack's `tools.allow`; the governed gateway validates the persona against policy and signs it (v2 signature); mcp-planka selects the persona key and fails closed (`tenant-header.ts` already verifies the tenant signature; `tenants.ts` already isolates creds per slug) (C13). Hub: Carlos gets his own Planka user (`carlos`, created on canary today, id `9000000000000001008`) and key `int--planka--hub--API_KEY`. | answered |
| (c) | Typed card state | PRD 5.3 | Lists are the state enum; labels `risk:*`, `tier:*`, `phase:*`, `archetype:*`, `lane:*`, `epic`, `planning`, `needs-human`, `stalled`, `over-estimate`; assignee, due date and checklist are mandatory fields; **one fenced ```json block at the top of every card description** (`schemas/card-state.v1.json`: `card, status, phase, owner_type, risk_class, tier, archetype, estimate_usd, cap_usd, window_spend_usd, hours, depends_on, parent, fix_cycle, plan, prd, origin, owner, human`) is the machine-read state, parsed by `planka_board_summary`; `## REPORT` and `## REVIEW` are the only machine-read comments. Planka 2.1 custom fields were rejected: they need per-board groups and are invisible in the REST card payload without extra calls. Applied on this board already. | answered |
| (d) | Watchdog placement and the bounded turn | PRD 5.6, O1, O2 | **Control API** (O1 default): it already runs in-process sweeps (`server.js` `setInterval`), issues tenant JWTs (`jwt.js`), knows runner states and spend hooks, and can read every board through the governed gateway with a self-minted JWT, so no tenant key enters the core. The sidecar has no turn scheduler (`services/sidecar/src/cron.js` is a matcher for backups; directives are the seven listed) and the gateway exposes **no per-run cost cap**: `openclaw agent --help` offers `--timeout`, `--model`, `--thinking`; `openclaw cron add` offers `--timeout-seconds`, `--tools`, `--model`, `--light-context`, `--script-tool-budget`. The bound is therefore timeout + tool allowlist + budget-lane model + spend read-back by `bw_correlation_id`, executed by a new `run-turn` directive (C21); two recoveries then Human Review (O2). | answered |
| (e) | Mention to e-mail | D13, O3 | Planka 2.1.1 in the module has `MENTION_IN_COMMENT` notifications and an SMTP transporter (`/app/api/helpers/notifications/create-one.js`, `/app/api/helpers/utils/make-smtp-transporter.js`, `config/custom.js` reads `SMTP_HOST/PORT/SECURE/USER/PASSWORD/FROM/NAME`), but the chart sets none of them and `platform-mail.md` lists Planka as sending nothing. **Planka SMTP through the platform relay** (module hand-off pattern, C14) is the primary path; the sweep's `HUMAN_NO_MENTION`/`HUMAN_WAIT` rules are the fallback that posts to the origin chat thread (C20). SSO users carry an e-mail from OIDC; local bot users do not need one. | answered |
| (f) | Document storage | D16, O(v0.1) 10 | `mcp-sharepoint` exists with tiers and per-tenant Entra apps (`services/mcp/sharepoint`); **no Drive server exists** anywhere in the three repos. Platform documents (this plan, PRDs) stay PRs in `axle` (D12, ADR-006). Spoke project documents follow D16: `documents.provider: sharepoint` works today; `gdrive` needs a new `services/mcp/gdrive` package (C24) before the Brightwire pilot's P1/P3 cards can write to Drive; until then the pilot may start with SharePoint if Brightwire has a Microsoft tenant, otherwise C24 gates R3. | answered |
| (g) | `projects` dataset producer | PRD 7.1 | **Chart CronJob in `charts/axle-spoke` fed from the sweep** (C50): Pulse cannot pull (bucket-read-only by design, `resolve.ts`), a Planka-module CronJob would need a read-only database role and a new ingress allow and would recompute what the sweep already computed, and the Control API writing to tenant buckets would need new IAM. The producer runs with the tenant identity, reads `GET /api/tenants/<slug>/projects` through the sidecar proxy, and publishes parquet plus `manifest.json` with `publish.ts` semantics; reusable for `finance-runway`. | answered |

### 3.2 What was read

- `brightwire-ai/axle:docs/prd/spoke-project-workflow-prd.md` (v0.1 on `main`; v0.2 at `docs/spoke-project-workflow-prd` 1bb636c) — decisions D1–D16, §4 L1–L6, §5.3 shapes, §5.6 sweep, §6 coders, §9 needs, §11 R0–R7.
- `docs/adr/ADR-006-operating-model.md` — three seats, stages, hard limits (no IAM, no `terraform apply`, needs-apply with a named applier, no persona merges).
- `docs/operations/fleet-operations-guide.md` — §5 runner ops, §6 review/merge, §9 chart publishing (`make push-dev`), §13 hand-created crons, Appendix A not-built list.
- `docs/templates/plan-template.md`, `docs/templates/prd-template.md` (from an earlier axle PR) — this document's shape.
- `services/mcp/planka/{tools.yaml,src/*.ts}`, `charts/axle-hub/{files/mcp/planka/tools.yaml,templates/mcp/servers.yaml,tests/test_mcp.sh}` — tenant creds, URL override, twin-file rule.
- `services/governed-gateway/src/{auth,policy,signing,jwt}.ts` — token/JWT resolution, per-tenant server lists, signature format.
- `services/control-api/src/{runners,reviews,directives,tokens,scopes,jwt,server,app,hooks,chat}.js`, `openapi.yaml`, `schema.sql`, `test/*` — routes, fields, sweeps, scopes.
- `services/sidecar/src/{mcpjwt,directives,cron,gateway,overlay,config}.js` — loopback MCP proxy, directive manifest, overlay entry keys.
- `services/runner/src/runner.mjs`, `charts/axle-hub/templates/runners/networkpolicies.yaml` — edit-only kind, egress.
- `modules/planka/{module.yaml,chart/**}`, `docs/runbooks/{module-authoring,platform-mail,spoke-wiki,pulse-tenant-content,agent-memory}.md`.
- `services/pulse/lib/datasets/{manifest,publish,resolve,duck}.ts`, `schemas/pulse-dataset.v1.json`.
- `charts/axle-spoke/{values.yaml,templates/configmaps.yaml,templates/deployment-gateway.yaml}` — hub mode, `mcp.local.json5` include, sidecar env.
- `your-org/fleet-repo:{hub/values.yaml,hub/agents-values.yaml,bootstrap/*.yaml,bootstrap/values/*,versions.yaml,spokes/{brightwire,canary}/modules.yaml,docs/migration/casey-actions.md}`.
- `your-org/packs-repo:{hub/pack.yaml,spoke-base/pack.yaml,schemas/pack.schema.json,hub/plugins/control-api,hub/skills/{plan-document,github-agent-lifecycle,hub-fleet-comms},spoke-base/skills/{project-planning,work-topology,acp-router,cron-job-authoring},tools/*}`.
- Live (read-only): cluster namespaces and pods; Planka deployment env on `spoke-example`; mcp-planka and governed-gateway env; hub gateway env, overlay and `openclaw --help` surfaces; Planka `/app/api` helpers and `swagger.json`; `GET /api/users` and `GET /api/projects` on Brightwire and canary; Keycloak realms `hub` and `client-example`; DNS.

### 3.3 Findings that change the plan

- **No spoke persona reaches Planka through MCP today** (`mcp.local.json5` is `{}` on Brightwire and the hub): R1 must ship the client-side wiring (chart-rendered per-persona MCP entries, C13) or every skill in R0 is unexecutable. Section 5 makes C13 a dependency of the pilot.
- **Writes are off fleet-wide** (`MCP_PLANKA_ALLOW_WRITES: "false"`): C10 turns them on; tiers still gate, and the hub pack's `byTier.write: ask` for Carlos means his Planka writes prompt until the pack policy is changed (P01 asks Casey).
- **The gateway has no USD cap per run**, so PRD 5.6 (2) "cost cap (default a few cents)" is implemented as timeout + tools + model lane + read-back, not as a hard stop (C21). Runners get a hard stop through a per-run LiteLLM key (C62).
- **Pack-declared crons do not exist** (Appendix A): `workflow-weekly` and `process-review` need C06 before they can ship as declared jobs; the sweep does not need them (Control API in-process).
- **Documents**: D16 plus "no Drive server" makes C24 a gate for the Brightwire pilot's document-writing cards (R3), so C24 is scheduled in R2.
- **Hub boards are not values-only**: H01 is a real card with chart work in two axle charts and Casey steps; the board therefore starts on canary.
- **Secret-store writes were denied** to the coordinator seat by the auto-mode classifier during this task: `int--planka--hub--API_KEY` and `int--planka--hub--URL` are Casey one-liners (fleet `docs/migration/casey-actions.md`), listed on P01.

### 3.4 Exit

`plan_revise`: the P0 findings changed the target design (sweep in the Control API with a new directive; card-state JSON block; canary interim home; C24 as an R3 gate). The plan below is the revised plan.

## 4. Target design

```mermaid
flowchart LR
  subgraph spoke[spoke-<slug>]
    P[personas] -->|X-Axle-Persona| S[sidecar loopback 8090]
    R[runner Job] -.PR.-> GH[GitHub]
    D[dataset-producer CronJob] --> BKT[(datasets bucket)]
  end
  subgraph platform
    GG[governed gateway]
    MP[mcp-planka]
    CA[Control API]
  end
  S -->|tenant JWT| GG --> MP --> PL[(Planka module)]
  CA -->|self-minted JWT, board_summary| GG
  CA -->|run-turn directive| S
  CA -->|runners, reviews, spend| R
  D -->|/api/tenants/slug/projects via proxy| CA
  PL -->|mention e-mail| MAIL[platform relay]
  BKT --> PULSE[Pulse]
  subgraph hub
    C[Carlos, Gabriela] -->|X-Axle-Persona| SH[hub sidecar 8090] --> GG
    HP[(hub Planka boards.axle…)]
  end
  MP --> HP
```

**Board home.** Platform boards on the hub Planka (H01); tenant boards on each tenant's Planka.
The governed gateway treats `hub` as a tenant with `servers: [planka]`; mcp-planka resolves `hub`
to `int--planka--hub--URL` (canary service today, hub service after H01) and Carlos's own key.

**Identity.** One Planka user and key per persona plus `coding-agent`, minted by a module hook
(C15). Per-persona MCP entries carry `X-Axle-Persona`; the gateway signs tenant and persona; the
server fails closed (C13). Runner reports are written by the Control API as `coding-agent` (C63).

**Typed state.** Lists as states, fixed labels, mandatory fields, one fenced JSON block per card
validated by `card-state.v1`, `## REPORT`/`## REVIEW` comments. `board-conventions` (C01) is the
only place that spells the names; `planka_create_board_from_template` (C12) creates them.

**Sweep and bounded turns.** Hourly no-model sweep in the Control API over `planka_board_summary`,
rule table from PRD 5.6 with placeholder thresholds (D11), findings persisted and exposed at
`GET /api/tenants/<slug>/projects` (C20); one `run-turn` directive per firing rule, bounded by
timeout, tool allowlist and budget model lane, spend read back by correlation id (C21); a 5-minute
mention and report check plus a webhook receiver for the fast path (C22); window spend from
LiteLLM logs (C23).

**Humans.** Mention e-mail from Planka through the platform relay (C14); `Human Review` and
`Blockers` lanes; origin chat receives acceptance and completion lines only.

**Coders.** Tenant runner path widened to per-tenant repo/path policies with card, budget, tier and
one branch per card (C60); routine-path auto-merge extended (C61); `llm` task kind with a per-run
LiteLLM key as the hard stop (C62); report to the card as `coding-agent` (C63).

**Visibility.** `projects` dataset schema (C05), producer CronJob template with the tenant
identity (C50), two dashboards and the wiki `projects.md` page kept by the existing scribe (C51).

**Documents.** `documents.provider` per spoke; SharePoint today, `mcp-gdrive` built for Google
Workspace spokes (C24); platform docs remain PRs.

## 5. Work breakdown

Owner types: **coder** = an unattended Claude Code coding agent in its own worktree, output is a PR
(tests first); **persona** = a hub or spoke persona acting through its tools; **human** = Casey.
Every card on the board carries the same row expanded into `## GOAL / ACCEPTANCE / OWNS / INPUTS /
CONSTRAINTS / BUDGET / TIER / REPORT` with a `card-state.v1` JSON block. Dispatch order is the row
order within a phase; a card starts when its dependencies are in Done. Definition of done per card
is its acceptance list, ticked by the reviewer against evidence it opened (D4); a PR alone is not done (C8).


### Phase H — hub boards (platform home)

| # | Unit (tests first) | Owner | Depends on | Definition of done (acceptance, ticked by the reviewer) | Est. |
|---|---|---|---|---|---|
| H01 | **Move to hub boards: deploy Planka for the hub (boards.axle.example.com) and migrate this board** | coder | — | (1) Chart tests: `modules/planka/chart/tests` cover `storeKind: ClusterSecretStore` + `namePrefix` rendering (test written first, red then green) (2) `charts/axle-platform` test asserts the new egress peer renders only when `namespaces` is set (3) Fleet PR renders `hub-boards` Application (kubeconform green) and lists Casey-only steps in `docs/migration/casey-actions.md` as one-line commands: Cloud SQL DB/role `planka_hub`, Secret Manager `platform--hub--PLANKA_{DB_PASSWORD,SECRET_KEY,ADMIN_PASSWORD}`, SQL-hardening Job (4) After Casey's steps: `https://boards.axle.example.com` serves Planka with SSO from realm `hub`; `planka_status` for tenant `hub` shows `configured: true` against the hub URL (5) This board exists on the hub Planka with 100% of cards and comments migrated; the canary copy is renamed `[MOVED yyyy-mm-dd]` | USD 35, 6 h; premium; risk R1 |
| P01 | **Casey: merge plan PR and PRD v0.2 PR; approve hub Planka Casey-only steps (Cloud SQL `planka_hub`, three `platform--hub--PLANKA_*` secrets, SQL hardening) when H01 opens its PRs** | human | — | (1) Both PRs merged (2) `casey-actions.md` items for hub boards ticked with dates (3) Comment on this card recording the policy decision for Carlos's Planka writes | USD 0, 1 h; budget; risk R1 |

### Phase R0 — conventions and skills

| # | Unit (tests first) | Owner | Depends on | Definition of done (acceptance, ticked by the reviewer) | Est. |
|---|---|---|---|---|---|
| C01 | **board-conventions reference skill (spoke-base): lists as states, fixed labels, EPIC header, JSON state block, REPORT/REVIEW shapes** | coder | — | (1) Fixture `spoke-base/fixtures/board-conventions.eval.yaml` written first with skillMarkers for every list name, every label, `## STATE`, `## REPORT`, `## REVIEW`; `tools/eval-skill.sh` static mode passes (2) `tools/lint-skill.sh` passes; no hostname or secret pattern in the skill (3) A JSON Schema `schemas/card-state.v1.json` validates the state block; a unit test feeds three example blocks (EPIC, work card, forked card) and one invalid block | USD 25, 4 h; premium; risk R0 |
| C02 | **Planning stage skills: project-intake, prd-draft, implementation-plan, cards-from-plan (with fixtures)** | coder | C01 | (1) Four fixtures written first (`spoke-base/fixtures/<skill>.eval.yaml`) with `expect.tools` naming the mcp-planka tools and `forbidden` containing `[[loop:`; static eval passes (2) `cards-from-plan` fixture includes a negative case: two cards with intersecting OWNS must yield a refusal marker (3) Pack validation (`tools/validate-pack.py`) passes with the four skills registered with owners | USD 40, 6 h; premium; risk R0 |
| C03 | **Execution stage skills: critical-review (3 modes), card-execute, coder-dispatch, human-gate, project-close, workflow-board** | coder | C01 | (1) Six fixtures written first; static eval passes; `critical-review` fixture has one case per mode (2) `card-execute` fixture forbids `[[loop:` and requires `## REPORT` markers; `human-gate` fixture requires `@` mention marker and `Human Review` (3) `coder-dispatch` fixture names `control_api_request` and forbids any direct GitHub push marker | USD 45, 7 h; premium; risk R0 |
| C04 | **Retire legacy skills and ship spoke-base 0.2.0: drop project-planning/acp-router/cross-review/multi-agent-orchestration/agent-collab, align work-topology to the 4-topology catalogue, build and sign** | coder | C02, C03 | (1) `tools/validate-pack.py` and `tools/compose-pack.sh` pass for spoke-base, hub and every `tenants/*` pack (2) `spoke-base/skills/work-topology/scripts/test_work_topology_tools.py` passes unchanged (3) No skill in any pack references `loop-boards.json`, `register-loop-board`, `[[loop:` or `planka-pm-protocol.md` (grep test added to `tools/lint-skill.sh`) (4) Cloud Build produces `packs/spoke-base:0.2.0` signed; digest recorded in the PR body; fleet pin PR for canary only | USD 30, 5 h; premium; risk R1 |
| C05 | **projects dataset schema (pulse.dataset.v1): columns for cards, boards and sweep findings; example manifest; validation test** | coder | — | (1) Test written first in `services/pulse` (vitest) loading the example manifest through `validateManifest()`; green (2) Column list documented in `docs/runbooks/pulse-tenant-content.md` with a `publicSafe: false` note (3) No tenant names, hostnames or business content in the example | USD 15, 2 h; budget; risk R0 |
| C06 | **Pack-declared crons: `crons:` in the pack schema and validator, rendered by charts/axle-spoke into gateway automations by declaration key** | coder | — | (1) Schema test: a pack with an invalid cron (6-field, missing declarationKey, `session: main`) fails validation; a valid one passes (2) Chart test in `charts/axle-spoke/tests` asserts the rendered automation for a sample pack cron and that `--session isolated --light-context` semantics are set (3) On canary after pin: `openclaw cron list` shows the declared job with its declaration key and the hand-created one is not duplicated | USD 45, 7 h; premium; risk R1 |

### Phase R1 — Planka module, identities and MCP tools

| # | Unit (tests first) | Owner | Depends on | Definition of done (acceptance, ticked by the reviewer) | Est. |
|---|---|---|---|---|---|
| C10 | **mcp-planka URL credential key + hub tenant wiring (interim home on canary): tools.yaml keys += URL, governed-gateway tenant `hub`, planka writes on, Carlos's MCP entry** | coder | — | (1) `charts/axle-hub/tests/test_mcp.sh` extended first: renders an ExternalSecret for `hub__URL` when `URL` is a credential key; green (2) Both tools.yaml copies identical (existing static test) (3) After sync: `planka_status` from Carlos's session returns `tenant: hub, configured: true, writesEnabled: true`; `planka_list_projects` lists `Axle platform` | USD 12, 2 h; budget; risk R1 |
| C11 | **mcp-planka read tools: list_lists, list_labels, list_comments, board_summary, search_cards, list_mentions** | coder | C10 | (1) Tests first in `services/mcp/planka/src/test` with a recorded Planka 2.1 fixture (projects/boards/lists/cards/comments/notifications): each tool has a happy-path and an isolation test (creds of another slug never used) (2) `tools.yaml` risk tiers: all six `read`; governed-gateway policy test picks them up (3) README tool table updated; image built by Cloud Build, digest in PR body | USD 35, 6 h; premium; risk R0 |
| C12 | **mcp-planka write tools: labels, due date, assignee, checklist, move_card by list name, create_board_from_template, rename_board, archive_board; legacy pitfalls as regression tests** | coder | C11 | (1) Tests first: one per tool plus the twelve pitfall tests; `planka_archive_board` test proves refusal when `status != done` (2) `planka_create_board_from_template` on canary creates a board whose lists and labels match `board-conventions` exactly (names and colours compared by a test script) (3) Tiers in both tools.yaml copies; `MCP_PLANKA_ALLOW_WRITES` still gates all writes | USD 45, 8 h; premium; risk R1 |
| C13 | **Per-persona Planka identity: signed X-Axle-Persona through the governed gateway, per-persona key selection in mcp-planka, fail-closed** | coder | C10 | (1) Tests first in governed-gateway (`src/test`): persona not in policy → 403; signature v2 verified by mcp-planka test; v1 signature without persona still accepted for tenants without personas (2) mcp-planka test: comment created with persona `sophia-marketing` uses the sophia key and never the tenant key; unknown persona → error, no request made (3) Chart test: `mcp.local.json5` renders one `planka-<persona>` entry per roster persona with the header, and the pack policy denies cross-persona entries | USD 55, 9 h; premium; risk R2 |
| C14 | **Planka module: SMTP mail hand-off against the platform relay so card mentions e-mail the mentioned human** | coder | — | (1) Chart tests first: with `mail.enabled: true` the Deployment has the SMTP env from `secretKeyRef` only and a NetworkPolicy egress to `mail.relay.cidrs`; with `false` nothing renders (2) `platform-mail.md` table row for Planka changes from `nothing` to `mention notifications` (3) On canary: Casey (SSO user with e-mail) mentioned on a probe card receives one e-mail with the card link (Casey confirms on the card) | USD 25, 4 h; budget; risk R1 |
| C15 | **Planka module hooks: board template + label seed job, per-persona user and API-key minting into Secret Manager, coding-agent user** | coder | C12 | (1) Hook script tests (bash/bats or node) first: idempotent on second run, never prints a key, exits non-zero if a persona is missing (2) Terraform needs-apply PR: `secretmanager.secretVersionAdder` on `int--planka--<slug>--*` for the planka module KSA per tenant; `casey-actions.md` line (3) On canary after apply: 2 pack personas + `coding-agent` exist in Planka; ESO syncs their keys into mcp-planka; `planka_status` per persona `configured: true` | USD 45, 8 h; premium; risk R2 |
| C16 | **Brightwire identities: mint keys for the 13 personas + coding-agent, reconcile names (pedro-product, vera_critic, iris_artdirector, diana_designer, francisco_finance owner)** | persona | C15, C13 | (1) `GET /api/users` on Brightwire lists one identity per pack persona plus `coding-agent`; no persona has two (2) A test comment by `sophia-marketing` through mcp-planka is attributed to `sophia_marketing` (or renamed `sophia-marketing`) in the Planka UI (3) Change log comment on this card lists every membership change | USD 10, 2 h; budget; risk R1 |

### Phase R2 — sweep, bounded turns, events, spend, documents

| # | Unit (tests first) | Owner | Depends on | Definition of done (acceptance, ticked by the reviewer) | Est. |
|---|---|---|---|---|---|
| C20 | **Deterministic sweep in the Control API: hourly, no model, reads boards through the governed gateway with a self-minted tenant JWT, rule table, `## SWEEP` comments, findings persisted** | coder | C11, C05 | (1) Unit tests first for every rule with fixture board summaries (12 rules × fire/no-fire); a test that a quiet board produces zero writes (2) Integration test with a stubbed governed gateway: JWT minted for the right slug only; audit event `sweep.run` with counts (3) Runs report-only on canary for one week (`projectWorkflow.sweep.mode: report`) with cost of supervision = 0 model calls, published in a status note | USD 60, 10 h; premium; risk R1 |
| C21 | **Bounded agent turn: `run-turn` directive (Control API → sidecar → `openclaw agent`), caps by timeout/tools/model, spend read-back by correlation id, two recoveries then Human Review** | coder | C20 | (1) Tests first: directive validation (unknown agent, timeout > cap, tools outside allowlist → 400); sidecar handler test with a fake `openclaw` binary asserts argv and that the turn is killed at timeout (2) Sweep test: third finding on the same card issues no `run-turn` and performs the Human Review move (3) Cost report: on canary, ten forced findings cost less than USD 0.50 in total (LiteLLM spend by correlation id), published in the status note | USD 50, 8 h; premium; risk R2 |
| C22 | **Fast path: 5-minute no-model mention and `## REPORT` check waking the owning persona; Planka webhook receiver `POST /api/tenants/<slug>/hooks/planka` (v2 stub, verified secret)** | coder | C21, C11 | (1) Tests first: event diff on fixture snapshots (new mention, new report, human comment, no change); coalescing test (2) Webhook test: bad signature → 401, good → same event pipeline; audit `hook.planka.received` (3) Canary: a human comment on a Human Review card wakes the owner within 5 minutes (timestamped in the `## SWEEP` comment) | USD 25, 4 h; budget; risk R1 |
| C23 | **Tenant window spend: `GET /api/tenants/<slug>/spend?since=&persona=` from LiteLLM spend logs (D7), reachable through the sidecar proxy** | coder | — | (1) Tests first with a stubbed LiteLLM `/spend/logs` response; scope `cost:read` (exists in `scopes.js`) enforced; tenant token gets its own slug only (2) Add `spend` to `AXLE_CONTROL_PROXY_RESOURCES` in the spoke chart so personas read it through the loopback proxy (3) openapi.yaml and guide §4 updated | USD 25, 4 h; budget; risk R1 |
| C24 | **Documents (D16): `documents.provider` flag rendered into ENVIRONMENT.md; new `mcp-gdrive` server package (docs create/read/append/comment in an allowlisted folder) for Google Workspace spokes** | coder | — | (1) Tests first: tool handlers against a recorded Drive API fixture; folder allowlist enforced (write outside → refused); tenant isolation test (2) `charts/axle-hub/tests/test_mcp.sh` renders the new server; `charts/axle-spoke` test renders the provider line in ENVIRONMENT.md (3) Canary with a test Drive folder: a persona creates a doc and reads it back through the governed gateway; Casey sees it in Drive | USD 55, 9 h; premium; risk R1 |

### Phase R3 — Brightwire pilot, one project per archetype

| # | Unit (tests first) | Owner | Depends on | Definition of done (acceptance, ticked by the reviewer) | Est. |
|---|---|---|---|---|---|
| C30 | **Pilot 1 (dashboard): finance runway dashboard on Brightwire, owner francisco-finance, planning pipeline P1-P4, human gates by mention only** | persona | C04, C12, C13, C14, C21, C24 | (1) Closed EPIC with `status: done`, retro card filled, board archived (2) Zero 'please continue' prompts from a human (count of human comments outside Human Review cards = 0) (3) Stall, cycle time, cost variance and interventions rows present in the `projects` dataset | USD 40; premium; risk R1 |
| C31 | **Pilot 2 (memo): customer-facing sales memo, owner santiago-sales, send gate in Human Review** | persona | C30 | (1) Closed EPIC; exactly one human intervention (the send gate); mention e-mail received (2) Retro card with variance and one proposed process change | USD 20; premium; risk R1 |
| C32 | **Pilot 3 (website): How-we-work page update, owner sophia-marketing, coder card on the site repo, production publish gate** | persona | C30, C60 | (1) Closed EPIC; runner PR linked from the coder card; preview/production snapshots attached; one human intervention (2) Over-estimate path exercised or explicitly noted as not triggered | USD 45; premium; risk R1 |

### Phase R4 — workflow boards

| # | Unit (tests first) | Owner | Depends on | Definition of done (acceptance, ticked by the reviewer) | Est. |
|---|---|---|---|---|---|
| C40 | **Convert Brightwire Content, Website and Collateral Inventory to workflow boards owned by sophia-marketing; four weekly cycles** | persona | C12, C30 | (1) Three boards match the workflow template (list names, Cadence card, labels) (2) Four Friday rollups posted as `## REPORT` on the Cadence card and reflected in `what-changed.md` (3) Published-vs-planned ratio recorded per week in the `projects` dataset | USD 20; budget; risk R1 |

### Phase R5 — visibility

| # | Unit (tests first) | Owner | Depends on | Definition of done (acceptance, ticked by the reviewer) | Est. |
|---|---|---|---|---|---|
| C50 | **Dataset-producer CronJob template in charts/axle-spoke (tenant identity) with `projects` as first consumer: pulls the sweep snapshot via the sidecar proxy and publishes parquet + manifest to the tenant datasets bucket** | coder | C05, C20 | (1) Chart tests first: CronJob renders with the KSA, no secrets, `concurrencyPolicy: Forbid`, resource limits; none renders when the list is empty (2) Producer script test: given a JSON snapshot writes a parquet file whose columns match `docs/templates/datasets/projects/manifest.json` (duckdb in the test) (3) Canary: dataset visible in Pulse `/api/datasets/projects/query` with rows for this board | USD 40, 7 h; premium; risk R1 |
| C51 | **Pulse dashboards `Projects overview` and `Process health` (pulse.dashboard.v1) in your-org-content; spoke-wiki `projects.md` page + wiki-upkeep source** | coder | C50 | (1) Schema validation test for both dashboards in CI of the content repo (2) Wiki template test (`docs/templates/spoke-wiki` has `projects.md` with the agreed sections); `wiki-upkeep` fixture updated first and passing (3) Casey answers 'what is waiting on me' from Pulse alone during pilot week (recorded on this card) | USD 25, 4 h; budget; risk R0 |

### Phase R6 — coders

| # | Unit (tests first) | Owner | Depends on | Definition of done (acceptance, ticked by the reviewer) | Est. |
|---|---|---|---|---|---|
| C60 | **Widen the tenant runner path: multi-repo per-tenant policies (`RUNNER_TENANT_REPOS` → list with paths/ops), request fields card/budget_usd/timeout_seconds/tier, branch `card/<cardId>-<slug>`, OWNS path check** | coder | — | (1) Tests first in `test/runners.test.js`: policy parsing, each new field's validation, branch reuse/refusal, path check; schema migration test (2) openapi.yaml and guide §5 updated; `coder-dispatch` skill fixture references the new fields (3) Canary: a runner briefed from a card opens a PR on the canary content repo with the card URL in the body | USD 55, 9 h; premium; risk R2 |
| C61 | **Tenant auto-merge for routine project paths (`datasets/**`, `dashboards/**`, `content/**`, `wiki/**`) on `critical-review approve` + green CI; human merge otherwise (O4)** | coder | C60 | (1) Tests first: routine-path matrix (in/out) and the downgrade path; a PR touching both a routine and a non-routine path is not auto-merged (2) Guide §6 table and ADR-006 (4) footnote updated in the same PR (3) Canary: one runner PR on `datasets/**` auto-merges after the tenant reviewer approves | USD 30, 5 h; premium; risk R2 |
| C62 | **`llm` runner task kind: coder CLI in the runner image against LiteLLM with a per-run virtual key (budget_usd hard stop), writes only inside OWNS, PR with report** | coder | C60, C23 | (1) Tests first: task validation, key mint/revoke lifecycle with a stubbed LiteLLM admin API, runner diff-outside-OWNS refusal (runner test harness) (2) Chart: no new secrets in the Job spec; the key arrives only in the claim response (3) Canary overnight run: one `llm` task completes within `budget_usd`, PR opened, spend visible by tag (evidence in the status note) | USD 70, 12 h; premium; risk R2 |
| C63 | **Runner → card reporting as `coding-agent`: Control API posts `## REPORT` on runner state changes through mcp-planka with the coding-agent identity (v2 push), owner mirror kept as v1** | coder | C60, C13 | (1) Tests first: state-change → comment body snapshot per state; no comment when the card URL is absent; failure to post never fails the runner (2) Canary: a runner PR shows a `coding-agent` `## REPORT` on its card within one sweep interval | USD 25, 4 h; budget; risk R1 |

### Phase R7 — hygiene and first process review

| # | Unit (tests first) | Owner | Depends on | Definition of done (acceptance, ticked by the reviewer) | Est. |
|---|---|---|---|---|---|
| C70 | **Brightwire board hygiene: archive the 27 finished Marketing boards, delete test artefacts, board count reflects active work** | persona | C12, C16 | (1) Active board count on Brightwire equals the boards with an EPIC not in `done` plus the three workflow boards plus `Strategy Action Items` (2) Change log comment lists every archived/deleted object | USD 15; budget; risk R1 |
| C71 | **First monthly process review and rework audit by tier: cluster failure modes, propose skill/template/threshold changes as PRs, tier recommendation** | persona | C30, C31, C32, C40 | (1) Process-review page in the Brightwire wiki; at least one merged skill or template PR (2) Rework audit table by tier and archetype on this card and in the wiki (3) Thresholds proposal replaces the D11 placeholders in a fleet PR | USD 20; premium; risk R0 |

Totals: 32 cards; development estimate USD 1082 (cap USD 1623); about 153 coder-agent hours plus persona/human time on R3–R7 cards.


## 6. Verification and acceptance

| Phase | Done when (a reviewer opens these) |
|---|---|
| H (hub boards) | `https://boards.axle.example.com` serves Planka with realm `hub` SSO; this board exists there with every card and comment; `planka_status` for tenant `hub` reports the hub URL; canary copy renamed `[MOVED …]` |
| R0 | spoke-base 0.2.0 signed; `tools/validate-pack.py`, `compose-pack.sh`, all fixtures and `test_work_topology_tools.py` green; grep test proves no legacy marker or script reference; `crons:` renders on canary; PRD changelog line added |
| R1 | On canary: `planka_create_board_from_template` produces a board identical to `board-conventions`; a comment by a persona is attributed to that persona's user; Casey receives one mention e-mail; identity hook idempotent; mcp-planka tests green with the twelve pitfall cases |
| R2 | Sweep ran report-only on canary for seven days with zero model calls; ten forced findings produced ten bounded turns under USD 0.50 total; a human comment on a Human Review card woke the owner within five minutes; `GET /api/tenants/canary/spend` matches LiteLLM within rounding; a persona created and read a Drive document through `mcp-gdrive` |
| R3 | Three closed EPICs on Brightwire with retro cards; zero human comments outside Human Review cards; stall, cycle time, variance and interventions rows in the dataset |
| R4 | Three workflow boards match the template; four Friday rollups; published-vs-planned recorded |
| R5 | `projects` dataset queryable in Pulse; both dashboards validate and render; `projects.md` exists in the Brightwire wiki; Casey answers "what is waiting on me" from Pulse alone |
| R6 | A card-briefed runner PR on the canary content repo carries the card URL; one `datasets/**` PR auto-merged after tenant reviewer approval; one overnight `llm` run completed within `budget_usd`; `coding-agent` `## REPORT` on its card |
| R7 | Brightwire active board count equals real active work; every persona has one identity per system; process-review page and at least one merged skill/template PR; rework audit by tier with a recommendation; D11 thresholds replaced |

Whole-plan verification: every card in Done with `## REVIEW approve`; retro card on the EPIC;
`docs/status/<date>-spoke-project-workflow.md` published with the metrics above; the guide's
Appendix A no longer lists pack-declared crons, LLM runner tasks or Planka key minting.

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development (agent LLM spend) | about USD 1,080 total (per card in section 5; premium tier for load-bearing platform cards, budget tier for docs, schema and hygiene work) | 32 cards; typical Claude Code card USD 15–70 by observed hub runs; pilot cards carry the personas' spend | 1.5 x = USD 1,620 (EPIC `cap_usd`) |
| Development (people) | about 150 coder-agent hours (section 5) plus about 4 Casey hours (merges, three secret and DB one-liners, gate decisions, pilot gates) | Sum of `hours`; Casey steps listed on P01 | |
| Run cost (monthly) | about USD 18: hub Planka pod (about 0.25 vCPU / 384 MiB on the existing node pool) about 6; `mcp-gdrive` pod about 5; producer CronJobs and the sweep about 1; bounded turns about 3 per active spoke (two turns a day at about USD 0.05); mention e-mail within the existing Mailgun plan; Cloud SQL database on the existing instance 0 | Existing instance and node pool absorb the pods; LiteLLM budget-lane pricing | Tenant monthly budgets unchanged (`budgets.monthlyUsd`) |
| Cost avoided or removed | Legacy supervision: 69% of the legacy spoke's spend (USD 243 of 351 over 20 days) was a 10-minute LLM watchdog that found nothing; the sweep costs zero model calls when quiet | PRD v0.2 §1 | |

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| Hub Planka needs Casey steps and two chart changes; the board sits on canary meanwhile | high / low | H01 is the first Ready card; canary is the platform's own test spoke; migration script keeps card ids in the JSON block |
| Carlos's Planka writes prompt (`byTier.write: ask`) until the hub pack policy changes | high / medium | P01 asks Casey; until then Carlos reads the board and posts; the coordinator moves cards |
| Per-persona identity (C13) touches the gateway signature format | medium / high | v2 signature added beside v1; tenants without personas keep v1; tests for both; rollback = policy without `personas` |
| Bounded turn has no hard USD stop | medium / medium | timeout + tools + budget lane + read-back; two recoveries then Human Review; weekly cost line in the digest; `sweep.mode: report` as the off switch |
| Planka 2.1.1 mention e-mail behaviour differs from expectation | low / medium | C14 verifies with a probe before R3; fallback is the sweep's `HUMAN_NO_MENTION` chat post |
| `mcp-gdrive` credentials and Google OAuth take Casey time | medium / medium | SharePoint works today; C24 in R2 so it lands before R3; pilot 1 (dashboard) needs no Drive document until P1 |
| Skill retirement (C04) breaks a tenant pack that inherited `project-planning` | medium / medium | compose and validate every tenant pack in CI; canary pin first, tenants after soak |
| Runner `llm` kind (C62) is the largest card | medium / high | `edit` tasks carry R3; `llm` is R6; the hard stop is the LiteLLM key, not the coder CLI |
| Rollback in general | | Every unit is a PR: revert PR; fleet pins swap back; module hooks are idempotent |

Open questions for a human (decision-blocking only): (1) P01: allow Carlos `write` on `planka-*`
tools in the hub pack (or keep `ask`)? (2) Does Brightwire have a Microsoft tenant for SharePoint as
a stop-gap, or do we hold R3 document cards for `mcp-gdrive`? (3) O2 confirmation: two recoveries
before Human Review.

## 9. Sources

- earlier axle PR — docs(prd): spoke project workflow PRD (v0.1)
- earlier axle PR — docs(prd): spoke project workflow PRD v0.2
- earlier axle PRs — tenant-scoped runners, wiki review and auto-merge, spoke wiki
- earlier axle PR — read-only repository access for hub personas and the planning-PR class; plan and PRD templates
- `ADR-006` — operating model (seats, stages, hard limits)
- `brightwire-ai/axle:docs/operations/fleet-operations-guide.md` — §5, §6, §9, §13, Appendix A
- `brightwire-ai/axle:docs/templates/plan-template.md` — this document's shape
- `brightwire-ai/axle:services/mcp/planka/src/tenants.ts` — `<slug>__URL` override, per-slug isolation
- `brightwire-ai/axle:services/mcp/planka/tools.yaml`; `charts/axle-hub/files/mcp/planka/tools.yaml` — tiers, `credentials.keys`
- `brightwire-ai/axle:services/governed-gateway/src/{auth,policy,signing,jwt}.ts` — tenant resolution, per-tenant servers, signature
- `brightwire-ai/axle:services/control-api/src/{runners,reviews,directives,jwt,server,app,scopes,tokens,hooks,chat}.js` — routes and sweeps
- `brightwire-ai/axle:services/sidecar/src/{mcpjwt,directives,cron,overlay}.js` — loopback proxy, directive manifest
- `brightwire-ai/axle:services/runner/src/runner.mjs` — edit-only tasks
- `brightwire-ai/axle:modules/planka/module.yaml`, `modules/planka/chart/templates/{deployment,secrets}.yaml` — Planka 2.1.1, no SMTP, SecretStore
- `brightwire-ai/axle:charts/axle-platform/templates/_helpers.tpl`; `charts/axle-spoke/{values.yaml,templates/configmaps.yaml}` — hub mode, egress selectors, `mcp.local.json5`
- `brightwire-ai/axle:services/pulse/lib/datasets/{publish,resolve,manifest}.ts`; `schemas/pulse-dataset.v1.json`
- `brightwire-ai/axle:docs/runbooks/{module-authoring,platform-mail,spoke-wiki,pulse-tenant-content,agent-memory}.md`
- `your-org/fleet-repo:hub/values.yaml`, `hub/agents-values.yaml`, `bootstrap/hub-agents.yaml`, `bootstrap/hub-chat.yaml`, `versions.yaml`, `spokes/{brightwire,canary}/modules.yaml`, `docs/migration/casey-actions.md`
- `your-org/packs-repo:hub/pack.yaml`, `spoke-base/pack.yaml`, `schemas/pack.schema.json`, `spoke-base/skills/project-planning/SKILL.md`, `tools/eval-skill.sh`
- `docs/status/2026-09-21-phase6-hub-agents.md`, `docs/status/2026-09-21-product-wiki.md` — hub agents and wiki loop as built

## Implementation status

- 2026-09-21 — P0 research done (a–g); plan drafted (revised after P0) in an earlier axle PR; board `Spoke project workflow v1` created on the canary Planka with 32 cards and the EPIC; C10 started: earlier axle PR (mcp-planka URL credential), earlier fleet PR (tenant `hub`, writes on, Carlos's MCP entry), earlier packs PR (hub 0.1.5 `planka/*`); `int--planka--hub--*` secrets pending Casey (P01); Carlos posted the kickoff to hub town-square.
