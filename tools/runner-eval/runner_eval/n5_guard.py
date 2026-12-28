"""N5 shared-material and 20-row validator for eval tasks, starters, and rubrics.

Enforces PRD N5:
- Shared starters, eval tasks, fixtures, and judge rubrics hold no tenant slug,
  non-placeholder hostname, tenant dataset name, or secret shape.
- Any data file (.csv, .tsv, .jsonl, .ndjson, or array/row-shaped .json) under
  shared starter, eval, or rubric directories has at most 20 data rows.
"""

from __future__ import annotations

import csv
import io
import json
import os
import re
from collections.abc import Iterable
from pathlib import Path

from .score import SECRET_RE

DEFAULT_MAX_DATA_ROWS = 20

ALLOWLISTED_EXACT_HOSTS = frozenset(
    {
        "example.com",
        "example.org",
        "example.net",
        "example.test",
        "localhost",
        "127.0.0.1",
        "0.0.0.0",
        "json-schema.org",
        "schema.org",
        "w3.org",
        "axle.dev",
    }
)

ALLOWLISTED_HOST_SUFFIXES = (
    ".example.com",
    ".example.org",
    ".example.net",
    ".example.test",
    ".localhost",
)

# DNS TLDs inspected for bare domain references (excluding code/script extensions
# like .py, .js, .ts, .sh, .md, .json, .yaml, .test to avoid false positives).
BARE_DOMAIN_TLDS = frozenset(
    {
        "com",
        "org",
        "net",
        "io",
        "dev",
        "ai",
        "co",
        "app",
        "cloud",
        "tech",
        "edu",
        "gov",
        "us",
        "uk",
        "ca",
        "eu",
        "biz",
        "info",
        "xyz",
        "internal",
        "local",
        "corp",
        "lan",
        "invalid",
        "example",
    }
)

EMAIL_DOMAIN_TLDS = BARE_DOMAIN_TLDS | frozenset({"test"})

ROW_CONTAINER_KEYS = ("rows", "records", "data", "sample_rows", "samples")

URL_HOST_RE = re.compile(
    r"\b(?:https?|wss?|ftp)://([A-Za-z0-9.-]+)(?::\d+)?",
    re.IGNORECASE,
)
EMAIL_HOST_RE = re.compile(
    r"(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@"
    r"([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+)",
    re.IGNORECASE,
)
BARE_HOST_RE = re.compile(
    r"(?<![A-Za-z0-9_./@-])"
    r"([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+)"
    r"(?![A-Za-z0-9_-])",
    re.IGNORECASE,
)

SKIP_DIR_NAMES = frozenset({"__pycache__", ".git", ".pytest_cache", "node_modules"})
SKIP_SUFFIXES = frozenset({".pyc", ".pyo", ".png", ".jpg", ".jpeg", ".gif", ".ico"})


def default_shared_dirs() -> list[str]:
    """Return default shared eval and rubric directories under tools/runner-eval."""
    root = Path(__file__).resolve().parent.parent
    candidates = [root / "tasks", root / "rubrics"]
    return [str(p) for p in candidates if p.is_dir()]


def _load_repo_layering_pattern() -> re.Pattern[str] | None:
    """Read the repo layering PATTERN dynamically from .github/workflows/ci.yml."""
    axle_root = Path(__file__).resolve().parents[3]
    ci_yml = axle_root / ".github" / "workflows" / "ci.yml"
    if not ci_yml.is_file():
        return None
    try:
        content = ci_yml.read_text(encoding="utf-8")
    except OSError:
        return None
    prefix = "PATTERN='"
    for line in content.splitlines():
        stripped = line.strip()
        if (
            stripped.startswith(prefix)
            and stripped.endswith("'")
            and len(stripped) > len(prefix) + 1
        ):
            raw_pattern = stripped[len(prefix) : -1]
            return re.compile(raw_pattern, re.IGNORECASE)
    return None


def _is_allowlisted_host(host: str, extra_allowlist: frozenset[str]) -> bool:
    clean = host.strip().lower().rstrip(".")
    if clean in ALLOWLISTED_EXACT_HOSTS or clean in extra_allowlist:
        return True
    return any(clean.endswith(suffix) for suffix in ALLOWLISTED_HOST_SUFFIXES)


def _extract_hostnames(line: str) -> list[str]:
    found: list[str] = []
    seen: set[str] = set()

    def _add(raw_host: str) -> None:
        host = raw_host.strip().lower().rstrip(".")
        if host and host not in seen:
            seen.add(host)
            found.append(host)

    for m in URL_HOST_RE.finditer(line):
        _add(m.group(1))

    for m in EMAIL_HOST_RE.finditer(line):
        host = m.group(1).lower().rstrip(".")
        tld = host.rsplit(".", 1)[-1]
        if tld in EMAIL_DOMAIN_TLDS:
            _add(host)

    for m in BARE_HOST_RE.finditer(line):
        host = m.group(1).lower().rstrip(".")
        parts = host.split(".")
        if len(parts) < 2:
            continue
        if all(part.isdigit() for part in parts):
            continue
        if parts[-1] in BARE_DOMAIN_TLDS:
            _add(host)

    return found


