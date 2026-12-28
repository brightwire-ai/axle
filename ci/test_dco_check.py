#!/usr/bin/env python3
"""DCO sign-off: a commit without Signed-off-by fails; one with it passes.

In-repo automation listed in the allowlist passes without a trailer. The same
author on a fork fails. A person still needs a trailer, including on a branch
in this repository. merge_group and push use that same allowlist, and a named
fork does not.
"""

from __future__ import annotations

import contextlib
import io
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

import dco_check

ROOT = Path(__file__).resolve().parents[1]
BOT_NAME = "axle-maintainer[bot]"
BOT_EMAIL = "366058827+axle-maintainer[bot]@users.noreply.github.com"
BOT_AUTHOR = f"{BOT_NAME} <{BOT_EMAIL}>"
THIS_REPO = "brightwire-ai/axle"
FORK_REPO = "contributor/axle"


def git(repo: Path, *args: str, env: dict[str, str] | None = None) -> str:
    proc = subprocess.run(
        ["git", "-C", str(repo), *args],
        check=True,
        capture_output=True,
        text=True,
        env=env,
    )
    return proc.stdout


class DcoCheckTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.repo = Path(self.tmp.name)
        git(self.repo, "init", "-q", "-b", "main")
        git(self.repo, "config", "user.name", "Dev Example")
        git(self.repo, "config", "user.email", "dev@example.com")
        (self.repo / "README").write_text("base\n", encoding="utf-8")
        git(self.repo, "add", "README")
        git(self.repo, "commit", "-q", "-s", "-m", "base")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def commit(
        self,
        message: str,
        sign: bool,
        author: str | None = None,
        committer: str | None = None,
    ) -> None:
        readme = self.repo / "README"
        readme.write_text(
            readme.read_text(encoding="utf-8") + message + "\n", encoding="utf-8"
        )
        git(self.repo, "add", "README")
        cmd = ["commit", "-q", "-m", message]
        if sign:
            cmd.append("-s")
        if author:
            cmd.extend(["--author", author])
        env = None
        if committer:
            name, email = committer.split(" <", 1)
            env = os.environ.copy()
            env["GIT_COMMITTER_NAME"] = name
            env["GIT_COMMITTER_EMAIL"] = email.removesuffix(">")
        git(self.repo, *cmd, env=env)

    def write_allowlist(self, *authors: tuple[str, str]) -> None:
        lines = ["authors:"]
        for name, email in authors:
            lines.append(f'  - name: "{name}"')
            lines.append(f'    email: "{email}"')
        path = self.repo / ".github"
        path.mkdir(exist_ok=True)
        (path / "dco-exempt-authors.yml").write_text(
            "\n".join(lines) + "\n", encoding="utf-8"
        )

    def run_check(
        self, *extra: str, rev_range: str = "HEAD~1..HEAD"
    ) -> tuple[int, str]:
        proc = subprocess.run(
            [
                "python3",
                str(Path(dco_check.__file__)),
                "--repo",
                str(self.repo),
                "--range",
                rev_range,
                *extra,
            ],
            capture_output=True,
            text=True,
        )
        return proc.returncode, proc.stdout + proc.stderr

    def check(self) -> tuple[int, str]:
        proc = subprocess.run(
            [
                "python3",
                str(Path(dco_check.__file__)),
                "--repo",
                str(self.repo),
                "--range",
                "HEAD~1..HEAD",
            ],
            capture_output=True,
            text=True,
        )
        return proc.returncode, proc.stdout + proc.stderr

    def test_commit_without_signoff_fails(self) -> None:
        self.commit("add a change", sign=False)
        code, output = self.check()
        self.assertEqual(code, 1, output)
        self.assertIn("missing Signed-off-by", output)

    def test_commit_with_signoff_passes(self) -> None:
        self.commit("add a signed change", sign=True)
        code, output = self.check()
        self.assertEqual(code, 0, output)
        self.assertIn("dco: ok", output)

    def test_unrelated_signoff_line_fails(self) -> None:
        self.commit(
            "Signed-off-by: Someone Else <else@example.com>\n\nadd a change", sign=False
        )
        code, output = self.check()
        self.assertEqual(code, 1, output)

    def test_committer_signoff_passes_when_author_differs(self) -> None:
        # git commit -s signs the committer, including when --author differs.
        self.commit(
            "attributed elsewhere", sign=True, author="Other Person <other@example.com>"
        )
        code, output = self.check()
        self.assertEqual(code, 0, output)

    def test_merge_commit_without_signoff_is_skipped(self) -> None:
        self.commit("feature", sign=True)
        git(self.repo, "checkout", "-q", "-b", "side", "HEAD~1")
        (self.repo / "side.txt").write_text("side\n", encoding="utf-8")
        git(self.repo, "add", "side.txt")
        git(self.repo, "commit", "-q", "-s", "-m", "side change")
        git(self.repo, "checkout", "-q", "main")
        git(self.repo, "merge", "--no-ff", "-q", "-m", "Merge branch side", "side")
        checked, failed = dco_check.check_range(self.repo, "HEAD~2..HEAD")
        self.assertEqual(failed, [])
        self.assertTrue(checked)
        proc = subprocess.run(
            [
                "python3",
                str(Path(dco_check.__file__)),
                "--repo",
                str(self.repo),
                "--range",
                "HEAD~2..HEAD",
            ],
            capture_output=True,
            text=True,
        )
        code = proc.returncode
        self.assertEqual(code, 0, proc.stdout + proc.stderr)

    def test_commits_on_the_updated_base_are_outside_the_head_range(self) -> None:
        recorded_base = git(self.repo, "rev-parse", "HEAD").strip()
        (self.repo / "main-only.txt").write_text("main\n", encoding="utf-8")
        git(self.repo, "add", "main-only.txt")
        git(self.repo, "commit", "-q", "-m", "landed on main without a sign-off")
        git(self.repo, "checkout", "-q", "-b", "pr", recorded_base)
        self.commit("pull request change", sign=True)
        pr_head = git(self.repo, "rev-parse", "HEAD").strip()
        git(self.repo, "checkout", "-q", "main")
        git(self.repo, "merge", "--no-ff", "-q", "-m", "Merge pr", "pr")
        _checked, merge_failed = dco_check.check_range(
            self.repo, f"{recorded_base}..HEAD"
        )
        self.assertTrue(merge_failed)
        _checked, head_failed = dco_check.check_range(
            self.repo, f"{recorded_base}..{pr_head}"
        )
        self.assertEqual(head_failed, [])

    def test_refuses_a_range_with_shell_metacharacters(self) -> None:
        code = dco_check.main(
            ["--repo", str(self.repo), "--range", "HEAD;touch pwned..HEAD"]
        )
        self.assertEqual(code, 2)
        self.assertFalse((self.repo / "pwned").exists())

    def test_allowlisted_bot_on_in_repo_pull_request_passes(self) -> None:
        self.write_allowlist((BOT_NAME, BOT_EMAIL))
        self.commit("runner change", sign=False, author=BOT_AUTHOR)
        code, output = self.run_check(
            "--event",
            "pull_request",
            "--head-repo",
            THIS_REPO,
            "--this-repo",
            THIS_REPO,
        )
        self.assertEqual(code, 0, output)
        self.assertIn("dco: ok", output)

    def test_allowlisted_bot_from_a_fork_fails(self) -> None:
        self.write_allowlist((BOT_NAME, BOT_EMAIL))
        self.commit("runner change", sign=False, author=BOT_AUTHOR)
        code, output = self.run_check(
            "--event",
            "pull_request",
            "--head-repo",
            FORK_REPO,
            "--this-repo",
            THIS_REPO,
            "--in-repo",
        )
        self.assertEqual(code, 1, output)
        self.assertIn("missing Signed-off-by", output)
        code, output = self.run_check(
            "--event",
            "pull_request",
            "--head-repo",
            THIS_REPO,
            "--this-repo",
            THIS_REPO,
            "--head-fork",
        )
        self.assertEqual(code, 1, output)

    def test_unsigned_human_on_in_repo_pull_request_fails(self) -> None:
        self.write_allowlist((BOT_NAME, BOT_EMAIL))
        self.commit("human change", sign=False)
        code, output = self.run_check("--in-repo")
        self.assertEqual(code, 1, output)
        self.assertIn("Dev Example <dev@example.com>", output)
        self.assertIn("missing Signed-off-by", output)

    def test_signed_human_passes(self) -> None:
        self.write_allowlist((BOT_NAME, BOT_EMAIL))
        self.commit("human change", sign=True)
        code, output = self.run_check("--in-repo")
        self.assertEqual(code, 0, output)
        self.assertIn("dco: ok", output)
        code, output = self.run_check(
            "--event",
            "pull_request",
            "--head-repo",
            FORK_REPO,
            "--this-repo",
            THIS_REPO,
        )
        self.assertEqual(code, 0, output)

    def test_mixed_range_fails_on_the_unsigned_human_commit(self) -> None:
        self.write_allowlist((BOT_NAME, BOT_EMAIL))
        self.commit("runner change", sign=False, author=BOT_AUTHOR)
        bot_sha = git(self.repo, "rev-parse", "HEAD").strip()
        self.commit("human change", sign=False)
        human_sha = git(self.repo, "rev-parse", "HEAD").strip()
        checked, failed = dco_check.check_range(self.repo, "HEAD~2..HEAD", in_repo=True)
        self.assertEqual([commit.sha for commit in checked], [human_sha, bot_sha])
        self.assertEqual([commit.sha for commit in failed], [human_sha])
        code, output = self.run_check("--in-repo", rev_range="HEAD~2..HEAD")
        self.assertEqual(code, 1, output)
        self.assertIn(human_sha, output)
        self.assertNotIn(bot_sha, output)
        self.assertIn("1 commit(s) failed, 1 passed", output)

    def test_allowlisted_committer_does_not_exempt_a_human_author(self) -> None:
        self.write_allowlist((BOT_NAME, BOT_EMAIL))
        self.commit("human change", sign=False, committer=BOT_AUTHOR)
        code, output = self.run_check("--in-repo")
        self.assertEqual(code, 1, output)
        self.assertIn("Dev Example <dev@example.com>", output)

    def test_allowlist_email_matches_ignoring_case_and_name_is_exact(self) -> None:
        self.write_allowlist((BOT_NAME, BOT_EMAIL))
        self.commit(
            "cased email",
            sign=False,
            author=f"{BOT_NAME} <366058827+Axle-Maintainer[bot]@Users.Noreply.GitHub.com>",
        )
        code, output = self.run_check("--in-repo")
        self.assertEqual(code, 0, output)
        self.commit(
            "cased name",
            sign=False,
            author=f"Axle-Maintainer[bot] <{BOT_EMAIL}>",
        )
        code, output = self.run_check("--in-repo")
        self.assertEqual(code, 1, output)

    def test_merge_group_and_push_exempt_the_allowlist_and_not_a_fork(self) -> None:
        self.assertTrue(dco_check.head_in_this_repo("merge_group", "", THIS_REPO))
        self.assertTrue(dco_check.head_in_this_repo("push", "", THIS_REPO))
        self.assertTrue(
            dco_check.head_in_this_repo("pull_request", THIS_REPO, THIS_REPO)
        )
        self.assertFalse(
            dco_check.head_in_this_repo("pull_request", FORK_REPO, THIS_REPO)
        )
        self.assertFalse(dco_check.head_in_this_repo("pull_request", "", THIS_REPO))
        self.assertFalse(
            dco_check.head_in_this_repo("merge_group", FORK_REPO, THIS_REPO)
        )
        self.assertFalse(dco_check.head_in_this_repo("push", FORK_REPO, THIS_REPO))
        self.assertFalse(
            dco_check.head_in_this_repo("push", "", THIS_REPO, head_fork=True)
        )
        self.assertFalse(
            dco_check.head_in_this_repo("workflow_dispatch", "", THIS_REPO)
        )

        self.write_allowlist((BOT_NAME, BOT_EMAIL))
        self.commit("runner change", sign=False, author=BOT_AUTHOR)
        code, output = self.run_check("--event", "push", "--this-repo", THIS_REPO)
        self.assertEqual(code, 0, output)
        code, output = self.run_check(
            "--event",
            "push",
            "--head-repo",
            FORK_REPO,
            "--this-repo",
            THIS_REPO,
        )
        self.assertEqual(code, 1, output)

        # merge_group uses the queued pull request's commits, same allowlist.
        bot_commit = dco_check.Commit(
            sha="e" * 40,
            parents=("f" * 40,),
            author_name=BOT_NAME,
            author_email=BOT_EMAIL,
            committer_name=BOT_NAME,
            committer_email=BOT_EMAIL,
            message="runner change\n",
        )
        original = dco_check.fetch_pull_commits
        dco_check.fetch_pull_commits = lambda repo_slug, number, *, token: [bot_commit]
        previous = os.environ.get("GITHUB_TOKEN")
        os.environ["GITHUB_TOKEN"] = "test-token"
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                code = dco_check.main(
                    [
                        "--repo",
                        str(self.repo),
                        "--event",
                        "merge_group",
                        "--head-ref",
                        "gh-readonly-queue/main/pr-1-abc",
                        "--this-repo",
                        THIS_REPO,
                        "--head-repo",
                        THIS_REPO,
                    ]
                )
            self.assertEqual(code, 0)
            with contextlib.redirect_stdout(io.StringIO()):
                code = dco_check.main(
                    [
                        "--repo",
                        str(self.repo),
                        "--event",
                        "merge_group",
                        "--head-ref",
                        "gh-readonly-queue/main/pr-1-abc",
                        "--this-repo",
                        THIS_REPO,
                        "--head-repo",
                        FORK_REPO,
                    ]
                )
            self.assertEqual(code, 1)
        finally:
            dco_check.fetch_pull_commits = original
            if previous is None:
                os.environ.pop("GITHUB_TOKEN", None)
            else:
                os.environ["GITHUB_TOKEN"] = previous

        self.commit("human change", sign=False)
        code, output = self.run_check("--event", "push", "--this-repo", THIS_REPO)
        self.assertEqual(code, 1, output)
        self.assertIn("Dev Example <dev@example.com>", output)

    def test_missing_allowlist_on_an_in_repo_head_is_an_error(self) -> None:
        self.commit("runner change", sign=False, author=BOT_AUTHOR)
        code, output = self.run_check("--in-repo")
        self.assertEqual(code, 2, output)
        self.assertIn("allowlist", output)

    def test_malformed_allowlist_is_an_error(self) -> None:
        path = self.repo / ".github"
        path.mkdir()
        (path / "dco-exempt-authors.yml").write_text(
            "authors:\n  - name: bare\n", encoding="utf-8"
        )
        self.commit("runner change", sign=False, author=BOT_AUTHOR)
        code, output = self.run_check("--in-repo")
        self.assertEqual(code, 2, output)


