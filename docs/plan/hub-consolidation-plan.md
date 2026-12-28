# Hub gateway consolidation: implementation plan

| Field | Value |
|---|---|
| Status | v0.2 ACCEPTED 2026-10-20 by Casey. HC-D1 through HC-D10 stand. HC-D11 through HC-D23 are accepted as recommended. HC-D11 amends D5. Nothing here is applied to a cluster. Archive still waits for the 48-hour readout (HC02, then HC07) |
| Author | Hub-admin assistant, 2026-10-09; v0.2 revision 2026-10-20 |
| Reviewer(s) | Reviewer seat on `docs/**`. Red cards in section 5 wait for the hub admin |
| PRD | [Hub gateway consolidation v0.2](../prd/hub-consolidation-prd.md) (HC-D1–HC-D10 accepted 2026-10-09 12:06 PM CT; HC-D11–HC-D23 accepted 2026-10-20 by Casey) |
| Date | 2026-10-20 (v0.1 accepted 2026-10-09) |
| Cost estimate | v0.1 board: USD 300 agent spend, cap USD 450 (section 7). v0.2 adds about USD 100 to 170, cap USD 150 to 255, depending on whether the pack is built once. About 5 hub-admin hours |
| Tracking | HC00 is done (decisions accepted 2026-10-09 12:06 PM CT). HC00b and HC01–HC16 are not cut. HC07 still waits for the HC02 readout. Owner of the EPIC is `main`. Human gate is the hub admin |

## 1. Summary

The hub gateway goes from seven pack seats plus the unbound `oauth-pilot` agent to the spoke triad: `main` (chief of staff, delegates), `engineering`, and `reviewer`. Recurring reads that are already structured become a Control API job with no model call. Everything else that used to be a backplane cron becomes a `leaf` or `default` job that wakes `main` only for a decision. `main` keeps subscription OAuth ahead of LiteLLM for its own chat. That is accepted D5. Accepted HC-D11 also leads `reviewer` with the same subscription chain, because the live sidecar already treats every non-coding seat as a planning seat. Delegated implementation uses `engineering`, which stays on `litellm/default`. `main` may raise a card one tier with a reason. Two failed attempts stop at `litellm/oss-max`. Per-message auto-routing stays off.

The archive does not run until a 48-hour spend readout can name a persona and a job. Fleet `hub/**` and `bootstrap/**` pull requests are red and merge only into a quiet gateway.

v0.2 records that on 2026-10-20 the cut still has not happened, and adds three things the v0.1 cards did not carry: a distillation step before the archive, a reusable `hub-base` pack, and decisions HC-D11 through HC-D23. Casey accepted those decisions on 2026-10-20. The cards below follow that order. They do not start from this pull request.

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Pack source vs pin | Source hub pack 0.3.18 (`631e4df`). Fleet pin 0.3.17. Wiki upkeep is on `mateo-reliability` in source; the rebuild note recorded it on `engineering` | `agent-packs:hub/pack.yaml`; `your-org-fleet:hub/agents-values.yaml`; `docs/status/2026-09-30-hub-rebuild.md` |
| Spoke triad | `main` spawns `engineering` and `reviewer` only | `agent-packs:spoke-base/pack.yaml` |
| Crons | Seven, section 2 of the PRD. No queue cron | `agent-packs:hub/pack.yaml` `crons` |
| Tokens | Seven `CONTROL_API_TOKEN_*` secrets. Engineering and reviewer env refs are optional. No `oauth-pilot` token | `your-org-fleet:hub/agents-values.yaml` |
| Planka | Seven persona ids as identities and as managers of the three standing projects. Governed gateway also admits `coding-agent` | `your-org-fleet:bootstrap/values/hub-boards.yaml`; `hub/values.yaml` |
| Bots | Only `main` is synced. Specialist bots deactivated 2026-09-30 | `docs/status/2026-09-30-hub-rebuild.md` |
| Attribution | `agent:unknown` default; `agent:main` ignored by the parser; fleet aggregate has no end user | `plugins/litellm-end-user/dist/index.js`; `services/control-api/src/spend.js`; `docs/runbooks/tenant-spend.md` |
| Delegation file | Bounds only. No seat names. No edit in this plan | `your-org-fleet:policies/delegation.yaml` |
| Archive | Subset of ids, backup first, `resetRoster` false leaves the roster file | `services/sidecar/src/handlers.js`; `docs/runbooks/agent-memory.md` 5.1 |

### 2.1 Reality check, 2026-10-20

The table above is the 2026-10-09 read. It is still the right description of the desired-state files, and it is not a description of a cut that has landed. No `hub-consolidation-*` archive has been issued. HC01 through HC12 are still backlog.

Hub-admin observation on 2026-10-20, consistent with the fast path still waking a board persona by id (`docs/runbooks/project-fast-path.md`): `main`, `diego-deployment`, and `mateo-reliability` still run card turns on the hub gateway. Specialist bots `diego-deployment`, `mateo-reliability`, `gabriela-governance`, `miguel-modelops`, and `sonya-support` stay deactivated (GT11). `carlos-admin` is the single gateway bot. The target account matrix, including `axle-control`, `hub-admin-assistant`, `casey`, and `hub-mm-admin`, is PRD section 2.2. This plan uses that matrix and does not restate it.

Seat models on this date follow an earlier change and `services/sidecar/src/modelchain.js`: planning seats take the subscription chain, then the pack's LiteLLM tail; `engineering` and sub-agents stay on `litellm/default`. That is accepted HC-D11. Section 4.3 remains the ladder for a job that names an alias.

The MemPalace memory programme (PRD v0.8, 2026-10-20) owns conversation backfill and the curator. Section 4.6 does not mine sessions and does not move the palace.

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer | Status |
|---|---|---|---|---|
| Q1 | Will compose-config recreate an archived seat that is still in the pack image? | Order of the pin and the archive | Yes. The booting image must already omit the id | answered |
| Q2 | Does the archive move OAuth profiles? | `oauth-pilot` logout | No. `auth-profiles.json` stays. Log out first | answered |
| Q3 | Is `delegation.yaml` on the path? | A core file would make the fleet pull request core for no reason | No change. Bounds stay | answered |
| Q4 | Which colour is the pack manifest? | Who merges HC04 | `*/pack.yaml` is class b (red). Skill files in the same pull request do not lower it | answered |
| Q5 | Live cron list beyond the pack | Hand-made jobs may still be calling kimi-k3 | Read it on HC02. The applier prunes jobs it owns and does not see plugin Dreaming | open until HC02 |

### 3.2 What was read

The PRD section 3.2 list. This plan adds `your-org-fleet:policies/merge-classes.yaml` (class of `hub/**`, `bootstrap/**`, `*/pack.yaml`, `docs/**`, `*/skills/**`) and `charts/axle-spoke/values.yaml` (`heartbeatModel`, `systemAgentId`).

### 3.3 Findings that change the plan

- Declared crons are already `lightContext`. Seat removal does not, by itself, explain a USD 650 key. P1 measures the split before P4 deletes anyone. Section 7 states the overlap with the model-matrix alias move.
- `cost-review` is declared on `mateo-reliability` while the skill owner is `miguel-model-ops`. The job moves as a `leaf` report, not onto another persona.
- Fleet pin lags source by one pack revision. The consolidation pin is a new version (0.4.0), not a bump that assumes 0.3.18 is already live.
- `spend.js` drops `agent:main`. Fixing the plugin tag without fixing that filter would hide the chief of staff.

### 3.4 Exit

plan_ok. HC-D1 through HC-D23 are accepted. HC02 still blocks the archive (P4 / HC07). HC-D3 is a logout step on HC07, not an open decision. HC-D11 is the accepted amendment to D5.

## 4. Target design

```mermaid
flowchart LR
  human[Hub admin]
  main[main]
  eng[engineering]
  rev[reviewer]
  api[Control API job]
  leaf[leaf or default job]
  human --> main
  main -->|delegates code and pins| eng
  main -->|delegates review| rev
  api -->|green: audit row only| api
  api -->|exception packet| main
  leaf -->|decision needed| main
  eng -->|runner PR| rev
```

`main` does not drain a queue, does not rewrite the wiki, and does not probe spokes. It approves inside the existing bounds, raises a card's model one tier when it has a reason, and talks to the hub admin.

### 4.1 Per removed seat

#### `sonya-support`

