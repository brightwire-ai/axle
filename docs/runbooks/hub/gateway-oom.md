# Runbook: gateway OOMKilled / restart alerts

The Control API watches the `gateway` container of every tenant gateway pod and posts one Mattermost
message when it sees a restart it has not already reported. The in-process fingerprint dedup means
the first successful scan after a Control API restart baselines current fingerprints. Implementation:
(`services/control-api/src/gateway-alerts.js`, tests `services/control-api/test/gateway-alerts.test.js`).
It is the first alerting lane of `docs/plan/simple-slos-agent-on-call-plan.md` (gateway availability:
"any crash-loop, OOM termination or two restarts in 15 minutes" burns the SLO).

The watcher **posts only**. It does not restart, scale, patch limits, page a human or open a card.

## Layers

| Layer | Lives in | Changed by |
|---|---|---|
| Watcher | `services/control-api/src/gateway-alerts.js`, started in `src/server.js` on a `setInterval` | axle PR; hub `images.controlApi` digest pin |
| Channel + cadence | `charts/axle-hub` `controlApi.chat.alertsChannel` / `.alertsIntervalSeconds` -> env `GATEWAY_ALERTS_CHANNEL`, `GATEWAY_ALERTS_INTERVAL_SECONDS` | fleet PR on `hub/values.yaml`; Argo syncs `hub` |
| Bot identity | the existing hub chat bot (`MATTERMOST_URL` / `MATTERMOST_TEAM` / `platform--control-api--MATTERMOST_BOT_TOKEN`) | nothing new; the bot must be a **member** of the alerts channel |
| Kubernetes read | the Control API's existing `-discovery` ClusterRole (`get/list/watch` on `pods`, cluster-wide) | nothing new; #856 added no RBAC |
| Audit | `gateway.restarted` on the tenant's audit stream (`audit_events` + the tenant audit bucket) | n/a |

Town-square (`controlApi.chat.channel`, default `town-square`) is unchanged: the alerts notifier is a
second `MattermostNotifier` with the same url/token/team and a different channel.

## Configuration

```yaml
controlApi:
  chat:
    channel: town-square      # unchanged: budgets, request state changes
    alertsChannel: hub-alerts # "" turns the watcher off
    alertsIntervalSeconds: 60 # values.schema.json: integer 30..3600
```

The watcher is constructed only when **both** `alertsChannel` is non-empty and the Kubernetes client
exists (`K8S_ENABLED` is not `false`), and it runs only when the alerts notifier is itself enabled
(url, token, team and channel all non-empty). `loadConfig` clamps `GATEWAY_ALERTS_INTERVAL_SECONDS`
to 30..3600 for anyone setting the env directly; the chart schema refuses out-of-range values at
render time.

Two log lines say whether it is on:

- `gateway restart alerts on {channel, intervalSeconds}` at startup, and
- `gatewayAlerts: true|false` in the `control api listening` line.

```sh
kubectl -n platform logs -l axle.dev/component=control-api --tail=200 | grep -E 'gateway restart alerts|control api listening'
```

## What one tick does

1. `tenants.list()` — decommissioned tenants are excluded (the loop skips them again) and a row
   without a slug is skipped.
2. Namespace per tenant: the row's `namespace` override when set (the hub agent gateway uses `hub`),
   otherwise `<namespacePrefix><slug>` (`spoke-` by default). A gateway in a namespace with no tenant
   row is never watched.
3. `GET /api/v1/namespaces/<ns>/pods`. A failure logs `gateway alert pod list failed` and the
   namespace is skipped **without being baselined**, so nothing is lost: the next tick retries.
4. Pods are filtered to label `axle.dev/component: gateway`, and within a pod to the container named
   `gateway`. `sidecar`, `browser`, `rag-mcp` and the init containers are deliberately ignored.
5. Each container state becomes a fingerprint `<ns>/<pod uid, else pod name>/gateway/<restartCount>/<finishedAt>`.
   A state is interesting when `restartCount >= 1` **or** the last termination reason is `OOMKilled`.
6. Interesting, unseen fingerprints in an already-baselined namespace are posted once, then recorded.
7. Fingerprints that are no longer live in that namespace are dropped from the seen set, so a pod
   replacement (new uid) does not grow the set without bound.

**Baseline.** The first successful pod list in a namespace is a baseline only: whatever restart is
already on the pod is recorded, not posted. This is what keeps a control-api rollout from replaying
every historical restart in the fleet. The consequence to know on-call: the seen/baseline state is
in-process, so **a gateway restart that happens while the Control API is down or before the namespace
baseline can be absorbed is never posted** — it is absorbed by the baseline on the next start. This means
an OOM/restart while Control API is down or before namespace baseline can be absorbed is not alerted.
Check pod `RESTARTS` by hand after a control-api rollout or crash.
This first iteration of the OOM watcher does not claim durable cross-restart dedup, a five-minute cooldown,
or a synthetic test-fire. Those are parked in MR04b (card 9000000000000001058).

**Delivery.** A failed Mattermost post is logged (`gateway alert post failed`) and the fingerprint is
*not* marked seen, so the next tick retries it. A tick that starts while the previous one is still
running returns immediately rather than scanning twice.

## The message and the audit event