def _count_delimited_rows(text: str, delimiter: str) -> int:
    reader = csv.reader(io.StringIO(text), delimiter=delimiter)
    non_empty = [row for row in reader if any(cell.strip() for cell in row)]
    # Exclude the header row when counting CSV/TSV data rows.
    return max(0, len(non_empty) - 1)


def _check_data_file_rows(
    path: Path, text: str, max_rows: int
) -> tuple[bool, list[dict]]:
    """Inspect data files and return (was_data_file, violations)."""
    suffix = path.suffix.lower()
    rel = str(path)

    if suffix in (".csv", ".tsv"):
        delimiter = "\t" if suffix == ".tsv" else ","
        count = _count_delimited_rows(text, delimiter)
        if count > max_rows:
            return True, [
                {
                    "rule": "row_limit_exceeded",
                    "path": rel,
                    "line": None,
                    "detail": f"{suffix[1:].upper()} file has {count} data rows (max {max_rows})",
                }
            ]
        return True, []

    if suffix in (".jsonl", ".ndjson"):
        count = 0
        violations: list[dict] = []
        for lineno, raw_line in enumerate(text.splitlines(), start=1):
            stripped = raw_line.strip()
            if not stripped:
                continue
            try:
                json.loads(stripped)
            except json.JSONDecodeError as exc:
                violations.append(
                    {
                        "rule": "malformed_data_file",
                        "path": rel,
                        "line": lineno,
                        "detail": f"invalid JSONL record: {exc.msg}",
                    }
                )
                return True, violations
            count += 1
        if count > max_rows:
            violations.append(
                {
                    "rule": "row_limit_exceeded",
                    "path": rel,
                    "line": None,
                    "detail": f"JSONL file has {count} rows (max {max_rows})",
                }
            )
        return True, violations

    if suffix == ".json":
        try:
            data = json.loads(text)
        except json.JSONDecodeError as exc:
            return True, [
                {
                    "rule": "malformed_data_file",
                    "path": rel,
                    "line": exc.lineno,
                    "detail": f"invalid JSON file: {exc.msg}",
                }
            ]
        if isinstance(data, list):
            if len(data) > max_rows:
                return True, [
                    {
                        "rule": "row_limit_exceeded",
                        "path": rel,
                        "line": None,
                        "detail": f"JSON array has {len(data)} rows (max {max_rows})",
                    }
                ]
            return True, []
        if isinstance(data, dict):
            checked = False
            violations = []

            def _walk(node: object, prefix: str) -> None:
                nonlocal checked
                if isinstance(node, dict):
                    for key, val in node.items():
                        full_key = f"{prefix}.{key}" if prefix else key
                        if key in ROW_CONTAINER_KEYS and isinstance(val, list):
                            checked = True
                            if len(val) > max_rows:
                                violations.append(
                                    {
                                        "rule": "row_limit_exceeded",
                                        "path": rel,
                                        "line": None,
                                        "detail": f"JSON key '{full_key}' has {len(val)} rows (max {max_rows})",
                                    }
                                )
                        elif isinstance(val, (dict, list)):
                            _walk(val, full_key)
                elif isinstance(node, list):
                    for idx, item in enumerate(node):
                        if isinstance(item, (dict, list)):
                            _walk(item, f"{prefix}[{idx}]")

            _walk(data, "")
            return checked, violations

    return False, []


def _compile_token_patterns(
    values: Iterable[str] | None, mode: str
) -> list[tuple[str, re.Pattern[str]]]:
    compiled: list[tuple[str, re.Pattern[str]]] = []
    if not values:
        return compiled
    for raw in values:
        val = str(raw).strip()
        if not val:
            continue
        escaped = re.escape(val)
        if mode == "slug":
            pat = re.compile(
                rf"(?<![A-Za-z0-9]){escaped}(?![A-Za-z0-9])", re.IGNORECASE
            )
        elif mode == "dataset":
            pat = re.compile(
                rf"(?<![A-Za-z0-9_]){escaped}(?![A-Za-z0-9_])", re.IGNORECASE
            )
        else:
            pat = re.compile(
                rf"(?<![A-Za-z0-9.-]){escaped}(?![A-Za-z0-9.-])", re.IGNORECASE
            )
        compiled.append((val, pat))
    return compiled


def _iter_files(directories: list[str]) -> list[Path]:
    files: list[Path] = []
    seen: set[Path] = set()
    for raw_dir in directories:
        target = Path(raw_dir).resolve()
        if target.is_file():
            if target not in seen:
                seen.add(target)
                files.append(target)
            continue
        if not target.is_dir():
            raise FileNotFoundError(f"shared material path does not exist: {raw_dir}")
        for root, dirs, filenames in os.walk(target):
            dirs[:] = sorted(d for d in dirs if d not in SKIP_DIR_NAMES)
            for fname in sorted(filenames):
                p = Path(root) / fname
                if p.suffix.lower() in SKIP_SUFFIXES:
                    continue
                if p not in seen:
                    seen.add(p)
                    files.append(p)
    return files


