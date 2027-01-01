#!/usr/bin/env python3
"""Persist async peer sessions_send handoffs in the native delivery queue."""
import os
import re
import shutil
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _lib import find_one, parse_args, replace_once

args = parse_args(__doc__)
dist = args.dist
module = "axle-async-session-reply.mjs"
sessions = find_one(dist, "sessions-spawn-tool-*.mjs", "function createSessionsSendTool(")
delivery = find_one(dist, "server-restart-sentinel-*.mjs", "async function deliverQueuedSessionDelivery(")
instance = find_one(dist, "server-instance-runtime-*.mjs", "sendRecoveryNotice: async (payload)")

def basename(pattern, anchor):
    return os.path.basename(find_one(dist, pattern, anchor))

storage = basename("session-delivery-queue-storage-*.mjs", "async function enqueueSessionDelivery(")
context = basename("openclaw-state-worker-context-*.mjs", "function captureOpenClawStateWorkerContext(")
schedule = basename("session-delivery-queue-runtime-*.mjs", "async function scheduleSessionDelivery(")
routes = basename("delivery-context.read-*.mjs", "function deliveryContextFromSession(")
recovery = basename("server-recovery-runtime-context-*.mjs", "function getGatewayRecoveryRuntime(")
wait = basename("run-wait-*.mjs", "async function waitForAgentRunReply(")
outbound = basename("delivery-queue-storage-*.mjs", "function findDeliveryIntentOwner(")
store_reader = find_one(dist, "session-utils-store-worker-*.mjs", "async function loadGatewaySessionEntryReadOnlyInWorker(")
store_reader_alias = re.search(r"\bloadGatewaySessionEntryReadOnlyInWorker as (\w+)\b", open(store_reader, encoding="utf-8").read())
if not store_reader_alias:
    sys.exit("ERROR: session-utils-store-worker does not export loadGatewaySessionEntryReadOnlyInWorker")
store_reader_alias = store_reader_alias.group(1)
store_reader = os.path.basename(store_reader)

if args.mode == "apply":
    shutil.copyfile(os.path.join(os.path.dirname(__file__), "async-session-reply.mjs"), os.path.join(dist, module))

old = "\t\t\t\t\t\tconst { start, completion, registryCompletion, watchField } = await dispatchSessionsSendFollowup("
new = """\t\t\t\t\t\t/* axle durable async peer admission */
\t\t\t\t\t\tif (timeoutSeconds === 0 && replyContext.replyMode === "peer" && !expectedSessionId &&
\t\t\t\t\t\t\trequesterAgentId !== targetAgentId && (mode === undefined || mode === "followup")) {
\t\t\t\t\t\t\tlet requesterEntry = axleRequesterSessionEntry(requesterSession);
\t\t\t\t\t\t\tconst queueContext = axleCaptureQueueContext();
\t\t\t\t\t\t\t// Snapshot miss: re-read by canonical key with the same worker reader
\t\t\t\t\t\t\t// the drain uses. Never substitute a non-canonical key or a stale .entry.
\t\t\t\t\t\t\tif ((!requesterEntry || typeof requesterEntry.sessionId !== "string" || !requesterEntry.sessionId) &&
\t\t\t\t\t\t\t\ttypeof requesterSession.canonicalKey === "string" && requesterSession.canonicalKey) {
\t\t\t\t\t\t\t\tconst loaded = await axleLoadSessionEntry({
\t\t\t\t\t\t\t\t\tcfg, key: requesterSession.canonicalKey, env: queueContext.environment,
\t\t\t\t\t\t\t\t\tassertActive: () => queueContext.admission.assertCurrent(),
\t\t\t\t\t\t\t\t\texcludeInternalEffects: true
\t\t\t\t\t\t\t\t});
\t\t\t\t\t\t\t\trequesterEntry = axleResolveRequesterEntry(requesterEntry, loaded, requesterSession.canonicalKey);
\t\t\t\t\t\t\t}
\t\t\t\t\t\t\tconst route = axleRequesterRoute(getGatewayToolCallerIdentity(), requesterChannel,
\t\t\t\t\t\t\t\taxleDeliveryContextFromSession(requesterEntry));
\t\t\t\t\t\t\tconst queued = axleMakeHandoff({ runId, sendParams,
\t\t\t\t\t\t\t\trequesterSessionKey: requesterSession.canonicalKey, requesterAgentId,
\t\t\t\t\t\t\t\trequesterSessionId: requesterEntry?.sessionId,
\t\t\t\t\t\t\t\ttargetSessionId: targetSessionEntry?.sessionId, route });
\t\t\t\t\t\t\tconst queueId = await axleEnqueueDelivery(queued, queueContext);
\t\t\t\t\t\t\tawait axleScheduleDelivery(queueId, queueContext);
\t\t\t\t\t\t\trecordSessionToolActionFact({ operation: "send", fact: "committed",
\t\t\t\t\t\t\t\ttargetAgentId, targetSessionKey: resolvedKey });
\t\t\t\t\t\t\tonAdmissionComplete();
\t\t\t\t\t\t\treturn jsonResult({ runId, status: "accepted", sessionKey: displayKey,
\t\t\t\t\t\t\t\ttargetDisposition: "queued",
\t\t\t\t\t\t\t\tdelivery: { status: "pending", mode: "announce" } });
\t\t\t\t\t\t}
""" + old
replace_once(sessions, old, new, "/* axle durable async peer admission */", args.mode)
imports = f'''import {{ makeHandoff as axleMakeHandoff, requesterRoute as axleRequesterRoute, requesterSessionEntry as axleRequesterSessionEntry, resolveRequesterEntry as axleResolveRequesterEntry }} from "./{module}";
import {{ a as axleEnqueueDelivery }} from "./{storage}";
import {{ r as axleCaptureQueueContext }} from "./{context}";
import {{ n as axleScheduleDelivery }} from "./{schedule}";
import {{ t as axleDeliveryContextFromSession }} from "./{routes}";
import {{ {store_reader_alias} as axleLoadSessionEntry }} from "./{store_reader}";
'''
replace_once(sessions, 'import { h as finiteSecondsToTimerSafeMilliseconds }', imports + 'import { h as finiteSecondsToTimerSafeMilliseconds }', 'makeHandoff as axleMakeHandoff', args.mode)

