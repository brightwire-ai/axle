"""C06 checker tests (PRD 6.1/6.2).

Two layers:

- Real-artifact tests (card VERIFY): the three committed C04 wireframe
  candidates run through the FULL pipeline — every one of the 17 PRD
  6.1 ids gets a row measured from a committed PDF/typ artifact — plus
  the committed defect fixtures under tests/fixtures/checker/, which
  must FAIL for the right reason, including with all template metadata
  stripped (independence, PRD section 6). These need the pinned local
  toolchain (typst + poppler) and are skipped where it is absent; the
  hub CI python jobs do not carry the toolchain, the hub-admin VERIFY
  run does.
- Pure-Python fail-closed tests: no subprocess, always run.
"""

from __future__ import annotations

import pathlib
import shutil
import tempfile
import unittest

from modules.pageforge.checker import measured, meta, pdftext, raster
from modules.pageforge.checker import run as checker_run

PKG = pathlib.Path(__file__).resolve().parents[1]
FIXTURES = PKG / "tests" / "fixtures" / "checker"
WIREFRAMES = PKG / "wireframes"
OUT = WIREFRAMES / "out"

TOOLS = ("typst", "pdftotext", "pdftoppm", "pdffonts", "pdfinfo")
HAVE_TOOLCHAIN = all(shutil.which(t) for t in TOOLS)
ROW_KEYS = {"id", "page", "region", "status", "measured"}
STATUSES = {"pass", "warn", "fail"}


def fixture_pipeline(name, strip_metadata=False):
    """Run the measurement stages on a committed fixture pair.

    Returns (meta_data, words, rasters, typ_source). The rasters are
    decoded into memory, so the temporary PNG dir does not outlive this
    call.
    """
    typ = FIXTURES / f"{name}.typ"
    pdf = FIXTURES / f"{name}.pdf"
    meta_data = meta.extract(typ)
    if strip_metadata:
        meta_data = {"grid": None, "regions": [], "measured": {}}
    pages = pdftext.extract(pdf)
    with tempfile.TemporaryDirectory(prefix="pageforge-test-") as tmp:
        tmp = pathlib.Path(tmp)
        plate_pdf = raster.make_plate_pdf(typ, tmp / "plate.pdf")
        full = raster.rasterize(pdf, tmp, "full")
        plate = raster.rasterize(plate_pdf, tmp, "plate")
        rasters = {n: raster.PageRaster(p, plate[n]) for n, p in full.items()}
    words = measured.assign_words(meta_data["regions"], pages)
    measured.analyze_ink(words, rasters)
    return meta_data, words, rasters, typ.read_text(encoding="utf-8")


@unittest.skipUnless(HAVE_TOOLCHAIN, "pinned toolchain (typst+poppler) not on PATH")
class FullArtifactRows(unittest.TestCase):
    """Card VERIFY: every PRD 6.1 row measured against a real committed
    artifact, rows carry page / region id / measured value."""

    def run_candidate(self, name, edges=None):
        spec, mode, rows = checker_run.check_artifact(
            WIREFRAMES / f"wf-{name}.json",
            OUT / f"{name}.pdf",
            OUT / f"{name}.typ",
            edges_path=edges,
        )
        self.assertEqual(mode, "wireframe")
        ids = {r["id"] for r in rows}
        self.assertEqual(ids, set(checker_run.PRD_61_ROWS), name)
        for row in rows:
            self.assertEqual(ROW_KEYS, set(row), row)
            self.assertIn(row["status"], STATUSES, row)
            self.assertTrue(str(row["measured"]).strip(), row)
        fails = [r for r in rows if r["status"] == "fail"]
        self.assertEqual(fails, [], f"{name}: unexpected fails")
        return rows

    def test_type_led_all_17_rows_green(self):
        self.run_candidate("type-led")

    def test_editorial_proof_led_all_17_rows_green(self):
        self.run_candidate("editorial-proof-led")

    def test_diagram_led_green_including_sidecar_rows(self):
        rows = self.run_candidate("diagram-led", edges=OUT / "diagram-led-edges.json")
        by_id = {r["id"]: r for r in rows}
        self.assertIn("edges checked", by_id["arrow-direction"]["measured"])
        self.assertIn("edges", by_id["edge-label-collision"]["measured"])


