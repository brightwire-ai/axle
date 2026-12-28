#!/usr/bin/env python3
"""Cache the sessions.list model catalog and reap stdio MCP children.

openclaw@2026.10.35. sessions.list awaits the projection catalog refresh, and a
catalog whose row policy cannot be compared invalidates every resident row.
Gateway turns leave bundle MCP children running. See README.md.
"""

from __future__ import annotations

import os
import shutil
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _lib import die, find_one, parse_args  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
CATALOG_MARKER = "/* axle session-list-catalog */"
REAP_MARKER = "/* axle stdio-mcp-reap */"
CATALOG_MODULE = "axle-session-list-catalog.mjs"
REAP_MODULE = "axle-stdio-mcp-reap.mjs"


def patch_file(path: str, edits: list[tuple[str, str]], marker: str, mode: str) -> None:
    name = os.path.basename(path)
    with open(path, encoding="utf-8") as handle:
        src = handle.read()
    if marker in src:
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


def install(dist: str, module: str, mode: str) -> None:
    if mode != "apply":
        return
    src = os.path.join(HERE, module)
    if not os.path.isfile(src):
        die(f"missing {src}")
    shutil.copyfile(src, os.path.join(dist, module))
    print(f"  installed: {module}")


def main() -> None:
    args = parse_args("session list catalog cache and stdio MCP reap")
    dist = args.dist
    projection = find_one(
        dist,
        "session-row-projection-*.mjs",
        "function changedModelAgents(previous, next)",
    )
    listing = find_one(dist, "session-utils-list-*.mjs", "yieldForCatalog: true")
    command = find_one(
        dist,
        "agent-command-*.mjs",
        "getModelCatalog:",
    )
    reset = find_one(
        dist, "session-reset-service-*.mjs", "function emitGatewaySessionEndPluginHook"
    )
    runner = find_one(
        dist,
        "agent-runner-run-*.mjs",
        "scheduledAutomation: turn.queued.run.scheduledAutomation",
    )
    cleanup = find_one(
        dist, "cleanup-service-*.mjs", "lifecycleResult.removedSessionKeys"
    )
    embedded = find_one(dist, "embedded-agent-*.mjs", 'step: "bundle-mcp-retire"')
    runtime = find_one(
        dist, "agents/agent-bundle-mcp-runtime.js", "function createSessionMcpRuntime"
    )
    transport = find_one(
        dist, "mcp-transport-*.mjs", "new OpenClawStdioClientTransport"
    )
    stdio = find_one(dist, "mcp-stdio-transport-*.mjs", "this.process = child;")
    manager = find_one(
        dist,
        "agent-bundle-mcp-manager-api-*.mjs",
        "async function retireSessionMcpRuntimeForSessionKey",
    )
    manager_base = os.path.basename(manager)

    catalog_import = (
        "import { changedModelAgents as axleChangedModelAgents, "
        "loadSessionListModelCatalog as axleLoadSessionListModelCatalog, "
        "sessionListCatalogDue as axleSessionListCatalogDue, "
        "sessionListSkipsCatalogRebuild as axleSessionListSkipsCatalogRebuild } "
        f'from "./{CATALOG_MODULE}"; {CATALOG_MARKER}\n'
    )
    reap_import = (
        "import { reapSessionMcp as axleReapSessionMcp } "
        f'from "./{REAP_MODULE}"; {REAP_MARKER}\n'
    )
    reap_keys_import = (
        "import { reapRemovedSessionKeys as axleReapRemovedSessionKeys } "
        f'from "./{REAP_MODULE}"; {REAP_MARKER}\n'
    )
    note_import = (
        "import { noteStdioTransport as axleNoteStdioTransport } "
        f'from "./{REAP_MODULE}"; {REAP_MARKER}\n'
    )
    track_import = (
        "import { trackSpawnedStdioChild as axleTrackSpawnedStdioChild } "
        f'from "./{REAP_MODULE}"; {REAP_MARKER}\n'
    )
    runtime_reap_import = (
        "import { runWithStdioSession as axleRunWithStdioSession } "
        f'from "../{REAP_MODULE}"; {REAP_MARKER}\n'
    )

    patch_file(
        projection,
        [
            (
                'import { t as createDeferredCore } from "./deferred-D0La5CRk.mjs";\n',
                'import { t as createDeferredCore } from "./deferred-D0La5CRk.mjs";\n'
                + catalog_import,
            ),
            (
                "function changedModelAgents(previous, next) {\n"
                "\tif (!(previous instanceof Map) || !(next instanceof Map) || previous.size === 0 || previous.size !== next.size) return;\n"
                "\tconst changed = /* @__PURE__ */ new Set();\n"
                "\tfor (const [agentId, catalog] of previous) {\n"
                "\t\tconst replacement = next.get(agentId);\n"
                "\t\tif (catalog === void 0 || replacement === void 0 || readPreparedGatewaySessionRowPolicy(catalog) === void 0 || readPreparedGatewaySessionRowPolicy(replacement) === void 0) return;\n"
                "\t\tif (!isDeepStrictEqual(readPreparedGatewaySessionRowPolicy(catalog), readPreparedGatewaySessionRowPolicy(replacement))) changed.add(agentId);\n"
                "\t}\n"
                "\treturn changed;\n"
                "}",
                "function changedModelAgents(previous, next) {\n"
                "\treturn axleChangedModelAgents(previous, next);\n"
                "}",
            ),
            (
                "\t\tif (state.topologyDirty || !state.registryPrepared || !metadataOnly && owner.catalog.needsInitialRead || owner.membership.needsPreparation) return true;\n",
                "\t\tif (state.topologyDirty || !state.registryPrepared || !metadataOnly && !options.axleProbe && owner.catalog.needsInitialRead || owner.membership.needsPreparation) return true;\n",
            ),
            (
                "\t\tif (!metadataOnly && !owner.state().disposed && !owner.catalog.needsInitialRead) owner.runAsOwner(() => owner.catalog.refresh());\n"
                "\t\tif (options.yieldForCatalog && owner.catalog.isRefreshing) return yieldSessionListWork().then(() => prepareSelection({ metadataOnly }));\n",
                "\t\tif (!metadataOnly && !options.axleProbe && !owner.state().disposed && !owner.catalog.needsInitialRead && !owner.catalog.isRefreshing) {\n"
                "\t\t\tif (axleSessionListCatalogDue()) owner.catalog.invalidate();\n"
                "\t\t\towner.runAsOwner(() => owner.catalog.refresh());\n"
                "\t\t}\n"
                "\t\tif (options.yieldForCatalog && !options.axleProbe && owner.catalog.isRefreshing && owner.catalog.needsInitialRead) return yieldSessionListWork().then(() => prepareSelection({ metadataOnly, axleProbe: options.axleProbe }));\n",
            ),
            (
                "\t\tconst selectionPending = selectionPreparations.get(metadataOnly);\n"
                "\t\tif (selectionPending) return selectionPending;\n",
                '\t\tconst axleSelectionKey = options.axleProbe === true ? "axle-probe" : metadataOnly;\n'
                "\t\tconst selectionPending = selectionPreparations.get(axleSelectionKey);\n"
                "\t\tif (selectionPending) return selectionPending;\n",
            ),
            (
                "\t\t\t\tselectionPreparations.delete(metadataOnly);\n",
                "\t\t\t\tselectionPreparations.delete(axleSelectionKey);\n",
            ),
            (
                "\t\tselectionPreparations.set(metadataOnly, preparation);\n",
                "\t\tselectionPreparations.set(axleSelectionKey, preparation);\n",
            ),
            (
                "\t\t\t\t\tif (!metadataOnly && owner.catalog.needsInitialRead) await owner.catalog.refresh();\n",
                "\t\t\t\t\tif (!metadataOnly && !options.axleProbe && owner.catalog.needsInitialRead) await owner.catalog.refresh();\n",
            ),
        ],
        CATALOG_MARKER,
        args.mode,
    )
    patch_file(
        listing,
        [
            (
                'import { l as normalizeOptionalString, o as normalizeLowercaseStringOrEmpty } from "./string-coerce-1VuiLaaR.mjs";\n',
                'import { l as normalizeOptionalString, o as normalizeLowercaseStringOrEmpty } from "./string-coerce-1VuiLaaR.mjs";\n'
                + catalog_import,
            ),
            (
                "\t\t\tawait projection.prepareSelection({ yieldForCatalog: true });\n",
                "\t\t\tawait projection.prepareSelection({ yieldForCatalog: true, axleProbe: axleSessionListSkipsCatalogRebuild(opts) });\n",
            ),
        ],
        CATALOG_MARKER,
        args.mode,
    )
    patch_file(
        command,
        [
            (
                "\t\t\t\t\tgetModelCatalog: () => readPreparedServerMethodModelCatalogs(context, listAgentIds(params.getRuntimeConfig())),\n",
                "\t\t\t\t\tgetModelCatalog: () => axleLoadSessionListModelCatalog(() => readPreparedServerMethodModelCatalogs(context, listAgentIds(params.getRuntimeConfig())), () => params.getRuntimeConfig()),\n",
            ),
            (
                'import { l as normalizeOptionalString } from "./string-coerce-1VuiLaaR.mjs";\n',
                'import { l as normalizeOptionalString } from "./string-coerce-1VuiLaaR.mjs";\n'
                + catalog_import,
            ),
        ],
        CATALOG_MARKER,
        args.mode,
    )
    patch_file(
        reset,
        [
            (
                'import { l as normalizeOptionalString } from "./string-coerce-1VuiLaaR.mjs";\n',
                'import { l as normalizeOptionalString } from "./string-coerce-1VuiLaaR.mjs";\n'
                + reap_import,
            ),
            (
                "function emitGatewaySessionEndPluginHook(params) {\n"
                "\tif (!params.sessionId) return;\n"
                "\tforgetActiveSessionForShutdown(params.sessionId);\n",
                "function emitGatewaySessionEndPluginHook(params) {\n"
                "\tif (!params.sessionId) return;\n"
                "\tforgetActiveSessionForShutdown(params.sessionId);\n"
                "\tvoid axleReapSessionMcp(params.sessionId, retireSessionMcpRuntime);\n",
            ),
        ],
        REAP_MARKER,
        args.mode,
    )
    patch_file(
        runner,
        [
            (
                "\t\tcleanupBundleMcpOnRunEnd: void 0,\n",
                "\t\tcleanupBundleMcpOnRunEnd: true, " + REAP_MARKER + "\n",
            ),
        ],
        REAP_MARKER,
        args.mode,
    )
    patch_file(
        cleanup,
        [
            (
                'import { o as normalizeLowercaseStringOrEmpty } from "./string-coerce-1VuiLaaR.mjs";\n',
                'import { o as normalizeLowercaseStringOrEmpty } from "./string-coerce-1VuiLaaR.mjs";\n'
                + reap_keys_import
                + f'import {{ u as axleRetireSessionMcpForKey }} from "./{manager_base}";\n',
            ),
            (
                "\t\t\t\tconst removedSessionKeys = new Set(lifecycleResult.removedSessionKeys);\n",
                "\t\t\t\tconst removedSessionKeys = new Set(lifecycleResult.removedSessionKeys);\n"
                "\t\t\t\tawait axleReapRemovedSessionKeys(removedSessionKeys, axleRetireSessionMcpForKey);\n",
            ),
        ],
        REAP_MARKER,
        args.mode,
    )
    patch_file(
        embedded,
        [
            (
                'import { l as retireSessionMcpRuntime } from "./agent-bundle-mcp-manager-api-BntPTlMW.mjs";\n',
                'import { l as retireSessionMcpRuntime } from "./agent-bundle-mcp-manager-api-BntPTlMW.mjs";\n'
                + "import { reapSessionMcp as axleReapSessionMcp } "
                + f'from "./{REAP_MODULE}"; {REAP_MARKER}\n',
            ),
            (
                "\t\t\tfor (const sessionId of /* @__PURE__ */ new Set([params.sessionId, compaction.session.sessionId])) if (sessionId) await retireSessionMcpRuntime({\n"
                "\t\t\t\tsessionId,\n"
                '\t\t\t\treason: "embedded-run-end",\n'
                "\t\t\t\tpreserveActiveLeases: true,\n"
                "\t\t\t\tonError\n"
                "\t\t\t});\n",
                "\t\t\tfor (const sessionId of /* @__PURE__ */ new Set([params.sessionId, compaction.session.sessionId])) if (sessionId) {\n"
                "\t\t\t\tawait axleReapSessionMcp(sessionId, (request) => retireSessionMcpRuntime({ ...request, onError }));\n"
                "\t\t\t}\n",
            ),
        ],
        REAP_MARKER,
        args.mode,
    )
    patch_file(
        runtime,
        [
            (
                'import { u as asPositiveFiniteNumber } from "../number-coercion-CkhMiRw8.mjs";\n',
                'import { u as asPositiveFiniteNumber } from "../number-coercion-CkhMiRw8.mjs";\n'
                + runtime_reap_import,
            ),
            (
                "\t\t\tconst resolved = resolveMcpTransport(serverName, transportSource, {\n"
                "\t\t\t\tcfg: params.cfg,\n"
                "\t\t\t\tagentDir: params.agentDir,\n"
                "\t\t\t\tprepareDataDir: loaded.prepareDataDirsByServer?.[serverName]?.dataDir,\n"
                "\t\t\t\trequesterScope: params.requesterScope\n"
                "\t\t\t});\n",
                "\t\t\tconst resolved = axleRunWithStdioSession(params.sessionId, () => resolveMcpTransport(serverName, transportSource, {\n"
                "\t\t\t\tcfg: params.cfg,\n"
                "\t\t\t\tagentDir: params.agentDir,\n"
                "\t\t\t\tprepareDataDir: loaded.prepareDataDirsByServer?.[serverName]?.dataDir,\n"
                "\t\t\t\trequesterScope: params.requesterScope\n"
                "\t\t\t}));\n",
            ),
        ],
        REAP_MARKER,
        args.mode,
    )
    patch_file(
        transport,
        [
            (
                'import { n as truncateUtf8Suffix } from "./utf8-truncate-_hf7tp13.mjs";\n',
                'import { n as truncateUtf8Suffix } from "./utf8-truncate-_hf7tp13.mjs";\n'
                + note_import,
            ),
            (
                "\t\tconst transport = new OpenClawStdioClientTransport({\n"
                "\t\t\tcommand: resolved.command,\n"
                "\t\t\targs: resolved.args,\n"
                "\t\t\tenv: resolved.env,\n"
                "\t\t\tcwd: resolved.cwd,\n"
                "\t\t\tprepareDataDir: options?.prepareDataDir,\n"
                '\t\t\tstderr: "pipe"\n'
                "\t\t});\n",
                "\t\tconst transport = new OpenClawStdioClientTransport({\n"
                "\t\t\tcommand: resolved.command,\n"
                "\t\t\targs: resolved.args,\n"
                "\t\t\tenv: resolved.env,\n"
                "\t\t\tcwd: resolved.cwd,\n"
                "\t\t\tprepareDataDir: options?.prepareDataDir,\n"
                '\t\t\tstderr: "pipe"\n'
                "\t\t});\n"
                "\t\taxleNoteStdioTransport(transport);\n",
            ),
        ],
        REAP_MARKER,
        args.mode,
    )
    patch_file(
        stdio,
        [
            (
                'import { t as formatErrorMessage } from "./errors-D5CuFgYw.mjs";\n',
                'import { t as formatErrorMessage } from "./errors-D5CuFgYw.mjs";\n'
                + track_import,
            ),
            (
                "\t\t\tthis.process = child;\n",
                "\t\t\tthis.process = child;\n"
                "\t\t\tthis.axleUntrackStdio = axleTrackSpawnedStdioChild(this, this.serverParams.command, this.serverParams.args, (signal) => child.kill(signal));\n",
            ),
            (
                "\t\t\t\tthis.process = void 0;\n",
                "\t\t\t\tthis.axleUntrackStdio?.();\n"
                "\t\t\t\tthis.axleUntrackStdio = void 0;\n"
                "\t\t\t\tthis.process = void 0;\n",
            ),
        ],
        REAP_MARKER,
        args.mode,
    )
    install(dist, CATALOG_MODULE, args.mode)
    install(dist, REAP_MODULE, args.mode)


if __name__ == "__main__":
    main()
