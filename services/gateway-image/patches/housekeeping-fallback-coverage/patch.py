#!/usr/bin/env python3
"""Title and transcript-summary model calls follow the agent's fallback chain.

openclaw@2026.10.35: conversation labels (purpose `conversation-label`) and
transcript summaries (purpose `transcript-summary`) call runIsolatedCompletion
on their own short list: the utility model once, then the regular model once.
Neither reaches runWithModelFallback, so a provider cooldown on those two
models ends the call even when the agent has configured fallbacks. Compaction
and plugin completions already use the shared runner.

This patch keeps the utility-then-regular order. When every one of those
attempts failed with a failover-classified provider error, it continues through
runWithModelFallback with the agent's configured chain. Rungs that already
failed are replayed from the recorded error and are not called again. An
explicit model override, a utility-only title, a bad request, a context
overflow, an unclassified error, and a model that answered with empty or
unusable text stay strict. The title caller's operatorAuthority goes to the
runner, which leaves out a rung its model policy does not allow.
"""
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _lib import die, find_one, parse_args, replace_once  # noqa: E402

MODULE = "axle-housekeeping-fallback.mjs"
LABEL_ATTEMPTS = "/* axle housekeeping-fallback-coverage: label-attempts */"
LABEL_CATCH = "/* axle housekeeping-fallback-coverage: label-catch */"
LABEL_CHAIN = "/* axle housekeeping-fallback-coverage: label-chain */"
SUMMARY_MODELS = "/* axle housekeeping-fallback-coverage: summary-models */"
SUMMARY_UNUSABLE = "/* axle housekeeping-fallback-coverage: summary-unusable */"
SUMMARY_CHAIN = "/* axle housekeeping-fallback-coverage: summary-chain */"

LABEL_ATTEMPTS_OLD = (
    "\tconst failures = [];\n"
    "\tfor (const attempt of params.attempts) {\n"
)
LABEL_ATTEMPTS_NEW = (
    "\tconst failures = [];\n"
    f"\tconst axleLabelFailures = []; {LABEL_ATTEMPTS}\n"
    "\tlet axleLabelEmpty = false;\n"
    "\tfor (const attempt of params.attempts) {\n"
)

LABEL_CATCH_OLD = (
    "\t\t\tif (label) return label;\n"
    "\t\t} catch {\n"
    "\t\t\tassertCurrent();\n"
    "\t\t\tfailures.push(attempt.phase);\n"
)
LABEL_CATCH_NEW = (
    "\t\t\tif (label) return label;\n"
    "\t\t\taxleLabelEmpty = true;\n"
    f"\t\t}} catch (axleLabelError) {{ {LABEL_CATCH}\n"
    "\t\t\tassertCurrent();\n"
    "\t\t\tfailures.push(attempt.phase);\n"
    "\t\t\taxleLabelFailures.push({ error: axleLabelError, attempt });\n"
)

