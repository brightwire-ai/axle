"""Tests for the spec-to-Typst generator skeleton (C03)."""

import unittest

from modules.pageforge.generator.typst_gen import generate
from modules.pageforge.tests.test_spec import good_spec


class GeneratorTests(unittest.TestCase):
    def test_emits_metadata_for_every_region(self):
        src = generate(good_spec())
        for rid in ("hero", "body", "flow", "cta"):
            self.assertIn(f"<region-{rid}>", src)
        self.assertEqual(src.count("#metadata"), 4)

    def test_two_pages_exactly(self):
        src = generate(good_spec())
        self.assertEqual(src.count("#pagebreak()"), 1)

    def test_escapes_typst_specials_in_copy(self):
        spec = good_spec()
        spec["regions"][0]["text"] = "Costs $4 #now [really]"
        src = generate(spec)
        self.assertIn(r"Costs \$4 \#now \[really\]", src)

    def test_strong_and_emph_render(self):
        src = generate(good_spec())
        self.assertIn("#strong[message]", src)
        self.assertIn("#emph[emphasis]", src)

    def test_invalid_spec_refused(self):
        from modules.pageforge.spec.collateral_spec import SpecError

        spec = good_spec()
        spec["regions"][0]["text"] = "<script>x</script>"
        with self.assertRaises(SpecError):
            generate(spec)

    def test_no_clip_true_on_text_regions(self):
        # PRD 6.1 overflow row: clip: true is forbidden on a text region.
        src = generate(good_spec())
        self.assertNotIn("clip: true", src)


if __name__ == "__main__":
    unittest.main()
