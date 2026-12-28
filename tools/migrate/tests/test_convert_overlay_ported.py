"""Offline tests for the governed-gateway server tables in tools/migrate/convert-overlay.py.

    python3 -m unittest -v tools/migrate/tests/test_convert_overlay_ported.py

A legacy overlay naming a server in PORTED renders a live loopback entry; any other name lands in the report
as pending. Google Workspace parity plan GW02/GW03 registers gdrive and gmail on the hub.
"""

import importlib.util
import os
import re
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(os.path.dirname(HERE), "convert-overlay.py")

spec = importlib.util.spec_from_file_location("convert_overlay", SCRIPT)
convert = importlib.util.module_from_spec(spec)
spec.loader.exec_module(convert)


class PortedServers(unittest.TestCase):
    def test_google_workspace_servers_are_ported(self):
        for name in ("gdrive", "gmail"):
            self.assertIn(name, convert.PORTED)

    def test_google_names_pass_through_unmapped(self):
        # No legacy alias maps onto them, so the overlay name is the gateway name.
        for name in ("gdrive", "gmail"):
            self.assertEqual(convert.SERVER_MAP.get(name, name), name)

    def test_unported_stays_pending(self):
        self.assertNotIn("stripe", convert.PORTED)
        self.assertIsNone(convert.SERVER_MAP["mempalace"])


class GeneratedPackRuntimeRange(unittest.TestCase):
    """The skeleton pack.yaml declares a compatibility.openclaw range that holds the pinned OpenClaw."""

    def test_range_contains_the_pinned_openclaw(self):
        repo = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))
        vspec = importlib.util.spec_from_file_location(
            "validate_pack", os.path.join(repo, "packs", "tools", "validate-pack.py")
        )
        validate = importlib.util.module_from_spec(vspec)
        vspec.loader.exec_module(validate)
        pin, error = validate.pinned_openclaw_version()
        self.assertIsNone(error)
        self.assertIsNotNone(pin)
        with open(SCRIPT, encoding="utf-8") as fh:
            ranges = re.findall(r"""'  openclaw: "([^"]+)"'""", fh.read())
        self.assertEqual(len(ranges), 1, ranges)
        self.assertEqual(
            validate.openclaw_pin_errors(
                {"compatibility": {"openclaw": ranges[0]}}, pin
            ),
            [],
        )


if __name__ == "__main__":
    unittest.main()
