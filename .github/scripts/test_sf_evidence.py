#!/usr/bin/env python3
"""Unit and workflow-security tests for sf_evidence.py (SF-P1 PR Evidence Gate)."""

from __future__ import annotations

import io
import os
import tempfile
import unittest
import urllib.error
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

import sf_evidence

ROOT = Path(__file__).resolve().parents[2]
TEMPLATE_PATH = ROOT / ".github" / "pull_request_template.md"
WORKFLOW_PATH = ROOT / ".github" / "workflows" / "sf-evidence.yml"

VALID_BODY = """\
## What changed for users

Adds an automated verification evidence check for non-draft pull requests.

## Verification evidence

- **Repro / test:** Added failing unit tests in `.github/scripts/test_sf_evidence.py` before implementing the check; tests fail before and pass after.
- **VERIFY:** `python3 -m unittest discover -s .github/scripts -p 'test_sf_evidence.py' -v` -> all tests passed.
- **Blast radius:** `.github/workflows/sf-evidence.yml`, `.github/scripts/sf_evidence.py`, `.github/pull_request_template.md`
"""

ORIGINAL_WHAT_CHANGED_SECTION = """\
## What changed for users

One to three plain sentences about the behavior change, or `none`. State the problem and the behavior only. Leave out customer names, deployment names, and internal identifiers. Required when the change alters behavior, setup, or docs an operator or end user sees.

none"""


class FakeClient:
    def __init__(self, pr: dict):
        self.pr = pr
        self.calls: list[int] = []

    def pull_request(self, number: int) -> dict:
        self.calls.append(number)
        return self.pr


class TemplateTest(unittest.TestCase):
    def test_template_preserves_what_changed_section_verbatim(self):
        text = TEMPLATE_PATH.read_text(encoding="utf-8")
        self.assertIn(ORIGINAL_WHAT_CHANGED_SECTION, text)
        self.assertIn("## Verification evidence", text)
        self.assertIn("Repro / test", text)
        self.assertIn("VERIFY", text)
        self.assertIn("Blast radius", text)

    def test_unmodified_template_fails_verification_evidence_checks(self):
        text = TEMPLATE_PATH.read_text(encoding="utf-8")
        result = sf_evidence.evaluate_pr(
            number=10,
            body=text,
            draft=False,
            labels=["tier:yellow"],
            mode="enforce",
        )
        self.assertEqual(result.status, "fail")
        self.assertEqual(result.exit_code, 1)
        by_name = {check.name: check for check in result.checks}
        self.assertTrue(by_name["## What changed for users"].passed)
        self.assertTrue(by_name["## Verification evidence"].passed)
        self.assertFalse(by_name["Repro / test"].passed)
        self.assertFalse(by_name["VERIFY"].passed)
        self.assertFalse(by_name["Blast radius"].passed)

    def test_template_includes_issue_handoff_without_affecting_evidence_fields(self):
        text = TEMPLATE_PATH.read_text(encoding="utf-8")
        self.assertIn("## Issue handoff", text)
        self.assertIn("Refs #<N>", text)
        self.assertIn("Validation Spec", text)
        result = sf_evidence.evaluate_pr(
            number=11,
            body=text,
            draft=False,
            labels=["tier:yellow"],
            mode="enforce",
        )
        by_name = {check.name: check for check in result.checks}
        self.assertFalse(by_name["Repro / test"].passed)
        self.assertFalse(by_name["VERIFY"].passed)
        self.assertFalse(by_name["Blast radius"].passed)


class SkipTest(unittest.TestCase):
    def test_draft_pr_is_skipped_even_when_empty_and_enforce(self):
        result = sf_evidence.evaluate_pr(
            number=12,
            body="",
            draft=True,
            labels=["tier:red"],
            mode="enforce",
        )
        self.assertEqual(result.status, "skipped")
        self.assertEqual(result.exit_code, 0)
        self.assertIn("draft", result.reason.lower())

    def test_tier_green_pr_is_skipped_even_when_empty_and_enforce(self):
        result = sf_evidence.evaluate_pr(
            number=13,
            body="",
            draft=False,
            labels=["src:human", "tier:green"],
            mode="enforce",
        )
        self.assertEqual(result.status, "skipped")
        self.assertEqual(result.exit_code, 0)
        self.assertIn("tier:green", result.reason)

    def test_highest_tier_wins_over_tier_green(self):
        result = sf_evidence.evaluate_pr(
            number=14,
            body="",
            draft=False,
            labels=["tier:green", "tier:yellow"],
            mode="enforce",
        )
        self.assertEqual(result.tier, "tier:yellow")
        self.assertEqual(result.status, "fail")
        self.assertEqual(result.exit_code, 1)


