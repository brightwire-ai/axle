# Continuous hub project driver

The trusted routine is `docs/routines/hub-admin/project-driver.md`. Enable it with
`policy.routines.overrides.project-driver.schedule: "*/15 * * * *"`, leave it out
of `routines.disabled`, and disable the replaced `unblock-pass` slot. The routine
pins America/Chicago and runs all hours. Do not set dollar caps on either routine;
telemetry, per-seat spend tags and routine/event audit records remain enabled.

The existing live assistant scheduler evaluates an identifier-only `axle.work.v1`
routine row every 15 minutes. Before that row is enqueued, Control API
fingerprints In Progress from the Planka board-summary cache (a summary read
in the last minute, otherwise a fresh read, with the 15-minute coverage cache
when the read does not finish). The fingerprint is card id, list, updatedAt,
latest comment id, linked open PR head SHA and check conclusion, and open
question-intent state. No model call.

An unchanged fingerprint with no card newly past 30 minutes of substantive
progress is handled in the API. The queue row is already `handled` with
`ack_kind` `skipped_unchanged`, the audit event is `skipped_unchanged`, and
the assistant is not woken. A read failure audits
`driver.slot.inventory_unavailable` and leaves the slot unqueued. The next
slot tries again. It is not marked unchanged.

A real change enqueues the row with `caps.changedCardIds` only. The assistant
acts on those ids and still writes a current-run coverage row for every In
Progress card, copying the prior row for ids outside the delta. Handled stays
409 `driver_coverage_incomplete` or 503 `driver_inventory_unavailable`.
Successful handled, including a `card.stall`, `check-run.failure` or
`pr.green` event, stores `driver.slot.accepted` so the pass's own bookkeeping
is the next baseline.

`policy.routines.overrides.project-driver.assistant_wakes_per_day` caps
scheduled assistant wakes per America/Chicago day (default 12, 0 through 96).
Past the cap the slot is `skipped_cap` and the baseline does not move. Event
wakes and mentions are not counted. This does not add a dollar cap.

An idle day, fingerprint stable and no new 30-minute crossing, wakes the
assistant 0 times. The cap is the ceiling for days that keep changing, not a
quota. A still-active full pass prevents another full pass from dispatching;
the next slot reconciles overflow. `routine.scheduled` is a wake.
`skipped_unchanged`, `skipped_cap`, `routine.deferred`, `routine.missed` and
mention-queue state show the slots that did not run the assistant. Scheduling
alone is not proof that a card advanced.

Card stalls use the existing watchdog event path. Every minute the Control API
observes checks on open, non-draft PRs linked to allowlisted hub cards, queuing
`check-run.failure` or `pr.green` with a stable repo/PR/head/state id. These are
observation-driven wakes with up to one polling interval of detection latency,
not GitHub webhook deliveries. Network errors and pending/empty checks never
produce green. The focused responder re-reads the exact head and required merge
gate; a green wake grants no merge authority. Closed/foreign cards are excluded.

## Unit 8 read

`planka_card_event_visibility(cardId, decisionAnchor)` is an allowlisted hub-admin
read, scoped by the same card/project checks as other Planka tools. decisionAnchor
is an existing decision comment id, or a timestamp within this card's lifetime.
The read grants no writes and does not decide whether the anchor approved scope.

The server enumerates all non-handled card rows in mention_queue and every
queued/dispatched run-turn/run-subagent directive for that card in a single SQL
snapshot, without responder filtering or a page limit. Coalesced event ids are
expanded. Only successful enumeration of both sources yields `complete`;
unavailable sources or an unresolved anchor yield `unknown`. There is no filtered
query surface on this read. An explicitly cross-source empty union is valid.

Editor history unions fully paginated card actions, comments (including edited
timestamps), and authenticated Planka card/comment webhook editor attribution.
Planka activity does not log every description edit, and this installation may
not have Planka push configured. If a post-anchor description update cannot be
attributed from activity or a recorded delivery, provenance is `insufficient`.
Do not infer description authorship from board membership or a generic last-comment
rule. Planka writes commentsTotal just after comment creation. The read identifies
that counter touch only within 10 ms of the newest unedited, attributed comment,
with the complete comment count matching commentsTotal, no intervening card activity,
and an identical second full-card snapshot. The result includes revisionAttribution
with the comment id, actor, delta and stable-snapshot evidence. Later/unmatched edits,
unknown actors, count mismatches and concurrent field changes still fail closed.
This is bounded counter-touch attribution, not historical description auditing;
consumers still verify the current content against the exact approved scope.
Unrecognized actors yield `unauthorized`. Historical gaps are not backfilled or
silently trusted: the focused driver records the exact missing approval/editor
question for Casey. An anchor at or after the current card revision needs no
pre-anchor editor reconstruction; the consumer still verifies its approved scope.

