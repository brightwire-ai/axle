from __future__ import annotations

import asyncio
import hashlib
import importlib.util
import json
import pathlib
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

PIPE_PATH = pathlib.Path(__file__).resolve().parents[1] / "hub_admin_assistant.py"


def load_pipe_module() -> Any:
    spec = importlib.util.spec_from_file_location("hub_admin_assistant", PIPE_PATH)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


ALLOWED_ENVELOPE_FIELDS = frozenset(
    {
        "conversationId",
        "messageId",
        "replyId",
        "text",
        "conversation",
        "doorUserId",
        "display",
        "attachments",
    }
)


class FakeControlApiState:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.requests: list[dict[str, Any]] = []
        self.create_status = 200
        self.create_error_body: dict[str, Any] = {}
        self.create_state = "queued"
        self.create_limits: dict[str, Any] | None = None
        self.create_truncation: dict[str, Any] | None = None
        self.undelivered: list[dict[str, Any]] = []
        self.followups: list[dict[str, Any]] = []
        self.poll_sequence: list[dict[str, Any]] = []
        self.poll_status_override: int | None = None
        self.turns_by_key: dict[tuple[str, str], dict[str, Any]] = {}
        self.turns_by_id: dict[str, dict[str, Any]] = {}
        self.counter = 0

    def create_turn(
        self, headers: dict[str, str], body: dict[str, Any]
    ) -> tuple[int, dict[str, Any]]:
        with self.lock:
            self.requests.append(
                {
                    "method": "POST",
                    "path": "/api/hub/assistant/turns",
                    "headers": {k.lower(): v for k, v in headers.items()},
                    "body": body,
                }
            )
            if self.create_status != 200:
                return self.create_status, dict(self.create_error_body)

            unknown = set(body.keys()) - ALLOWED_ENVELOPE_FIELDS
            if unknown:
                return 400, {
                    "error": f"unknown assistant turn field: {sorted(unknown)[0]}"
                }

            conv_id = str(body.get("conversationId") or "")
            reply_id = str(body.get("replyId") or "")
            if not conv_id or not reply_id or not str(body.get("messageId") or ""):
                return 400, {"error": "missing required identifiers"}

            key = (conv_id, reply_id)
            if key in self.turns_by_key:
                existing = self.turns_by_key[key]
                return 200, {
                    "turnId": existing["turnId"],
                    "state": existing["state"],
                }

            self.counter += 1
            turn_id = f"00000000-0000-4000-8000-{self.counter:012d}"
            handle = hashlib.sha256(f"handle-{turn_id}".encode()).hexdigest()[:43]
            record = {
                "turnId": turn_id,
                "state": self.create_state,
                "handle": handle,
                "polls": 0,
            }
            self.turns_by_key[key] = record
            self.turns_by_id[turn_id] = record
            undelivered = list(self.undelivered)
            self.undelivered.clear()
            followups = list(self.followups)
            self.followups.clear()
            response: dict[str, Any] = {
                "turnId": turn_id,
                "state": self.create_state,
                "handle": handle,
                "undelivered": undelivered,
            }
            if followups:
                response["followups"] = followups
            if self.create_limits is not None:
                response["limits"] = dict(self.create_limits)
            if self.create_truncation is not None:
                response["truncation"] = dict(self.create_truncation)
            return 200, response

    def read_turn(
        self, turn_id: str, headers: dict[str, str]
    ) -> tuple[int, dict[str, Any]]:
        with self.lock:
            lower = {k.lower(): v for k, v in headers.items()}
            self.requests.append(
                {
                    "method": "GET",
                    "path": f"/api/hub/assistant/turns/{turn_id}",
                    "headers": lower,
                    "body": None,
                }
            )
            record = self.turns_by_id.get(turn_id)
            if not record:
                return 404, {"error": "not found"}
            if lower.get("x-assistant-turn-handle") != record["handle"]:
                return 403, {"error": "assistant turn handle refused"}
            if self.poll_status_override is not None:
                return self.poll_status_override, {"error": "poll override"}
            idx = record["polls"]
            record["polls"] += 1
            seq = (
                self.poll_sequences_by_turn[turn_id]
                if getattr(self, "poll_sequences_by_turn", None)
                and turn_id in self.poll_sequences_by_turn
                else self.poll_sequence
            )
            if seq:
                item = seq[min(idx, len(seq) - 1)]
                out = {"turnId": turn_id, **item}
            else:
                out = {
                    "turnId": turn_id,
                    "state": "pending",
                    "responder": None,
                    "reply": None,
                }
            return 200, out


def make_handler(state: FakeControlApiState) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, _format: str, *_args: Any) -> None:
            return

        def _send(self, status: int, payload: dict[str, Any]) -> None:
            encoded = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(encoded)))
            self.end_headers()
            self.wfile.write(encoded)

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(length).decode("utf-8") if length else "{}"
            body = json.loads(raw)
            if self.path == "/api/hub/assistant/turns":
                status, payload = state.create_turn(dict(self.headers.items()), body)
                self._send(status, payload)
                return
            self._send(404, {"error": "not found"})

        def do_GET(self) -> None:
            prefix = "/api/hub/assistant/turns/"
            if self.path.startswith(prefix):
                turn_id = self.path[len(prefix) :]
                status, payload = state.read_turn(turn_id, dict(self.headers.items()))
                self._send(status, payload)
                return
            self._send(404, {"error": "not found"})

    return Handler


