#!/usr/bin/env python3
"""Unit tests for tools/maintainers/configure-github-governance.sh.

Uses a temporary stub `gh` binary on PATH to record every `gh api` invocation
and JSON payload without contacting GitHub.
"""

from __future__ import annotations

import json
import os
import re
import stat
import subprocess
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "tools" / "maintainers" / "configure-github-governance.sh"
RUNBOOK = ROOT / "docs" / "maintainers" / "github-governance-setup.md"
LABELS_FILE = ROOT / ".github" / "labels.yml"

sys.path.insert(0, str(ROOT / "ci"))
from lint_report import layering_pattern  # noqa: E402

GH_STUB = textwrap.dedent(
    """\
    #!/usr/bin/env python3
    import json
    import os
    import sys
    from pathlib import Path
    from urllib.parse import parse_qs, unquote, urlsplit


    def load_state(path: Path) -> dict:
        return json.loads(path.read_text(encoding="utf-8"))


    def save_state(path: Path, state: dict) -> None:
        path.write_text(json.dumps(state), encoding="utf-8")


    def main() -> int:
        args = sys.argv[1:]
        state_path = Path(os.environ["GH_STUB_STATE"])
        state = load_state(state_path)
        if len(args) >= 2 and args[0] == "auth" and args[1] == "status":
            status_text = state.get(
                "auth_status",
                "github.com\\n  - Token scopes: 'admin:org', 'repo'",
            )
            print(status_text)
            return 0
        if not args or args[0] != "api":
            print(f"unsupported gh command: {args}", file=sys.stderr)
            return 2

        method = None
        input_src = None
        endpoint = None
        headers = []
        i = 1
        while i < len(args):
            tok = args[i]
            if tok in ("-X", "--method"):
                method = args[i + 1].upper()
                i += 2
            elif tok in ("-H", "--header"):
                headers.append(args[i + 1])
                i += 2
            elif tok == "--input":
                input_src = args[i + 1]
                i += 2
            elif tok.startswith("-"):
                i += 1
            else:
                endpoint = tok
                i += 1

        if endpoint is None:
            print("missing endpoint", file=sys.stderr)
            return 2

        payload = None
        if input_src == "-":
            raw = sys.stdin.read()
            payload = json.loads(raw) if raw.strip() else None
        elif input_src:
            payload = json.loads(Path(input_src).read_text(encoding="utf-8"))

        if method is None:
            method = "POST" if payload is not None else "GET"

        log_path = Path(os.environ["GH_STUB_LOG"])
        with log_path.open("a", encoding="utf-8") as fh:
            fh.write(
                json.dumps(
                    {
                        "method": method,
                        "endpoint": endpoint,
                        "payload": payload,
                        "headers": headers,
                    }
                )
                + "\\n"
            )

        parsed = urlsplit(endpoint)
        path = parsed.path
        query = parse_qs(parsed.query)
        parts = [p for p in path.split("/") if p]

        # GET /orgs/<org>/teams/<slug>
        if method == "GET" and len(parts) == 4 and parts[0] == "orgs" and parts[2] == "teams":
            slug = unquote(parts[3])
            for team in state.get("teams", []):
                if team["slug"] == slug:
                    print(json.dumps(team))
                    return 0
            print(json.dumps({"message": "Not Found"}), file=sys.stderr)
            return 1

        # POST /orgs/<org>/teams
        if method == "POST" and len(parts) == 3 and parts[0] == "orgs" and parts[2] == "teams":
            team_id = state.get("next_team_id", 101)
            state["next_team_id"] = team_id + 1
            slug = payload["name"].lower().replace(" ", "-")
            team = {
                "id": team_id,
                "name": payload["name"],
                "slug": slug,
                "privacy": payload.get("privacy", "closed"),
            }
            state.setdefault("teams", []).append(team)
            save_state(state_path, state)
            print(json.dumps(team))
            return 0

        def team_repo(parts: list[str]) -> bool:
            return (
                len(parts) == 7
                and parts[0] == "orgs"
                and parts[2] == "teams"
                and parts[4] == "repos"
            )

        # GET /orgs/<org>/teams/<slug>/repos/<owner>/<repo>
        if method == "GET" and team_repo(parts):
            slug = unquote(parts[3])
            scripted = state.get("team_repo_http")
            responses = state.get("team_repo_responses")
            if isinstance(responses, list) and responses:
                scripted = responses.pop(0)
                save_state(state_path, state)
            if scripted == 204:
                return 0
            if scripted == 403:
                print(json.dumps({"message": "Forbidden"}), file=sys.stderr)
                return 1
            access = state.get("team_repo_access", {}).get(slug)
            if access is None:
                print(json.dumps({"message": "Not Found"}), file=sys.stderr)
                return 1
            print(json.dumps(access))
            return 0

        # PUT /orgs/<org>/teams/<slug>/repos/<owner>/<repo>
        if method == "PUT" and team_repo(parts):
            if state.get("team_repo_put_fails"):
                print(json.dumps({"message": "Forbidden"}), file=sys.stderr)
                return 1
            slug = unquote(parts[3])
            perm = (payload or {}).get("permission", "")
            flags = {
                "admin": perm == "admin",
                "maintain": perm in {"admin", "maintain"},
                "push": perm in {"admin", "maintain", "push"},
                "triage": perm in {"admin", "maintain", "push", "triage"},
                "pull": perm in {"admin", "maintain", "push", "triage", "pull"},
            }
            record = {"role_name": perm, "permissions": flags}
            state.setdefault("team_repo_access", {})[slug] = record
            save_state(state_path, state)
            print(json.dumps(record))
            return 0

        # PUT /repos/<org>/<repo>/environments/<env>
        if method == "PUT" and len(parts) == 5 and parts[0] == "repos" and parts[3] == "environments":
            env_name = unquote(parts[4])
            state.setdefault("environments", {})[env_name] = payload
            save_state(state_path, state)
            print(json.dumps({"name": env_name, **(payload or {})}))
            return 0

        # GET /repos/<org>/<repo>/environments/<env>/deployment-branch-policies
        if (
            method == "GET"
            and len(parts) == 6
            and parts[0] == "repos"
            and parts[3] == "environments"
            and parts[5] == "deployment-branch-policies"
        ):
            env_name = unquote(parts[4])
            policies = state.get("deployment_branch_policies", {}).get(env_name, [])
            print(json.dumps({"total_count": len(policies), "branch_policies": policies}))
            return 0

        # POST /repos/<org>/<repo>/environments/<env>/deployment-branch-policies
        if (
            method == "POST"
            and len(parts) == 6
            and parts[0] == "repos"
            and parts[3] == "environments"
            and parts[5] == "deployment-branch-policies"
        ):
            env_name = unquote(parts[4])
            policies = state.setdefault("deployment_branch_policies", {}).setdefault(env_name, [])
            policy = {"id": len(policies) + 1, **(payload or {})}
            policies.append(policy)
            save_state(state_path, state)
            print(json.dumps(policy))
            return 0

        # GET /repos/<org>/<repo>/rulesets
        if method == "GET" and len(parts) == 4 and parts[0] == "repos" and parts[3] == "rulesets":
            print(json.dumps(state.get("rulesets", [])))
            return 0

        # POST /repos/<org>/<repo>/rulesets
        if method == "POST" and len(parts) == 4 and parts[0] == "repos" and parts[3] == "rulesets":
            ruleset_id = state.get("next_ruleset_id", 99)
            state["next_ruleset_id"] = ruleset_id + 1
            rs = {"id": ruleset_id, **(payload or {})}
            state.setdefault("rulesets", []).append(rs)
            save_state(state_path, state)
            print(json.dumps(rs))
            return 0

        # PUT /repos/<org>/<repo>/rulesets/<id>
        if method == "PUT" and len(parts) == 5 and parts[0] == "repos" and parts[3] == "rulesets":
            rs_id = int(parts[4])
            rs = {"id": rs_id, **(payload or {})}
            state["rulesets"] = [
                rs if r.get("id") == rs_id else r for r in state.get("rulesets", [])
            ]
            save_state(state_path, state)
            print(json.dumps(rs))
            return 0

        # GET /repos/<org>/<repo>/labels
        if method == "GET" and len(parts) == 4 and parts[0] == "repos" and parts[3] == "labels":
            page = int(query.get("page", ["1"])[0])
            per_page = int(query.get("per_page", ["100"])[0])
            labels = state.get("labels", [])
            start = (page - 1) * per_page
            print(json.dumps(labels[start : start + per_page]))
            return 0

        # POST /repos/<org>/<repo>/labels
        if method == "POST" and len(parts) == 4 and parts[0] == "repos" and parts[3] == "labels":
            state.setdefault("labels", []).append(payload)
            save_state(state_path, state)
            print(json.dumps(payload))
            return 0

        # PATCH /repos/<org>/<repo>/labels/<name>
        if method == "PATCH" and len(parts) == 5 and parts[0] == "repos" and parts[3] == "labels":
            target = unquote(parts[4]).lower()
            updated = []
            for lbl in state.get("labels", []):
                if lbl["name"].lower() == target:
                    updated.append(
                        {
                            "name": payload.get("new_name", payload.get("name", lbl["name"])),
                            "color": payload.get("color", lbl["color"]),
                            "description": payload.get("description", lbl.get("description", "")),
                        }
                    )
                else:
                    updated.append(lbl)
            state["labels"] = updated
            save_state(state_path, state)
            print(json.dumps(payload))
            return 0

        print(f"unhandled request: {method} {endpoint}", file=sys.stderr)
        return 1


    if __name__ == "__main__":
        sys.exit(main())
    """
)


