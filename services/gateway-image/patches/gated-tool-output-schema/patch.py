#!/usr/bin/env python3
"""Treat gateAgentToolExecution results as pre-execution blocked in ToolSearchRuntime.

openclaw@2026.10.35. gateAgentToolExecution replaces a gated tool's execute
handler with `textResult(message, { gated: true })` while keeping its declared
outputSchema, without marking the result as pre-execution blocked. When the
gated tool is invoked through ToolSearchRuntime (for example `automations`
`list` or `add` on a non-owner turn without an automation grant),
assertCatalogOutputMatchesSchema validates `{ gated: true }` against the tool's
outputSchema and throws a bogus contract-mismatch error claiming side effects
may already have occurred, hiding the real authority/gating refusal.
"""

from __future__ import annotations

import os
import shutil
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _lib import die, find_one, parse_args  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
MARKER = "/* axle gated-tool-output-schema */"
MODULE = "axle-gated-tool-result.mjs"

AVAILABILITY_IMPORT = (
    "import { markGatedToolResult as axleMarkGatedToolResult } "
    f'from "./{MODULE}"; {MARKER}\n'
)

TOOL_SEARCH_IMPORT = (
    "import { isGatedToolResult as axleIsGatedToolResult, "
    "readGatedToolReason as axleReadGatedToolReason } "
    f'from "./{MODULE}"; {MARKER}\n'
)

OLD_GATE_FN = (
    "function gateAgentToolExecution(tool, message) {\n"
    "\treturn markAgentToolExecutionUnavailable(copyAgentToolAvailability(tool, {\n"
    "\t\t...tool,\n"
    "\t\tprepareArguments: void 0,\n"
    "\t\tprepareBeforeToolCallParams: void 0,\n"
    "\t\tfinalizeBeforeToolCallParams: void 0,\n"
    "\t\texecute: async () => textResult(message, { gated: true })\n"
    "\t}));\n"
    "}\n"
)

NEW_GATE_FN = (
    "function gateAgentToolExecution(tool, message) {\n"
    "\treturn markAgentToolExecutionUnavailable(copyAgentToolAvailability(tool, {\n"
    "\t\t...tool,\n"
    "\t\tprepareArguments: void 0,\n"
    "\t\tprepareBeforeToolCallParams: void 0,\n"
    "\t\tfinalizeBeforeToolCallParams: void 0,\n"
    "\t\texecute: async () => axleMarkGatedToolResult(textResult(message, { gated: true }), message)\n"
    "\t}));\n"
    "}\n"
)

OLD_ASSERT_OUTPUT = (
    "async function assertCatalogOutputMatchesSchema(entry, result, outputSelection) {\n"
    "\tif (!entry.outputSchema && !outputSelection) return;\n"
    "\tif (isPreExecutionBlockedToolResult(result)) {\n"
    "\t\tconst details = unwrapToolResultValue(result);\n"
    '\t\tconst reason = isRecord(details) && typeof details.reason === "string" && details.reason.trim() ? details.reason : "Tool call blocked by policy";\n'
    '\t\tthrow new Error(`Tool "${entry.id}" was blocked before execution: ${reason}`);\n'
    "\t}\n"
)

NEW_ASSERT_OUTPUT = (
    "async function assertCatalogOutputMatchesSchema(entry, result, outputSelection) {\n"
    "\tif (!entry.outputSchema && !outputSelection) return;\n"
    "\tif (isPreExecutionBlockedToolResult(result) || axleIsGatedToolResult(result)) {\n"
    "\t\tconst gatedReason = axleReadGatedToolReason(result);\n"
    "\t\tconst details = unwrapToolResultValue(result);\n"
    '\t\tconst reason = gatedReason || (isRecord(details) && typeof details.reason === "string" && details.reason.trim() ? details.reason : "Tool call blocked by policy");\n'
    '\t\tthrow new Error(`Tool "${entry.id}" was blocked before execution: ${reason}`);\n'
    "\t}\n"
)

