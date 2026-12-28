#!/usr/bin/env python3
"""Tier rules, source signals, and label replacement for pr_labels.py."""

import json
import unittest
from pathlib import Path

import pr_labels

ROOT = Path(__file__).resolve().parents[2]
RULES_PATH = ROOT / ".github" / "tier-rules.yml"
LABELS_PATH = ROOT / ".github" / "labels.yml"
WORKFLOW_PATH = ROOT / ".github" / "workflows" / "pr-labels.yml"

NEW_LABELS = (
    "src:factory",
    "src:scrub",
    "src:agent",
    "src:hub",
    "src:human",
    "tier:green",
    "tier:yellow",
    "tier:red",
)


class RulesFileTest(unittest.TestCase):
    def setUp(self):
        self.rules = pr_labels.load_rules(RULES_PATH)

    def test_cites_the_maintainer_manual(self):
        self.assertIn("MAINTAINER.md", self.rules["cite"])
        self.assertEqual(self.rules["default"], "yellow")
        self.assertEqual(self.rules["version"], 1)

    def test_parsed_document_does_not_name_the_forbidden_label(self):
        blob = json.dumps(self.rules)
        self.assertNotIn("agent:antigravity", blob)

    def test_charts_github_and_a_docs_typo(self):
        self.assertEqual(self._tier(["charts/axle-spoke/values.yaml"]), "tier:yellow")
        self.assertEqual(self._tier(["charts/axle-hub/Chart.yaml"]), "tier:yellow")
        self.assertEqual(
            self._tier(
                ["charts/axle-platform/templates/admission/vap-image-digest.yaml"]
            ),
            "tier:red",
        )
        self.assertEqual(
            self._tier(["charts/axle-argocd-bootstrap/templates/appproject-hub.yaml"]),
            "tier:red",
        )
        self.assertEqual(
            self._tier(["charts/axle-hub/templates/runners/networkpolicies.yaml"]),
            "tier:red",
        )
        self.assertEqual(
            self._tier(["charts/axle-hub/templates/secrets/externalsecrets.yaml"]),
            "tier:red",
        )
        self.assertEqual(
            self._tier(["charts/axle-hub/templates/control-api/rbac.yaml"]),
            "tier:red",
        )
        self.assertEqual(
            self._tier(["charts/axle-hub/templates/keycloak/networkpolicy.yaml"]),
            "tier:red",
        )
        self.assertEqual(
            self._tier(["charts/axle-hub/templates/mail/externalsecrets.yaml"]),
            "tier:red",
        )
        self.assertEqual(
            self._tier(["charts/axle-hub/templates/mcp/image-gen-network.yaml"]),
            "tier:red",
        )
        self.assertEqual(
            self._tier(["charts/axle-hub/templates/chat/mention-router-egress.yaml"]),
            "tier:red",
        )
        self.assertEqual(
            self._tier(["charts/axle-spoke/templates/egress-proxy.yaml"]), "tier:red"
        )
        self.assertEqual(
            self._tier(["charts/axle-spoke/templates/rbac.yaml"]), "tier:red"
        )
        self.assertEqual(
            self._tier(["charts/axle-spoke/templates/networkpolicies.yaml"]), "tier:red"
        )
        self.assertEqual(
            self._tier(["charts/axle-spoke/templates/secrets.yaml"]), "tier:red"
        )
        self.assertEqual(self._tier([".github/workflows/ci.yml"]), "tier:red")
        self.assertEqual(self._tier([".github/CODEOWNERS"]), "tier:red")
        self.assertEqual(self._tier([".github/labels.yml"]), "tier:red")
        self.assertEqual(self._tier(["docs/maintainers/README.md"]), "tier:green")
        self.assertEqual(
            self._tier(["docs/prd/example.md", "docs/adr/ADR-000.md"]),
            "tier:green",
        )

    def test_codeowners_matches_tier_rules_red_paths(self):
        codeowners_path = ROOT / ".github" / "CODEOWNERS"
        owners_patterns = set()
        for raw in codeowners_path.read_text(encoding="utf-8").splitlines():
            line = raw.strip()
            if not line or line.startswith("#"):
                continue
            parts = line.split()
            pat = parts[0].lstrip("/")
            if pat.endswith("/"):
                pat = f"{pat}**"
            owners_patterns.add(pat)
            self.assertEqual(
                parts[1:],
                ["@brightwire-ai/core-owners"],
                f"expected @brightwire-ai/core-owners on {raw!r}",
            )
        self.assertEqual(owners_patterns, set(self.rules["red"]))

    def test_highest_colour_wins(self):
        self.assertEqual(
            self._tier(
                ["docs/maintainers/README.md", "services/runner/src/runner.mjs"]
            ),
            "tier:yellow",
        )
        self.assertEqual(
            self._tier(
                ["docs/maintainers/README.md", ".github/workflows/pr-labels.yml"]
            ),
            "tier:red",
        )
        self.assertEqual(
            self._tier(
                [
                    "services/runner/src/runner.mjs",
                    "charts/axle-platform/templates/admission/vap-image-digest.yaml",
                ]
            ),
            "tier:red",
        )

    def test_red_paths_from_the_manual(self):
        red = [
            "MAINTAINER.md",
            "AGENTS.md",
            "SECURITY.md",
            "LICENSE",
            "NOTICE",
            "docs/maintainers/policy.md",
            ".github/maintainer-policy.yml",
            "terraform/gcp/main.tf",
            "tools/release/import-release.sh",
            "keys/release.pub",
            "schemas/release-manifest.v1.json",
        ]
        for path in red:
            self.assertEqual(self._tier([path]), "tier:red", path)

    def test_tcb_security_paths_are_red_and_ordinary_service_paths_are_yellow(self):
        self.assertNotIn("policies/**", self.rules["red"])
        self.assertNotIn("services/control-api/**", self.rules["red"])
        self.assertNotIn("services/governed-gateway/**", self.rules["red"])
        self.assertNotIn("charts/**", self.rules["red"])
        for path in (
            "kit/hub-admin-assistant/security-floor.yaml",
            "schemas/hub-admin-policy.v1.json",
            "docs/skills/hub-admin/hub-tickets/SKILL.md",
            "docs/routines/hub-admin/pr-cleanup.md",
            "services/mcp-axle/src/edge.js",
            "tools/axle-assistant/axle_assistant.py",
            "fleet-template/.github/workflows/ci.yml",
            "fleet-template/policies/hub-admin.yaml",
            "ci/lint.sh",
            "tools/ci/kind-smoke.sh",
            "tools/maintainers/configure-github-governance.sh",
            "charts/axle-hub/templates/chat/channel-autojoin.yaml",
            "charts/axle-hub/templates/keycloak/realm-bootstrap-job.yaml",
            "charts/axle-hub/templates/mail/inbound.yaml",
            "charts/axle-spoke/templates/pulse.yaml",
            "charts/axle-spoke/templates/_helpers.tpl",
            "services/control-api/src/admission.js",
            "services/control-api/src/app.js",
            "services/control-api/src/assistant-rate.js",
            "services/control-api/src/assistant-session-contract.js",
            "services/control-api/src/assistant-sessions.js",
            "services/control-api/src/audit.js",
            "services/control-api/src/auth.js",
            "services/control-api/src/automerge.js",
            "services/control-api/src/breakglass.js",
            "services/control-api/src/chat-identities.js",
            "services/control-api/src/child-scope.js",
            "services/control-api/src/dispatch-grants.js",
            "services/control-api/src/github-oidc.js",
            "services/control-api/src/hub-admin-policy.js",
            "services/control-api/src/hub-admins.js",
            "services/control-api/src/hub-policy-defaults.js",
            "services/control-api/src/independent-review.js",
            "services/control-api/src/jwt.js",
            "services/control-api/src/mention-listener.js",
            "services/control-api/src/mention-loop-guard.js",
            "services/control-api/src/mention-queue-contract.js",
            "services/control-api/src/mention-queue.js",
            "services/control-api/src/mention-responders.js",
            "services/control-api/src/mention-router.js",
            "services/control-api/src/mergeclasses.js",
            "services/control-api/src/oidc.js",
            "services/control-api/src/packguard.js",
            "services/control-api/src/plans-contract.js",
            "services/control-api/src/plans.js",
            "services/control-api/src/repomerge.js",
            "services/control-api/src/repos.js",
            "services/control-api/src/reviews.js",
            "services/control-api/src/runner-audit.js",
            "services/control-api/src/runners.js",
            "services/control-api/src/scopes.js",
            "services/control-api/src/secrets.js",
            "services/control-api/src/server.js",
            "services/control-api/src/site-roles.js",
            "services/control-api/src/tokens.js",
            "services/control-api/src/toolgrant.js",
            "services/governed-gateway/src/auth.ts",
            "services/governed-gateway/src/guards.ts",
            "services/governed-gateway/src/jwt.ts",
            "services/governed-gateway/src/passthrough.ts",
            "services/governed-gateway/src/policy.ts",
            "services/governed-gateway/src/private-office.ts",
            "services/governed-gateway/src/signing.ts",
        ):
            self.assertEqual(self._tier([path]), "tier:red", path)

        for path in (
            "services/control-api/src/reporting.js",
            "services/control-api/src/telemetry.js",
            "services/governed-gateway/src/server.ts",
            "charts/axle-hub/templates/pulse/deployment.yaml",
            "charts/axle-spoke/values.yaml",
        ):
            self.assertEqual(self._tier([path]), "tier:yellow", path)

    def test_module_helm_charts_are_yellow_outside_tcb(self):
        self.assertNotIn("modules/*/chart/**", self.rules["red"])
        self.assertEqual(
            self._tier(["modules/example/chart/values.yaml"]), "tier:yellow"
        )
        self.assertEqual(
            self._tier(["modules/example/chart/templates/deploy.yaml"]),
            "tier:yellow",
        )
        self.assertEqual(self._tier(["modules/example/src/app.py"]), "tier:yellow")

    def test_unlisted_path_is_yellow(self):
        yellow = [
            "README.md",
            "package.json",
            "services/runner/src/runner.mjs",
            "modules/example/src/app.py",
        ]
        for path in yellow:
            self.assertEqual(self._tier([path]), "tier:yellow", path)

    def test_empty_diff_is_yellow(self):
        self.assertEqual(self._tier([]), "tier:yellow")

    def test_rename_counts_both_paths(self):
        files = [
            {
                "filename": "docs/moved.md",
                "previous_filename": "charts/axle-platform/values.yaml",
            }
        ]
        paths = pr_labels.paths_from_files(files)
        self.assertEqual(
            pr_labels.tier_label(pr_labels.tier_for_paths(paths, self.rules)),
            "tier:red",
        )
        files = [
            {
                "filename": "charts/axle-platform/values.yaml",
                "previous_filename": "docs/old.md",
            }
        ]
        paths = pr_labels.paths_from_files(files)
        self.assertEqual(
            pr_labels.tier_label(pr_labels.tier_for_paths(paths, self.rules)),
            "tier:red",
        )

    def test_source_from_branch_and_author(self):
        cases = [
            ("card/1", "someone", "src:factory"),
            ("card/1", "axle-maintainer[bot]", "src:factory"),
            ("cursor/scrub-batch-01-github", "octocat", "src:scrub"),
            ("cursor/scrub-batch-02", "axle-maintainer[bot]", "src:scrub"),
            ("cursor/scrub-batch", "octocat", "src:agent"),
            ("cursor/maintainer-policy", "octocat", "src:agent"),
            ("haa/unit", "octocat", "src:hub"),
            ("docs/plan", "axle-maintainer[bot]", "src:human"),
            ("agy/issue-2", "axle-maintainer-antigravity[bot]", "src:human"),
            ("fix/thing", "octocat", "src:human"),
            ("agy/issue-1", "some-other[bot]", "src:human"),
            ("Card/1", "octocat", "src:human"),
        ]
        for head, author, label in cases:
            got = pr_labels.source_for(head, author, self.rules)
            self.assertEqual(got, label, f"{head} {author}")
            self.assertNotEqual(got, "agent:antigravity")

    def _tier(self, paths):
        return pr_labels.tier_label(pr_labels.tier_for_paths(paths, self.rules))