def parse_expected_catalog_names(path: Path) -> list[str]:
    names: list[str] = []
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if line.startswith("- name:"):
            val = line.split(":", 1)[1].strip().strip('"').strip("'")
            if val != "maintainer:name":
                names.append(val)
    return names


class ConfigureGithubGovernanceTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.tmp_path = Path(self.tmp.name)
        self.bin_dir = self.tmp_path / "bin"
        self.bin_dir.mkdir()
        self.gh_path = self.bin_dir / "gh"
        self.gh_path.write_text(GH_STUB, encoding="utf-8")
        self.gh_path.chmod(self.gh_path.stat().st_mode | stat.S_IXUSR)

        self.log_path = self.tmp_path / "gh.log"
        self.state_path = self.tmp_path / "gh_state.json"

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def write_state(self, state: dict) -> None:
        self.state_path.write_text(json.dumps(state), encoding="utf-8")

    def read_calls(self) -> list[dict]:
        if not self.log_path.exists():
            return []
        return [
            json.loads(line)
            for line in self.log_path.read_text(encoding="utf-8").splitlines()
            if line.strip()
        ]

    def run_script(
        self, *args: str, state: dict | None = None
    ) -> subprocess.CompletedProcess[str]:
        self.write_state(state or {})
        if self.log_path.exists():
            self.log_path.unlink()
        env = os.environ.copy()
        env["PATH"] = f"{self.bin_dir}:{env.get('PATH', '')}"
        env["GH_STUB_LOG"] = str(self.log_path)
        env["GH_STUB_STATE"] = str(self.state_path)
        return subprocess.run(
            [str(SCRIPT), *args],
            cwd=str(ROOT),
            env=env,
            capture_output=True,
            text=True,
        )

    def write_sample_labels(self) -> Path:
        sample = self.tmp_path / "labels.yml"
        sample.write_text(
            textwrap.dedent(
                """\
                # Sample label catalog
                - name: bug
                  color: "d73a4a"
                  description: A defect in behavior

                - name: priority/P0
                  color: "b60205"
                  description: Highest priority

                - name: "maintainer:name"
                  color: "c5def5"
                  description: "Claim prefix placeholder. Do not create."

                - name: tier:red
                  color: "b60205"
                  description: Red governance tier

                - name: tier:green
                  color: "0e8a16"
                  description: Green governance tier
                """
            ),
            encoding="utf-8",
        )
        return sample

    def test_dry_run_default_makes_zero_mutating_calls(self) -> None:
        proc = self.run_script("--org", "example-org", "--repo", "example-repo")
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)

        calls = self.read_calls()
        mutating = [
            c for c in calls if c["method"] in {"POST", "PUT", "PATCH", "DELETE"}
        ]
        self.assertEqual(
            mutating,
            [],
            msg=f"default dry-run must perform zero mutating calls, got: {mutating}",
        )
        self.assertIn("/orgs/example-org/teams", proc.stdout)
        self.assertIn(
            "/repos/example-org/example-repo/environments/sandbox-verify", proc.stdout
        )
        self.assertIn("axle-main-governance", proc.stdout)
        self.assertIn("ci required", proc.stdout)
        self.assertIn('"integration_id": 15368', proc.stdout)
        self.assertIn("DCO sign-off", proc.stdout)
        self.assertIn("required_linear_history", proc.stdout)
        self.assertIn(
            "/orgs/example-org/teams/org-maintainers/repos/example-org/example-repo",
            proc.stdout,
        )
        self.assertIn('"permission": "pull"', proc.stdout)
        self.assertIn("/repos/example-org/example-repo/labels", proc.stdout)

    def test_explicit_dry_run_makes_zero_mutating_calls(self) -> None:
        proc = self.run_script(
            "--org", "example-org", "--repo", "example-repo", "--dry-run"
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        mutating = [
            c
            for c in self.read_calls()
            if c["method"] in {"POST", "PUT", "PATCH", "DELETE"}
        ]
        self.assertEqual(mutating, [])

    def test_apply_bootstraps_fresh_repository(self) -> None:
        proc = self.run_script(
            "--org",
            "example-org",
            "--repo",
            "example-repo",
            "--apply",
            state={"next_team_id": 501},
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        calls = self.read_calls()

        # 1. Teams created with privacy=closed
        team_posts = [
            c
            for c in calls
            if c["method"] == "POST" and c["endpoint"] == "/orgs/example-org/teams"
        ]
        self.assertEqual(
            [c["payload"]["name"] for c in team_posts],
            ["org-maintainers", "core-owners"],
        )
        for call in team_posts:
            self.assertEqual(call["payload"]["privacy"], "closed")

        # Maintainers team gets repository read before it is an environment reviewer.
        team_repo = (
            "/orgs/example-org/teams/org-maintainers/repos/example-org/example-repo"
        )
        perm_indexes = [
            i
            for i, call in enumerate(calls)
            if call["method"] == "PUT" and call["endpoint"] == team_repo
        ]
        env_indexes = [
            i
            for i, call in enumerate(calls)
            if call["method"] == "PUT"
            and call["endpoint"]
            == "/repos/example-org/example-repo/environments/sandbox-verify"
        ]
        self.assertEqual(len(perm_indexes), 1)
        self.assertEqual(calls[perm_indexes[0]]["payload"], {"permission": "pull"})
        self.assertEqual(len(env_indexes), 1)
        self.assertLess(perm_indexes[0], env_indexes[0])

        # 2. Sandbox environment configured with resolved maintainers team ID (501)
        env_puts = [
            c
            for c in calls
            if c["method"] == "PUT"
            and c["endpoint"]
            == "/repos/example-org/example-repo/environments/sandbox-verify"
        ]
        self.assertEqual(len(env_puts), 1)
        env_payload = env_puts[0]["payload"]
        self.assertEqual(env_payload["reviewers"], [{"type": "Team", "id": 501}])
        self.assertEqual(
            env_payload["deployment_branch_policy"],
            {"protected_branches": False, "custom_branch_policies": True},
        )
        branch_policy_posts = [
            c
            for c in calls
            if c["method"] == "POST"
            and c["endpoint"]
            == "/repos/example-org/example-repo/environments/sandbox-verify/deployment-branch-policies"
        ]
        self.assertEqual(len(branch_policy_posts), 1)
        self.assertEqual(
            branch_policy_posts[0]["payload"], {"name": "*", "type": "branch"}
        )

        # 3. Main branch ruleset created with exact governance rules
        rs_posts = [
            c
            for c in calls
            if c["method"] == "POST"
            and c["endpoint"] == "/repos/example-org/example-repo/rulesets"
        ]
        self.assertEqual(len(rs_posts), 1)
        rs = rs_posts[0]["payload"]
        self.assertEqual(rs["name"], "axle-main-governance")
        self.assertEqual(rs["target"], "branch")
        self.assertEqual(rs["enforcement"], "active")
        self.assertEqual(
            rs["bypass_actors"],
            [
                {
                    "actor_id": 5,
                    "actor_type": "RepositoryRole",
                    "bypass_mode": "pull_request",
                }
            ],
        )
        self.assertEqual(rs["conditions"]["ref_name"]["include"], ["~DEFAULT_BRANCH"])

        rules_by_type = {rule["type"]: rule for rule in rs["rules"]}
        self.assertIn("deletion", rules_by_type)
        self.assertIn("non_fast_forward", rules_by_type)

        pr_params = rules_by_type["pull_request"]["parameters"]
        self.assertEqual(pr_params["required_approving_review_count"], 0)
        self.assertTrue(pr_params["dismiss_stale_reviews_on_push"])
        self.assertTrue(pr_params["require_code_owner_review"])
        self.assertFalse(pr_params["require_last_push_approval"])

        checks_params = rules_by_type["required_status_checks"]["parameters"]
        self.assertTrue(checks_params["strict_required_status_checks_policy"])
        self.assertEqual(
            checks_params["required_status_checks"],
            [
                {"context": "ci required", "integration_id": 15368},
                {"context": "DCO sign-off", "integration_id": 15368},
            ],
        )
        self.assertEqual(
            rules_by_type["required_linear_history"],
            {"type": "required_linear_history"},
        )

        mq_params = rules_by_type["merge_queue"]["parameters"]
        self.assertEqual(mq_params["merge_method"], "SQUASH")
        self.assertEqual(mq_params["grouping_strategy"], "ALLGREEN")
        self.assertEqual(mq_params["check_response_timeout_minutes"], 60)

        # 4. Catalog labels created from .github/labels.yml, skipping maintainer:name
        label_posts = [
            c
            for c in calls
            if c["method"] == "POST"
            and c["endpoint"] == "/repos/example-org/example-repo/labels"
        ]
        created_names = [c["payload"]["name"] for c in label_posts]
        expected_names = parse_expected_catalog_names(LABELS_FILE)
        self.assertEqual(created_names, expected_names)
        self.assertNotIn("maintainer:name", created_names)
        for call in label_posts:
            self.assertRegex(call["payload"]["color"], r"^[0-9a-fA-F]{6}$")
            self.assertLessEqual(len(call["payload"]["description"]), 100)

    def test_apply_is_idempotent_when_resources_exist(self) -> None:
        labels_file = self.write_sample_labels()
        existing_state = {
            "teams": [
                {
                    "id": 777,
                    "slug": "org-maintainers",
                    "name": "org-maintainers",
                    "privacy": "closed",
                },
                {
                    "id": 888,
                    "slug": "core-owners",
                    "name": "core-owners",
                    "privacy": "closed",
                },
            ],
            "deployment_branch_policies": {
                "sandbox-verify": [{"id": 1, "name": "*", "type": "branch"}],
            },
            "rulesets": [
                {"id": 42, "name": "axle-main-governance"},
            ],
            "team_repo_access": {
                "org-maintainers": {
                    "role_name": "push",
                    "permissions": {
                        "admin": False,
                        "maintain": False,
                        "push": True,
                        "triage": True,
                        "pull": True,
                    },
                }
            },
            "labels": [
                {"name": "bug", "color": "000000", "description": "old"},
                {"name": "priority/P0", "color": "000000", "description": "old"},
                {"name": "tier:red", "color": "000000", "description": "old"},
            ],
        }
        proc = self.run_script(
            "--org",
            "example-org",
            "--repo",
            "example-repo",
            "--labels-file",
            str(labels_file),
            "--apply",
            state=existing_state,
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        calls = self.read_calls()

        # No duplicate team POSTs
        team_posts = [
            c
            for c in calls
            if c["method"] == "POST" and c["endpoint"] == "/orgs/example-org/teams"
        ]
        self.assertEqual(team_posts, [])

        # Existing push access is left in place (pull is not granted again).
        perm_puts = [
            c
            for c in calls
            if c["method"] == "PUT"
            and c["endpoint"]
            == "/orgs/example-org/teams/org-maintainers/repos/example-org/example-repo"
        ]
        self.assertEqual(perm_puts, [])

        # Sandbox env uses existing maintainers team ID 777 and skips duplicate branch policy
        env_puts = [
            c
            for c in calls
            if c["method"] == "PUT"
            and c["endpoint"]
            == "/repos/example-org/example-repo/environments/sandbox-verify"
        ]
        self.assertEqual(len(env_puts), 1)
        self.assertEqual(
            env_puts[0]["payload"]["reviewers"], [{"type": "Team", "id": 777}]
        )
        branch_policy_posts = [
            c
            for c in calls
            if c["method"] == "POST"
            and c["endpoint"]
            == "/repos/example-org/example-repo/environments/sandbox-verify/deployment-branch-policies"
        ]
        self.assertEqual(branch_policy_posts, [])

        # Ruleset updated via PUT /rulesets/42 (no POST)
        rs_posts = [
            c
            for c in calls
            if c["method"] == "POST"
            and c["endpoint"] == "/repos/example-org/example-repo/rulesets"
        ]
        rs_puts = [
            c
            for c in calls
            if c["method"] == "PUT"
            and c["endpoint"] == "/repos/example-org/example-repo/rulesets/42"
        ]
        self.assertEqual(rs_posts, [])
        self.assertEqual(len(rs_puts), 1)

        # Existing labels updated via PATCH (URL-encoded), missing label created via POST
        label_patches = [
            c
            for c in calls
            if c["method"] == "PATCH"
            and c["endpoint"].startswith("/repos/example-org/example-repo/labels/")
        ]
        patch_endpoints = [c["endpoint"] for c in label_patches]
        self.assertEqual(
            patch_endpoints,
            [
                "/repos/example-org/example-repo/labels/bug",
                "/repos/example-org/example-repo/labels/priority%2FP0",
                "/repos/example-org/example-repo/labels/tier%3Ared",
            ],
        )

        label_posts = [
            c
            for c in calls
            if c["method"] == "POST"
            and c["endpoint"] == "/repos/example-org/example-repo/labels"
        ]
        self.assertEqual([c["payload"]["name"] for c in label_posts], ["tier:green"])

        # Placeholder never created or patched
        all_label_names = [c["payload"].get("name") for c in label_posts] + [
            c["payload"].get("new_name", c["payload"].get("name"))
            for c in label_patches
        ]
        self.assertNotIn("maintainer:name", all_label_names)

    def test_require_independent_review_and_custom_names(self) -> None:
        labels_file = self.write_sample_labels()
        proc = self.run_script(
            "--org",
            "example-org",
            "--repo",
            "example-repo",
            "--maintainers-team",
            "custom-maintainers",
            "--owners-team",
            "custom-owners",
            "--sandbox-env",
            "custom-sandbox",
            "--sandbox-branch-pattern",
            "main",
            "--labels-file",
            str(labels_file),
            "--required-approvals",
            "2",
            "--no-admin-bypass",
            "--require-independent-review",
            "--independent-review-integration-id",
            "424242",
            "--apply",
            state={"next_team_id": 201},
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        calls = self.read_calls()

        team_posts = [
            c
            for c in calls
            if c["method"] == "POST" and c["endpoint"] == "/orgs/example-org/teams"
        ]
        self.assertEqual(
            [c["payload"]["name"] for c in team_posts],
            ["custom-maintainers", "custom-owners"],
        )

        env_puts = [
            c
            for c in calls
            if c["method"] == "PUT"
            and c["endpoint"]
            == "/repos/example-org/example-repo/environments/custom-sandbox"
        ]
        self.assertEqual(len(env_puts), 1)
        self.assertEqual(
            env_puts[0]["payload"]["reviewers"], [{"type": "Team", "id": 201}]
        )
        branch_policy_posts = [
            c
            for c in calls
            if c["method"] == "POST"
            and c["endpoint"]
            == "/repos/example-org/example-repo/environments/custom-sandbox/deployment-branch-policies"
        ]
        self.assertEqual(len(branch_policy_posts), 1)
        self.assertEqual(
            branch_policy_posts[0]["payload"], {"name": "main", "type": "branch"}
        )

        rs_posts = [
            c
            for c in calls
            if c["method"] == "POST"
            and c["endpoint"] == "/repos/example-org/example-repo/rulesets"
        ]
        self.assertEqual(len(rs_posts), 1)
        self.assertEqual(rs_posts[0]["payload"]["bypass_actors"], [])
        rules_by_type = {r["type"]: r for r in rs_posts[0]["payload"]["rules"]}
        pr_params = rules_by_type["pull_request"]["parameters"]
        self.assertEqual(pr_params["required_approving_review_count"], 2)
        self.assertTrue(pr_params["require_code_owner_review"])

        checks = rules_by_type["required_status_checks"]["parameters"][
            "required_status_checks"
        ]
        self.assertEqual(
            checks,
            [
                {"context": "ci required", "integration_id": 15368},
                {"context": "DCO sign-off", "integration_id": 15368},
                {"context": "axle/independent-review", "integration_id": 424242},
            ],
        )
        self.assertIn(
            "required_linear_history",
            {rule["type"] for rule in rs_posts[0]["payload"]["rules"]},
        )

    def test_missing_admin_org_scope_warns_on_dry_run_and_fails_on_apply(self) -> None:
        labels_file = self.write_sample_labels()
        state = {"auth_status": "github.com\n  - Token scopes: 'read:org', 'repo'"}

        dry = self.run_script(
            "--org",
            "example-org",
            "--repo",
            "example-repo",
            "--labels-file",
            str(labels_file),
            state=state,
        )
        self.assertEqual(dry.returncode, 0, msg=dry.stderr)
        self.assertIn("gh auth refresh -h github.com -s admin:org", dry.stdout)

        apply = self.run_script(
            "--org",
            "example-org",
            "--repo",
            "example-repo",
            "--labels-file",
            str(labels_file),
            "--apply",
            state=state,
        )
        self.assertNotEqual(apply.returncode, 0)
        self.assertIn("gh auth refresh -h github.com -s admin:org", apply.stderr)
        mutating = [
            c
            for c in self.read_calls()
            if c["method"] in {"POST", "PUT", "PATCH", "DELETE"}
        ]
        self.assertEqual(mutating, [])

    def test_missing_or_invalid_args_fails(self) -> None:
        missing_org = self.run_script("--repo", "example-repo")
        self.assertNotEqual(missing_org.returncode, 0)

        missing_repo = self.run_script("--org", "example-org")
        self.assertNotEqual(missing_repo.returncode, 0)

        for bad_org in ("bad/org", "bad org", "org?x=1", "..", "org#frag"):
            res = self.run_script("--org", bad_org, "--repo", "example-repo")
            self.assertNotEqual(
                res.returncode, 0, msg=f"expected --org {bad_org!r} to fail"
            )

        for bad_repo in (
            "example-org/example-repo",
            "bad repo",
            "repo?x=1",
            "..",
            "repo#frag",
        ):
            res = self.run_script("--org", "example-org", "--repo", bad_repo)
            self.assertNotEqual(
                res.returncode, 0, msg=f"expected --repo {bad_repo!r} to fail"
            )

        missing_review_app = self.run_script(
            "--org",
            "example-org",
            "--repo",
            "example-repo",
            "--require-independent-review",
        )
        self.assertNotEqual(missing_review_app.returncode, 0)
        self.assertIn("independent-review-integration-id", missing_review_app.stderr)

        for bad_app_id in ("0", "-1", "abc", "15368abc", "01"):
            res = self.run_script(
                "--org",
                "example-org",
                "--repo",
                "example-repo",
                "--require-independent-review",
                "--independent-review-integration-id",
                bad_app_id,
            )
            self.assertNotEqual(
                res.returncode,
                0,
                msg=f"expected reviewer app id {bad_app_id!r} to fail",
            )

        app_id_without_flag = self.run_script(
            "--org",
            "example-org",
            "--repo",
            "example-repo",
            "--independent-review-integration-id",
            "424242",
        )
        self.assertNotEqual(app_id_without_flag.returncode, 0)

        for bad_approvals in ("-1", "abc", ""):
            res = self.run_script(
                "--org",
                "example-org",
                "--repo",
                "example-repo",
                "--required-approvals",
                bad_approvals,
            )
            self.assertNotEqual(
                res.returncode,
                0,
                msg=f"expected --required-approvals {bad_approvals!r} to fail",
            )

    def test_reviewer_without_read_fails_before_the_environment_is_set(self) -> None:
        labels_file = self.write_sample_labels()
        proc = self.run_script(
            "--org",
            "example-org",
            "--repo",
            "example-repo",
            "--labels-file",
            str(labels_file),
            "--apply",
            state={
                "teams": [
                    {
                        "id": 501,
                        "slug": "org-maintainers",
                        "name": "org-maintainers",
                        "privacy": "closed",
                    },
                    {
                        "id": 502,
                        "slug": "core-owners",
                        "name": "core-owners",
                        "privacy": "closed",
                    },
                ],
                "team_repo_access": {
                    "org-maintainers": {
                        "role_name": "custom",
                        "permissions": {
                            "admin": False,
                            "maintain": False,
                            "push": False,
                            "triage": False,
                            "pull": False,
                        },
                    }
                },
            },
        )
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("without read", proc.stderr)
        env_puts = [
            c
            for c in self.read_calls()
            if c["method"] == "PUT"
            and c["endpoint"]
            == "/repos/example-org/example-repo/environments/sandbox-verify"
        ]
        self.assertEqual(env_puts, [])

    def _team_state(self, **extra: object) -> dict:
        state = {
            "teams": [
                {
                    "id": 501,
                    "slug": "org-maintainers",
                    "name": "org-maintainers",
                    "privacy": "closed",
                },
                {
                    "id": 502,
                    "slug": "core-owners",
                    "name": "core-owners",
                    "privacy": "closed",
                },
            ]
        }
        state.update(extra)
        return state

    def _team_repo_gets(self) -> list[dict]:
        endpoint = (
            "/orgs/example-org/teams/org-maintainers/repos/example-org/example-repo"
        )
        return [
            call
            for call in self.read_calls()
            if call["method"] == "GET" and call["endpoint"] == endpoint
        ]

    def test_team_read_204_empty_body_is_access_on_dry_run_and_apply(self) -> None:
        labels_file = self.write_sample_labels()
        accept = "application/vnd.github.v3.repository+json"
        for extra in ((), ("--apply",)):
            proc = self.run_script(
                "--org",
                "example-org",
                "--repo",
                "example-repo",
                "--labels-file",
                str(labels_file),
                *extra,
                state=self._team_state(team_repo_http=204),
            )
            self.assertEqual(proc.returncode, 0, msg=proc.stderr)
            self.assertNotIn("Traceback", proc.stderr)
            self.assertNotIn("planning pull grant", proc.stdout)
            self.assertIn("empty permission body", proc.stdout)
            gets = self._team_repo_gets()
            self.assertGreaterEqual(len(gets), 1)
            for call in gets:
                self.assertTrue(
                    any(accept in header for header in call["headers"]),
                    msg=call["headers"],
                )
            perm_puts = [
                call
                for call in self.read_calls()
                if call["method"] == "PUT" and call["endpoint"] == gets[0]["endpoint"]
            ]
            self.assertEqual(perm_puts, [])

    def test_confirm_after_grant_accepts_204_empty_body(self) -> None:
        labels_file = self.write_sample_labels()
        accept = "application/vnd.github.v3.repository+json"
        proc = self.run_script(
            "--org",
            "example-org",
            "--repo",
            "example-repo",
            "--labels-file",
            str(labels_file),
            "--apply",
            state=self._team_state(team_repo_responses=[404, 204]),
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        self.assertNotIn("Traceback", proc.stderr)
        gets = self._team_repo_gets()
        self.assertEqual(len(gets), 2)
        for call in gets:
            self.assertTrue(any(accept in header for header in call["headers"]))
        perm_puts = [
            call
            for call in self.read_calls()
            if call["method"] == "PUT" and call["endpoint"] == gets[0]["endpoint"]
        ]
        self.assertEqual(len(perm_puts), 1)
        self.assertEqual(perm_puts[0]["payload"], {"permission": "pull"})

    def test_dry_run_403_does_not_plan_a_pull_grant(self) -> None:
        labels_file = self.write_sample_labels()
        proc = self.run_script(
            "--org",
            "example-org",
            "--repo",
            "example-repo",
            "--labels-file",
            str(labels_file),
            state=self._team_state(team_repo_http=403),
        )
        self.assertNotEqual(proc.returncode, 0)
        self.assertNotIn("planning pull grant", proc.stdout)
        self.assertNotIn("planning pull grant", proc.stderr)
        self.assertIn("failed to read repository access", proc.stderr)
        self.assertEqual(
            [
                call
                for call in self.read_calls()
                if call["method"] == "PUT"
                and call["endpoint"].endswith(
                    "/teams/org-maintainers/repos/example-org/example-repo"
                )
            ],
            [],
        )

    def test_dco_workflow_reports_the_required_check_on_merge_group(self) -> None:
        workflow = (ROOT / ".github" / "workflows" / "dco.yml").read_text(
            encoding="utf-8"
        )
        self.assertIn("\n  merge_group:\n", workflow)
        self.assertIn("github.event.merge_group.head_ref", workflow)
        self.assertIn("name: DCO sign-off", workflow)
        self.assertNotIn("\n  pull_request_target:", workflow)

    def test_runbook_documents_pins_linear_history_and_behind_queue(self) -> None:
        text = RUNBOOK.read_text(encoding="utf-8")
        self.assertIn("15368", text)
        self.assertIn("DCO sign-off", text)
        self.assertIn("required_linear_history", text)
        self.assertIn("Allow merge commits", text)
        self.assertIn("strict_required_status_checks_policy", text)
        self.assertIn("BEHIND", text)
        self.assertIn("merge_group", text)
        self.assertIn("head_ref", text)
        self.assertIn("read access", text)
        self.assertIn('"permission": "pull"', text)
        self.assertIn("application/vnd.github.v3.repository+json", text)
        self.assertIn("250", text)
        self.assertIn("--independent-review-integration-id", text)

    def test_no_tenant_deployment_or_personal_names(self) -> None:
        ci_yml = (ROOT / ".github" / "workflows" / "ci.yml").read_text(encoding="utf-8")
        layer_re = re.compile(layering_pattern(ci_yml), re.IGNORECASE)

        # Derive forbidden identifiers dynamically from repo policy files so no
        # tenant, deployment, or personal identifier is duplicated here.
        forbidden_tokens: set[str] = set()
        slug_group = re.search(r"client-\(([^)]+)\)", layering_pattern(ci_yml))
        if slug_group:
            for slug in slug_group.group(1).split("|"):
                forbidden_tokens.add(slug.lower())

        codeowners = (ROOT / ".github" / "CODEOWNERS").read_text(encoding="utf-8")
        for m in re.finditer(r"@([A-Za-z0-9-]+)(/[A-Za-z0-9-]+)?", codeowners):
            handle = m.group(1).lower()
            forbidden_tokens.add(handle)
            if m.group(2) is None and "-" in handle:
                tail = handle.rsplit("-", 1)[-1]
                if len(tail) >= 4:
                    forbidden_tokens.add(tail)

        maintainer_md = (ROOT / "MAINTAINER.md").read_text(encoding="utf-8")
        for spoke in re.findall(r"`([a-z0-9]+)-product`", maintainer_md):
            forbidden_tokens.add(spoke.lower())
        for deploy in re.findall(r"`test:([a-z0-9-]+)`", maintainer_md):
            forbidden_tokens.add(deploy.lower())
        for env_prefix in re.findall(r"`([a-z0-9]+)-sandbox`", maintainer_md):
            forbidden_tokens.add(env_prefix.lower())

        self.assertTrue(
            forbidden_tokens, "expected dynamic forbidden identifier extraction"
        )

        for target in (SCRIPT, RUNBOOK, Path(__file__)):
            self.assertTrue(target.is_file(), msg=f"missing target file: {target}")
            text = target.read_text(encoding="utf-8")
            self.assertIsNone(
                layer_re.search(text),
                msg=f"layering pattern matched in {target}",
            )
            lower = text.lower()
            for token in sorted(forbidden_tokens):
                self.assertNotRegex(
                    lower,
                    rf"(?<![a-z0-9]){re.escape(token)}(?![a-z0-9])",
                    msg=f"forbidden identifier found in {target}",
                )


if __name__ == "__main__":
    unittest.main()
