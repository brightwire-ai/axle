#!/usr/bin/env python3
"""yaml-set.py <file> <dotted.path> <value>

Sets one scalar in a block-style YAML mapping by editing the text in place, so every comment of a fleet values
file survives (a PyYAML round trip drops them; see modules-restore.py). Missing parents are created under their
nearest existing ancestor with two-space indentation. The value is written as given (quote it yourself when
YAML would read it as another type). Lists on the path are not supported; module entries use modules-restore.py.
"""

import re
import sys


def child_range(lines, start, indent):
    """Lines after `start` that belong to a mapping at `indent` (start = -1 for the document)."""
    end = start + 1
    while end < len(lines):
        line = lines[end]
        if (
            line.strip()
            and not line.lstrip().startswith("#")
            and len(line) - len(line.lstrip()) <= indent
        ):
            break
        end += 1
    return start + 1, end


def main() -> int:
    path, dotted, value = sys.argv[1:4]
    keys = dotted.split(".")
    with open(path) as f:
        lines = f.read().split("\n")
    parent, indent = -1, -1
    for depth, key in enumerate(keys):
        lo, hi = child_range(lines, parent, indent)
        kids = [
            len(lines[j]) - len(lines[j].lstrip())
            for j in range(lo, hi)
            if lines[j].strip() and not lines[j].lstrip().startswith("#")
        ]
        own_indent = min(kids) if kids else indent + 2
        found = None
        for i in range(lo, hi):
            m = re.match(rf"^( *){re.escape(key)}:(\s|$)", lines[i])
            if m and found is None and len(m.group(1)) == own_indent:
                found = i
        if found is None:
            pad = " " * (indent + 2 if indent >= 0 else 0)
            new = []
            for d, k in enumerate(keys[depth:]):
                p = pad + "  " * d
                new.append(
                    f"{p}{k}: {value}" if depth + d == len(keys) - 1 else f"{p}{k}:"
                )
            at = parent + 1
            if parent < 0:  # top level: append before the trailing blank lines
                at = hi
                while at > 0 and lines[at - 1] == "":
                    at -= 1
            lines[at:at] = new
            with open(path, "w") as f:
                f.write("\n".join(lines))
            print(f"set {dotted} (created)")
            return 0
        if depth == len(keys) - 1:
            m = re.match(
                rf"^( *{re.escape(key)}:)\s*([^#\n]*?)(\s+#.*)?$", lines[found]
            )
            if not m:
                sys.exit(f"{dotted}: cannot parse line {found + 1}")
            own = len(lines[found]) - len(lines[found].lstrip())
            _, kend = child_range(lines, found, own)
            if m.group(2).strip() == "" and any(
                line.strip() and not line.lstrip().startswith("#")
                for line in lines[found + 1 : kend]
            ):
                sys.exit(f"{dotted} is a mapping, not a scalar")
            lines[found] = f"{m.group(1)} {value}{m.group(3) or ''}"
            with open(path, "w") as f:
                f.write("\n".join(lines))
            print(f"set {dotted}")
            return 0
        parent, indent = found, len(lines[found]) - len(lines[found].lstrip())
    return 1


if __name__ == "__main__":
    sys.exit(main())
