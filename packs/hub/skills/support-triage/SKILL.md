---
name: support-triage
description: >-
  Work one hub ticket end to end per Sonya wake (create, spoke comment or main
  dispatch): classify, assess, write the fix via runner or edit, merge class a
  (yellow) on green checks, mark applied, get filing-spoke verification
  posted, then close. Follow hub-tickets and hub-support-triage; never approve
  support. Take untouched open first in batches, merge near-duplicates, and
  treat payload.blocker as the report from spoke main. Decision needed only
  for policy.escalation.ask_only_for items. Excludes hourly queue drains and
  Reliability incidents.
metadata:
  owner: sonya-support
  version: 2.1.0
  verification: fixtures/support-triage.eval.yaml
  origin: "seed hub tier; triage REWRITE (Fleet API /support drain + Planka dual-close replaced by Control API requests; absorbs skill-feedback-triage); 1.1.0 run payload.verify on the spoke before closing a support request as fixed (2026-10-20); 1.2.0 payload.blocker is that same report; the three-hour cron classifies and routes only, at most 8, and finishes (2026-10-26); 1.3.0 spoke main agent files, near-duplicates merge (2026-10-26); 1.4.0 follows the platform skill hub-tickets: hourly hub-hours cron, never approve a support request, Decision needed handoff to the hub admin assistant (2026-10-28); 1.5.0 pickup is untouched open, then other open, then needs-human (2026-10-28); 1.6.0 the hourly cron is removed: follow platform skill hub-support-triage, one request per wake, hub agent may mark support applied (2026-10-28); 2.0.0 one path in one turn: assess, write the fix, merge class a (yellow) on green checks, mark applied, spoke verification, close; push-back and hand-up are removed except for policy.escalation.ask_only_for items (2026-11-02); 2.1.0 AP1 hands off to human @<hub admin>, never @hub-admin-assistant"
---

# Support triage (one ticket, end to end)

## Shared desk procedure

Response times and the request comment record are in the platform skill `hub-tickets`.
Wake, close, applied, what stays `needs-admin` (wire status `needs-human`), and the Hub tickets board are in
`hub-support-triage`. Read them with
`GET /api/docs?repo=<platform repo>&path=docs/skills/hub-admin/hub-tickets/SKILL.md`
and `path=docs/skills/hub-admin/hub-support-triage/SKILL.md`. This skill keeps the
one-turn path, the classification table, the known-fix catalogue, near-duplicates
and who may file.

## One path, one turn

Every ticket that is not a hub-admin call follows ONE path, in the wake turn where
possible. Nothing the hub agent may do is pushed back to the spoke or handed up.

1. **Assess.** Classify (table below), read the evidence, check the telemetry for the
   spoke the request came from, and decide the fix.
2. **Write the fix.** Dispatch a coding runner (`POST /api/runners`, one PR that fixes
   the cause) or make the edit the known-fix catalogue names. Do not stop at a
   recommendation; a comment alone is not a fix.
3. **Merge.** Check the PR diff yourself, then approve and merge it when it is
   merge class a (yellow) and its checks are green — hub agents merge yellow PRs.
   A class a PR still waiting on the reviewer seat's review stays open on that
   review (owner below). A class b or core PR is not yours to merge: escalate the
   merge through `hub-escalation` and leave the ticket open on it.
4. **Mark applied.** Mark the request applied (`requests_applied`) yourself with the
   evidence note (below). Support finished with no pull request is applied the same
   way once you have checked the evidence.
5. **Spoke verify.** Ask the filing spoke agent to run `payload.verify` as one
   verification turn on that spoke and post the result back on the ticket
   (`spoke-acceptance-test`).
6. **Close.** Close the request with the evidence note: what was checked, what
   changed, the PR link, and the spoke verification reply.

A support request is never approved: the approve action is for delegated approvals
(`budget`, `persona`, `module-optin`, `seat-activation` inside `policies/delegation.yaml`).
A finished support request is marked applied and closed, not parked. Never approve
a support request; finish it.

## Inputs

