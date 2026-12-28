#!/usr/bin/env python3
"""no-silent-deletions: refuse a PR that drops entries from shared fleet files unnoticed.

Shared files (hub/values.yaml, versions.yaml, bootstrap/values/llm-proxy.yaml, spokes/*/modules.yaml,
roster.yaml) are edited by several agents. Twice on 2026-09-21 a PR rewrote one of them from a stale copy
and silently dropped other agents' entries, in one case two module Applications. This check diffs the
watched collections between the PR base and head and fails when a collection loses a child unless the PR
title or body carries the literal token [remove:<key>] for that child, where <key> is either the child's
dotted path (mcp.servers.planka.tenants.canary) or the bare child name (canary). A rename shows up as a
removal plus an addition and needs the token too.

Only PyYAML is required. Run: no_silent_deletions.py --base <ref> --head <ref> --pr-text-file <file>
"""

from __future__ import annotations

import argparse
import fnmatch
import re
import subprocess
import sys
from dataclasses import dataclass, field

import yaml

# (file glob, dotted path of the watched collection). "*" expands to every child at that level.
# A collection is a mapping (children are its keys) or a list (children are the entry's name-like field,
# see ID_FIELDS, or the scalar itself).
WATCHED: list[tuple[str, str]] = [
    ("spokes/*/modules.yaml", "modules"),
    ("hub/values.yaml", "keycloak.realmBootstrap.tenantRealms"),
    ("hub/values.yaml", "controlApi.tenants"),
    ("hub/values.yaml", "governedGateway.tenants"),
    ("hub/values.yaml", "mcp.servers"),
    ("hub/values.yaml", "mcp.servers.*.tenants"),
    ("versions.yaml", "modules"),
    ("versions.yaml", "axle.charts"),
    ("bootstrap/values/llm-proxy.yaml", "proxy_config.model_list"),
    ("llm/models.yaml", "proxy_config.model_list"),
    ("roster.yaml", "order"),
    ("roster.yaml", "tenants"),
    # Class-b aggregate of spokes/<slug>/hub-registration.yaml. Dropping a slug needs [remove:<slug>].
    ("hub/spoke-registrations.yaml", "hubRegistration.documents"),
]
ID_FIELDS = ("name", "slug", "model_name", "id", "clientId")
TOKEN_RE = re.compile(r"\[remove:([^\]\s]+)\]")


@dataclass
class Removal:
    file: str
    parent: str  # dotted path of the collection, e.g. mcp.servers.planka.tenants
    child: str  # removed child, e.g. canary
    added: list[str] = field(default_factory=list)  # siblings new in head (rename hint)

    @property
    def key(self) -> str:
        return f"{self.parent}.{self.child}"

    def describe(self) -> str:
        hint = (
            f" (new sibling(s) {', '.join(self.added)}: a rename needs the token too)"
            if self.added
            else ""
        )
        return (
            f"{self.file}: {self.parent} lost {self.child!r}{hint}; "
            f"add [remove:{self.key}] to the PR title or body to confirm"
        )


def children(node) -> set[str]:
    """Identity of each child of a collection node."""
    if isinstance(node, dict):
        return {str(k) for k in node}
    if isinstance(node, list):
        out: set[str] = set()
        for entry in node:
            if isinstance(entry, dict):
                for f in ID_FIELDS:
                    if f in entry:
                        out.add(str(entry[f]))
                        break
            elif entry is not None and not isinstance(entry, list):
                out.add(str(entry))
        return out
    return set()


def _child(node, name: str):
    if isinstance(node, dict):
        return node.get(name)
    if isinstance(node, list):
        for entry in node:
            if isinstance(entry, dict) and any(
                str(entry.get(f)) == name for f in ID_FIELDS if f in entry
            ):
                return entry
    return None


