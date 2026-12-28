"""Runner bot identity slot: the one place that names the public repository's
hub runner GitHub App.

`.github/runner-bot-identity.yml` holds the App's login and, once the App
exists, the numeric user id of its bot account. The DCO check
(`ci/dco_check.py`) and the source-label check (`.github/scripts/pr_labels.py`)
both read it, so the first public pull request fills in one file.

While `bot_user_id` is empty the slot adds nothing: runner commits need
`Signed-off-by`, and a pull request from the runner login gets no `src:hub`
label from the slot. The slot never holds a guessed id.
"""

from __future__ import annotations

import re
from pathlib import Path

SLOT_REL = Path(".github") / "runner-bot-identity.yml"
SLOT_LOGIN = re.compile(r'^app_login: "([A-Za-z0-9][A-Za-z0-9-]*\[bot\])"\s*$')
SLOT_ID = re.compile(r'^bot_user_id: "([0-9]*)"\s*$')


class RunnerSlotError(ValueError):
    """The runner bot identity slot is missing or not in the expected shape."""


def load_runner_slot(path: Path) -> tuple[str, str | None]:
    """Return (app login, noreply email) from the slot; email is None while unfilled."""
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as exc:
        raise RunnerSlotError(
            f"cannot read runner bot identity slot {path}: {exc}"
        ) from exc
    login: str | None = None
    user_id: str | None = None
    for lineno, raw in enumerate(text.splitlines(), 1):
        line = (
            raw.split(" #", 1)[0].rstrip() if not raw.lstrip().startswith("#") else ""
        )
        if not line.strip():
            continue
        m = SLOT_LOGIN.fullmatch(line)
        if m:
            if login is not None:
                raise RunnerSlotError(f"{path}:{lineno}: repeated app_login")
            login = m.group(1)
            continue
        m = SLOT_ID.fullmatch(line)
        if m:
            if user_id is not None:
                raise RunnerSlotError(f"{path}:{lineno}: repeated bot_user_id")
            user_id = m.group(1)
            continue
        raise RunnerSlotError(f"{path}:{lineno}: unrecognized runner bot identity line")
    if login is None or user_id is None:
        raise RunnerSlotError(f"{path}: app_login and bot_user_id are both required")
    if not user_id:
        return login, None
    return login, f"{user_id}+{login}@users.noreply.github.com".lower()
