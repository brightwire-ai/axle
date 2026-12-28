"""Unit tests for model_auth_worker: pull directives, status reporting, model discovery, and dynamic failover."""

from __future__ import annotations

import io
import json
import os
import stat
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import axle_assistant as aa  # noqa: E402
import failover as fo  # noqa: E402
import model_auth_worker as maw  # noqa: E402


class FakeClock:
    def __init__(self, start: float = 1_800_000_000.0):
        self.now = float(start)

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


class FakeModelAuthEdge:
    def __init__(self):
        self.calls: list[dict] = []
        self.directives: list[dict] = []
        self.progress_posts: list[tuple[str, dict]] = []
        self.consume_responses: list[tuple[int, dict | None]] = []
        self.completions: list[tuple[str, dict]] = []
        self.status_puts: list[dict] = []
        self.config_response: tuple[int, dict | None] = (
            200,
            {"failoverOrder": [], "defaultModels": {}},
        )
        self.pull_status: int | None = None
        self.status_put_code: int = 200
        self.progress_code_override: int | None = None
        self.mentions: list[dict] = []
        self.tools: list[str] = [
            "assistant_turn_get",
            "assistant_reply",
            "mention_queue_ack",
        ]
        self.heartbeats: list[dict] = []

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
        if path == "/model-auth/config":
            return self.config_response
        if path == "/model-auth/status":
            if body is not None:
                self.status_puts.append(body)
            return self.status_put_code, {
                "ok": True
            } if self.status_put_code == 200 else None
        if path == "/model-auth/directives/pull":
            if self.pull_status is not None:
                return self.pull_status, None
            if self.directives:
                return 200, {"directive": self.directives.pop(0)}
            return 204, None
        if path.startswith("/model-auth/directives/") and path.endswith("/progress"):
            did = path.split("/")[3]
            self.progress_posts.append((did, body))
            if self.progress_code_override is not None:
                return self.progress_code_override, None
            return 200, {"ok": True}
        if path.startswith("/model-auth/directives/") and path.endswith(
            "/consume-code"
        ):
            if self.consume_responses:
                return self.consume_responses.pop(0)
            return 204, None
        if path.startswith("/model-auth/directives/") and path.endswith("/complete"):
            did = path.split("/")[3]
            self.completions.append((did, body))
            return 200, {"ok": True}
        if path == "/me":
            return 200, {
                "role": "hub-admin",
                "scopes": ["mentions:read", "mentions:ack"],
                "allowedTools": self.tools,
            }
        if path.startswith("/mentions/wait"):
            return 200, {"mentions": list(self.mentions)}
        if path == "/mentions/heartbeat":
            self.heartbeats.append(body)
            return 200, {"ok": True}
        if path == "/mentions/release":
            return 200, {"ok": True}
        if path == "/mentions/renew":
            return 200, {"ok": True}
        return 404, None


def write_stub_cli(directory: Path, name: str, body: str) -> Path:
    path = directory / name
    path.write_text(f"#!{sys.executable}\n{body}", encoding="utf-8")
    os.chmod(path, stat.S_IRWXU)
    return path


def base_cfg(tmp: Path, *, binaries: dict[str, str] | None = None, **extra) -> dict:
    raw = {
        "mcpBase": "https://mcp.example.invalid",
        "responder": "hub-assistant",
        "tokenCommand": ["print-token"],
        "timeoutSeconds": 0,
        "stateFile": str(tmp / "state.json"),
        "harnesses": [
            {
                "name": "cursor-agent",
                "provider": "cursor-agent",
                "authCheck": False,
                "harness": ["cursor-agent", "-p"],
                "allowedToolsFlag": None,
            },
            {
                "name": "codex",
                "provider": "codex",
                "authCheck": False,
                "harness": ["codex", "exec"],
                "allowedToolsFlag": None,
            },
            {
                "name": "claude-code",
                "provider": "claude-code",
                "authCheck": False,
                "harness": ["claude", "-p"],
                "allowedToolsFlag": "--allowedTools",
                "toolPrefix": "mcp__axle__",
                "budgetFlag": "--max-budget-usd",
            },
        ],
    }
    raw.update(extra)
    cfg = aa.load_config_dict(raw)
    if binaries:
        cfg["cliBinaries"] = dict(binaries)
    return cfg


