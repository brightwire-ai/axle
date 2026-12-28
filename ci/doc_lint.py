#!/usr/bin/env python3
"""doc-lint: the install docs name only things that exist (plan unit A13).

  doc_lint.py [--root <axle checkout>]

Prints one `file:line: problem` per finding and exits 1 when there is any; otherwise prints what it checked and
exits 0. Needs PyYAML (chart values files).

Checks:

1. Terraform outputs. In the install docs (OUTPUT_DOCS), every output named by `terraform [-chdir=..] output [flags]
   <name>`, by "output `<name>`" in prose, or in a table column headed "Terraform output" / "Output" must be an output
   of terraform/azure/envs/_template (or of its bootstrap root). A subscript (`identity_client_ids["x"]`) or a key
   (`subnet_cidrs.private_endpoints`) is checked by its output name.
2. Chart values keys. In the same docs, a backticked dotted key right after a chart word (`hub`, `axle-hub`,
   `spoke`, `hub agents`, `platform`, `bootstrap`, `module`, ...) must resolve in that chart's values.schema.json or,
   where a chart has no schema or the schema is open, its values.yaml. A comma or "and" list after one chart word
   shares it. Brace lists (`a.{b,c}`) expand, `[x]` is a list item, `<x>` matches any key, `key: value` is checked
   by its key, and a key that does not start at the chart's top level may start at any depth (docs abbreviate
   `keycloak.realmBootstrap.hubRealm...` to `hubRealm...`). Words for upstream charts (keycloak, LiteLLM) are not
   checked.
3. Paths. In PATH_DOCS, every backticked path whose first segment is a top-level entry of this repository or of
   fleet-template/ must exist in one of them (`tools/axle/<p>`, the fleet's vendored copy, is `<p>` here). Tokens with
   placeholders, globs or URLs are not paths.
4. Links. In PATH_DOCS and the other new install docs, every relative Markdown link must resolve.
5. Chart comments. In chart values files and templates, "Terraform output <name>" and "gcp:/azure: Terraform <name>"
   must name an output of the Azure template root or of a GCP env root.
"""

from __future__ import annotations

import argparse
import glob
import json
import os
import re
import sys

try:
    import yaml
except ImportError:  # pragma: no cover - CI installs it
    sys.exit("doc_lint.py needs PyYAML (pip install pyyaml)")

OUTPUT_FILES = (
    "terraform/azure/envs/_template/outputs.tf",
    "terraform/azure/envs/_template/bootstrap/outputs.tf",
)
GCP_OUTPUT_GLOB = "terraform/gcp/envs/*/outputs.tf"
OUTPUT_DOCS = (
    "docs/runbooks/azure-hub-install.md",
    "docs/runbooks/azure-foundation.md",
    "docs/runbooks/mail-exchange-online.md",
    "docs/runbooks/msp-access.md",
    "fleet-template/README.md",
)
PATH_DOCS = ("docs/runbooks/azure-hub-install.md", "docs/install/README.md")
LINK_DOCS = PATH_DOCS + (
    "docs/runbooks/msp-access.md",
    "docs/runbooks/mail-exchange-online.md",
    "docs/runbooks/azure-foundation.md",
)
CHART_COMMENT_GLOBS = (
    "charts/*/values.yaml",
    "charts/*/templates/**/*",
    "modules/*/chart/values.yaml",
    "modules/*/chart/templates/**/*",
)
# chart word in a doc -> chart directories (globs) whose values it names.
QUALIFIERS = {
    "axle-hub": ["charts/axle-hub"],
    "hub": ["charts/axle-hub"],
    "axle-spoke": ["charts/axle-spoke"],
    "spoke": ["charts/axle-spoke"],
    "hub agents": ["charts/axle-spoke"],
    "axle-platform": ["charts/axle-platform"],
    "platform": ["charts/axle-platform"],
    "axle-argocd-bootstrap": ["charts/axle-argocd-bootstrap"],
    "bootstrap": ["charts/axle-argocd-bootstrap"],
    "module": ["modules/*/chart"],
    "modules": ["modules/*/chart"],
    "module charts": ["modules/*/chart"],
}
QUALIFIER_RE = re.compile(
    r"(?:^|[\s(|,;])("
    + "|".join(sorted(map(re.escape, QUALIFIERS), key=len, reverse=True))
    + r")\s*$"
)
LIST_SEP_RE = re.compile(r"^\s*(,|and|or|/|,\s*and|,\s*or)\s*$")
TICK_RE = re.compile(r"`([^`\n]+)`")
OUTPUT_CMD_RE = re.compile(
    r"terraform(?:\s+-chdir=\S+)?\s+output\s+((?:-[a-z]+\s+)*)([a-z][a-z0-9_]*)"
)
OUTPUT_PROSE_RE = re.compile(r"\b[Oo]utputs?\s+`([a-z][a-z0-9_]*)")
CHART_OUTPUT_RES = (
    re.compile(r"Terraform outputs?\s+`?([a-z][a-z0-9]*_[a-z0-9_]*)"),
    re.compile(r"\b(?:gcp|azure):\s+Terraform\s+`?([a-z][a-z0-9]*_[a-z0-9_]*)"),
)
KEY_SEG = r"(?:[A-Za-z0-9_-]+|<[^>]+>|\{[^}]*\})(?:\[[^\]]*\])*"
VALUES_KEY_RE = re.compile(
    r"^[A-Za-z][A-Za-z0-9_-]*(?:\[[^\]]*\])*(?:\." + KEY_SEG + r")+$"
)
FILE_SUFFIX_RE = re.compile(r"\.(ya?ml|json|md|tf|tfvars|hcl|sh|py|tpl|txt|pem|ps1)$")
PATH_TOKEN_RE = re.compile(r"^\.?[A-Za-z0-9_][A-Za-z0-9_.\-/]*$")
LINK_RE = re.compile(r"\]\(([^)\s]+)\)")
ANY = "*"
ITEM = "[]"


