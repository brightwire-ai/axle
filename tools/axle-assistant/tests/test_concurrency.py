"""Unit tests for HAA poller concurrency (#2360) and auto-harness prompt inheritance."""

from __future__ import annotations

import json
import os
import signal
import sys
import tempfile
import threading
import time
import unittest
import urllib.parse
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import axle_assistant as aa  # noqa: E402
import model_auth_worker as maw  # noqa: E402

SERVER_TOOLS = [
    "mention_queue_ack",
    "assistant_turn_get",
    "assistant_reply",
    "docs_read",
]


def _turn_row(
    post_id: str,
    root_id: str,
    *,
    door: str = "open-webui",
    turn_id: str | None = None,
) -> dict:
    return {
        "id": post_id,
        "postId": post_id,
        "kind": "turn",
        "turnId": turn_id or post_id,
        "door": door,
        "rootId": root_id,
        "rule": "hub-admin-chat",
        "mention": "assistant",
    }


def _multi_cfg(state_file: str | None = None, **extra) -> dict:
    raw = {
        "mcpBase": "http://127.0.0.1",
        "responder": "hub-assistant",
        "tokenCommand": ["print-token"],
        "timeoutSeconds": 0,
        "heartbeatSeconds": 30,
        "modelAuth": False,
        "stateFile": state_file,
        "harnesses": [
            {
                "name": "codex",
                "provider": "codex",
                "authCheck": False,
                "harness": ["stub-codex", "exec"],
                "allowedToolsFlag": None,
            },
            {
                "name": "claude-code",
                "provider": "claude-code",
                "authCheck": False,
                "harness": ["stub-claude", "-p"],
                "allowedToolsFlag": "--allowedTools",
                "toolPrefix": "mcp__axle__",
                "budgetFlag": "--max-budget-usd",
            },
        ],
    }
    raw.update(extra)
    return aa.load_config_dict(raw)


def _mention_row(post_id: str, root_id: str, *, channel_id: str = "chan-1") -> dict:
    return {
        "id": post_id,
        "postId": post_id,
        "kind": "mention",
        "rootId": root_id,
        "channelId": channel_id,
        "channelName": "hub-ops",
        "rule": "hub-admin",
        "mention": "@hub-admin-assistant",
    }


class QueuedEdge:
    """Thread-safe fake Control API edge modeling live waking redelivery, wakingUntil, and excludePostIds."""

    def __init__(
        self,
        rows: list[dict],
        *,
        tools: list[str] | None = None,
        clock=time.time,
        wake_seconds: float = 60.0,
    ):
        self._lock = threading.Lock()
        self._clock = clock
        self._wake_seconds = float(wake_seconds)
        self.rows: list[dict] = [
            {
                "row": dict(r),
                "status": "pending",
                "waking_until": None,
                "failed": False,
            }
            for r in rows
        ]
        self.tools = list(SERVER_TOOLS if tools is None else tools)
        self.heartbeats: list[dict] = []
        self.releases: list[dict] = []
        self.deferred_releases: list[dict] = []
        self.renews: list[dict] = []
        self.wake_expirations: list[str] = []
        self.wait_paths: list[str] = []
        self.waits = 0
        self.wait_callback = None

    def _find_locked(self, post_id: str) -> dict | None:
        for entry in self.rows:
            if entry["row"]["postId"] == post_id:
                return entry
        return None

    def mark_acked(self, post_id: str) -> None:
        with self._lock:
            entry = self._find_locked(post_id)
            if entry is not None and entry["status"] in ("pending", "waking"):
                entry["status"] = "acked"
                entry["waking_until"] = None

    def mark_handled(self, post_id: str) -> None:
        with self._lock:
            entry = self._find_locked(post_id)
            if entry is not None:
                entry["status"] = "handled"
                entry["waking_until"] = None

    def __call__(self, cfg, token, method, path, body, timeout):
        if path == "/me":
            return 200, {
                "role": "hub-admin",
                "scopes": ["mentions:read", "mentions:ack"],
                "allowedTools": self.tools,
            }
        if path.startswith("/mentions/wait"):
            qs = urllib.parse.parse_qs(urllib.parse.urlsplit(path).query)
            raw_exclude = qs.get("excludePostIds", [""])[0]
            excluded = {p for p in raw_exclude.split(",") if p}
            with self._lock:
                self.waits += 1
                self.wait_paths.append(path)
                cb = self.wait_callback
                if cb is None:
                    now = float(self._clock())
                    chosen = None
                    # Model mention-queue.js:2651: check waking `mine` first, skipping excluded ids.
                    for entry in self.rows:
                        post_id = entry["row"]["postId"]
                        if entry["status"] != "waking" or post_id in excluded:
                            continue
                        until = entry["waking_until"]
                        if until is not None and until <= now:
                            entry["status"] = "pending"
                            entry["waking_until"] = None
                            entry["failed"] = True
                            self.wake_expirations.append(post_id)
                            continue
                        chosen = dict(entry["row"])
                        break
                    if chosen is None:
                        for entry in self.rows:
                            post_id = entry["row"]["postId"]
                            if (
                                entry["status"] != "pending"
                                or entry["failed"]
                                or post_id in excluded
                            ):
                                continue
                            entry["status"] = "waking"
                            entry["waking_until"] = now + self._wake_seconds
                            chosen = dict(entry["row"])
                            break
                    return 200, {"mentions": [chosen] if chosen is not None else []}
            row = cb(None)
            return 200, {"mentions": [row] if row is not None else []}
        if path == "/mentions/heartbeat":
            with self._lock:
                self.heartbeats.append(body)
            return 200, {"ok": True}
        if path == "/mentions/release":
            with self._lock:
                post_id = body.get("postId") if isinstance(body, dict) else None
                entry = self._find_locked(post_id) if post_id else None
                if entry is not None and entry["status"] == "handled":
                    return 409, {"error": "mention already replied"}
                if isinstance(body, dict) and body.get("defer") is True:
                    if entry is not None and entry["status"] == "waking":
                        entry["status"] = "pending"
                        entry["waking_until"] = None
                        self.deferred_releases.append(body)
                        return 200, {"ok": True, "status": "pending", "deferred": True}
                    return 409, {
                        "error": "mention waking hold is not active for this responder"
                    }
                if entry is not None and entry["status"] in ("waking", "acked"):
                    entry["status"] = "pending"
                    entry["waking_until"] = None
                    entry["failed"] = True
                self.releases.append(body)
            return 200, {"ok": True}
        if path == "/mentions/renew":
            with self._lock:
                self.renews.append(body)
                post_id = body.get("postId") if isinstance(body, dict) else None
                entry = self._find_locked(post_id) if post_id else None
                if entry is None:
                    return 200, {"ok": True, "status": "acked"}
                if entry["status"] == "handled":
                    return 409, {"error": "mention already replied"}
                if entry["status"] == "waking":
                    now = float(self._clock())
                    until = entry["waking_until"]
                    if until is not None and until <= now:
                        return 409, {"error": "mention wake reservation has expired"}
                    next_until = now + self._wake_seconds
                    if until is None or next_until > until:
                        entry["waking_until"] = next_until
                    return 200, {"ok": True, "status": "waking"}
                if entry["status"] == "acked":
                    return 200, {"ok": True, "status": "acked"}
                return 409, {"error": "mention is not claimed by this responder"}
        raise aa.ConfigError(f"unexpected {method} {path}")


