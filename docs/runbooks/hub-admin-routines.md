# Hub admin routines

| Field | Value |
|---|---|
| Decision | [ADR-015](../adr/ADR-015-hub-admin-routines-on-the-server.md), PRD [hub admin kit](../prd/hub-admin-kit.md) 6.3 and 7 |
| Code | `services/control-api/src/assistant-scheduler.js`; work rows in `mention-queue.js`; `tools/axle-assistant` |
| Values | axle-hub `controlApi.assistantScheduler.{enabled,mode,rule,repo,missAfterSeconds,missNotice}` (default off, shadow) |
| Needs | `controlApi.hubAdminPolicy.enabled` with a valid `policies/hub-admin.yaml`; the docs proxy serving the platform repo; for live, `mentionRouter` with the responders rule |

## What fires

Every `trigger: cron` routine in `docs/routines/hub-admin/` that `policy.routines.disabled` does not list. The schedule is `policy.routines.overrides.<name>.schedule`, else the routine's `schedule` (`policy.hours.day_start` becomes `M H * * 1-5` when `hours.weekdays_only`). The time zone is the routine's, usually `policy.hours.timezone`.

## Enable order on a hub

1. Merge and pin control-api, mcp-axle and the axle-hub chart from a `main` that has the scheduler. Pin is a separate fleet PR.
2. Policy on: `controlApi.hubAdminPolicy.enabled: true` with a valid `policies/hub-admin.yaml` ([hub admin policy](hub-admin-policy.md)).
3. **Shadow.** `controlApi.assistantScheduler: {enabled: true}` (mode defaults to `shadow`). For a week, compare the `routine.scheduled` audit rows (`shadow: true`) with the times the private schedules ran. Nothing wakes.
4. **One routine live.** Put every cron routine except `decisions-digest` in `policy.routines.disabled`, then set `mode: live`. For three mornings both the private digest and the hub digest post; compare. Then turn off the private digest (Grok Bot UI: the hub admin's step).
5. Remove `pr-cleanup` from `disabled`, then `thread-follow` (hubs that run it), one at a time, the same way.
6. Grok Bot's mention routine moves to the repo text ([grok-bot guide](../../tools/axle-assistant/guides/grok-bot.md)); the pull harness installs from the bootstrap ([kit install](hub-admin-kit-install.md)).

## Project loop rollout (axle#1344)

The project-loop change uses [unblock-pass](../routines/hub-admin/unblock-pass.md) hourly 24/7. Keep project-sweep, thread-follow, pr-cleanup, decisions-digest and openclaw-version-monitor disabled.

1. Land the approved plan and routine docs. Verify the current scheduler and responder ladder support axle.work.v1; queue work contains identifiers, not card text. Use the existing webhook rather than installing an unattended local privileged runner before kit S1/S3 acceptance.
2. Enable only unblock-pass live through a green fleet policy PR. It inventories gates and flags; every mutation still requires complete trusted edit provenance and pending-event visibility. Skip and flag missing proof. The unsupported card_events_pending proposal is not an available tool and filtered emptiness is not proof.
3. Observe a real scheduled hourly success with an off-hours-capable cron before merging axle#1345 or pinning agent-packs#358. Preserve board-profile role guards and tenant-membership-before-RED. Verify human-only/CODER_FAILED identifier-only delivery on a clearly labelled allowlisted test card, then clean up the test card without answering its mention.
4. Merge #358, update/rebase #359 preserving manifest changes and increasing versions, and pin the add-only Monday job while all daily jobs remain. Hold #362 ready and unmerged until scheduled hourly success, a live week without regression, a real scheduled Monday success and weekend red-delivery evidence are linked. A hand run is insufficient. Release/pin via green fleet PRs under Casey's approval gfxpjkfyg7b4m8jnmqr6ik19jw.

## Check

- Audit stream for the hub: `routine.scheduled` once per slot; `routine.claimed` and `routine.finished` with the responder; no `routine.missed` on a normal day.
- `mention_queue_list` with `responder` shows a routine row only when it is that responder's turn, with `kind: routine`, `routine`, `caps`.
- With missNotice enabled, a missed run posts `<routine> <date> was not run: no responder` (or `not claimed in time`) once in the ops channel.

## Rollback

For unblock-pass: add it to policy.routines.disabled; restore nothing else.

Per other routine: add it to `policy.routines.disabled` (fleet PR), and re-enable the private schedule if one was turned off. Whole scheduler: `mode: shadow` or `enabled: false`. Rows already queued finish or are marked missed; nothing else changes.

## Limits

- No retry inside a slot. A slot missed while the Control API was down for more than five minutes is not fired late.
- The poller refuses a capped routine on a harness with no `budgetFlag` (`cap_unsupported`) and releases the row to the next responder.
- One Control API replica. A second replica would depend on the post_id uniqueness to avoid double runs.

Coverage is hourly 24/7 including overnight, weekends and holidays. Immediate red delivery remains enabled; verify weekend evidence before cron removal.