| | |
|---|---|
| Responsibility | Service desk: request queue, known fixes, delegated approvals, identity-tier SSO reset, fleet comms |
| Crons | None declared. Live check on HC02 for a heartbeat or `skill-collection-review-*` |
| Skills | `support-triage`, `support-sso-password-reset`, `hub-fleet-comms`, `agent-security-hardening`, `card-execute` |
| Tools | `sessions_send`, `sessions_spawn`, `sessions_list`, memory, cron, Control API, `planka/*`, `planka-sonya-support/*`. No `message` |
| Token scopes in the pack | `telemetry:read`, `tenants:read`, `requests:read`, `requests:approve`, `requests:create`, `directives:diagnostic`, `runners:create`, `repos:read`. Role `support` in `scopes.js` is wider (`requests:triage`, `identity:write`, and others). Read the live row before revoke |
| Planka | User id `sonya-support`. Manager on Axle platform, Fleet rollout, Hub operations |
| Mattermost | Bot deactivated GT11. Token not in `secrets.extra`. Leave it deactivated |
| Where it goes | Skills `support-triage` and `support-sso-password-reset` on `main`. `hub-fleet-comms` is already on `main`. `agent-security-hardening` stays owned by `reviewer`. A `leaf` job lists open requests and wakes `main` only when the item is outside the known-fix list or outside `mayApprove`. The job does not call `requests:approve`. Approvals stay a `main` turn. Duplicate `mayApprove` on this seat is dropped |

#### `mateo-reliability`

| | |
|---|---|
| Responsibility | Telemetry, directives within rate limits, incidents, diagnostics, product-wiki upkeep (source pack 0.3.18) |
| Crons | `hub-fleet-health` hourly, `hub-diagnostic-nightly`, `hub-spoke-diagnostic`, `hub-cost-review` weekly, `hub-wiki-upkeep` daily |
| Skills | `fleet-health`, `k8s-fault-tree`, `openclaw-diagnostics`, `hub-diagnostic`, `incident-commander`, `agentops`, `hub-fleet-comms`, `card-execute`, `cron-job-authoring`, `wiki-upkeep` |
| Tools | sessions, memory, cron, Control API, Planka. No `message`. Identity tier deny |
| Token scopes in the pack | `telemetry:read`, `tenants:read`, `requests:read`, `requests:create`, `directives:restart`, `directives:diagnostic`, `runners:create`, `fleet:read`, `repos:read`. Role `reliability` also has `diagnostics:read`, `audit:read`, `digest:read` |
| Planka | User id `mateo-reliability`. Manager on the three standing projects |
| Mattermost | Deactivated GT11. Leave it |
| Where it goes | Green path of fleet health and both diagnostics: a Control API job, no model, one audit row per run, a packet to `main` only when the class is not green. `leaf` writes the summary only if the job cannot classify. `incident-commander` becomes a skill on `main`, loaded when that packet arrives. Diagnostic skills move to `engineering` for a delegated fault. Wiki upkeep moves to `engineering` on `litellm/default` (HC-D5). `directives:restart` stays on `main`. The cost-review cron is Miguel's skill and is disposed under that seat |

#### `diego-deployment`

| | |
|---|---|
| Responsibility | Spoke onboarding, canary-first pins, module commissioning, hibernation, seat activation, pack authoring |
| Crons | None declared |
| Skills | `spoke-onboarding`, `openclaw-gateway-update`, `module-deploy-commissioning`, `spoke-hibernation`, `pack-authoring`, `github-agent-lifecycle`, `card-execute`, `seat-activation` |
| Tools | sessions, memory, cron, Control API, Planka. No `message` |
| Token scopes in the pack | `tenants:read`, `requests:read`, `requests:create`, `runners:create`, `fleet:read`, `directives:diagnostic`, `repos:read`. Role `deployment` also has `releases:build`, `secrets:provision`, `identity:write`, `diagnostics:read` |
| Planka | User id `diego-deployment`. Manager on the three standing projects |
| Mattermost | Deactivated GT11. Leave it |
| Where it goes | The five procedure skills that engineering does not already have move onto `engineering`: onboarding, gateway update, commissioning, hibernation, seat-activation. `pack-authoring` and `github-agent-lifecycle` stay where they already are. `delegation.yaml` is not edited. Engineering executes; `main` approves. Quiet-window restarts stay the rule for any gateway pin. Engineering's token is re-minted with the deployment scopes HC-D4 names, without `requests:approve` |

#### `miguel-model-ops`

| | |
|---|---|
| Responsibility | Model catalogue, cost and performance audits, allowlist and budget policy pull requests, nightly harness review. Model-matrix D12: this seat owns that board |
| Crons | `hub-harness-review` 06:30 UTC. The weekly cost review is declared on `mateo-reliability` but runs this seat's skill. The model-matrix plan's discovery cron is not in the pack |
| Skills | `model-perf-audit`, `cost-review`, `mcp-tool-description-testing`, `agentops`, `cron-job-authoring`, `card-execute`, `harness-review` |
| Tools | sessions, memory, cron, Control API, Planka, serpapi. No `message` |
| Token scopes in the pack | `telemetry:read`, `tenants:read`, `cost:read`, `policy:propose`, `runners:create`, `requests:create`, `repos:read`. Role `modelops` also has `llmproxy:read` and `llmproxy:reconcile` |
| Planka | User id `miguel-model-ops`. Manager on the three standing projects. Board owner of Model matrix |
| Mattermost | Deactivated GT11. The GT11 note spelled the bot `miguel-modelops`. Confirm both spellings on HC09 |
| Where it goes | Board owner becomes `main` (the seat, not a display name). `engineering` builds. `reviewer` reviews packets. The hub admin still merges red pin pull requests. `harness-review` is a `leaf` job: one card, no pull request. `cost-review` and `model-perf-audit` are a weekly `leaf` report; a policy pull request is opened only after `main` delegates it. `mcp-tool-description-testing` stays a skill `engineering` can run when asked. `llmproxy:reconcile` stays on `main`. Do not cut the discovery cron onto a removed seat; when that plan's card is cut, its caller is the Control API job, and `main` posts the digest |

#### `oauth-pilot`

| | |
|---|---|
| Responsibility | Unbound secondary used to prove subscription OAuth. Not a pack persona |
| Crons | None in the pack. HC02 checks the live list |
| Skills | None |
| Tools | Whatever the overlay entry inherited. No pack allow list |
| Token | None in `secrets.extra` |
| Planka | Not in `identities.personas` |
| Mattermost | The pilot doc says zero bindings. Confirm. Do not add one |
| Where it goes | Dropped. Before logout, list `main`'s OAuth profiles (accepted HC-D3). If they are missing, sign `main` in first. Do not copy the pilot's auth store. Remove the overlay entry. Keep the egress class: `main` still needs those hosts. `main`'s chat chain stays subscription OAuth, then the planner alias. Not `litellm/Auto`. `maxPersonas` drops to 6 (accepted HC-D2) |

### 4.2 Seats that stay

| Seat | Change |
|---|---|
| `main` | Skills gain `support-triage`, `support-sso-password-reset`, `incident-commander`. Spawn targets become `engineering` and `reviewer`. `mayApprove` unchanged. No new standing cron except the contract review it already has, moved to `litellm/leaf`. Chat model: subscription OAuth ahead of LiteLLM. Accepted HC-D11 also leads `reviewer` |
| `engineering` | Gains Diego's five procedure skills, Mateo's diagnostic skills for delegated faults, and the wiki cron on `litellm/default`. Token re-minted per HC-D4. Does not approve requests. Sub-agents stay on `litellm/default` (an earlier change) |
| `reviewer` | Unchanged in role, skills, and the rule that it does not spawn. The pack tail becomes `litellm/reviewer` when the model-matrix pin lands. This plan does not move that pin. Accepted HC-D11: the sidecar leads that tail with the subscription chain |

### 4.3 Model rule in `delegation-tiers`

The spoke-base skill gains one rule, inherited by the hub at the hub pin and by spokes at their next pin. This plan does not pin spokes.

1. The role sets the alias (PRD section 6.1). A scheduled job's declaration names the alias. A card with no `## MODEL` line uses the role alias.
2. `main` may set `## MODEL litellm/<alias>` one tier up, and the card text must say why. No other seat raises a model.
3. Two failed attempts on the same card (a failing test run, or a reviewer kickback) raise one more step. The ceiling is `litellm/oss-max`. The seat writes the reason in `## REPORT`. It does not call a router.
4. `reviewer` is never the target of a raise or an auto-escalation.
5. Per-message auto-routing stays off. Delegated work does not use `litellm/Auto` and does not inherit `main`'s OAuth chain.

### 4.4 Attribution

The fleet spend aggregate stays `unattributed` for persona until the proxy's daily rollup grows an end-user dimension. That is out of scope. Visibility means the spend-log route `GET /api/tenants/hub/spend`:

