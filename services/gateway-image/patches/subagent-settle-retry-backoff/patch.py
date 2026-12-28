#!/usr/bin/env python3
"""Subagent settle wake: no endless retry loop, bounded backoff, startup reaper (MR05).

openclaw@2026.9.5, `subagent-registry-*.mjs` (region
`subagent-registry-lifecycle-wake.ts`):

- `completeRequesterSettleWakeBatch` closes a settle wake that was not
  delivered by calling `blockSubagentCompletionDelivery`. That call returns
  false whenever the task row does not match a settleable terminal subagent
  (missing task, another runtime or generation, or a task still `running`
  next to a terminal child). The function then throws
  `subagent completion owner changed before settlement`. The throw happens
  before `requesterSettleWake` is cleared, so the wake stays armed. The
  scheduler's catch calls the same function again (same throw, logged as
  `failed to persist requester settle wake rejection`). The sweeper
  (`subagent-registry-sweeper.ts`, every 60 s) resumes every row that still
  has `requesterSettleWake`, so this repeats every minute forever. The task
  row stays `running`, so `status.tasks.byStatus.running` never reaches 0.
  This is the live Tenant D loop (2026-10-08).

This patch:

1. owner changed: the settlement becomes terminal right away. The entry's
   delivery is marked failed and suppressed. `axleSettle` records the
   terminal state. The wake is cleared and persisted by the upstream code
   that follows. Then the task is finalized: from the child's own terminal
   outcome (`finalizeSubagentTaskRun`), or `failed` when that cannot project.
   This happens only when the task is still queued/running, has the same run
   id, and no newer generation owns the child session. One requester notice
   is queued (insert-only, idempotency key per run). There is no notice when
   the requester session is gone, the notice was already sent, or the row
   carries an operator `mr05_manual_abandon_*` tag (closed by hand
   2026-10-07; the operator already told the thread).
2. Any other settle-wake error that also fails the rejection write is counted
   on `axleSettle` (attempts, nextAttemptAt). The policy is in
   axle-settle-retry.mjs: exponential backoff, a cap, then terminal as in 1.
   `scheduleRequesterSettleWake` will not dispatch while that backoff is
   running.
3. Startup reaper: `resumeRequesterSettleWake` (the restore path at gateway
   start, and the sweeper) makes the settlement terminal when it is already
   terminal on its record, is past the attempt cap, or (on restore) its
   requester session no longer exists.

The record shape is `entry.axleSettle = {runId, requesterRef, attempts,
status, noticeSent, nextAttemptAt, generation, reason, lastError, at}`. It is
stored in the subagent run row's payload_json. A missing or pre-patch record is
revived as a fresh one (reviveSettleRetryRecord). A record from an older
rearm generation is ignored.
"""
import os
import shutil
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _lib import die, find_one, parse_args  # noqa: E402

MARKER = "/* axle subagent-settle-retry-backoff */"
HERE = os.path.dirname(os.path.abspath(__file__))
POLICY_MODULE = "axle-settle-retry.mjs"

