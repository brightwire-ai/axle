"""Render an exported thread as Pi agent JSONL.

The shape is the one `mempalace mine --mode convos` reads (P0 spike note,
2026-10-20): one `{"type": "session", "version": 3, ...}` header line, then
`{"type": "message", "message": {"role", "content"}}` lines. `mine` reads only
`message.role` and `message.content`; the extra header and author fields carry
the Mattermost provenance (channel, rootId, permalink) without changing what
the parser accepts.
"""

import json
from datetime import UTC, datetime

SESSION_VERSION = 3


def iso_ms(create_at_ms):
    dt = datetime.fromtimestamp(create_at_ms / 1000, tz=UTC)
    return dt.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def permalink(team, root_id):
    return f"/{team}/pl/{root_id}"


def message_line(author, is_bot, content):
    return {
        "type": "message",
        "author": author + (" [bot]" if is_bot else ""),
        "message": {"role": "assistant" if is_bot else "user", "content": content},
    }


def render_thread(thread, posts):
    """thread: a select_threads row; posts: its non-deleted, non-system posts in time order.

    Returns (text, meta): the JSONL document and the manifest facts.
    """
    team = thread.get("team_name") or thread["channel_name"]
    header = {
        "type": "session",
        "version": SESSION_VERSION,
        "rootId": thread["root_id"],
        "channel": thread["channel_name"],
        "channelType": thread["channel_type"],
        "team": team,
        "permalink": permalink(team, thread["root_id"]),
        "firstAt": iso_ms(thread["first_create"]),
        "lastAt": iso_ms(thread["last_create"]),
    }
    lines = [header]
    for post in posts:
        if post.get("message", "") != "":
            lines.append(message_line(post["author"], post["is_bot"], post["message"]))
        for name in post.get("file_names") or []:
            lines.append(
                message_line(post["author"], post["is_bot"], f"[attachment: {name}]")
            )
    text = "".join(json.dumps(line, ensure_ascii=False) + "\n" for line in lines)
    meta = {
        "post_count": len(posts),
        "has_files": any(post.get("file_names") for post in posts),
    }
    return text, meta