```
**Gateway container restarted**
namespace: hub
pod: gateway-7d97f6b99c-zjtj5
container: gateway
restartCount: 2
lastTermination: OOMKilled exit 137 finished 2026-10-14T08:00:00Z
```

Missing fields render as `unknown`. The post carries props `from_axle: true, gateway_alert: true`.
The message contains no log text, no prompt or response content and no credential: it is pod
metadata only.

The matching audit event is `gateway.restarted` on the tenant's stream, actor `hub`, subject
`<ns>/<pod>/gateway`, with `{namespace, pod, container, restartCount, reason, exitCode, finishedAt}`
— counts and reasons only, never logs. An audit write failure is logged and does not retract the
post (the post already happened and the fingerprint is already recorded).

## On-call: an alert fired

1. **Read the reason.** `OOMKilled` with `exit 137` is the memory limit. `exit 137` without
   `OOMKilled`, or an empty reason with a rising `restartCount`, is an external SIGKILL or a probe
   kill — read the previous container's log before touching limits. A node-pressure *eviction* is a
   new pod, not a restart, so it does not reach this lane.
2. **Look at the pod.** As a persona or token with `diagnostics:read` (or `directives:diagnostic`):
   `GET /api/diagnostics/namespaces/{ns}/pods` for phase, ready count, restarts and last termination,
   then `GET /api/diagnostics/namespaces/{ns}/pods/{pod}/logs?previous=true&tailLines=...` for the
   capped, redacted tail of the killed container. A human can use `kubectl -n <ns> describe pod <pod>`
   and `kubectl -n <ns> logs <pod> -c gateway --previous`.
3. **Decide whether it is one event or a pattern.** One restart with the pod back Ready is a note on
   the card. A crash-loop, an OOM, or two restarts inside 15 minutes is the SLO burn condition and
   is P1 if the gateway is customer-visible and stays unavailable for 10 minutes.
4. **Memory.** The gateway limits come from the tenant profile in `charts/axle-spoke` `profiles.*`
   (`lite` 1Gi request / 2Gi limit, `standard` 6Gi request and limit — Guaranteed QoS, set after the
   2026-09-21 Autopilot evictions — `regulated` 2Gi / 4Gi), overridable per spoke in fleet
   `spokes/<slug>/values.yaml` under `gateway.resources`. Raising a limit is a fleet PR, and the
   on-call rule from `docs/plan/simple-slos-agent-on-call-plan.md` applies: after an OOM the new limit
   must exceed the pre-OOM peak, or stay at the emergency limit until another clean seven-day series
   exists. Do not raise a limit from the alert alone — the alert carries no usage series.
5. **Restarting the gateway** is the `restart` directive (scope `directives:restart`), not a
   `kubectl delete pod`; it is audited with requester, reason and ticket.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| No alerts ever; no `gateway restart alerts on` at startup | `controlApi.chat.alertsChannel` empty (default fail-closed), or `K8S_ENABLED=false` | enablement is a separate one-line fleet PR targeting `hub-alerts`. Set the channel in hub values; `control api listening` shows `gatewayAlerts: false` and `k8s: false` respectively. First live fire is human-gated. |
| `gatewayAlerts: false` although the channel is set | the chat bot is not configured (`MATTERMOST_URL` / `MATTERMOST_TEAM` / bot token empty) | the same secret town-square posts with: `kubectl -n platform describe externalsecret control-api-mattermost` |
| Warn `gateway alert post failed ... -> 403` each tick | the bot is not a member of the alerts channel | add the hub chat bot to the channel; the post retries on the next tick, nothing is lost |
| Warn `gateway alert post failed ... -> 404` | `alertsChannel` is not a channel name in `controlApi.chat.team` | fix the name (channel *name*, not display name) in hub values |
| Warn `gateway alert pod list failed ... -> 403` for one namespace | the `-discovery` ClusterRoleBinding is missing or the namespace is outside it | `kubectl auth can-i list pods -n <ns> --as=system:serviceaccount:platform:control-api`; that namespace is skipped and not baselined |
| A known OOM produced no alert | it happened before the first scan of that namespace, or while the Control API was down (baseline) | expected; confirm with `kubectl -n <ns> get pod -l axle.dev/component=gateway` restart counts |
| Same restart posted more than once | more than one Control API replica (each keeps its own in-process state) | `controlApi.replicas` is 1 by default; keep it at 1 while this watcher is the alert path |
| A sidecar / browser / rag-mcp OOM is not alerted | by design: the watcher reads the `gateway` container only | use the diagnostics pods route for the other containers |
| A pod restart on a decommissioned or roster-less namespace is silent | the scan is driven by the `tenants` table | expected; add the tenant row if the gateway should be watched |
| Alerts stop after a tenant namespace rename | the tenant row's `namespace` override or slug changed; the new namespace baselines on its first scan | expected for one tick |

## Related

- `docs/plan/simple-slos-agent-on-call-plan.md` — the SLOs, the alert grades and the on-call loop this
  feeds; `#hub-alerts` is the channel it names.
- `docs/runbooks/hub-agents.md` — the hub personas, their scopes and the reliability seat.
- `services/control-api/README.md` — diagnostics routes, scopes and every env.