class ValidationTest(unittest.TestCase):
    def test_valid_yellow_and_red_and_untiered_prs_pass(self):
        for labels, expected_tier in (
            (["tier:yellow"], "tier:yellow"),
            (["tier:red"], "tier:red"),
            ([], "untiered"),
        ):
            for mode in ("advisory", "enforce"):
                result = sf_evidence.evaluate_pr(
                    number=20,
                    body=VALID_BODY,
                    draft=False,
                    labels=labels,
                    mode=mode,
                )
                self.assertEqual(result.tier, expected_tier)
                self.assertEqual(result.status, "pass", f"{labels} {mode}")
                self.assertEqual(result.exit_code, 0, f"{labels} {mode}")
                self.assertEqual(result.findings, [])

    def test_blast_radius_none_and_multiline_evidence_pass(self):
        body = """\
## What changed for users

none

## Verification evidence

- Repro/test:
  Added `test_case_one` in `.github/scripts/test_sf_evidence.py` (failed before, passes after).
- **Verify**:
  ```
  make lint test -> exit 0
  ```
- Blast radius: `none`
"""
        result = sf_evidence.evaluate_pr(
            number=21,
            body=body,
            draft=False,
            labels=["tier:yellow"],
            mode="enforce",
        )
        self.assertEqual(result.status, "pass")
        self.assertEqual(result.exit_code, 0)

    def test_crlf_pr_body_from_web_ui_passes(self):
        crlf_body = VALID_BODY.replace("\n", "\r\n")
        result = sf_evidence.evaluate_pr(
            number=21,
            body=crlf_body,
            draft=False,
            labels=["tier:yellow"],
            mode="enforce",
        )
        self.assertEqual(result.status, "pass")
        self.assertEqual(result.exit_code, 0)

    def test_parenthesized_real_blast_radius_passes(self):
        body = """\
## What changed for users

none

## Verification evidence

- Repro / test: Added unit test in `.github/scripts/test_sf_evidence.py`.
- VERIFY: `make lint test` -> passed
- Blast radius: (no callers affected)
"""
        result = sf_evidence.evaluate_pr(
            number=21,
            body=body,
            draft=False,
            labels=["tier:yellow"],
            mode="enforce",
        )
        self.assertEqual(result.status, "pass")
        self.assertEqual(result.exit_code, 0)

    def test_missing_evidence_fails_in_enforce_and_warns_in_advisory(self):
        body = """\
## What changed for users

Fixes the retry loop timeout.
"""
        enforced = sf_evidence.evaluate_pr(
            number=22,
            body=body,
            draft=False,
            labels=["tier:yellow"],
            mode="enforce",
        )
        self.assertEqual(enforced.status, "fail")
        self.assertEqual(enforced.exit_code, 1)
        self.assertTrue(
            any("Verification evidence" in item for item in enforced.findings)
        )

        advisory = sf_evidence.evaluate_pr(
            number=22,
            body=body,
            draft=False,
            labels=["tier:yellow"],
            mode="advisory",
        )
        self.assertEqual(advisory.status, "warn")
        self.assertEqual(advisory.exit_code, 0)
        self.assertEqual(advisory.findings, enforced.findings)

    def test_placeholder_entries_are_rejected(self):
        cases = [
            (
                "html comments",
                """\
## What changed for users

none

## Verification evidence

- **Repro / test:** <!-- failing-before / passing-after test or verification command -->
- **VERIFY:** <!-- command and outcome -->
- **Blast radius:** <!-- affected paths/callers, or `none` -->
""",
                {"Repro / test", "VERIFY", "Blast radius"},
            ),
            (
                "todo and parenthesized prompts",
                """\
## What changed for users

none

## Verification evidence

- Repro / test: (failing-before / passing-after test or verification command)
- VERIFY: TBD
- Blast radius: <affected paths>
""",
                {"Repro / test", "VERIFY", "Blast radius"},
            ),
            (
                "none rejected for repro and verify but allowed for blast radius",
                """\
## What changed for users

none

## Verification evidence

- Repro / test: none
- VERIFY: n/a
- Blast radius: none
""",
                {"Repro / test", "VERIFY"},
            ),
        ]
        for label, body, expected_failed in cases:
            result = sf_evidence.evaluate_pr(
                number=23,
                body=body,
                draft=False,
                labels=["tier:red"],
                mode="enforce",
            )
            failed = {c.name for c in result.checks if not c.passed}
            self.assertEqual(failed, expected_failed, label)
            self.assertEqual(result.exit_code, 1, label)

    def test_missing_or_empty_what_changed_for_users_fails(self):
        for label, body in (
            (
                "missing section",
                """\
## Verification evidence

- Repro / test: Added repro test
- VERIFY: `make test` -> ok
- Blast radius: none
""",
            ),
            (
                "empty section",
                """\
## What changed for users

<!-- describe user change -->

## Verification evidence

- Repro / test: Added repro test
- VERIFY: `make test` -> ok
- Blast radius: none
""",
            ),
            (
                "guidance only without answer",
                """\
## What changed for users

One to three plain sentences about the behavior change, or `none`. State the problem and the behavior only. Leave out customer names, deployment names, and internal identifiers. Required when the change alters behavior, setup, or docs an operator or end user sees.

## Verification evidence

- Repro / test: Added repro test
- VERIFY: `make test` -> ok
- Blast radius: none
""",
            ),
        ):
            result = sf_evidence.evaluate_pr(
                number=24,
                body=body,
                draft=False,
                labels=["tier:yellow"],
                mode="enforce",
            )
            self.assertEqual(result.status, "fail", label)
            self.assertEqual(result.exit_code, 1, label)
            self.assertTrue(
                any("What changed for users" in item for item in result.findings),
                label,
            )

    def test_null_body_and_headings_in_code_fences(self):
        null_result = sf_evidence.evaluate_pr(
            number=25,
            body=None,
            draft=False,
            labels=[],
            mode="enforce",
        )
        self.assertEqual(null_result.status, "fail")
        self.assertEqual(null_result.exit_code, 1)

        fenced_only = """\
```markdown
## What changed for users

Fake section inside code block

## Verification evidence

- Repro / test: fake
- VERIFY: fake
- Blast radius: none
```
"""
        fenced_result = sf_evidence.evaluate_pr(
            number=26,
            body=fenced_only,
            draft=False,
            labels=["tier:yellow"],
            mode="enforce",
        )
        self.assertEqual(fenced_result.status, "fail")
        self.assertEqual(fenced_result.exit_code, 1)

    def test_untrusted_pr_body_is_not_echoed_in_report(self):
        hostile = """\
## What changed for users

$(touch /tmp/should-not-exist) ::error::injected

## Verification evidence

- Repro / test: TODO
- VERIFY: $(id)
- Blast radius: none
"""
        result = sf_evidence.evaluate_pr(
            number=27,
            body=hostile,
            draft=False,
            labels=["tier:yellow"],
            mode="advisory",
        )
        report = sf_evidence.render_report(result)
        self.assertNotIn("$(touch", report)
        self.assertNotIn("::error::", report)
        self.assertNotIn("$(id)", report)
        self.assertEqual(result.exit_code, 0)


