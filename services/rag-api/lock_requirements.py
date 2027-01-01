#!/usr/bin/env python3
"""Regenerate this service's hashed dependency locks on Linux with Python 3.12."""

import argparse
import re
import subprocess
import sys
import tempfile
from importlib.metadata import PackageNotFoundError, version
from pathlib import Path

ROOT = Path(__file__).resolve().parent
PIP_TOOLS_VERSION = "7.7.0"


def compile_lock(source, output, extra):
    subprocess.run(
        [
            sys.executable,
            "-c",
            "from piptools.scripts.compile import cli; cli()",
            "--quiet",
            "--allow-unsafe",
            "--generate-hashes",
            "--strip-extras",
            *extra,
            f"--output-file={output}",
            source,
        ],
        cwd=ROOT,
        check=True,
    )
    content = output.read_text()
    # Preserve a stable command for Dependabot, which reads this header.
    lines = content.splitlines(keepends=True)
    for i, line in enumerate(lines):
        if line.startswith("#    pip-compile "):
            lines[i] = (
                "#    pip-compile --allow-unsafe --generate-hashes "
                f"--output-file={output.name} --strip-extras {source}\n"
            )
    cleaned = []
    for line in lines:
        if line.startswith("    #") and "constraints.txt" in line:
            line = line.split("-c ", 1)[0] + "-c requirements.txt\n"
        cleaned.append(line)
    output.write_text("".join(cleaned))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--upgrade", action="store_true")
    group.add_argument("--upgrade-package", action="append", default=[])
    args = parser.parse_args()

    if sys.platform != "linux" or sys.version_info[:2] != (3, 12):
        parser.error("use Linux with Python 3.12 to match the service image")
    try:
        installed = version("pip-tools")
    except PackageNotFoundError:
        installed = "missing"
    if installed != PIP_TOOLS_VERSION:
        parser.error(f"pip-tools {PIP_TOOLS_VERSION} is required (found {installed})")

    extra = ["--upgrade"] if args.upgrade else []
    for package in args.upgrade_package:
        extra.append(f"--upgrade-package={package}")

    with tempfile.TemporaryDirectory(dir=ROOT, prefix=".lock-") as tmp:
        work = Path(tmp)
        runtime = work / "requirements.txt"
        dev = work / "requirements-dev.txt"
        for path in (runtime, dev):
            current = ROOT / path.name
            if current.exists():
                path.write_bytes(current.read_bytes())

        compile_lock("requirements.in", runtime, extra)
        constraints = work / "constraints.txt"
        pins = []
        for line in runtime.read_text().splitlines():
            if re.match(r"^[A-Za-z0-9]", line):
                pins.append(line.rstrip("\\").strip())
        constraints.write_text("\n".join(pins) + "\n")
        compile_lock(
            "requirements-dev.in",
            dev,
            [*extra, f"--constraint={constraints}"],
        )
        for path in (runtime, dev):
            (ROOT / path.name).write_bytes(path.read_bytes())


if __name__ == "__main__":
    main()
