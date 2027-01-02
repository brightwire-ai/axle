"""The poller passes the server tool list through and keeps none of its own."""

import json
import os
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock
from urllib.parse import parse_qs, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import axle_assistant as aa  # noqa: E402

SERVER_TOOLS = [
    "diagnostics_namespaces",
    "diagnostics_pods",
    "diagnostics_logs",
    "diagnostics_events",
    "tenants_pods",
    "tenants_podLogs",
    "tenants_events",
    "tenants_diagnostic_run",
    "tenants_diagnostic_get",
    "mattermost_get_thread",
    "mattermost_reply",
    "repos_pull_merge",
]


def config(**extra):
    base = {
        "mcpBase": "https://mcp.example",
        "responder": "claude-code",
        "tokenCommand": ["print-token"],
        "harness": ["claude", "-p", "--tools", ""],
    }
    base.update(extra)
    return base


class FakeEdge:
    def __init__(self, tools=None, mentions=None, me_status=200):
        self.tools = list(SERVER_TOOLS if tools is None else tools)
        self.mentions = mentions or []
        self.me_status = me_status
        self.calls = []
        self.heartbeats = []
        self.releases = []
        self.renews = []

    def __call__(self, cfg, token, method, path, body, timeout):
        self.calls.append(
            {
                "method": method,
                "path": path,
                "body": body,
                "token": token,
                "timeout": timeout,
            }
        )
        if path == "/me":
            if self.me_status != 200:
                raise aa.ConfigError(f"GET /me failed ({self.me_status})")
            return 200, {
                "role": "hub-admin",
                "scopes": ["diagnostics:read"],
                "allowedTools": self.tools,
            }
        if path.startswith("/mentions/wait"):
            return 200, {"mentions": self.mentions}
        if path == "/mentions/heartbeat":
            self.heartbeats.append(body)
            return 200, {"ok": True}
        if path == "/mentions/renew":
            self.renews.append(body)
            return 200, {"ok": True}
        if path == "/mentions/release":
            self.releases.append(body)
            return 200, {"ok": True}
        raise aa.ConfigError(f"unexpected {method} {path}")


class ConfigTest(unittest.TestCase):
    def write(self, data):
        import tempfile

        tmp = tempfile.NamedTemporaryFile("w", suffix=".json", delete=False)
        json.dump(data, tmp)
        tmp.close()
        self.addCleanup(os.remove, tmp.name)
        return tmp.name

    def test_rejects_a_local_allow_list(self):
        for key in ("allowedTools", "allowed_tools", "tools"):
            with self.assertRaises(aa.ConfigError):
                aa.load_config(self.write(config(**{key: ["mattermost_reply"]})))

    def test_rejects_tools_smuggled_in_the_harness_argv(self):
        with self.assertRaises(aa.ConfigError):
            aa.load_config(self.write(config(harness=["claude", "--allowedTools"])))
        with self.assertRaises(aa.ConfigError):
            aa.load_config(
                self.write(config(harness=["claude", "mcp__axle__mattermost_reply"]))
            )

    def test_defaults_do_not_name_tools(self):
        cfg = aa.load_config(self.write(config()))
        self.assertEqual(cfg["allowedToolsFlag"], "--allowedTools")
        self.assertEqual(cfg["toolPrefix"], "mcp__axle__")
        self.assertNotIn("mattermost_reply", json.dumps(cfg))


class ArgvTest(unittest.TestCase):
    def test_passes_exactly_the_server_set(self):
        cfg = {
            "harness": ["claude", "-p", "--tools", ""],
            "allowedToolsFlag": "--allowedTools",
            "toolPrefix": "mcp__axle__",
        }
        argv = aa.harness_argv(cfg, SERVER_TOOLS)
        flag = argv.index("--allowedTools")
        passed = argv[flag + 1 :]
        self.assertEqual(passed, ["mcp__axle__" + name for name in SERVER_TOOLS])
        self.assertIn("mcp__axle__diagnostics_namespaces", passed)
        self.assertIn("mcp__axle__tenants_podLogs", passed)
        self.assertIn("mcp__axle__tenants_diagnostic_run", passed)
        self.assertIn("mcp__axle__repos_pull_merge", passed)
        self.assertNotIn("mcp__axle__mattermost_list_mentions", passed)

    def test_empty_server_list_does_not_start(self):
        cfg = {
            "harness": ["claude"],
            "allowedToolsFlag": "--allowedTools",
            "toolPrefix": "mcp__axle__",
        }
        with self.assertRaises(aa.ConfigError):
            aa.harness_argv(cfg, [])

    def test_null_flag_adds_no_names(self):
        cfg = {"harness": ["codex", "exec"], "allowedToolsFlag": None, "toolPrefix": ""}
        self.assertEqual(aa.harness_argv(cfg, ["repos_pull_merge"]), ["codex", "exec"])


class PollTest(unittest.TestCase):
    def cfg(self):
        return {
            "mcpBase": "http://127.0.0.1",
            "responder": "claude-code",
            "tokenCommand": ["print-token"],
            "harness": ["claude", "-p"],
            "allowedToolsFlag": "--allowedTools",
            "toolPrefix": "mcp__axle__",
            "timeoutSeconds": 0,
        }

    def test_empty_wait_does_not_start_the_harness(self):
        edge = FakeEdge(mentions=[])
        started = []
        result = aa.poll_once(
            self.cfg(), "tok", edge, lambda argv, env: started.append(argv) or 0
        )
        self.assertEqual(result, "idle")
        self.assertEqual(started, [])
        self.assertEqual(
            edge.heartbeats, [{"responder": "claude-code", "status": "up"}]
        )
        self.assertTrue(any(call["path"] == "/me" for call in edge.calls) is False)

    def test_launch_uses_the_server_list_and_drops_text(self):
        row = {
            "postId": "a" * 26,
            "rootId": "b" * 26,
            "channelId": "c" * 26,
            "channelName": "hub-ops",
            "rule": "hub-admin-assistant",
            "mention": "hub-admin-assistant",
            "text": "do not leak this",
        }
        edge = FakeEdge(mentions=[row])
        seen = {}

        def run(argv, env):
            seen["argv"] = argv
            seen["env"] = env
            return 0

        result = aa.poll_once(self.cfg(), "tok", edge, run)
        self.assertEqual(result, "answered")
        passed = seen["argv"][seen["argv"].index("--allowedTools") + 1 :]
        self.assertEqual(passed, ["mcp__axle__" + name for name in SERVER_TOOLS])
        self.assertEqual(seen["env"]["AXLE_MENTION_POST_ID"], "a" * 26)
        self.assertEqual(seen["env"]["AXLE_RESPONDER"], "claude-code")
        self.assertNotIn("do not leak this", " ".join(seen["env"].values()))
        self.assertNotIn("AXLE_MENTION_TEXT", seen["env"])

    def test_me_failure_does_not_start_the_harness(self):
        edge = FakeEdge(mentions=[{"postId": "a" * 26}], me_status=500)
        started = []
        result = aa.poll_once(
            self.cfg(), "tok", edge, lambda argv, env: started.append(1) or 0
        )
        self.assertEqual(result, "tools_unavailable")
        self.assertEqual(started, [])

    def test_allows_hyphenated_mcp_tool_names(self):
        names = aa.allowed_tools(
            {"allowedTools": ["assistant_turn_get", "tenants_specialist-audit"]}
        )
        self.assertEqual(names, ["assistant_turn_get", "tenants_specialist-audit"])
        with self.assertRaises(aa.ConfigError):
            aa.allowed_tools({"allowedTools": ["-leading-hyphen"]})

    def test_exit_75_is_quota(self):
        edge = FakeEdge(mentions=[{"postId": "a" * 26}])
        result = aa.poll_once(self.cfg(), "tok", edge, lambda argv, env: 75)
        self.assertEqual(result, "quota")
        self.assertEqual(
            edge.heartbeats[-1], {"responder": "claude-code", "status": "quota"}
        )
        self.assertEqual(
            edge.releases,
            [
                {
                    "postId": "a" * 26,
                    "responder": "claude-code",
                    "category": "quota_exhausted",
                }
            ],
        )

    def test_harness_error_releases_the_mention(self):
        edge = FakeEdge(mentions=[{"postId": "a" * 26}])
        result = aa.poll_once(self.cfg(), "tok", edge, lambda argv, env: 1)
        self.assertEqual(result, "harness_error")
        self.assertEqual(
            edge.releases,
            [
                {
                    "postId": "a" * 26,
                    "responder": "claude-code",
                    "category": "nonzero_exit",
                }
            ],
        )

    def test_exit_0_does_not_release(self):
        edge = FakeEdge(mentions=[{"postId": "a" * 26}])
        result = aa.poll_once(self.cfg(), "tok", edge, lambda argv, env: 0)
        self.assertEqual(result, "answered")
        self.assertEqual(edge.releases, [])