class ReplacementTest(unittest.TestCase):
    def test_replaces_the_previous_tier_and_source(self):
        add, remove = pr_labels.plan_changes(
            ["tier:green", "src:human", "bug", "tier:yellow"],
            "src:factory",
            "tier:red",
        )
        self.assertEqual(add, ["src:factory", "tier:red"])
        self.assertEqual(remove, ["tier:green", "src:human", "tier:yellow"])

    def test_keeps_the_label_that_is_already_right(self):
        add, remove = pr_labels.plan_changes(
            ["src:agent", "tier:yellow", "feature"],
            "src:agent",
            "tier:yellow",
        )
        self.assertEqual(add, [])
        self.assertEqual(remove, [])

    def test_does_not_add_or_remove_the_forbidden_label(self):
        add, remove = pr_labels.plan_changes(
            ["agent:antigravity", "bug"],
            "src:human",
            "tier:green",
        )
        self.assertNotIn("agent:antigravity", add)
        self.assertNotIn("agent:antigravity", remove)
        self.assertEqual(add, ["src:human", "tier:green"])
        with self.assertRaises(pr_labels.RulesError):
            pr_labels.plan_changes([], "agent:antigravity", "tier:green")

    def test_apply_removes_the_old_tier_before_adding_the_new_one(self):
        rules = pr_labels.load_rules(RULES_PATH)

        class Recording:
            def __init__(self):
                self.calls = []

            def pull_files(self, number):
                return [
                    "charts/axle-platform/templates/admission/vap-image-digest.yaml"
                ]

            def labels(self, number):
                return ["tier:green", "src:human", "bug"]

            def remove_label(self, number, name):
                self.calls.append(("remove", name))

            def add_labels(self, number, names):
                self.calls.append(("add", tuple(names)))

        client = Recording()
        result = pr_labels.apply_once(
            client, rules, 7, "card/99", "axle-maintainer[bot]"
        )
        self.assertEqual(result["source"], "src:factory")
        self.assertEqual(result["tier"], "tier:red")
        self.assertEqual(
            client.calls,
            [
                ("remove", "tier:green"),
                ("remove", "src:human"),
                ("add", ("src:factory", "tier:red")),
            ],
        )


