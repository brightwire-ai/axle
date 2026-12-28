from __future__ import annotations

import asyncio
import importlib.util
import json
import pathlib
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

PIPE_PATH = pathlib.Path(__file__).resolve().parents[1] / "hub_agents.py"


def load_pipe_module() -> Any:
    spec = importlib.util.spec_from_file_location("hub_agents", PIPE_PATH)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class FakeControlApiState:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.requests: list[dict[str, Any]] = []
        self.status = 200
        self.error_body: dict[str, Any] = {}
        self.sse_chunks: list[str] = [
            'event: status\ndata: {"phase":"accepted","persona":"main","runId":"r-1"}\n\n',
            'event: status\ndata: {"phase":"tool_start","tool":"fleet_status"}\n\n',
            'event: status\ndata: {"phase":"tool_end","tool":"fleet_status"}\n\n',
            ": keepalive\n\n",
            'event: delta\ndata: {"text":"All spokes "}\n\n',
            'event: delta\ndata: {"text":"healthy."}\n\n',
            'event: done\ndata: {"text":"All spokes healthy.","runId":"r-1","aborted":false}\n\n',
        ]
        self.hold_open = False
        self.disconnected = threading.Event()


def make_handler(state: FakeControlApiState) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, _format: str, *_args: Any) -> None:
            return

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(length).decode("utf-8") if length else "{}"
            body = json.loads(raw)
            with state.lock:
                state.requests.append(
                    {
                        "path": self.path,
                        "headers": {k.lower(): v for k, v in self.headers.items()},
                        "body": body,
                    }
                )
                status = state.status
                err_body = dict(state.error_body)
                chunks = list(state.sse_chunks)
                hold_open = state.hold_open

            if status != 200:
                data = json.dumps(err_body).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return

            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            try:
                for chunk in chunks:
                    self.wfile.write(chunk.encode("utf-8"))
                    self.wfile.flush()
                if hold_open:
                    # Wait until client disconnects.
                    self.rfile.read(1)
            except OSError:
                state.disconnected.set()

    return Handler