class HubAdminAssistantPipeTests(unittest.TestCase):
    def setUp(self) -> None:
        self.mod = load_pipe_module()
        self.state = FakeControlApiState()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(self.state))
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

    def make_pipe(self, **valve_overrides: Any) -> Any:
        pipe = self.mod.Pipe()
        pipe.valves.control_api_url = self.base_url
        pipe.valves.poll_interval_seconds = 0.01
        pipe.valves.request_timeout_seconds = 5.0
        for key, value in valve_overrides.items():
            setattr(pipe.valves, key, value)
        return pipe

    def run_pipe(self, pipe: Any, **kwargs: Any) -> tuple[str, list[dict[str, Any]]]:
        events: list[dict[str, Any]] = []

        async def emitter(event: dict[str, Any]) -> None:
            events.append(event)

        kwargs.setdefault("__event_emitter__", emitter)
        kwargs.setdefault("__chat_id__", "chat-001")
        kwargs.setdefault("__message_id__", "reply-001")
        kwargs.setdefault(
            "__oauth_token__",
            {
                "access_token": "access-tok-xyz",
                "refresh_token": "refresh-tok-secret-never-send",
                "id_token": "id-tok-secret-never-send",
            },
        )
        kwargs.setdefault(
            "__user__",
            {"id": "usr-42", "name": "Hub Admin", "email": "admin@example.test"},
        )
        kwargs.setdefault(
            "body", {"messages": [{"role": "user", "content": "Check hub health"}]}
        )
        result = asyncio.run(pipe.pipe(**kwargs))
        return result, events

    def test_single_model_and_no_gateway_url(self) -> None:
        pipe = self.mod.Pipe()
        self.assertEqual(pipe.id, "hub_admin_assistant")
        self.assertEqual(pipe.name, "Hub Admin Assistant")
        self.assertEqual(pipe.type, "pipe")
        self.assertFalse(hasattr(pipe, "pipes"))
        self.assertIn("control-api", pipe.valves.control_api_url)
        self.assertNotIn("gateway", pipe.valves.control_api_url.lower())
        self.assertNotIn("llm-proxy", pipe.valves.control_api_url.lower())
        source = PIPE_PATH.read_text(encoding="utf-8")
        self.assertNotIn("openclaw", source.lower())
        self.assertNotIn("litellm", source.lower())

    def test_happy_path_status_line_responder_and_reply(self) -> None:
        self.state.poll_sequence = [
            {"state": "waking", "responder": "poller-a", "reply": None},
            {
                "state": "acked",
                "responder": "poller-a",
                "reply": None,
                "progress": "checking pods",
            },
            {
                "state": "handled",
                "responder": "poller-a",
                "reply": "All hub pods are healthy.",
            },
        ]
        pipe = self.make_pipe()
        reply, events = self.run_pipe(pipe)

        self.assertIn("All hub pods are healthy.", reply)
        self.assertIn("poller-a", reply)

        descriptions = [
            e["data"]["description"] for e in events if e["type"] == "status"
        ]
        self.assertTrue(any("online" in d and "queued" in d for d in descriptions))
        self.assertTrue(any("waking" in d and "poller-a" in d for d in descriptions))
        self.assertTrue(
            any("poller-a" in d and "checking pods" in d for d in descriptions)
        )
        self.assertTrue(events[-1]["data"]["done"])
        self.assertIn("poller-a", events[-1]["data"]["description"])

        # Verify wire headers: Bearer access token + door header on POST, handle only on GET.
        post_reqs = [r for r in self.state.requests if r["method"] == "POST"]
        get_reqs = [r for r in self.state.requests if r["method"] == "GET"]
        self.assertEqual(len(post_reqs), 1)
        self.assertEqual(len(get_reqs), 3)
        self.assertEqual(
            post_reqs[0]["headers"]["authorization"], "Bearer access-tok-xyz"
        )
        self.assertEqual(post_reqs[0]["headers"]["x-assistant-door"], "openwebui")
        for req in get_reqs:
            self.assertNotIn("authorization", req["headers"])
            self.assertTrue(req["headers"].get("x-assistant-turn-handle"))

    def test_refresh_token_and_id_token_never_sent_anywhere(self) -> None:
        self.state.poll_sequence = [
            {"state": "handled", "responder": "poller-a", "reply": "Done."},
        ]
        pipe = self.make_pipe()
        reply, events = self.run_pipe(pipe)

        serialized = json.dumps(
            {"requests": self.state.requests, "reply": reply, "events": events}
        )
        self.assertNotIn("refresh-tok-secret-never-send", serialized)
        self.assertNotIn("id-tok-secret-never-send", serialized)
        self.assertNotIn("refresh_token", serialized)
        self.assertEqual(
            self.state.requests[0]["headers"]["authorization"], "Bearer access-tok-xyz"
        )

    def test_offline_shows_one_line_and_no_wait(self) -> None:
        self.state.create_status = 503
        self.state.create_error_body = {
            "error": "The assistant is offline.",
            "reason": "offline",
        }
        pipe = self.make_pipe()
        reply, events = self.run_pipe(pipe)

        self.assertNotIn("\n", reply)
        self.assertIn("offline", reply.lower())
        self.assertEqual(len(self.state.requests), 1)
        self.assertEqual(self.state.requests[0]["method"], "POST")
        self.assertTrue(
            any("offline" in e["data"]["description"].lower() for e in events)
        )
        self.assertTrue(events[-1]["data"]["done"])

    def test_busy_shows_turn_is_queued_then_returns_reply(self) -> None:
        self.state.create_state = "busy"
        self.state.poll_sequence = [
            {"state": "pending", "responder": None, "reply": None},
            {"state": "acked", "responder": "poller-b", "reply": None},
            {
                "state": "handled",
                "responder": "poller-b",
                "reply": "Finished after queue wait.",
            },
        ]
        pipe = self.make_pipe()
        reply, events = self.run_pipe(pipe)

        self.assertIn("Finished after queue wait.", reply)
        descriptions = [e["data"]["description"].lower() for e in events]
        self.assertTrue(any("busy" in d and "queued" in d for d in descriptions))
        self.assertTrue(any("poller-b" in d for d in descriptions))

    def test_door_disabled_404_and_rate_limits_429(self) -> None:
        pipe = self.make_pipe()

        self.state.create_status = 404
        self.state.create_error_body = {"error": "not found"}
        reply, _ = self.run_pipe(pipe)
        self.assertNotIn("\n", reply)
        self.assertIn("disabled", reply.lower())

        self.state.create_status = 429
        self.state.create_error_body = {"error": "limit", "reason": "rate"}
        reply, _ = self.run_pipe(pipe)
        self.assertNotIn("\n", reply)
        self.assertIn("rate limit", reply.lower())

        self.state.create_status = 429
        self.state.create_error_body = {"error": "limit", "reason": "daily_cap"}
        reply, _ = self.run_pipe(pipe)
        self.assertNotIn("\n", reply)
        self.assertIn("daily", reply.lower())

        self.assertTrue(all(r["method"] == "POST" for r in self.state.requests))

    def test_task_calls_return_immediately_without_contacting_control_api(self) -> None:
        pipe = self.make_pipe()
        for task, expected_key in [
            ("title_generation", "title"),
            ("tags_generation", "tags"),
            ("follow_up_generation", "follow_ups"),
            ("query_generation", "queries"),
            ("autocomplete_generation", None),
        ]:
            reply, events = self.run_pipe(pipe, __task__=task)
            self.assertEqual(events, [])
            if expected_key is not None:
                parsed = json.loads(reply)
                self.assertIn(expected_key, parsed)
            else:
                self.assertEqual(reply, "")

        # Also cover task passed via __metadata__.
        reply, _ = self.run_pipe(
            pipe, __task__=None, __metadata__={"task": "title_generation"}
        )
        self.assertIn("title", json.loads(reply))

        self.assertEqual(self.state.requests, [])

    def test_missing_oauth_token_prompts_sign_in_with_link_and_sends_nothing(
        self,
    ) -> None:
        pipe = self.make_pipe(sign_in_url="/oauth/oidc/login")
        for oauth_value in [
            None,
            {},
            {"refresh_token": "only-refresh-token"},
            {"access_token": "   "},
        ]:
            reply, _ = self.run_pipe(pipe, __oauth_token__=oauth_value)
            self.assertNotIn("\n", reply)
            self.assertIn("sign in", reply.lower())
            self.assertIn("/oauth/oidc/login", reply)
        self.assertEqual(self.state.requests, [])

    def test_idempotency_key_chat_id_plus_reply_id_and_regenerate(self) -> None:
        self.state.poll_sequence = [
            {"state": "handled", "responder": "poller-a", "reply": "First answer"},
        ]
        pipe = self.make_pipe()

        first, _ = self.run_pipe(
            pipe,
            __chat_id__="chat-idem",
            __message_id__="reply-1",
            __metadata__={"user_message_id": "user-msg-1"},
        )
        self.assertIn("First answer", first)
        self.assertEqual(len(self.state.turns_by_key), 1)

        # Duplicate call with same (chat_id, message_id) creates nothing new.
        repeat, _ = self.run_pipe(
            pipe,
            __chat_id__="chat-idem",
            __message_id__="reply-1",
            __metadata__={"user_message_id": "user-msg-1"},
        )
        self.assertEqual(len(self.state.turns_by_key), 1)
        self.assertIn("already submitted", repeat.lower())

        # Regenerate: same chat_id and user_message_id, new __message_id__ -> creates a new turn.
        regen, _ = self.run_pipe(
            pipe,
            __chat_id__="chat-idem",
            __message_id__="reply-2",
            __metadata__={"user_message_id": "user-msg-1"},
        )
        self.assertIn("First answer", regen)
        self.assertEqual(len(self.state.turns_by_key), 2)

        post_bodies = [r["body"] for r in self.state.requests if r["method"] == "POST"]
        self.assertEqual(post_bodies[0]["conversationId"], "chat-idem")
        self.assertEqual(post_bodies[0]["replyId"], "reply-1")
        self.assertEqual(post_bodies[0]["messageId"], "user-msg-1")
        self.assertEqual(post_bodies[2]["replyId"], "reply-2")

    def test_timeout_stops_waiting_and_shows_unanswered_notice(self) -> None:
        self.state.poll_sequence = [
            {"state": "pending", "responder": None, "reply": None},
        ]
        pipe = self.make_pipe(
            max_queue_seconds=0,
            max_turn_seconds=0,
            wait_buffer_seconds=0.05,
            poll_interval_seconds=0.02,
        )
        reply, events = self.run_pipe(pipe)

        self.assertIn("went unanswered", reply.lower())
        self.assertIn("00000000-0000-4000-8000-000000000001", reply)
        self.assertTrue(events[-1]["data"]["done"])
        self.assertIn("unanswered", events[-1]["data"]["description"].lower())

    def test_server_closed_unanswered_notice_returned_verbatim(self) -> None:
        notice = "This turn went unanswered before a responder could take it (turn 00000000-0000-4000-8000-000000000001)."
        self.state.poll_sequence = [
            {
                "state": "handled",
                "responder": None,
                "reply": notice,
                "closedReason": "max_queue_timeout",
            }
        ]
        pipe = self.make_pipe()
        reply, events = self.run_pipe(pipe)

        self.assertEqual(reply, notice)
        self.assertTrue(events[-1]["data"]["done"])

    def test_closed_replied_turn_never_shows_unanswered_prefix(self) -> None:
        # Transition through waking -> acked -> handled with closedReason="replied"
        # (matching real Control API finishAssistantReply output).
        self.state.poll_sequence = [
            {"state": "waking", "responder": "poller-a", "reply": None},
            {
                "state": "acked",
                "responder": "poller-a",
                "reply": None,
                "progress": "inspecting cluster",
            },
            {
                "state": "handled",
                "responder": "poller-a",
                "reply": "The hub is healthy.",
                "closedReason": "replied",
            },
        ]
        pipe = self.make_pipe()
        reply, events = self.run_pipe(pipe, __message_id__="reply-replied-1")

        final_desc = events[-1]["data"]["description"].lower()
        self.assertTrue(events[-1]["data"]["done"])
        self.assertNotIn("unanswered", final_desc)
        self.assertIn("replied", final_desc)
        self.assertIn("poller-a", final_desc)
        self.assertIn("The hub is healthy.", reply)
        self.assertIn("_Answered by `poller-a`_", reply)

        # Also when responder is absent on a closed(replied) turn.
        self.state.poll_sequence = [
            {
                "state": "handled",
                "responder": None,
                "reply": "Delivered without responder tag.",
                "closedReason": "replied",
            }
        ]
        reply2, events2 = self.run_pipe(pipe, __message_id__="reply-replied-2")
        final_desc2 = events2[-1]["data"]["description"].lower()
        self.assertTrue(events2[-1]["data"]["done"])
        self.assertNotIn("unanswered", final_desc2)
        self.assertIn("replied", final_desc2)
        self.assertEqual(reply2, "Delivered without responder tag.")

    def test_expired_without_reply_turn_status_is_unanswered(self) -> None:
        pipe = self.make_pipe()
        for idx, (reason, responder) in enumerate(
            (
                ("max_queue_timeout", None),
                ("max_turn_timeout", "poller-a"),
                ("unanswered", "poller-a"),
                ("lease_expired", None),
            ),
            start=1,
        ):
            notice = f"This turn went unanswered ({reason})."
            self.state.poll_sequence = [
                {
                    "state": "handled",
                    "responder": responder,
                    "reply": notice,
                    "closedReason": reason,
                }
            ]
            reply, events = self.run_pipe(pipe, __message_id__=f"reply-exp-{idx}")
            final_desc = events[-1]["data"]["description"].lower()
            self.assertTrue(events[-1]["data"]["done"])
            self.assertTrue(final_desc.startswith("unanswered"), final_desc)
            self.assertNotIn("replied", final_desc)
            self.assertIn(reason, final_desc)
            self.assertEqual(reply, notice)
            self.assertNotIn("_Answered by", reply)

        # Expired terminal state with no reply body stops polling immediately.
        short_pipe = self.make_pipe(
            max_queue_seconds=0,
            max_turn_seconds=0,
            wait_buffer_seconds=0.05,
            poll_interval_seconds=0.01,
        )
        self.state.poll_sequence = [
            {
                "state": "expired",
                "responder": None,
                "reply": None,
                "closedReason": "lease_expired",
            }
        ]
        gets_before = sum(1 for r in self.state.requests if r["method"] == "GET")
        reply_no_body, events_no_body = self.run_pipe(
            short_pipe, __message_id__="reply-exp-nobody"
        )
        gets_after = sum(1 for r in self.state.requests if r["method"] == "GET")
        final_desc_nb = events_no_body[-1]["data"]["description"].lower()
        self.assertEqual(gets_after - gets_before, 1)
        self.assertTrue(events_no_body[-1]["data"]["done"])
        self.assertTrue(final_desc_nb.startswith("unanswered"), final_desc_nb)
        self.assertIn("lease_expired", final_desc_nb)
        self.assertIn("went unanswered", reply_no_body.lower())

        # Poll 404 (turn no longer available) emits unanswered status.
        self.state.poll_status_override = 404
        reply_404, events_404 = self.run_pipe(
            short_pipe, __message_id__="reply-exp-404"
        )
        self.state.poll_status_override = None
        final_desc_404 = events_404[-1]["data"]["description"].lower()
        self.assertTrue(events_404[-1]["data"]["done"])
        self.assertTrue(final_desc_404.startswith("unanswered"), final_desc_404)
        self.assertIn("went unanswered", reply_404.lower())

    def test_refused_turn_status_is_refused(self) -> None:
        pipe = self.make_pipe(
            max_queue_seconds=0,
            max_turn_seconds=0,
            wait_buffer_seconds=0.05,
            poll_interval_seconds=0.01,
        )
        self.state.poll_sequence = [
            {
                "state": "refused",
                "responder": None,
                "reply": "This request was refused by policy.",
                "closedReason": "refused",
            }
        ]
        reply, events = self.run_pipe(pipe, __message_id__="reply-refused-1")
        final_desc = events[-1]["data"]["description"].lower()
        self.assertTrue(events[-1]["data"]["done"])
        self.assertTrue(final_desc.startswith("refused"), final_desc)
        self.assertNotIn("unanswered", final_desc)
        self.assertNotIn("replied", final_desc)
        self.assertEqual(reply, "This request was refused by policy.")

        # Refused state with no reply body stops polling immediately.
        self.state.poll_sequence = [
            {
                "state": "refused",
                "responder": None,
                "reply": None,
                "closedReason": "refused",
            }
        ]
        gets_before = sum(1 for r in self.state.requests if r["method"] == "GET")
        reply2, events2 = self.run_pipe(pipe, __message_id__="reply-refused-2")
        gets_after = sum(1 for r in self.state.requests if r["method"] == "GET")
        final_desc2 = events2[-1]["data"]["description"].lower()
        self.assertEqual(gets_after - gets_before, 1)
        self.assertTrue(events2[-1]["data"]["done"])
        self.assertTrue(final_desc2.startswith("refused"), final_desc2)
        self.assertNotIn("unanswered", final_desc2)
        self.assertIn("refused", reply2.lower())

        # Poll 403 (handle refused) emits a refused status rather than unanswered.
        self.state.poll_status_override = 403
        reply_poll_403, events_poll_403 = self.run_pipe(
            pipe, __message_id__="reply-refused-poll-403"
        )
        self.state.poll_status_override = None
        final_desc_403 = events_poll_403[-1]["data"]["description"].lower()
        self.assertTrue(events_poll_403[-1]["data"]["done"])
        self.assertTrue(final_desc_403.startswith("refused"), final_desc_403)
        self.assertNotIn("unanswered", final_desc_403)
        self.assertIn("refused", reply_poll_403.lower())

        # Create 403 refusal emits a refused status.
        self.state.create_status = 403
        self.state.create_error_body = {"error": "forbidden"}
        reply3, events3 = self.run_pipe(pipe, __message_id__="reply-refused-3")
        final_desc3 = events3[-1]["data"]["description"].lower()
        self.assertTrue(events3[-1]["data"]["done"])
        self.assertTrue(final_desc3.startswith("refused"), final_desc3)
        self.assertNotIn("unanswered", final_desc3)
        self.assertIn("refused", reply3.lower())

    def test_cancelled_and_failed_terminal_turn_statuses(self) -> None:
        pipe = self.make_pipe(
            max_queue_seconds=0,
            max_turn_seconds=0,
            wait_buffer_seconds=0.05,
            poll_interval_seconds=0.01,
        )
        for idx, (state_name, reason, body) in enumerate(
            (
                ("cancelled", "cancelled", "Turn cancelled by operator."),
                ("cancelled", "cancelled", None),
                ("failed", "failed", "Responder failed to execute turn."),
                ("failed", "failed", None),
            ),
            start=1,
        ):
            self.state.poll_sequence = [
                {
                    "state": state_name,
                    "responder": None,
                    "reply": body,
                    "closedReason": reason,
                }
            ]
            gets_before = sum(1 for r in self.state.requests if r["method"] == "GET")
            reply, events = self.run_pipe(pipe, __message_id__=f"reply-term-{idx}")
            gets_after = sum(1 for r in self.state.requests if r["method"] == "GET")
            final_desc = events[-1]["data"]["description"].lower()
            self.assertEqual(gets_after - gets_before, 1)
            self.assertTrue(events[-1]["data"]["done"])
            self.assertTrue(final_desc.startswith(state_name), final_desc)
            self.assertNotIn("unanswered", final_desc)
            self.assertNotIn("replied", final_desc)
            if body is not None:
                self.assertEqual(reply, body)
            else:
                self.assertIn(state_name, reply.lower())

    def test_undelivered_replies_printed_before_new_reply(self) -> None:
        self.state.undelivered = [
            {
                "turnId": "11111111-1111-4111-8111-111111111111",
                "conversationId": "old-chat",
                "askedAt": "2026-12-08T10:15:00Z",
                "responder": "poller-prev",
                "reply": "Earlier answer that survived a pod restart.",
            }
        ]
        self.state.poll_sequence = [
            {
                "state": "handled",
                "responder": "poller-now",
                "reply": "Brand new answer.",
            },
        ]
        pipe = self.make_pipe()
        reply, _ = self.run_pipe(pipe)

        earlier_pos = reply.find("Earlier answer that survived a pod restart.")
        new_pos = reply.find("Brand new answer.")
        self.assertGreaterEqual(earlier_pos, 0)
        self.assertGreater(new_pos, earlier_pos)
        self.assertIn("2026-12-08T10:15:00Z", reply)
        self.assertIn("poller-prev", reply)

    def test_bounded_conversation_history_and_message_truncation(self) -> None:
        self.state.poll_sequence = [
            {"state": "handled", "responder": "poller-a", "reply": "Noted."},
        ]
        messages: list[dict[str, Any]] = [
            {"role": "system", "content": "System prompt must never be forwarded"},
        ]
        for idx in range(25):
            role = "user" if idx % 2 == 0 else "assistant"
            messages.append({"role": role, "content": f"msg-{idx:02d}-" + ("x" * 2000)})
        messages.append(
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": "Current question " + ("y" * 9000)}
                ],
            }
        )

        pipe = self.make_pipe()
        self.run_pipe(pipe, body={"messages": messages})

        post_body = self.state.requests[0]["body"]
        self.assertEqual(len(post_body["text"]), 8000)
        self.assertTrue(post_body["text"].startswith("Current question "))

        conv = post_body["conversation"]
        self.assertLessEqual(len(conv), 20)
        self.assertLessEqual(sum(len(m["text"]) for m in conv), 32000)
        # 2007 chars each -> 15 messages fit in 32000 chars (15 * 2007 = 30105 <= 32000; 16 * 2007 = 32112 > 32000)
        self.assertEqual(len(conv), 15)
        self.assertTrue(conv[0]["text"].startswith("msg-10-"))
        self.assertTrue(conv[-1]["text"].startswith("msg-24-"))
        for entry in conv:
            self.assertEqual(set(entry.keys()), {"role", "text"})
            self.assertIn(entry["role"], ("user", "assistant"))
            self.assertLessEqual(len(entry["text"]), 8000)

        # Also verify pure 20-message count cap with short messages.
        short_messages = [
            {"role": "user" if i % 2 == 0 else "assistant", "content": f"m{i}"}
            for i in range(24)
        ]
        short_messages.append({"role": "user", "content": "final"})
        self.run_pipe(
            pipe, __message_id__="reply-short", body={"messages": short_messages}
        )
        short_post = [r for r in self.state.requests if r["method"] == "POST"][-1][
            "body"
        ]
        self.assertEqual(len(short_post["conversation"]), 20)
        self.assertEqual(short_post["conversation"][0]["text"], "m4")
        self.assertEqual(short_post["conversation"][-1]["text"], "m23")

    def test_coordinated_queue_wait_budget_preserves_defaults_and_bounds_ceilings(
        self,
    ) -> None:
        pipe = self.mod.Pipe()
        self.assertEqual(pipe.valves.max_queue_seconds, 900)
        self.assertEqual(pipe.valves.max_turn_seconds, 900)
        self.assertEqual(pipe.valves.wait_buffer_seconds, 60)

        # Default valves without server limits -> 900 + 900 + 60 = 1860s.
        self.assertEqual(self.mod._compute_wait_budget(pipe.valves, {}), 1860.0)

        # Opt-in 1800s queue wait with 900s turn -> 1800 + 900 + 60 = 2760s.
        pipe_1800 = self.make_pipe(
            max_queue_seconds=1800, max_turn_seconds=900, wait_buffer_seconds=60
        )
        self.assertEqual(self.mod._compute_wait_budget(pipe_1800.valves, {}), 2760.0)

        # Server-advertised 1800s queue budget aligns even if Pipe valve is still default 900s.
        self.assertEqual(
            self.mod._compute_wait_budget(
                pipe.valves,
                {"limits": {"maxQueueSeconds": 1800, "maxTurnSeconds": 900}},
            ),
            2760.0,
        )

        # Excessive or non-finite valve/server values stay bounded safely.
        pipe_over = self.make_pipe(
            max_queue_seconds=99999, max_turn_seconds=99999, wait_buffer_seconds=99999
        )
        self.assertEqual(
            self.mod._compute_wait_budget(
                pipe_over.valves,
                {"limits": {"maxQueueSeconds": 99999, "maxTurnSeconds": 99999}},
            ),
            1800.0 + 3600.0 + 600.0,
        )
        # Opt-in 3600s active turn budget aligns with server-advertised maxTurnSeconds.
        self.assertEqual(
            self.mod._compute_wait_budget(
                pipe.valves,
                {"limits": {"maxQueueSeconds": 900, "maxTurnSeconds": 1800}},
            ),
            900.0 + 1800.0 + 60.0,
        )
        self.assertEqual(
            self.mod._compute_wait_budget(
                pipe.valves,
                {"limits": {"maxQueueSeconds": 900, "maxTurnSeconds": 3600}},
            ),
            900.0 + 3600.0 + 60.0,
        )
        self.assertEqual(
            self.mod._compute_wait_budget(
                pipe.valves,
                {
                    "limits": {
                        "maxQueueSeconds": float("nan"),
                        "maxTurnSeconds": float("inf"),
                    }
                },
            ),
            1860.0,
        )

        # End-to-end busy turn with server-advertised 1800s limits delivers reply cleanly.
        self.state.create_state = "busy"
        self.state.create_limits = {"maxQueueSeconds": 1800, "maxTurnSeconds": 900}
        self.state.poll_sequence = [
            {"state": "pending", "responder": None, "reply": None},
            {
                "state": "acked",
                "responder": "poller-a",
                "reply": None,
                "progress": "running checks",
            },
            {
                "state": "handled",
                "responder": "poller-a",
                "reply": "Done after queue wait.",
            },
        ]
        reply, events = self.run_pipe(pipe_1800)
        self.assertIn("Done after queue wait.", reply)
        self.assertTrue(
            any("busy" in e["data"]["description"].lower() for e in events), events
        )
        self.assertTrue(
            any("running checks" in e["data"]["description"] for e in events), events
        )
        self.assertTrue(events[-1]["data"]["done"])

    def test_multi_poll_progress_updates_emitted_in_order_deduplicated_before_terminal_reply(
        self,
    ) -> None:
        self.state.poll_sequence = [
            {"state": "waking", "responder": "poller-a", "reply": None},
            {
                "state": "acked",
                "responder": "poller-a",
                "reply": None,
                "progress": "Checking cluster pods",
                "progressSeq": 1,
                "progressUpdates": [
                    {
                        "seq": 1,
                        "text": "Checking cluster pods",
                        "at": "2026-12-19T00:00:10Z",
                    }
                ],
            },
            # Repeated poll with no new progress -> must not re-emit or revert to generic working status.
            {
                "state": "acked",
                "responder": "poller-a",
                "reply": None,
                "progress": "Checking cluster pods",
                "progressSeq": 1,
                "progressUpdates": [
                    {
                        "seq": 1,
                        "text": "Checking cluster pods",
                        "at": "2026-12-19T00:00:10Z",
                    }
                ],
            },
            # Two new progress updates arrived between polls -> both must be emitted in seq order!
            {
                "state": "acked",
                "responder": "poller-a",
                "reply": None,
                "progress": "Drafting final report",
                "progressSeq": 3,
                "progressUpdates": [
                    {
                        "seq": 1,
                        "text": "Checking cluster pods",
                        "at": "2026-12-19T00:00:10Z",
                    },
                    {
                        "seq": 2,
                        "text": "Inspecting ArgoCD apps",
                        "at": "2026-12-19T00:00:45Z",
                    },
                    {
                        "seq": 3,
                        "text": "Drafting final report",
                        "at": "2026-12-19T00:01:20Z",
                    },
                ],
            },
            {
                "state": "handled",
                "responder": "poller-a",
                "reply": "Everything is green.",
                "closedReason": "replied",
            },
        ]
        pipe = self.make_pipe()
        reply, events = self.run_pipe(pipe, __message_id__="reply-prog-seq")

        self.assertEqual(reply, "Everything is green.\n\n_Answered by `poller-a`_")
        status_events = [e["data"] for e in events if e["type"] == "status"]
        descs = [e["description"] for e in status_events]
        # All three progress updates emitted in order, each exactly once, with done=False.
        idx1 = descs.index("online — poller-a: Checking cluster pods")
        idx2 = descs.index("online — poller-a: Inspecting ArgoCD apps")
        idx3 = descs.index("online — poller-a: Drafting final report")
        self.assertLess(idx1, idx2)
        self.assertLess(idx2, idx3)
        self.assertEqual(descs.count("online — poller-a: Checking cluster pods"), 1)
        self.assertFalse(status_events[idx1]["done"])
        self.assertFalse(status_events[idx2]["done"])
        self.assertFalse(status_events[idx3]["done"])
        # Final status is terminal replied with done=True.
        self.assertTrue(status_events[-1]["done"])
        self.assertEqual(
            status_events[-1]["description"], "replied — answered by poller-a"
        )

    def test_no_progress_turn_behaves_identically(self) -> None:
        self.state.poll_sequence = [
            {"state": "waking", "responder": "poller-a", "reply": None},
            {"state": "acked", "responder": "poller-a", "reply": None},
            {"state": "acked", "responder": "poller-a", "reply": None},
            {
                "state": "handled",
                "responder": "poller-a",
                "reply": "Done with no progress.",
                "closedReason": "replied",
            },
        ]
        pipe = self.make_pipe()
        reply, events = self.run_pipe(pipe, __message_id__="reply-no-prog")
        self.assertEqual(reply, "Done with no progress.\n\n_Answered by `poller-a`_")
        descs = [e["data"]["description"] for e in events if e["type"] == "status"]
        self.assertEqual(
            descs,
            [
                "online — turn queued, waiting for a responder",
                "online — waking responder poller-a",
                "online — poller-a is working on your turn",
                "replied — answered by poller-a",
            ],
        )

    def test_progress_seq_resets_cleanly_on_responder_failover(self) -> None:
        self.state.poll_sequence = [
            {
                "state": "acked",
                "responder": "poller-a",
                "reply": None,
                "progress": "Starting check",
                "progressSeq": 1,
                "progressUpdates": [
                    {"seq": 1, "text": "Starting check", "at": "2026-12-19T00:00:10Z"}
                ],
            },
            {
                "state": "acked",
                "responder": "poller-b",
                "reply": None,
                "progress": "Retrying after failover",
                "progressSeq": 1,
                "progressUpdates": [
                    {
                        "seq": 1,
                        "text": "Retrying after failover",
                        "at": "2026-12-19T00:01:00Z",
                    }
                ],
            },
            {
                "state": "handled",
                "responder": "poller-b",
                "reply": "Recovered.",
                "closedReason": "replied",
            },
        ]
        pipe = self.make_pipe()
        reply, events = self.run_pipe(pipe, __message_id__="reply-prog-failover")
        self.assertEqual(reply, "Recovered.\n\n_Answered by `poller-b`_")
        descs = [e["data"]["description"] for e in events if e["type"] == "status"]
        self.assertIn("online — poller-a: Starting check", descs)
        self.assertIn("online — poller-b: Retrying after failover", descs)
        self.assertTrue(events[-1]["data"]["done"])

    def test_delegated_followup_inbox_items_rendered_visibly_and_chart_copy_byte_identical(
        self,
    ) -> None:
        chart_copy = (
            PIPE_PATH.resolve().parents[1]
            / "chart"
            / "files"
            / "hub_admin_assistant.py"
        )
        self.assertEqual(
            PIPE_PATH.read_bytes(),
            chart_copy.read_bytes(),
            "functions/hub_admin_assistant.py and chart/files/hub_admin_assistant.py must be byte-identical",
        )
        self.state.followups = [
            {
                "id": "fu-1",
                "transitionKind": "review_changes_requested",
                "repo": "example-org/example-repo",
                "prNumber": 1543,
                "cardId": "card-1001",
                "summary": "Changes requested on example-org/example-repo#1543.",
                "blocker": "Standing CHANGES_REQUESTED by independent-reviewer",
                "nextAction": "Address requested changes before re-requesting review.",
            }
        ]
        self.state.poll_sequence = [
            {
                "state": "handled",
                "responder": "poller-a",
                "reply": "Checked current status.",
                "closedReason": "replied",
            }
        ]
        pipe = self.make_pipe()
        reply, _events = self.run_pipe(pipe, __message_id__="reply-followup-inbox")
        self.assertIn("**Delegated work update**", reply)
        self.assertIn("`review_changes_requested`", reply)
        self.assertIn("`example-org/example-repo#1543`", reply)
        self.assertIn("card `card-1001`", reply)
        self.assertIn("Standing CHANGES_REQUESTED by independent-reviewer", reply)
        self.assertIn("Address requested changes before re-requesting review.", reply)
        self.assertIn("Checked current status.", reply)

    def test_timeout_preserves_last_progress_checkpoint(self) -> None:
        self.state.poll_sequence = [
            {
                "state": "acked",
                "responder": "poller-a",
                "progress": "Step 2/4: disk snapshot created (snap-123); starting import-release",
                "reply": None,
            },
            {
                "state": "handled",
                "responder": None,
                "reply": "This turn went unanswered after reaching the maximum turn time limit (turn 00000000-0000-4000-8000-000000000001).",
                "closedReason": "max_turn_timeout",
            },
        ]
        pipe = self.make_pipe(poll_interval_seconds=0.01)
        reply, events = self.run_pipe(pipe)

        self.assertIn("Step 2/4: disk snapshot created (snap-123)", reply)
        self.assertIn("poller-a", reply)
        self.assertIn("continue", reply.lower())
        self.assertTrue(events[-1]["data"]["done"])

        # Refused / cancelled / failed outcomes must NOT append a resume prompt.
        self.state.turns_by_id.clear()
        self.state.turns_by_key.clear()
        self.state.next_turn = 1
        self.state.poll_sequence = [
            {
                "state": "acked",
                "responder": "poller-a",
                "progress": "Step 1/2: checking policy",
                "reply": None,
            },
            {
                "state": "refused",
                "responder": "poller-a",
                "reply": "Action refused by policy.",
                "closedReason": "refused",
            },
        ]
        refused_reply, refused_events = self.run_pipe(
            pipe, __message_id__="reply-refused"
        )
        self.assertIn("Action refused by policy.", refused_reply)
        self.assertNotIn("Reply **continue**", refused_reply)
        self.assertTrue(refused_events[-1]["data"]["done"])

    def test_timeout_preserves_progress_updates_ring_buffer(self) -> None:
        self.state.poll_sequence = [
            {
                "state": "acked",
                "responder": "poller-a",
                "progressUpdates": [
                    {"seq": 1, "text": "Step 1 complete"},
                    {"seq": 2, "text": "Step 2: running rollout checks"},
                ],
                "reply": None,
            },
            {
                "state": "unanswered",
                "responder": "poller-a",
                "reply": None,
                "closedReason": "max_turn_timeout",
            },
        ]
        pipe = self.make_pipe(poll_interval_seconds=0.01)
        reply, events = self.run_pipe(pipe, __message_id__="reply-ring-timeout")

        self.assertIn("Step 2: running rollout checks", reply)
        self.assertIn("poller-a", reply)
        self.assertIn("continue", reply.lower())
        self.assertTrue(events[-1]["data"]["done"])

    def test_auto_continue_defaults_off(self) -> None:
        pipe = self.make_pipe(poll_interval_seconds=0.01)
        self.assertEqual(pipe.valves.auto_continue_max_turns, 0)
        self.state.poll_sequences_by_turn = {
            "00000000-0000-4000-8000-000000000001": [
                {
                    "state": "handled",
                    "responder": "poller-a",
                    "reply": "Step 1 complete: snapshot created.\n<!-- axle:continue -->",
                },
            ],
            "00000000-0000-4000-8000-000000000002": [
                {
                    "state": "handled",
                    "responder": "poller-a",
                    "reply": "Should never be requested by default.",
                },
            ],
        }
        reply, events = self.run_pipe(pipe)
        post_bodies = [r["body"] for r in self.state.requests if r["method"] == "POST"]
        self.assertEqual(len(post_bodies), 1)
        self.assertIn("Step 1 complete: snapshot created.", reply)
        self.assertNotIn("<!-- axle:continue -->", reply)
        self.assertNotIn("Should never be requested", reply)
        self.assertTrue(events[-1]["data"]["done"])

    def test_auto_continue_opt_in_chains_bounded_turns(self) -> None:
        self.state.poll_sequences_by_turn = {
            "00000000-0000-4000-8000-000000000001": [
                {
                    "state": "handled",
                    "responder": "poller-a",
                    "reply": "Step 1 complete: snapshot created.\n<!-- axle:continue -->",
                },
            ],
            "00000000-0000-4000-8000-000000000002": [
                {
                    "state": "handled",
                    "responder": "poller-a",
                    "reply": "Step 2 complete: import-release PR opened.",
                },
            ],
        }
        pipe = self.make_pipe(poll_interval_seconds=0.01, auto_continue_max_turns=2)
        reply, events = self.run_pipe(pipe)

        self.assertIn("Step 1 complete: snapshot created.", reply)
        self.assertIn("Step 2 complete: import-release PR opened.", reply)
        self.assertNotIn("<!-- axle:continue -->", reply)
        post_bodies = [r["body"] for r in self.state.requests if r["method"] == "POST"]
        self.assertEqual(len(post_bodies), 2)
        self.assertEqual(post_bodies[1]["conversationId"], "chat-001")
        self.assertEqual(post_bodies[1]["replyId"], "reply-001:cont:1")
        self.assertTrue(events[-1]["data"]["done"])

        # Clamp negative/excessive/non-finite valve values safely.
        self.assertEqual(self.mod._clamp_auto_continue_turns(-3), 0)
        self.assertEqual(self.mod._clamp_auto_continue_turns(99), 5)
        self.assertEqual(self.mod._clamp_auto_continue_turns(float("nan")), 0)
        self.assertEqual(self.mod._clamp_auto_continue_turns(True), 0)

    def test_clipped_pasted_message_and_history_surface_notices_and_status(
        self,
    ) -> None:
        self.state.poll_sequence = [
            {
                "state": "handled",
                "responder": "codex",
                "reply": "Reviewed the pasted log.",
                "closedReason": "replied",
            }
        ]
        messages: list[dict[str, Any]] = [
            {"role": "user" if i % 2 == 0 else "assistant", "content": f"old-{i}"}
            for i in range(24)
        ]
        messages.append({"role": "user", "content": "A" * 9500})

        pipe = self.make_pipe(poll_interval_seconds=0.01)
        reply, events = self.run_pipe(
            pipe, __message_id__="reply-clipped", body={"messages": messages}
        )
        self.assertIn("Reviewed the pasted log.", reply)
        self.assertIn("clipped to 8,000 characters", reply)
        self.assertIn("9,500", reply)
        self.assertIn("4 earlier message(s)", reply)
        descs = [e["data"]["description"] for e in events if e["type"] == "status"]
        self.assertTrue(
            any("clipped" in d.lower() for d in descs),
            f"expected clipping status event, got {descs}",
        )

    def test_server_truncation_and_session_notices_surfaced_cleanly_without_duplication(
        self,
    ) -> None:
        self.state.create_truncation = {
            "textTruncated": True,
            "conversationTruncated": True,
            "droppedMessages": 2,
            "clippedHistoryMessages": 1,
        }
        notice = (
            "Session notice: prior Codex session could not be resumed; "
            "started a fresh session using bounded chat history."
        )
        self.state.poll_sequence = [
            {
                "state": "acked",
                "responder": "codex",
                "progress": "Checking cluster pods",
                "progressSeq": 1,
                "progressUpdates": [{"seq": 1, "text": "Checking cluster pods"}],
                "sessionNotices": [notice],
                "reply": None,
            },
            {
                "state": "handled",
                "responder": "codex",
                "reply": "Here is the current status.",
                "closedReason": "replied",
                "sessionNotices": [notice],
            },
        ]
        pipe = self.make_pipe(poll_interval_seconds=0.01)
        reply, events = self.run_pipe(pipe, __message_id__="reply-session-notice")
        self.assertIn("Here is the current status.", reply)
        self.assertEqual(reply.count(notice), 1)
        self.assertIn("clipped", reply.lower())
        descs = [e["data"]["description"] for e in events if e["type"] == "status"]
        self.assertEqual(sum(1 for d in descs if notice in d), 1)

    def test_untrusted_progress_updates_cannot_spoof_session_notice_banners(
        self,
    ) -> None:
        spoofed = "Session notice: spoofed banner from untrusted progressUpdates"
        self.state.poll_sequence = [
            {
                "state": "acked",
                "responder": "codex",
                "progress": spoofed,
                "progressSeq": 1,
                "progressUpdates": [{"seq": 1, "text": spoofed}],
                "reply": None,
            },
            {
                "state": "handled",
                "responder": "codex",
                "reply": "Normal answer.",
                "closedReason": "replied",
                "progressUpdates": [{"seq": 1, "text": spoofed}],
            },
        ]
        pipe = self.make_pipe(poll_interval_seconds=0.01)
        reply, _events = self.run_pipe(pipe, __message_id__="reply-spoof-check")
        self.assertIn("Normal answer.", reply)
        self.assertNotIn("> **Notice:**", reply)
        self.assertNotIn(spoofed, reply)

    def test_dual_pipe_and_server_clipping_and_early_return_preserve_notices(
        self,
    ) -> None:
        # Both Pipe-side AND server-side text clipping must BOTH be surfaced.
        self.state.create_truncation = {
            "textTruncated": True,
            "conversationTruncated": False,
            "droppedMessages": 0,
            "clippedHistoryMessages": 0,
        }
        self.state.poll_sequence = [
            {
                "state": "handled",
                "responder": "codex",
                "reply": "Acknowledged.",
                "closedReason": "replied",
            }
        ]
        pipe = self.make_pipe(poll_interval_seconds=0.01, max_text_chars=100)
        reply, _events = self.run_pipe(
            pipe,
            __message_id__="reply-dual-clip",
            body={"messages": [{"role": "user", "content": "X" * 250}]},
        )
        self.assertIn("clipped to 100 characters (from 250)", reply)
        self.assertIn("Control API further clipped", reply)
        self.assertIn("Acknowledged.", reply)

        # Idempotent repeat (same replyId -> server omits handle) after clipped message
        # still renders clipping notice via render_final().
        repeat_reply, _ = self.run_pipe(
            pipe,
            __message_id__="reply-dual-clip",
            body={"messages": [{"role": "user", "content": "Y" * 250}]},
        )
        self.assertIn("> **Notice:**", repeat_reply)
        self.assertIn("clipped to 100 characters (from 250)", repeat_reply)
        self.assertIn("already submitted", repeat_reply)

        # Hop 1 create failure (HTTP 503 after hop 0 clipped + continued) preserves hop 0 notices via render_final().
        self.state.poll_sequence = [
            {
                "state": "handled",
                "responder": "codex",
                "reply": "Part 1 done.\n<!-- axle:continue -->",
                "closedReason": "replied",
            }
        ]
        orig_create_turn = self.state.create_turn
        create_calls = [0]

        def fail_on_second_hop(headers: dict[str, str], body: dict[str, Any]):
            create_calls[0] += 1
            if create_calls[0] == 2:
                return 503, {"reason": "offline"}
            return orig_create_turn(headers, body)

        self.state.create_turn = fail_on_second_hop  # type: ignore[method-assign]
        try:
            hop_pipe = self.make_pipe(
                poll_interval_seconds=0.01,
                max_text_chars=100,
                auto_continue_max_turns=2,
            )
            hop_reply, _ = self.run_pipe(
                hop_pipe,
                __message_id__="reply-hop-fail-clip",
                body={"messages": [{"role": "user", "content": "Z" * 250}]},
            )
        finally:
            self.state.create_turn = orig_create_turn  # type: ignore[method-assign]
        self.assertIn("> **Notice:**", hop_reply)
        self.assertIn("clipped to 100 characters (from 250)", hop_reply)
        self.assertIn("Part 1 done.", hop_reply)
        self.assertIn("offline", hop_reply.lower())

    def test_terminal_only_session_notice_surfaced_even_if_turn_completes_before_first_poll(
        self,
    ) -> None:
        notice = (
            "Session notice: chat branch/fork detected; started a fresh isolated "
            "Codex session without modifying the earlier thread."
        )
        self.state.poll_sequence = [
            {
                "state": "handled",
                "responder": "codex",
                "reply": "Forked branch answer.",
                "closedReason": "replied",
                "sessionNotices": [notice],
            }
        ]
        pipe = self.make_pipe(poll_interval_seconds=0.01)
        reply, events = self.run_pipe(pipe, __message_id__="reply-fork-notice")
        self.assertIn("Forked branch answer.", reply)
        self.assertIn(notice, reply)
        descs = [e["data"]["description"] for e in events if e["type"] == "status"]
        self.assertTrue(any(notice in d for d in descs))


if __name__ == "__main__":
    unittest.main()
