---
name: spoke-diagnostics
description: "Read-only health check of one spoke tenant for a hub-admin assistant, through Axle MCP. Use when a spoke agent is not answering (Teams, Mattermost, Open WebUI), a spoke module looks down, or the hub admin asks how a spoke is doing. Do NOT use to restart, scale, delete, refresh an Application, edit gateway state, read secrets, or check more than one slug per pass. For the hub use hub-diagnostics."
---

# Spoke diagnostics

A read-only pass over one spoke with Axle MCP. Load it at run time with `docs_read`, repo `platform`, path `docs/skills/hub-admin/spoke-diagnostics/SKILL.md`.

It is the hub-admin side of two pack skills: `hub-diagnostic` with `scope: <slug>` (hub persona `mateo-reliability`) and `spoke-diagnostic` (the spoke's own `main`). The gateway probe is `tenants_diagnostic_run`, which a hub-admin session may send for `run-diagnostic` only. No other directive type is open to a hub admin.

Input: one slug. Run the steps in order, once. A 403 or 503 is a result: record it and continue.

## Steps

0. **Membership.** Run the [tenant-lifecycle](../tenant-lifecycle/SKILL.md) check first. A slug that is `decommissioned`, missing from `tenants_list`, or in the fleet `roster.yaml` `retired` record is not a spoke of this hub. Report "not a member (retired: <status>, owner <ownedBy>)" and stop. Do not send `tenants_diagnostic_run`: it is refused with 409 and would only time out. A gateway at 0 replicas with a migration record is a move, not an outage.
1. `tenants_get` with `params.slug`. A 404, or a slug missing from `diagnostics_namespaces`, means the slug is unknown: stop and report it. Do not guess a near match.
2. `tenants_pods` and `tenants_events` with `params.slug`.
3. `diagnostics_argocd`. Keep the Applications whose `destination.namespace` is this tenant's namespace (`spoke-<slug>` on a default install, as `diagnostics_namespaces` lists it). If `destination.namespace` is empty, fall back to the name.
4. Only for a pod that is not Ready: `tenants_podLogs` with `params.slug`, `params.pod`, and `query.tailLines` as a string (`"50"`). Pass `query.container` for the container that is not ready. One container per pod.
5. Only when an in-scope Application is not Synced or not Healthy: `diagnostics_argocdOne` with `params.name`.

Do not read another slug in the same pass. Do not read the hub's namespaces. If the cause looks shared (the model proxy, the egress proxy, Argo), say so in the report and run [hub-diagnostics](../hub-diagnostics/SKILL.md) next.

## Judge

| Check | Healthy |
|---|---|
| Tenant | `tenants_get` returns the record. Note a paused or archived state |
| Applications | Each in-scope Application is Synced and Healthy. An empty list is "none returned" |
| Gateway | One gateway pod, Running, all containers ready, restart count not climbing. None at all means scaled to 0 or not schedulable. The events say which |
| Pods | Every other pod is Running and ready, or a Job pod that Succeeded |
| Unowned pods | A pod with `owner: null` is a hand-made pod. Name it, its image, and its start time. It is someone's work in progress |
| Volumes | No `FailedAttachVolume` / `Multi-Attach` Warning. The gateway state volume is ReadWriteOnce |
| Scheduling | No `FailedScheduling` Warning on a pod that is still Pending |
| Events | No other Warning whose object is a pod that is not Ready |

A gateway that went 0/2 during a pin rollout is a drain, not a fault, while the new pod starts. Report it as rolling. Do not use that time for a probe.

## Probe (gateway Ready only)

6. When the spoke's gateway pod is Ready: `tenants_diagnostic_run` with `slug`, `reason` (`spoke diagnostic` or the symptom), and `ticket` (the card id, when there is one). Then `tenants_diagnostic_get` with the same `slug` and the returned `directiveId` until `status` is `done` or `failed`. Wait about 10 seconds between reads, at most 12 reads. One directive per pass. Directives queue one at a time per tenant, so a pin rollout or restart in flight delays it. To check the spoke-to-hub Firecrawl path without a pod exec, pass `checks: ["web-scrape"]`. The sidecar POSTs `https://example.com/` through its loopback control proxy. Read `result.webScrape`. That call spends one page-unit when Firecrawl is up. Leave `checks` off for the ordinary probe.

The probe is read-only, but it runs inside the tenant's gateway. During the tenant's business hours, run it only for a reported problem.

Judge the result:

| Check | Healthy |
|---|---|
| Probe | `gateway.health` is `ok`, `paused` is false, `layers.expectedMismatch` is empty |
| Firecrawl path | when `checks` included `web-scrape`: `result.webScrape.ok` is true and `result.webScrape.host` is `example.com`. A 503 means Firecrawl is off. The check is absent when `checks` was omitted |
| Plugins | `surface.plugins` includes `policy-engine` when the list is non-empty. Empty or `surface.error` is "not reported" |
| Channels | every `surface.channels` account has `connected` true. An empty list is "not reported" |
| Cron | any `surface.cron` entry with `consecutiveErrors` of 3 or more is unhealthy |
| Agents | `surface.agents` ids, as returned. Do not expect a fixed roster |

`layers.expectedMismatch` not empty is a security stop: report it and do not restart.

To see what a signed-in user sees on the tenant's Pulse (a page error, an empty panel, a notice), use `tenants_pulse_render` with `slug` and `path` (for example `/website`; `hub` for the hub Pulse). It opens a 15-minute read-only viewer session with a one-time ticket, so no password is typed and nothing can be changed. `signedIn: false` means that tenant's Pulse is not on the MS11 image yet. It needs the tenant gateway's browser (`images.browser`).

## Before a pin or any change that restarts the gateway (interim rule, Casey 2026-10-18)

Until the Gateway rollout queue gates deployment (GR13/GR15), the person or session merging a fleet PR that restarts a spoke gateway (pack pin, chart pin, sidecar or gateway env change) does this first:

1. `tenants_podLogs` on the gateway container of the current gateway pod with `sinceSeconds: 900`. An active or recent turn shows `[trace:embedded-run] prep stages`, `provider-transport-fetch`, or `[litellm-end-user]` loopback lines on an `agent:<seat>:msteams:` or `agent:<seat>:mattermost:` session. Merge only when the last such line is older than 15 minutes.
2. For a customer spoke in its business hours (Tenant D: America/Chicago), prefer the next quiet window even when the log is idle; a Teams message can arrive during the two to eight minutes a rollout takes.
3. Check `git log origin/main --since=1.hour -- spokes/<slug>/` before opening the PR. If another pin for the same spoke landed or is open, add the change to that PR or rebase onto it instead of a second restart.
4. Note the restart on the Gateway rollout queue card GR01 (date, PR, reason, idle-check result) until the snag audit counts restarts itself.

Why: on 2026-10-17 one customer gateway was replaced five times by pins from three sessions, three of them in business hours. Every replacement ends any Teams turn in flight and resets the memory and session baselines other cards depend on.

## Report

One table. First row is the slug. No log bodies, no tenant message content, no key material.

| Check | Result | Record |
|---|---|---|
| Scope | the slug | namespace |
| Tenant | ok, paused, archived, or unknown | |
| Applications | clean, none returned, or unhealthy names | name, sync, health |
| Gateway | ready, rolling, or the state and reason | pod, restart count |
| Pods | ready, or the pod and container | pod |
| Unowned pods | none, or name, image, start time | |
| Volumes | clean, or the Multi-Attach holder | PVC, holder pod |
| Events | none, or the Warning reason | object |
| Probe | ok, the unhealthy field, or skipped (gateway not Ready) | directive id |
| Plugins | present, absent, or not reported | `surface` |
| Channels | connected, the account not connected, or not reported | `surface` |
| Cron | clean, the job id, or not reported | `surface` |
| Agents | the ids, or not reported | `surface` |
| Shared cause | none, or what points at the hub | |

Then one line: the next step for the hub admin, or "nothing" when clean. Restarts, scales, pins and deletes go to the owner or the hub admin. This skill does not make them.
