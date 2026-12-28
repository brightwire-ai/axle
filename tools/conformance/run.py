#!/usr/bin/env python3
"""axle-conformance: prove an Axle installation end to end and write one report (PRD F16, plan unit 25).

  python3 tools/conformance/run.py --provider gcp|azure --fleet <fleet checkout> --report <dir>
      [--profile install|release|weekly] [--tenant <slug>]... [--hub-url <url>] [--hub-token-from kv|sm|env]
      [--drills] [--login] [--timeout <s>] [--check <name>]...

Exit 0 when no check FAILed, 1 when one did, 2 on a usage or fleet error. tools/conformance/README.md has the checks,
the profiles and what each one needs.
"""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from conformance.cli import main  # noqa: E402

if __name__ == "__main__":
    sys.exit(main())
