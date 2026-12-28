"""Declared-geometry checks (PageForge 2.0, PRD 6.1 — the spec-level subset).

These are the 6.1 rows that are decidable from the DECLARED spec and
template alone, with no PDF or raster in hand:

- collision (declared-rectangle clause only: intersection area <= 4pt^2
  unless mutually declared overlap; v1 specs declare no overlap, so any
  larger intersection fails),
- alignment (region edges vs template column edges and the 4pt grid,
  0.75pt tolerance; chrome/align-free regions exempt),
- grid-of-boxes (three or more near-equal regions sharing a row or
  column),
- dominant-entry (largest content region >= 1.5x next, or a declared
  entry region covering >= 25% of usable page area),
- contrast-tokens (template ink-on-background pairs vs the brand kit's
  forbidden pairs and WCAG 2.2 ratios),
- type-size (resolved template sizes vs the kit floors).

Everything that needs independently extracted PDF ink or a raster
(overflow, glyph collision, ink-outside-regions, contrast-raster,
chrome presence, widow-orphan, edge-label-collision, fonts-embedded,
pages, pdf-meta) is card C06 and is NOT decided here. Callers must
report those rows as unmeasured, never as pass: uninstrumented ink
fails closed (PRD section 6).

A row result is {"id", "page", "region", "status", "measured"} with
status pass|warn|fail, matching checks.json rows.
"""

from __future__ import annotations

from modules.pageforge.template import spread

TOL_PT = 0.75
ROW_GRID = 4.0
NEAR_EQUAL = 0.08
SHARED_EDGE_TOL = 4.0
COLLISION_AREA_PT2 = 4.0


def _row(check_id, page, region, status, measured):
    return {
        "id": check_id,
        "page": page,
        "region": region,
        "status": status,
        "measured": measured,
    }


def _rect(box):
    return (box["x"], box["y"], box["x"] + box["w"], box["y"] + box["h"])


def _intersection_area(a, b):
    w = min(a[2], b[2]) - max(a[0], b[0])
    h = min(a[3], b[3]) - max(a[1], b[1])
    return max(0.0, w) * max(0.0, h)


def _luminance(hex_color):
    channels = []
    raw = hex_color.lstrip("#")
    for i in (0, 2, 4):
        c = int(raw[i : i + 2], 16) / 255.0
        channels.append(c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4)
    r, g, b = channels
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def contrast_ratio(fg, bg):
    l1, l2 = sorted((_luminance(fg), _luminance(bg)), reverse=True)
    return (l1 + 0.05) / (l2 + 0.05)


def check_collision_declared(spec):
    rows = []
    regions = spec["regions"]
    worst = 0.0
    offender = None
    for i, a in enumerate(regions):
        for b in regions[i + 1 :]:
            if a["box"]["page"] != b["box"]["page"]:
                continue
            area = _intersection_area(_rect(a["box"]), _rect(b["box"]))
            if area > worst:
                worst, offender = area, (a, b)
    if worst > COLLISION_AREA_PT2:
        a, b = offender
        rows.append(
            _row(
                "collision",
                a["box"]["page"],
                f"{a['id']}+{b['id']}",
                "fail",
                f"declared intersection {worst:.1f}pt^2 > {COLLISION_AREA_PT2}pt^2",
            )
        )
    else:
        rows.append(
            _row(
                "collision",
                0,
                "*",
                "pass",
                f"max declared intersection {worst:.1f}pt^2 (glyph-level clause is C06)",
            )
        )
    return rows


def _aligned(value, grid_values):
    return any(abs(value - g) <= TOL_PT for g in grid_values)


def _on_row_grid(value):
    return abs(value - ROW_GRID * round(value / ROW_GRID)) <= TOL_PT


def check_alignment(spec):
    rows = []
    cols = spread.grid_lines_x() + [spread.MARGIN, spread.PAGE_W - spread.MARGIN]
    for region in spec["regions"]:
        box = region["box"]
        bad = []
        if not _aligned(box["x"], cols):
            bad.append(f"left {box['x']}")
        if not _aligned(box["x"] + box["w"], cols):
            bad.append(f"right {box['x'] + box['w']:.2f}")
        if not _on_row_grid(box["y"]):
            bad.append(f"top {box['y']}")
        if not _on_row_grid(box["y"] + box["h"]):
            bad.append(f"bottom {box['y'] + box['h']:.2f}")
        if bad:
            rows.append(
                _row("alignment", box["page"], region["id"], "fail", "; ".join(bad))
            )
    if not rows:
        rows.append(
            _row(
                "alignment",
                0,
                "*",
                "pass",
                f"all region edges within {TOL_PT}pt of the template grid",
            )
        )
    return rows


def _near_equal(a, b):
    def close(u, v):
        big = max(u, v)
        return big > 0 and abs(u - v) / big <= NEAR_EQUAL

    return close(a["w"], b["w"]) and close(a["h"], b["h"])


