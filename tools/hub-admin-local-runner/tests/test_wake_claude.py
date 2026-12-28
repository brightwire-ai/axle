"""HAR-D1 stub tests (T1, T3, T4, T5, T6 command shape) for wake_claude.py.

Each test runs the real script in a throwaway HOME with a stub `claude`
that records its argv, so no model turn, network call or spend happens.
Run: python3 -m unittest discover -s tools/hub-admin-local-runner/tests
"""

import fcntl
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
SCRIPT = HERE.parent / "wake_claude.py"
STUB = HERE / "stub_claude.py"
ALLOWED = [
    "mcp__axle__mattermost_get_thread",
    "mcp__axle__mattermost_reply",
    "mcp__axle__mattermost_list_mentions",
]


def pid(n: int) -> str:
    return f"{n:026d}".replace("0", "a")[:20] + f"{n:06d}"


class WakeClaudeTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        self.watch = self.home / "Library/Application Support/hub-admin-watcher"
        self.wake = self.home / "Library/Application Support/hub-admin-wake-claude"
        self.watch.mkdir(parents=True)
        self.wake.mkdir(parents=True)
        self.calls = self.home / "calls.jsonl"
        self.write_config({})

    def tearDown(self):
        self.tmp.cleanup()

    def write_config(self, extra):
        cfg = {
            "claude_bin": str(STUB),
            "mcp_config": str(HERE.parent / "mcp-axle.json.template"),
            **extra,
        }
        (self.wake / "config.json").write_text(json.dumps(cfg))

    def hit(self, n, author="casey", kind="mention-assistant", age_ms=60_000):
        return {
            "postId": pid(n),
            "rootId": pid(1000 + n),
            "channelName": "hub-ops",
            "author": author,
            "kind": kind,
            "createAtMs": int(time.time() * 1000) - age_ms,
        }

    def pending(self, hits, **extra):
        (self.watch / "pending-wake.json").write_text(
            json.dumps({"hits": hits, **extra})
        )

    def run_wake(self, mode="ok", args=()):
        env = {
            **os.environ,
            "HUB_WAKE_HOME": str(self.home),
            "STUB_CLAUDE_CALLS": str(self.calls),
            "STUB_CLAUDE_MODE": mode,
        }
        proc = subprocess.run(
            [sys.executable, str(SCRIPT), *args],
            env=env,
            capture_output=True,
            text=True,
            timeout=60,
        )
        events = [
            json.loads(line)["event"]
            for line in proc.stdout.splitlines()
            if line.startswith("{")
        ]
        return proc.returncode, events

    def invocations(self):
        if not self.calls.exists():
            return []
        return [json.loads(line) for line in self.calls.read_text().splitlines()]

    # T1
    def test_t1_empty_scan_no_turn(self):
        rc, events = self.run_wake()
        self.assertEqual(rc, 0)
        self.assertEqual(events, ["empty"])
        self.assertNotIn("wake_start", events)
        self.assertEqual(self.invocations(), [])

    def test_t1_empty_hits_list(self):
        self.pending([])
        rc, events = self.run_wake()
        self.assertEqual((rc, events, self.invocations()), (0, ["empty"], []))

    # T2 (stub half): one accepted mention is exactly one turn.
    def test_t2_one_mention_one_turn(self):
        self.pending([self.hit(1)])
        rc, events = self.run_wake()
        self.assertEqual(rc, 0)
        self.assertEqual(events, ["wake_start", "wake_done"])
        self.assertEqual(len(self.invocations()), 1)

    # T3
    def test_t3_unauthorized_author_no_wake(self):
        self.pending([self.hit(1, author="someone-else")])
        rc, events = self.run_wake()
        self.assertEqual(
            (rc, events, self.invocations()), (0, ["unauthorized_author"], [])
        )

    def test_carlos_admin_assistant_mention_is_not_this_runner(self):
        self.pending([self.hit(1, author="carlos-admin")])
        rc, events = self.run_wake()
        self.assertEqual(
            (rc, events, self.invocations()), (0, ["unauthorized_author"], [])
        )

    def test_carlos_mentions_casey_is_not_a_wake(self):
        self.write_config({"allowed_authors": ["casey", "carlos-admin"]})
        self.pending([self.hit(1, author="carlos-admin", kind="carlos-mentions-casey")])
        rc, events = self.run_wake()
        self.assertEqual((events, self.invocations()), (["kind_not_allowed"], []))

    # T4
    def test_t4_seven_wakes_six_turns(self):
        self.pending([self.hit(n) for n in range(1, 8)])
        rc, events = self.run_wake()
        self.assertEqual(rc, 0)
        self.assertEqual(events.count("wake_start"), 6)
        self.assertEqual(events[-1], "rate_limited")
        self.assertEqual(len(self.invocations()), 6)

    def test_t4_cap_holds_across_runs(self):
        for n in range(1, 8):
            self.pending([self.hit(n)])
            self.run_wake()
        self.assertEqual(len(self.invocations()), 6)

    # T5
    def test_t5_replay_no_second_turn(self):
        self.pending([self.hit(1)])
        self.run_wake()
        rc, events = self.run_wake()
        self.assertEqual(rc, 0)
        self.assertEqual(events, ["duplicate", "all_duplicate_or_invalid"])
        self.assertEqual(len(self.invocations()), 1)

    def test_failed_turn_is_not_replayed(self):
        self.pending([self.hit(1)])
        self.run_wake(mode="fail")
        _, events = self.run_wake()
        self.assertEqual(events, ["duplicate", "all_duplicate_or_invalid"])
        self.assertEqual(len(self.invocations()), 1)
        ledger = json.loads((self.wake / "state.json").read_text())["ledger"]
        self.assertEqual(ledger[pid(1)]["status"], "error")

    def test_git_ceiling_set_for_turn(self):
        self.pending([self.hit(1)])
        self.run_wake()
        ceiling = Path(str(self.calls) + ".env").read_text().strip()
        self.assertEqual(ceiling, str(self.wake.parent))

    # T6 (command shape): ids-only prompt, Axle-only MCP, no built-in tools.
    def test_t6_command_is_locked_down(self):
        self.pending([self.hit(1)])
        self.run_wake()
        argv = self.invocations()[0]
        self.assertIn("--strict-mcp-config", argv)
        self.assertEqual(argv[argv.index("--tools") + 1], "")
        self.assertEqual(argv[argv.index("--permission-mode") + 1], "dontAsk")
        i = argv.index("--allowedTools") + 1
        self.assertEqual(argv[i : i + 3], ALLOWED)
        mcp = json.loads(Path(argv[argv.index("--mcp-config") + 1]).read_text())
        self.assertEqual(list(mcp["mcpServers"]), ["axle"])
        self.assertIn(pid(1), argv[-1])

    def test_prompt_skips_when_assistant_already_replied(self):
        uid = pid(4242)
        self.write_config({"assistant_user_id": uid})
        self.pending([self.hit(1)])
        self.run_wake()
        self.assertIn(f'has userId "{uid}"', self.invocations()[0][-1])

    def test_planka_off_by_default(self):
        self.pending([self.hit(1)])
        self.run_wake()
        argv = self.invocations()[0]
        self.assertFalse([a for a in argv if a.startswith("mcp__axle__planka_")])

    def test_planka_read_write_tools(self):
        self.write_config({"planka": "read_write"})
        self.pending([self.hit(1)])
        self.run_wake()
        argv = self.invocations()[0]
        tools = [a for a in argv if a.startswith("mcp__axle__")]
        self.assertIn("mcp__axle__planka_get_card", tools)
        self.assertIn("mcp__axle__planka_create_card", tools)
        self.assertFalse([t for t in tools if "delete" in t])
        self.assertTrue(set(tools) >= set(ALLOWED))

    def test_planka_bad_level_rejected(self):
        self.write_config({"planka": "admin"})
        rc, _ = self.run_wake(args=["--check-config"])
        self.assertEqual(rc, 2)

    def test_invalid_ids_rejected(self):
        bad = self.hit(1)
        bad["postId"] = "../../etc; rm -rf"
        self.pending([bad])
        _, events = self.run_wake()
        self.assertEqual(events, ["invalid", "all_duplicate_or_invalid"])
        self.assertEqual(self.invocations(), [])

    def test_stale_hit_dropped(self):
        self.pending([self.hit(1, age_ms=2 * 3_600_000)])
        _, events = self.run_wake()
        self.assertEqual((events, self.invocations()), (["stale"], []))

    def test_watcher_deferred_file_is_skipped(self):
        self.pending([self.hit(1)], deferred=True, reason="rate_limit")
        _, events = self.run_wake()
        self.assertEqual((events, self.invocations()), (["watcher_deferred"], []))

    def test_lock_busy_exits_without_turn(self):
        self.pending([self.hit(1)])
        with open(self.wake / "wake.lock", "w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            rc, events = self.run_wake()
        self.assertEqual((rc, events, self.invocations()), (0, ["lock_busy"], []))

    def test_config_rejects_unknown_and_secret_keys(self):
        self.write_config({"mattermost_token": "x"})
        rc, events = self.run_wake(args=["--check-config"])
        self.assertEqual((rc, events), (2, ["config_error"]))
        self.write_config({"surprise": 1})
        rc, _ = self.run_wake(args=["--check-config"])
        self.assertEqual(rc, 2)

    def test_state_and_log_hold_no_content(self):
        self.pending([self.hit(1)])
        self.run_wake()
        log = (self.home / "Library/Logs/hub-admin-wake-claude.log").read_text()
        state = (self.wake / "state.json").read_text()
        for blob in (log, state):
            self.assertNotIn("stub reply", blob)
            self.assertNotIn("Mattermost post", blob)


if __name__ == "__main__":
    unittest.main()
