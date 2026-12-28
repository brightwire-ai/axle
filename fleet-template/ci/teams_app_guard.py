#!/usr/bin/env python3
"""teams-app guard: every change to spokes/<slug>/teams-app.yaml raises its version.

The Control API builds each spoke's Microsoft Teams app package on demand from this file (axle
docs/plan/pulse-teams-package-plan.md). Teams admin center refuses, or silently downgrades on, an upload whose
version is not higher than the installed one, and on 2026-09-30 a hand-built 1.0.2 went over a live 1.0.3.
This check compares the PR base and head:

- a changed file must carry a strictly higher MAJOR.MINOR.PATCH version than the base;
- a new file must start at 2.0.0 or higher (above every hand-built package so far);
- required keys and Teams length limits (name.short 30, name.full 100, description.short 80, full 4000);
- appId, when set, is a GUID; accentColor is #RRGGBB;
- the spoke has gateway.channels.msteams.enabled: true in its values.yaml.

Deleting the file is allowed (the spoke stops offering a package). Only PyYAML is required.
Run: teams_app_guard.py --base <ref> --head <ref>
"""

from __future__ import annotations

import argparse
import re
import subprocess
import sys

import yaml

PATH_RE = re.compile(r"^spokes/([a-z][a-z0-9-]*[a-z0-9])/teams-app\.yaml$")
SEMVER_RE = re.compile(r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$")
GUID_RE = re.compile(r"^[0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$")
COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
FIRST_VERSION = (2, 0, 0)
LIMITS = {
    ("name", "short"): 30,
    ("name", "full"): 100,
    ("description", "short"): 80,
    ("description", "full"): 4000,
}


def git(*args: str) -> str:
    return subprocess.run(
        ["git", *args], check=True, capture_output=True, text=True
    ).stdout


def show(ref: str, path: str) -> str | None:
    r = subprocess.run(["git", "show", f"{ref}:{path}"], capture_output=True, text=True)
    return r.stdout if r.returncode == 0 else None


def version_of(doc: dict) -> tuple[int, int, int] | None:
    m = (
        SEMVER_RE.match(str(doc.get("version", "")).strip())
        if isinstance(doc, dict)
        else None
    )
    return tuple(int(x) for x in m.groups()) if m else None


def check_file(
    slug: str, head_text: str, base_text: str | None, values_text: str | None
) -> list[str]:
    errs: list[str] = []
    where = f"spokes/{slug}/teams-app.yaml"
    try:
        doc = yaml.safe_load(head_text) or {}
    except yaml.YAMLError as e:
        return [f"{where}: not valid YAML ({e})"]
    if not isinstance(doc, dict):
        return [f"{where}: must be a mapping"]
    v = version_of(doc)
    if v is None:
        errs.append(f"{where}: version must be MAJOR.MINOR.PATCH")
    for (group, key), limit in LIMITS.items():
        val = (
            (doc.get(group) or {}).get(key)
            if isinstance(doc.get(group), dict)
            else None
        )
        if val is None and (group, key) == ("name", "full"):
            continue  # falls back to name.short
        if not isinstance(val, str) or not val.strip():
            errs.append(f"{where}: {group}.{key} is required")
        elif len(val.strip()) > limit:
            errs.append(f"{where}: {group}.{key} is longer than {limit} characters")
    if "appId" in doc and not GUID_RE.match(str(doc["appId"])):
        errs.append(
            f"{where}: appId must be a GUID (the Teams app id in the admin center)"
        )
    if "accentColor" in doc and not COLOR_RE.match(str(doc["accentColor"])):
        errs.append(f"{where}: accentColor must be #RRGGBB")
    if doc.get("icons", "default") != "default":
        errs.append(f'{where}: icons: only "default" is supported')

    if base_text is None:
        if v is not None and v < FIRST_VERSION:
            errs.append(
                f"{where}: a new file starts at 2.0.0 or higher (got {'.'.join(map(str, v))})"
            )
    else:
        try:
            base_v = version_of(yaml.safe_load(base_text) or {})
        except yaml.YAMLError:
            base_v = None
        if v is not None and base_v is not None and v <= base_v:
            errs.append(
                f"{where}: version {'.'.join(map(str, v))} must be higher than {'.'.join(map(str, base_v))} on the base "
                "(every change needs a new version, or Teams keeps or downgrades the old package)"
            )

    enabled = False
    if values_text:
        try:
            values = yaml.safe_load(values_text) or {}
        except yaml.YAMLError as e:
            errs.append(
                f"spokes/{slug}/values.yaml: not valid YAML ({e}); cannot check gateway.channels.msteams.enabled"
            )
            return errs
        if not isinstance(values, dict):
            errs.append(
                f"spokes/{slug}/values.yaml: must be a mapping; cannot check gateway.channels.msteams.enabled"
            )
            return errs
        enabled = bool(
            (
                ((values.get("gateway") or {}).get("channels") or {}).get("msteams")
                or {}
            ).get("enabled")
        )
    if not enabled:
        errs.append(
            f"spokes/{slug}/values.yaml: gateway.channels.msteams.enabled must be true for a spoke with teams-app.yaml"
        )
    return errs


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", required=True)
    ap.add_argument("--head", required=True)
    a = ap.parse_args(argv)
    changed = git("diff", "--name-only", "--diff-filter=AMR", a.base, a.head).split()
    errs: list[str] = []
    for path in changed:
        m = PATH_RE.match(path)
        if not m:
            continue
        slug = m.group(1)
        errs += check_file(
            slug,
            show(a.head, path) or "",
            show(a.base, path),
            show(a.head, f"spokes/{slug}/values.yaml"),
        )
    for e in errs:
        print(f"::error::{e}")
    print("teams-app ok" if not errs else f"teams-app: {len(errs)} problem(s)")
    return 1 if errs else 0


if __name__ == "__main__":
    sys.exit(main())
