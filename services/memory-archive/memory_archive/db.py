"""Read-only access to the Mattermost Postgres database.

The DSN arrives the way Secret `hub-chat-db` key `MM_CONFIG` holds it: a
postgres URL, possibly with `sslmode` / `connect_timeout` query params. It is
passed to psycopg unchanged; read-only is forced twice (server-side `options`
at connect, plus an explicit `SET` once the session is open) so no code path
can write. Every statement below is a SELECT: the Mattermost REST API is never
contacted because it hides posts before the Entry cap cutoff.
"""

THREADS_SQL = """
WITH thread_posts AS (
    SELECT COALESCE(NULLIF(p.RootId, ''), p.Id) AS root_id, p.CreateAt
    FROM posts p
    WHERE p.Type = '' AND p.DeleteAt = 0
), threads AS (
    SELECT root_id, MIN(CreateAt) AS first_create, MAX(CreateAt) AS last_create
    FROM thread_posts
    GROUP BY root_id
), deleted_counts AS (
    SELECT COALESCE(NULLIF(p.RootId, ''), p.Id) AS root_id, COUNT(*) AS deleted_count
    FROM posts p
    WHERE p.DeleteAt > 0
    GROUP BY root_id
)
SELECT t.root_id, t.first_create, t.last_create,
       COALESCE(d.deleted_count, 0) AS deleted_count,
       ch.Id AS channel_id, ch.Name AS channel_name, ch.Type AS channel_type,
       tm.Name AS team_name
FROM threads t
JOIN posts root ON root.Id = t.root_id
JOIN channels ch ON ch.Id = root.ChannelId AND ch.DeleteAt = 0
LEFT JOIN teams tm ON tm.Id = ch.TeamId
LEFT JOIN deleted_counts d ON d.root_id = t.root_id
WHERE t.last_create < %(cutoff)s
  AND (t.last_create, t.root_id) > (%(mark_create)s, %(mark_root)s)
ORDER BY t.last_create, t.root_id
LIMIT %(limit)s
"""

POSTS_SQL = """
SELECT p.Id AS id, p.CreateAt AS create_at,
       COALESCE(NULLIF(u.DisplayName, ''), u.Username) AS author,
       (b.UserId IS NOT NULL) AS is_bot,
       p.Message AS message,
       COALESCE((SELECT array_agg(fi.Name ORDER BY fi.Name)
                 FROM fileinfo fi
                 WHERE fi.PostId = p.Id AND fi.DeleteAt = 0),
                ARRAY[]::text[]) AS file_names
FROM posts p
JOIN users u ON u.Id = p.UserId
LEFT JOIN bots b ON b.UserId = p.UserId
WHERE (p.Id = %(root_id)s OR p.RootId = %(root_id)s)
  AND p.Type = '' AND p.DeleteAt = 0
ORDER BY p.CreateAt, p.Id
"""

MEMBERS_SQL = """
SELECT ChannelId AS channel_id, UserId AS user_id
FROM channelmembers
WHERE ChannelId = ANY(%(channel_ids)s)
"""

AGENT_USERS_SQL = """
SELECT Id AS user_id FROM users WHERE Username = ANY(%(usernames)s)
"""

BOTS_SQL = """
SELECT UserId AS user_id FROM bots
"""

READ_ONLY_SET = "SET default_transaction_read_only = on"


def _psycopg_connect(dsn, options):
    import psycopg

    return psycopg.connect(dsn, options=options)


def open_connection(dsn, connect=None):
    """Open a session that the server keeps read-only for its whole lifetime."""
    connect = connect or _psycopg_connect
    conn = connect(dsn, options="-c default_transaction_read_only=on")
    conn.autocommit = True
    conn.execute(READ_ONLY_SET)
    return conn


class MattermostRepo:
    def __init__(self, conn):
        self._conn = conn

    def _rows(self, sql, params=None):
        with self._conn.cursor() as cur:
            cur.execute(sql, params)
            cols = [d.name for d in cur.description]
            return [dict(zip(cols, row, strict=False)) for row in cur.fetchall()]

    def select_threads(self, mark_create, mark_root, cutoff_ms, limit):
        """Threads whose last activity is older than the 24 h cutoff and newer
        than the (last_create, root_id) high-water mark, oldest first."""
        return self._rows(
            THREADS_SQL,
            {
                "mark_create": mark_create,
                "mark_root": mark_root,
                "cutoff": cutoff_ms,
                "limit": limit,
            },
        )

    def thread_posts(self, root_id):
        return self._rows(POSTS_SQL, {"root_id": root_id})

    def channel_members(self, channel_ids):
        rows = self._rows(MEMBERS_SQL, {"channel_ids": list(channel_ids)})
        members = {}
        for row in rows:
            members.setdefault(row["channel_id"], []).append(row["user_id"])
        return members

    def agent_user_ids(self, usernames):
        return [
            row["user_id"]
            for row in self._rows(AGENT_USERS_SQL, {"usernames": list(usernames)})
        ]

    def bot_user_ids(self):
        return [row["user_id"] for row in self._rows(BOTS_SQL)]
