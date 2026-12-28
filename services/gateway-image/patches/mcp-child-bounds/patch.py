#!/usr/bin/env python3
"""Idle-timeout and cap the gateway's session MCP children.

openclaw@2026.10.35. Unset mcp.sessionIdleTtlMs resolves to 0, which keeps each
session's mempalace-mcp child and its service-child helpers until the session
ends. The live-runtime ceiling is 256. See README.md.
"""

from __future__ import annotations

import os
import shutil
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _lib import die, find_one, parse_args  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
MARKER = "/* axle mcp-child-bounds */"
MODULE = "axle-mcp-child-bounds.mjs"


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


SHARED_IMPORT = (
    'import { resolveMcpSessionIdleTtlMs as axleResolveMcpSessionIdleTtlMs } '
    f'from "./{MODULE}"; {MARKER}\n'
)

MANAGER_IMPORT = (
    "import { i as logWarn, r as logInfo } from \"./logger-BbBHWA1O.mjs\";\n"
    "import { mcpChildLogLine as axleMcpChildLogLine, "
    "planMcpChildReaps as axlePlanMcpChildReaps, "
    "resolveMcpMaxLiveRuntimes as axleResolveMcpMaxLiveRuntimes } "
    f'from "./{MODULE}"; {MARKER}\n'
)

SWEEP = """\tconst sweepIdleRuntimes = async (targetLiveArg, keepKey) => {
\t\tconst nowMs = store.scheduler.now();
\t\tconst cap = axleResolveMcpMaxLiveRuntimes();
\t\tconst targetLive = typeof targetLiveArg === "number" ? targetLiveArg : cap;
\t\tconst entries = [];
\t\tfor (const [runtimeKey, runtime] of store.runtimesBySessionId.entries()) {
\t\t\tconst slot = store.runtimeSlots.get(runtime);
\t\t\tentries.push({
\t\t\t\tkey: runtimeKey,
\t\t\t\tlastUsedAt: Number(runtime.lastUsedAt) || 0,
\t\t\t\tactiveLeases: runtime.activeLeases ?? 0,
\t\t\t\tbusy: store.runtimeWorkChains.has(runtimeKey),
\t\t\t\tidleTtlMs: slot?.idleTtlMs ?? 0,
\t\t\t\tlive: Boolean(slot && store.liveRuntimeSlots.has(slot))
\t\t\t});
\t\t}
\t\tconst plan = axlePlanMcpChildReaps({
\t\t\tentries,
\t\t\tnowMs,
\t\t\ttargetLive,
\t\t\tkeepKeys: keepKey ? [keepKey] : []
\t\t});
\t\tconst expired = [];
\t\tfor (const runtimeKey of plan.reapKeys) {
\t\t\tconst runtime = store.runtimesBySessionId.get(runtimeKey);
\t\t\tif (!runtime) continue;
\t\t\tstore.runtimesBySessionId.delete(runtimeKey);
\t\t\tstore.connectionMetaByRuntimeKey.delete(runtimeKey);
\t\t\texpired.push({
\t\t\t\truntimeKey,
\t\t\t\truntime
\t\t\t});
\t\t}
\t\tconst touchedSessionIds = new Set(expired.map(({ runtime }) => runtime.sessionId));
\t\tfor (const sessionId of touchedSessionIds) if (runtimeKeysForSessionId(sessionId).length === 0) {
\t\t\tstore.deferredRetirementSessionIds.delete(sessionId);
\t\t\tforgetSessionKeysForSessionId(sessionId);
\t\t}
\t\tawait Promise.allSettled(expired.map(({ runtimeKey, runtime }) => trackDisposal([runtimeKey], () => disposeRuntime(runtime))));
\t\tensureIdleSweepTimer();
\t\tconst reason = plan.blocked ? "cap-saturated" : plan.reason;
\t\tlogInfo(axleMcpChildLogLine(store.liveRuntimeSlots.size, expired.length, reason));
\t\treturn expired.length;
\t};
"""


def already(path: str) -> bool:
    with open(path, encoding="utf-8") as handle:
        return MARKER in handle.read()


def main() -> None:
    args = parse_args("session MCP child idle timeout and live cap")
    dist = args.dist
    shared = find_one(
        dist,
        "agent-bundle-mcp-runtime-shared-*.mjs",
        "function resolveSessionMcpRuntimeIdleTtlMs",
    )
    manager = find_one(
        dist,
        "agent-bundle-mcp-manager-api-*.mjs",
        "const sweepIdleRuntimes = async",
    )
    if already(shared) and already(manager):
        print(f"  already applied: {os.path.basename(shared)}")
        print(f"  already applied: {os.path.basename(manager)}")
        install(dist, args.mode)
        return
    patch_file(
        shared,
        [
            (
                "//#region src/agents/agent-bundle-mcp-runtime-shared.ts\n",
                SHARED_IMPORT + "//#region src/agents/agent-bundle-mcp-runtime-shared.ts\n",
            ),
            (
                "function resolveSessionMcpRuntimeIdleTtlMs(cfg) {\n"
                "\tconst raw = cfg?.mcp?.sessionIdleTtlMs;\n"
                "\treturn typeof raw === \"number\" && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 0;\n"
                "}\n",
                "function resolveSessionMcpRuntimeIdleTtlMs(cfg) {\n"
                "\tconst raw = cfg?.mcp?.sessionIdleTtlMs;\n"
                "\tif (typeof raw === \"number\" && Number.isFinite(raw) && raw >= 0) return Math.floor(raw);\n"
                "\treturn axleResolveMcpSessionIdleTtlMs(void 0);\n"
                "}\n",
            ),
        ],
        args.mode,
    )
    old_sweep_start = "\tconst sweepIdleRuntimes = async () => {\n"
    with open(manager, encoding="utf-8") as handle:
        manager_src = handle.read()
    sweep_at = manager_src.find(old_sweep_start)
    if sweep_at < 0:
        die("sweepIdleRuntimes anchor missing")
    sweep_end = manager_src.find("\tconst ensureIdleSweepTimer = () => {", sweep_at)
    if sweep_end < 0:
        die("ensureIdleSweepTimer anchor missing")
    old_sweep = manager_src[sweep_at:sweep_end]
    if "axlePlanMcpChildReaps" in old_sweep:
        die("sweep already patched without the marker")
    patch_file(
        manager,
        [
            (
                'import { i as logWarn } from "./logger-BbBHWA1O.mjs";\n',
                MANAGER_IMPORT,
            ),
            (
                old_sweep,
                SWEEP + "\n",
            ),
            (
                "\t\t\texisting.markUsed();\n"
                "\t\t\treturn existing;\n"
                "\t\t}\n"
                "\t\tconst slot = lifecycle.reserveRuntimeSlot(existing, hasServers);\n",
                "\t\t\texisting.markUsed();\n"
                "\t\t\treturn existing;\n"
                "\t\t}\n"
                "\t\tconst existingSlot = existing && lifecycle.store.runtimeSlots.get(existing);\n"
                "\t\tconst needsSlot = hasServers && !(existingSlot && lifecycle.store.liveRuntimeSlots.has(existingSlot));\n"
                "\t\tconst axleCap = axleResolveMcpMaxLiveRuntimes();\n"
                "\t\tawait lifecycle.sweepIdleRuntimes(needsSlot ? axleCap - 1 : axleCap, existing ? runtimeKey : void 0);\n"
                "\t\tconst slot = lifecycle.reserveRuntimeSlot(existing, hasServers);\n",
            ),
        ],
        args.mode,
    )
    install(dist, args.mode)


if __name__ == "__main__":
    main()
