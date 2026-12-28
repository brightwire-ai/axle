"""CLI: memory-archive hub-chat export / file, and hub-notes file.

    memory-archive hub-chat export --dsn-env MM_DSN --out DIR_OR_GS_PREFIX \
        [--max-threads N] [--agent-users a,b] [--dry-run]

    memory-archive hub-chat file --staging DIR_OR_GS_PREFIX [--palace-home DIR] \
        [--hub-url URL] [--hub-token-env NAME] [--wing W] [--agent A] \
        [--schedule CRON] [--poll-seconds N] [--stable-seconds N] \
        [--work-dir DIR] [--once]

    memory-archive hub-notes file [--once] [--schedule CRON] [--poll-seconds N] \
        [--control-url URL] [--control-token-env NAME] \
        [--hub-url URL] [--hub-token-env NAME] [--wing W] [--agent A]

--dsn-env names the environment variable holding the read-only Postgres DSN
(Secret `hub-chat-db` key `MM_CONFIG`). Its value is never printed. The file
subcommand (the hub gateway pod's filer container, MP19.2) reads the staged
runs, mines them into the palace wing through the pod's `mempalace serve` hub
and verifies every manifest row; MEMPALACE_HUB_TOKEN is read the same way and
never printed. hub-notes file uses the same hub for `mempalace_add_drawer`
(room pinned; mine cannot pin a room) and the hub tenant token for the notes
routes. Neither token is printed, and note text is never printed.
"""

import argparse
import json
import os
import sys

from . import exporter
from .db import MattermostRepo, open_connection
from .filer import (
    DEFAULT_POLL_SECONDS,
    DEFAULT_SCHEDULE,
    DEFAULT_STABLE_SECONDS,
    parse_cron,
    run_filing,
    run_loop,
)
from .notes import (
    DEFAULT_NOTES_AGENT,
    DEFAULT_NOTES_POLL_SECONDS,
    DEFAULT_NOTES_SCHEDULE,
    DEFAULT_NOTES_WING,
    NotesApi,
    NotesApiError,
    run_notes_loop,
    run_notes_pass,
)
from .palace import DEFAULT_AGENT, DEFAULT_WING, MineForward, PalaceHub


