# Hub gateway consolidation: product requirements

| Field | Value |
|---|---|
| Status | v0.2 ACCEPTED 2026-10-20 by Casey. HC-D1 through HC-D10 stay accepted as of 2026-10-09 12:06 PM CT. HC-D11 through HC-D23 are accepted as recommended; HC-D11 amends D5 (section 6.2). Nothing in this document is applied to a cluster. Archive still waits for the 48-hour readout (HC-D8, HC02) |
| Author | Hub-admin assistant, 2026-10-09; v0.2 revision 2026-10-20 |
| Critic | Reviewer seat, a different model family, on the class a pull request |
| Plan | [hub-consolidation-plan.md](../plan/hub-consolidation-plan.md) |
| Date | 2026-10-20 (v0.1 accepted 2026-10-09) |
| Cost estimate | v0.1: about USD 250 of agent spend, cap USD 375, plus about 3 hours of hub-admin time. v0.2 adds the distillation, the projection chart, and the hub-base pack: about USD 100 to 170 more, cap USD 150 to 255 (plan section 7). Run: a lower hub-agents bill; the size of the drop is an assumption until persona tags exist (section 9) |
| Parent | [Gateway templates PRD](gateway-templates-prd.md) (seven seats, one fronted; an earlier change); ADR-009; [Model matrix PRD](model-matrix-prd.md) D1–D12, with D4 revised as stated in section 6 |
| Companions | `your-org/packs-repo:hub/pack.yaml` 0.3.18, `spoke-base/pack.yaml`; `your-org/fleet-repo:hub/agents-values.yaml`, `hub/values.yaml`, `bootstrap/values/hub-boards.yaml`, `policies/delegation.yaml`, `policies/merge-classes.yaml` |

The hub gateway keeps one chief of staff (`main`) that delegates, plus `engineering` and `reviewer`. That is the spoke template's triad. The four backplane seats and the unbound `oauth-pilot` agent are removed. Their work moves to a skill on `main` or `engineering`, a scheduled job on `leaf` or `default` that wakes `main` only for a decision, a Control API job with no model call, or it is dropped. `main` does not do the work.

## 1. Problem and goals

The gateway-templates programme (2026-09-29 to 2026-10-01) rebuilt the hub as seven seats with one chat account: `main`, `sonya-support`, `mateo-reliability`, `diego-deployment`, `miguel-model-ops`, `engineering`, `reviewer` (GT09, GT10, GT12; HR01 O1–O4). An unbound `oauth-pilot` agent on the same gateway makes eight. The hub admin now wants the hub to look like the spoke template: one chief of staff, an engineering seat, a reviewer seat.

Cost made the roster urgent. Over about 36 hours on 8–9 October 2026 the `hub-agents` LiteLLM key spent about USD 650, almost all of it on kimi-k3 through the alias `litellm/default`. Persona attribution on that spend is `unattributed`. Every declared hub cron names `litellm/default` or inherits it, and the chart runs heartbeats on the same alias. A standing seat pays for its crons, its heartbeat, and its context whether or not a human asked for anything.

| Goal | Evidence of success |
|---|---|
| G1 Spoke shape | The hub pack lists three personas: `main` (fronted), `engineering` and `reviewer` (backplane). `openclaw agents list` on the hub shows those three and no `oauth-pilot`. One chat binding remains |
| G2 Main delegates | `main` has no standing drain. Approvals inside `policies/delegation.yaml` stay on `main`. Code, pins, diagnostics that need a change, and wiki rewrites go to `engineering`. Review goes to `reviewer` |
| G3 Recurring work is cheap or free of a model | The green path of fleet health and the spoke diagnostic is a Control API job with no model call. Jobs that still need a model run on `litellm/leaf` or `litellm/default`, isolated, light context, and wake `main` only when a decision is required |
| G4 Spend is visible by persona before anyone is archived | A 48-hour `GET /api/tenants/hub/spend` readout groups the `hub-agents` key by persona and by job. The archive card does not start until that readout is on the board |
| G5 Reversible | Removed workspaces sit under `archive/personas/<label>/` after a backup. Tokens are revoked, not deleted from the audit log. A revert of the pack pin and the fleet pull request plus a restore of those trees brings the seats back |
| G6 Same rule for every enterprise | Board text says "hub admin". Seat ids are the template. Display names stay an overlay |

## 2. Current state (verified)

Read 2026-10-09. Pack source is agent-packs `main` `631e4df` (hub 0.3.18). The fleet pin is still hub pack 0.3.17 (`your-org-fleet:hub/agents-values.yaml`). Model-matrix files on axle `main` still record the earlier coder pin; section 6 follows the hub admin's revision of D4.

