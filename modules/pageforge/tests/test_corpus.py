"""Defect-corpus tests (PageForge 2.0 PRD 6.4, card C07 / plan row 1a.4).

The corpus is fixture design ahead of the checker (C06): nothing here
renders a PDF or claims a checker run. What these tests do enforce:

- manifest.json covers every active PRD 6.1 fail id with at least one
  seeded fixture plus a fixed counterpart, and every referenced file
  exists;
- every spec-shaped fixture round-trips the C03 validator with its
  declared result (the claims defect is the one declared invalid);
- the four mutation generators in corpus/mutate.py are deterministic
  (same bytes twice) and match the manifest;
- the defects that are already decidable from declared text artifacts
  are proven: C05 arrow-direction on edges.json sidecars, the through-
  node edge crossing, and the declared-geometry arithmetic for
  collision, grid-of-boxes (row, column, unbordered), dominant-entry
  and alignment.

Stdlib only.
"""

import json
import math
import os
import unittest

from modules.pageforge.corpus import mutate
from modules.pageforge.diagram.arrow_check import check as arrow_check
from modules.pageforge.spec.collateral_spec import SpecError, structure_hash, validate

CORPUS_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "corpus")
PT_MM = 25.4 / 72.0
# 4 pt^2 as an area, in mm^2 (the PRD 6.1 collision tolerance).
FOUR_PT_SQ_MM2 = 4 * PT_MM**2

EXPECTED_FAIL_IDS = [
    "fonts-embedded",
    "pages",
    "overflow",
    "collision",
    "ink-outside-regions",
    "arrow-direction",
    "alignment",
    "contrast-tokens",
    "contrast-raster",
    "grid-of-boxes",
    "dominant-entry",
    "chrome",
    "edge-label-collision",
    "widow-orphan",
    "type-size",
    "claims",
    "pdf-meta",
]

GRID_FIXTURES = (
    "grid-of-boxes",
    "grid-of-boxes-unbordered-columns",
    "grid-of-boxes-unbordered-bands",
)

# The two-column template grid declared in seeded/alignment/defect.md
# (column edges in mm plus the 4 pt lattice).
TWO_COL_EDGES = (15.0, 100.0, 110.0, 195.0)


def _load_json(*parts):
    with open(os.path.join(CORPUS_DIR, *parts), encoding="utf-8") as fh:
        return json.load(fh)


def _load_spec(rel):
    with open(os.path.join(CORPUS_DIR, rel), encoding="utf-8") as fh:
        return json.load(fh)


def _assert_validates(testcase, spec, expected):
    if expected == "pass":
        try:
            validate(spec)
        except SpecError as err:
            testcase.fail(f"expected validate pass, got: {err}")
    else:
        testcase.assertRaises(SpecError, validate, spec)


def _regions_on(spec, page):
    return [r for r in spec["regions"] if r["box"]["page"] == page]


def _trio_share(spec, page):
    """PRD 6.1 grid-of-boxes: three near-equal regions sharing a row or column."""
    regs = _regions_on(spec, page)
    pt4 = 4 * PT_MM
    for i in range(len(regs)):
        for j in range(i + 1, len(regs)):
            for k in range(j + 1, len(regs)):
                trio = (regs[i], regs[j], regs[k])
                ws = [t["box"]["w"] for t in trio]
                hs = [t["box"]["h"] for t in trio]
                if max(ws) - min(ws) > 0.08 * max(ws):
                    continue
                if max(hs) - min(hs) > 0.08 * max(hs):
                    continue
                tops = [t["box"]["y"] for t in trio]
                lefts = [t["box"]["x"] for t in trio]
                if max(tops) - min(tops) <= pt4 or max(lefts) - min(lefts) <= pt4:
                    return True
    return False


