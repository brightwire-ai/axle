#!/usr/bin/env python3
"""Classify third-party licenses and check Axle's own license metadata.

Permissive means an allow-list of SPDX identifiers that need no Casey
decision (MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, and the other
ids in PERMISSIVE). Anything else is reported. An OR expression that still
offers one of those permissive identifiers is `dual-permissive`: the
copyleft side is not chosen, and Casey confirms the permissive election.

The npm scan reads license fields already stored in package-lock.json. It
does not install packages and does not contact a registry.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from pathlib import Path

PERMISSIVE = frozenset(
    {
        "0BSD",
        "Apache-2.0",
        "Artistic-2.0",
        "BlueOak-1.0.0",
        "BSD-2-Clause",
        "BSD-3-Clause",
        "CC0-1.0",
        "ISC",
        "MIT",
        "MIT-0",
        "NCSA",
        "PSF-2.0",
        "PostgreSQL",
        "Python-2.0",
        "Unlicense",
        "Unicode-3.0",
        "WTFPL",
        "Zlib",
        "curl",
    }
)
COPYLEFT_PREFIXES = ("AGPL", "BUSL", "GPL", "LGPL", "RSAL", "SSPL")
RANK = {"permissive": 0, "dual-permissive": 1, "unknown": 2, "nonpermissive": 3}

# Lockfile omitted the license field. Verified from the upstream LICENSE on
# 2026-12-07. duck's npm field says "BSD"; the repository LICENSE is the
# two-clause BSD text.
VERIFIED_NPM = {
    "busboy": "MIT",
    "duck": "BSD-2-Clause",
    "eval": "MIT",
    "format": "MIT",
    "khroma": "MIT",
    "require-like": "MIT",
    "streamsearch": "MIT",
}

IMAGE_LABEL = "org.opencontainers.image.licenses"
# Dockerfiles whose primary payload is not the repository's Apache-2.0 code.
DOCKERFILE_LABELS = {
    "services/render-gotenberg/Dockerfile": "MIT",
    "services/gateway-image/Dockerfile": "Apache-2.0 AND MIT",
    "services/memory-archive/Dockerfile": "Apache-2.0 AND MIT",
    "services/runner/Dockerfile": "Apache-2.0 AND MIT",
    "services/runner-python/Dockerfile": "Apache-2.0 AND MIT",
}
DEFAULT_IMAGE_LABEL = "Apache-2.0"


def strip_parens(expr: str) -> str:
    expr = expr.strip()
    while expr.startswith("(") and expr.endswith(")"):
        depth = 0
        wraps = True
        for index, char in enumerate(expr):
            if char == "(":
                depth += 1
            elif char == ")":
                depth -= 1
                if depth == 0 and index != len(expr) - 1:
                    wraps = False
                    break
        if not wraps or depth != 0:
            break
        expr = expr[1:-1].strip()
    return expr


def split_top(expr: str, op: str) -> list[str]:
    """Split on ` op ` at parenthesis depth zero."""
    needle = f" {op} "
    parts: list[str] = []
    depth = 0
    buf: list[str] = []
    index = 0
    while index < len(expr):
        char = expr[index]
        if char == "(":
            depth += 1
        elif char == ")":
            depth -= 1
        if depth == 0 and expr.startswith(needle, index):
            parts.append("".join(buf).strip())
            buf = []
            index += len(needle)
            continue
        buf.append(char)
        index += 1
    parts.append("".join(buf).strip())
    return [part for part in parts if part]


def _worst(kinds: list[str]) -> str:
    return max(kinds, key=lambda kind: RANK[kind])


def classify(expr: str | None) -> str:
    """Return permissive, dual-permissive, nonpermissive, or unknown."""
    text = (expr or "").strip()
    if not text:
        return "unknown"
    upper = text.upper()
    if upper in {"UNLICENSED", "UNKNOWN", "NONE", "NOASSERTION"} or upper.startswith(
        "SEE LICENSE"
    ):
        return "unknown"
    text = strip_parens(text)
    and_parts = split_top(text, "AND")
    if len(and_parts) > 1:
        return _worst([classify(part) for part in and_parts])
    or_parts = split_top(text, "OR")
    if len(or_parts) > 1:
        kinds = [classify(part) for part in or_parts]
        if any(kind == "permissive" for kind in kinds):
            if all(kind == "permissive" for kind in kinds):
                return "permissive"
            return "dual-permissive"
        return _worst(kinds)
    if " WITH " in text:
        return classify(text.split(" WITH ", 1)[0])
    token = text.strip()
    if token in PERMISSIVE:
        return "permissive"
    if token.startswith(COPYLEFT_PREFIXES):
        return "nonpermissive"
    return "unknown"


@dataclass(frozen=True)
class NpmPackage:
    name: str
    version: str
    license: str
    kind: str
    lockfiles: tuple[str, ...]
    dev: bool

    @property
    def action(self) -> str:
        return npm_action(self)


def npm_action(package: NpmPackage) -> str:
    """Recorded action for one npm package that is not plainly permissive.

    Decisions are Casey's, 2026-12-07. MuPDF removal landed in #1769.
    """
    if package.name in VERIFIED_NPM and package.kind == "unknown":
        verified = VERIFIED_NPM[package.name]
        return (
            f"Verified {verified} from the upstream LICENSE file on 2026-12-07. "
            "The lockfile has no usable SPDX id. No further action."
        )
    if "AGPL" in package.license or package.name == "mupdf":
        return (
            "Decided 2026-12-07: MuPDF does not ship in Pulse. "
            "Removal landed in #1769 (#1673). A return of this package is a regression."
        )
    if "LGPL" in package.license or (
        package.kind == "nonpermissive" and "GPL" in package.license
    ):
        return (
            "Decided 2026-12-07: accepted. Dynamic linking alongside "
            "Apache-2.0; keep the upstream notices."
        )
    if package.name == "jszip":
        return "Decided 2026-12-07: elect the permissive side, MIT."
    if package.name == "dompurify":
        return "Decided 2026-12-07: elect the permissive side, Apache-2.0."
    if package.kind == "dual-permissive":
        return (
            "Decided 2026-12-07: elect the permissive side of the SPDX OR expression."
        )
    if "MPL" in package.license or "EPL" in package.license:
        where = " Dev dependency only." if package.dev else ""
        return (
            "Decided 2026-12-07: accepted alongside Apache-2.0; keep notices." + where
        )
    if "OFL" in package.license or "CC-BY" in package.license:
        return "Decided 2026-12-07: accepted alongside Apache-2.0; keep notices."
    return (
        "License is missing or not in the permissive set. "
        "Record a decision before shipping."
    )


def _ignored(path: Path) -> bool:
    return bool({".tools", "node_modules"} & set(path.parts))


def scan_npm(root: Path) -> list[NpmPackage]:
    """Non-permissive, unknown, and dual-licensed packages in package-lock.json files."""
    grouped: dict[tuple[str, str, str, str], dict[str, object]] = {}
    for lock in sorted(root.rglob("package-lock.json")):
        if _ignored(lock):
            continue
        data = json.loads(lock.read_text(encoding="utf-8"))
        rel = str(lock.relative_to(root))
        for path, meta in data.get("packages", {}).items():
            if not path:
                continue
            name = path.split("node_modules/")[-1]
            raw = meta.get("license")
            if isinstance(raw, dict):
                raw = raw.get("type") or ""
            license_id = raw if isinstance(raw, str) else ""
            kind = classify(license_id)
            if kind == "permissive":
                continue
            key = (name, str(meta.get("version") or ""), license_id, kind)
            slot = grouped.setdefault(key, {"lockfiles": [], "dev": True})
            slot["lockfiles"].append(rel)
            if not meta.get("dev"):
                slot["dev"] = False
    packages: list[NpmPackage] = []
    for (name, version, license_id, kind), slot in sorted(grouped.items()):
        lockfiles = tuple(sorted(set(slot["lockfiles"])))
        packages.append(
            NpmPackage(
                name=name,
                version=version,
                license=license_id,
                kind=kind,
                lockfiles=lockfiles,
                dev=bool(slot["dev"]),
            )
        )
    return packages


def render_npm_table(packages: list[NpmPackage]) -> str:
    """Markdown table. Cells do not contain pipe characters."""
    lines = [
        "| Package | Version | License in lockfile | Kind | Where | Proposed action |",
        "|---|---|---|---|---|---|",
    ]
    for package in packages:
        where = ", ".join(package.lockfiles)
        scope = "dev" if package.dev else "prod"
        license_cell = package.license or "(missing)"
        lines.append(
            f"| `{package.name}` | {package.version} | {license_cell} | "
            f"{package.kind} | {scope}; {where} | {package.action} |"
        )
    return "\n".join(lines)


_VERSION_RE = re.compile(r'^(\s*)"version"\s*:')
_NAME_RE = re.compile(r'^(\s*)"name"\s*:')
_LICENSE_RE = re.compile(r'"license"\s*:')


def ensure_package_json_license(text: str) -> str:
    """Set `"license": "Apache-2.0"` without reordering other keys."""
    if _LICENSE_RE.search(text):
        data = json.loads(text)
        if data.get("license") != "Apache-2.0":
            raise ValueError(f"license is {data.get('license')!r}, not Apache-2.0")
        return text
    lines = text.splitlines(keepends=True)
    anchor = None
    for index, line in enumerate(lines):
        if _VERSION_RE.match(line):
            anchor = index
            break
    if anchor is None:
        for index, line in enumerate(lines):
            if _NAME_RE.match(line):
                anchor = index
                break
    if anchor is None:
        for index, line in enumerate(lines):
            if re.match(r'\s*"[A-Za-z0-9_-]+"\s*:', line):
                anchor = index
                break
    if anchor is None:
        raise ValueError("package.json has no version or name")
    following = ""
    for later in lines[anchor + 1 :]:
        if later.strip():
            following = later.strip()
            break
    license_is_last = following.startswith("}")
    indent = re.match(r"(\s*)", lines[anchor]).group(1)
    body = lines[anchor][:-1] if lines[anchor].endswith("\n") else lines[anchor]
    newline = "\n" if lines[anchor].endswith("\n") else ""
    if not body.rstrip().endswith(","):
        lines[anchor] = body.rstrip() + "," + newline
    comma = "" if license_is_last else ","
    lines.insert(
        anchor + 1, f'{indent}"license": "Apache-2.0"{comma}{newline or chr(10)}'
    )
    updated = "".join(lines)
    data = json.loads(updated)
    if data.get("license") != "Apache-2.0":
        raise ValueError("license field was not applied")
    return updated


_PROJECT_VERSION_RE = re.compile(r'^version\s*=\s*".*"\s*$')


def ensure_pyproject_license(text: str) -> str:
    """Set PEP 621 `license = "Apache-2.0"` on the [project] table."""
    if re.search(r'(?m)^license\s*=\s*"Apache-2.0"\s*$', text):
        return text
    if re.search(r"(?m)^license\s*=", text):
        raise ValueError("pyproject.toml already has a different license")
    lines = text.splitlines(keepends=True)
    in_project = False
    insert_at = None
    for index, line in enumerate(lines):
        stripped = line.strip()
        if stripped.startswith("[") and stripped.endswith("]"):
            in_project = stripped == "[project]"
            continue
        if in_project and _PROJECT_VERSION_RE.match(stripped):
            insert_at = index + 1
            break
    if insert_at is None:
        raise ValueError("pyproject.toml has no [project] version")
    lines.insert(insert_at, 'license = "Apache-2.0"\n')
    return "".join(lines)


_FROM_RE = re.compile(r"^\s*FROM\s+")
_LABEL_RE = re.compile(r"^(\s*)LABEL\s+")


def ensure_image_label(text: str, value: str) -> str:
    """Add org.opencontainers.image.licenses to the final stage."""
    if IMAGE_LABEL in text:
        if (
            f'{IMAGE_LABEL}="{value}"' not in text
            and f"{IMAGE_LABEL}={value}" not in text
        ):
            raise ValueError(
                "Dockerfile already labels licenses with a different value"
            )
        return text
    lines = text.splitlines(keepends=True)
    from_lines = [index for index, line in enumerate(lines) if _FROM_RE.match(line)]
    if not from_lines:
        raise ValueError("Dockerfile has no FROM")
    last_from = from_lines[-1]
    label_at = None
    for index in range(last_from + 1, len(lines)):
        if _LABEL_RE.match(lines[index]):
            label_at = index
            break
    quoted = f'{IMAGE_LABEL}="{value}"'
    if label_at is None:
        newline = "\n"
        lines.insert(last_from + 1, f"LABEL {quoted}{newline}")
        return "".join(lines)
    end = label_at
    while end < len(lines) and lines[end].rstrip().endswith("\\"):
        end += 1
    body = lines[end][:-1] if lines[end].endswith("\n") else lines[end]
    if end > label_at:
        indent = re.match(r"(\s*)", body).group(1) or "      "
    else:
        indent = "      "
    lines[end] = body.rstrip() + " \\\n"
    lines.insert(end + 1, f"{indent}{quoted}\n")
    return "".join(lines)


def image_label_value(rel: str) -> str:
    return DOCKERFILE_LABELS.get(rel, DEFAULT_IMAGE_LABEL)