LABEL_CHAIN_OLD = (
    "\tif (failures.length > 0) throw new Error(`conversation label generation failed (${failures.join(\", \")})`);\n"
    "\treturn null;\n"
)
LABEL_CHAIN_NEW = (
    "\tif (failures.length > 0) {\n"
    f"\t\t{LABEL_CHAIN}\n"
    "\t\tif (params.axleLabelChainRung) throw axleLabelFailures[0].error;\n"
    "\t\tconst axleRegular = !axleLabelEmpty && !params.modelRef && !params.utilityOnly ? params.attempts.findLast((attempt) => attempt.phase === \"primary fallback\") : void 0;\n"
    "\t\tconst axleStart = axleRegular ? resolveAttemptSelection(params, axleRegular) : null;\n"
    "\t\tif (axleStart) {\n"
    f"\t\t\tconst {{ runHousekeepingFallbackChain }} = await import(\"./{MODULE}\");\n"
    "\t\t\tconst axleChained = await runHousekeepingFallbackChain({\n"
    "\t\t\t\tcallKind: \"conversation-label\",\n"
    "\t\t\t\tcfg: params.cfg,\n"
    "\t\t\t\tagentId: params.agentId,\n"
    "\t\t\t\tprovider: axleStart.provider,\n"
    "\t\t\t\tmodel: axleStart.modelId,\n"
    "\t\t\t\tabortSignal: params.abortSignal,\n"
    "\t\t\t\toperatorAuthority: params.operatorAuthority,\n"
    "\t\t\t\tfailures: axleLabelFailures.map(({ error, attempt }) => {\n"
    "\t\t\t\t\tconst selection = resolveAttemptSelection(params, attempt);\n"
    "\t\t\t\t\treturn { error, provider: selection?.provider, model: selection?.modelId };\n"
    "\t\t\t\t}),\n"
    "\t\t\t\trun: async (provider, model) => ({ label: await runLabelAttempts({ ...params, attempts: [{ modelRef: `${provider}/${model}`, phase: \"configured fallback\" }], skipAttempts: void 0, axleLabelChainRung: true }) })\n"
    "\t\t\t});\n"
    "\t\t\tassertCurrent();\n"
    "\t\t\tif (axleChained.ok) return axleChained.result.label;\n"
    "\t\t\tif (axleChained.attempted) failures.push(\"configured fallback\");\n"
    "\t\t}\n"
    "\t\tthrow new Error(`conversation label generation failed (${failures.join(\", \")})`);\n"
    "\t}\n"
    "\treturn null;\n"
)

SUMMARY_MODELS_OLD = (
    "\t\tconst models = [resolveUtilityModelRefForAgent({\n"
    "\t\t\tcfg: params.cfg,\n"
    "\t\t\tagentId: params.agentId\n"
    "\t\t}), primary].filter((ref) => Boolean(ref?.trim()));\n"
)
SUMMARY_MODELS_NEW = (
    "\t\tconst axleSummaryFailures = params.axleSummaryFailures ?? [];\n"
    "\t\tlet axleSummaryUnusable = false;\n"
    f"\t\tconst models = params.axleSummaryModels ?? {SUMMARY_MODELS} [resolveUtilityModelRefForAgent({{\n"
    "\t\t\tcfg: params.cfg,\n"
    "\t\t\tagentId: params.agentId\n"
    "\t\t}), primary].filter((ref) => Boolean(ref?.trim()));\n"
)

SUMMARY_UNUSABLE_OLD = (
    "\t\t\t\tif (signal.aborted) return;\n"
    "\t\t\t\tconst partitioner = createReasoningTagTextPartitioner();\n"
)
SUMMARY_UNUSABLE_NEW = (
    "\t\t\t\tif (signal.aborted) return;\n"
    f"\t\t\t\taxleSummaryUnusable = true; {SUMMARY_UNUSABLE}\n"
    "\t\t\t\tconst partitioner = createReasoningTagTextPartitioner();\n"
)

