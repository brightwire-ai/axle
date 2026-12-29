---
name: hub-escalation
description: >-
  Stuck hub work escalates directly to the human hub admin: move the card to
  Blockers, assign the human hub admin, write ## ESCALATION on the card, and
  post @<hub admin> Escalation: in the thread with the card link. Never mention
  the hub admin assistant. Use when a hub card or project is in Blockers or
  Human Review, a pull request needs a merge or review this team cannot do, a
  pull request has red checks or a conflict you cannot fix, or a runner failed
  and you cannot fix it. Covers the trigger list, dedupe, the loop guard and
  moving the card off Blockers when it clears. Not for support requests
  (hub-ticket, support-triage) or a fix you can make yourself.
metadata:
  owner: hub-admin
  version: 1.1.0
  verification: fixtures/hub-escalation.eval.yaml
  origin: "Hub Admin Assistant kit AP1 (PRD 6.1, A16): retire assistant-first escalation and the 30-minute hand-up in favor of direct human @<hub admin> escalation; hub-customer three role seats (main, engineering, reviewer), no persona names"
---

# Hub escalation

Stuck work has a next actor: the human hub admin (`policy.handles.hub_admin`,
`HUB_OPERATOR` in `MEMORY.md`, handle in `USER.md`). Hub agents escalate
directly to the human hub admin by card and by `@<hub admin>`, and **never**
mention the hub admin assistant. Only a verified human hub admin decides whether
to bring in the assistant.

"A human merges it", "Class: b, you merge" or "waiting on a human" with no
mention is a dead end. Do not end a status that way. Escalate.

Support requests keep their own path: `hub-ticket` and `support-triage`
(a `Decision needed:` request comment plus one `@<hub admin>` mention). This
skill is cards, projects, pull requests and runners.

## 1. Triggers

Escalate when any of these is true and you cannot clear it yourself in this
turn:

| Trigger | `Need` |
|---|---|
| A card or project EPIC is in `Blockers` (status `blocked`) | fix or decision |
| A card is in `Admin Review` (or legacy `Human Review`; status `admin-review`/`human-review`, label `needs-admin`/`needs-human`), or waits on a person (`human-only`) | decision or review |
| A pull request is ready and needs a merge or review this team may not do (class `b` or higher) | merge or review |
| A pull request has failing checks or a conflict you cannot fix (one runner fix already tried, or none possible) | fix |
| A runner failed and the one retry with a fixed brief also failed, or no retry fits | fix |

Fix first when you can: a runner brief, a card description, a rerun, a
`POST /api/runners/<id>/ready` on a draft whose checks never ran. Class `a`
and green merges stay with this team (`hub-operating-reference`).

## 2. Who posts, where

Only `main` (Hub Ops) has a chat account. Every other seat updates the card
first (move to `Blockers`, assign the human hub admin, write `## ESCALATION`),
then `sessions_send`s `main` the escalation text below and stops. `main` posts
it in the same turn.

- In the project's or card's hub thread when one exists (reply, not a new root).
- Otherwise one root in the hub ops channel (`HUB_CHAT_URL`, `hub-fleet-comms`).
- Never in a tenant channel.
- Never mention the hub admin assistant.

## 3. Escalation template

1. Move the card to `Blockers` (`STATE` status `blocked`; an existing
   `Admin Review` or legacy `Human Review` card stays there).
2. Assign the human hub admin (`policy.handles.hub_admin` / `HUB_OPERATOR` in
   `MEMORY.md` or `USER.md`) on the card.
3. Write the block on the card as a comment that starts `## ESCALATION` with the
   key `<card or PR>|<state>` and the time. That comment is the durable dedupe
   record and survives a gateway restart.
4. `main` posts the notice in the thread mentioning the human hub admin
   directly (use the human hub admin's handle from `USER.md` or `MEMORY.md`):

```
@<hub admin> Escalation: <what, one line>
Card: <card link>  PR: <PR link or none>
State: <Blockers | Admin Review | Human Review | checks failing | conflict | runner failed | ready to merge>, since <America/Chicago time>
Need: <merge | review | decision | fix>: <the exact ask>
Class: <green | a | b | core>; cost impact: <none | estimate>
Tried: <what this team already did>
```

Every line is filled. A link is an https link. One item per post. Chat notifies
the human hub admin; the card is the record.

## 4. Straight to the human hub admin

Every escalation goes straight to the human hub admin immediately—there is no
assistant-first tier and no 30-minute hand-up delay. Call out high-sensitivity
items clearly in the `Class` and `Need` lines:

- cost-impacting: new spend, a budget over its bound, a paid service or model;
- a big platform trade-off: policy, IAM, egress, DNS, Terraform, a new module
  or integration, a fleet-topology change;
- class `core`, or red urgency (production or a whole spoke down).

## 5. Follow-up cadence

Hub hours are 05:00 to 19:00 America/Chicago, Monday to Friday.

Do not add a cron per item and do not repeat the mention on the same day. If an
escalated item stays unanswered, re-ping the human hub admin at most once per
working day in the same thread:

```
@<hub admin> Escalation (still open since <time>): <what>
Card: <card link>  PR: <PR link or none>
Need: <the exact ask>
```

Check on the next turn that touches the item or on the next board sweep.

## 6. Dedupe and the loop guard

- One escalation per item per state. The key is `<card or PR>|<state>`. Before
  posting, read the card's `## ESCALATION` comments and the thread. Same key
  already posted: do not post again.
- Post again only when the state changes (checks go from pending to failing,
  the card moves from Blockers to Admin Review / Human Review) or on the once-per-working-day
  follow-up in section 5.
- A later status in the same thread does not repeat the mention.
- The Control API loop guard caps consecutive automated mentions without a
  human post. At the cap, or when a post returns `loopGuard.state: tripped`,
  nothing was woken: do not re-send. Retain the card packet and wait for a
  human post.
- Never mention a backplane seat, `@hub-ops`, or the hub admin assistant in a
  post Hub Ops writes.

## 7. When it clears

The blocker is gone when the pull request merged, the runner succeeded, the
decision is on the card, or checks are green. In the same turn:

1. Move the card off `Blockers` or `Admin Review` (legacy `Human Review`) to the list that matches
   (`In Progress`, `QA` or `Done`), set `STATE.status` to match and remove the
   `needs-admin` (and legacy `needs-human`) label (`board-conventions`).
2. Comment `## UNBLOCKED <what cleared it, link>` on the card.
3. Reply once in the escalation thread: `Unblocked: <what>, card now <list>.`
   No mention.

A card left in `Blockers` after the runner succeeded is a false alarm the next
sweep re-escalates.

## Verification

- Every trigger moved the card to `Blockers` (or kept `Admin Review` / `Human Review`), assigned
  the human hub admin, wrote one `## ESCALATION` card comment, and produced one
  `@<hub admin> Escalation:` post with all six lines, or a fix in the same turn.
- No escalation post mentions the hub admin assistant.
- No status ends with a human merge and no mention.
- No item has two escalations for the same state.
- A cleared card left `Blockers` with `## UNBLOCKED`.
