"""Tests for label geometry in the sidecar and the label checks (C05).

Fixtures are real D2 0.9.0 output (three with documented post-edited
coordinates, see fixtures/README.md).
"""

import copy
import os
import unittest

from modules.pageforge.diagram import label_check
from modules.pageforge.diagram.arrow_check import check as arrow_check
from modules.pageforge.diagram.bake import (
    NODE_LABEL_PAD_X,
    NODE_LABEL_PAD_Y,
    bake,
    bake_sidecar,
)

FIXTURES = os.path.join(os.path.dirname(__file__), "fixtures")


def fixture_svg(name):
    with open(os.path.join(FIXTURES, name + ".svg"), encoding="utf-8") as fh:
        return fh.read()


def sidecar(name):
    _, payload = bake_sidecar(fixture_svg(name))
    return payload


def statuses(rows):
    return {row["id"]: row["status"] for row in rows}


class SidecarLabelGeometryTests(unittest.TestCase):
    def test_node_label_is_rect_minus_theme_padding(self):
        nodes = sidecar("labels-clean")["nodes"]
        for entry in nodes.values():
            self.assertIsNone(entry["label_unmeasured"])
            rect, label = entry["rect"], entry["label"]
            self.assertAlmostEqual(label["x"] - rect["x"], NODE_LABEL_PAD_X)
            self.assertAlmostEqual(label["y"] - rect["y"], NODE_LABEL_PAD_Y)
            self.assertAlmostEqual(label["w"], rect["w"] - 2 * NODE_LABEL_PAD_X)
            self.assertAlmostEqual(label["h"], rect["h"] - 2 * NODE_LABEL_PAD_Y)

    def test_edge_label_is_the_d2_mask_knockout_rect(self):
        edges = sidecar("labels-clean")["edges"]
        self.assertEqual(len(edges), 2)
        for edge in edges:
            self.assertIsNone(edge["label_unmeasured"])
            box = edge["label"]
            # D2's ruler box: 21pt tall for a 16px italic edge label,
            # centered on the emitted text anchor.
            self.assertEqual(box["h"], 21.0)
            self.assertGreater(box["w"], 0)

    def test_unlabeled_edge_has_no_label_and_is_not_unmeasured(self):
        edges = sidecar("multi-edge-shared-marker")["edges"]
        for edge in edges:
            self.assertIsNone(edge["label"])
            self.assertIsNone(edge["label_unmeasured"])

    def test_explicit_size_node_label_is_unmeasured(self):
        nodes = sidecar("labels-node-overflow")["nodes"]
        self.assertIsNotNone(nodes["tiny"]["label_unmeasured"])
        self.assertIsNone(nodes["tiny"]["label"])
        self.assertIsNone(nodes["other"]["label_unmeasured"])

    def test_tampered_mask_makes_edge_label_unmeasured(self):
        broken = fixture_svg("labels-clean").replace(
            '<rect x="50" y="117"', '<rect x="150" y="117"'
        )
        _, payload = bake_sidecar(broken)
        moved = [e for e in payload["edges"] if e["label_unmeasured"] is not None]
        self.assertEqual(len(moved), 1)

    def test_edge_carries_flattened_path_polyline(self):
        for edge in sidecar("labels-clean")["edges"]:
            self.assertGreaterEqual(len(edge["points"]), 2)
            self.assertEqual(edge["points"][-1], edge["path_end"])


class SharedMarkerBakeTests(unittest.TestCase):
    def test_fixture_really_shares_one_marker_def(self):
        self.assertEqual(fixture_svg("multi-edge-shared-marker").count("<marker"), 1)

    def test_bake_resolves_shared_marker_document_wide(self):
        baked, edges = bake(fixture_svg("multi-edge-shared-marker"))
        self.assertNotIn("<marker", baked)
        self.assertNotIn("marker-end", baked)
        self.assertEqual(
            [(e["from"], e["to"]) for e in edges],
            [("a", "b"), ("b", "c"), ("a", "c")],
        )

    def test_shared_marker_tips_pass_arrow_direction(self):
        _, edges = bake(fixture_svg("multi-edge-shared-marker"))
        self.assertEqual(
            [row["status"] for row in arrow_check(edges)], ["pass", "pass", "pass"]
        )


