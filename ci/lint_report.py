#!/usr/bin/env python3
"""Summarize one ci/lint.sh run.

Reads <out>/status.tsv plus each tool's captured stdout. Prints a markdown
summary and exits 1 when any check that ran is not clean.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from collections import Counter
from pathlib import Path

FINDING_LINE = re.compile(r"^(.*?):(\d+):")
YAMLLINT_RULE = re.compile(r"\(([A-Za-z0-9_-]+)\)\s*$")
SAMPLE_LIMIT = 20
GROUP_LIMIT = 8


class Findings:
    def __init__(self) -> None:
        self.rows: list[tuple[str, str, str, str]] = []

    def add(self, rule: str, path: str, sample: str, severity: str = "error") -> None:
        self.rows.append((rule, path, clip(sample), normalize_severity(severity)))

    @property
    def count(self) -> int:
        return len(self.rows)

    def rules(self) -> list[tuple[str, int]]:
        return Counter(
            rule for rule, _path, _sample, _sev in self.rows if rule
        ).most_common(GROUP_LIMIT)

    def dirs(self) -> list[tuple[str, int]]:
        return Counter(
            bucket(path) for _rule, path, _sample, _sev in self.rows if path
        ).most_common(GROUP_LIMIT)

    def severities(self) -> list[tuple[str, int]]:
        return Counter(sev for _rule, _path, _sample, sev in self.rows).most_common()

    def samples(self) -> list[str]:
        return [sample for _rule, _path, sample, _sev in self.rows[:SAMPLE_LIMIT]]


class Check:
    def __init__(
        self, name: str, status: str, count: int, found: Findings | None, note: str
    ) -> None:
        self.name = name
        self.status = status
        self.count = count
        self.found = found or Findings()
        self.note = note


def normalize_severity(severity: str) -> str:
    value = (severity or "error").lower()
    if value in {"information", "hint", "style"}:
        return "info"
    if value in {"error", "warning", "info", "notice"}:
        return value
    return "error"


def clip(text: str, limit: int = 220) -> str:
    text = " ".join(text.split())
    if len(text) <= limit:
        return text
    return text[: limit - 3] + "..."


def bucket(path: str) -> str:
    parts = path.replace("\\", "/").split("/")
    if len(parts) >= 2:
        return f"{parts[0]}/{parts[1]}"
    return parts[0] if parts else path


def layering_pattern(ci_yml: str) -> str:
    """Return the layering denylist from the CI workflow without copying it elsewhere."""
    for line in ci_yml.splitlines():
        stripped = line.strip()
        prefix = "PATTERN='"
        if (
            stripped.startswith(prefix)
            and stripped.endswith("'")
            and len(stripped) > len(prefix) + 1
        ):
            return stripped[len(prefix) : -1]
    raise ValueError("layering PATTERN line not found in .github/workflows/ci.yml")


def load_json(text: str):
    stripped = text.strip()
    if not stripped:
        return None
    try:
        return json.loads(stripped)
    except json.JSONDecodeError:
        return None


def load_json_or_lines(text: str):
    data = load_json(text)
    if data is not None:
        return data
    rows = []
    saw_line = False
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        saw_line = True
        try:
            rows.append(json.loads(line))
        except json.JSONDecodeError:
            return None
    if rows:
        return rows
    return [] if not saw_line else None


def diagnostics_of(data):
    if isinstance(data, list):
        return data
    if isinstance(data, dict):
        for key in ("diagnostics", "issues", "violations"):
            value = data.get(key)
            if isinstance(value, list):
                return value
    return None


def message_text(message) -> str:
    if message is None:
        return ""
    if isinstance(message, str):
        return message
    if isinstance(message, dict):
        return str(message.get("content") or message.get("message") or "")
    if isinstance(message, list):
        return "".join(message_text(part) for part in message)
    return str(message)


def path_of(item: dict) -> str:
    for key in ("filename", "filepath", "file", "path"):
        value = item.get(key)
        if isinstance(value, str) and value:
            return value
        if isinstance(value, dict):
            nested = value.get("file") or value.get("path")
            if nested:
                return str(nested)
    location = item.get("location")
    if isinstance(location, dict):
        return path_of(location)
    rng = item.get("range")
    if isinstance(rng, dict):
        filename = rng.get("filename")
        if filename:
            return str(filename)
    return ""


def line_of(item: dict) -> int:
    for key in ("line", "row"):
        value = item.get(key)
        if isinstance(value, int):
            return value
    for key in ("location", "start_location", "start"):
        value = item.get(key)
        if isinstance(value, dict):
            found = line_of(value)
            if found:
                return found
    rng = item.get("range")
    if isinstance(rng, dict):
        start = rng.get("start") or {}
        if isinstance(start, dict) and isinstance(start.get("line"), int):
            return start["line"]
    return 0


def rule_name(value) -> str:
    if isinstance(value, dict):
        return str(value.get("name") or value.get("code") or "")
    if value is None:
        return ""
    return str(value)


def parse_object_diagnostics(data, default_rule: str) -> Findings | None:
    diagnostics = diagnostics_of(data)
    if diagnostics is None:
        return None
    found = Findings()
    for item in diagnostics:
        if not isinstance(item, dict):
            continue
        rule = rule_name(
            item.get("code")
            or item.get("rule")
            or item.get("category")
            or item.get("kind")
        )
        if not rule:
            rule = default_rule
        path = path_of(item)
        message = message_text(item.get("message") or item.get("description"))
        severity = str(item.get("severity") or item.get("level") or "error")
        found.add(rule, path, f"{path}:{line_of(item)}: {rule} {message}", severity)
    return found


def parse_shellcheck(data) -> Findings | None:
    if not isinstance(data, list):
        return None
    found = Findings()
    for item in data:
        if not isinstance(item, dict):
            continue
        code = item.get("code")
        rule = f"SC{code}" if code is not None else "shellcheck"
        path = path_of(item)
        message = message_text(item.get("message"))
        found.add(
            rule,
            path,
            f"{path}:{line_of(item)}: {rule} {message}",
            str(item.get("level") or "warning"),
        )
    return found


def parse_tflint(data) -> Findings | None:
    if not isinstance(data, dict) or not isinstance(data.get("issues"), list):
        return None
    found = Findings()
    for item in data["issues"]:
        if not isinstance(item, dict):
            continue
        rule = rule_name(item.get("rule")) or "tflint"
        path = path_of(item)
        message = message_text(item.get("message"))
        found.add(
            rule,
            path,
            f"{path}:{line_of(item)}: {rule} {message}",
            str(item.get("severity") or item.get("level") or "warning"),
        )
    for err in data.get("errors") or []:
        if isinstance(err, str):
            message = err
        elif isinstance(err, dict):
            message = message_text(err.get("message") or err.get("summary") or err)
        else:
            message = str(err)
        found.add("error", "", f"tflint error: {message}")
    return found


def parse_text(text: str) -> Findings:
    found = Findings()
    for line in text.splitlines():
        match = FINDING_LINE.match(line)
        if not match:
            continue
        path = match.group(1)
        rule_match = YAMLLINT_RULE.search(line)
        rule = rule_match.group(1) if rule_match else "finding"
        found.add(rule, path, line)
    return found


def parse_ruff_format(text: str) -> Findings:
    found = Findings()
    for line in text.splitlines():
        if line.startswith("Would reformat:"):
            path = line.split(":", 1)[1].strip()
            found.add("format", path, line)
        elif ": unformatted:" in line:
            path = line.split(":", 1)[0].strip()
            found.add("format", path, line)
    return found


def parse_output(name: str, text: str) -> Findings | None:
    if name == "ruff-format":
        return parse_ruff_format(text)
    if name in {"layering", "doc-lint", "hub-admin", "yamllint"}:
        return parse_text(text)
    if name == "shellcheck":
        data = load_json(text)
        return None if data is None else parse_shellcheck(data)
    if name == "actionlint":
        data = load_json_or_lines(text)
        return None if data is None else parse_object_diagnostics(data, "actionlint")
    if name == "tflint":
        data = load_json(text)
        return None if data is None else parse_tflint(data)
    if name in {"ruff-check", "biome"}:
        data = load_json(text)
        return None if data is None else parse_object_diagnostics(data, name)
    return parse_text(text)


def stderr_note(err: str) -> str:
    lines = [clip(line) for line in err.splitlines() if line.strip()]
    if not lines:
        return ""
    shown = lines[:8]
    extra = len(lines) - len(shown)
    note = "stderr: " + " | ".join(shown)
    if extra > 0:
        note += f" | ({extra} more lines)"
    return note


def judge(name: str, rc: int, text: str, err: str) -> Check:
    found = parse_output(name, text)
    note = stderr_note(err)
    if found is None:
        return Check(
            name, "error", 0, None, note or f"exit {rc}; output was not parsed"
        )
    if rc == 0:
        return Check(name, "ok", 0, Findings(), "")
    if found.count > 0:
        return Check(name, "findings", found.count, found, note)
    return Check(
        name, "error", 0, None, note or f"exit {rc} and no findings were parsed"
    )


def git_files(root: Path, patterns: list[str]) -> list[str]:
    try:
        out = subprocess.check_output(
            ["git", "-C", str(root), "ls-files", "--", *patterns],
            text=True,
            stderr=subprocess.DEVNULL,
        )
    except (subprocess.CalledProcessError, FileNotFoundError, OSError):
        return []
    return [line for line in out.splitlines() if line]


def scanned_notes(root: Path, out: Path) -> list[str]:
    notes = []
    shell = out / "shell.scanned"
    if shell.is_file():
        notes.append(f"shell scripts {shell.read_text().strip()}")
    python = git_files(root, ["*.py", "*.pyi"])
    if python:
        notes.append(f"python files {len(python)}")
    js_patterns = ["*.js", "*.jsx", "*.mjs", "*.cjs", "*.ts", "*.tsx", "*.mts", "*.cts"]
    js = [
        path
        for path in git_files(root, js_patterns)
        if "/dist/" not in f"/{path}"
        and "/.next/" not in f"/{path}"
        and "/build/" not in f"/{path}"
    ]
    if js:
        notes.append(f"js/ts files outside dist {len(js)}")
    workflows = git_files(root, [".github/workflows/*.yml", ".github/workflows/*.yaml"])
    if workflows:
        notes.append(f"action workflows {len(workflows)}")
    return notes


def render(checks: list[Check], scanned: list[str]) -> tuple[int, str]:
    lines = [
        "## Lint summary",
        "",
        "`make lint` exits non-zero when any row is not ok. The CI lint job fails on that exit.",
        "",
        "| Tool | Findings | Result |",
        "|---|---:|---|",
    ]
    for check in checks:
        lines.append(f"| {check.name} | {check.count} | {check.status} |")
    lines.append("")
    counts = " ".join(f"{check.name}={check.count}" for check in checks)
    lines.append(f"LINT_COUNTS {counts}")
    lines.append("")
    if scanned:
        lines.append("Scanned: " + ", ".join(scanned) + ".")
        lines.append("")
    for check in checks:
        if check.status == "ok":
            continue
        lines.append(f"### {check.name}")
        lines.append("")
        if check.note:
            lines.append(check.note)
            lines.append("")
        rules = check.found.rules()
        dirs = check.found.dirs()
        severities = check.found.severities()
        if severities:
            lines.append(
                "Severity: "
                + ", ".join(f"{name} {count}" for name, count in severities)
                + "."
            )
        if rules:
            lines.append(
                "Top rules: "
                + ", ".join(f"{name} ({count})" for name, count in rules)
                + "."
            )
        if dirs:
            lines.append(
                "Top directories: "
                + ", ".join(f"{name} ({count})" for name, count in dirs)
                + "."
            )
        samples = check.found.samples()
        if samples:
            hidden = check.count - len(samples)
            lines.append("")
            lines.append("```")
            lines.extend(samples)
            lines.append("```")
            if hidden > 0:
                lines.append("")
                lines.append(
                    f"{hidden} more findings are in the tool log and not listed here."
                )
        lines.append("")
    failed = any(check.status != "ok" for check in checks)
    return (1 if failed else 0), "\n".join(lines).rstrip() + "\n"


def relativize(found: Findings, root: Path) -> Findings:
    prefix = str(root.resolve()) + "/"
    updated = Findings()
    for rule, path, sample, severity in found.rows:
        relative = path
        if path.startswith(prefix):
            relative = path[len(prefix) :]
        if path and sample.startswith(path):
            sample = relative + sample[len(path) :]
        updated.rows.append((rule, relative, sample, severity))
    return updated


def load_checks(out: Path, root: Path) -> list[Check]:
    status = out / "status.tsv"
    if not status.is_file():
        return [Check("lint", "error", 0, None, "status.tsv is missing")]
    checks = []
    for line in status.read_text().splitlines():
        if not line.strip():
            continue
        name, _sep, rc_text = line.partition("\t")
        try:
            rc = int(rc_text)
        except ValueError:
            checks.append(
                Check(name or "lint", "error", 0, None, f"bad status line: {line}")
            )
            continue
        text = (
            (out / f"{name}.out").read_text(errors="replace")
            if (out / f"{name}.out").is_file()
            else ""
        )
        err = (
            (out / f"{name}.err").read_text(errors="replace")
            if (out / f"{name}.err").is_file()
            else ""
        )
        check = judge(name, rc, text, err)
        check.found = relativize(check.found, root)
        checks.append(check)
    if not checks:
        return [Check("lint", "error", 0, None, "no checks ran")]
    return checks


def build(out: Path, root: Path) -> tuple[int, str]:
    return render(load_checks(out, root), scanned_notes(root, out))


def main(argv: list[str]) -> int:
    if len(argv) not in (2, 3):
        print("usage: lint_report.py OUT_DIR [ROOT]", file=sys.stderr)
        return 2
    out = Path(argv[1])
    root = Path(argv[2]) if len(argv) == 3 else Path.cwd()
    rc, text = build(out, root)
    sys.stdout.write(text)
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a", encoding="utf-8") as handle:
            handle.write(text)
            if not text.endswith("\n"):
                handle.write("\n")
    return rc


if __name__ == "__main__":
    sys.exit(main(sys.argv))
