# Hub ticket loop: plan

Status: phase 1 in this change (2026-12-16). Owner: hub admin assistant. Tracking issue: brightwire-ai/axle#2349.

## 1. Problem

A spoke seat that gets stuck should reach a fix without a person in the loop, except for a short list of hard limits. On the Brightwire hub in the 14 days to 2026-12-16 it did not:

| Measure (35 support and budget tickets, 2026-12-02 to 2026-12-16) | Value |
|---|---|
| Time from create to the first hub-agent comment | median 5 min, p90 9 min, max 12 min |
| Tickets in a terminal state (closed, applied, rejected) | 14 of 35 (40%) |
| Tickets parked `needs-human` | 12 of 35 (34%) |
| Of those, parked by the regex gap line (`Gap: park ...`) | 10 of 12 (8 `secret`, 1 `delete`, 1 `spend`) |
| Tickets still `open` after a queued runner or a dated `Next:` passed | 10, the oldest 14 days |
| Tickets carrying `payload.blocker` (spoke blocker loop) | 2 of 35 |
| Open plus needs-human backlog on the hub, all spokes | 86, 53 of them older than 30 days |

Pickup is fast. Everything after pickup is where the loop breaks.

## 2. Root causes

1. **Spokes do not file.** `blockerLoop.enabled` defaults to false and no spoke turns it on, so the `blocker-playbook` skill is inert on every seat. A stuck seat follows `spoke-fleet-comms`: tell the person and stop. The thread goes quiet with no ticket. Spoke seats also carry stale capability notes in memory (a seat believed it was read-only on GitHub when its writes worked) and no base skill names the hub repo write routes, so seats assume they cannot act and give up.
2. **The gap line over-parks.** `support-gap.js` matches words, not asks. "token", "IAM", "app-permission", "delete" or "budget" anywhere in a long blocker report parks the row, and payloads over 8000 characters park as `unclassified`. The wake tells the triage seat "Follow the Gap line. Do not reclassify it", so a false positive cannot be corrected by the hub agent. Examples: a request to file an upstream feature request parked as `delete`; a request to file one backlog issue parked as `secret`.
3. **Parks skip the hub admin assistant.** Under AX3 (`assistantKit.humanEscalation: true`) a `Decision needed:` handoff posts a human alert ("Review in Hub Pulse") and does not queue the assistant. Every park lands on the person.
4. **No follow-through.** The ticket wake fires on create and on a comment only. When the triage seat queues a runner and writes "Next: ... by 09:45", nothing wakes it at 09:45 or when the runner ends. The weekday 04:30 project sweep is the only safety net.
5. **No terminal path to the maintainers.** Filing a platform GitHub issue and closing `tracked_elsewhere` exists in the skill, but nothing pushes a stale ticket onto that path, so 8 of 35 used it.
6. **The Control API protocol exists but spokes are not taught it.** Spoke to hub is `POST /api/tenants/<slug>/requests`; the hub answers with request comments and state; the owning spoke can read and comment on its own ticket (`GET|POST /api/tenants/<slug>/requests/<id>/comments`); a hub comment or close resumes the filing session through the blocker callback. In practice: the spoke `hub-ticket` skill said a spoke token cannot comment (it can) and that `/hub-repo` is read-only (comment and label writes landed in axle#2346), and it had no step to read the hub's answer back. Spokes commented on 3 of 35 tickets, and the push path (blocker resume) never ran because the loop was off. The spoke chart also never wrote `blocker-loop.settings.json`, so the skill would have stayed off even with the flag on.

## 3. Target loop

1. A spoke seat is blocked: classify, retry once, tell main, main files one ticket with `payload.blocker` (`blocker-playbook`, loop on).
2. The hub triage seat is woken within minutes, decides inside its authority, fixes and verifies, and closes or marks applied. The spoke session is resumed with the result (blocker callback).
3. If the ticket goes quiet, the follow-up timer wakes the triage seat (up to 3 times, every 4 idle hours).
4. Anything the triage seat may not decide goes to the hub admin assistant as one `Decision needed:` packet. The assistant decides. Only a hard limit goes on to the person.
5. If the assistant cannot resolve it and it needs a code change, one platform GitHub issue is filed and the ticket closes `tracked_elsewhere`. The maintainer spoke works the issue; issue-follow relays the fix back.

## 4. Decision authority

| Tier | Who | Decides |
|---|---|---|
| 1 | Hub triage seat (default) | Known fixes, configuration, pack and pin updates, read-only capabilities, duplicates, tracked-elsewhere closes, filing a platform issue, coder dispatch inside runner bounds |
| 2 | Hub admin assistant | Every `Gap: park` row and `Decision needed:` packet, including false positives, green-check merges, tool grants inside an existing governed server, spoke cross-reads, whether a ticket becomes a platform issue |
| 3 | Person | Hard limits only: a secret value or credential, an IAM or app-permission grant, new spend, a Terraform apply, a production publish, a destructive delete |

## 5. Changes

### Phase 1 (this change, platform)

- `services/control-api/src/ticket-followup.js`: a deterministic timer, no model, off by default (`controlApi.ticketFollowup.enabled`). An `open` row idle `idleHours` gets a follow-up wake (`Event: followup`, keys `fu1`..`fu3`). After the last one, one `Follow-up escalation:` comment and one hub-admin-assistant queue row. A `needs-human` row idle `needsHumanIdleHours` gets at most `maxReminders` reminders to the assistant. At most `maxPerRun` actions per pass, a 30-day lookback, and id and slug exclusions.
- `controlApi.ticketEscalation: assistant`: ticket handoffs queue the hub admin assistant even under AX3; no human chat alert for them. Default unchanged.
- The ticket wake tells the seat to end each turn with a terminal state or a dated `Next:`, and that a park goes to the assistant. Follow-up wakes carry the close-or-file-an-issue instructions.
- The gap classifier scans up to 32000 characters before it parks a row as `unclassified` (was 8000). Risk words are still scanned over the whole text.
- `hub-support-triage`: decision authority, follow-up wake, park routed to the assistant.
- axle-spoke chart writes `blocker-loop.settings.json` from `blockerLoop.enabled` into every persona workspace.
- spoke-base 0.4.111, `hub-ticket` 1.1.0: the owning spoke comments on and follows its own ticket through the Control API routes (read status and comments, retest on applied, comment "still blocked" instead of re-filing, close the loop in the original thread); hub-repo comment and label routes; **re-verify before "can't"**: probe a capability once in the turn before reporting it missing, and overwrite stale capability notes with the dated result.

### Phase 1 (deployment)

- Hub: pin the control-api image and chart with this change, set `ticketEscalation: assistant` and `ticketFollowup.enabled: true`.
- Spokes: `blockerLoop.enabled: true` on the Brightwire spokes, so `blocker-playbook` runs and blocked seats file.

### Phase 2 (follow-up issues)

- A read-only `GET /api/tenants/<slug>/capabilities` route that lists the routes and tools the calling seat holds, so re-verification is one call.
- Capability refresh: a ticket close or applied resume carries a "re-probe" line so the seat rewrites its capability note.
- Classifier precision: match asks ("grant", "rotate", "raise the budget") instead of bare nouns, with a fixture set built from the parked tickets above.
- Wake on runner end: when a runner linked to a ticket finishes, wake the triage seat for that ticket.
- Metrics on Hub Pulse: pickup, first reply, resolution, parks by reason, person decisions per week.

## 6. Verification

- Unit tests: `test/ticket_followup.test.js`, existing ticket wake and gap tests.
- Live: file one synthetic blocked-spoke ticket, confirm the create wake, a terminal state or dated `Next:`, the follow-up wake after the idle window, and an assistant queue row for a park.

## 7. Cost and rollback

Follow-up wakes are bounded: at most 3 triage turns per ticket and 5 actions per 15-minute pass. Reminders are at most 2 per ticket. Rollback: set `ticketFollowup.enabled: false` and clear `ticketEscalation`; the blocker loop flag turns off per spoke.