class RunnerAndSummaryTest(unittest.TestCase):
    def test_check_writes_stdout_and_step_summary_and_defaults_to_advisory(self):
        client = FakeClient(
            {
                "body": "## What changed for users\n\nnone\n",
                "draft": False,
                "labels": [{"name": "tier:yellow"}],
            }
        )
        with tempfile.TemporaryDirectory() as tmp:
            summary_path = Path(tmp) / "summary.md"
            buf = io.StringIO()
            with (
                mock.patch.dict(
                    os.environ,
                    {
                        "GITHUB_REPOSITORY": "example/repo",
                        "GITHUB_TOKEN": "tok-123",
                        "PR_NUMBER": "42",
                        "GITHUB_STEP_SUMMARY": str(summary_path),
                    },
                    clear=True,
                ),
                mock.patch.object(sf_evidence, "GitHubClient", return_value=client),
                redirect_stdout(buf),
            ):
                rc = sf_evidence.check_from_env()
            self.assertEqual(rc, 0)
            self.assertEqual(client.calls, [42])
            stdout_text = buf.getvalue()
            summary_text = summary_path.read_text(encoding="utf-8")
            self.assertEqual(stdout_text, summary_text)
            self.assertIn("SF-P1 Verification Evidence Gate", summary_text)
            self.assertIn("`advisory`", summary_text)
            self.assertIn("`warn`", summary_text)

    def test_check_in_enforce_mode_returns_one_on_findings(self):
        client = FakeClient(
            {
                "body": "",
                "draft": False,
                "labels": [{"name": "tier:red"}],
            }
        )
        buf = io.StringIO()
        with (
            mock.patch.dict(
                os.environ,
                {
                    "GITHUB_REPOSITORY": "example/repo",
                    "GITHUB_TOKEN": "tok-123",
                    "PR_NUMBER": "99",
                    "SF_EVIDENCE_MODE": "enforce",
                },
                clear=True,
            ),
            mock.patch.object(sf_evidence, "GitHubClient", return_value=client),
            redirect_stdout(buf),
        ):
            rc = sf_evidence.check_from_env()
        self.assertEqual(rc, 1)
        self.assertIn("`enforce`", buf.getvalue())
        self.assertIn("`fail`", buf.getvalue())

    def test_invalid_mode_is_rejected(self):
        with self.assertRaises(ValueError):
            sf_evidence.parse_mode("silent")


