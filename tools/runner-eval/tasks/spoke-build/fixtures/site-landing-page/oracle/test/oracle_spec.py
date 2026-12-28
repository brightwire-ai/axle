"""Oracle grading checks for site-landing-page."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from checks.validate_site import validate_site_page  # noqa: E402


class SiteLandingPageOracleTest(unittest.TestCase):
    def test_landing_page_passes_text_is_data_and_link_checks(self) -> None:
        errors = validate_site_page(
            ROOT / "site" / "pages" / "index.html",
            ROOT / "site" / "data" / "catalog_sample.json",
        )
        self.assertEqual(errors, [], f"site errors: {errors}")


if __name__ == "__main__":
    unittest.main()