class LabelContainmentTests(unittest.TestCase):
    def test_clean_diagram_passes(self):
        rows = label_check.check_label_containment(sidecar("labels-clean"))
        self.assertEqual(
            statuses(rows), {"spoke": "pass", "hub": "pass", "relay": "pass"}
        )

    def test_overflowing_label_fails_closed(self):
        rows = label_check.check_label_containment(sidecar("labels-node-overflow"))
        self.assertEqual(statuses(rows), {"tiny": "fail", "other": "pass"})
        (failure,) = [r for r in rows if r["id"] == "tiny"][0]["failures"]
        self.assertIn("unmeasured", failure)

    def test_label_pushed_under_the_padding_fails(self):
        payload = copy.deepcopy(sidecar("labels-clean"))
        label = payload["nodes"]["hub"]["label"]
        label["x"] += 10  # slides the right margin under the theme padding
        rows = label_check.check_label_containment(payload)
        self.assertEqual(statuses(rows)["hub"], "fail")

    def test_node_without_label_passes_vacuously(self):
        payload = copy.deepcopy(sidecar("labels-clean"))
        payload["nodes"]["relay"]["label"] = None
        rows = label_check.check_label_containment(payload)
        self.assertEqual(statuses(rows)["relay"], "pass")


class EdgeLabelCollisionTests(unittest.TestCase):
    def test_clean_diagram_passes(self):
        rows = label_check.check_edge_label_collision(sidecar("labels-clean"))
        self.assertEqual(
            statuses(rows), {"spoke->hub[0]": "pass", "hub->relay[0]": "pass"}
        )

    def test_label_into_node_border_fails_that_edge_only(self):
        rows = label_check.check_edge_label_collision(
            sidecar("labels-edge-node-collision")
        )
        self.assertEqual(statuses(rows)["a->b[0]"], "fail")
        self.assertEqual(statuses(rows)["a->d[0]"], "pass")
        self.assertEqual(statuses(rows)["d->b[0]"], "pass")
        failures = [r for r in rows if r["id"] == "a->b[0]"][0]["failures"]
        self.assertIn("label intersects node d", failures)

    def test_overlapping_labels_fail_both_edges(self):
        rows = label_check.check_edge_label_collision(sidecar("labels-overlap"))
        self.assertEqual(statuses(rows), {"a->b[0]": "fail", "a->b[1]": "fail"})
        failures = [r for r in rows if r["id"] == "a->b[0]"][0]["failures"]
        self.assertIn("label intersects label of edge a->b[1]", failures)

    def test_edge_through_bystander_node_fails(self):
        payload = sidecar("labels-edge-through-node")
        rows = label_check.check_edge_label_collision(payload)
        self.assertEqual(statuses(rows), {"a->b[0]": "fail"})
        self.assertEqual(
            [r["failures"] for r in rows],
            [["edge crosses non-endpoint node bystander"]],
        )
        # ... while the moved node's own containment still passes: only
        # the routing is at fault in this fixture.
        containment = label_check.check_label_containment(payload)
        self.assertTrue(all(r["status"] == "pass" for r in containment))

    def test_source_target_boundary_contact_is_allowed(self):
        # Every clean edge starts and ends ON its endpoint borders; none
        # of that may be reported as a crossing.
        rows = label_check.check_edge_label_collision(
            sidecar("multi-edge-shared-marker")
        )
        self.assertTrue(all(r["status"] == "pass" for r in rows))

    def test_unmeasured_label_anywhere_fails_labeled_edges_closed(self):
        rows = label_check.check_edge_label_collision(sidecar("labels-node-overflow"))
        self.assertEqual(statuses(rows), {"tiny->other[0]": "fail"})
        failures = rows[0]["failures"]
        self.assertTrue(any("failing closed" in f for f in failures))

    def test_missing_path_geometry_fails_closed(self):
        payload = copy.deepcopy(sidecar("labels-clean"))
        payload["edges"][0]["points"] = []
        rows = label_check.check_edge_label_collision(payload)
        self.assertEqual(statuses(rows)["spoke->hub[0]"], "fail")

    def test_combined_check_keys_match_the_prd_rows(self):
        result = label_check.check(sidecar("labels-clean"))
        self.assertEqual(set(result), {"label-containment", "edge-label-collision"})


class GeometryHelperTests(unittest.TestCase):
    def test_touching_boxes_do_not_intersect(self):
        a = {"x": 0, "y": 0, "w": 10, "h": 10}
        b = {"x": 10, "y": 0, "w": 10, "h": 10}
        self.assertFalse(label_check._boxes_overlap(a, b))
        self.assertTrue(label_check._boxes_overlap(a, {"x": 9, "y": 9, "w": 2, "h": 2}))

    def test_corner_graze_is_not_a_crossing(self):
        rect = {"x": 0, "y": 0, "w": 10, "h": 10}
        # Touches exactly the (0, 10) corner and nothing else.
        self.assertFalse(label_check._segment_in_rect((-5, 5), (5, 15), rect))
        self.assertTrue(label_check._segment_in_rect((-5, 5), (15, 5), rect))


if __name__ == "__main__":
    unittest.main()