class MergeGroupPullCommitsTest(unittest.TestCase):
    """The queue squash is not the commit DCO checks."""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.repo = Path(self.tmp.name)
        git(self.repo, "init", "-q", "-b", "main")
        git(self.repo, "config", "user.name", "Dev Example")
        git(self.repo, "config", "user.email", "dev@example.com")
        (self.repo / "README").write_text("base\n", encoding="utf-8")
        git(self.repo, "add", "README")
        git(self.repo, "commit", "-q", "-m", "base")
        allow = self.repo / ".github"
        allow.mkdir()
        (allow / "dco-exempt-authors.yml").write_text(
            'authors:\n  - name: "Example Bot"\n    email: "bot@example.com"\n',
            encoding="utf-8",
        )
        self.squash = dco_check.Commit(
            sha="a" * 40,
            parents=("b" * 40,),
            author_name="Example User",
            author_email="1+example-user@users.noreply.github.com",
            committer_name="GitHub",
            committer_email="noreply@github.com",
            message=(
                "land the change\n\nSigned-off-by: Other Name <other@example.com>\n"
            ),
        )
        self.signed = dco_check.Commit(
            sha="c" * 40,
            parents=("b" * 40,),
            author_name="Other Name",
            author_email="other@example.com",
            committer_name="Other Name",
            committer_email="other@example.com",
            message=(
                "land the change\n\nSigned-off-by: Other Name <other@example.com>\n"
            ),
        )
        self.unsigned = dco_check.Commit(
            sha="d" * 40,
            parents=("b" * 40,),
            author_name="Other Name",
            author_email="other@example.com",
            committer_name="Other Name",
            committer_email="other@example.com",
            message="land the change\n",
        )

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def run_merge_group(self, head_ref: str, commits_for) -> tuple[int, str]:
        original = dco_check.fetch_pull_commits

        def fake(repo_slug: str, number: int, *, token: str) -> list:
            self.assertEqual(repo_slug, "example-org/example-repo")
            self.assertEqual(token, "test-token")
            found = commits_for(number)
            if found is None:
                raise dco_check.PullLookupError(f"pull request {number} was not found")
            return found

        dco_check.fetch_pull_commits = fake
        env_token = os.environ.get("GITHUB_TOKEN")
        os.environ["GITHUB_TOKEN"] = "test-token"
        stdout = io.StringIO()
        stderr = io.StringIO()
        try:
            with (
                contextlib.redirect_stdout(stdout),
                contextlib.redirect_stderr(stderr),
            ):
                code = dco_check.main(
                    [
                        "--repo",
                        str(self.repo),
                        "--event",
                        "merge_group",
                        "--head-ref",
                        head_ref,
                        "--head-repo",
                        "example-org/example-repo",
                        "--this-repo",
                        "example-org/example-repo",
                    ]
                )
        finally:
            dco_check.fetch_pull_commits = original
            if env_token is None:
                os.environ.pop("GITHUB_TOKEN", None)
            else:
                os.environ["GITHUB_TOKEN"] = env_token
        return code, stdout.getvalue() + stderr.getvalue()

    def test_noreply_squash_passes_when_the_pull_commits_are_signed(self) -> None:
        ok, reason = dco_check.commit_signed(self.squash)
        self.assertFalse(ok)
        self.assertEqual(reason, "missing Signed-off-by")
        code, output = self.run_merge_group(
            "gh-readonly-queue/main/pr-42-abc123",
            lambda number: [self.signed] if number == 42 else None,
        )
        self.assertEqual(code, 0, msg=output)
        self.assertIn("dco: ok (1 commits)", output)

    def test_unsigned_pull_commit_fails_on_merge_group(self) -> None:
        code, output = self.run_merge_group(
            "refs/heads/gh-readonly-queue/main/pr-42-abc123",
            lambda number: [self.unsigned] if number == 42 else None,
        )
        self.assertEqual(code, 1, msg=output)
        self.assertIn("missing Signed-off-by", output)
        self.assertIn(self.unsigned.sha, output)

    def test_malformed_head_ref_fails_closed(self) -> None:
        for head_ref in (
            "",
            "main",
            "gh-readonly-queue/main",
            "gh-readonly-queue/main/pr-",
            "gh-readonly-queue/main/not-a-pr",
        ):
            code, output = self.run_merge_group(head_ref, lambda _number: None)
            self.assertEqual(code, 1, msg=f"{head_ref!r}: {output}")
            self.assertIn("merge queue ref", output)

    def test_missing_pull_request_fails_closed(self) -> None:
        code, output = self.run_merge_group(
            "gh-readonly-queue/main/pr-42-abc-pr-43-def",
            lambda number: [self.signed] if number == 42 else None,
        )
        self.assertEqual(code, 1, msg=output)
        self.assertIn("pull request 43 was not found", output)

    def test_grouped_ref_checks_every_queued_pull_request(self) -> None:
        code, output = self.run_merge_group(
            "gh-readonly-queue/release/1.2/pr-7-aaa-pr-8-bbb",
            lambda number: [self.signed] if number in (7, 8) else None,
        )
        self.assertEqual(code, 0, msg=output)
        self.assertIn("dco: ok (2 commits)", output)


