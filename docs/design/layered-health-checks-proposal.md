# Proposal: layered health checks for spoke agents, hub services, and infrastructure

| Field | Value |
|---|---|
| Status | **Proposal.** Research only. Not an accepted design, not a runbook, and not a schedule change. |
| Issue | Refs #170 |
| Date | 2026-12-29 |
| Scope | Inventory of current probes, cadence comparison, freshness and recovery rules, a validation plan, a recommended design, trade-offs, and a phased pilot. |
| Out of scope | Code, chart, schedule, access, and deployment changes. This page does not turn any check on. |

A gateway can accept chat events and pass a database or process probe while users wait for replies. `/healthz` staying green through that class of failure is already recorded: the agent heartbeat runbook describes a hub gateway that kept answering health checks while every state-database read failed and agent turns returned `UNAVAILABLE` until the process restarted (`docs/runbooks/hub/agent-heartbeat.md`). The same shape appears when the hub agent itself is down: a checker that lives inside the hub runtime cannot report its own absence.

This proposal keeps the checks that already exist, names the gaps against the three responsibilities in the issue, and recommends a layered design. Unknown status is never treated as healthy.

## 1. Inventory of existing probes, schedules, and alerts

Sources are the files named in each row. Cadences are chart or code defaults. A fleet values file can retune a number; this checkout does not contain those overrides.

### 1.1 Process and dependency probes

| Check | What it proves | Cadence | Owner | File |
|---|---|---|---|---|
| Gateway startup, liveness, readiness | The gateway HTTP paths answer. Defaults: startup `/startupz` every 5s (failure threshold 60), liveness `/healthz` every 20s, readiness `/startupz` every 10s. | kubelet | Chart / kubelet | `charts/axle-spoke/values.yaml` (`gateway.probes`), `charts/axle-spoke/templates/deployment-gateway.yaml` |
| Sidecar startup, liveness, readiness | Sidecar process up (`/healthz`). Ready after the boot baseline is hashed (`/readyz`). Readiness also reports whether the directive poll last succeeded, and does **not** take the gateway Service down when the hub or the API server is unreachable. | startup 5s, liveness 30s, readiness 15s | Chart / kubelet | `charts/axle-spoke/templates/deployment-gateway.yaml`, `services/sidecar/src/main.js` |
| Control API startup, liveness, readiness | Process up (`/healthz`). Ready when the readiness function succeeds (`/readyz`). | startup 5s (threshold 36), liveness 20s, readiness 15s | Chart / kubelet | `charts/axle-hub/templates/control-api/deployment.yaml`, `services/control-api/src/app.js` |
| Governed gateway | `/readyz` and `/healthz` | readiness 10s, liveness 20s | Chart / kubelet | `charts/axle-hub/templates/governed-gateway/deployment.yaml` |
| MCP servers and Axle MCP edge | `/healthz` | readiness 10s, liveness 20s | Chart / kubelet | `charts/axle-hub/templates/mcp/servers.yaml`, `charts/axle-hub/templates/mcp-axle/edge.yaml` |
| Mail inbound, render | `/healthz` or `/readyz` | readiness 10s, liveness 20s | Chart / kubelet | `charts/axle-hub/templates/mail/inbound.yaml`, `charts/axle-hub/templates/render/render.yaml` |
| Hub and spoke egress proxies | TCP on the proxy port | readiness 10s, liveness 20s | Chart / kubelet | `charts/axle-hub/templates/runners/egress-proxy.yaml`, `charts/axle-spoke/templates/egress-proxy.yaml` |
| Pulse | `/api/healthz` and `/api/readyz` | startup 5s, readiness 15s, liveness 30s | Chart / kubelet | `charts/axle-spoke/templates/pulse.yaml`, `charts/axle-spoke/values.yaml` (`pulse.probes`) |
| Optional spoke sidecars (browser, rag-mcp, memory) | Loopback TCP. These servers bind loopback, so a kubelet HTTP probe from the node cannot reach them. | startup 2s, liveness 30s | Chart / kubelet | `charts/axle-spoke/templates/deployment-gateway.yaml` |
| Module workloads | Each module chart's own HTTP probe (`/health`, `/api/health`, `/healthz`, or a ping path). | module chart | Module chart / kubelet | `modules/*/chart/templates/deployment.yaml` and the matching `service.yaml` edge health check |

These probes restart or withhold a pod. They do not open an incident, and a passing probe is not evidence that an agent turn completed.

### 1.2 Agent, telemetry, and diagnostic checks

