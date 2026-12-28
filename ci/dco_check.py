#!/usr/bin/env python3
"""Developer Certificate of Origin check for a git commit range.

`git commit -s` adds a trailer:

    Signed-off-by: Name <email>

Every non-merge commit in the range must carry that trailer for its author
or its committer, unless this repository's own automation made the commit.
The name matches exactly. The email matches ignoring case.

Automation is exempt only when both are true: the commit author is listed in
`.github/dco-exempt-authors.yml`, and the head under check is in this
repository. A fork is never exempt. A person is never listed. `merge_group`
and `push` run for this repository, so the same allowlist applies there. A
caller that names a fork as the head does not get the exemption.

On `merge_group` the queue commit is a squash written by GitHub. Its author
is the noreply identity of the person who opened the pull request, so a
`Signed-off-by` line from the pull request's own commits does not match.
That event checks those pull request commits instead. The pull request
numbers come from `merge_group.head_ref`
(`gh-readonly-queue/<base>/pr-<n>-<sha>`). A ref that is not that shape, or
a pull request that cannot be read, fails closed.

This module only reads commit messages, the allowlist, and pull-request
commit metadata. It does not check out or run the change under review.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path

RANGE_RE = re.compile(r"^[A-Za-z0-9_./^~-]+\.\.[A-Za-z0-9_./^~-]+$")
SIGNOFF_RE = re.compile(r"^Signed-off-by:\s*(.+?)\s*<([^>]+)>\s*$", re.MULTILINE)
FIELD_SEP = "\x1f"
RECORD_SEP = "\x1e"
LOG_FORMAT = (
    f"%H{FIELD_SEP}%P{FIELD_SEP}%an{FIELD_SEP}%ae{FIELD_SEP}"
    f"%cn{FIELD_SEP}%ce{FIELD_SEP}%B{RECORD_SEP}"
)
ALLOWLIST_REL = Path(".github") / "dco-exempt-authors.yml"
NAME_LINE = re.compile(r'^  - name: ("(?:[^"\\]|\\.)*")\s*$')
EMAIL_LINE = re.compile(r'^    email: ("(?:[^"\\]|\\.)*")\s*$')
IN_REPO_EVENTS = frozenset({"merge_group", "push"})
QUEUE_PREFIX = "gh-readonly-queue/"
QUEUE_SPEC_RE = re.compile(
    r"(?:pr-[1-9][0-9]*-[0-9a-fA-F]+)(?:-pr-[1-9][0-9]*-[0-9a-fA-F]+)*"
)
QUEUE_PR_RE = re.compile(r"pr-([1-9][0-9]*)-([0-9a-fA-F]+)")
# List commits on a pull request returns at most this many.
PULL_COMMITS_CAP = 250
REPO_SLUG_RE = re.compile(r"[A-Za-z0-9._-]+/[A-Za-z0-9._-]+")


class AllowlistError(ValueError):
    """The exemption allowlist is missing or not in the expected shape."""


class QueueRefError(ValueError):
    """merge_group.head_ref is not a merge-queue ref with pull request numbers."""


class PullLookupError(LookupError):
    """A queued pull request's commits could not be read. Fail closed."""


@dataclass(frozen=True)
class Commit:
    sha: str
    parents: tuple[str, ...]
    author_name: str
    author_email: str
    committer_name: str
    committer_email: str
    message: str


def _unquote(token: str) -> str:
    if len(token) < 2 or token[0] != '"' or token[-1] != '"':
        raise AllowlistError(f"expected a quoted string, got {token!r}")
    body = token[1:-1]
    if "\\" in body:
        raise AllowlistError("escapes are not allowed in the allowlist")
    if not body.strip():
        raise AllowlistError("empty allowlist string")
    return body


def _strip_comment(line: str) -> str:
    """Drop an unquoted # comment. Quoted author text is left intact."""
    in_quote = False
    kept: list[str] = []
    for char in line:
        if char == '"':
            in_quote = not in_quote
        elif char == "#" and not in_quote:
            break
        kept.append(char)
    return "".join(kept).rstrip()