SUMMARY_CHAIN_OLD = (
    "\t\t\t} catch {}\n"
    "\t\t}\n"
    "\t};\n"
    "\ttry {\n"
    "\t\ttimer = setTimeout(() => abort.abort(), timeoutMs);\n"
)
SUMMARY_CHAIN_NEW = (
    "\t\t\t} catch (axleSummaryError) {\n"
    "\t\t\t\taxleSummaryFailures.push({ error: axleSummaryError, modelRef });\n"
    "\t\t\t}\n"
    "\t\t}\n"
    f"\t\t{SUMMARY_CHAIN}\n"
    "\t\tif (params.axleSummaryModels || axleSummaryUnusable || signal.aborted || Date.now() >= deadline || !axleSummaryFailures.length || !primary?.trim()) return;\n"
    "\t\tconst axleStart = resolveSimpleCompletionSelectionForAgent({\n"
    "\t\t\tcfg: params.cfg,\n"
    "\t\t\tagentId: params.agentId,\n"
    "\t\t\tmodelRef: primary\n"
    "\t\t});\n"
    "\t\tif (!axleStart) return;\n"
    f"\t\tconst {{ runHousekeepingFallbackChain }} = await import(\"./{MODULE}\");\n"
    "\t\tconst axleChained = await runHousekeepingFallbackChain({\n"
    "\t\t\tcallKind: \"transcript-summary\",\n"
    "\t\t\tcfg: params.cfg,\n"
    "\t\t\tagentId: params.agentId,\n"
    "\t\t\tprovider: axleStart.provider,\n"
    "\t\t\tmodel: axleStart.modelId,\n"
    "\t\t\tabortSignal: signal,\n"
    "\t\t\tfailures: axleSummaryFailures.map(({ error, modelRef }) => {\n"
    "\t\t\t\tconst selection = resolveSimpleCompletionSelectionForAgent({\n"
    "\t\t\t\t\tcfg: params.cfg,\n"
    "\t\t\t\t\tagentId: params.agentId,\n"
    "\t\t\t\t\tmodelRef\n"
    "\t\t\t\t});\n"
    "\t\t\t\treturn { error, provider: selection?.provider, model: selection?.modelId };\n"
    "\t\t\t}),\n"
    "\t\t\trun: async (provider, model) => {\n"
    "\t\t\t\tconst axleRung = [];\n"
    "\t\t\t\tconst notes = await summarizeTranscriptsWithModel({ ...params, abortSignal: signal, timeoutMs: Math.max(1, deadline - Date.now()), axleSummaryModels: [`${provider}/${model}`], axleSummaryFailures: axleRung });\n"
    "\t\t\t\tif (notes) return notes;\n"
    "\t\t\t\tthrow axleRung[0]?.error ?? new Error(\"transcript summary unavailable\");\n"
    "\t\t\t}\n"
    "\t\t});\n"
    "\t\treturn axleChained.ok ? axleChained.result : void 0;\n"
    "\t};\n"
    "\ttry {\n"
    "\t\ttimer = setTimeout(() => abort.abort(), timeoutMs);\n"
)

# Installed beside the patched modules. __RUNNER__, __FAILOVER__ and __COERCE__
# are resolved from the pinned dist when the patch runs.
HELPER = r"""// Installed by patches/housekeeping-fallback-coverage/patch.py. Do not edit in dist.
// A bad request or a context overflow is the same on every rung: no hop.
const NO_HOP_REASONS = new Set(["format", "context_overflow"]);
const COOLDOWN_SENTENCE = /\bAuth profile "[^"]+" is temporarily unavailable for \S+/;
const safe = (value) => String(value ?? "unknown").replace(/[^A-Za-z0-9._:\/-]/g, "_").slice(0, 96);
const rungKey = (provider, model) => `${String(provider).toLowerCase()}/${model}`;

let runtime;
function loadRuntime() {
	runtime ??= Promise.all([import("./__RUNNER__"), import("./__FAILOVER__")]).then(([runner, failover]) => ({
		runWithModelFallback: runner.runWithModelFallback,
		coerceToFailoverError: failover.__COERCE__
	}));
	return runtime;
}

function classify(coerceToFailoverError, error, ref) {
	let failover = coerceToFailoverError(error, ref);
	if (!failover) {
		const text = error instanceof Error ? error.message : String(error ?? "");
		if (COOLDOWN_SENTENCE.test(text)) failover = coerceToFailoverError(Object.assign(new Error(text), { status: 429 }), ref);
	}
	return failover && !NO_HOP_REASONS.has(failover.reason) ? failover : null;
}

/**
 * Continue a housekeeping call on the agent's configured fallback chain.
 * `failures` are the attempts the caller already made. The chain starts only
 * when each of them is a failover-classified provider error and the start
 * model is one of them, so a start model that answered is not called again.
 * A rung the operator's model policy does not allow is left out by the runner.
 * Never throws:
 * provider error text stays here, the caller reports its own failure.
 */
export async function runHousekeepingFallbackChain(params) {
	let attempted = false;
	try {
		if (!params.failures?.length) return { ok: false, attempted };
		const { runWithModelFallback, coerceToFailoverError } = await loadRuntime();
		const replay = new Map();
		for (const failure of params.failures) {
			if (!failure.provider || !failure.model) return { ok: false, attempted };
			const ref = { provider: failure.provider, model: failure.model };
			const failover = classify(coerceToFailoverError, failure.error, ref);
			if (!failover) return { ok: false, attempted };
			replay.set(rungKey(ref.provider, ref.model), failover);
		}
		if (!replay.has(rungKey(params.provider, params.model))) return { ok: false, attempted };
		const outcome = await runWithModelFallback({
			cfg: params.cfg,
			agentId: params.agentId,
			provider: params.provider,
			model: params.model,
			callKind: params.callKind,
			abortSignal: params.abortSignal,
			...params.operatorAuthority ? { operatorAuthority: params.operatorAuthority } : {},
			skipAuthProfileRuntime: true,
			requestedRouteResolution: "resolved",
			canFallbackAfterError: ({ provider, model, error, attempt, total }) => {
				const failover = classify(coerceToFailoverError, error, { provider, model });
				if (!failover) return false;
				if (attempt < total) console.warn(`[housekeeping] model_fallback_hop callKind=${safe(params.callKind)} reason=${safe(failover.reason)} from=${safe(provider)}/${safe(model)}`);
				return true;
			},
			run: async (provider, model) => {
				const failed = replay.get(rungKey(provider, model));
				if (failed) throw failed;
				attempted = true;
				return await params.run(provider, model);
			}
		});
		return { ok: true, attempted: true, result: outcome.result, provider: outcome.provider, model: outcome.model };
	} catch {
		return { ok: false, attempted };
	}
}
"""


