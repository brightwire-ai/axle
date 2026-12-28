#!/usr/bin/env python3
"""Keep target-written daily memory notes when a later import arrives (#1264).

Date-named memory/YYYY-MM-DD.md and dreaming/YYYY-MM-DD.md files, and DREAMS.md,
that already exist on the target are not replaced. The incoming bytes are renamed
to <name>.source in the stage so tar does not overwrite the target file.
A note the target does not have is imported.
"""

from __future__ import annotations

import os
import re
import sys
from pathlib import Path

NOTE = re.compile(r"(?:^|/)(?:(?:memory|dreaming)/\d{4}-\d{2}-\d{2}\.md|DREAMS\.md)$")


def candidates(stage: Path) -> list[str]:
    found = []
    for root, _dirs, files in os.walk(stage):
        for name in files:
            rel = os.path.relpath(os.path.join(root, name), stage).replace(os.sep, "/")
            if NOTE.search(rel):
                found.append(rel)
    return sorted(found)


def retain_existing(stage: Path, existing: set[str]) -> list[str]:
    kept = []
    for rel in candidates(stage):
        if rel not in existing:
            continue
        src = stage / rel
        if not src.is_file():
            continue
        dest = src.with_name(src.name + ".source")
        if dest.exists():
            dest.unlink()
        src.rename(dest)
        kept.append(rel)
    return kept


def main(argv: list[str]) -> int:
    if len(argv) < 3 or argv[1] not in ("candidates", "apply"):
        print(
            "usage: memory_notes.py candidates <stage> | apply <stage> <existing-list>",
            file=sys.stderr,
        )
        return 2
    stage = Path(argv[2])
    if argv[1] == "candidates":
        for rel in candidates(stage):
            print(rel)
        return 0
    existing = set()
    if len(argv) > 3 and argv[3] and os.path.isfile(argv[3]):
        with open(argv[3], encoding="utf-8") as handle:
            existing = {line.strip() for line in handle if line.strip()}
    for rel in retain_existing(stage, existing):
        print(rel)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
