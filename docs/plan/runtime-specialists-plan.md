# Runtime specialists

| Field | Value |
|---|---|
| Status | Draft. Supersedes an earlier change |
| Direction | Casey, 2026-10-24: a spoke's main agent creates specialists itself. No per-specialist pack or fleet pull request |
| Amended | Casey, 2026-11-01 (Hub Mattermost #tenant-d, "proceed with option 1"): a specialist may have one chat channel bound straight to it. D10 is reversed; see [Bound channel](#bound-channel) |
| Repos | This change is axle. One follow-up belongs in agent-packs. One hub switch belongs in your-org-fleet |

#1032 added `pack.writingSeats` so a pack-and-fleet seat (Tenant D `marketing`) would spawn on the spoke's subscription chain instead of `litellm/default`. Its decision table recommended a pack seat (D1) and left SharePoint on main (D5). That is the direction this plan replaces. The chart half of #1032 is not in this branch.

Marketing is the example. Accounting, sales, and any other specialty use the same path.

## What blocks a specialist today

Verified on axle main, not only from the #1032 write-up. agent-packs and your-org-fleet were not readable from this session. The Tenant D numbers below (`maxPersonas` 5, allow `main, engineering, reviewer`, `refreshPersonaPolicy` true, `documents.provider: sharepoint`) are the ones #1032 recorded. The mechanism does not depend on those values.

1. **Boot recopies `main.subagents` from the pack** when `pack.refreshPersonaPolicy` is true. An id main invented is not in `allowAgents` after the next start, so `sessions_spawn` cannot reach it.
2. **`tools` and `subagents` are seed-only.** A persona request cannot set tools, delegation, or `subagents.model`.
3. **The coding-model standard and the model-chain reconciler delete every per-seat `subagents.model`.** `sessions_spawn` then uses `agents.defaults.subagents.model`, which the chart sets to `litellm/default`. `sessions_send` would still use the seat's own `model`. That is why website work delegated as a spawn lands on the cheap coding lane even when the seat's own chain is Grok then GPT.
4. **`tools.agentToAgent.allow` is base config from fleet values.** A non-empty list omits a new id, so `sessions_send` fails. An empty list already means every agent of this gateway.
5. **Per-persona MCP clients and `governedGateway.tenants.<slug>.personas` are fleet-rendered.** The governed gateway refuses an `X-Axle-Persona` it does not know. A SharePoint client for a new id 403s until that gateway also accepts registry ids.
6. **Seat activation is a pack compose, a fleet pin, and a human on customer spokes.** That is the path #1032 recommended. It is a hub-admin step per specialist.

An overlay-only seat can remain on the PVC and still be unreachable, with its spawn model stripped. Surviving the disk is not the bug. Boot reconciliation is. Postgres is the source of truth so a wiped volume can be rebuilt. The overlay index is what boot reads before the control API answers.

## Mechanism

```
main  --POST /api/tenants/<slug>/specialists-->  control API  (Postgres spoke_specialists)
                                                      |
                                                      | directive reconcile-specialists {revision}
                                                      v
sidecar --GET the registry-->  overlay specialists.local.json5
                               agents.local.json5 entry (tools, subagents.model, canSpawn)
                               main.subagents.allowAgents
                               agent-to-agent.local.json5
                               mcp.local.json5 client sharepoint-<id> or gdrive-<id>
                               workspace/<id>/AGENTS.md
boot compose-config reads the same index and does not undo those fields.
```

The base `openclaw.json` `$include`s `overlay/agent-to-agent.local.json5`. The fleet floor is ConfigMap `agent-to-agent.floor.json`. Boot unions active specialist ids when the floor allow list is non-empty. An empty floor allow stays empty, which already admits every agent of this gateway.

Model lanes are `plan`, `review` and `coding`. Input `subscription` is stored as `plan`. The tail is `litellm/default`. Review uses the catalog's second family, `litellm/gemini-2.5-pro`, and does not take the xAI subscription prepend.

| Lane | Seat `model` | `subagents.model` |
|---|---|---|
| `plan` (alias `subscription`) | Left for the model-chain reconciler: the signed-in subscription chain, then `litellm/default` | The same chain. Boot sets the tail; the reconciler leads it |
| `review` | `litellm/gemini-2.5-pro` | The same ref. No subscription rung |
| `coding` | `litellm/default` | `litellm/default`. No subscription rung |

`engineering` and other pack seats keep today's strip. There is no arbitrary model string. An old index that still says `modelTier: subscription` is treated as `plan`.

## Who may do what

| Action | Who | Notes |
|---|---|---|
| Create, update, retire | The spoke's `main` (tenant token, `x-axle-persona: main`), or the platform hub token for repair | Not an operator route. A spoke admin does not create the seat |
| Read | Any persona of that tenant, that tenant's spoke admin, a hub-realm hub-admin | The sidecar reads with the tenant token and no persona |
| Approve a proposal | The spoke admin, when the realm has a `spoke-admins` group. A hub-realm hub-admin when that group is absent | The hub token cannot approve. Main cannot approve its own extra-tool grant. Pulse lists the seats at `/specialists` (spoke) and `/fleet/<slug>/specialists` (hub) |
| Read the roster | A hub-agent token whose only scope is `tenants:read` | The governed gateway uses this token. It cannot write or approve |
| Production website publish | Unchanged | Still the spoke admin. This API does not publish |

Main already files hub tickets through the control-api proxy. The stale line that main does not call `control_api_request` is amended in ADR-009 and in gateway-templates PRD F11. Specialist writes are still only persona `main`. The pack skill that lets main call these routes is the agent-packs follow-up below.

## Guardrails

Hard refuse (not even the spoke admin, because the spoke does not have the thing):

- Model lane other than `plan`, `review` or `coding` (`subscription` is accepted and stored as `plan`).
- Data source the spoke is not connected to. `workspace` is always allowed. `sharepoint` or `gdrive` when `documents.provider` says so, or an MCP server key under `gateway.baseConfigOverrides.mcp.servers` (Tenant D's SharePoint), `gateway.mcp.servers`, `mcp.servers`, or `governedGateway.tenants.<slug>.servers` in hub values.
- `canSpawn` naming `main`, itself, or an id that is neither a pack backplane seat nor another active specialist.
- Id `main`, `engineering`, or any id already on the pack roster.
- Seat count above `budgets.maxPersonas` (pack seats plus active specialists). Unset uses 8.
- Spend cap above the spoke monthly budget (unset uses 50). Raising the budget is the existing budget request, not a specialist approval.
- Instructions plus SOUL, IDENTITY and the MEMORY seed over `min(16000, bootstrapMaxChars or 20000)`. Skills must be pack skill names (the sidecar drops unknown ones and reports them). Tool strings must be `server/tool` or `server/*`.
- A description that is not a routing rule. It must say what to send and what not to send (the words "send" and "do not"). `delegate` and `requestedBy` are required. Create only on an explicit user ask; `requestedBy` is that ask, recorded in the audit.
- A `channel` the spoke cannot route to this seat: a provider other than the spoke's chat (`gateway.channels.msteams` or `gateway.channels.mattermost` with `enabled: true`), an id that is not a Teams conversation id (`19:…@thread.…`) or a 26-character Mattermost channel id, kind `direct`, any `accountId` or bot field, the Teams Axle notices channel (`hubNotices.target`), a peer that a base-owned route already sends elsewhere, or a channel another specialist of this spoke holds or has proposed. A new or moved channel without `channelRequestedBy` is a 400.

Spoke-admin approval, stored as a proposal and not projected until approved:

- `extraTools`. The sidecar also drops a tool whose server is not already in the base or overlay MCP config, except the per-seat document client it creates itself. When `spoke-admins` has members, the spoke admin approves on Pulse `/specialists`. When the group is missing or empty, a hub admin approves on Pulse `/fleet/<slug>/specialists`. The create response includes `approvalSurface.relay` so main can say the same thing in chat. The hub token cannot approve.
- `channel`, when it is new or moves to another channel. Same surface and same approver as `extraTools`. Removing a channel (`channel: null`) narrows the seat and applies at once.

Self-service, applied immediately:

- Name, description, instructions, identity, skills, data access inside the entitlement, model tier, `canSpawn` inside the roster, and a spend cap from the default $25 up to the spoke monthly budget.

Audit events carry `channel`, `channelPrevious` and `channelRequestedBy` when a binding is asked for or changes, and `specialist.retired` carries `channelUnbound`. Events: `specialist.created`, `specialist.updated`, `specialist.retired`, `specialist.pending`, `specialist.approved`, `specialist.rejected`. Actor is `tenant:<slug>/main`, `hub`, or `human:<email>`.

## Decision table

#1032's table is not carried forward. D1 (pack seat), D5 (SharePoint stays on main), and D7 (Casey approves the first activation) are reversed. D2 is replaced by the per-seat tier. D3, D4, and D8 are obsolete for this path. D6 (do not build ME09) still stands: the runner is not the author.

These are the decisions this design already encodes. Each recommendation is what the code does. A reversal is a small change, called out where it is.

| ID | Question | Recommendation | In this change |
|---|---|---|---|
| D1 | Where does a specialist live? | A spoke-scoped Postgres registry. Boot reconciles it into a seat. Not a pack persona and not `pack.writingSeats` | Implemented |
| D2 | Who creates it? | Main, only after an explicit user ask (`requestedBy`), and only after it confirms the name, the data, the lane and the delegation rule. The admin approves only extra tools | Implemented |
| D3 | Which model strings? | Lanes `plan`, `review`, `coding`. `subscription` is stored as `plan`. Tail `litellm/default`. Review is `litellm/gemini-2.5-pro` with no subscription prepend | Implemented |
| D4 | Which data can a specialist read? | `workspace` always. SharePoint or Drive from the connected document MCP servers (including `gateway.baseConfigOverrides.mcp.servers`) and the governed-gateway tenant server list, through a per-seat loopback client | Implemented in the spoke. The governed gateway accepts the id only after D12 |
| D5 | User-delegated Graph and sharing links? | Personal OneDrive, user-delegated Graph and sharing-link materialization stay on main on the person's current signed-in turn. Connected document MCP parity follows website PRD D11 and P10 under the guards below; it grants no personal OAuth scope | Baseline retained; eligible per-turn document reads depend on default-off #1267 + agent-packs #333 |
| D6 | Extra tools? | Admin approval, and only a server the spoke is already connected to. Spoke admin when the group exists; hub admin when it does not | Implemented. Pulse pages are the surface |
| D7 | Spend? | Default cap $25. A cap above the monthly budget is a hard refuse at configure time (unset monthly uses 50). The runtime meter warns and audits. It does not halt the seat (Casey, 2026-10-06). Nothing is metered in dollars on the plan lane; `spendCapUsd` means something for the LiteLLM tail | Warn + audit. No halt |
| D8 | How many? | The roster is `governedGateway.tenants.<slug>.personas`, else `gateway.mcpPersonaClients.personas`, else a non-empty `gateway.agents.agentToAgent.allow`. An empty allow list is not the triad. `rosterSource: unlisted` leaves pack seats empty and the count is specialists only; the sidecar still refuses an id that exists in pack defaults. Occupied seats must fit `maxPersonas` | Implemented |
| D9 | Who may the specialist spawn? | Default none. Main may add pack backplane ids (`engineering`, `reviewer`, …) or other active specialists. Not `main`, not itself. Website work is not forced through reviewer | Implemented |
| D10 | Does the specialist have a channel? | **Reversed by Casey, 2026-11-01.** Optional, at most one: a peer route under the spoke's one bot (account `default`, the same bot as main) on the spoke's chat provider. Main asks for it only when the user asks (`channelRequestedBy`); it takes effect only after the spoke admin approves, or a hub admin when the realm has no `spoke-admins` group. The seat signs its replies `— <name>`. Everywhere else people still talk to main. A bound channel does not give the seat the user's delegated Microsoft Graph identity: D5 stands | Implemented. See [Bound channel](#bound-channel) |
| D11 | Instructions vs the workspace file? | The registry is the source of truth. The sidecar rewrites `workspace/<id>/AGENTS.md` when the stored text changes. Edits in the file stick until the next registry update | Implemented |
| D12 | How does SharePoint auth accept a new id? | One hub switch: `governedGateway.specialistRoster` points at the control API with a hub-agent token scoped to `tenants:read` only, minted by a human through `tokens:mint`. Not the platform hub token. The gateway unions active registry ids with the fleet persona list. Default off. Roll fleet-canary first | Code is in this change, default off. The fleet values are a follow-up |
| D13 | Planka as a specialist? | Not a `dataAccess` value. A per-seat Planka identity needs a Planka user. This cut grants the shared tenant client's read tools (`planka__planka_*` from `services/mcp/planka/tools.yaml`) | Read tools are on the seat. A per-seat Planka user is still a follow-up |
| D14 | Retire? | Drop the roster entry, `allowAgents`, the peer-send id, and the document client. Leave the workspace. Archive stays the existing hub path | Implemented |
| D15 | How does main call the API? | One fleet-wide spoke-base skill that creates, updates and retires, and that rewrites the main text which still forbids runtime seats. Not a skill per specialty. The API rejects every persona except `main` | Not in this repo. The skill text is below |

Nothing else should need a product call before a spoke can use the path, once D12 is turned on and D15 ships. D7's missing meter and D13 are explicit limits, not blockers for a marketing seat that reads SharePoint and writes the workspace.

## Document access reconciliation (website PRD D11)

The [website PRD](../prd/website-module-and-website-specialist-prd.md)'s **D11 document parity**
is separate from this plan's **D11 instructions vs workspace file**; that decision row is unchanged.
Website D11 extends connected document access through P10 (an earlier change and agent-packs #333),
not through user-delegated Graph or personal OneDrive permission for a specialist. D5's personal
scope stays on main. Main derives `dataAccess` from connected sources; an unconnected source
is still refused. SharePoint, Drive and RAG reads retain their connector's source read guards,
tenant allowlists, actor ACLs and membership rules.

The reviewed P10/#333 delegated actor passthrough applies only to eligible governed **document
MCP reads**, including the guarded RAG path. It does not apply to Control API calls. Media fetch
through `site_preview_push`/Control API still requires signed-in-main materialization on the
person's current turn, then a `/media/` path in the specialist brief. Do not promise specialist or
delegated Control API media copying, even after P10 is pinned. Earlier website PRD W8 language
suggesting that target does not expand this reviewed boundary.

`governedGateway.tenants.<slug>.actorPassthrough` remains **default off**. This documentation
changes no flag. Enablement is the separate website-plan rollout after the #1267 gateway guard
is pinned before or with a bound channel on an actor-ACL tenant, with canary, audit visibility,
notice and admin approval satisfied. The gateway supplies a per-turn binding from the trusted
session; the model cannot supply an actor. Missing, expired or mismatched bindings fail
closed to the no-actor source policy (`openSites` only where applicable). No actor is inherited by
`sessions_spawn`, crons, heartbeats or hub-started turns, persisted in specialist state, or borrowed
from the last person to message. A document-read grant never authorizes a production publish.

## OpenClaw entry

The sidecar writes this shape for each active seat. Boot's model standard and the model-chain reconciler leave the lane rules above in place.

- `tools.fs.workspaceOnly` is on.
- `tools.deny` matches a backplane seat: `message`, `exec`, `process`, `gateway`.
- Memory tools: `memory_search`, `memory_get`, `mempalace__*`, `rag__*`.
- `sessions_spawn`, `sessions_send`, `sessions_yield` and `agents_list` when `canSpawn` is non-empty.
- Document tools use both OpenClaw names: `sharepoint-<id>__*` and `sharepoint-<id>/*` (and the same for `gdrive`).
- Spawn inheritance: OpenClaw gives a spawned child the overlap of the requester's tools and the child's. Main does not carry the specialist's document client, so a Tier 2 spawn would lose SharePoint. The seat's own memory and documents are reached with `sessions_send`. When main already has a non-empty `tools.allow`, the reconciler appends the specialist's document patterns to that list so a spawn can keep the client. It does not invent an allow list when main has none.
- `IDENTITY.md` from `identity`. `MEMORY.md` is seeded once and then left alone. `SOUL.md` comes from pack persona layers (`layers/soul.md`, `persona-layers/SOUL.md`, or `defaults/persona-layers/*.md`) when those files exist and the result still fits the bootstrap budget. Otherwise the short platform soul is used.
- Shared Planka read tools (`planka__planka_status` through `planka__planka_list_board_members`). No per-seat Planka identity.
- Optional `crons`, at most five, applied by the pack-crons applier from `overlay/specialist-crons.json` (`--extra`). Declaration key `axle.specialist.<id>.<name>`. Each job is isolated, light-context, timeout 30–1800 seconds, and `--no-deliver`.
- `workspace/main/SPECIALISTS.md` and `workspace/SPECIALISTS.md`, rewritten every reconcile, under 1,500 characters. One block per active seat: id, when to delegate, what it may read, lane, and whether to `sessions_send` or spawn.

## Bound channel

Decided by Casey on 2026-11-01 instead of converting Tenant D's marketing seat to a pack seat. It is the same opt-in ADR-009 (1) already allows a pack backplane seat, now available to a registry seat.

- **Shape.** `spec.channel` is `{provider, id, kind, label?}`. `provider` is `msteams` or `mattermost`. `kind` is `channel` (default) or `group`; a direct message is refused. There is no account field: the route is always `match.accountId: default`. On Teams that is the only bot the gateway has (gateway-templates PRD D1), on Mattermost it is main's bot. A second bot per specialist is not an option.
- **Request.** Main sends `channel` and `channelRequestedBy` (the user's ask, in their words) on create or update. Main does this only when the user explicitly asks for people to reach the seat in that channel.
- **Approval.** Adding or moving a channel always stores a proposal, even when everything else would apply at once. A live seat keeps its live spec, unbound, until the decision. Approve re-checks every hard refuse, including a channel another seat took while the proposal waited.
- **Projection.** The sidecar owns only routes in `bindings.local.json5` whose `agentId` is a registry id and that carry `match.peer`. It writes `{type: route, agentId: <id>, match: {channel, accountId: default, peer: {kind, id}}}` ahead of the account-wide route to main, and leaves every other route as it was. It refuses (state `conflict`) when any other route already sends that peer, to main or a pack seat. A **new** binding is written only when main has a session in that conversation (`sessions.list`), which proves the bot is in the channel and has received a message there; otherwise the state is `unverified` and nothing is written. A route already on disk is kept without that check, so a boot before the gateway answers does not drop it.
- **Remove.** Retire, `channel: null`, or a move drops the seat's route on the next reconcile. The previous file is kept as `.bindings.local.json5.prev`.
- **Restart.** OpenClaw applies bindings on restart only (`docs/runbooks/channels.md` section 5). A binding change sets `needsRestart`; the sidecar restarts between turns, or defers and the control API queues the `restart` directive, exactly as for a new document client. `projection.channelBinding` is `restart`, `unchanged` or `none`.
- **State.** The reconcile result has `channels.<id>.state` (`bound`, `unverified`, `conflict`) and a reason. The control API stores it as `channelState` on the row; Pulse shows it in the Channel column.
- **What the seat is told.** Only once the route is live: SOUL says people reach it in that one channel under the spoke's one bot, that everywhere else people talk to main, that it ends every reply there with `— <name>` (IDENTITY.md repeats the line), and that it acts with its own data access only. `SPECIALISTS.md` adds `Channel: <provider> <label> (bound to this seat)` so main can point people there. The seat keeps `tools.deny: message`: it answers in its channel through the normal reply path and cannot post anywhere else.
- **Identity (D5 stands).** A message in the bound channel is still the spoke's bot talking to the specialist. The seat does not receive the writer's delegated Microsoft Graph token, OneDrive, or sharing rights. User-delegated work stays with main on the Teams turn.

## Create, then usable

Agent entries reload live (hybrid reload). The sidecar waits up to 60 seconds for `agents.list` to show the new ids. A new document client, or a peer-send allow change, needs a gateway restart between turns. In signal mode the sidecar restarts when the gateway is idle (90 second idle wait). If it is not idle, or the restart mode is pod-delete, the result sets `restartDeferred` and the control API queues a `restart` directive after the result is posted, so the pod is not deleted before the result lands. A restart already queued or dispatched is not duplicated.

## Persona header

The sidecar control proxy sets `x-axle-persona` from the OpenClaw session's agent id, lower-cases it, and drops a value that is not a persona id. The model does not invent the header. On every route except specialist writes it only names the actor. Specialist create, update and retire require persona `main`. A bare worker spawned on main's own id runs in main's session, so the tool call still presents persona `main`. A worker spawned as any other seat does not. A non-main persona cannot write. The hub token cannot approve.

## Idle seats

`last_activity_at` is set on create and update. The reconcile result reports session-directory mtimes under `runtime/agents/<id>/sessions`. The result hook moves `last_activity_at` only when that stamp is newer. Workspace mtimes are ignored, because the reconciler just wrote `AGENTS.md`. `GET` returns `idle: true` when the seat is active and last activity (or `created_at`) is 14 days or older. There is no new nightly job. The list is what the ADR-009 review reads.

## Rollout and verification

ADR-012: fleet-canary first, then tenant-a-energy, then tenant-d. Each step is a spoke chart bump, the agent-packs skill pin, and (for the first step) the hub roster switch below. Do not enable the switch for a later spoke until the canary acceptance test has passed. The governed gateway is shared: the URL is one switch, and a spoke with no registry rows is unchanged. Still roll the skill and the spoke chart one tenant at a time.

Acceptance, on fleet-canary, with a person watching:

1. Main creates a SharePoint-reading plan seat because the user asked. The description is a routing rule. `requestedBy` is that ask.
2. The gateway restarts (the document client and the peer-send allow need it).
3. `sessions_send` to that seat runs the OAuth chain and reads a file.
4. Retire removes the seat from `agents_list` and from the peer-send allow. The workspace files stay.

Bound channel acceptance, on fleet-canary, with a person watching:

5. In a scratch channel where the bot already answered once, the user asks main to let the seat answer there. Main updates the seat with `channel` and `channelRequestedBy`; the response is `pending`.
6. Main cannot approve. The approver from `approvalSurface` approves on Pulse. After the restart, `openclaw agents list --bindings` shows the peer route to the seat and Pulse shows `bound`.
7. A message in that channel is answered by the seat and signed `— <name>`. A message anywhere else is answered by main.
8. The same seat cannot read the writer's personal OneDrive in that channel.
9. `channel: null` (or retire) removes the route after the next restart; the channel answers from main again.

## What this change implements

- Table `spoke_specialists`, including `last_activity_at`. Routes `GET/POST /api/tenants/:slug/specialists`, `POST /:id`, `POST /:id/retire`, `POST /:id/decision`. Not on `HUMAN_ROUTES`. A hub-admin human may POST the decision; the handler refuses when a `spoke-admins` group exists.
- Pulse spoke page `/specialists` and hub page `/fleet/<slug>/specialists`.
- Directive `reconcile-specialists`. Callers cannot send it. The control API sends `{revision}` because a directive body is capped, and the sidecar GETs the registry. The completion hook records activity and queues a deferred restart.
- Sidecar projection, including `SPECIALISTS.md`, persona files, crons, and main's document-tool allow when that list already exists. Startup reconcile. Model-chain lanes `plan`, `review`, `coding`.
- Chart: agent-to-agent `$include`, floor file, boot tolerates a missing floor, coding-model standard leaves plan-lane seat models and pins review, pack-crons `--extra`, sidecar can write `workspace/<id>/`.
- Spoke proxy resource `specialists` (POST allowed; the API checks persona `main`).
- Bound channel (2026-11-01): `spec.channel` and `channelRequestedBy`, the approval rule and the hard refuses above, column `channel_state`, the sidecar peer route with the session check, the restart effect, SOUL/IDENTITY/`SPECIALISTS.md` wording for bound and unbound seats, Pulse Channel column. The overlay bindings merge now keys a peer route apart from the account-wide route on the same bot, and validates `match.peer`.
- Governed gateway `runtimePersonas`, off unless `SPECIALIST_ROSTER_URL` and a token file are set. Chart values `governedGateway.specialistRoster.enabled: false`. A hub-agent with `tenants:read` may GET the registry.

## What is planned and not in this change

`your-org/packs-repo` and `your-org/fleet-repo` were not readable from this session (the integration cannot resolve those repositories), so the follow-up pull requests were not opened. The text below is what those pull requests should contain. It is not a line-numbered patch of files this checkout has not seen.

1. **agent-packs (D15).** One spoke-base skill, fleet-wide. Also one line in main `AGENTS.md` next to the `ENVIRONMENT.md` line: `At session start, read SPECIALISTS.md and delegate from it.` Replace the sentences in `delegation-tiers` and `subagent-lifecycle` that say a new seat is "pack + fleet, then a reviewed restart" and "not a persona request". The replacement is: a pack persona is still a ticket; a runtime specialist is created with the user through this skill, inside the spoke's entitlement, and extra tools wait for an admin. Proposed skill file `spoke-base/skills/runtime-specialists/SKILL.md`:

```markdown
# Runtime specialists

Main creates, updates and retires a specialist when the user asks for one.
Marketing, accounting, sales and any other specialty use this skill. There is no pack pull request and no fleet pull request per seat.

Before you create, confirm with the user: the id, the name, what to send and what not to send, the lane (plan, review or coding), which connected documents it may read, and the delegation rule.

Then POST /api/tenants/<this spoke>/specialists with persona main. Required fields:

- id, name
- description: a routing rule that contains "send" and "do not"
- delegate: the rule you confirmed
- requestedBy: the user's ask, in their words
- instructions
- modelTier: plan, review, coding, or max (subscription is stored as plan; max is opt-in and pins litellm/max)
- dataAccess: workspace, and sharepoint or gdrive only when this spoke already has that server

A response with status pending is waiting for an admin. Read approvalSurface.relay and tell the user that. You cannot approve it.

Update with POST /api/tenants/<slug>/specialists/<id>. Retire with POST .../retire. Reach the seat with sessions_send so it keeps its own memory and its document client. Spawn it only when its SPECIALISTS.md block says it may be spawned.

Read SPECIALISTS.md at the start of the session.
```

2. **Fleet (D12), fleet-canary first.** A human mints a hub-agent token with `tokens:mint` and only the scope `tenants:read`. Store it in a Secret key `token` named for the canary, for example `specialist-roster-token`. Do not use the platform hub token. In the fleet-canary environment's hub values:

```yaml
governedGateway:
  specialistRoster:
    enabled: true
    url: http://control-api.<platform namespace>.svc:8080
    tokenSecret: specialist-roster-token
```

The gateway GETs `/api/tenants/<slug>/specialists?status=active`. Leave tenant-a-energy and tenant-d off this switch until the canary acceptance test passes. If the fleet has one shared governed gateway, enabling the URL is global and spokes with no rows stay as they are; still pin the skill and the spoke chart to canary first.

3. **Spend meter (D7).** The configure-time ceiling stays. A later meter may warn. It must not halt a seat.
4. **Planka user provisioning (D13).** The shared read client is already projected. A per-seat Planka user is built behind an off-by-default switch and a human approval (website plan U13): [specialist Planka seats](../runbooks/specialist-planka-seats.md). Live acceptance is pending.
5. **Archive on retire (D14 follow-on).** Use the existing archive-personas path when a spoke wants the files removed. This cut does not delete them.
6. **Do not build ME09.** A website runner is not the author of the specialist's copy.
7. **agent-packs, bound channel.** The spoke-base `runtime-specialists` skill gains: ask for a channel only when the user asks for people to reach the seat there; send `channel` (`provider` the spoke's chat, `id` the Teams conversation id or Mattermost channel id, optional `label`) and `channelRequestedBy`; the bot must already be in that channel and have received one message; relay `approvalSurface.relay`; after approval and restart tell the user the seat answers there and signs; `channel: null` removes it. Main's Delegation text: a bound seat is reached by people in its channel and by `sessions_send` everywhere else. `spoke-base/defaults/bindings.local.json5` comment: runtime specialist peer routes are written by the sidecar, do not hand-edit them.
8. **your-org-fleet.** No values change is needed for the feature. Rolling it out is the spoke chart and sidecar/control-api image pins in ADR-012 order, and for Tenant D the marketing seat's channel request after the pins.

## API sketch

`POST /api/tenants/<slug>/specialists` with persona `main`:

```json
{
  "id": "marketing",
  "name": "Marketing",
  "description": "Send website and campaign drafts. Do not send legal work.",
  "delegate": "Send campaign drafts and site copy. Do not send contracts.",
  "requestedBy": "Casey asked for a marketing seat that reads SharePoint",
  "instructions": "You write and review this spoke's website and campaigns. Read the spoke's SharePoint files before you draft.",
  "skills": ["site-copy"],
  "dataAccess": ["sharepoint"],
  "modelTier": "plan",
  "canSpawn": [],
  "spendCapUsd": 25,
  "channel": { "provider": "msteams", "id": "19:…@thread.tacv2", "label": "#marketing" },
  "channelRequestedBy": "Ana asked that people reach marketing in the Marketing channel"
}
```

`dataAccess` always gains `workspace`. `modelTier: "coding"` pins both the seat and its spawns to `litellm/default`. `modelTier: "review"` pins both to `litellm/gemini-2.5-pro`. `modelTier: "max"` pins both to `litellm/max` and takes no subscription rung. `POST /api/tenants/<slug>/specialists/marketing` updates. `POST .../retire` retires. `POST .../decision` with `{ "decision": "approve" | "reject" }` is the spoke admin when the group exists, and a hub admin when it does not, and only when a proposal is waiting.

A create that needs approval returns `201` with `status: "pending"`, `approval` set to `spoke-admin` or `hub-admin`, and `approvalSurface`. The seat does not appear in the overlay until the decision approves it. An update of a live seat that needs approval keeps the live spec and stores `proposal`. `projection.usableAfter` is `reload` or `restart`.

## Template identity and drift (website plan U11/P11)

A create or update body may carry `template` to say which shipped seat template the specialist follows:

```json
{ "template": { "name": "<role>", "version": "1.0.0" } }
```

- `name` is the template role (the directory under `spoke-base/skills/runtime-specialists/templates/`). `version` is `MAJOR.MINOR.PATCH` and must equal the version this spoke's pack ships right now. These are the only accepted keys. A body that sends `digest`, `drift`, `url`, `contents` or any other key under `template` gets `400`. Fields such as `templateDrift` or `drift` at the top level are ignored, never stored.
- Authority is the catalog the spoke's own sidecar reads from its mounted pack (`services/sidecar/src/templates.js`) and posts in telemetry as `specialistTemplates`. The Control API never fetches a template and never takes contents from the request. A catalog posted by a tenant principal with a persona (a model session through the loopback proxy) is stored as `untrusted`. The Control API re-validates the newest stored catalog on every read.
- Sidecar scan rules: no symlinked file or directory, role directories must be slugs and equal `template.json` `role`, at most 12 templates, `template.json`, `AGENTS.md` and `SOUL.md` at most 16 KiB each, and the compact catalog at most 12 KiB of the 64 KiB telemetry body. A template may not carry `extraTools` or `crons`. One bad template makes the whole catalog `invalid`, with no templates. Catalog status is `ok`, `absent` (the pack ships none), `invalid`, `oversize`, `unreported` (no telemetry row carries a catalog, for example an older sidecar) or `untrusted`.
- Refusals: no `ok` catalog gives `409`. An unknown name gives `400`. A version other than the shipped one gives `409`. Nothing is stored.
- Stored: `spec.template = { name, role, version, digest, boundAt }` inside the existing `spec` and `proposal` JSONB. No column and no migration. Rows without `template` (legacy) stay valid and read as `templateDrift.status: "unbound"`. An update that omits `template` keeps the binding. `template: null` clears it. An update that sends `template` is always validated, including for a pending row.
- A binding grants nothing. Entitlement, the hard refuses and the extra-tool approval are unchanged. `extraTools` on a templated seat still waits for the admin.
- Approval: a binding that a proposal adds or changes is re-checked against the current catalog when the admin approves. If the version or the digest moved, the approval gets `409` and main re-proposes. A binding carried unchanged from the live seat is not re-checked. A pack bump shows up as drift.

Every specialist read (`GET` list or one, create, update, decision) returns `templateDrift`, computed by the server, and `proposalTemplateDrift` when a proposal is waiting:

- `status`: `unbound`, `unknown` (no valid catalog, or a field the server cannot judge, such as `dataAccess` without the entitlement), `in-sync` or `drift`.
- `template` (bound name, version and digest), `current` (the version and digest the pack ships now), `catalogStatus`.
- `fields`: `version`, `digest`, `description`, `delegate`, `modelTier`, `instructions` (normalised AGENTS.md, a blank line, then SOUL.md, against the stored instructions), `extraTools`, `crons`, `skills` and `canSpawn` (`{status, missing, extra}`; skills expect the template's `documentSkills` for each source the seat has), and `dataAccess` (`match`, `narrower` for an opt-out or a narrower seat, or `unknown`). `narrower` and every `mismatch` count as drift. `id` and `name` are the person's choice and are not compared.
