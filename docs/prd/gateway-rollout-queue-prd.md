# Gateway rollout queue: product requirements

| Field | Value |
|---|---|
| Status | v0.3 accepted 2026-10-07 (Casey: finish the PRD and plan on the recommendations, then hand off to the hub agent). Decisions D1-D10 decided (section 10). Implementation plan: [gateway-rollout-queue-plan.md](../plan/gateway-rollout-queue-plan.md). v0.2 corrected v0.1 against the Argo layout (section 11) |
| Author | Hub-admin assistant, from Casey's 2026-10-07 direction ("queue up gateway restarts so we don't interrupt work; a governance feature in the hub"), against axle main `5f91061` and fleet main `b5c0939` |
| Date | 2026-10-07 |
| Cost estimate | Development about USD 140 of agent spend, cap USD 220 (plan section 7; 15 cards). Run cost USD 0: no model call, one Control API loop |
| Parent | [Governance policy PRD](governance-policy-prd.md) (a new action, section 7); [platform PRD](axle-platform-prd.md) §10.4 (sidecar `restart`, idle-gated); [merge classes plan](../plan/merge-classes-plan.md) |
| Companions | `services/sidecar/src/gateway.js` (`waitForIdle`, `GatewayRpc.activity`); `tools/gateway-quiet.sh`; `charts/axle-spoke/templates/deployment-gateway.yaml` (Recreate, `checksum/base`, `helperPreStop`); `charts/axle-argocd-bootstrap/templates/appproject-tenants.yaml`, `applicationset-spokes.yaml`, `applicationset-spoke-modules.yaml`; fleet `bootstrap/hub-agents.yaml`; `services/control-api/src/app.js` (Argo diagnostics and refresh); [Fleet Operations Guide](../operations/fleet-operations-guide.md) §6 ("a pin merges only into a quiet gateway") |

A change that restarts a tenant's gateway waits until that gateway is idle and inside the tenant's maintenance window, then rolls out in one batch. People mid-conversation never get "I hit a snag" because the platform shipped something. An urgent change can still go now, on the record.

## 1. Problem and goals

Most gateway restarts are not chosen. They are side effects of a fleet merge. A pack, chart or image pin, a spoke `values.yaml` edit (budgets, toolFilter, seats) or a sidecar digest changes the gateway pod template; Argo CD syncs the spoke Application within minutes (`automated {prune, selfHeal}`); the pod rolls. OpenClaw drains in-flight turns for about 315 s, but refuses every new enqueue while it drains (sub-agent spawn, browser, tool call), so a turn in flight ends in "I hit a snag" (Tenant D 2026-09-29 LinkedIn images, 2026-09-30 16:08Z).

Today the only guard is a sentence in the Fleet Operations Guide and `tools/gateway-quiet.sh`, run by whoever merges. Nothing on the path of a merge or a sync reads it. On 2026-10-07 the warn-only budget change touched seven spoke values files during US business hours with live turns on two customer spokes; the merge waited only because the assistant hand-rolled a watcher.

| Goal | Evidence of success |
|---|---|
| G1 No platform-caused snags | Zero `rollout.snag` audit rows (4.8) over 30 days, on every spoke. The same counter gives the P0 baseline |
| G2 One gate for every path | A rollout is gated the same way whether the change was merged by a hub agent, the merge sweep, the hub admin on GitHub, or Argo self-heal. A pod terminated by a path Argo does not control (node drain, Autopilot upgrade, pod delete) still waits for idle (4.5) |
| G3 Tenant hours respected | Each spoke has a maintenance window. A non-urgent rollout lands inside it, idle, or not at all |
| G4 Urgent still works | A hub admin can release a queued rollout now with a reason, for one spoke or the fleet. It is audited and visible to the tenant's admins |
| G5 Visible | Hub Pulse and spoke Pulse show what is waiting, why, and when it is expected to land |
| G6 Batching | Several changes queued for one tenant land in one restart, not one each |

## 2. Non-goals

