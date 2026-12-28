# subagent-settle-retry-backoff

Stops the endless subagent settle-wake loop in openclaw@2026.9.5. Adds backoff
and a cap for other settle-wake errors, and a startup reaper.
Card MR05 (Hub model reliability board), brightwire-ai/axle#733.
This change supersedes the stubs in #752 and #753.

**Status: off — superseded upstream in `openclaw@2026.10.35`** (commented out in
`enabled.txt`). The 2026.9.5 patch is kept for reference; `settle-wake.test.mjs`
now verifies the four behaviors below directly against pristine `openclaw@2026.10.35`.

## Per-behavior verification against `openclaw@2026.10.35`

1. **Finalizing tasks stuck `running` next to a terminal child (`status.tasks.byStatus.running`):**
   Upstream `2026.10.35` removed the `task_runs` projection and gate from subagent
   settlement entirely (`finalizeSubagentTaskRun`, `resolveSubagentTask`, and
   `finalizeTaskRunByRunId` are gone from `subagent-registry-*.mjs` and
   `subagent-completion-mutation.kernel-*.mjs`; `task_runs` is only used by cron
   run history in `run-history.kernel-*.mjs`). A subagent settlement can no longer
   be blocked by, or leave behind, a `running` row in `task_runs`.
2. **Treating `"owner changed before settlement"` as terminal (no 60 s infinite loop):**
   In `2026.9.5`, `blockSubagentCompletionDelivery` returned `false` when a
   `task_runs` row disagreed with a terminal child, throwing
   `subagent completion owner changed before settlement` before clearing
   `requesterSettleWake`. In `2026.10.35`, `mutateRequesterBatch` /
   `prepareBlockedSubagentCompletion` (`subagent-completion-mutation.kernel-*.mjs`)
   validates only the subagent row itself, marks `delivery.status = "failed"`,
   sets `suppressCompletionDelivery = true`, and calls
   `completeRequesterSettleWakeState` (`subagent-session-read-scope-*.mjs`) which
   clears `entry.requesterSettleWake = void 0` atomically in the same SQLite
   commit. If a transient SQLite worker commit fails, `deferWakeCommit`
   (`subagent-registry-*.mjs`) backs off exponentially up to
   `REQUESTER_SETTLE_WAKE_COMMIT_MAX_BACKOFF_MS` (`120_000` ms) and caps duplicate
   error logs at `REQUESTER_SETTLE_WAKE_FAILURE_REPORT_BUDGET` (`5`) instead of
   looping unthrottled every 60 s.
3. **Reaping settlements past the attempt cap or with a gone requester:**
   - **Gone / replaced requester:** `maybeWakeRequesterAfterAllChildrenSettled`
     (`subagent-announce.requester-settle-wake-*.mjs`) checks
     `!isSystemEventStoreCurrent(...)` (retiring via `retireReplacedStore()` with
     `storeReplaced: true, disposition: "intentional_non_delivery"`),
     `!hasUsableSessionEntry(requesterEntry)` (calling
     `failBatch(selectedState, "requester session unavailable")` which transitions
     delivery to `failed` and clears `requesterSettleWake`), and replaced private
     requester sessions (`disposition: "intentional_non_delivery"`).
   - **Attempt cap:** `maybeWakeRequesterAfterAllChildrenSettled` enforces
     `REQUESTER_SETTLE_WAKE_MAX_ATTEMPTS = 3` and
     `REQUESTER_SETTLE_WAKE_MAX_AMBIGUOUS_REPLAYS = 3`
     (`REQUESTER_SETTLE_WAKE_RETRY_DELAYS_MS = [3e4, 12e4]`), calling
     `completeBatch(..., { delivered: false, ... })` / `failBatch` on exhaustion
     so `completeRequesterSettleWakeState` clears `requesterSettleWake` and retires
     the run.
4. **Limiting the requester to at most one notice:**
   `prepareBlockedSubagentCompletion` (`subagent-completion-mutation.kernel-*.mjs`)
   constructs a single `systemEvent` with deterministic
   `idempotencyKey: "subagent-completion-blocked:<runId>:generation:<gen>"`, and
   `commitCompletionMutations` writes it with `insertOnly: true` via
   `upsertBoundDeliveryQueueEntryInDatabase` (skipped altogether when
   `storeReplaced` is true or the child outcome was not `"ok"`). Permanent parent
   delivery failures also record a single deduplicated transcript report via
   `prepareParentDeliveryFailureReport` (`subagent-registry-*.mjs`, skipped when
   `storeReplaced` or session archived/mismatched).

---

## Original 2026.9.5 background

**Historical status (2026.9.5):** Anchors were read off the extracted
`openclaw@2026.9.5` tarball on 2026-10-08.

## What goes wrong (Tenant D, 2026-10-08)

Every minute, for two run ids that never clear:

