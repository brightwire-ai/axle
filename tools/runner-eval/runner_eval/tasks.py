"""Load and validate the fixed task set. No network and no git history required."""

from __future__ import annotations

import json
import os
import re

TASKS_DIR = os.path.join(os.path.dirname(__file__), "..", "tasks")
SPOKE_BUILD_TASKS_DIR = os.path.join(TASKS_DIR, "spoke-build")

# SF decision 4 per-run budget cap (in force until SF question 14c resets it).
DEFAULT_PER_RUN_BUDGET_CAP_USD = 25.0

REQUIRED = (
    "id",
    "suite",
    "kind",
    "repo",
    "title",
    "brief",
    "owns",
    "verify_prose",
    "grade_mode",
    "budget_usd",
    "timeout_seconds",
)
SUITES = {"cheap", "extended", "spoke-build"}
KINDS = {"replay", "failed-brief", "synthetic"}
GRADES = {"tests", "scope"}
SPOKE_BUILD_TARGETS = {"dashboard", "site", "automation", "app-bundle"}
# First words an earlier change treats as a VERIFY command. Prose must not start with one,
# so a card emitted here still dispatches if that grammar lands.
COMMAND_FIRST = {
    "cd",
    "npm",
    "npx",
    "pnpm",
    "yarn",
    "node",
    "git",
    "gh",
    "curl",
    "wget",
    "make",
    "python",
    "python3",
    "bash",
    "sh",
    "pip",
    "pytest",
}
SECRET_RE = re.compile(
    r"(hub-ops|ghs_[A-Za-z0-9]|ghp_[A-Za-z0-9]|github_pat_|Bearer\s+[A-Za-z0-9._\-]|sk-[A-Za-z0-9]{8,})",
    re.IGNORECASE,
)


def tasks_dir() -> str:
    return os.path.abspath(TASKS_DIR)


def spoke_build_tasks_dir() -> str:
    return os.path.abspath(SPOKE_BUILD_TASKS_DIR)


def load_tasks(directory: str | None = None) -> list[dict]:
    root = directory or tasks_dir()
    out = []
    for name in sorted(os.listdir(root)):
        if not name.endswith(".json"):
            continue
        with open(os.path.join(root, name), encoding="utf-8") as fh:
            out.append(json.load(fh))
    return out


def load_spoke_build_tasks(directory: str | None = None) -> list[dict]:
    root = directory or spoke_build_tasks_dir()
    if not os.path.isdir(root):
        return []
    return load_tasks(root)


def load_all_tasks() -> list[dict]:
    return load_tasks() + load_spoke_build_tasks()


def load_suite_tasks(suite: str) -> list[dict]:
    if suite == "spoke-build":
        return load_spoke_build_tasks()
    return [t for t in load_tasks() if t.get("suite") == suite]


def task_by_id(tasks: list[dict], task_id: str) -> dict:
    for task in tasks:
        if task.get("id") == task_id:
            return task
    raise KeyError(task_id)


def cheap_tasks(tasks: list[dict]) -> list[dict]:
    return [t for t in tasks if t.get("suite") == "cheap"]


def _first_word(line: str) -> str:
    token = line.strip().lstrip("`\"'").split()
    if not token:
        return ""
    return token[0].rstrip("`\"'.,;:").lower()


