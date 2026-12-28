#!/usr/bin/env python3
"""Opt-in participant boundary for memory session search.

openclaw@2026.9.5 filterMemorySearchHitsBySessionVisibility admits a same-agent
transcript when tools.sessions.visibility is agent or all, including an
unresolved live stem. Private persona routing needs visibility all, so this
does not change that setting or the generic session guard.

When AXLE_MEMORY_SESSION_ISOLATION=1, a same-agent hit is kept only when the
native guard already allowed it and persisted session_participants for the
requester cover the target. The default (flag absent or not "1") is the
upstream filter, including its same-agent shortcut. The image installs the
patch through enabled.txt; runtime behavior changes only with the explicit flag.
"""
from __future__ import annotations

import os
import shutil
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _lib import die, find_one, parse_args  # noqa: E402

MARKER = "/* axle memory-session-isolation */"
HERE = os.path.dirname(os.path.abspath(__file__))
MODULE = "axle-memory-session-isolation.mjs"

OLD_IMPORT = 'import { n as resolveCanonicalMainSessionKey } from "./main-session-key-BNNxukz6.mjs";\n'
NEW_IMPORT = (
    OLD_IMPORT
    + 'import { memorySessionParticipantsAllow as axleMemorySessionParticipantsAllow, memorySessionUnresolvedAllowed as axleMemorySessionUnresolvedAllowed } from "./axle-memory-session-isolation.mjs"; '
    + MARKER
    + "\n"
)

OLD_SHORTCUT = """\t\tif (keys.length === 0) {
\t\t\tif (sameAgentLiveOwnerId && (visibility === "agent" || visibility === "all") && !conversationRecall) next.push(hit);
\t\t\tcontinue;
\t\t}"""
NEW_SHORTCUT = """\t\tif (keys.length === 0) {
\t\t\tif (sameAgentLiveOwnerId && (visibility === "agent" || visibility === "all") && !conversationRecall && axleMemorySessionUnresolvedAllowed()) next.push(hit);
\t\t\tcontinue;
\t\t}"""

OLD_KEEP = """\t\tif (!areSessionKeysAllowed(keys, archiveReason === "reset" || allowResetAnchor)) continue;
\t\tnext.push(hit);"""
NEW_KEEP = """\t\tif (!areSessionKeysAllowed(keys, archiveReason === "reset" || allowResetAnchor)) continue;
\t\tif (!(await axleMemorySessionParticipantsAllow({
\t\t\trequesterSessionKey: params.requesterSessionKey,
\t\t\tkeys,
\t\t\tstore: combinedSessionStore
\t\t}))) continue;
\t\tnext.push(hit);"""


def main() -> None:
    args = parse_args("opt-in memory session participant isolation")
    module_src = os.path.join(HERE, MODULE)
    if not os.path.isfile(module_src):
        die(f"missing {module_src}")
    path = find_one(
        args.dist,
        "session-search-visibility-*.js",
        must_contain="async function filterMemorySearchHitsBySessionVisibility(params)",
    )
    name = os.path.basename(path)
    with open(path, encoding="utf-8") as handle:
        src = handle.read()
    if MARKER not in src:
        for label, old in (
            ("import", OLD_IMPORT),
            ("unresolved shortcut", OLD_SHORTCUT),
            ("kept hit", OLD_KEEP),
        ):
            count = src.count(old)
            if count != 1:
                die(f"{label} anchor count {count} in {name}")
        if args.mode == "check":
            print(f"  anchor ok: {name}")
        else:
            src = (
                src.replace(OLD_IMPORT, NEW_IMPORT, 1)
                .replace(OLD_SHORTCUT, NEW_SHORTCUT, 1)
                .replace(OLD_KEEP, NEW_KEEP, 1)
            )
            if MARKER not in src or "axleMemorySessionParticipantsAllow" not in src:
                die(f"isolation splice missing after apply in {name}")
            with open(path, "w", encoding="utf-8") as handle:
                handle.write(src)
            print(f"  patched: {name}")
    else:
        if args.mode == "check" and not os.path.isfile(os.path.join(args.dist, MODULE)):
            die(f"marker present but {MODULE} is not installed under {args.dist}")
        print(f"  already applied: {name}")
    if args.mode == "apply":
        dest = os.path.join(args.dist, MODULE)
        shutil.copyfile(module_src, dest)
        print(f"  installed: {MODULE}")


if __name__ == "__main__":
    main()
