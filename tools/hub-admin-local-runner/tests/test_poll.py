"""--poll tests: a fake Mattermost API on localhost and a fake `security`.

No real token, network, model turn or spend.
"""

import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
SCRIPT = HERE.parent / "wake_claude.py"
STUB = HERE / "stub_claude.py"

ASSISTANT, CASEY, CARLOS, OTHER = ("a" * 26, "c" * 25 + "1", "c" * 25 + "2", "o" * 26)
TEAM, HUBOPS, RANDOM = "t" * 26, "h" * 26, "r" * 26


def post(pid, user, msg, channel=HUBOPS, age_ms=60_000, root=""):
    return {
        "id": pid,
        "user_id": user,
        "message": msg,
        "channel_id": channel,
        "root_id": root,
        "create_at": int(time.time() * 1000) - age_ms,
        "delete_at": 0,
    }


class FakeMM(BaseHTTPRequestHandler):
    posts: list = []
    seen_auth: list = []

    def log_message(self, *a):
        pass

    def reply(self, body):
        raw = json.dumps(body).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        FakeMM.seen_auth.append(self.headers.get("Authorization"))
        if self.path == "/api/v4/users/me":
            return self.reply({"id": ASSISTANT, "username": "hub-admin-assistant"})
        if self.path == "/api/v4/teams/name/brightwire":
            return self.reply({"id": TEAM})
        if self.path.startswith(f"/api/v4/teams/{TEAM}/channels"):
            return self.reply(
                [{"id": HUBOPS, "name": "hub-ops"}, {"id": RANDOM, "name": "random"}]
            )
        self.send_response(404)
        self.end_headers()

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path == "/api/v4/users/usernames":
            ids = {"casey": CASEY, "carlos-admin": CARLOS}
            return self.reply([{"id": ids[n], "username": n} for n in body if n in ids])
        if self.path == f"/api/v4/teams/{TEAM}/posts/search":
            term = body["terms"]
            hits = [p for p in FakeMM.posts if term.lower() in p["message"].lower()]
            return self.reply(
                {"order": [p["id"] for p in hits], "posts": {p["id"]: p for p in hits}}
            )
        self.send_response(404)
        self.end_headers()


class PollTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = HTTPServer(("127.0.0.1", 0), FakeMM)
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()

    def setUp(self):
        FakeMM.posts, FakeMM.seen_auth = [], []
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        self.wake = self.home / "Library/Application Support/hub-admin-wake-claude"
        self.wake.mkdir(parents=True)
        self.bin = self.home / "bin"
        self.bin.mkdir()
        for name, body in (
            ("security", "echo fake-mm-token"),
            ("osascript", 'echo "$@" >> "$HOME/notes"'),
        ):
            f = self.bin / name
            f.write_text(f"#!/bin/sh\n{body}\n")
            f.chmod(0o755)
        self.calls = self.home / "calls.jsonl"
        cfg = {
            "claude_bin": str(STUB),
            "mcp_config": str(HERE.parent / "mcp-axle.json.template"),
            "mm_base": f"http://127.0.0.1:{self.server.server_port}",
            "team": "brightwire",
            "channels": ["hub-ops"],
            "active_hours": [0, 24],
            "ping_user": "casey",
            "ping_from": ["carlos-admin"],
        }
        (self.wake / "config.json").write_text(json.dumps(cfg))

    def tearDown(self):
        self.tmp.cleanup()

    def run_poll(self):
        env = {
            **os.environ,
            "HOME": str(self.home),
            "HUB_WAKE_HOME": str(self.home),
            "PATH": f"{self.bin}:{os.environ['PATH']}",
            "STUB_CLAUDE_CALLS": str(self.calls),
        }
        proc = subprocess.run(
            [sys.executable, str(SCRIPT), "--poll"],
            env=env,
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return [
            json.loads(line)
            for line in proc.stdout.splitlines()
            if line.startswith("{")
        ]

    def turns(self):
        return len(self.calls.read_text().splitlines()) if self.calls.exists() else 0

    def test_empty_poll_no_turn(self):
        events = self.run_poll()
        self.assertEqual([e["event"] for e in events], ["empty"])
        self.assertEqual(self.turns(), 0)
        self.assertEqual(FakeMM.seen_auth[0], "Bearer fake-mm-token")

    def test_casey_mention_wakes_once(self):
        FakeMM.posts = [
            post("p" * 26, CASEY, "@hub-admin-assistant status?", root="q" * 26)
        ]
        events = [e["event"] for e in self.run_poll()]
        self.assertEqual(events, ["wake_start", "wake_done"])
        self.assertEqual(self.turns(), 1)
        self.assertEqual([e["event"] for e in self.run_poll()], ["empty"])
        self.assertEqual(self.turns(), 1)

    def test_filters(self):
        FakeMM.posts = [
            post("x" * 26, OTHER, "@hub-admin-assistant hi"),  # unknown author
            post(
                "y" * 26, CASEY, "@hub-admin-assistant hi", channel=RANDOM
            ),  # channel not allowed
            post("z" * 26, CASEY, "@hub-admin-assistantbot hi"),  # not the handle
            post(
                "w" * 26, CASEY, "@hub-admin-assistant old", age_ms=3_600_000
            ),  # before cursor
        ]
        self.assertEqual([e["event"] for e in self.run_poll()], ["empty"])
        self.assertEqual(self.turns(), 0)

    def test_carlos_ping_notifies_without_turn(self):
        FakeMM.posts = [post("k" * 26, CARLOS, "@casey please approve")]
        events = [e["event"] for e in self.run_poll()]
        self.assertEqual(events, ["ping_notified", "empty"])
        self.assertEqual(self.turns(), 0)
        self.assertEqual(len((self.home / "notes").read_text().splitlines()), 1)
        self.run_poll()
        self.assertEqual(len((self.home / "notes").read_text().splitlines()), 1)

    def test_state_holds_no_text_or_token(self):
        FakeMM.posts = [post("p" * 26, CASEY, "@hub-admin-assistant secret plans")]
        self.run_poll()
        blob = (self.wake / "state.json").read_text() + (
            self.home / "Library/Logs/hub-admin-wake-claude.log"
        ).read_text()
        self.assertNotIn("secret plans", blob)
        self.assertNotIn("fake-mm-token", blob)

    def test_outside_active_hours(self):
        cfg = json.loads((self.wake / "config.json").read_text())
        cfg["active_hours"] = [0, 0]
        (self.wake / "config.json").write_text(json.dumps(cfg))
        self.assertEqual(
            [e["event"] for e in self.run_poll()], ["outside_active_hours"]
        )
        self.assertEqual(FakeMM.seen_auth, [])


if __name__ == "__main__":
    unittest.main()