# --- store chunk: one insert-only requester notice -------------------------
STORE_FN_ANCHOR = "function blockSubagentCompletionDelivery(params) {\n"
STORE_FN = (
    f"{MARKER}\n"
    "function axleQueueSettleAbandonNotice(params) {\n"
    "\tconst sessionKey = params.requesterSessionKey?.trim();\n"
    "\tif (!sessionKey) return false;\n"
    "\tconst now = Date.now();\n"
    "\tconst label = params.label ? ` (${params.label})` : \"\";\n"
    "\tconst text = `[Subagent Context] A subagent result${label} could not be handed back to this session and was closed (${params.reason}). Do not wait for it; re-run the work if it is still needed.`;\n"
    "\treturn runOpenClawStateWriteTransaction((database) => {\n"
    "\t\tconst queued = prepareClaimedSessionDelivery({\n"
    "\t\t\tkind: \"systemEvent\",\n"
    "\t\t\tsessionKey: resolveEventSessionKey(sessionKey),\n"
    "\t\t\t...params.requesterAgentId ? { agentId: params.requesterAgentId } : {},\n"
    "\t\t\ttext,\n"
    "\t\t\t...params.requesterOrigin ? { deliveryContext: params.requesterOrigin } : {},\n"
    "\t\t\tidempotencyKey: `axle-settle-abandoned:${params.runId}`\n"
    "\t\t}, 0, now);\n"
    "\t\tconst inserted = upsertBoundDeliveryQueueEntryInDatabase(bindDeliveryQueueEntry({\n"
    "\t\t\tqueueName: SESSION_DELIVERY_QUEUE_NAME,\n"
    "\t\t\tentry: queued,\n"
    "\t\t\tinsertOnly: true\n"
    "\t\t}), database);\n"
    "\t\tif (!inserted) return false;\n"
    "\t\tdeferSqlitePostCommitPublication(database.db, () => {\n"
    "\t\t\t(async () => {\n"
    "\t\t\t\tawait scheduleSessionDelivery(queued.id, captureOpenClawStateWorkerContext({ path: database.path }));\n"
    "\t\t\t})().catch((error) => {\n"
    "\t\t\t\tlog.warn(\"axle settle abandon notice remains queued after scheduling failed\", { queueId: queued.id, error });\n"
    "\t\t\t});\n"
    "\t\t});\n"
    "\t\treturn true;\n"
    "\t});\n"
    "}\n"
    "function blockSubagentCompletionDelivery(params) {\n"
)
STORE_EXPORT_ANCHOR = "export { updateSubagentArchiveAtMs as A,"
STORE_EXPORT = "export { axleQueueSettleAbandonNotice, updateSubagentArchiveAtMs as A,"
STORE_SCOPE = (
    "runOpenClawStateWriteTransaction", "prepareClaimedSessionDelivery", "resolveEventSessionKey",
    "upsertBoundDeliveryQueueEntryInDatabase", "bindDeliveryQueueEntry", "SESSION_DELIVERY_QUEUE_NAME",
    "deferSqlitePostCommitPublication", "scheduleSessionDelivery", "captureOpenClawStateWorkerContext",
    "const log = createSubsystemLogger(",
)

# --- registry chunk ---------------------------------------------------------
REGION = "//#region src/agents/subagents/registry/subagent-registry-lifecycle-wake.ts\n"


