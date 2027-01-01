"""Region copy is emitted as Typst string literals and round-trips."""

from __future__ import annotations

import json
import pathlib
import shutil
import subprocess
import tempfile
import unittest

from modules.pageforge.checker import meta
from modules.pageforge.generator.typst_gen import generate
from modules.pageforge.template import spread
from modules.pageforge.tests.test_spec import good_spec

PKG = pathlib.Path(__file__).resolve().parents[1]
FONTS = PKG / "spike" / "fonts"
WIREFRAME = PKG / "wireframes" / "wf-type-led.json"
HAVE_TYPST = shutil.which("typst") is not None

# Markup-significant sequences that must stay literal region copy.
LITERAL_COPY = "a//b\n/* x */\n~\n= heading\n- item\n+ num\n/ term"


def _load_wireframe():
    return json.loads(WIREFRAME.read_text(encoding="utf-8"))


def _compile_and_regions(src: str):
    with tempfile.TemporaryDirectory() as tmp:
        typ = pathlib.Path(tmp) / "doc.typ"
        pdf = pathlib.Path(tmp) / "doc.pdf"
        typ.write_text(src, encoding="utf-8")
        compiled = subprocess.run(
            ["typst", "compile", "--font-path", str(FONTS), str(typ), str(pdf)],
            capture_output=True,
            text=True,
        )
        if compiled.returncode != 0:
            raise AssertionError(compiled.stderr.strip()[:800])
        extracted = meta.extract(typ, font_path=FONTS)
        return extracted["regions"]


def _region_text(regions, region_id):
    for region in regions:
        if region.get("region") == region_id:
            return region.get("text")
    raise AssertionError(f"missing region metadata for {region_id}")


class GeneratorLiteralCopyTests(unittest.TestCase):
    def test_markup_copy_is_a_string_literal(self):
        spec = good_spec()
        spec["regions"][0]["text"] = LITERAL_COPY
        src = generate(spec)
        self.assertNotIn("[a//b", src)
        self.assertIn("a//b", src)

    @unittest.skipUnless(HAVE_TYPST, "typst not on PATH")
    def test_markup_copy_compiles_and_round_trips(self):
        spec = good_spec()
        spec["regions"][0]["text"] = LITERAL_COPY
        spec["regions"][1]["text"] = 'quote " and \\ slash'
        regions = _compile_and_regions(generate(spec))
        self.assertEqual(_region_text(regions, "hero"), LITERAL_COPY)
        self.assertEqual(_region_text(regions, "body"), 'quote " and \\ slash')

    @unittest.skipUnless(HAVE_TYPST, "typst not on PATH")
    def test_strong_and_emph_copy_compiles_and_round_trips(self):
        spec = good_spec()
        regions = _compile_and_regions(generate(spec))
        self.assertEqual(_region_text(regions, "hero"), "One **message** for the page")
        self.assertEqual(
            _region_text(regions, "body"), "Supporting copy with *emphasis*."
        )


class TemplateLiteralCopyTests(unittest.TestCase):
    def test_markup_copy_is_a_string_literal(self):
        spec = _load_wireframe()
        spec["regions"][0]["text"] = LITERAL_COPY
        src = spread.generate(spec)
        self.assertNotIn("[a//b", src)
        self.assertIn("a//b", src)

    @unittest.skipUnless(HAVE_TYPST, "typst not on PATH")
    def test_markup_copy_compiles_and_round_trips(self):
        spec = _load_wireframe()
        spec["regions"][0]["text"] = LITERAL_COPY
        spec["regions"][1]["text"] = 'quote " and \\ slash'
        regions = _compile_and_regions(spread.generate(spec))
        self.assertEqual(_region_text(regions, "kicker-audience"), LITERAL_COPY)
        self.assertEqual(
            _region_text(regions, "entry-headline"), 'quote " and \\ slash'
        )


if __name__ == "__main__":
    unittest.main()
