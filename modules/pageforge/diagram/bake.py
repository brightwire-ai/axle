"""D2 SVG marker bake and edges.json sidecar (PageForge 2.0 phase 1a, card C05).

PRD section 5.2 steps 4-5: before a D2 SVG is placed in Typst or HTML,
every arrowhead `marker` is expanded into a polygon in the same user
space as its path, the `marker-*` attributes and `<marker>` defs are
deleted, and the renderer writes `edges.json`: per edge, the source id,
target id, tip point, last-segment tail point, and both node rectangles.
A diagram with no sidecar fails closed downstream (`arrow-direction`).

Grounded in the structure D2 0.9.0 actually emits (probe, 2026-11-10):
node groups are `<g class="<base64 of node id>">` holding `<g
class="shape"><rect .../></g>`; edge groups are `<g class="<base64 of
'(src -&gt; dst)[n]'>">` holding the `<marker>` def and a `<path>` with
absolute M/C/L data and `marker-end`. Anything outside that contract
raises BakeError: fail closed, never guess.

Stdlib only.
"""

from __future__ import annotations

import base64
import binascii
import json
import math
import re
import xml.etree.ElementTree as ET

SVG_NS = "http://www.w3.org/2000/svg"
ET.register_namespace("", SVG_NS)
ET.register_namespace("xlink", "http://www.w3.org/1999/xlink")

_EDGE_ID = re.compile(
    r"^\((?P<src>\S+) (?P<arrow>->|<-|--|<->) (?P<dst>\S+)\)\[(?P<idx>\d+)\]$"
)
_PATH_TOKEN = re.compile(r"([MLCHVmlchv])|(-?\d*\.?\d+(?:e-?\d+)?)")
_FONT_SIZE = re.compile(r"font-size:\s*(\d+(?:\.\d+)?)px")

# Theme padding of the D2 0.9.0 default theme, derived from real output
# rendered with the brand Manrope TTFs (probe 2026-11-10): for every
# auto-sized rect node, rect width = ruler label width + 41 and rect
# height = ruler label height + 45, with the label centered ("the box
# grows from the text", PRD 5.2 step 3). The ruler reference is the
# label knockout rect D2 itself writes into the connection <mask>
# (verified at 16px and 24px, bold and italic). Nodes with explicit
# width/height break this contract (D2 then pads 20/20 vertically or
# moves the label below the shape) and are recorded as unmeasured.
NODE_LABEL_PAD_X = 20.5  # pt, per side
NODE_LABEL_PAD_Y = 22.5  # pt, per side

# D2 emits label anchors on a half-pt grid; allow that much drift when
# matching a text anchor to its mask rect or to the auto-size contract.
ANCHOR_TOLERANCE = 0.75

# Cubic path segments are flattened to this many chords for the
# edge-crosses-node geometry; D2 0.9.0 connection curves are gentle.
_CURVE_SAMPLES = 16


class BakeError(ValueError):
    """The SVG does not match the supported D2 output contract."""


def _decode_group_class(value):
    try:
        text = base64.b64decode(value.split()[0], validate=True).decode("utf-8")
    except (binascii.Error, UnicodeDecodeError):
        return None
    return (
        text.replace("-&gt;", "->").replace("&lt;-", "<-").replace("&lt;-&gt;", "<->")
    )


def _cubic_point(p0, p1, p2, p3, t):
    mt = 1.0 - t
    return (
        mt * mt * mt * p0[0]
        + 3 * mt * mt * t * p1[0]
        + 3 * mt * t * t * p2[0]
        + t * t * t * p3[0],
        mt * mt * mt * p0[1]
        + 3 * mt * mt * t * p1[1]
        + 3 * mt * t * t * p2[1]
        + t * t * t * p3[1],
    )