class ConcurrencyConfigTests(unittest.TestCase):
    def test_defaults_preserve_sequential_behavior(self):
        single = aa.load_config_dict(
            {
                "mcpBase": "https://mcp.example.com",
                "responder": "claude-code",
                "tokenCommand": ["print-token"],
                "harness": ["claude", "-p"],
            }
        )
        self.assertEqual(single["maxConcurrent"], 1)
        self.assertEqual(single["maxPerHarness"], 1)

        multi = _multi_cfg()
        self.assertEqual(multi["maxConcurrent"], 1)
        self.assertEqual(multi["maxPerHarness"], 1)

        auto = aa.load_config_dict(
            {
                "mcpBase": "https://mcp.example.com",
                "responder": "hub-assistant",
                "tokenCommand": ["print-token"],
                "autoHarnesses": True,
            }
        )
        self.assertEqual(auto["maxConcurrent"], 1)
        self.assertEqual(auto["maxPerHarness"], 1)

    def test_rejects_invalid_concurrency_values(self):
        for field in ("maxConcurrent", "maxPerHarness"):
            for bad in (True, False, 0, -1, 17, 1.5, "2", None):
                with self.subTest(field=field, bad=bad):
                    with self.assertRaises(aa.ConfigError):
                        _multi_cfg(**{field: bad})

        # Per-harness maxConcurrent override validation.
        cfg = _multi_cfg(
            maxConcurrent=4,
            maxPerHarness=1,
            harnesses=[
                {
                    "name": "codex",
                    "provider": "codex",
                    "authCheck": False,
                    "harness": ["stub-codex", "exec"],
                    "allowedToolsFlag": None,
                    "maxConcurrent": 2,
                },
                {
                    "name": "claude-code",
                    "provider": "claude-code",
                    "authCheck": False,
                    "harness": ["stub-claude", "-p"],
                    "allowedToolsFlag": "--allowedTools",
                },
            ],
        )
        self.assertEqual(cfg["harnesses"][0]["maxConcurrent"], 2)
        self.assertEqual(cfg["harnesses"][1]["maxConcurrent"], 1)

        with self.assertRaises(aa.ConfigError):
            _multi_cfg(
                harnesses=[
                    {
                        "name": "codex",
                        "provider": "codex",
                        "authCheck": False,
                        "harness": ["stub-codex", "exec"],
                        "allowedToolsFlag": None,
                        "maxConcurrent": 0,
                    }
                ]
            )


