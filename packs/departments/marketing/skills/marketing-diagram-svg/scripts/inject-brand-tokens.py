#!/usr/bin/env python3
"""Inject tenant brand colors into SVG diagram masters.

Token source priority (highest first; merge applies low→high so last wins):
  1. --tokens JSON  ({"palette": {"primary": "#...", ...}} or flat map)
  2. --brand BRAND.md palette table rows
  3. --css brand-kits/<slug>.css   (--brand-primary: #hex)
  4. skill references/tokens.default.json (neutral slate/amber)

Modes:
  --mode rewrite (default)
      Replace CSS var(--brand-*, fallback) fallbacks AND known placeholder hexes
      with concrete tenant hex. Best for portable pins / resvg / PDF.
  --mode cssvars
      Ensure <defs><style> carries --brand-* set to tenant hex (keep var() usage).
  --mode detect
      Report leftover pilot hex without writing.

The active palette is references/tokens.default.json unless --tokens, --brand,
or --css is passed. Rewrite maps var(--brand-*) and leftover pilot hex onto
that palette.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

HEX_RE = re.compile(r"#([0-9A-Fa-f]{3}|[0-9A-Fa-f]{6})\b")
# var(--brand-x, #fallback) OR var(--brand-x)
VAR_RE = re.compile(r"var\(\s*(--brand-[a-z0-9-]+)\s*(?:,\s*(#[0-9A-Fa-f]{3,8}))?\s*\)")
# back-compat name
VAR_FALLBACK_RE = VAR_RE
BRAND_TABLE_RE = re.compile(
    r"\|\s*`([a-z0-9_-]+)`\s*\|\s*`?(#[0-9A-Fa-f]{3,8})`?\s*\|",
    re.I,
)
CSS_VAR_RE = re.compile(
    r"--(?:color-)?brand-([a-z0-9-]+)\s*:\s*(#[0-9A-Fa-f]{3,8})",
    re.I,
)

# Neutral fleet defaults — NOT Brightwire
DEFAULTS = {
    "primary": "#1e293b",
    "primary_dark": "#0f172a",
    "primary-dark": "#0f172a",
    "accent": "#d97706",
    "accent_dark": "#b45309",
    "accent-dark": "#b45309",
    "soft": "#e2e8f0",
    "cream": "#f8fafc",
    "muted": "#64748b",
    "white": "#ffffff",
    "forest": "#334155",
    "on_primary": "#f8fafc",
    "on-primary": "#f8fafc",
    "on_primary_muted": "#cbd5e1",
    "on-primary-muted": "#cbd5e1",
    "surface": "#f8fafc",
    "text": "#1e293b",
    "border": "#e2e8f0",
}

TOKEN_TO_CSS = {
    "primary": "--brand-primary",
    "primary_dark": "--brand-primary-dark",
    "primary-dark": "--brand-primary-dark",
    "accent": "--brand-accent",
    "accent_dark": "--brand-accent-dark",
    "accent-dark": "--brand-accent-dark",
    "soft": "--brand-soft",
    "cream": "--brand-cream",
    "muted": "--brand-muted",
    "white": "--brand-white",
    "forest": "--brand-forest",
    "on_primary": "--brand-on-primary",
    "on-primary": "--brand-on-primary",
    "on_primary_muted": "--brand-on-primary-muted",
    "on-primary-muted": "--brand-on-primary-muted",
    "surface": "--brand-cream",
    "text": "--brand-primary",
    "border": "--brand-soft",
    "ink": "--brand-primary",
}

# Brightwire dogfood hex — never ship as fleet default
BW_FORBIDDEN = {
    "#331956",
    "#21103a",
    "#24103f",
    "#fdc65c",
    "#d99a2b",
    "#ede8f3",
    "#fef7fe",
    "#f7f5fa",
    "#6b6478",
    "#d6cce4",
}


def norm_hex(h: str) -> str:
    h = h.strip()
    if not h.startswith("#"):
        h = "#" + h
    if len(h) == 4:  # #abc
        h = "#" + "".join(c * 2 for c in h[1:])
    return h.lower()


def load_tokens_json(path: Path) -> dict[str, str]:
    data = json.loads(path.read_text(encoding="utf-8"))
    pal = data.get("palette") or data
    out: dict[str, str] = {}
    for k, v in pal.items():
        if isinstance(v, str) and v.startswith("#"):
            out[k.replace("-", "_")] = norm_hex(v)
            out[k] = norm_hex(v)
    return out


def load_brand_md(path: Path) -> dict[str, str]:
    text = path.read_text(encoding="utf-8", errors="replace")
    out: dict[str, str] = {}
    for m in BRAND_TABLE_RE.finditer(text):
        key, hx = m.group(1), m.group(2)
        out[key.replace("-", "_")] = norm_hex(hx)
        out[key] = norm_hex(hx)
    return out


def load_brand_css(path: Path) -> dict[str, str]:
    text = path.read_text(encoding="utf-8", errors="replace")
    out: dict[str, str] = {}
    for m in CSS_VAR_RE.finditer(text):
        key = m.group(1).replace("-", "_")
        out[key] = norm_hex(m.group(2))
        out[m.group(1)] = norm_hex(m.group(2))
    return out


def merge_tokens(*maps: dict[str, str]) -> dict[str, str]:
    out = dict(DEFAULTS)
    for m in maps:
        for k, v in m.items():
            if v:
                out[k] = norm_hex(v)
    # keep hyphen/underscore aliases aligned
    pairs = [
        ("primary_dark", "primary-dark"),
        ("accent_dark", "accent-dark"),
        ("on_primary", "on-primary"),
        ("on_primary_muted", "on-primary-muted"),
    ]
    for a, b in pairs:
        if a in out:
            out[b] = out[a]
        elif b in out:
            out[a] = out[b]
    return out


def css_var_block(tokens: dict[str, str]) -> str:
    lines = ["      :root, svg {"]
    emitted = set()
    for key, css in TOKEN_TO_CSS.items():
        if css in emitted:
            continue
        val = tokens.get(key) or tokens.get(key.replace("-", "_"))
        if not val:
            continue
        lines.append(f"        {css}: {val};")
        emitted.add(css)
    lines.append("      }")
    return "\n".join(lines)


def apply_cssvars_mode(svg: str, tokens: dict[str, str]) -> str:
    block = css_var_block(tokens)
    style_inner = re.compile(
        r"(<style\b[^>]*>\s*(?:<!\[CDATA\[)?\s*)(.*?)((?:\]\]>)?\s*</style>)",
        re.I | re.S,
    )

    def repl(m: re.Match) -> str:
        body = m.group(2)
        # replace existing :root, svg { ... } if present
        body2, n = re.subn(
            r":root\s*,\s*svg\s*\{[^}]*\}",
            block.strip(),
            body,
            count=1,
            flags=re.S,
        )
        if n:
            return m.group(1) + body2 + m.group(3)
        return m.group(1) + "\n" + block + "\n" + body + m.group(3)

    if style_inner.search(svg):
        return style_inner.sub(repl, svg)
    # inject defs/style after opening svg tag
    inject = (
        '\n  <defs>\n    <style type="text/css"><![CDATA[\n'
        + block
        + "\n    ]]></style>\n  </defs>"
    )
    return re.sub(r"(<svg\b[^>]*>)", r"\1" + inject, svg, count=1, flags=re.I)


def apply_rewrite_mode(svg: str, tokens: dict[str, str]) -> str:
    # Map css var name → hex. Prefer canonical keys over aliases (text→primary).
    CANON = [
        "primary",
        "primary_dark",
        "primary-dark",
        "accent",
        "accent_dark",
        "accent-dark",
        "soft",
        "cream",
        "muted",
        "white",
        "forest",
        "on_primary",
        "on-primary",
        "on_primary_muted",
        "on-primary-muted",
    ]
    ALIAS = ["surface", "text", "border", "ink"]
    css_to_hex: dict[str, str] = {}
    for key in CANON + ALIAS:
        css = TOKEN_TO_CSS.get(key)
        if not css:
            continue
        val = tokens.get(key) or tokens.get(key.replace("-", "_"))
        if not val:
            continue
        # do not let aliases overwrite a canonical assignment
        if key in ALIAS and css in css_to_hex:
            continue
        css_to_hex[css] = val

    def var_sub(m: re.Match) -> str:
        name = m.group(1)
        fallback = m.group(2)  # may be None
        if name in css_to_hex:
            return css_to_hex[name]
        if fallback:
            return fallback
        # unknown token, no fallback — leave var() so cssvars path can still work
        return m.group(0)

    out = VAR_RE.sub(var_sub, svg)

    # Also rewrite style block assignments
    def style_assign(m: re.Match) -> str:
        name = m.group(1)
        return f"{name}: {css_to_hex.get(name, m.group(2))}"

    out = re.sub(
        r"(--brand-[a-z0-9-]+)\s*:\s*(#[0-9A-Fa-f]{3,8})",
        style_assign,
        out,
        flags=re.I,
    )
    # Scrub residual pilot hex onto the active palette (neutral tokens by default).
    bw_set = {norm_hex(x) for x in BW_FORBIDDEN}
    primary = tokens.get("primary") or DEFAULTS["primary"]

    def pilot_hex_sub(m: re.Match) -> str:
        hx = norm_hex(m.group(0))
        if hx in bw_set:
            return primary
        return m.group(0)

    out = HEX_RE.sub(pilot_hex_sub, out)
    return out


def detect_bw(svg: str) -> list[str]:
    found = []
    for m in HEX_RE.finditer(svg):
        hx = norm_hex(m.group(0))
        if hx in {norm_hex(x) for x in BW_FORBIDDEN}:
            found.append(hx)
    return sorted(set(found))


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--in", dest="inp", required=True, help="Input SVG/HTML")
    ap.add_argument("--out", dest="out", help="Output path (default stdout)")
    ap.add_argument("--brand", help="BRAND.md path")
    ap.add_argument("--tokens", help="tokens JSON path")
    ap.add_argument("--css", help="brand-kits CSS path")
    ap.add_argument(
        "--mode",
        choices=("rewrite", "cssvars", "detect"),
        default="rewrite",
        help="rewrite | cssvars | detect",
    )
    ap.add_argument(
        "--fail-on-bw",
        action="store_true",
        help="Exit 1 if leftover pilot hex remain after transform",
    )
    ap.add_argument(
        "--defaults",
        help="Override defaults JSON (palette)",
    )
    args = ap.parse_args()

    src = Path(args.inp)
    text = src.read_text(encoding="utf-8", errors="replace")

    maps: list[dict[str, str]] = []
    if args.defaults:
        maps.append(load_tokens_json(Path(args.defaults)))
    # bundled default next to skill if available
    here = Path(__file__).resolve()
    # Prefer skill-local references/ (works when only skill dir is installed on spoke)
    candidates = [
        here.parent.parent
        / "references"
        / "tokens.default.json",  # skill/scripts → skill/references
        here.parent / "tokens.default.json",  # scripts/ next to tokens
        here.parents[2]
        / "skills/shared/marketing-diagram-svg/references/tokens.default.json",  # seed/scripts/diagrams
        here.parents[1] / "references/tokens.default.json",
    ]
    bundled = next((c for c in candidates if c.exists()), candidates[0])
    if bundled.exists() and not args.defaults:
        maps.append(load_tokens_json(bundled))
    if args.css:
        maps.append(load_brand_css(Path(args.css)))
    if args.brand:
        maps.append(load_brand_md(Path(args.brand)))
    if args.tokens:
        maps.append(load_tokens_json(Path(args.tokens)))

    tokens = merge_tokens(*maps)

    if args.mode == "detect":
        found = detect_bw(text)
        if found:
            print(f"DETECT {src}: pilot-hex {found}")
            return 1
        print(f"OK {src}: no pilot hex")
        return 0

    if args.mode == "cssvars":
        out = apply_cssvars_mode(text, tokens)
    else:
        out = apply_rewrite_mode(text, tokens)

    if args.fail_on_bw:
        found = detect_bw(out)
        if found:
            print(
                f"FAIL residual BW hex after {args.mode}: {found}",
                file=sys.stderr,
            )
            return 1

    if args.out:
        Path(args.out).write_text(out, encoding="utf-8")
        print(f"WROTE {args.out}")
    else:
        sys.stdout.write(out)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
