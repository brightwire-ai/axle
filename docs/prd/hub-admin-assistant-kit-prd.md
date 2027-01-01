# PRD: Hub Admin Assistant kit (out of band, tool-agnostic)

| Field | Value |
|---|---|
| Status | v0.4 draft, 2026-11-04. v0.1 reviewed by Codex `gpt-6-astra` (high effort): FAIL, 3 blockers, 15 major, 2 minor. v0.2 folded in every finding (section 19). v0.3 records Casey's answers to the four thread decisions (post `u37cyta7k3r4bpoa7gctcyg9fw`, 10:30 CT): AK-D1 approval channel (section 7.8), AK-D3 Teams pending a hands-on test, AK-D4 routines server side, AK-D5 merge-permission matrix (section 9.14) and a Hub Pulse page (section 9.15). v0.4 records Casey's "proceed with recs" (post `9hewejuogjgf3ygh7bbehk18sy`, 12:38 CT): AK-D1, AK-D2, AK-D5, AK-D6 and AK-D7 are decided with the recommended option (section 17). AK-D3 waits on spike S2a. AK-D8 (the Grok Bot legacy lane, numbered AK-D7 in v0.2 and v0.3) is decided (a) (Casey, 2026-11-04 3:55 PM CT, post `g8ps4ix69pr5mc3pxmyd9oui4a`, section 17). Docs only. Nothing is built or deployed by this document |
| Owner | platform |
| Author | Claude Code (Opus 5.5) on the Mac Studio, for Casey, card [ADMIN-KIT-PRD](https://boards.axle.example.com/cards/9000000000000001115) |
| Critic | Codex `gpt-6-astra`, high effort, as an independent reviewer (Fable 5 was not used: the admin@ plan lacks the usage credits). The full review is kept in the job folder on the Mac Studio. Its findings and what was done with each are in section 19 |
| Origin | Casey in hub Mattermost `#azure-tenant-d-hub`, thread `3zb839sm4bgwfkmr99my3bndaa`, post `i86joaubd7d5xrsw1tyezjtfgo` (2026-11-04 09:52 CT): "proceed with drafting the PRD ... include any changes to the MCP server or control API ... start with the Tenant A Azure deployment before we change or cut over the Brightwire Cloud deployment" |
| Parent | [Hub admin assistant kit](hub-admin-kit.md) v0.8 (HK-D1 to HK-D14). This PRD changes the parent's trust model and how the assistant is reached. Section 14 lists, decision by decision, what this PRD keeps, amends or replaces |
| Related | [Hub admin permissions](hub-admin-permissions-prd.md) (HP-D1 to HP-D8), [Server-side tools](hub-admin-server-tools-prd.md) (ST-D1 to ST-D16), [Operator MCP decisions](operator-mcp-decisions-prd.md) (F1 to F13, N1 to N3a), [IT operator](it-operator-prd.md), [ADR-011](../adr/ADR-011-mattermost-mention-router.md), [ADR-015](../adr/ADR-015-hub-admin-routines-on-the-server.md), [mention responder escalation](../guides/mention-responder-escalation.md) D1 to D8, [Azure enterprise deployment](azure-enterprise-deployment-prd.md) |
| Plan | [hub-admin-assistant-kit-plan.md](../plan/hub-admin-assistant-kit-plan.md) |
| Cost | Four time-boxed feasibility spikes first (S2a, S1 to S3: about USD 280, plan section 2.0). Indicative build after the spikes: about USD 2,300 of agent spend in total (cap 2,800) plus about 30 hub-admin hours (section 16). The number is re-estimated from the spike results before any build unit is dispatched (section 16). Run cost: no new always-on hub service. One small poller runs per deployment on the operator's machine, and model spend comes from that deployment's CLI subscription |

## 1. Problem

The hub admin assistant holds the strongest credentials in an Axle installation: cluster admin, cloud admin, fleet merges and Keycloak admin. Today, chat text can wake it, and anyone in a hub channel can write that text, including the hub's own agents. The hub is an always-on agent platform that reads untrusted content all day: tickets, email, web pages and documents. Today the damage an attacker can do through the hub is capped by the hub agents' lower permissions. A wake path from the hub to the assistant removes that cap. An injection that reaches a hub agent can post `@hub-admin-assistant` in a thread and get the assistant to read attacker text and act on it.

These are the specific gaps, verified on `main`:

1. **Agents wake the assistant.**
   - The `hub-escalation` skill (agent-packs `hub` and `hub-customer`) tells `main` to post `@hub-admin-assistant Escalation:` first, and to reach the human only after 30 minutes.
   - Brightwire's router rule lists `carlos-admin`, an agent account, in `agentAuthors`, which lets it wake the assistant rule.
   - A request parked as `Decision needed:` inserts a synthetic assistant row straight into the queue, outside the rule checks (`requests.js`, #1275).
   - The hourly sweep names the assistant on human-only cards (`sweep.js`).
   - Worker REPORTs on assistant-owned cards wake the assistant (HK-D14).
2. **The assistant reads attacker-controlled text and can act on it in the same run.**
   - The webhook body carries up to 8,000 characters of post text (`mention-router.js` `MAX_TEXT`), and the responder then reads the whole thread.
   - Nothing separates investigating a problem from changing things.
3. **The assistant runs with the hub admin's own authority.** Unattended runs, such as the Grok Bot webhook routine and harnesses started by the poller, use the hub admin's human MCP sign-in (HK-D7 as amended). That makes them human sessions, which may merge any class including `core` once checks are green when `hubAdmin.mergeWithoutApproval: true` is set (`repomerge.js` `assertCanMerge`).
   - The poller's own client-credentials token is not the problem. The MCP edge advertises the hub-admin catalog to it (`mcp-axle/src/exchange.js`), but the Control API verifies it as kind `service-account` with no role and no scopes (`control-api/src/oidc.js`), and merge refuses that kind.
   - The problem is the harness's separately cached human sign-in. The server cannot tell an unattended run from Casey at the keyboard.
   - The merge keys in `policies/hub-admin.yaml` (`merge.class_a`, `class_b`, `core`) are guidance for the model only. The server never reads them.
4. **The behaviour lives in one vendor's account.** The Brightwire responder is a Grok Bot webhook routine plus a Grok Bot job sweeper. An enterprise IT admin cannot be handed a Grok Bot account, and the Tenant A and EC hubs have no Grok Bot.
5. **The enterprise hubs are on Teams, and nothing there can wake the assistant.**
   - Tenant A's hub runs Teams only: `chat.provider: teams`, `mentionRouter.enabled: false`, no hub Mattermost.
   - The chart forbids the Mattermost router on a Teams hub (`_helpers.tpl`).
   - The mention queue rejects every Teams call with 409 `unsupported_on_hub` before it handles the caller or the row.
   - The Teams chat client knows only one bot identity (`hubchat/teams.js`).

## 2. Goals

| Goal | Evidence of success |
|---|---|
| G1 Out of band, with a stated blast radius | No elevated credential that the hub lacks is ever used without a human present at the operator's machine. Anything chat can set in motion runs with authority the hub already holds (its own GitHub App, its own cluster identity, its own workflows), and only after the approval checks pass. A compromised hub therefore gains nothing from the kit beyond what it can already do with its own identity. Section 11 lists that boundary effect by effect |
| G2 Tool-agnostic kit | The same kit drives Cursor CLI (Brightwire), Claude Code (Tenant A) and Codex (EC). Switching tools changes one harness entry in the poller config. The only local files that shape behaviour are rendered from one signed template, and `kit doctor` checks each of them against its expected digest (section 12) |
| G3 Hand-off ready | An enterprise IT admin gets a written install and hand-off checklist (section 12.3). It needs no Grok Bot account, no VM and no Brightwire credential |
| G4 Wakes go downhill | Only a verified human hub admin can wake the assistant from chat. Hub agents escalate to the human, by card and by `@<hub admin>`, and never to the assistant. The server may also wake it, in the restricted tier only, under the two exceptions in section 6.3 |
| G5 Investigate first, then approve | A chat-started run can read and collaborate, but it cannot change anything. A change is a saved, hashed **Plan N**. The server executes it itself, exactly as saved, after `@hub-admin-assistant approve [plan N]` from a verified human. The model never holds the authority to execute |
| G6 Policy as code, enforced by the server | Kit defaults ship in the signed release. Each deployment's overlay lives in its fleet repo, where CI validates it and a human merges it. The MCP server serves the resolved policy and skills and enforces the keys that affect permissions. Every privileged effect has a durable record that names the policy version it ran under |
| G7 Tenant A first | The flow is proven on Tenant A (Azure, Teams, Claude Code), then on EC. Only after both does Brightwire cut over from the Grok Bot webhook to the Cursor CLI poller. Each step has exit criteria (plan) |

## 3. Non-goals

| # | Non-goal | Why |
|---|---|---|
| X1 | An admin space, admin seat or admin mode inside the hub | Withdrawn in the thread (2026-11-04). It would put admin powers inside the always-on platform that is exposed to injection, and remove the cap on what an attacker can do through the hub |
| X2 | A VM or a second Grok Bot account per deployment | Replaced by macOS users per deployment and an on-demand CLI (thread) |
| X3 | Moving coding work to the assistant | Coding stays with the hub's engineering and reviewer seats (ADR-006) |
| X4 | Unattended local elevated actions in v1 | Approving one from chat needs an approval that a compromised hub cannot forge, and v1 has none (review R1). Local elevation stays attended (section 7.6). This is a later PRD |
| X5 | One-time approval codes | A code delivered and checked through the same hub adds no independent authority (R1). Casey dropped codes in the thread |
| X6 | Customer content | The assistant works on infrastructure and configuration |
| X7 | The hub agents' Teams relay (Azure plan unit 14) | Tracked separately. This PRD adds only an intake for the admin assistant |

## 4. Personas

| Persona | Who | What they do with the kit |
|---|---|---|
| Hub admin (operator) | Casey for all three deployments today; an enterprise IT admin after hand-off | Wakes the assistant from chat, approves plans, and runs attended sessions in a terminal for anything that needs elevated local credentials |
| Admin assistant (unattended) | A CLI agent started by the poller under the deployment's restricted runtime user | Investigates, collaborates on the initiating card and thread, records plans, and reports |
| Admin assistant (attended) | The same CLI started by the operator in a terminal under the operator's own OS user | Anything the operator approves at the keyboard, through the CLI's own approval prompts |
| Hub agents | Seats `main`, `engineering`, `reviewer`, `reliability` | Do the work inside the hub, escalate to the human, and are woken by card moves |
| Enterprise IT admin (hand-off) | EC's or Tenant A's own admin | Installs the kit, owns the overlay, needs no Brightwire account |
| Platform team | Brightwire | Owns the kit defaults, skills, routines and action library, and ships them in signed releases |

## 5. The three deployments

| | Brightwire Cloud | Tenant A Energy | Tenant D |
|---|---|---|---|
| Cloud | GKE | Azure (AKS) | Azure (AKS), `tenant-d-axle` |
| Hub chat | Mattermost (router on) | Teams only (router off and forbidden by the chart) | Teams only |
| Operator OS user (attended) | `casey` | `tenant-a-admin` | `tenant-d-admin` |
| Runtime OS user (unattended, AK-D2) | `_axle-brightwire` | `_axle-tenant-a` | `_axle-ec` |
| Harness | Cursor CLI (`cursor-agent -p`). Replaces the Grok Bot webhook once the poller is proven | Claude Code (`claude -p`) | Codex (`codex exec`) |
| Fleet repo | `your-org/fleet-repo` | `tenant-a-energy/tenant-a-energy-fleet` | `tenant-d/tenant-d-fleet` |
| Release pin today | (canary, built from `main`) | `release: 0.0.0-dev.20261030111103`, plus a component hotfix on `axle-platform`. The release string alone is not the full inventory | `0.0.0-dev.20261030194203` per the thread (not verified in this review) |
| Policy file today | Filled, sha `e4c2d23`, `merge.core: auto_when_green` (Casey 2026-11-03) | Unfilled template (`chat_provider: mattermost`, `example.com` principals) | Not inspected |
| Rollout | Last | Pilot | Second |

**Two OS users per deployment (AK-D2, decided: Casey 2026-11-04 12:38 CT).**

- **Operator user.** Holds the human's interactive logins: the MCP OAuth session, `az`/`gcloud` with PIM activation, and kubeconfig. Only the operator uses it, in a terminal.
- **Runtime user.** A hidden, non-login service user. It runs the poller (a LaunchDaemon with `UserName`) and every unattended harness run. It holds only:
  - its poller client secret, in its own login keychain or System keychain item;
  - a cloud **Reader** identity;
  - a fresh CLI home for each run.
- **No human credential exists in the runtime user's home**, so a prompt-injected unattended run cannot find one. It cannot read the operator user's files, because the OS enforces the separation.

The thread's decision of "one macOS user per deployment" still holds for the human side. The runtime user is an addition, made because review R2 showed that one user cannot keep an injected unattended run away from the operator's cached logins.

## 6. Wake and escalation model

```mermaid
flowchart LR
  agent[Hub agent blocked] -->|card to Blockers, assign, @hub admin| human[Human hub admin]
  human -->|"@hub-admin-assistant ..." verified author| intake[Router or Teams admin intake]
  intake -->|ids-only row| queue[Provider-neutral work queue]
  queue -->|outbound long-poll| poller[Poller, runtime user]
  poller -->|one-shot CLI, restricted tier| assistant[Admin assistant]
  assistant -->|plan_record| plan[Plan N, server-posted, hashed]
  human -->|"approve plan N"| intake
  intake -->|verify, consume approval| exec[Server executor]
  exec -->|effect with hub identity| target[Merge, workflow, typed op]
  exec -->|result to thread and card| assistant
  assistant -->|move initiating card to To Do| watchdog[Planka watchdog]
  watchdog -->|run-turn| agent
```

### 6.1 Steps

1. **The hub agent is blocked.** It moves the card to Blockers, assigns the human hub admin (`policy.handles.hub_admin`), writes `## ESCALATION` on the card, and posts `@<hub admin> Escalation:` in the thread with the card link. It never mentions the assistant.
2. **The human decides** whether to bring in the assistant, by posting `@hub-admin-assistant please help unblock this`.
3. **Intake.** The intake keeps a post only if its author resolves to an enrolled human in the hub-admins group (section 9.4). Bot, application, webhook and agent authors are dropped before routing, whatever the text says. The queued row carries ids only.
4. **Restricted run.** The poller starts the harness under the runtime user with a token scoped to that row (section 9.6). Before anything else, the assistant calls `mention_verify`. It then investigates, replies once, and records **Plan N** if a change is needed.
5. **Approve.** The human posts `@hub-admin-assistant approve [plan N]`. The server verifies and consumes the approval (section 7.3).
6. **Execute.** The server executes the stored action envelope itself (section 7.4) and posts the result in the thread and on the card. The model takes no part in the execution.
7. **Follow-up.** A `plan.finished` row wakes the assistant in the restricted tier. It updates the card and moves the **initiating** card back to To Do when the plan succeeded. The Planka watchdog then wakes the hub agent.

`reject [plan N]` closes an open plan. `change [plan N] <text>` closes it and wakes the assistant to propose a new one. The text after `change` is data.

### 6.2 What the restricted tier may write

| Write | Bound to |
|---|---|
| `hub_chat_reply` / `mattermost_reply` with `responder` | The initiating thread only, one reply per claim (D5) |
| `planka_create_comment` | The initiating card, or the card named in the thread's card link, only on allowlisted boards |
| `planka_move_card` | The initiating card, and only these transitions: Blockers to To Do after a successful plan or an explicit human instruction in the initiating post; any list to Human Review. Nothing else |
| `planka_set_checklist_item` | The initiating card |
| `plan_record`, `plan_close` (own plans) | The initiating thread or card |
| `hub_memory_note` | As HK-D12, rate-limited |

A per-run cap applies to every write (default 10), and there is a per-deployment cap per hour. All other tools are read tools from the human hub-admin catalog, except secret values and runner logs, which the run cannot read.

### 6.3 Non-human wakes (exceptions to G4)

| Source | Kept? | Tier and authority |
|---|---|---|
| Scheduler routine rows (ADR-015) | Kept | Restricted tier, with **routine authority**: the actions listed under `policy.routines.authority.<routine>`. That list is empty by default (AK-D4). Without authority, a routine only records plans for a human to approve |
| Card events on assistant-owned cards (HK-D14) | Kept, with conditions | Restricted tier. The event must come from the server's own classifier (authenticated provenance), and duplicates are dropped. It is capped per card and per hour. An event can never satisfy an approval or start an action. REPORT text is data |
| `Decision needed:` synthetic row (#1275) | Removed (flag `assistantKit.humanEscalation`) | The request mentions the human instead |
| Sweep `human-only` mention of the assistant | Removed (same flag) | The sweep names `policy.handles.hub_admin` |
| `agentAuthors` waking an assistant rule | Removed for any rule with `requireHubAdmin` | — |

## 7. Plans, approval and execution

### 7.1 Kit actions

The assistant can change things only through **kit actions**. Each action is an entry in the vetted library, `kit/hub-admin-assistant/actions/<id>/action.yaml`. Actions are typed, have explicit targets, and are executed by the server.

```yaml
schema: kit-action.v1
id: aks-rollout-restart
version: 1.0.0
executor: server            # server | workflow | attended
effect: "Patches the Deployment's pod template with a restart timestamp; Kubernetes replaces every Pod."
risk: medium
idempotency: key            # the server dedupes on the execution key; a second run is a second restart
params:
  namespace:  { type: string, enum_from: policy.actions.targets.aks-rollout-restart.namespaces }
  deployment: { type: string, pattern: "^[a-z0-9-]{1,63}$" }
preconditions:
  - deployment exists and is not in policy.actions.targets.aks-rollout-restart.exclude
  - no rollout of the same deployment in the last policy.actions.cooldown (default 30 min)
  - availableReplicas >= 1
rollback: "None restores the old Pods. If the new Pods fail, `kubectl rollout undo` is a separate plan."
protected_effect: false
```

| `executor` | Means | v1 |
|---|---|---|
| `server` | A typed Control API operation run with the hub's own identity. Examples: ST-D9 restart, force-sync, Argo sync; merge at a reviewed head SHA | yes |
| `workflow` | Dispatch of a fleet workflow with the envelope id. The workflow checks the envelope before any side effect (section 9.9) | yes, for adopt-release after its workflow units land |
| `attended` | A script in the signed library that the operator runs in a terminal, with the operator's own interactive credentials (section 7.6) | yes, attended only |

**Protected effects are excluded whatever the executor is called.** These cannot be a server or workflow action, because operator MCP decisions F4/F5 and ST-D4 keep them on the human confirmation page or in the operator's environment: request approve and reject, breakglass, Terraform apply, irreversible deletes, IAM or role changes, network or firewall changes, data restore, and production site publish. `protected_effect: true` actions can only be `attended`. The contract tests in section 15 (A17) check this.

### 7.2 The authorization envelope

`plan_record` (section 9.8) builds a canonical **authorization envelope** (`kit-authz.v1`). The plan hash is the SHA-256 of the envelope's canonical JSON (RFC 8785).

| Field | Content |
|---|---|
| `issuer`, `hub`, `audience` | The hub's id and the executor (`server:<op>` or `workflow:<repo>/<path>@<ref>`) |
| `action` | `id`, `version`, digest of `action.yaml`, digest of the implementation (op version, or workflow file blob SHA) |
| `params` | Exact typed values |
| `targets` | Resolved identifiers: cluster and namespace and deployment UID; PR number and **head SHA**; release version and **immutable digest** |
| `preconditions` | The resolved precondition values the plan was shown with |
| `display` | `why`, `effect` and `rollback` exactly as posted |
| `policy` | `resolvedSha` and `securityFloorVersion` (section 8.2) |
| `plan` | id, thread or card ref, n, `expiresAt` |
| `requester` | The principal that recorded the plan and the row that started the run |

### 7.3 Approval

The intake recognises a narrow grammar in a post that mentions the assistant: `approve [plan <n>]`, `reject [plan <n>]`, `change [plan <n>] <text>`. Any other post is a normal mention.

| Check, in one transaction | Fails when |
|---|---|
| Author | The author is not an enrolled human hub admin. Membership is checked fresh against Keycloak at approval time, not taken from cache (section 9.4) |
| Approval message used once | The approval's provider-qualified message id was already consumed |
| Ordering | The approval message was posted before the plan's publication was recorded |
| Exactly one target | `approve` with no number while more than one plan is open in that thread. The plan is chosen when the approval is consumed, never later |
| Plan publication untouched | The plan post was content-edited or deleted, or the bot that posted it is not the expected one. Mattermost: `edit_at`, `delete_at`. Teams: `lastEditedDateTime`, `deletedDateTime`, and the `from.application` id. A reaction does not count as an edit (R19) |
| Hash | The stored envelope does not re-canonicalize to `planHash` |
| Fresh | Older than `policy.plans.ttl` (default 24 h, at most 72 h) |
| Policy | The current resolved policy no longer allows the action, its targets or its risk class, or the security floor version changed |
| State | The plan is not `open` |
| Risk | `protected_effect`, or an `attended` executor: refused, with a pointer to run it from the terminal |

On success the plan moves `open → approved` and the approval is stored: approver subject, provider-qualified message id, time. The same transaction writes an outbox record (section 9.12). On failure nothing changes, and the server posts one line naming the check that failed.

### 7.4 Execution

The server executes. No execute scope or token is ever handed to a model (R3, R11).

1. An outbox worker picks up the `approved` plan, takes a lease (a fencing token), and moves it to `running`. It sets an execution key: `planId` plus a counter that never increases on retry.
2. It **re-resolves the targets** and compares them with the envelope: deployment UID, PR head SHA, release digest. On a mismatch it fails as `stale_target` and has no effect.
3. It **re-checks the policy** (allow, targets, protected paths, risk) under the current resolved policy.
4. It calls the executor with the envelope. For `server` executors the typed operation receives the envelope, not free parameters. It compares the request with the envelope and consumes the execution key atomically. For `workflow` executors the dispatch carries the envelope id and hash, and the workflow re-fetches and checks the envelope before any side effect (section 9.9).
5. It moves the plan to `done`, `failed` or `unknown`. `unknown` means the effect may have happened and the result was lost, for example a workflow dispatch with no terminal run. **`unknown` is never retried automatically.** A reconciler checks the target (rollout revision, PR state, workflow run), and only a human `plan_close` or a reconciled result closes it.
6. It posts the result line in the thread and on the card, then enqueues a `plan.finished` row for the assistant (step 7 in section 6.1).

### 7.5 Plan states

| From | Event | To | Who |
|---|---|---|---|
| — | `plan_record` writes the row, the server posts, the post id is stored | `publishing` → `open` | server; a crash between post and store is reconciled by finding the post (bot author plus plan-id marker) |
| `open` | valid `approve` | `approved` | intake |
| `open` | `reject`, `change`, `plan_close`, TTL | `closed` / `expired` | intake, assistant (own), server |
| `approved` | outbox lease | `running` | executor |
| `approved` | `reject [plan n]` before the lease | `closed` | intake |
| `running` | effect confirmed | `done` | executor |
| `running` | effect refused before any change | `failed` | executor |
| `running` | result lost or ambiguous | `unknown` | executor → reconciler |
| `unknown` | reconciled | `done` / `failed` | reconciler, human |

A unique constraint on the provider-qualified approval message id, together with state compare-and-set, makes each transition single-winner. Leases carry fencing tokens, so an executor whose lease expired cannot complete.

### 7.6 Attended actions (local, operator present)

`axle-kit run --attended <planId|actionId>` runs a library script under the **operator** user, with the operator's own interactive login (PIM activation, `az login`, `gcloud auth login`). The CLI's own approval prompts apply. The runner:

- verifies the script digest against the **locally installed signed library**, so the hub's copy is not trusted;
- validates params against the action schema;
- runs the script with a clean environment and absolute paths to tool binaries recorded at install;
- writes a local receipt (envelope, digest, exit status, time) to `~/.axle-kit/receipts/`;
- reconciles the receipt to the hub's plan and audit when the hub is reachable.

When the hub is down, this is the **hub-down recovery path** (R18). The operator picks an action from the local library, and the receipt is reconciled later. Unattended runs cannot reach this path, because the runtime user has no operator credential.

### 7.7 Auto-run and routine authority

- `policy.actions.auto_run` is **empty by default** (AK-D4). An action can be added only when all of these hold:
  - its `risk` is `low`;
  - it has `idempotency: natural` (a repeat has no further effect);
  - it is not `protected_effect`;
  - it has explicit `targets` and a `cooldown`.
- An auto-run still records a plan. The audit names the policy rule as the authorizer, `approval: policy:<resolvedSha>#actions.auto_run`, and never a human who did not approve.
- `policy.routines.authority.<routine>` lists the actions a scheduled routine may run under the same constraints. It is empty by default. `pr-cleanup` merges therefore become plans that wait for approval until Casey grants authority (AK-D5).

### 7.8 How Casey approves (AK-D1)

Casey does not use the assistant's terminal day to day (thread, 2026-11-04 10:30 CT). The kit is built for that.

**Day to day: in the same thread.** The assistant posts **Plan N** in the Mattermost or Teams thread where Casey asked for help. Casey answers in that thread: `@hub-admin-assistant approve plan N`, `reject plan N` or `change plan N <text>`. Nothing else is needed: no terminal, no macOS user switch, no code. The same works with `## APPROVE PLAN N` on the initiating card (section 9.8). An approval from chat runs **only hub-side executors** (`server` and `workflow`, section 7.1), using authority the hub already holds.

**Attended (terminal): only two cases.**

1. **Protected effects** (section 7.1): IAM or role changes, network or firewall changes, irreversible deletes, data restore, production site publish, Terraform apply, request approve and reject, and breakglass. These stay on the human confirmation page or in the operator's terminal whatever the kit does (F4/F5, ST-D4).
2. **Hub-down recovery** (section 7.6): the hub, its Control API or its chat cannot be reached, and Casey runs a library action locally.

**How rare that is.** Nothing in today's kit action library is attended, so a normal week has no terminal step at all. Protected effects are changes Casey already makes by hand today (IAM, firewall, Terraform, publish), at the pace of onboarding and platform changes rather than daily operations. Hub-down recovery happens only during an incident. When a plan needs the terminal, the server refuses the chat approval with one line that names the action and the command (`axle-kit run --attended <planId>` as `tenant-a-admin`, `tenant-d-admin` or `casey`), so Casey learns it at that moment, not by remembering a rule.

**Which current kit actions fall in each bucket.**

| Action (sections 7.1, 9.9, 9.11) | Executor | Approved how |
|---|---|---|
| `aks-rollout-restart`, `gke-rollout-restart` | server | Chat or card `approve` |
| ST-D9 wrappers: force-sync, Argo sync, hard refresh | server | Chat or card `approve` |
| `merge-pr` at a head SHA, within section 9.14 | server | Chat or card `approve` (never on the protected set) |
| `pr-cleanup` update-branch | server | Chat or card `approve`, or routine authority once granted (AK-D4) |
| `fleet-adopt-release` (draft pins PR for a signed digest; the workflow opens and closes the registry firewall with its own identity) | workflow | Chat or card `approve` |
| IAM or role change, network or firewall change, irreversible delete, data restore, production site publish, Terraform apply, request decisions, breakglass | attended | Terminal under the operator user, with the CLI's own prompts |
| Any library action while the hub is down | attended | Terminal under the operator user; the receipt is reconciled later |

**A DM is not outside the hub.** A Mattermost or Teams direct message is delivered, stored and shown by the same hub-connected chat system, so a compromised hub can forge or replay it just as it can a thread post. A DM approval therefore counts as an in-hub approval and can never unlock an attended action. "Log in to the right macOS user and open a terminal" is today the only channel the hub cannot forge, which is why it is kept for the two cases above and nothing else.

**Independent channels for the later PRD (X4).** If attended work becomes frequent enough to matter, a later PRD picks one channel that the local runner verifies itself, without trusting the hub. Realistic candidates, none committed here:

- a passkey (WebAuthn) approval: the runner shows the envelope hash, Casey approves on a phone or laptop, and the runner checks the signature against a public key enrolled at install;
- a push approval to a phone app that signs the envelope hash with a device-bound key, checked by the runner;
- a hardware security key touch at the Mac Studio, which is attended in practice but needs no terminal session.

AK-D1 is **(a)**, decided (Casey 2026-11-04 12:38 CT): day-to-day approval stays in the thread through `approve plan N`, and the attended terminal is used only for protected effects and hub-down recovery. The independent channel is (b) and remains a later PRD.

## 8. Policy layers

### 8.1 Three layers

| Layer | Where | Who changes it | Holds |
|---|---|---|---|
| 1. Kit (the product) | axle `kit/hub-admin-assistant/`: `policy-defaults.yaml`, `security-floor.yaml`, `skills/`, `routines/`, `actions/`. Built into the Control API image and into the signed local kit package. Pinned by the release digest (AK-D7) | platform, by PR, human merge | Defaults, the security floor, skills, routines, the action library |
| 2. Deployment overlay | fleet `policies/hub-admin.yaml` (full v1 document plus the new optional keys) and `policies/hub-admin-skills/<name>/SKILL.md` (add-only) | the hub admin, by PR, fleet CI, human merge | Allowed actions and targets, auto-run and routine authority, assistant merge rules, rate limits, channels, hours, house skills |
| 3. Local | the operator and runtime users | the installer | Secrets (keychain), poller config, rendered bootstrap files with their expected digests. **No routine definitions, schedules, permissions or authority** (AK-D4, section 9.11) |

`kit doctor` checks every rendered local file against the **expected digest for that install**. The digest is computed from the signed template version and the validated substitution inputs (hub slug, MCP URL, harness, OS user). Legitimate deployment fields may differ between installs, while an extra local instruction fails the check (R20).

### 8.2 Resolution and the security floor

- Resolution order: kit defaults, then the overlay. Maps merge key by key, lists replace, scalars override.
- **The security floor** (`security-floor.yaml`) is not removable by any overlay:
  - minimum `assistant_merge.protected_paths` (section 9.7);
  - the protected-effect list (section 7.1);
  - `plans.ttl ≤ 72h`;
  - `auto_run` constraints (section 7.7);
  - the restricted-tier write list (section 6.2).
  - An overlay may add protection, never remove it.
- Overlay skills are add-only (AK-D6 in v0.1, now established direction).
- **An invalid or unverifiable policy blocks new plans, approvals and executions.** The diagnostic read still returns the last good resolution, marked `stale: true`, and that copy grants nothing (R9).
- Policy at plan time and at execution time: the plan records `resolvedSha`. Execution re-checks under the current policy (section 7.4 step 3). A tightening wins, and a loosening does not widen an existing plan.

### 8.3 Schema and wire compatibility (expand, migrate, contract)

1. **Expand (release N).** `hub-admin-policy.v1` gains optional keys: `assistant`, `actions`, `plans`, `wake`, `assistant_merge`, `routines.authority`, `identity.hub_admins_group`.
   - The fleet template's CI validator and schema copy ship in the **same** release.
   - Because the pins-only `adopt-release.yml` does not refresh `ci/` or `tools/`, each fleet gets a template-refresh PR before it uses a new key. Plan unit AL0 runs after AL1 (R9).
2. **Response shape.** `GET /api/hub/admin-policy` keeps `{schema, repo, path, sha, fetchedAt, policy}` unchanged. It adds `resolved`, `resolvedSha`, `kit: {version, sha}`, `securityFloorVersion`, `overlay: {commitSha}` and `stale`. Old clients keep working.
3. **Migrate.** Fleets add keys. Clients move to `resolved`.
4. **Contract (later release).** The deprecated `identity.assistant_principal` and `hub_admin_principal` are removed in `hub-admin-policy.v2`.

Cache: one replica today. The 60 s TTL stays, and the overlay commit SHA is checked on every plan transition, so execution never runs on a stale policy.

## 9. MCP server and Control API changes

### 9.1 What exists today (axle `main` at e814112b)

These are four separate facts, kept apart: what the edge advertises, the principal the Control API verifies, how a handler authorizes, and which login a harness actually uses.

| Area | Today | Gap |
|---|---|---|
| `operator_policy` | Edge tool (`mcp-axle/src/edge.js`) proxies `GET /api/hub/admin-policy` (`control-api/src/hub-admin-policy.js`). It is enabled by flag, reads one file from the configured fleet repo and base branch, caches it for 60 s, and validates it against `schemas/hub-admin-policy.v1.json` (strict: unknown top-level keys are refused). It returns `{schema, repo, path, sha (blob), fetchedAt, policy}`. Readers: hub-admin humans, the hub token, and `HUB_ADMIN_POLICY_CALLERS` (service-account or hub-agent entries). It audits `hub-admin-policy.read` with the sha | No kit layer, no security floor, no resolved sha. The hub token and the listed callers also read it, so narrowing readers is a compatibility change (R4) |
| `operator_identity`, `operator_capabilities` | Edge-only tools | No tier, no assistant kind |
| Mention router (ADR-011) | Rules come from fleet values; the chart default is `rules: []`. A rule matches on channel, the mentioned username and an optional `authors` username list. Posts from `ignoreUsernames`, the router bot and `from_bot` count as loop, except usernames in `assistantUsernames` and listed `agentAuthors`, which may wake an assistant rule. The loop guard counts machine-to-machine exchanges (default 6) plus repeated text. **If the thread read fails, it routes anyway, so it is not an authorization boundary.** Rate limits are in-memory 60 s windows: 6 per author, 30 per channel | No identity-provider author check, no per-thread limit, and the state resets on restart |
| Webhook payload | `axle.mention.v1`: ids, `userName`, and `text` capped at 8,000 characters. `axle.work.v1` (routines, events): ids only. HMAC over `ts.body`, plus an optional auth header | Text in the payload |
| Queue | Edge `/mentions/wait` and Control API `/api/hub/mentions/wait` (ids only, 25 s default wait, configurable maximum). `mention_queue_list` returns text. Ack/handled/renew. Heartbeat freshness 90 s. Reservation 60 s. Ordinary claim 600 s, longer for routines. `mattermost_reply` requires the claiming `responder`. Kinds: `mention`, `routine`, `event` | Teams gets 409 before caller or row handling. Both require the router to be enabled. Ids are Mattermost-shaped (`card-events.js` origin parsing) |
| Identity | Keycloak group `hub-admins` maps to `hub-admin` (`exchange.js`). Edge: a client-credentials client in `hub-admins` is advertised the hub-admin catalog. **Control API: the same token verifies as kind `service-account` with an empty role and empty scopes** (`oidc.js`); handlers admit it only where a caller list names it (queue, admin-policy, memory). Unattended harnesses sign in to the MCP as the human (Claude Code OAuth, Grok Bot connector) | No restricted assistant identity for unattended runs |
| Tool gating | `allowed-tools.js` builds the catalog from operator-contract scopes. Tools without a contract scope go to every hub-admin session | — |
| Merge | `repos.js` / `repomerge.js`: the class comes from `merge-classes.yaml`, with fresh checks and the GitHub head SHA (an expected SHA is optional). Hub agents: green, and class a with reviewer approval. A human with `mergeWithoutApproval: true` may merge any class when green. Service accounts are refused | `policy.merge.*` is never read. No head-SHA binding is required. No protected paths |
| Requests and confirmations | `requests.js` kinds and states. `requests_preview` returns `payloadHash`. Decisions use compare-and-set on hash and `updatedAt`. `confirmations.js` binds subject, action, resource and payload hash, single use, **in memory**. The `channel: mcp` path skips the page for a human hub admin | Durable single-winner storage is required by operator decisions N1 and is not built |
| Teams chat | `hubchat/teams.js`: one hub bot. `hub-chat.js` normalizes posts without edit, delete or sender-type metadata, and requires a human caller | No admin bot, no raw metadata, no responder selection |
| Skills and routines | Skills come from `docs_read` over allowlisted repos at `main` (`docs.js`). The scheduler reads routines from the platform repo at `main` (`assistant-scheduler.js`). The MCP server advertises tools only | Not pinned to the release. An enterprise hub that cannot reach the axle repo cannot load them |
| Audit | Per-tenant object store mirrored to `audit_events`. **A mutation proceeds when the object store fails** (null URI), and several call sites catch audit errors | No durability guarantee for privileged effects (R17) |
| Poller | `tools/axle-assistant/axle_assistant.py`: copies the ambient environment into the harness, refuses to start without server tool discovery, passes `--max-budget-usd` for Claude Code, and refuses a capped routine on a CLI with no budget flag (`cap_unsupported`). Cursor and Codex guides say their live queue run is unproven. `bootstrap.py` hard-codes three invocations; for Claude Code it disables built-in tools | No tier, no clean environment, no row-scoped token, no Teams |
| CODEOWNERS | axle: `/terraform/`, `/policies/` (no such directory), `/services/control-api/`, `/services/governed-gateway/`, `/charts/axle-hub/`, `/.github/`. Fleet template: `/policies/` (recursive), `/hub/`, `/tools/` and others. The source cannot show whether a live ruleset enforces any of this | `kit/`, `schemas/`, `docs/skills/`, `docs/routines/`, `services/mcp-axle/`, `tools/axle-assistant/` and `fleet-template/` are not covered |

### 9.2 Resolved policy (changed: `operator_policy`, `GET /api/hub/admin-policy`)

Sections 8.2 and 8.3. Readers stay as they are today (hub-admin humans, the hub token, listed callers) **plus** the `assistant` kind. Removing the hub token or listed callers is a separate, later change with its own migration.

### 9.3 Provider-neutral work queue and the Teams admin intake (new; R7)

**Queue.** The queue is split from the Mattermost router:

- A new flag, `assistantQueue.enabled`, independent of `mentionRouter.enabled`.
- Rows get `provider` (`mattermost` or `teams`) and provider-qualified ids: `provider`, `tenantId`, `teamId`, `channelId`, `conversationId`, `messageId`, `replyToId`. Dedupe keys and card `origin` move to the form `thread:<provider>:<qualified root>`. The old Mattermost-shaped origins are still read.
- Wait, heartbeat, reservation, claim renewal, release and reassign, routine rows and event rows all work on either provider.
- The 409 `unsupported_on_hub` applies only to Mattermost-specific tools.

**Teams admin intake** (AK-D3). **Pending a short hands-on test.** Casey has not yet seen what a new app looks like in Teams (2026-11-04). Before choosing (a) or (b), spike S2a (section 10) installs the admin bot app in a Tenant A test team and screenshots the install, consent and mention flow. The design below is option (a) as it stands; S2a may change the bot's name, scope or install route.

- **Bot.** A second bot registration per tenant, "Axle Admin Assistant", with its own app id and secret in the Control API secret slots `TEAMS_ADMIN_BOT_APP_ID` and `TEAMS_ADMIN_BOT_SECRET` (names only, values never in a file). It is installed in the admin team.
- **Endpoint.** `POST /api/hub/teams/admin-intake`. An activity is accepted only when every check passes:
  - Bot Framework signature, issuer, audience (the admin bot app id), lifetime and a trusted `serviceUrl`;
  - `channelData.tenant.id` equals the hub's tenant, and team and channel are on `teamsAdminIntake.allow`. Group chats and personal chats are refused. Installation scope is not treated as an authorization boundary;
  - an actual `mention` entity for the admin bot;
  - `from` is a user, not an application;
  - the author is enrolled and a member of the hub-admins group (section 9.4).
- **Replies.** Server-selected reply identity: `hub_chat_reply` with `responder` posts **as the admin bot** for admin-queue rows, and the one-reply rule is bound to the claim.
- **Metadata.** Raw Graph reads for edit, delete and sender checks need `ChannelMessage.Read.All` (application permission, admin consent), or the resource-specific consent `ChannelMessage.Read.Group` on the admin team. RSC is preferred.
- **Pilot deliverables (Tenant A).** Bot packaging, consent, ingress route, network policy, the duplicate-activity rule, and a credential rotation runbook.
- A reduced fallback milestone, card-mention intake only, can be used if consent stalls. It does **not** count as passing the Teams criterion A13.

### 9.4 Human-author-only rule, ids-only payload, enrollment (changed: router; new: `mention_verify`, enrollment; R6)

```yaml
rules:
  - name: hub-admin-assistant
    mention: hub-admin-assistant
    requireHubAdmin: true        # enrolled human in the hub-admins group
    payload: ids                 # full is refused when requireHubAdmin is set
    approveGrammar: true
    rateLimit: { perThreadPerHour: 10, perAuthorPerHour: 30 }
```

**Enrollment** (it depends on parent plan P7, `hub-admins.js`, and the `view-users` grant; named dependency AX0 in the plan):

- A durable table `chat_identities(provider, provider_user_id, tenant_id, keycloak_realm, keycloak_subject, verified_by, verified_at)`. Mattermost and Planka user ids, and Teams `(tid, oid)`, each map to one Keycloak subject.
- **How a row is created:**
  - Mattermost: by the hub's OpenID SSO link (`auth_service: openid`, where `auth_data` is the subject), read by an integration account that has read permission only.
  - Teams: by a **one-time enrollment sign-in**. The person signs in to the hub's Keycloak through the Entra broker. Keycloak's identity-provider mapper stores the `oid` and `tid` claims as read-only user attributes, which users cannot edit. The Control API writes the row from that verified sign-in.
  - Never from username, display name or email.
- **Not enrolled.** Never signed in, guests not in the allowed tenant, disabled accounts, duplicate mappings, and group-overage tokens without a resolved group read are not enrolled, and nothing they post resolves.
- **Membership.** It is read from Keycloak at each authorization point, not cached, both for approval (section 7.3) and when the router drops non-members. For a Teams author, Keycloak's group comes from the last Entra sign-in. The **revocation SLA** is therefore "next sign-in or the session lifetime", unless the Entra group is also synced. The PRD sets a maximum session lifetime of 8 h for hub admins on Azure hubs, and the operator removes the person from the Keycloak group directly on offboarding (hand-off checklist).
- **Directory failure** makes the router drop posts and refuse approvals. It never falls back to a username allowlist.

**Drops.** Bot or application posts, `from_webhook`, `ignoreUsernames`, `agentAuthors`, and posts whose author cannot be resolved create no row and one `mention.dropped_not_admin` audit event (ids only).

**Payload.** `axle.mention.v2` carries `{deliveryId, rule, provider, qualified ids, authorSubjectHash, kind}`, with no text and no username.

**`mention_verify(rowId)`.** Callable only by the responder that holds the claim. It re-fetches raw provider metadata server-side and returns `{authorIsHubAdmin, edited, deleted, approve: {n} | null}`.

### 9.5 Rate limits and quotas (changed: router; new table)

The Postgres table `assistant_rate(scope, key, window_start, count)` covers:

- wakes per thread and per author per hour (policy `wake`);
- card events per card and per hour;
- plans per thread;
- restricted-tier writes per run and per deployment per hour;
- executions per target per cooldown.

Over a limit, the server posts one note, audits `*.rate_limited`, and does not act. The counts survive a restart.

### 9.6 Assistant principal and the restricted tier (new kind; R4, R11, R12)

- **Kind `assistant`.** One client-credentials client per deployment, `axle-admin-<slug>`, listed in chart `mcpAxle.assistantClients` and policy `assistant.principal_client`.
  - The edge (`exchange.js`) and the Control API (`oidc.js`) both map it to kind `assistant`, role `hub-admin-assistant`.
  - It is never expanded to `hub-admin` from group membership.
  - Existing `service-account` refusals stay unchanged.
- **The row-scoped session token.**
  - Only the poller holding the claim on a row can call `POST /api/hub/work/:rowId/session`, authenticated as the assistant client.
  - It returns a Control API–signed JWT: `aud: mcp-axle:<hub>`, `sub: assistant:<client>`, `tier: restricted`, `row`, `thread`, `card`, `exp` ≤ claim end, plus a `jti` that is recorded and revoked when the row is handled.
  - The edge verifies it against the Control API's JWKS **without** a Keycloak exchange, and passes it through. The Control API checks `tier`, `row`, `thread` and `card` on every write in section 6.2.
- **Gating for the kind.** Explicit-scope-only: no tool without an assistant scope. The catalog is restricted reads plus the section 6.2 writes. The following are refused for the kind at the Control API, not only hidden at the edge: `repos_pull_merge`, request decisions, confirmations, runners, Planka delete or archive, secrets, and every server action.
- **No mid-session elevation.** Execution is server-side (section 7.4), so the model session never gains authority.
- **Interactive operator sessions** keep the human sign-in (HK-D7) under the operator OS user.

**Per-harness capability matrix** (to be proven in spike S3 and pinned by CLI version):

| Harness | Run | MCP auth for one run | Isolation the runner sets | Budget cap |
|---|---|---|---|---|
| Claude Code | `claude -p` | `--mcp-config <run file> --strict-mcp-config`, an HTTP `headers` Authorization. With a configured header there is no OAuth fallback | `CLAUDE_CONFIG_DIR` set to a fresh per-run directory, built-in tools disabled as `bootstrap.py` does today, no hooks, no plugins | `--max-budget-usd` |
| Codex | `codex exec` | `CODEX_HOME` set to a per-run directory whose `config.toml` holds only the axle server, with `bearer_token_env_var` | Sandbox `read-only`, no network except the MCP host, no other MCP servers, no stored OAuth in that home | None known. Minutes and turns cap (AK-D6) |
| Cursor CLI | `cursor-agent -p` | `.cursor/mcp.json` in a per-run project directory, with headers through `${env:AXLE_RUN_TOKEN}` | Per-run `HOME`, so no global `~/.cursor/mcp.json` or saved OAuth; a pinned version | None known. Minutes and turns cap (AK-D6) |

**The runner's environment.** The poller starts the harness with a **clean environment**: an allowlist of variables, a fixed `PATH` of absolute tool paths recorded at install, the per-run home directory, and the run token. It does not copy the ambient environment, which today's `axle_assistant.py` does.

### 9.7 Assistant merge and protected paths (new; R10, R15)

- The assistant never calls `repos_pull_merge` directly. A merge is a `server` action, `merge-pr`, with the head SHA in its envelope. The executor merges **only that SHA**, and re-classifies the PR at that SHA.
- The overlay sets `policy.assistant_merge` (`class_a`, `class_b`, `core`), within the security floor.
- **The security floor's minimum protected set** cannot be removed by an overlay and is checked against the full current-head diff, including renames on both their old and new paths. It covers:
  - `policies/**`, `kit/**`, `schemas/**`, `docs/skills/**`, `docs/routines/**`;
  - `tools/axle-assistant/**`, `services/mcp-axle/**`, `services/control-api/src/{auth,oidc,scopes,allowed-tools,repomerge,repos,hub-admin-policy,mention-*,plans*,audit}*`;
  - `charts/**`, `fleet-template/**`, `ci/**`, `.github/**` (CODEOWNERS and workflows), and release signing and distribution inputs;
  - in fleets: `hub/**`, `bootstrap/**`, `versions.yaml`, `roster.yaml`.
  - Any PR touching the set is `never` for the assistant, whatever `merge.core` or `mergeWithoutApproval` says.
- Human merges are unchanged: HP-D4, and Brightwire's all-green delegation for Casey's own sessions.
- **The installation evidence** for each fleet and for axle includes the GitHub ruleset state: CODEOWNERS review is required on those paths, and the hub's GitHub App is not on the bypass list. It is verified with a controlled PR, not inferred from the CODEOWNERS file.

### 9.8 Plans (new: `plan_record`, `plan_list`, `plan_close`; table `assistant_plans`; outbox; R3, R8)

| Tool / endpoint | Caller | Does |
|---|---|---|
| `plan_record` / `POST /api/hub/plans` | `assistant` (restricted, bound to its row), human | Builds the envelope (section 7.2), checks policy and preconditions, numbers Plan N, posts **as the assistant chat account or the admin bot**, stores the post id, writes `## PLAN N` on the card |
| `plan_list` | assistant, human | Plans with their state and hash |
| `plan_close` | human; assistant for its own `open` plans | `open → closed` |
| approval | intake only | Section 7.3. A `## APPROVE PLAN N` card comment is accepted only from an **enrolled** Planka user id (the `chat_identities` row for Planka) who is a current hub-admins member |
| execution, reconciliation | server outbox worker | Sections 7.4 and 7.5 |

**Storage.**

- `assistant_plans`: `id`, `hub`, `thread_ref` (provider-qualified), `card_id`, `n`, `envelope` (JSONB), `plan_hash`, `state`, `post_ref`, `approval_message_ref` (unique), `approver_subject`, `authorizer` (`human:<subject>` or `policy:<sha>#<key>`), `lease_token`, `execution_key`, `result`, and timestamps.
- `assistant_outbox` holds the transitions that must reach audit, chat or the executor. The outbox is written in the same transaction as the plan transition.

### 9.9 Executors (new and changed; R14)

- **`merge-pr`** (server): merges the envelope's head SHA, refused on the protected set (section 9.7).
- **ST-D9 operations** (server): restart, force-sync, Argo sync, hard refresh, wrapped as actions with explicit targets, excluded namespaces, cooldowns, and the precondition `availableReplicas ≥ 1`. This **amends ST-D5**: the `assistant` kind may reach these operations, but only through an approved envelope. The amendment is recorded in section 14.
- **`fleet-adopt-release`** (workflow), **medium risk, approval required**. The existing Tenant A `adopt-release.yml` / `tools/install/adopt.sh` accepts a mutable `version` (including `main`). It logs in to Azure, opens and closes the registry firewall, imports artifacts, force-updates a `release/<version>` branch, and opens a **non-draft** PR. The fleet units change it to:
  - inputs `envelope_id`, `envelope_hash` and an immutable `digest`; refuse `main` and tags without a digest;
  - verify the release signature against the expected signer and issuer (`policy.release.signer`), and refuse a downgrade unless the envelope says `downgrade: true`;
  - re-fetch the envelope from the hub, check the hash, and refuse if it was consumed;
  - open the PR as a **draft** and never force-update a branch that has commits the workflow did not make;
  - report the run id back (dispatch-to-run correlation) and a terminal result. The firewall-close step runs `always()` and its failure is reported.
- The hub GitHub App needs `actions: write` on the fleet repo, for this workflow and this ref only. The hub is granted that new authority, so it appears in section 11.
- EC's workflow is verified separately before Phase E.

### 9.10 Poller and outbound delivery (changed: queue, poller)

- `GET /work/wait` (the current `/mentions/wait` stays as an alias) returns `kind` (`mention`, `routine`, `event`, `plan.finished`, and `operator-local` for the operator-user `operator-tick` only, section 9.11) and the tier.
- The heartbeat carries `{responder, harness, harnessVersion, kitVersion, renderedDigests}`.
- One poll responder per deployment after cutover. Responder ladders stay as D1 to D4.
- The poller runs as a LaunchDaemon under the runtime user, so it survives logout and reboot without anyone logging in. That removes the "keep the user logged in" problem from the thread.

### 9.11 Skills, routines and actions over MCP (new: `skills_list`, `skill_get`, `action_get`; changed: scheduler; R16)

- `skills_list` and `skill_get` serve kit and overlay skills with their shas. `action_get` serves `action.yaml` and attended scripts with their digests.
- **Routines live server side and in version control (AK-D4, Casey 2026-11-04: "as much as possible permissions and configuration should be server side and version controlled").**
  - Routine definitions are kit files (`kit/hub-admin-assistant/routines/`), shipped in the signed release.
  - Schedules, overrides, `disabled`, caps and `routines.authority` live in the fleet overlay `policies/hub-admin.yaml`. Changes go by PR, fleet CI and a human merge (CODEOWNERS `/policies/`).
  - The hub scheduler fires them and enqueues `routine` rows. The local install holds **no routine logic**: no schedule, prompt, routine list or authority. The poller only takes the rows it is given and runs them in the restricted tier. `kit doctor` fails if a rendered local file contains a schedule or routine text.
  - Local routines (launchd or CLI-side schedules, as Grok Bot's routine and job sweeper are today) are not used for kit behaviour. Grok Bot's are retired in BF5.
  - Today's Brightwire overlay already disables every assistant routine (`routines.disabled`, changelog 2026-11-04: "Main owns all project/thread/PR/decision sweeps"), so this changes where they would run, not what runs today.
- **The scheduler reads routines from the image's kit tree**, not from the axle repo at `main`. The overlay keeps `routines.overrides` and `disabled`. The kit is pinned per hub (ADR-015 amended: location only).
- Every retained routine is inventoried in the plan (unit AX8) with its required tools and writes. A routine that needs a write outside the restricted tier records plans, or uses routine authority (section 7.7):
  - `pr-cleanup`: update-branch is a low-risk `server` action; merges and closes are plans;
  - `decisions-digest`: needs a root post in the ops channel, which is added to the restricted-tier list for routine rows only;
  - `thread-follow`: replies only.
- Memory tools (`hub_memory_search`, `hub_memory_note`, weekly upload) stay as HK-D11 to D13. The weekly upload reads private memory, so it runs as the **operator** user, never as the runtime user. Its definition and schedule are a kit routine with an overlay schedule like every other routine. The scheduler enqueues an `operator-local` row, and a generic operator-user agent rendered from the signed template (`axle-kit operator-tick`, digest-checked, no schedule of its own beyond polling) claims it and runs the kit's signed upload script. Nothing about what or when is decided on the Mac.

### 9.12 Audit durability (changed; R17)

- **Privileged effects are fail-closed.** A plan transition to `approved` or `running` is written to Postgres in the same transaction as its outbox record. If that write fails, nothing executes. Object-store export reads from the outbox, with a visible backlog metric and reconciliation.
- Records name `requester`, `approver` or `authorizer`, `executor`, `outcome` (including `denied` and `unknown`), `policySha`, `kitVersion`, `tier`, `planId` and `planHash`.
- **Independence.** A compromised hub can forge its own audit. For evidence that survives that, the outbox export also writes to a separately controlled sink: the customer's log workspace or bucket, with write-only credentials held by the hub. This is a should for v1. Attended local receipts (section 7.6) give an operator-held record.

### 9.13 CODEOWNERS and rulesets (repo change)

- axle CODEOWNERS adds `/kit/`, `/schemas/`, `/docs/skills/`, `/docs/routines/`, `/services/mcp-axle/`, `/tools/axle-assistant/`, `/fleet-template/` and removes the stale `/policies/` line.
- Fleet `/policies/` already covers `hub-admin-skills/` recursively, so no new line is needed.
- Ruleset verification is part of install evidence (section 9.7).

### 9.14 Merge-permission matrix (AK-D5)

Casey asked for the PR permissions laid out explicitly: which PRs the spoke agent, the hub agent, the hub admin assistant and the hub admin human may merge (2026-11-04).

**Columns.**

- **class a**: `a` (yellow) or `green` in the hub fleet's `policies/merge-classes.yaml`, recomputed from the current head.
- **class b own**: class `b`, authored by the caller itself (for the assistant, a PR its own plan or runner opened).
- **class b other**: class `b`, authored by anyone else.
- **core**: class `core`.
- **protected set**: any PR touching the security-floor paths in section 9.7, whatever its class. Today no server rule exists for this set: those paths are mostly class b or core in `merge-classes.yaml`, plus CODEOWNERS.

**Sources for "today".** Server enforcement: axle `main` e814112b, `services/control-api/src/repomerge.js` `assertCanMerge`, with the class and `hubAdmin.mergeWithoutApproval` read from the hub fleet's `policies/merge-classes.yaml` (Brightwire fleet `main` a1a3c97: `mergeWithoutApproval: true`). Guidance the server does not read: Brightwire `policies/hub-admin.yaml` as served by `operator_policy`, blob sha `e4c2d235` (fetched 2026-11-04 16:31 UTC): `merge.class_a`, `class_b` and `core` all `auto_when_green`. Agent text: agent-packs `main` d872b4d, `spoke-base` and `hub` personas ("never merges"). Every check below also needs green checks on the head commit.

| Who | | class a | class b own | class b other | core | protected set |
|---|---|---|---|---|---|---|
| **Spoke agent** | today | never (caller kind refused) | never | never | never | never |
| | v1 | never | never | never | never | never |
| **Hub agent** (`main`, `engineering`, `reviewer`, `reliability`) | today | green plus a hub-reviewer or reserved-human GitHub approval | never (403) | never (403) | never (403) | follows its class; no separate rule |
| | v1 | unchanged | never | never | never | **never** (floor) |
| **Hub admin assistant, unattended** (poller run) | today | any, green, no approval: the run signs in as the human, so the server sees Casey | same | same | same | same: green is enough |
| | v1 | **plan + `approve`**: `merge-pr` at the head SHA, server-executed; routine authority may later allow it without approval (AK-D4) | **plan + `approve`** | never (human merges) | never | **never** (floor, enforced on the `assistant` kind) |
| **Hub admin assistant, attended** (terminal under the operator user) | today | any, green (human session) | same | same | same | same |
| | v1 | green, the CLI's own prompt | green, the CLI's own prompt | ask Casey at the prompt | ask Casey at the prompt | Casey merges it, not the assistant. **Guidance only**: the session is Casey's own sign-in, so the server cannot tell it apart (section 9.6) |
| **Hub admin human** (Casey; later the enterprise IT admin) | today | any, green, no GitHub approval (`mergeWithoutApproval: true` on Brightwire) | same | same | same | same, subject to any live ruleset |
| | v1 | unchanged (HP-D4; Brightwire all-green delegation of 2026-11-03) | unchanged | unchanged | unchanged | unchanged, with the CODEOWNERS ruleset **verified** per fleet (section 9.7) |

Notes:

- The spoke platform's own review auto-merge (the Control API merging routine spoke paths after the spoke reviewer's approve) is the platform, not the spoke agent. It is out of scope and unchanged.
- The hub token (kind `hub`, not an agent) may merge class b and core only with a reserved human's GitHub approval already given. It is unchanged and not a row because no agent holds it.
- Tenant A's `merge-classes.yaml` (fleet `main` 7051785) has no `hubAdmin` key, so `mergeWithoutApproval` is off there: a human merges class b and core when green, and class a needs a reviewer or reserved-human approval. Its `hub-admin.yaml` is still the unfilled template. EC was not inspected.
- The v1 values for the assistant are AK-D5 (a). Decided (Casey 2026-11-04 12:38 CT): the v1 column as proposed here, and the read-only Pulse page in section 9.15, both as written in v0.3. The v1 values that change anything today are the two assistant rows; every other row only adds the protected-set floor.

### 9.15 Hub Pulse: merge permissions page (AK-D5)

Casey asked for a Hub Pulse admin page with the PR permissions laid out, "a selector or at least explicit" (2026-11-04). It is added in two versions.

**v1, read-only (in this PRD's scope).**

- A page under the existing Pulse admin area (`services/pulse/app/admin/`), visible to `pulse-admin` (Keycloak `hub-admins`).
- It renders the matrix in section 9.14 for this hub: rows spoke agent, hub agent, hub admin assistant unattended and attended, hub admin human; columns class a, class b own, class b other, core, protected set.
- **Rendered from the resolved policy, never hand-written.** A new read `GET /api/hub/merge-permissions` returns the matrix computed by the same code the server uses to decide (`assertCanMerge` inputs, the resolved `assistant_merge`, the security floor), plus `resolvedSha`, the `merge-classes.yaml` commit, `kitVersion` and `securityFloorVersion`. Pulse shows those shas, the time read, and `stale` when the policy is stale.
- Each cell says whether it is **enforced by the server** or **guidance** (the attended row), and links to the file and line that sets it.
- The protected-set paths are listed in full under the table.

**v2, selector (later).**

- Each editable cell is a selector with the values the schema allows (for example `never`, `plan`, `auto_when_green`).
- Saving **opens a fleet policy PR** against `policies/hub-admin.yaml` (and `merge-classes.yaml` for the human row) through the hub GitHub App, with a changelog line and the Pulse user as requester. CODEOWNERS `/policies/` requires a human merge. Pulse shows the PR link and the pending value next to the current one until it merges.
- **Never a live toggle.** Nothing changes until that PR merges and the policy re-resolves. Security-floor cells are shown locked and cannot be loosened from the page.
- The hub App's write is a draft PR on that one path. It adds no merge authority, so section 11 T7 is unchanged beyond "can open a draft policy PR".

## 10. Feasibility spikes (before the build is estimated)

| Spike | Proves | Exit |
|---|---|---|
| S1 Executor boundary | Server-side execution from an envelope. A malicious Control API fixture that fabricates the policy, plan, author check and grant cannot cause any effect outside the hub's own authority. Attended local runs refuse a library digest mismatch | The R1/R3 proofs in section 15 (A18, A19) pass on a test hub |
| S2a Teams look and feel (small, first) | What a second app looks like to Casey in Teams before anything is built: a Tenant A **test team**, a sideloaded or org-catalog "Axle Admin Assistant" app package with a stub echo endpoint, the admin consent screen (RSC `ChannelMessage.Read.Group`), the app install, an `@` mention of the bot and its reply. No hub change, no production team | Screenshots of each step and a one-paragraph note (who had to consent, how many clicks, what other team members see) posted on the card. Casey then picks AK-D3 (a) or (b). About USD 30 and 1 hour |
| S2 Teams admin intake | Only after S2a and Casey's AK-D3 pick. Tenant A admin bot, RSC consent, enrollment of one Entra user, intake, raw metadata reads, reply as the admin bot, provider-neutral queue | One real Tenant A root and reply round trip; foreign tenant, wrong channel, group chat and application sender all refused |
| S3 Three CLIs on restricted tokens | Per-run MCP config for `claude`, `codex` and `cursor-agent` at pinned versions under a runtime user | A mock edge records `operator_identity` as `assistant:<client>` for each; ambient human OAuth, another MCP server and an expired token do not widen access |

## 11. Security threat model

### 11.1 Trust domains

| Domain | Holds | Trusted for |
|---|---|---|
| Hub (Control API, MCP edge, chat, Planka) | Its own GitHub App, cluster identity and workflow dispatch | Everything it can already do. Not trusted to authorize the operator's credentials |
| Runtime OS user | Poller secret, Reader identity, per-run tokens | Investigating and collaborating only |
| Operator OS user | Human logins (MCP OAuth, PIM, kubeconfig) | Attended actions with a human present |
| Signed kit release | Defaults, security floor, skills, routines, actions | Instruction and library source, verified locally against the release signature |

### 11.2 Threats and controls

| # | Threat | Control | Residual |
|---|---|---|---|
| T1 | An injection makes a hub agent wake the assistant | Agents never mention the assistant; intake drops unenrolled or non-member authors | A human pasting attacker text into their own mention: the restricted tier only (T3) |
| T2 | A forged or replayed row or webhook | HMAC, ids-only payload, server-issued row ids, `mention_verify` restricted to the claim holder | Covered by T7 when the hub itself is forged |
| T3 | Injected text steers a restricted run | Enumerated writes bound to the initiating thread and card (section 6.2); per-run and hourly caps; no secret values; no execute authority | A misleading reply, a bad plan, a Human Review move, or a To Do move of the initiating card after a successful plan. Reads can surface confidential infrastructure data into the initiating thread. Secret filtering is defense in depth, not a boundary |
| T4 | Approval of a plan other than the one the human read | Server-posted plan, edit and delete checks, hash, ordering, one-time consumption of the approval message, number required when ambiguous | — |
| T5 | Drift between approval and effect | The server executes the envelope. Targets are re-resolved (head SHA, UID, digest). The model is not involved | — |
| T6 | Identity spoofing (display name, reused email, wrong tenant) | Enrollment from verified sign-in only; `(tid, oid)`; immutable attributes | Revocation lag up to the session lifetime on Teams (section 9.4) |
| T7 | Hub compromise | Chat-approved effects use only hub authority (G1). Attended actions check signatures against the local library, not the hub. The runtime user holds no human credential | The attacker gets everything the hub's own identity can already do, **plus** the new authority this PRD gives the hub: dispatch of `adopt-release.yml` on each fleet. That workflow verifies the signer and the digest and opens drafts only, so the attacker can open a draft PR that adopts a **validly signed** release |
| T8 | Tampered local kit or bootstrap | Signed package; rendered-file digests checked by `doctor` and before each run; runtime user cannot write the operator's or system kit path (kit installed root-owned under `/usr/local/axle-kit/<version>`) | Root on the Mac is out of scope |
| T9 | Leakage between deployments or users on the Mac | Separate operator and runtime users per deployment; per-user keychains; clean environment per run | Shared CPU and subscription quota |
| T10 | The assistant loosens its own policy or verifier | Security floor; protected set; assistant cannot merge it; ruleset verified | A human merging a loosening PR, reviewed by design |
| T11 | Flooding | Section 9.5 quotas; loop guard; cooldowns | — |
| T12 | Exfiltration through replies or logs | Replies only to the initiating thread; size caps; pattern refusal; per-run token expiry; run logs stay in the runtime user's home with mode 0700 and 14-day retention | A model can paraphrase data it is allowed to read |
| T13 | An unknown outcome is retried | `unknown` is never retried automatically; reconciler | — |

## 12. Local kit, install and hand-off

### 12.1 Components

- `axle-kit` (`tools/axle-assistant/`), installed root-owned per version from the signed package:
  - `install` creates the runtime user, LaunchDaemon, runtime keychain item, and rendered files for both users, and records the expected digests;
  - `doctor` checks identity per user, policy, skills, rendered digests, library signature, heartbeat, and ruleset evidence;
  - `poll` runs the poller;
  - `run --attended` runs a library action (section 7.6).
  - `operator-tick` runs under the operator user, claims only `operator-local` rows (the weekly memory upload) and runs the kit's signed script for each; it holds no schedule or routine text (AK-D4).
- Harness registry entries (HK-D9) carry the section 9.6 capability matrix.

### 12.2 Recovery

| Situation | Path |
|---|---|
| Hub down | Attended library action under the operator user, with a local receipt, reconciled later (section 7.6) |
| Mac reboot or logout | The LaunchDaemon restarts the poller; no login needed |
| Lost machine | Rotate the `axle-admin-<slug>` client secret, the Reader identity and the operator's sessions; reinstall from the signed package |
| Keycloak down | Chat wake is refused (fail closed). Attended actions use cloud credentials directly |

### 12.3 Hand-off checklist (enterprise IT admin)

1. Prerequisites:
   - Keycloak group membership and Teams enrollment sign-in;
   - admin bot consent;
   - the `axle-admin-<slug>` client secret;
   - the Reader identity;
   - the CLI subscription.
2. Install `axle-kit` and run `doctor`. Both users must pass.
3. Run a recovery drill: one attended action with the hub reachable, and one with it unreachable.
4. Transfer ownership:
   - the fleet `policies/` CODEOWNERS;
   - the admin bot app;
   - Brightwire's operator account removed from the hub-admins group;
   - Brightwire's client secrets rotated.
5. Record each step with who supplied it.

## 13. Migration

1. **Platform release.** Sections 7 to 9 ship behind flags: `assistantKit.enabled`, `assistantQueue.enabled`, `teamsAdminIntake.enabled`, `rules[].requireHubAdmin`, `assistantKit.humanEscalation` (removes the #1275 synthetic row and the sweep's assistant mention). The plan's **compatibility matrix** proves that, with every flag off, the old fleet policy, `docs_read` skill paths, `operator_policy` response, synthetic events and queue behave as before on the Brightwire canary.
2. **Agent packs.** `hub-escalation` and the related pack text escalate to the human. They roll out per hub with that hub's pack pin.
3. **Tenant A** (pilot), then **EC**. Plan phases A and E.
4. **Brightwire.**
   - **BF2:** turn on `requireHubAdmin` and the ids-only payload. Grok Bot is now in a **legacy lane** (AK-D8, decided (a)): it keeps its human connector, the new rule stops agents from waking it, and it must not execute plans. Plan execution exists only through the server, and Grok Bot has no tier. The lane is time-boxed to BF5.
   - **BF3:** add the Cursor CLI poller (runtime user `_axle-brightwire`) behind Grok Bot.
   - **BF4:** make Cursor primary, with injected failover, quota, crash and duplicate-delivery tests during the observation window.
   - **BF5:** retire Grok Bot.
5. **Retire Grok Bot.**
   - Drain or reconcile queued rows and pending Mac jobs.
   - Remove the `grok-bot` responder and the webhook route.
   - Delete the secret slots `MENTION_ROUTER_HUB_ADMIN_ASSISTANT_URL` and `MENTION_ROUTER_HUB_ADMIN_ASSISTANT_AUTHORIZATION` after the observation gate.
   - Casey disables the Grok Bot mention routine and the Grok Bot job sweeper. Before that, the sweeper's pending jobs are listed and handed to their cards.
   - Remove `carlos-admin` from `agentAuthors`.
   - The weekly memory upload (HK-D13) moves to the kit routine with an overlay schedule, run by `axle-kit operator-tick` under `casey` (section 9.11). No local schedule is kept.
6. **Rollback** is a tested migration, not a plain flag flip:
   - **Safe mode** (`assistantKit.safeMode: attended_only`) turns off chat wake and execution and leaves attended use.
   - Rolling back never re-enables the agent wake path or the full-text payload, because those flags fail closed.
   - Deleted secrets are not restored. Rollback to Grok Bot needs new secrets, so the deletion waits for the observation gate.

## 14. Kept, amended or replaced decisions (R15)

| Decision | Status | Note |
|---|---|---|
| HK-D1 / ADR-015 routines fire on the server | Amended | Routine source is the image's kit tree, pinned per release; schedules and authority in the overlay; nothing local (section 9.11, AK-D4) |
| HK-D2 class b own merges | Amended | Applies to human sessions. The assistant kind follows `assistant_merge` (AK-D5) |
| HK-D3 Teams intake by card/request events | Amended | Adds the admin bot intake (AK-D3). Card events stay, in the restricted tier |
| HK-D5 Grok Bot primary on Brightwire | Replaced | Cursor CLI poller after BF4. Legacy lane until then |
| HK-D7 harnesses sign in as the hub admin | Amended | Interactive sessions only. Unattended runs use the `assistant` kind |
| HK-D8 / HK-D10 IdP groups, `view-users` | Kept, now required | Plus enrollment (section 9.4) |
| HK-D9 harness neutrality | Kept | Capability matrix added |
| HK-D11 to D13 memory | Kept | Weekly upload under the operator user; definition and schedule server side (AK-D4) |
| HK-D14 assistant card events | Amended | Restricted tier, provenance, quotas, never approval |
| HP-D4 human catalog and merges | Kept | Humans unchanged |
| HP-D6 published tool list | Kept | The assistant kind has its own explicit list |
| ST-D2 typed tools, no shell | Kept | Attended scripts are local and attended, not MCP tools |
| ST-D3 mutations are audited jobs | Kept, strengthened | Fail-closed outbox for plan effects |
| ST-D4 confirmation page on apply and irreversible deletes | Kept | Protected effects are attended-only (section 7.1) |
| ST-D5 new scopes human-only | Amended | The `assistant` kind reaches ST-D9 operations and `merge-pr` only through an approved envelope executed by the server |
| ST-D9 restart and sync operations | Kept | Wrapped as actions with targets and cooldowns |
| ST-D10 Terraform apply does not self-approve | Kept | Apply is a protected effect |
| ST-D16 one glob for humans | Kept | Not for the assistant kind |
| ADR-011 mention router | Amended | `requireHubAdmin`, ids-only, provider-neutral queue |
| Operator decisions F4/F5/N1 | Kept | Decision tools refused for the assistant kind. Plan storage meets N1 durability |
| Brightwire `merge.core: auto_when_green` (2026-11-03) | Kept for Casey's sessions | The assistant kind never merges the protected set |

## 15. Acceptance criteria

The acceptance boundary is the external effect and the recorded principal, including direct REST calls. A tool hidden from the edge, a model declining a prompt, or a passing `doctor` does not count.

| # | Criterion |
|---|---|
| A1 | A bot, application, webhook, `agentAuthors` or unenrolled post with the mention creates no row and one `mention.dropped_not_admin` event |
| A2 | An enrolled hub-admins member's post creates one row. Neither the webhook body nor the wait response contains text. `mention_verify` from a non-claimant is refused |
| A3 | A restricted token is refused on merge, decisions, confirmations, runners, Planka delete and archive, secrets and server actions at the **Control API over direct REST**, not only at the edge. A card move outside section 6.2 is refused |
| A4 | `plan_record` with an out-of-schema param, a non-allowed action or target, or a protected effect is refused, and nothing is posted |
| A5 | Approval refusals: edited or deleted plan post (a reaction does not count); expired; a second use of the same approval message; an approval that predates publication; a replayed `approve` after a second plan opened; no number with two open; non-member; revoked member |
| A6 | Concurrent `approve`/`reject`, and a double execution lease: exactly one winner and at most one effect |
| A7 | An auto-run records `authorizer: policy:<sha>#actions.auto_run` and no human approver |
| A8 | `operator_policy` keeps its old fields and adds `resolvedSha`. An overlay that removes a security-floor item fails fleet CI and is refused by the server. An invalid policy blocks new plans |
| A9 | `skills_list` lists kit and overlay with shas. An overlay that clashes with a kit name fails CI |
| A10 | Limits from section 9.5 survive a restart |
| A11 | An assistant `merge-pr` envelope on a PR touching the protected set, including a rename out of it, is refused. A head SHA that moved after approval gives `stale_target` |
| A12 | A database or object-store outage cannot create an unrecorded approved or running plan. A lost workflow result gives `unknown`, is reconciled, and is not retried |
| A13 | On Tenant A, a mention of the admin bot by an enrolled hub-admins member wakes the `_axle-tenant-a` poller. Foreign tenant, wrong channel, group chat, application sender and non-member are refused |
| A14 | Tenant A `release-watch` records a `fleet-adopt-release` plan. After `approve`, the modified workflow opens a **draft** pins PR for a signed digest. Wrong signer, mutable alias, duplicate dispatch and an edited branch are refused |
| A15 | `kit doctor` passes for both users on each deployment. Rendered files match their per-install expected digests. One added instruction fails |
| A16 | Pack evals contain no `@hub-admin-assistant` escalation and pass |
| A17 | No server, workflow or attended alias can perform a protected effect without its human path (F4/F5, ST-D4) |
| A18 | With a malicious Control API fixture (S1), no effect outside the hub's own authority occurs, and an attended run refuses a forged library |
| A19 | Under the runtime user: direct HTTP with human credentials, config or bootstrap replacement, `PATH` substitution, and reading the operator user's cloud login all fail without depending on the model's behaviour |
| A20 | Each retained routine runs once on each deployment's harness, including an unsupported budget flag (minutes and turns cap or refusal per AK-D6) and the private axle repo being unreachable |
| A21 | The Hub Pulse merge-permissions page shows, for each hub, the same allow or refuse result that a direct `repos_pull_merge` or `merge-pr` call gets for a fixture PR in every cell, with `resolvedSha` shown. A policy change appears only after its fleet PR merges |
| A22 | No rendered local file on any deployment contains a routine definition, schedule, routine list or authority; `kit doctor` fails on one added. Disabling a routine in the overlay stops it on the next resolution with no local change |

## 16. Cost estimate

| Work | Agent spend (USD) | Human hours |
|---|---|---|
| Spikes S2a and S1 to S3 | 280 | 6 |
| Hub Pulse merge-permissions page v1 (read-only) and its read endpoint | 80 | 1 |
| axle server and MCP (sections 7 to 9) | 1,100 | 5 |
| Poller, `axle-kit`, runtime user, harness matrix | 300 | 3 |
| agent-packs | 60 | 1 |
| Tenant A fleet workflow changes and pilot | 220 | 7 |
| EC | 140 | 4 |
| Brightwire change and cutover | 150 | 3 |
| Total | about 2,300 (cap 2,800), **re-estimated after the spikes** | about 30 |

## 17. Decisions for Casey

Established direction, not reopened: Tenant A, then EC, then Brightwire; Keycloak as membership authority; plain `approve` with no code; typed actions; immutable kit defaults; add-only overlay skills; MCP tools only in v1; a 24 h plan TTL; additive schema keys; 10 business days of observation plus injected failure tests.

Casey answered four of these in the thread on 2026-11-04 10:30 CT (post `u37cyta7k3r4bpoa7gctcyg9fw`). That post numbers them 1 to 4 after the earlier status post (`8tbscxn4u3fg3fq6o87ubd6xyy`): Decision 1 is AK-D1, 2 is AK-D3, 3 is AK-D4 and 4 is AK-D5.

On 2026-11-04 at 11:38 CT the hub agent asked for the rest (post `69fh6mimmigcfpy5hzt5iufb8y`): AK-D2, AK-D6 and AK-D7, plus confirmation of AK-D1 and AK-D5. Casey replied "proceed with recs" at 12:38 CT (post `9hewejuogjgf3ygh7bbehk18sy`). AK-D1, AK-D2, AK-D5, AK-D6 and AK-D7 are therefore **decided**, each with the recommended option. AK-D4 was decided at 10:30. AK-D3 still waits on spike S2a. AK-D8 was decided the same afternoon: Casey, 3:55 PM CT, post `g8ps4ix69pr5mc3pxmyd9oui4a`, "keep grok bot webhook until cutover" — option (a).

**Numbering note.** The 11:38 post described AK-D7 by its v0.1 meaning: kit defaults, skills, routines and the action library ship inside the signed Control API release, pinned by its digest. Casey accepted that, so it is recorded as AK-D7 below; section 8.1 already cites it. v0.2 and v0.3 had reused the number for the Grok Bot legacy lane during BF2 to BF4. That question was not in the 11:38 list, so it is renumbered **AK-D8**. Casey decided it on 2026-11-04 at 3:55 PM CT (post `g8ps4ix69pr5mc3pxmyd9oui4a`): "keep grok bot webhook until cutover", option (a). It affects only BF2 (Phase B), not the spikes or Phases 0, A and E.

| # | Decision | Options | Recommended | Status (Casey, 2026-11-04) |
|---|---|---|---|---|
| AK-D1 | The trust boundary for chat-approved actions | (a) Chat approvals execute only through hub-authority executors (server and workflow), and local elevation is attended only (this PRD); (b) also allow bounded unattended local actions, which needs an independent approval channel outside the hub, a later PRD | **(a)** | **Decided (a)**, 12:38 CT. Day-to-day approval stays in the thread through `approve plan N`; the attended terminal only for protected effects and hub-down recovery; a DM is still in the hub (section 7.8, written after Casey's 10:30 question about where approval outside the hub would be) |
| AK-D2 | Runtime user per deployment | (a) a hidden `_axle-<slug>` user for unattended runs plus the operator user (this PRD); (b) one user per deployment as in the thread, accepting that an injected unattended run can reach the operator's cached logins | **(a)** | **Decided (a)**, 12:38 CT. A second, hidden runtime macOS user per deployment (`_axle-brightwire`, `_axle-tenant-a`, `_axle-ec`) for unattended runs, beside the operator user (section 5, review R2) |
| AK-D3 | Teams delivery | (a) admin bot, enrollment and provider-neutral queue, piloted on Tenant A; (b) a card-mention-only pilot first, as a reduced milestone that does not meet A13 | **(a)**, with (b) as the fallback if consent stalls | **Pending S2a**: Casey has not seen a new app in Teams. The S2a screenshots come first, then the pick. S2a prep is ready and waits on Casey's admin consent in the Tenant A test team. Not changed by "proceed with recs" |
| AK-D4 | Standing automation | `auto_run` and routine authority empty at first. Add target-specific actions one at a time after proof. Restart, re-sync and job re-run need approval | **as stated** | **Decided**, 10:30 CT. Not opposed to local routines, but permissions and configuration server side and version controlled. Recorded (section 9.11): definitions in the kit, schedules and authority in the overlay, human merge; no routine logic in the local install |
| AK-D5 | What the assistant may merge | (a) class a green, own class b green, core never, protected set never; (b) class a only; (c) mirror Brightwire's all-green for the assistant too, except the protected set | **(a)**. `pr-cleanup` merges of anything else become plans | Asked for the permissions laid out per actor. Added: the matrix (section 9.14) and the Hub Pulse page (section 9.15, v1 read-only, v2 a selector that opens a policy PR). The (a) values are the v1 column. **Decided (a)**, 12:38 CT: the matrix's proposed v1 values and the read-only Pulse page, as written in v0.3. The v2 selector stays later |
| AK-D6 | Budget caps for Cursor CLI and Codex (no USD flag) | (a) accept a minutes and turns cap plus the subscription's own limits for capped routines; (b) keep the fail-closed refusal, so capped routines do not run on those CLIs | **(a)**, recorded per routine in the overlay | **Decided (a)**, 12:38 CT. Cursor CLI and Codex unattended runs are capped by wall-clock minutes and turns, per routine in the overlay; Claude Code keeps `--max-budget-usd` |
| AK-D7 | Where the kit ships and how it is versioned | (a) kit defaults, skills, routines and the action library ship inside the signed Control API release, pinned by its digest, with no separate kit version scheme (section 8.1); (b) a separately versioned kit read from the axle repo at a tag | **(a)**: enterprise hubs import by digest and may not reach the axle repo | **Decided (a)**, 12:38 CT. `kitVersion` in the heartbeat and on the Pulse page is the release version and digest, not a separate number |
| AK-D8 | Grok Bot during BF2 to BF4 (numbered AK-D7 in v0.2 and v0.3) | (a) legacy lane: human-only rule, no plan execution, time-boxed; (b) retire it before BF3 and accept a gap | **(a)** | **Decided (a)**, 3:55 PM CT, post `g8ps4ix69pr5mc3pxmyd9oui4a` ("keep grok bot webhook until cutover"). The Grok Bot webhook stays on the legacy lane through BF2 to BF4 and is removed only at BF5, after Tenant A and EC, once Cursor has been primary for 10 business days (BF4's observation window) |

## 18. Sources

- Thread export: `#azure-tenant-d-hub` root `3zb839sm4bgwfkmr99my3bndaa`.
- Card ADMIN-KIT-PRD, DECIDED section.
- Brightwire `operator_policy` (sha `e4c2d235`, re-read 2026-11-04 16:31 UTC for v0.3).
- Casey's answers, thread post `u37cyta7k3r4bpoa7gctcyg9fw` (2026-11-04 10:30 CT).
- Casey's AK-D8 answer, thread post `g8ps4ix69pr5mc3pxmyd9oui4a` (2026-11-04 3:55 PM CT).
- your-org-fleet `policies/merge-classes.yaml` at a1a3c97 (`hubAdmin.mergeWithoutApproval: true`); axle `services/control-api/src/repomerge.js` and `repos.js` at e814112b; `services/pulse/app/admin/`.
- axle `main` e814112b: `services/control-api/src/` (`hub-admin-policy`, `mention-router`, `mention-loop-guard`, `mention-queue`, `mention-responders`, `repomerge`, `repos`, `requests`, `confirmations`, `audit`, `auth`, `oidc`, `scopes`, `hub-chat`, `hubchat/teams`, `card-events`, `sweep`, `assistant-scheduler`, `docs`), `services/mcp-axle/src/` (`edge`, `exchange`, `allowed-tools`, `server`), `charts/axle-hub/`, `tools/axle-assistant/`, `.github/CODEOWNERS`.
- agent-packs `main` d872b4d.
- your-org-fleet `main` a1a3c97.
- tenant-a-energy-fleet `main` 7051785: `hub/values.yaml`, `versions.yaml`, `policies/hub-admin.yaml`, `.github/workflows/adopt-release.yml`, `tools/install/adopt.sh`.
- Codex `gpt-6-astra` review, 2026-11-04.

## 19. Review disposition (Codex gpt-6-astra, v0.1)

| # | Finding (severity) | Disposition | Why / where |
|---|---|---|---|
| R1 | The compromised hub is also the approval authority (blocker) | Accepted | AK-D1 (a): chat approvals run only hub-authority effects. Local elevation is attended. G1, X4, section 7.4, T7 |
| R2 | One OS user cannot isolate unattended runs from operator credentials (blocker) | Accepted | Runtime user per deployment (AK-D2), clean environment, root-owned kit, A19 |
| R3 | A plan-bound grant is not an executor contract (blocker) | Accepted | `kit-authz.v1` envelope, server-side execution, target re-resolution, head-SHA and digest binding (sections 7.2, 7.4) |
| R4 | Service-account facts wrong | Accepted | Section 1 item 3 and 9.1 rewritten as four facts. Readers unchanged (9.2) |
| R5 | Auto-run actions are not low-risk or idempotent | Accepted | `auto_run` empty. Restart is medium with targets and cooldown. Example corrected |
| R6 | Author resolution and Entra identifier assumption | Accepted | Enrollment table, `(tid, oid)` from verified broker sign-in, fresh membership checks, revocation SLA, P7 as named dependency |
| R7 | Teams needs a queue and transport refactor | Accepted | Provider-neutral queue, admin bot identity, tenant, team and channel allowlist, RSC, spike S2 |
| R8 | Replay, concurrency, unknown outcomes | Accepted | State table, single-use approval messages, leases, outbox, `unknown` with reconciler |
| R9 | v1 schema and wire compatibility | Accepted | Additive keys plus validator first, legacy response fields kept, plan AL0/AL1 reordered, invalid policy blocks grants |
| R10 | Protected paths incomplete | Accepted | Security floor minimum set, rename handling, ruleset evidence. AK-D5 restated |
| R11 | Per-run MCP auth unspecified | Accepted | Capability matrix, Control API–signed row token verified at the edge, no mid-session elevation, spike S3 |
| R12 | The investigate tier can trigger work and leak | Accepted | Renamed restricted tier, enumerated and bound writes, routine authority, quotas, T3 and T12 rewritten |
| R13 | Cutover compatibility and rollback | Accepted | Flags for every existing path, compatibility matrix, Grok Bot legacy lane, drain, safe mode, secret deletion after the gate |
| R14 | Adopt-release is not draft-only | Accepted | Workflow units (envelope, digest, signer, draft, no force-update, correlation). Medium risk, approval required. New hub authority listed in T7 |
| R15 | Supersession understated | Accepted | Section 14 decision table, ST-D5 amendment explicit |
| R16 | Routines, memory, budget not preserved | Accepted | Routines in the kit image, routine inventory, AK-D6, weekly upload under the operator user, A20 |
| R17 | Audit durability | Accepted | Fail-closed outbox, authorizer and outcome fields, independent sink as a should |
| R18 | Hub-down recovery impossible | Accepted | Attended recovery path with local receipts, recovery table, hand-off checklist |
| R19 | Teams `lastModifiedDateTime` includes reactions | Accepted | `lastEditedDateTime`, `deletedDateTime`, `from.application`, raw metadata |
| R20 | Identical bootstrap hashes impossible | Accepted | Per-install expected digests from the signed template plus validated inputs |
| — | Reviewer's "Open for Casey" items 1 to 4 | Accepted as AK-D1, D3, D4, D5 | Section 17. Other v0.1 decisions moved to established direction, as the reviewer advised |
| — | Fixed estimate before spikes | Accepted | Section 16 |

## 20. Changelog

- 2026-11-05 (v0.4 draft updated): AK-D8 decided (a) — Casey, 2026-11-04 3:55 PM CT, post `g8ps4ix69pr5mc3pxmyd9oui4a` ("keep grok bot webhook until cutover"). The Grok Bot webhook stays on the legacy lane through BF2 to BF4 and is removed only at BF5, after Tenant A and EC, once Cursor has been primary for 10 business days. AK-D3 still waits on S2a.
- v0.4, 2026-11-04: Casey's "proceed with recs" (post `9hewejuogjgf3ygh7bbehk18sy`, 12:38 CT) on the hub agent's 11:38 list (post `69fh6mimmigcfpy5hzt5iufb8y`). Decided with the recommended option: AK-D1 (a) in-thread `approve plan N`, terminal only for protected effects and hub-down recovery; AK-D2 (a) hidden runtime user per deployment; AK-D5 (a) section 9.14 v1 values and the read-only Pulse page 9.15 as written in v0.3; AK-D6 (a) minutes and turns cap for Cursor CLI and Codex, Claude Code keeps `--max-budget-usd`; AK-D7 (a) kit ships in the signed Control API release pinned by its digest, no separate kit version scheme. The v0.2/v0.3 Grok Bot legacy-lane question is renumbered AK-D8 and stays open (BF2 only). AK-D3 still waits on S2a. Section 17 renamed "Decisions for Casey".
- v0.3, 2026-11-04: Casey's answers to the four thread decisions. AK-D1: section 7.8, how Casey approves (same thread day to day; terminal only for protected effects and hub-down recovery; a DM is not outside the hub; candidate independent channels for the later PRD); (a) still recommended. AK-D3: Teams pending a hands-on test, new spike S2a before the pick. AK-D4: routine definitions, schedules and authority server side and version controlled, no routine logic locally; the weekly memory upload's local launchd schedule replaced by a kit routine run by `axle-kit operator-tick`. AK-D5: merge-permission matrix (section 9.14, today versus v1, with sources) and a Hub Pulse merge-permissions page (section 9.15). New A21 and A22. Cost about USD 2,300 (cap 2,800 unchanged).
- v0.2, 2026-11-04: folded in the Codex `gpt-6-astra` review (R1 to R20, all accepted). The trust boundary moves to server-side execution of hashed envelopes, local elevation is attended only, a runtime user is added per deployment, there is a provider-neutral queue with a Teams admin bot and enrollment, a security floor, a durable outbox, the adopt-release workflow changes, and feasibility spikes. The open decisions are cut to seven.
- v0.1, 2026-11-04: first draft (Claude Code, Opus 5.5).