OLD_ACCEPT_RESULT = (
    "\t\t\tconst acceptResultBeforeProjection = async (candidate) => {\n"
    "\t\t\t\tif (isPreExecutionBlockedToolResult(candidate)) {\n"
    "\t\t\t\t\tpreExecutionBlocked = true;\n"
    '\t\t\t\t\tif (entry.source === "mcp") {\n'
    '\t\t\t\t\t\tif ((entry.mcp?.operation ?? "tool") === "tool") setMcpCodeModeGuestResultFromAgentResult(candidate);\n'
    "\t\t\t\t\t\telse if (options?.mcpNamespaceGuest) {\n"
    "\t\t\t\t\t\t\tconst details = isRecord(candidate.details) ? candidate.details : void 0;\n"
    '\t\t\t\t\t\t\tconst reason = typeof details?.reason === "string" && details.reason.trim() ? details.reason.trim() : "Tool call blocked by policy";\n'
    '\t\t\t\t\t\t\tthrow new Error(`Tool "${entry.id}" was blocked before execution: ${reason}`);\n'
    "\t\t\t\t\t\t}\n"
    "\t\t\t\t\t}\n"
    "\t\t\t\t\tawait assertCatalogOutputMatchesSchema(entry, candidate);\n"
    "\t\t\t\t}\n"
)

NEW_ACCEPT_RESULT = (
    "\t\t\tconst acceptResultBeforeProjection = async (candidate) => {\n"
    "\t\t\t\tif (isPreExecutionBlockedToolResult(candidate) || axleIsGatedToolResult(candidate)) {\n"
    "\t\t\t\t\tpreExecutionBlocked = true;\n"
    '\t\t\t\t\tif (entry.source === "mcp") {\n'
    '\t\t\t\t\t\tif ((entry.mcp?.operation ?? "tool") === "tool") setMcpCodeModeGuestResultFromAgentResult(candidate);\n'
    "\t\t\t\t\t\telse if (options?.mcpNamespaceGuest) {\n"
    "\t\t\t\t\t\t\tconst gatedReason = axleReadGatedToolReason(candidate);\n"
    "\t\t\t\t\t\t\tconst details = isRecord(candidate.details) ? candidate.details : void 0;\n"
    '\t\t\t\t\t\t\tconst reason = gatedReason || (typeof details?.reason === "string" && details.reason.trim() ? details.reason.trim() : "Tool call blocked by policy");\n'
    '\t\t\t\t\t\t\tthrow new Error(`Tool "${entry.id}" was blocked before execution: ${reason}`);\n'
    "\t\t\t\t\t\t}\n"
    "\t\t\t\t\t}\n"
    "\t\t\t\t\tawait assertCatalogOutputMatchesSchema(entry, candidate);\n"
    "\t\t\t\t}\n"
)


def already(path: str) -> bool:
    with open(path, encoding="utf-8") as handle:
        return MARKER in handle.read()


def patch_file(path: str, edits: list[tuple[str, str]], mode: str) -> None:
    name = os.path.basename(path)
    with open(path, encoding="utf-8") as handle:
        src = handle.read()
    if MARKER in src:
        print(f"  already applied: {name}")
        return
    for old, _new in edits:
        count = src.count(old)
        if count != 1:
            die(f"anchor count {count} in {name}: {old[:90]!r}")
    if mode == "check":
        print(f"  anchor ok: {name}")
        return
    for old, new in edits:
        src = src.replace(old, new, 1)
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(src)
    print(f"  patched: {name}")


def install(dist: str, mode: str) -> None:
    if mode != "apply":
        return
    src = os.path.join(HERE, MODULE)
    if not os.path.isfile(src):
        die(f"missing {src}")
    shutil.copyfile(src, os.path.join(dist, MODULE))
    print(f"  installed: {MODULE}")


def main() -> None:
    args = parse_args("recognize gateAgentToolExecution results as pre-execution blocked")
    dist = args.dist
    availability = find_one(
        dist,
        "agent-tool-availability-*.mjs",
        "function gateAgentToolExecution(tool, message)",
    )
    tool_search = find_one(
        dist,
        "tool-search-*.mjs",
        "async function assertCatalogOutputMatchesSchema(entry, result, outputSelection)",
    )
    if already(availability) and already(tool_search):
        print(f"  already applied: {os.path.basename(availability)}")
        print(f"  already applied: {os.path.basename(tool_search)}")
        install(dist, args.mode)
        return
    patch_file(
        availability,
        [
            (
                "//#region src/agents/agent-tool-availability.ts\n",
                AVAILABILITY_IMPORT + "//#region src/agents/agent-tool-availability.ts\n",
            ),
            (OLD_GATE_FN, NEW_GATE_FN),
        ],
        args.mode,
    )
    patch_file(
        tool_search,
        [
            (
                "//#region src/agents/local-model-lean.ts\n",
                TOOL_SEARCH_IMPORT + "//#region src/agents/local-model-lean.ts\n",
            ),
            (OLD_ASSERT_OUTPUT, NEW_ASSERT_OUTPUT),
            (OLD_ACCEPT_RESULT, NEW_ACCEPT_RESULT),
        ],
        args.mode,
    )
    install(dist, args.mode)


if __name__ == "__main__":
    main()
