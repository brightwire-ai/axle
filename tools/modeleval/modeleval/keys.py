"""Resolve the eval virtual key from the environment, with --key kept as a fallback."""

from __future__ import annotations

import os
import sys

KEY_ENV = "MODELEVAL_KEY"


def resolve_api_key(cli_key: str | None) -> str | None:
    """Prefer MODELEVAL_KEY. --key still works and prints a warning when used."""
    env_key = os.environ.get(KEY_ENV) or None
    if cli_key:
        print(
            f"warning: --key puts the eval key on the process command line; prefer {KEY_ENV}",
            file=sys.stderr,
        )
        if env_key:
            return env_key
        return cli_key
    return env_key