class LoginFlowsTest(unittest.TestCase):
    def test_cursor_browser_link_flow_and_no_secret_logging(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            stub = write_stub_cli(
                tmp,
                "cursor-agent",
                """
import json, os, sys
if sys.argv[1:2] == ["login"]:
    assert os.environ.get("NO_OPEN_BROWSER") == "1"
    print("\\x1b[32mOpen https://cursor.com/loginDeepControl?code=abc123.\\x1b[0m", flush=True)
    print("Bearer top_secret_cursor_session_998877", flush=True)
    print("Login complete", flush=True)
    sys.exit(0)
if sys.argv[1:2] == ["status"]:
    print(json.dumps({"loggedIn": True, "email": "assistant@example.com"}))
    sys.exit(0)
if sys.argv[1:2] == ["models"]:
    print("auto\\nsonnet-4.5\\nopus-4.5\\n")
    sys.exit(0)
""",
            )
            cfg = base_cfg(tmp, binaries={"cursor": str(stub)})
            edge = FakeModelAuthEdge()
            log_buf = io.StringIO()
            worker = maw.ModelAuthWorker(
                cfg,
                fo.CooldownStore(cfg["stateFile"]),
                http=edge,
                which=lambda b: str(stub) if b == "cursor-agent" else None,
                out=log_buf,
            )
            result = worker.execute_directive(
                "tok",
                {
                    "id": "dir-cursor-1",
                    "type": "model-auth-login",
                    "params": {
                        "agentId": "hub-assistant",
                        "authChoice": "cursor/cursor-browser-link",
                    },
                },
            )
            self.assertEqual(result["status"], "done")
            self.assertEqual(
                edge.progress_posts,
                [
                    (
                        "dir-cursor-1",
                        {
                            "progress": {
                                "stage": "browser-link",
                                "verificationUrl": "https://cursor.com/loginDeepControl?code=abc123",
                            }
                        },
                    ),
                    ("dir-cursor-1", {"progress": {"stage": "saving"}}),
                ],
            )
            self.assertEqual(
                edge.completions,
                [
                    (
                        "dir-cursor-1",
                        {
                            "status": "done",
                            "result": {"provider": "cursor", "status": "ok"},
                        },
                    )
                ],
            )
            self.assertEqual(len(edge.status_puts), 1)
            logs = log_buf.getvalue()
            self.assertNotIn("top_secret_cursor_session_998877", logs)
            self.assertNotIn("loginDeepControl", logs)
            self.assertNotIn("assistant@example.com", logs)

    def test_openai_device_code_flow(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            stub = write_stub_cli(
                tmp,
                "codex",
                """
import sys
if sys.argv[1:] == ["login", "--device-auth"]:
    print("Visit \\x1b[36mhttps://auth.openai.com/codex/device\\x1b[0m to sign in", flush=True)
    print("Enter code: ABCD-EFGH", flush=True)
    print("Authorization cookie=secret_cookie_value_12345", flush=True)
    sys.exit(0)
if sys.argv[1:] == ["login", "status"]:
    print("Logged in as codex-user@example.com")
    sys.exit(0)
""",
            )
            cfg = base_cfg(tmp, binaries={"codex": str(stub)})
            edge = FakeModelAuthEdge()
            log_buf = io.StringIO()
            worker = maw.ModelAuthWorker(
                cfg,
                fo.CooldownStore(cfg["stateFile"]),
                http=edge,
                which=lambda b: str(stub) if b == "codex" else None,
                out=log_buf,
            )
            result = worker.execute_directive(
                "tok",
                {
                    "id": "dir-codex-1",
                    "type": "model-auth-login",
                    "params": {
                        "agentId": "hub-assistant",
                        "authChoice": "openai/openai-device-code",
                    },
                },
            )
            self.assertEqual(result["status"], "done")
            self.assertEqual(
                edge.progress_posts[0],
                (
                    "dir-codex-1",
                    {
                        "progress": {
                            "stage": "device-code",
                            "verificationUrl": "https://auth.openai.com/codex/device",
                            "userCode": "ABCD-EFGH",
                        }
                    },
                ),
            )
            self.assertEqual(
                edge.progress_posts[1],
                ("dir-codex-1", {"progress": {"stage": "saving"}}),
            )
            self.assertEqual(
                edge.completions,
                [
                    (
                        "dir-codex-1",
                        {
                            "status": "done",
                            "result": {"provider": "codex", "status": "ok"},
                        },
                    )
                ],
            )
            logs = log_buf.getvalue()
            self.assertNotIn("ABCD-EFGH", logs)
            self.assertNotIn("secret_cookie_value_12345", logs)

    def test_claude_code_oauth_consume_code_flow(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            received_file = tmp / "received.txt"
            stub = write_stub_cli(
                tmp,
                "claude",
                f"""
import os, sys
if sys.argv[1:4] == ["auth", "login", "--claudeai"]:
    assert os.environ.get("BROWSER") == "echo"
    assert "DISPLAY" not in os.environ
    print("Open https://claude.ai/oauth/authorize?state=xyz to authorize", flush=True)
    code = sys.stdin.readline().strip()
    open({str(received_file)!r}, "w", encoding="utf-8").write(code)
    sys.exit(0 if code == "ONE_TIME_PASTE_CODE_987" else 2)
if sys.argv[1:4] == ["auth", "status", "--json"]:
    print('{{"loggedIn": true, "email": "claude@example.com"}}')
    sys.exit(0)
""",
            )
            cfg = base_cfg(tmp, binaries={"claude": str(stub)})
            edge = FakeModelAuthEdge()
            edge.consume_responses = [
                (204, None),
                (200, {"code": "ONE_TIME_PASTE_CODE_987"}),
            ]
            log_buf = io.StringIO()
            with mock.patch.dict(os.environ, {"DISPLAY": ":99"}, clear=False):
                worker = maw.ModelAuthWorker(
                    cfg,
                    fo.CooldownStore(cfg["stateFile"]),
                    http=edge,
                    which=lambda b: str(stub) if b == "claude" else None,
                    code_poll_interval=0.02,
                    out=log_buf,
                )
                result = worker.execute_directive(
                    "tok",
                    {
                        "id": "dir-claude-1",
                        "type": "model-auth-login",
                        "params": {
                            "agentId": "hub-assistant",
                            "authChoice": "claude/claude-code-oauth",
                        },
                    },
                )
            self.assertEqual(result["status"], "done")
            self.assertEqual(
                received_file.read_text(encoding="utf-8"), "ONE_TIME_PASTE_CODE_987"
            )
            self.assertEqual(
                edge.progress_posts,
                [
                    (
                        "dir-claude-1",
                        {
                            "progress": {
                                "stage": "awaiting-code",
                                "verificationUrl": "https://claude.ai/oauth/authorize?state=xyz",
                            }
                        },
                    ),
                    ("dir-claude-1", {"progress": {"stage": "saving"}}),
                ],
            )
            self.assertEqual(
                edge.completions,
                [
                    (
                        "dir-claude-1",
                        {
                            "status": "done",
                            "result": {"provider": "claude", "status": "ok"},
                        },
                    )
                ],
            )
            logs = log_buf.getvalue()
            self.assertNotIn("ONE_TIME_PASTE_CODE_987", logs)
            self.assertNotIn("oauth/authorize", logs)
            self.assertNotIn("ONE_TIME_PASTE_CODE_987", json.dumps(edge.completions))


def fake_jwt(exp: float) -> str:
    import base64

    def seg(obj: dict) -> str:
        raw = json.dumps(obj).encode("utf-8")
        return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")

    return f"{seg({'alg': 'none'})}.{seg({'exp': int(exp), 'iat': int(exp) - 300})}.sig"


class ExpiringTokenEdge(FakeModelAuthEdge):
    """Answers 401 to any call that carries the expired bearer, like mcp-axle does."""

    def __init__(self, expired: str):
        super().__init__()
        self.expired = expired

    def __call__(self, cfg, token, method, path, body, timeout):
        if token == self.expired:
            self.calls.append({"method": method, "path": path, "token": token})
            return 401, None
        return super().__call__(cfg, token, method, path, body, timeout)


class TokenRefreshDuringLoginTest(unittest.TestCase):
    """axle: the 300 s access token expired while Claude Code waited for the pasted code."""

    def test_jwt_seconds_left(self):
        self.assertAlmostEqual(maw._jwt_seconds_left(fake_jwt(1000), 900.0), 100.0)
        self.assertIsNone(maw._jwt_seconds_left("tok", 900.0))
        self.assertIsNone(maw._jwt_seconds_left("a.b.c", 900.0))

    def test_code_paste_login_survives_token_expiry(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            stub = write_stub_cli(
                tmp,
                "claude",
                """
import sys
if sys.argv[1:4] == ["auth", "login", "--claudeai"]:
    print("Open https://claude.ai/oauth/authorize?state=xyz to authorize", flush=True)
    code = sys.stdin.readline().strip()
    sys.exit(0 if code == "PASTE_CODE_1" else 2)
if sys.argv[1:4] == ["auth", "status", "--json"]:
    print('{"loggedIn": true}')
    sys.exit(0)
""",
            )
            cfg = base_cfg(tmp, binaries={"claude": str(stub)})
            now = time.time()
            expired = fake_jwt(now - 5)
            fresh = fake_jwt(now + 300)
            edge = ExpiringTokenEdge(expired)
            edge.consume_responses = [(200, {"code": "PASTE_CODE_1"})]
            minted: list[str] = []

            def token_fn() -> str:
                minted.append(fresh)
                return fresh

            worker = maw.ModelAuthWorker(
                cfg,
                fo.CooldownStore(cfg["stateFile"]),
                http=edge,
                token_fn=token_fn,
                which=lambda b: str(stub) if b == "claude" else None,
                code_poll_interval=0.02,
                out=io.StringIO(),
            )
            result = worker.execute_directive(
                expired,
                {
                    "id": "dir-claude-exp",
                    "type": "model-auth-login",
                    "params": {
                        "agentId": "hub-assistant",
                        "authChoice": "claude/claude-code-oauth",
                    },
                },
            )
            self.assertEqual(result["status"], "done")
            self.assertTrue(minted)
            self.assertEqual([c for c in edge.calls if c.get("token") == expired], [])
            self.assertEqual(
                edge.completions,
                [
                    (
                        "dir-claude-exp",
                        {
                            "status": "done",
                            "result": {"provider": "claude", "status": "ok"},
                        },
                    )
                ],
            )

    def test_401_is_retried_once_with_a_fresh_token(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = base_cfg(Path(tmpdir))
            edge = ExpiringTokenEdge("opaque-revoked")
            worker = maw.ModelAuthWorker(
                cfg,
                fo.CooldownStore(cfg["stateFile"]),
                http=edge,
                token_fn=lambda: "opaque-new",
                out=io.StringIO(),
            )
            status, _ = worker._safe_http(
                "opaque-revoked", "GET", "/model-auth/directives/pull", None, 5
            )
            self.assertEqual(status, 204)
            self.assertEqual(edge.calls[-1]["token"], "opaque-new")


class CancelTimeoutAndDirectivesTest(unittest.TestCase):
    def test_409_and_410_terminate_subprocess_cleanly(self):
        for code in (409, 410):
            with self.subTest(http_code=code):
                with tempfile.TemporaryDirectory() as tmpdir:
                    tmp = Path(tmpdir)
                    pid_file = tmp / "child.pid"
                    stub = write_stub_cli(
                        tmp,
                        "cursor-agent",
                        f"""
import os, sys, time
if sys.argv[1:2] != ["login"]:
    sys.exit(1)
open({str(pid_file)!r}, "w", encoding="utf-8").write(str(os.getpid()))
print("https://cursor.com/loginDeepControl?s=1", flush=True)
time.sleep(30)
""",
                    )
                    cfg = base_cfg(tmp, binaries={"cursor": str(stub)})
                    edge = FakeModelAuthEdge()
                    edge.progress_code_override = code
                    worker = maw.ModelAuthWorker(
                        cfg,
                        fo.CooldownStore(cfg["stateFile"]),
                        http=edge,
                        which=lambda b, _s=stub: (
                            str(_s) if b == "cursor-agent" else None
                        ),
                    )
                    result = worker.execute_directive(
                        "tok",
                        {
                            "id": f"dir-cancel-{code}",
                            "type": "model-auth-login",
                            "params": {
                                "agentId": "hub-assistant",
                                "authChoice": "cursor/cursor-browser-link",
                            },
                        },
                    )
                    self.assertEqual(result["status"], "failed")
                    self.assertTrue(result["result"]["cancelled"])
                    pid = int(pid_file.read_text(encoding="utf-8"))
                    # Child process must have exited cleanly.
                    with self.assertRaises(ProcessLookupError):
                        os.kill(pid, 0)

    def test_410_from_consume_code_terminates_claude_subprocess(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            pid_file = tmp / "claude.pid"
            stub = write_stub_cli(
                tmp,
                "claude",
                f"""
import os, sys, time
if sys.argv[1:3] != ["auth", "login"]:
    sys.exit(1)
open({str(pid_file)!r}, "w", encoding="utf-8").write(str(os.getpid()))
print("https://claude.ai/oauth/authorize?state=cancelme", flush=True)
time.sleep(30)
""",
            )
            cfg = base_cfg(tmp, binaries={"claude": str(stub)})
            edge = FakeModelAuthEdge()
            edge.consume_responses = [(410, None)]
            worker = maw.ModelAuthWorker(
                cfg,
                fo.CooldownStore(cfg["stateFile"]),
                http=edge,
                which=lambda b: str(stub) if b == "claude" else None,
                code_poll_interval=0.01,
            )
            result = worker.execute_directive(
                "tok",
                {
                    "id": "dir-claude-410",
                    "type": "model-auth-login",
                    "params": {
                        "agentId": "hub-assistant",
                        "authChoice": "claude/claude-code-oauth",
                    },
                },
            )
            self.assertEqual(result["status"], "failed")
            self.assertTrue(result["result"]["cancelled"])
            pid = int(pid_file.read_text(encoding="utf-8"))
            with self.assertRaises(ProcessLookupError):
                os.kill(pid, 0)

    def test_login_timeout_terminates_subprocess_and_completes_failed(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            pid_file = tmp / "slow.pid"
            stub = write_stub_cli(
                tmp,
                "codex",
                f"""
import os, sys, time
if sys.argv[1:2] != ["login"] or sys.argv[1:3] == ["login", "status"]:
    sys.exit(1)
open({str(pid_file)!r}, "w", encoding="utf-8").write(str(os.getpid()))
print("https://auth.openai.com/codex/device", flush=True)
print("Enter code: SLOW-1234", flush=True)
time.sleep(30)
""",
            )
            cfg = base_cfg(tmp, binaries={"codex": str(stub)})
            edge = FakeModelAuthEdge()
            worker = maw.ModelAuthWorker(
                cfg,
                fo.CooldownStore(cfg["stateFile"]),
                http=edge,
                which=lambda b: str(stub) if b == "codex" else None,
                login_timeout_seconds=0.3,
            )
            result = worker.execute_directive(
                "tok",
                {
                    "id": "dir-timeout-1",
                    "type": "model-auth-login",
                    "params": {
                        "agentId": "hub-assistant",
                        "authChoice": "openai/openai-device-code",
                    },
                },
            )
            self.assertEqual(result["status"], "failed")
            self.assertEqual(result["result"]["code"], "timeout")
            self.assertEqual(edge.completions[0][1]["status"], "failed")
            self.assertEqual(edge.completions[0][1]["result"]["code"], "timeout")
            pid = int(pid_file.read_text(encoding="utf-8"))
            with self.assertRaises(ProcessLookupError):
                os.kill(pid, 0)

    def test_logout_for_all_providers_and_missing_binary_graceful(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            called: list[list[str]] = []
            stubs = {}
            for prov, bin_name in (
                ("cursor", "cursor-agent"),
                ("codex", "codex"),
                ("claude", "claude"),
            ):
                stub = write_stub_cli(
                    tmp,
                    bin_name,
                    f"""
import sys
if sys.argv[1:2] == ["logout"] or sys.argv[1:3] == ["auth", "logout"]:
    open({str(tmp / (prov + ".out"))!r}, "w", encoding="utf-8").write(" ".join(sys.argv[1:]))
sys.exit(0)
""",
                )
                stubs[prov] = str(stub)
            cfg = base_cfg(tmp, binaries=stubs)
            edge = FakeModelAuthEdge()
            worker = maw.ModelAuthWorker(
                cfg,
                fo.CooldownStore(cfg["stateFile"]),
                http=edge,
                which=lambda b: stubs.get(maw.canonical_provider(b)),
            )
            for idx, prov in enumerate(["cursor", "codex", "claude"]):
                res = worker.execute_directive(
                    "tok",
                    {
                        "id": f"dir-logout-{idx}",
                        "type": "model-auth-logout",
                        "params": {"agentId": "hub-assistant", "provider": prov},
                    },
                )
                self.assertEqual(res["status"], "done")
                called.append((tmp / f"{prov}.out").read_text(encoding="utf-8").split())
            self.assertEqual(called, [["logout"], ["logout"], ["auth", "logout"]])

            # Missing binary still completes cleanly without crashing.
            cfg_missing = base_cfg(tmp)
            edge2 = FakeModelAuthEdge()
            worker2 = maw.ModelAuthWorker(
                cfg_missing,
                fo.CooldownStore(cfg_missing["stateFile"]),
                http=edge2,
                which=lambda _b: None,
            )
            res_missing = worker2.execute_directive(
                "tok",
                {
                    "id": "dir-logout-missing",
                    "type": "model-auth-logout",
                    "params": {"agentId": "hub-assistant", "provider": "cursor"},
                },
            )
            self.assertEqual(res_missing["status"], "done")
            self.assertEqual(res_missing["result"]["status"], "missing")

    def test_clear_cooldown_and_refresh_directives(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            clock = FakeClock()
            cfg = base_cfg(tmp)
            store = fo.CooldownStore(cfg["stateFile"], clock=clock)
            store.set_cooldown("codex", 1800, now=clock.now)
            self.assertIsNotNone(store.get_active("codex", now=clock.now))

            edge = FakeModelAuthEdge()
            discover_calls = []

            def discover(prov, _entry):
                discover_calls.append(prov)
                return ["gpt-5.3-codex"] if prov == "codex" else ["auto"]

            worker = maw.ModelAuthWorker(
                cfg,
                store,
                http=edge,
                auth_checker=lambda _p, _e: {"installed": True, "authenticated": True},
                model_discoverer=discover,
                clock=clock,
            )
            res_clear = worker.execute_directive(
                "tok",
                {
                    "id": "dir-clear-1",
                    "type": "model-auth-clear-cooldown",
                    "params": {
                        "agentId": "hub-assistant",
                        "profileId": "openai:user@example.com",
                    },
                },
            )
            self.assertEqual(res_clear["status"], "done")
            self.assertIsNone(store.get_active("codex", now=clock.now))
            codex_row = [
                p
                for p in edge.status_puts[-1]["agents"][0]["providers"]
                if p["provider"] == "codex"
            ][0]
            self.assertEqual(codex_row["status"], "ok")

            discover_calls.clear()
            edge.config_response = (
                200,
                {
                    "failoverOrder": ["claude", "codex", "cursor"],
                    "defaultModels": {"claude": "claude-opus-4-5"},
                },
            )
            res_refresh = worker.execute_directive(
                "tok",
                {"id": "dir-refresh-1", "type": "model-auth-refresh", "params": {}},
            )
            self.assertEqual(res_refresh["status"], "done")
            self.assertEqual(
                set(discover_calls), {"cursor", "claude", "codex", "antigravity"}
            )
            self.assertEqual(
                worker.get_cached_config()["failoverOrder"],
                ["claude", "codex", "cursor"],
            )

    def test_backwards_compatible_404_and_501_tolerance(self):
        for code in (404, 501):
            with self.subTest(status=code):
                with tempfile.TemporaryDirectory() as tmpdir:
                    tmp = Path(tmpdir)
                    cfg = base_cfg(tmp)
                    edge = FakeModelAuthEdge()
                    edge.config_response = (code, None)
                    edge.pull_status = code
                    edge.status_put_code = code
                    worker = maw.ModelAuthWorker(
                        cfg,
                        fo.CooldownStore(cfg["stateFile"]),
                        http=edge,
                        which=lambda _b: None,
                    )
                    self.assertFalse(worker.run_once("tok"))
                    self.assertEqual(
                        worker.get_cached_config(),
                        {"failoverOrder": [], "defaultModels": {}},
                    )


class StatusAndConfigTest(unittest.TestCase):
    def test_status_payload_reports_all_states_models_priority_and_email(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            clock = FakeClock()
            cursor_stub = write_stub_cli(
                tmp,
                "cursor-agent",
                """
import json, sys
if sys.argv[1:2] == ["status"]:
    print(json.dumps({"loggedIn": True, "email": "ops-assistant@example.com"}))
    sys.exit(0)
if sys.argv[1:2] == ["models"]:
    print("auto\\nsonnet-4.5\\n")
    sys.exit(0)
""",
            )
            claude_stub = write_stub_cli(
                tmp,
                "claude",
                """
import sys
if sys.argv[1:4] == ["auth", "status", "--json"]:
    print('{"loggedIn": false}')
    sys.exit(1)
""",
            )
            codex_stub = write_stub_cli(
                tmp,
                "codex",
                """
import sys
if sys.argv[1:] == ["login", "status"]:
    print("Logged in as codex@example.com")
    sys.exit(0)
""",
            )
            cfg = base_cfg(
                tmp,
                binaries={
                    "cursor": str(cursor_stub),
                    "claude": str(claude_stub),
                    "codex": str(codex_stub),
                },
            )
            store = fo.CooldownStore(cfg["stateFile"], clock=clock)
            store.set_cooldown("codex", 600, now=clock.now)

            payload = maw.build_status_payload(
                cfg,
                store,
                dynamic_cfg={
                    "failoverOrder": ["codex", "cursor", "claude"],
                    "defaultModels": {"cursor": "sonnet-4.5", "codex": "gpt-5.3-codex"},
                },
                which=lambda b: {
                    "cursor-agent": str(cursor_stub),
                    "claude": str(claude_stub),
                    "codex": str(codex_stub),
                }.get(b),
                clock=clock,
            )
            self.assertEqual(payload["agents"][0]["agentId"], "hub-assistant")
            providers = payload["agents"][0]["providers"]
            self.assertEqual(
                [p["provider"] for p in providers],
                ["codex", "cursor", "claude", "antigravity"],
            )
            self.assertEqual([p["priority"] for p in providers], [1, 2, 3, 4])

            by_prov = {p["provider"]: p for p in providers}
            self.assertEqual(by_prov["antigravity"]["status"], "missing")
            self.assertEqual(by_prov["codex"]["status"], "cooldown")
            self.assertEqual(
                by_prov["codex"]["cooldownUntil"], fo.utc_iso(clock.now + 600)
            )
            self.assertEqual(by_prov["codex"]["accountEmail"], "codex@example.com")
            self.assertEqual(by_prov["codex"]["defaultModel"], "codex/gpt-5.3-codex")
            self.assertIn("codex/gpt-5.3-codex", by_prov["codex"]["models"]["ids"])

            self.assertEqual(by_prov["cursor"]["status"], "ok")
            self.assertEqual(
                by_prov["cursor"]["accountEmail"], "ops-assistant@example.com"
            )
            self.assertEqual(
                by_prov["cursor"]["models"]["ids"], ["cursor/auto", "cursor/sonnet-4.5"]
            )
            self.assertEqual(by_prov["cursor"]["defaultModel"], "cursor/sonnet-4.5")

            self.assertEqual(by_prov["claude"]["status"], "signin-required")
            self.assertNotIn("accountEmail", by_prov["claude"])
            # Curated fallback list populates Pulse dropdown even when signed out.
            self.assertIn(
                "claude/claude-sonnet-4-5", by_prov["claude"]["models"]["ids"]
            )

            # Missing binary maps to status="missing".
            payload_missing = maw.build_status_payload(
                base_cfg(tmp),
                store,
                which=lambda _b: None,
                clock=clock,
            )
            self.assertTrue(
                all(
                    p["status"] == "missing"
                    for p in payload_missing["agents"][0]["providers"]
                )
            )

    def test_config_cache_persists_with_0600_and_survives_404(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            cfg = base_cfg(tmp, modelAuthStateFile=str(tmp / "model-auth.json"))
            edge = FakeModelAuthEdge()
            edge.config_response = (
                200,
                {
                    "failoverOrder": ["claude", "cursor", "codex"],
                    "defaultModels": {
                        "claude": "claude/claude-opus-4-5",
                        "codex": "o3",
                    },
                },
            )
            worker = maw.ModelAuthWorker(
                cfg,
                fo.CooldownStore(cfg["stateFile"]),
                http=edge,
                which=lambda _b: None,
            )
            synced = worker.sync_config("tok")
            self.assertEqual(synced["failoverOrder"], ["claude", "cursor", "codex"])
            self.assertEqual(
                synced["defaultModels"],
                {"claude": "claude-opus-4-5", "codex": "o3"},
            )
            cache_path = Path(cfg["modelAuthStateFile"])
            self.assertTrue(cache_path.exists())
            self.assertEqual(stat.S_IMODE(cache_path.stat().st_mode), 0o600)

            # New worker loads from disk even when server returns 404.
            edge2 = FakeModelAuthEdge()
            edge2.config_response = (404, None)
            worker2 = maw.ModelAuthWorker(
                cfg,
                fo.CooldownStore(cfg["stateFile"]),
                http=edge2,
                which=lambda _b: None,
            )
            after_404 = worker2.sync_config("tok")
            self.assertEqual(after_404, synced)


class FailoverAndModelInjectionTest(unittest.TestCase):
    def test_dynamic_failover_reorder_and_model_injection_in_poll_once(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            cfg = base_cfg(tmp)
            edge = FakeModelAuthEdge()
            edge.mentions = [
                {
                    "postId": "turn:abc123",
                    "kind": "turn",
                    "turnId": "t-1",
                    "door": "open-webui",
                    "rule": "door-open-webui",
                }
            ]
            seen_argvs: list[list[str]] = []

            def run_harness(argv, _env):
                seen_argvs.append(argv)
                return 0

            res = aa.poll_once(
                cfg,
                "tok",
                edge,
                run_harness,
                model_auth_config={
                    "failoverOrder": ["claude", "codex", "cursor"],
                    "defaultModels": {
                        "claude": "claude/claude-opus-4-5",
                        "codex": "gpt-5.3-codex",
                    },
                },
            )
            self.assertEqual(res, "answered")
            self.assertEqual(len(seen_argvs), 1)
            argv = seen_argvs[0]
            self.assertEqual(argv[0], "claude")
            self.assertEqual(argv[1:3], ["--model", "claude-opus-4-5"])
            self.assertIn("--allowedTools", argv)

    def test_codex_exec_injects_model_after_subcommand_and_no_duplicate(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            cfg = base_cfg(tmp)
            edge = FakeModelAuthEdge()
            edge.mentions = [{"postId": "p1", "kind": "mention"}]
            seen_argvs: list[list[str]] = []

            aa.poll_once(
                cfg,
                "tok",
                edge,
                lambda argv, _env: seen_argvs.append(argv) or 0,
                model_auth_config={
                    "failoverOrder": ["codex", "cursor", "claude"],
                    "defaultModels": {"codex": "openai/gpt-5.3-codex"},
                },
            )
            self.assertEqual(
                seen_argvs[0][:4], ["codex", "exec", "--model", "gpt-5.3-codex"]
            )

            # Already has --model -> do not duplicate.
            already = maw.inject_model_flag(
                ["codex", "exec", "--model", "o3"], "gpt-5.3-codex"
            )
            self.assertEqual(already, ["codex", "exec", "--model", "o3"])

    def test_auto_harnesses_builds_installed_clis_and_single_harness_preserved(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            raw_auto = {
                "mcpBase": "https://mcp.example.invalid",
                "responder": "hub-assistant",
                "tokenCommand": ["print-token"],
                "autoHarnesses": True,
                "workspace": str(tmp),
            }
            cfg_auto = aa.load_config_dict(raw_auto)
            with mock.patch.object(
                maw.shutil,
                "which",
                side_effect=lambda b: (
                    f"/usr/bin/{b}" if b in ("claude", "codex") else None
                ),
            ):
                applied = maw.apply_model_auth_config(
                    cfg_auto,
                    {
                        "failoverOrder": ["codex", "claude"],
                        "defaultModels": {"codex": "o3"},
                    },
                )
            self.assertEqual(
                [h["name"] for h in applied["harnesses"]], ["codex", "claude-code"]
            )
            self.assertEqual(applied["harnesses"][0]["defaultModel"], "o3")

            # Single-harness config stays single-harness and gets defaultModel injected.
            cfg_single = aa.load_config_dict(
                {
                    "mcpBase": "https://mcp.example.invalid",
                    "responder": "claude-code",
                    "tokenCommand": ["print-token"],
                    "harness": ["claude", "-p"],
                }
            )
            applied_single = maw.apply_model_auth_config(
                cfg_single,
                {
                    "failoverOrder": ["cursor", "claude"],
                    "defaultModels": {"claude": "claude-sonnet-4-5"},
                },
            )
            self.assertFalse(aa.is_multi_harness(applied_single))
            self.assertEqual(applied_single["defaultModel"], "claude-sonnet-4-5")

    def test_rejects_malicious_model_ids_and_untrusted_urls(self):
        bad_models = [
            "",
            "   ",
            "--dangerous-flag",
            "-flag",
            "gpt-5;rm -rf /",
            "gpt-5 $(whoami)",
            "gpt-5`id`",
            "gpt-5\n--evil",
            "a" * 129,
            "model with spaces",
        ]
        for bad in bad_models:
            with self.subTest(bad_model=bad):
                self.assertIsNone(maw.validate_model_id(bad))
                self.assertEqual(
                    maw.inject_model_flag(["claude", "-p"], bad), ["claude", "-p"]
                )

        sanitized = maw.sanitize_model_auth_config(
            {
                "failoverOrder": ["claude", "invalid-provider", "claude", "codex"],
                "defaultModels": {
                    "claude": "--bad-flag",
                    "codex": "gpt-5.3-codex",
                    "cursor": "bad model;id",
                },
            }
        )
        self.assertEqual(sanitized["failoverOrder"], ["claude", "codex"])
        self.assertEqual(sanitized["defaultModels"], {"codex": "gpt-5.3-codex"})

        bad_urls = [
            "http://cursor.com/login",
            "https://evil.example.com/login",
            "https://cursor.com.evil.example/login",
            "https://user:pass@cursor.com/login",
            "javascript:alert(1)",
        ]
        for url in bad_urls:
            self.assertIsNone(maw.trusted_verification_url(url, ("cursor.com",)))
        self.assertEqual(
            maw.trusted_verification_url(
                "https://auth.openai.com/codex/device", ("openai.com", "chatgpt.com")
            ),
            "https://auth.openai.com/codex/device",
        )


class LoopbackHttpAndRunForeverTest(unittest.TestCase):
    def test_model_auth_http_tolerates_404_and_returns_200_json(self):
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                return

            def do_GET(self):
                if self.path == "/model-auth/config":
                    body = json.dumps(
                        {"failoverOrder": ["claude"], "defaultModels": {}}
                    ).encode()
                    self.send_response(200)
                    self.send_header("content-type", "application/json")
                    self.send_header("content-length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                self.send_response(404)
                self.end_headers()

        srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            cfg = {"mcpBase": f"http://127.0.0.1:{srv.server_port}"}
            st, body = maw.model_auth_http(cfg, "tok", "GET", "/model-auth/config")
            self.assertEqual(st, 200)
            self.assertEqual(body, {"failoverOrder": ["claude"], "defaultModels": {}})

            st404, body404 = maw.model_auth_http(
                cfg, "tok", "GET", "/model-auth/directives/pull"
            )
            self.assertEqual(st404, 404)
            self.assertIsNone(body404)
        finally:
            srv.shutdown()
            srv.server_close()

    def test_run_forever_applies_synced_config_without_blocking_turns(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            cfg = base_cfg(tmp)
            edge = FakeModelAuthEdge()
            edge.config_response = (
                200,
                {
                    "failoverOrder": ["claude", "cursor", "codex"],
                    "defaultModels": {"claude": "claude-opus-4-5"},
                },
            )
            edge.mentions = [
                {
                    "postId": "p-live",
                    "kind": "turn",
                    "turnId": "t-live",
                    "door": "open-webui",
                }
            ]

            handlers = {}

            def register(signum, handler):
                handlers[signum] = handler

            seen_argvs = []

            def run_harness(argv, _env):
                seen_argvs.append(argv)
                if len(seen_argvs) >= 3:
                    handlers[aa.signal.SIGTERM](None, None)
                return 0

            # Pause briefly after turn 1 so background ModelAuthWorker finishes initial sync
            # before turn 2/3 start, proving turns are never blocked and subsequent turns pick up config.
            orig_wait = edge.__call__
            call_count = {"waits": 0}

            def delayed_edge(c, tok, method, path, body, timeout):
                if path.startswith("/mentions/wait"):
                    call_count["waits"] += 1
                    if call_count["waits"] == 2:
                        time.sleep(0.25)
                return orig_wait(c, tok, method, path, body, timeout)

            with (
                mock.patch.object(aa.signal, "signal", side_effect=register),
                mock.patch("builtins.print"),
            ):
                aa.run_forever(
                    cfg,
                    lambda: "tok-live",
                    http=delayed_edge,
                    run_harness=run_harness,
                    sleep=lambda _s: None,
                )

            self.assertGreaterEqual(len(seen_argvs), 3)
            self.assertEqual(seen_argvs[-1][0], "claude")
            self.assertEqual(seen_argvs[-1][1:3], ["--model", "claude-opus-4-5"])


class CodexModelsCacheDiscoveryTests(unittest.TestCase):
    def test_reads_visible_supported_models_from_codex_cache(self):
        with tempfile.TemporaryDirectory() as tmp:
            cache = Path(tmp) / "models_cache.json"
            cache.write_text(
                json.dumps(
                    {
                        "models": [
                            {
                                "slug": "gpt-6.2-sol",
                                "visibility": "list",
                                "supported_in_api": True,
                            },
                            {
                                "slug": "gpt-6.2-astra",
                                "visibility": "list",
                                "supported_in_api": True,
                            },
                            {
                                "slug": "gpt-reserve",
                                "visibility": "hide",
                                "supported_in_api": True,
                            },
                            {
                                "slug": "gpt-legacy",
                                "visibility": "list",
                                "supported_in_api": False,
                            },
                        ]
                    }
                ),
                encoding="utf-8",
            )
            models = maw.discover_provider_models("codex", codex_home=tmp)
            self.assertEqual(models, ["gpt-6.2-sol", "gpt-6.2-astra"])

    def test_falls_back_to_curated_defaults_when_cache_missing_or_corrupt(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(
                maw.discover_provider_models("codex", codex_home=tmp),
                list(maw.CURATED_DEFAULT_MODELS["codex"]),
            )
            (Path(tmp) / "models_cache.json").write_text("{broken", encoding="utf-8")
            self.assertEqual(
                maw.discover_provider_models("codex", codex_home=tmp),
                list(maw.CURATED_DEFAULT_MODELS["codex"]),
            )

    def test_extracts_long_google_antigravity_verification_url(self):
        # Shape of the real `agy acp --login` link (2026-12-14: 704 chars, was dropped by a 512 cap).
        scope = "+".join(
            "https%3A%2F%2Fwww.googleapis.com%2Fauth%2F" + s
            for s in (
                "cloud-platform",
                "userinfo.email",
                "userinfo.profile",
                "cclog",
                "experimentsandconfigs",
                "aicode",
            )
        )
        url = (
            "https://accounts.google.com/o/oauth2/auth?access_type=offline"
            "&client_id=1071006060591-example.apps.googleusercontent.com"
            "&code_challenge=" + "A" * 43 + "&code_challenge_method=S256&prompt=consent"
            "&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code"
            "&scope=" + scope + "+openid&state=" + "s" * 43
        )
        self.assertGreater(len(url), 512)
        self.assertEqual(
            maw.extract_verification_url(
                "  " + url, maw.VERIFICATION_HOSTS["antigravity"]
            ),
            url,
        )
        self.assertIsNone(
            maw.trusted_verification_url(
                url + "x" * 2048, maw.VERIFICATION_HOSTS["antigravity"]
            )
        )

    def test_extracts_claude_com_verification_url(self):
        url = (
            "https://claude.com/cai/oauth/authorize?code=true&client_id=test"
            "&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback"
        )
        self.assertEqual(
            maw.extract_verification_url(
                f"If the browser didn't open, visit: {url}",
                maw.VERIFICATION_HOSTS["claude"],
            ),
            url,
        )

    def test_discovers_codex_models_live_via_app_server_when_cache_missing(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "auth.json").write_text("{}", encoding="utf-8")
            stub = write_stub_cli(
                root,
                "codex",
                """
import json, sys
if sys.argv[1:2] == ["app-server"]:
    for raw in sys.stdin:
        msg = json.loads(raw)
        if msg.get("method") == "initialize":
            print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {}}), flush=True)
        elif msg.get("method") == "model/list":
            print(json.dumps({
                "jsonrpc": "2.0",
                "id": msg["id"],
                "result": {
                    "data": [
                        {"id": "gpt-6.2-sol", "hidden": False},
                        {"id": "gpt-6.2-astra", "hidden": False},
                        {"id": "gpt-hidden", "hidden": True},
                    ]
                },
            }), flush=True)
            sys.exit(0)
""",
            )
            models = maw.discover_provider_models(
                "codex",
                which=lambda b: str(stub) if b == "codex" else None,
                codex_home=tmp,
            )
            self.assertEqual(models, ["gpt-6.2-sol", "gpt-6.2-astra"])

    def test_discovers_claude_models_live_via_stream_json_initialize(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / ".credentials.json").write_text("{}", encoding="utf-8")
            stub = write_stub_cli(
                root,
                "claude",
                """
import json, sys
for raw in sys.stdin:
    msg = json.loads(raw)
    if msg.get("type") == "control_request":
        print(json.dumps({
            "type": "control_response",
            "response": {
                "subtype": "success",
                "request_id": msg.get("request_id"),
                "response": {
                    "models": [
                        {"value": "default", "resolvedModel": "claude-opus-5-5"},
                        {"value": "opus", "resolvedModel": "claude-opus-5-5"},
                        {"value": "fable", "resolvedModel": "claude-fable-5-2"},
                        {"value": "sonnet", "resolvedModel": "claude-sonnet-5-5"},
                        {"value": "claude-haiku-4-5-20251001"},
                    ]
                },
            },
        }), flush=True)
        sys.exit(0)
""",
            )
            models = maw.discover_provider_models(
                "claude",
                which=lambda b: str(stub) if b == "claude" else None,
                claude_home=tmp,
            )
            self.assertEqual(
                models,
                [
                    "claude-opus-5-5",
                    "claude-fable-5-2",
                    "claude-sonnet-5-5",
                    "claude-haiku-4-5-20251001",
                ],
            )
            # Without credentials, falls back to curated defaults without spawning CLI.
            with tempfile.TemporaryDirectory() as empty_tmp:
                called = False

                def fail_popen(*_a, **_kw):
                    nonlocal called
                    called = True
                    raise AssertionError("should not spawn without credentials")

                self.assertEqual(
                    maw.discover_provider_models(
                        "claude",
                        popen=fail_popen,
                        which=lambda b: str(stub) if b == "claude" else None,
                        claude_home=empty_tmp,
                    ),
                    list(maw.CURATED_DEFAULT_MODELS["claude"]),
                )
                self.assertFalse(called)


if __name__ == "__main__":
    unittest.main()
