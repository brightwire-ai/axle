"""brochure/spread template, v0.1 (PageForge 2.0 phase 1a, card C04).

Real template geometry for the two-page A4 brochure spread. Replaces
the C03 stub ONLY for template id "brochure/spread"; the stub stays
the fallback for nothing — specs must name this template.

Units: every box in a brochure/spread spec is in POINTS (pt), because
the PRD 6.1 `alignment` row measures region edges against column edges
and a 4pt grid with 0.75pt tolerance. Template grid:

- Page: A4 portrait, 595.28 x 841.89 pt.
- Margins: 40 pt all sides (40 is a 4pt multiple).
- Columns: 6, gutter 12 pt, column width (595.28-80-60)/6 = 75.88 pt.
  Column LEFT edges: 40 + k*87.88; RIGHT edges: left + 75.88.
  Column edges are template grid lines wherever they fall (PRD 6.1).
- Vertical: region y edges sit on the 4pt grid (multiples of 4).

Brand kit (wireframe subset of brand-kit v2, tokens copied from the
Brightwire tenant brand/brand.json; kit v2 file is later work):

- Faces: Manrope Regular / SemiBold / Bold only. NO italic — decided
  2026-11-10 (C01 card): emphasis is SemiBold. Fonts are the OFL
  statics pinned in modules/pageforge/spike/fonts/.
- Forbidden pair: accent gold #fdc65c as text on any light field
  (PRD 6.1 contrast-tokens). Gold is usable as a rule/band against
  dark, never as body/display text on light.
- Type floors (PRD 6.1 type-size): body 9pt, caption 7.5pt,
  diagram label 8pt.

Chrome: page 1 is the cover and is exempt (no running head, no
folio). Page 2 carries the running head (displayName, top left) and
folio (page number, bottom right), one treatment.

Output contract: the emitted Typst mirrors every region as #metadata
<region-ID> exactly like the C03 stub, so `typst query` keeps working,
and additionally emits a <template-grid> metadata block naming the
column edges and the 4pt grid so the checker reads the grid from the
artifact, not from a second source.
"""

from __future__ import annotations

import json

from modules.pageforge.spec.collateral_spec import validate

TEMPLATE_ID = "brochure/spread"
TEMPLATE_VERSION = "0.1.0"

PAGE_W = 595.28
PAGE_H = 841.89
MARGIN = 40.0
N_COLS = 6
GUTTER = 12.0
COL_W = round((PAGE_W - 2 * MARGIN - (N_COLS - 1) * GUTTER) / N_COLS, 2)  # 75.88

KIT = {
    "name": "brightwire",
    "source": "your-org/content-repo:brand/brand.json (wireframe subset)",
    "colors": {
        "primary": "#331956",
        "primaryDark": "#21103a",
        "primaryLight": "#ede8f3",
        "secondary": "#4a306d",
        "accent": "#fdc65c",
        "muted": "#6b6478",
        "border": "#e4e0ec",
        "bgLight": "#fef7fe",
        "light": "#f8f2f8",
        "paper": "#ffffff",
        "ink": "#21103a",
    },
    # text color on background color pairs that are forbidden outright,
    # independent of the WCAG ratio math (PRD 6.1 contrast-tokens).
    "forbidden_pairs": [
        ["#fdc65c", "#ffffff"],
        ["#fdc65c", "#fef7fe"],
        ["#fdc65c", "#f8f2f8"],
        ["#fdc65c", "#ede8f3"],
    ],
    "floors_pt": {"body": 9.0, "caption": 7.5, "diagram_label": 8.0},
}

# Type scale (pt). Role sizes used by region kinds; floors above.
SCALE = {
    "display": 52.0,
    "anchor": 96.0,  # oversized numeric/editorial anchor (proof-led)
    "h1": 26.0,
    "h2": 16.0,
    "body": 10.5,
    "caption": 8.5,
    "ask": 14.0,
}

# Region kind -> (size key, weight, default ink). Weight: 400/600/700.
_KIND_STYLE = {
    "entry": ("display", 700, "primary"),
    "support": ("body", 400, "ink"),
    "proof": ("h2", 600, "primary"),
    "diagram": ("caption", 400, "muted"),
    "ask": ("ask", 600, "primaryDark"),
    "figure": ("caption", 400, "muted"),
    "cta": ("ask", 600, "primaryDark"),
    "table": ("body", 400, "ink"),
    "stat": ("h1", 700, "primary"),
    "quote": ("h2", 600, "secondary"),
}


