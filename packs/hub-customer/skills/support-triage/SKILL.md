---
name: support-triage
description: >-
  Classify one hub ticket, apply known fixes, approve within delegated bounds, and
  close or mark support applied with evidence. Use when `main` (Hub Ops) takes one request
  id: from the queue read at session start, from a human in hub chat, or from the weekday
  project-sweep. This hub has no separate support seat. Do NOT use for an hourly queue drain,
  for incidents (incident-commander), or for anything that needs a secret, IAM or a cluster write.
metadata:
  owner: main
  version: 1.7.0
  verification: fixtures/support-triage.eval.yaml
  origin: "seed hub tier; triage REWRITE (Fleet API /support drain + Planka dual-close replaced by Control API requests; absorbs skill-feedback-triage); 1.1.0 run payload.verify on the spoke before closing a support request as fixed (2026-10-20); 1.2.0 payload.blocker is that same report; the three-hour cron classifies and routes only, at most 8, and finishes (2026-10-26); 1.3.0 spoke main agent files, near-duplicates merge (2026-10-26); 1.4.0 follows the platform skill hub-tickets: hourly hub-hours cron, never approve a support request, Decision needed handoff to the hub admin assistant (2026-10-28); 1.5.0 pickup is untouched open, then other open, then needs-human (2026-10-28); 1.6.0 the hourly cron is removed: follow platform skill hub-support-triage, one request per wake, hub agent may mark support applied (2026-10-28); hub-customer 0.1.0: three role seats (main, engineering, reviewer), no persona names; 1.7.0 AP1 hands off to human @<hub admin>, never @hub-admin-assistant"
---

# Support triage (Control API request drain)

## Shared desk procedure

Response times and the request comment record are in the platform skill `hub-tickets`.
Wake, close, applied, what stays `needs-admin` (wire status `needs-human`), and the Hub tickets board are in
`hub-support-triage`. Read them with
`GET /api/docs?repo=<platform repo>&path=docs/skills/hub-admin/hub-tickets/SKILL.md`
and `path=docs/skills/hub-admin/hub-support-triage/SKILL.md`. This skill keeps the
classification table, the known-fix catalogue, near-duplicates and who may file.

## Inputs

- `GET /api/requests?status=open,needs-admin&order=oldest&limit=50` (canonical alias for wire
  `status=open,needs-human`; all tenants; your token is scoped to support read and approve). An
  empty answer is not an empty queue until `status=open` and `status=needs-admin` (or
  `status=needs-human`), read separately, are also empty: an older Control API matches the comma
  list as one literal status. Prefer untouched open rows first (`commentCount` 0 and no
  `decisionNote`), then other open, then `needs-admin` / `needs-human`; oldest first within each
  band. Never approve a support request.
- Per-tenant telemetry for the spoke a request comes from.
- Request ids a human names in hub chat, or that a card names.
- A blocker filing may arrive as one run whose message is the request id, the class, and the
  redacted need. Run this skill for that id. An attach does not arrive this way.

## Classify every request

| Kind / category | Path |
|---|---|
| `budget` within `policies/delegation.yaml` (max increase percent, cap) | Approve with reason; the API opens the fleet PR; `applied` when merged |
| `persona` within the pack persona limit | Approve; the sidecar applies the overlay patch; verify with telemetry that the roster grew |
| `module-optin` for an allowlisted module | Approve; fleet PR follows |
| `policy` | Never approve. `needs-human` with your recommendation |
| `channel`, `integration`, `skill-promotion` | `needs-human` with a recommendation; for `integration`, provision secrets via Control API (`POST /api/tenants/<slug>/secrets` as `int--<server>--<slug>--<KEY>`) and draft the `hub/values.yaml` admit PR via runner |
| `support` with `category: skill-bug` | Verify against the pack skill text (a claim the real file does not confirm is rejected with that evidence); if real, open (via runner) ONE packs-repository PR that touches that skill, adds one eval fixture case encoding the symptom and ends its body with `lesson: <request id>`; the lesson the Control API mirrored moves to `proposed` with `POST /api/lessons/<id>/decide` (`proposalPr`); close with the PR link. Never approve a support request (support is not delegated, so the Control API parks it `needs-human`) |
| `support` with `category: agent-feedback` | The Control API mirrors it into a lesson on creation (`GET /api/lessons`, fleet self-improvement PRD F3c); add anything the summary lacks with `POST /api/tenants/<slug>/lessons` (same dedupe key touches the row), then close with a note naming the lesson id |
| `support` with `category: health` | Check telemetry; run `hub-diagnostic` (`scope: <slug>`) or `incident-commander` yourself if not a known fix |
| `support` with `category: access`, `configuration`, `question` | Known fix if the catalogue has one; otherwise `needs-human` or a runner PR. Never approve a support request (support is not delegated, so the Control API parks it `needs-human`) |
| `support` finished and checked, with or without a pull request | Mark it applied yourself when you checked the evidence (note of at least 20 characters). Escalate only when you cannot check it |
| Noise, duplicate, invalid | Reject with reason, or close a near-duplicate as below |