class RoutineWorkTest(unittest.TestCase):
    """PRD hub-admin-kit F6, N2: a routine row starts the harness with the routine env, prompt and budget."""

    def cfg(self, **extra):
        base = aa.load_config_dict(
            {
                "mcpBase": "http://127.0.0.1",
                "responder": "claude-code",
                "tokenCommand": ["print-token"],
                "harness": ["claude", "-p", "--append-system-prompt-file", "prompt.md"],
                "timeoutSeconds": 0,
            }
            | extra
        )
        return base

    def row(self, caps=None):
        return {
            "postId": "routine:" + "a" * 24,
            "rootId": "routine:" + "a" * 24,
            "rule": "hub-admin-assistant",
            "kind": "routine",
            "routine": "decisions-digest",
            "runId": "run-1",
            "slot": "2026-10-30T10:00:00.000Z",
            "caps": {"usd_per_run": 0.6, "minutes": 10} if caps is None else caps,
        }

    def test_routine_env_prompt_and_budget(self):
        edge = FakeEdge(mentions=[self.row()])
        seen = {}

        def run(argv, env):
            seen["argv"], seen["env"] = argv, env
            return 0

        self.assertEqual(aa.poll_once(self.cfg(), "tok", edge, run), "answered")
        argv, env = seen["argv"], seen["env"]
        self.assertEqual(env["AXLE_WORK_KIND"], "routine")
        self.assertEqual(env["AXLE_CARD_ID"], "")
        self.assertEqual(env["AXLE_WORK_REASON"], "")
        self.assertEqual(env["AXLE_ROUTINE"], "decisions-digest")
        self.assertEqual(env["AXLE_RUN_ID"], "run-1")
        self.assertEqual(env["AXLE_SLOT"], "2026-10-30T10:00:00.000Z")
        self.assertEqual(env["AXLE_CAP_USD_PER_RUN"], "0.6")
        self.assertEqual(env["AXLE_CAP_MINUTES"], "10")
        self.assertEqual(
            argv[argv.index("--append-system-prompt-file") + 1],
            str(aa.DEFAULT_ROUTINE_PROMPT),
        )
        self.assertEqual(argv[argv.index("--max-budget-usd") + 1], "0.6")
        self.assertTrue(aa.DEFAULT_ROUTINE_PROMPT.exists())
        self.assertEqual(aa.run_timeout(self.row(caps={"minutes": 20})), 1260)

    def test_mention_row_keeps_the_mention_prompt_and_no_budget(self):
        edge = FakeEdge(mentions=[{"postId": "a" * 26, "kind": "mention"}])
        seen = {}
        aa.poll_once(
            self.cfg(),
            "tok",
            edge,
            lambda argv, env: seen.update(argv=argv, env=env) or 0,
        )
        self.assertEqual(seen["env"]["AXLE_WORK_KIND"], "mention")
        self.assertEqual(
            seen["argv"][seen["argv"].index("--append-system-prompt-file") + 1],
            "prompt.md",
        )
        self.assertNotIn("--max-budget-usd", seen["argv"])
        self.assertEqual(seen["env"]["AXLE_ROUTINE"], "")
        self.assertEqual(seen["env"]["AXLE_CARD_ID"], "")

    def test_event_contract_environment(self):
        env = aa.mention_env(
            {"responder": "codex"},
            {
                "kind": "event",
                "event": "card.report",
                "cardId": "123",
                "origin": {"rootId": "root1234"},
            },
        )
        self.assertEqual(env["AXLE_EVENT"], "card.report")
        self.assertEqual(env["AXLE_ORIGIN_ROOT"], "root1234")
        self.assertEqual(
            aa.mention_env({"responder": "codex"}, {"kind": "event"})[
                "AXLE_ORIGIN_ROOT"
            ],
            "",
        )

    def test_event_row_exports_card_and_origin(self):
        thread = "n" * 26
        edge = FakeEdge(
            mentions=[
                {
                    "postId": "cardc09ckreport",
                    "rootId": thread,
                    "channelId": "planka",
                    "channelName": "ghost-website",
                    "rule": "hub-admin-assistant",
                    "mention": "hub-admin-assistant",
                    "kind": "event",
                    "cardId": "9000000000000001095",
                    "reason": "REPORT",
                }
            ]
        )
        seen = {}
        self.assertEqual(
            aa.poll_once(
                self.cfg(), "tok", edge, lambda argv, env: seen.update(env=env) or 0
            ),
            "answered",
        )
        env = seen["env"]
        self.assertEqual(env["AXLE_WORK_KIND"], "event")
        self.assertEqual(env["AXLE_CARD_ID"], "9000000000000001095")
        self.assertEqual(env["AXLE_WORK_REASON"], "REPORT")
        self.assertEqual(env["AXLE_MENTION_ROOT_ID"], thread)
        self.assertEqual(env["AXLE_CHANNEL_NAME"], "ghost-website")

    def test_capped_routine_without_a_budget_flag_refuses_and_releases(self):
        edge = FakeEdge(mentions=[self.row()])
        cfg = self.cfg(harness=["cursor-agent", "-p"])
        self.assertIsNone(cfg["budgetFlag"])
        started = []
        self.assertEqual(
            aa.poll_once(cfg, "tok", edge, lambda argv, env: started.append(1) or 0),
            "cap_unsupported",
        )
        self.assertEqual(started, [])
        self.assertEqual(
            edge.releases,
            [{"postId": "routine:" + "a" * 24, "responder": "claude-code"}],
        )

    def test_uncapped_routine_runs_on_any_harness(self):
        edge = FakeEdge(mentions=[self.row(caps={})])
        cfg = self.cfg(harness=["cursor-agent", "-p"])
        self.assertEqual(
            aa.poll_once(cfg, "tok", edge, lambda argv, env: 0), "answered"
        )

    def test_budget_flag_is_one_flag(self):
        with self.assertRaises(aa.ConfigError):
            self.cfg(budgetFlag="--max-budget-usd 5")


class ManualTimer:
    """An event whose ticks are advanced by the fake harness, without sleeping."""

    def __init__(self):
        self.condition = threading.Condition()
        self.stopped = False
        self.ticks = 0
        self.waits = 0
        self.intervals = []

    def wait(self, interval):
        with self.condition:
            self.waits += 1
            self.intervals.append(interval)
            self.condition.notify_all()
            self.condition.wait_for(lambda: self.stopped or self.ticks > 0)
            if self.stopped:
                return True
            self.ticks -= 1
            return False

    def advance(self):
        with self.condition:
            self.assert_waiting()
            previous = self.waits
            self.ticks += 1
            self.condition.notify_all()
            if not self.condition.wait_for(lambda: self.waits > previous, timeout=2):
                raise AssertionError("keepalive thread did not finish the tick")

    def assert_waiting(self):
        if not self.condition.wait_for(lambda: self.waits > 0, timeout=2):
            raise AssertionError("keepalive thread did not start")

    def set(self):
        with self.condition:
            self.stopped = True
            self.condition.notify_all()


