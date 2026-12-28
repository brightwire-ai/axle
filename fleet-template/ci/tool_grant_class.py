"""Class of a tool-grant pull request (TG01).

The Control API opens two pull requests and labels each one ``tool-grant``:
the agent-packs allow (``tenants/<slug>/pack.yaml``) and the spoke pack pin
(``pack.version`` and ``pack.image`` in ``spokes/<slug>/values.yaml``).

``policies/merge-classes.yaml`` is the diff-shape rule. The label is required
and is not enough. A qualifying diff is class ``a``. One extra line, a deny
removal, a new server, a tier change, or any other file stays class ``b``.
The pack allow is one patch bump. The spoke pin version is the catalog version,
so it may jump more than one patch when the spoke lags pack.yaml.
A core path stays core. With no ``tool-grant`` label the path class is unchanged.
"""

from __future__ import annotations

import re
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
MERGE_CLASSES = ROOT / "policies" / "merge-classes.yaml"
DELEGATION = ROOT / "policies" / "delegation.yaml"

CLASS_RANK = {"a": 1, "b": 2, "core": 3}
RANK_TO_CLASS = {1: "a", 2: "b", 3: "core"}
LABEL = "tool-grant"


def load_yaml(path: Path) -> dict:
    doc = yaml.safe_load(path.read_text())
    if not isinstance(doc, dict):
        raise ValueError(f"{path} must be a mapping")
    return doc


def glob_specificity(glob: str) -> int:
    star = glob.find("*")
    return len(glob) if star < 0 else star


def glob_re(glob: str) -> re.Pattern[str]:
    out = []
    i = 0
    while i < len(glob):
        if glob.startswith("**/", i):
            out.append("(?:.*/)?")
            i += 3
        elif glob.startswith("**", i):
            out.append(".*")
            i += 2
        elif glob[i] == "*":
            out.append("[^/]*")
            i += 1
        else:
            out.append(re.escape(glob[i]))
            i += 1
    return re.compile("^" + "".join(out) + "$")


def matches_any(path: str, globs: list) -> bool:
    return any(glob_re(g).fullmatch(path) for g in globs)


def class_of(repo: str, files: list[str], policy: dict) -> str:
    """Path class, same rule as the Control API: most specific glob, then core > b > a."""
    unlisted = (policy.get("defaults") or {}).get("unlisted") or "b"
    entry = (policy.get("repos") or {}).get(repo) or {}
    if not files:
        return unlisted
    best = 0
    for path in files:
        found = None
        for cls in ("core", "b", "a"):
            rank = CLASS_RANK[cls]
            for glob in entry.get(cls) or []:
                if not glob_re(glob).fullmatch(path):
                    continue
                spec = glob_specificity(glob)
                if (
                    found is None
                    or spec > found[0]
                    or (spec == found[0] and rank > found[1])
                ):
                    found = (spec, rank)
        rank = found[1] if found else CLASS_RANK.get(unlisted, CLASS_RANK["b"])
        if rank > best:
            best = rank
    return RANK_TO_CLASS[best] if best else unlisted


def changed_lines(hunks) -> list[str]:
    if isinstance(hunks, str):
        lines = []
        for line in hunks.splitlines():
            if line.startswith(("+++", "---", "diff ", "index ", "@@")):
                continue
            if line.startswith(("+", "-")):
                lines.append(line)
        return lines
    return [str(h) for h in hunks]


def _pair(matches: list[re.Match[str]]) -> tuple[str, str] | None:
    plus = [m.group(2) for m in matches if m.group(1) == "+"]
    minus = [m.group(2) for m in matches if m.group(1) == "-"]
    if len(plus) != 1 or len(minus) != 1 or plus[0] == minus[0]:
        return None
    return minus[0], plus[0]


def _patch_bump(old: str, new: str) -> bool:
    before = [int(part) for part in old.split(".")]
    after = [int(part) for part in new.split(".")]
    return before[0] == after[0] and before[1] == after[1] and after[2] == before[2] + 1


def _buckets(entry: dict, hunks: list[str]) -> dict[str, list[re.Match[str]]] | None:
    if not hunks:
        return None
    hunk_re = re.compile(entry["hunk"])
    compiled = {
        name: re.compile(expr) for name, expr in (entry.get("lines") or {}).items()
    }
    if not compiled or any(hunk_re.fullmatch(line) is None for line in hunks):
        return None
    buckets = {name: [] for name in compiled}
    for line in hunks:
        hits = [(name, rx.fullmatch(line)) for name, rx in compiled.items()]
        hits = [(name, match) for name, match in hits if match]
        if len(hits) != 1:
            return None
        buckets[hits[0][0]].append(hits[0][1])
    return buckets


def _pack_allow(buckets: dict[str, list[re.Match[str]]]) -> bool:
    allows = buckets.get("allow") or []
    servers = {match.group(1) for match in allows}
    notes = buckets.get("note") or []
    bumped = _pair(buckets.get("version") or [])
    if len(servers) != 1 or len(notes) != 1 or not bumped or not _patch_bump(*bumped):
        return False
    note = notes[0]
    return note.group(2) == next(iter(servers)) and note.group(1) == bumped[1]


def _spoke_pin(buckets: dict[str, list[re.Match[str]]]) -> bool:
    """Exactly one version pair and one pack-image pair.

    The applier (``assertToolGrantPin``) writes the catalog version. That is a
    patch bump of pack.yaml, not of the spoke's current pin, so a spoke that lags pack.yaml
    jumps more than one patch. Both image lines still have to be ``/packs/...@sha256:`` digests.
    """
    if set(buckets) != {"version", "image"}:
        return False
    bumped = _pair(buckets["version"])
    image = _pair(buckets["image"])
    return bool(bumped and image)


def _shape(entry: dict, hunks: list[str]) -> bool:
    buckets = _buckets(entry, hunks)
    if buckets is None:
        return False
    kind = entry.get("kind")
    if kind == "pack-allow":
        return _pack_allow(buckets)
    if kind == "spoke-pin":
        return _spoke_pin(buckets)
    return False


def merge_class(
    repo: str, files: list, hunks, labels=(), policy: dict | None = None
) -> str:
    """Class a only for a labeled tool-grant whose diff matches one rule. Otherwise the path class.

    A ``tool-grant`` label on a diff that does not match stays class b, including a canary
    path that would otherwise be class a. Core paths are never promoted.
    """
    doc = policy if policy is not None else load_yaml(MERGE_CLASSES)
    paths = []
    for item in files:
        if isinstance(item, str):
            paths.append(item)
        elif isinstance(item, dict):
            paths.append(str(item.get("filename") or item.get("path") or ""))
    paths = [path for path in paths if path]
    path_class = class_of(repo, paths, doc)
    if path_class == "core":
        return "core"
    if LABEL not in list(labels or []):
        return path_class
    lines = changed_lines(hunks)
    for entry in doc.get("depth0") or []:
        if not isinstance(entry, dict):
            continue
        if (
            entry.get("pattern") != LABEL
            or entry.get("label") != LABEL
            or entry.get("class") != "a"
        ):
            continue
        if repo not in (entry.get("repos") or []):
            continue
        globs = entry.get("paths") or []
        if not paths or not all(matches_any(path, globs) for path in paths):
            continue
        if _shape(entry, lines):
            return "a"
    return "b"