def _intersection_mm2(a, b):
    w = min(a["x"] + a["w"], b["x"] + b["w"]) - max(a["x"], b["x"])
    h = min(a["y"] + a["h"], b["y"] + b["h"]) - max(a["y"], b["y"])
    return w * h if w > 0 and h > 0 else 0.0


def _max_pairwise_intersection(spec, page):
    regs = _regions_on(spec, page)
    worst = 0.0
    for i in range(len(regs)):
        for j in range(i + 1, len(regs)):
            worst = max(worst, _intersection_mm2(regs[i]["box"], regs[j]["box"]))
    return worst


def _dominant(spec, page):
    """PRD 6.1 dominant-entry clauses; usable area per seeded/.../defect.md."""
    areas = sorted(
        (r["box"]["w"] * r["box"]["h"] for r in _regions_on(spec, page)), reverse=True
    )
    if len(areas) < 2 or areas[0] >= 1.5 * areas[1]:
        return True
    usable = 180 * 267
    return any(
        r["kind"] == "entry" and r["box"]["w"] * r["box"]["h"] >= 0.25 * usable
        for r in _regions_on(spec, page)
    )


def _offgrid_edges(spec, col_edges):
    """(region id, edge) pairs farther than 0.75 pt from every grid line."""
    bad = []
    tol_mm = 0.75 * PT_MM
    for r in spec["regions"]:
        b = r["box"]
        for name, mm in (
            ("x", b["x"]),
            ("x+w", b["x"] + b["w"]),
            ("y", b["y"]),
            ("y+h", b["y"] + b["h"]),
        ):
            dists = [abs(mm - e) for e in col_edges]
            pt = mm / PT_MM
            frac = pt % 4.0
            dists.append(min(frac, 4.0 - frac) * PT_MM)
            if min(dists) > tol_mm:
                bad.append((r["id"], name))
    return bad


def _segment_hits_rect(tail, tip, rect):
    """Liang-Barsky: does the tail-to-tip segment intersect the axis-aligned rect?"""
    x0, y0 = tail
    x1, y1 = tip
    rx1 = rect["x"] + rect["w"]
    ry1 = rect["y"] + rect["h"]
    dx, dy = x1 - x0, y1 - y0
    t0, t1 = 0.0, 1.0
    for p, q in (
        (-dx, x0 - rect["x"]),
        (dx, rx1 - x0),
        (-dy, y0 - rect["y"]),
        (dy, ry1 - y0),
    ):
        if p == 0:
            if q < 0:
                return False
            continue
        r = q / p
        if p < 0:
            if r > t1:
                return False
            t0 = max(t0, r)
        else:
            if r < t0:
                return False
            t1 = min(t1, r)
    return True


def _node_rects(edges):
    rects = {}
    for e in edges:
        rects[e["from"]] = e["from_rect"]
        rects[e["to"]] = e["to_rect"]
    return rects


def _through_node_hits(edges):
    """(edge, node) pairs where a drawn edge crosses a non-endpoint node."""
    rects = _node_rects(edges)
    hits = []
    for e in edges:
        for node, rect in rects.items():
            if node in (e["from"], e["to"]):
                continue
            if _segment_hits_rect(e["tail"], e["tip"], rect):
                hits.append((f"{e['from']}->{e['to']}", node))
    return hits


def _boxes_by_id(spec):
    return {
        r["id"]: (
            r["kind"],
            r["box"]["x"],
            r["box"]["y"],
            r["box"]["w"],
            r["box"]["h"],
            r["box"]["page"],
        )
        for r in spec["regions"]
    }


MANIFEST = _load_json("manifest.json")