class HubAgentsPipeTests(unittest.TestCase):
    def setUp(self) -> None:
        self.mod = load_pipe_module()
        self.state = FakeControlApiState()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(self.state))
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.base_url = f"http://127.0.0.1:{self.server.server_port}"

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()

    def make_pipe(self, personas: list[dict[str, str]] | None = None) -> Any:
        pipe = self.mod.Pipe()
        pipe.valves.control_api_url = self.base_url
        pipe.valves.personas_json = json.dumps(
            personas if personas is not None else [{"id": "main", "name": "Hub Main"}]
        )
        return pipe

    def collect(self, agen: Any) -> tuple[str, list[dict[str, Any]]]:
        async def _run() -> str:
            parts: list[str] = []
            async for chunk in agen:
                parts.append(chunk)
            return "".join(parts)

        return asyncio.run(_run()), []

    def test_pipes_parses_allowlist_in_memory_without_network(self) -> None:
        pipe = self.make_pipe(
            [
                {"id": "main", "name": "Hub Main"},
                {"id": "main", "name": "Duplicate Ignored"},
                {"id": "INVALID UPPER", "name": "Bad"},
                {"id": "ops-lead", "name": "Ops Lead"},
            ]
        )
        self.assertEqual(
            pipe.pipes(),
            [
                {"id": "main", "name": "Hub Main"},
                {"id": "ops-lead", "name": "Ops Lead"},
            ],
        )
        self.assertEqual(self.state.requests, [])

    def test_task_calls_short_circuit_locally_without_control_api(self) -> None:
        pipe = self.make_pipe()
        for task, expected_key in [
            ("title_generation", "title"),
            ("tags_generation", "tags"),
            ("follow_up_generation", "follow_ups"),
            ("query_generation", "queries"),
        ]:
            text, _ = self.collect(
                pipe.pipe(
                    {
                        "model": "hub_agents.main",
                        "messages": [{"role": "user", "content": "hi"}],
                    },
                    __oauth_token__={"access_token": "tok"},
                    __chat_id__="c1",
                    __message_id__="r1",
                    __task__=task,
                )
            )
            self.assertIn(expected_key, json.loads(text))
        self.assertEqual(self.state.requests, [])

    def test_missing_token_returns_sign_in_prompt_and_never_uses_refresh_token(
        self,
    ) -> None:
        pipe = self.make_pipe()
        text, _ = self.collect(
            pipe.pipe(
                {
                    "model": "hub_agents.main",
                    "messages": [{"role": "user", "content": "hi"}],
                },
                __oauth_token__={
                    "refresh_token": "secret-refresh",
                    "id_token": "secret-id",
                },
                __chat_id__="c1",
                __message_id__="r1",
            )
        )
        self.assertIn("sign in again", text.lower())
        self.assertNotIn("secret-refresh", text)
        self.assertEqual(self.state.requests, [])

    def test_streams_sse_deltas_emits_tool_statuses_and_omits_client_tools(
        self,
    ) -> None:
        pipe = self.make_pipe()
        events: list[dict[str, Any]] = []

        async def emitter(ev: dict[str, Any]) -> None:
            events.append(ev)

        async def _run() -> str:
            parts: list[str] = []
            async for chunk in pipe.pipe(
                {
                    "model": "hub_agents.main",
                    "messages": [
                        {"role": "user", "id": "u1", "content": "old message"},
                        {"role": "assistant", "content": "old reply"},
                        {"role": "user", "id": "u2", "content": "check spokes"},
                    ],
                    "tools": [{"type": "function", "function": {"name": "ask_user"}}],
                },
                __oauth_token__={
                    "access_token": "hub-chat-access-tok",
                    "refresh_token": "never-sent-refresh",
                },
                __event_emitter__=emitter,
                __chat_id__="chat-123",
                __message_id__="reply-456",
            ):
                parts.append(chunk)
            return "".join(parts)

        text = asyncio.run(_run())
        self.assertEqual(text, "All spokes healthy.")
        self.assertEqual(len(self.state.requests), 1)
        req = self.state.requests[0]
        self.assertEqual(req["path"], "/api/hub/chat-agents/turns")
        self.assertEqual(req["headers"]["authorization"], "Bearer hub-chat-access-tok")
        self.assertEqual(req["headers"]["x-assistant-door"], "openwebui")
        self.assertEqual(
            req["body"],
            {
                "persona": "main",
                "conversationId": "chat-123",
                "messageId": "u2",
                "replyId": "reply-456",
                "text": "check spokes",
            },
        )
        self.assertNotIn("never-sent-refresh", json.dumps(req))
        descriptions = [
            ev["data"]["description"] for ev in events if ev.get("type") == "status"
        ]
        self.assertTrue(any("fleet_status" in d for d in descriptions), descriptions)
        self.assertTrue(events[-1]["data"]["done"])

    def test_falls_back_to_done_text_when_no_deltas_emitted(self) -> None:
        self.state.sse_chunks = [
            'event: status\ndata: {"phase":"accepted","persona":"main"}\n\n',
            'event: done\ndata: {"text":"Final answer only.","aborted":false}\n\n',
        ]
        pipe = self.make_pipe()
        text, _ = self.collect(
            pipe.pipe(
                {
                    "model": "hub_agents.main",
                    "messages": [{"role": "user", "content": "hi"}],
                },
                __oauth_token__={"access_token": "tok"},
                __chat_id__="c1",
                __message_id__="r1",
            )
        )
        self.assertEqual(text, "Final answer only.")

    def test_maps_http_errors_and_unallowlisted_persona_cleanly(self) -> None:
        pipe = self.make_pipe()
        # Un-allowlisted persona blocked locally before any HTTP call.
        text, _ = self.collect(
            pipe.pipe(
                {
                    "model": "hub_agents.pulse",
                    "messages": [{"role": "user", "content": "hi"}],
                },
                __oauth_token__={"access_token": "tok"},
                __chat_id__="c1",
                __message_id__="r1",
            )
        )
        self.assertIn("not enabled", text.lower())
        self.assertEqual(self.state.requests, [])

        # 409 session_busy
        self.state.status = 409
        self.state.error_body = {"error": "busy", "reason": "session_busy"}
        text_409, _ = self.collect(
            pipe.pipe(
                {
                    "model": "hub_agents.main",
                    "messages": [{"role": "user", "content": "hi"}],
                },
                __oauth_token__={"access_token": "tok"},
                __chat_id__="c1",
                __message_id__="r1",
            )
        )
        self.assertIn("still working", text_409.lower())

        # 401 expired token -> sign-in prompt
        self.state.status = 401
        self.state.error_body = {"error": "expired"}
        text_401, _ = self.collect(
            pipe.pipe(
                {
                    "model": "hub_agents.main",
                    "messages": [{"role": "user", "content": "hi"}],
                },
                __oauth_token__={"access_token": "tok"},
                __chat_id__="c1",
                __message_id__="r1",
            )
        )
        self.assertIn("sign in again", text_401.lower())


if __name__ == "__main__":
    unittest.main()
