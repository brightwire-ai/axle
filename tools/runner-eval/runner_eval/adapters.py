"""Commands that give a baseline CLI, or the hub, the same card the grader scores.

Nothing here calls a network API unless the operator passes --dispatch and the
environment already holds a URL and a token. The token is never written out.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import time

from .card import card_markdown
from .score import redact, score_worktree

# The baseline sees the card file and nothing else. Flags mirror a headless
# edit session. They are not the hub runner's argv; the card text is the
# shared input. Cost and tokens stay null unless the CLI writes a metrics file.
# Claude's argv is the headless form the runner itself spawns (without the runner's
# disallowed-tools hook). Codex and Cursor are the headless prompt forms used so
# the same card file is the whole input. If a local CLI rejects a flag, run it
# yourself and score the worktree; do not invent a second brief.
BASELINES = {
    "claude": [
        "claude",
        "-p",
        "--permission-mode",
        "acceptEdits",
        "--output-format",
        "text",
        "--append-system-prompt-file",
        "{card}",
        "Carry out the brief in the appended system prompt.",
    ],
    "codex": ["codex", "exec", "{card}"],
    "cursor": ["agent", "-p", "{card}"],
}


def baseline_argv(
    harness: str, card_path: str, last_path: str | None = None
) -> list[str]:
    if harness not in BASELINES:
        raise KeyError(harness)
    last = last_path or os.devnull
    return [
        part.replace("{card}", card_path).replace("{last}", last)
        for part in BASELINES[harness]
    ]


def hub_body(card_id: str) -> dict:
    if not card_id or not str(card_id).strip():
        raise RuntimeError("hub dispatch needs the Planka card id (--card-id)")
    return {"card": str(card_id).strip()}


def write_card(task: dict, dest: str) -> str:
    os.makedirs(dest, exist_ok=True)
    path = os.path.join(dest, "card.md")
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(card_markdown(task))
    return path


def run_baseline(task: dict, harness: str, worktree: str, repo: str) -> dict:
    """Run one baseline CLI in a prepared worktree and score it. Missing binary is an error."""
    binary = BASELINES[harness][0]
    if shutil.which(binary) is None:
        raise RuntimeError(
            f"{binary} is not on PATH; the dry-run prints the argv without running it"
        )
    card = write_card(task, os.path.join(worktree, ".runner-eval"))
    last = os.path.join(worktree, ".runner-eval", "last.txt")
    argv = baseline_argv(harness, card, last)
    env = os.environ.copy()
    # The child must not see a hub token that happens to be in the operator's environment.
    for key in (
        "RUNNER_EVAL_TOKEN",
        "RUNNER_BOOTSTRAP_TOKEN",
        "GH_TOKEN",
        "GITHUB_TOKEN",
    ):
        env.pop(key, None)
    started = time.monotonic()
    proc = subprocess.run(
        argv,
        cwd=worktree,
        env=env,
        text=True,
        capture_output=True,
        timeout=int(task["timeout_seconds"]),
        check=False,
    )
    wall = round(time.monotonic() - started, 3)
    with open(last, "w", encoding="utf-8") as fh:
        fh.write(redact((proc.stdout or "")[-4000:]))
    metrics = {
        "harness": harness,
        "wall_seconds": wall,
        "cost_usd": None,
        "tokens": {},
        "requests": None,
    }
    usage = os.path.join(worktree, ".runner-eval", "usage.json")
    if os.path.isfile(usage):
        with open(usage, encoding="utf-8") as fh:
            extra = json.load(fh)
        if isinstance(extra, dict):
            metrics["cost_usd"] = extra.get("cost_usd")
            metrics["tokens"] = extra.get("tokens") or {}
            metrics["requests"] = extra.get("requests")
    result = score_worktree(task, worktree, repo, metrics)
    result["cli_exit"] = proc.returncode
    return result