class ManifestTests(unittest.TestCase):
    def test_active_fail_ids_match_prd_6_1(self):
        self.assertEqual(sorted(MANIFEST["fail_ids_active"]), sorted(EXPECTED_FAIL_IDS))
        self.assertEqual(len(MANIFEST["fail_ids_active"]), 17)

    def test_every_active_fail_id_has_a_seeded_fixture_with_counterpart(self):
        for fail_id in EXPECTED_FAIL_IDS:
            entries = [
                f
                for f in MANIFEST["fixtures"]
                if f["kind"] == "seeded" and f["intended_fail_id"] == fail_id
            ]
            self.assertTrue(entries, f"no seeded fixture for {fail_id}")
            for fixture in entries:
                self.assertIn("spec", fixture["counterpart"], fail_id)
                self.assertTrue(
                    os.path.isfile(
                        os.path.join(CORPUS_DIR, fixture["counterpart"]["spec"])
                    ),
                    fixture["counterpart"]["spec"],
                )

    def test_every_manifest_path_exists(self):
        for fixture in MANIFEST["fixtures"]:
            for side_name in ("defect", "counterpart"):
                side = fixture.get(side_name)
                if not isinstance(side, dict):
                    continue
                for key in ("spec", "render_declaration", "sidecar"):
                    if key in side:
                        path = os.path.join(CORPUS_DIR, side[key])
                        self.assertTrue(os.path.isfile(path), side[key])

    def test_kinds_and_ids(self):
        seen = set()
        for fixture in MANIFEST["fixtures"]:
            self.assertIn(fixture["kind"], ("seeded", "mutation", "vision"))
            self.assertNotIn(fixture["id"], seen)
            seen.add(fixture["id"])
        self.assertEqual(
            len([f for f in MANIFEST["fixtures"] if f["kind"] == "seeded"]), 19
        )
        self.assertEqual(
            len([f for f in MANIFEST["fixtures"] if f["kind"] == "mutation"]), 4
        )
        self.assertEqual(
            len([f for f in MANIFEST["fixtures"] if f["kind"] == "vision"]), 2
        )

    def test_vision_entries_are_casey_label_placeholders(self):
        for fixture in MANIFEST["fixtures"]:
            if fixture["kind"] != "vision":
                continue
            self.assertTrue(fixture.get("needs_casey_label"), fixture["id"])
            # Vision rows target PRD 7.1 rubric ids, not section 6.1 fail ids.
            self.assertNotIn(fixture["intended_fail_id"], EXPECTED_FAIL_IDS)
            self.assertIsInstance(fixture["counterpart"], str)


class ValidatorRoundTripTests(unittest.TestCase):
    def test_every_spec_shaped_fixture_round_trips_with_declared_result(self):
        checked = 0
        for fixture in MANIFEST["fixtures"]:
            for side_name in ("defect", "counterpart"):
                side = fixture.get(side_name)
                if not isinstance(side, dict) or "spec" not in side:
                    continue
                spec = _load_spec(side["spec"])
                _assert_validates(self, spec, side.get("expected_validate", "pass"))
                checked += 1
        self.assertGreaterEqual(checked, 20)

    def test_claims_defect_is_declared_invalid_and_fixed_valid(self):
        defect = _load_spec("seeded/claims/spec.json")
        self.assertRaises(SpecError, validate, defect)
        validate(_load_spec("seeded/claims/fixed.json"))

    def test_no_fixture_declares_a_card_kind(self):
        kinds = set()
        for fixture in MANIFEST["fixtures"]:
            for side_name in ("defect", "counterpart"):
                side = fixture.get(side_name)
                if not isinstance(side, dict) or "spec" not in side:
                    continue
                for region in _load_spec(side["spec"])["regions"]:
                    kinds.add(region["kind"])
        self.assertNotIn("card", kinds)