def build_parser():
    parser = argparse.ArgumentParser(
        prog="memory-archive",
        description="Axle memory archive (MP19): read-only exporters writing redacted Pi-format convo JSONL.",
    )
    command = parser.add_subparsers(dest="command", required=True)
    hub_chat = command.add_parser("hub-chat", help="the hub Mattermost source")
    action = hub_chat.add_subparsers(dest="action", required=True)
    export = action.add_parser(
        "export", help="export closed threads to the staging prefix"
    )
    export.add_argument(
        "--dsn-env",
        default="MM_DSN",
        metavar="NAME",
        help="env var holding the read-only Postgres DSN (default: MM_DSN)",
    )
    export.add_argument(
        "--out",
        required=True,
        metavar="DIR_OR_GS_PREFIX",
        help="local directory or gs://bucket/prefix to write the run to",
    )
    export.add_argument(
        "--max-threads",
        type=int,
        default=exporter.DEFAULT_MAX_THREADS,
        help="bound on threads selected per run (default: %(default)s)",
    )
    export.add_argument(
        "--agent-users",
        default=",".join(exporter.DEFAULT_AGENT_USERS),
        metavar="A,B",
        help="usernames whose membership brings a D/G channel into scope",
    )
    export.add_argument(
        "--dry-run", action="store_true", help="select and render, write nothing"
    )
    filer = action.add_parser(
        "file",
        help="file staged runs into the palace wing through the pod's palace hub",
    )
    filer.add_argument(
        "--staging",
        default=None,
        metavar="DIR_OR_GS_PREFIX",
        help="staging prefix the export runs live under "
        "(default: env HUB_CHAT_ARCHIVE_STAGING)",
    )
    filer.add_argument(
        "--palace-home",
        default=None,
        metavar="DIR",
        help="the palace tree the pod's writer serves; HOME for the mine "
        "forward's registry lookup (default: env MEMPALACE_PALACE_HOME, "
        "else $HOME)",
    )
    filer.add_argument(
        "--hub-url",
        default=None,
        metavar="URL",
        help="the palace hub's loopback MCP endpoint (default: env MEMPALACE_HUB_URL)",
    )
    filer.add_argument(
        "--hub-token-env",
        default="MEMPALACE_HUB_TOKEN",
        metavar="NAME",
        help="env var holding the palace hub bearer (default: %(default)s)",
    )
    filer.add_argument(
        "--wing",
        default=DEFAULT_WING,
        help="palace wing the runs are mined into (default: %(default)s)",
    )
    filer.add_argument(
        "--agent",
        default=DEFAULT_AGENT,
        help="agent name recorded on the filed drawers (default: %(default)s)",
    )
    filer.add_argument(
        "--schedule",
        default=DEFAULT_SCHEDULE,
        metavar="CRON",
        help="UTC cron for the routine filing pass (default: %(default)s); "
        "ready staged runs are filed outside it too",
    )
    filer.add_argument(
        "--poll-seconds",
        type=int,
        default=None,
        help="seconds between readiness checks (default: env "
        f"HUB_CHAT_ARCHIVE_POLL_SECONDS, else {DEFAULT_POLL_SECONDS})",
    )
    filer.add_argument(
        "--stable-seconds",
        type=int,
        default=None,
        help="a run's manifest must be this old before filing "
        "(default: env HUB_CHAT_ARCHIVE_STABLE_SECONDS, else "
        f"{DEFAULT_STABLE_SECONDS})",
    )
    filer.add_argument(
        "--work-dir",
        default=None,
        metavar="DIR",
        help="where gs:// runs are downloaded before mining "
        "(default: env HUB_CHAT_ARCHIVE_WORK_DIR, else a temp dir)",
    )
    filer.add_argument(
        "--once",
        action="store_true",
        help="run one filing pass and exit (no schedule loop)",
    )
    hub_notes = command.add_parser(
        "hub-notes", help="queued hub memory notes (wing hub-admin-assistant)"
    )
    notes_action = hub_notes.add_subparsers(dest="action", required=True)
    notes = notes_action.add_parser(
        "file",
        help="file queued notes into the palace through the pod's palace hub",
    )
    notes.add_argument(
        "--control-url",
        default=None,
        metavar="URL",
        help="Control API base URL (default: env HUB_NOTES_CONTROL_URL, "
        "else AXLE_CONTROL_API_URL)",
    )
    notes.add_argument(
        "--control-token-env",
        default="HUB_NOTES_TOKEN",
        metavar="NAME",
        help="env var holding the hub tenant token (default: %(default)s)",
    )
    notes.add_argument(
        "--hub-url",
        default=None,
        metavar="URL",
        help="the palace hub's loopback MCP endpoint (default: env MEMPALACE_HUB_URL)",
    )
    notes.add_argument(
        "--hub-token-env",
        default="MEMPALACE_HUB_TOKEN",
        metavar="NAME",
        help="env var holding the palace hub bearer (default: %(default)s)",
    )
    notes.add_argument(
        "--wing",
        default=DEFAULT_NOTES_WING,
        help="palace wing the notes are filed into (default: %(default)s)",
    )
    notes.add_argument(
        "--agent",
        default=DEFAULT_NOTES_AGENT,
        help="agent name recorded on the filed drawers (default: %(default)s)",
    )
    notes.add_argument(
        "--schedule",
        default=DEFAULT_NOTES_SCHEDULE,
        metavar="CRON",
        help="UTC cron for the routine pass (default: %(default)s); a non-empty "
        "queue is filed on each poll too",
    )
    notes.add_argument(
        "--poll-seconds",
        type=int,
        default=None,
        help="seconds between queue checks (default: env "
        f"HUB_NOTES_POLL_SECONDS, else {DEFAULT_NOTES_POLL_SECONDS})",
    )
    notes.add_argument(
        "--gitleaks-bin",
        default=None,
        help="path to the gitleaks binary for R27 secret scanning (default: PATH)",
    )
    notes.add_argument(
        "--once",
        action="store_true",
        help="run one filing pass and exit (no schedule loop)",
    )
    return parser


def _export(args):
    dsn = os.environ.get(args.dsn_env)
    if not dsn:
        print(
            f"memory-archive: env {args.dsn_env} is not set (Secret hub-chat-db key MM_CONFIG)",
            file=sys.stderr,
        )
        return 2
    agent_users = tuple(u.strip() for u in args.agent_users.split(",") if u.strip())
    conn = open_connection(dsn)
    try:
        repo = MattermostRepo(conn)
        summary = exporter.run_export(
            repo,
            args.out,
            agent_users=agent_users,
            max_threads=args.max_threads,
            dry_run=args.dry_run,
        )
    finally:
        conn.close()
    print(json.dumps(summary, ensure_ascii=False, sort_keys=True))
    return 0


