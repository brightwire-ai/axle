#!/usr/bin/env python3
r"""pack-template.py <version> <out dir> [--release-json <release.json>]

Pack the fleet template of this checkout as the release artifact axle-fleet-template-<version>.tgz (plan unit A16):

  fleet-template/                  the template, .axle-fleet.yaml template.version stamped to <version>, and
                                   release-pins.yaml rendered from the release manifest (registry @ACR@, which the
                                   generator replaces with the installation's <acr>.azurecr.io/axle)
  tools/fleet/, schemas/...        the generator of the same release and the answers schema
  tools/release, tools/migrate, keys/, tools/conformance, ...
                                   every tool the generator vendors into a fleet (fleetlib/vendor.py)

The archive is reproducible (sorted members, mtime 0, uid/gid 0), so two packs of one commit have one digest. Prints
the archive path and its sha256. .github/workflows/release.yml pushes it as <dist>/charts/axle-fleet-template:<version>
and attaches it to the GitHub Release. python3 stdlib only.
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import io
import json
import os
import re
import sys
import tarfile

ROOT = os.path.abspath(
    os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..")
)
VERSION_RE = re.compile(
    r"^(0\.0\.0-dev\.[0-9]{14}|v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?)$"
)
SKIP = {"__pycache__", ".DS_Store"}


def pins_from_manifest(m: dict) -> str:
    """The pins file import-release.sh would write, with @ACR@ for the target registry."""
    reg = m["registry"].rstrip("/")

    def rel(entry):
        repo = entry["repository"]
        if not repo.startswith(reg + "/"):
            sys.exit(
                f"pack-template: {entry['name']} is outside the manifest registry {reg}"
            )
        return repo[len(reg) + 1 :]

    charts = [c for c in m.get("charts", []) if not c["name"].startswith("module-")]
    modules = [c for c in m.get("charts", []) if c["name"].startswith("module-")]
    out = [
        f"# Axle release {m['version']} pins for the fleet template; @ACR@ is the installation's registry.",
        f"# Same shape as tools/release/import-release.sh output (commit {m.get('commit', '')}).",
        "axle:",
        "  registry: @ACR@/charts",
    ]
    out += (
        ["  charts:"] + [f'    {c["name"]}: "{c["version"]}"' for c in charts]
        if charts
        else ["  charts: {}"]
    )
    out += (
        ["modules:"]
        + [f'  {c["name"][len("module-") :]}: "{c["version"]}"' for c in modules]
        if modules
        else ["modules: {}"]
    )
    imgs = m.get("images", [])
    out += (
        ["images:"] + [f"  {i['name']}: @ACR@/{rel(i)}@{i['digest']}" for i in imgs]
        if imgs
        else ["images: {}"]
    )
    packs = m.get("packs", [])
    if packs:
        out.append("packs:")
        for p in packs:
            out += [
                f"  {p['name']}:",
                f'    version: "{p["version"]}"',
                f"    image: @ACR@/{rel(p)}@{p['digest']}",
            ]
    else:
        out.append("packs: {}")
    return "\n".join(out) + "\n"


def add(tar: tarfile.TarFile, name: str, data: bytes, mode: int = 0o644):
    info = tarfile.TarInfo(name)
    info.size, info.mode, info.mtime, info.uid, info.gid, info.uname, info.gname = (
        len(data),
        mode,
        0,
        0,
        0,
        "",
        "",
    )
    tar.addfile(info, io.BytesIO(data))


def walk(base: str):
    for root, dirs, files in os.walk(base):
        dirs[:] = sorted(d for d in dirs if d not in SKIP)
        for f in sorted(files):
            if f not in SKIP and not f.endswith(".pyc"):
                yield os.path.join(root, f)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.strip().splitlines()[0])
    ap.add_argument("version")
    ap.add_argument("out")
    ap.add_argument(
        "--release-json",
        help="release manifest (schemas/release-manifest.v1.json) to render release-pins.yaml from",
    )
    a = ap.parse_args(argv)
    if not VERSION_RE.match(a.version):
        sys.exit(
            f"pack-template: version must be vX.Y.Z[-pre] or 0.0.0-dev.<ts>, got {a.version}"
        )
    members: list[tuple[str, bytes, int]] = []
    tdir = os.path.join(ROOT, "fleet-template")
    for path in walk(tdir):
        rel = os.path.relpath(path, tdir)
        with open(path, "rb") as f:
            data = f.read()
        if rel == ".axle-fleet.yaml":
            text, n = re.subn(
                r"(?m)^(  version: ).*$",
                lambda m: m.group(1) + a.version,
                data.decode(),
                count=1,
            )
            if n != 1:
                sys.exit(
                    "pack-template: fleet-template/.axle-fleet.yaml has no template.version line"
                )
            data = text.encode()
        members.append((f"fleet-template/{rel}", data, os.stat(path).st_mode & 0o777))
    if a.release_json:
        with open(a.release_json, encoding="utf-8") as f:
            manifest = json.load(f)
        members.append(
            (
                "fleet-template/release-pins.yaml",
                pins_from_manifest(manifest).encode(),
                0o644,
            )
        )
    # The generator and every tool it vendors into a fleet (fleetlib/vendor.py), at their axle-relative paths, so the
    # unpacked artifact is an axle root for new-fleet.py.
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from fleetlib import vendor

    for rel, src in vendor.files(ROOT).items():
        with open(src, "rb") as f:
            members.append((rel, f.read(), os.stat(src).st_mode & 0o777))

    os.makedirs(a.out, exist_ok=True)
    out = os.path.join(a.out, f"axle-fleet-template-{a.version}.tgz")
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w", format=tarfile.PAX_FORMAT) as tar:
        for name, data, mode in sorted(members):
            add(tar, name, data, 0o755 if mode & 0o111 else 0o644)
    with open(out, "wb") as f:
        with gzip.GzipFile(filename="", mode="wb", fileobj=f, mtime=0) as gz:
            gz.write(raw.getvalue())
    with open(out, "rb") as f:
        digest = hashlib.sha256(f.read()).hexdigest()
    print(f"{out} sha256:{digest} ({len(members)} files)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
