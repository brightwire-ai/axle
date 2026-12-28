#!/usr/bin/env python3
"""
Self-contained tests for write_pptx.py — stdlib only.

Run: python3 scripts/test_write_pptx.py
Exit 0 on success, non-zero on failure.
"""

import os
import struct
import sys
import tempfile
import unittest
import zipfile
import zlib

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, SCRIPT_DIR)

import write_pptx  # noqa: E402

SAMPLE_CONTENT = """# Sample Deck
## Sample Subtitle

---
# Agenda
- First bullet
- Second bullet with **bold**
1. Numbered one
2. Numbered two

---
# Metrics
| Metric | Q1 | Q2 |
|--------|----|----|
| Revenue | 100 | 200 |
| Cost | 50 | 75 |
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


def make_tiny_png():
    """Create a minimal valid 1x1 PNG file. Returns bytes."""
    sig = b"\x89PNG\r\n\x1a\n"
    ihdr_data = struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0)
    ihdr_chunk = b"IHDR" + ihdr_data
    ihdr = (
        struct.pack(">I", 13)
        + ihdr_chunk
        + struct.pack(">I", zlib.crc32(ihdr_chunk) & 0xFFFFFFFF)
    )
    raw_data = b"\x00\xff\xff\xff"
    compressed = zlib.compress(raw_data)
    idat_chunk = b"IDAT" + compressed
    idat = (
        struct.pack(">I", len(compressed))
        + idat_chunk
        + struct.pack(">I", zlib.crc32(idat_chunk) & 0xFFFFFFFF)
    )
    iend_chunk = b"IEND"
    iend = (
        struct.pack(">I", 0)
        + iend_chunk
        + struct.pack(">I", zlib.crc32(iend_chunk) & 0xFFFFFFFF)
    )
    return sig + ihdr + idat + iend


class TestWritePptx(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.mkdtemp(prefix="pptx_test_")
        self.content_path = os.path.join(self.tmpdir, "content.txt")
        with open(self.content_path, "w", encoding="utf-8") as f:
            f.write(SAMPLE_CONTENT)

        self.brand_path = os.path.join(self.tmpdir, "BRAND.md")
        with open(self.brand_path, "w", encoding="utf-8") as f:
            f.write(SAMPLE_BRAND_MD)

        self.logo_path = os.path.join(self.tmpdir, "logo.png")
        with open(self.logo_path, "wb") as f:
            f.write(make_tiny_png())

        self.out_path = os.path.join(self.tmpdir, "output.pptx")

    def tearDown(self):
        import shutil

        shutil.rmtree(self.tmpdir, ignore_errors=True)

    def _styles(self, brand=False):
        if brand:
            return write_pptx.load_style_config(brand_md_path=self.brand_path)
        return write_pptx.load_style_config()

    def _generate_basic(self, **kwargs):
        styles, font_family, primary_hex, secondary_hex = self._styles(False)
        return write_pptx.write_pptx(
            self.out_path,
            self.content_path,
            styles,
            font_family,
            primary_hex,
            secondary_hex,
            **kwargs,
        )

    def _generate_with_brand(self, **kwargs):
        styles, font_family, primary_hex, secondary_hex = self._styles(True)
        return write_pptx.write_pptx(
            self.out_path,
            self.content_path,
            styles,
            font_family,
            primary_hex,
            secondary_hex,
            **kwargs,
        )

    REQUIRED_MEMBERS = [
        "[Content_Types].xml",
        "_rels/.rels",
        "ppt/presentation.xml",
        "ppt/_rels/presentation.xml.rels",
        "ppt/slideMasters/slideMaster1.xml",
        "ppt/slideLayouts/slideLayout1.xml",
        "ppt/theme/theme1.xml",
        "ppt/tableStyles.xml",
        "ppt/slides/slide1.xml",
        "docProps/core.xml",
        "docProps/app.xml",
    ]

    def test_zip_members_present(self):
        self._generate_basic()
        with zipfile.ZipFile(self.out_path) as z:
            names = z.namelist()
        for member in self.REQUIRED_MEMBERS:
            self.assertIn(member, names, f"Missing zip member: {member}")

    def test_zip_integrity(self):
        self._generate_basic()
        with zipfile.ZipFile(self.out_path) as z:
            bad = z.testzip()
        self.assertIsNone(bad, f"Corrupt zip member: {bad}")

    def test_multi_slide_via_separators(self):
        """Assert multi-slide via --- separators produces slide1..N."""
        self._generate_basic()
        with zipfile.ZipFile(self.out_path) as z:
            names = z.namelist()
        # SAMPLE_CONTENT has 3 slides (title + agenda + metrics)
        self.assertIn("ppt/slides/slide1.xml", names)
        self.assertIn("ppt/slides/slide2.xml", names)
        self.assertIn("ppt/slides/slide3.xml", names)
        self.assertIn("ppt/slides/_rels/slide1.xml.rels", names)
        self.assertIn("ppt/slides/_rels/slide2.xml.rels", names)
        self.assertIn("ppt/slides/_rels/slide3.xml.rels", names)

    def test_title_and_bullets_in_slide_xml(self):
        self._generate_basic()
        with zipfile.ZipFile(self.out_path) as z:
            s1 = z.read("ppt/slides/slide1.xml").decode("utf-8")
            s2 = z.read("ppt/slides/slide2.xml").decode("utf-8")
        self.assertIn("Sample Deck", s1)
        self.assertIn("Sample Subtitle", s1)
        self.assertIn("Agenda", s2)
        self.assertIn("First bullet", s2)
        self.assertIn("Second bullet with", s2)
        self.assertIn("bold", s2)
        self.assertIn("Numbered one", s2)

    def test_brand_primary_color(self):
        """Assert brand primary #E85D04 appears in theme or run props."""
        self._generate_with_brand()
        with zipfile.ZipFile(self.out_path) as z:
            theme = z.read("ppt/theme/theme1.xml").decode("utf-8")
            slides = "".join(
                z.read(n).decode("utf-8")
                for n in z.namelist()
                if n.startswith("ppt/slides/slide") and n.endswith(".xml")
            )
        primary_hex = "E85D04"
        combined = theme + slides
        self.assertIn(
            primary_hex,
            combined,
            f"Brand primary color {primary_hex} not found in theme or slides",
        )

    def test_logo_slide_part_rels(self):
        """Logo media present AND relationship on slide part (not only package)."""
        self._generate_basic(logo_path=self.logo_path)
        with zipfile.ZipFile(self.out_path) as z:
            names = z.namelist()
            self.assertTrue(
                any(n.startswith("ppt/media/logo.") for n in names),
                f"Logo media missing: {names}",
            )
            # Every slide should have part-local logo rel
            for i in (1, 2, 3):
                rels_name = f"ppt/slides/_rels/slide{i}.xml.rels"
                self.assertIn(rels_name, names)
                rels = z.read(rels_name).decode("utf-8")
                self.assertIn(
                    "media/logo",
                    rels,
                    f"Logo relationship missing on {rels_name}",
                )
                slide_xml = z.read(f"ppt/slides/slide{i}.xml").decode("utf-8")
                self.assertIn("a:blip", slide_xml)
                self.assertIn('r:embed="rIdLogo', slide_xml)

    def test_body_image_slide_part_rels(self):
        """!image embeds media + slide-part relationship (word-docs lesson)."""
        img_path = self.logo_path
        content = f"""# Image slide
!image {img_path}
Caption under image
"""
        content_path = os.path.join(self.tmpdir, "img_content.txt")
        with open(content_path, "w", encoding="utf-8") as f:
            f.write(content)

        styles, ff, prim, sec = write_pptx.load_style_config()
        out = os.path.join(self.tmpdir, "img.pptx")
        write_pptx.write_pptx(out, content_path, styles, ff, prim, sec)

        with zipfile.ZipFile(out) as z:
            names = z.namelist()
            media = [n for n in names if n.startswith("ppt/media/image")]
            self.assertTrue(media, f"No body media images: {names}")
            rels_name = "ppt/slides/_rels/slide1.xml.rels"
            self.assertIn(rels_name, names)
            rels = z.read(rels_name).decode("utf-8")
            self.assertIn("rIdImg1", rels)
            self.assertIn("media/image1", rels)
            # Must be slide-part rel, not only presentation-level
            pres_rels = z.read("ppt/_rels/presentation.xml.rels").decode("utf-8")
            self.assertNotIn(
                "rIdImg1",
                pres_rels,
                "Image rel must live on slide part, not presentation.xml.rels",
            )
            slide_xml = z.read("ppt/slides/slide1.xml").decode("utf-8")
            self.assertIn("a:blip", slide_xml)
            self.assertIn('r:embed="rIdImg1"', slide_xml)
            self.assertIn("p:pic", slide_xml)

    def test_table_markup(self):
        self._generate_basic()
        with zipfile.ZipFile(self.out_path) as z:
            s3 = z.read("ppt/slides/slide3.xml").decode("utf-8")
        self.assertIn("a:tbl", s3, "Table markup (a:tbl) not found")
        self.assertIn("Revenue", s3)
        self.assertIn("Metric", s3)
        self.assertIn("graphicFrame", s3)

    def test_core_xml_title(self):
        self._generate_basic(title="Core Title Here")
        with zipfile.ZipFile(self.out_path) as z:
            core = z.read("docProps/core.xml").decode("utf-8")
        self.assertIn("Core Title Here", core)

    def test_returns_absolute_path(self):
        result = self._generate_basic()
        self.assertTrue(os.path.isabs(result))
        self.assertTrue(os.path.isfile(result))

    def test_cli_prints_absolute_path(self):
        import subprocess

        out = os.path.join(self.tmpdir, "cli.pptx")
        proc = subprocess.run(
            [
                sys.executable,
                os.path.join(SCRIPT_DIR, "write_pptx.py"),
                out,
                self.content_path,
                "--brand",
                self.brand_path,
                "--logo",
                self.logo_path,
                "--title",
                "CLI Deck",
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        printed = proc.stdout.strip().splitlines()[-1]
        self.assertTrue(os.path.isabs(printed), printed)
        self.assertTrue(os.path.isfile(printed))

    def test_empty_content_still_valid(self):
        empty_path = os.path.join(self.tmpdir, "empty.txt")
        with open(empty_path, "w") as f:
            f.write("")
        styles, ff, prim, sec = write_pptx.load_style_config()
        out = os.path.join(self.tmpdir, "empty.pptx")
        write_pptx.write_pptx(out, empty_path, styles, ff, prim, sec)
        with zipfile.ZipFile(out) as z:
            self.assertIsNone(z.testzip())
            self.assertIn("ppt/slides/slide1.xml", z.namelist())

    def test_widescreen_sldsz(self):
        self._generate_basic()
        with zipfile.ZipFile(self.out_path) as z:
            pres = z.read("ppt/presentation.xml").decode("utf-8")
        self.assertIn(f'cx="{write_pptx.SLIDE_W}"', pres)
        self.assertIn(f'cy="{write_pptx.SLIDE_H}"', pres)

    def test_inline_bold_in_runs(self):
        self._generate_basic()
        with zipfile.ZipFile(self.out_path) as z:
            s2 = z.read("ppt/slides/slide2.xml").decode("utf-8")
        # bold run property present
        self.assertIn('b="1"', s2)

    def test_parse_slides_separator(self):
        slides = write_pptx.parse_slides(SAMPLE_CONTENT)
        self.assertEqual(len(slides), 3)
        self.assertTrue(slides[0]["is_title_slide"])
        self.assertEqual(slides[0]["title"], "Sample Deck")
        self.assertEqual(slides[1]["title"], "Agenda")
        kinds = [k for k, _ in slides[1]["items"]]
        self.assertIn("BULLET", kinds)
        self.assertIn("NUMBERED", kinds)
        self.assertEqual(slides[2]["title"], "Metrics")
        self.assertEqual(slides[2]["items"][0][0], "TABLE")


if __name__ == "__main__":
    unittest.main(verbosity=2)
