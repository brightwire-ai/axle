#!/usr/bin/env python3
"""Fail-fast stub: auto-router-visibility is superseded and not ported to 2026.9.5."""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _lib import die, parse_args  # noqa: E402

parse_args("auto-router-visibility (not ported)")
die(
    "auto-router-visibility is not ported to openclaw@2026.9.5: the sendFollowupPayloads "
    "footer anchor no longer exists and the feature is superseded by LiteLLM/Pulse "
    "reporting. Implement any chat footer in plugins/litellm-end-user instead. See README.md."
)