| Check | What it proves | Cadence | Owner | File |
|---|---|---|---|---|
| Sidecar telemetry | Gateway health from `/healthz` and `/readyz` (`ok`, `degraded`, `down`), pack and layer hashes, drift, pause, backup status, directive poll, model-auth lane. Posted to the Control API. Startup posts immediately, then polls every 5s for up to 300s until health is `ok` and the observed runtime version is known, then settles on the hash interval. | 300s (`AXLE_HASH_CHECK_INTERVAL`, default 300) | Sidecar | `services/sidecar/src/gateway.js` (`health`), `services/sidecar/src/telemetry-loop.js`, `services/sidecar/src/config.js`, `services/sidecar/src/main.js`, `services/control-api/src/telemetry.js` |
| Telemetry health values | Control API accepts `ok`, `degraded`, `down`, or `unknown`. A missing field becomes `unknown`. | on each post | Control API | `services/control-api/src/telemetry.js` |
| Fleet status read model | Latest telemetry age, health, drift, Argo sync and health, and model-proxy readiness on the hub row. A source that cannot be read is named under `unavailable` and its fields are null. Cached 30s. | on read | Control API | `services/control-api/src/fleetstatus.js` |
| Pulse fleet-health dashboard | Displays the fleet-status snapshot, including telemetry age. The dashboard copy is hourly. Display is not an alert. | hourly dataset copy | Pulse content | `docs/templates/hub-content/dashboards/shared/ops/fleet-health.json` |
| Agent liveness | Sidecar `GET /agent-liveness` runs one gateway RPC `sessions.list` for the configured agent (default `main`). Success, including an empty catalog, means the state database admitted a read. It does not start a turn and does not spend at the model. HTTP 200 only when that read succeeded. | on demand from the heartbeat | Sidecar | `services/sidecar/src/agent-liveness.js`, `services/sidecar/src/main.js` |
| Agent heartbeat probe | Control API calls each roster tenant's sidecar `/agent-liveness`. Decommissioned tenants are skipped. `controlApi.agentHeartbeat.tenants.<slug>.enabled: false` opts a tenant out. A 404 from an older sidecar is skipped, not alarmed. | 180s (clamp 60..300) | Control API | `services/control-api/src/agent-heartbeat.js`, `services/control-api/src/server.js`, `charts/axle-hub/values.yaml` (`controlApi.agentHeartbeat`) |
| Agent heartbeat dead-man | A second timer reads `agent_heartbeat.last_probe_at` only. No probe row newer than `staleAfterSeconds` (default 480) raises `probe-stale`. Startup grace: if no probe has landed yet and the process has been up for less than `staleAfterSeconds`, the watch returns `grace`. | 60s (clamp 15..300) | Control API | `services/control-api/src/agent-heartbeat.js` (`watch`), `services/control-api/src/config.js` |
| Gateway restart alerts | Watches the `gateway` container restart count and last termination. First successful pod list in a namespace is a baseline and does not post. A later new fingerprint posts once. Sidecar, browser, and init containers are ignored. Empty `alertsChannel` turns the watcher off. | 60s (clamp 30..3600) | Control API | `services/control-api/src/gateway-alerts.js`, `docs/runbooks/hub/gateway-oom.md` |
| `run-diagnostic` | On demand, inside the tenant gateway: gateway health, hashes, `agents.list`, channel connected flags, cron `consecutiveErrors`, backup, pause. Optional `web-scrape` check. | on demand | Sidecar, requested by a hub persona or hub-admin session | `services/sidecar/src/handlers.js` (`diagnostic`), `services/sidecar/src/gateway.js` (`surface`, `summarizeSurface`) |
| Diagnostics lane | Read-only pods, capped redacted logs, events, Argo CD Application sync and health. Namespace allowlist. No node list and no volume inventory beyond what events already show. | on demand | Control API | `services/control-api/src/diagnostics.js`, `services/control-api/src/app.js` |
| Model proxy health | `GET /health/readiness` and `GET /health/liveliness` only. The proxy `/health` path is refused because it calls every provider. Unreachable is reported as not ready, not thrown. A missing management route is "not configured". | on read; allowlist sync and budget sync on their own timers | Control API | `services/control-api/src/llmproxy.js`, `services/control-api/src/server.js` |
| Hub chat edge | `mattermost_status`: configured and credential present. | on demand | Control API / Axle MCP | `services/control-api/src/hub-mattermost.js` |
| `verify-turns` | One bounded agent turn. Proves a seat can run and call an expected tool. Spends a model call. Not a continuous probe. | on demand | Hub agent | `docs/skills/hub-agent/spoke-verification/SKILL.md` |
| Conformance | Cluster Argo health, hub API checks including model-proxy readiness, tenant and backup checks. Run by an operator, not a hub timer. | manual / release | Conformance suite | `tools/conformance/conformance/checks/cluster.py`, `tools/conformance/conformance/checks/hub.py` |

### 1.3 Schedules that notice silence, without being health checks

