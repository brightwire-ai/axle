#!/usr/bin/env python3
"""Reject tenant packs and tenant or customer identifiers under packs/.

The folder layout is the generic set copied by #2201: spoke-base, hub,
hub-customer, departments (the seven generic departments plus _template),
schemas, tools, and keys (public keys and a README only). A missing packs/
directory is clean, so this check can land before that copy.

Identifiers come from the layering PATTERN in .github/workflows/ci.yml.
packs/tools/lint-skill.sh is the denylist that pattern lives in, same
exclusion as the layering grep, so the list itself is not a finding.
Private keys are still rejected in that file.

That pattern holds placeholders only; real customer names are never checked
in. When the SCRUB_DENYLIST environment variable (the CI secret of the same
name; format in tools/oss/scan.sh) is set, every packs/ path and line, the
lint-skill.sh list included, is also checked against it. A hit is reported by
path and line only, never the matched text. Unset or empty (pull request CI
never receives it; .github/workflows/real-names.yml runs the guard with it),
the placeholder check runs alone and a note says
the real-name check did not run. A set value with no expression or an invalid
one fails the guard.
"""

from __future__ import annotations

import argparse
import os
import re
import sys
from collections.abc import Mapping
from pathlib import Path

import lint_report

ALLOWED_TOP = frozenset(
    {
        "README.md",
        "spoke-base",
        "hub",
        "hub-customer",
        "departments",
        "schemas",
        "tools",
        "keys",
    }
)
ALLOWED_DEPARTMENTS = frozenset(
    {
        "_template",
        "delivery",
        "finance",
        "it",
        "leadership",
        "legal",
        "marketing",
        "sales",
    }
)
# The copy keeps this file as the identifier list the pack lint rejects.
DENYLIST = Path("packs/tools/lint-skill.sh")
PRODUCT_SLUG = "brightwire"
PRIVATE_KEY_RE = re.compile(r"-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----")
PRIVATE_KEY_NAMES = frozenset({"id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"})
PRIVATE_KEY_SUFFIXES = (".pem", ".p12", ".pfx", ".key")
PRIVATE_ENV = "SCRUB_DENYLIST"
PRIVATE_SKIPPED_NOTE = (
    f"note: {PRIVATE_ENV} is not set (pull request CI never receives it; "
    ".github/workflows/real-names.yml runs this check): the real-name check "
    "did not run; only the placeholder pattern was checked"
)


def private_patterns(
    env: Mapping[str, str] | None = None,
) -> tuple[re.Pattern[str], ...] | None:
    """Return the SCRUB_DENYLIST expressions, or None when it is unset or empty.

    Same format as tools/oss/scan.sh: newline-separated extended regular
    expressions; blank lines and # comments are ignored; carriage returns are
    stripped. A set value with no expression or an invalid one raises
    ValueError naming the line number only, never the text.
    """
    raw = (os.environ if env is None else env).get(PRIVATE_ENV, "")
    if not raw.strip():
        return None
    compiled: list[re.Pattern[str]] = []
    for number, line in enumerate(raw.replace("\r", "").split("\n"), 1):
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        try:
            compiled.append(re.compile(line))
        except re.error:
            raise ValueError(
                f"{PRIVATE_ENV} line {number} is not a valid expression"
            ) from None
    if not compiled:
        raise ValueError(f"{PRIVATE_ENV} has no expression")
    return tuple(compiled)


def slugs_from_pattern(pattern: str) -> tuple[str, ...]:
    """Return the client-(...) slugs from a layering pattern."""
    match = re.search(r"client-\(([^)]*)\)", pattern)
    if match is None:
        return ()
    return tuple(part for part in match.group(1).split("|") if part)


def _content_slugs(slugs: tuple[str, ...], product_slug: str) -> tuple[str, ...]:
    return tuple(slug for slug in slugs if slug != product_slug)


def _tenant_component(part: str, slugs: tuple[str, ...]) -> bool:
    if part == "tenants" or part.startswith("tenant-"):
        return True
    wrapped = f"-{part}-"
    for slug in _content_slugs(slugs, PRODUCT_SLUG):
        if part == slug or f"-{slug}-" in wrapped:
            return True
    return False


def _key_name_forbidden(name: str) -> bool:
    if name in PRIVATE_KEY_NAMES:
        return True
    return any(name.endswith(suffix) for suffix in PRIVATE_KEY_SUFFIXES)


def _finding(path: str, line: int, rule: str, detail: str) -> str:
    return f"{path}:{line}: {detail} ({rule})"


def _read_text(path: Path) -> str:
    return path.read_bytes().decode("utf-8", errors="replace")