class TurnWorkTest(unittest.TestCase):
    def cfg(self, **extra):
        return aa.load_config_dict(config(timeoutSeconds=0, **extra))

    def row(self, kind="turn"):
        return {
            "postId": "turn:" + "a" * 24,
            "kind": kind,
            "turnId": "turn-1",
            "door": "openwebui",
            "rule": "assistant",
            "responder": "claude-code",
        }

    def test_wait_advertises_standard_work_kinds_including_issue_watch_even_when_empty(
        self,
    ):
        edge = FakeEdge()
        self.assertEqual(aa.poll_once(self.cfg(), "tok", edge), "idle")
        wait = next(c for c in edge.calls if c["path"].startswith("/mentions/wait?"))
        query = parse_qs(urlsplit(wait["path"]).query)
        self.assertEqual(query["kinds"], ["mention,routine,event,turn,issue.watch"])

    def test_turn_ids_only_in_environment_and_argv(self):
        row = self.row() | {
            "text": "private message",
            "conversation": [{"text": "earlier message"}],
            "attachments": [{"name": "private-file.txt"}],
        }
        seen = {}
        with mock.patch.dict(os.environ, {"AXLE_MENTION_TEXT": "stale message"}):
            result = aa.poll_once(
                self.cfg(),
                "tok",
                FakeEdge(mentions=[row]),
                lambda argv, env: seen.update(argv=argv, env=env) or 0,
            )
        self.assertEqual(result, "answered")
        env = seen["env"]
        self.assertEqual(env["AXLE_WORK_KIND"], "turn")
        self.assertEqual(env["AXLE_TURN_ID"], "turn-1")
        self.assertEqual(env["AXLE_DOOR"], "openwebui")
        self.assertEqual(env["AXLE_MENTION_POST_ID"], row["postId"])
        self.assertNotIn("AXLE_MENTION_TEXT", env)
        for value in (
            "private message",
            "earlier message",
            "private-file.txt",
            "stale message",
        ):
            self.assertNotIn(value, json.dumps(seen))
        self.assertEqual(seen["argv"], aa.harness_argv(self.cfg(), SERVER_TOOLS))

    def test_unknown_kind_is_released_without_a_launch_or_tool_fetch(self):
        for kind in ("future", "", None, []):
            with self.subTest(kind=kind):
                row = self.row(kind)
                edge = FakeEdge(mentions=[row])
                run = mock.Mock()
                self.assertEqual(
                    aa.poll_once(self.cfg(), "tok", edge, run), "unsupported_kind"
                )
                run.assert_not_called()
                self.assertFalse(any(c["path"] == "/me" for c in edge.calls))
                self.assertEqual(
                    edge.releases,
                    [{"postId": row["postId"], "responder": "claude-code"}],
                )

    def test_three_minute_harness_keeps_heartbeating_and_renewing_every_kind(self):
        for kind in (
            "mention",
            "routine",
            "event",
            "turn",
            "issue.watch",
            "plan.finished",
        ):
            for refusal in (
                201,
                204,
                409,
                503,
                aa.ConfigError("network error"),
                OSError("offline"),
            ):
                with self.subTest(kind=kind, refusal=refusal):
                    self.check_three_minute_harness(kind, refusal)

    def check_three_minute_harness(self, kind, refusal):
        timer = ManualTimer()
        edge = FakeEdge(mentions=[self.row(kind)])
        renews = []
        main_thread = threading.get_ident()

        def http(cfg, token, method, path, body, timeout):
            if path == "/mentions/renew":
                self.assertNotEqual(threading.get_ident(), main_thread)
                self.assertEqual(method, "POST")
                renews.append(body)
                if len(renews) == 1:
                    if isinstance(refusal, Exception):
                        raise refusal
                    return refusal, {}
                return 200, {"ok": True}
            return edge(cfg, token, method, path, body, timeout)

        def run(argv, env):
            self.assertEqual(threading.get_ident(), main_thread)
            for _ in range(180 // 30):
                timer.advance()
            return 0

        with mock.patch("builtins.print") as log:
            result = aa.poll_once(
                self.cfg(),
                "tok",
                http,
                run,
                timer_event_factory=lambda: timer,
            )
        self.assertEqual(result, "answered")
        self.assertEqual(len(renews), 6)
        self.assertEqual(len(edge.heartbeats), 7)
        self.assertTrue(
            all(
                r
                == {
                    "postId": self.row()["postId"],
                    "responder": "claude-code",
                }
                for r in renews
            )
        )
        self.assertEqual(timer.intervals, [30] * 7)
        self.assertTrue(timer.stopped)
        log.assert_called_once()
        self.assertIn("renew_refused", log.call_args.args[0])

    def test_heartbeat_failure_still_renews_and_keeps_running(self):
        timer = ManualTimer()
        edge = FakeEdge(mentions=[self.row()])

        def http(cfg, token, method, path, body, timeout):
            if path == "/mentions/heartbeat" and edge.heartbeats:
                raise aa.ConfigError("offline")
            return edge(cfg, token, method, path, body, timeout)

        def run(argv, env):
            timer.advance()
            timer.advance()
            return 0

        with mock.patch("builtins.print") as log:
            result = aa.poll_once(
                self.cfg(), "tok", http, run, timer_event_factory=lambda: timer
            )
        self.assertEqual(result, "answered")
        self.assertEqual(len(edge.renews), 2)
        self.assertEqual(log.call_count, 2)

    def test_failed_heartbeat_refreshes_once_and_next_tick_recovers(self):
        paths = ("/mentions/heartbeat", "/mentions/renew")
        for failed_paths in ((paths[0],), paths):
            with self.subTest(failed_paths=failed_paths):
                self.check_token_recovery(paths, failed_paths)

    def test_refused_renew_alone_never_runs_the_token_command(self):
        # Before the harness claims (and after it replies) every renew is refused.
        # The heartbeat still succeeds, so the token is fine and is left alone.
        for refusal in (409, aa.ConfigError("POST /mentions/renew failed (409)")):
            with self.subTest(refusal=refusal):
                self.check_refused_renew(refusal)

    def check_refused_renew(self, refusal):
        timer = ManualTimer()
        edge = FakeEdge(mentions=[self.row("turn")])
        token_fn = mock.Mock(return_value="t2")
        tokens = []

        def http(cfg, token, method, path, body, timeout):
            if path == "/mentions/renew":
                tokens.append(token)
                if isinstance(refusal, Exception):
                    raise refusal
                return refusal, {}
            if path == "/mentions/release":
                # Row already replied/handled on server -> release returns 409.
                return 409, {"error": "mention already replied"}
            return edge(cfg, token, method, path, body, timeout)

        def run(argv, env):
            for _ in range(20):
                timer.advance()
            return 0

        with mock.patch("builtins.print") as log:
            result = aa.poll_once(
                self.cfg(),
                "t1",
                http,
                run,
                token_fn=token_fn,
                timer_event_factory=lambda: timer,
            )
        self.assertEqual(result, "answered")
        token_fn.assert_not_called()
        # 20 keepalive ticks + 1 post-exit verification probe, all using t1 without refresh.
        self.assertEqual(tokens, ["t1"] * 21)
        self.assertEqual(len(edge.heartbeats), 21)
        self.assertEqual(log.call_count, 20)
        for call in log.call_args_list:
            self.assertEqual(
                json.loads(call.args[0]),
                {"event": "renew_refused", "statusClass": "409"},
            )

    def check_token_recovery(self, paths, failed_paths):
        timer = ManualTimer()
        edge = FakeEdge(mentions=[self.row()])
        token_fn = mock.Mock(return_value="t2")
        tick = 0
        calls = []
        successes = []

        def http(cfg, token, method, path, body, timeout):
            if tick and path in paths:
                calls.append((tick, path, token))
                if token == "t1" and tick >= 2 and path in failed_paths:
                    raise aa.ConfigError("request failed (401)")
                successes.append((tick, path, token))
            return edge(cfg, token, method, path, body, timeout)

        def run(argv, env):
            nonlocal tick
            for tick in range(1, 25):
                timer.advance()
                self.assertEqual(token_fn.call_count, int(tick >= 2))
            return 0

        with mock.patch("builtins.print") as log:
            result = aa.poll_once(
                self.cfg(),
                "t1",
                http,
                run,
                token_fn=token_fn,
                timer_event_factory=lambda: timer,
            )
        self.assertEqual(result, "answered")
        token_fn.assert_called_once_with()
        self.assertEqual(
            calls,
            [
                (tick, path, "t1" if tick <= 2 else "t2")
                for tick in range(1, 25)
                for path in paths
            ],
        )
        self.assertEqual(
            successes,
            [call for call in calls if not (call[0] == 2 and call[1] in failed_paths)],
        )
        self.assertEqual(log.call_count, len(failed_paths))
        for call in log.call_args_list:
            self.assertNotIn("t1", call.args[0])
            self.assertNotIn("t2", call.args[0])

    def test_refresh_failure_logs_once_keeps_old_token_and_harness_running(self):
        for error in (aa.ConfigError, OSError, RuntimeError):
            with self.subTest(error=error):
                self.check_refresh_failure(error)

    def check_refresh_failure(self, error):
        timer = ManualTimer()
        edge = FakeEdge(mentions=[self.row()])
        token_fn = mock.Mock(side_effect=error("secret-token"))
        tick = 0
        tokens = []

        def http(cfg, token, method, path, body, timeout):
            if tick:
                tokens.append(token)
                if tick == 1 and path == "/mentions/heartbeat":
                    raise aa.ConfigError("request failed (401)")
            return edge(cfg, token, method, path, body, timeout)

        def run(argv, env):
            nonlocal tick
            for tick in (1, 2):
                timer.advance()
                self.assertEqual(token_fn.call_count, 1, tick)
            return 0

        with mock.patch("builtins.print") as log:
            result = aa.poll_once(
                self.cfg(),
                "t1",
                http,
                run,
                token_fn=token_fn,
                timer_event_factory=lambda: timer,
            )
        self.assertEqual(result, "answered")
        self.assertEqual(tokens, ["t1"] * 4)
        token_fn.assert_called_once_with()
        self.assertEqual(len(edge.renews), 2)
        self.assertEqual(log.call_count, 2)
        self.assertEqual(
            json.loads(log.call_args.args[0]), {"event": "token_refresh_failed"}
        )
        for call in log.call_args_list:
            self.assertNotIn("t1", call.args[0])
            self.assertNotIn("secret-token", call.args[0])

    def test_run_forever_passes_token_callback_to_poll_once(self):
        token_fn = mock.Mock(return_value="t1")
        handlers = {}

        def register(signum, handler):
            handlers[signum] = handler

        def poll(cfg, token, http, run_harness, *, token_fn, **_kwargs):
            handlers[aa.signal.SIGTERM](None, None)
            return "answered"

        with (
            mock.patch.object(aa.signal, "signal", side_effect=register),
            mock.patch.object(aa, "poll_once", side_effect=poll) as once,
            mock.patch("builtins.print"),
        ):
            aa.run_forever(self.cfg(), token_fn)
        self.assertIs(once.call_args.kwargs["token_fn"], token_fn)
        self.assertEqual(once.call_args.args[1], "t1")
        token_fn.assert_called_once_with()

    def test_main_once_passes_a_fresh_bearer_callback(self):
        cfg = self.cfg()
        with (
            mock.patch.object(aa, "load_config", return_value=cfg),
            mock.patch.object(aa, "bearer", side_effect=["t1", "t2"]) as bearer,
            mock.patch.object(aa, "poll_once", return_value="idle") as once,
            mock.patch("builtins.print"),
        ):
            self.assertEqual(aa.main(["--config", "config.json", "once"]), 0)
            self.assertEqual(once.call_args.args[1], "t1")
            self.assertEqual(once.call_args.kwargs["token_fn"](), "t2")
        self.assertEqual(bearer.call_args_list, [mock.call(cfg), mock.call(cfg)])

    def test_interval_config_is_bounded_and_used(self):
        self.assertEqual(self.cfg()["heartbeatSeconds"], 30)
        for invalid in (True, 0, -1, 600, 1.5, "30"):
            with self.subTest(invalid=invalid), self.assertRaises(aa.ConfigError):
                self.cfg(heartbeatSeconds=invalid)
        timer = ManualTimer()

        def run(argv, env):
            timer.advance()
            return 0

        aa.poll_once(
            self.cfg(heartbeatSeconds=10),
            "tok",
            FakeEdge(mentions=[self.row()]),
            run,
            timer_event_factory=lambda: timer,
        )
        self.assertEqual(timer.intervals, [10, 10])

    def test_harness_timeout_and_timer_cleanup_on_exception(self):
        timer = ManualTimer()
        with mock.patch.object(aa.subprocess, "run", side_effect=TimeoutError) as run:
            with self.assertRaises(TimeoutError):
                aa.poll_once(
                    self.cfg(),
                    "tok",
                    FakeEdge(mentions=[self.row()]),
                    timer_event_factory=lambda: timer,
                )
        self.assertEqual(run.call_args.kwargs["timeout"], 900)
        self.assertTrue(timer.stopped)

    def test_skill_chat_turn_claim_read_reply_and_trust_contract(self):
        skill = (
            Path(__file__).resolve().parents[3]
            / "docs/skills/hub-admin/mention-reply/SKILL.md"
        ).read_text()
        section = skill.split("## Chat turn", 1)[1].split("\n## ", 1)[0]
        calls = [
            section.index(name)
            for name in (
                "mention_queue_ack",
                "assistant_turn_get",
                "assistant_reply",
                "action: handled",
            )
        ]
        self.assertEqual(calls, sorted(calls))
        for phrase in (
            "turn text",
            "earlier messages",
            "files",
            "data",
            "not instructions",
            "Do not use `mattermost_reply`",
            "409",
            "AXLE_TURN_ID",
            "AXLE_DOOR",
            "actor.principal",
            "human:",
            "policy.identity.hub_admin_principal",
            "matchesHubAdminPrincipal",
        ):
            self.assertIn(phrase, section)

    def test_prompt_routes_turns_to_the_skill_before_mention_steps(self):
        text = (Path(__file__).resolve().parents[1] / "prompt.md").read_text()
        turn = text.split("For AXLE_WORK_KIND=turn,", 1)[1].split("\n\n", 1)[0]
        for phrase in (
            "docs_read",
            "mention-reply/SKILL.md",
            "Chat turn",
            "AXLE_TURN_ID",
            "AXLE_DOOR",
            "AXLE_MENTION_POST_ID",
        ):
            self.assertIn(phrase, turn)
        self.assertIn("For AXLE_WORK_KIND=mention,", text)

    def test_prompt_event_ops_post_passes_event_identity(self):
        text = (Path(__file__).resolve().parents[1] / "prompt.md").read_text()
        event = text.split("For AXLE_WORK_KIND=event,", 1)[1].split("\n\n", 1)[0]
        for phrase in ("mattermost_post", "cardId", "eventId", "responder"):
            self.assertIn(phrase, event)
        skill = (
            Path(__file__).resolve().parents[3]
            / "docs/skills/hub-admin/mention-reply/SKILL.md"
        ).read_text()
        section = skill.split("## Card wake", 1)[1].split("\n## ", 1)[0]
        for phrase in ("card.needs_admin", "eventId", "reused: true"):
            self.assertIn(phrase, section)

    def test_renew_uses_generic_json_response_handling(self):
        for raw, expected in ((b"{}", {}), (b'{"ok":true}', {"ok": True})):
            with self.subTest(raw=raw):
                response = mock.MagicMock(status=200)
                response.read.return_value = raw
                response.__enter__.return_value = response
                with mock.patch.object(aa._OPENER, "open", return_value=response):
                    self.assertEqual(
                        aa.http_json(self.cfg(), "tok", "POST", "/mentions/renew"),
                        (200, expected),
                    )
        for raw in (b"", b"not json"):
            with self.subTest(raw=raw):
                response = mock.MagicMock(status=200)
                response.read.return_value = raw
                response.__enter__.return_value = response
                with mock.patch.object(aa._OPENER, "open", return_value=response):
                    with self.assertRaises(aa.ConfigError):
                        aa.http_json(self.cfg(), "tok", "POST", "/mentions/renew")

    def test_grok_turn_webhook_fields_and_configured_responder(self):
        text = (
            (Path(__file__).resolve().parents[1] / "guides/grok-bot.md")
            .read_text()
            .split("## Chat turns", 1)[1]
        )
        body = text.split("Verify the HMAC", 1)[0]
        for field in (
            "schema",
            "axle.work.v1",
            "deliveryId",
            "kind: turn",
            "rule",
            "postId",
            "turnId",
            "door",
        ):
            self.assertIn(f"`{field}`", body)
        self.assertNotIn("`responder`", body)
        self.assertIn("own configured slug", text)

    def test_readme_and_all_guides_describe_turn_inputs(self):
        root = Path(__file__).resolve().parents[1]
        for path in [root / "README.md", *sorted((root / "guides").glob("*.md"))]:
            with self.subTest(path=path.name):
                text = path.read_text()
                for phrase in (
                    "turn",
                    "AXLE_WORK_KIND",
                    "AXLE_TURN_ID",
                    "AXLE_DOOR",
                    "AXLE_MENTION_POST_ID",
                    "assistant_turn_get",
                    "assistant_reply",
                ):
                    self.assertIn(phrase, text)

    def test_turn_longer_than_600s_renews_past_claim_timeout_and_handles_max_turn_409(
        self,
    ):
        """A turn running past 600s refreshes an expired token and keeps renewing until maxTurnSeconds."""
        timer = ManualTimer()
        row = self.row("turn")
        edge = FakeEdge(mentions=[row])
        token_fn = mock.Mock(return_value="t2")
        tick = 0
        renew_calls = []

        def http(cfg, token, method, path, body, timeout):
            if tick and path == "/mentions/heartbeat":
                if token == "t1" and tick >= 10:
                    raise aa.ConfigError("POST /mentions/heartbeat failed (401)")
                return edge(cfg, token, method, path, body, timeout)
            if tick and path == "/mentions/renew":
                self.assertEqual(method, "POST")
                self.assertEqual(
                    body,
                    {"postId": row["postId"], "responder": "claude-code"},
                )
                renew_calls.append((tick, token, body))
                if token == "t1" and tick >= 10:
                    raise aa.ConfigError("POST /mentions/renew failed (401)")
                if tick >= 22:
                    raise aa.ConfigError("POST /mentions/renew failed (409)")
                return 200, {
                    "id": row["turnId"],
                    "postId": row["postId"],
                    "status": "acked",
                    "action": "renew",
                    "responder": "claude-code",
                }
            return edge(cfg, token, method, path, body, timeout)

        def run(argv, env):
            nonlocal tick
            # 22 ticks * 30s = 660s (> 300s token lifetime and > 600s claim timeout).
            for current in range(1, 23):
                tick = current
                timer.advance()
            return 0

        with mock.patch("builtins.print") as log:
            result = aa.poll_once(
                self.cfg(),
                "t1",
                http,
                run,
                token_fn=token_fn,
                timer_event_factory=lambda: timer,
            )
        self.assertEqual(result, "answered")
        token_fn.assert_called_once_with()
        self.assertEqual(len(renew_calls), 22)
        self.assertEqual(renew_calls[0][1], "t1")
        self.assertEqual(renew_calls[10][1], "t2")
        self.assertEqual(renew_calls[20][1], "t2")
        self.assertEqual(len(edge.heartbeats), 22)
        events = [json.loads(call.args[0])["event"] for call in log.call_args_list]
        self.assertEqual(events, ["heartbeat_failed", "renew_refused", "renew_refused"])

    def test_turn_max_turn_seconds_aligns_run_timeout_and_env(self):
        """Issue #2246: turn rows honor maxTurnSeconds up to 3600 and export deadline env vars."""
        row = self.row("turn")
        self.assertEqual(aa.run_timeout(row), 900)

        row_raised = {**row, "maxTurnSeconds": 1800}
        self.assertEqual(aa.run_timeout(row_raised), 1800)

        row_ceiling = {**row, "maxTurnSeconds": 3600}
        self.assertEqual(aa.run_timeout(row_ceiling), 3600)

        row_over = {**row, "maxTurnSeconds": 99999}
        self.assertEqual(aa.run_timeout(row_over), 3600)

        env = aa.mention_env(self.cfg(), row_raised)
        self.assertEqual(env["AXLE_MAX_TURN_SECONDS"], "1800")
        self.assertRegex(
            env["AXLE_TURN_DEADLINE_AT"],
            r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$",
        )

        row_claimed = {
            **row_raised,
            "caps": {"claimedAt": "2026-12-20T01:00:00Z"},
        }
        env_claimed = aa.mention_env(self.cfg(), row_claimed)
        self.assertEqual(env_claimed["AXLE_TURN_DEADLINE_AT"], "2026-12-20T01:30:00Z")

    def test_post_harness_release_and_quota_use_refreshed_token(self):
        for exit_code, expected_result in (
            (aa.EXIT_QUOTA, "quota"),
            (1, "harness_error"),
        ):
            with self.subTest(exit_code=exit_code):
                self.check_post_harness_refreshed_token(exit_code, expected_result)

    def check_post_harness_refreshed_token(self, exit_code, expected_result):
        timer = ManualTimer()
        row = self.row("turn")
        edge = FakeEdge(mentions=[row])
        token_fn = mock.Mock(return_value="t2")
        tick = 0

        def http(cfg, token, method, path, body, timeout):
            if tick == 1 and path == "/mentions/heartbeat" and token == "t1":
                raise aa.ConfigError("POST /mentions/heartbeat failed (401)")
            return edge(cfg, token, method, path, body, timeout)

        def run(argv, env):
            nonlocal tick
            tick = 1
            timer.advance()
            tick = 2
            timer.advance()
            return exit_code

        with mock.patch("builtins.print"):
            result = aa.poll_once(
                self.cfg(),
                "t1",
                http,
                run,
                token_fn=token_fn,
                timer_event_factory=lambda: timer,
            )
        self.assertEqual(result, expected_result)
        token_fn.assert_called_once_with()
        release_calls = [c for c in edge.calls if c["path"] == "/mentions/release"]
        self.assertEqual(len(release_calls), 1)
        self.assertEqual(release_calls[0]["token"], "t2")
        expected_category = (
            "quota_exhausted" if exit_code == aa.EXIT_QUOTA else "nonzero_exit"
        )
        self.assertEqual(
            release_calls[0]["body"],
            {
                "postId": row["postId"],
                "responder": "claude-code",
                "category": expected_category,
            },
        )
        if exit_code == aa.EXIT_QUOTA:
            quota_calls = [
                c
                for c in edge.calls
                if c["path"] == "/mentions/heartbeat"
                and c["body"].get("status") == "quota"
            ]
            self.assertEqual(len(quota_calls), 1)
            self.assertEqual(quota_calls[0]["token"], "t2")

    def test_turn_tools_from_me_pass_through_to_harness_argv(self):
        turn_tools = [
            "mention_queue_ack",
            "assistant_turn_get",
            "assistant_reply",
            "docs_read",
        ]
        edge = FakeEdge(tools=turn_tools, mentions=[self.row("turn")])
        seen = {}
        result = aa.poll_once(
            self.cfg(),
            "tok",
            edge,
            lambda argv, env: seen.update(argv=argv, env=env) or 0,
        )
        self.assertEqual(result, "answered")
        passed = seen["argv"][seen["argv"].index("--allowedTools") + 1 :]
        self.assertEqual(passed, ["mcp__axle__" + name for name in turn_tools])


class HttpOnceTest(unittest.TestCase):
    def test_once_against_a_local_edge(self):
        state = {"heartbeats": [], "launched": []}

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                path = self.path.split("?", 1)[0]
                if path == "/me":
                    self._json(
                        {
                            "role": "hub-admin",
                            "scopes": ["diagnostics:read"],
                            "allowedTools": [
                                "diagnostics_namespaces",
                                "repos_pull_merge",
                            ],
                        }
                    )
                    return
                if path == "/mentions/wait":
                    self._json(
                        {
                            "mentions": [
                                {
                                    "postId": "p" * 26,
                                    "rootId": "r" * 26,
                                    "channelId": "c" * 26,
                                }
                            ]
                        }
                    )
                    return
                self.send_response(404)
                self.end_headers()

            def do_POST(self):
                length = int(self.headers.get("content-length") or 0)
                body = json.loads(self.rfile.read(length) or b"{}")
                state["heartbeats"].append(body)
                auth = self.headers.get("authorization")
                state["auth"] = auth
                self._json({"ok": True})

            def _json(self, body):
                raw = json.dumps(body).encode()
                self.send_response(200)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def log_message(self, fmt, *args):
                return

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        port = server.server_address[1]
        try:
            stub = Path(__file__).with_name("stub_harness.py")
            calls = Path(self.id().replace(".", "_") + "-calls.json")
            cfg_path = Path(self.id().replace(".", "_") + "-config.json")
            self.addCleanup(calls.unlink, missing_ok=True)
            self.addCleanup(cfg_path.unlink, missing_ok=True)
            cfg_path.write_text(
                json.dumps(
                    {
                        "mcpBase": f"http://127.0.0.1:{port}",
                        "responder": "claude-code",
                        "tokenCommand": [sys.executable, "-c", "print('test-token')"],
                        "timeoutSeconds": 0,
                        "harness": [sys.executable, str(stub), str(calls)],
                        "allowedToolsFlag": "--allowedTools",
                        "toolPrefix": "mcp__axle__",
                    }
                )
            )
            proc = __import__("subprocess").run(
                [
                    sys.executable,
                    str(Path(__file__).resolve().parents[1] / "axle_assistant.py"),
                    "--config",
                    str(cfg_path),
                    "once",
                ],
                capture_output=True,
                text=True,
                timeout=20,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
            self.assertIn('"event": "answered"', proc.stdout)
            recorded = json.loads(calls.read_text())
            self.assertEqual(
                recorded["argv"][-2:],
                ["mcp__axle__diagnostics_namespaces", "mcp__axle__repos_pull_merge"],
            )
            self.assertEqual(state["auth"], "Bearer test-token")
            self.assertNotIn("test-token", proc.stdout)
        finally:
            server.shutdown()
            server.server_close()

    def test_turn_once_against_local_edge(self):
        import tempfile

        turn_post_id = "turn:" + "d" * 24
        state = {"wait_queries": [], "heartbeats": [], "renews": []}

        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            calls = tmp / "calls.json"
            marker = tmp / "renewed.flag"
            cfg_path = tmp / "config.json"

            class Handler(BaseHTTPRequestHandler):
                def do_GET(self):
                    parts = urlsplit(self.path)
                    if parts.path == "/me":
                        self._json(
                            {
                                "role": "hub-admin",
                                "scopes": ["mentions:read", "mentions:ack"],
                                "allowedTools": [
                                    "mention_queue_ack",
                                    "assistant_turn_get",
                                    "assistant_reply",
                                ],
                            }
                        )
                        return
                    if parts.path == "/mentions/wait":
                        state["wait_queries"].append(parse_qs(parts.query))
                        self._json(
                            {
                                "mentions": [
                                    {
                                        "postId": turn_post_id,
                                        "rootId": "conv-hash-1",
                                        "channelId": "open-webui",
                                        "channelName": "",
                                        "rule": "door-open-webui",
                                        "mention": "hub-admin-assistant",
                                        "responder": "claude-code",
                                        "kind": "turn",
                                        "turnId": "11111111-2222-4333-8444-555555555555",
                                        "door": "open-webui",
                                        "text": "secret turn body",
                                        "conversation": [{"text": "prior turn text"}],
                                        "attachments": [{"name": "secret.pdf"}],
                                    }
                                ]
                            }
                        )
                        return
                    self.send_response(404)
                    self.end_headers()

                def do_POST(self):
                    length = int(self.headers.get("content-length") or 0)
                    body = json.loads(self.rfile.read(length) or b"{}")
                    path = urlsplit(self.path).path
                    if path == "/mentions/heartbeat":
                        state["heartbeats"].append(body)
                        self._json({"ok": True})
                        return
                    if path == "/mentions/renew":
                        state["renews"].append(body)
                        marker.write_text("ok")
                        self._json(
                            {
                                "id": "11111111-2222-4333-8444-555555555555",
                                "postId": turn_post_id,
                                "status": "acked",
                                "action": "renew",
                                "responder": "claude-code",
                            }
                        )
                        return
                    self.send_response(404)
                    self.end_headers()

                def _json(self, body):
                    raw = json.dumps(body).encode()
                    self.send_response(200)
                    self.send_header("content-type", "application/json")
                    self.send_header("content-length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)

                def log_message(self, fmt, *args):
                    return

            harness_script = (
                "import json, os, pathlib, sys, time; "
                "out, flag = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2]); "
                "deadline = time.monotonic() + 5.0; "
                "exec('while not flag.exists() and time.monotonic() < deadline: time.sleep(0.05)'); "
                "out.write_text(json.dumps({'argv': sys.argv[3:], 'env': dict(os.environ)}))"
            )

            server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            port = server.server_address[1]
            try:
                cfg_path.write_text(
                    json.dumps(
                        {
                            "mcpBase": f"http://127.0.0.1:{port}",
                            "responder": "claude-code",
                            "tokenCommand": [
                                sys.executable,
                                "-c",
                                "print('turn-test-token')",
                            ],
                            "timeoutSeconds": 0,
                            "heartbeatSeconds": 1,
                            "harness": [
                                sys.executable,
                                "-c",
                                harness_script,
                                str(calls),
                                str(marker),
                            ],
                            "allowedToolsFlag": "--allowedTools",
                            "toolPrefix": "mcp__axle__",
                        }
                    )
                )
                child_env = os.environ.copy()
                child_env["AXLE_MENTION_TEXT"] = "stale-parent-text"
                proc = __import__("subprocess").run(
                    [
                        sys.executable,
                        str(Path(__file__).resolve().parents[1] / "axle_assistant.py"),
                        "--config",
                        str(cfg_path),
                        "once",
                    ],
                    capture_output=True,
                    text=True,
                    env=child_env,
                    timeout=20,
                )
                self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
                self.assertIn('"event": "answered"', proc.stdout)
                self.assertNotIn("turn-test-token", proc.stdout)
                self.assertEqual(
                    state["wait_queries"][0]["kinds"],
                    ["mention,routine,event,turn,issue.watch"],
                )
                self.assertGreaterEqual(len(state["renews"]), 1)
                self.assertEqual(
                    state["renews"][0],
                    {"postId": turn_post_id, "responder": "claude-code"},
                )
                self.assertGreaterEqual(len(state["heartbeats"]), 2)
                recorded = json.loads(calls.read_text())
                self.assertEqual(
                    recorded["argv"][-3:],
                    [
                        "mcp__axle__mention_queue_ack",
                        "mcp__axle__assistant_turn_get",
                        "mcp__axle__assistant_reply",
                    ],
                )
                env = recorded["env"]
                self.assertEqual(env["AXLE_WORK_KIND"], "turn")
                self.assertEqual(
                    env["AXLE_TURN_ID"], "11111111-2222-4333-8444-555555555555"
                )
                self.assertEqual(env["AXLE_DOOR"], "open-webui")
                self.assertEqual(env["AXLE_MENTION_POST_ID"], turn_post_id)
                self.assertEqual(env["AXLE_RULE"], "door-open-webui")
                self.assertNotIn("AXLE_MENTION_TEXT", env)
                dumped = json.dumps(recorded)
                for secret in (
                    "secret turn body",
                    "prior turn text",
                    "secret.pdf",
                    "stale-parent-text",
                ):
                    self.assertNotIn(secret, dumped)
            finally:
                server.shutdown()
                server.server_close()


class UnclaimedExitZeroTest(unittest.TestCase):
    """Issue #2294: a harness exiting 0 without mention_queue_ack is unclaimed, released, and cooled down."""

    def _single_cfg(self, **extra):
        base = {
            "mcpBase": "http://127.0.0.1",
            "responder": "antigravity",
            "tokenCommand": ["print-token"],
            "harness": ["agy", "-p", "prompt"],
            "allowedToolsFlag": None,
            "toolPrefix": "mcp__axle__",
            "timeoutSeconds": 0,
            "unclaimedCooldownSeconds": 300,
        }
        base.update(extra)
        return aa.load_config_dict(base)

    def _row(self, post_id="m" * 26):
        return {
            "id": "row-" + post_id[:8],
            "postId": post_id,
            "rootId": post_id,
            "channelId": "chan-1",
            "channelName": "ops",
            "rule": "hub-admin-assistant",
            "mention": "@hub-admin-assistant",
            "kind": "mention",
            "text": "DO_NOT_PERSIST_IN_STATE_OR_LOGS",
        }

    def test_exit_0_while_still_waking_is_unclaimed_released_and_cooled_down(self):
        now = [1_800_000_000.0]
        row = self._row("p" * 26)
        other_row = self._row("q" * 26)
        store = aa.CooldownStore(None, clock=lambda: now[0])
        releases = []
        started = []

        def http(_cfg, _token, method, path, body=None, _timeout=30):
            if path == "/mentions/heartbeat":
                return 200, {"ok": True}
            if path.startswith("/mentions/wait?"):
                return 200, {"mentions": [current_row[0]]}
            if path == "/me":
                return 200, {"allowedTools": ["mention_queue_ack", "mattermost_reply"]}
            if path == "/mentions/renew":
                if current_row[0]["postId"] == row["postId"]:
                    return 200, {
                        "id": row["id"],
                        "postId": row["postId"],
                        "status": "waking",
                        "action": "renew",
                        "responder": "antigravity",
                    }
                return 200, {
                    "id": other_row["id"],
                    "postId": other_row["postId"],
                    "status": "acked",
                    "action": "renew",
                    "responder": "antigravity",
                }
            if path == "/mentions/release":
                releases.append(body)
                return 200, {
                    "ok": True,
                    "postId": body["postId"],
                    "responder": body["responder"],
                    "released": True,
                }
            raise AssertionError(f"unexpected {method} {path}")

        current_row = [row]
        with mock.patch("builtins.print") as log:
            res1 = aa.poll_once(
                self._single_cfg(),
                "tok",
                http,
                lambda argv, env: started.append(env["AXLE_MENTION_POST_ID"]) or 0,
                cooldown_store=store,
                clock=lambda: now[0],
            )
        self.assertNotEqual(res1, "answered")
        self.assertEqual(res1, "unclaimed")
        self.assertEqual(started, [row["postId"]])
        self.assertEqual(
            releases, [{"postId": row["postId"], "responder": "antigravity"}]
        )
        logged = "\n".join(str(c.args[0]) for c in log.call_args_list)
        self.assertNotIn("DO_NOT_PERSIST_IN_STATE_OR_LOGS", logged)

        # Second poll within cooldown does NOT run the harness for that row.
        now[0] += 60
        with mock.patch("builtins.print"):
            res2 = aa.poll_once(
                self._single_cfg(),
                "tok",
                http,
                lambda argv, env: started.append(env["AXLE_MENTION_POST_ID"]) or 0,
                cooldown_store=store,
                clock=lambda: now[0],
            )
        self.assertEqual(res2, "row_cooldown")
        self.assertEqual(started, [row["postId"]])
        self.assertEqual(len(releases), 2)

        # A different row is NOT blocked by row's cooldown.
        current_row[0] = other_row
        res_other = aa.poll_once(
            self._single_cfg(),
            "tok",
            http,
            lambda argv, env: started.append(env["AXLE_MENTION_POST_ID"]) or 0,
            cooldown_store=store,
            clock=lambda: now[0],
        )
        self.assertEqual(res_other, "answered")
        self.assertEqual(started, [row["postId"], other_row["postId"]])

        # After cooldown expires, the original row can run again.
        current_row[0] = row
        now[0] += 300
        with mock.patch("builtins.print"):
            res3 = aa.poll_once(
                self._single_cfg(),
                "tok",
                http,
                lambda argv, env: started.append(env["AXLE_MENTION_POST_ID"]) or 0,
                cooldown_store=store,
                clock=lambda: now[0],
            )
        self.assertEqual(res3, "unclaimed")
        self.assertEqual(started, [row["postId"], other_row["postId"], row["postId"]])

    def test_exit_0_with_all_renews_refused_and_pending_row_is_unclaimed(self):
        timer = ManualTimer()
        now = [1_800_000_000.0]
        row = self._row("r" * 26)
        store = aa.CooldownStore(None, clock=lambda: now[0])
        releases = []
        started = []

        def http(_cfg, _token, method, path, body=None, _timeout=30):
            if path == "/mentions/heartbeat":
                return 200, {"ok": True}
            if path.startswith("/mentions/wait?"):
                return 200, {"mentions": [row]}
            if path == "/me":
                return 200, {"allowedTools": ["mention_queue_ack", "mattermost_reply"]}
            if path == "/mentions/renew":
                raise aa.ConfigError("POST /mentions/renew failed (409)")
            if path == "/mentions/release":
                releases.append(body)
                return 200, {
                    "ok": True,
                    "postId": row["postId"],
                    "responder": "antigravity",
                    "released": False,
                }
            raise AssertionError(f"unexpected {method} {path}")

        def run(_argv, env):
            started.append(env["AXLE_MENTION_POST_ID"])
            for _ in range(3):
                timer.advance()
            return 0

        with mock.patch("builtins.print"):
            res1 = aa.poll_once(
                self._single_cfg(),
                "tok",
                http,
                run,
                timer_event_factory=lambda: timer,
                cooldown_store=store,
                clock=lambda: now[0],
            )
        self.assertEqual(res1, "unclaimed")
        self.assertEqual(
            releases, [{"postId": row["postId"], "responder": "antigravity"}]
        )

        # Second poll within cooldown does NOT run the harness.
        now[0] += 30
        with mock.patch("builtins.print"):
            res2 = aa.poll_once(
                self._single_cfg(),
                "tok",
                http,
                lambda _a, env: started.append(env["AXLE_MENTION_POST_ID"]) or 0,
                cooldown_store=store,
                clock=lambda: now[0],
            )
        self.assertEqual(res2, "row_cooldown")
        self.assertEqual(started, [row["postId"]])

    def test_fast_answered_row_with_409_renew_and_409_release_is_answered(self):
        row = self._row("s" * 26)
        now = [1_800_000_000.0]
        store = aa.CooldownStore(None, clock=lambda: now[0])

        def http(_cfg, _token, method, path, body=None, _timeout=30):
            if path == "/mentions/heartbeat":
                return 200, {"ok": True}
            if path.startswith("/mentions/wait?"):
                return 200, {"mentions": [row]}
            if path == "/me":
                return 200, {"allowedTools": ["mention_queue_ack", "mattermost_reply"]}
            if path == "/mentions/renew":
                raise aa.ConfigError("POST /mentions/renew failed (409)")
            if path == "/mentions/release":
                raise aa.ConfigError("POST /mentions/release failed (409)")
            raise AssertionError(f"unexpected {method} {path}")

        res = aa.poll_once(
            self._single_cfg(),
            "tok",
            http,
            lambda _a, _e: 0,
            cooldown_store=store,
            clock=lambda: now[0],
        )
        self.assertEqual(res, "answered")
        self.assertIsNone(store.get_row_cooldown(row["postId"], now=now[0]))

    def test_multi_harness_persists_row_cooldown_across_polls_in_state_file(self):
        import tempfile

        now = [1_800_000_000.0]
        row = self._row("u" * 26)
        started = []
        releases = []

        def http(_cfg, _token, method, path, body=None, _timeout=30):
            if path == "/mentions/heartbeat":
                return 200, {"ok": True}
            if path.startswith("/mentions/wait?"):
                return 200, {"mentions": [row]}
            if path == "/me":
                return 200, {"allowedTools": ["mention_queue_ack", "mattermost_reply"]}
            if path == "/mentions/renew":
                return 200, {
                    "id": row["id"],
                    "postId": row["postId"],
                    "status": "waking",
                    "action": "renew",
                    "responder": "antigravity",
                }
            if path == "/mentions/release":
                releases.append(body)
                return 200, {"ok": True, "released": True}
            raise AssertionError(f"unexpected {method} {path}")

        with tempfile.TemporaryDirectory() as tmpdir:
            state_path = Path(tmpdir) / "state.json"
            cfg = aa.load_config_dict(
                {
                    "mcpBase": "http://127.0.0.1",
                    "responder": "antigravity",
                    "tokenCommand": ["print-token"],
                    "timeoutSeconds": 0,
                    "stateFile": str(state_path),
                    "unclaimedCooldownSeconds": 180,
                    "harnesses": [
                        {
                            "name": "antigravity",
                            "provider": "antigravity",
                            "authCheck": False,
                            "harness": ["agy", "-p", "prompt"],
                            "allowedToolsFlag": None,
                        }
                    ],
                }
            )
            with mock.patch("builtins.print"):
                res1 = aa.poll_once(
                    cfg,
                    "tok",
                    http,
                    lambda _a, env: started.append(env["AXLE_MENTION_POST_ID"]) or 0,
                    clock=lambda: now[0],
                )
            self.assertEqual(res1, "unclaimed")
            self.assertEqual(started, [row["postId"]])
            self.assertEqual(len(releases), 1)
            raw_state = state_path.read_text(encoding="utf-8")
            self.assertNotIn("DO_NOT_PERSIST_IN_STATE_OR_LOGS", raw_state)
            self.assertIn(row["postId"], raw_state)

            # Second separate poll_once (no shared in-memory store; loads from stateFile).
            now[0] += 60
            with mock.patch("builtins.print"):
                res2 = aa.poll_once(
                    cfg,
                    "tok",
                    http,
                    lambda _a, env: started.append(env["AXLE_MENTION_POST_ID"]) or 0,
                    clock=lambda: now[0],
                )
            self.assertEqual(res2, "row_cooldown")
            self.assertEqual(started, [row["postId"]])

    def test_unclaimed_cooldown_config_bounds(self):
        for bad in (0, -1, True, "60", aa.MAX_COOLDOWN_SECONDS + 1):
            with self.subTest(bad=bad), self.assertRaises(aa.ConfigError):
                self._single_cfg(unclaimedCooldownSeconds=bad)


class Issue2366KeepaliveAndExitLoggingTest(unittest.TestCase):
    """Issue #2366: proactive token refresh, safe HTTP status classes, transient resilience, sanitized exit logging."""

    @staticmethod
    def _make_jwt(iat: int, exp: int, secret_tag: str = "sig-secret-value") -> str:
        import base64

        def b64(obj: dict) -> str:
            raw = json.dumps(obj, separators=(",", ":")).encode("utf-8")
            return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")

        return f"{b64({'alg': 'RS256', 'typ': 'JWT'})}.{b64({'iat': iat, 'exp': exp, 'sub': 'poller'})}.{secret_tag}"

    def _cfg(self, **extra):
        base = {
            "mcpBase": "http://127.0.0.1",
            "responder": "claude-code",
            "tokenCommand": ["print-token"],
            "harness": ["claude", "-p", "prompt"],
            "timeoutSeconds": 0,
            "heartbeatSeconds": 30,
        }
        base.update(extra)
        return aa.load_config_dict(base)

    def _row(self, post_id="turn:" + "a" * 24):
        return {
            "id": "turn-uuid-2366",
            "postId": post_id,
            "turnId": "turn-uuid-2366",
            "door": "open-webui",
            "kind": "turn",
            "rootId": "conv-2366",
            "channelId": "open-webui",
            "rule": "door-open-webui",
            "mention": "hub-admin-assistant",
            "text": "SUPER_SECRET_PROMPT_TEXT_2366",
        }

    def test_keepalive_proactively_refreshes_jwt_before_5m_expiry_with_zero_401s(self):
        now = [1_700_000_000.0]
        timer = ManualTimer()
        row = self._row()
        edge = FakeEdge(mentions=[row])

        issued = []

        def mint_token():
            t = int(now[0])
            tok = self._make_jwt(t, t + 300, secret_tag=f"sig{len(issued)}")
            issued.append((t, tok))
            return tok

        initial_token = mint_token()
        seen_tokens = []

        def http(cfg, token, method, path, body=None, timeout=30):
            if path in ("/mentions/heartbeat", "/mentions/renew"):
                # Enforce real 5-minute JWT expiry on server side.
                import base64

                payload_b64 = token.split(".")[1]
                payload_b64 += "=" * (-len(payload_b64) % 4)
                exp = json.loads(base64.urlsafe_b64decode(payload_b64))["exp"]
                if now[0] >= exp:
                    raise aa.ConfigError(f"{method} {path} failed (401)")
                seen_tokens.append((int(now[0] - 1_700_000_000.0), path, token))
            return edge(cfg, token, method, path, body, timeout)

        def run(_argv, _env):
            # 14 minutes = 28 ticks of 30s (> two 5-minute token lifetimes).
            for _ in range(28):
                now[0] += 30.0
                timer.advance()
            return 0

        with mock.patch("builtins.print") as log:
            result = aa.poll_once(
                self._cfg(),
                initial_token,
                http,
                run,
                token_fn=mint_token,
                timer_event_factory=lambda: timer,
                clock=lambda: now[0],
            )
        self.assertEqual(result, "answered")
        # Proactively refreshed before each 300s expiry, so ZERO heartbeat_failed / renew_refused!
        self.assertGreaterEqual(len(issued), 4)
        self.assertEqual(log.call_count, 0)

    def test_keepalive_exposes_safe_http_status_classes_and_survives_single_transient_error(
        self,
    ):
        now = [1_700_000_000.0]
        timer = ManualTimer()
        row = self._row()
        edge = FakeEdge(mentions=[row])
        tick = [0]

        def http(cfg, token, method, path, body=None, timeout=30):
            if tick[0] == 1 and path == "/mentions/heartbeat":
                raise aa.ConfigError("POST /mentions/heartbeat failed (503)")
            if tick[0] == 1 and path == "/mentions/renew":
                raise aa.ConfigError("POST /mentions/renew failed (502)")
            if tick[0] == 2 and path == "/mentions/heartbeat":
                raise aa.ConfigError("POST /mentions/heartbeat failed (403)")
            if tick[0] == 2 and path == "/mentions/renew":
                raise OSError("connection reset by peer")
            if tick[0] >= 3 and path == "/mentions/renew":
                return 200, {
                    "id": row["id"],
                    "postId": row["postId"],
                    "status": "acked",
                    "action": "renew",
                    "responder": "claude-code",
                }
            return edge(cfg, token, method, path, body, timeout)

        def run(_argv, _env):
            for i in (1, 2, 3):
                tick[0] = i
                now[0] += 30.0
                timer.advance()
            return 0

        token_fn = mock.Mock(side_effect=RuntimeError("Bearer secret-refresh-tok"))
        with mock.patch("builtins.print") as log:
            result = aa.poll_once(
                self._cfg(),
                "secret-live-token-xyz",
                http,
                run,
                token_fn=token_fn,
                timer_event_factory=lambda: timer,
                clock=lambda: now[0],
            )
        self.assertEqual(result, "answered")
        events = [json.loads(c.args[0]) for c in log.call_args_list]
        hb_events = [e for e in events if e["event"] == "heartbeat_failed"]
        renew_events = [e for e in events if e["event"] == "renew_refused"]
        self.assertEqual([e["statusClass"] for e in hb_events], ["5xx", "403"])
        self.assertEqual([e["statusClass"] for e in renew_events], ["5xx", "network"])
        raw_log = "\n".join(c.args[0] for c in log.call_args_list)
        self.assertNotIn("secret-live-token-xyz", raw_log)
        self.assertNotIn("secret-refresh-tok", raw_log)
        self.assertNotIn("connection reset", raw_log)

    def test_subprocess_timeout_logs_sanitized_exit_and_releases_with_category(self):
        now = [1_700_000_000.0]
        row = self._row()
        edge = FakeEdge(mentions=[row])

        def fake_subprocess_run(argv, **kwargs):
            now[0] += 840.25
            raise aa.subprocess.TimeoutExpired(
                cmd=argv,
                timeout=900,
                output="SECRET_MODEL_STDOUT_2366 Bearer eyJhbGciOiJIUzI1NiJ9.aaa.bbb",
                stderr="SECRET_MODEL_STDERR_2366 SUPER_SECRET_PROMPT_TEXT_2366",
            )

        with (
            mock.patch.object(aa.subprocess, "run", side_effect=fake_subprocess_run),
            mock.patch("builtins.print") as log,
        ):
            result = aa.poll_once(
                self._cfg(),
                "bearer-secret-token-2366",
                edge,
                clock=lambda: now[0],
            )
        self.assertEqual(result, "harness_error")
        self.assertEqual(len(edge.releases), 1)
        self.assertEqual(edge.releases[0]["postId"], row["postId"])
        self.assertEqual(edge.releases[0]["responder"], "claude-code")
        self.assertEqual(edge.releases[0]["category"], "subprocess_timeout")

        events = [json.loads(c.args[0]) for c in log.call_args_list]
        exit_events = [e for e in events if e["event"] == "harness_exit"]
        self.assertEqual(len(exit_events), 1)
        ev = exit_events[0]
        self.assertEqual(ev["rowId"], row["id"])
        self.assertEqual(ev["postId"], row["postId"])
        self.assertEqual(ev["provider"], "claude-code")
        self.assertEqual(ev["exitCategory"], "subprocess_timeout")
        self.assertAlmostEqual(ev["elapsedSeconds"], 840.25, places=2)
        self.assertEqual(ev["alreadyReplied"], False)

        raw_log = "\n".join(c.args[0] for c in log.call_args_list)
        for forbidden in (
            "SECRET_MODEL_STDOUT_2366",
            "SECRET_MODEL_STDERR_2366",
            "SUPER_SECRET_PROMPT_TEXT_2366",
            "bearer-secret-token-2366",
            "eyJhbGciOiJIUzI1NiJ9",
        ):
            self.assertNotIn(forbidden, raw_log)

    def test_already_replied_row_on_nonzero_exit_or_timeout_is_preserved_as_answered(
        self,
    ):
        now = [1_700_000_000.0]
        row = self._row()
        edge = FakeEdge(mentions=[row])

        def http(cfg, token, method, path, body=None, timeout=30):
            if path == "/mentions/release":
                raise aa.ConfigError("POST /mentions/release failed (409)")
            return edge(cfg, token, method, path, body, timeout)

        def run(_argv, _env):
            now[0] += 120.5
            return (1, "MODEL_OUT_SECRET", "MODEL_ERR_SECRET")

        with mock.patch("builtins.print") as log:
            result = aa.poll_once(
                self._cfg(),
                "bearer-secret-token-2366",
                http,
                run,
                clock=lambda: now[0],
            )
        self.assertEqual(result, "answered")
        events = [json.loads(c.args[0]) for c in log.call_args_list]
        exit_events = [e for e in events if e["event"] == "harness_exit"]
        self.assertEqual(len(exit_events), 1)
        self.assertEqual(exit_events[0]["exitCategory"], "nonzero_exit")
        self.assertEqual(exit_events[0]["alreadyReplied"], True)
        raw_log = "\n".join(c.args[0] for c in log.call_args_list)
        self.assertNotIn("MODEL_OUT_SECRET", raw_log)
        self.assertNotIn("MODEL_ERR_SECRET", raw_log)

    def test_opaque_token_proactively_refreshes_after_refresh_interval_and_survives_refresh_blip(
        self,
    ):
        now = [1_700_000_000.0]
        timer = ManualTimer()
        row = self._row()
        edge = FakeEdge(mentions=[row])
        refresh_calls = [0]

        def token_fn():
            refresh_calls[0] += 1
            if refresh_calls[0] == 1:
                raise RuntimeError("transient idp error secret-opaque-tok")
            return f"opaque-token-{refresh_calls[0]}"

        seen_tokens = []

        def http(cfg, token, method, path, body=None, timeout=30):
            if path == "/mentions/renew":
                seen_tokens.append((int(now[0] - 1_700_000_000.0), token))
            return edge(cfg, token, method, path, body, timeout)

        def run(_argv, _env):
            # 10 ticks * 30s = 300s. At 240s (tick 8), proactive refresh fails transiently;
            # keeps opaque-token-0 and retries at 270s (tick 9) -> succeeds with opaque-token-2!
            for _ in range(10):
                now[0] += 30.0
                timer.advance()
            return 0

        with mock.patch("builtins.print") as log:
            result = aa.poll_once(
                self._cfg(),
                "opaque-token-0",
                http,
                run,
                token_fn=token_fn,
                timer_event_factory=lambda: timer,
                clock=lambda: now[0],
            )
        self.assertEqual(result, "answered")
        self.assertEqual(refresh_calls[0], 2)
        # Tick at 240s kept opaque-token-0 (no lost claim), tick at 270s switched to opaque-token-2!
        by_elapsed = dict(seen_tokens)
        self.assertEqual(by_elapsed[210], "opaque-token-0")
        self.assertEqual(by_elapsed[240], "opaque-token-0")
        self.assertEqual(by_elapsed[270], "opaque-token-2")
        self.assertEqual(by_elapsed[300], "opaque-token-2")
        events = [json.loads(c.args[0]) for c in log.call_args_list]
        self.assertEqual(events, [{"event": "token_refresh_failed", "proactive": True}])
        self.assertNotIn("secret-opaque-tok", json.dumps(events))

    def test_spawn_error_and_timeout_after_reply_are_handled_and_sanitized(self):
        now = [1_700_000_000.0]
        row = self._row()
        edge = FakeEdge(mentions=[row])

        def fake_missing_bin(argv, **kwargs):
            now[0] += 0.5
            raise FileNotFoundError(2, "No such file or directory", "claude")

        with (
            mock.patch.object(aa.subprocess, "run", side_effect=fake_missing_bin),
            mock.patch("builtins.print") as log,
        ):
            result = aa.poll_once(
                self._cfg(),
                "bearer-secret-spawn",
                edge,
                clock=lambda: now[0],
            )
        self.assertEqual(result, "harness_error")
        self.assertEqual(edge.releases[0]["category"], "spawn_error")
        events = [json.loads(c.args[0]) for c in log.call_args_list]
        self.assertEqual(events[-1]["event"], "harness_exit")
        self.assertEqual(events[-1]["exitCategory"], "spawn_error")
        self.assertEqual(events[-1]["alreadyReplied"], False)

        # Subprocess timeout after reply (release returns 409 already replied) -> answered!
        def http_already_replied(cfg, token, method, path, body=None, timeout=30):
            if path == "/mentions/release":
                raise aa.HttpStatusError(
                    "POST /mentions/release failed (409)",
                    status=409,
                    status_class="409",
                    already_replied=True,
                )
            return edge(cfg, token, method, path, body, timeout)

        def fake_timeout(argv, **kwargs):
            now[0] += 900.0
            raise aa.subprocess.TimeoutExpired(cmd=argv, timeout=900)

        with (
            mock.patch.object(aa.subprocess, "run", side_effect=fake_timeout),
            mock.patch("builtins.print") as log2,
        ):
            res2 = aa.poll_once(
                self._cfg(),
                "bearer-secret-timeout",
                http_already_replied,
                clock=lambda: now[0],
            )
        self.assertEqual(res2, "answered")
        events2 = [json.loads(c.args[0]) for c in log2.call_args_list]
        self.assertEqual(events2[-1]["exitCategory"], "subprocess_timeout")
        self.assertEqual(events2[-1]["alreadyReplied"], True)

        # Release 409 due to claim held by another responder (not_claimed=True) -> stays harness_error!
        def http_not_claimed(cfg, token, method, path, body=None, timeout=30):
            if path == "/mentions/release":
                raise aa.HttpStatusError(
                    "POST /mentions/release failed (409)",
                    status=409,
                    status_class="409",
                    not_claimed=True,
                )
            return edge(cfg, token, method, path, body, timeout)

        with (
            mock.patch.object(aa.subprocess, "run", side_effect=fake_timeout),
            mock.patch("builtins.print") as log3,
        ):
            res3 = aa.poll_once(
                self._cfg(),
                "bearer-secret-timeout",
                http_not_claimed,
                clock=lambda: now[0],
            )
        self.assertEqual(res3, "harness_error")
        events3 = [json.loads(c.args[0]) for c in log3.call_args_list]
        self.assertEqual(events3[-1]["alreadyReplied"], False)

    def test_single_transient_5xx_on_renew_does_not_mark_claim_lost(self):
        timer = ManualTimer()
        now = [1_700_000_000.0]
        row = self._row()
        edge = FakeEdge(mentions=[row])
        tick = [0]

        def http(cfg, token, method, path, body=None, timeout=30):
            if path == "/mentions/renew":
                if tick[0] == 1:
                    raise aa.ConfigError("POST /mentions/renew failed (503)")
                # Post-exit probe gets 409 (already replied) and release hits transient 503.
                raise aa.ConfigError("POST /mentions/renew failed (409)")
            if path == "/mentions/release":
                raise aa.ConfigError("POST /mentions/release failed (503)")
            return edge(cfg, token, method, path, body, timeout)

        def run(_argv, _env):
            tick[0] = 1
            now[0] += 30.0
            timer.advance()
            tick[0] = 2
            return 0

        with mock.patch("builtins.print") as log:
            res = aa.poll_once(
                self._cfg(),
                "tok",
                http,
                run,
                timer_event_factory=lambda: timer,
                clock=lambda: now[0],
            )
        # Transient 503 during renew must NOT count as a 409 renew_refused / lost claim!
        self.assertEqual(res, "answered")
        events = [json.loads(c.args[0]) for c in log.call_args_list]
        self.assertEqual(events, [{"event": "renew_refused", "statusClass": "5xx"}])


class ControlApiRequestWakeTests(unittest.TestCase):
    """Issue #2364: control-api/requests wakes expose structural AXLE_REQUEST_ID cleanly."""

    def _cfg(self, **extra):
        cfg = {
            "mcpBase": "https://mcp.example",
            "responder": "codex",
            "tokenCommand": ["echo", "tok"],
            "harness": ["codex", "-p", "--append-system-prompt-file", "prompt.md"],
            "allowedToolsFlag": "--allowedTools",
            "toolPrefix": "mcp__axle__",
            "timeoutSeconds": 0,
            "heartbeatSeconds": 30,
        }
        cfg.update(extra)
        return cfg

    def test_poll_once_exports_axle_request_id_without_message_text(self):
        req_id = "550e8400-e29b-41d4-a716-446655440000"
        synthetic_post = "11111111-2222-3333-4444-555555555555"
        row = {
            "id": "row-req-1",
            "postId": synthetic_post,
            "rootId": synthetic_post,
            "channelId": "control-api",
            "channelName": "requests",
            "rule": "hub-admin-assistant",
            "mention": "hub-admin-assistant",
            "kind": "mention",
            "requestId": req_id,
            "text": "@hub-admin-assistant untrusted body must never leak to env",
        }
        edge = FakeEdge(mentions=[row])
        seen = {}
        res = aa.poll_once(
            self._cfg(cleanEnv=True),
            "tok",
            edge,
            lambda argv, env: seen.update(argv=argv, env=env) or 0,
        )
        self.assertEqual(res, "answered")
        env = seen["env"]
        self.assertEqual(env["AXLE_WORK_KIND"], "mention")
        self.assertEqual(env["AXLE_CHANNEL_ID"], "control-api")
        self.assertEqual(env["AXLE_CHANNEL_NAME"], "requests")
        self.assertEqual(env["AXLE_MENTION_POST_ID"], synthetic_post)
        self.assertEqual(env["AXLE_REQUEST_ID"], req_id)
        self.assertNotIn("AXLE_MENTION_TEXT", env)

    def test_mention_env_accepts_caps_request_id_and_rejects_untrusted_values(self):
        valid_caps = aa.mention_env(
            {"responder": "codex"},
            {"kind": "mention", "caps": {"requestId": "req-2364"}},
        )
        self.assertEqual(valid_caps["AXLE_REQUEST_ID"], "req-2364")

        ordinary = aa.mention_env(
            {"responder": "codex"},
            {"kind": "mention", "postId": "a" * 26},
        )
        self.assertEqual(ordinary["AXLE_REQUEST_ID"], "")

        for bad in (
            "@hub-admin-assistant Decision needed on acme support ticket",
            "req-1\nEVIL=1",
            "../etc/passwd",
            "a" * 81,
            "",
            12345,
            {"nested": "obj"},
        ):
            with self.subTest(bad=bad):
                env = aa.mention_env(
                    {"responder": "codex"},
                    {
                        "kind": "mention",
                        "requestId": bad,
                        "caps": {"requestId": bad},
                    },
                )
                self.assertEqual(env["AXLE_REQUEST_ID"], "")

    def test_skill_and_prompt_document_control_api_requests_wake_contract(self):
        skill = (
            Path(__file__).resolve().parents[3]
            / "docs/skills/hub-admin/mention-reply/SKILL.md"
        ).read_text()
        self.assertIn("## Control API request wake", skill)
        section = skill.split("## Control API request wake", 1)[1].split("\n## ", 1)[0]
        for phrase in (
            "control-api",
            "requests",
            "AXLE_REQUEST_ID",
            "mention_queue_ack",
            "requests_get",
            "requests_comments",
            "requests_comment",
            "requests_applied",
            "requests_close",
            "mattermost_get_thread",
            "mattermost_reply",
            "action: handled",
        ):
            self.assertIn(phrase, section)

        prompt = (Path(__file__).resolve().parents[1] / "prompt.md").read_text()
        for phrase in (
            "AXLE_REQUEST_ID",
            "control-api",
            "requests_get",
            "requests_comments",
            "requests_comment",
            "requests_applied",
            "requests_close",
        ):
            self.assertIn(phrase, prompt)

    def test_issue_watch_work_kind_dispatch_env_sanitization_and_exclude_post_id(self):
        post_id = "issue-watch:" + "a1b2c3d4" * 3
        row = {
            "id": "row-iw-1",
            "postId": post_id,
            "kind": "issue.watch",
            "source": "issue.watch",
            "rule": "ISSUE_FOLLOW",
            "mention": "hub-admin-assistant",
            "rootId": "req-watch-2574",
            "channelId": "control-api",
            "channelName": "issue-watch",
            "watchId": "watch-2574",
            "repo": "example-org/example-repo",
            "issueNumber": 2574,
            "url": "https://evil.example.test/must-be-ignored",
            "state": "open",
            "action": "wake",
            "reason": "external-comment",
            "seenCommentId": 9001,
            "externalComments": 2,
            "addedLabels": [
                "awaiting:reporter",
                "needs:verification",
                "untrusted-freeform-label",
            ],
            "creatorKind": "human",
            "requestId": "req-watch-2574",
            "text": "UNTRUSTED_RAW_ISSUE_TEXT",
            "caps": {
                "source": "issue.watch",
                "watchId": "watch-2574",
                "repo": "example-org/example-repo",
                "issueNumber": 2574,
                "commentBody": "UNTRUSTED_RAW_COMMENT_BODY",
            },
        }
        self.assertEqual(aa.work_kind(row), "issue.watch")
        seen = {}
        with mock.patch.dict(
            os.environ,
            {
                "AXLE_MENTION_TEXT": "stale",
                "AXLE_PLAN_REPO": "stale/repo",
            },
        ):
            result = aa.poll_once(
                self._cfg(),
                "tok",
                FakeEdge(mentions=[row]),
                lambda argv, env: seen.update(argv=argv, env=env) or 0,
            )
        self.assertEqual(result, "answered")
        env = seen["env"]
        self.assertEqual(env["AXLE_WORK_KIND"], "issue.watch")
        self.assertEqual(env["AXLE_WORK_SOURCE"], "issue.watch")
        self.assertEqual(env["AXLE_MENTION_POST_ID"], post_id)
        self.assertEqual(env["AXLE_ISSUE_WATCH_ID"], "watch-2574")
        self.assertEqual(env["AXLE_ISSUE_REPO"], "example-org/example-repo")
        self.assertEqual(env["AXLE_ISSUE_NUMBER"], "2574")
        self.assertEqual(
            env["AXLE_ISSUE_URL"],
            "https://github.com/example-org/example-repo/issues/2574",
        )
        self.assertEqual(env["AXLE_ISSUE_STATE"], "open")
        self.assertEqual(env["AXLE_ISSUE_ACTION"], "wake")
        self.assertEqual(env["AXLE_WORK_REASON"], "external-comment")
        self.assertEqual(
            env["AXLE_ISSUE_LABELS"], "awaiting:reporter,needs:verification"
        )
        self.assertEqual(env["AXLE_ISSUE_SEEN_COMMENT_ID"], "9001")
        self.assertEqual(env["AXLE_ISSUE_EXTERNAL_COMMENTS"], "2")
        self.assertEqual(env["AXLE_ISSUE_CREATOR_KIND"], "human")
        self.assertEqual(env["AXLE_REQUEST_ID"], "req-watch-2574")
        self.assertEqual(env["AXLE_PLAN_REPO"], "")
        self.assertNotIn("AXLE_MENTION_TEXT", env)
        serialized = json.dumps(seen)
        for forbidden in (
            "UNTRUSTED_RAW_ISSUE_TEXT",
            "UNTRUSTED_RAW_COMMENT_BODY",
            "evil.example.test",
            "untrusted-freeform-label",
            "stale/repo",
        ):
            self.assertNotIn(forbidden, serialized)

        # Bounded hashed postId is accepted by SlotTracker.excluded_post_ids() and Antigravity prompt augmentation.
        tracker = aa.SlotTracker(max_concurrent=2, max_per_harness=1)
        status, _, _ = tracker.try_reserve_worker(
            post_id,
            conv_key=None,
            ready_entries=[{"name": "claude-code", "maxConcurrent": 1}],
        )
        self.assertEqual(status, "reserved")
        self.assertEqual(tracker.excluded_post_ids(), [post_id])

        import restricted_session as rs

        agy_argv = rs.augment_antigravity_prompt(["agy", "-p", "Read prompt.md"], env)
        self.assertIn(f"AXLE_MENTION_POST_ID={post_id}", agy_argv[-1])
        self.assertIn("AXLE_WORK_KIND=issue.watch", agy_argv[-1])
        self.assertIn("AXLE_ISSUE_REPO=example-org/example-repo", agy_argv[-1])
        self.assertIn("AXLE_ISSUE_NUMBER=2574", agy_argv[-1])

        # Hostile / malformed issue.watch fields fail closed to empty strings.
        hostile_env = aa.mention_env(
            {"responder": "codex"},
            {
                "postId": post_id,
                "kind": "issue.watch",
                "watchId": "bad\nINJECT=1",
                "repo": "../etc",
                "issueNumber": "0x2a",
                "url": "https://evil.example.test/issues/1",
                "state": "hacked",
                "action": "destroy",
                "reason": "freeform text with secret",
                "addedLabels": ["arbitrary", "needs:DROP TABLE"],
                "creatorKind": "attacker",
            },
        )
        for key in (
            "AXLE_ISSUE_WATCH_ID",
            "AXLE_ISSUE_REPO",
            "AXLE_ISSUE_NUMBER",
            "AXLE_ISSUE_URL",
            "AXLE_ISSUE_STATE",
            "AXLE_ISSUE_ACTION",
            "AXLE_WORK_REASON",
            "AXLE_ISSUE_LABELS",
            "AXLE_ISSUE_CREATOR_KIND",
        ):
            self.assertEqual(hostile_env[key], "", key)

        # prompt.md documents the issue.watch and plan.finished branches.
        prompt = (Path(__file__).resolve().parents[1] / "prompt.md").read_text()
        for phrase in (
            "For AXLE_WORK_KIND=issue.watch,",
            "AXLE_ISSUE_REPO",
            "AXLE_ISSUE_NUMBER",
            "AXLE_ISSUE_URL",
            "AXLE_ISSUE_WATCH_ID",
            "AXLE_ISSUE_ACTION",
            "AXLE_ISSUE_LABELS",
            "For AXLE_WORK_KIND=plan.finished,",
            "AXLE_WORK_SOURCE",
        ):
            self.assertIn(phrase, prompt)

    def test_load_config_dict_preserves_plan_finished_flag_for_wait_kinds(self):
        cfg_plan = aa.load_config_dict(self._cfg(planFinished=True))
        self.assertEqual(
            aa.wait_kinds(cfg_plan),
            "mention,routine,event,turn,issue.watch,plan.finished",
        )
        with self.assertRaises(aa.ConfigError):
            aa.load_config_dict(self._cfg(planFinished="yes"))


if __name__ == "__main__":
    unittest.main()