| Area | Today | Source |
|---|---|---|
| Hub roster | Seven pack seats. `main` is the only `surface: fronted`. The other six are backplane. Display names are an installation overlay, not the template | `your-org/packs-repo:hub/pack.yaml` personas |
| Eighth agent | `oauth-pilot` is an unbound secondary, created by an overlay patch, not by the pack. It has its own auth store. Desired chain: subscription OAuth, then `litellm/Auto` | `your-org/fleet-repo:docs/pilots/hub-oauth-models.md` |
| Spoke shape | `main`, `engineering`, `reviewer`. `main` may spawn only those two. One declared cron (`wiki-upkeep` on `main`) | `your-org/packs-repo:spoke-base/pack.yaml` personas, crons |
| Chat | One Mattermost account, bound to `main`. Specialist bot tokens are not synced. GT11 deactivated the specialist bots on 2026-09-30 | `your-org-fleet:hub/agents-values.yaml` `secrets.extra`, `bindings`; `docs/status/2026-09-30-hub-rebuild.md` |
| Crons the pack declares (0.3.18) | Seven isolated light-context jobs. Five name `litellm/default`. Wiki upkeep is on `mateo-reliability` in source; the 2026-09-30 status note recorded it on `engineering` under the pin that was live then | `agent-packs:hub/pack.yaml` `crons`; `docs/status/2026-09-30-hub-rebuild.md` |
| Heartbeat | Chart `heartbeatModel: litellm/default`. Ambient heartbeat owner is `main` (`systemAgentId`). The 2026-09-30 note listed `heartbeat-main`, Memory Dreaming, and `skill-collection-review-*` jobs, and no support-triage cron | `brightwire-ai/axle:charts/axle-spoke/values.yaml`; `docs/status/2026-09-30-hub-rebuild.md` |
| Models | Pack primaries are `litellm/default` except `reviewer` (`litellm/gemini-2.5-pro`). Fleet comment: hub persona overlay is subscription OAuth, then OpenAI, then `litellm/default`. Chart catalog `default` is sized for kimi-k3. Runner `llm.model` is the alias `default` | `agent-packs:hub/pack.yaml`; `your-org-fleet:hub/agents-values.yaml` `gateway.models`; `your-org-fleet:hub/values.yaml` `controlApi.runners.llm` |
| Alias policy | Accepted 2026-10-08: `default` glm-5.3 → deepseek-v4-pro → gemini-3-flash; `leaf`, `planner`, `reviewer` as in that PRD. D4 in that PRD pins `coder` at claude-opus-5-high. The hub admin has since revised D4 to glm-5.3 → deepseek-v4-pro → gemini-3.8-flash. Per-message routing stays off | `docs/prd/model-matrix-prd.md` D1–D12; this document section 6 |
| Spend attribution | `byPersona` is `unattributed` on the fleet aggregate because daily aggregates have no end user. Spend logs would attribute `agent:<id>`, but the plugin default tag is `agent:unknown`, and `spend.js` treats `main`, `cron`, `heartbeat`, and `subagent` as not a persona | `docs/runbooks/tenant-spend.md`; `services/control-api/src/spend.js` `NON_PERSONA_TAGS`; `plugins/litellm-end-user/dist/index.js` `DEFAULT_TAG` |
| Delegation bounds | Agents may approve `budget`, `persona`, `module-optin`, `integration` (already-connected tool grant), `pack-pin` (roster canary only), `seat-activation` (listed departments, canary only, 5 personas). `policy` and `site-publish` are never delegated. The file does not name a seat | `your-org-fleet:policies/delegation.yaml` |
| Who may approve | Pack: `main` and `sonya-support` both `mayApprove` budget, persona, module-optin, seat-activation. `main` spawn targets are the six other seats | `agent-packs:hub/pack.yaml` `delegation` |
| Tokens | One hub-agent secret per pack persona, env `AXLE_CONTROL_API_TOKEN_<PERSONA>`. No token is declared for `oauth-pilot`. Role → scope map is `scopes.js`. `directives:archive` is on the `admin` role; the gateway-templates PRD reserved the archive directive for the hub token | `your-org-fleet:hub/agents-values.yaml` `secrets.extra`, `extraEnv`; `services/control-api/src/scopes.js`, `tokens.js` |
| Planka | Identities and project managers: the seven pack ids. `main` is the existing user behind the tenant key. `coding-agent` is admitted on the governed gateway and is not an OpenClaw persona. Model-matrix D12 names the model-ops seat as board owner | `your-org-fleet:bootstrap/values/hub-boards.yaml`; `hub/values.yaml` `governedGateway.tenants.hub.personas`; `docs/prd/model-matrix-prd.md` D12 |
| Memory archive | `archive-personas` backs up, then compose-config moves the named workspaces (and sessions unless refused) under `archive/personas/<label>/`. `resetRoster` would also move the roster file. `auth-profiles.json` stays. Hub precedent: `archive/personas/gt12-2026-09-30` | `docs/runbooks/agent-memory.md` 5.1; `services/sidecar/src/handlers.js` `archivePersonas` |
| Merge colour | Fleet `hub/**` is class b. Fleet `bootstrap/**` and `policies/**` are core. Agent-packs `*/pack.yaml` is class b. Axle `docs/**` and agent-packs `*/skills/**` are class a. Class b and core need the hub admin; class a needs the reviewer. This pull request's files are class a | `your-org-fleet:policies/merge-classes.yaml`; `docs/prd/governance-policy-prd.md` 4.2 |
| Quiet restart | A gateway pin merges only into a quiet gateway. `tools/gateway-quiet.sh` | `docs/operations/fleet-operations-guide.md` §6; `tools/gateway-quiet.sh` |

### 2.1 Declared hub crons (pack 0.3.18)

| Job | Seat | Schedule (UTC) | Model in the declaration |
|---|---|---|---|
| `hub-fleet-health` | `mateo-reliability` | minute 7, every hour | `litellm/default` |
| `hub-diagnostic-nightly` | `mateo-reliability` | 06:00 | `litellm/default` |
| `hub-spoke-diagnostic` | `mateo-reliability` | 06:15 | `litellm/default` |
| `hub-harness-review` | `miguel-model-ops` | 06:30 | undeclared (inherits the budget lane, which is `litellm/default`) |
| `hub-cost-review` | `mateo-reliability` | Monday 07:00 | `litellm/default` |
| `hub-contract-weekly` | `main` | Monday 07:30 | `litellm/default` |
| `hub-wiki-upkeep` | `mateo-reliability` | 13:00 daily | undeclared; timeout 1800 s |

There is no declared cron for the request queue. The 2026-09-30 status note already recorded that gap.

### 2.2 Reality check, 2026-10-20

The cut has not happened. v0.1 was accepted on 2026-10-09 and no later card has archived a seat, revoked the four tokens, or pinned a triad pack. This subsection is the hub admin's observation on 2026-10-20, checked against the repo as of axle `dae2666`. It is not a live cluster query.

| What is still true | Evidence |
|---|---|
| `main`, `diego-deployment`, and `mateo-reliability` still run card turns on the hub gateway | The fast path and the sweep issue `run-turn` for a board persona a comment names (`docs/runbooks/project-fast-path.md`). Those three ids are still seats, so a mention or an owned card still starts a turn. Hub-admin observation, 2026-10-20 |
| Specialist Mattermost bots stay deactivated | GT11, 2026-09-30: `sonya-support`, `mateo-reliability`, `diego-deployment`, `miguel-modelops`, `gabriela-governance`. `carlos-admin` stayed (`docs/status/2026-09-30-hub-rebuild.md`) |
| One gateway chat binding | `carlos-admin`, persona `main` |
| Seat models are the live chain, not only the v0.1 alias ladder | An earlier platform change copies each pack seat's `model` at boot. The sidecar then leads every planning seat with `xai/grok-4.7`, then `openai/gpt-5.6-sol`, then that LiteLLM tail. `engineering` and sub-agents stay on `litellm/default` (`docs/architecture/models-and-litellm.md`, `services/sidecar/src/modelchain.js`). A card turn sends model `agent`, which means this chain. Flagged as HC-D11 against D5 |
| Mention router is in the tree and off | Earlier platform change, ADR-011. Chart `mentionRouter.enabled` is false |
| Shared palace was not moved | GT12 left `mempalace/palace` in place. A MemPalace memory programme (v0.8, 2026-10-20) now owns conversation backfill and the curator. This cut does not mine sessions and does not move the palace |

`gabriela-governance` is a deactivated bot from before hub pack 0.2.0, when that seat became `reviewer`. She is not one of the five ids this cut archives. Her pre-rebuild notes are already under `archive/personas/gt12-2026-09-30`. This draft does not open that label again.

#### Target Mattermost account matrix

Usernames are this installation's. A future hub binds different handles through fleet values (HC-D19). The pack does not contain them.

| Account | Kind | Target role | This cut |
|---|---|---|---|
| `carlos-admin` | Bot bound to gateway persona `main` | The one chat account. Chief of staff. `hubMattermost.personaAccounts` for `main`. Mention-router persona route when the fleet enables it | Keep. Already the only connected gateway bot |
| `axle-control` | Control API service bot. Token `platform--control-api--MATTERMOST_BOT_TOKEN` | Sweep posts, failure notices, and other system notices. The mention router reads posts and `GET /users/me` with this token. Owns the Mattermost outgoing webhook that delivers channel posts to `POST /api/hooks/mattermost` (ADR-011). Not a gateway persona. The webhook token is a different secret | Keep. The router stays off until the fleet enables it |
| `hub-admin-assistant` | User for the hub admin assistant (Grok Bot) | Mention-router webhook target. Axle MCP write authorship when the assistant token is mounted. Relays a reply for any hub seat with no Mattermost account. Listed in `mentionRouter.ignoreUsernames` so its own posts do not route | Keep. Not a pack persona |
| `casey` | Human | Hub admin. Red merges, break-glass, and the decisions in section 10. Allowlisted author on mention-router rules, not a route target | Keep |
| `diego-deployment`, `mateo-reliability`, `gabriela-governance`, `miguel-modelops`, `sonya-support` | Specialist bots. GT11 recorded `miguel-modelops` (one word) and `gabriela-governance` | None | Stay deactivated. HC09 confirms both spellings of the model-ops bot. Deletion is X3 and is not this cut |
| `hub-mm-admin` | Local-password `system_admin` | No credential in Secret Manager, the chart, or `secrets.extra` | Not a persona. HC-D14 recommends writing it down as break-glass. Deactivation is a later explicit OK |
| `engineering`, `reviewer` | No Mattermost users | Backplane. Replies relay as `hub-admin-assistant` | Create no bots |
| `oauth-pilot` | No binding | Dropped with the overlay entry | Create no bot |

