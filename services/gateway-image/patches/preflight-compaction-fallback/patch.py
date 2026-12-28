#!/usr/bin/env python3
"""Preflight/in-turn compaction hops on an auth-profile cooldown (RL02).

openclaw@2026.9.5: prepare-auth throws a plain
  Error('Auth profile "<id>" is temporarily unavailable for <provider>/<model>.')
when the selected profile is in cooldown. Compaction returns that as
{ ok:false, reason }, and classifyCompactionFallbackResult only advances the
runWithModelFallback loop when coerceToFailoverError recognizes the error. The
shared classifier returns null for this sentence, so the loop stops on the
primary and preflight throws "Preflight compaction required but failed: ...".
This patch classifies that one sentence as rate_limit on the compaction path
only. Normal turns, modelSelectionLocked and explicit fallbacks are unchanged.
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _lib import find_one, parse_args, replace_once  # noqa: E402

MARKER = "/* axle preflight-compaction-fallback */"

OLD = (
    "\t\t\t\t\t\tconst failoverError = coerceToFailoverError(failureError, {\n"
    "\t\t\t\t\t\t\tprovider,\n"
    "\t\t\t\t\t\t\tmodel\n"
    "\t\t\t\t\t\t});\n"
    "\t\t\t\t\t\treturn failoverError ? { error: failoverError } : null;\n"
)

NEW = (
    "\t\t\t\t\t\tconst failoverError = coerceToFailoverError(failureError, {\n"
    "\t\t\t\t\t\t\tprovider,\n"
    "\t\t\t\t\t\t\tmodel\n"
    "\t\t\t\t\t\t});\n"
    "\t\t\t\t\t\tif (failoverError) return { error: failoverError };\n"
    f"\t\t\t\t\t\t{MARKER}\n"
    "\t\t\t\t\t\tconst cooldownText = String(result.failure?.rawError ?? reason);\n"
    "\t\t\t\t\t\tif (!/\\bAuth profile \"[^\"]+\" is temporarily unavailable for \\S+/.test(cooldownText)) return null;\n"
    "\t\t\t\t\t\tconst cooldownError = coerceToFailoverError(Object.assign(new Error(cooldownText), { status: 429 }), {\n"
    "\t\t\t\t\t\t\tprovider,\n"
    "\t\t\t\t\t\t\tmodel\n"
    "\t\t\t\t\t\t});\n"
    "\t\t\t\t\t\tif (cooldownError) console.warn(`[compaction] model_fallback_hop callKind=compaction reason=${cooldownError.reason} from=${provider}/${model} cause=auth_profile_cooldown`);\n"
    "\t\t\t\t\t\treturn cooldownError ? { error: cooldownError } : null;\n"
)


def main() -> None:
    args = parse_args("compaction fallback advances on an auth-profile cooldown")
    compact = find_one(args.dist, "compact-*.js", must_contain="const failureError = Object.assign(new Error(result.failure?.rawError ?? reason),")
    replace_once(compact, OLD, NEW, MARKER, args.mode)


if __name__ == "__main__":
    main()
