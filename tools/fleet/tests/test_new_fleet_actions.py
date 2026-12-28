"""new-fleet.sh sets the organization Actions pull-request permission before the repository's."""

import os
import subprocess
import textwrap
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
FIX = ROOT / "tests" / "fixtures"
SCRIPT = HERE.parent / "new-fleet.sh"
REPO = "example-org/example-fleet"


def gh_stub() -> str:
    return textwrap.dedent("""\
        #!/usr/bin/env python3
        import os, sys
        line = " ".join(sys.argv[1:])
        open(os.environ["GH_LOG"], "a").write(line + "\\n")
        if sys.argv[1:3] == ["repo", "view"]:
            sys.exit(1)
        if sys.argv[1:3] == ["repo", "create"]:
            sys.exit(0)
        if sys.argv[1] == "api" and "orgs/" in line and "permissions/workflow" in line and "-X" in sys.argv:
            if os.environ.get("GH_ORG") == "fail":
                sys.stderr.write("409 The organization does not allow GitHub Actions to create or approve pull requests\\n")
                sys.exit(1)
            sys.exit(0)
        if sys.argv[1] == "api" and "repos/" in line and "permissions/workflow" in line and "-X" in sys.argv:
            sys.exit(1 if os.environ.get("GH_REPO") == "fail" else 0)
        if sys.argv[1] == "api" and "permissions/workflow" in line:
            print("false" if os.environ.get("GH_READ") == "false" else "true")
            sys.exit(0)
        if sys.argv[1] == "api" and "oidc" in line:
            if "--jq" in sys.argv:
                print("")
            sys.exit(0)
        sys.stderr.write("stub gh: " + line + "\\n")
        sys.exit(2)
        """)


class NewFleetActionsTest(unittest.TestCase):
    def setUp(self):
        import tempfile

        self.tmp = Path(tempfile.mkdtemp())
        stub = self.tmp / "gh"
        stub.write_text(gh_stub())
        stub.chmod(0o755)
        self.env = dict(
            os.environ,
            PATH=f"{self.tmp}{os.pathsep}{os.environ['PATH']}",
            GH_LOG=str(self.tmp / "gh.log"),
        )
        (self.tmp / "gh.log").write_text("")

    def run_script(self, *extra, **env):
        merged = dict(self.env, **env)
        return subprocess.run(
            [
                "bash",
                str(SCRIPT),
                REPO,
                "--inputs",
                str(FIX / "fleet-inputs.example.json"),
                "--answers",
                str(FIX / "fleet-install.example.yaml"),
                "--release",
                "v0.0.0-example",
                "--pins",
                str(FIX / "fleet-pins.example.yaml"),
                *extra,
            ],
            capture_output=True,
            text=True,
            env=merged,
        )

    def test_dry_run_prints_the_org_call_before_the_repository_call(self):
        r = self.run_script("--dry-run")
        self.assertEqual(r.returncode, 0, r.stderr)
        org = r.stdout.index(
            "gh api -X PUT orgs/example-org/actions/permissions/workflow"
        )
        repo = r.stdout.index(
            "gh api -X PUT repos/example-org/example-fleet/actions/permissions/workflow"
        )
        self.assertLess(org, repo)

    def test_org_409_prints_both_pastes_in_order_and_fails_the_read_back(self):
        r = self.run_script(GH_ORG="fail", GH_REPO="fail", GH_READ="false")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("an owner runs these in order", r.stderr)
        org = r.stderr.index(
            "gh api -X PUT orgs/example-org/actions/permissions/workflow"
        )
        repo = r.stderr.index(
            "gh api -X PUT repos/example-org/example-fleet/actions/permissions/workflow"
        )
        self.assertLess(org, repo)
        self.assertIn("still cannot open pull requests", r.stderr)
        self.assertIn("409", r.stderr)

    def test_both_calls_succeeding_exits_zero(self):
        r = self.run_script()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("created https://github.com/example-org/example-fleet", r.stdout)
        log = (self.tmp / "gh.log").read_text()
        self.assertLess(
            log.index("orgs/example-org/actions/permissions/workflow"),
            log.index("repos/example-org/example-fleet/actions/permissions/workflow"),
        )


if __name__ == "__main__":
    unittest.main()
