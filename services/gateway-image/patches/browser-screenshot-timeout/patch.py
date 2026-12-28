#!/usr/bin/env python3
"""Give browser screenshot capture the same 60s budget as other browser actions.

OpenClaw's screenshot default is 20s (`2e4`) on both the route and the agent
tool, while browser actions already use 60s. A rendered page that has finished
loading can still miss the screenshot export. There is no config key for the
default. See README.md.
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _lib import find_one, parse_args, replace_once  # noqa: E402

args = parse_args("browser screenshot timeout")

constants = find_one(
    args.dist,
    "constants-*.mjs",
    "DEFAULT_BROWSER_SCREENSHOT_TIMEOUT_MS",
)
tool = find_one(
    args.dist,
    "client-*.mjs",
    "browserScreenshotAction",
)

replace_once(
    constants,
    "const DEFAULT_BROWSER_SCREENSHOT_TIMEOUT_MS = 2e4;",
    "const DEFAULT_BROWSER_SCREENSHOT_TIMEOUT_MS = 6e4; /* axle browser-screenshot-timeout */",
    "/* axle browser-screenshot-timeout */",
    args.mode,
)
replace_once(
    tool,
    "const effectiveTimeoutMs = clampPositiveTimerTimeoutMs(opts.timeoutMs) ?? 2e4;",
    "const effectiveTimeoutMs = clampPositiveTimerTimeoutMs(opts.timeoutMs) ?? 6e4; /* axle browser-screenshot-timeout */",
    "/* axle browser-screenshot-timeout */",
    args.mode,
)