## 3. P0 preliminary research

### 3.1 Questions this PRD depends on

| # | Question | Answer (with source) | Status |
|---|---|---|---|
| Q1 | Does the spoke template already have the target shape? | Yes. Three ids, one fronted, `main` spawns only `engineering` and `reviewer` | answered |
| Q2 | Are the specialist Mattermost bots still connected? | The fleet syncs only the `main` bot token. GT11 deactivated the specialist bots. Confirm on the card; do not recreate them | answered, confirm on HC09 |
| Q3 | Which live jobs call a model, and on which seat? | Pack declarations are section 2.1. Hand-made jobs and Dreaming are not in git. HC02 reads the live list before anything is archived | blocked on HC01–HC02 |
| Q4 | Why is `byPersona` empty? | Fleet aggregates have no end user. The plugin's default tag is `agent:unknown`. The spend parser drops `agent:main` | answered |
| Q5 | Can a subset of personas be archived without reseeding `main`? | Yes, if `personas` lists only the removed ids, `resetRoster` is false, and `palace` is false. The pack that no longer contains those ids must already be the image that boots, or compose-config reseeds them | answered |
| Q6 | Does `delegation.yaml` name Diego or Sonya? | No. Bounds stay. The executor is the skill, which moves to `engineering` | answered |
| Q7 | Where does the subscription OAuth chain live? | The pilot doc puts it on `oauth-pilot` only. The fleet agents file comments that every hub persona overlay uses that chain ahead of `litellm/default`. Accepted HC-D3: list `main`'s profiles before logout, and sign `main` in first if they are missing. That check is a step on HC07, not an open decision | answered |

### 3.2 What was read

- `your-org/packs-repo:hub/pack.yaml` (0.3.18) — seven seats, skills, scopes, tools, spawn targets, seven crons.
- `your-org/packs-repo:spoke-base/pack.yaml` — triad, spawn targets, one wiki cron on `main`.
- `your-org/fleet-repo:hub/agents-values.yaml` — pin 0.3.17, one bot, seven token secrets, `oauth-pilot` egress class, `maxPersonas: 20`, Planka persona clients, `agentToAgent` allow-list, heartbeat model, OAuth comment.
- `your-org/fleet-repo:hub/values.yaml` — governed-gateway hub personas including `coding-agent`; runner model alias `default`; reviewer key alias `reviewer`.
- `your-org/fleet-repo:bootstrap/values/hub-boards.yaml` — Planka identities and managers.
- `your-org/fleet-repo:policies/delegation.yaml` — approval bounds, no seat names.
- `your-org/fleet-repo:policies/merge-classes.yaml` — class a / b / core.
- `your-org/fleet-repo:docs/pilots/hub-oauth-models.md` — how `oauth-pilot` was created and how it rolls back.
- `brightwire-ai/axle:docs/prd/gateway-templates-prd.md`, `docs/plan/gateway-templates-plan.md` — GT09, GT10, GT12, HR01 O1–O4.
- `brightwire-ai/axle:docs/prd/model-matrix-prd.md`, `docs/plan/model-matrix-plan.md` — aliases, D4 as accepted, D12 ownership.
- `brightwire-ai/axle:docs/runbooks/agent-memory.md` 5.1, `docs/runbooks/tenant-spend.md`, `docs/status/2026-09-30-hub-rebuild.md`.
- `brightwire-ai/axle:services/control-api/src/scopes.js`, `tokens.js`, `spend.js`; `plugins/litellm-end-user/dist/index.js`; `services/sidecar/src/handlers.js` `archivePersonas`.

### 3.3 Exit

plan_ok. HC-D1 through HC-D23 are accepted (section 10). The 48-hour spend split (Q3, HC02) still blocks the archive. Listing `main`'s OAuth profiles is the accepted HC-D3 step on HC07. HC-D11 is the accepted amendment to D5.

## 4. Users and scenarios

- **Hub admin, in hub chat.** Talks only to `main`. Asks for a fleet change. `main` files or updates a card and delegates. The hub admin merges red pull requests and ratifies model pins.
- **A spoke filing a request.** The queue is drained by a scheduled job. Anything inside the delegation bounds is approved by `main`. Anything outside becomes needs-human for the hub admin. No support seat sits in the middle.
- **Engineering.** Receives code, pack, pin, onboarding, commissioning, hibernation, and seat-activation work from `main`. Briefs runners. Never approves a request. Never reviews its own pull request.
- **Reviewer.** Reviews plans, PRDs, and runner pull requests. Never implements. The review alias is not raised by `main` and is not auto-escalated.
- **A scheduled job.** Reads telemetry or the request list on `leaf`, or with no model at all. All-clear: no message to `main`. An exception: one short packet to `main`, which decides.

## 5. Requirements

### 5.1 Where each removed seat goes

| Seat | Keep | Moves to | Drop |
|---|---|---|---|
| `sonya-support` | Request approvals inside current bounds, on `main` (already `mayApprove`) | `support-triage` and `support-sso-password-reset` become skills on `main`. A `leaf` job lists the queue and wakes `main` only for a decision or a known-fix miss. The leaf job does not approve | Duplicate `mayApprove` on this seat. No new bot. No standing session |
| `mateo-reliability` | `directives:restart` stays on `main` (admin). Restarts are a decision | Fleet health, hub diagnostic, and spoke diagnostic become a Control API job with no model call on the green path. A `leaf` summary runs only when the job cannot classify. `incident-commander` is a skill on `main`, used when that job escalates. Diagnostic skills (`fleet-health`, `hub-diagnostic`, `k8s-fault-tree`, `openclaw-diagnostics`) are available to `engineering` when `main` delegates a fault. Wiki upkeep moves to `engineering` on `litellm/default` | Hourly persona turn that only reports green |
| `diego-deployment` | Delegation bounds for `seat-activation` and `pack-pin` unchanged | Skills `spoke-onboarding`, `openclaw-gateway-update`, `module-deploy-commissioning`, `spoke-hibernation`, `seat-activation` move onto `engineering`. `pack-authoring` and `github-agent-lifecycle` are already on `engineering`. Engineering's token gains the deployment scopes those skills use, not `requests:approve` | A standing release seat. Pins stay pull requests |
| `miguel-model-ops` | Model pins still move only by a fleet pull request the hub admin merges. `policy` stays outside agent approval | Model matrix board owner becomes `main`. `engineering` builds. `reviewer` reviews packets. `harness-review` becomes a `leaf` job that files one card and does not open a pull request. `cost-review` and `model-perf-audit` become a weekly `leaf` report; a policy pull request happens only after `main` delegates it to `engineering`. `llmproxy:reconcile` stays with `main` (admin), not with `engineering` | Nightly persona session. Discovery cron proposed on this seat in the model-matrix plan is not cut onto a removed seat |
| `oauth-pilot` | Subscription OAuth stays ahead of LiteLLM on `main`'s own chat turns. The egress class those hosts need stays | Nothing. It was a test agent | The overlay entry, after its OAuth profiles are logged out and HC-D3 confirms `main` still has its own profiles. Fallback for delegated work is an alias, never `litellm/Auto` |