def validate_task(task: dict) -> list[str]:
    """Return human-readable problems. Empty means the fixture is usable."""
    problems = []
    tid = task.get("id") or "<no id>"
    for key in REQUIRED:
        if key not in task or task[key] in ("", None, [], {}):
            problems.append(f"{tid}: missing {key}")
    if task.get("suite") not in SUITES:
        problems.append(f"{tid}: suite must be cheap, extended, or spoke-build")
    if task.get("kind") not in KINDS:
        problems.append(f"{tid}: kind must be replay, failed-brief, or synthetic")
    if task.get("grade_mode") not in GRADES:
        problems.append(f"{tid}: grade_mode must be tests or scope")
    try:
        budget = float(task.get("budget_usd"))
        timeout = int(task.get("timeout_seconds"))
    except (TypeError, ValueError):
        problems.append(f"{tid}: budget_usd and timeout_seconds must be numbers")
        budget, timeout = 0.0, 0
    if budget <= 0 or budget > 20:
        problems.append(f"{tid}: budget_usd must be within (0, 20]")
    if timeout < 60 or timeout > 3600:
        problems.append(f"{tid}: timeout_seconds must be within [60, 3600]")
    if task.get("suite") == "cheap":
        if budget > 1.5:
            problems.append(f"{tid}: cheap tasks are capped at USD 1.50")
        if timeout > 900:
            problems.append(f"{tid}: cheap tasks are capped at 900 seconds")
        if task.get("grade_mode") != "tests":
            problems.append(f"{tid}: a cheap task needs a test grade")
    if task.get("suite") == "spoke-build":
        if budget > 1.5:
            problems.append(f"{tid}: spoke-build tasks are capped at USD 1.50")
        if timeout > 900:
            problems.append(f"{tid}: spoke-build tasks are capped at 900 seconds")
        if task.get("grade_mode") != "tests":
            problems.append(f"{tid}: a spoke-build task needs a test grade")
        if task.get("target") not in SPOKE_BUILD_TARGETS:
            problems.append(
                f"{tid}: spoke-build task target must be one of {sorted(SPOKE_BUILD_TARGETS)}"
            )
        if task.get("synthetic") is not True:
            problems.append(f"{tid}: spoke-build task must declare synthetic: true")
        fixture = task.get("fixture")
        if not isinstance(fixture, dict) or not all(
            isinstance(fixture.get(k), str) and fixture[k].strip()
            for k in ("base_dir", "gold_dir", "oracle_dir")
        ):
            problems.append(
                f"{tid}: spoke-build task needs fixture.base_dir, fixture.gold_dir, and fixture.oracle_dir"
            )
    if task.get("grade_mode") == "tests":
        for key in ("base", "gold", "oracle_paths", "source_paths", "grade"):
            if not task.get(key):
                problems.append(f"{tid}: test grade needs {key}")
        for label in ("grade", "setup"):
            for step in task.get(label) or []:
                if (
                    not isinstance(step, dict)
                    or not isinstance(step.get("argv"), list)
                    or not step["argv"]
                ):
                    problems.append(f"{tid}: {label} step needs an argv list")
                elif not isinstance(step.get("cwd"), str):
                    problems.append(f"{tid}: {label} step needs cwd")
    owns = task.get("owns") or []
    if not isinstance(owns, list) or not all(isinstance(g, str) and g for g in owns):
        problems.append(f"{tid}: owns must be a list of globs")
    for line in task.get("verify_prose") or []:
        if _first_word(str(line)) in COMMAND_FIRST:
            problems.append(
                f"{tid}: VERIFY prose starts with a command word ({_first_word(str(line))}); "
                "put the argv in grade, not in the card line"
            )
    blob = json.dumps(task)
    if SECRET_RE.search(blob):
        problems.append(f"{tid}: fixture matches a channel name or a token shape")
    return problems


def validate_set(tasks: list[dict]) -> list[str]:
    problems = []
    ids = [t.get("id") for t in tasks]
    if len(ids) != len(set(ids)):
        problems.append("duplicate task id")
    for task in tasks:
        problems.extend(validate_task(task))
    cheap = cheap_tasks(tasks)
    if len(cheap) < 3:
        problems.append("the cheap suite needs at least three replay tasks")
    total = sum(float(t["budget_usd"]) for t in cheap) if cheap else 0
    if total > 4:
        problems.append(f"cheap suite budget sum is USD {total:.2f}; cap is USD 4.00")
    return problems


def validate_spoke_build_set(
    tasks: list[dict],
    *,
    repeats: int = 3,
    per_run_cap_usd: float = DEFAULT_PER_RUN_BUDGET_CAP_USD,
) -> list[str]:
    """Validate synthetic spoke-build eval tasks and confirm paired 3-repeat run fits cap."""
    problems: list[str] = []
    ids = [t.get("id") for t in tasks]
    if len(ids) != len(set(ids)):
        problems.append("duplicate spoke-build task id")
    for task in tasks:
        if task.get("suite") != "spoke-build":
            problems.append(f"{task.get('id') or '<no id>'}: suite must be spoke-build")
        problems.extend(validate_task(task))
    if len(tasks) < 3:
        problems.append("the spoke-build suite needs at least three synthetic tasks")
    single_arm = sum(float(t.get("budget_usd") or 0) for t in tasks)
    paired_total = single_arm * repeats * 2
    if paired_total > per_run_cap_usd:
        problems.append(
            f"spoke-build paired {repeats}-repeat budget is USD {paired_total:.2f}; "
            f"per-run cap is USD {per_run_cap_usd:.2f}"
        )
    return problems