Before a move the consumer must require complete visibility and authorized
provenance, reconcile other active events/jobs, and immediately re-read card
revision and evidence. This is observation, not an atomic card lock or a bypass
of required checks. Normal typing, authority and audit rules still apply.

## Driver-only policy exceptions

Fleet conventions project_driver_24x7, project_driver_one_question_per_card and
project_driver_multi_card_orchestration make the user's driver authorization
explicit. Ordinary hours, follow-up reply counts and one-card seat-turn limits
do not stop the driver from reconciling every active card or asking its one
specific missing-fact question. Other routines keep their general limits.
Saved questions from older actors can be preserved as verified source pointers
by the current driver; that never grants approval or editor trust to the source.

## Completion accounting

A scheduled project-driver cannot be marked handled until the server has a
current board inventory and a current-run JSON coverage row for every current
In Progress card. The inventory read is bounded and retried. A summary cached
from a successful read in this process can confirm coverage when a reread is
slow or fails. A read failure by itself is not incomplete coverage. The
standing Project sweep ledger must match
its saved purpose, and each shard is authored as the configured hub admin,
headed `## SWEEP DRIVER`, and tagged `hub-project-driver-coverage.v1`, exact
run_id and slot. Rows require card_id, explicit owner and concrete next_action.
An unowned card goes to main for triage; excluded work has an external-owner
hold and no operational action. Counts alone do not satisfy the check.

Missing rows, invalid owners/actions, unavailable ledger history, or ambiguous
ledger identity return 409 driver_coverage_incomplete before queue mutation.
An inventory read that times out or fails returns 503
driver_inventory_unavailable and does not reject coverage a fresh cached board
summary already confirmed. Fill missing rows from a completed read, or retry
handled after a read failure, in the same run. Successful validation emits
`driver.coverage.verified` with required/covered counts and ledger comment ids.
Each row also needs outcome evidence: a current card-bound runner/directive,
substantive trusted card progress within 30 minutes, or an actual saved specific
Casey question. Explicit EC exclusions, EPICs with open children, the enabled
nightly cleanup tracker and genuinely new cards have narrow evidence types.
Future triage promises, old owner names, SWEEP comments and updatedAt counter
bumps cannot satisfy stale-card liveness. Core-merge ledger intent is rejected.
The responder still reconciles whether a saved question was answered and whether
a progress report actually describes substantive work; syntax is not authority.

This accounting check grants no mutation authority and cannot validate the
substance of arbitrary prose; scope, provenance, jobs and checks remain separate.

## Durable missing-fact questions

Enable `policy.conventions.project_driver_question_relay: true` only with a
compatible controller runtime. The trusted routine v1.5 specifies explicit
`delivery: controller` comments and `question_intent` evidence. The executor
creates the intent on the owning card; the controller delivers it using existing
Mattermost credentials after checking claim ownership, source author, scope and
hub-team destination. Ordinary card comments never cause relay posts.

`project_driver_questions` persists one outstanding fact per card with IDs and a
message hash, not message text or credentials. Registration does not prove
success: pending and uncertain delivery block completion. SQL compare-and-set
claims and Mattermost receipt props prevent duplicate sends across restarts or
replicas. A timeout can only reconcile a receipt, never blindly resend. Existing
origin threads are read for receipts; new ops roots also check the latest 200
channel posts. A missing receipt stays uncertain for operator investigation,
including when it aged out of that bounded reconciliation window.
`driver.question.intent` and `driver.question.delivered` audits retain card,
comment, work and post/thread IDs. They contain no raw question text or secrets.
Changing a fact requires an actual Casey answer in the saved thread; it grants
no execution authority. Disabling the convention stops delivery without deleting
receipts; disabling project-driver stops the relay too.

## Rollout evidence

Land tested runtime/MCP code, release signed images and the hub pack, then pin
exact digests in the hub fleet values. Confirm Argo hub and hub-agents are
Synced/Healthy. Observe a real scheduled project-driver row being claimed and
handled, with a card action or an exact persisted outstanding question, and record
its slot, queue/run id, card evidence and spend on the rollout card. A green
local test, healthy pod or queued row alone is insufficient.

Disable project-driver in routines.disabled to stop both scheduled passes and
PR check observations. Keep Monday housekeeping and nightly PR cleanup as
hygiene only. Revert pins with a reviewed green PR; never patch live secrets or
bypass a required check to finish rollout.
