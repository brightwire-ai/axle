"""Generated blocks in fleet files (plan unit A16).

A block is the lines between

    # >>> axle-generated: <id>
    # <<< axle-generated: <id>

at any indentation. new-fleet.py renders every block from the Terraform outputs, the install answers and the
release pins, and a re-run replaces only the lines between the markers; everything outside them belongs to the
fleet's owners and is never touched. Deleting a block's two marker lines adopts it: the generator records the
blocks it rendered in .axle-fleet.yaml and does not bring an adopted block back.
"""

from __future__ import annotations

import re

BEGIN = re.compile(
    r"^(?P<indent>[ ]*)# >>> axle-generated: (?P<id>[A-Za-z0-9_.\[\]/-]+)\s*$"
)
END = re.compile(
    r"^(?P<indent>[ ]*)# <<< axle-generated: (?P<id>[A-Za-z0-9_.\[\]/-]+)\s*$"
)
PLACEHOLDER = re.compile(r"\$\{(?P<name>[A-Z][A-Z0-9_]*)\}")


class BlockError(ValueError):
    pass


def parse(text: str, path: str = "<text>") -> list[tuple[str, int, int, str]]:
    """[(id, begin line index, end line index, indent)] in file order; refuses nested or unbalanced markers."""
    out, open_ = [], None
    seen = set()
    for n, line in enumerate(text.split("\n")):
        b, e = BEGIN.match(line), END.match(line)
        if b:
            if open_:
                raise BlockError(
                    f"{path}:{n + 1}: block {b['id']} opens inside block {open_[0]}"
                )
            if b["id"] in seen:
                raise BlockError(f"{path}:{n + 1}: block {b['id']} appears twice")
            open_ = (b["id"], n, b["indent"])
        elif e:
            if not open_ or open_[0] != e["id"]:
                raise BlockError(
                    f"{path}:{n + 1}: end of block {e['id']} without its begin marker"
                )
            if e["indent"] != open_[2]:
                raise BlockError(
                    f"{path}:{n + 1}: end marker of {e['id']} is not at its begin marker's indentation"
                )
            out.append((open_[0], open_[1], n, open_[2]))
            seen.add(open_[0])
            open_ = None
    if open_:
        raise BlockError(f"{path}: block {open_[0]} is never closed")
    return out


def indent_text(body: str, indent: str) -> list[str]:
    lines = body.rstrip("\n").split("\n") if body.strip() else []
    return [(indent + ln) if ln.strip() else "" for ln in lines]


def fill(
    text: str, blocks: dict[str, str], path: str = "<text>"
) -> tuple[str, set[str]]:
    """Replace every block's body with blocks[id] (indented to the marker). Returns (text, ids filled)."""
    lines = text.split("\n")
    found = parse(text, path)
    filled = set()
    for bid, begin, end, indent in reversed(found):
        if bid not in blocks:
            continue
        lines[begin + 1 : end] = indent_text(blocks[bid], indent)
        filled.add(bid)
    return "\n".join(lines), filled


def substitute(text: str, values: dict[str, str]) -> str:
    """${NAME} -> values[NAME] for the names the generator knows; any other ${...} stays as written."""
    return PLACEHOLDER.sub(lambda m: values.get(m["name"], m.group(0)), text)


def body_of(text: str, bid: str, path: str = "<text>") -> str | None:
    lines = text.split("\n")
    for found, begin, end, indent in parse(text, path):
        if found == bid:
            return "\n".join(ln[len(indent) :] for ln in lines[begin + 1 : end])
    return None


def _insert_nested(
    existing: str, skeleton: str, bid: str, body: str, path: str
) -> tuple[str, str] | None:
    """Put a new indented block where the template puts it, after the template lines that sit above its marker.

    None when those lines are not in the file: the parent was removed or edited, and the markers stay a hand edit.
    """
    skel_lines = skeleton.split("\n")
    found = next(item for item in parse(skeleton, path) if item[0] == bid)
    begin, indent = found[1], found[3]
    anchor: list[str] = []
    i = begin - 1
    while i >= 0 and len(anchor) < 12:
        line = skel_lines[i]
        if BEGIN.match(line) or END.match(line):
            break
        anchor.append(line)
        i -= 1
    anchor.reverse()
    while anchor and not anchor[0].strip():
        anchor.pop(0)
    if not anchor:
        return None
    lines = existing.split("\n")
    n = len(anchor)
    at = None
    for start in range(0, len(lines) - n + 1):
        if lines[start : start + n] == anchor:
            at = start + n
    if at is None:
        return None
    chunk = [
        f"{indent}# >>> axle-generated: {bid}",
        *indent_text(body, indent),
        f"{indent}# <<< axle-generated: {bid}",
    ]
    lines[at:at] = chunk
    return "\n".join(
        lines
    ), f"{path}: block {bid} is new in this template; inserted with its markers"


def merge(
    existing: str | None,
    skeleton: str,
    blocks: dict[str, str],
    path: str,
    previously: set[str],
) -> tuple[str, list[str]]:
    """The new content of one file and notes for the report.

    existing None: the skeleton with every block filled. Otherwise the existing file with its blocks refilled.
    A block the skeleton has and the file lacks is appended when it is top-level, and inserted at the template's
    position when it is indented, unless it was adopted (its id is in previously) or it renders empty. Insertion
    needs the template lines above the marker to still be in the file; otherwise it is refused.
    """
    notes: list[str] = []
    if existing is None:
        text, filled = fill(skeleton, blocks, path)
        missing = set(blocks) - filled
        if missing:
            raise BlockError(
                f"{path}: the template has no marker for block(s) {', '.join(sorted(missing))}"
            )
        return text, notes
    text, filled = fill(existing, blocks, path)
    skel = {bid: indent for bid, _, _, indent in parse(skeleton, path)}
    for bid in [b for b in blocks if b not in filled]:
        if bid in previously:
            notes.append(
                f"{path}: block {bid} was adopted (markers removed); left as it is"
            )
            continue
        if skel.get(bid, "") != "":
            if (
                not blocks[bid].strip()
            ):  # nothing to render: an older file without the markers loses nothing
                continue
            inserted = _insert_nested(text, skeleton, bid, blocks[bid], path)
            if inserted is None:
                raise BlockError(
                    f"{path}: block {bid} is new in this template and nested, and the lines above it "
                    f"in the template are not in this file (parent missing or edited); add its markers "
                    f"by hand (see the template's {path})"
                )
            text, note = inserted
            notes.append(note)
            continue
        sep = "" if text.endswith("\n") else "\n"
        text += f"{sep}# >>> axle-generated: {bid}\n{blocks[bid].rstrip(chr(10))}\n# <<< axle-generated: {bid}\n"
        notes.append(
            f"{path}: block {bid} is new in this template; appended at the end"
        )
    return text, notes
