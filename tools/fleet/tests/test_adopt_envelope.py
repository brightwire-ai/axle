"""Tests for AL3/AX9 adopt-release envelope verification, draft PR, and edited-branch refusal (PRD 9.9, A14)."""

from __future__ import annotations

import json
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
TESTS_DIR = Path(__file__).resolve().parent
if str(TESTS_DIR) not in sys.path:
    sys.path.insert(0, str(TESTS_DIR))

from test_install_steps import FIX, Seat  # noqa: E402

WORKFLOW = ROOT / "fleet-template" / ".github" / "workflows" / "adopt-release.yml"


class AdoptReleaseEnvelopeTests(unittest.TestCase):
    def setUp(self) -> None:
        self.s = Seat(self)

    def _init_fleet_git(self) -> Path:
        origin = self.s.tmp / "origin.git"
        subprocess.run(["git", "init", "-q", "--bare", str(origin)], check=True)
        g = ["git", "-C", str(self.s.fleet)]
        subprocess.run(g + ["init", "-q", "-b", "main"], check=True)
        subprocess.run(g + ["add", "-A"], check=True)
        subprocess.run(
            g
            + [
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@example.test",
                "commit",
                "-qm",
                "init",
            ],
            check=True,
        )
        subprocess.run(g + ["remote", "add", "origin", str(origin)], check=True)
        subprocess.run(g + ["push", "-q", "origin", "main"], check=True)
        return origin

    def test_workflow_declares_ax9_envelope_inputs_and_result_callback(self) -> None:
        text = WORKFLOW.read_text(encoding="utf-8")
        for key in (
            "envelope_id:",
            "envelope_hash:",
            "digest:",
            "downgrade:",
            "execution_key:",
        ):
            self.assertIn(key, text, f"adopt-release.yml missing AX9 input {key}")
        self.assertIn("/api/hub/plans/", text)
        self.assertIn("/envelope", text)
        self.assertIn("/workflow-result", text)
        self.assertIn("ADOPT_DRAFT_PR", text)
        self.assertIn("ADOPT_NO_FORCE_EDITED_BRANCH", text)
        self.assertIn("ADOPT_EXPECTED_DIGEST", text)

    def test_adopt_envelope_refuses_mutable_main_and_digest_mismatch(self) -> None:
        self._init_fleet_git()
        good_digest = "sha256:" + "a" * 64
        bad_digest = "sha256:" + "b" * 64

        moved = (
            (FIX / "fleet-pins.example.yaml")
            .read_text()
            .replace("0.0.0-dev.20261023120000", "0.0.0-dev.20261101000000")
        )
        (self.s.tmp / "moved.yaml").write_text(moved)
        fake = self.s.tmp / "import-release.sh"
        fake.write_text(
            f"#!/usr/bin/env bash\n"
            f'cp {self.s.tmp / "moved.yaml"} "$4"\n'
            f'printf "%s\\n" "{good_digest}" > "$RUN/release.manifest.digest"\n'
        )

        # 1. Mutable `main` alias MUST be refused when ADOPT_EXPECTED_DIGEST is set (A14)
        r_main = self.s.step(
            "adopt.sh",
            "main",
            IMPORT_RELEASE=str(fake),
            ADOPT_EXPECTED_DIGEST=good_digest,
            ADOPT_DRAFT_PR="1",
            ADOPT_NO_FORCE_EDITED_BRANCH="1",
        )
        self.assertNotEqual(r_main.returncode, 0)
        self.assertIn("mutable", r_main.stderr.lower())

        # 2. Digest mismatch MUST be refused (fail closed)
        r_mismatch = self.s.step(
            "adopt.sh",
            "v0.0.1-example",
            IMPORT_RELEASE=str(fake),
            ADOPT_EXPECTED_DIGEST=bad_digest,
            ADOPT_DRAFT_PR="1",
            ADOPT_NO_FORCE_EDITED_BRANCH="1",
        )
        self.assertNotEqual(r_mismatch.returncode, 0)
        self.assertIn("digest", r_mismatch.stderr.lower())

        # 3. Matching digest opens a DRAFT PR, never auto-merges even with AXLE_TESTBED=true, and writes adopt-result.json
        r_ok = self.s.step(
            "adopt.sh",
            "v0.0.1-example",
            IMPORT_RELEASE=str(fake),
            ADOPT_EXPECTED_DIGEST=good_digest,
            ADOPT_DRAFT_PR="1",
            ADOPT_NO_FORCE_EDITED_BRANCH="1",
            AXLE_TESTBED="true",
        )
        self.assertEqual(r_ok.returncode, 0, r_ok.stderr)
        calls = self.s.calls()
        self.assertIn(
            "gh pr create --draft --base main --head release/v0.0.1-example", calls
        )
        self.assertNotIn("gh pr merge", calls)
        result_file = self.s.run_dir / "adopt-result.json"
        self.assertTrue(result_file.is_file(), "expected $RUN/adopt-result.json")
        res = json.loads(result_file.read_text(encoding="utf-8"))
        self.assertTrue(res["draft"])
        self.assertEqual(res["version"], "v0.0.1-example")
        self.assertEqual(res["digest"], good_digest)

    def test_adopt_refuses_to_force_update_operator_edited_branch(self) -> None:
        origin = self._init_fleet_git()
        good_digest = "sha256:" + "c" * 64
        moved = (
            (FIX / "fleet-pins.example.yaml")
            .read_text()
            .replace("0.0.0-dev.20261023120000", "0.0.0-dev.20261102000000")
        )
        (self.s.tmp / "moved.yaml").write_text(moved)
        fake = self.s.tmp / "import-release.sh"
        fake.write_text(
            f"#!/usr/bin/env bash\n"
            f'cp {self.s.tmp / "moved.yaml"} "$4"\n'
            f'printf "%s\\n" "{good_digest}" > "$RUN/release.manifest.digest"\n'
        )

        # Simulate an operator editing release/v0.0.2-example on origin
        g = ["git", "-C", str(self.s.fleet)]
        subprocess.run(
            g + ["checkout", "-q", "-b", "release/v0.0.2-example"], check=True
        )
        (self.s.fleet / "README.md").write_text("operator edit\n", encoding="utf-8")
        subprocess.run(g + ["add", "README.md"], check=True)
        subprocess.run(
            g
            + [
                "-c",
                "user.name=Human Operator",
                "-c",
                "user.email=operator@example.test",
                "commit",
                "-qm",
                "operator tweak",
            ],
            check=True,
        )
        subprocess.run(
            g + ["push", "-q", "origin", "release/v0.0.2-example"], check=True
        )
        subprocess.run(g + ["checkout", "-q", "main"], check=True)
        subprocess.run(g + ["branch", "-D", "release/v0.0.2-example"], check=True)

        # Must refuse to overwrite the operator-edited branch!
        r = self.s.step(
            "adopt.sh",
            "v0.0.2-example",
            IMPORT_RELEASE=str(fake),
            ADOPT_EXPECTED_DIGEST=good_digest,
            ADOPT_DRAFT_PR="1",
            ADOPT_NO_FORCE_EDITED_BRANCH="1",
        )
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("edited", r.stderr.lower())
        # Verify remote branch was untouched (still has operator's commit)
        log_out = subprocess.check_output(
            [
                "git",
                "-C",
                str(origin),
                "log",
                "-1",
                "--format=%an",
                "release/v0.0.2-example",
            ],
            text=True,
        ).strip()
        self.assertEqual(log_out, "Human Operator")

    def test_adopt_refuses_competing_open_release_pr_by_default_and_in_envelope_mode(
        self,
    ) -> None:
        self._init_fleet_git()
        good_digest = "sha256:" + "d" * 64
        moved = (
            (FIX / "fleet-pins.example.yaml")
            .read_text()
            .replace("0.0.0-dev.20261023120000", "0.0.0-dev.20261103000000")
        )
        (self.s.tmp / "moved.yaml").write_text(moved)
        fake = self.s.tmp / "import-release.sh"
        fake.write_text(
            f"#!/usr/bin/env bash\n"
            f'cp {self.s.tmp / "moved.yaml"} "$4"\n'
            f'printf "%s\\n" "{good_digest}" > "$RUN/release.manifest.digest"\n'
        )
        competing = json.dumps(
            [
                {
                    "number": 42,
                    "headRefName": "release/0.0.0-dev.20261101000000",
                    "url": "https://github.com/example-org/example-fleet/pull/42",
                    "title": "Adopt Axle release 0.0.0-dev.20261101000000",
                    "isDraft": False,
                }
            ]
        )

        # Default (fail-closed) refuses without creating a duplicate PR.
        r_default = self.s.step(
            "adopt.sh",
            "0.0.0-dev.20261103000000",
            IMPORT_RELEASE=str(fake),
            STUB_OPEN_RELEASE_PRS=competing,
        )
        self.assertNotEqual(r_default.returncode, 0)
        self.assertIn("#42", r_default.stderr)
        self.assertIn("release/0.0.0-dev.20261101000000", r_default.stderr)
        self.assertNotIn("gh pr create", self.s.calls())

        # Envelope mode also refuses even if ADOPT_SUPERSEDE_OPEN_RELEASE_PR=1.
        r_env = self.s.step(
            "adopt.sh",
            "v0.0.3-example",
            IMPORT_RELEASE=str(fake),
            ADOPT_EXPECTED_DIGEST=good_digest,
            ADOPT_ENVELOPE_ID="env-123",
            ADOPT_DRAFT_PR="1",
            ADOPT_SUPERSEDE_OPEN_RELEASE_PR="1",
            STUB_OPEN_RELEASE_PRS=competing,
        )
        self.assertNotEqual(r_env.returncode, 0)
        self.assertIn("#42", r_env.stderr)
        self.assertNotIn("gh pr create", self.s.calls())

    def test_adopt_supersedes_older_open_release_pr_after_opening_new_pr(self) -> None:
        self._init_fleet_git()
        moved = (
            (FIX / "fleet-pins.example.yaml")
            .read_text()
            .replace("0.0.0-dev.20261023120000", "0.0.0-dev.20261104000000")
        )
        (self.s.tmp / "moved.yaml").write_text(moved)
        fake = self.s.tmp / "import-release.sh"
        fake.write_text(f'#!/usr/bin/env bash\ncp {self.s.tmp / "moved.yaml"} "$4"\n')
        competing = json.dumps(
            [
                {
                    "number": 42,
                    "headRefName": "release/0.0.0-dev.20261101000000",
                    "url": "https://github.com/example-org/example-fleet/pull/42",
                    "title": "Adopt Axle release 0.0.0-dev.20261101000000",
                    "isDraft": False,
                }
            ]
        )

        r = self.s.step(
            "adopt.sh",
            "0.0.0-dev.20261104000000",
            IMPORT_RELEASE=str(fake),
            ADOPT_SUPERSEDE_OPEN_RELEASE_PR="1",
            STUB_OPEN_RELEASE_PRS=competing,
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        calls = self.s.calls()
        create_idx = calls.index(
            "gh pr create --base main --head release/0.0.0-dev.20261104000000"
        )
        close_idx = calls.index("gh pr close 42 --comment Superseded by newer")
        self.assertLess(
            create_idx,
            close_idx,
            "new cumulative release PR must be opened before closing superseded PR",
        )

    def test_adopt_allows_updating_same_branch_open_release_pr(self) -> None:
        self._init_fleet_git()
        moved = (
            (FIX / "fleet-pins.example.yaml")
            .read_text()
            .replace("0.0.0-dev.20261023120000", "0.0.0-dev.20261105000000")
        )
        (self.s.tmp / "moved.yaml").write_text(moved)
        fake = self.s.tmp / "import-release.sh"
        fake.write_text(f'#!/usr/bin/env bash\ncp {self.s.tmp / "moved.yaml"} "$4"\n')
        same_branch = json.dumps(
            [
                {
                    "number": 55,
                    "headRefName": "release/0.0.0-dev.20261105000000",
                    "url": "https://github.com/example-org/example-fleet/pull/55",
                    "title": "Adopt Axle release 0.0.0-dev.20261105000000",
                    "isDraft": False,
                }
            ]
        )

        r = self.s.step(
            "adopt.sh",
            "0.0.0-dev.20261105000000",
            IMPORT_RELEASE=str(fake),
            STUB_OPEN_RELEASE_PRS=same_branch,
            STUB_PR_EXISTS="1",
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        calls = self.s.calls()
        self.assertIn("gh pr edit release/0.0.0-dev.20261105000000", calls)
        self.assertNotIn("gh pr close", calls)


if __name__ == "__main__":
    unittest.main()