def collect(doc, path: str) -> dict[str, set[str]]:
    """Map every collection selected by `path` (with * expansion) to its set of children."""
    found: dict[str, set[str]] = {}

    def walk(node, segments: list[str], prefix: list[str]) -> None:
        if node is None:
            return
        if not segments:
            found[".".join(prefix)] = children(node)
            return
        seg, rest = segments[0], segments[1:]
        if seg == "*":
            for name in sorted(children(node)):
                walk(_child(node, name), rest, prefix + [name])
        else:
            walk(_child(node, seg), rest, prefix + [seg])

    walk(doc, path.split("."), [])
    return found


def find_removals(file: str, base_doc, head_doc, path: str) -> list[Removal]:
    base, head = collect(base_doc, path), collect(head_doc, path)
    removals: list[Removal] = []
    for parent, base_children in base.items():
        head_children = head.get(parent, set())
        added = sorted(head_children - base_children)
        for child in sorted(base_children - head_children):
            removals.append(Removal(file, parent, child, added))
    return removals


def allowed(removal: Removal, pr_text: str) -> bool:
    tokens = set(TOKEN_RE.findall(pr_text or ""))
    return removal.key in tokens or removal.child in tokens


def evaluate(
    base_files: dict[str, str | None], head_files: dict[str, str | None], pr_text: str
) -> list[Removal]:
    """Return the removals not covered by a token. Files map path -> YAML text (None when absent)."""
    violations: list[Removal] = []
    for file in sorted(set(base_files) | set(head_files)):
        rules = [p for glob, p in WATCHED if fnmatch.fnmatch(file, glob)]
        if not rules:
            continue
        base_doc = (
            yaml.safe_load(base_files.get(file) or "")
            if base_files.get(file) is not None
            else None
        )
        head_doc = (
            yaml.safe_load(head_files.get(file) or "")
            if head_files.get(file) is not None
            else None
        )
        # The one-time catalog split moves model_list to a second Helm values file. Compare the
        # old list to its new home instead of reporting every preserved model as deleted.
        if (
            file == "bootstrap/values/llm-proxy.yaml"
            and "llm/models.yaml" in head_files
        ):
            new_catalog = yaml.safe_load(head_files.get("llm/models.yaml") or "")
            if not collect(head_doc, "proxy_config.model_list"):
                head_doc = new_catalog
        for path in rules:
            for r in find_removals(file, base_doc, head_doc, path):
                if not allowed(r, pr_text):
                    violations.append(r)
    return violations


def git(*args: str, cwd: str) -> str:
    return subprocess.run(
        ["git", *args], cwd=cwd, check=True, capture_output=True, text=True
    ).stdout


def git_show(ref: str, path: str, cwd: str) -> str | None:
    res = subprocess.run(
        ["git", "show", f"{ref}:{path}"], cwd=cwd, capture_output=True, text=True
    )
    return res.stdout if res.returncode == 0 else None


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    ap.add_argument("--base", required=True, help="base commit (merge-base of the PR)")
    ap.add_argument("--head", required=True, help="head commit of the PR")
    ap.add_argument("--pr-text-file", help="file holding the PR title and body")
    ap.add_argument("--repo", default=".", help="repository checkout")
    a = ap.parse_args(argv)
    pr_text = ""
    if a.pr_text_file:
        with open(a.pr_text_file, encoding="utf-8") as prf:
            pr_text = prf.read()

    changed = [
        f
        for f in git("diff", "--name-only", a.base, a.head, cwd=a.repo).splitlines()
        if f
    ]
    watched = [f for f in changed if any(fnmatch.fnmatch(f, g) for g, _ in WATCHED)]
    if not watched:
        print("no-silent-deletions: no watched file changed")
        return 0
    base_files = {f: git_show(a.base, f, a.repo) for f in watched}
    head_files = {f: git_show(a.head, f, a.repo) for f in watched}
    violations = evaluate(base_files, head_files, pr_text)
    for v in violations:
        print(f"::error file={v.file}::{v.describe()}")
    if violations:
        print(
            f"no-silent-deletions: {len(violations)} entr{'y' if len(violations) == 1 else 'ies'} removed "
            "without a [remove:<key>] token",
            file=sys.stderr,
        )
        return 1
    print(
        f"no-silent-deletions ok ({len(watched)} watched file(s) checked: {', '.join(watched)})"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