class FetchPullCommitsLimitTest(unittest.TestCase):
    def setUp(self) -> None:
        self.original = dco_check._github_get
        self.responses: dict[str, tuple[int, str]] = {}
        self.requested: list[str] = []

        def fake(url: str, token: str) -> tuple[int, str]:
            self.assertEqual(token, "tok")
            self.requested.append(url)
            for needle, response in sorted(
                self.responses.items(), key=lambda item: len(item[0]), reverse=True
            ):
                if needle in url:
                    return response
            raise AssertionError(url)

        dco_check._github_get = fake

    def tearDown(self) -> None:
        dco_check._github_get = self.original

    def _commit_body(self, sha: str) -> str:
        item = {
            "sha": sha,
            "commit": {
                "message": "change\n\nSigned-off-by: Other Name <other@example.com>\n",
                "author": {"name": "Other Name", "email": "other@example.com"},
                "committer": {"name": "Other Name", "email": "other@example.com"},
            },
            "parents": [{"sha": "b" * 40}],
        }
        return json.dumps([item])

    def test_more_than_250_commits_fails_closed(self) -> None:
        self.responses["/pulls/42/commits"] = (200, "[]")
        self.responses["/pulls/42"] = (200, json.dumps({"commits": 251}))
        with self.assertRaises(dco_check.PullLookupError) as caught:
            dco_check.fetch_pull_commits(
                "example-org/example-repo",
                42,
                token="tok",
            )
        message = str(caught.exception)
        self.assertIn("251", message)
        self.assertIn("250", message)
        self.assertFalse(any("/commits" in url for url in self.requested))

    def test_commit_count_mismatch_fails_closed(self) -> None:
        self.responses["/pulls/42/commits"] = (200, self._commit_body("c" * 40))
        self.responses["/pulls/42"] = (200, json.dumps({"commits": 2}))
        with self.assertRaises(dco_check.PullLookupError) as caught:
            dco_check.fetch_pull_commits(
                "example-org/example-repo",
                42,
                token="tok",
            )
        self.assertIn("reported 2 commits but 1 were read", str(caught.exception))


