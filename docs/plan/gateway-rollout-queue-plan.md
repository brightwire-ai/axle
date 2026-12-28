# Gateway rollout queue: implementation plan

| Field | Value |
|---|---|
| Status | v0.1, 2026-10-07, accepted with PRD v0.3 (Casey: finish the PRD and plan on the recommendations, then hand off to the hub agent). P0 and P1 may start now |
| Author | The hub-admin assistant, 2026-10-07 |
| Reviewer(s) | Gabriela (`reviewer`) reviews every PR; Casey merges the red ones |
| PRD | [Gateway rollout queue v0.3](../prd/gateway-rollout-queue-prd.md) (decisions D1-D10) |
| Date | 2026-10-07 |
| Cost estimate | Agent work USD 142, cap USD 219 (section 7). Casey time about 1 h: five red merges. Run cost USD 0/month new |
| Tracking | Planka board "Gateway rollout queue" on the Axle platform project; EPIC plus cards GR01-GR40 below. Owner `main` (Carlos); coder owner `engineering` (Elena); reviewer `reviewer` (Gabriela); human `casey`. Decisions card GR00 stays on the Governance policy board |

## 1. Summary

Ship the PRD in its five phases, protection first. P0 defines the one snag counter and takes a baseline. P1 puts the preStop idle wait on every gateway pod (the layer that covers node drains and upgrades), adds the sidecar's read-only idle view, the maintenance schema, the rollout loop in report mode and its read side, and lands the Argo window and RBAC in the bootstrap chart switched off. P2 flips one value for tenant-a and watches it for a week, and adds the override and the restart-directive rule. P3 gives the customer spokes their windows, then the hub gateway, and adds the Pulse views and the window request. P4 writes the governance rows once the policy template exists.

Everything a hub agent builds goes out as a runner PR. Red paths (fleet `hub/**`, fleet `bootstrap/**`, axle `policies/**`) are grouped so Casey merges five pull requests.

## 2. Current state (verified 2026-10-07, axle main `5f91061`, fleet main `b5c0939`)

| Area | Today | Source |
|---|---|---|
| Gateway pod | `strategy: Recreate`, one replica, `terminationGracePeriodSeconds: 360` (Autopilot cap 600), OpenClaw stop policy about 330 s, `checksum/base` over all of `configmaps.yaml`; sidecar and browser containers carry `helperPreStop` (budget grace minus 20 s); the gateway container has no preStop | `charts/axle-spoke/templates/deployment-gateway.yaml`, `_helpers.tpl`, `values.yaml` |
| Sidecar idle gate | `restart` directive, `waitForIdle` polls `GatewayRpc.activity()` (`sessions.list` active runs, `status` tasks) every 5 s up to `idleWaitSeconds` 600; counts only, no timestamp; `surface()` already reads `cron.list` | `services/sidecar/src/gateway.js`, `handlers.js`; directive kinds in `directives.js` `MANIFEST` |
| Argo layout | One `AppProject` `spoke-<slug>` per tenant, rendered from `tenants:` in fleet `bootstrap/values/axle-argocd-bootstrap.yaml`; it holds the spoke Application and the module Applications `spoke-<slug>-<module>`; `syncPolicy.automated {prune, selfHeal}` on all; `hub-agents` is its own Application in project `axle-hub` beside the `hub` Application (Control API); no `syncWindows` anywhere | `charts/axle-argocd-bootstrap/templates/*.yaml`, fleet `bootstrap/hub-agents.yaml` |
| Control API and Argo | `GET /api/diagnostics/argocd/applications[/:name]` and `POST .../refresh` through `Diagnostics` (namespace from `DIAG_ARGOCD_NAMESPACE`); no sync, no RBAC beyond read and refresh | `services/control-api/src/{diagnostics,app}.js`, `charts/axle-hub/templates/control-api/deployment.yaml` |
| Audit and digest | `audit.js` writes rows; `digest.js` summarises event prefixes `token. runner. review. request. directive. breakglass. budget. digest.` | `services/control-api/src/{audit,digest}.js` |
| MCP tools | Declared in `services/control-api/src/operator-contract.json`; `services/mcp-axle` passes them through | `operator-contract.json`, `services/mcp-axle/src/edge.js` |
| Chart tests | `charts/axle-spoke/tests/*.sh` run by the CI `charts` job | `.github/workflows/ci.yml` |
| Fleet CI | `render and schema check` (kubeconform) on rendered manifests; no check on a `maintenance` block | fleet `.github/workflows/ci.yml` |

## 3. Phases and cards

Card format on the board: a `card-state.v1` JSON block, then GOAL, ACCEPTANCE, OWNS, INPUTS, CONSTRAINTS, BUDGET, TIER, REPORT. Merge colour per the governance PRD: yellow = Gabriela's approve merges; red = Casey.

