"""Unit tests for the in-cluster Hub Chat Pipe reconciler (reconcile_pipes.py)."""

from __future__ import annotations

import contextlib
import http.server
import io
import json
import pathlib
import re
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.parse
from typing import Any

FUNCTIONS_DIR = pathlib.Path(__file__).resolve().parents[1]
if str(FUNCTIONS_DIR) not in sys.path:
    sys.path.insert(0, str(FUNCTIONS_DIR))

import reconcile_pipes  # noqa: E402


class _FakeOpenWebUIServer:
    """Minimal real HTTP server emulating Open WebUI health + admin APIs."""

    def __init__(
        self, *, admin_group: str | None = "hub-admins", token: str = "jwt-secret-123"
    ) -> None:
        self.token = token
        self.health_failures_remaining = 0
        self.groups: list[dict[str, Any]] = (
            [{"id": "grp-hub-admins", "name": admin_group}] if admin_group else []
        )
        self.functions: dict[str, dict[str, Any]] = {}
        self.valves: dict[str, dict[str, Any]] = {}
        self.models: dict[str, dict[str, Any]] = {}
        self.requests: list[tuple[str, str]] = []
        self.fail_function_read = False
        self._server: http.server.ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None

    def __enter__(self) -> _FakeOpenWebUIServer:
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, _fmt: str, *_args: Any) -> None:
                # Silence HTTP server access logs during unit tests.
                pass

            def _send(self, status: int, body: Any) -> None:
                data = json.dumps(body).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def _auth_ok(self) -> bool:
                if self.headers.get("Authorization") != f"Bearer {outer.token}":
                    self._send(401, {"detail": "unauthorized"})
                    return False
                return True

            def do_GET(self) -> None:
                parsed = urllib.parse.urlsplit(self.path)
                outer.requests.append(("GET", parsed.path))
                if parsed.path in ("/health", "/health/db"):
                    if outer.health_failures_remaining > 0:
                        outer.health_failures_remaining -= 1
                        self._send(503, {"status": "starting"})
                        return
                    self._send(200, {"status": True})
                    return
                if not self._auth_ok():
                    return
                if parsed.path == "/api/v1/groups/":
                    self._send(200, list(outer.groups))
                    return
                if parsed.path == "/api/v1/functions/":
                    self._send(200, list(outer.functions.values()))
                    return
                if parsed.path.startswith("/api/v1/functions/id/"):
                    rest = parsed.path[len("/api/v1/functions/id/") :]
                    if rest.endswith("/valves"):
                        fid = urllib.parse.unquote(rest[: -len("/valves")])
                        if fid not in outer.functions:
                            self._send(404, {"detail": "not found"})
                            return
                        self._send(200, dict(outer.valves.get(fid, {})))
                        return
                    fid = urllib.parse.unquote(rest)
                    if outer.fail_function_read:
                        self._send(500, {"detail": "boom"})
                        return
                    if fid not in outer.functions:
                        self._send(404, {"detail": "not found"})
                        return
                    self._send(200, dict(outer.functions[fid]))
                    return
                if parsed.path == "/api/v1/models/model":
                    mid = urllib.parse.parse_qs(parsed.query).get("id", [""])[0]
                    if mid not in outer.models:
                        self._send(404, {"detail": "not found"})
                        return
                    self._send(200, dict(outer.models[mid]))
                    return
                if parsed.path == "/api/v1/models/base":
                    self._send(200, list(outer.models.values()))
                    return
                self._send(404, {"detail": "unknown path"})

            def do_POST(self) -> None:
                outer.requests.append(("POST", urllib.parse.urlsplit(self.path).path))
                if not self._auth_ok():
                    return
                length = int(self.headers.get("Content-Length") or "0")
                raw = self.rfile.read(length).decode("utf-8") if length else ""
                body = json.loads(raw) if raw.strip() else {}
                parsed = urllib.parse.urlsplit(self.path)
                if parsed.path == "/api/v1/functions/create":
                    fid = str(body["id"])
                    rec = {
                        "id": fid,
                        "name": body["name"],
                        "content": body["content"],
                        "meta": body.get("meta") or {},
                        "is_active": False,
                    }
                    outer.functions[fid] = rec
                    outer.valves.setdefault(fid, {})
                    self._send(200, dict(rec))
                    return
                if parsed.path.startswith("/api/v1/functions/id/"):
                    rest = parsed.path[len("/api/v1/functions/id/") :]
                    if rest.endswith("/valves/update"):
                        fid = urllib.parse.unquote(rest[: -len("/valves/update")])
                        outer.valves[fid] = dict(body)
                        self._send(200, dict(body))
                        return
                    if rest.endswith("/update"):
                        fid = urllib.parse.unquote(rest[: -len("/update")])
                        rec = outer.functions[fid]
                        rec["name"] = body["name"]
                        rec["content"] = body["content"]
                        rec["meta"] = body.get("meta") or {}
                        self._send(200, dict(rec))
                        return
                    if rest.endswith("/toggle"):
                        fid = urllib.parse.unquote(rest[: -len("/toggle")])
                        rec = outer.functions[fid]
                        rec["is_active"] = not bool(rec.get("is_active"))
                        self._send(200, dict(rec))
                        return
                if parsed.path in (
                    "/api/v1/models/create",
                    "/api/v1/models/model/update",
                ):
                    mid = str(body["id"])
                    outer.models[mid] = dict(body)
                    self._send(200, dict(body))
                    return
                if parsed.path == "/api/v1/models/model/access/update":
                    mid = str(body["id"])
                    outer.models[mid]["access_grants"] = list(
                        body.get("access_grants") or []
                    )
                    self._send(200, dict(outer.models[mid]))
                    return
                self._send(404, {"detail": "unknown path"})

        self._server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()
        return self

    def __exit__(self, *_exc: Any) -> None:
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()

    @property
    def url(self) -> str:
        assert self._server is not None
        host, port = self._server.server_address
        return f"http://{host}:{port}"