`coding-agent` stays. It is the runner's Planka identity, not a gateway seat.

### 5.2 Functional

| # | Requirement | Priority | Acceptance |
|---|---|---|---|
| F1 | Hub pack roster is `main`, `engineering`, `reviewer`. `main` spawn targets are `engineering` and `reviewer` only. `surface: fronted` only on `main` | must | Pack validator passes; one fronted persona |
| F2 | Section 5.1 dispositions are the skill lists and the cron list. No removed id remains in a cron `agent` field | must | `pack.yaml` crons name `main`, `engineering`, `reviewer`, or no persona (a Control API job is not a pack cron) |
| F3 | `delegation-tiers` states the model rule in section 6. The skill is the spoke-base skill, so every gateway inherits the rule at its next pack pin. This PRD does not roll spokes | must | Fixture covers: role alias, one-tier raise with a reason, two-failure escalation, no per-message router |
| F4 | Persona spend is visible on the spend-log route: `agent:<seat id>` including `main`, plus `job:<declaration key>` for scheduled work | must | A fixture row for each tag lands in `byPersona` or `byJob`; `agent:unknown` does not |
| F5 | Archive uses `archive-personas` for `sonya-support`, `mateo-reliability`, `diego-deployment`, `miguel-model-ops`, `oauth-pilot` only. `resetRoster: false`, `palace: false`, `sessions: true`, `requireBackup: true`. The new pack image is already what will boot | must | Audit row names the label; `main`, `engineering`, and `reviewer` workspaces are not in that directory |
| F6 | Tokens for the four pack seats are revoked after the gateway no longer references their secrets. Engineering is re-minted with the added deployment scopes and without `requests:approve`. `oauth-pilot` has no token to revoke | must | Token list shows the four revoked and engineering's new row; secret names follow `tokens.js` |
| F7 | Planka users for the four seats are deactivated, not deleted. They leave the identity list, the manager lists, the persona-client list, and `governedGateway.tenants.hub.personas`. Model matrix owner on the board is `main` | must | A card comment still shows the old author; the four users cannot call the API |
| F8 | Mattermost: confirm the specialist bots stay deactivated. Do not create a bot for `oauth-pilot`. The `main` bot stays | must | One connected bot |
| F9 | Fleet `hub/**` and `bootstrap/**` changes merge only while `tools/gateway-quiet.sh` reports the hub quiet, outside the hub admin's working hours | must | The pull request body records the quiet check |
| F10 | Rollback is a revert of the pack pin and the fleet pull request, a re-mint of the revoked tokens (revoke is not undone), and a move of the archive trees back, then one quiet restart | must | The runbook steps are on the card before the archive runs |

### 5.3 Non-functional and out of scope

| # | Requirement | Priority | Acceptance |
|---|---|---|---|
| N1 | `policies/delegation.yaml` bounds do not widen. `policy` and `site-publish` stay human. Canary-only pack-pin and seat-activation stay canary-only | must | Diff of that file is empty |
| N2 | No persona token issues `archive-personas` for this cut. The hub token does | must | Audit actor is the hub token |
| N3 | Layering: packs name no tenant, hostname, project, or credential | must | Pack validator |
| N4 | This PRD's pull request changes docs only. No cluster, no token, no board write | must | Diff is `docs/**` plus the guide link |
| X1 | Spoke rollouts, department packs, and customer seat lists | | |
| X2 | A new premium model alias, or turning on per-message auto-routing | | |
| X3 | Deleting Planka users, Mattermost users, or Secret Manager secrets in the same change as the archive | | |
| X4 | Rewriting the accepted model-matrix PRD's history. D12's owner change is an amendment noted on that plan, not a silent edit of the decision table | | |
| X5 | Mining retired sessions into the live palace, retagging drawers, or deleting drawers. The MemPalace memory programme owns conversation backfill. This cut leaves the palace where it is | | |
| X6 | Deactivating or deleting `hub-mm-admin`, and deleting specialist Mattermost users, in the same change as the archive. HC-D14 and HC-D20 | | |

### 5.4 Memory and archive

Accepted D6 stands: archive the five removed ids, leave `main`, `engineering`, and `reviewer` in place, and do not move the shared palace or the roster file (`palace: false`, `resetRoster: false`). v0.2 adds the distillation and the way the three remaining seats read what was archived. The procedure is plan section 4.6. The runbook is `docs/runbooks/agent-memory.md` (5.1, 9.1, 9.2, 9.6). The precedent is GT12 (`docs/status/2026-09-30-hub-rebuild.md`): one directive, label `gt12-2026-09-30`, and a second directive 23 minutes later (`fd565946`, label `hub-rebuild-2026-09-30`) that archived the just-reseeded full roster, including `main`. This cut issues one directive, for the five ids only.

Distillation happens while the five workspaces are still on the gateway, before `archive-personas`. Engineering drafts one note per persona. The reviewer reviews it. The hub admin accepts it. Only the accepted lines are written. A credential-shaped string is redacted (runbook 9.6) and is not copied. Pack skills move by the pack pull request in section 5.1. The distillation note points at the skill. It does not paste `SKILL.md` into `MEMORY.md`.

| Persona | Workspace memory and notes | Skills | Planka | Palace drawers |
|---|---|---|---|---|
| `sonya-support` | Queue practice, known fixes, and identity-tier notes that are still true go to `main`'s `MEMORY.md` as pointers, with the detail in a dated `memory/` file. A platform fact goes to a doc pull request (runbook 9.1) | `support-triage` and `support-sso-password-reset` to `main`. `hub-fleet-comms` is already on `main`. `agent-security-hardening` stays on `reviewer` | Open cards reassigned to `main` before HC08. Comment history stays on the deactivated user | Still-true drawers re-filed by `main` into the live palace's `facts` wing. The text names the source drawer id and the retired seat |
| `mateo-reliability` | Incident notes still open go to `main`. Diagnostic procedure that is still true goes to a runbook pull request. Wiki-scribe notes go to `engineering` | Diagnostic skills to `engineering` for a delegated fault. `incident-commander` to `main`. Wiki upkeep to `engineering` (HC-D5) | Open reliability and wiki cards reassigned to `engineering` or `main` as the disposition says. History stays | Same re-file rule. Restart judgment stays with `main`. It is not copied into `engineering`'s notes as an approval |
| `diego-deployment` | Onboarding, commissioning, hibernation, and seat-activation notes that are still the procedure go to `engineering` | The five procedure skills to `engineering`. `pack-authoring` and `github-agent-lifecycle` stay where they already are | Open deployment cards reassigned to `engineering`. `main` remains the approver | Same re-file rule, filed by `main`, attributed to `engineering` in the text |
| `miguel-model-ops` | Catalogue and cost notes that are still the pin go to the model-matrix docs as an amendment line, not a long `MEMORY.md`. Open decisions go to `main` | `harness-review`, `cost-review`, and `model-perf-audit` become the leaf jobs in section 5.1. `mcp-tool-description-testing` stays a skill `engineering` can run | Model matrix owner becomes `main` (HC08). History stays | Same re-file rule. Policy text stays a fleet pull request |
| `oauth-pilot` | Confirm the workspace has no durable note worth keeping. Copy nothing from `auth-profiles.json` (HC-D3) | None | Not a Planka user | If a drawer names this id, leave it. Do not re-file a token, a profile, or a host list |