| Schedule | What it notices | Cadence | File |
|---|---|---|---|
| Directive sweep | Directive and related housekeeping, including mention-responder sweep and missed-event sweep. | 30s (`DIRECTIVE_SWEEP_SECONDS`) | `services/control-api/src/server.js`, `services/control-api/src/config.js` |
| Project sweep | Board stalls. Default 3600s. | hourly | `services/control-api/src/sweep.js` |
| Fast path | No-model card events. Default 300s. | 5 min | `services/control-api/src/fastpath.js` |
| Assistant scheduler | Cron routines. Default off, shadow. A slot not claimed within `missAfterSeconds` (default 1800) is `routine.missed`. No retry inside a slot. A slot missed while the Control API was down for more than five minutes is not fired late. | per routine cron | `services/control-api/src/assistant-scheduler.js`, `docs/runbooks/hub-admin-routines.md` |
| Mention responder health | A responder heartbeat is fresh for 90s (`HEALTH_TTL_MS`). Stale or `down` skips that responder. | on claim | `services/control-api/src/mention-responders.js` |
| Event missed | A queued assistant event still unclaimed after `missAfterSeconds` (default 1800) gets one control-bot notice. | with the directive sweep | `services/control-api/src/event-missed.js` |
| Issue watch | Opt-out poller, default 600s. | 600s | `services/control-api/src/issue-watch.js` |
| Runner heartbeat | Runner posts `{ heartbeat: true }` every 60s. Lease reclaim at 300s is inert unless the software-factory ready queue is on (chart default off). | 60s / 300s | `services/runner/src/heartbeat.mjs`, `services/control-api/src/runners.js` |
| Sidecar backup | Default schedule `0 */6 * * *`. Freshness is a telemetry field and audit events, not a dedicated alert. | 6 hours | `services/sidecar/src/config.js`, `docs/runbooks/backup-dr.md` |
| Software-factory signals | Hub-only ingest of release state, gateway restarts, and rollout snags. Dedupe window 5 minutes. Chart default `softwareFactory.signals: false`. | with the directive sweep when enabled | `services/control-api/src/sf-signals.js`, `charts/axle-hub/values.yaml` |
| Budget alerts | `budget.alert` and `budget.exceeded`, once per team per budget period. | budget sync timer | `services/control-api/src/llmbudget.js` |

There is no PrometheusRule, ServiceMonitor, or Alertmanager object in this repository. Alerting that exists is Control API posts to hub chat, plus audit events.

### 1.4 Existing exclusions to preserve

| Exclusion | Where |
|---|---|
| Decommissioned tenants are not probed and not watched for gateway restarts. | `services/control-api/src/agent-heartbeat.js`, `docs/runbooks/hub/gateway-oom.md` |
| Per-tenant heartbeat opt-out and optional agent-id override. | `charts/axle-hub/values.yaml` (`controlApi.agentHeartbeat.tenants`) |
| Heartbeat off entirely with `enabled: false`. | same |
| Older sidecar without `/agent-liveness` (HTTP 404) is skipped, not alarmed. | `services/control-api/src/agent-heartbeat.js` |
| Gateway restart watcher ignores sidecar, browser, rag-mcp, and init containers. | `docs/runbooks/hub/gateway-oom.md` |
| A gateway in a namespace with no tenant row is not watched. | same |
| Model-proxy `/health` is never called by the Control API health read. | `services/control-api/src/llmproxy.js` |
| Sidecar `/readyz` does not fail the pod because the hub is unreachable. Channel health stays on `/status` and telemetry. | `services/sidecar/src/main.js` |
| Spoke diagnostic skill: a retired or unknown slug is not probed; a gateway at 0 replicas with a migration record is a move; a rollout drain is reported as rolling and is not probed; during business hours the on-demand probe runs only for a reported problem. | `docs/skills/hub-admin/spoke-diagnostics/SKILL.md` |
| Hub diagnostic skill: unhealthy Applications outside the hub scope are an extra report row, not a hub failure. A 503 from the model proxy is "not configured". | `docs/skills/hub-admin/hub-diagnostics/SKILL.md` |
| `layers.expectedMismatch` is a security stop. The diagnostic skills report it and do not restart. | same skills |
| User cancellation and explicit human or policy gates are excluded from the draft agent-turn SLO. A tenant marked hibernated or paused is excluded from the draft availability denominator. | `docs/plan/simple-slos-agent-on-call-plan.md` (draft plan, not enforced) |
| Log-sink exclusions and reduced control-plane logging are cost controls. They are not health signals. | `docs/runbooks/logging-default-exclusions.md` |

Paused tenants are **not** skipped by the heartbeat today. The heartbeat skips only `decommissioned` and an explicit tenant opt-out. A later design should keep that distinction visible: paused is an operator state, and the report should say `excluded` rather than `healthy`.

### 1.5 Unknown versus healthy

| Observation | Current treatment | Gap |
|---|---|---|
| Telemetry `health: unknown` | Stored as unknown. | No alert fires because the sample is unknown. Fleet status shows the value; it does not page. |
| No telemetry row | Fleet status `telemetry` is null. | Null is not labeled unknown on an alert path, because telemetry has no alert path. |
| Heartbeat HTTP 404 | Skipped. Dead-man still sees `last_probe_at` updates, so a missing endpoint looks fresh. | Skip is silent. The tenant is unmonitored, which is unknown, and the watch treats the skip as a successful probe timestamp. |
| Diagnostic `surface` empty or `surface.error` | Skills say "not reported". | On-demand only. |
| Model proxy 503 | "Not configured". | Correct for an absent route. An unreachable proxy is a separate not-ready result. |
| Assistant responder heartbeat older than 90s | Treated as not fresh; status falls through to offline unless a claim is open. | This is assistant availability, not spoke or hub health. |
| Control API down | Kube probes restart the pod. Heartbeat, restart alerts, and telemetry ingest stop with it. | Nothing outside the Control API notices that those loops stopped, except a human or an on-demand skill. |