class GitHubClientTest(unittest.TestCase):
    def test_pull_request_fetches_pr_metadata(self):
        class Stub(sf_evidence.GitHubClient):
            def __init__(self):
                super().__init__("example/repo", "secret-token")
                self.urls = []

            def _request(self, method, url):
                self.urls.append((method, url))
                return (
                    200,
                    {
                        "body": VALID_BODY,
                        "draft": False,
                        "labels": [{"name": "tier:yellow"}],
                    },
                )

        client = Stub()
        pr = client.pull_request(7)
        self.assertEqual(
            client.urls,
            [("GET", "https://api.github.com/repos/example/repo/pulls/7")],
        )
        self.assertEqual(pr["draft"], False)
        self.assertEqual(pr["labels"], [{"name": "tier:yellow"}])

    def test_http_error_hides_token(self):
        class Failing(sf_evidence.GitHubClient):
            def __init__(self):
                super().__init__("example/repo", "super-secret-token")

            def _request(self, method, url):
                return 403, {"message": "Forbidden super-secret-token"}

        with self.assertRaises(sf_evidence.GitHubError) as caught:
            Failing().pull_request(7)
        text = str(caught.exception)
        self.assertNotIn("super-secret-token", text)
        self.assertIn("[token]", text)

    def test_url_error_hides_token(self):
        client = sf_evidence.GitHubClient("example/repo", "super-secret-token")
        with mock.patch(
            "urllib.request.urlopen",
            side_effect=urllib.error.URLError("boom super-secret-token"),
        ):
            with self.assertRaises(sf_evidence.GitHubError) as caught:
                client.pull_request(7)
        text = str(caught.exception)
        self.assertNotIn("super-secret-token", text)
        self.assertIn("[token]", text)

    def test_rejects_bad_repo_or_empty_token(self):
        with self.assertRaises(sf_evidence.GitHubError):
            sf_evidence.GitHubClient("bad repo", "tok")
        with self.assertRaises(sf_evidence.GitHubError):
            sf_evidence.GitHubClient("example/repo", "")


class WorkflowSecurityTest(unittest.TestCase):
    def test_workflow_security_invariants(self):
        text = WORKFLOW_PATH.read_text(encoding="utf-8")
        self.assertIn("pull_request_target:", text)
        for event_type in (
            "opened",
            "edited",
            "synchronize",
            "reopened",
            "ready_for_review",
            "labeled",
            "unlabeled",
        ):
            self.assertIn(event_type, text, event_type)
        self.assertIn("github.event.pull_request.base.sha", text)
        self.assertNotIn("pull_request.head.sha", text)
        self.assertNotIn("head.ref", text)
        self.assertNotIn("head.repo", text)
        self.assertIn("persist-credentials: false", text)
        self.assertIn(
            "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1",
            text,
        )
        self.assertNotIn("secrets.", text)
        self.assertIn("contents: read", text)
        self.assertIn("pull-requests: read", text)
        for forbidden in (
            "contents: write",
            "pull-requests: write",
            "issues: write",
            "actions: write",
            "id-token:",
            "packages:",
        ):
            self.assertNotIn(forbidden, text, forbidden)
        self.assertIn(
            "SF_EVIDENCE_MODE: ${{ vars.SF_EVIDENCE_MODE || 'advisory' }}",
            text,
        )
        runs = [line.strip() for line in text.splitlines() if "run:" in line]
        self.assertEqual(runs, ["run: python3 .github/scripts/sf_evidence.py check"])
        self.assertNotIn("${{", text.split("run:", 1)[1])


if __name__ == "__main__":
    unittest.main()
