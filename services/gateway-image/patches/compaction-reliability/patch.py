#!/usr/bin/env python3
"""Keep channel sessions inside the real turn budget without a user-facing compaction failure.

openclaw@2026.9.5 preflight uses the declared context window. An explicit
agents.defaults.compaction.model skips the fallback chain and each attempt
defaults to maxAttempts=1. A 500k Auto window therefore compacts only after
a gpt-5.6-sol turn is already over its 252k budget, on one slow model, and
the timeout becomes "use /compact or /new".

This patch:
- clamps Auto to that 252k budget and compacts at 65% of the real window
- for a card session on xAI or OpenAI, schedules compaction at 65% of the
  252k subscription cap and still starts the turn under that cap. At or over
  the cap, compaction runs before the call (AXLE_CARD_SUBSCRIPTION_GUARD=0 disables)
- schedules that compact after the turn when the session is still under budget
- walks a compaction model chain (a timeout hops to another provider)
- drops the oldest turns, keeping a summary and pinned instructions, when
  every model fails, then lets the turn proceed
- suppresses the user-facing /compact or /new sentence
"""
import glob
import os
import shutil
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _lib import die, find_one, parse_args  # noqa: E402

MARKER = "/* axle compaction-reliability */"
HERE = os.path.dirname(os.path.abspath(__file__))
MODULE = "axle-compaction-reliability.mjs"
EMBEDDED_OLD = "before the next model request. Try again or run /compact."
EMBEDDED_APPLIED = "before the next model request. Automatic compaction could not finish this turn."
IMPORT = f'import {{ effectiveTurnBudget as axleEffectiveTurnBudget, proactiveThreshold as axleProactiveThreshold, cardSubscriptionThreshold as axleCardSubscriptionThreshold, compactionTiming as axleCompactionTiming, backgroundInFlight as axleBackgroundInFlight, noteBackgroundCompaction as axleNoteBackgroundCompaction, awaitBackgroundCompaction as axleAwaitBackgroundCompaction, kickBackgroundCompaction as axleKickBackgroundCompaction, logCompaction as axleLogCompaction, preflightFailureAction as axlePreflightFailureAction, userFacingCompactionReply as axleUserFacingCompactionReply, overflowRecoverySucceeded as axleOverflowRecoverySucceeded, runCompactionChain as axleRunCompactionChain }} from "./{MODULE}"; {MARKER}\n'
DIRECT_IMPORT = 'import { t as axleCompactEmbeddedAgentSessionDirect } from "./compact-B2DBvubY.mjs";\n'


def patch_file(path: str, replacements: list[tuple[str, str, int]], mode: str) -> None:
    name = os.path.basename(path)
    with open(path, encoding="utf-8") as handle:
        src = handle.read()
    if MARKER in src:
        print(f"  already applied: {name}")
        return
    for old, _new, expected in replacements:
        found = src.count(old)
        if found != expected:
            die(f"anchor count {found} != {expected} in {name}: {old[:90]!r}")
    if mode == "check":
        print(f"  anchor ok: {name}")
        return
    for old, new, _expected in replacements:
        src = src.replace(old, new, 1 if _expected == 1 else src.count(old))
    if MARKER not in src:
        die(f"marker missing after patching {name}")
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(src)
    print(f"  patched: {name}")


def find_embedded(dist: str) -> str:
    """Locate the embedded-agent module before or after this patch.

    The first apply rewrites EMBEDDED_OLD, so a second apply cannot use that
    text. Match either the original sentence or the already-applied sentence.
    Missing or non-unique matches still fail closed.
    """
    pats = ["embedded-agent-*.js", "embedded-agent-*.mjs"]
    hits: list[str] = []
    seen: set[str] = set()
    for pat in pats:
        for path in sorted(glob.glob(os.path.join(dist, pat))):
            real = os.path.realpath(path)
            if real in seen:
                continue
            with open(path, encoding="utf-8", errors="replace") as handle:
                src = handle.read()
            if EMBEDDED_OLD in src or EMBEDDED_APPLIED in src:
                seen.add(real)
                hits.append(path)
    if not hits:
        die(
            f"no file matching {pats} containing {EMBEDDED_OLD!r} or {EMBEDDED_APPLIED!r} under {dist}"
        )
    if len(hits) > 1:
        die(f"anchor file not unique for {pats}: {hits}")
    return hits[0]


