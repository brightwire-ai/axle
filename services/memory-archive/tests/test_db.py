"""The connection is read-only, and the repo only ever issues SELECTs.

Both properties are asserted against fake connections, so no Postgres and no
psycopg install is needed to run the suite.
"""

from conftest import NOW
from memory_archive.db import READ_ONLY_SET, MattermostRepo, open_connection

DSN = "postgresql://hub-chat-db.internal:5432/mattermost?sslmode=require&connect_timeout=5"


class FakeCursor:
    def __init__(self, log):
        self._log = log
        self.description = []

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def execute(self, sql, params=None):
        self._log.append(sql)
        self.description = [type("Col", (), {"name": "root_id"})()]
        return None

    def fetchall(self):
        return []


class FakeConnection:
    def __init__(self, log):
        self._log = log
        self.autocommit = False

    def execute(self, sql):
        self._log.append(sql)

    def cursor(self):
        return FakeCursor(self._log)

    def close(self):
        pass


def test_open_connection_forces_read_only_on_the_server():
    log = []
    captured = {}

    def fake_connect(dsn, options):
        captured["dsn"], captured["options"] = dsn, options
        return FakeConnection(log)

    conn = open_connection(DSN, connect=fake_connect)
    # the DSN (with its sslmode / connect_timeout params) reaches psycopg untouched
    assert captured["dsn"] == DSN
    # read-only is requested twice: server-side at connect, and as a session SET
    assert "default_transaction_read_only=on" in captured["options"]
    assert conn.autocommit is True
    assert log[0] == READ_ONLY_SET


def test_repo_only_ever_issues_selects():
    log = []
    conn = open_connection(DSN, connect=lambda dsn, options: FakeConnection(log))
    repo = MattermostRepo(conn)
    repo.select_threads(0, "", NOW, 10)
    repo.thread_posts("root1")
    repo.channel_members(["ch1"])
    repo.agent_user_ids(["hub-admin-assistant"])
    repo.bot_user_ids()

    statements = [sql.strip() for sql in log if sql != READ_ONLY_SET]
    assert statements  # the repo really ran its queries
    for sql in statements:
        first = sql.split(None, 1)[0].upper()
        assert first in ("SELECT", "WITH"), sql[:60]