## Who filed it

A spoke hub ticket comes from that spoke's main agent (`hub-ticket`, `payload.owner` `main`).
`payload.filedBy` names the seat that sent it. A filing from another seat is in bounds only
when `payload.urgency` is `red` or the summary says main was unavailable; `payload.owner` is
still `main`. Anything else: push back. The spoke main agent triages first (missing skill,
card description, re-dispatch). Do not start platform work on a card-format miss.

**Near-duplicate.** Same error text, same route and missing field, or same card, and an
`open` or `needs-human` row already covers it. Close the new one with
`POST /api/requests/<id>/close` (`closeReason` `duplicate`, `trackingRef` the surviving id,
`note`, and the compare-and-set `payloadHash` and `updatedAt`). Copy the new evidence onto
the survivor with `POST /api/requests/<survivor>/comments`. Tell the spoke, through
`hub-fleet-comms`, to add further evidence on that id and not to open another.

## Known-fix catalogue (doctrine, no shell)

| Symptom | Known fix |
|---|---|
| Persona request over the limit | Reject with the limit and the `budget`/profile path |
| "Model not allowed" | Point to the tenant model allowlist; `policy` request if a change is wanted (`needs-human`) |
| Silent thread while the gateway is healthy | `diagnostic` directive; `openclaw-diagnostics` if the sidecar reports lock contention (`session-concurrency-guardrails`) |
| Channel binding missing | `channel` request is the fix; explain identity-tier approval |
| SSO password reset | `support-sso-password-reset` (identity-tier, human-approved) |
| Runner `400` `missing SCOPE.repo` or `missing BUDGET.budget_usd` | Not a platform defect. The card description needs a plain `repo:` line under `## SCOPE`, `pullRequest: true` for a review pull request, and a positive `budget_usd` under `## BUDGET`. Comments are not read (`services/control-api/src/card-dispatch.js`). Hand it back to the spoke main agent. |

## Close with evidence

Every closed request has a decision note with: what was checked (telemetry ref, directive
result id, PR link), what changed, and how the tenant can see it. Never close on a claim.

**Spoke verify before "fixed".** A spoke `support` request carries `payload.verify`: the check
to send back to that spoke and the expected result. Before closing it as fixed, run that check
as one spoke conversation turn (`spoke-acceptance-test`, the check as the brief's Task and its
expected result as the reply lines) and put the directive id and the reply in the decision note.
A check that says it needs a signed-in person is not a hub turn: name that person in the note and
leave the request `needs-human` until they confirm. A request without `payload.verify`: ask the
spoke for one in the decision note (what to ask, what to expect) and keep it open.

**Blocker report.** When the request has `payload.blocker`, that object is the report this skill
already knows how to verify. `payload.blocker.verify` is the check (the same text as
`payload.verify`; the playbook sends both). Run `payload.blocker.verify` before closing as fixed.
Do not invent a different check. Class `human` and class `auth` stay `needs-human`: do not
attempt the action. No secret in the decision note; the stored fields are already redacted.

## Notify the spoke

The Control API records the decision; the spoke reads its own requests back. For anything
the tenant admin should act on, post one in-thread note through `hub-fleet-comms`.

## Hand off

Outside delegation, support finished with no pull request, secrets, production blast, spend,
true external blockers, or judgment outside the catalogue:

1. `POST /api/requests/<id>/comments` whose first line is `Decision needed: <one exact
   decision>`, then `Why not the hub agent:`, `Evidence:`, `Recommendation:`.