- `GET /api/requests?status=open,needs-admin&order=oldest&limit=50` (canonical alias for wire
  `status=open,needs-human`; all tenants; your token is scoped to support read and approve). An
  empty answer is not an empty queue until `status=open` and `status=needs-admin` (or
  `status=needs-human`), read separately, are also empty: an older Control API matches the comma
  list as one literal status. Prefer untouched open rows first (`commentCount` 0 and no
  `decisionNote`), then other open, then `needs-admin` / `needs-human`; oldest first within each
  band.
- Per-tenant telemetry for the spoke a request comes from.
- `sessions_send` from `main` naming request ids.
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
| `support` with `category: skill-bug` | Verify against the pack skill text (a claim the real file does not confirm is rejected with that evidence); if real, open (via runner) ONE packs-repository PR that touches that skill, adds one eval fixture case encoding the symptom and ends its body with `lesson: <request id>`; the lesson the Control API mirrored moves to `proposed` with `POST /api/lessons/<id>/decide` (`proposalPr`). Then the one path: merge the PR when it is class a and its checks are green, mark the request applied, spoke verify, close with the PR link |
| `support` with `category: agent-feedback` | The Control API mirrors it into a lesson on creation (`GET /api/lessons`, fleet self-improvement PRD F3c); add anything the summary lacks with `POST /api/tenants/<slug>/lessons` (same dedupe key touches the row), then close with a note naming the lesson id |
| `support` with `category: health` | Check telemetry; apply the known fix if the catalogue has one; otherwise hand the package to `mateo-reliability` in this turn and leave the ticket open on that diagnosis (owner `mateo-reliability`, next step the diagnosis result) |
| `support` with `category: access`, `configuration`, `question` | Known fix if the catalogue has one; otherwise write the fix now: dispatch the runner PR (or the edit) in this turn, then merge class a on green checks, mark applied, spoke verify, close. A runner card-format miss is the one exception (known-fix catalogue) |
| `support` finished and checked, with or without a pull request | Mark it applied yourself when you checked the evidence (note of at least 20 characters). Leave it open on the missing check when you cannot check it; escalate only for an ask_only_for item |
| Noise, duplicate, invalid | Reject with reason, or close a near-duplicate as below |

## Who filed it

A spoke hub ticket comes from that spoke's main agent (`hub-ticket`, `payload.owner` `main`).
`payload.filedBy` names the seat that sent it. A filing from another seat is worked, not
pushed back: `payload.owner` is still `main`, so run the one path on it in this turn and tell
the spoke, through `hub-fleet-comms`, that its main agent files and triages first (missing
skill, card description, re-dispatch). Do not start platform work on a card-format miss; that
one goes back with its exact fix (known-fix catalogue).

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
| Silent thread while the gateway is healthy | `diagnostic` directive; hand to Reliability if the sidecar reports lock contention (`session-concurrency-guardrails`) |
| Channel binding missing | `channel` request is the fix; explain identity-tier approval |
| SSO password reset | `support-sso-password-reset` (identity-tier, human-approved) |
| Runner `400` `missing SCOPE.repo` or `missing BUDGET.budget_usd` | Not a platform defect. The card description needs a plain `repo:` line under `## SCOPE`, `pullRequest: true` for a review pull request, and a positive `budget_usd` under `## BUDGET`. Comments are not read (`services/control-api/src/card-dispatch.js`). Hand it back to the spoke main agent with that exact fix as the comment, leave the ticket open with the spoke main agent as owner and the card re-dispatch as the next step, and say so through `hub-fleet-comms`. |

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

## Every open ticket has an owner and a next step