class GitHubClientTest(unittest.TestCase):
    def test_pagination_follows_the_api_host_and_counts_the_old_name(self):
        class Pages(pr_labels.GitHubClient):
            def __init__(self):
                super().__init__("example/repo", "secret-token")
                self.n = 0

            def _request(self, method, url, body=None):
                self.n += 1
                if self.n == 1:
                    return (
                        200,
                        [{"filename": "docs/a.md"}],
                        {
                            "Link": (
                                "<https://api.github.com/repos/example/repo/pulls/1/files"
                                '?page=2>; rel="next"'
                            )
                        },
                    )
                if "page=2" not in url:
                    raise AssertionError(url)
                return (
                    200,
                    [{"filename": "charts/x.yaml", "previous_filename": "docs/b.md"}],
                    {},
                )

        paths = Pages().pull_files(1)
        self.assertEqual(paths, ["docs/a.md", "charts/x.yaml", "docs/b.md"])

    def test_off_host_link_is_refused(self):
        class Off(pr_labels.GitHubClient):
            def __init__(self):
                super().__init__("example/repo", "secret-token")

            def _request(self, method, url, body=None):
                return (
                    200,
                    [{"filename": "docs/a.md"}],
                    {"Link": '<https://evil.example/next>; rel="next"'},
                )

        with self.assertRaises(pr_labels.GitHubError):
            Off().pull_files(1)

    def test_missing_label_names_the_catalog_and_hides_the_token(self):
        class Missing(pr_labels.GitHubClient):
            def __init__(self):
                super().__init__("example/repo", "secret-token")
                self.calls = []

            def _request(self, method, url, body=None):
                self.calls.append(method)
                if method == "GET" and url.endswith("files?per_page=100"):
                    return 200, [{"filename": "docs/typo.md"}], {}
                if method == "GET":
                    return 200, [{"name": "tier:red"}], {}
                if method == "DELETE":
                    return 204, None, {}
                if method == "POST":
                    return 422, {"message": "Label does not exist secret-token"}, {}
                raise AssertionError(method)

        client = Missing()
        with self.assertRaises(pr_labels.GitHubError) as caught:
            pr_labels.apply_once(
                client, pr_labels.load_rules(RULES_PATH), 4, "fix/typo", "octocat"
            )
        text = str(caught.exception)
        self.assertIn(".github/labels.yml", text)
        self.assertNotIn("secret-token", text)
        self.assertEqual(client.calls[:2], ["GET", "GET"])
        self.assertIn("DELETE", client.calls)
        self.assertEqual(client.calls[-1], "POST")
        self.assertLess(client.calls.index("DELETE"), client.calls.index("POST"))


