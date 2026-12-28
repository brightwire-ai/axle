---
name: spoke-diagnostic
description: >-
  Diagnostic for this spoke only. Reads this tenant's pods, events, Applications
  and one run-diagnostic. Uses the probe's surface for plugins, channels, cron
  errors and the agent roster. Do NOT read other tenants, restart, or read secrets.
metadata:
  owner: hub-admin
  version: 1.0.0
  verification: fixtures/spoke-diagnostic.eval.yaml
  origin: "spoke half of hub-diagnostic; tenant token, own slug only"
---

# Spoke diagnostic

You are this spoke's `main`. Your slug is the tenant in `ENVIRONMENT.md`. Run the steps in order, once, only under `/api/tenants/<slug>/`. Do not call cluster-wide diagnostics routes or another slug. Do not restart or read secrets. A 403 or 503 is a result: record it and continue.

## Steps

1. `GET /api/tenants/<slug>/pods`
2. `GET /api/tenants/<slug>/events`
3. `GET /api/tenants/<slug>/applications`
4. `POST /api/tenants/<slug>/directives` with `type` `run-diagnostic`, `reason` `spoke diagnostic`, and `ticket` `spoke-diagnostic` or the card id. Poll `GET /api/tenants/<slug>/directives/{id}` until terminal. One directive.
5. Read a pod log, `tailLines=50`, only if a pod is not Ready. One container, the one that is not ready.

## Judge the probe surface

The directive result field `surface` is the source for plugins, channels, cron and agents. Do not scrape the gateway log for those.

| Check | Healthy |
|---|---|
| Applications | each is Synced and Healthy. An empty list is "none returned", not a failure by itself |
| Pods | every pod is Running and its containers are ready. Restart count not climbing on this read |
| Events | no Warning whose object is a pod that is not Ready |
| Probe | `gateway.health` is `ok`, `paused` is false, `layers.expectedMismatch` is empty |
| Plugins | `surface.plugins` includes `policy-engine` when the list is non-empty. An empty list or `surface.error` is "not reported" |
| Channels | every account in `surface.channels` has `connected` true. An empty list is "not reported" |
| Cron | any `surface.cron` entry with `consecutiveErrors` of 3 or more is unhealthy |
| Agents | `surface.agents` is non-empty. Report the ids. Do not expect a fixed roster |

`layers.expectedMismatch` not empty is a security stop. Report it and do not restart.

## Report

One table. No log bodies.

| Check | Result | Record |
|---|---|---|
| Scope | the slug | namespace from the pod or application read |
| Applications | clean, none returned, or the unhealthy names | name, sync, health |
| Pods | ready, or the pod and container | pod name, restart count |
| Events | none, or the Warning reason | |
| Probe | ok, or the unhealthy field | directive id |
| Plugins | present, absent, or not reported | `surface` |
| Channels | connected, not connected, or not reported | `surface` |
| Cron | clean, the job id, or not reported | `surface` |
| Agents | the ids, or not reported | `surface` |
