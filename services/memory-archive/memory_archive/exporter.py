"""The hub-chat export run.

Unit of work is a thread (a root post plus its replies by RootId). A run:

  1. reads the high-water mark (last_reply CreateAt, RootId) from state.json
     under the output prefix;
  2. selects threads whose last activity is older than 24 h and newer than the
     mark, oldest first (the first runs backfill from the oldest thread
     forward), bounded by --max-threads;
  3. keeps channel scope D4: O and P always; D and G only when a channel
     member is a bot or a listed agent user (default hub-admin-assistant, an
     agent on a regular user account) — human-to-human DMs are excluded;
  4. writes one Pi-format JSONL file per thread at RUNID/CHANNEL/ROOTID.jsonl;
  5. runs redact.py --tree and then gitleaks over the run directory; a
     finding drops that thread's file into drops.jsonl;
  6. writes manifest.jsonl (sha256 of the final, redacted content) and
     advances the mark.

--dry-run selects, scopes and renders in memory but writes nothing and leaves
the mark alone. A failure anywhere before the commit discards the staged run
and leaves the mark untouched, so the whole batch is retried.
"""

import hashlib
import json
import time

from .render import render_thread
from .scan import gitleaks_findings, redact_tree
from .storage import open_output

DEFAULT_AGENT_USERS = ("hub-admin-assistant",)
DEFAULT_MAX_THREADS = 2000
CUTOFF_MS = 24 * 60 * 60 * 1000


def new_runid(now_ms):
    return time.strftime("%Y%m%dT%H%M%SZ", time.gmtime(now_ms / 1000))


def safe_component(name):
    out = "".join(c if (c.isalnum() or c in "._-") else "_" for c in str(name))
    if out in ("", ".", ".."):
        out = "_" + out
    return out


def channel_in_scope(channel_type, member_ids, agent_ids):
    """Scope D4: O and P always; D and G only with a bot or agent member."""
    if channel_type in ("O", "P"):
        return True
    if channel_type in ("D", "G"):
        return bool(set(member_ids or ()) & set(agent_ids or ()))
    return False


def run_export(
    repo,
    out_spec,
    agent_users=DEFAULT_AGENT_USERS,
    max_threads=DEFAULT_MAX_THREADS,
    dry_run=False,
    now_ms=None,
    runid=None,
    gitleaks_bin=None,
):
    out = open_output(out_spec)
    state = out.read_state() or {}
    mark_create = int(state.get("last_create") or 0)
    mark_root = state.get("last_root") or ""
    now = int(time.time() * 1000) if now_ms is None else now_ms
    runid = runid or new_runid(now)

    rows = repo.select_threads(mark_create, mark_root, now - CUTOFF_MS, max_threads)

    # Scope: channel membership decides the D/G channels, so the rule lives in
    # one testable place instead of a second SQL dialect of itself.
    members = {}
    if any(row["channel_type"] in ("D", "G") for row in rows):
        agent_ids = set()
        if agent_users:
            agent_ids.update(repo.agent_user_ids(list(agent_users)))
        agent_ids.update(repo.bot_user_ids())
        members = repo.channel_members(
            sorted(
                {row["channel_id"] for row in rows if row["channel_type"] in ("D", "G")}
            )
        )
    else:
        agent_ids = set()
    kept = [
        row
        for row in rows
        if channel_in_scope(
            row["channel_type"], members.get(row["channel_id"]), agent_ids
        )
    ]
    skipped = len(rows) - len(kept)

    staged = None
    committed = False
    written = {}  # rel path under the run dir -> (thread row, render meta)
    drops = []
    redactions = 0
    try:
        if not dry_run and kept:
            staged = out.stage(runid)
        for row in kept:
            posts = sorted(
                repo.thread_posts(row["root_id"]),
                key=lambda p: (p["create_at"], p["id"]),
            )
            text, meta = render_thread(row, posts)
            rel_path = "{}/{}.jsonl".format(
                safe_component(row["channel_name"]), safe_component(row["root_id"])
            )
            if staged is not None:
                staged.write(rel_path, text)
                written[rel_path] = (row, meta)

        if staged is not None and written:
            redactions = int(redact_tree(staged.dir).get("redactions", 0))
            for finding in gitleaks_findings(staged.dir, gitleaks_bin):
                rel_path = finding["file"]
                if rel_path in written:
                    row, _meta = written.pop(rel_path)
                    staged.remove(rel_path)
                    drops.append(
                        {
                            "rootId": row["root_id"],
                            "channel": row["channel_name"],
                            "rule": finding["rule"],
                        }
                    )

        manifest = []
        if staged is not None:
            for rel_path, (row, meta) in sorted(written.items()):
                digest = hashlib.sha256(staged.read_bytes(rel_path)).hexdigest()
                manifest.append(
                    {
                        "rootId": row["root_id"],
                        "channel": row["channel_name"],
                        "channelType": row["channel_type"],
                        "firstCreateAt": row["first_create"],
                        "lastCreateAt": row["last_create"],
                        "postCount": meta["post_count"],
                        "deletedPostCount": row["deleted_count"],
                        "hasFiles": meta["has_files"],
                        "file": f"{runid}/{rel_path}",
                        "sha256": digest,
                    }
                )
            staged.write(
                "manifest.jsonl",
                "".join(json.dumps(m, ensure_ascii=False) + "\n" for m in manifest),
            )
            out.commit(staged)
            committed = True

        # The mark advances over the whole selected batch: scope-excluded and
        # dropped threads are decided for good, never re-selected next run.
        if rows and not dry_run:
            last = rows[-1]
            out.write_state(
                {"last_create": int(last["last_create"]), "last_root": last["root_id"]}
            )
        if drops and not dry_run:
            out.append_drops(drops)
    except Exception:
        if staged is not None and not committed:
            out.discard(staged)
        raise

    return {
        "run": runid,
        "dryRun": dry_run,
        "selected": len(rows),
        "exported": len(manifest) if staged is not None else len(kept),
        "skippedScope": skipped,
        "dropped": len(drops),
        "redactions": redactions,
        "mark": {
            "last_create": int(rows[-1]["last_create"]),
            "last_root": rows[-1]["root_id"],
        }
        if rows and not dry_run
        else {"last_create": mark_create, "last_root": mark_root},
    }
