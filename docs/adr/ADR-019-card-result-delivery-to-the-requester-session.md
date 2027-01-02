# ADR-019: Card result delivery to the requester's session

- **Status:** Accepted 2026-12-09.
  - **Amended 2027-01-01:** hub filings currently apply `from:hub`; non-hub filings apply the neutral `src:hub` label plus a private `issue_caller_links` row. The catalog label `verify:testbed` replaced the retired `test:tenant-a` label. The work steps below keep the wording accepted on 2026-12-09.
- **Changes:** the rule that a Control API `run-turn` never posts to a chat channel (`services/sidecar/src/handlers.js`, run-turn: `deliver: false`, message tool off). The change applies to one new rule only, `RESULT`.
- **Companions:** An issue / #1786 (dispatch grants), an issue (sweep credential), #849 (msteams conversation references), [ADR-017](ADR-017-tenant-a-is-the-feature-testbed.md).

## Context

A spoke's `main` hands engineering and reviewer work to card-dispatched runs: `POST /api/tenants/<slug>/runners {cardId}`. Since #1786, admission, the child run and the terminal `## REPORT` all work on persona-only spokes. EC acceptance on 2026-12-08 showed the remaining gap: **the result never reaches the person who asked.**

- The child's reply is stored on the card and in `directive.result.reply`. No parent session receives it ([delegation-tiers](https://github.com/your-org/packs-repo/blob/main/spoke-base/skills/delegation-tiers/SKILL.md)).
- The fast path could wake `main` with a `run-turn`, but by design that turn runs in a card session with `deliver: false` and no message tool. It cannot post to the requester's chat. On EC it also runs in `report` mode and cannot read Planka (#1490).
- `sessions_send` hand-offs to runtime specialists *do* return. OpenClaw runs the reply as a new turn in `main`'s original session, and that turn is delivered to its channel. Card dispatch has no equivalent.

