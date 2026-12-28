#!/usr/bin/env python3
"""Stamp the caller's run id on a sessions_send delivery's inputProvenance.

A runtime specialist may use the person on the turn that sent it work (axle PRD
website-module P10, D12). The litellm-end-user plugin pins that person to main's run
and must tie the specialist's delivery run to that exact send. OpenClaw 2026.9.5
gives the delivery `inputProvenance` {kind inter_session, sourceTool sessions_send,
sourceSessionKey}, and rewrites a DM requester to `agent:<id>:main`, so nothing
host-set names which send (and so which person) caused the run. Text in the prompt
can be copied by a model and is not a binding.

This patch passes the requesting run's id (`options.runId`, a random UUID the host
assigns) into the sessions_send tool and writes it as `inputProvenance.runId`.
`runId` is already a field of the closed gateway InputProvenanceSchema and of
normalizeInputProvenance, so no schema changes. Only the primary sessions_send
delivery carries it: the detached reply/announce steps build their own provenance
without it. See README.md.
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _lib import find_one, parse_args, replace_once  # noqa: E402

MARK = "/* axle sessions-send-provenance-run */"
args = parse_args("sessions_send provenance run id")

tools = find_one(args.dist, "openclaw-tools-*.mjs", "createSessionsSendTool({")
send = find_one(args.dist, "sessions-spawn-tool-*.mjs", "function createSessionsSendTool(options)")

# Upstream openclaw@2026.10.35 already forwards `requesterTurnRunId: options?.runId`
# in openclaw-tools-*.mjs; verify it is present and stamp inputProvenance.runId in
# sessions-spawn-tool-*.mjs.
with open(tools, encoding="utf-8") as f:
    tools_src = f.read()
if "requesterTurnRunId: options?.runId" not in tools_src:
    raise SystemExit("ERROR: requesterTurnRunId: options?.runId missing in openclaw-tools")
replace_once(
    send,
    '\t\t\t\t\tconst inputProvenance = {\n'
    '\t\t\t\t\t\tkind: "inter_session",\n'
    '\t\t\t\t\t\tsourceSessionKey: requesterSessionKey,\n'
    '\t\t\t\t\t\tsourceChannel: requesterChannel,\n'
    '\t\t\t\t\t\tsourceTool: "sessions_send",\n',
    '\t\t\t\t\tconst inputProvenance = {\n'
    '\t\t\t\t\t\tkind: "inter_session",\n'
    '\t\t\t\t\t\tsourceSessionKey: requesterSessionKey,\n'
    '\t\t\t\t\t\tsourceChannel: requesterChannel,\n'
    '\t\t\t\t\t\tsourceTool: "sessions_send",\n'
    f'\t\t\t\t\t\t...typeof options?.requesterTurnRunId === "string" && options.requesterTurnRunId ? {{ runId: options.requesterTurnRunId }} : {{}}, {MARK}\n',
    MARK,
    args.mode,
)
