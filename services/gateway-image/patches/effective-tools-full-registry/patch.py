#!/usr/bin/env python3
"""Opt-in full plugin registry for tools.effective inventory leases.

openclaw@2026.9.5 acquireEffectiveToolInventoryRuntimeModelContext leases a
read-only prepared model runtime with runtimePluginSelections scoped to the
session provider/model. That provider-only registry hides custom plugin tools
(for example control_api_request) even when grants already allow them. When
AXLE_EFFECTIVE_TOOLS_FULL_REGISTRY=1, omit runtimePluginSelections so the
lease keeps the full runtime plugin registry. Default (flag absent or not
"1") retains the upstream provider/model selection exactly.
"""
from __future__ import annotations

import glob
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _lib import die, parse_args, replace_once  # noqa: E402

MARKER = "/* axle effective-tools-full-registry */"
FUNCTION = "async function acquireEffectiveToolInventoryRuntimeModelContext(params)"

OLD = (
    "\tconst lease = await acquireReadOnlyPreparedModelRuntime({\n"
    "\t\tagentId,\n"
    "\t\tagentDir,\n"
    "\t\tconfig: params.cfg,\n"
    "\t\tworkspaceDir,\n"
    "\t\tloadRuntimePlugins: true,\n"
    "\t\truntimePluginSelections: [{\n"
    "\t\t\tprovider,\n"
    "\t\t\tmodelId,\n"
    "\t\t\tagentId\n"
    "\t\t}],\n"
    "\t\tallowGatewaySubagentBinding: true\n"
    "\t}, { catalogMode: \"static\" });"
)

NEW = (
    "\tconst lease = await acquireReadOnlyPreparedModelRuntime({\n"
    "\t\tagentId,\n"
    "\t\tagentDir,\n"
    "\t\tconfig: params.cfg,\n"
    "\t\tworkspaceDir,\n"
    "\t\tloadRuntimePlugins: true,\n"
    f"\t\t...({MARKER} process.env.AXLE_EFFECTIVE_TOOLS_FULL_REGISTRY === \"1\" ? {{}} : {{\n"
    "\t\t\truntimePluginSelections: [{\n"
    "\t\t\t\tprovider,\n"
    "\t\t\t\tmodelId,\n"
    "\t\t\t\tagentId\n"
    "\t\t\t}]\n"
    "\t\t}),\n"
    "\t\tallowGatewaySubagentBinding: true\n"
    "\t}, { catalogMode: \"static\" });"
)


def find_all(dist: str, pattern: str, must_contain: str) -> list[str]:
    """Return every matching chunk (duplicates are patched, not rejected)."""
    pats = [pattern]
    if pattern.endswith(".js"):
        pats.append(pattern[:-3] + ".mjs")
    hits: list[str] = []
    for pat in pats:
        for path in sorted(glob.glob(os.path.join(dist, pat))):
            src = open(path, encoding="utf-8", errors="replace").read()
            if must_contain in src:
                hits.append(path)
    if not hits:
        die(f"no file matching {pats} containing {must_contain!r} under {dist}")
    return hits


def main() -> None:
    args = parse_args("effective tools full plugin registry opt-in")
    # Upstream 2026.9.5 ships one defining chunk; some builds duplicate it.
    # Patch every defining chunk. Fail only when none exist.
    targets = find_all(
        args.dist,
        "tools-effective-inventory-*.js",
        must_contain=FUNCTION,
    )
    for path in targets:
        replace_once(path, OLD, NEW, MARKER, args.mode)


if __name__ == "__main__":
    main()
