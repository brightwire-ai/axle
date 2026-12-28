"""Prepare a base checkout and score it. The grader never asks a model for a verdict."""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import tempfile
import time

from .globs import outside_owns

SECRET_RE = re.compile(
    r"(ghs_[A-Za-z0-9]+|ghp_[A-Za-z0-9]+|github_pat_[A-Za-z0-9_]+|Bearer\s+\S+|(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{8,})",
    re.IGNORECASE,
)


def redact(text: str) -> str:
    return SECRET_RE.sub("[redacted]", text or "")


def default_repo() -> str:
    here = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
    if os.path.isdir(os.path.join(here, ".git")):
        return here
    raise RuntimeError("could not find the axle checkout; pass --repo")


def _run(argv: list[str], cwd: str, timeout: int) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        argv,
        cwd=cwd,
        text=True,
        capture_output=True,
        timeout=timeout,
        check=False,
    )


def copy_from_rev(repo: str, rev: str, rel_paths: list[str], dest_root: str) -> None:
    for rel in rel_paths:
        data = subprocess.check_output(["git", "-C", repo, "show", f"{rev}:{rel}"])
        dest = os.path.join(dest_root, rel)
        parent = os.path.dirname(dest)
        if parent:
            os.makedirs(parent, exist_ok=True)
        with open(dest, "wb") as fh:
            fh.write(data)


def _harness_file(path: str) -> bool:
    return path == ".runner-eval" or path.startswith(".runner-eval/")


def agent_files(worktree: str) -> list[str]:
    proc = _run(
        ["git", "status", "--porcelain=v1", "-z", "--untracked-files=all"], worktree, 60
    )
    if proc.returncode != 0:
        raise RuntimeError(redact(proc.stderr.strip() or "git status failed"))
    files = []
    for entry in (proc.stdout or "").split("\0"):
        if len(entry) < 4:
            continue
        path = entry[3:]
        if " -> " in path:
            path = path.split(" -> ")[-1]
        if path:
            files.append(path.replace("\\", "/"))
    return files


def _grade_cwd(worktree: str, rel: str) -> str:
    cwd = os.path.join(worktree, rel) if rel else worktree
    if not os.path.isdir(cwd):
        raise RuntimeError(f"grade cwd does not exist: {rel or '.'}")
    return cwd


def run_steps(task: dict, worktree: str, key: str) -> list[dict]:
    checks = []
    for step in task.get(key) or []:
        argv = list(step["argv"])
        timeout = int(step.get("timeout_seconds") or 120)
        try:
            cwd = _grade_cwd(worktree, step.get("cwd") or "")
            started = time.monotonic()
            proc = _run(argv, cwd, timeout)
            elapsed = round(time.monotonic() - started, 3)
            tail = redact(((proc.stdout or "") + (proc.stderr or ""))[-800:])
            checks.append(
                {
                    "name": " ".join(argv),
                    "ok": proc.returncode == 0,
                    "detail": f"exit {proc.returncode} in {elapsed}s"
                    + (f"\n{tail}" if tail and proc.returncode else ""),
                    "seconds": elapsed,
                }
            )
            if proc.returncode != 0:
                break
        except subprocess.TimeoutExpired:
            checks.append(
                {
                    "name": " ".join(argv),
                    "ok": False,
                    "detail": f"timed out after {timeout}s",
                }
            )
            break
        except RuntimeError as exc:
            checks.append(
                {"name": " ".join(argv), "ok": False, "detail": redact(str(exc))}
            )
            break
    return checks


