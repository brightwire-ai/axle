#!/usr/bin/env python3
"""Choose charts for .github/workflows/publish-charts.yml.

  chart_publish_plan.py --event workflow_dispatch --charts "all|<names>"
  chart_publish_plan.py --event push --before <sha> --after <sha>

Prints a space-separated list of chart names on stdout. Reasons for publishing
every chart go to stderr. Exit 1 when a dispatch input is empty or a name is
not a chart token. A push that changed no chart prints nothing and exits 0.

Chart directories are the ones ci/push-dev.sh packages:
  charts/<name>/Chart.yaml            -> <name>
  modules/<name>/chart/Chart.yaml     -> module-<name>

A push diffs the two commits (git diff before after, the before..after range).
It publishes only charts whose directory changed, and every chart when the
workflow file or shared chart tooling changed, when before is all zeros, or
when that diff cannot be computed.
"""

import argparse
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
NAME_RE_DESC = "chart names are charts/<name> or module-<name>"
# Keep these in the workflow `paths:` filter. A tooling-only push must still run.
SHARED_FILES = (
    ".github/workflows/publish-charts.yml",
    "ci/push-dev.sh",
    "ci/chart_publish_plan.py",
)


def _discover_charts(root):
    names = []
    charts = root / "charts"
    if charts.is_dir():
        for d in sorted(charts.iterdir(), key=lambda p: p.name):
            if (d / "Chart.yaml").is_file():
                names.append(d.name)
    return names


def _discover_modules(root):
    names = []
    modules = root / "modules"
    if modules.is_dir():
        for d in sorted(modules.glob("*/chart"), key=lambda p: p.parent.name):
            if (d / "Chart.yaml").is_file():
                names.append("module-" + d.parent.name)
    return names


def discover(root):
    return _discover_charts(root) + _discover_modules(root)


def chart_for_path(path):
    parts = path.split("/")
    if len(parts) >= 2 and parts[0] == "charts" and parts[1] not in ("", ".", ".."):
        return parts[1]
    if (
        len(parts) >= 3
        and parts[0] == "modules"
        and parts[2] == "chart"
        and parts[1] not in ("", ".", "..")
    ):
        return "module-" + parts[1]
    return None


def changed_files(root, before, after):
    res = subprocess.run(
        ["git", "-C", str(root), "diff", "--name-only", "--no-renames", before, after],
        capture_output=True,
        text=True,
    )
    if res.returncode != 0:
        print(
            f"publishing all charts: git diff {before}..{after} failed: {res.stderr.strip()}",
            file=sys.stderr,
        )
        return None
    return [line for line in res.stdout.splitlines() if line]


def select_from_files(root, files):
    known = discover(root)
    if files is None:
        return known
    shared = [f for f in files if f in SHARED_FILES]
    if shared:
        print(
            "publishing all charts: shared chart tooling changed: " + ", ".join(shared),
            file=sys.stderr,
        )
        return known
    wanted = set()
    for path in files:
        name = chart_for_path(path)
        if name:
            wanted.add(name)
    return [name for name in known if name in wanted]


def all_zeros(sha):
    return bool(sha) and set(sha) <= {"0"}


def select_push(root, before, after):
    if not before or all_zeros(before):
        print("publishing all charts: before is all zeros or empty", file=sys.stderr)
        return discover(root)
    return select_from_files(root, changed_files(root, before, after))


def _normalize_dispatch_token(token, chart_names, known_names):
    if token.startswith("charts/"):
        name = token.removeprefix("charts/")
        if not _valid_name(name) or name not in chart_names:
            return None
        return name
    if not _valid_name(token) or token not in known_names:
        return None
    return token


def select_dispatch(root, charts_input):
    chart_names = _discover_charts(root)
    all_names = chart_names + _discover_modules(root)
    if charts_input.strip() == "all":
        names = all_names
        if not names:
            print("::error::no charts selected", file=sys.stderr)
            raise SystemExit(1)
        for name in names:
            if not _valid_name(name):
                print(f"::error::bad chart name: {name}", file=sys.stderr)
                raise SystemExit(1)
        return names

    # Same split as bash `read -a`: any IFS whitespace, empty tokens dropped.
    tokens = charts_input.split()
    if not tokens:
        print("::error::no charts selected", file=sys.stderr)
        raise SystemExit(1)
    chart_set = set(chart_names)
    known_set = set(all_names)
    names = []
    seen = set()
    for token in tokens:
        name = _normalize_dispatch_token(token, chart_set, known_set)
        if name is None:
            print(f"::error::bad chart name: {token}", file=sys.stderr)
            raise SystemExit(1)
        if name not in seen:
            seen.add(name)
            names.append(name)
    return names


def _valid_name(name):
    if not name or name[0] not in "abcdefghijklmnopqrstuvwxyz0123456789":
        return False
    return all(c in "abcdefghijklmnopqrstuvwxyz0123456789-" for c in name)


def main():
    ap = argparse.ArgumentParser(description=NAME_RE_DESC)
    ap.add_argument("--event", required=True, choices=("push", "workflow_dispatch"))
    ap.add_argument("--charts", default="")
    ap.add_argument("--before", default="")
    ap.add_argument("--after", default="")
    ap.add_argument("--root", default="")
    args = ap.parse_args()
    root = Path(args.root) if args.root else ROOT
    if args.event == "workflow_dispatch":
        names = select_dispatch(root, args.charts)
    else:
        names = select_push(root, args.before, args.after)
    print(" ".join(names))


if __name__ == "__main__":
    main()