class ReconcilePipesTests(unittest.TestCase):
    def _write_config(self, tmpdir: pathlib.Path, cfg: dict[str, Any]) -> pathlib.Path:
        for fname in ("hub_admin_assistant.py", "hub_agents.py"):
            (tmpdir / fname).write_text(
                (FUNCTIONS_DIR / fname).read_text(encoding="utf-8"),
                encoding="utf-8",
            )
        cfg_path = tmpdir / "pipes-config.json"
        cfg_path.write_text(json.dumps(cfg), encoding="utf-8")
        return cfg_path

    def test_build_incluster_payload_validates_inputs(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = pathlib.Path(td)
            self._write_config(root, {})
            with self.assertRaises(ValueError):
                reconcile_pipes.build_incluster_payload({"door": "BAD DOOR"}, root)
            with self.assertRaises(ValueError):
                reconcile_pipes.build_incluster_payload(
                    {"controlApiUrl": "ftp://bad"}, root
                )
            with self.assertRaises(ValueError):
                reconcile_pipes.build_incluster_payload(
                    {"hubAgents": {"enabled": True, "personas": []}}, root
                )
            # Defaults remain 900s queue wait / 900s turn / 60s buffer.
            default_payload = reconcile_pipes.build_incluster_payload({}, root)
            self.assertEqual(default_payload["valves"]["max_queue_seconds"], 900)
            self.assertEqual(default_payload["valves"]["max_turn_seconds"], 900)
            self.assertEqual(default_payload["valves"]["wait_buffer_seconds"], 60)

            # Opt-in 1800s pending queue wait with 3600s active turn succeeds.
            ext_payload = reconcile_pipes.build_incluster_payload(
                {
                    "maxQueueSeconds": 1800,
                    "maxTurnSeconds": 3600,
                    "waitBufferSeconds": 90,
                },
                root,
            )
            self.assertEqual(ext_payload["valves"]["max_queue_seconds"], 1800)
            self.assertEqual(ext_payload["valves"]["max_turn_seconds"], 3600)
            self.assertEqual(ext_payload["valves"]["wait_buffer_seconds"], 90)

            # Out-of-range queue, turn, buffer, and poll settings fail closed.
            for bad_cfg in (
                {"maxQueueSeconds": 0},
                {"maxQueueSeconds": 1801},
                {"maxQueueSeconds": True},
                {"maxTurnSeconds": 0},
                {"maxTurnSeconds": 3601},
                {"waitBufferSeconds": -1},
                {"waitBufferSeconds": 601},
                {"pollIntervalSeconds": 0},
                {"pollIntervalSeconds": 61},
                {"pollIntervalSeconds": float("nan")},
                {"pollIntervalSeconds": float("inf")},
            ):
                with self.subTest(bad_cfg=bad_cfg), self.assertRaises(ValueError):
                    reconcile_pipes.build_incluster_payload(bad_cfg, root)

    def test_incluster_apply_registers_both_pipes_and_prunes_when_disabled(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as td, _FakeOpenWebUIServer() as srv:
            root = pathlib.Path(td)
            srv.health_failures_remaining = 1
            cfg_path = self._write_config(
                root,
                {
                    "door": "openwebui",
                    "adminGroup": "hub-admins",
                    "controlApiUrl": "http://control-api.platform.svc.cluster.local:8080",
                    "hubAgents": {
                        "enabled": True,
                        "prune": True,
                        "personas": [
                            {
                                "id": "main",
                                "name": "Hub Main",
                                "description": "Coordinator",
                            }
                        ],
                    },
                },
            )
            stdout_buf = io.StringIO()
            with contextlib.redirect_stdout(stdout_buf):
                rc = reconcile_pipes.run_in_cluster(
                    cfg_path,
                    root,
                    srv.url,
                    wait_health=lambda url: reconcile_pipes.wait_for_health(
                        url, attempts=5, delay_seconds=0.0, sleep=lambda _: None
                    ),
                    mint_admin_token=lambda: srv.token,
                )
            self.assertEqual(rc, 0)
            output = stdout_buf.getvalue()
            self.assertNotIn(srv.token, output)
            result = json.loads(
                output.strip().split(reconcile_pipes.RESULT_PREFIX, 1)[1]
            )
            self.assertTrue(result["ok"])
            self.assertEqual(result["drift"], [])
            self.assertTrue(result["hub_agents"]["enabled"])
            self.assertTrue(result["hub_agents"]["models"]["hub_agents.main"]["active"])
            self.assertTrue(
                result["hub_agents"]["models"]["hub_agents.main"]["access_restricted"]
            )
            self.assertTrue(
                result["hub_agents"]["models"]["hub_agents.main"][
                    "file_context_disabled"
                ]
            )

            # Now flip hubAgents.enabled -> False with prune=True and verify GitOps cleanup.
            cfg_path.write_text(
                json.dumps(
                    {
                        "door": "openwebui",
                        "adminGroup": "hub-admins",
                        "controlApiUrl": "http://control-api.platform.svc.cluster.local:8080",
                        "hubAgents": {"enabled": False, "prune": True, "personas": []},
                    }
                ),
                encoding="utf-8",
            )
            stdout_buf2 = io.StringIO()
            with contextlib.redirect_stdout(stdout_buf2):
                rc2 = reconcile_pipes.run_in_cluster(
                    cfg_path,
                    root,
                    srv.url,
                    wait_health=lambda url: reconcile_pipes.wait_for_health(
                        url, attempts=2, delay_seconds=0.0, sleep=lambda _: None
                    ),
                    mint_admin_token=lambda: srv.token,
                )
            self.assertEqual(rc2, 0)
            result2 = json.loads(
                stdout_buf2.getvalue()
                .strip()
                .split(reconcile_pipes.RESULT_PREFIX, 1)[1]
            )
            self.assertTrue(result2["ok"])
            self.assertEqual(result2["drift"], [])
            self.assertFalse(srv.functions["hub_agents"]["is_active"])
            self.assertFalse(srv.models["hub_agents.main"]["is_active"])

    def test_defer_vs_require_admin_on_fresh_hub(self) -> None:
        with (
            tempfile.TemporaryDirectory() as td,
            _FakeOpenWebUIServer(admin_group=None) as srv,
        ):
            root = pathlib.Path(td)
            # Case 1: admin user missing, requireAdmin=False -> exit 0 (deferred).
            cfg_path = self._write_config(root, {"requireAdmin": False})
            out, err = io.StringIO(), io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                rc = reconcile_pipes.run_in_cluster(
                    cfg_path,
                    root,
                    srv.url,
                    wait_health=lambda _u: None,
                    mint_admin_token=lambda: None,
                )
            self.assertEqual(rc, 0)
            parsed = json.loads(
                out.getvalue().strip().split(reconcile_pipes.RESULT_PREFIX, 1)[1]
            )
            self.assertTrue(parsed["deferred"])
            self.assertEqual(parsed["reason"], "admin_missing")

            # Case 2: admin user missing, requireAdmin=True -> exit 1.
            cfg_path.write_text(json.dumps({"requireAdmin": True}), encoding="utf-8")
            out2 = io.StringIO()
            with contextlib.redirect_stdout(out2):
                rc2 = reconcile_pipes.run_in_cluster(
                    cfg_path,
                    root,
                    srv.url,
                    wait_health=lambda _u: None,
                    mint_admin_token=lambda: None,
                )
            self.assertEqual(rc2, 1)

            # Case 3: admin user exists, hub-admins group missing, requireAdmin=False -> exit 0 (deferred).
            cfg_path.write_text(json.dumps({"requireAdmin": False}), encoding="utf-8")
            out3, err3 = io.StringIO(), io.StringIO()
            with contextlib.redirect_stdout(out3), contextlib.redirect_stderr(err3):
                rc3 = reconcile_pipes.run_in_cluster(
                    cfg_path,
                    root,
                    srv.url,
                    wait_health=lambda _u: None,
                    mint_admin_token=lambda: srv.token,
                )
            self.assertEqual(rc3, 0)
            parsed3 = json.loads(
                out3.getvalue().strip().split(reconcile_pipes.RESULT_PREFIX, 1)[1]
            )
            self.assertTrue(parsed3["deferred"])
            self.assertEqual(parsed3["reason"], "admin_group_missing")

            # Case 4: admin user exists, hub-admins group missing, requireAdmin=True -> raises.
            cfg_path.write_text(json.dumps({"requireAdmin": True}), encoding="utf-8")
            with self.assertRaises(RuntimeError):
                reconcile_pipes.run_in_cluster(
                    cfg_path,
                    root,
                    srv.url,
                    wait_health=lambda _u: None,
                    mint_admin_token=lambda: srv.token,
                )


class ReportOnlyDriftTests(unittest.TestCase):
    """hub.pipes.enabled=false: report hub_admin_assistant drift, write nothing (#2802)."""

    BUNDLED = (FUNCTIONS_DIR / "hub_admin_assistant.py").read_text(encoding="utf-8")

    def _run(
        self,
        srv: _FakeOpenWebUIServer,
        *,
        fail_on_stale: bool = False,
        token: str | None = "",
        wait_health: Any = None,
        bundled: str | None = None,
        api_factory: Any = None,
        budget_seconds: float | None = None,
    ) -> tuple[int, dict[str, Any], str, str]:
        with tempfile.TemporaryDirectory() as td:
            root = pathlib.Path(td)
            if bundled is None:
                bundled = self.BUNDLED
            if bundled != "<absent>":
                (root / "hub_admin_assistant.py").write_text(bundled, encoding="utf-8")
            cfg_path = root / "pipes-config.json"
            cfg_path.write_text(
                json.dumps({"reportOnly": True, "failOnStale": fail_on_stale}),
                encoding="utf-8",
            )
            out, err = io.StringIO(), io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                rc = reconcile_pipes.run_in_cluster(
                    cfg_path,
                    root,
                    srv.url,
                    wait_health=wait_health or (lambda _u, **_kw: None),
                    mint_admin_token=lambda: srv.token if token == "" else token,
                    **({"api_factory": api_factory} if api_factory else {}),
                    **(
                        {"report_budget_seconds": budget_seconds}
                        if budget_seconds is not None
                        else {}
                    ),
                )
        lines = [
            ln
            for ln in out.getvalue().splitlines()
            if ln.startswith(reconcile_pipes.DRIFT_PREFIX)
        ]
        self.assertEqual(len(lines), 1, out.getvalue())
        self.assertNotIn(reconcile_pipes.RESULT_PREFIX, out.getvalue())
        parsed = json.loads(lines[0][len(reconcile_pipes.DRIFT_PREFIX) :])
        return rc, parsed, out.getvalue(), err.getvalue()

    def _install(self, srv: _FakeOpenWebUIServer, content: str) -> None:
        srv.functions["hub_admin_assistant"] = {
            "id": "hub_admin_assistant",
            "name": "Hub Admin Assistant",
            "content": content,
            "meta": {},
            "is_active": True,
        }
        srv.valves["hub_admin_assistant"] = {"control_api_url": "http://old.invalid"}

    def _assert_read_only(self, srv: _FakeOpenWebUIServer, before: str) -> None:
        self.assertTrue(srv.requests, "the report must have read Open WebUI")
        self.assertEqual({m for m, _ in srv.requests}, {"GET"})
        after = json.dumps([srv.functions, srv.valves, srv.models], sort_keys=True)
        self.assertEqual(after, before)

    def _snapshot(self, srv: _FakeOpenWebUIServer) -> str:
        return json.dumps([srv.functions, srv.valves, srv.models], sort_keys=True)

    def test_stale_pipe_is_reported_without_any_write(self) -> None:
        stale_source = (
            "# pre-#2567 Pipe without checkpoint handling\nSECRET_MARKER = 1\n"
        )
        with _FakeOpenWebUIServer() as srv:
            self._install(srv, stale_source)
            before = self._snapshot(srv)
            rc, parsed, out, err = self._run(srv)
            self._assert_read_only(srv, before)
        self.assertEqual(rc, 0)
        self.assertEqual(parsed["status"], "stale")
        self.assertEqual(parsed["function_id"], "hub_admin_assistant")
        self.assertEqual(parsed["mode"], "report")
        self.assertTrue(parsed["function_active"])
        self.assertEqual(len(parsed["bundled_sha256"]), 12)
        self.assertEqual(len(parsed["installed_sha256"]), 12)
        self.assertNotEqual(parsed["bundled_sha256"], parsed["installed_sha256"])
        self.assertIn("WARNING", err)
        self.assertIn("hub.pipes.enabled", err)
        # Never source, tokens, or valve values.
        for leaked in ("SECRET_MARKER", srv.token, "old.invalid", "class Pipe"):
            self.assertNotIn(leaked, out + err)

    def test_stale_pipe_fails_only_when_fail_on_stale_is_set(self) -> None:
        with _FakeOpenWebUIServer() as srv:
            self._install(srv, "# old\n")
            before = self._snapshot(srv)
            rc, parsed, _out, _err = self._run(srv, fail_on_stale=True)
            self._assert_read_only(srv, before)
        self.assertEqual(rc, 1)
        self.assertEqual(parsed["status"], "stale")

    def test_current_pipe_is_reported_current(self) -> None:
        with _FakeOpenWebUIServer() as srv:
            self._install(srv, self.BUNDLED)
            before = self._snapshot(srv)
            rc, parsed, _out, err = self._run(srv, fail_on_stale=True)
            self._assert_read_only(srv, before)
        self.assertEqual(rc, 0)
        self.assertEqual(parsed["status"], "current")
        self.assertEqual(parsed["bundled_sha256"], parsed["installed_sha256"])
        self.assertEqual(err, "")

    def test_missing_pipe_is_not_installed_not_stale(self) -> None:
        with _FakeOpenWebUIServer() as srv:
            before = self._snapshot(srv)
            rc, parsed, _out, err = self._run(srv, fail_on_stale=True)
            self._assert_read_only(srv, before)
        self.assertEqual(rc, 0)
        self.assertEqual(parsed["status"], "not_installed")
        self.assertIsNone(parsed["installed_sha256"])
        self.assertNotIn("WARNING", err)

    def test_api_error_is_unknown_never_current(self) -> None:
        with _FakeOpenWebUIServer() as srv:
            self._install(srv, self.BUNDLED)
            srv.fail_function_read = True
            before = self._snapshot(srv)
            rc, parsed, out, err = self._run(srv, fail_on_stale=True)
            self._assert_read_only(srv, before)
            self.assertNotIn(srv.url, out + err)
        self.assertEqual(rc, 0)
        self.assertEqual(parsed["status"], "unknown")
        self.assertEqual(parsed["reason"], "api_error")
        self.assertEqual(parsed["error_class"], "RuntimeError")
        self.assertIn("did not run", err)

    def test_unknown_when_token_health_or_bundle_is_unavailable(self) -> None:
        def unhealthy(_url: str, **_kw: Any) -> None:
            raise RuntimeError("Open WebUI not ready at http://secret-host.invalid")

        cases: list[tuple[dict[str, Any], str]] = [
            ({"token": None}, "admin_missing"),
            ({"token": "wrong-token"}, "api_error"),
            ({"wait_health": unhealthy}, "openwebui_not_ready"),
            ({"bundled": "<absent>"}, "bundled_pipe_unreadable"),
            ({"bundled": "  \n"}, "bundled_pipe_unreadable"),
        ]
        for kwargs, reason in cases:
            with self.subTest(reason=reason, kwargs=list(kwargs)):
                with _FakeOpenWebUIServer() as srv:
                    self._install(srv, self.BUNDLED)
                    before = self._snapshot(srv)
                    rc, parsed, out, err = self._run(srv, **kwargs)
                    self.assertEqual(self._snapshot(srv), before)
                    self.assertNotIn("POST", {m for m, _ in srv.requests})
                self.assertEqual(rc, 0)
                self.assertEqual(parsed["status"], "unknown")
                self.assertEqual(parsed["reason"], reason)
                self.assertNotIn("secret-host", out + err)

    def test_report_only_uses_bounded_health_wait_and_request_timeouts(self) -> None:
        seen: dict[str, Any] = {}

        def wait_health(_url: str, **kw: Any) -> None:
            seen["health"] = kw

        def api_factory(url: str, token: str, **kw: Any) -> Any:
            seen["api"] = kw
            return reconcile_pipes.make_http_api(url, token, **kw)

        with _FakeOpenWebUIServer() as srv:
            self._install(srv, self.BUNDLED)
            rc, parsed, _out, _err = self._run(
                srv, wait_health=wait_health, api_factory=api_factory
            )
            # Two reads at most: the bound below counts on it.
            self.assertLessEqual(len(srv.requests), reconcile_pipes.REPORT_API_REQUESTS)
        self.assertEqual((rc, parsed["status"]), (0, "current"))
        self.assertEqual(
            seen["health"],
            {
                "attempts": reconcile_pipes.REPORT_HEALTH_ATTEMPTS,
                "delay_seconds": reconcile_pipes.REPORT_HEALTH_DELAY_SECONDS,
                "request_timeout": reconcile_pipes.REPORT_HEALTH_REQUEST_TIMEOUT_SECONDS,
            },
        )
        self.assertEqual(
            seen["api"], {"timeout": reconcile_pipes.REPORT_API_TIMEOUT_SECONDS}
        )

    def test_report_only_worst_case_is_far_below_the_default_job_deadline(self) -> None:
        values = (FUNCTIONS_DIR.parent / "chart" / "values.yaml").read_text(
            encoding="utf-8"
        )
        match = re.search(
            r"^hooks:\n(?:  .*\n)*?  activeDeadlineSeconds: (\d+)$", values, flags=re.M
        )
        self.assertIsNotNone(match)
        deadline = int(match.group(1))
        # The budget caps the whole check; half the deadline is left for pod
        # scheduling, the image pull, and interpreter start.
        self.assertLessEqual(reconcile_pipes.REPORT_BUDGET_SECONDS * 2, deadline)
        # The steps with their own timeouts fit inside the budget, so a hub
        # that is down is reported by its real reason, not as a time-out.
        self.assertLess(
            reconcile_pipes.report_only_request_seconds(),
            reconcile_pipes.REPORT_BUDGET_SECONDS,
        )

        # wait_for_health really stops after the attempts and timeouts it is given.
        timeouts: list[float] = []
        sleeps: list[float] = []

        def opener(_req: Any, timeout: float) -> Any:
            timeouts.append(timeout)
            raise OSError("hung")

        with self.assertRaises(RuntimeError):
            reconcile_pipes.wait_for_health(
                "http://open-webui.invalid",
                attempts=reconcile_pipes.REPORT_HEALTH_ATTEMPTS,
                delay_seconds=reconcile_pipes.REPORT_HEALTH_DELAY_SECONDS,
                request_timeout=reconcile_pipes.REPORT_HEALTH_REQUEST_TIMEOUT_SECONDS,
                opener=opener,
                sleep=sleeps.append,
            )
        self.assertLessEqual(len(timeouts), 2 * reconcile_pipes.REPORT_HEALTH_ATTEMPTS)
        self.assertEqual(
            set(timeouts), {reconcile_pipes.REPORT_HEALTH_REQUEST_TIMEOUT_SECONDS}
        )
        self.assertLessEqual(
            sum(timeouts) + sum(sleeps), reconcile_pipes.report_only_request_seconds()
        )

    def test_step_that_never_returns_is_reported_unknown_at_the_budget(self) -> None:
        release = threading.Event()
        self.addCleanup(release.set)

        def hangs(_url: str, **_kw: Any) -> None:
            release.wait(60)

        with _FakeOpenWebUIServer() as srv:
            self._install(srv, "# old\n")
            started = time.monotonic()
            rc, parsed, _out, err = self._run(
                srv, wait_health=hangs, fail_on_stale=True, budget_seconds=0.2
            )
            self.assertLess(time.monotonic() - started, 10)
            self.assertEqual(srv.requests, [])
        self.assertEqual(rc, 0)
        self.assertEqual(parsed["status"], "unknown")
        self.assertEqual(parsed["reason"], "report_timed_out")
        self.assertIn("did not run", err)

    def test_job_process_exits_at_the_budget_even_with_a_stuck_helper_thread(
        self,
    ) -> None:
        script = (
            "import sys, threading, time\n"
            f"sys.path.insert(0, {str(FUNCTIONS_DIR)!r})\n"
            "import reconcile_pipes as rp\n"
            "def hangs(_url, **_kw):\n"
            "    threading.Thread(target=time.sleep, args=(120,)).start()\n"
            "    time.sleep(120)\n"
            "rp.REPORT_BUDGET_SECONDS = 0.3\n"
            "rp.run_in_cluster.__kwdefaults__['wait_health'] = hangs\n"
            "raise SystemExit(rp.main())\n"
        )
        with tempfile.TemporaryDirectory() as td:
            root = pathlib.Path(td)
            (root / "hub_admin_assistant.py").write_text(self.BUNDLED, encoding="utf-8")
            (root / "pipes-config.json").write_text(
                json.dumps({"reportOnly": True, "failOnStale": True}), encoding="utf-8"
            )
            proc = subprocess.run(
                [sys.executable, "-c", script],
                env={"APP_URL": "http://open-webui.invalid", "PIPES_DIR": str(root)},
                capture_output=True,
                text=True,
                timeout=60,
                check=False,
            )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        lines = [
            ln
            for ln in proc.stdout.splitlines()
            if ln.startswith(reconcile_pipes.DRIFT_PREFIX)
        ]
        self.assertEqual(len(lines), 1, proc.stdout)
        parsed = json.loads(lines[0][len(reconcile_pipes.DRIFT_PREFIX) :])
        self.assertEqual(
            (parsed["status"], parsed["reason"]), ("unknown", "report_timed_out")
        )

    def test_reconcile_mode_is_unchanged_without_report_only(self) -> None:
        with tempfile.TemporaryDirectory() as td, _FakeOpenWebUIServer() as srv:
            root = pathlib.Path(td)
            for fname in ("hub_admin_assistant.py", "hub_agents.py"):
                (root / fname).write_text(
                    (FUNCTIONS_DIR / fname).read_text(encoding="utf-8"),
                    encoding="utf-8",
                )
            cfg_path = root / "pipes-config.json"
            cfg_path.write_text(json.dumps({"reportOnly": False}), encoding="utf-8")
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                rc = reconcile_pipes.run_in_cluster(
                    cfg_path,
                    root,
                    srv.url,
                    wait_health=lambda _u: None,
                    mint_admin_token=lambda: srv.token,
                )
            self.assertEqual(rc, 0)
            self.assertIn(reconcile_pipes.RESULT_PREFIX, out.getvalue())
            self.assertNotIn(reconcile_pipes.DRIFT_PREFIX, out.getvalue())
            self.assertIn(("POST", "/api/v1/functions/create"), srv.requests)


if __name__ == "__main__":
    unittest.main()
