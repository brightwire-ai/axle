#!/usr/bin/env python3
"""Bound oversized parentToolCallId (>1024 chars) to a deterministic safe SHA-256 token.

openclaw@2026.10.35. Nested deferred tool calls (via dispatch_action / ToolSearchRuntime
and Code Mode) persist an `openclaw.nested-tool.v1` transcript record via
`createNestedToolActivity`, whose Zod schema enforces `correlationId = string().min(1).max(1024)`
on `details.parentToolCallId`. When a model/provider supplies an outer `toolCallId`
exceeding 1024 characters, `createNestedToolActivity` throws a ZodError on
`details.parentToolCallId` after executing the tool, rejecting `control_api_request`,
`sessions_send`, and other deferred tools. Additionally, `ToolSearchRuntime.executeEntry`
interpolates up to 120 raw characters of `parentToolCallId` into the derived child
`toolCallId` (which is logged and persisted).

This patch normalizes any `parentToolCallId` string longer than 1024 characters to
`parent-sha256:<64-hex-sha256>` (78 chars, deterministic, collision-resistant, zero raw
content), leaves valid IDs <=1024 chars and invalid non-string/empty inputs untouched,
and updates `groupToolCalls` so parent-child card correlation still links oversized outer
toolCallIds to their bounded nested records.
"""

from __future__ import annotations

import os
import shutil
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _lib import die, find_one, parse_args  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
MARKER = "/* axle parent-tool-call-id-cap */"
MODULE = "axle-parent-tool-call-id.mjs"

IMPORT_LINE = (
    "import { boundParentToolCallId as axleBoundParentToolCallId } "
    f'from "./{MODULE}"; {MARKER}\n'
)

OLD_CREATE_NESTED = (
    "function createNestedToolActivity(details) {\n"
    '\tconst input = boundedJsonUtf8Bytes(details.input, 8192).complete ? structuredClone(details.input) : "[Nested tool input omitted: exceeds display limit]";\n'
    "\tconst result = boundedJsonUtf8Bytes(details.result, 32768).complete ? details.result : { content: [{\n"
    '\t\ttype: "text",\n'
    '\t\ttext: "[Nested tool output omitted: exceeds display limit]"\n'
    "\t}] };\n"
    "\treturn getActivitySchema().parse({\n"
    '\t\trole: "custom",\n'
    "\t\tcustomType: NESTED_TOOL_ACTIVITY_CUSTOM_TYPE,\n"
    "\t\tdisplay: true,\n"
    "\t\texcludeFromContext: true,\n"
    '\t\tcontent: "",\n'
    "\t\tdetails: {\n"
    "\t\t\t...details,\n"
    "\t\t\tinput,\n"
    "\t\t\tresult\n"
    "\t\t},\n"
    "\t\ttimestamp: details.startedAt\n"
    "\t});\n"
    "}\n"
)

NEW_CREATE_NESTED = (
    "function createNestedToolActivity(details) {\n"
    "\tconst parentToolCallId = axleBoundParentToolCallId(details.parentToolCallId);\n"
    '\tconst input = boundedJsonUtf8Bytes(details.input, 8192).complete ? structuredClone(details.input) : "[Nested tool input omitted: exceeds display limit]";\n'
    "\tconst result = boundedJsonUtf8Bytes(details.result, 32768).complete ? details.result : { content: [{\n"
    '\t\ttype: "text",\n'
    '\t\ttext: "[Nested tool output omitted: exceeds display limit]"\n'
    "\t}] };\n"
    "\treturn getActivitySchema().parse({\n"
    '\t\trole: "custom",\n'
    "\t\tcustomType: NESTED_TOOL_ACTIVITY_CUSTOM_TYPE,\n"
    "\t\tdisplay: true,\n"
    "\t\texcludeFromContext: true,\n"
    '\t\tcontent: "",\n'
    "\t\tdetails: {\n"
    "\t\t\t...details,\n"
    "\t\t\t...parentToolCallId !== void 0 ? { parentToolCallId } : {},\n"
    "\t\t\tinput,\n"
    "\t\t\tresult\n"
    "\t\t},\n"
    "\t\ttimestamp: details.startedAt\n"
    "\t});\n"
    "}\n"
)

OLD_TOOL_SEARCH_ID = (
    "\t\t\tconst normalizedInput = input ?? {};\n"
    '\t\t\tconst toolCallId = `tool_call:${sanitizeToolCallIdPart(options?.parentToolCallId ?? "direct")}:${this.options.callIdScope ? `${sanitizeToolCallIdPart(this.options.callIdScope)}:` : ""}${entry.name}:${++this.callSequence}`;\n'
)

NEW_TOOL_SEARCH_ID = (
    "\t\t\tconst normalizedInput = input ?? {};\n"
    "\t\t\tconst boundedParentToolCallId = axleBoundParentToolCallId(options?.parentToolCallId);\n"
    '\t\t\tconst toolCallId = `tool_call:${sanitizeToolCallIdPart(boundedParentToolCallId ?? "direct")}:${this.options.callIdScope ? `${sanitizeToolCallIdPart(this.options.callIdScope)}:` : ""}${entry.name}:${++this.callSequence}`;\n'
)

