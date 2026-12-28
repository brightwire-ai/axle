#!/usr/bin/env python3
"""hub-admin kit lint (PRD hub-admin-kit F1, F4).

  hub_admin_kit_lint.py [--root <axle checkout>]

Prints one `file:line: problem` per finding and exits 1 when there is any; otherwise prints what it checked and
exits 0. Needs PyYAML and jsonschema.

Checks:

1. Routines. Every docs/routines/hub-admin/*.md starts with YAML front matter that validates against
   docs/routines/schema/hub-admin-routine.v1.json, and its `name` is the file name without `.md`.
2. Installation wording. The hub-admin skills and routines carry no installation value (a tenant name, a person's
   handle, a workstation path, a worker name, a hub channel name). Those come from the hub's policy file. Lines
   under a heading that contains "Example" are exempt. Files that predate the kit have a count in
   ci/hub_admin_kit_wording_baseline.json that may only go down; every other file must have none.
"""

from __future__ import annotations

import argparse
import glob
import json
import os
import re
import sys

try:
    import jsonschema
    import yaml
except ImportError:  # pragma: no cover - CI installs them
    sys.exit(
        "hub_admin_kit_lint.py needs PyYAML and jsonschema: pip install pyyaml jsonschema"
    )

ROUTINES_GLOB = "docs/routines/hub-admin/*.md"
ROUTINE_SCHEMA = "docs/routines/schema/hub-admin-routine.v1.json"
WORDING_GLOBS = ("docs/skills/hub-admin/**/*.md", "docs/routines/hub-admin/*.md")
WORDING_BASELINE = "ci/hub_admin_kit_wording_baseline.json"
INSTALLATION_WORDS = re.compile(
    r"brightwire|carlos|/Users/|mac-studio|hub-ops", re.IGNORECASE
)
HEADING = re.compile(r"^(#{1,6})\s+(.*)$")


def front_matter(text: str):
    """Return (mapping, error). The front matter is the block between the first two `---` lines."""
    if not text.startswith("---\n"):
        return None, "no front matter (the file must start with ---)"
    end = text.find("\n---\n", 4)
    if end < 0:
        return None, "front matter is not closed with ---"
    try:
        data = yaml.safe_load(text[4:end])
    except yaml.YAMLError as exc:
        return None, f"front matter is not YAML: {exc}"
    if not isinstance(data, dict):
        return None, "front matter is not a mapping"
    return data, None


def check_routines(root: str) -> tuple[list[str], int]:
    with open(os.path.join(root, ROUTINE_SCHEMA), encoding="utf-8") as fh:
        schema = json.load(fh)
    validator = jsonschema.Draft202012Validator(schema)
    findings: list[str] = []
    paths = sorted(glob.glob(os.path.join(root, ROUTINES_GLOB)))
    for path in paths:
        rel = os.path.relpath(path, root)
        with open(path, encoding="utf-8") as fh:
            data, err = front_matter(fh.read())
        if err:
            findings.append(f"{rel}:1: {err}")
            continue
        for e in sorted(
            validator.iter_errors(data), key=lambda e: list(e.absolute_path)
        ):
            where = ".".join(str(p) for p in e.absolute_path) or "(top)"
            findings.append(f"{rel}:1: {where}: {e.message}")
        stem = os.path.splitext(os.path.basename(path))[0]
        if data.get("name") != stem:
            findings.append(
                f"{rel}:1: name {data.get('name')!r} must be the file name {stem!r}"
            )
    return findings, len(paths)


def wording_hits(text: str) -> list[tuple[int, str]]:
    """Lines (1-based) with an installation word, outside sections whose heading contains "Example"."""
    hits: list[tuple[int, str]] = []
    example_level = 0  # heading level of the open Example section, 0 when none
    in_fence = False
    for n, line in enumerate(text.splitlines(), 1):
        if line.lstrip().startswith("```"):
            in_fence = not in_fence
        heading = None if in_fence else HEADING.match(line)
        if heading:
            level = len(heading.group(1))
            if example_level and level <= example_level:
                example_level = 0
            if not example_level and "example" in heading.group(2).lower():
                example_level = level
        if example_level:
            continue
        m = INSTALLATION_WORDS.search(line)
        if m:
            hits.append((n, m.group(0)))
    return hits


def check_wording(root: str) -> tuple[list[str], list[str], int]:
    baseline_path = os.path.join(root, WORDING_BASELINE)
    baseline: dict[str, int] = {}
    if os.path.exists(baseline_path):
        with open(baseline_path, encoding="utf-8") as fh:
            baseline = json.load(fh)["files"]
    findings: list[str] = []
    notes: list[str] = []
    paths = sorted(
        {
            p
            for g in WORDING_GLOBS
            for p in glob.glob(os.path.join(root, g), recursive=True)
        }
    )
    for path in paths:
        rel = os.path.relpath(path, root)
        with open(path, encoding="utf-8") as fh:
            hits = wording_hits(fh.read())
        allowed = baseline.get(rel, 0)
        if len(hits) > allowed:
            where = (
                ""
                if allowed == 0
                else f" (baseline {allowed}; the count may only go down)"
            )
            for n, word in hits:
                findings.append(
                    f"{rel}:{n}: installation value {word!r}: use a policy.<key> or a <placeholder>{where}"
                )
        elif len(hits) < allowed:
            notes.append(
                f"{rel}: {len(hits)} installation words, baseline {allowed}: lower it in {WORDING_BASELINE}"
            )
    for rel in sorted(baseline):
        if not os.path.exists(os.path.join(root, rel)):
            notes.append(f"{rel}: in {WORDING_BASELINE} but gone: remove the entry")
    return findings, notes, len(paths)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    ap.add_argument(
        "--root", default=os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    )
    args = ap.parse_args(argv)
    routine_findings, routines = check_routines(args.root)
    wording_findings, notes, files = check_wording(args.root)
    for note in notes:
        print(f"note: {note}")
    findings = routine_findings + wording_findings
    for f in findings:
        print(f)
    if findings:
        print(f"hub-admin kit lint: {len(findings)} finding(s)")
        return 1
    print(
        f"hub-admin kit lint ok: {routines} routines valid, {files} skill and routine files without new installation values"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
