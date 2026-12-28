#!/usr/bin/env python3
"""Opt-in streamed indexing for large SQLite session transcripts.

OpenClaw 2026.9.5 buildSessionEntry + indexFile keeps snapshot.events, the
rendered session, and every chunk and embedding resident. A marketing session
of 371,094,482 event_json bytes cannot be indexed that way without dropping
facts. When AXLE_MEMORY_SESSION_STREAM_INDEX=1, sqlite session sync uses
axle-session-stream-index.mjs: a consistent read-only snapshot on private
disk, paged native-equivalent rendering, paged embed, then the existing
publication worker (stage.start / stage.append / source.replace). Any other
value, including unset, leaves the eager path in place. The same flag
also asks corpus listing for retained SQLite windows and keeps those
indexed paths when archive cleanup removes stale live rows. Forgotten-session
and dreaming filters stay as they are. Memory files are unchanged.
Session search flags are not turned on.

AXLE_MEMORY_SESSION_INDEX_ONLY=1 has no effect unless the stream flag is
also exactly 1. On a maintenance or CLI sync it indexes sessions, including
retained SQLite windows, without adding sessions to configured sources,
searchSources, rememberAcrossConversations, or experimental.sessionMemory.
Index identity stays the configured source list for the gateway and the
maintenance process. Watch, session-start, search, and the default-purpose
startup listener do not take this path. Unset or any other value leaves
sync admission unchanged.
"""
from __future__ import annotations

import os
import shutil
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _lib import find_one, parse_args, replace_once

args = parse_args(__doc__)
dist = args.dist
module = "axle-session-stream-index.mjs"
manager = find_one(
    dist,
    "extensions/memory-core/manager-runtime.js",
    "async replaceSource(replacement, assertCurrent, prepare)",
)

if args.mode == "apply":
    shutil.copyfile(
        os.path.join(os.path.dirname(__file__), module),
        os.path.join(dist, module),
    )