A ticket this turn does not close still ends the turn with one comment naming its **owner**
(a hub seat, the human hub admin, or the spoke's main agent) and one **concrete next
step** (the pending review, the class b merge, the spoke verification reply, the card
re-dispatch, the diagnosis, the decision). A ticket left open with neither is not finished;
the wake turn always leaves one. A handoff comment satisfies this when it names the human
hub admin and the exact decision.

## Notify the spoke

The Control API records the decision; the spoke reads its own requests back. For anything
the tenant admin should act on, post one in-thread note through `hub-fleet-comms`. The
verification ask (step 5) is that note: name the request id, the check to run, and the
expected result, and ask the filing spoke agent to post the result back on the ticket.

## Hand off (ask_only_for only)

The only hand-ups left are `policy.escalation.ask_only_for` items: cost, platform
trade-offs, publish, secrets, IAM or tool grants, deletes. Everything else — a fix you can
write, a class a merge on green checks, marking applied, closing — is done in this turn and
never pushed back to the spoke or handed up.

For one of those items:

1. `POST /api/requests/<id>/comments` whose first line is `Decision needed: <one exact
   decision>`, then `Why not the hub agent:`, `Evidence:`, `Recommendation:`.
2. `sessions_send` `main` one line for hub chat naming the human hub admin
   (`policy.handles.hub_admin` / operator in `MEMORY.md`): "@<hub admin> Decision needed on
   <spoke> <kind> ticket (<request link>): <decision>. Recommendation: <option>. Evidence is
   on the request." `main` posts it in the ticket's hub thread, or as one root in the
   approvals channel. Never mention the hub admin assistant.

Leave the status as it is: the handoff comment is the owner (human hub admin) and the
next step (the decision). If a handoff comment already exists, add evidence as a new comment
and do not send a second packet. Keep `sessions_send` to `main` with the SOUL.md package for
secrets, production blast and spend.

## One request per wake

A create or a spoke comment wakes this seat for one request id. Work that id. Do not scan
the queue in that turn. There is no hourly `hub-support-triage` cron. The weekday
project-sweep is the safety net for a row the wake missed. The 900 second cron timeout
was not raised: those runs died before any tool call, and a longer hang would only cost more.

First response is a classification comment within one hour in hub hours. A `sessions_send`
from `main` with request ids is handled in that turn.

This turn works the named request end to end: it assesses, dispatches the runner, merges
the class a PR when its checks are green, marks the request applied, runs the spoke
verification turn and closes. A code change is no longer a `sessions_send` to `engineering`
hand-off; the runner is dispatched from this turn (a large change may still be routed to
`engineering` with the ticket left open on it: owner `engineering`, next step the PR).
Do not approve a `support` request. Never approve a support request. Mirror the ticket on the Hub tickets board as
`hub-support-triage` says. Times are America/Chicago. Always finish the named request.

A batch read (the weekday project-sweep, not a cron) still prefers untouched open rows first: commentCount 0 and no decisionNote, then other open, then needs-human, oldest first inside each band.

Support finished with no pull request is marked applied by the hub agent (`requests_applied`) when the evidence is checked. When the agent cannot check it, the request stays open on the missing check (owner the filing spoke agent, next step the verification reply); the handoff comment starts `Decision needed:` and names the human hub admin only for an ask_only_for item. The record shape is hub-tickets.

## Verification

- The named request has a classification comment in the wake turn.
- Zero secret values in decision notes.
- Every approval carries the delegation evaluation the API recorded.
- Every request left open names an owner and one concrete next step.

## Changed on

- 2026-12-11 — 2.1.0: AP1 retires assistant handoff mentions; `Decision needed:` hand-ups go directly to the human hub admin (`@<hub admin>`), never the hub admin assistant.
- 2026-11-02 — 2.0.0: one path in one turn. Assess, write the fix (dispatch a runner or edit), merge the pull request when it is merge class a (yellow) and checks are green, mark the request applied, ask the filing spoke agent to run a verification turn and post the result back, close. The push-back-to-spoke and hand-up-by-default triage desk is removed: a filing from another seat is worked, not pushed back, and "support was not approved" is not an outcome. `Decision needed:` hand-ups stay only for `policy.escalation.ask_only_for` items (cost, platform trade-offs, publish, secrets, IAM or tool grants, deletes); a class b or core merge goes through `hub-escalation`. Every open ticket ends its turn with an owner and a concrete next step. This replaces the retired 1.2–1.6 rule that a triage turn "does not open a runner and does not start a spoke conversation" and routed code changes to `engineering` — this turn opens the runner and runs the spoke verification itself.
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