def _parse_path(d):
    """Absolute/relative M, L, C, H, V.

    Returns (points, tail, tip, tangent, flat): `points` are the on-curve
    command endpoints (tail/tip semantics unchanged), `flat` is the full
    polyline with every cubic flattened to _CURVE_SAMPLES chords, for the
    edge-crosses-node geometry.
    """
    tokens = _PATH_TOKEN.findall(d)
    cmd = None
    cur = (0.0, 0.0)
    points = []
    poly = []
    last_ctrl = None
    i = 0
    flat = [(c, n) for c, n in tokens]

    def take(count):
        nonlocal i
        vals = []
        for _ in range(count):
            if i >= len(flat) or flat[i][0]:
                raise BakeError(f"path data ended mid-command in {d!r}")
            vals.append(float(flat[i][1]))
            i += 1
        return vals

    while i < len(flat):
        if flat[i][0]:
            cmd = flat[i][0]
            i += 1
        if cmd is None:
            raise BakeError(f"path data must start with a command: {d!r}")
        rel = cmd.islower()
        op = cmd.upper()
        if op == "M" or op == "L":
            x, y = take(2)
            cur = (cur[0] + x, cur[1] + y) if rel else (x, y)
            points.append(cur)
            poly.append(cur)
            last_ctrl = None
            cmd = ("l" if rel else "L") if op == "M" else cmd
        elif op == "H":
            (x,) = take(1)
            cur = (cur[0] + x if rel else x, cur[1])
            points.append(cur)
            poly.append(cur)
            last_ctrl = None
        elif op == "V":
            (y,) = take(1)
            cur = (cur[0], cur[1] + y if rel else y)
            points.append(cur)
            poly.append(cur)
            last_ctrl = None
        elif op == "C":
            x1, y1, x2, y2, x, y = take(6)
            if rel:
                x1, y1, x2, y2, x, y = (
                    cur[0] + x1,
                    cur[1] + y1,
                    cur[0] + x2,
                    cur[1] + y2,
                    cur[0] + x,
                    cur[1] + y,
                )
            start = cur
            last_ctrl = (x2, y2)
            cur = (x, y)
            points.append(cur)
            for k in range(1, _CURVE_SAMPLES + 1):
                poly.append(
                    _cubic_point(start, (x1, y1), (x2, y2), cur, k / _CURVE_SAMPLES)
                )
        else:
            raise BakeError(f"unsupported path command {cmd!r} in {d!r}; fail closed")
    if len(points) < 2:
        raise BakeError(f"path has fewer than two points: {d!r}")
    tip = points[-1]
    tail = points[-2]
    ref = last_ctrl if last_ctrl is not None else tail
    dx, dy = tip[0] - ref[0], tip[1] - ref[1]
    if dx == 0 and dy == 0:
        # Degenerate final segment: the exact Chromium marker bug class.
        # Walk back to the last distinct point rather than orienting to 0°.
        for px, py in reversed(points[:-1]):
            if (px, py) != tip:
                dx, dy = tip[0] - px, tip[1] - py
                break
        else:
            raise BakeError(f"degenerate path, no direction: {d!r}")
    return points, tail, tip, (dx, dy), poly


def _marker_polygon(marker, tip, tangent):
    """Expand a userSpaceOnUse auto-oriented marker into user-space points."""
    if marker.get("markerUnits") != "userSpaceOnUse":
        raise BakeError(
            "only markerUnits=userSpaceOnUse markers are supported; fail closed"
        )
    if marker.get("orient") != "auto":
        raise BakeError("only orient=auto markers are supported; fail closed")
    poly = marker.find(f"{{{SVG_NS}}}polygon")
    if poly is None:
        raise BakeError("marker without a polygon arrowhead; fail closed")
    ref_x = float(marker.get("refX", "0"))
    ref_y = float(marker.get("refY", "0"))
    raw = poly.get("points", "").replace(",", " ").split()
    pts = [(float(raw[j]), float(raw[j + 1])) for j in range(0, len(raw), 2)]
    angle = math.atan2(tangent[1], tangent[0])
    cos_a, sin_a = math.cos(angle), math.sin(angle)
    out = []
    for px, py in pts:
        lx, ly = px - ref_x, py - ref_y
        out.append(
            (
                round(tip[0] + lx * cos_a - ly * sin_a, 3),
                round(tip[1] + lx * sin_a + ly * cos_a, 3),
            )
        )
    return out, poly


def _box(x, y, w, h):
    return {"x": round(x, 3), "y": round(y, 3), "w": round(w, 3), "h": round(h, 3)}


def _text_anchor(text_el):
    """(center_x, baseline_y, font_size) for a plain centered D2 label.

    Returns None when the element is not the verified plain-label shape
    (e.g. markdown blocks): style must carry text-anchor:middle and a
    px font-size. Never measures the glyphs itself.
    """
    style = text_el.get("style", "")
    size = _FONT_SIZE.search(style)
    if "text-anchor:middle" not in style or size is None:
        return None
    try:
        return float(text_el.get("x")), float(text_el.get("y")), float(size.group(1))
    except (TypeError, ValueError):
        return None