class DcoAllowlistFileTest(unittest.TestCase):
    def test_repository_allowlist_lists_verified_automation_only(self) -> None:
        authors = dco_check.load_allowlist(ROOT / ".github" / "dco-exempt-authors.yml")
        self.assertEqual(
            authors,
            {
                ("Cursor Agent", "cursoragent@cursor.com"),
                (
                    "axle-maintainer[bot]",
                    "366058827+axle-maintainer[bot]@users.noreply.github.com",
                ),
                (
                    "axle-maintainer-antigravity[bot]",
                    "366213475+axle-maintainer-antigravity[bot]@users.noreply.github.com",
                ),
                (
                    "dependabot[bot]",
                    "49699333+dependabot[bot]@users.noreply.github.com",
                ),
            },
        )

    def test_dependabot_exempt_on_in_repo_branch_and_rejected_on_fork(self) -> None:
        authors = dco_check.load_allowlist(ROOT / ".github" / "dco-exempt-authors.yml")
        commit = dco_check.Commit(
            sha="a" * 40,
            parents=("b" * 40,),
            author_name="dependabot[bot]",
            author_email="49699333+dependabot[bot]@users.noreply.github.com",
            committer_name="GitHub",
            committer_email="noreply@github.com",
            message="Bump example dependency\n",
        )
        in_repo = dco_check.head_in_this_repo("pull_request", THIS_REPO, THIS_REPO)
        ok, reason = dco_check.commit_signed(commit, authors=authors, in_repo=in_repo)
        self.assertTrue(in_repo)
        self.assertTrue(ok, reason)
        self.assertEqual(reason, "exempt")

        from_fork = dco_check.head_in_this_repo("pull_request", FORK_REPO, THIS_REPO)
        ok, reason = dco_check.commit_signed(commit, authors=authors, in_repo=from_fork)
        self.assertFalse(from_fork)
        self.assertFalse(ok)
        self.assertEqual(reason, "missing Signed-off-by")

    def test_dco_workflow_exempts_only_an_in_repo_head(self) -> None:
        text = (ROOT / ".github" / "workflows" / "dco.yml").read_text(encoding="utf-8")
        self.assertIn("pull_request.head.repo.full_name", text)
        self.assertIn("github.repository", text)
        self.assertIn("head.repo.fork", text)
        self.assertIn("--event", text)
        self.assertNotIn("--in-repo", text)
        self.assertIn("\n  pull_request:\n", text)
        self.assertIn("\n  merge_group:\n", text)
        self.assertIn("github.event.merge_group.head_ref", text)
        self.assertIn("pull-requests: read", text)
        self.assertIn("--head-ref", text)
        self.assertIn("name: DCO sign-off", text)
        self.assertNotIn("\n  pull_request_target:", text)

    def test_ci_workflow_still_runs_the_dco_unit_tests(self) -> None:
        text = (ROOT / ".github" / "workflows" / "ci.yml").read_text(encoding="utf-8")
        self.assertIn("test_dco_check.py", text)