OLD_TOOL_SEARCH_DISPATCH_PARENT = (
    "\t\t\t\t\t\ttoolCallId,\n"
    "\t\t\t\t\t\tparentToolCallId: options?.parentToolCallId,\n"
    "\t\t\t\t\t\treplaySafe: this.isReplaySafeExactId(entry.id),\n"
)

NEW_TOOL_SEARCH_DISPATCH_PARENT = (
    "\t\t\t\t\t\ttoolCallId,\n"
    "\t\t\t\t\t\tparentToolCallId: boundedParentToolCallId,\n"
    "\t\t\t\t\t\treplaySafe: this.isReplaySafeExactId(entry.id),\n"
)

OLD_GROUP_TOOL_CALLS = (
    "\tconst identities = /* @__PURE__ */ new Map();\n"
    "\tfor (const group of groups) {\n"
    "\t\tconst { runId, callId } = group.card;\n"
    "\t\tif (runId && callId) {\n"
    "\t\t\tconst key = JSON.stringify([runId, callId]);\n"
    "\t\t\tidentities.set(key, identities.has(key) ? null : group);\n"
    "\t\t}\n"
    "\t}\n"
    "\tconst parents = /* @__PURE__ */ new Map();\n"
    "\tfor (const group of groups) {\n"
    "\t\tconst { runId, callId, parentToolCallId } = group.card;\n"
    "\t\tif (!runId || !parentToolCallId || parentToolCallId === callId || callId && identities.get(JSON.stringify([runId, callId])) !== group) continue;\n"
    "\t\tconst parent = identities.get(JSON.stringify([runId, parentToolCallId]));\n"
    "\t\tif (parent) parents.set(group, parent);\n"
    "\t}\n"
)

NEW_GROUP_TOOL_CALLS = (
    "\tconst identities = /* @__PURE__ */ new Map();\n"
    "\tfor (const group of groups) {\n"
    "\t\tconst { runId, callId } = group.card;\n"
    "\t\tconst boundedCallId = axleBoundParentToolCallId(callId);\n"
    "\t\tif (runId && boundedCallId) {\n"
    "\t\t\tconst key = JSON.stringify([runId, boundedCallId]);\n"
    "\t\t\tidentities.set(key, identities.has(key) ? null : group);\n"
    "\t\t}\n"
    "\t}\n"
    "\tconst parents = /* @__PURE__ */ new Map();\n"
    "\tfor (const group of groups) {\n"
    "\t\tconst { runId, callId, parentToolCallId } = group.card;\n"
    "\t\tconst boundedCallId = axleBoundParentToolCallId(callId);\n"
    "\t\tconst boundedParentToolCallId = axleBoundParentToolCallId(parentToolCallId);\n"
    "\t\tif (!runId || !boundedParentToolCallId || boundedParentToolCallId === boundedCallId || boundedCallId && identities.get(JSON.stringify([runId, boundedCallId])) !== group) continue;\n"
    "\t\tconst parent = identities.get(JSON.stringify([runId, boundedParentToolCallId]));\n"
    "\t\tif (parent) parents.set(group, parent);\n"
    "\t}\n"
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
    args = parse_args("bound oversized parentToolCallId (>1024 chars) to a safe SHA-256 token")
    dist = args.dist
    nested = find_one(
        dist,
        "nested-tool-activity-*.mjs",
        "function createNestedToolActivity(details)",
    )
    tool_search = find_one(
        dist,
        "tool-search-*.mjs",
        "this.executeEntry = async (catalog, entry, input, options) => {",
    )
    presentation = find_one(
        dist,
        "agent-activity-presentation-*.mjs",
        "function groupToolCalls(cards)",
    )
    if already(nested) and already(tool_search) and already(presentation):
        print(f"  already applied: {os.path.basename(nested)}")
        print(f"  already applied: {os.path.basename(tool_search)}")
        print(f"  already applied: {os.path.basename(presentation)}")
        install(dist, args.mode)
        return
    patch_file(
        nested,
        [
            (
                "//#region src/sessions/nested-tool-activity.ts\n",
                IMPORT_LINE + "//#region src/sessions/nested-tool-activity.ts\n",
            ),
            (OLD_CREATE_NESTED, NEW_CREATE_NESTED),
        ],
        args.mode,
    )
    patch_file(
        tool_search,
        [
            (
                "//#region src/agents/local-model-lean.ts\n",
                IMPORT_LINE + "//#region src/agents/local-model-lean.ts\n",
            ),
            (OLD_TOOL_SEARCH_ID, NEW_TOOL_SEARCH_ID),
            (OLD_TOOL_SEARCH_DISPATCH_PARENT, NEW_TOOL_SEARCH_DISPATCH_PARENT),
        ],
        args.mode,
    )
    patch_file(
        presentation,
        [
            (
                "//#region src/chat/tool-call-grouping.ts\n",
                IMPORT_LINE + "//#region src/chat/tool-call-grouping.ts\n",
            ),
            (OLD_GROUP_TOOL_CALLS, NEW_GROUP_TOOL_CALLS),
        ],
        args.mode,
    )
    install(dist, args.mode)


if __name__ == "__main__":
    main()
