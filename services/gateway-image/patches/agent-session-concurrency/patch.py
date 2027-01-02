#!/usr/bin/env python3
"""Enforce per-agent session concurrency limits with bounded FIFO queueing.

openclaw@2026.10.35. Registers agents.defaults.sessionConcurrency and
agents.entries.<id>.sessionConcurrency in the strict Zod config schema, and
wraps embedded-agent global-lane acquisition in axleWithAgentSessionAdmission
so excess turns wait per agent before holding global lane slots.
"""

from __future__ import annotations

import os
import shutil
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _lib import die, find_one, parse_args, replace_once  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
MARKER = "/* axle agent-session-concurrency */"
MODULES = (
    "axle-session-admission-queue.mjs",
    "axle-agent-session-concurrency.mjs",
)

ZOD_DEFAULTS_OLD = "\tmaxConcurrent: number().int().positive().optional(),\n"
ZOD_DEFAULTS_NEW = (
    "\tmaxConcurrent: number().int().positive().optional(),\n"
    "\tsessionConcurrency: union([number().int().nonnegative(), strictObject({\n"
    "\t\tdefault: number().int().nonnegative().optional(),\n"
    "\t\toverrides: record(string().regex(/^[a-z][a-z0-9-]{0,63}$/), number().int().nonnegative()).optional(),\n"
    "\t\tmaxWaitMs: number().int().positive().optional(),\n"
    "\t\tmaxQueuePerAgent: number().int().nonnegative().optional()\n"
    f"\t}})]).optional(), {MARKER}\n"
)

ZOD_ENTRY_OLD = "\tbootstrapTotalMaxChars: number().int().positive().optional(),\n"
ZOD_ENTRY_NEW = (
    "\tbootstrapTotalMaxChars: number().int().positive().optional(),\n"
    f"\tsessionConcurrency: number().int().nonnegative().optional(), {MARKER}\n"
)

EMBEDDED_IMPORT_ANCHOR = (
    "//#region src/agents/embedded-agent-runner/run/lane-controller.ts\n"
)
EMBEDDED_IMPORT_NEW = (
    "import { withAgentSessionAdmission as axleWithAgentSessionAdmission } "
    f'from "./axle-agent-session-concurrency.mjs"; {MARKER}\n' + EMBEDDED_IMPORT_ANCHOR
)

EMBEDDED_ENQUEUE_OLD = (
    "\t\t\treturn enqueue(params, options.globalLane, runTicket, globalOpts).catch(rethrowQueueError);\n"
    "\t\t}, taskWithCurrentLifecycle).finally(finishGlobalLaneAdmission);"
)
EMBEDDED_ENQUEUE_NEW = (
    "\t\t\tconst axleParams = options.getParams();\n"
    "\t\t\tconst axleCfg = axleParams.config ?? getRuntimeConfigSnapshot() ?? void 0;\n"
    "\t\t\tconst axleAgentId = resolveSessionAgentIds({\n"
    "\t\t\t\tconfig: axleCfg,\n"
    "\t\t\t\tsessionKey: axleParams.sessionKey,\n"
    "\t\t\t\tagentId: axleParams.agentId\n"
    "\t\t\t}).sessionAgentId;\n"
    "\t\t\treturn axleWithAgentSessionAdmission({\n"
    "\t\t\t\tconfig: axleCfg,\n"
    "\t\t\t\tagentId: axleAgentId,\n"
    "\t\t\t\tsessionKey: axleParams.sessionKey,\n"
    "\t\t\t\tsessionId: axleParams.sessionId,\n"
    "\t\t\t\trunId: axleParams.runId,\n"
    "\t\t\t\tsignal: abortSignal,\n"
    "\t\t\t\tonQueued: (info) => {\n"
    "\t\t\t\t\tnoteCapacityWait();\n"
    "\t\t\t\t\taxleParams.onLaneWait?.({\n"
    "\t\t\t\t\t\twaitMs: 0,\n"
    "\t\t\t\t\t\tqueuedAhead: info.position,\n"
    "\t\t\t\t\t\twaiting: true\n"
    "\t\t\t\t\t});\n"
    "\t\t\t\t},\n"
    "\t\t\t\tlog: log$3\n"
    "\t\t\t}, () => enqueue(params, options.globalLane, runTicket, globalOpts).catch(rethrowQueueError));\n"
    "\t\t}, taskWithCurrentLifecycle).finally(finishGlobalLaneAdmission);"
)


def install(dist: str, mode: str) -> None:
    if mode != "apply":
        return
    for module in MODULES:
        src = os.path.join(HERE, module)
        if not os.path.isfile(src):
            die(f"missing {src}")
        shutil.copyfile(src, os.path.join(dist, module))
        print(f"  installed: {module}")


def already(path: str) -> bool:
    with open(path, encoding="utf-8") as handle:
        return MARKER in handle.read()


def patch_embedded(path: str, mode: str) -> None:
    name = os.path.basename(path)
    with open(path, encoding="utf-8") as handle:
        src = handle.read()
    if MARKER in src:
        print(f"  already applied: {name}")
        return
    for old in (EMBEDDED_IMPORT_ANCHOR, EMBEDDED_ENQUEUE_OLD):
        count = src.count(old)
        if count != 1:
            die(f"anchor count {count} in {name}: {old[:80]!r}")
    if mode == "check":
        print(f"  anchor ok: {name}")
        return
    src = src.replace(EMBEDDED_IMPORT_ANCHOR, EMBEDDED_IMPORT_NEW, 1)
    src = src.replace(EMBEDDED_ENQUEUE_OLD, EMBEDDED_ENQUEUE_NEW, 1)
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(src)
    print(f"  patched: {name}")


def main() -> None:
    args = parse_args("per-agent session concurrency admission queue")
    dist = args.dist
    zod_schema = find_one(
        dist,
        "zod-schema-*.mjs",
        "const AgentDefaultsSchema = strictObject({",
    )
    zod_core = find_one(
        dist,
        "zod-schema.core-*.mjs",
        "const AgentEntryBaseSchema = strictObject({",
    )
    embedded = find_one(
        dist,
        "embedded-agent-*.mjs",
        "function createEmbeddedRunLaneController(options) {",
    )
    if already(zod_schema) and already(zod_core) and already(embedded):
        print(f"  already applied: {os.path.basename(zod_schema)}")
        print(f"  already applied: {os.path.basename(zod_core)}")
        print(f"  already applied: {os.path.basename(embedded)}")
        install(dist, args.mode)
        return
    replace_once(zod_schema, ZOD_DEFAULTS_OLD, ZOD_DEFAULTS_NEW, MARKER, args.mode)
    replace_once(zod_core, ZOD_ENTRY_OLD, ZOD_ENTRY_NEW, MARKER, args.mode)
    patch_embedded(embedded, args.mode)
    install(dist, args.mode)


if __name__ == "__main__":
    main()
