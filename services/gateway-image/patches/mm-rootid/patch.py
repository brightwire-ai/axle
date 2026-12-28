#!/usr/bin/env python3
"""Fail-fast stub: mm-rootid targets code that moved to @openclaw/mattermost in 2026.9.5."""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _lib import die, parse_args  # noqa: E402

parse_args("mm-rootid (not ported)")
die(
    "mm-rootid is not ported to openclaw@2026.9.5: Mattermost send paths live in "
    "@openclaw/mattermost, outside this image's dist. Verify upstream thread-root handling "
    "on the canary first. See README.md."
)