if __name__ == "__main__":
    unittest.main()


RUNNER_LOGIN = "axle-runner[bot]"
RUNNER_TEST_ID = (
    "4242"  # a test value, not the real App's id (the App does not exist yet)
)
RUNNER_AUTHOR_LINE = (
    f"{RUNNER_LOGIN} <{RUNNER_TEST_ID}+{RUNNER_LOGIN}@users.noreply.github.com>"
)


class RunnerBotIdentitySlotTest(DcoCheckTest):
    def write_slot(self, user_id: str, login: str = RUNNER_LOGIN) -> None:
        path = self.repo / ".github"
        path.mkdir(exist_ok=True)
        (path / "runner-bot-identity.yml").write_text(
            f'# slot\napp_login: "{login}"\nbot_user_id: "{user_id}"\n',
            encoding="utf-8",
        )

    def check_in_repo(self) -> tuple[int, str]:
        return self.run_check(
            "--event",
            "pull_request",
            "--head-repo",
            THIS_REPO,
            "--this-repo",
            THIS_REPO,
        )

    def test_unfilled_slot_does_not_exempt_the_runner(self) -> None:
        self.write_allowlist((BOT_NAME, BOT_EMAIL))
        self.write_slot("")
        self.commit("runner change", sign=False, author=RUNNER_AUTHOR_LINE)
        code, output = self.check_in_repo()
        self.assertEqual(code, 1, output)
        self.assertIn("missing Signed-off-by", output)

    def test_filled_slot_exempts_the_runner_on_an_in_repo_head(self) -> None:
        self.write_allowlist((BOT_NAME, BOT_EMAIL))
        self.write_slot(RUNNER_TEST_ID)
        self.commit("runner change", sign=False, author=RUNNER_AUTHOR_LINE)
        code, output = self.check_in_repo()
        self.assertEqual(code, 0, output)
        self.assertIn("dco: ok", output)

    def test_filled_slot_does_not_exempt_a_fork(self) -> None:
        self.write_allowlist((BOT_NAME, BOT_EMAIL))
        self.write_slot(RUNNER_TEST_ID)
        self.commit("runner change", sign=False, author=RUNNER_AUTHOR_LINE)
        code, output = self.run_check(
            "--event",
            "pull_request",
            "--head-repo",
            FORK_REPO,
            "--this-repo",
            THIS_REPO,
        )
        self.assertEqual(code, 1, output)

    def test_filled_slot_needs_the_matching_id(self) -> None:
        self.write_allowlist((BOT_NAME, BOT_EMAIL))
        self.write_slot("9999")
        self.commit("runner change", sign=False, author=RUNNER_AUTHOR_LINE)
        code, output = self.check_in_repo()
        self.assertEqual(code, 1, output)

    def test_malformed_slot_fails_closed(self) -> None:
        self.write_allowlist((BOT_NAME, BOT_EMAIL))
        self.write_slot("<USER_ID>")
        self.commit("signed change", sign=True)
        code, output = self.check_in_repo()
        self.assertEqual(code, 2, output)

    def test_repository_slot_names_axle_runner_and_is_unfilled(self) -> None:
        import importlib.util

        module_path = ROOT / ".github" / "scripts" / "runner_bot_identity.py"
        spec = importlib.util.spec_from_file_location(
            "runner_bot_identity", module_path
        )
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        login, email = module.load_runner_slot(
            ROOT / ".github" / "runner-bot-identity.yml"
        )
        self.assertEqual(login, RUNNER_LOGIN)
        self.assertIsNone(email)
