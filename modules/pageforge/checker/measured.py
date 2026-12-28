"""Measured PDF/raster rows for PRD 6.1 (C06).

Everything here is a real measurement of the compiled artifact:
poppler word boxes (pdftext.py), the template's own measured-size
metadata (meta.py, overflow only), the 144-ppi raster pair full/plate
(raster.py), the baked diagram SVG, and the C05 edges sidecar.

Honesty rules implemented here:
- no row claims pass without a measurement; a missing input is a fail
  with the reason (fail closed), never a silent drop;
- poppler word boxes are font-metric boxes, so every bounding-box
  suspicion is confirmed against the glyph ink mask (full render minus
  plate) before it fails — and conversely, containment is proven on the
  ink, not the metric box;
- the glyph ink mask covers PDF text-layer ink only. Text inside an
  embedded SVG paints identically in both renders, i.e. it is art ink
  inside its declared diagram region (PRD section 6: never recover text
  from SVG and pretend it is measured PDF text); its contrast is
  measured from the SVG's own paint attributes instead.

Tolerances: raster work uses the PRD's 1 raster px (= 0.5pt at 144ppi).
Glyph-ink collision intersections count from GLYPH_COLLISION_AREA_PT2.
"""

from __future__ import annotations

import json
import pathlib
import re
import subprocess
import xml.etree.ElementTree as ET

from modules.pageforge.checker import pdftext, raster
from modules.pageforge.diagram import arrow_check, label_check
from modules.pageforge.template import spread

TOL_PT = 1 / raster.PX_PER_PT  # 0.5pt = 1 raster px
GLYPH_COLLISION_AREA_PT2 = 1.0
STROKE_INK_MIN_PX = 4  # plate-ink pixels under a glyph before it is a stroke collision
PAPER = (255, 255, 255)
OVERFLOW_EPS_PT = 0.05
_FONT_SIZE = re.compile(r"font-size:\s*(\d+(?:\.\d+)?)px")
_VIEWBOX = re.compile(r'viewBox="[\d.\-]+ [\d.\-]+ ([\d.]+) ([\d.]+)"')
_IMAGE_SRC = re.compile(r'image\("([^"]+\.svg)"')


def _row(check_id, page, region, status, measured):
    return {
        "id": check_id,
        "page": page,
        "region": region,
        "status": status,
        "measured": measured,
    }


def _run(cmd):
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(f"{cmd[0]} failed: {proc.stderr.strip()[:300]}")
    return proc.stdout


def _lum(rgb):
    channels = []
    for c in rgb:
        c = c / 255.0
        channels.append(c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4)
    r, g, b = channels
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def rgb_contrast(a, b):
    l1, l2 = sorted((_lum(a), _lum(b)), reverse=True)
    return (l1 + 0.05) / (l2 + 0.05)


