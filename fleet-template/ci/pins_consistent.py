#!/usr/bin/env python3
"""pins-consistent: every version and digest the fleet runs agrees with versions.yaml (plan unit A16).

versions.yaml is the fleet's single pin file (the shape tools/release/import-release.sh writes, plus `release` and
`upstream`). This check reads the whole tree and fails when anything else disagrees with it:

- bootstrap/*.yaml Applications: an axle chart source (repoURL = axle.registry) pins targetRevision
  axle.charts.<chart> (module-<name>: modules.<name>); an upstream chart pins upstream.<chart>;
- bootstrap/values/axle-argocd-bootstrap.yaml: charts.registry, charts.spoke.version, charts.hub.version and
  moduleApplicationSet.versions (exactly modules:);
- spokes/<slug>/values.yaml chartVersion = axle.charts.axle-spoke; spokes/<slug>/modules.yaml entries carry no
  `version` of their own;
- every image or pack reference under the installation's registry (<registry>/axle/<path>@sha256:...) in hub/,
  spokes/ and bootstrap/values/ is a release artifact with exactly the release's digest, and a spoke's pack.version
  matches packs.<pack.name>.version.

The roster canary (roster.yaml) may run ahead with candidate pins (ADR-007); --strict (the install and adopt-release
workflows) refuses that too. --pins <file> also compares versions.yaml with an import-release.sh pins file.
Only PyYAML is required. Run: pins_consistent.py [--root .] [--strict] [--pins <file>]
"""

from __future__ import annotations

import argparse
import glob
import os
import re
import sys

import yaml

REF = re.compile(
    r"^(?P<repo>[a-z0-9.-]+(:[0-9]+)?(/[a-z0-9._-]+)+)@(?P<digest>sha256:[0-9a-f]{64})$"
)
SEMVER = re.compile(r"^(\d+)\.(\d+)\.(\d+)$")
PIN_SECTIONS = ("modules", "images", "packs")
# AZ01 (docs/plan/software-factory-and-build-lane-plan.md): when runners.enabled is true in
# hub/values.yaml, every SSF runner flag must be set explicitly (true or false) so a future chart
# default flip never enables a control on an installation by surprise during release adoption.
RUNNER_EXPLICIT_FLAGS = (
    "forceDraft",
    "policyFailClosed",
    "childScope",
    "briefIsData",
    "egressAllowlist",
    "spendCeiling",
    "packageMirrorOnly",
    "auditRecord",
)


def _semver(value):
    m = SEMVER.match(str(value or "").strip())
    return tuple(int(p) for p in m.groups()) if m else None


def load(path: str):
    with open(path, encoding="utf-8") as f:
        return yaml.safe_load(f) or {}


def walk(value, path=""):
    """(dotted path, string) for every string leaf."""
    if isinstance(value, dict):
        for k, v in value.items():
            yield from walk(v, f"{path}.{k}" if path else str(k))
    elif isinstance(value, list):
        for i, v in enumerate(value):
            yield from walk(v, f"{path}[{i}]")
    elif isinstance(value, str):
        yield path, value