- Plugin stamps `end_user` `agent:<seat id>` from the session's agent id, including `main`. The default `agent:unknown` remains only when the session has no agent id.
- The same request gets a tag `job:<declaration key>` for a pack cron, `job:heartbeat`, or `job:subagent`.
- `spend.js` counts `agent:main` as persona `main`. It still excludes `unknown`, `cron`, `heartbeat`, and `subagent` from `byPersona`. Those rows land in `byJob` when a `job:` tag is present.
- Human tags (`mm:`, `kc:`, `msteams:`) stay out of `byPersona`.

### 4.5 Tokens, archive, boards, bots, restart

Order is the card order in section 5. Short form:

1. Tags and the 48-hour readout (no roster change).
2. Pack 0.4.0 built and signed. Not pinned yet.
3. One red fleet pull request: pin the pack; drop the four token env refs and `secrets.extra` entries; `agentToAgent.allow` and `mcpPersonaClients.personas` become the triad; hub-boards identities and managers drop the four ids; governed-gateway hub personas become `main`, `engineering`, `reviewer`, `coding-agent`; `heartbeatModel: litellm/leaf` (accepted HC-D9); `maxPersonas: 6` (accepted HC-D2). `policies/delegation.yaml` is not in the diff. `bootstrap/**` makes the pull request core as well as `hub/**`.
4. Merge that pull request only when `tools/gateway-quiet.sh hub --wait` is quiet, outside working hours. That is restart one.
5. Re-mint engineering (HC-D4). Revoke the four old hub-agent rows with the hub token. Revoke does not un-revoke; rollback re-mints.
6. Carry out accepted HC-D3: list `main`'s OAuth profiles, sign `main` in first if they are missing, then log out `oauth-pilot`. `apply-overlay-patch` removes `oauth-pilot` and any overlay entries for the four seats the pack no longer has. Compose-config adds missing pack seats; it does not delete extras. This step is still after the 48-hour readout.
7. Hub token issues `archive-personas` with `personas` the five ids, `archiveLabel` `hub-consolidation-<date>`, `sessions: true`, `palace: false`, `resetRoster: false`, `requireBackup: true`. Restart two, same quiet rule. `directives:archive` may be on an admin persona token; this cut still uses the hub token. The distillation, the projection, and the one-directive rule around this step are section 4.6. HC-D17 is accepted, so that is the card order.
8. Deactivate the four Planka users. Do not delete them. Point the Model matrix board owner at `main`.
9. Confirm one Mattermost bot. Do not create one.

Rollback: revert the pack pin and the fleet pull request; re-mint the four tokens into the same secret names; move the archive trees back; quiet restart. Do not expect `revoked_at` to clear. Memory rollback is section 4.6 and does not add a second archive directive.

### 4.6 Memory and archive

PRD section 5.4 is the requirement. This section is the order. Accepted D6 is unchanged: five ids, `palace: false`, `resetRoster: false`, the three seats stay. GT12's duplicate is the failure this order is written to avoid. Directive `d328d333` archived the full roster and compose-config reseeded every pack persona. Directive `fd565946`, a different label 23 minutes later, archived those fresh seeds, including `main`. The legacy trees that mattered ended up in `gt12-2026-09-30`, and the second label held the seeds. This cut has one label and one directive id. The personas list is exactly `sonya-support`, `mateo-reliability`, `diego-deployment`, `miguel-model-ops`, `oauth-pilot`.

#### Distillation (HC13)

While the five workspaces are still readable from the gateway:

1. Inventory, read-only: `MEMORY.md`, `memory/*.md`, any note under the workspace, the skill ids from section 4.1, open Planka cards for that user, and a `mempalace_search` for that seat id. Counts and paths go in the draft note. No secret values.
2. Engineering drafts `docs/status/<date>-hub-distillation-<id>.md` for each of the five. Each line is one of: promote to a doc pull request, write into a named surviving seat's `MEMORY.md` or a dated memory file, re-file a palace drawer (source drawer id, wing `facts`, retired seat id in the text), reassign an open card, or drop. `oauth-pilot` is a confirm-empty note. Skill files are pointers to section 4.1, not copies.
3. Reviewer reviews the five notes. The hub admin accepts them on HC13. Unaccepted lines are not written.
4. `main` writes the accepted palace drawers, in one session, then the session ends. The 2026-10-20 spike showed a stdio MemPalace child holds the writer lease until exit, so `engineering` and `reviewer` do not call `add_drawer` in that window. Those two seats write only their own accepted `MEMORY.md` lines, after `main`'s session has exited. The later pack pin does not list `MEMORY.md` in `pack.refreshPersonaFiles`, so those lines survive the restart (runbook 9.3: an existing file is not overwritten by the seed).
5. Open cards are reassigned before HC08, so the fast path stops naming the retired id.

Runbook 9.6 runs on any text that is about to be copied. A credential-shaped string is redacted and the line is dropped from the distillation.

#### Raw archive (HC07)

After HC13 is accepted and applied, and after HC02 and HC10, the hub token runs the directive in section 4.5 step 7. Exactly one directive id is recorded on the card. If the call fails before a label directory exists, the same label may be retried. If a label directory exists, the card stops. A new label is not a retry.

Today's `archive-personas` move does not copy a projection. The gateway cannot see `archive/personas/`. HC07a adds that copy to the compose-config archive block (`charts/axle-spoke/templates/deployment-gateway.yaml`), and the hub is pinned to that chart before HC07, in a quiet window. A boot with no archive request does not copy anything. The archive boot then moves the five trees and copies their markdown into `workspace/main/retired/<label>/<id>/`. The copy is the projection, not a second archive directive. Every markdown file starts with the runbook 9.2 banner:

```
> LEGACY (hub-consolidation, <date>) — historical reference only; current facts live in MEMORY.md and the Axle docs.
> Archived <date> from workspace/<id> (credential-shaped strings redacted); read-only, do not edit.
```

`gateway.memory.search.extraPaths` includes `retired` for the hub. `main` is the seat whose workspace holds the directory, so `main`'s memorySearch indexes it. The other two seats do not get a copy. HC07a checks that a seat with no `retired/` directory still finishes its memory index. If a missing directory is an error, those two seats get an empty `retired/` directory and still no file copy. Sessions stay under `archive/personas/<label>/` and are not projected.

The redaction sweep (runbook 9.6) runs on the projection before `openclaw memory status --index --agent main`. The status note `docs/status/<date>-hub-consolidation-archive.md` lists the label, the backup object name, file counts from `ARCHIVE.json`, the distillation note links, and the projection path. That note is the index `engineering` and `reviewer` can `docs_read`.

Retention: the PVC tree stays until a later deletion decision (X3). The backup object follows the existing hub bucket lifecycle (live `hub/state-` objects older than `backup_retention_days`, default 30, become noncurrent; 10 newer versions kept). This card does not delete either copy.

This cut does not run `mempalace mine`. The MemPalace programme's hub backfill is the later job that may read the archived session trees. The status note records the path for that job. Palace drawers stay in `mempalace/palace` because `palace` is false. There is no retag on the baked 3.10.0 image.

#### How the three seats query

| Question | `main` | `engineering` and `reviewer` |
|---|---|---|
| A distilled fact | Own `MEMORY.md` or `memory/` | Own `MEMORY.md` or `memory/` |
| A raw retired note | `memory_search` on `retired/<label>` | `docs_read` the status note, or `sessions_send` to `main` |
| Something a retired seat filed in the palace | `mempalace_search` on the live palace. Quote the retired seat id with the hit | Same |
| A retired session transcript | Not indexed for recall. The path is on the status note for an operator or for the MemPalace backfill | Same |

#### Rollback

Revert the distillation notes' pull requests. Each surviving seat removes the dated lines it added. Leave re-filed drawers in place and mark them superseded on the status note. Drawer deletion is a later explicit OK (PRD X5).

To undo the archive: move `archive/personas/<label>/<id>` back to `workspace/<id>` for the five ids, remove `workspace/main/retired/<label>`, and revert the `extraPaths` value, in one quiet restart. Do not issue `archive-personas` again. Do not set `resetRoster`. Do not move `main`, `engineering`, or `reviewer`. Do not reuse `gt12-2026-09-30` or `hub-rebuild-2026-09-30`.

### 4.7 Hub base pack

PRD section 5.5 is the requirement. The pack is how a future deployment gets the triad without copying this hub's seven-seat history. `spoke-base` is the analogy: one fronted chief of staff, `engineering`, `reviewer`, skills and fixtures in the pack, installation names in fleet placeholders. The agent-packs repo was not readable when this section was written. HC14 starts by reading `spoke-base/pack.yaml` and `hub/pack.yaml` in that repo and recording the commit. If they disagree with this section, the card stops and the plan is amended.