def col_left(k: int) -> float:
    """Left edge of column k (0-based)."""
    return round(MARGIN + k * (COL_W + GUTTER), 2)


def col_right(k: int) -> float:
    """Right edge of column k (0-based)."""
    return round(col_left(k) + COL_W, 2)


def span(k0: int, k1: int) -> tuple[float, float]:
    """(x, w) covering columns k0..k1 inclusive."""
    x = col_left(k0)
    return x, round(col_right(k1) - x, 2)


def grid_lines_x() -> list[float]:
    out = []
    for k in range(N_COLS):
        out.append(col_left(k))
        out.append(col_right(k))
    return out


def _hex_to_typst(c: str) -> str:
    return f'rgb("{c}")'


def _style_for(region: dict) -> tuple[float, int, str]:
    kind = region["kind"]
    size_key, weight, color_key = _KIND_STYLE[kind]
    size = SCALE[size_key]
    # Per-region override: a region may declare role "anchor" via its id
    # prefix (anchor-*) to get the oversized editorial treatment.
    if region["id"].startswith("anchor-"):
        size, weight = SCALE["anchor"], 700
    if region["id"].startswith("headline-"):
        size, weight = SCALE["h1"], 700
    if region["id"].startswith("deck-"):
        size, weight = SCALE["h2"], 400
    if region["id"].startswith("kicker-"):
        size, weight = SCALE["caption"], 600
    return size, weight, KIT["colors"][color_key]


def _escape(text: str) -> str:
    return "".join("\\" + c if c in "\\#$*_`<>@[]" else c for c in text)


def _typst_string(text: str) -> str:
    """Typst string literal. Only \\ and \" need escaping in strings."""
    out = ['"']
    for ch in text:
        if ch == "\\":
            out.append("\\\\")
        elif ch == '"':
            out.append('\\"')
        elif ch == "\n":
            out.append("\\n")
        elif ch == "\r":
            out.append("\\r")
        elif ch == "\t":
            out.append("\\t")
        elif ord(ch) < 32:
            out.append(f"\\u{{{ord(ch):x}}}")
        else:
            out.append(ch)
    out.append('"')
    return "".join(out)


def _region_typst(region: dict, assets: dict) -> list[str]:
    box = region["box"]
    copy = region.get("text", "")
    meta = (
        f'#metadata((region: "{region["id"]}", kind: "{region["kind"]}", '
        f"box: (x: {box['x']}, y: {box['y']}, w: {box['w']}, h: {box['h']}, "
        f"page: {box['page']}), "
        f"placeholder: {str(bool(region.get('placeholder', False))).lower()}, "
        f"text: {_typst_string(copy)})) "
        f"<region-{region['id']}>"
    )
    lines = [meta]
    if region["kind"] == "diagram":
        svg = assets.get(region["id"])
        if not svg:
            raise ValueError(
                f"diagram region {region['id']} has no baked SVG asset; "
                "a diagram with no baked artifact fails closed"
            )
        lines.append(
            f"#place(dx: {box['x']}pt, dy: {box['y']}pt, "
            f"block(width: {box['w']}pt, height: {box['h']}pt, clip: false, "
            f'image("{svg}", width: {box["w"]}pt, height: {box["h"]}pt, fit: "contain")))'
        )
        return lines
    size, weight, color = _style_for(region)
    body = _typst_string(copy)
    if size >= SCALE["display"]:
        leading = "0.42em"
    elif size >= SCALE["h1"]:
        leading = "0.5em"
    else:
        leading = "0.65em"
    content = (
        f"par(leading: {leading}, text(size: {size}pt, weight: {weight}, "
        f"fill: {_hex_to_typst(color)})[#{body}])"
    )
    # First-line ascender allowance: Typst's default top-edge is the cap
    # height, so ascenders (h, d, l — ~0.03em in Manrope, plus antialias)
    # paint ABOVE the block top. The C06 checker measures glyph ink
    # against the declared box (PRD 6.1 ink-outside-regions, 1 raster px
    # tolerance), so the template insets the first line by 0.08em of the
    # region size to keep its own ink inside its own declared box. The
    # measured-size metadata below measures the same inset block, so the
    # overflow row sees the inset too.
    inset = round(size * 0.08, 2)
    block_args = f"inset: (top: {inset}pt), clip: false"
    lines.append(
        f"#place(dx: {box['x']}pt, dy: {box['y']}pt, "
        f"block(width: {box['w']}pt, height: {box['h']}pt, {block_args}, {content}))"
    )
    # PRD 6.1 `overflow`: the template reports its own measured content
    # size (typst `measure` at the declared box width, free height) so the
    # checker can compare it to the box. This is the template's report —
    # containment/collision proofs stay with independently extracted ink.
    lines.append(
        f'#context [#metadata((measured_region: "{region["id"]}", '
        f"page: {box['page']}, "
        f"measured: measure(block(width: {box['w']}pt, inset: (top: {inset}pt), {content})))) "
        f"<region-{region['id']}-measured>]"
    )
    return lines