class Check:
    def __init__(self, root: str, strict: bool):
        self.root, self.strict, self.errors, self.notes = root, strict, [], []
        self.v = load(os.path.join(root, "versions.yaml"))
        roster_path = os.path.join(root, "roster.yaml")
        self.canary = (
            load(roster_path).get("canary") if os.path.exists(roster_path) else None
        ) or None
        axle = self.v.get("axle") or {}
        self.registry = str(axle.get("registry") or "")
        self.charts = axle.get("charts") or {}
        self.modules = self.v.get("modules") or {}
        self.upstream = self.v.get("upstream") or {}
        self.base = ""
        fleet_meta_path = os.path.join(root, ".axle-fleet.yaml")
        if os.path.exists(fleet_meta_path):
            fleet_install = (load(fleet_meta_path).get("generated") or {}).get(
                "install"
            ) or {}
            if fleet_install.get("imagesRegistry"):
                self.base = str(fleet_install["imagesRegistry"]).rstrip("/")
        if not self.base:
            if self.registry.endswith("/charts"):
                self.base = self.registry[: -len("/charts")]
            elif self.registry.endswith("/axle-charts"):
                self.base = self.registry[: -len("/axle-charts")] + "/axle-images"
        if not self.base:
            self.errors.append(
                "versions.yaml: axle.registry must be <registry>/axle/charts or <registry>/axle-charts"
            )
        self.artifacts = {}  # repository -> digest
        for name, ref in (self.v.get("images") or {}).items():
            self._artifact(f"images.{name}", ref)
        for name, pack in (self.v.get("packs") or {}).items():
            self._artifact(f"packs.{name}.image", (pack or {}).get("image"))

    def _artifact(self, where, ref):
        m = REF.match(str(ref or ""))
        if not m:
            self.errors.append(
                f"versions.yaml: {where} is not a digest reference: {ref}"
            )
            return
        self.artifacts[m["repo"]] = m["digest"]

    def rel(self, path: str) -> str:
        return os.path.relpath(path, self.root)

    def ahead(self, path: str, msg: str):
        """A candidate pin: allowed on the roster canary unless --strict."""
        slug = path.split(os.sep)[1] if path.startswith("spokes" + os.sep) else None
        if slug and slug == self.canary and not self.strict:
            self.notes.append(f"{path}: {msg} (canary candidate)")
        else:
            self.errors.append(f"{path}: {msg}")

    def applications(self):
        for path in sorted(glob.glob(os.path.join(self.root, "bootstrap", "*.yaml"))):
            with open(path, encoding="utf-8") as f:
                docs = list(yaml.safe_load_all(f))
            for doc in docs:
                if not isinstance(doc, dict) or doc.get("kind") != "Application":
                    continue
                spec = doc.get("spec") or {}
                for src in spec.get("sources") or (
                    [spec["source"]] if spec.get("source") else []
                ):
                    chart, rev, repo = (
                        src.get("chart"),
                        str(src.get("targetRevision")),
                        src.get("repoURL"),
                    )
                    if not chart:
                        continue
                    where = f"{self.rel(path)} {chart}"
                    if repo == self.registry:
                        want = (
                            self.modules.get(chart[len("module-") :])
                            if chart.startswith("module-")
                            else self.charts.get(chart)
                        )
                        if want is None:
                            self.errors.append(
                                f"{where}: chart is not in versions.yaml"
                            )
                        elif rev != str(want):
                            self.errors.append(
                                f"{where}: targetRevision {rev}, versions.yaml {want}"
                            )
                    elif chart in self.upstream:
                        if rev != str(self.upstream[chart]):
                            self.errors.append(
                                f"{where}: targetRevision {rev}, versions.yaml upstream.{chart} {self.upstream[chart]}"
                            )
                    else:
                        self.errors.append(
                            f"{where}: repoURL {repo} is neither axle.registry nor a pinned upstream chart"
                        )

    def bootstrap_values(self):
        path = os.path.join(
            self.root, "bootstrap", "values", "axle-argocd-bootstrap.yaml"
        )
        d = load(path)
        c = d.get("charts") or {}
        rel = self.rel(path)
        pairs = [
            ("charts.registry", c.get("registry"), self.registry),
            (
                "charts.spoke.version",
                (c.get("spoke") or {}).get("version"),
                self.charts.get("axle-spoke"),
            ),
            (
                "charts.hub.version",
                (c.get("hub") or {}).get("version"),
                self.charts.get("axle-hub"),
            ),
        ]
        for key, have, want in pairs:
            if str(have) != str(want):
                self.errors.append(f"{rel}: {key} {have}, versions.yaml {want}")
        mas = (d.get("moduleApplicationSet") or {}).get("versions") or {}
        if {k: str(v) for k, v in mas.items()} != {
            k: str(v) for k, v in self.modules.items()
        }:
            self.errors.append(
                f"{rel}: moduleApplicationSet.versions differs from versions.yaml modules"
            )

    def spokes(self):
        for path in sorted(
            glob.glob(os.path.join(self.root, "spokes", "*", "values.yaml"))
        ):
            rel = self.rel(path)
            d = load(path)
            if str(d.get("chartVersion")) != str(self.charts.get("axle-spoke")):
                self.ahead(
                    rel,
                    f"chartVersion {d.get('chartVersion')}, versions.yaml axle-spoke {self.charts.get('axle-spoke')}",
                )
            pack = d.get("pack") or {}
            want = (self.v.get("packs") or {}).get(pack.get("name")) or {}
            if (
                want
                and pack.get("version") is not None
                and str(pack.get("version")) != str(want.get("version"))
            ):
                self.ahead(
                    rel,
                    f"pack.version {pack.get('version')}, versions.yaml packs.{pack.get('name')} {want.get('version')}",
                )
            mods = os.path.join(os.path.dirname(path), "modules.yaml")
            if os.path.exists(mods):
                for entry in load(mods).get("modules") or []:
                    if isinstance(entry, dict) and entry.get("version") is not None:
                        self.ahead(
                            self.rel(mods),
                            f"module {entry.get('name')} pins its own version {entry['version']}",
                        )

    def references(self):
        files = []
        for pattern in (
            "hub/*.yaml",
            "spokes/*/*.yaml",
            "bootstrap/values/*.yaml",
            "llm/*.yaml",
        ):
            files.extend(glob.glob(os.path.join(self.root, pattern)))
        for path in sorted(files):
            rel = self.rel(path)
            for key, s in walk(load(path)):
                m = REF.match(s.strip())
                if not m or not self.base or not m["repo"].startswith(self.base + "/"):
                    continue
                want = self.artifacts.get(m["repo"])
                if want is None:
                    self.ahead(
                        rel,
                        f"{key}: {m['repo']} is not an artifact of the release in versions.yaml",
                    )
                elif want != m["digest"]:
                    self.ahead(
                        rel,
                        f"{key}: {m['repo']}@{m['digest'][:19]}…, versions.yaml has {want[:19]}…",
                    )

    def against_pins(self, pins_path: str, allow_newer_packs: bool = False):
        p = load(pins_path)
        if str((p.get("axle") or {}).get("registry")) != self.registry:
            self.errors.append(f"{pins_path}: axle.registry differs from versions.yaml")
        for section, have, want in [
            ("axle.charts", self.charts, (p.get("axle") or {}).get("charts") or {})
        ] + [(s, self.v.get(s) or {}, p.get(s) or {}) for s in PIN_SECTIONS]:
            if section == "packs" and allow_newer_packs:
                diffs = []
                for k in sorted(set(have) | set(want)):
                    if k not in have or k not in want:
                        diffs.append(k)
                    elif have[k] != want[k]:
                        hv = _semver((have[k] or {}).get("version"))
                        wv = _semver((want[k] or {}).get("version"))
                        if hv and wv and hv > wv:
                            self.notes.append(
                                f"versions.yaml packs.{k} {(have[k] or {}).get('version')} kept above {pins_path} {(want[k] or {}).get('version')}"
                            )
                        else:
                            diffs.append(k)
                if diffs:
                    self.errors.append(
                        f"versions.yaml {section} differs from {pins_path}: {', '.join(map(str, diffs))}"
                    )
                continue
            if have != want:
                diff = sorted(set(have) ^ set(want)) or sorted(
                    k for k in have if have[k] != want.get(k)
                )
                self.errors.append(
                    f"versions.yaml {section} differs from {pins_path}: {', '.join(map(str, diff))}"
                )

    def runner_flags(self):
        """AZ01: when hub/values.yaml turns runners on, every SSF runner flag must be explicit."""
        path = os.path.join(self.root, "hub", "values.yaml")
        if not os.path.exists(path):
            return
        d = load(path)
        runners = d.get("runners")
        if not isinstance(runners, dict) or runners.get("enabled") is not True:
            return
        rel = self.rel(path)
        for flag in RUNNER_EXPLICIT_FLAGS:
            if flag not in runners or not isinstance(runners.get(flag), bool):
                self.errors.append(
                    f"{rel}: runners.{flag} must be set explicitly (true or false) when runners.enabled is true"
                )


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.strip().splitlines()[0])
    ap.add_argument("--root", default=".", help="fleet repository root")
    ap.add_argument(
        "--strict",
        action="store_true",
        help="no canary candidates (install, adopt-release)",
    )
    ap.add_argument(
        "--pins",
        help="also compare versions.yaml with this import-release.sh pins file",
    )
    ap.add_argument(
        "--allow-newer-packs",
        action="store_true",
        help="allow versions.yaml packs to stay ahead of --pins when the fleet pack version is higher",
    )
    a = ap.parse_args(argv)
    c = Check(a.root, a.strict)
    if not c.errors:
        c.applications()
        c.bootstrap_values()
        c.spokes()
        c.references()
        c.runner_flags()
        if a.pins:
            c.against_pins(a.pins, allow_newer_packs=a.allow_newer_packs)
    for n in c.notes:
        print(f"note: {n}")
    for e in c.errors:
        print(f"::error::{e}")
    if c.errors:
        print(
            f"pins-consistent: {len(c.errors)} disagreement(s) with versions.yaml",
            file=sys.stderr,
        )
        return 1
    print("pins-consistent ok")
    return 0


if __name__ == "__main__":
    sys.exit(main())
