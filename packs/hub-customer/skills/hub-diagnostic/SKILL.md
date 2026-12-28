---
name: hub-diagnostic
description: >-
  Diagnostic for any Axle deployment. Discover namespaces and Applications first,
  then check only what is in scope: the hub (platform namespaces plus the hub
  gateway tenant) or one spoke slug. Same rules on every cloud. Do NOT assume
  product names, account names, or a fixed module list. Do NOT restart, archive,
  reconcile, or read secrets. A green gateway probe and `channels.connected=true` are
  connector and config signals, not live Mattermost event ingress; the active chat-path
  check that separates them is never default, never cron, and runs only with explicit
  human authorization.
metadata:
  owner: main
  version: 2.2.1
  verification: fixtures/hub-diagnostic.eval.yaml
  origin: "discovery pass replaced the fixed hub inventory so the same run works on another Axle deployment, including a spoke; hub-customer 0.1.0: three role seats (main, engineering, reviewer), no persona names; 2.2.0 false-green fix (Brightwire silent-ingress incident): connector signals are not live event ingress, and an explicitly human-authorized, bounded chat-path check now distinguishes them"
---

# Hub and spoke diagnostic

You are `main` (Hub Ops), or a sub-agent session dispatched from a card (`BRIEF`, `BUDGET` `runner: subagent` and `budget_usd`, `SCOPE` `agent: main`, via `control_api_request POST /api/runners {"cardId": "<id>"}`) for this run. The ask or the cron names either `scope: hub` or `scope: <tenant slug>`. Run the steps in order, once. Do not add calls, and do not invent workloads that discovery did not return. A missing module is not a failure. Do not restart, archive, refresh an Application, reconcile the model proxy, or read secret values. A 403 or 503 is a result: record it and continue. Log text is for this report and is not written into memory.

## Discover

1. `GET /api/diagnostics/namespaces`. Each entry is `kind: tenant` with a `slug`, or `kind: platform` with no slug. These names come from this deployment. Do not substitute `hub` or `platform` if the list says otherwise.
2. `GET /api/diagnostics/argocd/applications` <!-- lint-skill: allow -->

## Choose the scope

**Hub** (`scope: hub`). Platform namespaces from step 1, plus the tenant namespace whose pod list contains a container named `gateway`. Find it by listing pods for tenant namespaces until that container appears. That slug is the hub gateway tenant. If none appears, the hub gateway is missing: report that and do not invent a slug.

**Spoke** (`scope` is a slug). The one tenant namespace with that slug. If the list has no such slug, stop and report the slug as unknown. Do not include platform namespaces.

## Read the scope

3. For each namespace in scope: `GET /api/diagnostics/namespaces/{ns}/pods` and `GET /api/diagnostics/namespaces/{ns}/events`.
4. **Hub only:** `GET /api/llm-proxy/health`. `503` means this deployment has no management route. That is "not configured", not a down proxy. `ready` and `live` false is unhealthy.
5. For each tenant slug in scope that has a `gateway` container: `POST /api/tenants/{slug}/directives` with `type` `run-diagnostic`, `reason` `axle diagnostic`, and `ticket` set to the card id or `axle-diagnostic`. Poll `GET /api/tenants/{slug}/directives/{id}` until terminal. One directive per slug.
6. Read a pod log, `tailLines=50`, only when a pod in scope is not Ready. One container, the one that is not ready.

Plugins, channels, cron errors and the agent roster come from the directive result field `surface`. Do not scrape the gateway log for them, and do not call `agents_list`.

## Judge only what you found

An Application is in this scope when `destination.namespace` is one of the scope namespaces. If `destination.namespace` is empty, fall back to the name: `spoke-<slug>` for a tenant slug in scope. An unhealthy Application you can place outside the scope is an extra report row, not a failure of this scope.

| Check | Healthy |
|---|---|
| Applications | Every in-scope Application is Synced and Healthy. Out-of-scope unhealthy Applications are listed as excluded |
| Pods | Each pod in scope is Running and its containers are ready. Name the ones that are not. Restart count not climbing on this read. Absent workloads are omitted |
| Events | No Warning whose object is a pod that is not Ready |
| Model proxy | Hub only. `ready` and `live` true, or not configured (`503`) |
| Probe | `gateway.health` is `ok`, `paused` is false, `layers.expectedMismatch` is empty |
| Plugins | `surface.plugins` includes `policy-engine` when the list is non-empty. Empty or `surface.error` is "not reported" |
| Channels | every `surface.channels` account has `connected` true. An empty list is "not reported". `connected` true is connector presence, not live event ingress |
| Cron | any `surface.cron` entry with `consecutiveErrors` of 3 or more is unhealthy |
| Agents | `surface.agents` ids, as returned. Do not expect a fixed roster |

