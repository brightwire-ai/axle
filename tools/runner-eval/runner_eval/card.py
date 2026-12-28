"""Card markdown in the shape runners_create parses: BRIEF, SCOPE, VERIFY, BUDGET."""

from __future__ import annotations


def card_markdown(task: dict) -> str:
    owns = "\n".join(f"- {glob}" for glob in task["owns"])
    verify = "\n".join(f"- {line}" for line in task["verify_prose"])
    base = task.get("base") or task.get("base_ref") or "main"
    lines = [
        "## BRIEF",
        task["brief"].strip(),
        "",
        "Do not commit, push, or open a pull request. Stay inside the SCOPE paths. The grader runs the checks.",
        "",
        "## SCOPE",
        f"repo: {task['repo']}",
        f"base: {base}",
    ]
    if task.get("branch"):
        lines.append(f"branch: {task['branch']}")
    lines.extend(
        [
            "owns:",
            owns,
            "",
            "## VERIFY",
            verify,
            "",
            "## BUDGET",
            f"budget_usd: {task['budget_usd']}",
            f"timeout_seconds: {task['timeout_seconds']}",
            "tier: budget",
            "runner: coding",
            "",
        ]
    )
    return "\n".join(lines)
