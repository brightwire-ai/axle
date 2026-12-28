#!/usr/bin/env python3
"""
Self-contained tests for write_docx.py — stdlib only.

Run: python3 scripts/test_write_docx.py
Exit 0 on success, non-zero on failure.
"""

import os
import struct
import sys
import tempfile
import unittest
import zipfile

# Ensure we can import write_docx from the same directory
SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, SCRIPT_DIR)

import write_docx  # noqa: E402

# ---------------------------------------------------------------------------
# Test fixtures
# ---------------------------------------------------------------------------

SAMPLE_CONTENT = """# Sample Title
## Sample Subtitle
### Heading 1 Text
#### Heading 2 Text
##### Heading 3 Text
**This is a bold paragraph**
> Metadata line here
- First bullet
- Second bullet
1. First numbered
2. Second numbered
| Metric | Q1 | Q2 |
|--------|----|----|
| Revenue | 100 | 200 |
| Cost | 50 | 75 |
Plain paragraph with **inline bold** text.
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
    # PNG signature
    sig = b"\x89PNG\r\n\x1a\n"
    # IHDR chunk
    ihdr_data = struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0)  # 1x1, 8-bit RGB
    ihdr_crc = 0  # Will compute properly
    # Use a simpler approach: pre-computed minimal PNG

    # Actually, let's build it properly with zlib
    import zlib

    ihdr_chunk = b"IHDR" + ihdr_data
    ihdr_crc = struct.pack(">I", zlib.crc32(ihdr_chunk) & 0xFFFFFFFF)
    ihdr = struct.pack(">I", 13) + ihdr_chunk + ihdr_crc

    # IDAT chunk: 1 row, filter byte 0, 3 bytes RGB (white)
    raw_data = b"\x00\xff\xff\xff"  # filter=none, R=255, G=255, B=255
    compressed = zlib.compress(raw_data)
    idat_chunk = b"IDAT" + compressed
    idat_crc = struct.pack(">I", zlib.crc32(idat_chunk) & 0xFFFFFFFF)
    idat = struct.pack(">I", len(compressed)) + idat_chunk + idat_crc

    # IEND chunk
    iend_chunk = b"IEND"
    iend_crc = struct.pack(">I", zlib.crc32(iend_chunk) & 0xFFFFFFFF)
    iend = struct.pack(">I", 0) + iend_chunk + iend_crc

    return sig + ihdr + idat + iend


# ---------------------------------------------------------------------------
# Tests
# ---------------------------------------------------------------------------


class TestWriteDocx(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.mkdtemp(prefix="word_docx_test_")
        self.content_path = os.path.join(self.tmpdir, "content.txt")
        with open(self.content_path, "w", encoding="utf-8") as f:
            f.write(SAMPLE_CONTENT)

        self.brand_path = os.path.join(self.tmpdir, "BRAND.md")
        with open(self.brand_path, "w", encoding="utf-8") as f:
            f.write(SAMPLE_BRAND_MD)

        self.logo_path = os.path.join(self.tmpdir, "logo.png")
        with open(self.logo_path, "wb") as f:
            f.write(make_tiny_png())

        self.out_path = os.path.join(self.tmpdir, "output.docx")

    def tearDown(self):
        import shutil

        shutil.rmtree(self.tmpdir, ignore_errors=True)

    def _default_styles_args(self):
        styles, font_family, line_spacing = write_docx.load_style_config()
        return styles, font_family, line_spacing

    def _generate_basic(self, **kwargs):
        """Generate a docx with default styles (no brand)."""
        styles, font_family, line_spacing = write_docx.load_style_config()
        primary_hex = write_docx._resolve_primary_hex(styles)
        return write_docx.write_docx(
            self.out_path,
            self.content_path,
            styles,
            font_family,
            line_spacing,
            primary_hex,
            **kwargs,
        )

    def _generate_with_brand(self, **kwargs):
        """Generate a docx with brand styling."""
        styles, font_family, line_spacing = write_docx.load_style_config(
            brand_md_path=self.brand_path
        )
        primary_hex = write_docx._resolve_primary_hex(styles)
        return write_docx.write_docx(
            self.out_path,
            self.content_path,
            styles,
            font_family,
            line_spacing,
            primary_hex,
            **kwargs,
        )

    # --- Required zip members ---

    REQUIRED_MEMBERS = [
        "[Content_Types].xml",
        "word/document.xml",
        "word/styles.xml",
        "word/_rels/document.xml.rels",
        "_rels/.rels",
        "docProps/core.xml",
    ]

    def test_zip_members_present(self):
        """Assert required zip members are present."""
        self._generate_basic()
        with zipfile.ZipFile(self.out_path) as z:
            names = z.namelist()
        for member in self.REQUIRED_MEMBERS:
            self.assertIn(member, names, f"Missing zip member: {member}")

    # --- Zip integrity ---

    def test_zip_integrity(self):
        """Assert zipfile.testzip() is None."""
        self._generate_basic()
        with zipfile.ZipFile(self.out_path) as z:
            bad = z.testzip()
        self.assertIsNone(bad, f"Corrupt zip member: {bad}")

    # --- Table markup ---

    def test_table_markup_present(self):
        """Assert w:tbl appears in document.xml."""
        self._generate_basic()
        with zipfile.ZipFile(self.out_path) as z:
            doc_xml = z.read("word/document.xml").decode("utf-8")
        self.assertIn(
            "w:tbl", doc_xml, "Table markup (w:tbl) not found in document.xml"
        )

    # --- Brand primary color ---

    def test_brand_primary_color(self):
        """Assert brand primary color #E85D04 appears in styles or runs."""
        self._generate_with_brand()
        with zipfile.ZipFile(self.out_path) as z:
            styles_xml = z.read("word/styles.xml").decode("utf-8")
            doc_xml = z.read("word/document.xml").decode("utf-8")
        # The primary hex should be E85D04 (without #)
        primary_hex = "E85D04"
        combined = styles_xml + doc_xml
        self.assertIn(
            primary_hex,
            combined,
            f"Brand primary color {primary_hex} not found in styles.xml or document.xml",
        )

    # --- Footer text ---

    def test_footer_text_present(self):
        """Assert footer text appears when --footer-text given."""
        self._generate_basic(footer_text="Sample Footer Text")
        with zipfile.ZipFile(self.out_path) as z:
            names = z.namelist()
        self.assertIn("word/footer1.xml", names, "footer1.xml not in zip")
        with zipfile.ZipFile(self.out_path) as z:
            footer_xml = z.read("word/footer1.xml").decode("utf-8")
        self.assertIn(
            "Sample Footer Text", footer_xml, "Footer text not in footer1.xml"
        )

    def test_no_footer_when_not_specified(self):
        """Assert no footer1.xml when footer-text not given."""
        self._generate_basic()
        with zipfile.ZipFile(self.out_path) as z:
            names = z.namelist()
        self.assertNotIn(
            "word/footer1.xml", names, "footer1.xml present without --footer-text"
        )

    # --- Logo ---

    def test_logo_embedding(self):
        """Assert logo relationship + drawing when --logo PNG provided.

        Critical: logo r:embed must resolve via header1.xml.rels (part-local),
        NOT document.xml.rels — Word Online drops broken header drawings.
        """
        self._generate_basic(logo_path=self.logo_path, logo_placement="header")
        with zipfile.ZipFile(self.out_path) as z:
            names = z.namelist()
            doc_rels = z.read("word/_rels/document.xml.rels").decode("utf-8")
            header_xml = z.read("word/header1.xml").decode("utf-8")
            self.assertIn(
                "word/_rels/header1.xml.rels", names, "header1.xml.rels missing"
            )
            header_rels = z.read("word/_rels/header1.xml.rels").decode("utf-8")

        # Logo media present
        self.assertIn("word/media/logo.png", names, "Logo PNG not in zip")
        # Relationship for logo MUST be part-local on header
        self.assertIn(
            "rIdLogo", header_rels, "Logo relationship not in header1.xml.rels"
        )
        self.assertIn("media/logo.png", header_rels)
        # Must NOT only live on document rels (document may omit logo entirely)
        self.assertNotIn(
            "rIdLogo", doc_rels, "Logo must not be on document.xml.rels when in header"
        )
        # Drawing markup in header
        self.assertIn("w:drawing", header_xml, "Drawing markup not in header1.xml")
        self.assertIn("rIdLogo", header_xml, "Logo rel ID not referenced in header XML")

    def test_logo_footer_placement(self):
        """Assert logo in footer when --logo-footer with part-local rels."""
        self._generate_basic(logo_path=self.logo_path, logo_placement="footer")
        with zipfile.ZipFile(self.out_path) as z:
            names = z.namelist()
            footer_xml = z.read("word/footer1.xml").decode("utf-8")
            self.assertIn(
                "word/_rels/footer1.xml.rels", names, "footer1.xml.rels missing"
            )
            footer_rels = z.read("word/_rels/footer1.xml.rels").decode("utf-8")
            doc_rels = z.read("word/_rels/document.xml.rels").decode("utf-8")
        self.assertIn("word/media/logo.png", names)
        self.assertIn("w:drawing", footer_xml, "Drawing not in footer when logo-footer")
        self.assertIn("rIdLogo", footer_rels)
        self.assertNotIn("rIdLogo", doc_rels)

    def test_body_image_embedding(self):
        """Assert !image path embeds picture in document body with document rels."""
        img_path = self.logo_path  # reuse tiny PNG
        content = f"""# Body Image Test
Intro paragraph.
!image {img_path}
After image.
"""
        content_path = os.path.join(self.tmpdir, "body_img.txt")
        with open(content_path, "w", encoding="utf-8") as f:
            f.write(content)
        write_docx.write_docx(
            self.out_path,
            content_path,
            *self._default_styles_args(),
            primary_hex="E85D04",
        )
        with zipfile.ZipFile(self.out_path) as z:
            names = z.namelist()
            doc_xml = z.read("word/document.xml").decode("utf-8")
            doc_rels = z.read("word/_rels/document.xml.rels").decode("utf-8")
        media = [n for n in names if n.startswith("word/media/image")]
        self.assertTrue(media, f"No body media images in zip: {names}")
        self.assertIn("w:drawing", doc_xml)
        self.assertIn("rIdImg1", doc_xml)
        self.assertIn("rIdImg1", doc_rels)
        self.assertIn("media/image1.png", doc_rels)

    # --- Content coverage ---

    def test_all_content_types_present(self):
        """Assert all content types from the mini-language produce expected XML."""
        self._generate_basic()
        with zipfile.ZipFile(self.out_path) as z:
            doc_xml = z.read("word/document.xml").decode("utf-8")

        # Title
        self.assertIn("Sample Title", doc_xml)
        # Subtitle
        self.assertIn("Sample Subtitle", doc_xml)
        # Headings
        self.assertIn("Heading 1 Text", doc_xml)
        self.assertIn("Heading 2 Text", doc_xml)
        self.assertIn("Heading 3 Text", doc_xml)
        # Bold paragraph (text should be present, bold as run property)
        self.assertIn("This is a bold paragraph", doc_xml)
        # Metadata
        self.assertIn("Metadata line here", doc_xml)
        # Bullets
        self.assertIn("First bullet", doc_xml)
        self.assertIn("Second bullet", doc_xml)
        # Numbered
        self.assertIn("First numbered", doc_xml)
        self.assertIn("Second numbered", doc_xml)
        # Table cells
        self.assertIn("Revenue", doc_xml)
        self.assertIn("Q1", doc_xml)
        # Inline bold
        self.assertIn("inline bold", doc_xml)

    def test_inline_bold_markup(self):
        """Assert inline bold produces <w:b/> in a run."""
        self._generate_basic()
        with zipfile.ZipFile(self.out_path) as z:
            doc_xml = z.read("word/document.xml").decode("utf-8")
        # Inline bold should produce at least one bold run
        self.assertIn("<w:b/>", doc_xml, "No <w:b/> found for inline bold")

    def test_table_header_fill(self):
        """Assert table header row has primary fill color."""
        self._generate_basic()
        with zipfile.ZipFile(self.out_path) as z:
            doc_xml = z.read("word/document.xml").decode("utf-8")
        # Table header should have a shading element with fill
        self.assertIn("w:shd", doc_xml, "No shading element found for table header")
        self.assertIn("w:fill", doc_xml, "No fill attribute found for table header")

    # --- Styles XML ---

    def test_styles_named(self):
        """Assert styles.xml has named styles for Title, Subtitle, Heading1-3, Normal."""
        self._generate_basic()
        with zipfile.ZipFile(self.out_path) as z:
            styles_xml = z.read("word/styles.xml").decode("utf-8")

        for style_id in [
            "Title",
            "Subtitle",
            "Heading1",
            "Heading2",
            "Heading3",
            "Normal",
        ]:
            self.assertIn(
                f'w:styleId="{style_id}"',
                styles_xml,
                f"Style ID '{style_id}' not found in styles.xml",
            )

    # --- Numbering XML ---

    def test_numbering_present(self):
        """Assert numbering.xml exists and has list definitions."""
        self._generate_basic()
        with zipfile.ZipFile(self.out_path) as z:
            names = z.namelist()
        self.assertIn("word/numbering.xml", names)
        with zipfile.ZipFile(self.out_path) as z:
            num_xml = z.read("word/numbering.xml").decode("utf-8")
        self.assertIn("w:abstractNum", num_xml)
        self.assertIn("w:numFmt", num_xml)

    # --- Core properties ---

    def test_core_xml_title(self):
        """Assert title appears in core.xml when --title given."""
        self._generate_basic(title="Test Document Title")
        with zipfile.ZipFile(self.out_path) as z:
            core_xml = z.read("docProps/core.xml").decode("utf-8")
        self.assertIn("Test Document Title", core_xml)

    # --- Output path ---

    def test_returns_absolute_path(self):
        """Assert write_docx returns absolute path."""
        result = self._generate_basic()
        self.assertTrue(os.path.isabs(result), "Returned path is not absolute")
        self.assertTrue(os.path.isfile(result), "Output file does not exist")

    # --- Brand font ---

    def test_brand_font_in_styles(self):
        """Assert brand heading font appears in styles.xml."""
        self._generate_with_brand()
        with zipfile.ZipFile(self.out_path) as z:
            styles_xml = z.read("word/styles.xml").decode("utf-8")
        # BRAND.md heading font is "Calibri"
        self.assertIn("Calibri", styles_xml)

    # --- Empty content ---

    def test_empty_content_file(self):
        """Assert empty content file still produces valid docx."""
        empty_path = os.path.join(self.tmpdir, "empty.txt")
        with open(empty_path, "w") as f:
            f.write("")
        styles, ff, ls = write_docx.load_style_config()
        primary = write_docx._resolve_primary_hex(styles)
        out_empty = os.path.join(self.tmpdir, "empty.docx")
        write_docx.write_docx(out_empty, empty_path, styles, ff, ls, primary)
        with zipfile.ZipFile(out_empty) as z:
            assert z.testzip() is None

    # --- All content + brand + footer + logo together ---

    def test_full_combination(self):
        """Assert docx with brand + footer + logo works together."""
        self._generate_with_brand(
            footer_text="© 2026 Sample",
            logo_path=self.logo_path,
            logo_placement="header",
        )
        with zipfile.ZipFile(self.out_path) as z:
            assert z.testzip() is None
            names = z.namelist()
        # All parts present
        for m in self.REQUIRED_MEMBERS:
            self.assertIn(m, names)
        self.assertIn("word/header1.xml", names)
        self.assertIn("word/footer1.xml", names)
        self.assertIn("word/media/logo.png", names)


if __name__ == "__main__":
    import test_redline_docx

    loader = unittest.TestLoader()
    suite = unittest.TestSuite(
        [
            loader.loadTestsFromModule(sys.modules[__name__]),
            loader.loadTestsFromModule(test_redline_docx),
        ]
    )
    raise SystemExit(
        0 if unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful() else 1
    )
