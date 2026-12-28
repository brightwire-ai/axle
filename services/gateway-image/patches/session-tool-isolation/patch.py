#!/usr/bin/env python3
"""Opt-in participant boundary for user-facing session tools.

openclaw@2026.9.5. tools.sessions.visibility is not changed. The native
visibility decision still runs first. When AXLE_SESSION_TOOL_ISOLATION=1,
sessions_history, sessions_list, sessions_search, session_status,
sessions_send, and the sessions reset/archive access path keep a target
only when persisted human participants (or a real machine-handoff
authority) allow it. The check is synchronous. The default is the upstream
tool.
"""
from __future__ import annotations

import os
import shutil
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _lib import die, find_one, parse_args  # noqa: E402

MARKER = "/* axle session-tool-isolation */"
HERE = os.path.dirname(os.path.abspath(__file__))
MODULE = "axle-session-tool-isolation.mjs"

HELPERS_IMPORT_OLD = 'from "./session-visibility-Cm1MtKeg.mjs";\n'
HELPERS_IMPORT_NEW = (
    HELPERS_IMPORT_OLD
    + 'import { sessionToolParticipantsAllow as axleSessionToolParticipantsAllow } from "./axle-session-tool-isolation.mjs"; '
    + MARKER
    + "\n"
)

FORMAT_OLD = "const formatSessionToolAccessDenial = renderSessionVisibilityDenial;\n"
FORMAT_NEW = (
    "const formatSessionToolAccessDenial = (denial, params) => typeof denial?.error === \"string\" && denial.error ? denial.error : renderSessionVisibilityDenial(denial, params);\n"
)

SCOPED_OLD = "\tconst scoped = await createSessionVisibilityChecker.resolveScopedAccessAsync({"
SCOPED_NEW = """\tconst axleKeep = (decision) => {
\t\tif (!decision?.allowed) return decision;
\t\tif (axleSessionToolParticipantsAllow({
\t\t\trequesterSessionKey: params.requesterSessionKey,
\t\t\ttargetSessionKey: params.targetSessionKey
\t\t}) === true) return decision;
\t\treturn deny({
\t\t\tallowed: false,
\t\t\tstatus: "forbidden",
\t\t\treasonCode: "private_session_participant_boundary",
\t\t\tpolicyRefs: ["session.participants"],
\t\t\tcontextFieldsUsed: ["requesterSessionKey", "targetSessionKey"],
\t\t\tmissingEvidence: [],
\t\t\terror: "Session is outside this person's private session boundary."
\t\t});
\t};
\tconst scoped = await createSessionVisibilityChecker.resolveScopedAccessAsync({"""

SCOPED_RETURN_OLD = """\tif (scoped) return {
\t\tallowed: true,
\t\texpectedSessionId: scoped.expectedSessionId,
\t\tbasis: "scoped-grant"
\t};"""
SCOPED_RETURN_NEW = """\tif (scoped) return axleKeep({
\t\tallowed: true,
\t\texpectedSessionId: scoped.expectedSessionId,
\t\tbasis: "scoped-grant"
\t});"""

FINISH_OLD = """\tconst finish = (requesterOwned) => {
\t\tconst decision = check(requesterOwned);
\t\tif (!decision.allowed) return deny(decision);
\t\treturn {"""
FINISH_NEW = """\tconst finish = (requesterOwned) => {
\t\tconst decision = check(requesterOwned);
\t\tif (!decision.allowed) return deny(decision);
\t\treturn axleKeep({"""
FINISH_END_OLD = """\t\t\t} } : {}
\t\t};
\t};"""
FINISH_END_NEW = """\t\t\t} } : {}
\t\t});
\t};"""
DESCRIBE_OLD = """\t\t\tif (row.sessionId) return {
\t\t\t\tallowed: true,
\t\t\t\texpectedSessionId: row.sessionId
\t\t\t};"""
DESCRIBE_NEW = """\t\t\tif (row.sessionId) return axleKeep({
\t\t\t\tallowed: true,
\t\t\t\texpectedSessionId: row.sessionId
\t\t\t});"""

TOOLS_IMPORT_OLD = '} from "./sessions-helpers-DRWZZjTi.mjs";\n'
TOOLS_IMPORT_NEW = (
    TOOLS_IMPORT_OLD
    + 'import { sessionToolParticipantsAllow as axleSessionToolParticipantsAllow } from "./axle-session-tool-isolation.mjs"; '
    + MARKER
    + "\n"
)

GATEWAY_OLD = "\t\tcallGateway: embedded ? createEmbeddedCallGateway() : callAgentToolGatewayRequest,"
GATEWAY_NEW = "\t\tcallGateway: options?.callGateway ?? (embedded ? createEmbeddedCallGateway() : callAgentToolGatewayRequest),"

STATUS_OLD = ""
STATUS_NEW = """\t\tcreateSessionStatusTool({
\t\t\tcallGateway: options?.callGateway,
\t\t\tagentSessionKey: options?.agentSessionKey,"""

SESSIONS_OLD = """\t\t\tcreateSessionsTool({
\t\t\t\tagentSessionKey: options?.runSessionKey ?? options?.agentSessionKey,"""
SESSIONS_NEW = """\t\t\tcreateSessionsTool({
\t\t\t\tcallGateway: options?.callGateway,
\t\t\t\tagentSessionKey: options?.runSessionKey ?? options?.agentSessionKey,"""