Shape accepted in HC-D12 and HC-D13:

```
hub-base/                         extends: spoke-base
  pack.yaml                       version 0.1.0; personas main, engineering, reviewer
  defaults/agents.local.json5     seat models per an earlier change
  defaults/personas/<id>/         SOUL, AGENTS, IDENTITY, MEMORY seeds, placeholders only
  skills/                         hub procedures from section 4.1 that spoke-base does not already ship
  fixtures/
```

Seat models in the seed, which the chart copies and then special-cases:

| Seat | Pack `model` | What the running gateway does |
|---|---|---|
| `main` | `litellm/default` as the tail | Planning seat. Sidecar leads with `xai/grok-4.7`, then `openai/gpt-5.6-sol`, when those sign-ins are healthy |
| `reviewer` | `litellm/reviewer` when that alias is in the catalog, otherwise `litellm/default` | Planning seat, same lead. This is HC-D11. The accepted D5 text said `main` only |
| `engineering` | `litellm/default` | Chart pins `gateway.models.coding` after the copy. `seatModelOverrides` cannot name this seat |
| sub-agents | no per-seat `subagents.model` | Compose-config removes it. They use `agents.defaults.subagents.model`, which is `litellm/default` |

Crons and jobs match section 4.2 and HC04's acceptance. Control API job schedules are fleet `hub/values.yaml` keys, not pack cron expressions that name a cluster (HC-D18). Mattermost and Planka usernames are the PRD matrix, bound in fleet, not written into the pack (HC-D19).

#### Files by repo

| Repo | File | Change |
|---|---|---|
| `agent-packs` | `hub-base/**` | New pack. HC14 |
| `agent-packs` | `hub/**` | Unchanged until the hub pack is this tree or a thin installation pack (accepted HC-D12) |
| `agent-packs` | `tools/compose-pack.sh` | Only if HC-D13 accepts two levels of `extends` |
| `axle` | `docs/runbooks/pack-authoring.md` | "A new hub" points at `hub-base`. HC15 |
| `axle` | `docs/operations/fleet-operations-guide.md` | Section 2 roster, after the pin, existing HC11. The 2026-10-20 banner is already a pointer at this draft |
| `axle` | charts | No change for the pack to exist. `#911` is already the seat-model mechanism |
| `your-org-fleet` | `hub/agents-values.yaml` | Pin, three `CONTROL_API_TOKEN_*` secrets, `agentToAgent.allow`, `mcpPersonaClients.personas`, `heartbeatModel`, `maxPersonas: 6`, placeholders, one bot. HC05 once HC-D12 picks the pin target |
| `your-org-fleet` | `hub/values.yaml` | `governedGateway.tenants.hub.personas`, `mentionRouter` rules for `carlos-admin` and `hub-admin-assistant`, `hubMattermost.personaAccounts` for `main` only, Control API job knobs |
| `your-org-fleet` | `bootstrap/values/hub-boards.yaml` | Identities and managers: `main`, `engineering`, `reviewer`. `coding-agent` stays |
| `your-org-fleet` | `policies/delegation.yaml` | Not in the diff |

#### Phases and gates

| Phase | Cards | Hub admin gate | What it does not do |
|---|---|---|---|
| B0 | HC00b | Accept or amend HC-D11 through HC-D23 | No pack, no pin, no token, no archive |
| B1 | HC14 | Merge the class b pack pull request | Does not pin. Does not edit the live hub gateway |
| B2 | HC15, HC16 | HC15 is class a. HC16 is a fleet draft and stays unmerged if it touches `hub/**` | Does not change the pin the hub runs |
| B3 | HC01, HC02, HC03, HC04, HC05, HC05b, HC07a, HC10 | HC10 quiet-window merge. HC07a's hub pin is the same kind of quiet restart, before HC07 | Restarts the gateway. Does not revoke tokens or delete accounts. Pin target follows HC-D12 |
| B4 | HC13, then HC06, HC07, HC08, HC09 | Each card is already owned by the hub admin | Token revoke (HC06), archive (HC07), and Planka deactivate (HC08) are separate. HC09 confirms bots stay deactivated |
| B5 | None in this plan | A later explicit OK per item | Delete Planka users, Mattermost users, or Secret Manager secrets (X3). Deactivate `hub-mm-admin` (X6, only if HC-D14 is reversed). Delete the PVC archive. Delete palace drawers (X5) |

HC-D12 is accepted, so HC04 and HC14 are one pack tree: build `hub-base` 0.1.0, and the hub is pinned to that digest. The USD 80 on HC04 is not spent a second time as a divergent `hub/` edit. The card text of HC04 is amended in the same pull request that records the acceptance, not before.

## 5. Work breakdown

Merge colour: yellow = class a, reviewer approve and green checks. Red = hub admin. Core = red, and the reviewer verdict is a comment. A pull request takes the highest colour of any file it touches.

Estimates are agent spend, not the hub-agents production key.

### EPIC

```json
{"schema":"card-state.v1","card":"HC-EPIC","status":"backlog","phase":"P0","owner_type":"persona","owner":"main","risk_class":"R0","tier":"budget","archetype":"platform","estimate_usd":250,"cap_usd":375,"hours":3,"depends_on":[],"parent":null,"plan":"docs/plan/hub-consolidation-plan.md","prd":"docs/prd/hub-consolidation-prd.md","human":"hub-admin"}
```

GOAL: Hub gateway matches the spoke triad. `main` delegates. Recurring green paths do not call a model.

ACCEPTANCE: PRD G1–G6. HC-D1 through HC-D10 are accepted. HC02 readout is on this card before HC07. No cluster change comes from the pull request that added this plan.

OWNS: This card only. Children own their paths.

INPUTS: The PRD and this plan.

CONSTRAINTS: `delegation.yaml` bounds unchanged. No persona display name in card text. Hub admin, not a person's name.

BUDGET: USD 250, cap USD 375.

TIER: budget.

REPORT: 2026-10-09 12:06 PM CT — HC-D1 through HC-D10 accepted as proposed. HC07 still waits for the HC02 readout. 2026-10-20 — v0.2 draft adds HC00b before the new cards. The cut has not started.

### P0 Decide

#### HC00

```json
{"schema":"card-state.v1","card":"HC00","status":"done","phase":"P0","owner_type":"human","owner":"hub-admin","risk_class":"R0","tier":"budget","archetype":"docs","estimate_usd":0,"cap_usd":0,"hours":1,"depends_on":[],"parent":"HC-EPIC","plan":"docs/plan/hub-consolidation-plan.md","prd":"docs/prd/hub-consolidation-prd.md","human":"hub-admin"}
```

GOAL: Hub admin acceptance of HC-D1 through HC-D10 is recorded.

ACCEPTANCE: PRD section 10 records each decision as accepted on 2026-10-09 12:06 PM CT, matching the proposal. Later cards may start. HC07 still does not start until HC02's readout is linked from the EPIC.

OWNS: The decision record in PRD section 10. No repository path beyond that.

INPUTS: PRD section 10.

CONSTRAINTS: Decisions accepted. This docs pull request is class a and marked ready for review. Not a merge of fleet files. Archive still waits for HC02.

BUDGET: USD 0. One hour.

TIER: budget.

REPORT: 2026-10-09 12:06 PM CT — hub admin accepted HC-D1 through HC-D10 as proposed. Recorded in PRD section 10. Archive still waits for the HC02 readout.

#### HC00b

```json
{"schema":"card-state.v1","card":"HC00b","status":"backlog","phase":"P0","owner_type":"human","owner":"hub-admin","risk_class":"R0","tier":"budget","archetype":"docs","estimate_usd":0,"cap_usd":0,"hours":1,"depends_on":["HC00"],"parent":"HC-EPIC","plan":"docs/plan/hub-consolidation-plan.md","prd":"docs/prd/hub-consolidation-prd.md","human":"hub-admin"}
```

GOAL: Hub admin acceptance or amendment of HC-D11 through HC-D23 is recorded. HC-D1 through HC-D10 stay as accepted on 2026-10-09.

ACCEPTANCE: PRD section 10.1 records each new row as accepted or amended, with the date. HC-D11 is the only row that changes an accepted decision (D5). A rejected recommendation is written as the decision that replaces it. Later cards that name a recommendation follow the recorded row.

OWNS: The decision record in PRD section 10.1. No fleet file. No cluster change.

INPUTS: PRD sections 2.2, 5.4, 5.5, 6.2, and 10.1. Plan sections 4.6 and 4.7.

CONSTRAINTS: This card is the B0 gate. HC14, HC13, and the HC07 projection do not start from an unaccepted recommendation.

BUDGET: USD 0. One hour.

TIER: budget.

REPORT: empty.

### P1 See the spend