class Finding:
    def __init__(self, path: str, line: int, msg: str):
        self.path, self.line, self.msg = path, line, msg

    def __str__(self) -> str:
        return f"{self.path}:{self.line}: {self.msg}"


def read(root: str, rel: str) -> str:
    with open(os.path.join(root, rel), encoding="utf-8") as f:
        return f.read()


# ------------------------------------------------------------------------------------------------- outputs


def terraform_outputs(root: str, files) -> set[str]:
    names = set()
    for rel in files:
        p = os.path.join(root, rel)
        if os.path.isfile(p):
            names.update(
                re.findall(r'^output\s+"([A-Za-z0-9_]+)"', read(root, rel), re.M)
            )
    return names


def output_base(token: str) -> str:
    return re.split(r"[\[.\s]", token.strip(), maxsplit=1)[0]


def cited_outputs(text: str):
    """(line number, output name) for every output the text names."""
    out = []
    lines = text.splitlines()
    col = None  # index of a "Terraform output" column in the current table
    for i, line in enumerate(lines, 1):
        for m in OUTPUT_CMD_RE.finditer(line):
            out.append((i, m.group(2)))
        for m in OUTPUT_PROSE_RE.finditer(line):
            out.append((i, m.group(1)))
        if line.lstrip().startswith("|"):
            cells = [c.strip() for c in line.strip().strip("|").split("|")]
            if col is None:
                for j, c in enumerate(cells):
                    if c in ("Terraform output", "Output"):
                        col = j
                        break
                continue
            if set(line.replace("|", "").strip()) <= set("-: "):
                continue
            if col < len(cells):
                for t in TICK_RE.findall(cells[col]):
                    if re.match(r"^[a-z][a-z0-9_]*", t):
                        out.append((i, output_base(t)))
        else:
            col = None
    return out


# ------------------------------------------------------------------------------------------------- values keys


def _merge(a, b):
    if a is ANY or b is ANY:
        return ANY
    if a is None:
        return b
    if b is None:
        return a
    out = dict(a)
    for k, v in b.items():
        out[k] = _merge(out.get(k), v) if k in out else v
    return out


def tree_from_values(v):
    """Key tree of a values document: dict -> {key: subtree}, list -> {ITEM: merged items}, empty map or null -> ANY
    (free-form below), scalar -> {} (a leaf)."""
    if v is None:
        return ANY
    if isinstance(v, dict):
        if not v:
            return ANY
        return {str(k): tree_from_values(x) for k, x in v.items()}
    if isinstance(v, list):
        items = [x for x in v if isinstance(x, (dict, list))]
        merged = None
        for x in items:
            merged = _merge(merged, tree_from_values(x))
        return {ITEM: merged if merged is not None else ANY}
    return {}


