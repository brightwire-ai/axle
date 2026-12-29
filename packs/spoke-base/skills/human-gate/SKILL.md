---
name: human-gate
description: "Stage 7 of the spoke project workflow: move a card (or the EPIC) to Admin Review (legacy Human Review) or Blockers, write `## DECISION NEEDED` with question, options, recommendation, blast radius and spend so far, `@`-mention the named human so Planka e-mails them, wait on the card with a reminder cadence, record the decision on the EPIC and resume. Use when a project will cost more than estimated, before any customer-facing step (publish, send, deploy to production), when only a human can clear a blocker, when a reviewer escalates, or when the sweep flags stalled or over-estimate. Do NOT use as a progress update, to ask permission per card, or to route decisions through chat."
metadata:
  owner: axle-platform
  version: 1.3.1
  verification: fixtures/human-gate.eval.yaml
  origin: "new (spoke project workflow PRD v0.2 5.2 phase 7, 5.4, 5.6 rules HUMAN_NO_MENTION and HUMAN_WAIT, D2, D13; plan C03); 1.2.0 the hub also posts one Mattermost notice; 1.3.0 a Quick build's acceptance may be a chat reply, recorded unverified (lane D6); 1.3.1 AP1 hub notice mentions human @<hub admin> only, never @hub-admin-assistant"
---

# human-gate (stage 7)

Humans decide; they do not supervise. The workflow runs **unattended**, overnight included,
within budget, and a human enters the loop only through a card mention. Names of lists, fields,
shapes and tools are in `board-conventions`.

## When a gate is allowed

Exactly three reasons (D2), plus the two escalations that reduce to them:

1. The project will **cost more than estimated** (`window_spend_usd` over `estimate_usd`, or a
   card that cannot finish inside its budget; over `cap_usd` the sweep itself moves the EPIC).
2. A **customer-facing** step: publish to production, send to a customer, deploy to production,
   spend the tenant's money outside. A dev-site preview is not customer-facing and is not a gate.
3. A blocker **only a human can clear**: a credential or licence only they hold, an account
   action, a legal or contractual call, a scope fork with two viable and irreversible designs,
   a **missing Planka project** the board must go in (`board-conventions` section 0; personas
   never create projects).
4. A reviewer's `## REVIEW escalate`, or the third `changes` on one card.
5. The sweep's `stalled` or `over-estimate` finding on a card or the EPIC.

Not a gate: "phase done, continue?", "built X, please look", routine QA to Done, docs and wiki,
closeout steps, polish. Asking the human before each card is refused with one sentence; the human
is **not a mid-loop reviewer**. Anything else the human wants to know is on the board.

## Procedure

1. **Read the card** (`planka_get_card`) and the EPIC block for `human` (the **named human** for
   this project) and the spend figures. If `human` is empty, use the spoke's default named in
   `ENVIRONMENT.md` and note the gap for the retro.
2. **Choose the lane.** A decision the admin or human must make -> `Admin Review` (or legacy
   `Human Review` on unmigrated boards). A stop with a **named cause** that is **human-only**
   (licence key, account, contract) and no decision to make -> `Blockers` with a `## REPORT blocked`
   naming the cause and the mention; the card returns to `In Progress` when the cause is cleared on
   the card.
3. **Write `## DECISION NEEDED`** (`planka_create_comment`), one comment, with these lines:

   ```
   ## DECISION NEEDED
   question: the one decision, answerable in a sentence
   options: A …; B …; (C …) with consequences of each
   recommendation: the option you would take and why
   blast radius: who and what is affected, reversible or not, customer-facing or not
   spend so far: window spend vs estimate and cap; this card's spend
   @<human> please answer on this card; the loop resumes on your comment.
   ```

   The `@` **mention** of the named human is what e-mails them (Planka mention notification);
   an `Admin Review` (or legacy `Human Review`) card without a mention in its last comment is a sweep
   finding (`HUMAN_NO_MENTION`), so the mention is in the same comment, never separate.