#### HC01

```json
{"schema":"card-state.v1","card":"HC01","status":"backlog","phase":"P1","owner_type":"coder","owner":"engineering","risk_class":"R1","tier":"budget","archetype":"platform","estimate_usd":40,"cap_usd":60,"hours":6,"depends_on":["HC00"],"parent":"HC-EPIC","plan":"docs/plan/hub-consolidation-plan.md","prd":"docs/prd/hub-consolidation-prd.md","human":"hub-admin"}
```

GOAL: Spend-log rows for the hub name a persona and, for scheduled work, a job.

ACCEPTANCE: (1) Tests first. A row with `end_user` `agent:main` lands in `byPersona.main`. A row with `agent:unknown` stays `unattributed`. A row with `job:axle.hub.fleet-health` lands in `byJob` and not in `byPersona`. Human tags stay out. (2) The plugin stamps `agent:<seat id>` from the session agent id. (3) `docs/runbooks/tenant-spend.md` matches the new rule. (4) The fleet aggregate's persona note is unchanged and the runbook still says so.

OWNS: `plugins/litellm-end-user/**`, `services/control-api/src/spend.js`, `services/control-api/test/spend.test.js`, `docs/runbooks/tenant-spend.md`.

INPUTS: PRD F4 and section 4.4 of this plan. `NON_PERSONA_TAGS` in `spend.js`.

CONSTRAINTS: Red. `services/control-api/**` is class b. `plugins/**` is unlisted, so class b. Do not edit `scopes.js`, `tokens.js`, or `auth.js` (core). No prompt text in tags. No fleet pin in this pull request.

BUDGET: USD 40, cap 60.

TIER: budget.

REPORT: empty.

#### HC02

```json
{"schema":"card-state.v1","card":"HC02","status":"backlog","phase":"P1","owner_type":"persona","owner":"main","risk_class":"R0","tier":"budget","archetype":"docs","estimate_usd":15,"cap_usd":25,"hours":2,"depends_on":["HC01"],"parent":"HC-EPIC","plan":"docs/plan/hub-consolidation-plan.md","prd":"docs/prd/hub-consolidation-prd.md","human":"hub-admin"}
```

GOAL: Forty-eight hours after HC01 is serving, record hub-agents spend by persona and by job, and the live cron list.

ACCEPTANCE: A status note `docs/status/<date>-hub-spend-by-persona.md` with the window, `byPersona`, `byJob`, `byModel`, and the cron list. It states whether the USD 650 pattern was recurring jobs or a few large sessions. HC07 does not start without this note linked from the EPIC.

OWNS: `docs/status/**` only.

INPUTS: `GET /api/tenants/hub/spend` for the window. The gateway's cron list, read via the diagnostic surface, not a shell on a persona.

CONSTRAINTS: Yellow (`docs/**` class a). No roster change. If the plugin is not yet serving in the cluster, this card waits. It does not deploy HC01.

BUDGET: USD 15, cap 25.

TIER: budget.

REPORT: empty.

### P2 Pack and skill

#### HC03

```json
{"schema":"card-state.v1","card":"HC03","status":"backlog","phase":"P2","owner_type":"coder","owner":"engineering","risk_class":"R1","tier":"budget","archetype":"skills","estimate_usd":25,"cap_usd":40,"hours":4,"depends_on":["HC00"],"parent":"HC-EPIC","plan":"docs/plan/hub-consolidation-plan.md","prd":"docs/prd/hub-consolidation-prd.md","human":"hub-admin"}
```

GOAL: `delegation-tiers` carries the model rule in section 4.3.

ACCEPTANCE: (1) Fixture cases: role alias with no `## MODEL`; `main` raises one tier with a reason; a second raise without a failure is refused; two failures move to `oss-max` and stop; `reviewer` is refused as a target; a line that asks for per-message routing is refused. (2) Skill lint passes. (3) The skill does not name a tenant or a person.

OWNS: `spoke-base/skills/delegation-tiers/**`, `spoke-base/fixtures/delegation-tiers.eval.yaml`. Hub copy of the rule is the inherited skill, not a second copy.

INPUTS: PRD section 6.1. Model-matrix aliases, with D4 as revised.

CONSTRAINTS: Yellow if the pull request is only `*/skills/**`. Do not bump a spoke pin. Do not edit `spoke-base/pack.yaml` in this card (that file is class b). The hub pack version bump is HC04.

BUDGET: USD 25, cap 40.

TIER: budget.

REPORT: empty.

#### HC04

```json
{"schema":"card-state.v1","card":"HC04","status":"backlog","phase":"P2","owner_type":"coder","owner":"engineering","risk_class":"R1","tier":"budget","archetype":"platform","estimate_usd":80,"cap_usd":120,"hours":10,"depends_on":["HC00","HC03"],"parent":"HC-EPIC","plan":"docs/plan/hub-consolidation-plan.md","prd":"docs/prd/hub-consolidation-prd.md","human":"hub-admin"}
```

GOAL: Hub pack 0.4.0 is the triad, with section 4.1's skills and jobs.

ACCEPTANCE: (1) Validator passes. One fronted persona. Spawn targets are `engineering` and `reviewer`. (2) No cron `agent` is a removed id. (3) Remaining pack crons: contract review on `main` at `litellm/leaf`; wiki upkeep on `engineering` at `litellm/default`; queue listing, harness review, and cost report declared as `leaf` jobs that escalate to `main` only on a decision. Fleet-health and the two diagnostics are not pack crons; their text points at the Control API job in HC05b. (4) `mayApprove` is only on `main`, same four kinds. (5) Signed image digest recorded on the card. Not pinned.

OWNS: `hub/pack.yaml`, `hub/defaults/**`, `hub/skills/**` for the moved skill owners, pack version 0.4.0.

INPUTS: Section 4.1 and 4.2. HC03 merged so the inherited skill has the rule.

CONSTRAINTS: Red. `*/pack.yaml` is class b, and it shares the pull request with class a skill files. Highest colour wins. No fleet file. No `delegation.yaml`.

BUDGET: USD 80, cap 120.

TIER: budget.

REPORT: empty.

### P3 Fleet, red

#### HC05

```json
{"schema":"card-state.v1","card":"HC05","status":"backlog","phase":"P3","owner_type":"coder","owner":"engineering","risk_class":"R2","tier":"budget","archetype":"platform","estimate_usd":40,"cap_usd":60,"hours":6,"depends_on":["HC02","HC04"],"parent":"HC-EPIC","plan":"docs/plan/hub-consolidation-plan.md","prd":"docs/prd/hub-consolidation-prd.md","human":"hub-admin"}
```

GOAL: Fleet desired state matches pack 0.4.0. The pull request is ready and unmerged.

ACCEPTANCE: (1) `hub/agents-values.yaml` pins 0.4.0; token secrets and env are `main`, `engineering`, `reviewer` only; `agentToAgent.allow` and persona clients are the triad; heartbeat model follows HC-D9; `maxPersonas` follows HC-D2. (2) `bootstrap/values/hub-boards.yaml` identities and managers drop the four ids. `main` stays the kept key. `coding-agent` stays on the governed-gateway list only. (3) `hub/values.yaml` `governedGateway.tenants.hub.personas` is `main`, `engineering`, `reviewer`, `coding-agent`. (4) `policies/delegation.yaml` is not in the diff. (5) Helm render of the hub agents application shows three pack seats.

OWNS: `your-org-fleet` `hub/**`, `bootstrap/values/hub-boards.yaml`. Nothing else.

INPUTS: HC04 digest. HC-D2, HC-D9.

CONSTRAINTS: Red, and core because `bootstrap/**` is core. Reviewer verdict is a comment. Hub admin merges, and only in the quiet window (HC10). Do not merge in this card's coding turn.

BUDGET: USD 40, cap 60.

TIER: budget.

REPORT: empty.

#### HC05b

```json
{"schema":"card-state.v1","card":"HC05b","status":"backlog","phase":"P3","owner_type":"coder","owner":"engineering","risk_class":"R1","tier":"budget","archetype":"platform","estimate_usd":35,"cap_usd":55,"hours":6,"depends_on":["HC00"],"parent":"HC-EPIC","plan":"docs/plan/hub-consolidation-plan.md","prd":"docs/prd/hub-consolidation-prd.md","human":"hub-admin"}
```

GOAL: Fleet health and the two diagnostics have a no-model green path.

ACCEPTANCE: (1) A Control API scheduled read classifies from telemetry the skill already uses. All green: one audit row, no session, no chat. Not green: one packet `main` can read, no directive. (2) Tests cover green and one non-green fixture. (3) The job cannot restart a gateway. Restart stays a `main` decision. (4) If a class cannot be computed, the result says so and HC04's `leaf` summary is the only model call.