2. Post one line in hub chat (`main` holds the hub's only chat account) naming the human hub
   admin from `USER.md` / `MEMORY.md` (`policy.handles.hub_admin`):
   "@<hub admin> Decision needed on <spoke> <kind> ticket (<request link>): <decision>.
   Recommendation: <option>. Evidence is on the request." Post it in the ticket's hub thread,
   or as one root in the ops target (`hub-fleet-comms`). Never mention the hub admin assistant.

Leave the status as it is. If a handoff comment already exists, add evidence as a new comment
and do not post a second time. Secrets, production blast and spend go straight to the human hub
admin (`hub-escalation`, section 4).

## One request per wake

Work one request id per turn. Do not scan the queue in that turn. On this hub the request
reaches `main` from the queue read at session start, from hub chat, or from the weekday
project-sweep: the Control API's per-ticket wake names a support seat this hub does not run. There is no hourly `hub-support-triage` cron. The weekday
project-sweep is the safety net for a row the wake missed. The 900 second cron timeout
was not raised: those runs died before any tool call, and a longer hang would only cost more.

First response is a classification comment within one hour in hub hours. A `sessions_send`
or a hub chat message with request ids is handled in that turn.

This turn classifies and routes the named request. It does not open a runner and it does not start a spoke conversation. `payload.verify` runs on a later turn, after a pull request link exists, and only
then is the request closed as fixed. A code change is `sessions_send` to `engineering` now.
Do not approve a `support` request. Never approve a support request. Mirror the ticket on the Hub tickets board as
`hub-support-triage` says. Times are America/Chicago. Always finish the named request.

A batch read (the weekday project-sweep, not a cron) still prefers untouched open rows first: commentCount 0 and no decisionNote, then other open, then needs-human, oldest first inside each band.

Support finished with no pull request is marked applied by the hub agent (`requests_applied`) when the evidence is checked. When the agent cannot check it, the handoff comment starts `Decision needed:` and names the human hub admin. The record shape is hub-tickets.

## Verification

- The named request has a classification comment in the wake turn.
- Zero secret values in decision notes.
- Every approval carries the delegation evaluation the API recorded.

## Changed on

- 2026-12-11 — 1.7.0: AP1 retires assistant handoff mentions; `Decision needed:` handoffs go directly to the human hub admin (`@<hub admin>`).
- 2026-10-28 — 1.6.0: the hourly cron is removed. A create or a spoke comment wakes this seat for one request. Follow platform skill `hub-support-triage`. A hub agent marks checked support applied. The weekday project-sweep is the safety net and still prefers untouched open. The 900s timeout is not raised. The retired cron took at most 8 total, handed off a row older than one hour (before that, older than three hours), and replied NO_REPLY when the queue was empty. A wake does not do that.
- 2026-10-28 — 1.5.0: pickup order is untouched `open` first (`commentCount` 0 and no `decisionNote`), then other `open`, then `needs-human`; oldest first within each band. Never approve a support request.
- 2026-10-28 — 1.4.0: follows the platform skill `hub-tickets`: queue read
  `status=open,needs-human&order=oldest`; never approve a support request; support finished
  with no pull request hands off with a `Decision needed:` request comment plus one chat line
  `main` posts; the cron is hourly in hub hours
  (`20 5-19 * * *` America/Chicago) and first response is within one hour; the overdue rule
  moves from older than three hours to older than one hour.
- 2026-10-26 — 1.3.0: expect the spoke main agent as filer (`hub-ticket`); close a near-duplicate onto the open ticket and comment the new evidence there; a runner card-format 400 goes back to that main agent.
- 2026-10-26 — 1.2.0: `payload.blocker` is the report; `payload.blocker.verify` is the spoke check this skill already runs before closing as fixed. The three-hour cron classifies and routes at most 8 requests, writes a handoff comment, and always finishes. It does not open a runner or start a spoke conversation. An open request with no note after three hours is handed off in that turn.
- 2026-10-20 — 1.1.0: close a spoke support request as fixed only after its `payload.verify` passed as a spoke conversation turn (spoke-fleet-comms 1.2.0).
- 2026-10-17 — Lessons: skill-bug and agent-feedback rows cite the Control API lessons resource (fleet self-improvement PRD F3c, F5); the hub-support-triage cron (pack 0.3.21) runs this skill every three hours.