```
[agents/subagent-registry] requester settle wake failed error={"message":"subagent completion owner changed before settlement: <run>"}
[agents/subagent-registry] failed to persist requester settle wake rejection
```

The gateway's `status.tasks.byStatus.running` also stays above 0, so the
sidecar idle gate never opens.

The call sites are in `dist/subagent-registry-*.mjs`, region
`src/agents/subagents/registry/subagent-registry-lifecycle-wake.ts`:

1. `maybeWakeRequesterAfterAllChildrenSettled`
   (`subagent-announce.requester-settle-wake-*.mjs`) has its own bounded ladder
   (3 attempts at 30 s / 120 s). On every terminal path it calls
   `completeBatch(..., { delivered: false })`.
2. `completeRequesterSettleWakeBatch` closes an undelivered settlement with
   `blockSubagentCompletionDelivery` (`subagent-completion-admission.store-*.mjs`).
   That returns false unless the task row is a matching terminal subagent task
   (same run id, same delivery generation, status
   `succeeded`/`failed`/`timed_out`/`cancelled`). A task left `running` next to a
   terminal child, or a task that is missing or belongs to another generation,
   returns false. The function then throws
   `subagent completion owner changed before settlement`. It throws **before**
   `requesterSettleWake` is cleared.
3. The `.catch` in `scheduleRequesterSettleWake` logs `requester settle wake
   failed`. It calls `completeRequesterSettleWakeBatch` again, which throws the
   same error. That is logged as `failed to persist requester settle wake
   rejection`.
4. The sweeper (`subagent-registry-sweeper.ts`, `schedule({ delayMs: 6e4 })`)
   calls `resumeRequesterSettleWake` for every ended row that still has
   `requesterSettleWake`. That makes the loop run every 60 s forever.
5. `status.tasks` is `summarizeTaskRecords` over the task rows. The stuck rows'
   task is literally `status: "running"`. Maintenance never marks it `lost`
   because `hasSubagentTaskOwner` still finds the retained run row.

So the loop does not come from the backoff ladder. Upstream already caps that
ladder. The loop comes from a terminal transition that can never commit.

## Why "owner changed" is safe to treat as terminal

`blockSubagentCompletionDelivery` is a pure function of the stored subagent
and task rows. Retrying it with the same rows gives the same answer. Nothing in
the wake path changes those rows, so a retry can never succeed. There are two
cases:

- **Another owner** (task missing, another runtime, or the delivery
  generation/run id moved): the completion belongs to someone else. The
  correct action for this settlement is to stop. The patch leaves that task
  alone. `newerGenerationOwnsSession` or a run id mismatch means no task
  write.
- **Task stuck `running` next to a terminal child** (the EC shape): the child's
  terminal outcome is authoritative. The patch projects it onto the task with
  upstream's own `finalizeSubagentTaskRun`, the same call the restore path
  makes. If that cannot project (no captured completion), the task is
  `failed` with `subagent settlement abandoned: owner_changed` and
  `suppressDelivery: true`.

A task that is already terminal is never rewritten. A child that is still
running is never reaped. A row is never re-armed or resurrected.

## Patch

| Hunk | File / anchor | Change |
|---|---|---|
| policy module | `dist/axle-settle-retry.mjs` (installed) | Pure policy from #752: cap, backoff ladder, record revival |
| notice helper | `subagent-completion-admission.store-*.mjs`, before `function blockSubagentCompletionDelivery(params) {`; export list `export { updateSubagentArchiveAtMs as A,` | `axleQueueSettleAbandonNotice`: one insert-only `systemEvent` to the requester session, idempotency key `axle-settle-abandoned:<runId>` |
| helpers | `subagent-registry-*.mjs`, region line `//#region src/agents/subagents/registry/subagent-registry-lifecycle-wake.ts` | `axleSettleRecordOf`, `axleMarkSettlementTerminal`, `axleFinishTerminalSettlement`, `axleAbandonSettlement`, `axleSettleWakeGate`, `axleOnSettleWakeError`, `axleReapSettlementOnResume` |
| owner changed | `})) throw new Error(\`subagent completion owner changed before settlement: ${runId}\`);` plus `const settledDeliveries = [];` and `revokeRequesterCronAuthorityBatch(entries, rearmGeneration);` | Mark terminal instead of throw. The upstream code that follows clears and persists the wake. Then the task is finalized and one notice is sent |
| backoff gate | head of `function scheduleRequesterSettleWake(context, runId, entry) {` | No dispatch while `axleSettle.nextAttemptAt` is in the future. A record already terminal ends the wake |
| error counter | after `params.warn("failed to persist requester settle wake rejection", ...)` | Counts the double failure. Backs off per the policy, then goes terminal at the cap |
| startup reaper | `this.resumeRequesterSettleWake = (runId, entry, source = "live") => {` | On restore and on sweep: terminal when the record is already terminal or past the cap. On restore only: terminal when the requester session is gone |

