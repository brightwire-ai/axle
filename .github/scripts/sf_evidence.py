#!/usr/bin/env python3
"""SF-P1 Proof-of-Done PR Evidence Gate.

Reads pull request metadata (body, draft, labels) via the GitHub REST API using
GITHUB_TOKEN and verifies required sections on non-draft tier:yellow, tier:red,
or untiered pull requests. Never checks out pull-request head code and never
executes pull-request text.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path

REPO_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
API_SCHEME_RE = re.compile(r"^https?://\S+$")
BEARER_RE = re.compile(r"Bearer\s+\S+", re.IGNORECASE)
HTML_COMMENT_RE = re.compile(r"<!--.*?-->", re.DOTALL)
FENCE_RE = re.compile(r"^\s*(`{3,}|~{3,})")
HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*#*\s*$")

FIELD_BULLET_RE = re.compile(
    r"^(?:[-*+]\s+)?[*_]{0,2}"
    r"(?P<label>repro\s*/\s*test|repro\s+test|verify|blast\s+radius)"
    r"\s*[*_]{0,2}\s*:[*_]{0,2}(?P<rest>.*)$",
    re.IGNORECASE,
)
FIELD_HEADING_RE = re.compile(
    r"^#{3,6}\s+[*_]{0,2}"
    r"(?P<label>repro\s*/\s*test|repro\s+test|verify|blast\s+radius)"
    r"\s*[*_]{0,2}:?\s*(?P<rest>.*)$",
    re.IGNORECASE,
)

ANGLE_PLACEHOLDER_RE = re.compile(r"^<[^<>]+>$")
PAREN_PLACEHOLDER_RE = re.compile(r"^\([^()]+\)$")
PAREN_PROMPT_HINTS = (
    "failing-before",
    "passing-after",
    "verification command",
    "command and outcome",
    "affected paths/callers",
    "todo",
    "tbd",
    "tba",
    "fixme",
    "placeholder",
    "fill in",
    "describe",
    "insert",
    "...",
)

WHAT_CHANGED_GUIDANCE = (
    "One to three plain sentences about the behavior change, or `none`. "
    "State the problem and the behavior only. Leave out customer names, "
    "deployment names, and internal identifiers. Required when the change "
    "alters behavior, setup, or docs an operator or end user sees."
)

MODES = frozenset({"advisory", "enforce"})
GENERIC_PLACEHOLDERS = frozenset(
    {
        "",
        "todo",
        "tbd",
        "tba",
        "fixme",
        "pending",
        "wip",
        "placeholder",
        "...",
        "…",
        "-",
        "--",
        "---",
        "?",
        "??",
        "???",
        "xxx",
    }
)
DISALLOWED_NONE_VALUES = frozenset(
    {"none", "n/a", "na", "nothing", "nil", "skip", "skipped"}
)

FIELD_SPECS = (
    ("repro_test", "Repro / test", False),
    ("verify", "VERIFY", False),
    ("blast_radius", "Blast radius", True),
)


class GitHubError(RuntimeError):
    """The GitHub API call failed or returned an unusable response."""


@dataclass(frozen=True)
class CheckItem:
    name: str
    passed: bool
    detail: str


@dataclass(frozen=True)
class EvidenceResult:
    number: int
    tier: str
    mode: str
    status: str
    exit_code: int
    reason: str
    checks: list[CheckItem]
    findings: list[str]


def parse_mode(raw: str | None) -> str:
    mode = (raw or "").strip().lower() or "advisory"
    if mode not in MODES:
        raise ValueError(
            f"SF_EVIDENCE_MODE must be 'advisory' or 'enforce', got {mode!r}"
        )
    return mode


def resolve_tier(labels: list[str]) -> str:
    names = {name.strip().lower() for name in labels if isinstance(name, str)}
    if "tier:red" in names:
        return "tier:red"
    if "tier:yellow" in names:
        return "tier:yellow"
    if "tier:green" in names:
        return "tier:green"
    return "untiered"


def _normalize_label(raw: str) -> str:
    compact = re.sub(r"\s+", " ", raw.strip().lower())
    if compact in ("repro / test", "repro/test", "repro test"):
        return "repro_test"
    if compact == "verify":
        return "verify"
    if compact == "blast radius":
        return "blast_radius"
    return compact


def _extract_sections(body: str) -> dict[str, str]:
    """Extract top-level target sections while ignoring fenced code blocks."""
    targets = {"what changed for users", "verification evidence"}
    sections: dict[str, list[str]] = {}
    active_name: str | None = None
    active_level: int | None = None
    fence_char = ""
    fence_len = 0

    for line in body.splitlines():
        fence_match = FENCE_RE.match(line)
        if fence_match:
            marker = fence_match.group(1)
            if not fence_char:
                fence_char = marker[0]
                fence_len = len(marker)
            elif marker[0] == fence_char and len(marker) >= fence_len:
                fence_char = ""
                fence_len = 0
            if active_name is not None:
                sections[active_name].append(line)
            continue

        if not fence_char:
            heading = HEADING_RE.match(line)
            if heading:
                level = len(heading.group(1))
                title = re.sub(r"\s+", " ", heading.group(2).strip().lower())
                if active_name is not None and (
                    active_level is not None and level <= active_level
                ):
                    active_name = None
                    active_level = None
                if level in (2, 3) and title in targets and title not in sections:
                    active_name = title
                    active_level = level
                    sections[title] = []
                    continue

        if active_name is not None:
            sections[active_name].append(line)

    return {name: "\n".join(lines) for name, lines in sections.items()}


def _extract_evidence_fields(section_text: str) -> dict[str, str]:
    """Parse Repro / test, VERIFY, and Blast radius entries from the section."""
    fields: dict[str, list[str]] = {}
    current_field: str | None = None
    fence_char = ""
    fence_len = 0

    for line in section_text.splitlines():
        fence_match = FENCE_RE.match(line)
        if fence_match:
            marker = fence_match.group(1)
            if not fence_char:
                fence_char = marker[0]
                fence_len = len(marker)
            elif marker[0] == fence_char and len(marker) >= fence_len:
                fence_char = ""
                fence_len = 0
            if current_field is not None:
                fields[current_field].append(line)
            continue

        if not fence_char:
            match = FIELD_HEADING_RE.match(line) or FIELD_BULLET_RE.match(line)
            if match:
                key = _normalize_label(match.group("label"))
                rest = match.group("rest").strip()
                current_field = key
                bucket = fields.setdefault(key, [])
                if rest:
                    bucket.append(rest)
                continue

        if current_field is not None:
            fields[current_field].append(line)

    return {key: "\n".join(lines).strip() for key, lines in fields.items()}


def _is_placeholder(value: str, *, allow_none: bool) -> bool:
    cleaned = HTML_COMMENT_RE.sub("", value).strip()
    if not cleaned:
        return True
    if ANGLE_PLACEHOLDER_RE.fullmatch(cleaned):
        return True
    if PAREN_PLACEHOLDER_RE.fullmatch(cleaned):
        inner = cleaned[1:-1].strip().lower()
        if any(hint in inner for hint in PAREN_PROMPT_HINTS):
            return True
    token = cleaned.strip("`\"'[]() ").rstrip(".!?").strip().lower()
    if token in GENERIC_PLACEHOLDERS:
        return True
    if not allow_none and token in DISALLOWED_NONE_VALUES:
        return True
    return False


def evaluate_pr(
    *,
    number: int,
    body: str | None,
    draft: bool,
    labels: list[str],
    mode: str = "advisory",
) -> EvidenceResult:
    resolved_mode = parse_mode(mode)
    tier = resolve_tier(labels)

    if draft:
        return EvidenceResult(
            number=number,
            tier=tier,
            mode=resolved_mode,
            status="skipped",
            exit_code=0,
            reason="Skipped: pull request is a draft.",
            checks=[],
            findings=[],
        )

    if tier == "tier:green":
        return EvidenceResult(
            number=number,
            tier=tier,
            mode=resolved_mode,
            status="skipped",
            exit_code=0,
            reason="Skipped: pull request is labeled `tier:green`.",
            checks=[],
            findings=[],
        )

    sections = _extract_sections(body or "")
    checks: list[CheckItem] = []
    findings: list[str] = []

    what_changed = sections.get("what changed for users")
    if what_changed is None:
        checks.append(
            CheckItem(
                name="## What changed for users",
                passed=False,
                detail="Section is missing",
            )
        )
        findings.append("Missing required `## What changed for users` section.")
    else:
        cleaned_what = what_changed.replace(WHAT_CHANGED_GUIDANCE, "")
        if _is_placeholder(cleaned_what, allow_none=True):
            checks.append(
                CheckItem(
                    name="## What changed for users",
                    passed=False,
                    detail="Section is empty or placeholder",
                )
            )
            findings.append("Empty or placeholder `## What changed for users` section.")
        else:
            checks.append(
                CheckItem(
                    name="## What changed for users",
                    passed=True,
                    detail="Present and non-empty",
                )
            )

    evidence = sections.get("verification evidence")
    if evidence is None:
        checks.append(
            CheckItem(
                name="## Verification evidence",
                passed=False,
                detail="Section is missing",
            )
        )
        findings.append("Missing required `## Verification evidence` section.")
        for _key, display, _allow_none in FIELD_SPECS:
            checks.append(
                CheckItem(
                    name=display,
                    passed=False,
                    detail="Missing (section absent)",
                )
            )
    else:
        checks.append(
            CheckItem(
                name="## Verification evidence",
                passed=True,
                detail="Present",
            )
        )
        fields = _extract_evidence_fields(evidence)
        for key, display, allow_none in FIELD_SPECS:
            raw_value = fields.get(key)
            if raw_value is None or _is_placeholder(raw_value, allow_none=allow_none):
                checks.append(
                    CheckItem(
                        name=display,
                        passed=False,
                        detail=f"Missing or placeholder {display} entry",
                    )
                )
                findings.append(
                    f"Missing or placeholder `{display}` entry under `## Verification evidence`."
                )
            else:
                checks.append(
                    CheckItem(
                        name=display,
                        passed=True,
                        detail="Provided",
                    )
                )

    if not findings:
        return EvidenceResult(
            number=number,
            tier=tier,
            mode=resolved_mode,
            status="pass",
            exit_code=0,
            reason="All required verification evidence checks passed.",
            checks=checks,
            findings=[],
        )

    if resolved_mode == "enforce":
        return EvidenceResult(
            number=number,
            tier=tier,
            mode=resolved_mode,
            status="fail",
            exit_code=1,
            reason="Enforce mode (`SF_EVIDENCE_MODE=enforce`): failing check because verification evidence is incomplete.",
            checks=checks,
            findings=findings,
        )

    return EvidenceResult(
        number=number,
        tier=tier,
        mode=resolved_mode,
        status="warn",
        exit_code=0,
        reason="Advisory mode (`SF_EVIDENCE_MODE=advisory`): reporting findings without failing the check.",
        checks=checks,
        findings=findings,
    )


def render_report(result: EvidenceResult) -> str:
    """Render a structured Markdown report containing no raw untrusted PR text."""
    lines = [
        "## SF-P1 Verification Evidence Gate",
        "",
        f"- **PR:** #{result.number}",
        f"- **Tier:** `{result.tier}`",
        f"- **Mode:** `{result.mode}`",
        f"- **Status:** `{result.status}`",
    ]
    if result.status == "skipped":
        lines.append(f"- **Reason:** {result.reason}")
        return "\n".join(lines) + "\n"

    lines.extend(
        [
            "",
            "| Check | Result | Detail |",
            "|---|---|---|",
        ]
    )
    for item in result.checks:
        outcome = "pass" if item.passed else "fail"
        lines.append(f"| `{item.name}` | {outcome} | {item.detail} |")

    if result.findings:
        lines.extend(["", "### Findings", ""])
        for finding in result.findings:
            lines.append(f"- {finding}")

    lines.extend(["", result.reason])
    return "\n".join(lines) + "\n"


class GitHubClient:
    def __init__(self, repo: str, token: str, api: str = "https://api.github.com"):
        if not REPO_RE.fullmatch(repo or ""):
            raise GitHubError("GITHUB_REPOSITORY must be owner/name")
        if not token:
            raise GitHubError("GITHUB_TOKEN is empty")
        api_clean = (api or "https://api.github.com").rstrip("/")
        if not API_SCHEME_RE.fullmatch(api_clean):
            raise GitHubError("GITHUB_API_URL must be an http(s) URL")
        self.repo = repo
        self.token = token
        self.api = api_clean

    def _redact(self, text: str) -> str:
        redacted = text
        if self.token:
            redacted = redacted.replace(self.token, "[token]")
        redacted = BEARER_RE.sub("Bearer [token]", redacted)
        return redacted[:300]

    def _request(self, method: str, url: str) -> tuple[int, object]:
        req = urllib.request.Request(url, method=method)
        req.add_header("Accept", "application/vnd.github+json")
        req.add_header("Authorization", f"Bearer {self.token}")
        req.add_header("X-GitHub-Api-Version", "2022-11-28")
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                raw = resp.read().decode("utf-8", "replace") or "null"
                try:
                    return resp.status, json.loads(raw)
                except json.JSONDecodeError:
                    raise GitHubError(
                        f"invalid JSON response ({resp.status}): {self._redact(raw)}"
                    ) from None
        except urllib.error.HTTPError as err:
            raw = err.read().decode("utf-8", "replace")
            try:
                payload = json.loads(raw) if raw else None
            except json.JSONDecodeError:
                payload = raw
            return err.code, payload
        except urllib.error.URLError as err:
            raise GitHubError(f"request failed: {self._redact(str(err))}") from None

    def pull_request(self, number: int) -> dict:
        pr_number = int(number)
        if pr_number <= 0:
            raise GitHubError("PR_NUMBER must be a positive integer")
        url = f"{self.api}/repos/{self.repo}/pulls/{pr_number}"
        status, payload = self._request("GET", url)
        if status != 200 or not isinstance(payload, dict):
            message = payload if isinstance(payload, str) else json.dumps(payload)
            raise GitHubError(
                f"pull request fetch failed ({status}): {self._redact(message)}"
            )
        return payload


def _label_names(raw_labels: object) -> list[str]:
    if not isinstance(raw_labels, list):
        return []
    names: list[str] = []
    for item in raw_labels:
        if isinstance(item, dict) and isinstance(item.get("name"), str):
            names.append(item["name"])
        elif isinstance(item, str):
            names.append(item)
    return names


def check_from_env() -> int:
    repo = os.environ.get("GITHUB_REPOSITORY", "")
    token = os.environ.get("GITHUB_TOKEN", "")
    api = os.environ.get("GITHUB_API_URL", "https://api.github.com")
    number = int(os.environ["PR_NUMBER"])
    mode = parse_mode(os.environ.get("SF_EVIDENCE_MODE"))

    client = GitHubClient(repo, token, api=api)
    pr = client.pull_request(number)
    body = pr.get("body")
    if body is not None and not isinstance(body, str):
        body = ""
    draft = bool(pr.get("draft", False))
    labels = _label_names(pr.get("labels"))

    result = evaluate_pr(
        number=number,
        body=body,
        draft=draft,
        labels=labels,
        mode=mode,
    )
    report = render_report(result)
    sys.stdout.write(report)

    summary_path = os.environ.get("GITHUB_STEP_SUMMARY", "").strip()
    if summary_path:
        with Path(summary_path).open("a", encoding="utf-8") as handle:
            handle.write(report)

    return result.exit_code


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Check SF-P1 verification evidence on a pull request"
    )
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("check")
    args = parser.parse_args(argv)
    if args.cmd == "check":
        return check_from_env()
    return 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (GitHubError, KeyError, ValueError) as exc:
        print(f"sf-evidence: {exc}", file=sys.stderr)
        sys.exit(1)