class CatalogAndWorkflowTest(unittest.TestCase):
    def test_catalog_lists_the_new_labels(self):
        catalog = pr_labels.parse_document(LABELS_PATH.read_text(encoding="utf-8"))
        by_name = {row["name"]: row for row in catalog}
        self.assertNotIn("agent:antigravity", by_name)
        for name in NEW_LABELS:
            row = by_name[name]
            self.assertLessEqual(len(row["description"]), 100, name)
            self.assertRegex(row["color"], r"^[0-9a-fA-F]{6}$")
            self.assertTrue(row["description"])

    def test_workflow_does_not_check_out_the_head(self):
        text = WORKFLOW_PATH.read_text(encoding="utf-8")
        self.assertIn("pull_request_target:", text)
        self.assertIn("github.event.pull_request.base.sha", text)
        self.assertNotIn("pull_request.head.sha", text)
        self.assertNotIn("head.repo", text)
        self.assertIn("persist-credentials: false", text)
        self.assertIn(
            "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1",
            text,
        )
        self.assertNotIn("secrets.", text)
        self.assertIn("contents: read", text)
        self.assertIn("pull-requests: write", text)
        for forbidden in (
            "contents: write",
            "issues: write",
            "actions: write",
            "id-token:",
            "packages:",
        ):
            self.assertNotIn(forbidden, text, forbidden)
        runs = [line.strip() for line in text.splitlines() if "run:" in line]
        self.assertEqual(runs, ["run: python3 .github/scripts/pr_labels.py apply"])
        self.assertNotIn("${{", text.split("run:", 1)[1])


