"""Sealed worktrees for coding tasks (salvaged from the legacy `tracks/private_pr/seal.py`).

`create_sealed_worktree` exports the tree of `base_ref` (the commit before the solution landed) from a
donor repository into a fresh repository with one orphan commit, so the working tree matches the
pre-solution state and the solution commit is not reachable, not present in the object database and
not named in any reflog. A coder running inside the sealed tree cannot `git show` the answer.

Rejected alternatives: `git worktree add --detach` shares the donor object DB (solution reachable);
a shallow clone of a remote that already contains the merge tip can be deepened.
"""

from __future__ import annotations

import io
import os
import shutil
import subprocess
import tarfile
from dataclasses import dataclass
from pathlib import Path

__all__ = ["SealedWorkspace", "SealError", "create_sealed_worktree", "verify_seal"]


class SealError(RuntimeError):
    pass


@dataclass(frozen=True)
class SealedWorkspace:
    path: str
    base_ref: str
    synthetic_commit: str
    solution_ref: str | None = None


def _run(
    cmd: list[str],
    *,
    cwd: str | Path | None = None,
    check: bool = True,
    text: bool = True,
) -> subprocess.CompletedProcess:
    return subprocess.run(
        cmd,
        cwd=str(cwd) if cwd is not None else None,
        check=check,
        capture_output=True,
        text=text,
    )


def _resolve_commit(repo: Path, ref: str) -> str:
    proc = _run(
        ["git", "rev-parse", "--verify", f"{ref}^{{commit}}"], cwd=repo, check=False
    )
    if proc.returncode != 0:
        raise SealError(
            f"cannot resolve ref {ref!r} in {repo}: {proc.stderr or proc.stdout}"
        )
    return proc.stdout.strip()


def create_sealed_worktree(
    src_repo: str | Path,
    base_ref: str,
    dest_dir: str | Path,
    *,
    solution_ref: str | None = None,
    overwrite: bool = False,
) -> SealedWorkspace:
    src = Path(src_repo).resolve()
    dest = Path(dest_dir).resolve()
    if _run(["git", "rev-parse", "--git-dir"], cwd=src, check=False).returncode != 0:
        raise SealError(f"not a git repository: {src}")
    base_sha = _resolve_commit(src, base_ref)
    sol_sha = _resolve_commit(src, solution_ref) if solution_ref else None
    if sol_sha == base_sha:
        raise SealError("solution_ref resolves to the same commit as base_ref")

    if dest.exists():
        if not overwrite:
            raise SealError(
                f"destination exists: {dest} (pass overwrite=True to replace it)"
            )
        if dest.is_dir():
            shutil.rmtree(dest)
        else:
            dest.unlink()
    dest.mkdir(parents=True)

    arch = _run(
        ["git", "archive", "--format=tar", base_sha], cwd=src, check=False, text=False
    )
    if arch.returncode != 0:
        raise SealError(
            f"git archive failed for {base_sha}: {(arch.stderr or b'').decode('utf-8', 'replace')}"
        )
    with tarfile.open(fileobj=io.BytesIO(arch.stdout), mode="r:") as tf:
        try:
            tf.extractall(path=dest, filter="data")
        except TypeError:  # Python < 3.12 has no filter argument
            tf.extractall(path=dest)

    _run(["git", "init", "-q"], cwd=dest)
    _run(["git", "config", "user.email", "seal@modeleval.local"], cwd=dest)
    _run(["git", "config", "user.name", "modeleval seal"], cwd=dest)
    _run(["git", "checkout", "-q", "--orphan", "sealed-base"], cwd=dest)
    _run(["git", "add", "-A"], cwd=dest)
    if _run(["git", "status", "--porcelain"], cwd=dest).stdout.strip():
        _run(["git", "commit", "-q", "-m", f"sealed base: {base_sha}"], cwd=dest)
    else:
        _run(
            [
                "git",
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                f"sealed base (empty): {base_sha}",
            ],
            cwd=dest,
        )
    synthetic = _run(["git", "rev-parse", "HEAD"], cwd=dest).stdout.strip()

    _run(["git", "reflog", "expire", "--expire=now", "--all"], cwd=dest, check=False)
    _run(["git", "gc", "--prune=now", "--quiet"], cwd=dest, check=False)
    for rel in (("logs",), ("objects", "info", "alternates"), ("refs", "remotes")):
        p = dest.joinpath(".git", *rel)
        if p.is_dir():
            shutil.rmtree(p)
        elif p.exists():
            p.unlink()

    if sol_sha:
        fails = verify_seal(dest, sol_sha)
        if fails:
            raise SealError(f"post-create verify_seal failed: {fails}")
    return SealedWorkspace(
        path=str(dest),
        base_ref=base_sha,
        synthetic_commit=synthetic,
        solution_ref=sol_sha,
    )


def _sha_listed(sol: str, listed: set[str]) -> str | None:
    if sol in listed:
        return sol
    if len(sol) < 7:
        return None
    for c in listed:
        if c.startswith(sol) or sol.startswith(c):
            return c
    return None


def verify_seal(workspace_dir: str | Path, solution_ref: str) -> list[str]:
    """Failures (empty means sealed): solution unreachable, absent from the object DB, absent from reflogs."""
    ws = Path(workspace_dir).resolve()
    sol = solution_ref.strip()
    failures: list[str] = []
    if not (ws / ".git").exists():
        return failures  # no git at all is a hard seal
    listed = {
        line.strip()
        for line in _run(
            ["git", "rev-list", "--all"], cwd=ws, check=False
        ).stdout.splitlines()
        if line.strip()
    }
    hit = _sha_listed(sol, listed)
    if hit:
        failures.append(f"solution_ref reachable via rev-list --all ({hit})")
    if _run(["git", "cat-file", "-t", sol], cwd=ws, check=False).returncode == 0:
        failures.append("git cat-file -t solution_ref succeeded (object present)")
    logs = ws / ".git" / "logs"
    if logs.exists():
        found = False
        for root, _dirs, files in os.walk(logs):
            for name in files:
                try:
                    if sol[:7] in (Path(root) / name).read_text(
                        encoding="utf-8", errors="replace"
                    ):
                        found = True
                except OSError:
                    continue
        failures.append(
            ".git/logs contains solution_ref"
            if found
            else ".git/logs directory still present"
        )
    return failures