old = "\tparams.queueContext.admission.assertCurrent();\n\tconst queuedEntry = resolveCorrelatedSubagentDelivery(params.entry);"
new = """    /* axle durable async peer drain */
    if (params.entry.axleAsyncReply?.version === 1) {
        const queueContext = params.queueContext;
        const runtime = axleRecoveryRuntime();
        // 2026.10.35 has no synchronous loadGatewaySessionEntry in this chunk; read the
        // requester session through the native worker reader (same as readRequester).
        const readOwner = (key) => axleLoadSessionEntry({
            cfg: params.resolveGatewayContext?.()?.getRuntimeConfig() ?? readRuntimeConfig(),
            key, env: queueContext.environment,
            assertActive: () => queueContext.admission.assertCurrent(),
            excludeInternalEffects: true
        });
        return await axleProcessHandoff(params.entry, {
            now: Date.now,
            assertCurrent: () => queueContext.admission.assertCurrent(),
            sessionMatches: async (key, id) => Boolean(id && (await readOwner(key)).entry?.sessionId === id),
            markStarted: (entry) => markSessionDeliveryAttemptStarted(entry, queueContext),
            dispatch: (command) => dispatchGatewayLifecycleMethod("agent", command, {
                expectFinal: false, timeoutMs: 10000,
                ...params.resolveGatewayContext ? { resolveGatewayContext: params.resolveGatewayContext } : {}
            }),
            wait: (runId) => axleWaitForReply({ runId, timeoutMs: 1,
                callGateway: (request) => runtime.waitForAgent(request.params, request.timeoutMs) }),
            enqueue: async (entry) => {
                const id = await enqueueSessionDelivery(entry, queueContext);
                await axleScheduleDelivery(id, queueContext);
            },
            defer: async (entry, delay) => {
                await deferSessionDelivery(entry.id, delay, queueContext);
                throw new SessionDeliveryDeferredError("async handoff retains durable custody");
            },
            append: async (entry, text) => {
                const owner = await readOwner(entry.sessionKey);
                const result = await appendAssistantMessageToSessionTranscript({
                    agentId: entry.axleAsyncReply.requesterAgentId, sessionKey: entry.sessionKey,
                    storePath: owner.storePath, expectedSessionId: entry.axleAsyncReply.requesterSessionId,
                    text, idempotencyKey: `${entry.idempotencyKey}:notice`, updateMode: "inline"
                });
                if (!result.ok) throw new Error("async handoff notice transcript commit failed");
            },
            send: async (entry, text) => {
                await axleForwardReply(entry, text, {
                    owner: (id) => axleFindDeliveryOwner(id, queueContext.environment.OPENCLAW_STATE_DIR),
                    send: (payload) => runtime.sendRecoveryNotice(payload)
                });
            },
            log: (id, error) => log.warn("async handoff delivery remains queued", { queueId: id, error: String(error) }),
            settleAbandoned: (entry) => markSessionDeliverySettlement(entry, "moved-to-failed", queueContext),
            warn: (entry, reason) => log.warn("async handoff delivery dead-lettered", {
                queueId: entry.id,
                runId: entry.axleAsyncReply?.runId,
                stage: entry.axleAsyncReply?.stage,
                channel: entry.route?.channel,
                reason
            }),
            deadLetter: (entry, reason) => {
                throw new SessionDeliveryDeadLetteredError(reason);
            }
        });
    }
""" + old
replace_once(delivery, old, new, "/* axle durable async peer drain */", args.mode)
imports = f'''import {{ processHandoff as axleProcessHandoff, forwardReply as axleForwardReply }} from "./{module}";
import {{ r as axleRecoveryRuntime }} from "./{recovery}";
import {{ c as axleFindDeliveryOwner }} from "./{outbound}";
import {{ i as axleWaitForReply }} from "./{wait}";
import {{ n as axleScheduleDelivery }} from "./{schedule}";
import {{ {store_reader_alias} as axleLoadSessionEntry }} from "./{store_reader}";
'''
replace_once(delivery, 'import { d as toErrorObject }', imports + 'import { d as toErrorObject }', 'processHandoff as axleProcessHandoff', args.mode)
replace_once(instance, "completionRetention: RECOVERY_NOTICE_COMPLETION_RETENTION",
             "completionRetention: payload.completionRetention ?? RECOVERY_NOTICE_COMPLETION_RETENTION /* axle async reply receipt retention */",
             "/* axle async reply receipt retention */", args.mode)