def validate_shared_material(
    directories: list[str] | None = None,
    *,
    extra_dirs: list[str] | None = None,
    forbidden_slugs: Iterable[str] | None = None,
    forbidden_datasets: Iterable[str] | None = None,
    forbidden_hostnames: Iterable[str] | None = None,
    max_rows: int = DEFAULT_MAX_DATA_ROWS,
    check_layering: bool = True,
    allowlisted_hosts: Iterable[str] | None = None,
) -> dict:
    """Validate shared eval/starter/rubric files against N5 tenancy and 20-row rules."""
    if isinstance(max_rows, bool) or not isinstance(max_rows, int) or max_rows < 1:
        raise ValueError("max_rows must be an integer >= 1")

    scan_dirs = list(directories) if directories is not None else default_shared_dirs()
    if extra_dirs:
        scan_dirs.extend(extra_dirs)

    slug_patterns = _compile_token_patterns(forbidden_slugs, "slug")
    dataset_patterns = _compile_token_patterns(forbidden_datasets, "dataset")
    host_patterns = _compile_token_patterns(forbidden_hostnames, "host")
    forbidden_host_set = frozenset(
        str(h).strip().lower().rstrip(".")
        for h in (forbidden_hostnames or [])
        if str(h).strip()
    )
    extra_allow = frozenset(
        str(h).strip().lower().rstrip(".")
        for h in (allowlisted_hosts or [])
        if str(h).strip()
    )
    layering_re = _load_repo_layering_pattern() if check_layering else None

    files = _iter_files(scan_dirs)
    violations: list[dict] = []
    data_files_checked = 0

    for path in files:
        rel_path = str(path)
        for slug, pat in slug_patterns:
            if pat.search(rel_path):
                violations.append(
                    {
                        "rule": "forbidden_tenant_slug",
                        "path": rel_path,
                        "line": None,
                        "detail": f"path contains forbidden tenant slug '{slug}'",
                    }
                )
        for ds, pat in dataset_patterns:
            if pat.search(path.name):
                violations.append(
                    {
                        "rule": "forbidden_dataset_name",
                        "path": rel_path,
                        "line": None,
                        "detail": f"filename contains forbidden dataset name '{ds}'",
                    }
                )

        try:
            text = path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            continue

        was_data, row_violations = _check_data_file_rows(path, text, max_rows)
        if was_data:
            data_files_checked += 1
        violations.extend(row_violations)

        for lineno, line in enumerate(text.splitlines(), start=1):
            if SECRET_RE.search(line):
                violations.append(
                    {
                        "rule": "secret_shape",
                        "path": rel_path,
                        "line": lineno,
                        "detail": "line matches a secret or token shape",
                    }
                )

            if layering_re is not None and layering_re.search(line):
                violations.append(
                    {
                        "rule": "layering_tenant_identifier",
                        "path": rel_path,
                        "line": lineno,
                        "detail": "line matches repository layering tenant denylist",
                    }
                )

            for slug, pat in slug_patterns:
                if pat.search(line):
                    violations.append(
                        {
                            "rule": "forbidden_tenant_slug",
                            "path": rel_path,
                            "line": lineno,
                            "detail": f"line contains forbidden tenant slug '{slug}'",
                        }
                    )

            for ds, pat in dataset_patterns:
                if pat.search(line):
                    violations.append(
                        {
                            "rule": "forbidden_dataset_name",
                            "path": rel_path,
                            "line": lineno,
                            "detail": f"line contains forbidden dataset name '{ds}'",
                        }
                    )

            for fhost, pat in host_patterns:
                if pat.search(line):
                    violations.append(
                        {
                            "rule": "forbidden_hostname",
                            "path": rel_path,
                            "line": lineno,
                            "detail": f"line contains forbidden hostname '{fhost}'",
                        }
                    )

            for host in _extract_hostnames(line):
                if host in forbidden_host_set:
                    continue  # Already flagged as forbidden_hostname above.
                if not _is_allowlisted_host(host, extra_allow):
                    violations.append(
                        {
                            "rule": "non_placeholder_hostname",
                            "path": rel_path,
                            "line": lineno,
                            "detail": f"non-placeholder hostname '{host}' is not allowlisted",
                        }
                    )

    return {
        "ok": len(violations) == 0,
        "max_rows": max_rows,
        "directories": [str(Path(d).resolve()) for d in scan_dirs],
        "files_scanned": len(files),
        "data_files_checked": data_files_checked,
        "violations": violations,
    }


def format_violations(report: dict) -> list[str]:
    """Render N5 violations as concise human-readable lines."""
    lines: list[str] = []
    for item in report.get("violations") or []:
        loc = f"{item['path']}:{item['line']}" if item.get("line") else item["path"]
        lines.append(f"n5 [{item['rule']}] {loc}: {item['detail']}")
    return lines