SEND_OLD = """\t\t\tcreateSessionsSendTool({
\t\t\t\tagentId: sessionAgentId,"""
SEND_NEW = """\t\t\tcreateSessionsSendTool({
\t\t\t\tcallGateway: options?.callGateway,
\t\t\t\tagentId: sessionAgentId,"""

VISIBLE_OLD = """\t\t\t\t\tif (!visibilityGuard.check({
\t\t\t\t\t\tkey,
\t\t\t\t\t\tagentId: referenceAgentId,
\t\t\t\t\t\tparentSessionKey
\t\t\t\t\t}).allowed) return;"""
VISIBLE_NEW = """\t\t\t\t\tif (!visibilityGuard.check({
\t\t\t\t\t\tkey,
\t\t\t\t\t\tagentId: referenceAgentId,
\t\t\t\t\t\tparentSessionKey
\t\t\t\t\t}).allowed || axleSessionToolParticipantsAllow({
\t\t\t\t\t\trequesterSessionKey: effectiveRequesterKey,
\t\t\t\t\t\ttargetSessionKey: key
\t\t\t\t\t}) !== true) return;"""

LIST_OLD = '\t\t\t\t\tif (access.allowed && key !== "unknown" && (key !== "global" || alias === "global") && (!allowedKinds || allowedKinds.has(kind))) {'
LIST_NEW = '\t\t\t\t\tif (access.allowed && axleSessionToolParticipantsAllow({ requesterSessionKey: effectiveRequesterKey, targetSessionKey: key }) === true && key !== "unknown" && (key !== "global" || alias === "global") && (!allowedKinds || allowedKinds.has(kind))) {'

SEARCH_LIST_OLD = "\t\t\t\t\tif (params.rowGuard.check(visibilityRow).allowed) {"
SEARCH_LIST_NEW = """\t\t\t\t\tif (params.rowGuard.check(visibilityRow).allowed && axleSessionToolParticipantsAllow({
\t\t\t\t\t\trequesterSessionKey: params.effectiveRequesterKey,
\t\t\t\t\t\ttargetSessionKey: visibilityRow.key
\t\t\t\t\t}) === true) {"""

SEARCH_HIT_OLD = '\t\t\t})).filter((candidate) => !isIncognitoSessionKey(candidate.key));'
SEARCH_HIT_NEW = '\t\t\t})).filter((candidate) => !isIncognitoSessionKey(candidate.key) && axleSessionToolParticipantsAllow({ requesterSessionKey: effectiveRequesterKey, targetSessionKey: candidate.key }) === true);'


def splice(path: str, pairs: list[tuple[str, str]], mode: str) -> None:
    name = os.path.basename(path)
    with open(path, encoding="utf-8") as handle:
        src = handle.read()
    if MARKER in src:
        print(f"  already applied: {name}")
        return
    for index, (old, _new) in enumerate(pairs):
        count = src.count(old)
        if count != 1:
            die(f"anchor {index} count {count} in {name}")
    if mode == "check":
        print(f"  anchor ok: {name}")
        return
    for old, new in pairs:
        src = src.replace(old, new, 1)
    if MARKER not in src or "axleSessionToolParticipantsAllow" not in src:
        die(f"session-tool splice missing after apply in {name}")
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(src)
    print(f"  patched: {name}")


def main() -> None:
    args = parse_args("opt-in session tool participant isolation")
    module_src = os.path.join(HERE, MODULE)
    if not os.path.isfile(module_src):
        die(f"missing {module_src}")
    helpers = find_one(
        args.dist,
        "sessions-helpers-*.js",
        must_contain="async function resolveSessionToolAccess(params)",
    )
    tools = find_one(
        args.dist,
        "openclaw-tools-*.js",
        must_contain='name: "sessions_history"',
    )
    splice(
        helpers,
        [
            (HELPERS_IMPORT_OLD, HELPERS_IMPORT_NEW),
            (FORMAT_OLD, FORMAT_NEW),
            (SCOPED_OLD, SCOPED_NEW),
            (SCOPED_RETURN_OLD, SCOPED_RETURN_NEW),
            (FINISH_OLD, FINISH_NEW),
            (FINISH_END_OLD, FINISH_END_NEW),
            (DESCRIBE_OLD, DESCRIBE_NEW),
        ],
        args.mode,
    )
    splice(
        tools,
        [
            (TOOLS_IMPORT_OLD, TOOLS_IMPORT_NEW),
            (GATEWAY_OLD, GATEWAY_NEW),
            (VISIBLE_OLD, VISIBLE_NEW),
            (LIST_OLD, LIST_NEW),
            (SEARCH_LIST_OLD, SEARCH_LIST_NEW),
            (SEARCH_HIT_OLD, SEARCH_HIT_NEW),
        ],
        args.mode,
    )
    if args.mode == "check":
        helpers_src = open(helpers, encoding="utf-8").read()
        tools_src = open(tools, encoding="utf-8").read()
        if MARKER in helpers_src and MARKER in tools_src and not os.path.isfile(os.path.join(args.dist, MODULE)):
            die(f"marker present but {MODULE} is not installed under {args.dist}")
        return
    dest = os.path.join(args.dist, MODULE)
    shutil.copyfile(module_src, dest)
    print(f"  installed: {MODULE}")


if __name__ == "__main__":
    main()