OWNS: `services/control-api/src/**` for the job, excluding `auth.js`, `scopes.js`, `tokens.js`. Chart or hub values only if a schedule knob is required; that knob's fleet file is a separate red commit the hub admin merges with HC05.

INPUTS: `fleet-health` skill's classes. PRD HC-D6.

CONSTRAINTS: Red if it touches `services/control-api/**` (class b). Must not touch core files. No persona token is granted `directives:restart` beyond `main`.

BUDGET: USD 35, cap 55.

TIER: budget.

REPORT: empty.

#### HC10

```json
{"schema":"card-state.v1","card":"HC10","status":"backlog","phase":"P3","owner_type":"human","owner":"hub-admin","risk_class":"R2","tier":"budget","archetype":"platform","estimate_usd":0,"cap_usd":0,"hours":1,"depends_on":["HC05"],"parent":"HC-EPIC","plan":"docs/plan/hub-consolidation-plan.md","prd":"docs/prd/hub-consolidation-prd.md","human":"hub-admin"}
```

GOAL: The red fleet pull request merges into a quiet hub gateway, outside working hours.

ACCEPTANCE: `tools/gateway-quiet.sh hub --wait` exited 0 immediately before the merge. The gateway becomes Ready. `agents list` shows the triad and, until HC06, possibly `oauth-pilot` still in the overlay. One Mattermost connection. The four removed token env vars are absent.

OWNS: The merge. No file.

INPUTS: HC05 green checks. Fleet operations guide §6.

CONSTRAINTS: Red. Do not merge while the script reports busy. This is restart one of two.

BUDGET: USD 0.

TIER: budget.

REPORT: empty.

### P4 Identity cleanup

#### HC06

```json
{"schema":"card-state.v1","card":"HC06","status":"backlog","phase":"P4","owner_type":"human","owner":"hub-admin","risk_class":"R2","tier":"budget","archetype":"platform","estimate_usd":10,"cap_usd":15,"hours":1,"depends_on":["HC10"],"parent":"HC-EPIC","plan":"docs/plan/hub-consolidation-plan.md","prd":"docs/prd/hub-consolidation-prd.md","human":"hub-admin"}
```

GOAL: Engineering's token matches HC-D4. The four removed seats' tokens are revoked.

ACCEPTANCE: (1) Live rows read first and pasted, scopes only, no secret values. (2) New engineering row stored in the existing secret name from `tokens.js`, not returned as plaintext. (3) Old engineering row and the four removed rows are revoked. (4) A Control API call with the new engineering token is refused for `requests:approve` and allowed for `runners:create`. (5) `oauth-pilot` has no row. If one exists, revoke it too.

OWNS: Token rows. No git file unless the secret name differed from the chart, in which case stop and ask.

INPUTS: `services/control-api/src/tokens.js` secret template. HC-D4.

CONSTRAINTS: Hub token mints and revokes. A persona does not revoke itself. Rollback is a new mint, not an un-revoke.

BUDGET: USD 10, cap 15, for the brief that checks the negative test. The mint itself is the hub admin.

TIER: budget.

REPORT: empty.

#### HC07

```json
{"schema":"card-state.v1","card":"HC07","status":"backlog","phase":"P4","owner_type":"human","owner":"hub-admin","risk_class":"R2","tier":"budget","archetype":"platform","estimate_usd":15,"cap_usd":25,"hours":1,"depends_on":["HC02","HC06","HC07a","HC10","HC13"],"parent":"HC-EPIC","plan":"docs/plan/hub-consolidation-plan.md","prd":"docs/prd/hub-consolidation-prd.md","human":"hub-admin"}
```

GOAL: The five removed workspaces are archived once, without touching the three that stay, and without GT12's second full-roster pass.

ACCEPTANCE: (1) Accepted HC-D3 is carried out: `main`'s OAuth profiles are listed, and `main` is signed in first if they are missing. `oauth-pilot` profiles are then logged out. Do not copy the pilot's auth store. HC02's readout is already linked from the EPIC. HC13's distillation notes are accepted and applied. (2) Overlay entries for the five ids are removed. (3) Exactly one hub-token directive `archive-personas`, personas exactly the five ids, label `hub-consolidation-<date>`, sessions true, palace false, resetRoster false, requireBackup true. A second label is a failed card. (4) The hub is already on the HC07a chart. Quiet window, restart two. That boot copies markdown to `workspace/main/retired/<label>/<id>/` with the section 4.6 banner. The redaction sweep runs before `main`'s index rebuild. `extraPaths` includes `retired`. (5) Audit row lists the archive path. `main`, `engineering`, and `reviewer` are not under that label. (6) Status note lists the label, the backup object name, file counts, distillation links, and the projection path. `main`'s memory index is rebuilt. No `mempalace mine` on this card.

OWNS: The directive and `docs/status/**` note. No pack edit.

INPUTS: `docs/runbooks/agent-memory.md` 5.1. PRD F5. HC02 link on the EPIC.

CONSTRAINTS: Hub token, not a persona token. Do not set `resetRoster`. Do not archive `main`, `engineering`, or `reviewer`. One label and one directive id. If that label's directory already exists, stop. Do not reuse `gt12-2026-09-30` or `hub-rebuild-2026-09-30`. A new label is not how a failed attempt is retried.

BUDGET: USD 15, cap 25.

TIER: budget.

REPORT: empty.

#### HC08

```json
{"schema":"card-state.v1","card":"HC08","status":"backlog","phase":"P4","owner_type":"human","owner":"hub-admin","risk_class":"R1","tier":"budget","archetype":"platform","estimate_usd":10,"cap_usd":15,"hours":1,"depends_on":["HC10"],"parent":"HC-EPIC","plan":"docs/plan/hub-consolidation-plan.md","prd":"docs/prd/hub-consolidation-prd.md","human":"hub-admin"}
```

GOAL: Planka matches the triad. Model matrix is owned by `main`.

ACCEPTANCE: (1) The four users are deactivated, not deleted. A historical comment still shows the old author. (2) They are not managers and cannot call the API. (3) The Model matrix board's owner line says `main`. `engineering` remains the builder in the plan amendment (HC11). (4) `coding-agent` still exists.

OWNS: Planka user state and the one board description. The git half is HC05.

INPUTS: HC-D7. `bootstrap/values/hub-boards.yaml` after HC05.

CONSTRAINTS: No delete. No email address in the card. Hub admin performs the deactivation.

BUDGET: USD 10, cap 15.

TIER: budget.

REPORT: empty.

#### HC09

```json
{"schema":"card-state.v1","card":"HC09","status":"backlog","phase":"P4","owner_type":"human","owner":"hub-admin","risk_class":"R0","tier":"budget","archetype":"platform","estimate_usd":0,"cap_usd":0,"hours":0.5,"depends_on":["HC10"],"parent":"HC-EPIC","plan":"docs/plan/hub-consolidation-plan.md","prd":"docs/prd/hub-consolidation-prd.md","human":"hub-admin"}
```

GOAL: One bot. The specialist bots stay deactivated, including either spelling of the model-ops bot. No bot for `oauth-pilot`.

ACCEPTANCE: Gateway channel status shows one account. A comment lists the bots checked and that none were recreated.

OWNS: Chat admin confirmation. No file.

INPUTS: GT11 note in `docs/status/2026-09-30-hub-rebuild.md`.

CONSTRAINTS: Do not mint a bot token. Do not put a token in git.

BUDGET: USD 0.

TIER: budget.

REPORT: empty.

### P5 Docs and proof

#### HC11

```json
{"schema":"card-state.v1","card":"HC11","status":"backlog","phase":"P5","owner_type":"coder","owner":"engineering","risk_class":"R0","tier":"budget","archetype":"docs","estimate_usd":20,"cap_usd":30,"hours":3,"depends_on":["HC07","HC08"],"parent":"HC-EPIC","plan":"docs/plan/hub-consolidation-plan.md","prd":"docs/prd/hub-consolidation-prd.md","human":"hub-admin"}
```

GOAL: The guide and the model-matrix plan name the triad and the new board owner.

ACCEPTANCE: (1) Fleet operations guide section 2 lists `main`, `engineering`, `reviewer` and points routine work at the jobs in this plan. The accepted-but-not-applied banner in section 2.1 comes off only after the roster is live. (2) Model-matrix plan header records that D12's owner is now `main`, builder `engineering`, reviewer unchanged, hub admin merges red pins. The old decision table is not rewritten in place; an amendment line dates the change. (3) D4 amendment line records glm-5.3 → deepseek-v4-pro → gemini-3.8-flash (accepted HC-D10).