def scan(
    root: Path, pattern: str, private: tuple[re.Pattern[str], ...] = ()
) -> list[str]:
    """Return finding lines for packs/ under root. Missing packs/ is clean.

    private holds the SCRUB_DENYLIST expressions (empty when unset); a hit on
    them is reported by path and line only.
    """
    packs = root / "packs"
    if not packs.exists():
        return []
    if not packs.is_dir():
        return [_finding("packs", 1, "pack-layout", "packs is not a directory")]

    slugs = slugs_from_pattern(pattern)
    content_slugs = _content_slugs(slugs, PRODUCT_SLUG)
    slug_res = tuple(re.compile(rf"\b{re.escape(slug)}\b") for slug in content_slugs)
    try:
        identifier_re = re.compile(pattern)
    except re.error as exc:
        return [_finding("packs", 1, "pack-layout", f"identifier pattern: {exc}")]

    findings: list[str] = []
    for path in sorted(packs.rglob("*")):
        rel = path.relative_to(root)
        parts = rel.parts[1:]  # drop the leading "packs"
        if not parts:
            continue
        rel_text = rel.as_posix()
        if any(expr.search(rel_text) for expr in private):
            findings.append(
                _finding(
                    rel_text,
                    1,
                    "private-identifier",
                    f"path matches an entry in {PRIVATE_ENV}",
                )
            )
            continue
        if any(_tenant_component(part, slugs) for part in parts):
            findings.append(
                _finding(rel_text, 1, "tenant-path", "tenant or customer pack path")
            )
            continue
        if parts[0] not in ALLOWED_TOP:
            findings.append(
                _finding(
                    rel_text, 1, "pack-layout", "path is outside the generic packs"
                )
            )
            continue
        if parts[0] == "departments" and len(parts) > 1:
            if parts[1] not in ALLOWED_DEPARTMENTS:
                findings.append(
                    _finding(
                        rel_text,
                        1,
                        "pack-layout",
                        "department is outside the generic set",
                    )
                )
                continue
        if not path.is_file():
            continue
        if parts[0] == "keys":
            allowed_key = path.name == "README.md" or path.name.endswith(".pub")
            if not allowed_key:
                findings.append(
                    _finding(
                        rel_text,
                        1,
                        "pack-key",
                        "keys/ holds public keys and a README only",
                    )
                )
                continue
        if _key_name_forbidden(path.name):
            findings.append(
                _finding(rel_text, 1, "private-key", "private key file name")
            )
            continue
        text = _read_text(path)
        if path.name.endswith(".pub") and "BEGIN PUBLIC KEY" not in text:
            findings.append(
                _finding(rel_text, 1, "pack-key", "public key file is not a public key")
            )
        denylist = rel == DENYLIST
        for line_no, line in enumerate(text.splitlines(), 1):
            if PRIVATE_KEY_RE.search(line):
                findings.append(
                    _finding(rel_text, line_no, "private-key", "private key block")
                )
                continue
            if any(expr.search(line) for expr in private):
                findings.append(
                    _finding(
                        rel_text,
                        line_no,
                        "private-identifier",
                        f"line matches an entry in {PRIVATE_ENV}",
                    )
                )
                continue
            if denylist:
                continue
            if identifier_re.search(line):
                findings.append(
                    _finding(
                        rel_text,
                        line_no,
                        "tenant-identifier",
                        "tenant or customer identifier",
                    )
                )
                continue
            if any(slug_re.search(line) for slug_re in slug_res):
                findings.append(
                    _finding(
                        rel_text,
                        line_no,
                        "tenant-identifier",
                        "tenant or customer identifier",
                    )
                )
    return findings


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--root",
        type=Path,
        default=Path(__file__).resolve().parents[1],
        help="repository root (default: this repo)",
    )
    args = parser.parse_args(argv)
    root = args.root.resolve()
    workflow = root / ".github" / "workflows" / "ci.yml"
    try:
        pattern = lint_report.layering_pattern(workflow.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        print(f"packs:1: cannot read the layering pattern ({exc}) (pack-layout)")
        return 1
    try:
        private = private_patterns()
    except ValueError as exc:
        print(f"packs:1: {exc} (private-identifier)")
        return 1
    if private is None:
        print(PRIVATE_SKIPPED_NOTE)
    findings = scan(root, pattern, private or ())
    if findings:
        print("\n".join(findings))
        return 1
    if private is None:
        print("pack public guard ok (placeholder pattern only)")
    else:
        print(f"pack public guard ok (placeholder pattern and {PRIVATE_ENV})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