class PollerConcurrencyTests(unittest.TestCase):
    def test_default_max_concurrent_1_runs_turns_sequentially(self):
        cfg = _multi_cfg()
        edge = QueuedEdge(
            [
                _turn_row("turn:seq-1", "conv-1"),
                _turn_row("turn:seq-2", "conv-2"),
            ]
        )
        handlers = {}
        state_lock = threading.Lock()
        active = 0
        max_active = 0
        order = []

        def run_harness(argv, env):
            nonlocal active, max_active
            with state_lock:
                active += 1
                max_active = max(max_active, active)
                order.append(
                    ("start", env["AXLE_MENTION_POST_ID"], env["AXLE_HARNESS"])
                )
            time.sleep(0.05)
            with state_lock:
                order.append(("end", env["AXLE_MENTION_POST_ID"], env["AXLE_HARNESS"]))
                active -= 1
                edge.mark_handled(env["AXLE_MENTION_POST_ID"])
                if env["AXLE_MENTION_POST_ID"] == "turn:seq-2":
                    handlers[signal.SIGTERM](None, None)
            return 0

        with (
            mock.patch.object(
                aa.signal, "signal", side_effect=lambda s, h: handlers.__setitem__(s, h)
            ),
            mock.patch("builtins.print"),
        ):
            aa.run_forever(
                cfg,
                lambda: "tok-seq",
                http=edge,
                run_harness=run_harness,
                sleep=lambda _s: None,
            )

        self.assertEqual(max_active, 1)
        self.assertEqual(
            order,
            [
                ("start", "turn:seq-1", "codex"),
                ("end", "turn:seq-1", "codex"),
                ("start", "turn:seq-2", "codex"),
                ("end", "turn:seq-2", "codex"),
            ],
        )
        # Default sequential mode does not add concurrency fields to heartbeats.
        self.assertNotIn("busySlots", edge.heartbeats[0])
        self.assertNotIn("maxConcurrent", edge.heartbeats[0])

    def test_max_concurrent_2_dispatches_second_turn_to_idle_harness_while_first_busy(
        self,
    ):
        cfg = _multi_cfg(maxConcurrent=2, maxPerHarness=1)
        edge = QueuedEdge(
            [
                _turn_row("turn:par-1", "conv-1"),
                _turn_row("turn:par-2", "conv-2"),
            ]
        )
        handlers = {}
        both_running = threading.Barrier(2, timeout=3.0)
        lock = threading.Lock()
        active = 0
        max_active = 0
        by_post: dict[str, str] = {}
        finished = 0

        def run_harness(argv, env):
            nonlocal active, max_active, finished
            post_id = env["AXLE_MENTION_POST_ID"]
            harness_name = env["AXLE_HARNESS"]
            with lock:
                active += 1
                max_active = max(max_active, active)
                by_post[post_id] = harness_name
            # Both turns MUST be executing concurrently to pass this barrier!
            both_running.wait()
            edge.mark_handled(post_id)
            with lock:
                active -= 1
                finished += 1
                if finished == 2:
                    handlers[signal.SIGTERM](None, None)
            return 0

        with (
            mock.patch.object(
                aa.signal, "signal", side_effect=lambda s, h: handlers.__setitem__(s, h)
            ),
            mock.patch("builtins.print") as mock_print,
        ):
            aa.run_forever(
                cfg,
                lambda: "tok-secret-never-logged",
                http=edge,
                run_harness=run_harness,
                sleep=lambda _s: None,
            )

        self.assertEqual(max_active, 2)
        self.assertEqual(by_post["turn:par-1"], "codex")
        self.assertEqual(by_post["turn:par-2"], "claude-code")
        # Heartbeats report safe busy slot metadata without leaking tokens.
        self.assertTrue(
            any(
                hb.get("maxConcurrent") == 2 and hb.get("busySlots", 0) >= 1
                for hb in edge.heartbeats
            ),
            f"expected heartbeat with busySlots>=1 and maxConcurrent=2, got {edge.heartbeats}",
        )
        hb_dump = json.dumps(edge.heartbeats)
        self.assertNotIn("tok-secret-never-logged", hb_dump)
        for call in mock_print.call_args_list:
            self.assertNotIn("tok-secret-never-logged", str(call))

    def test_same_conversation_turns_never_run_concurrently(self):
        cfg = _multi_cfg(maxConcurrent=2, maxPerHarness=1)
        edge = QueuedEdge(
            [
                _turn_row("turn:same-1", "conv-shared"),
                _turn_row("turn:same-2", "conv-shared"),
            ]
        )
        handlers = {}
        lock = threading.Lock()
        active_conv = 0
        max_active_conv = 0
        timeline: list[tuple[str, str]] = []
        turn1_started = threading.Event()
        release_turn1 = threading.Event()

        def run_harness(argv, env):
            nonlocal active_conv, max_active_conv
            post_id = env["AXLE_MENTION_POST_ID"]
            with lock:
                active_conv += 1
                max_active_conv = max(max_active_conv, active_conv)
                timeline.append(("start", post_id))
            if post_id == "turn:same-1":
                turn1_started.set()
                release_turn1.wait(timeout=2.0)
            edge.mark_handled(post_id)
            with lock:
                timeline.append(("end", post_id))
                active_conv -= 1
                if post_id == "turn:same-2":
                    handlers[signal.SIGTERM](None, None)
            return 0

        def releaser():
            self.assertTrue(turn1_started.wait(timeout=2.0))
            # Give the poller plenty of time to claim turn:same-2 while turn:same-1 is active.
            time.sleep(0.15)
            release_turn1.set()

        t = threading.Thread(target=releaser, daemon=True)
        t.start()
        with (
            mock.patch.object(
                aa.signal, "signal", side_effect=lambda s, h: handlers.__setitem__(s, h)
            ),
            mock.patch("builtins.print"),
        ):
            aa.run_forever(
                cfg,
                lambda: "tok-same-conv",
                http=edge,
                run_harness=run_harness,
                sleep=lambda _s: None,
            )
        t.join(timeout=2.0)

        self.assertEqual(max_active_conv, 1)
        self.assertEqual(
            timeline,
            [
                ("start", "turn:same-1"),
                ("end", "turn:same-1"),
                ("start", "turn:same-2"),
                ("end", "turn:same-2"),
            ],
        )
        # Turn 2 waited locally instead of generating a spurious failure release.
        self.assertEqual(edge.releases, [])

    def test_per_harness_cap_and_idle_harness_preference(self):
        # maxConcurrent=3, maxPerHarness=1 with only 2 harnesses -> max 2 concurrent runs.
        cfg = _multi_cfg(maxConcurrent=3, maxPerHarness=1)
        edge = QueuedEdge(
            [
                _turn_row("turn:cap-1", "conv-1"),
                _turn_row("turn:cap-2", "conv-2"),
                _turn_row("turn:cap-3", "conv-3"),
            ]
        )
        handlers = {}
        both_started = threading.Barrier(2, timeout=3.0)
        lock = threading.Lock()
        per_harness_active: dict[str, int] = {}
        per_harness_max: dict[str, int] = {}
        total_active = 0
        total_max = 0
        completed: list[str] = []

        def run_harness(argv, env):
            nonlocal total_active, total_max
            post_id = env["AXLE_MENTION_POST_ID"]
            h = env["AXLE_HARNESS"]
            with lock:
                total_active += 1
                total_max = max(total_max, total_active)
                per_harness_active[h] = per_harness_active.get(h, 0) + 1
                per_harness_max[h] = max(
                    per_harness_max.get(h, 0), per_harness_active[h]
                )
            if post_id in ("turn:cap-1", "turn:cap-2"):
                both_started.wait()
                time.sleep(0.05)
            edge.mark_handled(post_id)
            with lock:
                per_harness_active[h] -= 1
                total_active -= 1
                completed.append(post_id)
                if len(completed) == 3:
                    handlers[signal.SIGTERM](None, None)
            return 0

        with (
            mock.patch.object(
                aa.signal, "signal", side_effect=lambda s, h: handlers.__setitem__(s, h)
            ),
            mock.patch("builtins.print"),
        ):
            aa.run_forever(
                cfg,
                lambda: "tok-cap",
                http=edge,
                run_harness=run_harness,
                sleep=lambda _s: None,
            )

        self.assertEqual(total_max, 2)
        self.assertEqual(per_harness_max, {"codex": 1, "claude-code": 1})
        self.assertEqual(set(completed), {"turn:cap-1", "turn:cap-2", "turn:cap-3"})

    def test_duplicate_waking_post_id_is_not_double_launched_or_released(self):
        cfg = _multi_cfg(maxConcurrent=2, maxPerHarness=1)
        edge = QueuedEdge([])
        handlers = {}
        turn1 = _turn_row("turn:dup-1", "conv-1")
        turn2 = _turn_row("turn:dup-2", "conv-2")
        wait_step = {"n": 0}

        def next_row(_row):
            wait_step["n"] += 1
            if wait_step["n"] in (1, 2):
                # Simulate Control API returning still-waking turn1 before harness acks.
                return turn1
            if wait_step["n"] == 3:
                return turn2
            return None

        edge.wait_callback = next_row
        both_running = threading.Barrier(2, timeout=3.0)
        lock = threading.Lock()
        launches: list[tuple[str, str]] = []
        finished = 0

        def run_harness(argv, env):
            nonlocal finished
            post_id = env["AXLE_MENTION_POST_ID"]
            with lock:
                launches.append((post_id, env["AXLE_HARNESS"]))
            both_running.wait()
            with lock:
                finished += 1
                if finished == 2:
                    handlers[signal.SIGTERM](None, None)
            return 0

        with (
            mock.patch.object(
                aa.signal, "signal", side_effect=lambda s, h: handlers.__setitem__(s, h)
            ),
            mock.patch("builtins.print"),
        ):
            aa.run_forever(
                cfg,
                lambda: "tok-dup",
                http=edge,
                run_harness=run_harness,
                sleep=lambda _s: None,
            )

        self.assertEqual(len(launches), 2)
        self.assertEqual({p for p, _ in launches}, {"turn:dup-1", "turn:dup-2"})
        self.assertEqual(edge.releases, [])

    def test_concurrent_quota_failover_waits_for_busy_backup_harness(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_file = str(Path(tmp) / "state.json")
            cfg = _multi_cfg(state_file=state_file, maxConcurrent=2, maxPerHarness=1)
            edge = QueuedEdge(
                [
                    _turn_row("turn:qf-1", "conv-1"),
                    _turn_row("turn:qf-2", "conv-2"),
                ]
            )
            handlers = {}
            both_started = threading.Barrier(2, timeout=3.0)
            lock = threading.Lock()
            runs: list[tuple[str, str]] = []
            answered_posts: list[str] = []

            def run_harness(argv, env):
                post_id = env["AXLE_MENTION_POST_ID"]
                h = env["AXLE_HARNESS"]
                with lock:
                    runs.append((post_id, h))
                if post_id == "turn:qf-1" and h == "codex":
                    both_started.wait()
                    # Primary codex hits quota while claude-code is actively busy with turn:qf-2!
                    return 75, "", "HTTP 429 rate limit exceeded"
                if post_id == "turn:qf-2" and h == "claude-code":
                    both_started.wait()
                    time.sleep(0.1)
                edge.mark_handled(post_id)
                with lock:
                    answered_posts.append(post_id)
                    if len(answered_posts) == 2:
                        handlers[signal.SIGTERM](None, None)
                return 0

            with (
                mock.patch.object(
                    aa.signal,
                    "signal",
                    side_effect=lambda s, h: handlers.__setitem__(s, h),
                ),
                mock.patch("builtins.print"),
            ):
                aa.run_forever(
                    cfg,
                    lambda: "tok-qf",
                    http=edge,
                    run_harness=run_harness,
                    sleep=lambda _s: None,
                )

            self.assertEqual(
                set(answered_posts),
                {"turn:qf-1", "turn:qf-2"},
            )
            self.assertIn(("turn:qf-1", "codex"), runs)
            self.assertIn(("turn:qf-1", "claude-code"), runs)
            self.assertIn(("turn:qf-2", "claude-code"), runs)
            self.assertEqual(edge.releases, [])

    def test_sigterm_terminates_active_subprocesses_without_orphans(self):
        with tempfile.TemporaryDirectory() as tmp:
            pid_file_1 = Path(tmp) / "pid1.txt"
            pid_file_2 = Path(tmp) / "pid2.txt"
            script = (
                "import os, sys, time; "
                "from pathlib import Path; "
                "Path(sys.argv[1]).write_text(str(os.getpid()), encoding='utf-8'); "
                "time.sleep(60)"
            )
            cfg = _multi_cfg(
                maxConcurrent=2,
                maxPerHarness=1,
                harnesses=[
                    {
                        "name": "codex",
                        "provider": "codex",
                        "authCheck": False,
                        "harness": [sys.executable, "-c", script, str(pid_file_1)],
                        "allowedToolsFlag": None,
                    },
                    {
                        "name": "claude-code",
                        "provider": "claude-code",
                        "authCheck": False,
                        "harness": [sys.executable, "-c", script, str(pid_file_2)],
                        "allowedToolsFlag": None,
                    },
                ],
            )
            edge = QueuedEdge(
                [
                    _turn_row("turn:term-1", "conv-1"),
                    _turn_row("turn:term-2", "conv-2"),
                ]
            )
            handlers = {}

            def stopper():
                deadline = time.time() + 5.0
                while time.time() < deadline:
                    if pid_file_1.exists() and pid_file_2.exists():
                        break
                    time.sleep(0.02)
                handlers[signal.SIGTERM](None, None)

            t = threading.Thread(target=stopper, daemon=True)
            t.start()
            with (
                mock.patch.object(
                    aa.signal,
                    "signal",
                    side_effect=lambda s, h: handlers.__setitem__(s, h),
                ),
                mock.patch("builtins.print"),
            ):
                aa.run_forever(
                    cfg,
                    lambda: "tok-term",
                    http=edge,
                    sleep=lambda _s: None,
                    shutdown_grace_seconds=0.1,
                )
            t.join(timeout=2.0)

            self.assertTrue(pid_file_1.exists())
            self.assertTrue(pid_file_2.exists())
            for pf in (pid_file_1, pid_file_2):
                pid = int(pf.read_text(encoding="utf-8").strip())
                with self.assertRaises(ProcessLookupError):
                    os.kill(pid, 0)
            # Both interrupted turns had their claims released cleanly.
            released_ids = {item["postId"] for item in edge.releases}
            self.assertEqual(released_ids, {"turn:term-1", "turn:term-2"})

    def test_idle_harness_preferred_before_second_slot_when_max_per_harness_gt_1(self):
        cfg = _multi_cfg(maxConcurrent=3, maxPerHarness=2)
        edge = QueuedEdge(
            [
                _turn_row("turn:pref-1", "conv-1"),
                _turn_row("turn:pref-2", "conv-2"),
                _turn_row("turn:pref-3", "conv-3"),
            ]
        )
        handlers = {}
        all_three = threading.Barrier(3, timeout=3.0)
        lock = threading.Lock()
        assigned: dict[str, str] = {}
        finished = 0

        def run_harness(argv, env):
            nonlocal finished
            post_id = env["AXLE_MENTION_POST_ID"]
            with lock:
                assigned[post_id] = env["AXLE_HARNESS"]
            all_three.wait()
            edge.mark_handled(post_id)
            with lock:
                finished += 1
                if finished == 3:
                    handlers[signal.SIGTERM](None, None)
            return 0

        with (
            mock.patch.object(
                aa.signal, "signal", side_effect=lambda s, h: handlers.__setitem__(s, h)
            ),
            mock.patch("builtins.print"),
        ):
            aa.run_forever(
                cfg,
                lambda: "tok-pref",
                http=edge,
                run_harness=run_harness,
                sleep=lambda _s: None,
            )

        self.assertEqual(assigned["turn:pref-1"], "codex")
        self.assertEqual(assigned["turn:pref-2"], "claude-code")
        self.assertEqual(assigned["turn:pref-3"], "codex")

    def test_all_harnesses_hit_quota_concurrently_releases_and_reports_quota(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_file = str(Path(tmp) / "state.json")
            cfg = _multi_cfg(state_file=state_file, maxConcurrent=2, maxPerHarness=1)
            edge = QueuedEdge(
                [
                    _turn_row("turn:allq-1", "conv-1"),
                    _turn_row("turn:allq-2", "conv-2"),
                ]
            )
            handlers = {}
            both_hit = threading.Barrier(2, timeout=3.0)
            lock = threading.Lock()
            quota_hits = 0

            def run_harness(argv, env):
                nonlocal quota_hits
                both_hit.wait()
                with lock:
                    quota_hits += 1
                    if quota_hits == 2:
                        # Let releases + quota heartbeats flush before stopping.
                        threading.Timer(
                            0.05, lambda: handlers[signal.SIGTERM](None, None)
                        ).start()
                return 75, "", "rate limit exceeded"

            with (
                mock.patch.object(
                    aa.signal,
                    "signal",
                    side_effect=lambda s, h: handlers.__setitem__(s, h),
                ),
                mock.patch("builtins.print"),
            ):
                aa.run_forever(
                    cfg,
                    lambda: "tok-allq",
                    http=edge,
                    run_harness=run_harness,
                    sleep=lambda _s: None,
                )

            released = {item["postId"]: item.get("category") for item in edge.releases}
            self.assertEqual(
                released,
                {
                    "turn:allq-1": "quota_exhausted",
                    "turn:allq-2": "quota_exhausted",
                },
            )
            self.assertTrue(
                any(hb.get("status") == "quota" for hb in edge.heartbeats),
                f"expected quota heartbeat, got {edge.heartbeats}",
            )

    def test_single_harness_concurrency_parallelizes_different_conversations(self):
        cfg = aa.load_config_dict(
            {
                "mcpBase": "http://127.0.0.1",
                "responder": "claude-code",
                "tokenCommand": ["print-token"],
                "timeoutSeconds": 0,
                "heartbeatSeconds": 30,
                "modelAuth": False,
                "maxConcurrent": 2,
                "maxPerHarness": 2,
                "harness": ["stub-claude", "-p"],
                "allowedToolsFlag": None,
            }
        )
        edge = QueuedEdge(
            [
                _turn_row("turn:s-1", "conv-A"),
                _turn_row("turn:s-2", "conv-B"),
            ]
        )
        handlers = {}
        both_running = threading.Barrier(2, timeout=3.0)
        lock = threading.Lock()
        active = 0
        max_active = 0
        done = 0

        def run_harness(argv, env):
            nonlocal active, max_active, done
            with lock:
                active += 1
                max_active = max(max_active, active)
            both_running.wait()
            edge.mark_handled(env["AXLE_MENTION_POST_ID"])
            with lock:
                active -= 1
                done += 1
                if done == 2:
                    handlers[signal.SIGTERM](None, None)
            return 0

        with (
            mock.patch.object(
                aa.signal, "signal", side_effect=lambda s, h: handlers.__setitem__(s, h)
            ),
            mock.patch("builtins.print"),
        ):
            aa.run_forever(
                cfg,
                lambda: "tok-single-conc",
                http=edge,
                run_harness=run_harness,
                sleep=lambda _s: None,
            )

        self.assertEqual(max_active, 2)

    def test_concurrent_wait_sends_exclude_post_ids_for_waking_rows_and_throttles_heartbeats(
        self,
    ):
        cfg = _multi_cfg(maxConcurrent=2, maxPerHarness=1, heartbeatSeconds=30)
        edge = QueuedEdge(
            [
                _turn_row("turn:exc-1", "conv-1"),
                _turn_row("turn:exc-2", "conv-2"),
            ]
        )
        handlers = {}
        both_running = threading.Barrier(2, timeout=3.0)
        lock = threading.Lock()
        done = 0

        def run_harness(argv, env):
            nonlocal done
            post_id = env["AXLE_MENTION_POST_ID"]
            # Both rows remain `waking` until after both_running.wait()!
            both_running.wait()
            edge.mark_handled(post_id)
            with lock:
                done += 1
                if done == 2:
                    handlers[signal.SIGTERM](None, None)
            return 0

        with (
            mock.patch.object(
                aa.signal, "signal", side_effect=lambda s, h: handlers.__setitem__(s, h)
            ),
            mock.patch("builtins.print"),
        ):
            aa.run_forever(
                cfg,
                lambda: "tok-exc",
                http=edge,
                run_harness=run_harness,
                sleep=lambda _s: None,
            )

        self.assertTrue(
            any("excludePostIds=turn%3Aexc-1" in p for p in edge.wait_paths),
            f"expected excludePostIds for waking turn:exc-1 in {edge.wait_paths}",
        )
        # Heartbeats only sent on initial startup / slot changes (not on every wait loop).
        self.assertLessEqual(len(edge.heartbeats), 5)

    def test_legacy_duplicate_waking_redelivery_throttles_heartbeats(self):
        cfg = _multi_cfg(maxConcurrent=2, maxPerHarness=1, heartbeatSeconds=30)
        edge = QueuedEdge([])
        handlers = {}
        turn1 = _turn_row("turn:legacy-1", "conv-1")
        started = threading.Event()
        release = threading.Event()

        def legacy_wait(_row):
            # Older Control API ignores excludePostIds and re-delivers waking turn1.
            return turn1

        edge.wait_callback = legacy_wait

        def run_harness(argv, env):
            started.set()
            release.wait(timeout=3.0)
            handlers[signal.SIGTERM](None, None)
            return 0

        def watcher():
            self.assertTrue(started.wait(timeout=2.0))
            # Let duplicate backoff loop run several 0.25s ticks.
            time.sleep(0.65)
            release.set()

        t = threading.Thread(target=watcher, daemon=True)
        t.start()
        with (
            mock.patch.object(
                aa.signal, "signal", side_effect=lambda s, h: handlers.__setitem__(s, h)
            ),
            mock.patch("builtins.print"),
        ):
            aa.run_forever(
                cfg,
                lambda: "tok-legacy",
                http=edge,
                run_harness=run_harness,
                sleep=lambda _s: None,
            )
        t.join(timeout=2.0)

        self.assertGreaterEqual(edge.waits, 3)
        # Heartbeat MUST stay strictly throttled to hb_interval/slot changes (not 1 per 0.25s tick).
        self.assertLessEqual(
            len(edge.heartbeats),
            3,
            f"expected throttled heartbeats during duplicate backoff, got {len(edge.heartbeats)}",
        )

    def test_busy_conversation_defers_without_holding_slot_or_starving_other_conversations(
        self,
    ):
        cfg = _multi_cfg(maxConcurrent=2, maxPerHarness=1, heartbeatSeconds=30)
        edge = QueuedEdge(
            [
                _mention_row("mm-1", "thread-A"),
                _mention_row("mm-2", "thread-A"),
                _mention_row("mm-3", "thread-B"),
            ]
        )
        handlers = {}
        mm1_and_mm3_parallel = threading.Barrier(2, timeout=3.0)
        lock = threading.Lock()
        timeline: list[tuple[str, str]] = []
        active_thread_a = 0
        max_thread_a = 0
        done = 0

        def run_harness(argv, env):
            nonlocal active_thread_a, max_thread_a, done
            post_id = env["AXLE_MENTION_POST_ID"]
            with lock:
                timeline.append(("start", post_id))
                if post_id in ("mm-1", "mm-2"):
                    active_thread_a += 1
                    max_thread_a = max(max_thread_a, active_thread_a)
            if post_id in ("mm-1", "mm-3"):
                # mm-3 MUST run concurrently with mm-1 while mm-2 (same thread as mm-1) is deferred!
                mm1_and_mm3_parallel.wait()
            edge.mark_handled(post_id)
            with lock:
                timeline.append(("end", post_id))
                if post_id in ("mm-1", "mm-2"):
                    active_thread_a -= 1
                done += 1
                if done == 3:
                    handlers[signal.SIGTERM](None, None)
            return 0

        with (
            mock.patch.object(
                aa.signal, "signal", side_effect=lambda s, h: handlers.__setitem__(s, h)
            ),
            mock.patch("builtins.print"),
        ):
            aa.run_forever(
                cfg,
                lambda: "tok-defer",
                http=edge,
                run_harness=run_harness,
                sleep=lambda _s: None,
            )

        self.assertEqual(max_thread_a, 1)
        self.assertEqual(edge.releases, [])
        self.assertEqual(edge.wake_expirations, [])
        self.assertTrue(
            any(
                r.get("postId") == "mm-2" and r.get("defer") is True
                for r in edge.deferred_releases
            ),
            f"expected mm-2 to be cleanly deferred, got {edge.deferred_releases}",
        )
        # mm-2 starts only after mm-1 ends, and all 3 posts completed.
        self.assertLess(
            timeline.index(("end", "mm-1")), timeline.index(("start", "mm-2"))
        )
        self.assertIn(("end", "mm-3"), timeline)

    def test_keepalive_renew_extends_waking_lease_during_slow_harness_boot(self):
        cfg = _multi_cfg(maxConcurrent=2, maxPerHarness=1)
        # Fast heartbeat interval in test to prove keepalive renewals extend wakingUntil past wake_seconds.
        cfg["heartbeatSeconds"] = 0.08
        edge = QueuedEdge(
            [
                _turn_row("turn:slow-boot-1", "conv-1"),
            ],
            wake_seconds=0.25,
        )
        handlers = {}

        def run_harness(argv, env):
            post_id = env["AXLE_MENTION_POST_ID"]
            # Stay in `waking` for > wake_seconds (0.25s) before acking/replying.
            time.sleep(0.45)
            # Trigger a live wait check without excludePostIds to verify wakingUntil did NOT expire.
            _st, _body = edge(
                cfg,
                "tok-boot",
                "GET",
                "/mentions/wait?responder=hub-assistant&timeout=0",
                None,
                5,
            )
            edge.mark_handled(post_id)
            handlers[signal.SIGTERM](None, None)
            return 0

        with (
            mock.patch.object(
                aa.signal, "signal", side_effect=lambda s, h: handlers.__setitem__(s, h)
            ),
            mock.patch("builtins.print"),
        ):
            aa.run_forever(
                cfg,
                lambda: "tok-boot",
                http=edge,
                run_harness=run_harness,
                sleep=lambda _s: None,
            )

        self.assertGreaterEqual(len(edge.renews), 2)
        self.assertEqual(edge.wake_expirations, [])
        self.assertEqual(edge.releases, [])


class AutoHarnessesPromptInheritanceTests(unittest.TestCase):
    def test_auto_harnesses_inherit_custom_prompt_from_single_harness(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            override_prompt = tmp / "override-prompt.md"
            override_prompt.write_text("# local override\n", encoding="utf-8")
            mcp_axle = tmp / "mcp-axle.json"
            mcp_axle.write_text("{}", encoding="utf-8")

            custom_prompt_text = (
                f"Read {override_prompt} and follow it. Use local runbook rules."
            )
            cfg = aa.load_config_dict(
                {
                    "mcpBase": "https://mcp.example.com",
                    "responder": "cursor",
                    "tokenCommand": ["print-token"],
                    "autoHarnesses": True,
                    "workspace": str(tmp),
                    "harness": [
                        "cursor-agent",
                        "-p",
                        "--output-format",
                        "text",
                        "--workspace",
                        str(tmp),
                        "--trust",
                        "--approve-mcps",
                        custom_prompt_text,
                    ],
                    "allowedToolsFlag": None,
                }
            )
            entries = maw.build_auto_harnesses(
                cfg,
                which=lambda b: (
                    f"/usr/local/bin/{b}"
                    if b in ("cursor-agent", "claude", "codex", "agy")
                    else None
                ),
            )
            by_name = {e["name"]: e for e in entries}
            self.assertEqual(
                set(by_name), {"cursor-agent", "claude-code", "codex", "antigravity"}
            )

            # Codex and Antigravity inherit the exact custom prompt text.
            self.assertEqual(by_name["codex"]["harness"][-1], custom_prompt_text)
            self.assertEqual(by_name["antigravity"]["harness"][-1], custom_prompt_text)

            # Claude Code inherits the override prompt file and uses existing mcp-axle.json when .mcp.json is absent.
            claude_argv = by_name["claude-code"]["harness"]
            prompt_idx = claude_argv.index("--append-system-prompt-file")
            self.assertEqual(claude_argv[prompt_idx + 1], str(override_prompt))
            mcp_idx = claude_argv.index("--mcp-config")
            self.assertEqual(claude_argv[mcp_idx + 1], str(mcp_axle))

    def test_auto_harnesses_inherit_claude_prompt_file_and_mcp_config(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            custom_prompt = tmp / "hub-custom-prompt.md"
            custom_prompt.write_text("# hub custom\n", encoding="utf-8")
            custom_mcp = tmp / "custom-mcp.json"
            custom_mcp.write_text("{}", encoding="utf-8")

            cfg = aa.load_config_dict(
                {
                    "mcpBase": "https://mcp.example.com",
                    "responder": "claude-code",
                    "tokenCommand": ["print-token"],
                    "autoHarnesses": True,
                    "workspace": str(tmp),
                    "harness": [
                        "claude",
                        "-p",
                        "--strict-mcp-config",
                        "--mcp-config",
                        str(custom_mcp),
                        "--tools",
                        "",
                        "--permission-mode",
                        "dontAsk",
                        "--no-session-persistence",
                        "--append-system-prompt-file",
                        str(custom_prompt),
                    ],
                }
            )
            entries = maw.build_auto_harnesses(
                cfg,
                which=lambda b: (
                    f"/usr/local/bin/{b}"
                    if b in ("cursor-agent", "claude", "codex", "agy")
                    else None
                ),
            )
            by_name = {e["name"]: e for e in entries}
            # Cursor, Codex, and Antigravity inherit a prompt pointing at custom_prompt instead of generic prompt.md.
            for name in ("cursor-agent", "codex", "antigravity"):
                self.assertIn(str(custom_prompt), by_name[name]["harness"][-1])
                self.assertNotIn("Read prompt.md ", by_name[name]["harness"][-1])

    def test_auto_harnesses_inline_custom_prompt_and_sandbox_inheritance(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            inline_prompt = "Follow local incident SOP and reply concisely."
            cfg = aa.load_config_dict(
                {
                    "mcpBase": "https://mcp.example.com",
                    "responder": "cursor",
                    "tokenCommand": ["print-token"],
                    "autoHarnesses": True,
                    "workspace": tmpdir,
                    "harness": [
                        "cursor-agent",
                        "-p",
                        "--sandbox",
                        "workspace-write",
                        inline_prompt,
                    ],
                    "allowedToolsFlag": None,
                }
            )
            entries = maw.build_auto_harnesses(
                cfg,
                which=lambda b: (
                    f"/usr/local/bin/{b}"
                    if b in ("cursor-agent", "claude", "codex", "agy")
                    else None
                ),
            )
            by_name = {e["name"]: e for e in entries}
            codex_argv = by_name["codex"]["harness"]
            self.assertEqual(
                codex_argv[codex_argv.index("--sandbox") + 1], "workspace-write"
            )
            self.assertEqual(codex_argv[-1], inline_prompt)
            claude_argv = by_name["claude-code"]["harness"]
            self.assertEqual(claude_argv[claude_argv.index("-p") + 1], inline_prompt)


if __name__ == "__main__":
    unittest.main()