def main() -> None:
    args = parse_args("proactive compaction with a model chain and a local truncate fallback")
    module_src = os.path.join(HERE, MODULE)
    if not os.path.isfile(module_src):
        die(f"missing {module_src}")

    context = find_one(args.dist, "model-selection-context-*.js", must_contain="function resolveContextTokens(params)")
    memory = find_one(args.dist, "agent-runner-memory-*.js", must_contain="function resolveCompactionThreshold(params)")
    runtime = find_one(args.dist, "agent-runner-run-*.js", must_contain="failed to persist usage update:")
    compact = find_one(args.dist, "compact-*.js", must_contain="async function compactEmbeddedAgentSessionDirectOnce(")
    maintenance = find_one(
        args.dist,
        "context-engine-maintenance-*.js",
        must_contain="function resolveEmbeddedCompactionTarget(params)",
    )
    reply = find_one(args.dist, "agent-runner-failure-reply-*.js", must_contain="function buildPreflightCompactionFailureText(")
    embedded = find_embedded(args.dist)
    redact = find_one(args.dist, "redact-*.js", must_contain="const CONTEXT_OVERFLOW_ERROR_MESSAGE =")

    context_import = 'import { a as resolveContextTokensForModel } from "./context-GJetvvYf.mjs";\n'
    memory_import = 'import { l as normalizeOptionalString, o as normalizeLowercaseStringOrEmpty } from "./string-coerce-1VuiLaaR.mjs";\n'
    runtime_import = 'import { S as parseStrictInteger, f as asSafeIntegerInRange, l as asNonNegativeFiniteNumber, s as asFiniteNumber, u as asPositiveFiniteNumber } from "./number-coercion-CkhMiRw8.mjs";\n'
    compact_import = 'import { t as SessionManager } from "./session-manager-D37ZQpbX.mjs";\n'
    reply_import = 'import { o as normalizeLowercaseStringOrEmpty } from "./string-coerce-1VuiLaaR.mjs";\n'

    patch_file(context, [
        (context_import, context_import + IMPORT, 1),
        (
            "\treturn resolveContextTokensForModel({\n"
            "\t\t...params,\n"
            "\t\tallowAsyncLoad: false\n"
            "\t}) ?? 2e5;\n",
            "\tconst declared = resolveContextTokensForModel({\n"
            "\t\t...params,\n"
            "\t\tallowAsyncLoad: false\n"
            "\t}) ?? 2e5;\n"
            "\treturn axleEffectiveTurnBudget({\n"
            "\t\tprovider: params.provider,\n"
            "\t\tmodel: params.model,\n"
            "\t\tdeclaredTokens: declared\n"
            "\t});\n",
            1,
        ),
    ], args.mode)

    threshold_old = (
        "\tconst contextWindow = Math.max(1, Math.floor(params.contextWindowTokens));\n"
        "\tconst reserveTokens = Math.max(0, Math.floor(params.reserveTokensFloor));\n"
        "\treturn Math.max(0, contextWindow - reserveTokens, Math.floor(params.minimumThresholdTokens ?? 0));\n"
    )
    threshold_new = (
        "\tconst contextWindow = Math.max(1, Math.floor(params.contextWindowTokens));\n"
        "\tconst reserveTokens = Math.max(0, Math.floor(params.reserveTokensFloor));\n"
        "\tconst upstream = Math.max(0, contextWindow - reserveTokens, Math.floor(params.minimumThresholdTokens ?? 0));\n"
        "\treturn axleCardSubscriptionThreshold(axleProactiveThreshold(upstream, contextWindow), params);\n"
    )
    triggered_old = (
        "\tlogVerbose(`preflightCompaction triggered: sessionKey=${params.sessionKey} tokenCount=${tokenCountForCompaction ?? freshPersistedTokens ?? \"undefined\"} threshold=${threshold} trigger=${compactionTrigger} activeTranscriptBytes=${activeTranscriptBytes ?? \"undefined\"} maxActiveTranscriptBytes=${maxActiveTranscriptBytes ?? \"undefined\"}`);\n"
        "\tassertActive();\n"
    )
    triggered_new = (
        "\tlogVerbose(`preflightCompaction triggered: sessionKey=${params.sessionKey} tokenCount=${tokenCountForCompaction ?? freshPersistedTokens ?? \"undefined\"} threshold=${threshold} trigger=${compactionTrigger} activeTranscriptBytes=${activeTranscriptBytes ?? \"undefined\"} maxActiveTranscriptBytes=${maxActiveTranscriptBytes ?? \"undefined\"}`);\n"
        "\tif (!params.axleForceBlocking) {\n"
        "\t\tconst axleTokens = tokenCountForCompaction ?? freshPersistedTokens ?? 0;\n"
        "\t\tconst axleDecision = axleCompactionTiming({\n"
        "\t\t\ttokens: axleTokens,\n"
        "\t\t\tbudget: contextWindowTokens,\n"
        "\t\t\tbyteTrigger: shouldCompactByTranscriptBytes,\n"
        "\t\t\tinFlight: axleBackgroundInFlight(compactionSessionKey),\n"
        "\t\t\tsessionKey: compactionSessionKey,\n"
        "\t\t\tprovider: params.followupRun.run.provider,\n"
        "\t\t\tmodel: params.followupRun.run.model ?? params.defaultModel\n"
        "\t\t});\n"
        "\t\tif (axleDecision === \"defer\") {\n"
        "\t\t\taxleNoteBackgroundCompaction(compactionSessionKey, () => runSessionCompactionIfNeeded({\n"
        "\t\t\t\t...params,\n"
        "\t\t\t\tsessionEntry: compactionStore[compactionSessionKey] ?? entry,\n"
        "\t\t\t\taxleForceBlocking: true\n"
        "\t\t\t}));\n"
        "\t\t\taxleLogCompaction({\n"
        "\t\t\t\tevent: \"axle_compaction_deferred\",\n"
        "\t\t\t\tsessionKey: compactionSessionKey,\n"
        "\t\t\t\ttokens: axleTokens,\n"
        "\t\t\t\tbudget: contextWindowTokens\n"
        "\t\t\t});\n"
        "\t\t\treturn entry ?? params.sessionEntry;\n"
        "\t\t}\n"
        "\t\tif (axleDecision === \"join\") {\n"
        "\t\t\tawait axleAwaitBackgroundCompaction(compactionSessionKey);\n"
        "\t\t\treturn runSessionCompactionIfNeeded({\n"
        "\t\t\t\t...params,\n"
        "\t\t\t\tsessionEntry: compactionStore[compactionSessionKey] ?? entry,\n"
        "\t\t\t\taxleForceBlocking: true\n"
        "\t\t\t});\n"
        "\t\t}\n"
        "\t}\n"
        "\tassertActive();\n"
    )
    throw_old = "\t\t\tthrow new Error(`Preflight compaction required but failed: ${reason}`);\n"
    throw_new = (
        "\t\t\tif (axlePreflightFailureAction(reason) === \"throw\") throw new Error(`Preflight compaction required but failed: ${reason}`);\n"
        "\t\t\taxleLogCompaction({ event: \"axle_compaction_proceed\", sessionKey: params.sessionKey, reason });\n"
        "\t\t\treturn entry ?? params.sessionEntry;\n"
    )
    call_old = (
        "\tconst threshold = resolveCompactionThreshold({\n"
        "\t\tcontextWindowTokens,\n"
        "\t\treserveTokensFloor,\n"
        "\t\tminimumThresholdTokens: responsesServerCompactionThreshold\n"
        "\t});\n"
    )
    call_new = (
        "\tconst threshold = resolveCompactionThreshold({\n"
        "\t\tcontextWindowTokens,\n"
        "\t\treserveTokensFloor,\n"
        "\t\tminimumThresholdTokens: responsesServerCompactionThreshold,\n"
        "\t\tsessionKey: compactionSessionKey,\n"
        "\t\tprovider: params.followupRun.run.provider,\n"
        "\t\tmodel: params.followupRun.run.model ?? params.defaultModel\n"
        "\t});\n"
    )
    patch_file(memory, [
        (memory_import, memory_import + IMPORT, 1),
        (threshold_old, threshold_new, 1),
        (call_old, call_new, 1),
        (triggered_old, triggered_new, 1),
        (throw_old, throw_new, 1),
    ], args.mode)

    persist_old = "\t\t\t\t\tlogVerbose(`failed to persist usage update: ${outcome.error.message}`);\n\t\t\t\t\treturn snapshot.entry;\n"
    persist_new = (
        "\t\t\t\t\tlogVerbose(`failed to persist usage update: ${outcome.error.message}`);\n"
        "\t\t\t\t\taxleKickBackgroundCompaction(sessionKey);\n"
        "\t\t\t\t\treturn snapshot.entry;\n"
    )
    overflow_helper_old = "function buildContextOverflowRecoveryText(params) {\n"
    overflow_helper_new = (
        "async function axleRecoverOverflowTurn(turn, runtimeConfig, state, reason) {\n"
        "\tconst already = state.axleOverflowRecoveryAttempted === true;\n"
        "\tstate.axleOverflowRecoveryAttempted = true;\n"
        "\taxleLogCompaction({\n"
        "\t\tevent: already ? \"axle_compaction_overflow_unrecovered\" : \"axle_compaction_overflow_recover\",\n"
        "\t\tsessionKey: turn.sessionKey,\n"
        "\t\treason\n"
        "\t});\n"
        "\tif (already) return false;\n"
        "\ttry {\n"
        "\t\tconst recovered = await axleCompactEmbeddedAgentSessionDirect({\n"
        "\t\t\tsessionId: turn.followupRun.run.sessionId,\n"
        "\t\t\tsessionKey: turn.sessionKey,\n"
        "\t\t\tconfig: runtimeConfig,\n"
        "\t\t\tprovider: turn.followupRun.run.provider,\n"
        "\t\t\tmodel: turn.followupRun.run.model,\n"
        "\t\t\tworkspaceDir: turn.followupRun.run.workspaceDir,\n"
        "\t\t\tcwd: turn.followupRun.run.cwd,\n"
        "\t\t\tagentDir: turn.followupRun.run.agentDir,\n"
        "\t\t\tagentId: turn.followupRun.run.agentId,\n"
        "\t\t\tauthProfileId: turn.followupRun.run.authProfileId,\n"
        "\t\t\tthinkLevel: turn.followupRun.run.thinkLevel,\n"
        "\t\t\ttrigger: \"overflow\",\n"
        "\t\t\tforce: true,\n"
        "\t\t\tabortSignal: turn.replyOperation?.abortSignal ?? turn.opts?.abortSignal\n"
        "\t\t});\n"
        "\t\treturn axleOverflowRecoverySucceeded(recovered);\n"
        "\t} catch (err) {\n"
        "\t\taxleLogCompaction({\n"
        "\t\t\tevent: \"axle_compaction_overflow_recover_failed\",\n"
        "\t\t\tsessionKey: turn.sessionKey,\n"
        "\t\t\treason: err instanceof Error ? err.message : String(err)\n"
        "\t\t});\n"
        "\t\treturn false;\n"
        "\t}\n"
        "}\n"
        "function buildContextOverflowRecoveryText(params) {\n"
    )
    quoted_old = "\"⚠️ Auto-compaction could not recover this turn. I kept this conversation mapped to the current session. Please try again, use /compact, or use /new to start a fresh session.\""
    quoted_new = "(axleLogCompaction({ event: \"axle_compaction_user_error_suppressed\", reason: \"overflow_recovery\" }), \"\")"
    compaction_failure_old = (
        "\tif (isCompactionFailure) {\n"
        "\t\ttakePendingLifecycleTerminal().emit(\"error\", err);\n"
        "\t\tdefaultRuntime.error(`Auto-compaction failed (${message}). Preserving existing session mapping for ${turn.sessionKey ?? turn.followupRun.run.sessionId}.`);\n"
        "\t\tturn.replyOperation?.fail(\"run_failed\", err);\n"
        "\t\treturn finalFailure(buildContextOverflowRecoveryText({\n"
    )
    compaction_failure_new = (
        "\tif (isCompactionFailure) {\n"
        "\t\tif (await axleRecoverOverflowTurn(turn, params.runtimeConfig, params.state, message)) {\n"
        "\t\t\tparams.state.pendingLifecycleTerminal = void 0;\n"
        "\t\t\treturn { kind: \"retry\" };\n"
        "\t\t}\n"
        "\t\ttakePendingLifecycleTerminal().emit(\"error\", err);\n"
        "\t\tdefaultRuntime.error(`Auto-compaction failed (${message}). Preserving existing session mapping for ${turn.sessionKey ?? turn.followupRun.run.sessionId}.`);\n"
        "\t\tturn.replyOperation?.fail(\"run_failed\", err);\n"
        "\t\treturn finalFailure(buildContextOverflowRecoveryText({\n"
    )
    settle_old = (
        "\tif (isCompactionFailure || embeddedError?.kind === \"role_ordering\") {\n"
        "\t\temitSettledLifecycleError(new Error(terminalErrorMessage ?? \"Agent run failed\"));\n"
        "\t\tif (isCompactionFailure) defaultRuntime.error(`Auto-compaction failed (${embeddedError.message}). Preserving existing session mapping for ${turn.sessionKey ?? turn.followupRun.run.sessionId}.`);\n"
    )
    settle_new = (
        "\tif (isCompactionFailure || embeddedError?.kind === \"role_ordering\") {\n"
        "\t\tif (isCompactionFailure && await axleRecoverOverflowTurn(turn, cycle.runtimeConfig, cycle.state, embeddedError.message)) return { kind: \"retry\" };\n"
        "\t\temitSettledLifecycleError(new Error(terminalErrorMessage ?? \"Agent run failed\"));\n"
        "\t\tif (isCompactionFailure) defaultRuntime.error(`Auto-compaction failed (${embeddedError.message}). Preserving existing session mapping for ${turn.sessionKey ?? turn.followupRun.run.sessionId}.`);\n"
    )
    cycle_old = (
        "\t\tif (cycle.kind === \"aborted\") return {\n"
        "\t\t\t...cycle,\n"
        "\t\t\tsessionWriter: fallbackCycleState.sessionWriter\n"
        "\t\t};\n"
    )
    cycle_new = (
        "\t\tif (cycle.kind === \"retry\") continue;\n"
        "\t\tif (cycle.kind === \"aborted\") return {\n"
        "\t\t\t...cycle,\n"
        "\t\t\tsessionWriter: fallbackCycleState.sessionWriter\n"
        "\t\t};\n"
    )
    break_old = "\t\tbreak;\n\t}\n\tconst { runResult,"
    break_new = (
        "\t\tconst axleOverflowError = cycle.runResult?.meta?.error;\n"
        "\t\tconst axleOverflowMessage = axleOverflowError?.message ?? \"\";\n"
        "\t\tif (axleOverflowError && !cycle.runResult?.payloads?.some((payload) => normalizeOptionalString(payload.text)) && isContextOverflowError(axleOverflowMessage) && await axleRecoverOverflowTurn(params, runtimeConfig, fallbackCycleState, axleOverflowMessage)) continue;\n"
        "\t\tbreak;\n"
        "\t}\n"
        "\tconst { runResult,"
    )
    patch_file(runtime, [
        (runtime_import, runtime_import + IMPORT + DIRECT_IMPORT, 1),
        (persist_old, persist_new, 1),
        (overflow_helper_old, overflow_helper_new, 1),
        (quoted_old, quoted_new, 1),
        (compaction_failure_old, compaction_failure_new, 1),
        (settle_old, settle_new, 1),
        (cycle_old, cycle_new, 1),
        (break_old, break_new, 1),
    ], args.mode)

    chain_old = (
        "\t\t\t\tif (transcriptBytePreflightAuthority || params.config?.agents?.defaults?.compaction?.model?.trim() || (resolveCompactionFallbacksOverride(params) ?? resolveAgentModelFallbackValues(params.config?.agents?.defaults?.model)).length === 0) return await compactEmbeddedAgentSessionDirectOnce(params);\n"
    )
    chain_new = (
        "\t\t\t\tif (transcriptBytePreflightAuthority) return await compactEmbeddedAgentSessionDirectOnce(params);\n"
        "\t\t\t\tif (params.config?.agents?.defaults?.compaction?.model?.trim() || (resolveCompactionFallbacksOverride(params) ?? resolveAgentModelFallbackValues(params.config?.agents?.defaults?.model)).length === 0) return (await axleRunCompactionChain({\n"
        "\t\t\t\t\tconfigModel: params.config?.agents?.defaults?.compaction?.model,\n"
        "\t\t\t\t\tfallbacks: resolveCompactionFallbacksOverride(params),\n"
        "\t\t\t\t\tsignal: params.abortSignal,\n"
        "\t\t\t\t\tkeepUserTurns: params.config?.agents?.defaults?.compaction?.recentTurnsPreserve,\n"
        "\t\t\t\t\tloadEntries: () => {\n"
        "\t\t\t\t\t\ttry {\n"
        "\t\t\t\t\t\t\treturn SessionManager.open(params.sessionTarget).getBranch();\n"
        "\t\t\t\t\t\t} catch (err) {\n"
        "\t\t\t\t\t\t\taxleLogCompaction({ event: \"axle_compaction_branch_read_failed\", sessionKey: params.sessionKey, reason: err instanceof Error ? err.message : String(err) });\n"
        "\t\t\t\t\t\t\treturn [];\n"
        "\t\t\t\t\t\t}\n"
        "\t\t\t\t\t},\n"
        "\t\t\t\t\tapplyPlan: async (plan) => {\n"
        "\t\t\t\t\t\tconst manager = SessionManager.open(params.sessionTarget);\n"
        "\t\t\t\t\t\tawait withSessionManagerWrite(manager, () => {\n"
        "\t\t\t\t\t\t\tmanager.appendCompaction(plan.summary, plan.firstKeptEntryId, plan.tokensBefore, plan.details, false);\n"
        "\t\t\t\t\t\t});\n"
        "\t\t\t\t\t\treturn true;\n"
        "\t\t\t\t\t},\n"
        "\t\t\t\t\tcompactOnce: (model, ctx) => compactEmbeddedAgentSessionDirectOnce({\n"
        "\t\t\t\t\t\t...params,\n"
        "\t\t\t\t\t\tprovider: model.provider,\n"
        "\t\t\t\t\t\tmodel: model.model,\n"
        "\t\t\t\t\t\tattempt: ctx.attempt,\n"
        "\t\t\t\t\t\tmaxAttempts: ctx.maxAttempts,\n"
        "\t\t\t\t\t\taxleCompactionModelPinned: true\n"
        "\t\t\t\t\t})\n"
        "\t\t\t\t})).result;\n"
    )
    target_old = (
        "\t\t\t\t\tmodelSelectionLocked: params.modelSelectionLocked,\n"
        "\t\t\t\t\tdefaultProvider: DEFAULT_PROVIDER,\n"
    )
    target_new = (
        "\t\t\t\t\tmodelSelectionLocked: params.modelSelectionLocked,\n"
        "\t\t\t\t\taxleCompactionModelPinned: params.axleCompactionModelPinned,\n"
        "\t\t\t\t\tdefaultProvider: DEFAULT_PROVIDER,\n"
    )
    patch_file(compact, [
        (compact_import, compact_import + IMPORT, 1),
        (chain_old, chain_new, 1),
        (target_old, target_new, 1),
    ], args.mode)

    override_old = "\tconst override = params.modelSelectionLocked ? void 0 : params.config?.agents?.defaults?.compaction?.model?.trim();\n"
    override_new = "\tconst override = params.modelSelectionLocked || params.axleCompactionModelPinned ? void 0 : params.config?.agents?.defaults?.compaction?.model?.trim();\n"
    patch_file(maintenance, [
        (override_old, override_new + MARKER + "\n", 1),
    ], args.mode)

    reply_old = (
        "\treturn `${isTimeout ? \"⚠️ This conversation is too long, and shortening it took too long.\" : \"⚠️ This conversation is too long, and OpenClaw couldn't shorten it.\"}${reasonSuffix} Try again, use /compact, or use /new to start a fresh session.`;\n"
    )
    reply_new = (
        "\taxleLogCompaction({ event: \"axle_compaction_user_error_suppressed\", reason, timeout: isTimeout });\n"
        "\treturn axleUserFacingCompactionReply(normalizedMessage);\n"
    )
    guidance_old = 'const CONTEXT_OVERFLOW_ERROR_MESSAGE = "Context overflow: prompt too large for the model. Try /reset (or /new) to start a fresh session, or use a larger-context model.";\n'
    guidance_new = 'const CONTEXT_OVERFLOW_ERROR_MESSAGE = "Context overflow persisted after automatic compaction."; ' + MARKER + "\n"
    run_compact_old = EMBEDDED_OLD
    run_compact_new = EMBEDDED_APPLIED + " " + MARKER
    patch_file(embedded, [
        (run_compact_old, run_compact_new, 1),
    ], args.mode)
    patch_file(redact, [
        (guidance_old, guidance_new, 1),
    ], args.mode)

    patch_file(reply, [
        (reply_import, reply_import + IMPORT, 1),
        (reply_old, reply_new, 1),
    ], args.mode)

    if args.mode == "apply":
        dest = os.path.join(args.dist, MODULE)
        shutil.copyfile(module_src, dest)
        print(f"  installed: {MODULE}")


if __name__ == "__main__":
    main()