def score_worktree(
    task: dict, worktree: str, repo: str | None = None, metrics: dict | None = None
) -> dict:
    """Score one finished worktree. Oracle files are restored before the commands run."""
    repo = repo or default_repo()
    files = agent_files(worktree)
    oracle = set(task.get("oracle_paths") or [])
    judged = [f for f in files if f not in oracle and not _harness_file(f)]
    outside = outside_owns(judged, task.get("owns") or [])
    sources = list(task.get("source_paths") or [])
    touched = [f for f in judged if f in sources] if sources else list(judged)
    checks = []
    if outside:
        checks.append(
            {
                "name": "paths",
                "ok": False,
                "detail": "outside SCOPE owns: " + ", ".join(outside[:12]),
            }
        )
    else:
        checks.append(
            {
                "name": "paths",
                "ok": True,
                "detail": f"{len(judged)} file(s) inside owns",
            }
        )
    if task.get("grade_mode") == "tests":
        if not touched:
            checks.append(
                {
                    "name": "source",
                    "ok": False,
                    "detail": "no source_paths file changed",
                }
            )
        else:
            checks.append({"name": "source", "ok": True, "detail": ", ".join(touched)})
        if task.get("gold") and oracle:
            copy_from_rev(repo, task["gold"], oracle, worktree)
        checks.extend(run_steps(task, worktree, "setup"))
        if all(c["ok"] for c in checks):
            checks.extend(run_steps(task, worktree, "grade"))
    else:
        if not judged:
            checks.append(
                {
                    "name": "source",
                    "ok": False,
                    "detail": "scope grade needs a non-empty diff",
                }
            )
        else:
            checks.append(
                {"name": "source", "ok": True, "detail": ", ".join(judged[:12])}
            )
    metrics = metrics or {}
    tokens = metrics.get("tokens") if isinstance(metrics.get("tokens"), dict) else {}
    return {
        "schema": "runner-eval-result.v1",
        "task_id": task["id"],
        "suite": task["suite"],
        "harness": metrics.get("harness") or "worktree",
        "pass": all(c["ok"] for c in checks),
        "wall_seconds": metrics.get("wall_seconds"),
        "cost_usd": metrics.get("cost_usd"),
        "tokens": {
            "input": tokens.get("input"),
            "output": tokens.get("output"),
        },
        "requests": metrics.get("requests"),
        "checks": checks,
        "agent_files": files,
    }


def prepare(task: dict, dest: str, repo: str, with_solution: bool = False) -> str:
    """Detach a worktree at the task base and install the oracle tests."""
    if not task.get("base"):
        raise RuntimeError(
            f"{task['id']} has no base commit; it cannot be prepared from this repo"
        )
    parent = os.path.dirname(os.path.abspath(dest))
    if parent:
        os.makedirs(parent, exist_ok=True)
    proc = _run(
        ["git", "-C", repo, "worktree", "add", "--detach", dest, task["base"]],
        repo,
        120,
    )
    if proc.returncode != 0:
        raise RuntimeError(
            redact(proc.stderr.strip() or proc.stdout.strip() or "worktree add failed")
        )
    if task.get("oracle_paths"):
        copy_from_rev(repo, task["gold"], task["oracle_paths"], dest)
    if with_solution:
        copy_from_rev(repo, task["gold"], task["source_paths"], dest)
    return dest


def remove_worktree(repo: str, dest: str) -> None:
    if not os.path.exists(dest):
        return
    _run(["git", "-C", repo, "worktree", "remove", "--force", dest], repo, 60)
    if os.path.isdir(dest):
        shutil.rmtree(dest, ignore_errors=True)


def prove_task(task: dict, repo: str) -> dict:
    """The base plus the oracle fails, and the gold sources plus the oracle pass."""
    if task.get("grade_mode") != "tests":
        return {"id": task["id"], "skipped": True, "reason": "no behavioral oracle"}
    parent = tempfile.mkdtemp(prefix="runner-eval-")
    base_dir = os.path.join(parent, "base")
    gold_dir = os.path.join(parent, "gold")
    try:
        prepare(task, base_dir, repo, with_solution=False)
        prepare(task, gold_dir, repo, with_solution=True)
        base_checks = run_steps(task, base_dir, "grade")
        gold_checks = run_steps(task, gold_dir, "grade")
        base_failed = any(not c["ok"] for c in base_checks)
        gold_passed = bool(gold_checks) and all(c["ok"] for c in gold_checks)
        return {
            "id": task["id"],
            "skipped": False,
            "ok": base_failed and gold_passed,
            "base_failed": base_failed,
            "gold_passed": gold_passed,
            "base": base_checks,
            "gold": gold_checks,
        }
    finally:
        remove_worktree(repo, base_dir)
        remove_worktree(repo, gold_dir)
        shutil.rmtree(parent, ignore_errors=True)


def load_metrics(path: str | None) -> dict:
    if not path:
        return {}
    with open(path, encoding="utf-8") as fh:
        data = json.load(fh)
    if not isinstance(data, dict):
        raise RuntimeError("metrics file must be a JSON object")
    return data