def generate(
    spec: dict, assets: dict | None = None, display_name: str = "Brightwire"
) -> str:
    """Typst source for a validated brochure/spread spec.

    assets maps diagram region id -> baked SVG path (relative to the
    .typ file). Raises on a diagram region without an asset.
    """
    validate(spec)
    if spec["template"] != TEMPLATE_ID:
        raise ValueError(f"template must be {TEMPLATE_ID}, got {spec['template']}")
    assets = assets or {}
    grid_meta = {
        "template": TEMPLATE_ID,
        "template_version": spec["template_version"],
        "unit": "pt",
        "page": {"w": PAGE_W, "h": PAGE_H},
        "margin": MARGIN,
        "columns_x": grid_lines_x(),
        "row_grid_pt": 4,
        "chrome": {"running_head_pages": [2], "folio_pages": [2], "exempt_pages": [1]},
    }
    head = [
        "// GENERATED by modules/pageforge/template/spread.py — do not hand-edit.",
        f"// {TEMPLATE_ID}@{spec['template_version']} wireframe render",
        f"#set page(width: {PAGE_W}pt, height: {PAGE_H}pt, margin: 0pt)",
        f'#set document(title: "{TEMPLATE_ID} wireframe — {_escape(display_name)}")',
        '#set text(font: "Manrope", size: 10.5pt, lang: "en", fill: '
        + _hex_to_typst(KIT["colors"]["ink"])
        + ")",
        f"#metadata(json(bytes({json.dumps(json.dumps(grid_meta))}))) <template-grid>",
    ]
    pages: dict[int, list[str]] = {1: [], 2: []}
    for region in spec["regions"]:
        pages[region["box"]["page"]].extend(_region_typst(region, assets))
    # Chrome on page 2 only: running head top-left on the margin line,
    # folio bottom-right. One treatment: caption size, muted ink.
    muted = _hex_to_typst(KIT["colors"]["muted"])
    chrome = [
        f"#place(dx: {MARGIN}pt, dy: {MARGIN - 20}pt, "
        f"text(size: {SCALE['caption']}pt, weight: 600, fill: {muted})"
        f"[{_escape(display_name)}])",
        f'#metadata((region: "chrome-head", kind: "figure", '
        f"box: (x: {MARGIN}, y: {MARGIN - 20}, w: 120, h: 12, page: 2), "
        f"placeholder: false, chrome: true, align_free: true)) <region-chrome-head>",
        f"#place(dx: {PAGE_W - MARGIN - 20}pt, dy: {PAGE_H - MARGIN + 8}pt, "
        f"text(size: {SCALE['caption']}pt, fill: {muted})[2])",
        f'#metadata((region: "chrome-folio", kind: "figure", '
        f"box: (x: {PAGE_W - MARGIN - 20}, y: {PAGE_H - MARGIN + 8}, w: 20, h: 12, page: 2), "
        f"placeholder: false, chrome: true, align_free: true)) <region-chrome-folio>",
    ]
    out = head + pages[1] + ["#pagebreak()"] + pages[2] + chrome + [""]
    return "\n".join(out)