def render_helper(dist: str) -> str:
    runner = find_one(dist, "model-fallback-runner-*.mjs", must_contain="export { runWithModelFallback };")
    failover = find_one(dist, "failover-error-*.mjs", must_contain="function coerceToFailoverError(err, context) {")
    with open(failover, encoding="utf-8") as handle:
        exports = re.findall(r"\bcoerceToFailoverError as ([A-Za-z_$][\w$]*)", handle.read())
    if len(exports) != 1:
        die(f"coerceToFailoverError export not unique ({len(exports)}x) in {os.path.basename(failover)}")
    return (
        HELPER.replace("__RUNNER__", os.path.basename(runner))
        .replace("__FAILOVER__", os.path.basename(failover))
        .replace("__COERCE__", exports[0])
    )


def main() -> None:
    args = parse_args("title and transcript-summary calls follow the configured fallback chain")
    label = find_one(args.dist, "conversation-label-generator-*.mjs", must_contain="async function runLabelAttempts(params) {")
    summary = find_one(args.dist, "capture-summary-*.mjs", must_contain="async function summarizeTranscriptsWithModel(params) {")
    helper = render_helper(args.dist)
    replace_once(label, LABEL_ATTEMPTS_OLD, LABEL_ATTEMPTS_NEW, LABEL_ATTEMPTS, args.mode)
    replace_once(label, LABEL_CATCH_OLD, LABEL_CATCH_NEW, LABEL_CATCH, args.mode)
    replace_once(label, LABEL_CHAIN_OLD, LABEL_CHAIN_NEW, LABEL_CHAIN, args.mode)
    replace_once(summary, SUMMARY_MODELS_OLD, SUMMARY_MODELS_NEW, SUMMARY_MODELS, args.mode)
    replace_once(summary, SUMMARY_UNUSABLE_OLD, SUMMARY_UNUSABLE_NEW, SUMMARY_UNUSABLE, args.mode)
    replace_once(summary, SUMMARY_CHAIN_OLD, SUMMARY_CHAIN_NEW, SUMMARY_CHAIN, args.mode)
    if args.mode == "apply":
        with open(os.path.join(args.dist, MODULE), "w", encoding="utf-8") as handle:
            handle.write(helper)
        print(f"  installed: {MODULE}")


if __name__ == "__main__":
    main()
