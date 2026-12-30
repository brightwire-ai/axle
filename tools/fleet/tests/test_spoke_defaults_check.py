"""Unit tests for tools/migrate/lib/spoke_defaults_check.py.

The helper lives under tools/migrate, but this file is in tools/fleet/tests so
CI's unittest discover of that directory runs it. tools/migrate/tests is
invoked only by explicit filename.
"""

from __future__ import annotations

import importlib.util
import io
import json
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

HELPER = Path(__file__).resolve().parents[2] / "migrate/lib/spoke_defaults_check.py"
SPEC = importlib.util.spec_from_file_location("spoke_defaults_check", HELPER)
check = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(check)

CORE = ["main", "engineering", "reviewer"]
TOKEN = "bot-token-must-never-appear-in-output"


def run_cli(argv: list[str]) -> tuple[int, str]:
    buf = io.StringIO()
    with redirect_stdout(buf):
        code = check.main(argv)
    return code, buf.getvalue()


class A2aCheckTest(unittest.TestCase):
    def test_enabled_with_core_trio_passes(self):
        res = check.evaluate_a2a(
            {"enabled": True, "allow": ["main", "engineering", "reviewer"]},
            CORE,
        )
        self.assertTrue(res["ok"], res)
        self.assertIn("main,engineering,reviewer", res["line"])

    def test_enabled_with_empty_allow_passes(self):
        res = check.evaluate_a2a({"enabled": True, "allow": []}, CORE)
        self.assertTrue(res["ok"], res)
        self.assertIn("allow empty", res["line"])

    def test_enabled_with_only_main_names_missing_seats(self):
        res = check.evaluate_a2a({"enabled": True, "allow": ["main"]}, CORE)
        self.assertFalse(res["ok"], res)
        self.assertIn("engineering", res["line"])
        self.assertIn("reviewer", res["line"])

    def test_disabled_fails(self):
        res = check.evaluate_a2a({"enabled": False}, CORE)
        self.assertFalse(res["ok"], res)
        self.assertIn("enabled: false", res["line"])

    def test_enabled_with_star_allow_passes(self):
        res = check.evaluate_a2a({"enabled": True, "allow": ["*"]}, CORE)
        self.assertTrue(res["ok"], res)
        self.assertIn("allow *", res["line"])