### 1.6 Failure map

Each row is a failure the issue asks about, the check that can see it today, the owner, the minimum permission, the reporting path, and the escalation destination. "None scheduled" means the read exists and nothing runs it on a timer.

| Failure | Check today | Owner | Minimum permission | Reporting path | Escalation |
|---|---|---|---|---|---|
| Gateway process dead | Kube liveness; telemetry `health: down` on the next 300s post; heartbeat `unreachable` | Kubelet; sidecar; Control API | Pod probe is local. Heartbeat needs Control API egress to the sidecar port. | Telemetry row. Heartbeat post and `agent.unavailable` after the failure threshold. | Ops channel and the configured mention rule. Human path: `docs/runbooks/incident-severity.md` |
| Gateway `/healthz` up, state reads sealed | Heartbeat `sessions.list` | Control API | Same sidecar egress | One ops-channel root, one work event, reminders | Same. Runbook: restart the gateway. `/healthz` 200 does not clear the alarm. |
| Chat accepted, reply never delivered | None scheduled. `verify-turns` can prove one turn when someone asks. Channel `connected` is visible only inside `run-diagnostic`. | None for the stall itself | `verify-turns` is a hub-agent call and spends a model turn | None | None automatic |
| Spoke subagent missing, cron failing, job overdue | `run-diagnostic` surface: agents, cron consecutive errors. No comparison to an expected roster. No overdue-job clock. | On-demand diagnostic | `directives:diagnostic` or hub-admin `run-diagnostic` | Directive result | Skill report to the hub admin |
| Spoke report missing or stale | Telemetry age is computed on read. Heartbeat fails if the sidecar does not answer. | Fleet status read; heartbeat | `telemetry:read`; heartbeat is internal | Dashboard age. Heartbeat alarm if the probe fails. | Heartbeat only |
| Hub agent down | Heartbeat includes the hub tenant when it is on the roster. Hub diagnostic skill is on demand and needs a live Control API and MCP edge. | Control API; hub admin assistant when asked | Diagnostics read; heartbeat egress to the hub namespace | Heartbeat | Ops channel. If the Control API is also down, this path is silent. |
| Model access broken | Proxy readiness and liveliness on read. Budget webhook posts. No scheduled completion probe (by design: a provider probe costs money). | Control API on read | `llmproxy:read` | Fleet status `probe_ok`. Budget posts. | Model-ops read; budget channel |
| Queue age / mention not claimed | Event-missed notice after 1800s. Routine miss after 1800s. No chat-turn queue age. | Control API | Internal | Ops channel notice | Assistant ladder |
| Control plane, nodes, storage, GitOps | Argo sync and health on demand. Pod events can show `FailedScheduling`, `FailedAttachVolume`, `Multi-Attach`. No node condition read. Database backup freshness is a human read of the cloud console (`docs/runbooks/backup-dr.md`). | Diagnostics lane; human for database restore points | `diagnostics:read` | Skill report | Human hub admin for IAM, nodes, and restores |
| Hub runtime down, including the Control API | Kube probes. External on-demand skills fail when MCP cannot be reached. | Kubelet | Cluster | Pod restart | Human, once someone notices |
| External checker stopped | None. The hub diagnostic skill records that it cannot see the assistant VM poller. | None | None | "Not checked from here" | Human asked to run a local drift script |

## 2. Cadence, load, and cost

The issue asks to compare a five-minute cadence with alternatives, to prefer inexpensive deterministic probes, and to involve an assistant only on exceptions. It also asks to compare passive delivery evidence with a safe synthetic round trip for quiet periods.

### 2.1 Cadence comparison

Detection latency below is worst case after the failure starts, before any assistant turn. "Load" counts cluster calls, not model tokens.