### Settlement record

The record is `entry.axleSettle`, stored in the run row's `payload_json` (the
row is JSON, so no schema change):

```
{ runId, requesterRef, attempts, status: "pending"|"failed", noticeSent, nextAttemptAt,
  generation, reason, lastError, at }
```

- `generation` is the wake's `rearmGeneration`. A record from an older
  generation is ignored, so a new settlement starts fresh.
- A missing, corrupt or pre-patch record is revived as a fresh one
  (`reviveSettleRetryRecord`). A corrupt attempt count reads as 0, not as
  unlimited.
- Ordering: the row (wake cleared, `noticeSent: true`) is persisted **before**
  the notice is queued. If that persist fails, the settlement is cleared in
  memory and no notice is sent (at most once). The queue entry is insert-only
  on its idempotency key, which is a second guard.

### Notice

There is at most one requester notice per settlement. It is a `systemEvent`
into the requester session: the subagent result could not be handed back and
was closed, so do not wait for it. No notice is sent when:

- the requester session no longer exists,
- the notice was already sent,
- the task's `notifyPolicy` is `silent`, or
- the row carries an operator `mr05_manual_abandon_*` tag. The ten runs closed
  by hand on 2026-10-07 already told their thread. Those rows can still be
  closed, but are never notified again.

One log line per terminal settlement: `subagent settle wake terminal`, event
`subagent_settle_wake_terminal`, with `runId`/`requesterSessionKey` masked,
`reason`, `attempts`, `taskStatus`, `taskFinalized`, and
`notice=queued|duplicate|requester_gone|none|failed`. A backoff logs
`subagent settle wake backoff` with `attempt`, `maxAttempts` and `delayMs`.

## Config

All keys are optional and read from the gateway environment
(`gateway.extraEnv`). Junk or out-of-range values fall back to the default. No
value removes the cap.

| Key | Default | Range |
|---|---|---|
| `AXLE_SETTLE_RETRY_MAX_ATTEMPTS` | `8` | 1–64 |
| `AXLE_SETTLE_RETRY_BASE_MS` | `30000` | 1 s–1 h |
| `AXLE_SETTLE_RETRY_MAX_MS` | `600000` | 1 s–24 h |
| `AXLE_SETTLE_RETRY_JITTER` | `0.2` (subtract only) | 0–1 |

The sweeper runs every 60 s, so the real spacing is at least 60 s.

## What happens on EC after rollout

The two stuck rows have no `axleSettle` (pre-patch). At gateway start, restore
resumes them. If the requester session is gone, the reaper closes them with no
notice. Otherwise the wake runs once, `completeBatch` reaches the owner-changed
branch, and the settlement goes terminal. Restore can stop before the wake when
its own `finalizeSubagentTaskRun` throws `subagent task projection did not
finalize`. In that case the next sweep (within 60 s) resumes the wake, with the
same result. The task is finalized from the
child's outcome, so `byStatus.running` drops. The error lines stop.

## Tests

```
node --test services/gateway-image/patches/subagent-settle-retry-backoff/settle-retry.test.mjs
OPENCLAW_DIST=<dist patched by apply.sh> node --test services/gateway-image/patches/subagent-settle-retry-backoff/settle-wake.test.mjs
```

`settle-wake.test.mjs` lifts the patched functions out of the real patched
dist and runs them with stubbed collaborators. It covers:

- owner changed: no throw, wake cleared and persisted, task projected or failed,
  one notice; no second notice; none when the requester is gone or the row is
  manually abandoned
- a newer generation's task or an already terminal task is untouched
- the upstream success path is unchanged
- the backoff ladder (30 s, 60 s, 120 s), the gate, terminal at the cap with
  exactly one notice, and at most once when the persist fails
- reaper: requester gone on restore, past the cap, already terminal (no
  resurrection, no second notice), healthy pre-patch record left alone, running
  child never reaped, stale generation ignored
- the store notice is insert-only
- the patched imports resolve to real exports

Wired into CI (`gateway image patches` job), cloudbuild `check-patches`
(against the copy patched by `apply.sh`, plus `node --check`), and the
`build.yaml` smoke markers.

## Not carried over from #753

`axle-settle-reaper.mjs` classified a generic settle row: `bootId`, `tags`,
`status` vocabulary, `heartbeatAt`. openclaw@2026.9.5 has no such row. The
settlement lives on the subagent run row's `requesterSettleWake`, and boot
ownership is the restore path. The real reaper is `axleReapSettlementOnResume`
above. The #753 rules that apply to this model are kept: never resurrect a
terminal settlement, never send a second notice, and never notify a row an
operator abandoned by hand.

An upstream fix (no throw before the wake is cleared) is the better long-term
home for this. Drop this patch when OpenClaw ships one.