`main` is the only seat that writes distilled drawers. The P0 spike on 2026-10-20 found that a MemPalace stdio child holds the writer lease until it exits, so a second seat's `add_drawer` is refused (`docs/status/2026-10-20-mempalace-p0-spike.md`). The MemPalace programme's HTTP writer (its D14) is not a dependency of this cut. One `main` session files the accepted drawers, then exits.

Raw archive, after distillation is accepted:

| Item | Choice |
|---|---|
| Move | `archive-personas` for the five ids. Label `hub-consolidation-<date>`. `sessions: true`, `palace: false`, `resetRoster: false`, `requireBackup: true`. One directive id. A second label is a failed card, not a retry |
| PVC location | `archive/personas/hub-consolidation-<date>/` with `ARCHIVE.json`. The gateway does not see this tree. The sidecar does (`/state/archive`, runbook 5.1) |
| Backup | The required backup object is a `hub/state-` object in the hub backup bucket. Lifecycle is the existing rule: live `hub/state-` objects older than `backup_retention_days` (default 30) become noncurrent, and the hub bucket keeps 10 newer versions (`docs/status/2026-09-20-hub-bootstrap.md`). The PVC tree is the copy this plan keeps |
| Retention | Keep the PVC archive until a later deletion decision. This cut does not start a delete clock. Runbook 9.2's backup window applies when a later pull request deletes a legacy tree. That pull request is X3 |
| Searchable projection | Today's directive only moves trees under `archive/personas/`, which the gateway cannot read. HC07a teaches the compose-config archive block to also copy the five workspaces' markdown to `workspace/main/retired/<label>/<id>/` in that same boot. The directory name comes from the archive label, so the chart stays free of this installation's name. A boot with no archive request does not copy. Every markdown file gets the runbook 9.2 legacy banner, with source `hub-consolidation` and the date. `gateway.memory.search.extraPaths` includes `retired`, so `main`'s memorySearch indexes it. One copy. Not a copy in `engineering` and another in `reviewer`. HC07a checks that a seat with no `retired/` directory still finishes its memory index; if a missing directory is an error, those seats get an empty directory and still no file copy |
| Redaction | Runbook 9.6 sweep on the projection before the index rebuild. Sessions are not projected. They can hold tool output |
| Index | `ARCHIVE.json` (ids, paths, counts), the status note `docs/status/<date>-hub-consolidation-archive.md` (label, backup object name, distillation links, projection path, file counts), and `main`'s memorySearch index. No secret values in the note |
| Sessions and the MemPalace programme | This cut does not run `mempalace mine`. Retired session files sit under the archive label. The MemPalace hub backfill (that plan's P3) is the job that may later file them into the live palace's `conversations` wing, with the retired id as the agent, after redaction. The status note records the path for that job |

How the three seats query:

| Seat | Raw files | Distilled notes | Palace |
|---|---|---|---|
| `main` | `memory_search` and `memory_get` on `retired/<label>`. The status note via `docs_read` | Its own `MEMORY.md` and `memory/` | `mempalace_search` on the live palace. Retired-seat drawers are quoted with the seat id |
| `engineering` | No second copy. A raw-file question goes to `main` by `sessions_send`, or the seat reads the status note | Its own `MEMORY.md` for the lines distilled to it | Same live palace. Hub mode stays the MemPalace programme's `open` (that PRD's D12). This cut does not change it |
| `reviewer` | Same as `engineering` | Its own `MEMORY.md` | Same live palace |

Rollback of memory, separate from the roster rollback in F10:

- Revert the distillation pull requests. The surviving seat removes the dated note it added. The archive trees are not overwritten with the distilled text.
- Drawers `main` re-filed stay. The status note marks them superseded. Deleting drawers is X5. Image 3.10.0 has no retag. `kg_supersede` arrives with MemPalace 3.11.0 and is not this cut.
- Move `archive/personas/<label>/<id>` back to `workspace/<id>` for the five ids only. Remove the projection directory in the same quiet restart. Revert `extraPaths`. Do not issue a second `archive-personas`. Do not set `resetRoster`. Do not include `main`, `engineering`, or `reviewer`.

### 5.5 Hub base pack

A future Axle deployment gets its hub from a reusable pack, the way every spoke gets `spoke-base`. The proposal is `hub-base` in `agent-packs`. It extends `spoke-base` one level, which is the rule `docs/runbooks/pack-authoring.md` already states. The current `hub/` pack is the installation that grew the seven seats. It stays that pack until the hub is pinned to `hub-base` (accepted HC-D12 and HC-D13). This PRD does not create the pack.

`spoke-base` was not opened from the agent-packs repo in this revision (the repo was not available to the session). The shape below is the one recorded in `docs/runbooks/pack-authoring.md`, reviewer-seat PRD R8 and R9, the gateway-templates PRD, `docs/architecture/models-and-litellm.md`, and the MemPalace PRD's description of spoke-base skills. The agent-packs tree is checked again on HC14 before anyone writes the pack.

What `hub-base` defines:

| Piece | Content |
|---|---|
| Triad | `main`, surface fronted, chief of staff, spawn targets `engineering` and `reviewer`. `engineering` and `reviewer` are backplane. `reviewer` does not spawn. Display names are placeholders (`{HUB_OPERATOR}`, `{HUB_CHIEF_HANDLE}`), filled from fleet `pack.placeholders` (runbook 9.3) |
| Seat models | Written on `defaults/agents.local.json5`, which an earlier change copies at boot when `pack.refreshPersonaPolicy` is true. `main` and `reviewer` are planning seats: the pack sets the LiteLLM tail (`litellm/default` for `main`; `litellm/reviewer` for `reviewer` when that alias is in the catalog, otherwise `litellm/default` until the model-matrix pin). The sidecar leads both with the subscription chain. `engineering` is `litellm/default`. The chart pins `gateway.models.coding` after the copy and rejects `seatModelOverrides.engineering`. The pack does not set `subagents.model`. Compose-config removes it, and sub-agents use `agents.defaults.subagents.model`, which is `litellm/default`. This is HC-D11 |
| Skills | Hub procedures from section 5.1. Spoke-base skills (`delegation-tiers`, `recall`, `memory-topology`, and the rest of the base) come from `extends`. They are not copied |
| Crons | Contract review on `main`. Wiki upkeep on `engineering` at `litellm/default` (HC-D5). Queue listing, harness review, and the cost report are leaf declarations that wake `main` only for a decision. Fleet health and the two diagnostics are not pack crons. The pack text points at the Control API job (HC-D6) |
| Mattermost and Planka | The pack says one fronted binding and three Planka identities. Usernames, project ids, and the account matrix in section 2.2 are fleet values |
| Control API jobs | The pack names the job and the green-path outcome. The schedule and the route live in fleet `hub/values.yaml`, because a pack names no tenant (HC-D18) |