def tree_from_schema(s, root=None, depth=0):
    root = root if root is not None else s
    if depth > 40 or not isinstance(s, dict):
        return ANY
    if "$ref" in s:
        ref = s["$ref"]
        if ref.startswith("#/"):
            node = root
            for part in ref[2:].split("/"):
                node = node.get(part, {}) if isinstance(node, dict) else {}
            return tree_from_schema(node, root, depth + 1)
        return ANY
    tree = None
    for key in ("allOf", "anyOf", "oneOf"):
        for sub in s.get(key, []) or []:
            tree = _merge(tree, tree_from_schema(sub, root, depth + 1))
    props = s.get("properties")
    if props:
        tree = _merge(
            tree, {k: tree_from_schema(v, root, depth + 1) for k, v in props.items()}
        )
    addl = s.get("additionalProperties", None)
    if s.get("patternProperties") or addl is True or (isinstance(addl, dict)):
        tree = _merge(tree, ANY)
    if "items" in s:
        tree = _merge(tree, {ITEM: tree_from_schema(s["items"], root, depth + 1)})
    types = s.get("type")
    types = types if isinstance(types, list) else [types]
    if tree is None:
        if "object" in types and addl is not False:
            return ANY
        if "array" in types:
            return {ITEM: ANY}
        return (
            {}
            if any(
                t in ("string", "integer", "number", "boolean", "null") for t in types
            )
            else ANY
        )
    return tree


def chart_tree(root: str, chart_dir: str):
    tree = None
    vals = os.path.join(root, chart_dir, "values.yaml")
    if os.path.isfile(vals):
        with open(vals, encoding="utf-8") as f:
            tree = _merge(tree, tree_from_values(yaml.safe_load(f) or {}))
    schema = os.path.join(root, chart_dir, "values.schema.json")
    if os.path.isfile(schema):
        with open(schema, encoding="utf-8") as f:
            tree = _merge(tree, tree_from_schema(json.load(f)))
    return tree if tree is not None else {}


def expand_braces(token: str) -> list[str]:
    m = re.search(r"\{([^{}]*)\}", token)
    if not m:
        return [token]
    out = []
    for alt in m.group(1).split(","):
        out.extend(expand_braces(token[: m.start()] + alt.strip() + token[m.end() :]))
    return out


def key_segments(key: str) -> list[str]:
    segs = []
    for part in key.split("."):
        name = re.match(r"^[^\[]*", part).group(0)
        if name:
            segs.append(ANY if name.startswith("<") else name)
        segs.extend([ITEM] * len(re.findall(r"\[[^\]]*\]", part)))
    return segs


def _resolve(node, segs) -> bool:
    for i, s in enumerate(segs):
        if node is ANY:
            return True
        if not isinstance(node, dict):
            return False
        if s == ITEM:
            if ITEM not in node:
                return False
            node = node[ITEM]
        elif s == ANY:
            if not node:
                return False
            return any(_resolve(v, segs[i + 1 :]) for v in node.values())
        elif s in node:
            node = node[s]
        else:
            return False
    return True


def _nodes(node, depth=0):
    if isinstance(node, dict) and depth < 30:
        yield node
        for v in node.values():
            yield from _nodes(v, depth + 1)


def resolves(tree, key: str) -> bool:
    segs = key_segments(key)
    if _resolve(tree, segs):
        return True
    if isinstance(tree, dict) and segs and segs[0] not in tree:
        return any(segs[0] in n and _resolve(n, segs) for n in _nodes(tree))
    return False


def cited_values(text: str):
    """(line, qualifier, key) for every backticked dotted key after a chart word."""
    out = []
    for i, line in enumerate(text.splitlines(), 1):
        prev_end, qual = 0, None
        for m in TICK_RE.finditer(line):
            before = line[prev_end : m.start()]
            q = QUALIFIER_RE.search(before)
            if q:
                qual = q.group(1)
            elif not (prev_end and LIST_SEP_RE.match(before)):
                qual = None
            prev_end = m.end()
            if not qual:
                continue
            token = m.group(1).split(": ", 1)[0].strip()
            for key in expand_braces(token):
                if VALUES_KEY_RE.match(key) and not FILE_SUFFIX_RE.search(key):
                    out.append((i, qual, key))
    return out


# ------------------------------------------------------------------------------------------------- paths and links


def top_levels(root: str) -> set[str]:
    tops = set()
    for base in (root, os.path.join(root, "fleet-template")):
        if os.path.isdir(base):
            tops.update(
                e for e in os.listdir(base) if not e.startswith(".") or e == ".github"
            )
    tops.discard(".git")
    return tops


def path_exists(root: str, token: str) -> bool:
    rel = token.rstrip("/")
    candidates = [os.path.join(root, rel), os.path.join(root, "fleet-template", rel)]
    if rel == "tools/axle" or rel.startswith("tools/axle/"):
        candidates.append(
            os.path.join(root, rel[len("tools/axle/") :])
            if rel != "tools/axle"
            else root
        )
    return any(os.path.exists(c) for c in candidates)


