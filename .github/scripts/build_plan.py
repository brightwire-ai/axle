#!/usr/bin/env python3
"""Plan step of .github/workflows/build-images.yml (ADR-008 (3) amendment 2026-09-25).

Finds every services/**/build.yaml, validates it against schemas/build-manifest.v1.json and prints the
build matrix as JSON: the services whose context, manifest directory or extraPaths changed. A change to
the pipeline itself (workflow, these scripts, the schema) selects every service, so a pipeline change is
proven on all of them before it merges.

  build_plan.py --event push --before <sha> --after <sha>
  build_plan.py --event pull_request --base <sha> --head <sha>
  build_plan.py --event workflow_dispatch --service <key|all>
  build_plan.py --validate-only

Writes `matrix=<json>` and `count=<n>` to $GITHUB_OUTPUT when set. Exit 1 on an invalid manifest.
"""

import argparse
import json
import os
import re
import subprocess
import sys
from pathlib import Path, PurePosixPath

import jsonschema
import yaml

ROOT = Path(__file__).resolve().parents[2]
SCHEMA = ROOT / "schemas" / "build-manifest.v1.json"
PIPELINE = (
    ".github/workflows/build-images.yml",
    ".github/scripts/",
    "schemas/build-manifest.v1.json",
)
KEY_RE = re.compile(r"^[a-z0-9][a-z0-9-]*(/[a-z0-9][a-z0-9-]*){0,2}$")
ZERO = "0" * 40
# The Akaunting module image is BUSL-1.1 and is not built by this pipeline.
# A pilot deployment builds it on a private registry.
BLOCKED_PUBLIC_IMAGES = frozenset({"akaunting"})


def blocked_public_image(key, doc):
    """Return the blocked token, or "" when this manifest may be published."""
    image = str(doc.get("image") or "")
    if image in BLOCKED_PUBLIC_IMAGES or image.endswith("/akaunting"):
        return image
    if key in BLOCKED_PUBLIC_IMAGES:
        return key
    for field in ("context", "dockerfile"):
        value = str(doc.get(field) or "")
        if value == "modules/akaunting" or value.startswith("modules/akaunting/"):
            return value
    return ""


def manifests():
    out = {}
    for p in sorted((ROOT / "services").glob("**/build.yaml")):
        rel = p.relative_to(ROOT).as_posix()
        if "/node_modules/" in rel:
            continue
        key = PurePosixPath(rel).parent.relative_to("services").as_posix()
        out[key] = p
    return out


def load(key, path, validator):
    if not KEY_RE.match(key):
        raise SystemExit(f"invalid service key {key!r} ({path})")
    with open(path) as f:
        doc = yaml.safe_load(f)
    errors = sorted(validator.iter_errors(doc), key=lambda e: list(e.path))
    if errors:
        for e in errors:
            print(
                f"::error file={path.relative_to(ROOT)}::{'/'.join(map(str, e.path)) or '<root>'}: {e.message}",
                file=sys.stderr,
            )
        raise SystemExit(1)
    for field in ("context", "dockerfile"):
        v = doc.get(field)
        if v and not (ROOT / v).exists():
            raise SystemExit(
                f"::error file={path.relative_to(ROOT)}::{field} {v} does not exist"
            )
    blocked = blocked_public_image(key, doc)
    if blocked:
        try:
            shown = path.relative_to(ROOT).as_posix()
        except ValueError:
            shown = path.name
        raise SystemExit(
            f"::error file={shown}::refusing to build {blocked}: "
            "the Akaunting image is not published to public ghcr.io"
        )
    return doc


def changed(a, b):
    if not a or a == ZERO:
        return None  # unknown: build everything
    res = subprocess.run(
        ["git", "-C", str(ROOT), "diff", "--name-only", a, b],
        capture_output=True,
        text=True,
    )
    if res.returncode != 0:
        print(
            f"git diff {a} {b} failed; building everything: {res.stderr.strip()}",
            file=sys.stderr,
        )
        return None
    return [line for line in res.stdout.splitlines() if line]


def selected(key, doc, files):
    if files is None:
        return True
    dirs = {f"services/{key}/", doc["context"].rstrip("/") + "/"}
    if doc.get("dockerfile"):
        dirs.add(str(PurePosixPath(doc["dockerfile"]).parent) + "/")
    for f in files:
        if any(f.startswith(d) for d in dirs):
            return True
        if any(PurePosixPath(f).full_match(g) for g in doc.get("extraPaths", [])):
            return True
    return False


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--event", default="")
    ap.add_argument("--before")
    ap.add_argument("--after")
    ap.add_argument("--base")
    ap.add_argument("--head")
    ap.add_argument("--service", default="")
    ap.add_argument("--validate-only", action="store_true")
    a = ap.parse_args(argv)

    validator = jsonschema.Draft202012Validator(json.loads(SCHEMA.read_text()))
    docs = {k: load(k, p, validator) for k, p in manifests().items()}
    if a.validate_only:
        print(f"{len(docs)} manifests valid")
        return

    if a.event == "workflow_dispatch":
        if a.service == "all":
            keys = sorted(docs)
        elif a.service in docs:
            keys = [a.service]
        else:
            raise SystemExit(
                f"unknown service {a.service!r}; known: {', '.join(sorted(docs))}"
            )
    else:
        files = (
            changed(a.before, a.after) if a.event == "push" else changed(a.base, a.head)
        )
        if files is not None and any(
            f == p or f.startswith(p) for f in files for p in PIPELINE
        ):
            files = None
        keys = sorted(k for k, d in docs.items() if selected(k, d, files))

    matrix = json.dumps({"service": keys})
    print(matrix)
    if os.environ.get("GITHUB_OUTPUT"):
        with open(os.environ["GITHUB_OUTPUT"], "a") as f:
            f.write(f"matrix={matrix}\ncount={len(keys)}\n")


if __name__ == "__main__":
    main()