Repos and files, when the phases in the plan run:

| Repo | Files |
|---|---|
| `axle` | This PRD and the plan now. `docs/runbooks/pack-authoring.md` gains a "new hub" pointer at HC15. `docs/operations/fleet-operations-guide.md` section 2 changes when the roster is live (existing HC11). No chart change is required for the pack to exist |
| `packs/` | New `hub-base/` (`pack.yaml`, `defaults/personas/{main,engineering,reviewer}/`, `defaults/agents.local.json5`, `skills/`, `fixtures/`). `hub/` is unchanged until HC-D12. `packs/tools/compose-pack.sh` only if HC-D13 allows an installation pack to extend `hub-base` |
| `your-org-fleet` | `hub/agents-values.yaml` (pin, three token secrets, `maxPersonas`, `heartbeatModel`, placeholders, one bot). `hub/values.yaml` (governed-gateway personas, `mentionRouter`, `hubMattermost.personaAccounts`, Control API job knobs). `bootstrap/values/hub-boards.yaml` (three identities and managers). `policies/delegation.yaml` is not in the diff |

Phased work, each phase waiting for the hub admin. Detail and cards are plan section 4.7.

| Phase | Work | Gate | Destructive? |
|---|---|---|---|
| B0 | This draft. Accept or amend HC-D11 through HC-D23 | Hub admin, before any new card | No |
| B1 | Build and sign `hub-base`. Do not pin it | Class b `pack.yaml`. Hub admin merges | No |
| B2 | Point pack-authoring at `hub-base`. Draft the fleet file shape. Do not change the live pin | Class a docs. A fleet draft that touches `hub/**` waits | No |
| B3 | The hub cut already in this PRD: attribution, readout, pack, fleet pull request, quiet merge | HC10, quiet window | The pin restarts the gateway. It does not revoke a token or delete an account |
| B4 | Distillation, then archive, token revoke, Planka deactivate, bot confirm. Separate cards | Each card is already a hub-admin card | Token revoke and Planka deactivate are their own cards. They are not the same change as each other |
| B5 | Later, and only with an explicit OK each time: delete Planka users, delete Mattermost users, delete Secret Manager secrets, delete the PVC archive, deactivate `hub-mm-admin` if HC-D14 chose that | Explicit OK per item | Yes. X3 and X6 stay |

## 6. Decisions and alternatives

