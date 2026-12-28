#!/usr/bin/env python3
"""Fail if HTML shell still lays out diagram nodes as absolute CSS hub/spoke divs.

SVG-first hybrid doctrine: multipage brochures stay HTML; *figures* are SVG.
Shells may have chrome (title/footer) but must embed an <svg> scene and must not
recreate the node graph as positioned .hub/.spoke divs.
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

# Exact class/id tokens only — do NOT match hub-chrome / spoke-count / etc.
CLASS_ATTR = re.compile(r'class\s*=\s*["\']([^"\']*)["\']', re.I)
ID_ATTR = re.compile(r'\bid\s*=\s*["\']([^"\']*)["\']', re.I)
FORBIDDEN_TOKENS = frozenset(
    {
        "hub",
        "spoke",
        "node-hub",
        "diagram-node",
    }
)
# node-spoke, node-spoke-1, node-spoke-a …
NODE_SPOKE_TOKEN = re.compile(r"^node-spoke(?:-.*)?$", re.I)
# CSS selectors that position diagram nodes (exact .hub / #hub, not .hub-chrome)
ABS_NODE = re.compile(
    r"(?:\.|#)(hub|spoke|node-hub|diagram-node|node-spoke(?:-[\w-]+)?)(?![\w-])[^{]*\{[^}]*position\s*:\s*absolute",
    re.I | re.S,
)


def _token_hit(tok: str) -> bool:
    low = tok.lower()
    return low in FORBIDDEN_TOKENS or bool(NODE_SPOKE_TOKEN.match(low))


def forbidden_class_tokens(html: str) -> list[str]:
    found: list[str] = []
    for m in CLASS_ATTR.finditer(html):
        for tok in re.split(r"\s+", m.group(1).strip()):
            if tok and _token_hit(tok):
                found.append(tok)
    return found


def forbidden_id_tokens(html: str) -> list[str]:
    found: list[str] = []
    for m in ID_ATTR.finditer(html):
        tok = m.group(1).strip()
        if tok and _token_hit(tok):
            found.append(tok)
    return found


def main(argv: list[str]) -> int:
    if len(argv) < 2:
        print(
            "usage: check-shell-no-div-graph.py <shell.html> [more.html...]",
            file=sys.stderr,
        )
        return 2
    rc = 0
    for arg in argv[1:]:
        path = Path(arg)
        text = path.read_text(encoding="utf-8", errors="replace")
        hits = forbidden_class_tokens(text)
        id_hits = forbidden_id_tokens(text)
        abs_hits = ABS_NODE.findall(text)
        if hits or id_hits or abs_hits:
            print(
                f"FAIL {path}: div-graph signals class={hits} id={id_hits} css={abs_hits}"
            )
            rc = 1
            continue
        if "<svg" not in text.lower():
            print(f"FAIL {path}: no <svg> scene embedded")
            rc = 1
            continue
        print(f"OK {path}: no hub/spoke div graph; svg present")
    return rc


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
