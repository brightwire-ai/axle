---
name: session-concurrency-guardrails
description: >-
  Keep chat threads responsive: one thread is one session with one write lock, so heavy
  work (long tools, sub-agents, media) leaves the thread into an isolated session and
  reports back briefly. Use when designing long-running chat work, when a thread has gone
  silent while the gateway is healthy, or when a user asks why the bot stopped answering.
  Do NOT use for whole-gateway outages (report those to the tenant admin).
metadata:
  owner: axle-platform
  version: 1.0.1
  verification: fixtures/session-concurrency-guardrails.eval.yaml
  origin: "seed shared tier; triage REWRITE (cluster log/exec/restart ladder moved to sidecar diagnostics)"
---

# Session concurrency guardrails

## Mechanism

One channel **thread** maps to one session transcript. Writers take a **write lock**. If
one turn holds it (heavy tools, sub-agents, media generation) and more work piles onto
the same thread, waiters time out (about 60 s) and fail **before replying**, which the
channel shows as silence. Treat lock timeouts as a platform defect class, not user error.

Not the same as: pod down, channel disconnected, missing bindings, or a model
allowlist refusal.

## Symptoms and look-alikes

| Symptom | Likely class |
|---|---|
| Gateway healthy, other threads answer, one thread silent | Lock or queue contention on that session |
| Every bot silent everywhere | Gateway or channel outage: tenant admin, sidecar telemetry |
| Wrong persona answers | Binding or routing: Control API `channel` request |
| "model not allowed" errors | Model allowlist: Control API `policy` request |

## Agent rules

1. **Parent thread** gets short answers and status only.
2. **Heavy work** goes to an isolated sub-agent session dispatched from a card (`BRIEF`,
   `BUDGET` `runner: subagent` and `budget_usd`, `SCOPE` `agent: <seat>`, via
   `control_api_request POST /api/tenants/<slug>/runners {"cardId": "<id>"}` on a spoke or
   `POST /api/runners {"cardId": "<id>"}` on a hub agent; seats without `control_api_request`
   ask `main` to dispatch). Dispatch is asynchronous: the worker posts its result as a
   `## REPORT` comment on the card rather than returning synchronously to the parent session;
   read that `## REPORT` on the wake turn and post a short summary in the parent thread.
3. **Never** stack a second heavy job on a thread whose run is still active.
4. **Never** teach customers to manage sessions or locks (`/reset`, `/compact`) as the
   primary fix.
5. Rely on the runtime's working signal instead of posting status every minute.
6. If the runtime opens a recovery thread, continue there in plain language.
7. Compaction extends how long a session can run; it does not free a stuck writer.
8. Standing crons use `sessionTarget: isolated` (see `cron-job-authoring`).

## What you can observe on a spoke

You have no logs, no shell and no restart authority. What you can do:

- `sessions_list` to see whether a run is still active on the thread.
- Post one plain "still working on this" if a run is active and the human is waiting.
- If a thread stays dead while other threads answer: open a Control API `support`
  request (`category: health`, include channel, thread root id, first and last
  timestamps) so the hub reliability agent reads the sidecar diagnostics and, if
  needed, issues an idle-gated restart directive. Restarts are never yours to trigger.

## Recovery ladder (who does what)

| Step | Owner |
|---|---|
| Confirm the problem is thread-scoped | you |
| Wait briefly if a run is visibly active | you |
| Continue in a new thread when the old one is wedged (root post in the same channel, "continuing here") | you |
| Read lock and queue signatures in gateway logs | hub reliability agent (sidecar diagnostics) |
| Idle-gated gateway restart | hub reliability agent via Control API directive |
| User `/reset` | last resort; never the first message to a customer |

## Customer-facing copy

- "Still working on this; back shortly."
- "Still finishing earlier work on this thread; retrying."
- "Continuing here so we do not stay stuck on the previous thread."

## Related

`mattermost-comms` and `msteams-comms` (threading, working signal), `spoke-fleet-comms`
(how to file the support request), `cron-job-authoring` (isolated sessions).

## Verification

- Long-running designs in a reply name an isolated child session for the heavy part.
- A "bot went silent" answer distinguishes thread-scoped contention from an outage and
  routes the fix to the right owner without shell or restart instructions.