| Decision | Chosen | Alternatives rejected and why |
|---|---|---|
| D1 Roster | The spoke triad. `main` delegates | Keep model-ops or reliability as a fourth seat (each standing seat is another context and another cron owner). A single god agent that also codes and reviews (no separation of duties) |
| D2 Recurring work | Control API job when the green path is a read. Otherwise `leaf`, escalating to `main` | Leave the crons on a persona "just in case" (that is the current bill). Run them on `main` (the chief of staff would do the work) |
| D3 Model rule | The role picks the alias. `main` may raise a card one tier with `## MODEL litellm/<alias>` and a stated reason. Two failed attempts (tests, or a reviewer kickback) raise one more step, stopping at `litellm/oss-max`. `reviewer` is not raised and not auto-escalated. Per-message auto-routing stays off for delegated work | A router that picks a model per message (model-matrix D9: off). Letting a leaf job climb to a subscription model by itself |
| D4 Revised coder pin | `coder` = glm-5.3 → deepseek-v4-pro → gemini-3.8-flash. This replaces model-matrix D4's claude-opus pin. `leaf`, `default`, `planner`, and `reviewer` stay as that PRD states them. `default` during the trial is the planner pin (model-matrix D3) | Keep claude-opus as `coder` (the hub admin revised it). Invent a second coder alias |
| D5 Main's own chat | Subscription OAuth (xAI, then OpenAI) stays ahead of LiteLLM on `main` only. Delegated turns use the target seat's alias and do not inherit that chain | Leave the OAuth chain on every remaining seat (delegated work would keep falling through onto the hub-agents key). Drop OAuth entirely (the hub admin kept it for `main`) |
| D6 Memory | Archive the five removed ids the way GT12 did, but do not archive the three that stay and do not move the shared palace or the roster file | A second full-roster archive (GT12's duplicate run reseeded everyone). Delete the workspaces |
| D7 Approvals | `mayApprove` remains on `main` only, for the kinds already in `delegation.yaml` | Give `engineering` `requests:approve` so it can close seat-activation (the chief of staff approves; engineering executes) |
| D8 Measure first | No archive until a 48-hour attributed readout is on the card | Archive first and estimate savings from the 36-hour total (the total has no persona split) |

### 6.2 Amendment accepted in v0.2

Accepted 2026-10-20 by Casey (HC-D11). The D5 row above stays the v0.1 text. This subsection is the amendment.

**HC-D11, against D5.** D5 says the subscription chain stays ahead of LiteLLM on `main` only, and that delegated turns use the target seat's alias and do not inherit that chain. The live sidecar already leads every planning seat, which is every roster seat except the coding list (`engineering`), and pins `engineering` and sub-agents to `litellm/default`. The hub-base pack in section 5.5 is written for that chain: `main` and `reviewer` on subscriptions, `engineering` and sub-agents on `litellm/default`.

The accepted amendment: the subscription chain leads `main` and `reviewer`. Delegated implementation still does not inherit it, because that work runs on `engineering`. Review turns do. HC-D1, HC-D3, HC-D9, and HC-D10 stay as accepted. The alias ladder in section 6.1 still applies when a card or a cron names an alias. A card turn whose model is `agent` runs the seat chain.

### 6.1 Alias ladder for delegated work

| Work | Alias the role sets | One tier up, `main` only, reason required | After two failures |
|---|---|---|---|
| Heartbeats, extracts, queue listing, harness notes, cost rollup | `litellm/leaf` | `litellm/default` | `litellm/oss-max` |
| Health exception summary, when the Control API job cannot classify | `litellm/default` | `litellm/planner` | `litellm/oss-max` |
| Plans, PRDs, card cuts | `litellm/planner` | `litellm/oss-max` | Stop. The hub admin names the next alias. Planner's next pin is already a human decision (model-matrix D3) |
| Runner implementation | `litellm/coder` (D4 as revised) | `litellm/oss-max` | `litellm/oss-max` is the automatic ceiling |
| Review | `litellm/reviewer` | Not raised | Not auto-escalated |

`## TIER` on a card stays a cost class. It does not pick a model. A class-B API model (the old coder pin, a subscription model) is not an automatic step. `main`'s chat chain is not an entry in this ladder. A card turn whose directive model is `agent` runs the seat chain in section 6.2, once HC-D11 is accepted. Until then the ladder above is the accepted rule for a job that names an alias.

## 7. Risks and guardrails

| Risk | What limits it |
|---|---|
| Archive reseeds the seats it just removed | The pack image that boots must already omit them. `resetRoster` stays false so `main`'s roster entry is not replaced by a seed |
| `main`'s OAuth profiles are only on `oauth-pilot` | HC-D3. Log out `oauth-pilot` only after `main`'s profiles are listed. `auth-profiles.json` is not moved by the archive |
| Green-path job is wrong and stays silent | The job writes a telemetry row every run. Silence toward `main` is not silence in the audit log. The first week, `main` gets a daily one-line count |
| Engineering's new scopes are wider than its old token | The added scopes are the deployment set the moved skills already used. `requests:approve` is not among them. The old engineering token is revoked when the new one is stored |
| A quiet restart is not quiet | `tools/gateway-quiet.sh` before the hub-admin merge. One restart for the fleet pin, a second for the archive. Not during a known turn |
| Savings double-counted with the model-matrix alias move | Section 9 splits them. The readout replaces both estimates |
| Planka history lost | Deactivate, do not delete |

## 8. Rollout and verification

| Phase | Content | Proves | Who approves |
|---|---|---|---|
| P0 | This PRD and the plan, accepted | Hub admin accepted HC-D1 through HC-D10 on 2026-10-09 12:06 PM CT | Reviewer on the class a pull request. Later red cards stay with the hub admin |
| P1 | Attribution tags, then a 48-hour readout | Persona and job columns on the hub spend-log route | Reviewer for the docs note. The plugin and `spend.js` are class b (red): hub admin |
| P2 | `delegation-tiers` rule and hub pack 0.4.0 | Validator and fixture green. No fleet pin yet | Pack manifest is class b (red). Skill files are class a |
| P3 | Fleet values: agents file, hub values, hub-boards identities | Rendered roster is three seats plus `coding-agent` on the gateway admission list | Red. `hub/**` class b. `bootstrap/**` core. Quiet window |
| P4 | Re-mint, revoke, logout, archive, Planka deactivate, bot confirm | Three seats, one bot, archive path in the audit row | Hub token for archive and tokens. Hub admin for Planka and bots |
| P5 | Guide section 2 and the model-matrix owner line match the new roster. Seven-day spend compared with the readout | The guide no longer tells a persona to hand work to a removed seat | Class a |

Verification detail is the plan's acceptance on each card. No phase applies from this pull request. v0.2's phases B0 through B5 (section 5.5) are the same rule: B0 is this draft, and B4's revoke, archive, and deactivate stay separate cards.

## 9. Cost estimate

The USD 650 figure is the hub admin's observation for about 36 hours on 8–9 October 2026 on the `hub-agents` key, almost all kimi-k3 via `litellm/default`, `byPersona` unattributed. The 2026-10-09 draft did not re-query spend logs. USD 650 / 36 hours is about USD 433 per day if that rate held. That is not a monthly forecast.

What the files do support: declared crons are already light-context, and five of seven name `litellm/default`. The catalog comment still describes `default` as kimi-k3 at USD 3 / 15 per million tokens (`docs/prd/model-matrix-prd.md`). The chart heartbeat uses the same alias. So a large share of the key's bill is the alias price, which the model-matrix trial moves (`default` → glm-5.3) whether or not seats are removed. That trial's own estimate was roughly USD 300–400 per day before any context diet. Counting it again here would double-count.

What consolidation adds, and only this:

- Turns that disappear: a green fleet-health or diagnostic path that no longer calls a model; four seats that no longer have a session.
- Turns that get cheaper even after `default` moves: jobs that go to `leaf` (class L, at or under USD 0.5 / 3 per million) instead of `default` (class A).
- Turns that do not get cheaper: `main`'s chat, which stays on subscription OAuth and should already be absent from the `hub-agents` key when OAuth is serving.

Assumption, labeled as such, until HC02: half of the USD 433/day is recurring work that this plan either deletes or moves to `leaf`, and half is delegated work that remains on `default`, `coder`, `planner`, or `reviewer`. The model-matrix move applies to both halves. The consolidation move applies to the first half only. At the class L ceiling versus kimi-k3 input price, that first half falls by about an order of magnitude if token counts stay flat, on the order of USD 150–200 per day avoided on top of the alias move, or much less if HC02 shows the USD 650 was a few large interactive sessions rather than crons. HC02 replaces this paragraph. Do not quote it as a measured saving.

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | USD 250 agent spend; about 3 hub-admin hours | Plan section 7 | USD 375 (1.5×) and the same hours |
| Run cost | No new compute. Fewer persona sessions on one gateway | Seats removed, not nodes added | n/a |
| Cost avoided | See the assumption above. Not additive with the model-matrix trial estimate | 36-hour observation, unattributed | Replaced by HC02 and the seven-day note |

## 10. Decisions

Hub admin accepted HC-D1 through HC-D10 as proposed on 2026-10-09 12:06 PM CT. HC-D8 keeps the archive behind the 48-hour readout. HC-D3 is the logout procedure: list `main`'s profiles first, and sign `main` in if they are missing. It is not a finding that those profiles already exist.

| # | Question | Decision | Accepted |
|---|---|---|---|
| HC-D1 | Is `litellm/oss-max` the automatic ceiling, with any class-B API model left to the hub admin? | Yes | 2026-10-09 12:06 PM CT |
| HC-D2 | `maxPersonas` after the cut. It is 20 today so pilots fit | 6. Three pack seats and a little room. A new unbound agent is then a visible change | 2026-10-09 12:06 PM CT |
| HC-D3 | Does `main` already have its own subscription OAuth profiles, separate from `oauth-pilot`? | Confirm before logout. If not, sign `main` in first. Do not copy the pilot's auth store | 2026-10-09 12:06 PM CT |
| HC-D4 | Re-mint `engineering` with deployment scopes (`releases:build`, `secrets:provision`, `directives:diagnostic`, `diagnostics:read`, `llmproxy:read`) and not `requests:approve`? | Yes | 2026-10-09 12:06 PM CT |
| HC-D5 | Wiki scribe is `engineering` on `litellm/default`, not a leaf job? | Yes. The job rewrites pages and opens a pull request | 2026-10-09 12:06 PM CT |
| HC-D6 | Green-path health and diagnostics are a Control API job with no model call? | Yes. `leaf` only when the job cannot classify | 2026-10-09 12:06 PM CT |
| HC-D7 | Deactivate the four Planka users instead of deleting them? | Yes | 2026-10-09 12:06 PM CT |
| HC-D8 | Wait for the 48-hour attributed readout before the archive? | Yes. HC07 does not start until HC02 is on the EPIC | 2026-10-09 12:06 PM CT |
| HC-D9 | Heartbeats on the three remaining seats stay comment-only, and `heartbeatModel` becomes `litellm/leaf`? | Yes | 2026-10-09 12:06 PM CT |
| HC-D10 | Record the revised coder pin as an amendment to model-matrix D4, not as a new argument? | Yes. glm-5.3 → deepseek-v4-pro → gemini-3.8-flash | 2026-10-09 12:06 PM CT |

### 10.1 Accepted in v0.2

Casey accepted HC-D11 through HC-D23 exactly as recommended on 2026-10-20. HC-D1 through HC-D10 stay accepted.

| # | Question | Decision | Accepted |
|---|---|---|---|
| HC-D11 | Amend D5 so the subscription chain leads `main` and `reviewer`, and `engineering` and sub-agents stay on `litellm/default`? | Yes. That is the live sidecar and the hub-base seat model (section 6.2). Delegated implementation still runs on `engineering`, so it does not inherit the chain. HC-D1, HC-D3, HC-D9, and HC-D10 stay | 2026-10-20, Casey |
| HC-D12 | Where does the triad pack live? | Add `agent-packs/hub-base` as the reusable pack. The hub is pinned to the hub-base tree, or a `hub` 0.4.0 that is the same tree, so the two do not diverge. The triad does not stay only inside the current `hub/` pack | 2026-10-20, Casey |
| HC-D13 | May an installation pack extend `hub-base` while `hub-base` extends `spoke-base`? | Yes, two levels, and a third level fails. Until that tooling lands, a new deployment pins `hub-base` directly and puts display names in fleet placeholders | 2026-10-20, Casey |
| HC-D14 | What happens to `hub-mm-admin`? | Write it down as break-glass: local password, `system_admin`, no managed credential. Leave the account active in this programme. Deactivation is a later explicit OK (X6), because it is the spare system admin and there is no stored credential to replace it | 2026-10-20, Casey |
| HC-D15 | Where does the searchable copy of the raw archive live? | One projection under `workspace/main/retired/<label>/`, indexed with `extraPaths: [retired]`, banner and redaction sweep. No copy of the files on `engineering` or `reviewer` | 2026-10-20, Casey |
| HC-D16 | What happens to the shared palace? | Keep `palace: false` (D6). `main` re-files a still-true drawer into `facts` with the source drawer id. Do not split this palace into `mempalace-legacy`. That server is for a previous platform's palace | 2026-10-20, Casey |
| HC-D17 | Does distillation finish before the archive? | Yes. HC13 completes before HC07. The projection is written in the same boot as the archive | 2026-10-20, Casey |
| HC-D18 | Where do Control API job schedules live? | Names and outcomes in the pack. Schedules and routes in fleet `hub/values.yaml` | 2026-10-20, Casey |
| HC-D19 | Do installation usernames enter `hub-base`? | No. Placeholders only. `carlos-admin`, `casey`, `hub-admin-assistant`, and `axle-control` stay in fleet values and in section 2.2 | 2026-10-20, Casey |
| HC-D20 | Delete the specialist bots? | No. They stay deactivated. Deletion is X3 | 2026-10-20, Casey |
| HC-D21 | Does HC-D9 wait until `litellm/leaf` is the chart's sub-agent model? | No. Keep HC-D9. The fleet pin sets `heartbeatModel: litellm/leaf` only when that alias is in the proxy catalog. If it is not, the card stops and says so, and heartbeats stay `litellm/default` until the model-matrix card adds the alias. This cut does not invent the alias. Sub-agents stay on `litellm/default` (section 5.5) | 2026-10-20, Casey |
| HC-D22 | Stop `diego-deployment` and `mateo-reliability` card turns before the pack pin? | No. They stop when the pin and the board persona list drop the ids (HC10, HC08). The 2026-10-20 reality check records that they still run | 2026-10-20, Casey |
| HC-D23 | Archive `reviewer` or reopen `gt12-2026-09-30` to capture `gabriela-governance`? | No. She is a deactivated bot, not one of the five ids. Her pre-rebuild tree is already in the GT12 label. `reviewer` stays | 2026-10-20, Casey |

## 11. Sources

- `your-org/packs-repo:hub/pack.yaml` — roster 0.3.18, skills, scopes, crons, spawn targets
- `your-org/packs-repo:spoke-base/pack.yaml` — triad and wiki cron
- `your-org/fleet-repo:hub/agents-values.yaml` — pin 0.3.17, tokens, bots, OAuth comment, `maxPersonas`, persona clients
- `your-org/fleet-repo:hub/values.yaml` — governed-gateway personas, runner alias, reviewer key
- `your-org/fleet-repo:bootstrap/values/hub-boards.yaml` — Planka identities and managers
- `your-org/fleet-repo:policies/delegation.yaml` — bounds
- `your-org/fleet-repo:policies/merge-classes.yaml` — class a / b / core
- `your-org/fleet-repo:docs/pilots/hub-oauth-models.md` — `oauth-pilot` create and roll back
- `brightwire-ai/axle:docs/prd/gateway-templates-prd.md` — seven seats, HR01 O1–O4, archive directive
- `brightwire-ai/axle:docs/plan/gateway-templates-plan.md` — GT09, GT10, GT12
- `brightwire-ai/axle:docs/status/2026-09-30-hub-rebuild.md` — GT12 archive label, one bot, missing queue cron
- `brightwire-ai/axle:docs/prd/model-matrix-prd.md` — aliases, D4 as accepted, D12 owner
- `brightwire-ai/axle:docs/runbooks/agent-memory.md` — archive-personas
- `brightwire-ai/axle:docs/runbooks/tenant-spend.md` — why `byPersona` is unattributed
- `brightwire-ai/axle:services/control-api/src/scopes.js`, `tokens.js`, `spend.js` — roles, revoke, persona parser
- `brightwire-ai/axle:plugins/litellm-end-user/dist/index.js` — default tag `agent:unknown`
- `brightwire-ai/axle:charts/axle-spoke/values.yaml` — heartbeat model and owner
- `brightwire-ai/axle:tools/gateway-quiet.sh` — quiet window
- `ADR-009` — one fronted chief of staff
- `ADR-011`, an earlier change — mention router; `axle-control` owns the outgoing webhook; `hub-admin-assistant` is the webhook target
- an earlier change — pack seat models copied at boot (`docs/architecture/models-and-litellm.md`, `docs/glossary.md`)
- `docs/runbooks/agent-memory.md` 5.1, 9.1, 9.2, 9.6 — archive, promotion, legacy banner, redaction
- `docs/status/2026-09-30-hub-rebuild.md` — GT12 and the duplicate full-roster archive
- `docs/prd/mempalace-memory-prd.md` v0.8 and `docs/status/2026-10-20-mempalace-p0-spike.md` — palace stays put; writer lease; this cut does not mine
- `docs/runbooks/project-fast-path.md` — why a board persona still receives a card turn
- `docs/runbooks/pack-authoring.md` — spoke-base layout and the one-level `extends` rule. The agent-packs repo was not readable from the session that drafted v0.2

## 12. Changelog

- 2026-10-09 — v0.1 draft for hub admin review. Docs only. No cluster change.
- 2026-10-09 12:06 PM CT — v0.1 ACCEPTED. Hub admin accepted HC-D1 through HC-D10 as proposed. Archive still waits for the 48-hour readout. No cluster change.
- 2026-10-20 — v0.2 draft for hub admin review. Reality check, Mattermost account matrix, memory and archive plan, hub-base pack, open decisions HC-D11 through HC-D23. HC-D11 flags an amendment to D5 and is not accepted. Docs only. No cluster change.
- 2026-10-20 — v0.2 ACCEPTED. Casey accepted HC-D11 through HC-D23 exactly as recommended. HC-D11 amends D5. HC-D12 pins the hub to the hub-base tree. Nothing in this acceptance is applied to a cluster.
