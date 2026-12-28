"""arrow-direction check on edges.json (PRD 6.1 row, section 5.2 step 5).

Three conditions per edge, all required; any miss fails `arrow-direction`.
A missing sidecar is the caller's fail-closed case (checker C06). This
proves fidelity of the drawing to its declared topology; whether the
declared topology means the right thing stays a human wireframe prompt.
"""

from __future__ import annotations

import math

TIP_TOLERANCE_PT = 2.0


def _center(rect):
    return (rect["x"] + rect["w"] / 2.0, rect["y"] + rect["h"] / 2.0)


def _distance_to_rect_boundary(point, rect):
    """Distance from point to the rectangle's boundary (0 if on it)."""
    x, y = point
    x0, y0 = rect["x"], rect["y"]
    x1, y1 = x0 + rect["w"], y0 + rect["h"]
    dx = max(x0 - x, 0.0, x - x1)
    dy = max(y0 - y, 0.0, y - y1)
    outside = math.hypot(dx, dy)
    if outside > 0:
        return outside
    # Inside: distance to the nearest edge.
    return min(x - x0, x1 - x, y - y0, y1 - y)


def check_edge(edge):
    """Return a list of failure strings for one edges.json entry."""
    failures = []
    tip = tuple(edge["tip"])
    tail = tuple(edge["tail"])
    src_c = _center(edge["from_rect"])
    dst_c = _center(edge["to_rect"])

    boundary = _distance_to_rect_boundary(tip, edge["to_rect"])
    if boundary > TIP_TOLERANCE_PT:
        failures.append(
            f"tip {tip} is {boundary:.2f}pt from the target boundary (> {TIP_TOLERANCE_PT}pt)"
        )
    seg = (tip[0] - tail[0], tip[1] - tail[1])
    axis = (dst_c[0] - src_c[0], dst_c[1] - src_c[1])
    if seg[0] * axis[0] + seg[1] * axis[1] <= 0:
        failures.append("last segment does not point from source toward target")
    if math.dist(tip, dst_c) >= math.dist(tip, src_c):
        failures.append(
            "tip is not closer to the target center than to the source center"
        )
    return failures


def check(edges):
    """Return the `arrow-direction` rows for an edges.json payload.

    One row per edge: {id, status, failures}. An empty edges list is a
    pass (no diagram edges); a *missing* sidecar must be failed by the
    caller before ever reaching this function.
    """
    rows = []
    for edge in edges:
        failures = check_edge(edge)
        rows.append(
            {
                "id": f"{edge['from']}->{edge['to']}",
                "status": "fail" if failures else "pass",
                "failures": failures,
            }
        )
    return rows