@unittest.skipUnless(HAVE_TOOLCHAIN, "pinned toolchain (typst+poppler) not on PATH")
class FixtureDefects(unittest.TestCase):
    """Committed defect fixtures fail for the declared reason; the clean
    counterpart passes; failures survive metadata stripping (PRD 6
    independence)."""

    def test_clean_fixture_passes_containment_and_collision(self):
        meta_data, words, rasters, _src = fixture_pipeline("clean")
        ink_rows = measured.check_ink_outside(words, meta_data["regions"], rasters)
        self.assertEqual([r["status"] for r in ink_rows], ["pass"], ink_rows)
        col_rows = measured.check_collision_ink(words, rasters)
        self.assertEqual([r["status"] for r in col_rows], ["pass"], col_rows)

    def test_stray_text_fails_ink_outside(self):
        meta_data, words, rasters, _src = fixture_pipeline("ink-outside")
        rows = measured.check_ink_outside(words, meta_data["regions"], rasters)
        fails = [r for r in rows if r["status"] == "fail"]
        self.assertTrue(fails, rows)
        self.assertTrue(
            any("outside every declared region" in r["measured"] for r in fails)
            or any("outside declared regions" in r["measured"] for r in fails),
            fails,
        )

    def test_collision_fixture_fails_glyph_stroke_and_glyph_glyph(self):
        meta_data, words, rasters, _src = fixture_pipeline("collide")
        rows = measured.check_collision_ink(words, rasters)
        fails = [r for r in rows if r["status"] == "fail"]
        self.assertTrue(any("non-text" in r["measured"] for r in fails), rows)
        self.assertTrue(any("intersect" in r["measured"] for r in fails), rows)

    def test_independence_stripped_artifact_fails_closed(self):
        # the committed artifact itself carries zero region metadata
        meta_data, words, rasters, src = fixture_pipeline("ink-outside-stripped")
        self.assertEqual(meta_data["regions"], [])
        rows = measured.check_ink_outside(words, meta_data["regions"], rasters)
        word_fails = [
            r for r in rows if "outside every declared region" in r["measured"]
        ]
        self.assertEqual(len(word_fails), len(words), rows)
        overflow = measured.check_overflow(meta_data, src)
        self.assertEqual([r["status"] for r in overflow], ["fail"], overflow)

    def test_independence_collision_fails_with_metadata_stripped(self):
        _meta, words, rasters, _src = fixture_pipeline("collide", strip_metadata=True)
        rows = measured.check_ink_outside(words, [], rasters)
        self.assertTrue(rows)
        self.assertTrue(all(r["status"] == "fail" for r in rows), rows)

    def test_fixture_pdf_fail_paths_fonts_pages_meta(self):
        pdf = FIXTURES / "clean.pdf"
        # fixture uses the typst default face, not embedded-kit Manrope
        (font_row,) = measured.check_fonts_embedded(pdf)
        self.assertEqual(font_row["status"], "fail")
        (page_row,) = measured.check_pages(pdf, 2)
        self.assertEqual(page_row["status"], "fail")
        (page_ok,) = measured.check_pages(pdf, 1)
        self.assertEqual(page_ok["status"], "pass")
        (meta_row,) = measured.check_pdf_meta(pdf)
        self.assertEqual(meta_row["status"], "fail")  # no Title on the fixture