if __name__ == "__main__":
    unittest.main()


class RunnerBotIdentitySlotTest(unittest.TestCase):
    def setUp(self):
        import shutil
        import tempfile

        self.tmp = tempfile.TemporaryDirectory()
        self.github = Path(self.tmp.name) / ".github"
        self.github.mkdir()
        shutil.copy(RULES_PATH, self.github / "tier-rules.yml")

    def tearDown(self):
        self.tmp.cleanup()

    def write_slot(self, user_id):
        (self.github / "runner-bot-identity.yml").write_text(
            f'app_login: "axle-runner[bot]"\nbot_user_id: "{user_id}"\n',
            encoding="utf-8",
        )

    def source(self, head, author):
        rules = pr_labels.load_rules(self.github / "tier-rules.yml")
        return pr_labels.source_for(head, author, rules)

    def test_unfilled_slot_adds_no_login(self):
        self.write_slot("")
        self.assertEqual(self.source("docs/plan", "axle-runner[bot]"), "src:human")

    def test_filled_slot_labels_the_runner_src_hub(self):
        self.write_slot("4242")
        self.assertEqual(self.source("docs/plan", "axle-runner[bot]"), "src:hub")
        self.assertEqual(self.source("docs/plan", "Axle-Runner[bot]"), "src:hub")
        self.assertEqual(self.source("card/1", "axle-runner[bot]"), "src:factory")
        self.assertEqual(self.source("docs/plan", "octocat"), "src:human")

    def test_malformed_slot_fails_closed(self):
        self.write_slot("<USER_ID>")
        with self.assertRaises(pr_labels.RulesError):
            pr_labels.load_rules(self.github / "tier-rules.yml")

    def test_repository_slot_is_unfilled(self):
        rules = pr_labels.load_rules(RULES_PATH)
        hub = [row for row in rules["source"] if row["label"] == "src:hub"]
        self.assertEqual(hub[0].get("logins") or [], [])
