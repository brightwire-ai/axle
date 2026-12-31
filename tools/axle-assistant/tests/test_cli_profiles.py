"""Per-CLI profile resolution reports requested, effective, and unsupported settings."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import cli_profiles as cp  # noqa: E402


class CliProfileDefaultsTest(unittest.TestCase):
    def test_canonical_cli_aliases(self) -> None:
        self.assertEqual(cp.canonical_cli("claude"), "claude-code")
        self.assertEqual(cp.canonical_cli("cursor-agent"), "cursor")
        self.assertEqual(cp.canonical_cli("agy"), "antigravity")
        self.assertEqual(cp.canonical_cli("codex"), "codex")

    def test_unknown_cli_is_refused(self) -> None:
        with self.assertRaises(cp.ProfileError):
            cp.resolve_profile("unknown-cli")

    def test_defaults_match_current_behavior_for_each_cli(self) -> None:
        for cli in cp.SUPPORTED_CLIS:
            resolved = cp.resolve_profile(cli)
            self.assertEqual(resolved["cli"], cli)
            self.assertEqual(
                resolved["requested"],
                {
                    "model": None,
                    "reasoning_effort": None,
                    "parallel_agents": 1,
                    "resume": "off",
                    "budget_usd": None,
                },
            )
            self.assertEqual(resolved["effective"]["model"], None)
            self.assertEqual(resolved["effective"]["reasoning_effort"], None)
            self.assertEqual(resolved["effective"]["parallel_agents"], 1)
            self.assertEqual(resolved["effective"]["resume"], "off")
            self.assertEqual(resolved["effective"]["budget_usd"], None)
            self.assertEqual(resolved["unsupported"], [])
            self.assertEqual(resolved["clamped"], [])
            self.assertEqual(resolved["flags"], [])
            self.assertFalse(resolved["applied"])


class CliProfileMappingTest(unittest.TestCase):
    def test_model_maps_to_model_flag_for_each_cli(self) -> None:
        for cli in cp.SUPPORTED_CLIS:
            resolved = cp.resolve_profile(cli, {"model": "example-model"})
            self.assertEqual(resolved["effective"]["model"], "example-model")
            self.assertEqual(resolved["flags"], ["--model", "example-model"])
            self.assertEqual(resolved["unsupported"], [])

    def test_invalid_model_is_reported_and_not_applied(self) -> None:
        resolved = cp.resolve_profile("codex", {"model": "not a model"})
        self.assertIsNone(resolved["effective"]["model"])
        self.assertEqual(resolved["flags"], [])
        self.assertEqual(resolved["unsupported"][0]["field"], "model")

    def test_reasoning_effort_is_unsupported_on_every_cli(self) -> None:
        for cli in cp.SUPPORTED_CLIS:
            resolved = cp.resolve_profile(cli, {"reasoning_effort": "high"})
            self.assertEqual(resolved["requested"]["reasoning_effort"], "high")
            self.assertIsNone(resolved["effective"]["reasoning_effort"])
            fields = [item["field"] for item in resolved["unsupported"]]
            self.assertIn("reasoning_effort", fields)
            self.assertEqual(resolved["flags"], [])

    def test_native_resume_supported_only_for_codex(self) -> None:
        codex = cp.resolve_profile("codex", {"resume": "native"})
        self.assertEqual(codex["effective"]["resume"], "native")
        self.assertEqual(codex["unsupported"], [])

        for cli in ("claude-code", "cursor", "antigravity"):
            resolved = cp.resolve_profile(cli, {"resume": "native"})
            self.assertEqual(resolved["effective"]["resume"], "off")
            fields = [item["field"] for item in resolved["unsupported"]]
            self.assertIn("resume", fields)

    def test_checkpoint_resume_is_owned_by_the_pipe_not_the_cli(self) -> None:
        resolved = cp.resolve_profile("claude-code", {"resume": "checkpoint"})
        self.assertEqual(resolved["effective"]["resume"], "off")
        self.assertEqual(resolved["unsupported"][0]["field"], "resume")
        self.assertIn("Pipe", resolved["unsupported"][0]["reason"])

    def test_unknown_field_is_reported_not_dropped(self) -> None:
        resolved = cp.resolve_profile("cursor", {"temperature": 0.2})
        self.assertEqual(resolved["unsupported"][0]["field"], "temperature")
        self.assertEqual(resolved["effective"]["parallel_agents"], 1)


class CliProfileLimitsTest(unittest.TestCase):
    def test_parallel_agents_clamp_to_default_concurrency(self) -> None:
        resolved = cp.resolve_profile("codex", {"parallel_agents": 4})
        self.assertEqual(resolved["requested"]["parallel_agents"], 4)
        self.assertEqual(resolved["effective"]["parallel_agents"], 1)
        self.assertEqual(resolved["clamped"][0]["field"], "parallel_agents")
        self.assertEqual(resolved["clamped"][0]["effective"], 1)

    def test_parallel_agents_honor_explicit_concurrency_limit(self) -> None:
        resolved = cp.resolve_profile(
            "cursor",
            {"parallel_agents": 8},
            limits={"max_concurrent": 3},
        )
        self.assertEqual(resolved["effective"]["parallel_agents"], 3)
        self.assertEqual(resolved["clamped"][0]["requested"], 8)

    def test_parallel_agents_below_one_clamp_to_one(self) -> None:
        resolved = cp.resolve_profile("antigravity", {"parallel_agents": 0})
        self.assertEqual(resolved["effective"]["parallel_agents"], 1)
        self.assertEqual(resolved["clamped"][0]["field"], "parallel_agents")

    def test_budget_clamps_to_cap(self) -> None:
        resolved = cp.resolve_profile(
            "claude-code",
            {"budget_usd": 12.5},
            limits={"max_budget_usd": 5},
        )
        self.assertEqual(resolved["requested"]["budget_usd"], 12.5)
        self.assertEqual(resolved["effective"]["budget_usd"], 5)
        self.assertEqual(resolved["clamped"][0]["field"], "budget_usd")
        self.assertEqual(resolved["flags"], ["--max-budget-usd", "5"])

    def test_budget_unsupported_when_cli_has_no_budget_flag(self) -> None:
        resolved = cp.resolve_profile("antigravity", {"budget_usd": 2})
        self.assertIsNone(resolved["effective"]["budget_usd"])
        fields = [item["field"] for item in resolved["unsupported"]]
        self.assertIn("budget_usd", fields)
        self.assertEqual(resolved["flags"], [])

    def test_codex_budget_unsupported_without_a_configured_flag(self) -> None:
        resolved = cp.resolve_profile("codex", {"budget_usd": 2})
        fields = [item["field"] for item in resolved["unsupported"]]
        self.assertIn("budget_usd", fields)


if __name__ == "__main__":
    unittest.main()