OWNS: `docs/operations/fleet-operations-guide.md`, `docs/plan/model-matrix-plan.md` amendment lines, `docs/prd/model-matrix-prd.md` amendment line for D4 and D12.

INPUTS: HC00 comments. HC07 status note.

CONSTRAINTS: Yellow. Do not change alias pins in fleet. Do not present the amendment as if it had been the 2026-10-08 text.

BUDGET: USD 20, cap 30.

TIER: budget.

REPORT: empty.

#### HC12

```json
{"schema":"card-state.v1","card":"HC12","status":"backlog","phase":"P5","owner_type":"persona","owner":"main","risk_class":"R0","tier":"budget","archetype":"docs","estimate_usd":10,"cap_usd":15,"hours":2,"depends_on":["HC07"],"parent":"HC-EPIC","plan":"docs/plan/hub-consolidation-plan.md","prd":"docs/prd/hub-consolidation-prd.md","human":"hub-admin"}
```

GOAL: Seven days after HC07, compare hub-agents spend with HC02.

ACCEPTANCE: Status note: spend per day, by persona and by job, against HC02 and against the PRD section 9 assumption. Say whether the assumption held. No new savings number without that table.

OWNS: `docs/status/**`.

INPUTS: The same spend route as HC02.

CONSTRAINTS: Yellow. If the rate is above the cap in section 7, stop further alias raises and tell the hub admin on this card.

BUDGET: USD 10, cap 15.

TIER: budget.

REPORT: empty.

### P0b Decisions for v0.2, and the packs that follow them

HC00b is in P0 above. The cards here depend on it.

#### HC07a

```json
{"schema":"card-state.v1","card":"HC07a","status":"backlog","phase":"P2","owner_type":"coder","owner":"engineering","risk_class":"R1","tier":"budget","archetype":"platform","estimate_usd":25,"cap_usd":40,"hours":4,"depends_on":["HC00b"],"parent":"HC-EPIC","plan":"docs/plan/hub-consolidation-plan.md","prd":"docs/prd/hub-consolidation-prd.md","human":"hub-admin"}
```

GOAL: The archive boot can leave one searchable markdown copy under `main`, and a boot with no archive request does nothing new.

ACCEPTANCE: (1) `charts/axle-spoke/tests/test_archive_at_boot.sh` covers an archive request that moves two fixture personas and copies their markdown to `workspace/main/retired/<label>/<id>/` with the section 4.6 banner. `main` itself is not a moved persona in the fixture. (2) A boot with no `.archive-request.json` leaves that directory absent. (3) `palace` and `resetRoster` behaviour is unchanged. (4) A seat with no `retired/` directory still completes its memory index. If a missing directory is an error, the archive boot creates an empty `retired/` on the seats that stay, and still copies files only under `main`. (5) The chart pull request is class a (`charts/axle-spoke/**`). The hub pin of that chart is class b, quiet window, before HC07. Until that pin, the running gateway's archive path is the one GT12 used.

OWNS: `charts/axle-spoke/templates/deployment-gateway.yaml` archive block, and the archive boot test. No directive. No fleet persona list.

INPUTS: Section 4.6. `charts/axle-spoke/tests/test_archive_at_boot.sh`. `docs/plan/merge-classes-plan.md` class A for `charts/axle-spoke/**`.

CONSTRAINTS: The chart change is yellow. The hub pin is red and is a gateway restart. It is not HC07. The copy path is the archive label, not a tenant name.

BUDGET: USD 25, cap 40.

TIER: budget.

REPORT: empty.

#### HC13

```json
{"schema":"card-state.v1","card":"HC13","status":"backlog","phase":"P4","owner_type":"human","owner":"hub-admin","risk_class":"R1","tier":"budget","archetype":"docs","estimate_usd":35,"cap_usd":55,"hours":4,"depends_on":["HC00b"],"parent":"HC-EPIC","plan":"docs/plan/hub-consolidation-plan.md","prd":"docs/prd/hub-consolidation-prd.md","human":"hub-admin"}
```

GOAL: Each of the five retired personas has an accepted distillation note, and the accepted lines are written, before any archive.

ACCEPTANCE: (1) Five notes under `docs/status/`, one per id in section 4.6, each line marked promote, write, re-file, reassign, or drop. `oauth-pilot` confirms there is nothing to copy from the auth store. (2) Reviewer comment on the notes. Hub admin acceptance on this card. (3) Surviving seats contain only accepted lines. `main` filed any re-filed drawers in one session. (4) Open Planka cards named in the notes are reassigned. No user is deactivated here (that is HC08). No token is revoked here (that is HC06). (5) A credential-shaped string does not appear in a note or a copied line.

OWNS: The five status notes and the accepted writes into the three workspaces. No pack pin. No `archive-personas`.

INPUTS: Section 4.6. PRD section 5.4. Runbook 9.1 and 9.6. Live workspaces of the five ids.

CONSTRAINTS: Starts only after HC-D17 is accepted (HC00b). If HC-D17 is rejected, this card's place in the order changes with the recorded decision. Does not mine sessions. Does not delete drawers.

BUDGET: USD 35, cap 55. Four hours across engineering, reviewer, and the hub admin.

TIER: budget.

REPORT: empty.

#### HC14

```json
{"schema":"card-state.v1","card":"HC14","status":"backlog","phase":"P2","owner_type":"coder","owner":"engineering","risk_class":"R1","tier":"budget","archetype":"platform","estimate_usd":70,"cap_usd":105,"hours":8,"depends_on":["HC00b","HC03"],"parent":"HC-EPIC","plan":"docs/plan/hub-consolidation-plan.md","prd":"docs/prd/hub-consolidation-prd.md","human":"hub-admin"}
```

GOAL: `hub-base` 0.1.0 is the triad pack in section 4.7, built and signed, not pinned.

ACCEPTANCE: (1) The card records the agent-packs commit it read for `spoke-base` and `hub`. (2) Validator passes. One fronted persona. Spawn targets are `engineering` and `reviewer`. Seat models match section 4.7 under the accepted HC-D11. If HC-D11 was amended, the seed matches the amendment. (3) No username from the PRD account matrix appears in the pack. (4) Signed image digest on the card. Fleet pin is a later card.

OWNS: `agent-packs` `hub-base/**`. Not `hub/**`, unless HC-D12 said they are the same tree, in which case HC04's remaining work is this card and is not a second pack.

INPUTS: Section 4.7. PRD section 5.5. HC03 so `delegation-tiers` already has the rule.

CONSTRAINTS: Red. `*/pack.yaml` is class b. No fleet pin. No token. Placeholders only.

BUDGET: USD 70, cap 105. If HC-D12 makes this the same tree as HC04, the board counts one pack build, not USD 80 plus USD 70.

TIER: budget.

REPORT: empty.

#### HC15

```json
{"schema":"card-state.v1","card":"HC15","status":"backlog","phase":"P2","owner_type":"coder","owner":"engineering","risk_class":"R0","tier":"budget","archetype":"docs","estimate_usd":15,"cap_usd":25,"hours":2,"depends_on":["HC14"],"parent":"HC-EPIC","plan":"docs/plan/hub-consolidation-plan.md","prd":"docs/prd/hub-consolidation-prd.md","human":"hub-admin"}
```

GOAL: A new hub is described as a pin of `hub-base`, in pack-authoring.

ACCEPTANCE: `docs/runbooks/pack-authoring.md` has a short "new hub" section: extend or pin `hub-base`, placeholders for names, fleet files from section 4.7, and the destructive steps that are not part of bringing the pack up (X3, X6).

OWNS: `docs/runbooks/pack-authoring.md` only.

INPUTS: HC14 digest. Section 4.7.

CONSTRAINTS: Yellow. Does not change the live roster. The fleet operations guide's seat table stays on HC11, after the pin.

BUDGET: USD 15, cap 25.

TIER: budget.

REPORT: empty.

#### HC16

```json
{"schema":"card-state.v1","card":"HC16","status":"backlog","phase":"P3","owner_type":"coder","owner":"engineering","risk_class":"R2","tier":"budget","archetype":"platform","estimate_usd":25,"cap_usd":40,"hours":3,"depends_on":["HC00b","HC14"],"parent":"HC-EPIC","plan":"docs/plan/hub-consolidation-plan.md","prd":"docs/prd/hub-consolidation-prd.md","human":"hub-admin"}
```

GOAL: The fleet file shape for a hub that pins `hub-base` is written down and, for the hub, left unmerged until HC05.