def load_allowlist(path: Path) -> frozenset[tuple[str, str]]:
    """Return (name, lowercased email) pairs from the allowlist file."""
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as exc:
        raise AllowlistError(f"cannot read allowlist {path}: {exc}") from exc
    authors: set[tuple[str, str]] = set()
    seen_key = False
    pending_name: str | None = None
    for lineno, raw in enumerate(text.splitlines(), 1):
        line = _strip_comment(raw)
        if not line.strip():
            continue
        if line == "authors:":
            if seen_key:
                raise AllowlistError(f"{path}:{lineno}: repeated authors")
            seen_key = True
            continue
        if not seen_key:
            raise AllowlistError(f"{path}:{lineno}: expected authors:")
        name_match = NAME_LINE.fullmatch(line)
        if name_match:
            if pending_name is not None:
                raise AllowlistError(f"{path}:{lineno}: name without email")
            pending_name = _unquote(name_match.group(1))
            continue
        email_match = EMAIL_LINE.fullmatch(line)
        if email_match:
            if pending_name is None:
                raise AllowlistError(f"{path}:{lineno}: email without name")
            email = _unquote(email_match.group(1)).strip().lower()
            if "@" not in email:
                raise AllowlistError(f"{path}:{lineno}: email is not an address")
            authors.add((pending_name, email))
            pending_name = None
            continue
        raise AllowlistError(f"{path}:{lineno}: unrecognized allowlist line")
    if not seen_key:
        raise AllowlistError(f"{path}: missing authors")
    if pending_name is not None:
        raise AllowlistError(f"{path}: name without email")
    if not authors:
        raise AllowlistError(f"{path}: allowlist is empty")
    return frozenset(authors)


RUNNER_SLOT_REL = Path(".github") / "runner-bot-identity.yml"


def _load_runner_slot_module():
    """Import the slot reader that lives beside the slot, in .github/scripts."""
    import importlib.util

    module_path = (
        Path(__file__).resolve().parents[1]
        / ".github"
        / "scripts"
        / "runner_bot_identity.py"
    )
    spec = importlib.util.spec_from_file_location("runner_bot_identity", module_path)
    if spec is None or spec.loader is None:
        raise AllowlistError(f"cannot load {module_path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def add_runner_slot(
    authors: frozenset[tuple[str, str]], repo: Path
) -> frozenset[tuple[str, str]]:
    """Add the runner bot identity slot when it is filled.

    A missing slot file adds nothing. A malformed slot is an error (fail closed).
    """
    slot = repo / RUNNER_SLOT_REL
    if not slot.exists():
        return authors
    module = _load_runner_slot_module()
    try:
        login, email = module.load_runner_slot(slot)
    except module.RunnerSlotError as exc:
        raise AllowlistError(str(exc)) from exc
    if email is None:
        return authors
    return authors | {(login, email)}


def head_in_this_repo(
    event: str,
    head_repo: str,
    this_repo: str,
    *,
    head_fork: bool = False,
) -> bool:
    """True when the head under check is this repository, not a fork.

    `pull_request` matches only when the head repository's full name equals
    this repository. A fork's full name differs. `head_fork` is never in-repo.

    `merge_group` and `push` run for this repository, so the allowlist applies.
    When the caller also names a head repository, that name must be this
    repository. A named fork stays on the sign-off rule. Any other event is
    not in-repo.
    """
    if head_fork:
        return False
    head = head_repo.strip()
    this = this_repo.strip()
    if event == "pull_request":
        return bool(head) and bool(this) and head == this
    if event in IN_REPO_EVENTS:
        if head and not this:
            return False
        if head and this and head != this:
            return False
        return True
    return False


def signoff_matches(message: str, name: str, email: str) -> bool:
    """True when message has a Signed-off-by trailer for name and email."""
    if not name.strip() or not email.strip():
        return False
    want_name = name.strip()
    want_email = email.strip().lower()
    for match in SIGNOFF_RE.finditer(message):
        if (
            match.group(1).strip() == want_name
            and match.group(2).strip().lower() == want_email
        ):
            return True
    return False


def _author_exempt(commit: Commit, authors: frozenset[tuple[str, str]]) -> bool:
    name = commit.author_name.strip()
    email = commit.author_email.strip().lower()
    if not name or not email:
        return False
    return (name, email) in authors


def commit_signed(
    commit: Commit,
    *,
    authors: frozenset[tuple[str, str]] = frozenset(),
    in_repo: bool = False,
) -> tuple[bool, str]:
    """Return (ok, reason). Merge commits are ok and not signed-off."""
    if len(commit.parents) > 1:
        return True, "merge"
    if in_repo and _author_exempt(commit, authors):
        return True, "exempt"
    if signoff_matches(commit.message, commit.author_name, commit.author_email):
        return True, "author"
    if signoff_matches(commit.message, commit.committer_name, commit.committer_email):
        return True, "committer"
    return False, "missing Signed-off-by"