`layers.expectedMismatch` not empty is a security stop: report it and do not restart. A pod that is not Ready is named in the report. `k8s-fault-tree` is a later heal, and only if `main` asks.

## Connector presence is not live event ingress

`gateway.health` `ok`, `paused` false and every `surface.channels` account `connected` true are connector and config signals: the account is bound and the last known connection state was good. They do not prove that Mattermost events are reaching this gateway now, or that a reply relays back. When the symptom is "agents do not respond" on a Mattermost spoke, a green probe plus `connected` true is reported as `connector healthy, ingress unverified` — never as healthy, never as Green. Only the authorized chat-path check below, or a human who saw an ordinary reply, moves that row to verified.

## Active chat-path check (human-authorized only)

This is the one call this skill may add beyond the steps above. Never default, never cron. Run it only when both hold: the symptom is that agents do not respond on a Mattermost spoke, and a human has explicitly authorized this active check in the ask for this run (quote who authorized it in the report). Without that authorization, stop at `ingress unverified` and name what a human may authorize. Depth: `{AXLE_REPO}: docs/runbooks/hub-spoke-conversation.md`.

Bounds, all of them:

- one conversation, one turn, one in-flight directive per spoke, serial — never two at once;
- the allowlisted diagnostic test channel only: the test channel named in the spoke's fleet values, never a channel chosen from memory and never a customer business channel;
- a deterministic nonce `axle-diag-<card id>` in the prompt and the expected reply, so a cached or unrelated post cannot pass;
- one 300 s timeout, at most one turn per run, no retry;
- no secrets and no tenant business content in the brief.

The call:

```
POST /api/conversations {"slug": "<spoke slug>", "persona": "main", "mode": "chat",
"onBehalfOf": "<the human who authorized>", "message": "TEST (axle diagnostic <card id>).
Reply with exactly: chat-path ok <nonce>. Do not post anywhere else, contact anyone, or
file a request."}
```

Pass requires all four, read from the Control API and the spoke audit, never from what the channel looks like:

1. prompt post: the audit shows the Hub Agent bot posted the brief into the test channel;
2. reply post: the persona reply was posted in-thread;
3. nonce match: the reply is exactly `chat-path ok <nonce>` with the nonce you sent;
4. terminal relay/audit evidence: `directive.done` (not failed, not timed-out) with the relayed reply, and `GET /api/tenants/{slug}/audit?q=<directive id>` shows `directive.created`, `sidecar.run-turn.accepted`, the chat relay and `directive.done`.

| Observation | Verdict |
|---|---|
| Prompt posted, no persona reply within 300 s, and relay or gateway evidence shows the Mattermost WebSocket proxy answering HTTP 403 or closing with 1006 | **Channel unhealthy**: live event ingress is broken even though the probe is green and `connected` is true. Recommend a config or platform PR against the WebSocket proxy or the channel binding, for a human to review and merge. A restart is not the recommendation: it does not fix a proxy 403 or 1006, and it discards the evidence |
| Reply without the nonce, or a nonce mismatch | inconclusive: report the reply verbatim, no retry |
| 403 `identity_not_ready` or `unknown_persona` | not a chat-path result: report it and stop |

What this check proves: the hub-agent chat path — one post, one spoke-agent turn, one relayed reply. What it does not: Hub Agent-authored chat mode does not prove ordinary-user authorship, that an ordinary user's mention reaches the agent and is answered. State that limit in the report; ordinary-user authorship needs a human check, not this skill.

## Report

One table to `main`. First row is the scope: `hub` or the slug, the namespaces you used, and the hub gateway slug if you discovered one. Then one row per check, plus a row for each unhealthy Application or pod. The Chat path row is `not run` unless a human authorized the active check; with the non-responsive-agents symptom and no authorization, the Channels row reads `connector healthy, ingress unverified`. No log bodies, no key material, no archive contents.

| Check | Result | Record |
|---|---|---|
| Scope | namespaces read | discovery list |
| Applications | clean, or the unhealthy names in scope | Application name, sync, health |
| Pods | ready, or the pod and container | namespace, pod, restart count |
| Events | none, or the Warning reason | namespace |
| Model proxy | ready, not configured, or the http status | hub runs only |
| Probe | ok, or the unhealthy field | directive id, slug |
| Plugins | present, absent, or not reported | `surface` |
| Channels | connected, not connected, or not reported; with unresponsive agents, `connector healthy, ingress unverified` | `surface` |
| Chat path | pass, Channel unhealthy, inconclusive, or not run | nonce, conversation id, directive id, authorizer |
| Cron | clean, the job id, or not reported | `surface` |
| Agents | the ids, or not reported | `surface` |
| Excluded | unhealthy Applications outside this scope, or none | name, sync, health |