class PolicyCheckTest(unittest.TestCase):
    def _base(self, channel: str, enabled: bool = True, **policy):
        body = {"enabled": enabled}
        body.update(policy)
        return {
            "channels": {
                "$include": "/overlay/accounts.local.json5",
                channel: body,
            }
        }

    def test_teams_open_with_wildcard_passes(self):
        base = self._base(
            "msteams",
            dmPolicy="open",
            allowFrom=["*"],
            groupPolicy="open",
            groupAllowFrom=["*"],
        )
        res = check.evaluate_policy(base, {})
        self.assertTrue(res["ok"], res)
        self.assertIn("msteams: dm=open group=open PASS", res["line"])

    def test_unset_dm_policy_fails(self):
        base = self._base("msteams", groupPolicy="open", groupAllowFrom=["*"])
        res = check.evaluate_policy(base, {})
        self.assertFalse(res["ok"], res)
        self.assertIn("FAIL", res["line"])
        self.assertIn("unset", res["line"])

    def test_pairing_fails(self):
        base = self._base(
            "msteams",
            dmPolicy="pairing",
            groupPolicy="open",
            groupAllowFrom=["*"],
        )
        res = check.evaluate_policy(base, {})
        self.assertFalse(res["ok"], res)
        self.assertIn("pairing", res["line"])

    def test_allowlist_with_empty_allow_from_fails(self):
        base = self._base(
            "msteams",
            dmPolicy="allowlist",
            allowFrom=[],
            groupPolicy="open",
            groupAllowFrom=["*"],
        )
        res = check.evaluate_policy(base, {})
        self.assertFalse(res["ok"], res)
        self.assertIn("allowlist", res["line"])

    def test_unrecognized_dm_policy_fails(self):
        secretish = "bot-token-must-never-appear-in-output"
        base = self._base(
            "msteams",
            dmPolicy=secretish,
            allowFrom=["*"],
            groupPolicy="open",
            groupAllowFrom=["*"],
        )
        res = check.evaluate_policy(base, {})
        self.assertFalse(res["ok"], res)
        self.assertIn("unrecognized", res["line"])
        self.assertNotIn(secretish, res["line"])

    def test_padded_open_fails_even_with_wildcard(self):
        base = self._base(
            "msteams",
            dmPolicy=" open ",
            allowFrom=["*"],
            groupPolicy="open",
            groupAllowFrom=["*"],
        )
        res = check.evaluate_policy(base, {})
        self.assertFalse(res["ok"], res)
        self.assertIn("unrecognized", res["line"])
        self.assertNotIn(" open ", res["line"])

    def test_blank_group_policy_fails_even_with_wildcard(self):
        base = self._base(
            "msteams",
            dmPolicy="open",
            allowFrom=["*"],
            groupPolicy="",
            groupAllowFrom=["*"],
        )
        res = check.evaluate_policy(base, {})
        self.assertFalse(res["ok"], res)
        self.assertIn("unrecognized", res["line"])

    def test_allowlist_with_sender_passes(self):
        base = self._base(
            "msteams",
            dmPolicy="allowlist",
            allowFrom=["u1"],
            groupPolicy="allowlist",
            groupAllowFrom=["u1"],
        )
        res = check.evaluate_policy(base, {})
        self.assertTrue(res["ok"], res)
        self.assertIn("dm=allowlist", res["line"])

    def test_mattermost_account_override_beats_channel_value(self):
        # Channel stays at pairing; the default account opens DMs. Account wins
        # after mergeAccountConfig, which is the verified runtime inheritance.
        base = self._base(
            "mattermost",
            dmPolicy="pairing",
            allowFrom=[],
            groupPolicy="allowlist",
            groupAllowFrom=[],
        )
        accounts = {
            "mattermost": {
                "accounts": {
                    "default": {
                        "dmPolicy": "open",
                        "allowFrom": ["*"],
                        "groupPolicy": "open",
                        "groupAllowFrom": ["*"],
                        "botToken": TOKEN,
                    }
                }
            }
        }
        res = check.evaluate_policy(base, accounts)
        self.assertTrue(res["ok"], res)
        self.assertIn("mattermost/default: dm=open group=open PASS", res["line"])
        self.assertNotIn(TOKEN, res["line"])

    def test_disabled_default_account_is_not_resynthesized(self):
        base = self._base(
            "mattermost",
            dmPolicy="open",
            allowFrom=["*"],
            groupPolicy="open",
            groupAllowFrom=["*"],
        )
        accounts = {
            "mattermost": {
                "accounts": {
                    "default": {"enabled": False},
                }
            }
        }
        res = check.evaluate_policy(base, accounts)
        self.assertFalse(res["ok"], res)
        self.assertIn("default account disabled", res["line"])
        self.assertNotIn("dm=open group=open PASS", res["line"])

    def test_disabled_channel_is_ignored(self):
        base = {
            "channels": {
                "$include": "/overlay/accounts.local.json5",
                "mattermost": {
                    "enabled": False,
                    "dmPolicy": "pairing",
                },
                "msteams": {
                    "enabled": True,
                    "dmPolicy": "open",
                    "allowFrom": ["*"],
                    "groupPolicy": "open",
                    "groupAllowFrom": ["*"],
                },
            }
        }
        res = check.evaluate_policy(base, {})
        self.assertTrue(res["ok"], res)
        self.assertNotIn("mattermost", res["line"])
        self.assertIn("msteams:", res["line"])

    def test_include_sibling_policy_wins_over_overlay_channel_value(self):
        # Verified loader rule: sibling keys win over the included file.
        base = self._base(
            "msteams",
            dmPolicy="open",
            allowFrom=["*"],
            groupPolicy="open",
            groupAllowFrom=["*"],
        )
        accounts = {
            "msteams": {
                "dmPolicy": "pairing",
                "allowFrom": ["overlay-user"],
                "groupPolicy": "allowlist",
                "groupAllowFrom": [],
            }
        }
        res = check.evaluate_policy(base, accounts)
        self.assertTrue(res["ok"], res)
        self.assertIn("msteams: dm=open group=open PASS", res["line"])

    def test_output_never_contains_bot_token(self):
        base = self._base(
            "mattermost",
            dmPolicy="open",
            allowFrom=["*"],
            groupPolicy="open",
            groupAllowFrom=["*"],
            botToken=TOKEN,
        )
        accounts = {
            "mattermost": {
                "accounts": {
                    "default": {
                        "botToken": TOKEN,
                        "dmPolicy": "open",
                        "allowFrom": ["*"],
                        "groupPolicy": "open",
                        "groupAllowFrom": ["*"],
                    }
                }
            }
        }
        res = check.evaluate_policy(base, accounts)
        self.assertNotIn(TOKEN, res["line"])
        with tempfile.TemporaryDirectory() as tmp:
            base_path = Path(tmp) / "openclaw.json"
            acc_path = Path(tmp) / "accounts.json"
            base_path.write_text(json.dumps(base), encoding="utf-8")
            acc_path.write_text(json.dumps(accounts), encoding="utf-8")
            code, out = run_cli(
                ["policy", "--base", str(base_path), "--accounts", str(acc_path)]
            )
        self.assertEqual(code, 0, out)
        self.assertNotIn(TOKEN, out)


class CliTest(unittest.TestCase):
    def test_a2a_cli_exit_codes(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "a2a.json"
            path.write_text(
                json.dumps({"enabled": True, "allow": ["main"]}), encoding="utf-8"
            )
            code, out = run_cli(
                ["a2a", "--floor", str(path), "--core", "main,engineering,reviewer"]
            )
        self.assertEqual(code, 1)
        self.assertIn("engineering", out)
        self.assertIn("reviewer", out)


if __name__ == "__main__":
    unittest.main()
