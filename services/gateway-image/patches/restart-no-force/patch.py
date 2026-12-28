#!/usr/bin/env python3
"""Seam 1 of restart-no-force for openclaw@2026.9.5: never force-kill on
deferral timeout (restart-*.mjs) or on config-reload forced restart
(server-reload-managed-*.mjs). See README.md."""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _lib import find_one, parse_args, replace_once  # noqa: E402

MARKER = "/* axle restart-no-force */"

OLD_DEFERRAL = (
    "\t\t\ttimeoutIntent: {\n"
    "\t\t\t\tforce: true,\n"
    "\t\t\t\t...scheduledReason ? { reason: scheduledReason } : {}\n"
    "\t\t\t}"
)
NEW_DEFERRAL = (
    "\t\t\ttimeoutIntent: {\n"
    f"\t\t\t\t{MARKER} deferral expiry drains; it never force-kills active sessions\n"
    "\t\t\t\t...scheduledReason ? { reason: scheduledReason } : {}\n"
    "\t\t\t}"
)

OLD_RELOAD = (
    "\t\t\t\ttimeoutIntent: {\n"
    "\t\t\t\t\tforce: true,\n"
    "\t\t\t\t\treason: \"config reload forced restart\"\n"
    "\t\t\t\t},"
)
NEW_RELOAD = (
    "\t\t\t\ttimeoutIntent: {\n"
    f"\t\t\t\t\t{MARKER}\n"
    "\t\t\t\t\treason: \"config reload forced restart\"\n"
    "\t\t\t\t},"
)


def main() -> None:
    a = parse_args("restart-no-force seam 1")
    restart = find_one(a.dist, "restart-*.js", must_contain="timeoutIntent: {")
    replace_once(restart, OLD_DEFERRAL, NEW_DEFERRAL, MARKER, a.mode)
    reload_ = find_one(a.dist, "server-reload-managed-*.js", must_contain="config reload forced restart")
    replace_once(reload_, OLD_RELOAD, NEW_RELOAD, MARKER, a.mode)


if __name__ == "__main__":
    main()
