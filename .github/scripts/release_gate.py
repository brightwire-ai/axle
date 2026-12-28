#!/usr/bin/env python3
"""Release gate verifying testbed pass (and GCP soak on GCP deltas) before v* tagging (#1908)."""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

DEFAULT_REPORTERS = ("axle-runner[bot]", "axle-hub-agent[bot]", "clean-casey")
DIGEST_RE = re.compile(r"sha256:[0-9a-f]{64}")
VERSION_RE = re.compile(
    r"(?:0\.0\.0-dev\.[0-9]{14}|v?[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)"
)
REPORT_HEADER_RE = re.compile(r"^##\s+Report\s*$", re.MULTILINE)
HUB_VERIFY_HEADER_RE = re.compile(
    r"^##[ \t]+hub-verify:[ \t]*(PASS|FAIL|BLOCKED)[ \t]*\r?$",
    re.MULTILINE,
)


def _parse_header_fields(text: str) -> dict[str, str]:
    fields: dict[str, str] = {}
    for line in text.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        if stripped.startswith("### "):
            break
        if ":" in stripped:
            k, v = stripped.split(":", 1)
            fields[k.strip().lower()] = v.strip()
    return fields


def parse_report_comment(body: str) -> dict[str, str] | None:
    """Extract deployment, build, and result fields from a [hub-agent] report comment."""
    if not body or "[hub-agent]" not in body:
        return None
    m = REPORT_HEADER_RE.search(body)
    if m:
        fields = _parse_header_fields(body[m.end() :])
        if "build" not in fields or "result" not in fields:
            return None
        return fields
    hv = HUB_VERIFY_HEADER_RE.search(body)
    if hv:
        fields = _parse_header_fields(body[hv.end() :])
        if not fields.get("build"):
            return None
        fields["result"] = hv.group(1).lower()
        return fields
    return None


def build_matches(report_build: str, version: str, digest: str) -> bool:
    """Match a report build string against exact manifest version or full sha256 digest."""
    if not report_build:
        return False
    if digest and digest in report_build:
        return True
    tokens = VERSION_RE.findall(report_build)
    if version and version in tokens:
        return True
    # Also accept exact equality for custom pre-release labels.
    return bool(version and report_build.strip() == version)


def is_gcp_report(deployment: str) -> bool:
    d = (deployment or "").lower()
    return "gcp" in d or (
        "brightwire" in d and "testbed" not in d and "tenant-a" not in d
    )


def is_testbed_report(deployment: str) -> bool:
    return not is_gcp_report(deployment)


def is_gcp_path(relpath: str) -> bool:
    p = relpath.lstrip("./")
    if not p or p.startswith("docs/"):
        return False
    if p.startswith("terraform/gcp/"):
        return True
    if p.startswith("services/") and p.endswith("/cloudbuild.yaml"):
        return True
    return bool(re.search(r"(^|[/_-])gcp([/_.-]|$)", p))


