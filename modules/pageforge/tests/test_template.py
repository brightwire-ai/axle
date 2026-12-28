"""Tests for the brochure/spread template and the declared-geometry checks (C04)."""

import copy
import json
import pathlib
import unittest

from modules.pageforge.checker import declared
from modules.pageforge.spec.collateral_spec import structure_hash, validate
from modules.pageforge.template import spread

WIREFRAMES = pathlib.Path(__file__).resolve().parents[1] / "wireframes"
SPEC_FILES = [
    WIREFRAMES / "wf-type-led.json",
    WIREFRAMES / "wf-diagram-led.json",
    WIREFRAMES / "wf-editorial-proof-led.json",
]


def _load(path):
    return json.loads(path.read_text(encoding="utf-8"))


class TemplateGridTest(unittest.TestCase):
    def test_column_geometry_covers_content_width(self):
        self.assertAlmostEqual(
            spread.col_right(spread.N_COLS - 1), spread.PAGE_W - spread.MARGIN, places=2
        )

    def test_grid_lines_are_column_edges(self):
        lines = spread.grid_lines_x()
        self.assertEqual(len(lines), 2 * spread.N_COLS)
        self.assertEqual(lines[0], spread.MARGIN)


class WireframeSpecsTest(unittest.TestCase):
    def test_specs_validate_and_hashes_are_distinct(self):
        hashes = set()
        for path in SPEC_FILES:
            spec = _load(path)
            validate(spec)
            hashes.add(structure_hash(spec))
        self.assertEqual(len(hashes), len(SPEC_FILES))

    def test_every_region_is_placeholder(self):
        for path in SPEC_FILES:
            for region in _load(path)["regions"]:
                self.assertTrue(region["placeholder"], f"{path.name}:{region['id']}")

    def test_declared_rows_green_for_all_candidates(self):
        for path in SPEC_FILES:
            spec = _load(path)
            rows = declared.run_declared(spec, diagram_label_pt=8.5)
            fails = [r for r in rows if r["status"] == "fail"]
            self.assertEqual(fails, [], f"{path.name}: {fails}")

    def test_copy_change_keeps_structure_hash_box_change_breaks_it(self):
        spec = _load(SPEC_FILES[0])
        base = structure_hash(spec)
        edited = copy.deepcopy(spec)
        edited["regions"][0]["text"] = "Different placeholder words."
        self.assertEqual(structure_hash(edited), base)
        moved = copy.deepcopy(spec)
        moved["regions"][0]["box"]["w"] += 4
        self.assertNotEqual(structure_hash(moved), base)


class GenerateTest(unittest.TestCase):
    def test_generate_emits_metadata_and_chrome_on_page_2_only(self):
        spec = _load(SPEC_FILES[0])
        src = spread.generate(spec)
        for region in spec["regions"]:
            self.assertIn(f"<region-{region['id']}>", src)
        self.assertIn("<template-grid>", src)
        page1, page2 = src.split("#pagebreak()")
        self.assertIn("chrome-folio", page2)
        self.assertNotIn("chrome-folio", page1)

    def test_diagram_without_asset_fails_closed(self):
        spec = _load(SPEC_FILES[1])
        with self.assertRaises(ValueError):
            spread.generate(spec, assets={})

    def test_wrong_template_id_is_refused(self):
        spec = copy.deepcopy(_load(SPEC_FILES[0]))
        spec["template"] = "something/else"
        with self.assertRaises(ValueError):
            spread.generate(spec)


class DeclaredChecksFailureModesTest(unittest.TestCase):
    def _base(self):
        return _load(SPEC_FILES[0])

    def test_overlapping_regions_fail_collision(self):
        spec = self._base()
        a = copy.deepcopy(spec["regions"][1])
        a["id"] = "entry-copy"
        spec["regions"].append(a)
        rows = declared.check_collision_declared(spec)
        self.assertEqual(rows[0]["status"], "fail")

    def test_off_grid_edge_fails_alignment(self):
        spec = self._base()
        spec["regions"][1]["box"]["x"] += 2.0
        rows = declared.check_alignment(spec)
        self.assertTrue(any(r["status"] == "fail" for r in rows))

    def test_three_equal_cards_fail_grid_of_boxes(self):
        spec = self._base()
        for i, x in enumerate((40, 215.76, 391.52)):
            spec["regions"].append(
                {
                    "id": f"card-{i}",
                    "kind": "support",
                    "box": {"x": x, "y": 600, "w": 163.76, "h": 80, "page": 1},
                    "text": "card",
                    "placeholder": True,
                }
            )
        rows = declared.check_grid_of_boxes(spec)
        self.assertEqual(rows[0]["status"], "fail")

    def test_unmeasured_diagram_label_fails_type_size(self):
        spec = _load(SPEC_FILES[1])
        rows = declared.check_type_size(spec, diagram_label_pt=None)
        self.assertTrue(any(r["status"] == "fail" for r in rows))

    def test_forbidden_pair_detected(self):
        self.assertLess(declared.contrast_ratio("#fdc65c", "#ffffff"), 4.5)
        spec = self._base()
        rows = declared.check_contrast_tokens(spec, background="#ffffff")
        self.assertTrue(all(r["status"] == "pass" for r in rows))

    def test_unmeasured_rows_are_never_pass(self):
        for row in declared.unmeasured_rows():
            self.assertEqual(row["status"], "unmeasured")


if __name__ == "__main__":
    unittest.main()
