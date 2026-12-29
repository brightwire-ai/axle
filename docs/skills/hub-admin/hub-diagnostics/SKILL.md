---
name: hub-diagnostics
description: "Read-only health check of the hub (platform namespaces plus the hub gateway tenant) for a hub-admin assistant, through Axle MCP. Use when a hub agent is not answering in Mattermost, the hub gateway or a hub module looks down, or the hub admin asks for a hub health check. Do NOT use to restart, scale, delete, refresh an Application, reconcile the model proxy, edit gateway state, or read secrets. For one spoke use spoke-diagnostics."
---

# Hub diagnostics

A read-only pass over the hub with Axle MCP diagnostics tools. Load it at run time with `docs_read`, repo `platform`, path `docs/skills/hub-admin/hub-diagnostics/SKILL.md`.

It is the hub-admin half of the hub-agent pack skill `hub-diagnostic` (owner `mateo-reliability`). The steps match. The reads work while the hub gateway is down, which is when a hub admin needs them. The gateway probe (plugins, channels, cron errors, agent roster) is `tenants_diagnostic_run`, which a hub-admin session may send for `run-diagnostic` only. No other directive type is open to a hub admin.

Run the steps in order, once. A 403 or 503 is a result: record it and continue. A cloud, cluster, Argo CD, or GitHub permission denial is not diagnosed here. Follow [access-grants](../access-grants/SKILL.md): link Pulse Admin › Integrations → Hub Admin Assistant access and do not explain or grant IAM in the thread. Log text is for this report only.

## Discover

1. `diagnostics_namespaces`. Each entry is `kind: tenant` with a `slug`, or `kind: platform`. Use the names this deployment returns. Do not assume `hub` or `platform`.
2. `diagnostics_argocd`.

## Choose the scope

The scope is every `kind: platform` namespace plus the hub gateway tenant. The hub gateway tenant is the tenant namespace whose `diagnostics_pods` list has a pod with a container named `gateway` and label `app.kubernetes.io/instance: hub-agents`. On a default hub that is namespace `hub`. If no tenant has one, the hub gateway is down or missing. Record that and keep going with the namespace whose slug is the hub tenant in `mattermost_status` (`tenant`).

## Read the scope

3. For each namespace in scope: `diagnostics_pods` and `diagnostics_events` with `params.ns`.
4. `llmproxy_health`. A 503 means this deployment has no management route: "not configured", not a down proxy. `ready` or `live` false is unhealthy.
5. `mattermost_status`. `configured` and `credentialPresent` true.
6. Only for a pod in scope that is not Ready: `diagnostics_logs` with `params.ns`, `params.pod`, and `query.tailLines` as a string (`"50"`). Pass `query.container` for the container that is not ready. One container per pod.
7. Only when an Application in scope is not Synced or not Healthy: `diagnostics_argocdOne` with `params.name`.

## Judge

An Application is in scope when `destination.namespace` is a scope namespace. If it is empty, fall back to the name. An unhealthy Application outside the scope is an extra report row, not a failure of the hub.

| Check | Healthy |
|---|---|
| Applications | Every in-scope Application is Synced and Healthy |
| Gateway | One gateway pod, Running, all containers ready, restart count not climbing. No gateway pod at all means the Deployment is scaled to 0 or the pod cannot schedule. The events say which |
| Pods | Every other pod in scope is Running and ready, or a Job pod that Succeeded |
| Unowned pods | A pod with `owner: null` in a tenant namespace is a hand-made pod. Name it, its image, and its start time. It is someone's work in progress, not debris |
| Volumes | No `FailedAttachVolume` / `Multi-Attach` Warning. The gateway state volume is ReadWriteOnce. Any other pod that mounts it blocks the next gateway pod |
| Scheduling | No `FailedScheduling` Warning on a pod that is still Pending |
| Events | No other Warning whose object is a pod that is not Ready |
| Model proxy | `ready` and `live` true, or not configured (503) |
| Mattermost edge | `configured` and `credentialPresent` true |

## When the hub agent is silent

Work through these in order. Stop at the first one that explains it.

1. **No gateway pod, or 0/2 ready.** Read the gateway events. `Killing` with `ScalingReplicaSet ... to 0` means someone scaled it down. `Multi-Attach` names the pod holding the state volume. A long `Readiness probe failed: 503` run after a start is the gateway still loading.
2. **A hand-made pod holds the gateway volume.** That is maintenance in progress (for example a quiet-window SQLite fix on a reliability card). Do not delete it and do not scale the gateway up. Find the owner first: the Planka card named in the pod name, or the hub admin. Report the pod, its command (when `diagnostics_pods` shows it), and when it started.
3. **Gateway Ready but no replies.** Check the model proxy row, then run the probe (below). A channel with `connected` false, a paused gateway, or a layers mismatch explains it. If the probe is clean, the cause is upstream of the gateway: a model budget or provider failure. Ask `mateo-reliability` with `hub_conversation` only once the probe is clean.
4. **Mattermost row unhealthy.** The edge, not the agent, is the problem. See [mattermost-desk](../mattermost-desk/SKILL.md).