### P0 Measure

| Card | Repo | What | Acceptance | Merge |
|---|---|---|---|---|
| GR01 | axle | `rollout.snag` audit (PRD 4.8, R12): a Control API job in the digest run scans each gateway's log (the `Diagnostics` pod-log read it already has) for `GatewayDrainingError` or the "I hit a snag" reply within 6 minutes after a gateway pod termination (container restart time from the pod status), one audit row per hit with slug, pod, timestamps; `rollout.` joins the digest event prefixes | A seeded log line in a test fixture yields one row; a real spoke with no restart yields none; the digest prints the count per spoke | yellow |
| GR02 | axle docs | Baseline note `docs/status/2026-10-xx-gateway-rollout-queue-p0.md` after 7 days of GR01: snag rows per spoke, the restarts that caused them (fleet PR numbers), and the P1 report-mode comparison table once GR13 runs | Table per spoke; the number the EPIC's G1 line counts down from | yellow |

### P1 Protect and report

| Card | Repo | What | Acceptance | Merge |
|---|---|---|---|---|
| GR11 | axle | Sidecar `idle-status` (PRD 4.4, R4): `MANIFEST` gains `idle-status`; same read on the sidecar's loopback HTTP for the preStop; returns `{idle, activeRuns, runningTasks, queuedTasks, lastActivityAt, nextCronAt, source}`; `lastActivityAt` from the newest `updatedAt` in `sessions.list`, or a 30 s rolling sample if the live payload has no timestamp (the card reads one live payload first and records which); `nextCronAt` from `cron.list`; RPC failure gives `source: health-only, idle: false` | `services/sidecar/test/` covers idle, busy, cron-due and RPC-down with `fake_gateway.js`; a live read on tenant-a shows the fields | yellow |
| GR10 | axle, fleet | Gateway preStop idle wait (PRD 4.5, R11, D9): `gateway.preStopIdleSeconds` (default 240) renders a `lifecycle.preStop` on the gateway container that polls GR11's loopback read every 5 s until idle or the budget ends; `gateway.terminationGracePeriodSeconds` default raised to 600; chart test asserts `preStopIdleSeconds + 330 + 20 <= terminationGracePeriodSeconds` and that `helperPreStop` still renders grace minus 20; confirm the gateway image has a shell and an HTTP client for the hook, else a node one-liner | Chart tests green; on tenant-a a restart issued during a running turn waits for the turn (sidecar log shows the preStop wait) and a restart on an idle gateway is as fast as today; chart version pinned per spoke in fleet `versions.yaml` and `spokes/*/values.yaml`, hub first, each pin merged into a quiet gateway (`tools/gateway-quiet.sh`) | axle yellow; fleet pins green per spoke, `hub/agents-values.yaml` red |
| GR12 | axle, fleet | Maintenance schema (PRD 4.3, R5): spoke chart values `maintenance` block with the PRD defaults, rendered into ConfigMap `axle-maintenance` in the spoke namespace (label `axle.dev/rollouts: maintenance`); hub chart value `controlApi.rollouts.defaultMaintenance` for the fleet default; a validator in `services/control-api/src/rollouts.js` (IANA timezone, `HH:MM` parse, midnight crossing, `endMarginMinutes` shorter than each window) and a fleet CI step that runs it over `spokes/*/values.yaml` and `hub/agents-values.yaml` | Fixtures: a bad timezone fails CI; the PRD example passes; the ConfigMap renders on tenant-a with the fleet default when the spoke sets nothing | axle yellow; fleet CI yellow; fleet `hub/values.yaml` default red |
| GR13 | axle | Rollout loop, report mode (PRD 4.1, 4.2, 4.4, R2, R9): `services/control-api/src/rollouts.js`, `ROLLOUTS_MODE` `off | report | act` (default `off`), 60 s tick; lists spoke Applications and `hub-agents`; for `OutOfSync` ones reads the Argo managed-resources diff and classifies restarting by `spec.template` of the gateway Deployment; reads the `axle-maintenance` ConfigMap and GR11's idle view (read-only directive or the sidecar control proxy, whichever answers within 10 s, documented); in `report` writes `rollout.queued` and `rollout.would_release` with the reason (`window`, `busy`, `cron`, `unhealthy-release`) and never syncs; `act` is wired but refused until GR15's token exists; records the classified revisions on the row | Unit tests on the classifier with two captured Argo diffs (a pack pin, a NetworkPolicy change); on three spokes for one week the would-release times match the human's pick (GR02 table); zero syncs issued | yellow |
| GR14 | axle | Read side (PRD 4.9, R8): `GET /api/rollouts`, `GET /api/rollouts/<slug>` (state, waiting commits filtered to the spoke's paths and shared paths, queued since, next window); `operator-contract.json` `rollouts_list`, `rollouts_get`; digest lines (waiting over a day, every override, version skew across spokes); hub-admin skill `fleet-health` reads the endpoint | A hub-admin token lists rollouts through `mcp-axle`; the digest shows a seeded waiting spoke; `fleet-health` prints the line | yellow (contract file yellow) |
| GR15 | axle, fleet | Argo gate rendered off (PRD 4.1, R1, R3): bootstrap chart renders, per tenant entry `rollouts.gated` (fleet default `rollouts.gatedDefault: false`), a deny `syncWindows` entry on the AppProject with `schedule "* * * * *"`, `duration 2m`, `manualSync: true`, `applications: [spoke-<slug>]`; the `axle-hub` project gets the same with `applications: [hub-agents]` behind `hubAgents.rolloutsGated`; an Argo local account `control-api` with policy `get` and `sync` on `spoke-*` and `hub-agents` only, its token in a Secret the Control API deployment mounts (`ROLLOUTS_ARGO_TOKEN`); chart tests render both states | With everything false the rendered manifests are byte-identical to today except the account and policy; with one tenant true the AppProject carries exactly one window naming that Application; `argocd account can-i sync applications spoke-tenant-a` yes, `spoke-tenant-a-planka` no | axle yellow; fleet `bootstrap/**` red (one PR: account, token wiring, all `gated: false`) |

Gate to leave P1: GR10 pinned on every gateway; GR13 in `report` for seven days with the GR02 comparison table written.

### P2 Canary

| Card | Repo | What | Acceptance | Merge |
|---|---|---|---|---|
| GR20 | fleet | Canary (PRD section 6 P2): one PR sets `rollouts.gated: true` for tenant-a in `bootstrap/values/` and `ROLLOUTS_MODE: act` in `hub/values.yaml`; Carlos watches for seven days; a deliberate restarting change (a harmless values edit) is merged inside and outside the window to see both paths | Seven days: zero `rollout.snag` rows on tenant-a, no rollout waiting past `maxWaitHours`, every release audited with its revisions; the EPIC card carries the log | red (Casey) |
| GR21 | axle | Override (PRD 4.6, R6, D4, D5): `POST /api/rollouts/release` `{slugs | "all", reason}` scope `rollouts:release`, hub admin only, `humanConfirmation` for the assistant path as other governance actions; audit `rollout.released_override` per spoke; `operator-contract.json` `rollouts_release` behind confirmation; D5 message to the spoke admins' channel sent through the spoke's `main` persona (a `run-turn` directive with the plain-words text) | A hub-admin token releases one spoke and `all`; a hub-agent token is refused; the audit row carries the reason; the spoke message lands on tenant-a | yellow |
| GR22 | axle | `restart` directive obeys the rules (PRD 4.7, R7): the sidecar handler reads the `axle-maintenance` ConfigMap (mounted) and GR11's idle view; outside the window or busy it answers `queued` and the Control API records `rollout.queued` with `source: directive`, unless the directive carries a `rollouts:release` grant and a reason | Tests for inside-window idle (restarts), inside-window busy (waits as today), outside-window (queued), override (restarts) | yellow |

### P3 Fleet

| Card | Repo | What | Acceptance | Merge |
|---|---|---|---|---|
| GR30 | fleet | Customer windows and gates (PRD section 6 P3, D3): `maintenance` blocks for brightwire, tenant-b, tenant-c, tenant-d, tenant-f, tenant-e with the D3 default in each tenant's timezone (Carlos confirms timezones on the EPIC card), then `rollouts.gated: true` per tenant in roster order one PR each, then `hub-agents` | After each flip, one restarting change lands inside the window and none outside over the next seven days (GR14 digest) | spoke values green per spoke; `bootstrap/**` and `hub/**` red (Casey, grouped into one PR per step) |
| GR31 | axle | Pulse views (PRD 4.9): hub Pulse Fleet page column and spoke Pulse Admin panel from `GET /api/rollouts`, read-only, with the window shown | A hub admin sees every spoke's state; a spoke admin sees only their own, plus the window | yellow |
| GR32 | axle | `maintenance-window` request kind (D8): `REQUEST_KINDS` gains it; a spoke admin files it from spoke Pulse; a hub admin approves; approval opens a fleet PR that edits the spoke's `maintenance` block (same path as budget changes) | A filed request shows in `requests_list`; approval produces the PR | yellow |

### P4 Governance

| Card | Repo | What | Acceptance | Merge |
|---|---|---|---|---|
| GR40 | axle | Policy rows (PRD section 7): `gateway.rollout`, `gateway.rollout.override`, `gateway.maintenance.window` in `policies/governance.yaml` with `enforcement` and `rationale`; needs governance plan GP10 merged | Governance CI green; `governance-check` prints the three rows; the override refusal for a hub agent comes from the policy | red (Casey) |

## 4. Dependencies and order

```
GR01 -> GR02 (7 days)
GR11 -> GR10 (hub first, then spokes in roster order; each pin into a quiet gateway)
GR12 -> GR13 (report, 7 days) -> GR02 comparison table
GR13 -> GR14
GR15 (rendered off) ---------------------------------┐
P1 gate (GR10 everywhere, GR13 7 clean days) --------┴-> GR20 (tenant-a, 7 days) -> GR30 (customer spokes, then hub-agents)
GR21, GR22 in parallel with GR20
GR14 -> GR31; GR21 -> GR32
Governance GP10 merged -> GR40
```

External: the governance plan's GP10 (template `policies/governance.yaml`) before GR40. Nothing else outside this plan.

## 5. Red merges for Casey

| Step | PR | Why red |
|---|---|---|
| GR10 hub pin | fleet `hub/agents-values.yaml` chart pin | `hub/**` |
| GR12 + GR15 | one fleet PR: `hub/values.yaml` default maintenance, `bootstrap/values/` Argo account and `gated: false` everywhere | `hub/**`, `bootstrap/**` |
| GR20 | fleet: tenant-a `gated: true`, `ROLLOUTS_MODE: act` | `bootstrap/**`, `hub/**` |
| GR30 | fleet: per-tenant `gated: true` (grouped), `hub-agents` last | `bootstrap/**` |
| GR40 | axle `policies/governance.yaml` | `policies/**` |

Each PR body is one screen with the `gh pr merge --repo <repo> <n> --squash --delete-branch --auto` line.

## 6. What the hub agent does not do

- No release outside a window by any automatic path (PRD R10). `maxWaitHours` alerts; a human overrides.
- No pin merged into a busy gateway during P1 (GR10 is itself a restart on every spoke; `tools/gateway-quiet.sh` stays the rule until GR10 is live there).
- No change to the merge classes or the reviewer flow.
- No Pulse work before P3.

## 7. Cost estimate

| Card | Estimate USD | Cap USD | Hours |
|---|---|---|---|
| GR01 | 5 | 8 | 1 |
| GR02 | 3 | 5 | 1 |
| GR10 | 10 | 15 | 2 |
| GR11 | 10 | 15 | 2 |
| GR12 | 10 | 15 | 2 |
| GR13 | 35 | 50 | 6 |
| GR14 | 10 | 15 | 2 |
| GR15 | 15 | 25 | 3 |
| GR20 | 3 | 5 | 1 |
| GR21 | 10 | 15 | 2 |
| GR22 | 5 | 8 | 1 |
| GR30 | 3 | 5 | 1 |
| GR31 | 15 | 25 | 3 |
| GR32 | 5 | 8 | 1 |
| GR40 | 3 | 5 | 1 |
| Total | 142 | 219 | 29 |

Run cost: none new. The loop, the ConfigMaps, the audit rows and the digest lines ride existing resources.

## 8. Risks

| Risk | Mitigation |
|---|---|
| The gateway image has no shell or HTTP client for the preStop | GR10 checks first; fallback is a node one-liner, which the image has |
| Raising the grace period to 600 changes drain behaviour | It only lengthens the window Kubernetes allows; OpenClaw's own stop policy is unchanged; the helper budget scales with it |
| The sidecar's session list has no usable timestamp | GR11 falls back to a 30 s rolling sample and says so in the payload's `source` |
| The Argo managed-resources diff is normalised differently from a plain template diff | GR13 tests against two captured diffs; `report` mode runs a week before anything syncs |
| GR15's bootstrap PR touches every tenant project | Rendered off, byte-identical manifests except the account; chart test asserts it |
| The canary week is quiet and proves little | GR20 includes deliberate restarting changes inside and outside the window |
| Red PRs stall on Casey | Five, grouped, each one screen with the merge line |

## 9. Hand-off

Owner `main` (Carlos) runs the board: briefs Elena's coders per card, routes reviews to Gabriela, moves cards, writes the GR02 note, and reports to Casey on the EPIC card. The hub-admin assistant answers architecture questions on the EPIC card and keeps the quiet-gateway check on fleet pins until GR10 is live. Casey's involvement is the five red merges and the tenant timezones for GR30.

## 10. Changelog

- 2026-10-07 — v0.1. Five phases from PRD v0.3, cards GR01-GR40, cost, red-merge list, hand-off.
