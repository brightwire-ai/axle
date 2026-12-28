#!/usr/bin/env python3
"""A session model pin is the first model to try, not a fallback lock.

openclaw@2026.9.5 returns disabled_by_model_override for a user or legacy
session pin, so resolveEffectiveModelFallbacks is [] and the run surfaces the
error. Hub agents keep pinning; the pin selects the requested model and the
agent's configured ladder still runs.
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _lib import find_one, parse_args, replace_once  # noqa: E402

MARKER = "/* axle session-pin-fallback */"


def _mark(tag: str) -> str:
    return f"/* axle session-pin-fallback: {tag} */"


OLD_AVAILABILITY = (
    "/**\n"
    "* Resolves fallback availability once for the run scope. A pinned model override disables the\n"
    "* configured ladder; splitting that fact from its models would report fallbacks that cannot run.\n"
    "*/\n"
    "function resolveModelFallbackAvailability(params) {\n"
    "\tif (params.modelSelectionLocked) return { kind: \"disabled_by_model_selection_lock\" };\n"
    "\tif (params.modelFallbacksOverride !== void 0) return modelFallbackAvailabilityFromModels(params.modelFallbacksOverride, \"explicit\");\n"
    "\tconst canUseConfiguredFallbacks = params.modelOverrideSource === \"auto\" || params.modelOverrideSource === void 0 && params.hasAutoFallbackProvenance === true;\n"
    "\tif (params.hasSessionModelOverride && !canUseConfiguredFallbacks) return { kind: \"disabled_by_model_override\" };\n"
    "\tconst hiddenSubagent = isSubagentSessionKey(params.sessionKey);\n"
    "\tconst fallbacksOverride = (params.hasSessionModelOverride ? hiddenSubagent || params.subagentSpawnLineage === true : !hiddenSubagent && params.subagentSpawnLineage === true && params.modelOverrideSource !== \"user\") ? resolveSubagentSpawnModelFallbacksOverride(params.cfg, params.agentId) : resolveAgentModelFallbacksOverride(params.cfg, params.agentId);\n"
    "\tconst source = fallbacksOverride !== void 0 || params.hasSessionModelOverride ? \"explicit\" : \"inherited\";\n"
    "\treturn modelFallbackAvailabilityFromModels(fallbacksOverride ?? resolveAgentModelFallbackValues(params.cfg.agents?.defaults?.model), source);\n"
    "}"
)

NEW_AVAILABILITY = (
    "/**\n"
    "* Resolves fallback availability once for the run scope. A user or legacy session pin\n"
    "* chooses the first model only; the configured ladder still runs. An explicit caller\n"
    "* fallbacks override and a harness model-selection lock stay strict.\n"
    "*/\n"
    "function resolveModelFallbackAvailability(params) {\n"
    "\tif (params.modelSelectionLocked) return { kind: \"disabled_by_model_selection_lock\" };\n"
    "\tif (params.modelFallbacksOverride !== void 0) return modelFallbackAvailabilityFromModels(params.modelFallbacksOverride, \"explicit\");\n"
    "\tconst canUseConfiguredFallbacks = params.modelOverrideSource === \"auto\" || params.modelOverrideSource === void 0 && params.hasAutoFallbackProvenance === true;\n"
    f"\t{MARKER}\n"
    "\tconst sessionPin = Boolean(params.hasSessionModelOverride) && !canUseConfiguredFallbacks;\n"
    "\tconst hasSessionModelOverride = sessionPin ? false : params.hasSessionModelOverride;\n"
    "\tconst hiddenSubagent = isSubagentSessionKey(params.sessionKey);\n"
    "\tconst fallbacksOverride = (hasSessionModelOverride ? hiddenSubagent || params.subagentSpawnLineage === true : !hiddenSubagent && params.subagentSpawnLineage === true && params.modelOverrideSource !== \"user\") ? resolveSubagentSpawnModelFallbacksOverride(params.cfg, params.agentId) : resolveAgentModelFallbacksOverride(params.cfg, params.agentId);\n"
    "\tconst source = fallbacksOverride !== void 0 || hasSessionModelOverride ? \"explicit\" : \"inherited\";\n"
    "\treturn modelFallbackAvailabilityFromModels(fallbacksOverride ?? resolveAgentModelFallbackValues(params.cfg.agents?.defaults?.model), source);\n"
    "}"
)

OLD_LOGGER_START = "function createFailoverDecisionLogger(base) {"
NEW_LOGGER_START = (
    "function classifyEmbeddedFailoverCallKind(sessionKey, promptErrorSource) {\n"
    f"\t{_mark('call-kind')}\n"
    "\tif (promptErrorSource === \"compaction\") return \"compaction\";\n"
    "\tconst key = String(sessionKey ?? \"\").toLowerCase();\n"
    "\tif (key.startsWith(\"subagent:\") || key.includes(\":subagent:\")) return \"subagent\";\n"
    "\tif (key.startsWith(\"cron:\") || key.includes(\":cron:\")) return \"cron\";\n"
    "\treturn sessionKey ? \"turn\" : \"unknown\";\n"
    "}\n"
    "function createFailoverDecisionLogger(base) {"
)

OLD_LEVEL = 'const level = decision === "continue_normal" ? "debug" : "warn";'
NEW_LEVEL = (
    'const level = decision === "continue_normal" && !normalizedBase.failoverReason ? "debug" : "warn"; '
    + _mark("decision-level")
)

OLD_EMBEDDED_LINE = (
    "consoleMessage: `embedded run failover decision: runId=${safeRunId} stage=${normalizedBase.stage} "
    "decision=${decision} reason=${reasonText} attempt=${normalizedBase.attemptCount ?? \"-\"} "
    "retry=${retryCount ?? \"-\"} rotations=${profileRotationCount ?? \"-\"} "
    "from=${safeSourceProvider}/${safeSourceModel}${sourceChanged ? ` to=${safeProvider}/${safeModel}` : \"\"} "
    "profile=${profileText}${rawErrorConsoleSuffix}`"
)
NEW_EMBEDDED_LINE = (
    "consoleMessage: `embedded run failover decision: runId=${safeRunId} stage=${normalizedBase.stage} "
    "decision=${decision} reason=${reasonText} callKind=${normalizedBase.callKind ?? \"unknown\"} "
    "fallbackConfigured=${normalizedBase.fallbackConfigured === true} "
    "attempt=${normalizedBase.attemptCount ?? \"-\"} "
    "retry=${retryCount ?? \"-\"} rotations=${profileRotationCount ?? \"-\"} "
    "from=${safeSourceProvider}/${safeSourceModel}${sourceChanged ? ` to=${safeProvider}/${safeModel}` : \"\"} "
    "profile=${profileText}${rawErrorConsoleSuffix}` "
    + _mark("embedded-line")
)

OLD_EMBEDDED_FIELD = "\t\t\tstage: normalizedBase.stage,\n\t\t\tdecision,"
NEW_EMBEDDED_FIELD = (
    "\t\t\tstage: normalizedBase.stage,\n"
    "\t\t\tcallKind: normalizedBase.callKind ?? \"unknown\",\n"
    "\t\t\tdecision, "
    + _mark("embedded-field")
)

OLD_DESTRUCTURE = (
    "const { aborted, externalAbort: projectedExternalAbort, idleTimedOut, promptError, timedOut } "
    "= projectAgentRunAttemptTerminal(attempt.terminal);"
)
NEW_DESTRUCTURE = (
    "const { aborted, externalAbort: projectedExternalAbort, idleTimedOut, promptError, promptErrorSource, timedOut } "
    "= projectAgentRunAttemptTerminal(attempt.terminal); "
    + _mark("prompt-source")
)

OLD_ASSISTANT_CALL = (
    "createFailoverDecisionLogger({\n"
    "\t\tstage: \"assistant\",\n"
    "\t\trunId: runInput.runParams.runId,\n"
    "\t\trawError: failedAssistant?.errorMessage?.trim(),\n"
    "\t\tfailoverReason: effectiveFailoverReason,\n"
    "\t\tprofileFailureReason: assistantProfileFailureReason,\n"
    "\t\tprovider: activeErrorContext.provider,\n"
    "\t\tmodel: activeErrorContext.model,\n"
    "\t\tsourceProvider: failedAssistant?.provider ?? provider,\n"
    "\t\tsourceModel: failedAssistant?.model ?? modelId,\n"
    "\t\tprofileId: runtime.lastProfileId,\n"
    "\t\tfallbackConfigured: runInput.fallbackConfigured,\n"
    "\t\ttimedOut,\n"
    "\t\taborted,\n"
    "\t\tretryCount: input.failover.transientRetryCount,\n"
    "\t\tprofileRotationCount: input.overloadProfileRotations,\n"
    "\t\tattemptCount: input.traceAttempts.length + 1\n"
    "\t});"
)
NEW_ASSISTANT_CALL = (
    "createFailoverDecisionLogger({\n"
    "\t\tstage: \"assistant\",\n"
    "\t\trunId: runInput.runParams.runId,\n"
    "\t\trawError: failedAssistant?.errorMessage?.trim(),\n"
    "\t\tfailoverReason: effectiveFailoverReason,\n"
    "\t\tprofileFailureReason: assistantProfileFailureReason,\n"
    "\t\tprovider: activeErrorContext.provider,\n"
    "\t\tmodel: activeErrorContext.model,\n"
    "\t\tsourceProvider: failedAssistant?.provider ?? provider,\n"
    "\t\tsourceModel: failedAssistant?.model ?? modelId,\n"
    "\t\tprofileId: runtime.lastProfileId,\n"
    "\t\tfallbackConfigured: runInput.fallbackConfigured,\n"
    "\t\ttimedOut,\n"
    "\t\taborted,\n"
    "\t\tretryCount: input.failover.transientRetryCount,\n"
    "\t\tprofileRotationCount: input.overloadProfileRotations,\n"
    "\t\tattemptCount: input.traceAttempts.length + 1,\n"
    "\t\tcallKind: classifyEmbeddedFailoverCallKind(runInput.runParams.sessionKey, promptErrorSource)\n"
    f"\t}}); {_mark('assistant')}"
)

OLD_PROMPT_CALL = (
    "createFailoverDecisionLogger({\n"
    "\t\tstage: \"prompt\",\n"
    "\t\trunId: runInput.runParams.runId,\n"
    "\t\trawError: errorText,\n"
    "\t\tfailoverReason: promptFailoverReason,\n"
    "\t\tprofileFailureReason: promptProfileFailureReason,\n"
    "\t\tprovider: preparedRuntime.provider,\n"
    "\t\tmodel: preparedRuntime.modelId,\n"
    "\t\tsourceProvider: preparedRuntime.provider,\n"
    "\t\tsourceModel: preparedRuntime.modelId,\n"
    "\t\tprofileId: failedProfileId,\n"
    "\t\tfallbackConfigured: runInput.fallbackConfigured,\n"
    "\t\taborted: terminal.aborted,\n"
    "\t\tretryCount: input.failover.transientRetryCount,\n"
    "\t\tattemptCount: input.traceAttempts.length + 1\n"
    "\t});"
)
NEW_PROMPT_CALL = (
    "createFailoverDecisionLogger({\n"
    "\t\tstage: \"prompt\",\n"
    "\t\trunId: runInput.runParams.runId,\n"
    "\t\trawError: errorText,\n"
    "\t\tfailoverReason: promptFailoverReason,\n"
    "\t\tprofileFailureReason: promptProfileFailureReason,\n"
    "\t\tprovider: preparedRuntime.provider,\n"
    "\t\tmodel: preparedRuntime.modelId,\n"
    "\t\tsourceProvider: preparedRuntime.provider,\n"
    "\t\tsourceModel: preparedRuntime.modelId,\n"
    "\t\tprofileId: failedProfileId,\n"
    "\t\tfallbackConfigured: runInput.fallbackConfigured,\n"
    "\t\taborted: terminal.aborted,\n"
    "\t\tretryCount: input.failover.transientRetryCount,\n"
    "\t\tattemptCount: input.traceAttempts.length + 1,\n"
    "\t\tcallKind: classifyEmbeddedFailoverCallKind(runInput.runParams.sessionKey, terminal.promptErrorSource)\n"
    f"\t}}); {_mark('prompt')}"
)

OLD_RUN_OBS = (
    "\tconst runObs = {\n"
    "\t\t...runAttribution,\n"
    "\t\trequestedProvider: params.provider,\n"
    "\t\trequestedModel: params.model,\n"
    "\t\tfallbackConfigured: hasFallbackCandidates\n"
    "\t};"
)
NEW_RUN_OBS = (
    "\tconst callKind = params.callKind ?? (() => {\n"
    "\t\tconst key = String(params.sessionKey ?? \"\").toLowerCase();\n"
    "\t\tif (key.startsWith(\"subagent:\") || key.includes(\":subagent:\")) return \"subagent\";\n"
    "\t\tif (key.startsWith(\"cron:\") || key.includes(\":cron:\")) return \"cron\";\n"
    "\t\treturn params.sessionKey ? \"turn\" : \"unknown\";\n"
    "\t})();\n"
    "\tconst runObs = {\n"
    "\t\t...runAttribution,\n"
    "\t\trequestedProvider: params.provider,\n"
    "\t\trequestedModel: params.model,\n"
    "\t\tfallbackConfigured: hasFallbackCandidates,\n"
    f"\t\tcallKind {_mark('runner')}\n"
    "\t};"
)

OLD_FALLBACK_FIELD = "\t\treason: params.reason,\n\t\tstatus: params.status,\n\t\tcode: params.code,"
NEW_FALLBACK_FIELD = (
    "\t\treason: params.reason,\n"
    "\t\tcallKind: params.callKind ?? \"unknown\",\n"
    "\t\tstatus: params.status,\n"
    "\t\tcode: params.code, "
    + _mark("fallback-field")
)

OLD_FALLBACK_LINE = (
    "consoleMessage: `model fallback decision: decision=${params.decision} "
    "requested=${sanitizeForLog(params.requestedProvider)}/${sanitizeForLog(params.requestedModel)} "
    "candidate=${sanitizeForLog(params.candidate.provider)}/${sanitizeForLog(params.candidate.model)} "
    "reason=${reasonText}${providerErrorTypeSuffix} next=${nextText}${detailSuffix}${suppressedSuffix}`"
)
NEW_FALLBACK_LINE = (
    "consoleMessage: `model fallback decision: decision=${params.decision} "
    "requested=${sanitizeForLog(params.requestedProvider)}/${sanitizeForLog(params.requestedModel)} "
    "candidate=${sanitizeForLog(params.candidate.provider)}/${sanitizeForLog(params.candidate.model)} "
    "reason=${reasonText} callKind=${params.callKind ?? \"unknown\"}${providerErrorTypeSuffix} "
    "next=${nextText}${detailSuffix}${suppressedSuffix}` "
    + _mark("fallback-line")
)

OLD_COMPACT = (
    "sessionKey: fallbackSessionKey,\n"
    "\t\t\t\t\tuserLockedAuthProfileId: params.authProfileIdSource === \"user\" ? params.authProfileId : void 0,"
)
NEW_COMPACT = (
    "sessionKey: fallbackSessionKey,\n"
    f"\t\t\t\t\tcallKind: \"compaction\", {_mark('compaction')}\n"
    "\t\t\t\t\tuserLockedAuthProfileId: params.authProfileIdSource === \"user\" ? params.authProfileId : void 0,"
)


def main() -> None:
    args = parse_args("session pin keeps the configured model fallback ladder")
    scope = find_one(args.dist, "agent-scope-*.js", must_contain="function resolveModelFallbackAvailability")
    replace_once(scope, OLD_AVAILABILITY, NEW_AVAILABILITY, MARKER, args.mode)

    embedded = find_one(args.dist, "embedded-agent-*.js", must_contain="function createFailoverDecisionLogger")
    replace_once(embedded, OLD_LOGGER_START, NEW_LOGGER_START, _mark("call-kind"), args.mode)
    replace_once(embedded, OLD_LEVEL, NEW_LEVEL, _mark("decision-level"), args.mode)
    replace_once(embedded, OLD_EMBEDDED_LINE, NEW_EMBEDDED_LINE, _mark("embedded-line"), args.mode)
    replace_once(embedded, OLD_EMBEDDED_FIELD, NEW_EMBEDDED_FIELD, _mark("embedded-field"), args.mode)
    replace_once(embedded, OLD_DESTRUCTURE, NEW_DESTRUCTURE, _mark("prompt-source"), args.mode)
    replace_once(embedded, OLD_ASSISTANT_CALL, NEW_ASSISTANT_CALL, _mark("assistant"), args.mode)
    replace_once(embedded, OLD_PROMPT_CALL, NEW_PROMPT_CALL, _mark("prompt"), args.mode)

    runner = find_one(args.dist, "model-fallback-runner-*.js", must_contain="function runWithModelFallbackInternal")
    replace_once(runner, OLD_RUN_OBS, NEW_RUN_OBS, _mark("runner"), args.mode)

    attempt = find_one(args.dist, "model-fallback-attempt-*.js", must_contain="function logModelFallbackDecision")
    replace_once(attempt, OLD_FALLBACK_FIELD, NEW_FALLBACK_FIELD, _mark("fallback-field"), args.mode)
    replace_once(attempt, OLD_FALLBACK_LINE, NEW_FALLBACK_LINE, _mark("fallback-line"), args.mode)

    compact = find_one(args.dist, "compact-*.js", must_contain="sessionKey: fallbackSessionKey,")
    replace_once(compact, OLD_COMPACT, NEW_COMPACT, _mark("compaction"), args.mode)


if __name__ == "__main__":
    main()
