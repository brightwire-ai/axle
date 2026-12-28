from __future__ import annotations

import importlib.util
import io
import json
import pathlib
import subprocess
import threading
import unittest
import urllib.error
import urllib.parse
import urllib.request
from contextlib import redirect_stdout
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

REPO_ROOT = pathlib.Path(__file__).resolve().parents[4]
SCRIPT_PATH = REPO_ROOT / "tools" / "assistant" / "register-chat-pipe.py"
PIPE_PATH = (
    REPO_ROOT / "modules" / "open-webui" / "functions" / "hub_admin_assistant.py"
)


def load_register_module() -> Any:
    spec = importlib.util.spec_from_file_location("register_chat_pipe", SCRIPT_PATH)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class FakeOpenWebUIState:
    def __init__(self, *, admin_group_id: str = "grp-hub-admins") -> None:
        self.lock = threading.Lock()
        self.requests: list[tuple[str, str]] = []
        self.functions: dict[str, dict[str, Any]] = {}
        self.valves: dict[str, dict[str, Any]] = {}
        self.models: dict[str, dict[str, Any]] = {}
        self.groups: list[dict[str, Any]] = (
            [{"id": admin_group_id, "name": "hub-admins"}] if admin_group_id else []
        )

    def mutating_requests(self) -> list[tuple[str, str]]:
        return [req for req in self.requests if req[0] != "GET"]


def make_openwebui_handler(state: FakeOpenWebUIState) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, _format: str, *_args: Any) -> None:
            return

        def _send(self, status: int, body: Any) -> None:
            raw = json.dumps(body).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def _read_json(self) -> Any:
            length = int(self.headers.get("Content-Length") or 0)
            if not length:
                return {}
            return json.loads(self.rfile.read(length).decode("utf-8"))

        def do_GET(self) -> None:
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path
            query = urllib.parse.parse_qs(parsed.query)
            with state.lock:
                state.requests.append(("GET", self.path))
                if path == "/api/v1/groups/":
                    self._send(200, state.groups)
                    return
                if path == "/api/v1/functions/":
                    self._send(200, list(state.functions.values()))
                    return
                if path.startswith("/api/v1/functions/id/"):
                    rest = path[len("/api/v1/functions/id/") :]
                    if rest.endswith("/valves"):
                        fid = rest[: -len("/valves")]
                        if fid not in state.functions:
                            self._send(404, {"detail": "Not found"})
                            return
                        self._send(200, state.valves.get(fid))
                        return
                    fid = rest
                    if fid not in state.functions:
                        self._send(
                            401,
                            {"detail": "We could not find what you're looking for :/"},
                        )
                        return
                    self._send(200, state.functions[fid])
                    return
                if path == "/api/v1/models/base":
                    self._send(200, list(state.models.values()))
                    return
                if path == "/api/v1/models/model":
                    mid = (query.get("id") or [""])[0]
                    if mid not in state.models:
                        self._send(404, {"detail": "Model not found"})
                        return
                    self._send(200, state.models[mid])
                    return
                self._send(404, {"detail": "not found"})

        def do_POST(self) -> None:
            body = self._read_json()
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path
            with state.lock:
                state.requests.append(("POST", self.path))
                if path == "/api/v1/functions/create":
                    fid = body["id"]
                    record = {
                        "id": fid,
                        "name": body["name"],
                        "type": "pipe",
                        "content": body["content"],
                        "meta": body.get("meta") or {},
                        "is_active": False,
                        "is_global": False,
                    }
                    state.functions[fid] = record
                    self._send(200, record)
                    return
                if path.startswith("/api/v1/functions/id/"):
                    rest = path[len("/api/v1/functions/id/") :]
                    if rest.endswith("/valves/update"):
                        fid = rest[: -len("/valves/update")]
                        if fid not in state.functions:
                            self._send(404, {"detail": "not found"})
                            return
                        state.valves[fid] = dict(body)
                        self._send(200, state.valves[fid])
                        return
                    if rest.endswith("/update"):
                        fid = rest[: -len("/update")]
                        existing = state.functions.get(fid)
                        if not existing:
                            self._send(404, {"detail": "not found"})
                            return
                        existing.update(
                            {
                                "name": body["name"],
                                "content": body["content"],
                                "meta": body.get("meta") or {},
                            }
                        )
                        self._send(200, existing)
                        return
                    if rest.endswith("/toggle"):
                        fid = rest[: -len("/toggle")]
                        existing = state.functions.get(fid)
                        if not existing:
                            self._send(404, {"detail": "not found"})
                            return
                        existing["is_active"] = not existing.get("is_active", False)
                        self._send(200, existing)
                        return
                if path == "/api/v1/models/create":
                    mid = body["id"]
                    state.models[mid] = {
                        "id": mid,
                        "base_model_id": body.get("base_model_id"),
                        "name": body["name"],
                        "meta": body.get("meta") or {},
                        "params": body.get("params") or {},
                        "access_grants": body.get("access_grants") or [],
                        "is_active": body.get("is_active", True),
                    }
                    self._send(200, state.models[mid])
                    return
                if path == "/api/v1/models/model/update":
                    mid = body["id"]
                    existing = state.models.get(mid)
                    if not existing:
                        self._send(404, {"detail": "not found"})
                        return
                    # Mirror Open WebUI v0.11 where /model/update ignores access_grants.
                    existing["name"] = body["name"]
                    existing["meta"] = body.get("meta") or {}
                    existing["params"] = body.get("params") or {}
                    existing["is_active"] = body.get("is_active", True)
                    self._send(200, existing)
                    return
                if path == "/api/v1/models/model/access/update":
                    mid = body["id"]
                    existing = state.models.get(mid)
                    if not existing:
                        self._send(404, {"detail": "not found"})
                        return
                    existing["access_grants"] = [
                        {"id": f"grant-{i}", **g}
                        for i, g in enumerate(body.get("access_grants") or [])
                    ]
                    self._send(200, existing)
                    return
                self._send(404, {"detail": "not found"})

    return Handler


