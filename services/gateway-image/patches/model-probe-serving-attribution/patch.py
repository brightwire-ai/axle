#!/usr/bin/env python3
"""Name the model that served a gateway `agent` turn on the run's agentMeta.

openclaw@2026.9.5 settles an embedded run without putting the serving
provider/model on the RPC result the caller sees. The final `agent` response
carries payloads, meta (durationMs, agentMeta with usage/lastCallUsage) and
status/summary/stopReason; `agent.wait` (run-wait-*.mjs waitForAgentRunReply)
answers status/replyText/endedAt/stopReason/livenessState. None of these name
the model that actually served, and model-fallback-runner-*.mjs's runObs keeps
only requestedProvider/requestedModel — the served identity exists inside the
run (fallbackCycleState.attemptedRuntimeProvider/Model on the final cycle in
agent-runner.runtime-*.mjs; input.provider/input.modelId in the embedded
agent's settle path) but is not surfaced. A caller that pinned a subscription
model therefore cannot tell `served` from `served-on-fallback` (plan
openai-subscription-model-probe, Q1/OP04).

This patch stamps { provider, model } of the settling attempt onto
input.agentMeta — the same object the result's meta.agentMeta serializes and
the one usage-oauth-record reads for per-turn token counts — immediately
before the embedded agent's success bookkeeping
(markEmbeddedRunAuthProfileSuccess). Additive only: one guarded field on an
existing object, no control-flow change, no logging.

Apply order (apply.sh sorts names): runs before oauth-expired-refresh,
session-pin-fallback and usage-oauth-record on embedded-agent-*.mjs. The
markEmbeddedRunAuthProfileSuccess block is re-emitted byte-identical, so
usage-oauth-record's anchor on the same block still matches exactly once
after this patch (its embedded hunks append fields inside the call).
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _lib import find_one, parse_args, replace_once  # noqa: E402

MARKER = "/* axle model-probe-serving-attribution */"

# Pristine openclaw@2026.9.5 embedded-agent-*.mjs settle-path block (the same
# anchor usage-oauth-record patches; quoted verbatim from its patch.py, whose
# anchors are machine-checked against the pristine package by Cloud Build
# check-patches). Uniqueness in the file is upstream's own property.
OLD_SUCCESS_HOOK = (
    "\t\tmarkEmbeddedRunAuthProfileSuccess({\n"
    "\t\t\tauthProfileStateMode: input.runParams.authProfileStateMode,\n"
    "\t\t\tprofileId: input.authProfileId,\n"
    "\t\t\tprofileStore: input.profileFailureStore,\n"
    "\t\t\tprovider: input.provider,\n"
    "\t\t\tmodelId: input.modelId,\n"
    "\t\t\tagentDir: input.runParams.agentDir,\n"
    "\t\t\trunId: input.runParams.runId,\n"
    "\t\t\tsessionId: input.runParams.sessionId\n"
    "\t\t});\n"
)
NEW_SUCCESS_HOOK = (
    "\t\tif (input.agentMeta && typeof input.agentMeta === \"object\") {\n"
    "\t\t\tinput.agentMeta.axleServed = { provider: input.provider ?? null, model: input.modelId ?? null }; /* axle model-probe-serving-attribution */\n"
    "\t\t}\n"
) + OLD_SUCCESS_HOOK


def main() -> None:
    args = parse_args("stamp the serving provider/model on the run agentMeta")
    agent = find_one(args.dist, "embedded-agent-*.js", must_contain="function markEmbeddedRunAuthProfileSuccess")
    replace_once(agent, OLD_SUCCESS_HOOK, NEW_SUCCESS_HOOK, MARKER, args.mode)


if __name__ == "__main__":
    main()
