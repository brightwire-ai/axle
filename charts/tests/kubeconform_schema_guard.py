#!/usr/bin/env python3
"""Fail when a rendered kind has no vendored kubeconform schema.

The chart tests stay offline-first. kubeconform -ignore-missing-schemas would
otherwise skip a new kind silently. A CRD may be skipped only when it is on
the committed allowlist of kinds that already had no schema.
"""

from __future__ import annotations

import sys
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[2]
K8S_DIR = ROOT / "charts/test-fixtures/kubeconform/kubernetes/v1.31.0-standalone-strict"
CRD_DIR = ROOT / "charts/test-fixtures/kubeconform/crd-catalog"
ALLOWLIST = ROOT / "charts/test-fixtures/kubeconform/missing-schema-allowlist.txt"


def kind_suffix(api_version: str) -> str:
    if "/" not in api_version:
        return f"-{api_version}"
    group, version = api_version.split("/", 1)
    if group.endswith(".k8s.io"):
        group = group[: -len(".k8s.io")].split(".")[0]
    else:
        group = group.replace(".", "-")
    return f"-{group}-{version}"


def load_allowlist() -> set[tuple[str, str]]:
    allowed: set[tuple[str, str]] = set()
    for raw in ALLOWLIST.read_text().splitlines():
        line = raw.split("#", 1)[0].strip()
        if not line:
            continue
        api, kind = line.split(None, 1)
        allowed.add((api, kind))
    return allowed


def expand_location(template: str, api_version: str, kind: str) -> Path | None:
    if "://" in template:
        return None
    group, _, version = api_version.partition("/")
    if not version:
        group, version = "", api_version
    path = (
        template.replace("{{ .ResourceKind }}", kind.lower())
        .replace("{{.ResourceKind}}", kind.lower())
        .replace("{{ .ResourceAPIVersion }}", version)
        .replace("{{.ResourceAPIVersion}}", version)
        .replace("{{ .Group }}", group)
        .replace("{{.Group}}", group)
        .replace("{{ .NormalizedKubernetesVersion }}", "v1.31.0")
        .replace("{{ .StrictSuffix }}", "-strict")
        .replace("{{ .KindSuffix }}", kind_suffix(api_version))
    )
    return Path(path)


def vendored_schema(api_version: str, kind: str, extra_locations: list[str]) -> bool:
    k8s = K8S_DIR / f"{kind.lower()}{kind_suffix(api_version)}.json"
    if k8s.is_file():
        return True
    group, _, version = api_version.partition("/")
    if version:
        crd = CRD_DIR / group / f"{kind.lower()}_{version}.json"
        if crd.is_file():
            return True
    for template in extra_locations:
        path = expand_location(template, api_version, kind)
        if path is not None and path.is_file():
            return True
    return False


def main() -> int:
    extra_locations = []
    manifests = []
    args = sys.argv[1:]
    i = 0
    while i < len(args):
        if args[i] == "-schema-location":
            extra_locations.append(args[i + 1])
            i += 2
            continue
        manifests.append(args[i])
        i += 1
    if not manifests:
        print("kubeconform schema guard: no manifests", file=sys.stderr)
        return 2
    allowed = load_allowlist()
    missing: list[str] = []
    for manifest in manifests:
        for doc in yaml.safe_load_all(Path(manifest).read_text()):
            if (
                not isinstance(doc, dict)
                or not doc.get("kind")
                or not doc.get("apiVersion")
            ):
                continue
            api = str(doc["apiVersion"])
            kind = str(doc["kind"])
            if vendored_schema(api, kind, extra_locations):
                continue
            if (api, kind) in allowed:
                continue
            name = (doc.get("metadata") or {}).get("name", "")
            missing.append(f"{manifest}: {api} {kind} {name}".rstrip())
    if missing:
        print(
            "kubeconform schema guard: rendered kind has no vendored schema:",
            file=sys.stderr,
        )
        for row in missing:
            print(f"  {row}", file=sys.stderr)
        print(
            "Add the schema under charts/test-fixtures/kubeconform/, or list a CRD "
            "that previously had no schema in missing-schema-allowlist.txt.",
            file=sys.stderr,
        )
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