def cited_paths(text: str, tops: set[str]):
    out = []
    for i, line in enumerate(text.splitlines(), 1):
        for t in TICK_RE.findall(line):
            t = t.strip()
            if "/" not in t or not PATH_TOKEN_RE.match(t) or "://" in t:
                continue
            if t.split("/", 1)[0] in tops:
                out.append((i, t))
    return out


def cited_links(text: str):
    out = []
    for i, line in enumerate(text.splitlines(), 1):
        for target in LINK_RE.findall(line):
            if re.match(r"^[a-z][a-z0-9+.-]*:", target) or target.startswith("#"):
                continue
            out.append((i, target.split("#", 1)[0]))
    return out


# ------------------------------------------------------------------------------------------------- run


def lint(root: str) -> tuple[list[Finding], dict]:
    findings: list[Finding] = []
    counts = {"outputs": 0, "values": 0, "paths": 0, "links": 0, "chart comments": 0}
    outputs = terraform_outputs(root, OUTPUT_FILES)
    if not outputs:
        findings.append(Finding(OUTPUT_FILES[0], 1, "no Terraform outputs found"))
    gcp = terraform_outputs(
        root,
        [
            os.path.relpath(p, root)
            for p in glob.glob(os.path.join(root, GCP_OUTPUT_GLOB))
        ],
    )
    trees = {}

    def charts_for(qual):
        dirs = []
        for g in QUALIFIERS[qual]:
            dirs.extend(
                sorted(
                    os.path.relpath(p, root)
                    for p in glob.glob(os.path.join(root, g))
                    if os.path.isdir(p)
                )
            )
        return dirs

    for doc in OUTPUT_DOCS:
        if not os.path.isfile(os.path.join(root, doc)):
            continue
        text = read(root, doc)
        for line, name in cited_outputs(text):
            counts["outputs"] += 1
            if name not in outputs:
                findings.append(
                    Finding(
                        doc,
                        line,
                        f"Terraform output {name} is not in {OUTPUT_FILES[0]}",
                    )
                )
        for line, qual, key in cited_values(text):
            counts["values"] += 1
            dirs = charts_for(qual)
            ok = False
            for d in dirs:
                if d not in trees:
                    trees[d] = chart_tree(root, d)
                if resolves(trees[d], key):
                    ok = True
                    break
            if not ok:
                where = ", ".join(dirs) or QUALIFIERS[qual][0]
                findings.append(
                    Finding(
                        doc,
                        line,
                        f"{qual} value {key} is in neither values.schema.json nor values.yaml of {where}",
                    )
                )

    tops = top_levels(root)
    for doc in PATH_DOCS:
        if not os.path.isfile(os.path.join(root, doc)):
            continue
        for line, p in cited_paths(read(root, doc), tops):
            counts["paths"] += 1
            if not path_exists(root, p):
                findings.append(
                    Finding(
                        doc,
                        line,
                        f"path {p} exists neither in this repository nor in fleet-template/",
                    )
                )
    for doc in LINK_DOCS:
        if not os.path.isfile(os.path.join(root, doc)):
            continue
        for line, target in cited_links(read(root, doc)):
            counts["links"] += 1
            if target and not os.path.exists(
                os.path.normpath(os.path.join(root, os.path.dirname(doc), target))
            ):
                findings.append(
                    Finding(doc, line, f"link target {target} does not exist")
                )

    known = outputs | gcp
    for g in CHART_COMMENT_GLOBS:
        for p in sorted(glob.glob(os.path.join(root, g), recursive=True)):
            if not os.path.isfile(p) or "/tests/" in p:
                continue
            rel = os.path.relpath(p, root)
            try:
                text = read(root, rel)
            except UnicodeDecodeError:
                continue
            for i, line in enumerate(text.splitlines(), 1):
                for rx in CHART_OUTPUT_RES:
                    for m in rx.finditer(line):
                        counts["chart comments"] += 1
                        if m.group(1) not in known:
                            findings.append(
                                Finding(
                                    rel,
                                    i,
                                    f"Terraform output {m.group(1)} exists in no Terraform root",
                                )
                            )
    return findings, counts


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(
        description="Install docs name only Terraform outputs, chart values and paths that exist."
    )
    ap.add_argument(
        "--root", default=os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    )
    a = ap.parse_args(argv)
    findings, counts = lint(a.root)
    for f in findings:
        print(f)
    if findings:
        print(f"doc lint: {len(findings)} problem(s)", file=sys.stderr)
        return 1
    print("doc lint ok: " + ", ".join(f"{v} {k}" for k, v in counts.items()))
    return 0


if __name__ == "__main__":
    sys.exit(main())