class RegisterChatPipeTests(unittest.TestCase):
    def setUp(self) -> None:
        self.mod = load_register_module()
        self.state = FakeOpenWebUIState()
        self.server = ThreadingHTTPServer(
            ("127.0.0.1", 0), make_openwebui_handler(self.state)
        )
        self.thread = threading.Thread(
            target=self.server.serve_forever,
            kwargs={"poll_interval": 0.02},
            daemon=True,
        )
        self.thread.start()
        host, port = self.server.server_address
        self.base_url = f"http://{host}:{port}"

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()

    def api_client(self) -> Any:
        base = self.base_url

        def api(method: str, path: str, body: Any = None) -> tuple[int, Any]:
            data = json.dumps(body).encode("utf-8") if body is not None else None
            headers = {"Accept": "application/json"}
            if data is not None:
                headers["Content-Type"] = "application/json"
            req = urllib.request.Request(
                base + path, data=data, headers=headers, method=method
            )
            try:
                with urllib.request.urlopen(req, timeout=10) as resp:
                    raw = resp.read().decode("utf-8")
                    return resp.status, (json.loads(raw) if raw.strip() else None)
            except urllib.error.HTTPError as err:
                try:
                    raw = err.read().decode("utf-8") if err.fp else ""
                finally:
                    err.close()
                try:
                    parsed = json.loads(raw) if raw.strip() else None
                except ValueError:
                    parsed = {"detail": raw}
                return err.code, parsed

        return api

    def make_payload(self, *, apply: bool) -> dict[str, Any]:
        args = self.mod.parse_args(
            ["--kubeconfig", "/tmp/fake-kubeconfig", "--apply" if apply else "--check"]
        )
        return self.mod.build_payload(args)

    def test_remote_script_compiles_as_valid_python(self) -> None:
        script = self.mod.build_remote_script()
        compile(script, "remote-register-chat-pipe.py", "exec")
        self.assertIn("from __future__ import annotations", script)
        self.assertIn("from typing import Any", script)
        self.assertIn("def reconcile_openwebui", script)
        self.assertIn("PIPE_RESULT=", script)
        # Execute the header + reconcile_openwebui definition in an isolated namespace
        # (stripping open_webui imports and asyncio.run) to catch missing typing imports.
        prefix = script.split("async def _run():", 1)[0]
        filtered = "\n".join(
            line
            for line in prefix.splitlines()
            if not line.startswith(("from open_webui", "from sqlalchemy"))
        )
        ns: dict[str, Any] = {}
        exec(compile(filtered, "remote-register-chat-pipe.py", "exec"), ns)
        self.assertTrue(callable(ns.get("reconcile_openwebui")))

    def test_check_on_empty_instance_makes_zero_mutations_and_fails(self) -> None:
        summary = self.mod.reconcile_openwebui(
            self.api_client(), self.make_payload(apply=False)
        )

        self.assertFalse(summary["ok"])
        self.assertIn("function_missing", summary["drift"])
        self.assertIn("model_missing", summary["drift"])
        self.assertEqual(self.state.mutating_requests(), [])
        self.assertEqual(self.state.functions, {})
        self.assertEqual(self.state.models, {})

    def test_apply_installs_configures_and_passes_subsequent_check(self) -> None:
        summary = self.mod.reconcile_openwebui(
            self.api_client(), self.make_payload(apply=True)
        )

        self.assertTrue(summary["ok"], summary)
        self.assertEqual(summary["drift"], [])
        self.assertTrue(summary["content_matches"])
        self.assertTrue(summary["function_active"])
        self.assertTrue(summary["valves_match"])
        self.assertTrue(summary["access_restricted"])
        self.assertTrue(summary["file_context_disabled"])
        self.assertEqual(
            self.state.functions["hub_admin_assistant"]["content"],
            PIPE_PATH.read_text(encoding="utf-8"),
        )
        self.assertFalse(
            self.state.models["hub_admin_assistant"]["meta"]["capabilities"][
                "file_context"
            ]
        )
        grants = self.state.models["hub_admin_assistant"]["access_grants"]
        self.assertEqual(len(grants), 1)
        self.assertEqual(grants[0]["principal_type"], "group")
        self.assertEqual(grants[0]["principal_id"], "grp-hub-admins")
        self.assertEqual(grants[0]["permission"], "read")

        # Subsequent --check must pass with zero mutations.
        self.state.requests.clear()
        check = self.mod.reconcile_openwebui(
            self.api_client(), self.make_payload(apply=False)
        )
        self.assertTrue(check["ok"])
        self.assertEqual(check["drift"], [])
        self.assertEqual(self.state.mutating_requests(), [])

    def test_check_detects_function_content_drift_without_mutating(self) -> None:
        self.mod.reconcile_openwebui(self.api_client(), self.make_payload(apply=True))
        self.state.functions["hub_admin_assistant"]["content"] += "\n# drifted\n"
        self.state.requests.clear()

        check = self.mod.reconcile_openwebui(
            self.api_client(), self.make_payload(apply=False)
        )
        self.assertFalse(check["ok"])
        self.assertFalse(check["content_matches"])
        self.assertIn("content_drift", check["drift"])
        self.assertNotEqual(check["repo_sha256"], check["live_sha256"])
        self.assertEqual(self.state.mutating_requests(), [])

    def test_check_detects_inactive_valves_access_and_file_context_drift(self) -> None:
        self.mod.reconcile_openwebui(self.api_client(), self.make_payload(apply=True))
        self.state.functions["hub_admin_assistant"]["is_active"] = False
        self.state.valves["hub_admin_assistant"]["door"] = "wrong-door"
        self.state.models["hub_admin_assistant"]["meta"]["capabilities"][
            "file_context"
        ] = True
        self.state.models["hub_admin_assistant"]["access_grants"].append(
            {"principal_type": "user", "principal_id": "*", "permission": "read"}
        )
        self.state.requests.clear()

        check = self.mod.reconcile_openwebui(
            self.api_client(), self.make_payload(apply=False)
        )
        self.assertFalse(check["ok"])
        self.assertEqual(self.state.mutating_requests(), [])
        for reason in [
            "function_inactive",
            "valves_drift",
            "file_context_enabled",
            "access_grants_drift",
        ]:
            self.assertIn(reason, check["drift"])
        self.assertEqual(check["drifted_valves"], ["door"])

        # Re-running --apply repairs every drifted setting.
        repaired = self.mod.reconcile_openwebui(
            self.api_client(), self.make_payload(apply=True)
        )
        self.assertTrue(repaired["ok"], repaired)
        self.assertEqual(repaired["drift"], [])

    def test_cli_runner_exits_nonzero_on_drift_and_zero_when_clean(self) -> None:
        captured_cmds: list[list[str]] = []

        def fake_kubectl_runner(
            cmd: list[str], *, input: str, **_kwargs: Any
        ) -> subprocess.CompletedProcess[str]:
            captured_cmds.append(cmd)
            payload = json.loads(input)
            summary = self.mod.reconcile_openwebui(self.api_client(), payload)
            return subprocess.CompletedProcess(
                cmd,
                0,
                stdout=f"PIPE_RESULT={json.dumps(summary)}\n",
                stderr="",
            )

        # Default (no --apply / --check) runs check mode -> fails non-zero on empty instance.
        args_default = self.mod.parse_args(["--kubeconfig", "/tmp/kc"])
        rc, summary = self.mod.run_registration(
            args_default, runner=fake_kubectl_runner
        )
        self.assertEqual(rc, 1)
        self.assertEqual(summary["mode"], "check")
        self.assertEqual(self.state.mutating_requests(), [])
        self.assertEqual(
            captured_cmds[-1][:8],
            [
                "kubectl",
                "--kubeconfig",
                "/tmp/kc",
                "-n",
                "hub",
                "exec",
                "-i",
                "deploy/open-webui",
            ],
        )

        # --apply succeeds and exits 0.
        args_apply = self.mod.parse_args(["--kubeconfig", "/tmp/kc", "--apply"])
        rc, summary = self.mod.run_registration(args_apply, runner=fake_kubectl_runner)
        self.assertEqual(rc, 0)
        self.assertTrue(summary["ok"])

        # Explicit --check succeeds and exits 0 with zero mutations.
        self.state.requests.clear()
        args_check = self.mod.parse_args(["--kubeconfig", "/tmp/kc", "--check"])
        rc, summary = self.mod.run_registration(args_check, runner=fake_kubectl_runner)
        self.assertEqual(rc, 0)
        self.assertTrue(summary["ok"])
        self.assertEqual(self.state.mutating_requests(), [])

        # Drift content -> --check exits non-zero (1) and main() propagates it.
        self.state.functions["hub_admin_assistant"]["content"] = "# tampered"
        self.state.requests.clear()
        rc, summary = self.mod.run_registration(args_check, runner=fake_kubectl_runner)
        self.assertEqual(rc, 1)
        self.assertIn("content_drift", summary["drift"])
        self.assertEqual(self.state.mutating_requests(), [])

        # Verify main() prints safe JSON and returns exit code.
        orig_run = self.mod.run_registration
        try:
            self.mod.run_registration = lambda parsed_args: orig_run(
                parsed_args, runner=fake_kubectl_runner
            )
            buf = io.StringIO()
            with redirect_stdout(buf):
                rc_main = self.mod.main(["--kubeconfig", "/tmp/kc", "--check"])
            self.assertEqual(rc_main, 1)
            printed = json.loads(buf.getvalue())
            self.assertEqual(printed["namespace"], "hub")
            self.assertFalse(printed["ok"])
        finally:
            self.mod.run_registration = orig_run

    def test_hub_agents_apply_check_drift_and_prune(self) -> None:
        personas_arg = json.dumps(
            [
                {"id": "main", "name": "Hub Main", "description": "Hub coordinator"},
                {"id": "ops-lead", "name": "Ops Lead"},
            ]
        )
        args_apply = self.mod.parse_args(
            [
                "--kubeconfig",
                "/tmp/kc",
                "--hub-agents-personas",
                personas_arg,
                "--apply",
            ]
        )
        summary = self.mod.reconcile_openwebui(
            self.api_client(), self.mod.build_payload(args_apply)
        )
        self.assertTrue(summary["ok"], summary)
        self.assertEqual(summary["drift"], [])
        self.assertIn("hub_agents", summary)
        self.assertTrue(summary["hub_agents"]["content_matches"])
        self.assertTrue(summary["hub_agents"]["valves_match"])
        self.assertIn("hub_agents.main", self.state.models)
        self.assertIn("hub_agents.ops-lead", self.state.models)
        self.assertIn("hub_admin_assistant", self.state.models)

        for mid in ("hub_agents.main", "hub_agents.ops-lead"):
            m = self.state.models[mid]
            self.assertIs(m["meta"]["capabilities"]["file_context"], False)
            self.assertEqual(m["meta"]["tags"], [{"name": "hub-agent"}])
            self.assertEqual(
                [
                    (g["principal_type"], g["principal_id"], g["permission"])
                    for g in m["access_grants"]
                ],
                [("group", "grp-hub-admins", "read")],
            )

        # Clean --check makes zero mutations.
        args_check = self.mod.parse_args(
            [
                "--kubeconfig",
                "/tmp/kc",
                "--hub-agents-personas",
                personas_arg,
                "--check",
            ]
        )
        self.state.requests.clear()
        checked = self.mod.reconcile_openwebui(
            self.api_client(), self.mod.build_payload(args_check)
        )
        self.assertTrue(checked["ok"], checked)
        self.assertEqual(self.state.mutating_requests(), [])

        # Tamper with hub_agents source, model ACL, file_context, and inject an unexpected active model.
        self.state.functions["hub_agents"]["content"] = "# tampered"
        self.state.models["hub_agents.main"]["meta"]["capabilities"]["file_context"] = (
            True
        )
        self.state.models["hub_agents.main"]["access_grants"].append(
            {"principal_type": "user", "principal_id": "*", "permission": "read"}
        )
        self.state.models["hub_agents.pulse"] = {
            "id": "hub_agents.pulse",
            "name": "Pulse",
            "meta": {"capabilities": {"file_context": False}},
            "access_grants": [],
            "is_active": True,
        }
        self.state.requests.clear()
        drifted = self.mod.reconcile_openwebui(
            self.api_client(), self.mod.build_payload(args_check)
        )
        self.assertFalse(drifted["ok"])
        self.assertEqual(self.state.mutating_requests(), [])
        for expected_code in (
            "hub_agents_content_drift",
            "hub_agents_file_context_enabled:main",
            "hub_agents_access_grants_drift:main",
            "hub_agents_unexpected_models",
        ):
            self.assertIn(expected_code, drifted["drift"])

        # Re-applying repairs all drift and deactivates the stale unexpected hub_agents.pulse model.
        repaired = self.mod.reconcile_openwebui(
            self.api_client(), self.mod.build_payload(args_apply)
        )
        self.assertTrue(repaired["ok"], repaired)
        self.assertIs(self.state.models["hub_agents.pulse"]["is_active"], False)

        # When Hub Agents is NOT enabled, --check flags the active hub_agents function as unexpected.
        args_haa_only_check = self.mod.parse_args(
            ["--kubeconfig", "/tmp/kc", "--check"]
        )
        shadow = self.mod.reconcile_openwebui(
            self.api_client(), self.mod.build_payload(args_haa_only_check)
        )
        self.assertFalse(shadow["ok"])
        self.assertIn("unexpected_hub_agents_function", shadow["drift"])

        # --apply --prune-hub-agents deactivates hub_agents and its models cleanly.
        args_prune = self.mod.parse_args(
            ["--kubeconfig", "/tmp/kc", "--prune-hub-agents", "--apply"]
        )
        pruned = self.mod.reconcile_openwebui(
            self.api_client(), self.mod.build_payload(args_prune)
        )
        self.assertTrue(pruned["ok"], pruned)
        self.assertIs(self.state.functions["hub_agents"]["is_active"], False)
        self.assertIs(self.state.models["hub_agents.main"]["is_active"], False)

    def test_hub_agents_values_file_loader(self) -> None:
        import tempfile

        with tempfile.NamedTemporaryFile(
            mode="w", suffix=".json", encoding="utf-8", delete=True
        ) as fh:
            json.dump(
                {
                    "assistantQueue": {
                        "doors": {
                            "openwebui": {
                                "enabled": True,
                                "hubAgents": {
                                    "enabled": True,
                                    "personas": [{"id": "main", "name": "Hub Main"}],
                                    "limits": {"maxTurnSeconds": 450},
                                },
                            }
                        }
                    }
                },
                fh,
            )
            fh.flush()
            args = self.mod.parse_args(
                ["--kubeconfig", "/tmp/kc", "--hub-agents-values", fh.name, "--check"]
            )
            payload = self.mod.build_payload(args)
            self.assertTrue(payload["hub_agents"]["enabled"])
            self.assertEqual(payload["hub_agents"]["valves"]["max_turn_seconds"], 450)
            self.assertEqual(
                payload["hub_agents"]["personas"],
                [{"id": "main", "name": "Hub Main"}],
            )

    def test_queue_wait_budget_cli_flags_bound_and_validate(self) -> None:
        args_default = self.mod.parse_args(["--kubeconfig", "/tmp/kc", "--check"])
        default_payload = self.mod.build_payload(args_default)
        self.assertEqual(default_payload["valves"]["max_queue_seconds"], 900)
        self.assertEqual(default_payload["valves"]["max_turn_seconds"], 900)
        self.assertEqual(default_payload["valves"]["wait_buffer_seconds"], 60)

        args_1800 = self.mod.parse_args(
            [
                "--kubeconfig",
                "/tmp/kc",
                "--max-queue-seconds",
                "1800",
                "--max-turn-seconds",
                "3600",
                "--check",
            ]
        )
        payload_1800 = self.mod.build_payload(args_1800)
        self.assertEqual(payload_1800["valves"]["max_queue_seconds"], 1800)
        self.assertEqual(payload_1800["valves"]["max_turn_seconds"], 3600)

        for bad_flags in (
            ["--max-queue-seconds", "1801"],
            ["--max-queue-seconds", "0"],
            ["--max-turn-seconds", "3601"],
            ["--wait-buffer-seconds", "-1"],
        ):
            args_bad = self.mod.parse_args(
                ["--kubeconfig", "/tmp/kc", *bad_flags, "--check"]
            )
            with self.subTest(bad_flags=bad_flags), self.assertRaises(ValueError):
                self.mod.build_payload(args_bad)


if __name__ == "__main__":
    unittest.main()