def commits_in_range(repo: Path, rev_range: str) -> list[Commit]:
    """Commits reachable from the right side of rev_range and not the left."""
    if not RANGE_RE.fullmatch(rev_range):
        raise ValueError(f"refusing range {rev_range!r}")
    proc = subprocess.run(
        ["git", "-C", str(repo), "log", f"--format={LOG_FORMAT}", rev_range],
        check=True,
        capture_output=True,
        text=True,
    )
    commits: list[Commit] = []
    for record in proc.stdout.split(RECORD_SEP):
        record = record.strip("\n")
        if not record.strip():
            continue
        parts = record.split(FIELD_SEP, 6)
        if len(parts) != 7:
            raise ValueError("git log record did not have 7 fields")
        sha, parents, author, author_email, committer, committer_email, message = parts
        commits.append(
            Commit(
                sha=sha,
                parents=tuple(p for p in parents.split() if p),
                author_name=author,
                author_email=author_email,
                committer_name=committer,
                committer_email=committer_email,
                message=message,
            )
        )
    return commits


def _allowlist_path(repo: Path, allowlist: Path | None) -> Path:
    if allowlist is None:
        return repo / ALLOWLIST_REL
    if allowlist.is_absolute():
        return allowlist
    return repo / allowlist


def check_commits(
    commits: list[Commit],
    *,
    in_repo: bool,
    authors: frozenset[tuple[str, str]],
) -> tuple[list[Commit], list[Commit]]:
    """Return (checked non-merge commits, commits that failed the sign-off)."""
    checked: list[Commit] = []
    failed: list[Commit] = []
    for commit in commits:
        ok, reason = commit_signed(commit, authors=authors, in_repo=in_repo)
        if reason == "merge":
            continue
        checked.append(commit)
        if not ok:
            failed.append(commit)
    return checked, failed


def check_range(
    repo: Path,
    rev_range: str,
    *,
    in_repo: bool = False,
    allowlist: Path | None = None,
) -> tuple[list[Commit], list[Commit]]:
    """Return (checked non-merge commits, commits that failed the sign-off)."""
    authors: frozenset[tuple[str, str]] = frozenset()
    if in_repo:
        authors = add_runner_slot(
            load_allowlist(_allowlist_path(repo, allowlist)), repo
        )
    return check_commits(
        commits_in_range(repo, rev_range),
        in_repo=in_repo,
        authors=authors,
    )


def queue_pulls(head_ref: str) -> list[tuple[int, str]]:
    """Pull request number and queued sha from a merge queue ref.

    GitHub names the temporary ref
    `gh-readonly-queue/<base>/pr-<n>-<sha>`, and joins further queued pull
    requests as `-pr-<n>-<sha>`. Anything else fails closed.
    """
    ref = head_ref.strip()
    if ref.startswith("refs/heads/"):
        ref = ref[len("refs/heads/") :]
    if not ref.startswith(QUEUE_PREFIX):
        raise QueueRefError(
            f"merge queue ref {head_ref!r} is not {QUEUE_PREFIX}<base>/pr-<n>-<sha>"
        )
    rest = ref[len(QUEUE_PREFIX) :]
    branch, sep, spec = rest.rpartition("/")
    if not sep or not branch or not QUEUE_SPEC_RE.fullmatch(spec):
        raise QueueRefError(
            f"merge queue ref {head_ref!r} is not {QUEUE_PREFIX}<base>/pr-<n>-<sha>"
        )
    pulls = [(int(number), sha) for number, sha in QUEUE_PR_RE.findall(spec)]
    if not pulls:
        raise QueueRefError(f"merge queue ref {head_ref!r} has no pull request number")
    return pulls


def queue_pr_numbers(head_ref: str) -> list[int]:
    """Pull request numbers from a merge queue ref.

    The sha in each `pr-<n>-<sha>` segment is the queue base, not the pull
    request head, so it is not compared to the head.
    """
    return [number for number, _sha in queue_pulls(head_ref)]


def _person(block: object, label: str) -> tuple[str, str]:
    if not isinstance(block, dict):
        raise PullLookupError(f"pull commit {label} is missing")
    name = block.get("name")
    email = block.get("email")
    if not isinstance(name, str) or not isinstance(email, str):
        raise PullLookupError(f"pull commit {label} is missing name or email")
    return name, email