| Cadence | Detection latency | Load | Cost | Fit |
|---|---|---|---|---|
| 60s | About 1–2 minutes with a two-failure threshold | Heartbeat already allows 60s. One `sessions.list` per tenant per minute. Gateway restart scan is already 60s. | Low CPU. Chat stays quiet until the threshold. | Useful for the existing agent heartbeat. Tight for a full diagnostic surface on every spoke. |
| 180s (current heartbeat) | About 6 minutes at the default threshold of 2. The runbook notes a fleet override of threshold 5, which is about 15 minutes. | One state read per tenant per interval, plus a 60s ledger watch. | No model spend. | Keep for agent liveness. Do not slow this to 5 minutes: the sealed-state failure is the one `/healthz` misses. |
| 300s (current telemetry, and the issue's five-minute figure) | About 5–10 minutes for a missed report, plus startup grace. | One telemetry post per spoke per 5 minutes, already paid. A hub summary on the same clock adds one read of data the Control API already stores. | Cheapest new layer: reuse stored telemetry, heartbeat rows, Argo reads, and proxy readiness. | Right clock for spoke summaries, stale-report detection, hub service summary, and the external checker. |
| 600s | 10–20 minutes | Half the 300s load | Lower | Too slow for a SEV-1 hub outage, whose acknowledge target is 15 minutes (`docs/runbooks/incident-severity.md`). |
| On demand only (today's diagnostic skills) | Unbounded. Detection waits for a person or an assistant to ask. | Zero until asked | Assistant time when asked | Keep for diagnosis. Do not use as the detector. |

A five-minute summary is the right new cadence. It matches telemetry, the fast path, and the draft SLO evaluator's five-minute tick (`docs/plan/simple-slos-agent-on-call-plan.md`). It does not replace the 180s agent heartbeat.

### 2.2 Deterministic probes, assistant on exception

The heartbeat already follows this split: the Control API probes, posts, and queues one `agent.unavailable` event. The assistant is woken once. Reminders do not queue a second wake. Recovery does not wake the assistant unless `wakeOnRecovery` is true.

The same split should apply to every new layer:

- Deterministic code writes a timestamped result: `healthy`, `unhealthy`, `unknown`, or `excluded`, with coverage and the time of the last successful check.
- An assistant runs only when a result becomes `unhealthy` or stays `unknown` past its freshness limit.
- A healthy tick wakes nobody and posts nothing.

`verify-turns` and a model completion stay diagnostic tools. They are the wrong steady-state probe: each one spends a model call, and a quiet success does not prove the next user message will be answered.

### 2.3 Passive delivery evidence versus a synthetic round trip

| Approach | What it catches | Quiet period | Cost and safety |
|---|---|---|---|
| Passive: last accepted inbound event, last terminal turn, last successful delivery, per channel account | A stall while users are writing. The failure in the issue: events accepted, replies not delivered. | No inbound events means there is no delivery evidence. Status must be `unknown` or `idle`, never `healthy`. | No extra user-visible message. Store counts, timestamps, channel class, and outcome class only. No message text. The draft SLO plan already names this instrumentation gap. |
| Synthetic: a hub-owned `verify-turns` with `deliver: false` | A seat that cannot run a turn even when nobody is chatting. | Works when the channel is quiet. | One model turn per spoke per run. Safe for a drill or a daily canary. Too expensive and too slow for a five-minute loop. |
| Synthetic: channel `connected` plus `sessions.list` | Gateway can read state and the channel account reports connected. | Works when quiet. | Already available inside `run-diagnostic`. Cheap. Does **not** prove a reply was delivered. |
| Synthetic: post a marker into a user channel and wait for a reply | End-to-end delivery. | Works when quiet. | User-visible, easy to confuse with a real request, and unsafe as a five-minute probe. Not recommended. |

Recommendation: passive delivery evidence is the primary signal whenever the channel has recent inbound events. During a quiet window longer than the freshness limit, run the cheap synthetic pair (`sessions.list` and channel connected) and mark delivery `unknown` until the next real inbound event completes. Use `verify-turns` only in the validation drill and, later, as an infrequent canary if the cheap pair stays green while users still report silence.

## 3. Freshness, retries, deduplication, and recovery

These rules are the proposed contract. They are not implemented by this page.

### 3.1 Status values

Every check returns one of:

| Status | Meaning |
|---|---|
| `healthy` | The check ran, the success criterion held, and the sample is fresh. |
| `unhealthy` | The check ran and the success criterion failed, or a required sample is stale. |
| `unknown` | The check did not run, the endpoint is absent, a dependency read failed, or a quiet channel has no delivery evidence. |
| `excluded` | An existing exclusion applies (decommissioned, explicit opt-out, paused or hibernated, migration move, rollout drain). |

`unknown` pages only after it persists past the freshness limit. A single unknown sample does not page. `excluded` never pages.

### 3.2 Freshness and startup grace

| Signal | Fresh while | Stale becomes | Startup grace |
|---|---|---|---|
| Agent heartbeat sample | Next probe within `staleAfterSeconds` (default 480s, and never less than one interval plus 60s) | `unhealthy`, code `probe-stale` | Already implemented: no row and process age below `staleAfterSeconds` is `grace`. |
| Spoke summary | Age at most 10 minutes (two 5-minute intervals) | `unhealthy`, reason `report-stale` | 10 minutes after the spoke gateway becomes Ready, or after hub start, whichever is later. Matches the telemetry startup window of 300s plus one missed interval. |
| Telemetry sample | Age at most 10 minutes | `unhealthy` for availability. The draft SLO plan uses the same 10-minute rule. | Same 10 minutes. A first sample of `down` during boot is already expected (`services/sidecar/src/telemetry-loop.js`). |
| Hub service summary | Age at most 10 minutes | External checker marks the hub `unhealthy` | 10 minutes after Control API Ready. |
| External checker heartbeat | Age at most 10 minutes | Independent dead-man marks the checker `unhealthy` | 10 minutes after the checker process starts. |
| Passive delivery | An inbound event older than the reply budget with no terminal delivery | `unhealthy`, reason `reply-stalled` | Do not judge events accepted during the startup grace. |
| Quiet channel | No inbound event inside the quiet window | Delivery stays `unknown`. Cheap synthetic checks still have to be `healthy`. | Quiet window starts after startup grace. |

Reply budget, proposed for the pilot and then measured: 10 minutes from inbound accept to terminal delivery for an ordinary chat turn. The budget is a detection threshold, not a user-facing promise.

### 3.3 Retries

- Probe timeout stays bounded. The heartbeat fetch already uses a 15s timeout; a timeout is a failed sample, code `timeout`.
- Open an incident after **two consecutive** failed samples, matching the heartbeat default `failureThreshold: 2`. One blip stays `failure` and does not post.
- A failed chat post is retried on the next tick. The incident stays open until the post succeeds. The heartbeat already retries a refused `agent.unavailable` enqueue until it is accepted, and that retry is still the one wake.
- Do not retry a security stop (`layers.expectedMismatch`) as a health recovery. Report it and leave restart authority where it is.

### 3.4 Deduplication

One outage produces one incident record, keyed by `(layer, subject, failure class)`.

- First threshold breach: one root notice, one work event, one audit event.
- While the incident stays open: update `lastSeen`. Post a reminder at most every 30 minutes (heartbeat `reminderSeconds` default 1800). A reminder does not queue a second work event.
- Child symptoms attach to the parent incident. A hub Control API outage is one incident. Stale reports from every spoke during that outage are evidence on that incident, not one page per spoke.
- Recovery: one recovery note on the same thread, after **two consecutive** healthy samples, and only when every required check for that incident is `healthy`. `unknown` does not recover an incident.
- The fingerprint survives a Control API restart. The gateway restart watcher today keeps its seen-set in process, so a restart baselines current fingerprints and can absorb a restart that happened while the Control API was down (`docs/runbooks/hub/gateway-oom.md`). New incident state belongs in the same durable store the heartbeat already uses (`agent_heartbeat`), not in memory.

### 3.5 One alert and one recovery when chat or the hub is unavailable

Chat is a delivery path, not the incident store.

1. The evaluator writes the incident to durable storage first: open, fingerprint, times, status. Audit append is part of that write.
2. It then tries the ops channel and the work queue. A failed post leaves `noticePending` set. The next tick retries the same root. It does not open a second incident.
3. If hub chat is down, the incident stays open in storage. The external checker, which does not depend on hub chat, sees the hub summary go stale or the Control API fail its probe, and sends its own notice on a path that does not use hub chat (the pilot names that path; it is not chosen here).
4. When chat returns, the pending root is posted once. If the incident already recovered while chat was down, the evaluator posts one root and one recovery, in that order, so the thread still shows both.
5. If the hub is down, spoke evaluators cannot publish. Each spoke keeps its last local summary. When the hub returns, the first hub tick reads those summaries. Missing summaries older than the freshness limit open **one** hub-level incident if the hub itself was the cause, or one incident per spoke if the hub is healthy and that spoke is silent.
6. Recovery is posted once, from the same durable row, with the same retry rule as the open notice.

The assistant wake follows the heartbeat rule: one `unavailable` event per incident, retried until accepted, and no wake on recovery unless a later change explicitly turns that on.

## 4. Validation plan

Each case states the expected signal, the detection time, and the recovery evidence. Times assume the defaults in section 3 and a pilot that has finished startup grace. None of these drills is requested by this research page. A later pilot runs them on a testbed hub only.

### 4.1 Stalled reply while probes pass

**Setup.** Leave the gateway Ready, `/healthz` and `/readyz` passing, telemetry `health: ok`, and `sessions.list` succeeding. Accept one inbound chat event and withhold delivery of the reply (a test double or a controlled fault on the delivery path).

**Expected signal.** Passive delivery marks that channel `unhealthy`, reason `reply-stalled`. Process probes and the agent heartbeat stay `healthy`. The incident text says probes passed and delivery did not.

**Detection time.** Reply budget (proposed 10 minutes) plus at most one 5-minute summary interval. Worst case about 15 minutes.

**Recovery evidence.** A later terminal delivery for that event, or a controlled successful turn, then two healthy summary samples. One recovery note. Heartbeat incident count stays zero.

### 4.2 Missing spoke

**Setup.** Stop one spoke gateway, or block its telemetry and heartbeat path, and leave the hub up. The spoke is not decommissioned and not opted out.

**Expected signal.** Heartbeat fails with `unreachable` or `timeout` and opens one incident after two failures. Independently, the hub summary marks that spoke `report-stale` once the last summary is older than 10 minutes. The spoke status is `unhealthy`, not omitted.

**Detection time.** Heartbeat: about two probe intervals (about 6 minutes at 180s). Stale summary: 10 minutes plus one hub interval.

**Recovery evidence.** Gateway Ready, a fresh spoke summary, two healthy heartbeat samples, one recovery note on the same incident. Other spokes stay quiet.

### 4.3 Hub outage

**Setup.** Make the hub agent gateway unable to serve, or stop the Control API process, while spokes keep running.

**Expected signal.** If only the hub gateway is down, the hub tenant heartbeat opens one incident, and the external checker sees hub responsiveness fail. If the Control API is down, in-hub evaluators stop. The external checker, which does not run inside that process, marks hub responsiveness `unhealthy` and marks spoke reports `unknown` rather than healthy. Spoke-level pages are suppressed under the hub incident.

**Detection time.** Hub gateway heartbeat: about 6 minutes. External checker: 10 minutes stale plus one checker interval, worst case about 15 minutes. That matches the SEV-1 acknowledge target.

**Recovery evidence.** Control API `/readyz` succeeds, hub heartbeat recovers, external checker heartbeat is fresh, one recovery. Spoke summaries received after recovery are evaluated normally. A spoke that is still silent opens its own incident only after the hub incident has recovered.

### 4.4 Infrastructure degradation

**Setup.** One of: an Argo Application in scope becomes `Degraded` or `OutOfSync`; a gateway volume shows `Multi-Attach`; a node condition makes a hub pod unschedulable; model-proxy readiness fails. Process probes on unaffected pods may still pass.

**Expected signal.** The external checker, reading diagnostics from outside the hub agent runtime, records the specific failed check as `unhealthy`. A read that the checker is not permitted to make is `unknown`, not `healthy`. The hub agent summary may show the same Argo or proxy row; the external checker is the path that still works when the hub agent is down.

**Detection time.** One checker interval after the condition is visible, plus the two-sample threshold: about 10 minutes at a 5-minute cadence.

**Recovery evidence.** The same read returns the healthy criterion (Application Synced and Healthy, volume event cleared, proxy ready) on two consecutive checker samples. One recovery note.

### 4.5 Stopped external checker

**Setup.** Stop the external checker process. Leave the hub and spokes healthy.

**Expected signal.** The checker's heartbeat goes stale. A dead-man that does **not** run inside the checker, and does **not** run only inside the Control API, marks the checker `unhealthy`, reason `checker-stale`. Hub and spoke summaries stay `healthy`. The page says the checker stopped. It does not say the fleet is healthy merely because no other alarm arrived.

**Detection time.** Checker freshness limit (10 minutes) plus the dead-man interval. Worst case about 15 minutes.

**Recovery evidence.** Checker heartbeats resume, two fresh samples, one recovery. The dead-man itself needs its own last-success timestamp, stored where both the checker and the hub can be down without erasing it. If that second watcher also stops, the pilot treats the absence of **both** heartbeats as `unknown` and escalates to the human hub admin. Two silent watchers are not a healthy fleet.

## 5. Recommended design

### 5.1 Layers

```text
Spoke reporter          Hub evaluator              External checker           Checker dead-man
(sidecar, 5 min)   ->   (Control API, 5 min)  ->   (outside hub runtime)  ->  (separate last-success)
        \                      |                           |
         \                     v                           v
          +-------- durable incident store <---------------+
                               |
                               v
                    one notice, one wake, one recovery
                    assistant runs only on that wake
```

**Layer A — spoke reporter.** Each spoke's sidecar, not a model turn, writes a timestamped summary: expected agents versus agents the gateway lists, cron jobs with consecutive errors, overdue local jobs, channel connected flags, last successful `sessions.list`, last telemetry post, and delivery counters (accepted, terminal, delivered) with no message text. Coverage is the list of checks that ran. A check that did not run is `unknown`. The spoke `main` agent may read the summary. It does not have to be awake for the summary to be written.

**Layer B — hub evaluator.** The Control API, on a 5-minute tick, marks a spoke `report-stale` when its summary is missing or older than 10 minutes, and checks hub services the spokes depend on: Control API readiness, model-proxy readiness and liveliness, hub chat configured, mention-queue age, directive age, and hub gateway heartbeat. It keeps the existing 180s agent heartbeat and the 60s restart watcher. It does not call model providers.

**Layer C — external checker.** A process outside the hub agent runtime and outside the Control API process checks hub responsiveness (Control API `/readyz`, MCP edge), Argo sync and health, pod and event evidence for scheduling and volumes, and storage signals the diagnostics lane can already read. Node conditions need a read the current diagnostics lane does not offer; until that read exists, node health is `unknown` and the pilot says so. The checker uses read-only credentials. It does not restart, sync, or scale.

**Layer D — checker dead-man.** The checker writes a last-success timestamp to a store the hub does not solely own. A separate watcher alerts when that timestamp is stale. The watcher is not the checker, and it is not only the Control API. This is the signal that the external checker stopped.

### 5.2 What stays

- Kube probes, unchanged.
- Agent heartbeat, including 404 skip, tenant opt-out, decommissioned skip, two-failure threshold, reminder, one wake, and recovery thread.
- Gateway restart alerts, including the container exclusions and the baseline rule. The pilot should persist fingerprints so a Control API restart does not absorb a restart; that is a later change, not this page.
- Model-proxy health that never calls provider `/health`.
- Diagnostic skills as the human and assistant procedure after an incident opens.
- Existing exclusions in section 1.4.

### 5.3 Trade-offs

| Choice | Benefit | Cost |
|---|---|---|
| 5-minute summaries, 180s heartbeat kept | Stale reports show up inside the SEV-1 window. Sealed-state detection stays on the faster probe. | Two clocks to explain. |
| Sidecar writes the spoke summary | Works when the spoke `main` agent is the thing that is stuck. | A sidecar change and a new stored report. |
| Passive delivery as the stall detector | Sees the failure in the issue. No user-visible synthetic message. | Needs new counters. Quiet channels stay `unknown` for delivery. |
| No periodic `verify-turns` | No steady model spend. | A quiet spoke is proven only by cheap probes until the next real message. |
| External checker outside the Control API | Hub agent down and Control API down are both visible. | A new runtime, read-only access, and a dead-man. |
| Parent incident for a hub outage | One page, not one page per spoke. | The evaluator must know the hub is the cause before it suppresses children. |
| `unknown` is not healthy | A skipped or unread check cannot look green. | More pages during rollout until coverage is real. The pilot starts in shadow so those pages are observed before they notify. |
| Persist incident state | Restart does not duplicate or swallow the alert. | A small store, same pattern as `agent_heartbeat`. |

Rejected alternatives:

- Assistant cron every five minutes that runs the diagnostic skills. It spends a model turn on every healthy tick, and it stops when the assistant is the failed component.
- Replacing the heartbeat with telemetry `health`. Telemetry health is `/healthz` and `/readyz`. That is the signal that stayed green during the sealed-state failure.
- A full metrics stack as the first step. The repository has no alert-rule objects today, and the draft SLO plan already prefers the Control API store. A metrics stack can come later if the pilot shows the store is not enough.
- Synthetic posts into user channels. They create false work and leak test traffic into real conversations.

### 5.4 Phased pilot

The pilot is a proposal. It does not start until a later accepted change says so. Each phase is shadow first: write results, send no new pages, compare with today's heartbeat and restart alerts.

| Phase | What runs | Exit |
|---|---|---|
| 0. Shadow summaries | Spoke reporter and hub evaluator write timestamped summaries. Status includes `unknown` and `excluded`. No new notices. | Seven days of samples. Every decommissioned and opted-out tenant stays `excluded`. A missing sidecar endpoint stays `unknown`. No summary marks a failed read as `healthy`. |
| 1. Stale spoke and hub services | Hub evaluator opens incidents for `report-stale`, hub service unreadiness, and queue age past the freshness limit. Heartbeat remains the agent-liveness alarm. | Drill 4.2 passes. One spoke outage, one incident, one recovery. A hub service read failure is `unknown` or `unhealthy`, never omitted. |
| 2. Delivery stall | Passive counters. Quiet channels report delivery `unknown`. Cheap synthetic pair covers quiet liveness. | Drill 4.1 passes while `/healthz` stays green. A quiet healthy spoke does not page. |
| 3. External checker | Checker outside the hub runtime. Hub outage drill. Infrastructure drill. Node reads that do not exist yet stay `unknown`. | Drills 4.3 and 4.4 pass. Checker notices do not depend on hub chat. |
| 4. Checker dead-man | Separate last-success watcher. | Drill 4.5 passes. Stopping the checker pages. Stopping the hub does not erase the checker's last success. |
| 5. Notify | Turn notices on for the pilot hub only. Assistant wake only on the incident event. | One week with no duplicate root for one fingerprint, and every recovery paired with its open incident. |

Rollback at any phase is to stop the new evaluator and leave the existing heartbeat and restart alerts as they are.

## 6. Open questions for a later design

These stay open. This proposal does not decide them.

- Where the external checker runs, and which read-only identity it uses. The current diagnostics lane has no node read.
- Which non-chat path carries a notice when hub chat is down.
- The measured reply budget after phase 2 shadow data.
- Whether paused and hibernated tenants should be `excluded` by the heartbeat. Today only decommissioned tenants and explicit opt-outs are skipped.
- Whether the 404 skip should become `unknown` with a coverage gap, rather than a silent skip that still refreshes `last_probe_at`.

## 7. Sources

- `docs/runbooks/hub/agent-heartbeat.md`
- `docs/runbooks/hub/gateway-oom.md`
- `docs/runbooks/incident-severity.md`
- `docs/runbooks/hub-admin-routines.md`
- `docs/runbooks/backup-dr.md`
- `docs/runbooks/logging-default-exclusions.md`
- `docs/skills/hub-admin/hub-diagnostics/SKILL.md`
- `docs/skills/hub-admin/spoke-diagnostics/SKILL.md`
- `docs/skills/hub-agent/spoke-verification/SKILL.md`
- `docs/plan/simple-slos-agent-on-call-plan.md`
- `docs/operations/fleet-operations-guide.md`
- `services/control-api/src/agent-heartbeat.js`
- `services/control-api/src/gateway-alerts.js`
- `services/control-api/src/telemetry.js`
- `services/control-api/src/fleetstatus.js`
- `services/control-api/src/diagnostics.js`
- `services/control-api/src/llmproxy.js`
- `services/control-api/src/server.js`
- `services/control-api/src/config.js`
- `services/sidecar/src/agent-liveness.js`
- `services/sidecar/src/telemetry-loop.js`
- `services/sidecar/src/handlers.js`
- `services/sidecar/src/gateway.js`
- `services/sidecar/src/main.js`
- `charts/axle-hub/values.yaml`
- `charts/axle-spoke/values.yaml`
- `charts/axle-spoke/templates/deployment-gateway.yaml`
- `charts/axle-hub/templates/control-api/deployment.yaml`