- It does not change how merges are classified or approved (merge classes, reviewer seat). Merging stays as it is; deployment is gated (D1).
- It does not make OpenClaw's drain longer, and it does not checkpoint sessions across a restart.
- v1 covers spoke gateways and the hub gateway (`hub-agents`). Module Applications (Mattermost, Planka, Twenty, site) and platform services (Control API, LiteLLM) keep auto-sync and are out of v1 (D7); the sync window is scoped so they are never caught by it (4.1).
- It does not move the tenant's own crons. It does avoid restarting on top of one (4.4).
- No new human role. Hub admin and spoke admin as in the [role ladder](human-role-ladder-prd.md).

## 3. What exists today

| Piece | Where | What it does | Gap |
|---|---|---|---|
| Sidecar `restart` directive | `services/sidecar/src/handlers.js`, `gateway.js` | Polls the gateway RPC (`sessions.list` `hasActiveRun`, `status` tasks running/queued) every 5 s; restarts only when both are zero, bounded by `idleWaitSeconds` (600); `requireIdle: true` rejects instead. The RPC read (`GatewayRpc.activity`) returns counts only, no timestamp | Only for restarts issued as directives. Argo-driven pod rolls never pass through it |
| OpenClaw drain | gateway | ~315 s drain on SIGTERM, inside Autopilot's 600 s grace cap | Refuses new enqueues during the drain; long turns can outlive it |
| Gateway Deployment | `deployment-gateway.yaml` | `strategy: Recreate`, one replica, `checksum/base` over all of `configmaps.yaml`, `terminationGracePeriodSeconds` capped at 600. The sidecar and browser containers carry `helperPreStop` so they outlive the gateway's drain | The gateway container has no preStop: SIGTERM lands the moment the pod is deleted, whatever the gateway is doing. Any ConfigMap edit restarts the pod |
| `tools/gateway-quiet.sh` | axle `tools/` | Reads the gateway log; exit 0 when no model request or tool call for N minutes | Manual, log-based, per merger |
| Fleet Operations Guide §6 | docs | "A pin merges only into a quiet gateway; prefer off-hours" | Prose. Not enforced |
| Per-tenant Argo projects | `appproject-tenants.yaml` | One `AppProject` `spoke-<slug>` per spoke, rendered by the bootstrap chart from the tenants list in fleet `bootstrap/values/`. It holds the spoke Application **and** that spoke's module Applications (`spoke-<slug>-<module>`) | Argo CD's native `syncWindows` live on the AppProject and are unused |
| Hub gateway | fleet `bootstrap/hub-agents.yaml` | Application `hub-agents` (axle-spoke in hub mode, namespace `hub`), auto-sync, in project `axle-hub` **together with** the `hub` Application (Control API, runners, MCP servers) | A project-wide window on `axle-hub` would gate the Control API's own deploys |
| Control API Argo access | `GET /api/diagnostics/argocd/applications[/:name]`, `POST .../refresh` | Read and refresh | No sync, no window management |
| Sidecar `pause` / `resume` | sidecar | Rejects restart directives while paused | Not gateway-level |
| Sidecar `surface` | `gateway.js` | Reads `cron.list` from the gateway | Not used by the idle gate |

## 4. Design

### 4.1 Gate deployment, not merges (D1)

Merges stay free. The **gateway Application's sync is gated** instead:

1. Each spoke's `AppProject` gets an Argo CD **deny sync window** covering all time (`schedule: "* * * * *"`, `duration: 2m`, so consecutive windows overlap), with `manualSync: true` so a sync started through the API still runs, and with `applications: [spoke-<slug>]` so **only the spoke Application** is held. Module Applications in the same project keep auto-sync and self-heal (D7). The `axle-hub` project gets the same window with `applications: [hub-agents]`, never project-wide, because the `hub` Application (Control API) shares that project. Main can now be ahead of the cluster for the gated Applications; the Application shows `OutOfSync`, which is the queue (no second store of truth).
2. The Control API **rollout loop** (every 60 s) finds gated Applications that are `OutOfSync`, decides whether the diff restarts the gateway (4.2), and if so releases it only when the tenant is inside its window (4.3) and the gateway is idle (4.4). Release = `POST /api/v1/applications/<app>/sync` with the Control API's Argo token, scoped by an Argo RBAC role to `get` and `sync` on `spoke-*` and `hub-agents` only. The sync names the **revisions the loop classified** (the spoke Application is multi-source: chart version and fleet sha), never HEAD, so a commit merged between classification and release is classified on the next pass instead of shipping unread.
3. A diff that does **not** restart the gateway (a NetworkPolicy, a Service, an HTTPRoute, a CronJob) is synced at once, as today.

