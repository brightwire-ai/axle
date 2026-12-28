#!/usr/bin/env python3
"""Apply one source label and one tier label to a pull request.

Colours and source signals live in .github/tier-rules.yml, which cites
MAINTAINER.md. This script does not check out pull-request head code and does
not apply the label agent:antigravity.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_RULES = ROOT / ".github" / "tier-rules.yml"
FORBIDDEN = frozenset({"agent:antigravity"})
RANK = {"green": 0, "yellow": 1, "red": 2}
REPO_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")


class RulesError(ValueError):
    """The rules file is missing a required field or names a forbidden label."""


class ParseError(ValueError):
    """The rules file is outside the YAML subset this script reads."""


class GitHubError(RuntimeError):
    """The labels API refused the call, or the response was not usable."""


def _lines(text: str) -> list[tuple[int, str, int]]:
    parsed = []
    for lineno, raw in enumerate(text.splitlines(), 1):
        if "\t" in raw:
            raise ParseError(f"line {lineno}: tabs are not allowed")
        stripped = raw.strip()
        if not stripped or stripped.startswith("#"):
            continue
        indent = len(raw) - len(raw.lstrip(" "))
        if indent % 2:
            raise ParseError(f"line {lineno}: indent must be a multiple of 2")
        if not stripped.startswith(("'", '"')) and " #" in stripped:
            stripped = stripped.split(" #", 1)[0].rstrip()
        parsed.append((indent, stripped, lineno))
    return parsed


def _scalar(text: str):
    if len(text) >= 2 and text[0] == text[-1] and text[0] in "\"'":
        return text[1:-1]
    if text == "true":
        return True
    if text == "false":
        return False
    if re.fullmatch(r"-?\d+", text):
        return int(text)
    return text


def _split_key(text: str, lineno: int):
    if text.endswith(":") and ": " not in text:
        key = text[:-1].strip()
        if not key:
            raise ParseError(f"line {lineno}: empty key")
        return key, False
    if ": " not in text:
        raise ParseError(f"line {lineno}: expected key: value")
    key, raw = text.split(": ", 1)
    key = key.strip()
    if not key:
        raise ParseError(f"line {lineno}: empty key")
    return key, raw


def _parse_at(lines, index, indent):
    if index >= len(lines):
        raise ParseError("expected a value")
    ind, text, lineno = lines[index]
    if ind != indent:
        raise ParseError(f"line {lineno}: expected indent {indent}, got {ind}")
    if text.startswith("- "):
        return _parse_list(lines, index, indent)
    return _parse_map(lines, index, indent)


def _parse_list(lines, index, indent):
    items = []
    while (
        index < len(lines)
        and lines[index][0] == indent
        and lines[index][1].startswith("- ")
    ):
        text = lines[index][1][2:]
        lineno = lines[index][2]
        if not text:
            raise ParseError(f"line {lineno}: empty list item")
        if text.endswith(":") or ": " in text:
            item, index = _parse_map_item(lines, index, indent)
            items.append(item)
        else:
            items.append(_scalar(text))
            index += 1
    if not items:
        raise ParseError("empty list")
    return items, index


def _parse_map_item(lines, index, indent):
    body = lines[index][1][2:]
    lineno = lines[index][2]
    key, raw = _split_key(body, lineno)
    mapping = {}
    index += 1
    if raw is False:
        if index < len(lines) and lines[index][0] > indent:
            nested, index = _parse_at(lines, index, lines[index][0])
            mapping[key] = nested
        else:
            mapping[key] = None
    else:
        mapping[key] = _scalar(raw)
    child = indent + 2
    while (
        index < len(lines)
        and lines[index][0] == child
        and not lines[index][1].startswith("- ")
    ):
        key2, value2, index = _take_key(lines, index, child)
        if key2 in mapping:
            raise ParseError(f"duplicate key {key2}")
        mapping[key2] = value2
    return mapping, index


def _take_key(lines, index, indent):
    text = lines[index][1]
    lineno = lines[index][2]
    if text.startswith("- "):
        raise ParseError(f"line {lineno}: expected a key")
    key, raw = _split_key(text, lineno)
    index += 1
    if raw is False:
        if index < len(lines) and lines[index][0] > indent:
            nested, index = _parse_at(lines, index, lines[index][0])
            return key, nested, index
        return key, None, index
    return key, _scalar(raw), index


def _parse_map(lines, index, indent):
    mapping = {}
    if (
        index >= len(lines)
        or lines[index][0] != indent
        or lines[index][1].startswith("- ")
    ):
        raise ParseError("expected a mapping")
    while (
        index < len(lines)
        and lines[index][0] == indent
        and not lines[index][1].startswith("- ")
    ):
        key, value, index = _take_key(lines, index, indent)
        if key in mapping:
            raise ParseError(f"duplicate key {key}")
        mapping[key] = value
    if not mapping:
        raise ParseError("empty mapping")
    return mapping, index


def parse_document(text: str):
    """Load the YAML subset used by the rules file and the label catalog."""
    lines = _lines(text)
    if not lines:
        raise ParseError("empty document")
    value, index = _parse_at(lines, 0, lines[0][0])
    if index != len(lines):
        lineno = lines[index][2]
        raise ParseError(f"line {lineno}: trailing content")
    return value


def _walk_strings(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for key, item in value.items():
            if isinstance(key, str):
                yield key
            yield from _walk_strings(item)
    elif isinstance(value, list):
        for item in value:
            yield from _walk_strings(item)


def validate_rules(data: dict) -> None:
    if not isinstance(data, dict):
        raise RulesError("rules must be a mapping")
    for text in _walk_strings(data):
        if text in FORBIDDEN:
            raise RulesError("rules must not name agent:antigravity")
    if data.get("default") not in RANK:
        raise RulesError("default colour must be green, yellow, or red")
    cite = data.get("cite")
    if not isinstance(cite, str) or "MAINTAINER.md" not in cite:
        raise RulesError("cite must name MAINTAINER.md")
    for colour in ("red", "green"):
        patterns = data.get(colour)
        if not isinstance(patterns, list) or not patterns:
            raise RulesError(f"{colour} needs a list of patterns")
        for pattern in patterns:
            if (
                not isinstance(pattern, str)
                or pattern != pattern.strip()
                or not pattern
            ):
                raise RulesError(f"bad {colour} pattern")
            match_pattern(pattern, "probe")
    rows = data.get("source")
    if not isinstance(rows, list) or not rows:
        raise RulesError("source needs a list of rows")
    saw_default = False
    for row in rows:
        if not isinstance(row, dict):
            raise RulesError("source row must be a mapping")
        label = row.get("label")
        if not isinstance(label, str) or not label.startswith("src:"):
            raise RulesError("source label must start with src:")
        if label in FORBIDDEN:
            raise RulesError(f"refusing {label}")
        if row.get("default") is True:
            if saw_default:
                raise RulesError("only one default source row")
            saw_default = True
            continue
        prefixes = row.get("head_prefixes") or []
        logins = row.get("logins") or []
        if not isinstance(prefixes, list) or not isinstance(logins, list):
            raise RulesError(f"{label} signals must be lists")
        if not prefixes and not logins:
            raise RulesError(f"{label} needs a head prefix or a login")
        for item in prefixes + logins:
            if not isinstance(item, str) or not item:
                raise RulesError(f"{label} has an empty signal")
    if not saw_default:
        raise RulesError("source rules need a default row")


def load_rules(path: Path) -> dict:
    data = parse_document(path.read_text(encoding="utf-8"))
    validate_rules(data)
    return add_runner_slot(data, path.parent)


RUNNER_SLOT_NAME = "runner-bot-identity.yml"


def add_runner_slot(rules: dict, github_dir: Path) -> dict:
    """Add the runner bot login to the src:hub row when the slot is filled.

    The slot is `.github/runner-bot-identity.yml`, beside the rules file. A
    missing slot file adds nothing. A malformed slot is an error (fail closed).
    """
    slot = github_dir / RUNNER_SLOT_NAME
    if not slot.exists():
        return rules
    try:
        import runner_bot_identity
    except ImportError:
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        import runner_bot_identity
    try:
        login, email = runner_bot_identity.load_runner_slot(slot)
    except runner_bot_identity.RunnerSlotError as exc:
        raise RulesError(str(exc)) from exc
    if email is None:
        return rules
    for row in rules.get("source", []):
        if row.get("label") == "src:hub" and row.get("default") is not True:
            logins = list(row.get("logins") or [])
            if login not in logins:
                logins.append(login)
            row["logins"] = logins
            break
    return rules


def match_pattern(pattern: str, path: str) -> bool:
    """Match a path glob. `*` is one path segment. A trailing `/**` is this path or anything under it."""
    if not pattern or pattern.startswith("/") or pattern.count("**") > 1:
        raise RulesError(f"unsupported pattern {pattern}")
    if "**" in pattern and not pattern.endswith("/**"):
        raise RulesError(f"unsupported pattern {pattern}")
    body = pattern[:-3] if pattern.endswith("/**") else pattern
    if not body or body.endswith("/") or "**" in body:
        raise RulesError(f"unsupported pattern {pattern}")
    parts = []
    for char in body:
        parts.append("[^/]*" if char == "*" else re.escape(char))
    expr = "".join(parts)
    if pattern.endswith("/**"):
        expr += "(?:|/.*)"
    return re.fullmatch(expr, path) is not None


def colour_of_path(path: str, rules: dict) -> str:
    if any(match_pattern(pattern, path) for pattern in rules["red"]):
        return "red"
    if any(match_pattern(pattern, path) for pattern in rules["green"]):
        return "green"
    return rules["default"]


def paths_from_files(files: list[dict]) -> list[str]:
    paths = []
    seen = set()
    for item in files:
        names = [item.get("filename"), item.get("previous_filename")]
        for name in names:
            if isinstance(name, str) and name and name not in seen:
                seen.add(name)
                paths.append(name)
    return paths


def tier_for_paths(paths: list[str], rules: dict) -> str:
    if not paths:
        return rules["default"]
    return max((colour_of_path(path, rules) for path in paths), key=lambda c: RANK[c])


def tier_label(colour: str) -> str:
    if colour not in RANK:
        raise RulesError(f"unknown colour {colour}")
    return f"tier:{colour}"


def source_for(head: str, author: str, rules: dict) -> str:
    head = head or ""
    author_l = (author or "").lower()
    for row in rules["source"]:
        label = row["label"]
        if label in FORBIDDEN:
            raise RulesError(f"refusing {label}")
        if row.get("default") is True:
            return label
        prefixes = row.get("head_prefixes") or []
        logins = [item.lower() for item in (row.get("logins") or [])]
        head_hit = any(head.startswith(prefix) for prefix in prefixes)
        login_hit = bool(logins) and author_l in logins
        if head_hit or login_hit:
            return label
    raise RulesError("source rules did not match")


def plan_changes(
    existing: list[str], source: str, tier: str
) -> tuple[list[str], list[str]]:
    """Labels to add, then labels to remove, so the pull request keeps one of each."""
    if source in FORBIDDEN or tier in FORBIDDEN:
        raise RulesError("refusing agent:antigravity")
    if not source.startswith("src:") or not tier.startswith("tier:"):
        raise RulesError("source and tier labels are src:* and tier:*")
    have = set(existing)
    remove = []
    for name in existing:
        if name in FORBIDDEN:
            continue
        if name.startswith("src:") and name != source:
            remove.append(name)
        elif name.startswith("tier:") and name != tier:
            remove.append(name)
    add = []
    if source not in have:
        add.append(source)
    if tier not in have:
        add.append(tier)
    if any(name in FORBIDDEN for name in add):
        raise RulesError("refusing agent:antigravity")
    return add, remove


def _next_link(headers: dict, api: str) -> str | None:
    link = headers.get("Link") or headers.get("link") or ""
    for part in link.split(","):
        piece = part.strip()
        if 'rel="next"' not in piece:
            continue
        start = piece.find("<")
        end = piece.find(">")
        if start < 0 or end < 0:
            raise GitHubError("unreadable pagination link")
        url = piece[start + 1 : end]
        if not url.startswith(api + "/"):
            raise GitHubError("refusing to follow a link off the API host")
        return url
    return None


class GitHubClient:
    def __init__(self, repo: str, token: str, api: str = "https://api.github.com"):
        if not REPO_RE.fullmatch(repo or ""):
            raise GitHubError("GITHUB_REPOSITORY must be owner/name")
        if not token:
            raise GitHubError("GITHUB_TOKEN is empty")
        self.repo = repo
        self.token = token
        self.api = api.rstrip("/")

    def _redact(self, text: str) -> str:
        if self.token:
            text = text.replace(self.token, "[token]")
        return text[:300]

    def _request(self, method: str, url: str, body: dict | None = None):
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(url, data=data, method=method)
        req.add_header("Accept", "application/vnd.github+json")
        req.add_header("Authorization", f"Bearer {self.token}")
        req.add_header("X-GitHub-Api-Version", "2022-11-28")
        if body is not None:
            req.add_header("Content-Type", "application/json")
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                raw = resp.read().decode() or "null"
                return resp.status, json.loads(raw), dict(resp.headers)
        except urllib.error.HTTPError as err:
            raw = err.read().decode("utf-8", "replace")
            try:
                payload = json.loads(raw) if raw else None
            except json.JSONDecodeError:
                payload = raw
            return err.code, payload, dict(err.headers)

    def _repo_url(self, suffix: str) -> str:
        return f"{self.api}/repos/{self.repo}/{suffix}"

    def _pages(self, url: str) -> list:
        items = []
        for _ in range(50):
            status, payload, headers = self._request("GET", url)
            if status != 200 or not isinstance(payload, list):
                message = payload if isinstance(payload, str) else json.dumps(payload)
                raise GitHubError(f"list failed ({status}): {self._redact(message)}")
            items.extend(payload)
            url = _next_link(headers, self.api)
            if not url:
                return items
        raise GitHubError("too many result pages")

    def pull_files(self, number: int) -> list[str]:
        url = self._repo_url(f"pulls/{int(number)}/files?per_page=100")
        return paths_from_files(self._pages(url))

    def labels(self, number: int) -> list[str]:
        url = self._repo_url(f"issues/{int(number)}/labels?per_page=100")
        names = []
        for item in self._pages(url):
            name = item.get("name") if isinstance(item, dict) else None
            if isinstance(name, str):
                names.append(name)
        return names

    def remove_label(self, number: int, name: str) -> None:
        if name in FORBIDDEN:
            raise RulesError("refusing agent:antigravity")
        quoted = urllib.parse.quote(name, safe="")
        status, payload, _headers = self._request(
            "DELETE", self._repo_url(f"issues/{int(number)}/labels/{quoted}")
        )
        if status in (200, 204, 404):
            return
        message = payload if isinstance(payload, str) else json.dumps(payload)
        raise GitHubError(f"remove label failed ({status}): {self._redact(message)}")

    def add_labels(self, number: int, names: list[str]) -> None:
        if any(name in FORBIDDEN for name in names):
            raise RulesError("refusing agent:antigravity")
        status, payload, _headers = self._request(
            "POST",
            self._repo_url(f"issues/{int(number)}/labels"),
            {"labels": list(names)},
        )
        if status in (200, 201):
            return
        message = payload if isinstance(payload, str) else json.dumps(payload)
        if status in (404, 422):
            raise GitHubError(
                "a label is missing from the repository. Create it from "
                ".github/labels.yml. GitHub does not apply that file by itself. "
                + self._redact(message)
            )
        raise GitHubError(f"add labels failed ({status}): {self._redact(message)}")


def apply_once(
    client: GitHubClient, rules: dict, number: int, head: str, author: str
) -> dict:
    paths = client.pull_files(number)
    source = source_for(head, author, rules)
    tier = tier_label(tier_for_paths(paths, rules))
    existing = client.labels(number)
    add, remove = plan_changes(existing, source, tier)
    for name in remove:
        client.remove_label(number, name)
    if add:
        client.add_labels(number, add)
    return {
        "source": source,
        "tier": tier,
        "add": add,
        "remove": remove,
        "paths": len(paths),
    }


def apply_from_env() -> dict:
    rules = load_rules(Path(os.environ.get("TIER_RULES", DEFAULT_RULES)))
    client = GitHubClient(
        os.environ.get("GITHUB_REPOSITORY", ""), os.environ.get("GITHUB_TOKEN", "")
    )
    number = int(os.environ["PR_NUMBER"])
    result = apply_once(
        client,
        rules,
        number,
        os.environ.get("HEAD_REF", ""),
        os.environ.get("AUTHOR_LOGIN", ""),
    )
    add = ",".join(result["add"]) or "-"
    remove = ",".join(result["remove"]) or "-"
    print(
        f"source={result['source']} tier={result['tier']} "
        f"paths={result['paths']} add={add} remove={remove}"
    )
    return result


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Label a pull request from tier-rules.yml"
    )
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("apply")
    tier = sub.add_parser("classify-tier")
    tier.add_argument("paths", nargs="*")
    source = sub.add_parser("classify-source")
    source.add_argument("--head", required=True)
    source.add_argument("--author", default="")
    args = parser.parse_args(argv)
    rules = load_rules(DEFAULT_RULES)
    if args.cmd == "apply":
        apply_from_env()
        return 0
    if args.cmd == "classify-tier":
        print(tier_label(tier_for_paths(args.paths, rules)))
        return 0
    print(source_for(args.head, args.author, rules))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (RulesError, ParseError, GitHubError, KeyError, ValueError) as exc:
        print(f"pr-labels: {exc}", file=sys.stderr)
        sys.exit(1)