ACCEPTANCE: (1) A draft lists the keys in section 4.7 for `hub/agents-values.yaml`, `hub/values.yaml`, and `bootstrap/values/hub-boards.yaml`. (2) `policies/delegation.yaml` is absent. (3) The Mattermost block matches the PRD matrix: one persona account (`main` / `carlos-admin` on this installation), `axle-control` left as the control-api bot, `hub-admin-assistant` as the assistant user, specialist bots absent, `hub-mm-admin` mentioned only as the HC-D14 break-glass note. (4) The draft is not merged into the live pin. HC05 is the merge, in the quiet window, after HC02.

OWNS: The draft text. The live fleet merge stays HC05.

INPUTS: HC14 digest. PRD section 2.2. HC-D2, HC-D9, HC-D18, HC-D19.

CONSTRAINTS: Red if the pull request touches `hub/**` or `bootstrap/**`. Do not merge it on this card. Do not revoke a token. Do not deactivate an account.

BUDGET: USD 25, cap 40.

TIER: budget.

REPORT: empty.

## 6. Verification and acceptance

- P0: PRD section 10 records HC-D1 through HC-D10 accepted 2026-10-09 12:06 PM CT. HC00b records HC-D11 through HC-D23 before the new cards start. HC02 still gates the archive.
- P1: spend tests green; HC02 table exists before any archive.
- P2: pack validator and the delegation-tiers fixture green; `hub-base` image signed; not pinned until HC10.
- P3: red pull request rendered; quiet merge; three seats in the gateway; HC05b green path writes an audit row and no session.
- P4: distillation notes accepted before the archive; one archive directive; four tokens revoked; engineering cannot approve; archive path contains only the five ids; projection is under `main/retired/<label>` only; one bot; Planka users deactivated; Model matrix owner is `main`.
- P5: guide matches the roster; HC12 table replaces the section 9 assumption.

A reviewer opens this plan, the PRD, the HC02 note, and the HC07 audit id. A green pack CI run is not evidence that the gateway changed.

## 7. Cost estimate

| Card | USD |
|---|---|
| HC01 | 40 |
| HC02 | 15 |
| HC03 | 25 |
| HC04 | 80 |
| HC05 | 40 |
| HC05b | 35 |
| HC06 | 10 |
| HC07 | 15 |
| HC08 | 10 |
| HC11 | 20 |
| HC12 | 10 |
| v0.1 cards | 300 stated line by line; the PRD rounds the build to USD 250 by treating HC02, HC06, HC08, and HC12 as mostly hub-admin time. Cap the higher figure: USD 450 (1.5 × 300) if every card is agent-drafted |
| HC07a | 25 |
| HC13 | 35 |
| HC14 | 70, counted once with HC04 if HC-D12 makes them the same tree |
| HC15 | 15 |
| HC16 | 25 |
| v0.2 added, if the pack is built twice | 170, cap USD 255 |
| v0.2 added, if HC04 and HC14 are one pack | 100, cap USD 150 |

Use USD 300 as the v0.1 board estimate and USD 450 as its cap. v0.2 adds the distillation and the hub-base pack on top, and the pack is paid once. Hub-admin time for the v0.1 cards is about 3 hours (HC00, HC10, HC06, HC07, HC08, HC09). HC00b and the distillation review add about 2 hours.

Run cost: no new service. The production-key assumption is PRD section 9. It is not added to the model-matrix trial's USD 300–400 per day. HC02 and HC12 replace it.

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | USD 300 agent for the v0.1 cards, plus USD 100 to 170 for v0.2; about 5 hub-admin hours | Table above | USD 450 for the v0.1 cards, plus USD 150 to 255 |
| Run cost | None added | Same gateway, fewer sessions | n/a |
| Cost avoided | Unmeasured until HC02. Structural: four seats and their crons gone; green path has no model call | PRD section 9 | HC12 |

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| Archive reseeds removed seats | Medium / high | Pin the triad image before the directive. `resetRoster` false. Personas list is the five ids |
| A second archive directive reseeds the full roster, as GT12 did | Medium / high | One directive id. A new label is a failed card. Do not include `main` |
| Distillation copies a secret into a surviving note | Low / high | Runbook 9.6 before the copy. Reviewer and hub admin accept the note first |
| Two seats write the palace and the second is refused | High / low | `main` files drawers in one session. The other seats wait until that session exits |
| `main` loses OAuth | Low / high | HC-D3 before logout. Profiles are not in the archive |
| Quiet window missed | Medium / high | HC10. Script must exit 0 |
| Engineering token too wide | Medium / medium | Explicit scope list. Negative test on `requests:approve` |
| Spend still unattributed on the Pulse fleet page | High / low | Expected. The spend-log route is the evidence. The runbook says the aggregate has no end user |
| Double-counted savings | Medium / medium | PRD section 9. HC12 is the number that counts |

Rollback of the roster: revert the pack pin and the fleet pull request, re-mint tokens, move `archive/personas/hub-consolidation-<date>/` back, remove the projection, quiet restart. Do not issue a second archive. Planka users can be activated again. Bots stay deactivated unless the hub admin recreates them on purpose. Re-filed palace drawers stay, marked superseded. Deleting them is a later explicit OK.

Decisions: PRD section 10. HC-D1 through HC-D10 accepted 2026-10-09 12:06 PM CT as proposed. HC-D11 through HC-D23 accepted 2026-10-20 by Casey, as recommended. HC-D11 amends D5. The archive gate is still HC-D8: HC07 waits for the HC02 readout, and for HC13.

## 9. Sources

- `your-org/packs-repo:hub/pack.yaml` — 0.3.18 roster, skills, scopes, crons
- `your-org/packs-repo:spoke-base/pack.yaml` — triad, spawn targets
- `your-org/fleet-repo:hub/agents-values.yaml` — pin, tokens, bots, heartbeat, `maxPersonas`
- `your-org/fleet-repo:hub/values.yaml` — governed-gateway personas, runner alias
- `your-org/fleet-repo:bootstrap/values/hub-boards.yaml` — Planka identities
- `your-org/fleet-repo:policies/delegation.yaml` — bounds, no seat names
- `your-org/fleet-repo:policies/merge-classes.yaml` — colours
- `your-org/fleet-repo:docs/pilots/hub-oauth-models.md` — pilot create and roll back
- `brightwire-ai/axle:docs/prd/hub-consolidation-prd.md` — this plan's PRD
- `brightwire-ai/axle:docs/prd/gateway-templates-prd.md` — GT09 shape, archive, HR01 (an earlier change)
- `brightwire-ai/axle:docs/prd/model-matrix-prd.md` — aliases, D4, D12
- `brightwire-ai/axle:docs/status/2026-09-30-hub-rebuild.md` — GT12, bots, missing queue cron
- `brightwire-ai/axle:docs/runbooks/agent-memory.md` — archive-personas, legacy banner, redaction
- `brightwire-ai/axle:docs/prd/mempalace-memory-prd.md` — palace programme this cut does not absorb
- `brightwire-ai/axle:docs/status/2026-10-20-mempalace-p0-spike.md` — writer lease
- `brightwire-ai/axle:docs/architecture/models-and-litellm.md` — seat chains, an earlier change
- `brightwire-ai/axle:docs/adr/ADR-011-mattermost-mention-router.md` — an earlier change
- `brightwire-ai/axle:docs/runbooks/project-fast-path.md` — card turns still wake board personas
- `brightwire-ai/axle:docs/runbooks/pack-authoring.md` — spoke-base layout. agent-packs was not readable for this draft
- `brightwire-ai/axle:docs/runbooks/tenant-spend.md` — attribution gap
- `brightwire-ai/axle:services/control-api/src/spend.js`, `scopes.js`, `tokens.js`
- `brightwire-ai/axle:plugins/litellm-end-user/dist/index.js`
- `brightwire-ai/axle:services/sidecar/src/handlers.js`
- `brightwire-ai/axle:tools/gateway-quiet.sh`
- `brightwire-ai/axle:docs/prd/governance-policy-prd.md` — red and yellow

## Implementation status

- 2026-10-09 — plan drafted with the PRD. Docs only. No card cut, no token, no archive, no cluster change.
- 2026-10-09 12:06 PM CT — v0.1 ACCEPTED with the PRD. HC-D1 through HC-D10 accepted as proposed. HC00 recorded done. Archive still waits for HC02. No card cut, no token, no archive, no cluster change.
- 2026-10-20 — v0.2 draft. Reality check, memory and archive order, hub-base pack, cards HC00b and HC13–HC16, open decisions HC-D11 through HC-D23. Docs only. No card cut, no token, no archive, no cluster change.
- 2026-10-20 — v0.2 ACCEPTED. Casey accepted HC-D11 through HC-D23 exactly as recommended. HC-D11 amends D5. HC-D12 pins the hub to the hub-base tree. Docs only. No card cut, no token, no archive, no cluster change.
