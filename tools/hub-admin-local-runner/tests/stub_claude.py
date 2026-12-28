#!/usr/bin/env python3
"""Stand-in for `claude -p` in tests: records its argv and prints a result."""

import json
import os
import sys

with open(os.environ["STUB_CLAUDE_CALLS"], "a", encoding="utf-8") as fh:
    fh.write(json.dumps(sys.argv[1:]) + "\n")
mode = os.environ.get("STUB_CLAUDE_MODE", "ok")
with open(os.environ["STUB_CLAUDE_CALLS"] + ".env", "a", encoding="utf-8") as fh:
    fh.write(os.environ.get("GIT_CEILING_DIRECTORIES", "") + "\n")
if mode == "fail":
    print(
        json.dumps(
            {
                "subtype": "error_during_execution",
                "is_error": True,
                "num_turns": 1,
                "total_cost_usd": 0,
            }
        )
    )
    sys.exit(1)
print(
    json.dumps(
        {
            "subtype": "success",
            "is_error": False,
            "num_turns": 3,
            "total_cost_usd": 0,
            "result": "stub reply",
        }
    )
)