class DeclaredGeometryTests(unittest.TestCase):
    """Arithmetic the fixtures declare and the C06 checker will re-derive."""

    def _seeded_sides(self, skip=()):
        for fixture in MANIFEST["fixtures"]:
            if fixture["kind"] != "seeded" or fixture["id"] in skip:
                continue
            for side_name in ("defect", "counterpart"):
                side = fixture[side_name]
                yield fixture["id"], side_name, _load_spec(side["spec"])

    def test_grid_trio_fires_on_defect_and_clears_on_fixed(self):
        for fixture in GRID_FIXTURES:
            defect = _load_spec(f"seeded/{fixture}/spec.json")
            fixed = _load_spec(f"seeded/{fixture}/fixed.json")
            self.assertTrue(any(_trio_share(defect, page) for page in (1, 2)), fixture)
            self.assertFalse(any(_trio_share(fixed, page) for page in (1, 2)), fixture)

    def test_no_other_seeded_fixture_trips_grid_of_boxes(self):
        for fid, side_name, spec in self._seeded_sides(skip=GRID_FIXTURES):
            for page in (1, 2):
                self.assertFalse(
                    _trio_share(spec, page), f"{fid}/{side_name} page {page}"
                )

    def test_collision_defect_overlaps_beyond_four_pt_squared(self):
        defect = _load_spec("seeded/collision/spec.json")
        fixed = _load_spec("seeded/collision/fixed.json")
        self.assertGreater(_max_pairwise_intersection(defect, 1), FOUR_PT_SQ_MM2)
        self.assertLessEqual(_max_pairwise_intersection(fixed, 1), FOUR_PT_SQ_MM2)

    def test_no_other_seeded_fixture_overlaps(self):
        for fid, side_name, spec in self._seeded_sides(skip=("collision",)):
            for page in (1, 2):
                worst = _max_pairwise_intersection(spec, page)
                self.assertLessEqual(
                    worst, FOUR_PT_SQ_MM2, f"{fid}/{side_name} page {page}"
                )

    def test_dominant_entry_defect_fails_both_clauses(self):
        defect = _load_spec("seeded/dominant-entry/spec.json")
        fixed = _load_spec("seeded/dominant-entry/fixed.json")
        self.assertFalse(_dominant(defect, 1))
        self.assertTrue(_dominant(fixed, 1))
        for page in (1, 2):
            self.assertTrue(_dominant(fixed, page))

    def test_no_other_seeded_fixture_trips_dominant_entry(self):
        for fid, side_name, spec in self._seeded_sides(skip=("dominant-entry",)):
            for page in (1, 2):
                self.assertTrue(_dominant(spec, page), f"{fid}/{side_name} page {page}")

    def test_alignment_defect_off_grid_fixed_on_grid(self):
        defect = _load_spec("seeded/alignment/spec.json")
        fixed = _load_spec("seeded/alignment/fixed.json")
        self.assertEqual(
            _offgrid_edges(defect, TWO_COL_EDGES),
            [("support", "y"), ("support", "y+h")],
        )
        self.assertEqual(_offgrid_edges(fixed, TWO_COL_EDGES), [])


class SidecarTests(unittest.TestCase):
    def test_arrow_direction_defect_fails_exactly_one_edge(self):
        rows = arrow_check(_load_json("seeded", "arrow-direction", "edges.json"))
        self.assertEqual([r["status"] for r in rows], ["pass", "fail"])
        self.assertEqual(rows[1]["id"], "hub->audit")

    def test_arrow_direction_fixed_passes(self):
        rows = arrow_check(_load_json("seeded", "arrow-direction", "edges-fixed.json"))
        self.assertTrue(all(r["status"] == "pass" for r in rows), rows)

    def test_arrow_direction_fixture_causes_no_through_node_hits(self):
        for name in ("edges.json", "edges-fixed.json"):
            self.assertEqual(
                _through_node_hits(_load_json("seeded", "arrow-direction", name)), []
            )

    def test_edge_label_collision_defect_crosses_exactly_one_non_endpoint_node(self):
        edges = _load_json("seeded", "edge-label-collision", "edges.json")
        # Its own defect only: every edge passes arrow-direction.
        rows = arrow_check(edges)
        self.assertTrue(all(r["status"] == "pass" for r in rows), rows)
        self.assertEqual(_through_node_hits(edges), [("spoke->audit", "hub")])

    def test_edge_label_collision_fixed_clears(self):
        edges = _load_json("seeded", "edge-label-collision", "edges-fixed.json")
        self.assertTrue(all(r["status"] == "pass" for r in arrow_check(edges)))
        self.assertEqual(_through_node_hits(edges), [])


