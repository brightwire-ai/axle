"""Axle tools a fleet's install and adopt-release workflows run, vendored into the fleet (plan unit A16).

They are copied from the axle checkout (or the unpacked axle-fleet-template artifact, which carries the same paths)
into tools/axle/ of the fleet, keeping their paths relative to an axle root: tools/axle/tools/release/import-release.sh
finds tools/axle/keys/brightwire-release.pub, tools/axle/tools/conformance finds tools/axle/tools/identity, exactly as
in the axle repository. tools/** is template-owned, so a generator run refreshes them from its release.
"""

from __future__ import annotations

import os

PREFIX = "tools/axle"
# (path under the axle root, required). Optional trees are vendored when the release has them (tools/conformance
# arrives with plan unit A15); the install workflow says which step cannot run without one.
TREES = [
    ("tools/release/import-release.sh", True),
    ("tools/release/public_release_policy.py", True),
    ("tools/release/public-allowlist.txt", True),
    ("keys/brightwire-release.pub", True),
    ("tools/migrate", True),
    ("tools/identity/identity-token.sh", True),
    ("tools/objects/axle-objects.sh", True),
    ("tools/fleet", True),
    ("schemas/fleet-install-answers.v1.json", True),
    ("schemas/release-manifest.v1.json", True),
    ("tools/conformance", False),
    ("schemas/conformance-report.v1.json", False),
]
SKIP_DIRS = {"tests", "__pycache__", "node_modules"}


def files(axle_root: str) -> dict[str, str]:
    """axle-relative path -> absolute source path of every vendored file; refuses a missing required tree."""
    out = {}
    missing = []
    for rel, required in TREES:
        src = os.path.join(axle_root, rel)
        if os.path.isfile(src):
            out[rel] = src
        elif os.path.isdir(src):
            for root, dirs, names in os.walk(src):
                dirs[:] = sorted(d for d in dirs if d not in SKIP_DIRS)
                for n in sorted(names):
                    if not n.endswith(".pyc") and n != ".DS_Store":
                        p = os.path.join(root, n)
                        out[os.path.relpath(p, axle_root)] = p
        elif required:
            missing.append(rel)
    if missing:
        raise FileNotFoundError(
            f"vendored tools missing under {axle_root}: {', '.join(missing)}"
        )
    return out