class FailClosedPure(unittest.TestCase):
    """Fail-closed behavior that needs no toolchain."""

    def test_overflow_measured_vs_box(self):
        meta_data = {
            "grid": None,
            "regions": [
                {
                    "region": "a",
                    "kind": "support",
                    "box": {"x": 0, "y": 0, "w": 100, "h": 40, "page": 1},
                },
                {
                    "region": "b",
                    "kind": "support",
                    "box": {"x": 0, "y": 50, "w": 100, "h": 40, "page": 1},
                },
                {
                    "region": "c",
                    "kind": "support",
                    "box": {"x": 0, "y": 100, "w": 100, "h": 40, "page": 1},
                },
            ],
            "measured": {
                "a": {"w": 99.0, "h": 39.0, "page": 1},
                "b": {"w": 99.0, "h": 61.5, "page": 1},
            },
        }
        rows = {
            r["region"]: r for r in measured.check_overflow(meta_data, "clip: false")
        }
        self.assertEqual(rows["a"]["status"], "pass")
        self.assertEqual(rows["b"]["status"], "fail")  # taller than its box
        self.assertEqual(rows["c"]["status"], "fail")  # no measurement: closed

    def test_overflow_refuses_clip_true(self):
        meta_data = {"grid": None, "regions": [], "measured": {}}
        rows = measured.check_overflow(meta_data, "block(clip: true)")
        self.assertTrue(any("clip: true" in r["measured"] for r in rows))
        self.assertTrue(all(r["status"] == "fail" for r in rows))

    def test_diagram_rows_fail_closed_without_sidecar(self):
        spec = {
            "regions": [
                {
                    "id": "d",
                    "kind": "diagram",
                    "box": {"x": 0, "y": 0, "w": 10, "h": 10, "page": 1},
                }
            ],
            "diagram": {"edges": [1, 2]},
        }
        rows = {r["id"]: r for r in measured.check_diagram_rows(spec, None)}
        self.assertEqual(rows["arrow-direction"]["status"], "fail")
        self.assertEqual(rows["edge-label-collision"]["status"], "fail")

    def test_diagram_rows_pre_c05_list_sidecar_fails_label_row(self):
        spec = {
            "regions": [
                {
                    "id": "d",
                    "kind": "diagram",
                    "box": {"x": 0, "y": 0, "w": 10, "h": 10, "page": 1},
                }
            ],
            "diagram": {"edges": []},
        }
        rows = {r["id"]: r for r in measured.check_diagram_rows(spec, [])}
        self.assertEqual(rows["edge-label-collision"]["status"], "fail")
        self.assertIn("pre-C05", rows["edge-label-collision"]["measured"])

    def test_claims_placeholders_legal_only_on_wireframe(self):
        spec = {"regions": [{"id": "s", "kind": "stat", "placeholder": True}]}
        (wf_row,) = measured.check_claims(spec, "wireframe")
        self.assertEqual(wf_row["status"], "pass")
        content_rows = measured.check_claims(spec, "content")
        self.assertTrue(all(r["status"] == "fail" for r in content_rows))

    def test_widow_and_orphan_heuristics(self):
        def line(y0, y1, x0=10.0):
            return {"box": {"x0": x0, "y0": y0, "x1": x0 + 90, "y1": y1}}

        def block(lines, x0=10.0):
            return {
                "box": {
                    "x0": x0,
                    "y0": min(line["box"]["y0"] for line in lines),
                    "x1": x0 + 90,
                    "y1": max(line["box"]["y1"] for line in lines),
                },
                "lines": [dict(line, words=[]) for line in lines],
            }

        para = block([line(700, 712), line(714, 726)])
        widow = block([line(40, 52)])
        pages = [
            {"number": 1, "blocks": [para]},
            {"number": 2, "blocks": [widow, block([line(80, 92), line(94, 106)])]},
        ]
        rows = measured.check_widow_orphan(pages)
        self.assertTrue(
            any(r["status"] == "fail" and "widow" in r["measured"] for r in rows)
        )

        body = block([line(40, 50), line(52, 62), line(64, 74)])
        heading = block([line(700, 718)])  # 1.8x the body line height
        pages = [
            {"number": 1, "blocks": [body, heading]},
            {"number": 2, "blocks": [block([line(40, 50), line(52, 62)])]},
        ]
        rows = measured.check_widow_orphan(pages)
        self.assertTrue(
            any(r["status"] == "fail" and "orphan" in r["measured"] for r in rows)
        )

    def test_prd_61_row_list_is_the_17_card_rows(self):
        self.assertEqual(len(checker_run.PRD_61_ROWS), 17)
        self.assertEqual(len(set(checker_run.PRD_61_ROWS)), 17)


if __name__ == "__main__":
    unittest.main()
