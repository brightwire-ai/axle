"""new-repos.sh creates the fleet and content repositories and prints the identities tfvars."""

import os
import subprocess
import tempfile
import textwrap
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
FIX = ROOT / "tests" / "fixtures"
REPOS = HERE.parent / "new-repos.sh"
FLEET = HERE.parent / "new-fleet.sh"


def stub() -> str:
    return textwrap.dedent("""\
        #!/usr/bin/env python3
        import os, sys
        line = " ".join(sys.argv[1:])
        open(os.environ["GH_LOG"], "a").write(line + "\\n")
        exists = set(os.environ.get("GH_EXISTS", "").split())
        if sys.argv[1:3] == ["repo", "view"]:
            sys.exit(0 if sys.argv[3] in exists else 1)
        if sys.argv[1:3] == ["repo", "create"]:
            sys.exit(0)
        if sys.argv[1] == "api" and "permissions/workflow" in line and "-X" in sys.argv:
            sys.exit(0)
        if sys.argv[1] == "api" and "permissions/workflow" in line:
            print("true")
            sys.exit(0)
        if sys.argv[1] == "api" and "oidc/customization/sub" in line and "--jq" in sys.argv:
            name = line.split("repos/", 1)[1].split("/actions", 1)[0]
            org, repo = name.split("/", 1)
            print(f"repo:{org}@11/{repo}@22")
            sys.exit(0)
        if sys.argv[1] == "api" and "oidc" in line:
            sys.exit(0)
        sys.stderr.write("stub gh: " + line + "\\n")
        sys.exit(2)
        """)


class NewReposTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        gh = self.tmp / "gh"
        gh.write_text(stub())
        gh.chmod(0o755)
        self.env = dict(
            os.environ,
            PATH=f"{self.tmp}{os.pathsep}{os.environ['PATH']}",
            GH_LOG=str(self.tmp / "gh.log"),
        )
        (self.tmp / "gh.log").write_text("")

    def run_repos(self, *args, **env):
        return subprocess.run(
            ["bash", str(REPOS), "example-org", *args],
            capture_output=True,
            text=True,
            env=dict(self.env, **env),
        )

    def test_dry_run_sets_fleet_claims_and_content_repo_only(self):
        r = self.run_repos(
            "--fleet", "example-fleet", "--content", "example-content", "--dry-run"
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        org = r.stdout.index("orgs/example-org/actions/permissions/workflow")
        create = r.stdout.index("gh repo create example-org/example-fleet --private")
        self.assertLess(org, create)
        self.assertIn("gh repo create example-org/example-content --private", r.stdout)
        fleet = next(
            line
            for line in r.stdout.splitlines()
            if "example-fleet/actions/oidc" in line
        )
        content = next(
            line
            for line in r.stdout.splitlines()
            if "example-content/actions/oidc" in line
        )
        self.assertIn("job_workflow_ref", fleet)
        self.assertNotIn("job_workflow_ref", content)
        self.assertNotIn("github_repository_owner", r.stdout)

    def test_existing_repository_is_refused_without_adopt(self):
        r = self.run_repos(
            "--fleet", "example-fleet", GH_EXISTS="example-org/example-fleet"
        )
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("already exists", r.stderr)
        self.assertNotIn("github_repository_owner", r.stdout)
        log = (self.tmp / "gh.log").read_text()
        self.assertNotIn("repo create example-org/example-fleet", log)

    def test_prints_subject_prefixes_for_the_identities_stage(self):
        r = self.run_repos("--fleet", "example-fleet", "--content", "example-content")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn('github_repository_owner = "example-org"', r.stdout)
        self.assertIn('fleet_repository        = "example-fleet"', r.stdout)
        self.assertIn('"example-content"', r.stdout)
        self.assertIn(
            '"example-fleet" = "repo:example-org@11/example-fleet@22"', r.stdout
        )
        self.assertIn(
            '"example-content" = "repo:example-org@11/example-content@22"', r.stdout
        )

    def test_existing_fleet_push_is_what_dry_run_prints(self):
        r = subprocess.run(
            [
                "bash",
                str(FLEET),
                "example-org/example-fleet",
                "--existing",
                "--dry-run",
                "--inputs",
                str(FIX / "fleet-inputs.example.json"),
                "--answers",
                str(FIX / "fleet-install.example.yaml"),
                "--release",
                "v0.0.0-example",
                "--pins",
                str(FIX / "fleet-pins.example.yaml"),
            ],
            capture_output=True,
            text=True,
            env=self.env,
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("git push -u origin main", r.stdout)
        self.assertNotIn("gh repo create", r.stdout)


if __name__ == "__main__":
    unittest.main()