## Probe (gateway Ready only)

8. When the hub gateway pod is Ready: `tenants_diagnostic_run` with `slug` (the hub gateway tenant), `reason` (`hub diagnostic` or the symptom), and `ticket` (the card id, when there is one). Then `tenants_diagnostic_get` with the same `slug` and the returned `directiveId` until `status` is `done` or `failed`. Wait about 10 seconds between reads, at most 12 reads. One directive per pass. A gateway that is not Ready cannot answer it: skip the probe and say so.

Judge the result:

| Check | Healthy |
|---|---|
| Probe | `gateway.health` is `ok`, `paused` is false, `layers.expectedMismatch` is empty |
| Plugins | `surface.plugins` includes `policy-engine` when the list is non-empty. Empty or `surface.error` is "not reported" |
| Channels | every `surface.channels` account has `connected` true. An empty list is "not reported" |
| Cron | any `surface.cron` entry with `consecutiveErrors` of 3 or more is unhealthy |
| Agents | `surface.agents` ids, as returned. Do not expect a fixed roster |

`layers.expectedMismatch` not empty is a security stop: report it and do not restart.

## Client drift after an upgrade

A hub upgrade changes Control API and the charts. Two clients of the assistant chat are installed separately and can stay old: the `hub_admin_assistant` Pipe stored in Open WebUI, and the poller in `/opt/axle-assistant` on the hub admin VM. An old client makes a timed-out turn end with only the bare "went unanswered" notice. Run this section after the hub adopts a release, and when a turn ends with that notice.

9. **Pipe.** In the `diagnostics_pods` list of the namespace that runs Hub Chat, find the pod of Job `module-open-webui-hub-pipes` (its name starts with `module-open-webui-hub-pipes-`). Read it with `diagnostics_logs` and find the last line that starts with `PIPE_DRIFT=` or `PIPE_RESULT=`.
   - `PIPE_DRIFT=` with `status` `current`: healthy. `stale`: the installed Pipe differs from the chart's. `not_installed`: no Pipe, nothing to be stale. `unknown`: the check did not run; report its `reason`, never "current".
   - `PIPE_RESULT=`: the hub reconciles the Pipe on every sync (`hub.pipes.enabled: true`). A Succeeded pod means it matched or was updated.
   - No such pod: the log is gone (the pod lasts until the next sync or pod cleanup), the report is turned off, or the chart is older than the report. Record "not reported". It is not a pass.
   - A 403 on the read is a result: record it. The line is the result of the last `hub-chat` sync, not a live value.
10. **Poller.** You cannot check this. No Axle MCP tool reads the VM, and a turn runs as `axle-runtime` with no access to the Mac that hosts it. Record "not checked from here" and ask the hub admin to run `python3 tools/axle-assistant/poller_drift.py --release <release-dir> --installed <installed-dir>` (or `--installed-manifest FILE --installed-poller FILE` when checking from a remote host), passing `--service-active yes|no|unknown --running-since <epoch> --installed-mtime <epoch>` so the check also detects a running service that has not restarted since the installed files changed, and share the `POLLER_DRIFT=` line. Exit 0 is current, 1 is drift (including `restart_pending: true`) or not installed, 2 is could not check (including `unknown` when `--service-active` is supplied without readable restart timestamps).

The fix for either is the hub admin's: set `hub.pipes.enabled: true` or run `register-chat-pipe.py --apply` for the Pipe (`docs/runbooks/hub-chat.md`), and update the system-level `/opt/axle-assistant` poller install and restart `axle-assistant.service` using the deployment's external VM update tooling (maintained outside this repository). Do not change either from this skill.

## Report

One table. First row is the scope. No log bodies, no key material.

| Check | Result | Record |
|---|---|---|
| Scope | namespaces read | hub gateway namespace |
| Applications | clean, or unhealthy names | name, sync, health |
| Gateway | ready, or the state and reason | pod, restart count, node |
| Pods | ready, or the pod and container | namespace, pod |
| Unowned pods | none, or name, image, start time | namespace |
| Volumes | clean, or the Multi-Attach holder | PVC, holder pod |
| Events | none, or the Warning reason | namespace, object |
| Model proxy | ready, not configured, or http status | |
| Mattermost edge | configured, or the false field | |
| Probe | ok, the unhealthy field, or skipped (gateway not Ready) | directive id |
| Plugins | present, absent, or not reported | `surface` |
| Channels | connected, the account not connected, or not reported | `surface` |
| Cron | clean, the job id, or not reported | `surface` |
| Agents | the ids, or not reported | `surface` |
| Excluded | unhealthy Applications outside the hub, or none | name, sync, health |
| Chat Pipe (after an upgrade) | current, stale, not installed, unknown, reconciled, or not reported | `PIPE_DRIFT` status and the two short hashes |
| VM poller (after an upgrade) | not checked from here, or the status the hub admin shared | `POLLER_DRIFT` status |

Then one line: what the hub admin should do next, or "nothing" when clean. A fix that needs a restart, a scale, or a delete goes to the owner or the hub admin. This skill does not do it.