class SingleDeltaTests(unittest.TestCase):
    """Each seeded pair differs by exactly its defect, nothing else."""

    @staticmethod
    def _region(spec, rid):
        return [r for r in spec["regions"] if r["id"] == rid][0]

    def test_overflow_pair_differs_only_in_copy(self):
        defect = _load_spec("seeded/overflow/spec.json")
        fixed = _load_spec("seeded/overflow/fixed.json")
        self.assertEqual(_boxes_by_id(defect), _boxes_by_id(fixed))
        dt = self._region(defect, "support")["text"]
        ft = self._region(fixed, "support")["text"]
        self.assertGreater(len(dt), 2 * len(ft))

    def test_alignment_pair_differs_only_by_six_pt(self):
        defect = _load_spec("seeded/alignment/spec.json")
        fixed = _load_spec("seeded/alignment/fixed.json")
        db, fb = _boxes_by_id(defect), _boxes_by_id(fixed)
        self.assertEqual(db.keys(), fb.keys())
        for rid in db:
            if rid == "support":
                continue
            self.assertEqual(db[rid], fb[rid])
        delta = db["support"][2] - fb["support"][2]
        self.assertAlmostEqual(delta / PT_MM, 6.0, places=2)

    def test_collision_pair_differs_only_in_support_y(self):
        defect = _load_spec("seeded/collision/spec.json")
        fixed = _load_spec("seeded/collision/fixed.json")
        db, fb = _boxes_by_id(defect), _boxes_by_id(fixed)
        for rid in db:
            if rid == "support":
                continue
            self.assertEqual(db[rid], fb[rid])
        self.assertNotEqual(db["support"][2], fb["support"][2])

    def test_claims_pair_differs_only_in_source(self):
        defect = _load_spec("seeded/claims/spec.json")
        fixed = _load_spec("seeded/claims/fixed.json")
        self.assertNotIn("source", self._region(defect, "big-number"))
        self.assertIn("source", self._region(fixed, "big-number"))
        self.assertEqual(_boxes_by_id(defect), _boxes_by_id(fixed))

    def test_ink_outside_fixed_only_adds_the_credit_region(self):
        defect = _load_spec("seeded/ink-outside-regions/spec.json")
        fixed = _load_spec("seeded/ink-outside-regions/fixed.json")
        self.assertEqual(
            _boxes_by_id(defect).keys() | {"photo-credit"}, _boxes_by_id(fixed).keys()
        )
        credit = self._region(fixed, "photo-credit")
        self.assertEqual(credit["box"]["page"], 2)

    def test_grid_pairs_differ_only_in_the_third_region_height(self):
        for fixture, rid in (
            ("grid-of-boxes", "col-c"),
            ("grid-of-boxes-unbordered-columns", "col-c"),
            ("grid-of-boxes-unbordered-bands", "band-c"),
        ):
            defect = _load_spec(f"seeded/{fixture}/spec.json")
            fixed = _load_spec(f"seeded/{fixture}/fixed.json")
            db, fb = _boxes_by_id(defect), _boxes_by_id(fixed)
            for key in db:
                if key == rid:
                    self.assertEqual(db[key][:4], fb[key][:4])  # kind, x, y, w
                    self.assertNotEqual(db[key][4], fb[key][4])  # h
                else:
                    self.assertEqual(db[key], fb[key])


