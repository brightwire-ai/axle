"""Fixtures: an in-memory Mattermost repo with no live DB.

FakeRepo mirrors the db.py query contract (the WHERE clauses of THREADS_SQL
and POSTS_SQL) over plain dicts, so the exporter tests run the real export
path end to end without Postgres.
"""

import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

NOW = 2_000_000_000_000  # fixed epoch ms so the 24 h window is deterministic
HOUR = 60 * 60 * 1000

# A no-findings stand-in for the gitleaks binary, so the pytest container (which
# does not install gitleaks) still runs the real scan code path. The image bakes
# the real binary and its smoke check runs `gitleaks version`.
_NO_FINDINGS_GITLEAKS = """#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
report = None
for i, arg in enumerate(args):
    if arg == "--report-path":
        report = args[i + 1]
open(report if report else "/dev/null", "w").write("[]")
"""


@pytest.fixture(scope="session", autouse=True)
def fake_gitleaks(tmp_path_factory):
    binary = tmp_path_factory.mktemp("bin") / "gitleaks"
    binary.write_text(_NO_FINDINGS_GITLEAKS)
    binary.chmod(0o755)
    old = os.environ.get("MEMORY_ARCHIVE_GITLEAKS_BIN")
    os.environ["MEMORY_ARCHIVE_GITLEAKS_BIN"] = str(binary)
    yield
    if old is None:
        os.environ.pop("MEMORY_ARCHIVE_GITLEAKS_BIN", None)
    else:
        os.environ["MEMORY_ARCHIVE_GITLEAKS_BIN"] = old


class FakeRepo:
    def __init__(self):
        self.threads = []  # select_threads rows
        self.posts = {}  # root_id -> [post dicts] (all posts, any Type/DeleteAt)
        self.members = {}  # channel_id -> [user ids]
        self.agent_ids = set()
        self.bot_ids = set()

    def add_thread(
        self,
        root_id,
        channel_id,
        channel_name,
        channel_type,
        first_create,
        last_create,
        team_name=None,
        deleted_count=0,
    ):
        self.threads.append(
            {
                "root_id": root_id,
                "channel_id": channel_id,
                "channel_name": channel_name,
                "channel_type": channel_type,
                "team_name": team_name,
                "first_create": first_create,
                "last_create": last_create,
                "deleted_count": deleted_count,
            }
        )

    def add_post(
        self,
        root_id,
        id,
        create_at,
        author,
        message="",
        is_bot=False,
        file_names=(),
        type="",
        delete_at=0,
    ):
        self.posts.setdefault(root_id, []).append(
            {
                "id": id,
                "create_at": create_at,
                "author": author,
                "message": message,
                "is_bot": is_bot,
                "file_names": list(file_names),
                "type": type,
                "delete_at": delete_at,
            }
        )

    def select_threads(self, mark_create, mark_root, cutoff, limit):
        rows = [
            t
            for t in self.threads
            if t["last_create"] < cutoff
            and (t["last_create"], t["root_id"]) > (mark_create, mark_root)
        ]
        rows.sort(key=lambda t: (t["last_create"], t["root_id"]))
        return rows[:limit]

    def thread_posts(self, root_id):
        out = [
            dict(p)
            for p in self.posts.get(root_id, [])
            if p.get("type", "") == "" and p.get("delete_at", 0) == 0
        ]
        out.sort(key=lambda p: (p["create_at"], p["id"]))
        return out

    def channel_members(self, channel_ids):
        return {cid: self.members.get(cid, []) for cid in channel_ids}

    def agent_user_ids(self, usernames):
        return sorted(self.agent_ids)

    def bot_user_ids(self):
        return sorted(self.bot_ids)


def public_thread():
    """A closed town-square thread: root post, two replies, one deleted post."""
    repo = FakeRepo()
    repo.add_thread(
        "root1",
        "ch1",
        "town-square",
        "O",
        first_create=NOW - 30 * HOUR,
        last_create=NOW - 26 * HOUR,
        team_name="core",
        deleted_count=1,
    )
    repo.add_post(
        "root1",
        "p1",
        NOW - 30 * HOUR,
        "Casey Roth",
        message="shall we move the archive job to Sunday?",
    )
    repo.add_post(
        "root1",
        "p2",
        NOW - 28 * HOUR,
        "Mara Voss",
        message="yes, Sunday 04:00 UTC works",
    )
    repo.add_post(
        "root1",
        "p3",
        NOW - 26 * HOUR,
        "hub-bot",
        message="noted, filing that",
        is_bot=True,
        file_names=["schedule.ics"],
    )
    repo.add_post(
        "root1",
        "p4",
        NOW - 27 * HOUR,
        "Casey Roth",
        message="this one was deleted",
        delete_at=NOW - 5 * HOUR,
    )
    return repo


def dm_thread(channel_name, member_ids):
    repo = FakeRepo()
    repo.add_thread(
        "rootdm",
        "chdm",
        channel_name,
        "D",
        first_create=NOW - 30 * HOUR,
        last_create=NOW - 26 * HOUR,
    )
    repo.add_post(
        "rootdm",
        "p1",
        NOW - 30 * HOUR,
        "Casey Roth",
        message="can you check the invoice?",
    )
    repo.add_post("rootdm", "p2", NOW - 26 * HOUR, "Mara Voss", message="on it")
    repo.members["chdm"] = list(member_ids)
    return repo
