"""Secret handling over an exported run directory.

Order matters (MP19.1): `tools/migrate/lib/redact.py --tree` rewrites
credential-shaped strings in place first, then gitleaks scans what is left. A
gitleaks finding drops the offending thread file — the secret value itself is
never recorded, only {rootId, channel, rule}.
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

_REPO_ROOT = Path(__file__).resolve().parents[3]

REDACT_CANDIDATES = [
    Path("/opt/memory-archive/redact.py"),  # image layout
    _REPO_ROOT / "tools" / "migrate" / "lib" / "redact.py",  # checkout layout
]

GITLEAKS_CONFIG_CANDIDATES = [
    Path("/opt/memory-archive/gitleaks-sweep.toml"),  # image layout
    _REPO_ROOT / "tools" / "migrate" / "lib" / "gitleaks-sweep.toml",  # checkout layout
]


def _locate(candidates, env):
    override = os.environ.get(env)
    if override:
        return Path(override)
    for candidate in candidates:
        if candidate.exists():
            return candidate
    return None


def redact_tree(directory):
    """Run redact.py in tree mode; returns its {files, redactions} summary."""
    script = _locate(REDACT_CANDIDATES, "MEMORY_ARCHIVE_REDACT")
    if script is None:
        raise RuntimeError("redact.py not found (set MEMORY_ARCHIVE_REDACT)")
    proc = subprocess.run(
        [sys.executable, str(script), "--tree", str(directory)],
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"redact.py --tree failed: {proc.stderr.strip()[-500:]}")
    return json.loads(proc.stdout.strip().splitlines()[-1])


def gitleaks_findings(directory, gitleaks_bin=None):
    """Scan the directory; returns [{file, rule}] with file relative to it.

    gitleaks is mandatory: a missing binary fails the run instead of skipping
    the scan, and the run's high-water mark is not advanced, so the threads are
    retried once the scanner is back.
    """
    binary = (
        gitleaks_bin
        or os.environ.get("MEMORY_ARCHIVE_GITLEAKS_BIN")
        or shutil.which("gitleaks")
    )
    if binary is None:
        raise RuntimeError(
            "gitleaks not found on PATH (set --gitleaks-bin or install it)"
        )
    config = _locate(GITLEAKS_CONFIG_CANDIDATES, "MEMORY_ARCHIVE_GITLEAKS_CONFIG")
    fd, report = tempfile.mkstemp(suffix=".json")
    os.close(fd)
    try:
        cmd = [
            binary,
            "dir",
            str(directory),
            "--no-banner",
            "--exit-code",
            "0",
            "--report-format",
            "json",
            "--report-path",
            report,
        ]
        if config is not None:
            cmd += ["--config", str(config)]
        proc = subprocess.run(cmd, capture_output=True, text=True)
        if proc.returncode != 0:
            raise RuntimeError(f"gitleaks failed: {proc.stderr.strip()[-500:]}")
        # Fail closed: an unreadable report must not read as "no findings".
        # The run fails and the high-water mark stays put, as for a missing
        # binary.
        try:
            findings = json.loads(Path(report).read_text() or "[]")
        except json.JSONDecodeError as exc:
            raise RuntimeError("gitleaks report is not valid JSON") from exc
    finally:
        os.unlink(report)
    out = []
    for finding in findings or []:
        path = Path(finding.get("File", ""))
        if path.is_absolute():
            try:
                path = path.relative_to(directory)
            except ValueError:
                continue
        out.append({"file": path.as_posix(), "rule": finding.get("RuleID", "unknown")})
    return out