def changed_files_since_prev_tag(
    git_dir: Path, tag: str
) -> tuple[str | None, list[str]]:
    """Return (previous_v_tag, changed_paths) merged into refs/tags/<tag>."""
    tags_res = subprocess.run(
        [
            "git",
            "-C",
            str(git_dir),
            "tag",
            "--merged",
            f"refs/tags/{tag}",
            "--sort=-v:refname",
            "v*",
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    prev_tag = next(
        (
            t.strip()
            for t in tags_res.stdout.splitlines()
            if t.strip() and t.strip() != tag
        ),
        None,
    )
    if prev_tag is None:
        return None, []
    diff_res = subprocess.run(
        [
            "git",
            "-C",
            str(git_dir),
            "diff",
            "--name-only",
            f"refs/tags/{prev_tag}..refs/tags/{tag}",
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    files = [line.strip() for line in diff_res.stdout.splitlines() if line.strip()]
    return prev_tag, files


def fetch_issue_comments(repo: str, issue: int, token: str, api_url: str) -> list[dict]:
    """Fetch all issue comments from GitHub REST API (paginated)."""
    comments: list[dict] = []
    page = 1
    base = api_url.rstrip("/")
    while True:
        url = f"{base}/repos/{repo}/issues/{issue}/comments?per_page=100&page={page}"
        req = urllib.request.Request(
            url,
            headers={
                "Accept": "application/vnd.github+json",
                "Authorization": f"Bearer {token}",
                "X-GitHub-Api-Version": "2022-11-28",
                "User-Agent": "axle-release-gate",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:
                batch = json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            raise SystemExit(
                f"GitHub API error reading {repo}#{issue} comments: HTTP {exc.code}"
            ) from exc
        if not batch:
            break
        comments.extend(batch)
        if len(batch) < 100:
            break
        page += 1
    return comments


def evaluate_release_gate(
    *,
    manifest_path: Path,
    manifest_digest: str,
    tag: str,
    comments: list[dict],
    allowed_reporters: set[str],
    gcp_soaked: bool = False,
    break_glass: bool = False,
    break_glass_reason: str = "",
    git_dir: Path = Path("."),
) -> tuple[bool, str]:
    """Verify Tenant A testbed report (and GCP soak when GCP files changed) before tagging."""
    if break_glass:
        reason = break_glass_reason.strip()
        if not reason:
            return (
                False,
                "Break-glass override requires a non-empty reason (--break-glass-reason).",
            )
        return (
            True,
            f"BREAK-GLASS OVERRIDE ACTIVE for {tag} ({manifest_digest}): {reason}",
        )

    manifest = json.loads(Path(manifest_path).read_text(encoding="utf-8"))
    version = str(manifest.get("version") or "").strip()
    if not version or not DIGEST_RE.fullmatch(manifest_digest):
        return (
            False,
            f"Invalid manifest version ({version!r}) or digest ({manifest_digest!r}).",
        )

    reporters_lower = {r.strip().lower() for r in allowed_reporters if r.strip()}
    ordered = sorted(
        comments,
        key=lambda c: (str(c.get("created_at") or ""), int(c.get("id") or 0)),
    )

    latest_testbed: tuple[str, str, str] | None = None
    latest_gcp: tuple[str, str, str] | None = None
    for c in ordered:
        author = str(((c.get("user") or {}).get("login")) or "").strip().lower()
        if author not in reporters_lower:
            continue
        parsed = parse_report_comment(str(c.get("body") or ""))
        if not parsed:
            continue
        if not build_matches(parsed.get("build", ""), version, manifest_digest):
            continue
        result = parsed.get("result", "").strip().lower()
        deployment = parsed.get("deployment", "").strip()
        created_at = str(c.get("created_at") or "")
        entry = (result, deployment, created_at)
        if is_gcp_report(deployment):
            latest_gcp = entry
        if is_testbed_report(deployment):
            latest_testbed = entry

    if latest_testbed is None:
        return (
            False,
            f"No trusted [hub-agent] testbed pass report found for build {version} ({manifest_digest}).",
        )
    tb_result, tb_deploy, tb_at = latest_testbed
    if tb_result != "pass":
        return (
            False,
            f"Latest testbed report for {version} is '{tb_result}' (deployment={tb_deploy!r}, at={tb_at}); refusing {tag}.",
        )

    prev_tag, changed = changed_files_since_prev_tag(git_dir, tag)
    gcp_files = [f for f in changed if is_gcp_path(f)]
    if gcp_files and not gcp_soaked:
        if latest_gcp and latest_gcp[0] == "pass":
            pass
        else:
            sample = ", ".join(gcp_files[:5])
            suffix = f" (+{len(gcp_files) - 5} more)" if len(gcp_files) > 5 else ""
            return (
                False,
                f"Release {tag} modifies GCP-specific path(s) since {prev_tag}: {sample}{suffix}. "
                "Requires passing Brightwire GCP soak report or --gcp-soaked confirmation.",
            )

    gcp_note = (
        f"GCP soak verified for {len(gcp_files)} path(s)"
        if gcp_files
        else f"no GCP-specific delta since {prev_tag or 'initial tag'}"
    )
    return (
        True,
        f"Testbed verified ({tb_deploy} at {tb_at}) for {version} ({manifest_digest}); {gcp_note}.",
    )


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--manifest", required=True, type=Path, help="Path to release.json")
    ap.add_argument("--digest", required=True, help="Manifest OCI digest sha256:...")
    ap.add_argument("--tag", required=True, help="Target git tag vX.Y.Z[-pre]")
    ap.add_argument(
        "--repo",
        default=os.environ.get("GITHUB_REPOSITORY", "brightwire-ai/axle"),
        help="GitHub owner/repo holding the testbed tracking issue",
    )
    ap.add_argument(
        "--issue",
        type=int,
        default=int(os.environ.get("AXLE_TESTBED_ISSUE", "1708") or "1708"),
        help="Testbed verification issue number",
    )
    ap.add_argument(
        "--reporters",
        default=os.environ.get("AXLE_TESTBED_REPORTERS", "").strip()
        or ",".join(DEFAULT_REPORTERS),
        help="Comma-separated trusted GitHub usernames/bots allowed to post reports",
    )
    ap.add_argument(
        "--gcp-soaked",
        action="store_true",
        default=os.environ.get("GCP_SOAKED", "").lower() == "true",
        help="Confirm Brightwire GCP soak completed for GCP-specific changes",
    )
    ap.add_argument(
        "--break-glass",
        action="store_true",
        default=os.environ.get("BREAK_GLASS_SKIP_TESTBED", "").lower() == "true",
        help="Emergency audited bypass of the testbed gate",
    )
    ap.add_argument(
        "--break-glass-reason",
        default=os.environ.get("BREAK_GLASS_REASON", ""),
        help="Required audit reason when --break-glass is used",
    )
    ap.add_argument(
        "--git-dir", type=Path, default=Path("."), help="Git repository root"
    )
    args = ap.parse_args(argv)

    comments: list[dict] = []
    if not args.break_glass:
        token = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN") or ""
        if not token:
            print(
                "::error::GH_TOKEN is required to query testbed reports",
                file=sys.stderr,
            )
            return 1
        api_url = os.environ.get("GITHUB_API_URL", "https://api.github.com")
        comments = fetch_issue_comments(args.repo, args.issue, token, api_url)

    allowed = {r.strip() for r in args.reporters.split(",") if r.strip()}
    ok, message = evaluate_release_gate(
        manifest_path=args.manifest,
        manifest_digest=args.digest,
        tag=args.tag,
        comments=comments,
        allowed_reporters=allowed,
        gcp_soaked=args.gcp_soaked,
        break_glass=args.break_glass,
        break_glass_reason=args.break_glass_reason,
        git_dir=args.git_dir,
    )
    if args.break_glass and ok:
        print(f"::warning::{message}")
    else:
        print(message)
    if not ok:
        print(f"::error::{message}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
