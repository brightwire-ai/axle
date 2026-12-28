"""Pack doctrine for github tools, plus the production seat-policy test.

The runtime check is ci/github-seat-policy.test.js. It lives outside the
sidecar image test mount, which only sees services/sidecar. It
parses the overlay with the sidecar JSON5 parser and matches tool names with
the control-api glob engine, including slash-to-underscore names and the
sessions_spawn overlap. The gateway decision is decideToolCall in
services/governed-gateway/src/test/policy.test.ts.
"""

from __future__ import annotations

import subprocess
import unittest
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
PACK = ROOT / "packs" / "spoke-base" / "pack.yaml"
LIFECYCLE = ("github_close_issue", "github_close_pull", "github_pull_merge")


class SpokeBaseGithubDoctrineTest(unittest.TestCase):
    def test_backplane_denies_destructive_tier_and_still_denies_delete(self) -> None:
        pack = yaml.safe_load(PACK.read_text(encoding="utf-8"))
        by_id = {persona["id"]: persona for persona in pack["personas"]}
        main = by_id["main"]["tools"]
        self.assertEqual(main["byTier"]["destructive"], "ask")
        self.assertNotIn("github_delete_comment", main["deny"])
        for name in LIFECYCLE:
            self.assertNotIn(name, main["deny"])
        for seat in ("engineering", "reviewer"):
            tools = by_id[seat]["tools"]
            self.assertEqual(tools["byTier"]["destructive"], "deny", seat)
            self.assertIn("github_delete_comment", tools["deny"])
            for name in LIFECYCLE:
                self.assertNotIn(name, tools["deny"], seat)

    def test_identity_allows_governed_close_and_merge(self) -> None:
        personas = ROOT / "packs" / "spoke-base" / "defaults" / "personas"
        for seat in ("engineering", "reviewer"):
            text = (personas / seat / "IDENTITY.md").read_text(encoding="utf-8")
            self.assertNotIn("merger of pull requests", text, seat)
            self.assertIn("Close and merge use the governed github tools.", text, seat)
            self.assertIn("Delete stays denied", text, seat)
        reviewer = (personas / "reviewer" / "IDENTITY.md").read_text(encoding="utf-8")
        self.assertIn("Not an implementer or an editor of what it reviews.", reviewer)

    def test_production_seat_policy(self) -> None:
        result = subprocess.run(
            ["node", "--test", "ci/github-seat-policy.test.js"],
            cwd=ROOT,
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)


if __name__ == "__main__":
    unittest.main()