def registry_helpers(store_basename: str) -> str:
    return (
        REGION
        + f"import {{ recordSettleWakeFailure as axleRecordSettleWakeFailure, resolveSettleRetryPolicy as axleResolveSettleRetryPolicy, reviveSettleRetryRecord as axleReviveSettleRetryRecord }} from \"./{POLICY_MODULE}\"; {MARKER}\n"
        + f"import {{ axleQueueSettleAbandonNotice }} from \"./{store_basename}\";\n"
        + r"""function axleSettleRecordOf(entry) {
	const generation = entry.requesterSettleWake?.rearmGeneration ?? null;
	const raw = entry.axleSettle && typeof entry.axleSettle === "object" && (entry.axleSettle.generation ?? null) === generation ? entry.axleSettle : void 0;
	const record = axleReviveSettleRetryRecord(raw, { runId: entry.runId, requesterRef: maskLifecycleIdentifier(entry.requesterSessionKey ?? "", "session") });
	return { ...record, generation, ...raw?.reason ? { reason: raw.reason } : {} };
}
function axleSettleRequesterGone(entry) {
	const key = entry.requesterSessionKey?.trim();
	if (!key) return true;
	try {
		return !loadSubagentSessionEntry({ childSessionKey: key });
	} catch {
		return false;
	}
}
function axleManuallyAbandoned(entry) {
	try {
		return JSON.stringify(entry).includes("mr05_manual_abandon_");
	} catch {
		return false;
	}
}
function axleMarkSettlementTerminal(entry, reason, opts) {
	const record = axleSettleRecordOf(entry);
	const requesterGone = axleSettleRequesterGone(entry);
	const notify = opts?.notify !== false && record.noticeSent !== true && !requesterGone && !axleManuallyAbandoned(entry);
	entry.axleSettle = {
		...record,
		attempts: opts?.attempts ?? record.attempts,
		status: "failed",
		noticeSent: record.noticeSent === true || notify,
		nextAttemptAt: null,
		reason,
		...opts?.error ? { lastError: String(opts.error).slice(0, 500) } : {},
		at: Date.now()
	};
	if (entry.expectsCompletionMessage === true && ["pending", "in_progress"].includes(entry.delivery?.status ?? "pending")) entry.delivery = {
		...entry.delivery ?? {},
		status: "failed",
		disposition: "permanent_failure",
		lastError: reason,
		nextAttemptAt: void 0
	};
	entry.suppressCompletionDelivery = true;
	return { notify, requesterGone };
}
function axleFinishTerminalSettlement(context, entry, reason, mark) {
	const params = context.options;
	let task;
	try {
		const resolution = params.resolveSubagentTask(entry);
		task = resolution.lookup === "available" ? resolution.task : void 0;
	} catch {}
	let taskFinalized = false;
	if (task && (task.status === "queued" || task.status === "running") && task.runId === (entry.taskRunId ?? entry.runId) && entry.execution?.status === "terminal" && !context.newerGenerationOwnsSession(entry)) {
		try {
			taskFinalized = (finalizeSubagentTaskRun(params, {
				entry: { ...entry, suppressCompletionDelivery: true },
				outcome: entry.execution.outcome ?? { status: "error", error: reason }
			}) ?? []).length > 0;
		} catch {}
		if (!taskFinalized) try {
			const now = Date.now();
			taskFinalized = (finalizeTaskRunByRunId({
				runId: task.runId,
				runtime: "subagent",
				sessionKey: task.childSessionKey ?? entry.childSessionKey,
				status: "failed",
				endedAt: entry.execution.endedAt ?? now,
				lastEventAt: now,
				error: `subagent settlement abandoned: ${reason}`,
				suppressDelivery: true
			}) ?? []).length > 0;
		} catch (error) {
			params.warn("axle: failed to finalize abandoned subagent task", {
				error: buildSafeLifecycleErrorMeta(error),
				runId: maskLifecycleIdentifier(entry.runId ?? "", "run")
			});
		}
	}
	let notice = mark.requesterGone ? "requester_gone" : "none";
	if (mark.notify && task?.notifyPolicy !== "silent") try {
		notice = axleQueueSettleAbandonNotice({
			runId: entry.runId,
			requesterSessionKey: entry.requesterSessionKey,
			requesterAgentId: task?.requesterAgentId ?? entry.requesterAgentId,
			requesterOrigin: entry.requesterOrigin,
			label: entry.label ?? task?.label,
			reason
		}) ? "queued" : "duplicate";
	} catch (error) {
		notice = "failed";
		params.warn("axle: failed to queue settle abandon notice", {
			error: buildSafeLifecycleErrorMeta(error),
			runId: maskLifecycleIdentifier(entry.runId ?? "", "run")
		});
	}
	params.warn("subagent settle wake terminal", {
		event: "subagent_settle_wake_terminal",
		runId: maskLifecycleIdentifier(entry.runId ?? "", "run"),
		requesterSessionKey: maskLifecycleIdentifier(entry.requesterSessionKey ?? "", "session"),
		reason,
		attempts: entry.axleSettle?.attempts ?? 0,
		taskStatus: task?.status ?? "unavailable",
		taskFinalized,
		notice
	});
	return { taskFinalized, notice };
}
function axleAbandonSettlement(context, runId, entry, reason, opts) {
	const params = context.options;
	if (params.runs.get(runId) !== entry || !entry.requesterSettleWake) return false;
	const mark = axleMarkSettlementTerminal(entry, reason, opts);
	entry.requesterSettleWake = void 0;
	const retryTimer = context.getRequesterSettleWakeTimer(runId);
	if (retryTimer) {
		clearTimeout(retryTimer.timer);
		context.deleteRequesterSettleWakeTimer(runId);
	}
	try {
		params.persistOrThrow(runId);
	} catch (error) {
		mark.notify = false;
		params.warn("axle: abandoned subagent settlement not persisted; cleared in memory", {
			error: buildSafeLifecycleErrorMeta(error),
			runId: maskLifecycleIdentifier(runId, "run")
		});
	}
	clearGatewayContextResolver(entry);
	params.resumedRuns.delete(runId);
	params.clearPendingLifecycleError(runId);
	axleFinishTerminalSettlement(context, entry, reason, mark);
	return true;
}
function axleSettleWakeGate(context, runId, entry) {
	if (!entry.requesterSettleWake) return false;
	const record = axleSettleRecordOf(entry);
	if (record.status === "failed") return axleAbandonSettlement(context, runId, entry, record.reason ?? "settlement already terminal", { notify: false });
	return typeof record.nextAttemptAt === "number" && record.nextAttemptAt > Date.now();
}
function axleOnSettleWakeError(context, runId, entry, message) {
	const params = context.options;
	if (params.runs.get(runId) !== entry || !entry.requesterSettleWake) return;
	if (/owner changed before settlement/.test(message ?? "")) {
		axleAbandonSettlement(context, runId, entry, "owner_changed", { error: message });
		return;
	}
	const policy = axleResolveSettleRetryPolicy();
	const { record, decision } = axleRecordSettleWakeFailure(axleSettleRecordOf(entry), { policy, reason: "settle_wake_error" });
	if (decision.kind !== "retry") {
		axleAbandonSettlement(context, runId, entry, `settle wake failed ${decision.attempt}/${policy.maxAttempts} times`, { attempts: decision.attempt, error: message });
		return;
	}
	entry.axleSettle = { ...record, generation: entry.requesterSettleWake.rearmGeneration ?? null, lastError: String(message ?? "").slice(0, 500), at: Date.now() };
	try {
		params.persist(runId);
	} catch {}
	params.warn("subagent settle wake backoff", {
		event: "subagent_settle_wake_backoff",
		runId: maskLifecycleIdentifier(runId, "run"),
		attempt: decision.attempt,
		maxAttempts: policy.maxAttempts,
		delayMs: decision.delayMs
	});
}
function axleReapSettlementOnResume(context, runId, entry, source) {
	if (!entry.requesterSettleWake || entry.execution?.status === "running" || !hasSubagentRunEnded(entry)) return false;
	const record = axleSettleRecordOf(entry);
	if (record.status === "failed") return axleAbandonSettlement(context, runId, entry, record.reason ?? "settlement already terminal", { notify: false });
	const policy = axleResolveSettleRetryPolicy();
	if (record.attempts >= policy.maxAttempts) return axleAbandonSettlement(context, runId, entry, `settle wake attempts exhausted (${record.attempts}/${policy.maxAttempts})`);
	if (source === "restore" && axleSettleRequesterGone(entry)) return axleAbandonSettlement(context, runId, entry, "requester session gone", { notify: false });
	return false;
}
"""
    )


