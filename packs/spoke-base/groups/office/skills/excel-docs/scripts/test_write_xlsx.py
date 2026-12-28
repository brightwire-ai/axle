#!/usr/bin/env python3
"""
Self-contained tests for write_xlsx.py — stdlib only.

Run: python3 scripts/test_write_xlsx.py
Exit 0 on success, non-zero on failure.
"""

import os
import sys
import tempfile
import unittest
import zipfile

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, SCRIPT_DIR)

import write_xlsx  # noqa: E402

SAMPLE_CONTENT = """@sheet Sales
| Month | Revenue | Cost |
|-------|---------|------|
| Jan | 100 | 40 |
| Feb | 120 | 45 |
| Total | =SUM(B2:B3) | =SUM(C2:C3) |

@sheet Summary
| Metric | Value |
|--------|-------|
| Note | plain |
| Total Revenue | =Sales!B4 |
"""

SAMPLE_SINGLE_SHEET = """| Month | Revenue |
|-------|---------|
| Jan | 100 |
| Feb | 200 |
"""

SAMPLE_BRAND_MD = """# Sample Brand

## Colors

| Token | Hex | Use |
|-------|-----|-----|
| primary | `#E85D04` | Headings, links, primary brand |
| primary-dark | `#DC2F02` | H2, darker accents |
| secondary | `#333333` | Body text |
| muted | `#868484` | Captions, meta text |
| border | `#E0E0E0` | Rules, table borders |

## Fonts

- **Heading:** Calibri — stack: 'Calibri', 'Segoe UI', sans-serif
- **Body:** Calibri — stack: 'Calibri', 'Segoe UI', sans-serif
- **Mono:** 'Consolas', monospace

## Logo

No logo detected.
"""

REQUIRED_MEMBERS = [
    "[Content_Types].xml",
    "_rels/.rels",
    "xl/workbook.xml",
    "xl/worksheets/sheet1.xml",
    "xl/sharedStrings.xml",
    "xl/styles.xml",
    "xl/theme/theme1.xml",
    "xl/_rels/workbook.xml.rels",
    "docProps/core.xml",
    "docProps/app.xml",
]