def _median(values):
    values = sorted(values)
    return values[len(values) // 2]


def _median_rgb(pixels):
    return (
        _median([p[0] for p in pixels]),
        _median([p[1] for p in pixels]),
        _median([p[2] for p in pixels]),
    )


def _rect(box):
    return (box["x"], box["y"], box["x"] + box["w"], box["y"] + box["h"])


def _overlap(a, b):
    w = min(a[2], b[2]) - max(a[0], b[0])
    h = min(a[3], b[3]) - max(a[1], b[1])
    return max(0.0, w) * max(0.0, h)


def _contains(outer, inner, tol):
    return (
        inner[0] >= outer[0] - tol
        and inner[1] >= outer[1] - tol
        and inner[2] <= outer[2] + tol
        and inner[3] <= outer[3] + tol
    )


# ---------------------------------------------------------------- pdf tools


def pdffonts(pdf_path):
    lines = _run(["pdffonts", str(pdf_path)]).splitlines()[2:]
    fonts = []
    for line in lines:
        if not line.strip():
            continue
        parts = line.split()
        fonts.append(
            {
                "name": parts[0],
                "emb": parts[-5] if len(parts) >= 6 else "?",
                "raw": line.strip(),
            }
        )
    return fonts


def pdfinfo(pdf_path):
    info = {}
    for line in _run(["pdfinfo", str(pdf_path)]).splitlines():
        if ":" in line:
            k, v = line.split(":", 1)
            info[k.strip()] = v.strip()
    return info


def check_fonts_embedded(pdf_path, family="Manrope"):
    fonts = pdffonts(pdf_path)
    bad = [f for f in fonts if f["emb"] != "yes" or family not in f["name"]]
    if not fonts:
        return [_row("fonts-embedded", 0, "*", "fail", "pdffonts reports no fonts")]
    if bad:
        return [
            _row(
                "fonts-embedded",
                0,
                "*",
                "fail",
                "non-embedded or off-kit fonts: "
                + "; ".join(f["raw"] for f in bad)[:300],
            )
        ]
    return [
        _row(
            "fonts-embedded",
            0,
            "*",
            "pass",
            f"pdffonts: {len(fonts)} fonts, all embedded, all {family}: "
            + ", ".join(sorted({f["name"] for f in fonts})),
        )
    ]


def check_pages(pdf_path, expected):
    pages = int(pdfinfo(pdf_path).get("Pages", "0"))
    status = "pass" if pages == expected else "fail"
    return [
        _row("pages", 0, "*", status, f"pdfinfo Pages={pages}, expected {expected}")
    ]


def check_pdf_meta(pdf_path):
    info = pdfinfo(pdf_path)
    title = info.get("Title", "")
    # poppler's pdfinfo does not print the catalog /Lang entry; Typst
    # writes the catalog dictionary uncompressed, so read it directly.
    m = re.search(rb"/Lang\s*\(([^)]*)\)", pathlib.Path(pdf_path).read_bytes())
    lang = m.group(1).decode("latin-1") if m else ""
    problems = []
    if not title:
        problems.append("no Title")
    if not lang:
        problems.append("no catalog /Lang")
    if problems:
        return [_row("pdf-meta", 0, "*", "fail", "; ".join(problems))]
    return [
        _row(
            "pdf-meta",
            0,
            "*",
            "pass",
            f"Title={title!r}, /Lang=({lang}) (PDF/UA and press variants deferred per PRD 6.1)",
        )
    ]


# ------------------------------------------------------------------ overflow


def check_overflow(meta_data, typ_source):
    """Template-reported measured content size vs the declared box.

    The size comes from the template's own `measure` metadata at the
    declared width with free height, so the real signal is HEIGHT
    (wrapped text cannot exceed the measuring width; a single
    unbreakable glyph run that still escapes shows up as ink outside
    its region in the independent rows). `clip: true` on a text region
    is forbidden, so overflow cannot be painted away; the generated
    template only ever emits clip: false, enforced here on the source.
    """
    rows = []
    if re.search(r"clip:\s*true", typ_source):
        rows.append(
            _row("overflow", 0, "*", "fail", "clip: true found in template source")
        )
    regions = [r for r in meta_data["regions"] if not r.get("chrome")]
    if not regions:
        rows.append(
            _row(
                "overflow",
                0,
                "*",
                "fail",
                "no region metadata in artifact (fails closed)",
            )
        )
        return rows
    for region in regions:
        box = region["box"]
        rid = region["region"]
        if region.get("kind") == "diagram":
            if 'fit: "contain"' in typ_source:
                rows.append(
                    _row(
                        "overflow",
                        box["page"],
                        rid,
                        "pass",
                        f"diagram image fixed to box {box['w']}x{box['h']}pt with fit: contain",
                    )
                )
            else:
                rows.append(
                    _row(
                        "overflow",
                        box["page"],
                        rid,
                        "fail",
                        "diagram image is not contain-fit",
                    )
                )
            continue
        m = meta_data["measured"].get(rid)
        if m is None:
            rows.append(
                _row(
                    "overflow",
                    box["page"],
                    rid,
                    "fail",
                    "no measured-size metadata for this region (fails closed)",
                )
            )
        elif (
            m["w"] <= box["w"] + OVERFLOW_EPS_PT
            and m["h"] <= box["h"] + OVERFLOW_EPS_PT
        ):
            rows.append(
                _row(
                    "overflow",
                    box["page"],
                    rid,
                    "pass",
                    f"measured {m['w']:.2f}x{m['h']:.2f}pt <= box {box['w']}x{box['h']}pt",
                )
            )
        else:
            rows.append(
                _row(
                    "overflow",
                    box["page"],
                    rid,
                    "fail",
                    f"measured {m['w']:.2f}x{m['h']:.2f}pt exceeds box {box['w']}x{box['h']}pt",
                )
            )
    return rows


# ---------------------------------------------------- word/ink assignment


def assign_words(meta_regions, pages):
    """Assign every PDF word to the declared region with maximal box
    overlap on its page (None if it overlaps no region).

    Returns [{"text", "box", "page", "block", "line", "region" (dict|None),
              "ink" (pt rect | None — filled by analyze_ink)}].
    """
    assigned = []
    by_page = {}
    for region in meta_regions:
        by_page.setdefault(region["box"]["page"], []).append(region)
    for page in pages:
        for word in pdftext.iter_words(page):
            wrect = (
                word["box"]["x0"],
                word["box"]["y0"],
                word["box"]["x1"],
                word["box"]["y1"],
            )
            best, best_ov = None, 0.0
            for region in by_page.get(page["number"], []):
                ov = _overlap(wrect, _rect(region["box"]))
                if ov > best_ov:
                    best, best_ov = region, ov
            assigned.append(
                {
                    "text": word["text"],
                    "box": wrect,
                    "page": page["number"],
                    "block": word["block"],
                    "line": word["line"],
                    "region": best,
                    "ink": None,
                }
            )
    return assigned


def analyze_ink(words, rasters):
    """Fill word["ink"] with the glyph-ink bbox (pt) from the raster pair."""
    for word in words:
        page_raster = rasters.get(word["page"])
        if page_raster is None:
            continue
        word["ink"] = page_raster.glyph_ink_box_pt(word["box"], pad_px=1)
    return words


def check_ink_outside(words, meta_regions, rasters):
    """PRD 6.1 ink-outside-regions, both clauses.

    (a) text layer: every word's glyph INK box must sit inside its
        assigned region (+0.5pt = 1px); a word assigned to no region
        fails closed (uninstrumented text), whether or not its ink is
        isolable;
    (b) raster: every non-background pixel of the full render must lie
        inside the union of declared region boxes (1px tolerance).
    Diagram-region words carry no PDF-text ink (SVG ink paints in the
    plate too); their containment is clause (b)'s job.
    """
    rows = []
    for word in words:
        region = word["region"]
        where = f"p{word['page']} {word['text']!r} at ({word['box'][0]:.0f},{word['box'][1]:.0f})pt"
        if region is None:
            rows.append(
                _row(
                    "ink-outside-regions",
                    word["page"],
                    "*",
                    "fail",
                    f"text outside every declared region (fails closed): {where}",
                )
            )
            continue
        if region.get("kind") == "diagram":
            continue  # SVG/art ink, covered by the raster clause below
        if word["ink"] is None:
            rows.append(
                _row(
                    "ink-outside-regions",
                    word["page"],
                    region["region"],
                    "fail",
                    f"no isolable glyph ink for {where} (invisible text fails closed)",
                )
            )
            continue
        if not _contains(_rect(region["box"]), word["ink"], TOL_PT):
            ink = ", ".join(f"{v:.1f}" for v in word["ink"])
            rows.append(
                _row(
                    "ink-outside-regions",
                    word["page"],
                    region["region"],
                    "fail",
                    f"glyph ink [{ink}]pt escapes region box (tol {TOL_PT}pt): {where}",
                )
            )
    by_page = {}
    for region in meta_regions:
        by_page.setdefault(region["box"]["page"], []).append(_rect(region["box"]))
    total_outside = 0
    for page_number, page_raster in sorted(rasters.items()):
        allowed = by_page.get(page_number, [])
        count, samples = page_raster.non_background_outside(
            allowed, background=PAPER, tol_px=1
        )
        total_outside += count
        if count:
            rows.append(
                _row(
                    "ink-outside-regions",
                    page_number,
                    "*",
                    "fail",
                    f"{count} non-background px outside declared regions "
                    f"(1px tol); first at pt {samples}",
                )
            )
    if not rows:
        rows.append(
            _row(
                "ink-outside-regions",
                0,
                "*",
                "pass",
                f"{len(words)} words ink-contained in their regions; "
                f"0 raster px outside the region union (1px tol) on {len(rasters)} pages",
            )
        )
    return rows


def check_collision_ink(words, rasters):
    """PRD 6.1 collision, glyph-ink clause.

    - glyph-to-glyph: ink boxes of words from DIFFERENT regions must not
      intersect beyond GLYPH_COLLISION_AREA_PT2 (v1 declares no
      layering). Within one region, apparent line-box overlap is leading
      and font metrics, not collision (metric boxes overlap by design at
      tight leading; the per-word INK boxes used here already remove
      most of that, and same-run shaping/kerning is exempt per PRD).
    - glyph-to-stroke: plate ink (non-text paint: diagram strokes/fills,
      rules) under a word's ink box beyond STROKE_INK_MIN_PX pixels is a
      collision — v1 declares no text-over-art layering.
    """
    rows = []
    by_page = {}
    for word in words:
        if word["ink"] is not None and word["region"] is not None:
            by_page.setdefault(word["page"], []).append(word)
    for page_number, page_words in sorted(by_page.items()):
        for i, a in enumerate(page_words):
            for b in page_words[i + 1 :]:
                if a["region"]["region"] == b["region"]["region"]:
                    continue
                area = _overlap(a["ink"], b["ink"])
                if area > GLYPH_COLLISION_AREA_PT2:
                    rows.append(
                        _row(
                            "collision",
                            page_number,
                            f"{a['region']['region']}+{b['region']['region']}",
                            "fail",
                            f"glyph ink of {a['text']!r} and {b['text']!r} intersect "
                            f"{area:.1f}pt^2 (> {GLYPH_COLLISION_AREA_PT2}pt^2, no declared layering)",
                        )
                    )
        page_raster = rasters[page_number]
        for word in page_words:
            if word["region"].get("kind") == "diagram":
                continue
            stroke_px = page_raster.plate_ink_count(word["ink"], background=PAPER)
            if stroke_px >= STROKE_INK_MIN_PX:
                rows.append(
                    _row(
                        "collision",
                        page_number,
                        word["region"]["region"],
                        "fail",
                        f"glyph ink of {word['text']!r} overlaps {stroke_px}px of non-text "
                        "ink (stroke/fill; v1 declares no layering)",
                    )
                )
    if not rows:
        n = sum(len(v) for v in by_page.values())
        rows.append(
            _row(
                "collision",
                0,
                "*",
                "pass",
                f"glyph-ink clause: {n} ink-bearing words, no cross-region glyph intersection "
                f"> {GLYPH_COLLISION_AREA_PT2}pt^2, no glyph-on-stroke ink",
            )
        )
    return rows


# ------------------------------------------------------------------ contrast


def _spec_style(spec, region_id):
    for region in spec["regions"]:
        if region["id"] == region_id:
            if region["kind"] == "diagram":
                return None
            return spread._style_for(region)
    return None


def check_contrast_raster(words, rasters, spec, svg_path, chrome_size_pt=8.5):
    """PRD 6.1 contrast-raster.

    Text regions: per line of PDF text, the plate (glyphs hidden, see
    raster.py) gives the true background under the run; its median color
    vs the measured glyph core color must meet WCAG 2.2 ratios. The
    glyph core color is the median of the most-plate-distant half of the
    glyph-ink pixels, which strips antialiased edge pixels. The 3:1
    large-text threshold uses the template's resolved size/weight for
    the region (threshold selection only — both colors are measured).

    Diagram regions: one plate cannot isolate SVG glyphs (SVG text is
    image ink, present in the plate too), so label contrast is measured
    from the baked SVG's own paint: each <text> fill against the fill of
    the node rect under its anchor (page paper for edge labels).
    """
    rows = []
    worst = {}
    lines = {}
    for word in words:
        if word["region"] is None or word["region"].get("kind") == "diagram":
            continue
        key = (word["page"], word["region"]["region"], word["block"], word["line"])
        lines.setdefault(key, []).append(word)
    for (page_number, region_id, _b, _l), line_words in sorted(lines.items()):
        page_raster = rasters[page_number]
        box = (
            min(w["box"][0] for w in line_words),
            min(w["box"][1] for w in line_words),
            max(w["box"][2] for w in line_words),
            max(w["box"][3] for w in line_words),
        )
        plate_px = list(page_raster.plate_pixels(box))
        glyphs = [(f, p) for _x, _y, f, p in page_raster.glyph_pixels(box)]
        if not glyphs:
            rows.append(
                _row(
                    "contrast-raster",
                    page_number,
                    region_id,
                    "fail",
                    "no isolable glyph ink under text run (fails closed)",
                )
            )
            continue
        bg = _median_rgb(plate_px)
        ranked = sorted(
            glyphs,
            key=lambda g: sum((a - b) ** 2 for a, b in zip(g[0], bg, strict=False)),
        )
        # Glyph core color: the few most-background-distant ink pixels.
        # Antialiasing only blends ink TOWARD the background, so this
        # estimate can understate but never overstate the true contrast
        # (fails closed); the wider median would keep blend pixels and
        # understate badly on small (sub-10pt) glyphs at 144ppi.
        core = [f for f, _p in ranked[-max(3, len(ranked) // 20) :]]
        fg = _median_rgb(core)
        style = _spec_style(spec, region_id)
        if style:
            size, weight, _color = style
        else:
            size, weight = chrome_size_pt, 600  # chrome text: caption size, semibold
        large = size >= 18.0 or (size >= 14.0 and weight >= 700)
        need = 3.0 if large else 4.5
        ratio = rgb_contrast(fg, bg)
        prev = worst.get((page_number, region_id))
        if prev is None or ratio < prev[0]:
            worst[(page_number, region_id)] = (ratio, need, fg, bg)
    for (page_number, region_id), (ratio, need, fg, bg) in sorted(worst.items()):
        status = "pass" if ratio >= need else "fail"
        rows.append(
            _row(
                "contrast-raster",
                page_number,
                region_id,
                status,
                f"worst line: measured text rgb{fg} vs plate median rgb{bg} "
                f"= {ratio:.2f}:1 (need {need}:1)",
            )
        )
    rows += _svg_label_contrast(words, svg_path)
    if not rows:
        rows.append(
            _row("contrast-raster", 0, "*", "fail", "no text runs found to sample")
        )
    return rows


def _svg_label_contrast(words, svg_path):
    diagram_regions = sorted(
        {
            (w["page"], w["region"]["region"])
            for w in words
            if w["region"] is not None and w["region"].get("kind") == "diagram"
        }
    )
    if not diagram_regions:
        return []
    page_number, region_id = diagram_regions[0]
    if svg_path is None or not pathlib.Path(svg_path).exists():
        return [
            _row(
                "contrast-raster",
                page_number,
                region_id,
                "fail",
                "diagram label contrast unmeasurable: baked SVG not found (fails closed)",
            )
        ]
    ns = "{http://www.w3.org/2000/svg}"
    root = ET.fromstring(pathlib.Path(svg_path).read_text(encoding="utf-8"))

    def fill_of(el):
        style = el.get("style", "")
        m = re.search(r"fill:\s*(#[0-9a-fA-F]{6})", style)
        if m:
            return m.group(1)
        f = el.get("fill", "")
        return f if f.startswith("#") else None

    rects = []
    for rect in root.iter(f"{ns}rect"):
        fill = fill_of(rect)
        if fill and rect.get("x") is not None:
            rects.append(
                (
                    float(rect.get("x")),
                    float(rect.get("y")),
                    float(rect.get("width")),
                    float(rect.get("height")),
                    fill,
                )
            )
    worst = None
    n = 0
    for text in root.iter(f"{ns}text"):
        fill = fill_of(text) or "#000000"
        x, y = float(text.get("x", "0")), float(text.get("y", "0"))
        bg = "#ffffff"  # knocked-out/page background
        for rx, ry, rw, rh, rfill in rects:
            if rx <= x <= rx + rw and ry <= y <= ry + rh:
                bg = rfill
        from modules.pageforge.checker.declared import contrast_ratio

        ratio = contrast_ratio(fill, bg)
        n += 1
        if worst is None or ratio < worst[0]:
            worst = (ratio, fill, bg)
    if worst is None:
        return [
            _row(
                "contrast-raster",
                page_number,
                region_id,
                "fail",
                "baked SVG has no text labels to measure (fails closed)",
            )
        ]
    ratio, fill, bg = worst
    status = "pass" if ratio >= 4.5 else "fail"
    return [
        _row(
            "contrast-raster",
            page_number,
            region_id,
            status,
            f"SVG paint (plate cannot isolate image glyphs): worst of {n} labels "
            f"{fill} on {bg} = {ratio:.2f}:1 (need 4.5:1)",
        )
    ]


# -------------------------------------------------------------------- chrome


def check_chrome(meta_data, words):
    """Running head + folio presence/absence per the artifact's own chrome
    declaration (template-grid metadata), verified against PDF text ink."""
    grid = meta_data["grid"]
    if not grid or "chrome" not in grid:
        return [
            _row(
                "chrome",
                0,
                "*",
                "fail",
                "no template-grid chrome declaration (fails closed)",
            )
        ]
    chrome_cfg = grid["chrome"]
    margin = grid.get("margin", 40.0)
    page_h = grid["page"]["h"]
    rows = []
    chrome_regions = {
        (r["box"]["page"], r["region"]): r
        for r in meta_data["regions"]
        if r.get("chrome")
    }
    for page_number in chrome_cfg.get("running_head_pages", []):
        head = chrome_regions.get((page_number, "chrome-head"))
        head_words = [
            w
            for w in words
            if w["page"] == page_number
            and w["region"] is not None
            and w["region"].get("chrome")
            and w["region"]["region"] == "chrome-head"
            and w["ink"] is not None
        ]
        if head is None or not head_words:
            rows.append(
                _row(
                    "chrome", page_number, "chrome-head", "fail", "running head missing"
                )
            )
        else:
            text = " ".join(w["text"] for w in head_words)
            rows.append(
                _row(
                    "chrome",
                    page_number,
                    "chrome-head",
                    "pass",
                    f"running head {text!r} present",
                )
            )
    for page_number in chrome_cfg.get("folio_pages", []):
        folio_words = [
            w
            for w in words
            if w["page"] == page_number
            and w["region"] is not None
            and w["region"]["region"] == "chrome-folio"
            and w["ink"] is not None
        ]
        if folio_words and any(
            w["text"].strip() == str(page_number) for w in folio_words
        ):
            rows.append(
                _row(
                    "chrome",
                    page_number,
                    "chrome-folio",
                    "pass",
                    f"folio '{page_number}' present",
                )
            )
        else:
            rows.append(
                _row(
                    "chrome",
                    page_number,
                    "chrome-folio",
                    "fail",
                    f"folio '{page_number}' missing (words: "
                    f"{[w['text'] for w in folio_words]!r})",
                )
            )
    for page_number in chrome_cfg.get("exempt_pages", []):
        stray = [
            w
            for w in words
            if w["page"] == page_number
            and w["ink"] is not None
            and (w["ink"][3] <= margin or w["ink"][1] >= page_h - margin)
        ]
        if stray:
            rows.append(
                _row(
                    "chrome",
                    page_number,
                    "*",
                    "fail",
                    f"chrome-exempt page has ink in the chrome bands: "
                    f"{[w['text'] for w in stray][:5]!r}",
                )
            )
        else:
            rows.append(
                _row(
                    "chrome",
                    page_number,
                    "*",
                    "pass",
                    "exempt page: no glyph ink in the top/bottom chrome bands",
                )
            )
    return rows


# -------------------------------------------------------------- widow/orphan


def check_widow_orphan(pages):
    """Widow/orphan heuristics from pdftotext line boxes — honestly stated.

    poppler blocks never span pages, so a split paragraph appears as a
    block ending one page and a same-styled block starting the next.
    Heuristics (documented limits, not glyph-accurate paragraph ids):

    - widow: page N starts (topmost block) with a single-line block
      whose line height is within 15% of, and whose left edge within 2pt
      of, the multi-line block that ends page N-1 — read as the last
      line of that paragraph pushed over;
    - orphan heading: the bottom-most block of page N has a line height
      >= 1.4x that page's median line height (heading-sized) while page
      N+1 still has body text — read as a heading stranded from its
      block (catches `place`-bypassed stickiness, PRD 6.1).

    A template whose regions are placed per page (brochure/spread) can
    only trip these via genuine cross-page composition mistakes.
    """

    def line_height(line):
        return line["box"]["y1"] - line["box"]["y0"]

    def block_lh(block):
        return (
            _median([line_height(line) for line in block["lines"]])
            if block["lines"]
            else 0.0
        )

    rows = []
    checked = 0
    for idx, page in enumerate(pages):
        blocks = [b for b in page["blocks"] if b["lines"]]
        if not blocks:
            continue
        heights = [line_height(line) for b in blocks for line in b["lines"]]
        median_lh = _median(heights)
        first = min(blocks, key=lambda b: b["box"]["y0"])
        last = max(blocks, key=lambda b: b["box"]["y1"])
        checked += 1
        if idx > 0:
            prev_blocks = [b for b in pages[idx - 1]["blocks"] if b["lines"]]
            if prev_blocks and len(first["lines"]) == 1:
                prev_last = max(prev_blocks, key=lambda b: b["box"]["y1"])
                if (
                    len(prev_last["lines"]) >= 2
                    and abs(block_lh(first) - block_lh(prev_last))
                    <= 0.15 * block_lh(prev_last)
                    and abs(first["box"]["x0"] - prev_last["box"]["x0"]) <= 2.0
                ):
                    rows.append(
                        _row(
                            "widow-orphan",
                            page["number"],
                            "*",
                            "fail",
                            "single-line block opens the page matching the paragraph "
                            f"that ends page {page['number'] - 1} (widow)",
                        )
                    )
        if idx + 1 < len(pages) and any(b["lines"] for b in pages[idx + 1]["blocks"]):
            if block_lh(last) >= 1.4 * median_lh and len(last["lines"]) == 1:
                rows.append(
                    _row(
                        "widow-orphan",
                        page["number"],
                        "*",
                        "fail",
                        "heading-sized single-line block is the last block on the page "
                        "while body text continues on the next (orphan heading)",
                    )
                )
    if not rows:
        rows.append(
            _row(
                "widow-orphan",
                0,
                "*",
                "pass",
                f"{checked} pages: no single-line paragraph continuation (widow) and no "
                "heading-sized last block with text on the next page (orphan); "
                "heuristics per module docstring",
            )
        )
    return rows


# ---------------------------------------------------------- diagram sidecar


def load_sidecar(edges_path):
    if edges_path is None or not pathlib.Path(edges_path).exists():
        return None
    return json.loads(pathlib.Path(edges_path).read_text(encoding="utf-8"))


def check_diagram_rows(spec, sidecar):
    """arrow-direction + edge-label-collision from the C05 sidecar."""
    rows = []
    diagram_regions = [r for r in spec["regions"] if r["kind"] == "diagram"]
    if not diagram_regions:
        rows.append(
            _row(
                "arrow-direction",
                0,
                "*",
                "pass",
                "no diagram regions declared in the spec",
            )
        )
        rows.append(
            _row(
                "edge-label-collision",
                0,
                "*",
                "pass",
                "no diagram regions declared in the spec",
            )
        )
        return rows
    region = diagram_regions[0]
    page = region["box"]["page"]
    if sidecar is None:
        reason = "diagram with no edges.json sidecar (fails closed)"
        rows.append(_row("arrow-direction", page, region["id"], "fail", reason))
        rows.append(_row("edge-label-collision", page, region["id"], "fail", reason))
        return rows
    if isinstance(sidecar, list):  # pre-C05 flat edges list
        edge_rows = arrow_check.check(sidecar)
        bad = [r for r in edge_rows if r["status"] != "pass"]
        rows.append(
            _row(
                "arrow-direction",
                page,
                region["id"],
                "fail" if bad or not edge_rows else "pass",
                f"{len(edge_rows)} edges; failures: {json.dumps(bad)[:300]}",
            )
        )
        rows.append(
            _row(
                "edge-label-collision",
                page,
                region["id"],
                "fail",
                "label geometry missing (pre-C05 sidecar, fails closed)",
            )
        )
        return rows
    edges = sidecar.get("edges", [])
    declared_edges = len(spec.get("diagram", {}).get("edges", []))
    edge_rows = arrow_check.check(edges)
    bad = [r for r in edge_rows if r["status"] != "pass"]
    if declared_edges and len(edges) != declared_edges:
        rows.append(
            _row(
                "arrow-direction",
                page,
                region["id"],
                "fail",
                f"sidecar has {len(edges)} edges, spec declares {declared_edges} (fails closed)",
            )
        )
    else:
        rows.append(
            _row(
                "arrow-direction",
                page,
                region["id"],
                "fail" if bad or not edge_rows else "pass",
                f"{len(edge_rows)} edges checked; failures: {json.dumps(bad)[:300]}",
            )
        )
    if "nodes" not in sidecar:
        rows.append(
            _row(
                "edge-label-collision",
                page,
                region["id"],
                "fail",
                "label geometry missing from sidecar (fails closed)",
            )
        )
        return rows
    label_rows = label_check.check_edge_label_collision(sidecar)
    bad_labels = [r for r in label_rows if r["status"] != "pass"]
    rows.append(
        _row(
            "edge-label-collision",
            page,
            region["id"],
            "fail" if bad_labels or not label_rows else "pass",
            f"{len(label_rows)} edges; failures: {json.dumps(bad_labels)[:300]}",
        )
    )
    return rows


def diagram_label_pt(typ_path, meta_data):
    """Smallest baked-SVG label size in pt after the contain-fit scale.

    Measured from the artifact: SVG font-size (user units == pt pre-scale)
    times min(box/viewBox) — the scale Typst applies for fit: contain.
    Returns None when the artifact has no diagram image or no labels.
    """
    typ_path = pathlib.Path(typ_path)
    source = typ_path.read_text(encoding="utf-8")
    m = _IMAGE_SRC.search(source)
    if not m:
        return None
    svg_path = typ_path.parent / m.group(1)
    if not svg_path.exists():
        return None
    svg = svg_path.read_text(encoding="utf-8")
    sizes = [float(s) for s in _FONT_SIZE.findall(svg)]
    vb = _VIEWBOX.search(svg)
    if not sizes or not vb:
        return None
    region = next((r for r in meta_data["regions"] if r.get("kind") == "diagram"), None)
    if region is None:
        return None
    scale = min(
        region["box"]["w"] / float(vb.group(1)), region["box"]["h"] / float(vb.group(2))
    )
    return min(sizes) * scale


def baked_svg_path(typ_path):
    typ_path = pathlib.Path(typ_path)
    m = _IMAGE_SRC.search(typ_path.read_text(encoding="utf-8"))
    return (typ_path.parent / m.group(1)) if m else None


# -------------------------------------------------------------------- claims


def check_claims(spec, mode):
    """PRD 6.1 claims. Wireframe renders may carry placeholder: true (and
    are unpublishable); on a content render any placeholder fails, and
    claim-bearing regions (stat/quote) need a resolvable source — claims
    file resolution is phase 1b, so a content render fails closed here."""
    placeholders = [r["id"] for r in spec["regions"] if r.get("placeholder")]
    claim_kinds = [r for r in spec["regions"] if r["kind"] in ("stat", "quote")]
    rows = []
    if mode == "wireframe":
        unsourced = [
            r["id"]
            for r in claim_kinds
            if not r.get("placeholder") and not r.get("source")
        ]
        if unsourced:
            rows.append(
                _row(
                    "claims",
                    0,
                    ",".join(unsourced),
                    "fail",
                    "non-placeholder claim regions without a source on a wireframe",
                )
            )
        else:
            rows.append(
                _row(
                    "claims",
                    0,
                    "*",
                    "pass",
                    f"wireframe render: {len(placeholders)} placeholder regions are legal "
                    "and the render is unpublishable (PRD 6.1)",
                )
            )
        return rows
    if placeholders:
        rows.append(
            _row(
                "claims",
                0,
                ",".join(placeholders[:6]),
                "fail",
                f"{len(placeholders)} placeholder regions on a content render",
            )
        )
    if claim_kinds:
        rows.append(
            _row(
                "claims",
                0,
                ",".join(r["id"] for r in claim_kinds),
                "fail",
                "claims-file resolution is phase 1b; content render fails closed",
            )
        )
    if not rows:
        rows.append(
            _row(
                "claims", 0, "*", "pass", "no placeholders and no claim-bearing regions"
            )
        )
    return rows