# owner changed: terminal instead of throw.
OLD_THROW = "\t\t\t\t})) throw new Error(`subagent completion owner changed before settlement: ${runId}`);\n"
NEW_THROW = (
    f"\t\t\t\t}})) axleOwnerChanged.push({{ entry, mark: axleMarkSettlementTerminal(entry, \"owner_changed\", {{ error }}) }}); {MARKER}\n"
)
OLD_SETTLED = "\tconst settledDeliveries = [];\n"
NEW_SETTLED = "\tconst settledDeliveries = [];\n\tconst axleOwnerChanged = [];\n"
OLD_REVOKE = "\trevokeRequesterCronAuthorityBatch(entries, rearmGeneration);\n"
NEW_REVOKE = (
    "\trevokeRequesterCronAuthorityBatch(entries, rearmGeneration);\n"
    "\tfor (const { entry, mark } of axleOwnerChanged) axleFinishTerminalSettlement(context, entry, \"owner_changed\", mark);\n"
)
# backoff gate before dispatch.
OLD_GATE = (
    "function scheduleRequesterSettleWake(context, runId, entry) {\n"
    "\tconst params = context.options;\n"
    "\tconst admittedWake = entry.requesterSettleWake;\n"
)
NEW_GATE = (
    "function scheduleRequesterSettleWake(context, runId, entry) {\n"
    "\tconst params = context.options;\n"
    f"\tif (axleSettleWakeGate(context, runId, entry)) return; {MARKER}\n"
    "\tconst admittedWake = entry.requesterSettleWake;\n"
)
# count the double failure (wake failed and its rejection could not be written).
OLD_REJECT = (
    "\t\t\t\tparams.warn(\"failed to persist requester settle wake rejection\", {\n"
    "\t\t\t\t\terror: buildSafeLifecycleErrorMeta(settleError),\n"
    "\t\t\t\t\trunId: maskLifecycleIdentifier(runId, \"run\"),\n"
    "\t\t\t\t\trequesterSessionKey: maskLifecycleIdentifier(requesterSessionKey, \"session\")\n"
    "\t\t\t\t});\n"
)
NEW_REJECT = OLD_REJECT + f"\t\t\t\taxleOnSettleWakeError(context, runId, entry, settleError instanceof Error ? settleError.message : String(settleError)); {MARKER}\n"
# startup reaper (restore) and sweeper resume.
OLD_RESUME = '\t\tthis.resumeRequesterSettleWake = (runId, entry, source = "live") => {\n'
NEW_RESUME = OLD_RESUME + f"\t\t\tif (axleReapSettlementOnResume(this, runId, entry, source)) return; {MARKER}\n"

