#!/usr/bin/env python3
"""Build step of .github/workflows/build-images.yml (ADR-008 (3) amendment 2026-09-25).

Runs one service's manifest: unit tests in a container, docker build, smoke checks against the built
image, and optionally `docker save` for the publish job. Every manifest value reaches docker as an argv
element, never through a shell on the runner. This job holds no credential (no id-token, contents: read).

  build_service.py <service key> --revision <sha> --tag <tag> [--save <image.tar>]
"""

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path

import jsonschema
import yaml

ROOT = Path(__file__).resolve().parents[2]
KEY_RE = re.compile(r"^[a-z0-9][a-z0-9-]*(/[a-z0-9][a-z0-9-]*){0,2}$")


def run(argv, **kw):
    print("+ " + " ".join(argv[:12]) + (" …" if len(argv) > 12 else ""), flush=True)
    return subprocess.run(argv, **kw)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("service")
    ap.add_argument("--revision", required=True)
    ap.add_argument("--tag", required=True)
    ap.add_argument("--save")
    a = ap.parse_args()
    if not KEY_RE.match(a.service):
        raise SystemExit(f"invalid service key {a.service!r}")
    path = ROOT / "services" / a.service / "build.yaml"
    doc = yaml.safe_load(path.read_text())
    jsonschema.Draft202012Validator(
        json.loads((ROOT / "schemas" / "build-manifest.v1.json").read_text())
    ).validate(doc)

    local = f"axle-build/{doc['image']}:ci"
    if "test" in doc:
        t = doc["test"]
        work = ROOT / t.get("dir", doc["context"])
        rc = run(
            [
                "docker",
                "run",
                "--rm",
                "-v",
                f"{work}:/work",
                "-w",
                "/work",
                t["image"],
                "sh",
                "-ec",
                t["run"],
            ]
        ).returncode
        if rc:
            raise SystemExit(f"test failed (exit {rc})")

    dockerfile = doc.get("dockerfile", f"{doc['context'].rstrip('/')}/Dockerfile")
    argv = [
        "docker",
        "build",
        "--pull",
        "--file",
        str(ROOT / dockerfile),
        "--tag",
        local,
        "--label",
        f"org.opencontainers.image.revision={a.revision}",
        "--label",
        f"org.opencontainers.image.version={a.tag}",
        "--label",
        "org.opencontainers.image.source=https://github.com/brightwire-ai/axle",
    ]
    for k, v in sorted(doc.get("buildArgs", {}).items()):
        argv += ["--build-arg", f"{k}={v}"]
    argv.append(str(ROOT / doc["context"]))
    if run(argv).returncode:
        raise SystemExit("docker build failed")

    for s in doc["smoke"]:
        argv = ["docker", "run", "--rm"]
        if s.get("readOnly", True):
            argv.append("--read-only")
        for t in s.get("tmpfs", ["/tmp"]):
            argv += ["--tmpfs", t]
        argv += [
            "--user",
            s.get("user", "1000:1000"),
            "--network",
            s.get("network", "none"),
        ]
        for k, v in sorted(s.get("env", {}).items()):
            argv += ["-e", f"{k}={v}"]
        if "entrypoint" in s:
            argv += ["--entrypoint", s["entrypoint"]]
        argv += [local, *s.get("args", [])]
        res = run(argv, capture_output=True, text=True, timeout=300)
        out = (res.stdout or "") + (res.stderr or "")
        want = s.get("expectExit", 0)
        if (res.returncode == 0) if want == "nonzero" else (res.returncode != want):
            print(out[-4000:], file=sys.stderr)
            raise SystemExit(
                f"smoke '{s['name']}': exit {res.returncode}, expected {want}"
            )
        if "expectOutput" in s and not re.search(s["expectOutput"], out):
            print(out[-4000:], file=sys.stderr)
            raise SystemExit(
                f"smoke '{s['name']}': output does not match /{s['expectOutput']}/"
            )
        print(f"smoke '{s['name']}': ok")

    if a.save:
        if run(["docker", "save", "--output", a.save, local]).returncode:
            raise SystemExit("docker save failed")
        Path(a.save + ".json").write_text(
            json.dumps({"service": a.service, "image": doc["image"], "local": local})
        )


if __name__ == "__main__":
    main()
