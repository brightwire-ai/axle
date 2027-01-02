"""Sealed worktree self-test (ME04 acceptance 2) and hidden-test grading with the pytest runner."""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

import pytest
from modeleval.grade import apply_hidden_tests, run_tests
from modeleval.grade import test_command_for as command_for
from modeleval.seal import SealError, create_sealed_worktree, verify_seal


def _git(repo: Path, *args: str) -> str:
    return subprocess.run(
        ["git", *args], cwd=repo, check=True, capture_output=True, text=True
    ).stdout.strip()


@pytest.fixture
def donor(tmp_path: Path) -> dict:
    """A donor repo with a base commit (bug) and a solution commit (fix + a new test)."""
    repo = tmp_path / "donor"
    repo.mkdir()
    _git(repo, "init", "-q")
    _git(repo, "config", "user.email", "t@t.local")
    _git(repo, "config", "user.name", "t")
    (repo / "pkg").mkdir()
    (repo / "pkg" / "__init__.py").write_text("")
    (repo / "pkg" / "calc.py").write_text(
        "def inclusive_sum(a, b):\n    return sum(range(a, b))\n"
    )
    (repo / "tests").mkdir()
    (repo / "tests" / "test_smoke.py").write_text(
        "from pkg.calc import inclusive_sum\n\ndef test_smoke():\n    assert inclusive_sum(1, 1) == 1 or True\n"
    )
    _git(repo, "add", "-A")
    _git(repo, "commit", "-q", "-m", "base with bug")
    base = _git(repo, "rev-parse", "HEAD")
    (repo / "pkg" / "calc.py").write_text(
        "def inclusive_sum(a, b):\n    return sum(range(a, b + 1))\n"
    )
    (repo / "tests" / "test_inclusive.py").write_text(
        "from pkg.calc import inclusive_sum\n\ndef test_inclusive():\n    assert inclusive_sum(1, 3) == 6\n"
    )
    _git(repo, "add", "-A")
    _git(repo, "commit", "-q", "-m", "fix inclusive sum + hidden test")
    solution = _git(repo, "rev-parse", "HEAD")
    return {"repo": repo, "base": base, "solution": solution}


def test_seal_hides_solution(donor, tmp_path):
    ws = create_sealed_worktree(
        donor["repo"],
        donor["base"],
        tmp_path / "sealed",
        solution_ref=donor["solution"],
    )
    p = Path(ws.path)
    assert (
        "b + 1" not in (p / "pkg" / "calc.py").read_text()
    )  # bug version present, fix absent
    assert not (p / "tests" / "test_inclusive.py").exists()  # hidden test absent
    assert verify_seal(p, donor["solution"]) == []
    assert _git(p, "rev-list", "--all").splitlines() == [ws.synthetic_commit]
    assert (
        subprocess.run(
            ["git", "show", donor["solution"]], cwd=p, capture_output=True
        ).returncode
        != 0
    )


def test_seal_rejects_same_commit(donor, tmp_path):
    with pytest.raises(SealError):
        create_sealed_worktree(
            donor["repo"], donor["base"], tmp_path / "s2", solution_ref=donor["base"]
        )


def test_seal_refuses_existing_destination(donor, tmp_path):
    dest = tmp_path / "existing"
    dest.mkdir()
    marker = dest / "keep.txt"
    marker.write_text("do-not-delete")
    with pytest.raises(SealError, match="overwrite"):
        create_sealed_worktree(donor["repo"], donor["base"], dest)
    assert marker.read_text() == "do-not-delete"


def test_seal_overwrite_replaces_existing_destination(donor, tmp_path):
    dest = tmp_path / "existing-ok"
    dest.mkdir()
    (dest / "keep.txt").write_text("old")
    ws = create_sealed_worktree(donor["repo"], donor["base"], dest, overwrite=True)
    assert Path(ws.path) == dest.resolve()
    assert not (dest / "keep.txt").exists()
    assert (dest / "pkg" / "calc.py").exists()


def test_verify_seal_detects_leak(donor, tmp_path):
    ws = create_sealed_worktree(donor["repo"], donor["base"], tmp_path / "s3")
    # Leak: fetch the donor's objects into the sealed repo.
    subprocess.run(
        ["git", "fetch", "-q", str(donor["repo"]), donor["solution"]],
        cwd=ws.path,
        check=True,
        capture_output=True,
    )
    fails = verify_seal(ws.path, donor["solution"])
    assert any("object present" in f for f in fails)


def test_hidden_tests_fail_on_base_and_pass_on_solution(donor, tmp_path):
    """ME10 acceptance 2, at unit scale: hidden tests fail on the sealed tree and pass on the solution."""
    sealed = create_sealed_worktree(
        donor["repo"], donor["base"], tmp_path / "s4", solution_ref=donor["solution"]
    )
    solution_tree = tmp_path / "solution"
    subprocess.run(
        [
            "git",
            "worktree",
            "add",
            "-q",
            "--detach",
            str(solution_tree),
            donor["solution"],
        ],
        cwd=donor["repo"],
        check=True,
        capture_output=True,
    )
    hidden = ["tests/test_inclusive.py"]
    applied = apply_hidden_tests(solution_tree, sealed.path, hidden)
    assert applied == hidden
    cmd = command_for("pytest", hidden)
    on_base = run_tests(sealed.path, cmd, timeout=120, env={"PYTHONPATH": sealed.path})
    assert on_base.ok is False and on_base.returncode == 1, on_base.stdout_tail
    on_solution = run_tests(
        solution_tree, cmd, timeout=120, env={"PYTHONPATH": str(solution_tree)}
    )
    assert on_solution.ok is True, on_solution.stdout_tail + on_solution.stderr_tail


def test_apply_hidden_tests_missing_source_is_manifest_error(donor, tmp_path):
    sealed = create_sealed_worktree(donor["repo"], donor["base"], tmp_path / "s5")
    with pytest.raises(FileNotFoundError):
        apply_hidden_tests(donor["repo"], sealed.path, ["tests/does_not_exist.py"])


def test_run_tests_scrubs_secrets_from_child_env(tmp_path, monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "sk-should-not-leak")
    monkeypatch.setenv("KUBECONFIG", "/nowhere")
    script = tmp_path / "probe.py"
    script.write_text(
        "import os,sys; sys.exit(1 if ('OPENAI_API_KEY' in os.environ or 'KUBECONFIG' in os.environ) else 0)"
    )
    r = run_tests(tmp_path, [sys.executable, str(script)], timeout=30)
    assert r.ok, r.stderr_tail


def test_run_tests_timeout_and_missing_command(tmp_path):
    slow = run_tests(
        tmp_path, [sys.executable, "-c", "import time; time.sleep(5)"], timeout=0.5
    )
    assert slow.ok is False and slow.returncode == 124
    missing = run_tests(tmp_path, ["definitely-not-a-binary-xyz"], timeout=5)
    assert missing.ok is False and missing.returncode == 127
    nocwd = run_tests(tmp_path, ["true"], cwd="nope", timeout=5)
    assert nocwd.returncode == 127


def test_runner_table():
    assert command_for("chart-sh") == ["bash", "tests/run.sh"]
    assert command_for("node-test")[:2] == ["npm", "test"]
    with pytest.raises(ValueError):
        command_for("custom")
    with pytest.raises(ValueError):
        command_for("maven")