REGISTRY_SCOPE = (
    "maskLifecycleIdentifier", "loadSubagentSessionEntry", "finalizeSubagentTaskRun", "finalizeTaskRunByRunId",
    "buildSafeLifecycleErrorMeta", "clearGatewayContextResolver", "hasSubagentRunEnded",
)


def main() -> None:
    args = parse_args("subagent settle-wake backoff, cap and startup reaper")
    policy_src = os.path.join(HERE, POLICY_MODULE)
    if not os.path.isfile(policy_src):
        die(f"{POLICY_MODULE} missing next to patch.py")

    store = find_one(args.dist, "subagent-completion-admission.store-*.js", must_contain=STORE_FN_ANCHOR)
    registry = find_one(args.dist, "subagent-registry-*.js", must_contain=REGION)
    store_base = os.path.basename(store)

    hunks = {
        store: [(STORE_FN_ANCHOR, STORE_FN), (STORE_EXPORT_ANCHOR, STORE_EXPORT)],
        registry: [
            (REGION, registry_helpers(store_base)),
            (OLD_SETTLED, NEW_SETTLED),
            (OLD_THROW, NEW_THROW),
            (OLD_REVOKE, NEW_REVOKE),
            (OLD_GATE, NEW_GATE),
            (OLD_REJECT, NEW_REJECT),
            (OLD_RESUME, NEW_RESUME),
        ],
    }
    scope = {store: STORE_SCOPE, registry: REGISTRY_SCOPE}
    # Verify every file before writing any, so a half-applied dist is impossible.
    pending = {}
    for path, edits in hunks.items():
        src = open(path, encoding="utf-8").read()
        if MARKER in src:
            print(f"  already applied: {os.path.basename(path)}")
            continue
        for name in scope[path]:
            if name not in src:
                die(f"{name} not in scope in {os.path.basename(path)}")
        for old, _ in edits:
            n = src.count(old)
            if n != 1:
                die(f"anchor count {n} in {os.path.basename(path)}: {old[:80]!r}")
        for old, new in edits:
            src = src.replace(old, new, 1)
        pending[path] = src
    if args.mode == "check":
        for path in pending:
            print(f"  anchor ok: {os.path.basename(path)}")
        return
    shutil.copyfile(policy_src, os.path.join(args.dist, POLICY_MODULE))
    print(f"  installed: {POLICY_MODULE}")
    for path, src in pending.items():
        open(path, "w", encoding="utf-8").write(src)
        print(f"  patched: {os.path.basename(path)}")


if __name__ == "__main__":
    main()