def _node_label(group, rect):
    """(label_box | None, unmeasured_reason | None) for one node group.

    The box is D2's own geometry: the auto-sized rect is the ruler-measured
    label plus the theme padding (PRD 5.2 step 3), so the label box is the
    rect minus 2x(NODE_LABEL_PAD_X, NODE_LABEL_PAD_Y), anchored at the
    emitted text anchor. The anchor must sit exactly where that contract
    puts it (center x, baseline = center_y - h/2 + font_size); explicit
    width/height nodes and repositioned labels miss it and are recorded
    unmeasured so dependent checks fail closed.
    """
    texts = group.findall(f"{{{SVG_NS}}}text")
    if not texts:
        return None, None  # no label: nothing to measure or contain
    if len(texts) > 1:
        return None, "more than one label text element"
    anchor = _text_anchor(texts[0])
    if anchor is None:
        return (
            None,
            "label is not a plain centered text element (markdown or styled block)",
        )
    cx, baseline, font_size = anchor
    w = rect["w"] - 2 * NODE_LABEL_PAD_X
    h = rect["h"] - 2 * NODE_LABEL_PAD_Y
    if w <= 0 or h <= 0:
        return None, "node rect smaller than the theme padding (explicit size)"
    want_cx = rect["x"] + rect["w"] / 2.0
    want_baseline = rect["y"] + rect["h"] / 2.0 - h / 2.0 + font_size
    if (
        abs(cx - want_cx) > ANCHOR_TOLERANCE
        or abs(baseline - want_baseline) > ANCHOR_TOLERANCE
    ):
        return (
            None,
            "label anchor off the auto-size contract (explicit size or moved label)",
        )
    return _box(cx - w / 2.0, baseline - font_size, w, h), None


def _mask_label_boxes(root):
    """The label knockout rects D2 writes into its connection <mask>.

    These are D2's ruler measurements of every edge label, in user space:
    a black rect per label (the leading white rect is the mask canvas).
    """
    boxes = []
    for mask in root.iter(f"{{{SVG_NS}}}mask"):
        for rect in mask.findall(f"{{{SVG_NS}}}rect"):
            if rect.get("fill") == "black":
                boxes.append(
                    _box(
                        float(rect.get("x")),
                        float(rect.get("y")),
                        float(rect.get("width")),
                        float(rect.get("height")),
                    )
                )
    return boxes


def _edge_label(group, mask_boxes):
    """(label_box | None, unmeasured_reason | None) for one edge group.

    The box is the mask knockout rect whose center x matches the label's
    text anchor and whose top edge is font_size above the baseline (the
    verified D2 0.9.0 relation). Anything else is unmeasured.
    """
    texts = group.findall(f"{{{SVG_NS}}}text")
    if not texts:
        return None, None  # unlabeled edge
    if len(texts) > 1:
        return None, "more than one label text element"
    anchor = _text_anchor(texts[0])
    if anchor is None:
        return None, "label is not a plain centered text element"
    cx, baseline, font_size = anchor
    matches = [
        b
        for b in mask_boxes
        if abs(b["x"] + b["w"] / 2.0 - cx) <= ANCHOR_TOLERANCE
        and abs(b["y"] - (baseline - font_size)) <= ANCHOR_TOLERANCE
    ]
    if len(matches) != 1:
        return (
            None,
            f"{len(matches)} mask rects match the label anchor (need exactly 1)",
        )
    return matches[0], None