def _file(args):
    staging = args.staging or os.environ.get("HUB_CHAT_ARCHIVE_STAGING")
    if not staging:
        print(
            "memory-archive: --staging or env HUB_CHAT_ARCHIVE_STAGING is required",
            file=sys.stderr,
        )
        return 2
    palace_home = (
        args.palace_home
        or os.environ.get("MEMPALACE_PALACE_HOME")
        or os.environ.get("HOME")
    )
    if not palace_home:
        print(
            "memory-archive: --palace-home or env MEMPALACE_PALACE_HOME/HOME is required",
            file=sys.stderr,
        )
        return 2
    hub_url = args.hub_url or os.environ.get("MEMPALACE_HUB_URL")
    token = os.environ.get(args.hub_token_env)
    if not hub_url or not token:
        print(
            f"memory-archive: env MEMPALACE_HUB_URL and {args.hub_token_env} are required (the pod's "
            "palace hub)",
            file=sys.stderr,
        )
        return 2
    poll_seconds = int(
        args.poll_seconds
        or os.environ.get("HUB_CHAT_ARCHIVE_POLL_SECONDS")
        or DEFAULT_POLL_SECONDS
    )
    stable_seconds = int(
        args.stable_seconds
        or os.environ.get("HUB_CHAT_ARCHIVE_STABLE_SECONDS")
        or DEFAULT_STABLE_SECONDS
    )
    work_dir = (
        args.work_dir
        or os.environ.get("HUB_CHAT_ARCHIVE_WORK_DIR")
        or os.path.join(os.environ.get("TMPDIR") or "/tmp", "hub-chat-filing")
    )
    from .storage import open_output

    out = open_output(staging)
    hub = PalaceHub(hub_url, token)
    mine = MineForward(palace_home, wing=args.wing, agent=args.agent)
    if args.once:
        print(
            json.dumps(
                run_filing(out, hub, mine, work_dir, stable_seconds=stable_seconds),
                ensure_ascii=False,
                sort_keys=True,
            )
        )
        return 0
    run_loop(
        out,
        hub,
        mine,
        work_dir,
        schedule=args.schedule,
        poll_seconds=poll_seconds,
        stable_seconds=stable_seconds,
    )
    return 0


def _notes_endpoints(args):
    """(control_url, control_token, hub_url, hub_token) or an error string
    that names the missing env vars and never the values."""
    control_url = (
        args.control_url
        or os.environ.get("HUB_NOTES_CONTROL_URL")
        or os.environ.get("AXLE_CONTROL_API_URL")
    )
    control_token = os.environ.get(args.control_token_env)
    if not control_url or not control_token:
        return (
            "memory-archive: --control-url or env HUB_NOTES_CONTROL_URL/"
            f"AXLE_CONTROL_API_URL and {args.control_token_env} are required "
            "(the hub tenant token)"
        )
    hub_url = args.hub_url or os.environ.get("MEMPALACE_HUB_URL")
    hub_token = os.environ.get(args.hub_token_env)
    if not hub_url or not hub_token:
        return (
            "memory-archive: env MEMPALACE_HUB_URL and "
            f"{args.hub_token_env} are required (the pod's palace hub)"
        )
    return control_url, control_token, hub_url, hub_token


def _file_notes(args):
    found = _notes_endpoints(args)
    if isinstance(found, str):
        print(found, file=sys.stderr)
        return 2
    control_url, control_token, hub_url, hub_token = found
    poll_seconds = int(
        args.poll_seconds
        if args.poll_seconds is not None
        else os.environ.get("HUB_NOTES_POLL_SECONDS") or DEFAULT_NOTES_POLL_SECONDS
    )
    if poll_seconds < 1:
        print("memory-archive: --poll-seconds must be >= 1", file=sys.stderr)
        return 2
    try:
        parse_cron(args.schedule)
    except ValueError:
        print("memory-archive: --schedule must be a 5-field UTC cron", file=sys.stderr)
        return 2
    api = NotesApi(control_url, control_token)
    hub = PalaceHub(hub_url, hub_token)
    extra = {"gitleaks_bin": args.gitleaks_bin} if args.gitleaks_bin else {}
    if args.once:
        try:
            summary = run_notes_pass(
                api,
                hub,
                wing=args.wing,
                agent=args.agent,
                **extra,
            )
        except NotesApiError as exc:
            print(f"hub-notes file pass failed: {exc}", file=sys.stderr)
            return 1
        print(json.dumps(summary, ensure_ascii=False, sort_keys=True))
        return 0
    run_notes_loop(
        api,
        hub,
        wing=args.wing,
        agent=args.agent,
        schedule=args.schedule,
        poll_seconds=poll_seconds,
        **extra,
    )
    return 0


def main(argv=None):
    args = build_parser().parse_args(argv)
    if args.command == "hub-notes":
        return _file_notes(args)
    if args.action == "export":
        return _export(args)
    return _file(args)


if __name__ == "__main__":
    sys.exit(main())