class MutationTests(unittest.TestCase):
    def test_generators_are_deterministic(self):
        for name, func in sorted(mutate.MUTATIONS.items()):
            self.assertEqual(func(), func(), name)
        self.assertEqual(mutate.golden_spec_bytes(), mutate.golden_spec_bytes())
        self.assertEqual(mutate.golden_edges_bytes(), mutate.golden_edges_bytes())

    def test_mutations_differ_from_their_golden(self):
        for name in ("copy-growth", "region-nudge"):
            self.assertNotEqual(
                mutate.MUTATIONS[name](), mutate.golden_spec_bytes(), name
            )
        self.assertNotEqual(mutate.mutate_edge_reversal(), mutate.golden_edges_bytes())
        self.assertNotEqual(mutate.mutate_contrast_swap(), mutate.golden_spec_bytes())

    def test_manifest_mutation_entries_match_the_registry(self):
        entries = [f for f in MANIFEST["fixtures"] if f["kind"] == "mutation"]
        self.assertEqual(len(entries), 4)
        for fixture in entries:
            self.assertIn(fixture["generator"], mutate.MUTATIONS)
            self.assertEqual(
                mutate.INTENDED_FAIL_IDS[fixture["generator"]],
                fixture["intended_fail_id"],
            )

    def test_golden_spec_validates_and_passes_declared_geometry(self):
        spec = json.loads(mutate.golden_spec_bytes())
        validate(spec)
        for page in (1, 2):
            self.assertFalse(_trio_share(spec, page))
            self.assertTrue(_dominant(spec, page))
            self.assertLessEqual(_max_pairwise_intersection(spec, page), FOUR_PT_SQ_MM2)
        self.assertEqual(_offgrid_edges(spec, TWO_COL_EDGES), [])

    def test_golden_edges_pass_arrow_check_and_clear_through_nodes(self):
        edges = json.loads(mutate.golden_edges_bytes())
        self.assertTrue(all(r["status"] == "pass" for r in arrow_check(edges)))
        self.assertEqual(_through_node_hits(edges), [])

    def test_copy_growth_is_exactly_a_fifth_longer_and_copy_only(self):
        golden = json.loads(mutate.golden_spec_bytes())
        grown = json.loads(mutate.mutate_copy_growth())
        validate(grown)
        base = [r for r in golden["regions"] if r["id"] == "support"][0]["text"]
        text = [r for r in grown["regions"] if r["id"] == "support"][0]["text"]
        self.assertEqual(len(text), len(base) + math.ceil(len(base) / 5))
        self.assertGreater(len(text), len(base))
        self.assertEqual(structure_hash(grown), structure_hash(golden))

    def test_region_nudge_moves_six_pt_and_breaks_the_structure_hash(self):
        golden = json.loads(mutate.golden_spec_bytes())
        nudged = json.loads(mutate.mutate_region_nudge())
        validate(nudged)
        gbox = [r for r in golden["regions"] if r["id"] == "support"][0]["box"]
        nbox = [r for r in nudged["regions"] if r["id"] == "support"][0]["box"]
        self.assertAlmostEqual((nbox["y"] - gbox["y"]) / PT_MM, 6.0, places=2)
        self.assertNotEqual(structure_hash(nudged), structure_hash(golden))
        self.assertEqual(
            _offgrid_edges(nudged, TWO_COL_EDGES),
            [("support", "y"), ("support", "y+h")],
        )

    def test_edge_reversal_fails_only_the_reversed_edge(self):
        rows = arrow_check(json.loads(mutate.mutate_edge_reversal()))
        self.assertEqual([r["status"] for r in rows], ["pass", "fail"])
        self.assertEqual(rows[1]["id"], "hub->audit")

    def test_contrast_swap_declares_the_forbidden_pair(self):
        decl = json.loads(mutate.mutate_contrast_swap())
        self.assertEqual(decl["region"], "hero")
        self.assertEqual(
            decl["render_overrides"], {"text_color": "gold", "background": "paper"}
        )
        self.assertEqual(decl["intended_fail_id"], "contrast-tokens")


if __name__ == "__main__":
    unittest.main()