def bake_sidecar(svg_text):
    """Bake markers to polygons. Returns (baked_svg_text, sidecar dict).

    The returned SVG contains no <marker> elements and no marker-start/
    marker-end attributes. The sidecar is the edges.json payload:
    {"edges": [...], "nodes": {id: {"rect", "label", "label_unmeasured"}}}.
    Label geometry is D2's own (text anchors, auto-size rects, mask
    knockouts); labels that cannot be derived that way are recorded
    unmeasured and the dependent checks fail closed.
    """
    root = ET.fromstring(svg_text)
    nodes = {}
    node_entries = {}
    edges_raw = []

    for group in root.iter(f"{{{SVG_NS}}}g"):
        decoded = _decode_group_class(group.get("class", ""))
        if decoded is None:
            continue
        match = _EDGE_ID.match(decoded)
        if match:
            edges_raw.append((match, group))
            continue
        shape = group.find(f"{{{SVG_NS}}}g[@class='shape']")
        rect = shape.find(f"{{{SVG_NS}}}rect") if shape is not None else None
        if rect is not None:
            node_rect = {
                "x": float(rect.get("x")),
                "y": float(rect.get("y")),
                "w": float(rect.get("width")),
                "h": float(rect.get("height")),
            }
            nodes[decoded] = node_rect
            label, unmeasured = _node_label(group, node_rect)
            node_entries[decoded] = {
                "rect": node_rect,
                "label": label,
                "label_unmeasured": unmeasured,
            }

    if not nodes:
        raise BakeError("no node shapes found; not a supported D2 SVG")

    # D2 0.9.0 dedupes arrowhead markers per style: with a shared stroke
    # color the <marker> def appears only in the FIRST edge group and the
    # later paths reference it by url(#id). Resolve references over the
    # whole document; a marker id missing everywhere still raises.
    markers = {}
    parent_of = {}
    for parent in root.iter():
        for child in parent:
            if child.tag == f"{{{SVG_NS}}}marker":
                marker_id = child.get("id")
                if marker_id in markers:
                    raise BakeError(f"duplicate marker id {marker_id}; fail closed")
                markers[marker_id] = child
                parent_of[marker_id] = parent

    mask_boxes = _mask_label_boxes(root)
    edges = []
    for match, group in edges_raw:
        src, dst, arrow = match["src"], match["dst"], match["arrow"]
        if arrow != "->":
            raise BakeError(f"edge arrow {arrow!r} not supported in v1; fail closed")
        if src not in nodes or dst not in nodes:
            raise BakeError(f"edge ({src} -> {dst}) references an unknown node")
        path = group.find(f"{{{SVG_NS}}}path")
        if path is None:
            raise BakeError(f"edge ({src} -> {dst}) has no path")
        _, tail, tip, tangent, poly = _parse_path(path.get("d", ""))
        marker_ref = path.get("marker-end")
        if not marker_ref:
            raise BakeError(f"edge ({src} -> {dst}) has no marker-end; fail closed")
        marker_id = marker_ref[len("url(#") : -1]
        marker = markers.get(marker_id)
        if marker is None:
            raise BakeError(
                f"marker {marker_id} not found in the document; fail closed"
            )
        baked_points, proto = _marker_polygon(marker, tip, tangent)
        # The PRD's "tip" is the visible arrowhead point, not the path
        # endpoint: D2 stops the path short (refX) and the marker covers
        # the gap. The apex is the baked vertex farthest along the tangent.
        norm = math.hypot(*tangent)
        unit = (tangent[0] / norm, tangent[1] / norm)
        apex = max(baked_points, key=lambda p: p[0] * unit[0] + p[1] * unit[1])
        polygon = ET.SubElement(group, f"{{{SVG_NS}}}polygon")
        polygon.set("points", " ".join(f"{x},{y}" for x, y in baked_points))
        for attr in ("fill", "class", "stroke-width"):
            if proto.get(attr):
                polygon.set(attr, proto.get(attr))
        if path.get("marker-start"):
            raise BakeError("marker-start baking not implemented in v1; fail closed")
        del path.attrib["marker-end"]
        label, label_unmeasured = _edge_label(group, mask_boxes)
        edges.append(
            {
                "from": src,
                "to": dst,
                "index": int(match["idx"]),
                "tip": [round(apex[0], 3), round(apex[1], 3)],
                "tail": [round(tail[0], 3), round(tail[1], 3)],
                "path_end": [round(tip[0], 3), round(tip[1], 3)],
                "from_rect": nodes[src],
                "to_rect": nodes[dst],
                "arrowhead": [list(p) for p in baked_points],
                "points": [[round(x, 3), round(y, 3)] for x, y in poly],
                "label": label,
                "label_unmeasured": label_unmeasured,
            }
        )

    for marker_id, marker in markers.items():
        parent_of[marker_id].remove(marker)

    baked = ET.tostring(root, encoding="unicode")
    if "<marker" in baked or "marker-end" in baked or "marker-start" in baked:
        raise BakeError("markers survived the bake; refusing to emit")
    return baked, {"edges": edges, "nodes": node_entries}


def bake(svg_text):
    """Compatibility wrapper: returns (baked_svg_text, edges list)."""
    baked, sidecar = bake_sidecar(svg_text)
    return baked, sidecar["edges"]


def bake_file(svg_path, out_svg_path, edges_json_path):
    with open(svg_path, encoding="utf-8") as fh:
        baked, sidecar = bake_sidecar(fh.read())
    with open(out_svg_path, "w", encoding="utf-8") as fh:
        fh.write(baked)
    with open(edges_json_path, "w", encoding="utf-8") as fh:
        json.dump(sidecar, fh, indent=1, sort_keys=True)
    return sidecar