def commit_from_pull_commit(item: object) -> Commit:
    """One commit object from GET /repos/{owner}/{repo}/pulls/{n}/commits."""
    if not isinstance(item, dict):
        raise PullLookupError("pull commit is not an object")
    sha = item.get("sha")
    commit = item.get("commit")
    parents = item.get("parents")
    if not isinstance(sha, str) or not sha or not isinstance(commit, dict):
        raise PullLookupError("pull commit is missing sha or commit")
    message = commit.get("message")
    if not isinstance(message, str) or not isinstance(parents, list):
        raise PullLookupError("pull commit is missing message or parents")
    parent_shas: list[str] = []
    for parent in parents:
        if not isinstance(parent, dict) or not isinstance(parent.get("sha"), str):
            raise PullLookupError("pull commit parent is missing sha")
        parent_shas.append(parent["sha"])
    author_name, author_email = _person(commit.get("author"), "author")
    committer_name, committer_email = _person(commit.get("committer"), "committer")
    return Commit(
        sha=sha,
        parents=tuple(parent_shas),
        author_name=author_name,
        author_email=author_email,
        committer_name=committer_name,
        committer_email=committer_email,
        message=message,
    )


def _github_get(url: str, token: str) -> tuple[int, str]:
    """GET one GitHub URL. HTTP errors return their status; transport errors fail."""
    request = urllib.request.Request(
        url,
        headers={
            "Accept": "application/vnd.github+json",
            "Authorization": f"Bearer {token}",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "axle-dco-check",
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            status = getattr(response, "status", 200)
            return status, response.read().decode("utf-8")
    except urllib.error.HTTPError as exc:
        detail = ""
        if exc.fp is not None:
            detail = exc.read().decode("utf-8", errors="replace")
        return exc.code, detail
    except urllib.error.URLError as exc:
        raise PullLookupError("GitHub could not be read") from exc


def _pull_commit_count(repo_slug: str, number: int, *, token: str) -> int:
    """Return the pull request's commit count. Fail closed."""
    status, body = _github_get(
        f"https://api.github.com/repos/{repo_slug}/pulls/{number}",
        token,
    )
    if status == 404:
        raise PullLookupError(f"pull request {number} was not found")
    if status != 200:
        raise PullLookupError(f"pull request {number} returned HTTP {status}")
    try:
        data = json.loads(body)
    except json.JSONDecodeError as exc:
        raise PullLookupError(f"pull request {number} was not JSON") from exc
    if not isinstance(data, dict):
        raise PullLookupError(f"pull request {number} was not an object")
    count = data.get("commits")
    if isinstance(count, bool) or not isinstance(count, int) or count < 1:
        raise PullLookupError(f"pull request {number} is missing its commit count")
    return count


def fetch_pull_commits(repo_slug: str, number: int, *, token: str) -> list[Commit]:
    """Read a pull request's current commits. Missing token, 404, or a bad body fails.

    The commits list stops at 250. A pull request with more commits, or a
    list that does not match the pull request's commit count, fails closed.
    The sha in the queue ref is the queue base, not this head, so it is not
    compared. GitHub drops the pull request from the queue when new commits
    are pushed.
    """
    if not token:
        raise PullLookupError("GITHUB_TOKEN is missing")
    if not REPO_SLUG_RE.fullmatch(repo_slug):
        raise PullLookupError("repository slug is not owner/name")
    if number < 1:
        raise PullLookupError(f"pull request {number} was not found")
    count = _pull_commit_count(repo_slug, number, token=token)
    if count > PULL_COMMITS_CAP:
        raise PullLookupError(
            f"pull request {number} has {count} commits; "
            f"the commits API returns at most {PULL_COMMITS_CAP}"
        )
    collected: list[Commit] = []
    for page in range(1, 4):
        status, body = _github_get(
            "https://api.github.com/repos/"
            f"{repo_slug}/pulls/{number}/commits?per_page=100&page={page}",
            token,
        )
        if status == 404:
            raise PullLookupError(f"pull request {number} was not found")
        if status != 200:
            raise PullLookupError(
                f"pull request {number} commits returned HTTP {status}"
            )
        try:
            data = json.loads(body)
        except json.JSONDecodeError as exc:
            raise PullLookupError(
                f"pull request {number} commits were not JSON"
            ) from exc
        if not isinstance(data, list):
            raise PullLookupError(f"pull request {number} commits were not a list")
        if not data:
            break
        collected.extend(commit_from_pull_commit(item) for item in data)
        if len(data) < 100:
            break
    if len(collected) != count:
        raise PullLookupError(
            f"pull request {number} reported {count} commits "
            f"but {len(collected)} were read"
        )
    return collected


def check_queued_pull_commits(
    head_ref: str,
    load_commits,
    *,
    in_repo: bool,
    authors: frozenset[tuple[str, str]],
) -> tuple[list[Commit], list[Commit]]:
    """Check each queued pull request's own commits. The squash is not one of them."""
    checked: list[Commit] = []
    failed: list[Commit] = []
    for number in queue_pr_numbers(head_ref):
        commits = load_commits(number)
        if not isinstance(commits, list) or not commits:
            raise PullLookupError(f"pull request {number} has no commits")
        part_checked, part_failed = check_commits(
            commits, in_repo=in_repo, authors=authors
        )
        if not part_checked:
            raise PullLookupError(
                f"pull request {number} has no non-merge commits to check"
            )
        checked.extend(part_checked)
        failed.extend(part_failed)
    return checked, failed


def _report(checked: list[Commit], failed: list[Commit]) -> int:
    if failed:
        for commit in failed:
            print(
                f"dco: {commit.sha} {commit.author_name} <{commit.author_email}> "
                "missing Signed-off-by"
            )
        print(
            f"dco: {len(failed)} commit(s) failed, {len(checked) - len(failed)} passed"
        )
        return 1
    print(f"dco: ok ({len(checked)} commits)")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Check DCO Signed-off-by trailers")
    parser.add_argument(
        "--range",
        default="",
        help="git revision range, base..head (pull_request and push)",
    )
    parser.add_argument(
        "--head-ref",
        default="",
        help="merge_group.head_ref; the queued pull requests are checked",
    )
    parser.add_argument("--repo", default=".", help="path to the git checkout")
    parser.add_argument(
        "--allowlist",
        default="",
        help="exemption file; default <repo>/.github/dco-exempt-authors.yml",
    )
    parser.add_argument(
        "--event",
        choices=["pull_request", "merge_group", "push"],
        default="",
        help="GitHub event deciding whether the head is in this repository",
    )
    parser.add_argument("--head-repo", default="", help="head repository full name")
    parser.add_argument("--this-repo", default="", help="this repository full name")
    parser.add_argument(
        "--head-fork",
        action="store_true",
        help="the head repository is a fork; the allowlist does not apply",
    )
    parser.add_argument(
        "--in-repo",
        action="store_true",
        help="treat the head as this repository when --event is omitted",
    )
    args = parser.parse_args(argv)
    # --event is authoritative. --in-repo cannot override a fork event.
    if args.event:
        in_repo = head_in_this_repo(
            args.event,
            args.head_repo,
            args.this_repo,
            head_fork=args.head_fork,
        )
    else:
        in_repo = args.in_repo and not args.head_fork
    allowlist = Path(args.allowlist) if args.allowlist else None
    repo = Path(args.repo)
    if args.event == "merge_group":
        authors: frozenset[tuple[str, str]] = frozenset()
        if in_repo:
            try:
                authors = add_runner_slot(
                    load_allowlist(_allowlist_path(repo, allowlist)), repo
                )
            except AllowlistError as exc:
                print(f"dco: {exc}", file=sys.stderr)
                return 2
        repo_slug = args.this_repo.strip() or os.environ.get("GITHUB_REPOSITORY", "")
        token = os.environ.get("GITHUB_TOKEN", "")

        def load_commits(number: int) -> list[Commit]:
            return fetch_pull_commits(repo_slug, number, token=token)

        try:
            checked, failed = check_queued_pull_commits(
                args.head_ref,
                load_commits,
                in_repo=in_repo,
                authors=authors,
            )
        except QueueRefError as exc:
            print(f"dco: {exc}", file=sys.stderr)
            return 1
        except PullLookupError as exc:
            print(f"dco: {exc}", file=sys.stderr)
            return 1
        return _report(checked, failed)
    if not RANGE_RE.fullmatch(args.range):
        print(
            "dco: range must be <rev>..<rev> with no shell metacharacters",
            file=sys.stderr,
        )
        return 2
    try:
        checked, failed = check_range(
            repo,
            args.range,
            in_repo=in_repo,
            allowlist=allowlist,
        )
    except (subprocess.CalledProcessError, ValueError) as exc:
        print(f"dco: {exc}", file=sys.stderr)
        return 2
    return _report(checked, failed)


if __name__ == "__main__":
    sys.exit(main())
