"""Hidden-test grading for coding tasks (salvaged from the legacy `tracks/private_pr/grade.py`).

Pass or fail is decided only by running the task's test command after the hidden test files are
applied on top of the candidate's tree. No LLM judge. Runners cover the four test shapes seen in
axle's merged PRs (chart shell suites, Node `node --test`, vitest, pytest) plus `custom` argv.

The child environment is scrubbed of anything that looks like a credential so a hidden test can never
reach a real provider or cluster by accident.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import time
from collections.abc import Mapping, Sequence
from dataclasses import asdict, dataclass, field
from pathlib import Path

__all__ = [
    "GradeResult",
    "RUNNERS",
    "apply_hidden_tests",
    "run_tests",
    "test_command_for",
]

_SECRET_MARKERS = (
    "API_KEY",
    "TOKEN",
    "PASSWORD",
    "SECRET",
    "KUBECONFIG",
    "CLOUDSDK",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "AWS_",
)

RUNNERS: dict[str, list[str]] = {
    "pytest": [
        sys.executable,
        "-m",
        "pytest",
        "-q",
        "--tb=short",
        "-p",
        "no:cacheprovider",
    ],
    "node-test": ["npm", "test", "--silent"],
    "vitest": ["npx", "vitest", "run", "--reporter=dot"],
    "chart-sh": ["bash", "tests/run.sh"],
}


@dataclass
class GradeResult:
    ok: bool
    returncode: int
    elapsed_s: float
    command: list[str]
    cwd: str
    stdout_tail: str = ""
    stderr_tail: str = ""
    applied: list[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        return asdict(self)


def test_command_for(runner: str, test_paths: Sequence[str] = ()) -> list[str]:
    if runner == "custom":
        raise ValueError("custom runner needs an explicit test_command")
    try:
        base = list(RUNNERS[runner])
    except KeyError as exc:
        raise ValueError(
            f"unknown runner {runner!r}; known: {sorted(RUNNERS)} and custom"
        ) from exc
    if runner == "pytest":
        base += [str(p) for p in test_paths]
    return base


def apply_hidden_tests(
    solution_tree: str | Path, workspace: str | Path, test_paths: Sequence[str]
) -> list[str]:
    """Copy each hidden test file from the solution tree into the workspace (overwriting). Returns the
    paths applied. A missing source file is an error: the task manifest is wrong, not the candidate."""
    src = Path(solution_tree).resolve()
    ws = Path(workspace).resolve()
    applied: list[str] = []
    for rel in test_paths:
        s = src / rel
        if not s.is_file():
            raise FileNotFoundError(f"hidden test missing in solution tree: {rel}")
        d = ws / rel
        d.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(s, d)
        applied.append(rel)
    return applied


def _scrubbed_env(extra: Mapping[str, str] | None = None) -> dict[str, str]:
    env = {
        k: v
        for k, v in os.environ.items()
        if not any(m in k.upper() for m in _SECRET_MARKERS)
    }
    env.setdefault("PYTHONDONTWRITEBYTECODE", "1")
    env.setdefault("CI", "1")
    env["GIT_TERMINAL_PROMPT"] = "0"
    if extra:
        env.update(extra)
    return env


def _tail(s: str, n: int = 4000) -> str:
    return s[-n:] if len(s) > n else s


def run_tests(
    workspace: str | Path,
    command: Sequence[str],
    *,
    cwd: str | None = None,
    timeout: float = 600.0,
    env: Mapping[str, str] | None = None,
    applied: Sequence[str] = (),
) -> GradeResult:
    ws = Path(workspace).resolve()
    run_dir = (ws / cwd).resolve() if cwd else ws
    cmd = [str(c) for c in command]
    if not run_dir.is_dir():
        return GradeResult(
            False,
            127,
            0.0,
            cmd,
            str(run_dir),
            stderr_tail=f"cwd missing: {run_dir}",
            applied=list(applied),
        )
    if not cmd:
        return GradeResult(
            False,
            2,
            0.0,
            cmd,
            str(run_dir),
            stderr_tail="empty test command",
            applied=list(applied),
        )
    t0 = time.time()
    try:
        proc = subprocess.run(
            cmd,
            cwd=str(run_dir),
            capture_output=True,
            text=True,
            timeout=timeout,
            env=_scrubbed_env(env),
        )
        return GradeResult(
            proc.returncode == 0,
            proc.returncode,
            round(time.time() - t0, 3),
            cmd,
            str(run_dir),
            _tail(proc.stdout or ""),
            _tail(proc.stderr or ""),
            list(applied),
        )
    except subprocess.TimeoutExpired as e:
        out = (
            e.stdout.decode("utf-8", "replace")
            if isinstance(e.stdout, bytes)
            else (e.stdout or "")
        )
        err = (
            e.stderr.decode("utf-8", "replace")
            if isinstance(e.stderr, bytes)
            else (e.stderr or "")
        )
        return GradeResult(
            False,
            124,
            round(time.time() - t0, 3),
            cmd,
            str(run_dir),
            _tail(out),
            _tail((err + f"\ntimeout after {timeout}s").strip()),
            list(applied),
        )
    except FileNotFoundError as e:
        return GradeResult(
            False,
            127,
            round(time.time() - t0, 3),
            cmd,
            str(run_dir),
            stderr_tail=str(e),
            applied=list(applied),
        )
