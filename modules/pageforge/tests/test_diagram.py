"""Tests for the D2 marker bake and arrow-direction check (C05)."""

import copy
import os
import unittest

from modules.pageforge.diagram.arrow_check import check, check_edge
from modules.pageforge.diagram.bake import BakeError, bake

FIXTURE = os.path.join(os.path.dirname(__file__), "fixtures", "d2-probe.svg")


def fixture_svg():
    with open(FIXTURE, encoding="utf-8") as fh:
        return fh.read()


class BakeTests(unittest.TestCase):
    def test_bake_removes_every_marker(self):
        baked, _ = bake(fixture_svg())
        self.assertNotIn("<marker", baked)
        self.assertNotIn("marker-end", baked)
        self.assertNotIn("marker-start", baked)

    def test_bake_adds_arrowhead_polygon_in_user_space(self):
        baked, edges = bake(fixture_svg())
        self.assertEqual(len(edges), 1)
        edge = edges[0]
        self.assertEqual((edge["from"], edge["to"]), ("spoke", "hub"))
        # Fixture: vertical edge from spoke (y 0..67) down to hub (y 188..255).
        # The visible apex must land essentially on the hub's top edge.
        self.assertAlmostEqual(edge["tip"][0], 88.0, places=1)
        self.assertAlmostEqual(edge["tip"][1], 187.5, places=1)
        self.assertEqual(len(edge["arrowhead"]), 3)

    def test_sidecar_carries_both_node_rects(self):
        _, edges = bake(fixture_svg())
        self.assertEqual(edges[0]["from_rect"]["h"], 67.0)
        self.assertEqual(edges[0]["to_rect"]["y"], 188.0)

    def test_unsupported_path_command_fails_closed(self):
        broken = fixture_svg().replace(
            "C 88 115.300003", "A 1 1 0 0 0 88 115.300003 C 88 115.3"
        )
        with self.assertRaises(BakeError):
            bake(broken)

    def test_missing_marker_fails_closed(self):
        broken = fixture_svg().replace(
            'marker-end="url(#mk-d2-860259683-3488378134)" ', ""
        )
        with self.assertRaises(BakeError):
            bake(broken)


class ArrowCheckTests(unittest.TestCase):
    def baked_edge(self):
        _, edges = bake(fixture_svg())
        return edges[0]

    def test_correct_edge_passes_all_three_conditions(self):
        self.assertEqual(check_edge(self.baked_edge()), [])
        rows = check([self.baked_edge()])
        self.assertEqual(rows[0]["status"], "pass")

    def test_reversed_drawing_fails(self):
        edge = self.baked_edge()
        reversed_edge = copy.deepcopy(edge)
        # Same declared topology, drawing points the other way.
        reversed_edge["tip"], reversed_edge["tail"] = edge["tail"], edge["tip"]
        failures = check_edge(reversed_edge)
        self.assertTrue(failures)
        self.assertEqual(check([reversed_edge])[0]["status"], "fail")

    def test_tip_short_of_target_fails(self):
        edge = copy.deepcopy(self.baked_edge())
        edge["tip"] = [edge["tip"][0], edge["tip"][1] - 10]  # 10pt short
        failures = check_edge(edge)
        self.assertTrue(any("target boundary" in f for f in failures))

    def test_source_target_mismatch_fails(self):
        # Drawing matches the rects but the declared endpoints are swapped:
        # the reversed-relative-to-source mutation from the corpus list.
        edge = copy.deepcopy(self.baked_edge())
        edge["from_rect"], edge["to_rect"] = edge["to_rect"], edge["from_rect"]
        self.assertTrue(check_edge(edge))

    def test_empty_edges_is_vacuous_pass(self):
        self.assertEqual(check([]), [])


if __name__ == "__main__":
    unittest.main()
