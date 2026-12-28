# Runbook: agent heartbeat alarm

The Control API probes each roster tenant's gateway agent and posts in `#hub-ops` when the
agent cannot serve a turn. The probe does not run inside the gateway process, so a dead or
sealed gateway cannot silence the notice. Implementation:
`services/control-api/src/agent-heartbeat.js`,
`services/sidecar/src/agent-liveness.js`.

`/healthz` stays green through the failure this alarm exists for. On 2026-11-10 the hub
gateway kept answering health checks while every state-database read failed with
`STATE_DATABASE_READ_ADMISSION_INVALIDATED` and agent turns returned `UNAVAILABLE`
until the process restarted. The probe calls the sidecar `GET /agent-liveness`, which
issues one gateway RPC `sessions.list` for the configured agent (default `main`). That is
the read an agent turn takes before any model call. It does not start a turn and it does
not spend at the model.

## Layers

| Layer | Lives in | Changed by |
|---|---|---|
| Probe and alarm | Control API `agent-heartbeat.js`, two timers in `server.js` | axle PR; hub `images.controlApi` digest pin |
| State-database read | Sidecar `GET /agent-liveness` | axle PR; hub and spoke `images.sidecar` digest pin |
| Hub network path | `charts/axle-hub` control-api egress to `chat.namespace` port 9090 | axle-hub chart pin. The hub namespace is not labelled `axle.dev/tenant`, so the existing spoke egress does not reach it |
| Channel, cadence, opt-out | `controlApi.agentHeartbeat` | chart defaults are on. A fleet values change opts a tenant out, retunes a number, or sets `mentions: []` |
| Bot identity | the existing hub chat bot (`MATTERMOST_BOT_TOKEN`) | nothing new. The bot must be a member of `channel` (default `hub-ops`) |
| Wake | one `axle.work.v1` event, `agent.unavailable`, on the mention-router rule (default `hub-admin-assistant`). `agent.recovered` is queued only when `wakeOnRecovery` is true | the mention router must already be live. The Mattermost post names `mentions` (default `@casey` and `@hub-admin-assistant`). That tag is not a second wake |

Town-square and `hub-alerts` are unchanged. The heartbeat notifier is another
`MattermostNotifier` with the same url, token, and team and channel `hub-ops`.

## What counts as a failure

| Result | Meaning |
|---|---|
| `sessions.list` succeeds, including an empty catalog | healthy |
| `STATE_DATABASE_READ_ADMISSION_INVALIDATED` | state reads are sealed. Agent turns fail. Restart the gateway |
| `UNAVAILABLE` | the gateway refused the agent path |
| timeout, connection refused, HTTP 5xx | the sidecar or the gateway did not answer |
| HTTP 404 | this sidecar does not have `/agent-liveness` yet. Skipped, not an alarm |
| no probe row newer than `staleAfterSeconds` | the probe itself stopped. Dead-man's switch |

Two consecutive failures (default) open one incident: one root post, one work event
(`agent.unavailable`). While it stays open, a reminder is posted about every 30 minutes
and no second work event is queued. If the opening enqueue was refused, a later pass
retries that same `agent.unavailable` event until it is accepted. That retry is still
the one wake. The next healthy probe posts a recovery in the same thread. By default
that note does not queue work. Set `wakeOnRecovery: true` to also queue `agent.recovered`.

The channel `@` tags are not an assistant wake. The post is written by the control-api
bot (`MATTERMOST_BOT_TOKEN`), which is the same account the mention-router listener
connects as. The router classifies that author as `loop` before it looks at author
allowlists, including a rule that allows every author. Heartbeat posts set `from_axle`.
The router's bot check does not read that prop; the bot identity is what stops the
dispatch. A reminder and the recovery note take the same path. The work event on
`rule` is the only assistant wake for the incident.

The dead-man timer does not call the gateway. It only reads `agent_heartbeat.last_probe_at`.
A stuck probe loop, or a Control API that was down long enough that the last probe is
stale when it returns, raises the same alarm with code `probe-stale`. A wedged Control
API event loop also fails its own `/healthz`, so Kubernetes restarts it; the ledger then
shows the gap.

## Configuration

```yaml
controlApi:
  agentHeartbeat:
    enabled: true                 # false turns the probe and the watch off
    intervalSeconds: 180          # 60..300
    failureThreshold: 2
    reminderSeconds: 1800
    staleAfterSeconds: 480        # keep this above two probe intervals
    agent: main
    channel: hub-ops
    mentions: [casey, hub-admin-assistant]   # [] tags nobody. Omitting the key keeps this list
    rule: hub-admin-assistant
    wakeOnRecovery: false         # true also queues agent.recovered after the note
    tenants: {}                   # acme: { enabled: false } or { agent: coding-agent }
```

