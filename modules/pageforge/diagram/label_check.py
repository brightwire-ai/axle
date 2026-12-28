"""label-containment and edge-label-collision checks on the baked sidecar.

PRD 5.2 step 6 (`label-containment`): each node label's measured box lies
inside its node box with the theme padding. D2's ruler is the measurement
— the sidecar label boxes come from D2's own output (bake.py), never from
re-measuring the text with a different font.

PRD 6.1 row `edge-label-collision`: no edge label intersects another
label or a node border; no edge crosses a non-endpoint node.
Source/target boundary contact is expected and allowed.

Theme padding (documented derivation, D2 0.9.0 default theme, probed
2026-11-10 with the brand Manrope TTFs at 16px and 24px): an auto-sized
rect node is exactly the ruler-measured label box plus 20.5pt left/right
and 22.5pt top/bottom (bake.NODE_LABEL_PAD_X/Y). Label geometry that D2
did not emit (markdown blocks, explicit-size nodes, unmatched mask rects)
is recorded unmeasured by the bake and fails closed here. A diagram with
no sidecar at all is the caller's fail-closed case, as for arrow-direction.

Stdlib only.
"""

from __future__ import annotations

from .bake import ANCHOR_TOLERANCE, NODE_LABEL_PAD_X, NODE_LABEL_PAD_Y

# Boxes that merely touch (shared integer border, float noise) do not
# count as intersecting; anything past this overlap does.
OVERLAP_EPS = 0.01


def _boxes_overlap(a, b):
    ox = min(a["x"] + a["w"], b["x"] + b["w"]) - max(a["x"], b["x"])
    oy = min(a["y"] + a["h"], b["y"] + b["h"]) - max(a["y"], b["y"])
    return ox > OVERLAP_EPS and oy > OVERLAP_EPS


def _segment_in_rect(p, q, rect):
    """True if segment p-q runs through the rect for a positive length.

    Liang-Barsky clip against the closed rect; corner grazes clip to a
    zero-length interval and do not count.
    """
    x0, y0 = rect["x"], rect["y"]
    x1, y1 = x0 + rect["w"], y0 + rect["h"]
    dx, dy = q[0] - p[0], q[1] - p[1]
    t0, t1 = 0.0, 1.0
    for delta, lo, hi, start in ((dx, x0, x1, p[0]), (dy, y0, y1, p[1])):
        if delta == 0:
            if start < lo or start > hi:
                return False
            continue
        ta, tb = (lo - start) / delta, (hi - start) / delta
        if ta > tb:
            ta, tb = tb, ta
        t0, t1 = max(t0, ta), min(t1, tb)
        if t0 >= t1:
            return False
    length = ((dx * (t1 - t0)) ** 2 + (dy * (t1 - t0)) ** 2) ** 0.5
    return length > OVERLAP_EPS


def _polyline_crosses_rect(points, rect):
    return any(
        _segment_in_rect(tuple(points[i]), tuple(points[i + 1]), rect)
        for i in range(len(points) - 1)
    )


def _edge_id(edge):
    return f"{edge['from']}->{edge['to']}[{edge.get('index', 0)}]"


def check_label_containment(sidecar):
    """`label-containment` rows, one per node: {id, status, failures}.

    A node without a label passes vacuously; an unmeasured label fails
    closed; a measured label must keep at least the theme padding (minus
    the half-pt anchor tolerance) to every border of its node rect.
    """
    rows = []
    for node_id in sorted(sidecar["nodes"]):
        entry = sidecar["nodes"][node_id]
        failures = []
        if entry["label_unmeasured"] is not None:
            failures.append(
                f"label unmeasured, failing closed: {entry['label_unmeasured']}"
            )
        elif entry["label"] is not None:
            rect, label = entry["rect"], entry["label"]
            margins = {
                "left": label["x"] - rect["x"],
                "right": (rect["x"] + rect["w"]) - (label["x"] + label["w"]),
                "top": label["y"] - rect["y"],
                "bottom": (rect["y"] + rect["h"]) - (label["y"] + label["h"]),
            }
            for side, margin in margins.items():
                pad = (
                    NODE_LABEL_PAD_X if side in ("left", "right") else NODE_LABEL_PAD_Y
                )
                if margin < pad - ANCHOR_TOLERANCE:
                    failures.append(
                        f"{side} margin {margin:.2f}pt under the theme padding {pad}pt"
                    )
        rows.append(
            {
                "id": node_id,
                "status": "fail" if failures else "pass",
                "failures": failures,
            }
        )
    return rows


def check_edge_label_collision(sidecar):
    """`edge-label-collision` rows, one per edge: {id, status, failures}.

    Per edge: its label (if any) must not intersect any node rect or any
    other label box, and its path must not cross a non-endpoint node.
    Any geometry the bake could not derive fails closed: an unmeasured
    label fails its own edge, and makes every other labeled edge fail
    (their non-intersection cannot be certified).
    """
    nodes = sidecar["nodes"]
    edges = sidecar["edges"]
    labels = []  # (owner id, box) for every measured label in the diagram
    unmeasured = []  # owner ids of unmeasured labels
    for node_id in sorted(nodes):
        if nodes[node_id]["label_unmeasured"] is not None:
            unmeasured.append(f"node {node_id}")
        elif nodes[node_id]["label"] is not None:
            labels.append((f"node {node_id}", nodes[node_id]["label"]))
    for edge in edges:
        if edge["label_unmeasured"] is not None:
            unmeasured.append(f"edge {_edge_id(edge)}")
        elif edge["label"] is not None:
            labels.append((f"edge {_edge_id(edge)}", edge["label"]))

    rows = []
    for edge in edges:
        edge_id = _edge_id(edge)
        failures = []
        if edge["label_unmeasured"] is not None:
            failures.append(
                f"label unmeasured, failing closed: {edge['label_unmeasured']}"
            )
        elif edge["label"] is not None:
            others_unmeasured = [u for u in unmeasured if u != f"edge {edge_id}"]
            if others_unmeasured:
                failures.append(
                    "failing closed, unmeasured labels elsewhere: "
                    + ", ".join(others_unmeasured)
                )
            for node_id in sorted(nodes):
                if _boxes_overlap(edge["label"], nodes[node_id]["rect"]):
                    failures.append(f"label intersects node {node_id}")
            for owner, box in labels:
                if owner != f"edge {edge_id}" and _boxes_overlap(edge["label"], box):
                    failures.append(f"label intersects label of {owner}")
        points = edge.get("points")
        if not points or len(points) < 2:
            failures.append("no path geometry in sidecar, failing closed")
        else:
            for node_id in sorted(nodes):
                if node_id in (edge["from"], edge["to"]):
                    continue  # source/target boundary contact is expected
                if _polyline_crosses_rect(points, nodes[node_id]["rect"]):
                    failures.append(f"edge crosses non-endpoint node {node_id}")
        rows.append(
            {
                "id": edge_id,
                "status": "fail" if failures else "pass",
                "failures": failures,
            }
        )
    return rows


def check(sidecar):
    """Both label checks for one baked sidecar, keyed by PRD 6.1 row."""
    return {
        "label-containment": check_label_containment(sidecar),
        "edge-label-collision": check_edge_label_collision(sidecar),
    }