replace_once(
    manager,
    'import { a as sessionPathForFile, c as streamSessionEntries, l as streamSessionEntry, s as statSessionEntrySync } from "../../session-files-CMFRZhUx.mjs";',
    'import { a as sessionPathForFile, c as streamSessionEntries, l as streamSessionEntry, s as statSessionEntrySync } from "../../session-files-CMFRZhUx.mjs";\n'
    'import { assignSqliteWorkPaths as axleAssignSqliteWorkPaths, indexSqliteSession as axleIndexSqliteSession, replaceStreamedSource as axleReplaceStreamedSource, sessionIndexOnlySync as axleSessionIndexOnlySync } from "../../axle-session-stream-index.mjs";',
    "axleIndexSqliteSession",
    args.mode,
)
replace_once(
    manager,
    "\tasync replaceSource(replacement, assertCurrent, prepare) {\n"
    "\t\treturn this.withSourceMutation(() => publishMemorySource({",
    "\tasync replaceSource(replacement, assertCurrent, prepare) {\n"
    "\t\tif (replacement?.axleStreamPublication) return axleReplaceStreamedSource(this, replacement, assertCurrent, prepare);\n"
    "\t\treturn this.withSourceMutation(() => publishMemorySource({",
    "axleStreamPublication",
    args.mode,
)
replace_once(
    manager,
    "\t\t\tconst entries = await streamSessionEntries(selected.map((absPath) => ({\n"
    "\t\t\t\tabsPath,\n"
    "\t\t\t\toptions: this.buildSessionEntryOptions(corpusEntryForPath(absPath))\n"
    "\t\t\t})));\n"
    "\t\t\treturn await runWithConcurrency(selected.map((absPath, index) => async () => {",
    "\t\t\t/* axle session stream index */\n"
    "\t\t\tconst axleRemaining = [];\n"
    "\t\t\tfor (const absPath of selected) {\n"
    "\t\t\t\tif (process.env.AXLE_MEMORY_SESSION_STREAM_INDEX === \"1\") {\n"
    "\t\t\t\t\tconst axleCorpusEntry = corpusEntryForPath(absPath);\n"
    "\t\t\t\t\tif (axleCorpusEntry.transcriptSource === \"sqlite\" && axleCorpusEntry.storePath) {\n"
    "\t\t\t\t\t\tconst axleStreamed = await axleIndexSqliteSession(this, {\n"
    "\t\t\t\t\t\t\tabsPath,\n"
    "\t\t\t\t\t\t\tcorpusEntry: axleCorpusEntry,\n"
    "\t\t\t\t\t\t\tneedsFullReindex: params.needsFullReindex,\n"
    "\t\t\t\t\t\t\texistingHashes: sourceHashes,\n"
    "\t\t\t\t\t\t\tprogress: params.progress\n"
    "\t\t\t\t\t\t});\n"
    "\t\t\t\t\t\tif (axleStreamed.handled) {\n"
    "\t\t\t\t\t\t\tthis.advanceSyncProgress(params.progress);\n"
    "\t\t\t\t\t\t\tcontinue;\n"
    "\t\t\t\t\t\t}\n"
    "\t\t\t\t\t}\n"
    "\t\t\t\t}\n"
    "\t\t\t\taxleRemaining.push(absPath);\n"
    "\t\t\t}\n"
    "\t\t\tconst entries = await streamSessionEntries(axleRemaining.map((absPath) => ({\n"
    "\t\t\t\tabsPath,\n"
    "\t\t\t\toptions: this.buildSessionEntryOptions(corpusEntryForPath(absPath))\n"
    "\t\t\t})));\n"
    "\t\t\treturn await runWithConcurrency(axleRemaining.map((absPath, index) => async () => {",
    "/* axle session stream index */",
    args.mode,
)
replace_once(
    manager,
    "\t\tlet entries = await listSessionTranscriptCorpusEntriesForAgent(this.agentId, {\n"
    "\t\t\tconfig: this.cfg,\n"
    "\t\t\tincludeContentRevision: false,\n"
    "\t\t\treadOnly: this.database.readOnly\n"
    "\t\t});",
    "\t\tlet entries = await listSessionTranscriptCorpusEntriesForAgent(this.agentId, {\n"
    "\t\t\tconfig: this.cfg,\n"
    "\t\t\tincludeContentRevision: false,\n"
    "\t\t\treadOnly: this.database.readOnly,\n"
    "\t\t\t...process.env.AXLE_MEMORY_SESSION_STREAM_INDEX === \"1\" ? { includeRetainedSqlite: true } : {}\n"
    "\t\t});",
    "includeRetainedSqlite",
    args.mode,
)
replace_once(
    manager,
    "\t\t\tconst activeCorpusPaths = new Set(corpusEntries.filter((entry) => entry.artifactKind === \"active-session\").map((entry) => this.sessionPathForCorpusEntry(entry)));\n"
    "\t\t\tconst staleLivePaths = Array.from(targetArchiveFiles).flatMap((file) => {\n"
    "\t\t\t\tconst { agentId, sessionId } = corpusEntryForPath(file);\n"
    "\t\t\t\treturn [sessionPathForSessionIdentity(agentId, sessionId), this.legacyExtensionlessSessionPathForIdentity(agentId, sessionId)];\n"
    "\t\t\t}).filter((pathname) => !activeCorpusPaths.has(pathname));",
    "\t\t\tconst activeCorpusPaths = new Set(corpusEntries.filter((entry) => entry.artifactKind === \"active-session\").map((entry) => this.sessionPathForCorpusEntry(entry)));\n"
    "\t\t\tconst axleRetainedSqlitePaths = process.env.AXLE_MEMORY_SESSION_STREAM_INDEX === \"1\" ? new Set(corpusEntries.filter((entry) => entry.transcriptSource === \"sqlite\" && entry.artifactKind === \"retained-session\").map((entry) => this.sessionPathForCorpusEntry(entry))) : new Set();\n"
    "\t\t\tconst staleLivePaths = Array.from(targetArchiveFiles).flatMap((file) => {\n"
    "\t\t\t\tconst { agentId, sessionId } = corpusEntryForPath(file);\n"
    "\t\t\t\treturn [sessionPathForSessionIdentity(agentId, sessionId), this.legacyExtensionlessSessionPathForIdentity(agentId, sessionId)];\n"
    "\t\t\t}).filter((pathname) => !activeCorpusPaths.has(pathname) && !axleRetainedSqlitePaths.has(pathname));",
    "axleRetainedSqlitePaths",
    args.mode,
)
replace_once(
    manager,
    "\tshouldSyncSessions(params, needsFullReindex = false) {\n"
    "\t\tif (!this.sources.has(\"sessions\")) return false;",
    "\tshouldSyncSessions(params, needsFullReindex = false) {\n"
    "\t\t/* axleSessionIndexOnlyHasSource */\n"
    "\t\tif (!this.sources.has(\"sessions\") && !axleSessionIndexOnlySync(this, params?.reason)) return false;",
    "axleSessionIndexOnlyHasSource",
    args.mode,
)
replace_once(
    manager,
    "\tasync runSync(params) {\n"
    "\t\tconst hasTargetSessionRequest = hasTargetedSessionSyncParams(params);\n"
    "\t\tlet needsFullReindex = Boolean(params?.force && !hasTargetSessionRequest);",
    "\tasync runSync(params) {\n"
    "\t\tconst hasTargetSessionRequest = hasTargetedSessionSyncParams(params);\n"
    "\t\tlet needsFullReindex = Boolean(params?.force && !hasTargetSessionRequest);\n"
    "\t\t/* axleSessionIndexOnlyDirty */\n"
    "\t\tif (axleSessionIndexOnlySync(this, params?.reason) && !hasTargetSessionRequest) await this.markSessionStartupCatchupDirtyFiles();",
    "axleSessionIndexOnlyDirty",
    args.mode,
)
replace_once(
    manager,
    "\t\tentries = entries.filter((entry) => {\n"
    "\t\t\tconst archivedSessionKey = entry.artifactKind === \"archive-artifact\" ? entry.sessionKey : void 0;\n"
    "\t\t\treturn isMemorySessionIndexable(entry, archivedSessionKey);\n"
    "\t\t});",
    "\t\t/* axleSqliteWorkPathReturn */\n"
    "\t\tentries = axleAssignSqliteWorkPaths(entries.filter((entry) => {\n"
    "\t\t\tconst archivedSessionKey = entry.artifactKind === \"archive-artifact\" ? entry.sessionKey : void 0;\n"
    "\t\t\treturn isMemorySessionIndexable(entry, archivedSessionKey);\n"
    "\t\t}));",
    "axleSqliteWorkPathReturn",
    args.mode,
)
replace_once(
    manager,
    "\tasync markSessionStartupCatchupDirtyFiles(inspectSources = false, stopped = () => this.closed) {\n"
    "\t\tif (!this.sources.has(\"sessions\") || stopped()) return [];",
    "\tasync markSessionStartupCatchupDirtyFiles(inspectSources = false, stopped = () => this.closed) {\n"
    "\t\t/* axleSessionIndexOnlyCatchup */\n"
    "\t\tif ((!this.sources.has(\"sessions\") && !axleSessionIndexOnlySync(this, \"cli\")) || stopped()) return [];",
    "axleSessionIndexOnlyCatchup",
    args.mode,
)