Why not gate the merge: a merge gate leaves hand merges, Argo self-heal and a revert outside the gate (G2), keeps PRs open for hours, and races (the turn that starts between the idle check and Argo's next poll). The sync gate is the one point every Argo path crosses. The alternative stays in D1.

Batching (G6) falls out: every commit merged while a spoke waits is in the one sync that releases it.

### 4.2 What counts as a restarting change

The loop asks Argo for the Application's managed-resource diff and treats the rollout as **restarting** when the live and desired gateway `Deployment` differ in `spec.template` (image, env, annotations such as `checksum/base`, volumes, containers). Everything else is **non-restarting** and syncs at once. No path globs are maintained by hand; the chart's own pod-template checksums decide.

Because `checksum/base` hashes the whole of `configmaps.yaml`, today almost every edit to a spoke's values is restarting, including ones OpenClaw would hot-reload. That is correct for v1 (the classifier reads what the chart does, not what it could do) and it is why batching matters. A later card may split hot-reloaded ConfigMaps out of the checksum to make more changes non-restarting; it is not part of this PRD.

### 4.3 Maintenance windows (D2, D3)

A fleet value per spoke, defaulted fleet-wide:

```yaml
# spokes/<slug>/values.yaml
maintenance:
  timezone: America/Chicago
  windows:                       # when a restarting rollout may start
    - days: [mon, tue, wed, thu, fri]
      start: "19:00"
      end: "07:00"               # crosses midnight: ends the next morning
    - days: [sat, sun]
      start: "00:00"
      end: "24:00"
  idleMinutes: 5                 # gateway quiet this long before release
  endMarginMinutes: 10           # a release must finish (idle wait + restart) before the window closes
  maxWaitHours: 72               # past this, a hub-admin alert (never an automatic forced release)
```

Fleet default (`hub/values.yaml` `controlApi.rollouts.defaultMaintenance`): any time, idle required (D2). Customer spokes get an explicit business-hours exclusion at onboarding (D3). The hub gateway has its own entry in `hub/agents-values.yaml`.

Two values, two readers. The window is read by the Control API, so the spoke chart renders the effective `maintenance` block into the spoke namespace (a ConfigMap `axle-maintenance`, labelled for the loop) and the Control API reads it from the cluster, like the tenant registry; it never reads the fleet repo on the hot path. The gate itself (`rollouts.gated`, R1) is rendered by the bootstrap chart, so it lives on the tenant's entry in `bootstrap/values/` next to the slug, with a fleet default.

### 4.4 Idle

"Idle" is the sidecar's existing test, read without restarting: a new read-only sidecar directive `idle-status` returns `{idle, activeRuns, runningTasks, queuedTasks, lastActivityAt, nextCronAt, source}`:

- `activeRuns`, `runningTasks`, `queuedTasks` come from the same gateway RPC `waitForIdle` polls (`GatewayRpc.activity`).
- `lastActivityAt` does not exist in that read today. v1 takes the newest `updatedAt` across the sessions `sessions.list` returns (the call already filters to sessions active in the last 60 minutes); if the gateway's session list carries no usable timestamp, the sidecar keeps a rolling sample instead (poll every 30 s while the pod lives, remember the last non-idle time). The card decides after reading the live payload; the directive contract is the same either way.
- `nextCronAt` is the earliest next fire time across `cron.list` (the sidecar already reads it for `surface`).

Idle for release = idle now **and** no activity for `idleMinutes` **and** no cron due within the next `idleMinutes + 6` minutes (the restart plus drain), so a release never lands on top of the tenant's own scheduled work (D10). If the RPC is unreachable the result says `source: health-only` and the loop treats the gateway as **not** idle (fail closed), except that an unhealthy gateway (no healthy pod) is released at once, since there is no work to protect.

Race: a turn can start in the seconds between the idle read and the pod's SIGTERM. Mitigation in v1: release immediately after a fresh idle read (under 10 s old); the gateway's preStop idle wait (4.5) then holds SIGTERM while a turn that just started runs, and OpenClaw's drain covers the rest. With Recreate the pod is deleted at sync time, so the gap is seconds, not an image pull; if the strategy ever changes to RollingUpdate this section must be revisited. D6 asks whether to also hold new inbound turns for that minute; with 4.5 in place the recommendation is no.

### 4.5 The gateway's own preStop (G2, D9)

The sync gate covers Argo. It does not cover a node drain, an Autopilot upgrade, a `pod-delete` restart, or a hand `kubectl delete pod`. The gateway container therefore gets a **preStop hook** that waits for the same idle condition (RPC on loopback, poll every 5 s) for up to `gateway.preStopIdleSeconds` (default 240) before SIGTERM is delivered. Budget: today `gateway.terminationGracePeriodSeconds` is 360 and OpenClaw's stop policy is about 330 s (315 s drain plus margin), so there is no room for a wait. The chart raises the grace period to 600, the Autopilot cap, and a chart test asserts `preStopIdleSeconds + 330 + 20 <= terminationGracePeriodSeconds`; the helper containers keep their `grace - 20` budget (`helperPreStop`) and so still outlive the gateway's drain. The hook runs in the gateway container and reads the sidecar's `idle-status` over loopback (4.4), so the two ship together. It is a chart change, on by default, independent of `rollouts.gated`, and it is the only part of this PRD that protects the hub gateway and the spokes before the Control API loop exists, so it ships first (P1).

### 4.6 Urgent release (D4)

`POST /api/rollouts/release` with `{slugs: [...] | "all", reason}` (`rollouts:release`, hub admin only; the hub-admin assistant may call it only with the human's confirmation, as other governance `humanConfirmation` actions) skips window and idle for the named spokes, and records one audit `rollout.released_override` per spoke. A pack pin to seven spokes is one call, not seven. The restart directive keeps its own idle gate (600 s, then restarts) and the preStop (4.5) still applies, so even an override waits briefly for a turn to finish. The tenant's spoke admins see the override in spoke Pulse (G4); D5 asks whether they are also messaged.

### 4.7 Sidecar restarts

A `restart` directive issued for any reason other than a rollout (diagnostics, a hub agent's fix) goes through the same rules: inside the window and idle, else queued as a rollout, unless the caller holds `rollouts:release` and gives a reason.

### 4.8 Measuring snags

The sidecar writes audit `rollout.snag` when the gateway log shows `GatewayDrainingError` (or the "I hit a snag" reply) within 6 minutes after a gateway pod termination. P0 counts those rows for the baseline; G1 is the same counter at zero. One number, defined once.

### 4.9 Visibility

| Surface | Shows |
|---|---|
| Control API | `GET /api/rollouts` and `GET /api/rollouts/<slug>`: state `in sync` / `waiting: window` / `waiting: busy` / `waiting: cron` / `releasing` / `overridden`, the commits waiting (sha, PR, title, filtered to paths that touch this spoke or shared paths), queued since, next window opening; audit `rollout.queued`, `rollout.released`, `rollout.released_override`, `rollout.stale`, `rollout.snag` |
| Hub digest | One line per spoke waiting longer than a day; every override; fleet version skew (spokes on different pack or chart pins, which the queue now allows for up to `maxWaitHours`) |
| MCP (`mcp-axle`) | `rollouts_list`, `rollouts_get`; `rollouts_release` behind confirmation |
| Hub Pulse, Fleet page | The same per spoke (P3) |
| Spoke Pulse, Admin | The same for its own spoke, read-only, plus the window. Changing the window is a request (D8) (P3) |

The `fleet-health` skill reads `GET /api/rollouts`, so "main is ahead of the cluster" is a line in its answer, not a mystery.

## 5. Requirements

| # | Requirement |
|---|---|
| R1 | Every gated AppProject carries a deny-all sync window with `manualSync: true` scoped by `applications` to the gateway Application only (`spoke-<slug>`, or `hub-agents` on `axle-hub`), rendered by the bootstrap chart from the tenant entry's `rollouts.gated` with a fleet default, so the gate can be turned on per spoke (P2) and off fleet-wide by one value |
| R2 | The Control API rollout loop (`ROLLOUTS_MODE: off | report | act`, default `off`) lists gated Applications, classifies OutOfSync diffs (4.2), and in `act` syncs non-restarting diffs at once and restarting diffs on window, idle and cron clearance, always to the classified revisions |
| R3 | The Argo token the Control API uses can `get` and `sync` `spoke-*` and `hub-agents` and nothing else: one Argo local account with that policy in the bootstrap chart, not a project role token per spoke |
| R4 | Sidecar `idle-status` directive, read-only, same RPC as `waitForIdle`, plus `lastActivityAt` and `nextCronAt`, fail closed |
| R5 | `maintenance` block per spoke rendered into the namespace, and a fleet default; CI validates it (timezone in the IANA list, windows parse, including ones that cross midnight, `endMarginMinutes` shorter than every window) |
| R6 | Override endpoint with reason and a slug list or `all`, hub admin, audited per spoke; assistant only with confirmation |
| R7 | `restart` directives obey the same window and idle rules (4.7) |
| R8 | Read endpoints, digest line, MCP tools, `fleet-health` line (4.9); Pulse views in P3 |
| R9 | `report` mode first: decisions are logged and audited, nothing is synced by the loop; Argo keeps auto-syncing until R1 is switched on per spoke |
| R10 | Nothing is ever released automatically outside a window. `maxWaitHours` only alerts |
| R11 | Gateway container preStop idle wait (4.5), on by default, `gateway.preStopIdleSeconds` 240, grace period raised to 600; a chart test asserts preStop + 330 + 20 fits inside the grace period |
| R12 | `rollout.snag` audit (4.8) from the sidecar, independent of the loop |

## 6. Rollout

| Phase | What | Exit |
|---|---|---|
| P0 Measure | R12, then 7 days of `rollout.snag` rows from gateway logs | A baseline number per spoke |
| P1 Protect and report | R11 on every gateway (hub first, then spokes in roster order, each pin merged into a quiet gateway as today); R2 in `report` against the Argo read access the Control API already has; R4; R5 with defaults; R8 read side | Loop's would-release times match what a human would pick on 3 spokes for a week; `rollout.snag` drops on spokes with R11 |
| P2 Canary | R1 + `act` on tenant-a-energy only | 7 days, no snag from a rollout, no rollout waiting past `maxWaitHours` |
| P3 Fleet | Customer spokes with explicit windows, then `hub-agents`; R6, R7; Pulse views | G1 over 30 days |
| P4 Governance | `gateway.rollout` and `gateway.rollout.override` rows in the governance policy (section 7) | Policy-driven allow/refuse for the override |

P1 needs no Argo change and can start as soon as the card is cut; it is the cheapest step with the largest share of the benefit.

## 7. Governance policy rows

| Action | Who | Approval | Enforcement point |
|---|---|---|---|
| `gateway.rollout` | The platform (rollout loop) | none: window, idle and cron clearance are the rule | Control API + Argo sync window |
| `gateway.rollout.override` | Hub admin; hub-admin assistant as assistant | `humanConfirmation` | Control API `rollouts:release` |
| `gateway.maintenance.window` | Hub admin (fleet PR); spoke admin requests (D8) | merge class b | fleet repo |

## 8. Risks

| Risk | Mitigation |
|---|---|
| A busy spoke never goes idle inside its window | `maxWaitHours` alert to the hub admin, who overrides or widens the window. Never auto-forced (R10) |
| A security fix waits for a window | Override (4.6), fleet-wide in one call. The digest lists anything security-tagged that is waiting |
| Main ahead of cluster confuses debugging | `GET /api/rollouts`, the digest and `fleet-health` show the waiting commits |
| Version skew across the fleet while spokes wait | Expected and bounded by `maxWaitHours`; the digest shows it; fleet CI already allows per-spoke pins |
| The Control API is down | Gated Applications stay on their last synced state (fail safe); modules and platform keep auto-sync because the window never covers them; turning `rollouts.gated` off restores auto-sync |
| Argo sync windows also pause self-heal | Intended for the gateway Application: drift repair is a rollout too. A non-restarting drift syncs at once (4.2). Modules are not in the window |
| Classifier misses a restarting diff | It reads the rendered pod template, not paths; a chart test asserts that every values key that feeds the gateway pod changes a checksum annotation |
| A commit lands between classification and sync | The sync names the classified revisions (4.1) |
| preStop makes every restart slower | Only while a turn is running, and bounded (240 s); an idle gateway restarts as fast as today |
| A cron keeps the gateway "due" all night | The cron clearance only looks `idleMinutes + 6` minutes ahead; a cron every five minutes is a window misconfiguration the `maxWaitHours` alert surfaces |

## 9. Cost

| Item | Estimate |
|---|---|
| Development (agent spend) | About USD 140, cap USD 220, per card in the plan (section 7): `rollout.snag` 5, baseline note 3, preStop 10, `idle-status` 10, maintenance schema + render + CI 10, rollout loop + classifier 35, read side + digest + MCP 10, Argo RBAC + scoped window 15, canary 3, override 10, restart directive 5, fleet windows 3, Pulse views 15, window request kind 5, policy rows 3 |
| Run cost | USD 0 (no model calls) |

## 10. Decisions

Decided 2026-10-07: Casey took every recommendation ("we'll finish the PRD and implementation plan following your recommendations"). The card GR00 records it.

| # | Question | Decision |
|---|---|---|
| D1 | Gate the deployment (Argo sync window + Control API sync) or gate the merge (auto-merge holds restarting PRs)? | Gate the deployment (4.1): one gate for every path, batching for free |
| D2 | Fleet default window | Any time, idle required. Explicit windows per customer spoke |
| D3 | Customer spokes' default window | Weeknights 19:00-07:00 and weekends, tenant timezone |
| D4 | Who may override | Hub admin; the hub-admin assistant only with the hub admin's confirmation; never a hub agent |
| D5 | Tell the tenant on override? | Yes: one message to the spoke admins' channel, in plain words, from the spoke's main agent |
| D6 | Hold new inbound turns for the minute of a release? | Not in v1. The gateway preStop (D9) covers the gap. Revisit if P2 shows turns starting inside it |
| D7 | Modules (Mattermost, Planka, ...) in scope? | Not in v1. The window is scoped to the gateway Application so modules keep auto-sync; the same mechanism can be widened later |
| D8 | May a spoke admin change the window? | Through a request (`maintenance-window` kind) a hub admin approves, as budget changes |
| D9 | Gateway container preStop idle wait as the standard for every gateway pod, independent of the queue? | Yes, on by default, 240 s, shipped first (P1). It is the only layer that covers node drains and upgrades |
| D10 | Hold a release when a tenant cron is about to fire? | Yes: no release within `idleMinutes + 6` minutes of the next cron. The alternative (let the cron fail and retry) costs the tenant a missed run |

## 11. Changes

### v0.3 (2026-10-07)

- Status accepted; D1-D10 decided as recommended; plan linked.
- 4.5 and R11 corrected: the live grace period is 360 s with a 330 s stop policy, so the preStop needs the grace period raised to 600 s, with a chart test on the sum. The hook reads the sidecar's `idle-status`, so GR10 depends on GR11.
- Cost now comes from the plan (USD 140, cap 220).

### v0.2 (2026-10-07), from v0.1

- Hub gateway: it is the `hub-agents` Application in project `axle-hub`, shared with the `hub` Application (Control API). The window is scoped with `applications`, never project-wide (4.1, R1).
- Modules: the tenant AppProject also holds the module Applications. Same scoping, so D7 holds by construction instead of by convention (4.1, R1).
- "A ConfigMap OpenClaw hot-reloads syncs at once" was wrong: `checksum/base` covers all of `configmaps.yaml`, so ConfigMap edits restart the pod (4.2).
- `lastActivityAt` did not exist in the sidecar's RPC read; 4.4 says where it comes from. `nextCronAt` added (D10).
- R1 was one fleet-wide value while P2 gates one spoke; now per tenant entry with a fleet default, and the two values (gate in `bootstrap/values/`, window in spoke values rendered into the namespace) are named with their readers (4.3).
- Sync to the classified revisions, not HEAD (4.1).
- New: gateway preStop idle wait (4.5, R11, D9), `rollout.snag` counter shared by P0 and G1 (4.8, R12), fleet-wide override (4.6, R6), window end margin and midnight crossing (4.3, R5), version skew in the digest (4.9).
- Sequencing: P1 now ships the preStop and report mode first, with no Argo change; Pulse views move to P3. Cost about the same, benefit earlier.
