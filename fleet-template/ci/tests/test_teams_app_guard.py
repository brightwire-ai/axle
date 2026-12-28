import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from teams_app_guard import check_file

GOOD = """version: 2.0.0
appId: 00000000-0000-0000-0000-000000000004
name:
  short: Acme Agent
description:
  short: Acme's AI team, in Teams.
  full: Chat with Acme's AI agents in Teams.
accentColor: "#2E1A5C"
"""
ON = "gateway:\n  channels:\n    msteams:\n      enabled: true\n"
OFF = "gateway:\n  channels:\n    msteams:\n      enabled: false\n"


class TeamsAppGuardTest(unittest.TestCase):
    def test_new_file_at_2_0_0_passes(self):
        self.assertEqual(check_file("acme", GOOD, None, ON), [])

    def test_new_file_below_2_0_0_fails(self):
        errs = check_file("acme", GOOD.replace("2.0.0", "1.0.5"), None, ON)
        self.assertTrue(any("starts at 2.0.0" in e for e in errs), errs)

    def test_change_must_raise_version(self):
        changed = GOOD.replace("Acme Agent", "Acme Assistant")
        self.assertTrue(
            any("must be higher" in e for e in check_file("acme", changed, GOOD, ON))
        )
        self.assertTrue(
            any(
                "must be higher" in e
                for e in check_file("acme", changed.replace("2.0.0", "1.9.9"), GOOD, ON)
            )
        )
        self.assertEqual(
            check_file("acme", changed.replace("2.0.0", "2.0.1"), GOOD, ON), []
        )

    def test_limits_formats_and_required(self):
        bad = (
            "version: 2\nappId: nope\nname:\n  short: "
            + "x" * 31
            + "\ndescription:\n  short: ''\naccentColor: navy\nicons: custom\n"
        )
        errs = " ".join(check_file("acme", bad, None, ON))
        for needle in [
            "version",
            "name.short",
            "description.short is required",
            "description.full",
            "appId",
            "accentColor",
            "icons",
        ]:
            self.assertIn(needle, errs)

    def test_teams_must_be_enabled(self):
        self.assertTrue(
            any("msteams.enabled" in e for e in check_file("acme", GOOD, None, OFF))
        )
        self.assertTrue(
            any("msteams.enabled" in e for e in check_file("acme", GOOD, None, None))
        )

    def test_invalid_yaml(self):
        self.assertTrue(check_file("acme", "version: [", None, ON)[0].endswith(")"))

    def test_invalid_values_yaml_names_the_file_and_the_error(self):
        errs = check_file("acme", GOOD, None, "gateway: [")
        self.assertEqual(len(errs), 1, errs)
        self.assertTrue(
            errs[0].startswith("spokes/acme/values.yaml: not valid YAML ("), errs
        )
        self.assertIn("cannot check gateway.channels.msteams.enabled", errs[0])
        errs = check_file("acme", GOOD, None, "- a list\n")
        self.assertEqual(
            errs,
            [
                "spokes/acme/values.yaml: must be a mapping; cannot check gateway.channels.msteams.enabled"
            ],
        )


if __name__ == "__main__":
    unittest.main()