4. **Move and label**: `planka_move_card` to `Admin Review` (falls back to `Human Review` on
   single-review legacy boards), `planka_add_label` `needs-admin` (legacy `needs-human` is also
   recognized; add `human-only` when explicit human approval is required and cannot be handled by
   routine auto mode), block `status: admin-review` (legacy `human-review` also accepted)
   (`planka_update_card`). For an EPIC-level decision the EPIC itself moves and its `status`
   becomes `admin-review`; work already `In Progress` finishes its card and no new card is
   dispatched until the decision.
5. **Wait on the card.** Do not poll in a loop. A spoke does not ask in chat. On the hub, the fronted
   seat also posts once, in the origin Mattermost thread, the blocker notice from
   `hub-operating-reference` (the human hub admin `maintainers` / `@<hub admin>`, never the hub admin
   assistant, what is blocked, what was tried, the one decision). The card is still the record. A
   spoke does not post that handle.
   That post is the one mention for this gate. A re-ping is at most once per working day, and the
   sweep reminder below does not add a second mention the same day. The 5-minute mention and
   report check and the hourly sweep wake you: `planka_list_mentions` and `planka_list_comments`
   show the human's answer. **Reminder cadence**: after M **business days** without an answer
   (M from the tenant policy, default 2) the sweep's `HUMAN_WAIT` turn posts one reminder with
   the same mention; after 2 M business days it posts the decision to the origin thread once (on
   a spoke, the only mid-loop chat line) and keeps waiting. Nobody decides for the human.
6. **Steer chat feedback to the card.** If the human answers in a chat thread or a DM, reply with
   one line asking them to **answer on the card** (link); the chat reply is not a decision:
   **only what they write on the card** enters the loop. This is how humans learn where the loop lives.
   One exception (spoke build lane D6): on the Quick track (one build card on the standing Builds
   board), the requester or the tenant approver may accept the result with a chat reply. Record it
   on the card with who replied, when, the exact commit and `acceptance: unverified (chat reply)`.
   It is not a decision, gates no merge or publish, and never answers a `## DECISION NEEDED`.
7. **Record and resume.** When the answer is on the card: `## REPORT qa` on the gate card quoting
   the decision (one line), **record the decision** in the EPIC `## STATUS` (date, decision,
   who), remove `needs-admin` (and legacy `needs-human` if present), set the block back (`status: executing` on the EPIC; the card's
   next state), move the card to `In Progress` (or `Done`, `Blockers`, or archive per the
   decision) and **resume** dispatch. A decision that changes the plan reopens P3 as a forked
   card (`fork_reason: kickback`).

## Tools this skill calls

`planka_get_card`, `planka_list_comments`, `planka_list_mentions`, `planka_create_comment`,
`planka_move_card`, `planka_add_label`, `planka_remove_label`, `planka_update_card`.

## `## STATE` fields this skill writes

| Card | Field | Value |
|---|---|---|
| gated card or EPIC | `status` | `admin-review` (legacy `human-review`) while waiting; the resumed state after |

## Rules

- One `## DECISION NEEDED` per decision; a second question is a second comment with its own
  mention, not an edit.
- Never a hostname, credential or customer content in the comment; link to the artefact.
- The requester or another human in chat is not the named human; the `human` on the EPIC decides,
  and a change of that name is itself a decision recorded on the EPIC.

## Verification

- Every card in `Admin Review` (or legacy `Human Review`) has `## DECISION NEEDED` with an `@`
  mention as its last non-human comment and the label `needs-admin` (or legacy `needs-human`, plus
  `human-only` when explicit human approval is required).
- Every resumed gate has the decision quoted on the gate card and dated in the EPIC `## STATUS`.
- No decision was taken from chat; the origin thread shows at most the reminder line.
- A Quick build accepted in chat has `acceptance: unverified (chat reply)` on its card, and no merge
  waited for it.