`mentions: []` has to be an explicit empty list. Helm's `default` treats `[]` as
unset, so the chart uses `hasKey` and renders `AGENT_HEARTBEAT_MENTIONS` as an empty
string. The process treats that empty value, and the sentinel `none`, as no tags.
An unset variable still defaults to `casey,hub-admin-assistant`. A chart that
predates this still renders the default list when the values say `[]`. An image
that predates this treats a rendered empty string as that same default list.
Set `mentions: []` only after both this chart and this control-api image are pinned.

Spokes pick this up when their sidecar image contains `/agent-liveness`. No axle code
change is required. Until that image rolls, a 404 is silent. Set
`tenants.<slug>.enabled: false` for a tenant that should not be probed after its
sidecar has the endpoint.

Ship the control-api image, the sidecar image, and this chart together. A control-api
roll without the chart egress to the hub namespace makes every hub probe
`unreachable` and opens a false incident.

## Forced-failure drill

Do this after the hub release, in a window Casey expects. It takes the hub gateway
down until the alarm posts and the pod is Ready again. On 2026-11-20, selfHeal on
`hub-agents` put `gateway` back to 1 replica in about 30 seconds. Pausing selfHeal
on `hub-agents` alone does not hold: the `root` app-of-apps reverts that pause.
Disable automated selfHeal on `root`, then `hub`, then `hub-agents` before the
scale, and turn it back on in reverse order after.

1. Confirm the Control API logged `agent heartbeat on` and `#hub-ops` has no heartbeat post yet.
2. Disable automated selfHeal, in this order:

   ```bash
   kubectl patch application root -n argocd --type merge -p '{"spec":{"syncPolicy":{"automated":{"selfHeal":false}}}}'
   kubectl patch application hub -n argocd --type merge -p '{"spec":{"syncPolicy":{"automated":{"selfHeal":false}}}}'
   kubectl patch application hub-agents -n argocd --type merge -p '{"spec":{"syncPolicy":{"automated":{"selfHeal":false}}}}'
   ```

3. Scale the hub gateway off: `kubectl -n hub scale deploy/gateway --replicas=0`.
   The pod is the gateway and the sidecar. The next probes fail with `unreachable`.
   Expect the first failure within one probe interval, and the alert after
   `failureThreshold` intervals. The platform hub sets that to 5, so at the 180s
   interval the alert is about 15 minutes.
4. `#hub-ops` gets one root post. With the default mentions it names `@casey` and
   `@hub-admin-assistant`. The hub-admin assistant receives one `axle.work.v1`
   event `agent.unavailable`. It does not also wake from the `@` tag.
5. Restore by scaling the gateway back to 1, then re-enable automated selfHeal
   in reverse order (`hub-agents`, `hub`, `root`):

   ```bash
   kubectl -n hub scale deploy/gateway --replicas=1
   kubectl patch application hub-agents -n argocd --type merge -p '{"spec":{"syncPolicy":{"automated":{"selfHeal":true}}}}'
   kubectl patch application hub -n argocd --type merge -p '{"spec":{"syncPolicy":{"automated":{"selfHeal":true}}}}'
   kubectl patch application root -n argocd --type merge -p '{"spec":{"syncPolicy":{"automated":{"selfHeal":true}}}}'
   ```

   The gateway uses Recreate with an RWO PVC, so recovery can take several
   minutes. Wait until the pod is Ready. Verify that all three are back to
   selfHeal true:

   ```bash
   kubectl -n argocd get application root hub hub-agents -o custom-columns=NAME:.metadata.name,SELFHEAL:.spec.syncPolicy.automated.selfHeal
   ```

6. Within one probe interval the same thread gets a recovery post. By default the
   assistant is not queued again. With `wakeOnRecovery: true` it also receives
   `agent.recovered`. A second root for the same incident is a bug.

A sealed state database looks the same to the probe as a failed `sessions.list`
(`code` `STATE_DATABASE_READ_ADMISSION_INVALIDATED`, HTTP 503 from the sidecar).
There is no supported way to seal it on purpose; the scale drill is the one to run.
The fix for that code is a gateway restart, not a model change. `/healthz` being 200
does not clear the alarm.