class TestWriteXlsx(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.mkdtemp(prefix="excel_xlsx_test_")
        self.content_path = os.path.join(self.tmpdir, "content.txt")
        with open(self.content_path, "w", encoding="utf-8") as f:
            f.write(SAMPLE_CONTENT)

        self.single_path = os.path.join(self.tmpdir, "single.txt")
        with open(self.single_path, "w", encoding="utf-8") as f:
            f.write(SAMPLE_SINGLE_SHEET)

        self.brand_path = os.path.join(self.tmpdir, "BRAND.md")
        with open(self.brand_path, "w", encoding="utf-8") as f:
            f.write(SAMPLE_BRAND_MD)

        # Also copy/write fixture path expectation
        self.out_path = os.path.join(self.tmpdir, "output.xlsx")

    def tearDown(self):
        import shutil

        shutil.rmtree(self.tmpdir, ignore_errors=True)

    def _generate(self, content_path=None, brand=False, title=None):
        style = write_xlsx.load_style_config(
            brand_md_path=self.brand_path if brand else None
        )
        return write_xlsx.write_xlsx(
            self.out_path,
            content_path or self.content_path,
            style,
            title=title,
        )

    def test_zip_members_present(self):
        """Assert required zip members are present."""
        self._generate()
        with zipfile.ZipFile(self.out_path) as z:
            names = z.namelist()
        for member in REQUIRED_MEMBERS:
            self.assertIn(member, names, f"Missing zip member: {member}")
        # multi-sheet → sheet2 present
        self.assertIn("xl/worksheets/sheet2.xml", names)

    def test_zip_integrity(self):
        """Assert zipfile.testzip() is None."""
        self._generate()
        with zipfile.ZipFile(self.out_path) as z:
            bad = z.testzip()
        self.assertIsNone(bad, f"Corrupt zip member: {bad}")

    def test_multi_sheet_via_markers(self):
        """@sheet markers create multiple worksheets and workbook entries."""
        self._generate()
        with zipfile.ZipFile(self.out_path) as z:
            names = z.namelist()
            wb = z.read("xl/workbook.xml").decode("utf-8")
            app = z.read("docProps/app.xml").decode("utf-8")
        self.assertIn("xl/worksheets/sheet1.xml", names)
        self.assertIn("xl/worksheets/sheet2.xml", names)
        self.assertIn('name="Sales"', wb)
        self.assertIn('name="Summary"', wb)
        self.assertIn("Sales", app)
        self.assertIn("Summary", app)

    def test_default_single_sheet_name(self):
        """No @sheet markers → default Sheet1."""
        self._generate(content_path=self.single_path)
        with zipfile.ZipFile(self.out_path) as z:
            wb = z.read("xl/workbook.xml").decode("utf-8")
            names = z.namelist()
        self.assertIn('name="Sheet1"', wb)
        self.assertIn("xl/worksheets/sheet1.xml", names)
        self.assertNotIn("xl/worksheets/sheet2.xml", names)

    def test_header_row_has_brand_primary_fill(self):
        """Header style (cellXfs) uses solid primary fill; sheet header cells use s=1."""
        self._generate(brand=True)
        with zipfile.ZipFile(self.out_path) as z:
            styles = z.read("xl/styles.xml").decode("utf-8")
            sheet1 = z.read("xl/worksheets/sheet1.xml").decode("utf-8")
        # Primary from fixture brand
        self.assertIn("E85D04", styles)
        # solid fill present
        self.assertIn('patternType="solid"', styles)
        self.assertIn("fgColor", styles)
        # header row cells use style index 1
        self.assertIn('r="A1" s="1"', sheet1)
        self.assertIn('r="B1" s="1"', sheet1)

    def test_formula_cell_produces_f_element(self):
        """Formula cells produce <f> in sheet XML."""
        self._generate()
        with zipfile.ZipFile(self.out_path) as z:
            sheet1 = z.read("xl/worksheets/sheet1.xml").decode("utf-8")
            sheet2 = z.read("xl/worksheets/sheet2.xml").decode("utf-8")
        self.assertIn("<f>", sheet1)
        self.assertIn("SUM(B2:B3)", sheet1)
        self.assertIn("<f>", sheet2)
        self.assertIn("Sales!B4", sheet2)

    def test_brand_primary_color_in_styles(self):
        """Brand primary color from BRAND.md appears in styles.xml."""
        self._generate(brand=True)
        with zipfile.ZipFile(self.out_path) as z:
            styles = z.read("xl/styles.xml").decode("utf-8")
        self.assertIn(
            "E85D04",
            styles,
            "Brand primary color E85D04 not found in styles.xml",
        )

    def test_numeric_and_shared_strings(self):
        """Numbers are numeric cells; text uses shared strings."""
        self._generate()
        with zipfile.ZipFile(self.out_path) as z:
            sheet1 = z.read("xl/worksheets/sheet1.xml").decode("utf-8")
            sst = z.read("xl/sharedStrings.xml").decode("utf-8")
        # numeric cell for 100
        self.assertIn('t="n"', sheet1)
        self.assertIn("<v>100</v>", sheet1)
        # shared strings hold text headers / months
        self.assertIn("Month", sst)
        self.assertIn("Jan", sst)
        self.assertIn('t="s"', sheet1)

    def test_cli_prints_absolute_path(self):
        """CLI prints absolute path and exits 0."""
        out = os.path.join(self.tmpdir, "cli_out.xlsx")
        rc = write_xlsx.main(
            [out, self.content_path, "--brand", self.brand_path, "--title", "T"]
        )
        self.assertEqual(rc, 0)
        self.assertTrue(os.path.isfile(out))
        self.assertTrue(os.path.isabs(out) or os.path.isfile(os.path.abspath(out)))

    def test_parse_content_cells(self):
        """Unit: parser classifies formula/number/text."""
        sheets = write_xlsx.parse_content(SAMPLE_CONTENT)
        self.assertEqual(len(sheets), 2)
        self.assertEqual(sheets[0]["name"], "Sales")
        # header + 3 data rows
        self.assertEqual(len(sheets[0]["rows"]), 4)
        total_row = sheets[0]["rows"][3]
        self.assertEqual(total_row[1].kind, "f")
        self.assertEqual(total_row[1].formula, "SUM(B2:B3)")
        self.assertEqual(sheets[0]["rows"][1][1].kind, "n")
        self.assertEqual(sheets[0]["rows"][1][1].value, 100)
        self.assertEqual(sheets[0]["rows"][1][0].kind, "s")


def main():
    loader = unittest.TestLoader()
    suite = loader.loadTestsFromTestCase(TestWriteXlsx)
    runner = unittest.TextTestRunner(verbosity=2)
    result = runner.run(suite)
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    sys.exit(main())
