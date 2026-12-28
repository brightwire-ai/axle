#!/usr/bin/env python3
"""modules-restore.py <modules.yaml> <module> set <object> | unset | setkv <parent.key> <value>

Sets or removes `values.restore.fromObject` of one entry in a fleet spokes/<slug>/modules.yaml by editing
the text in place. The file is documentation as much as configuration (every module entry carries the
inventory decisions as comments), and a PyYAML load/dump round trip drops every comment below the header
(import-modules.sh did exactly that on 2026-09-21: 12 comment lines lost per PR). Structure assumed is
the provision-spoke.sh rendering: `  - name: <module>` entries, `    values:` four spaces in, its children
six. Re-runnable: set replaces an existing fromObject, unset of a missing key is a no-op.
`setkv database.prefix et1_` sets one scalar under a 6-space values child (created when missing), the
same way; import-modules.sh uses it for Akaunting's legacy table prefix.
"""

import re
import sys


def main() -> int:
    path, mod, action = sys.argv[1], sys.argv[2], sys.argv[3]
    obj = sys.argv[4] if action == "set" else None
    with open(path) as handle:
        lines = handle.read().split("\n")
    # locate the module entry
    start = next(
        (
            i
            for i, line in enumerate(lines)
            if re.fullmatch(rf"  - name: {re.escape(mod)}\s*", line)
        ),
        None,
    )
    if start is None:
        print(f"{mod}: no entry in {path}", file=sys.stderr)
        return 1
    end = next(
        (
            i
            for i in range(start + 1, len(lines))
            if re.match(r"  - name: ", lines[i]) or re.match(r"\S", lines[i])
        ),
        len(lines),
    )
    block = lines[start:end]
    if action == "setkv":
        parent, key = sys.argv[4].split(".", 1)
        value = sys.argv[5]
        v = next(
            (
                i
                for i, line in enumerate(block)
                if re.fullmatch(r"    values:\s*", line)
            ),
            None,
        )
        if v is None:
            e = next(
                (i for i, line in enumerate(block) if re.match(r"    enabled:", line)),
                0,
            )
            block.insert(e + 1, "    values:")
            v = e + 1
        p0 = next(
            (
                i
                for i, line in enumerate(block)
                if re.fullmatch(rf"      {re.escape(parent)}:\s*", line)
            ),
            None,
        )
        if p0 is None:
            block[v + 1 : v + 1] = [f"      {parent}:", f"        {key}: {value}"]
            msg = f"set {parent}.{key} for {mod}"
        else:
            p1 = next(
                (
                    i
                    for i in range(p0 + 1, len(block))
                    if block[i].strip()
                    and not block[i].lstrip().startswith("#")
                    and not block[i].startswith("       ")
                ),
                len(block),
            )
            k = next(
                (
                    i
                    for i in range(p0 + 1, p1)
                    if re.match(rf"        {re.escape(key)}:", block[i])
                ),
                None,
            )
            if k is not None and not block[k].startswith("         "):
                block[k] = re.sub(
                    r"^(        [^:]+:\s*).*$", lambda m: m.group(1) + value, block[k]
                )
                msg = f"replaced {parent}.{key} for {mod}"
            else:
                block.insert(p0 + 1, f"        {key}: {value}")
                msg = f"set {parent}.{key} for {mod}"
        lines[start:end] = block
        with open(path, "w") as handle:
            handle.write("\n".join(lines))
        print(msg)
        return 0
    # existing restore block (6-space key, deeper children)
    r0 = next(
        (i for i, line in enumerate(block) if re.fullmatch(r"      restore:\s*", line)),
        None,
    )
    if r0 is not None:
        r1 = r0 + 1
        while r1 < len(block) and (
            block[r1].startswith("        ") or block[r1].strip() == ""
        ):
            if block[r1].strip() == "" and not (
                r1 + 1 < len(block) and block[r1 + 1].startswith("        ")
            ):
                break
            r1 += 1
        del block[r0:r1]
        changed = (
            f"{'replaced' if action == 'set' else 'unset'} restore.fromObject for {mod}"
        )
    else:
        changed = f"set restore.fromObject for {mod}" if action == "set" else None
    if action == "set":
        v = next(
            (
                i
                for i, line in enumerate(block)
                if re.fullmatch(r"    values:\s*", line)
            ),
            None,
        )
        if v is None:
            e = next(
                (i for i, line in enumerate(block) if re.match(r"    enabled:", line)),
                0,
            )
            block.insert(e + 1, "    values:")
            v = e + 1
        block[v + 1 : v + 1] = ["      restore:", f"        fromObject: {obj}"]
    lines[start:end] = block
    with open(path, "w") as handle:
        handle.write("\n".join(lines))
    if changed:
        print(changed)
    return 0


if __name__ == "__main__":
    sys.exit(main())