EC main promised "I'll bring the result back here" and could not keep it. The interim fix (agent-packs #405) makes `main` stop promising and answer from the card on the person's next message.

## Decision

Deliver a card result as one bounded turn of the requester persona, **in the requester's own session**, with that session's normal channel delivery.

1. **Record the session at dispatch.** For a grant-backed card dispatch (#1786), the sidecar also forwards the plugin's in-process turn binding (`x-axle-turn`, the same trust anchor as `x-axle-agent`). The grant mint stores the requester session key with the run's report scope (`runner_report_scope`). The key must be `agent:<granted persona>:…`. Anything else is not stored, and the run falls back to the interim behavior. Grants are already off when exec could be on (#1786), so this capture is too.
2. **Wake on the terminal result.** When the run or child reaches `succeeded`, `failed` or `timed-out`, the Control API issues one `run-turn` with:
   - rule `RESULT`;
   - `agent` = the granted persona and `sessionKey` = the stored session;
   - a message carrying the card id, the state and the child's reply (truncated);
   - idempotency key `result-<runId>`, so the result is delivered at most once.
3. **Sidecar: deliver for `RESULT` only.** The sidecar sets `deliver: true` only when all of the following hold:
   - the rule is `RESULT`;
   - the directive carries a stored session;
   - that session already exists in the gateway session store (`sessionLookup`).

   The message tool stays off, so the turn can only answer into its own session. It cannot pick another target, start a conversation, or reach another channel. Every other rule keeps `deliver: false`.
4. **Bounds and refusals.** The following cases do not deliver; the result stays on the card and the interim behavior covers it:
   - the session is missing, archived or past a configurable window (default 24 h);
   - the requester session belongs to another persona or tenant;
   - the spoke is not opted in (`controlApi.resultDelivery`, off by default).

   Each attempt is audited as `result.delivered` or `result.delivery-refused`. A turn already in flight on that session defers the delivery; nothing is dropped silently.
5. **Voice.** The persona answers as itself, per its AGENTS.md (one voice, no hand-off talk). The message tells it that the person asked for this, so the reply is the requested follow-up and not an unsolicited post.

## Alternatives considered

- **B. Fixed-text post from the sidecar,** like the blocker status line: no model turn. Rejected as the default: it posts raw child output to the client and breaks the one-voice rule. It remains a fallback if `deliver: true` into a msteams session proves unreliable.
- **Fast path in `act` mode** (#1490 sweep credential): it wakes `main` in a card session that cannot reach the chat. #1490 is still needed for the hourly sweep, but it does not solve delivery.
- **A one-shot `user_cron` reminder set by `main` at dispatch** (no platform change; reminders already reach the person's Teams chat). Not chosen: it relies on the model to set it every time, a reminder the person did not ask for breaks the pack rule that reminders belong to the person, and it polls on a guess instead of firing on completion. Worth a quick Tenant A check as a stopgap if A slips.
- **Interim only** (agent-packs #405): honest, but the person has to ask.

## Consequences

- `run-turn` gains one rule that may deliver, bound to a session that the platform recorded from the plugin's in-process stamp, never from model or tool input.
- Teams delivery depends on the msteams plugin's stored conversation reference (#849) for that session. This must be verified before rollout.
- A spoke opts in.

## Delivery and verification

The work follows [`MAINTAINER.md`](../../MAINTAINER.md) and [ADR-017](ADR-017-tenant-a-is-the-feature-testbed.md):

1. The hub files one `from:hub` `feature` issue with the acceptance criteria below. The operator accepts this ADR on that issue. The Axle Maintainer then accepts the issue and dispatches the coding agent, which opens a draft pull request. The change touches `charts/axle-spoke` (red), so Casey merges it. The pull request carries `test:tenant-a` because the acceptance criteria name an Tenant A check.
2. **Tenant A verifies.** Tenant A adopts the `main` build that contains the merge, turns `controlApi.resultDelivery` on for its spoke, and runs the acceptance check in Tenant A's Teams. It posts the result on the standing testbed issue (#1708) and links it from the feature issue. Tenant A's `main` must hand engineering and reviewer work by card dispatch (`POST /runners {cardId}`), which is the route #1786 opened. Until it does, neither #1786 nor this ADR has an Tenant A check.
3. **Then the rest.** The Brightwire GCP canary soaks the build. Tenant D adopts only the exact build that passed at Tenant A, through its own fleet's `adopt-release`, and turns the flag on there.

Acceptance criteria (each is checked at Tenant A, in Teams):

- A person asks `main` for an engineering task in a Teams thread. `main` acknowledges and ends the turn. When the child finishes, the result arrives in that same thread as `main`'s reply, and nobody has to prompt for it. The same holds for a reviewer task.
- Two requests in two separate threads each receive their own result in their own thread.
- With `controlApi.resultDelivery` off, nothing is posted, and the audit log shows no `result.delivered`.
- If the recorded session is missing or past the window, delivery is refused and audited as `result.delivery-refused`, and the result stays on the card.
- Every other `run-turn` rule still runs with `deliver: false`, with tests.

Note (2026-12-25): since 2026-12-23 (pull requests #2792 and #2795) a live result is posted on the issue of the change itself. It is no longer posted on the standing testbed results issue (#1708) that step 2 names. The steps above are kept as they were accepted.

## Open questions (answered by the Tenant A check)

1. Does the gateway `agent` RPC with `deliver: true` and an existing msteams session key deliver into that same Teams conversation (DM and channel thread)?
2. What is the behavior when the person has since moved on in the same thread: deliver anyway (recommended) or require a quiet thread?
3. Is the default window 24 h, or the persona's `sessionIdleMinutes`?

## Implementation notes (2026-12-09)

The opt-in is the hub chart value `controlApi.resultDelivery` (off by default), rendered as `RESULT_DELIVERY` on the control-api Deployment. The requester session is the `session=` field on `x-axle-turn`, and it is stored only when it is `agent:<granted persona>:…`.