def check_grid_of_boxes(spec):
    regions = [r for r in spec["regions"]]
    for page in (1, 2):
        page_regions = [r for r in regions if r["box"]["page"] == page]
        for r in page_regions:
            group = [
                s
                for s in page_regions
                if _near_equal(r["box"], s["box"])
                and (
                    abs(r["box"]["y"] - s["box"]["y"]) <= SHARED_EDGE_TOL
                    or abs(r["box"]["x"] - s["box"]["x"]) <= SHARED_EDGE_TOL
                )
            ]
            if len(group) >= 3:
                ids = ",".join(sorted(g["id"] for g in group))
                return [
                    _row(
                        "grid-of-boxes",
                        page,
                        ids,
                        "fail",
                        f"{len(group)} near-equal regions share a row/column",
                    )
                ]
    return [
        _row(
            "grid-of-boxes",
            0,
            "*",
            "pass",
            "no 3+ near-equal regions share a row or column",
        )
    ]


def check_dominant_entry(spec):
    rows = []
    usable = (spread.PAGE_W - 2 * spread.MARGIN) * (spread.PAGE_H - 2 * spread.MARGIN)
    for page in (1, 2):
        regions = [r for r in spec["regions"] if r["box"]["page"] == page]
        if not regions:
            continue
        areas = sorted(
            ((r["box"]["w"] * r["box"]["h"], r) for r in regions),
            key=lambda t: t[0],
            reverse=True,
        )
        largest_area, largest = areas[0]
        entry = next((r for r in regions if r["kind"] == "entry"), None)
        entry_share = (entry["box"]["w"] * entry["box"]["h"] / usable) if entry else 0.0
        ratio = largest_area / areas[1][0] if len(areas) > 1 else float("inf")
        if ratio >= 1.5 or entry_share >= 0.25:
            rows.append(
                _row(
                    "dominant-entry",
                    page,
                    largest["id"],
                    "pass",
                    f"largest/next {ratio:.2f}x; entry share {entry_share:.0%}",
                )
            )
        else:
            rows.append(
                _row(
                    "dominant-entry",
                    page,
                    largest["id"],
                    "fail",
                    f"largest/next {ratio:.2f}x < 1.5 and entry share {entry_share:.0%} < 25%",
                )
            )
    return rows


def _resolved_style(region):
    size, weight, color = spread._style_for(region)
    return size, weight, color


def check_contrast_tokens(spec, background=None):
    background = background or spread.KIT["colors"]["paper"]
    forbidden = {tuple(p) for p in spread.KIT["forbidden_pairs"]}
    rows = []
    for region in spec["regions"]:
        if region["kind"] == "diagram":
            continue
        size, weight, color = _resolved_style(region)
        if (color.lower(), background.lower()) in forbidden:
            rows.append(
                _row(
                    "contrast-tokens",
                    region["box"]["page"],
                    region["id"],
                    "fail",
                    f"forbidden pair {color} on {background}",
                )
            )
            continue
        ratio = contrast_ratio(color, background)
        large = size >= 18.0 or (size >= 14.0 and weight >= 700)
        need = 3.0 if large else 4.5
        status = "pass" if ratio >= need else "fail"
        if status == "fail":
            rows.append(
                _row(
                    "contrast-tokens",
                    region["box"]["page"],
                    region["id"],
                    "fail",
                    f"{color} on {background} = {ratio:.2f}:1 < {need}:1",
                )
            )
    if not rows:
        rows.append(
            _row(
                "contrast-tokens",
                0,
                "*",
                "pass",
                "all declared pairs meet WCAG 2.2 and avoid forbidden pairs",
            )
        )
    return rows


def check_type_size(spec, diagram_label_pt=None):
    floors = spread.KIT["floors_pt"]
    rows = []
    for region in spec["regions"]:
        if region["kind"] == "diagram":
            if diagram_label_pt is None:
                rows.append(
                    _row(
                        "type-size",
                        region["box"]["page"],
                        region["id"],
                        "fail",
                        "diagram label size unmeasured (fails closed)",
                    )
                )
            elif diagram_label_pt < floors["diagram_label"]:
                rows.append(
                    _row(
                        "type-size",
                        region["box"]["page"],
                        region["id"],
                        "fail",
                        f"diagram label {diagram_label_pt:.1f}pt < floor {floors['diagram_label']}pt",
                    )
                )
            continue
        size, _weight, _color = _resolved_style(region)
        floor = floors["caption"] if size <= spread.SCALE["caption"] else floors["body"]
        if size < floor:
            rows.append(
                _row(
                    "type-size",
                    region["box"]["page"],
                    region["id"],
                    "fail",
                    f"{size}pt < floor {floor}pt",
                )
            )
    if not rows:
        rows.append(
            _row("type-size", 0, "*", "pass", "all resolved sizes meet the kit floors")
        )
    return rows


def run_declared(spec, diagram_label_pt=None):
    """All spec-level rows for a validated brochure/spread spec."""
    rows = []
    rows += check_collision_declared(spec)
    rows += check_alignment(spec)
    rows += check_grid_of_boxes(spec)
    rows += check_dominant_entry(spec)
    rows += check_contrast_tokens(spec)
    rows += check_type_size(spec, diagram_label_pt=diagram_label_pt)
    return rows


UNMEASURED_ROWS = [
    "fonts-embedded",
    "pages",
    "overflow",
    "ink-outside-regions",
    "arrow-direction",
    "contrast-raster",
    "chrome",
    "edge-label-collision",
    "widow-orphan",
    "claims",
    "pdf-meta",
]


def unmeasured_rows(note="requires the C06 PDF/raster checker"):
    """Fail-closed placeholders for every row this module cannot measure."""
    return [_row(check_id, 0, "*", "unmeasured", note) for check_id in UNMEASURED_ROWS]
