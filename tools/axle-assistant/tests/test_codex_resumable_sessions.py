"""Acceptance and security tests for opt-in resumable Codex sessions (issue #2083)."""

from __future__ import annotations

import contextlib
import hashlib
import io
import json
import os
import shutil
import stat
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import axle_assistant as aa  # noqa: E402
import restricted_session  # noqa: E402


def _sha256(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def _make_turn_session(
    *,
    door: str = "openwebui",
    operator_sub: str = "sub-alice",
    operator_email: str = "alice@example.com",
    chat_id: str = "chat-1",
    text: str = "hello",
    conversation: list[dict[str, str]] | None = None,
    text_truncated: bool = False,
    conversation_truncated: bool = False,
) -> dict:
    principal = f"human:{operator_email.lower()}"
    conv = conversation or []
    operator_key = _sha256(
        json.dumps(["operator", door, operator_sub, principal], separators=(",", ":"))
    )[:32]
    chat_key = _sha256(json.dumps(["chat", door, chat_id], separators=(",", ":")))[:32]
    session_key = _sha256(
        json.dumps(
            ["session", door, operator_sub, principal, chat_id], separators=(",", ":")
        )
    )[:32]
    input_hash = _sha256(f"user\0{text}")[:24]
    history_hashes = []
    for m in conv:
        prefix = "u" if m["role"] == "user" else "a"
        digest = _sha256(m["role"] + "\0" + m["text"])[:16]
        history_hashes.append(f"{prefix}:{digest}")
    return {
        "operatorKey": operator_key,
        "chatKey": chat_key,
        "sessionKey": session_key,
        "inputHash": input_hash,
        "historyHashes": history_hashes,
        "historyCount": len(conv),
        "textTruncated": text_truncated,
        "conversationTruncated": conversation_truncated,
    }


def _make_turn_row(
    *,
    turn_id: str,
    post_id: str,
    door: str = "openwebui",
    chat_id: str = "chat-1",
    operator_sub: str = "sub-alice",
    operator_email: str = "alice@example.com",
    text: str = "hello",
    conversation: list[dict[str, str]] | None = None,
    include_session: bool = True,
) -> dict:
    row: dict = {
        "id": turn_id,
        "turnId": turn_id,
        "postId": post_id,
        "kind": "turn",
        "door": door,
        "rootId": _sha256(chat_id),
        "channelId": door,
        "channelName": "",
        "rule": "hub-admin-assistant",
        "mention": "@hub-admin-assistant",
        "maxTurnSeconds": 900,
    }
    if include_session:
        row["turnSession"] = _make_turn_session(
            door=door,
            operator_sub=operator_sub,
            operator_email=operator_email,
            chat_id=chat_id,
            text=text,
            conversation=conversation,
        )
    return row


class StatefulFakeCodex:
    """Simulates Codex CLI `exec --json` and `exec ... resume <thread_id>` backed by CODEX_HOME."""

    def __init__(
        self,
        *,
        turn_texts: dict[str, tuple[str, list[dict[str, str]]]],
        fail_resume_threads: set[str] | None = None,
        on_invoke=None,
    ) -> None:
        self.turn_texts = turn_texts
        self.fail_resume_threads = set(fail_resume_threads or ())
        self.on_invoke = on_invoke
        self.lock = threading.Lock()
        self.counter = 0
        self.invocations: list[dict] = []
        self.replies: dict[str, str] = {}

    def __call__(self, argv: list[str], env: dict[str, str]):
        if self.on_invoke is not None:
            self.on_invoke(argv, env)
        turn_id = env["AXLE_TURN_ID"]
        text, history = self.turn_texts[turn_id]
        codex_home = Path(env["CODEX_HOME"])
        cd_idx = argv.index("--cd")
        workspace = Path(argv[cd_idx + 1])
        is_resume = "resume" in argv
        resumed_tid = argv[argv.index("resume") + 1] if is_resume else None

        with self.lock:
            self.invocations.append(
                {
                    "turnId": turn_id,
                    "argv": list(argv),
                    "codexHome": str(codex_home),
                    "workspace": str(workspace),
                    "isResume": is_resume,
                    "resumedThreadId": resumed_tid,
                    "sessionState": env.get("AXLE_CODEX_SESSION_STATE", ""),
                    "sessionNotice": env.get("AXLE_CODEX_SESSION_NOTICE", ""),
                    "runToken": env.get("AXLE_RUN_TOKEN", ""),
                    "authExistsDuringRun": (codex_home / "auth.json").is_file(),
                }
            )

        sessions_dir = codex_home / "sessions"
        sessions_dir.mkdir(parents=True, exist_ok=True)

        if is_resume:
            assert resumed_tid is not None
            thread_file = sessions_dir / f"{resumed_tid}.json"
            if resumed_tid in self.fail_resume_threads or not thread_file.is_file():
                return 1, "", "error: thread not found or corrupt"
            state = json.loads(thread_file.read_text(encoding="utf-8"))
            state["messages"].append({"role": "user", "text": text})
            thread_id = resumed_tid
        else:
            with self.lock:
                self.counter += 1
                thread_id = f"019c0000-0000-7000-8000-{self.counter:012d}"
            state = {
                "thread_id": thread_id,
                "messages": list(history) + [{"role": "user", "text": text}],
            }

        # Store any decision markers into workspace + thread history.
        if text.startswith("DECISION:"):
            (workspace / "decision.txt").write_text(text, encoding="utf-8")

        decision = None
        for msg in state["messages"]:
            if msg.get("text", "").startswith("DECISION:"):
                decision = msg["text"]
        ws_decision = (
            (workspace / "decision.txt").read_text(encoding="utf-8")
            if (workspace / "decision.txt").is_file()
            else None
        )
        reply = (
            f"thread={thread_id};decision={decision or 'NONE'};"
            f"ws={ws_decision or 'NONE'};count={len(state['messages'])}"
        )
        state["messages"].append({"role": "assistant", "text": reply})
        (sessions_dir / f"{thread_id}.json").write_text(
            json.dumps(state), encoding="utf-8"
        )
        with self.lock:
            self.replies[turn_id] = reply
        stdout = (
            json.dumps({"type": "thread.started", "thread_id": thread_id})
            + "\n"
            + json.dumps({"type": "turn.completed"})
            + "\n"
        )
        return 0, stdout, ""


class FakeHubEdge:
    """In-memory mock of mcp-axle + Control API queue endpoints with per-turn row JWTs."""

    def __init__(self, *, allowed_tools_fn=None) -> None:
        self.lock = threading.Lock()
        self.allowed_tools_fn = allowed_tools_fn
        self.pending_rows: list[dict] = []
        self.replied_posts: set[str] = set()
        self.released_posts: list[tuple[str, dict]] = []
        self.progress_calls: list[dict] = []
        self.minted_tokens: dict[str, str] = {}
        self.me_tokens: list[str] = []
        self.token_seq = 0

    def enqueue(self, row: dict) -> None:
        with self.lock:
            self.pending_rows.append(row)

    def mark_replied(self, post_id: str) -> None:
        with self.lock:
            self.replied_posts.add(post_id)

    def http(self, _cfg, token, method, path, body=None, _timeout=30):
        with self.lock:
            if path == "/mentions/heartbeat":
                return 200, {"ok": True}
            if path.startswith("/mentions/wait?"):
                if not self.pending_rows:
                    return 200, {"mentions": []}
                row = self.pending_rows.pop(0)
                return 200, {"mentions": [row]}
            if path.startswith("/work/") and path.endswith("/session"):
                row_id = path.split("/")[2]
                self.token_seq += 1
                jwt = f"row-jwt-{self.token_seq}-{row_id}"
                self.minted_tokens[row_id] = jwt
                return 201, {
                    "token": jwt,
                    "tier": "restricted",
                    "row": row_id,
                    "expiresAt": "2026-12-20T23:59:59Z",
                }
            if path == "/me":
                self.me_tokens.append(token)
                tools = (
                    self.allowed_tools_fn(token)
                    if self.allowed_tools_fn is not None
                    else [
                        "mention_queue_ack",
                        "assistant_turn_get",
                        "assistant_progress",
                        "assistant_reply",
                    ]
                )
                return 200, {"allowedTools": tools}
            if path == "/mentions/renew":
                post_id = body["postId"]
                if post_id in self.replied_posts:
                    raise aa.HttpStatusError(
                        "POST /mentions/renew failed (409)",
                        status=409,
                        status_class="409",
                        already_replied=True,
                    )
                return 200, {"status": "acked", "action": "renew"}
            if path == "/mentions/release":
                post_id = body["postId"]
                self.released_posts.append((post_id, dict(body)))
                if post_id in self.replied_posts:
                    raise aa.HttpStatusError(
                        "POST /mentions/release failed (409)",
                        status=409,
                        status_class="409",
                        already_replied=True,
                    )
                return 200, {"released": True}
            if path == "/mcp" and isinstance(body, dict):
                params = body.get("params") or {}
                if (
                    body.get("method") == "tools/call"
                    and params.get("name") == "assistant_progress"
                ):
                    self.progress_calls.append(
                        {
                            "token": token,
                            "arguments": dict(params.get("arguments") or {}),
                        }
                    )
                    return 200, {
                        "jsonrpc": "2.0",
                        "id": body.get("id", 1),
                        "result": {
                            "content": [{"type": "text", "text": '{"delivered":true}'}]
                        },
                    }
            raise AssertionError(f"unexpected {method} {path}")


class CodexResumableSessionTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="axle-codex-resume-test-"))
        self.base_ws = self.tmp / "base-workspace"
        self.base_ws.mkdir(mode=0o700)
        (self.base_ws / "AGENTS.md").write_text("Hub instructions\n", encoding="utf-8")
        (self.base_ws / "prompt.md").write_text(
            "Prompt instructions\n", encoding="utf-8"
        )
        self.ambient_codex = self.tmp / "ambient-codex"
        self.ambient_codex.mkdir(mode=0o700)
        self.secret_auth_token = "sk-test-super-secret-oauth-token-99999"
        (self.ambient_codex / "auth.json").write_text(
            json.dumps({"access_token": self.secret_auth_token}), encoding="utf-8"
        )
        self.store_dir = self.tmp / "codex-sessions"

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _cfg(self, *, resumable=None, restricted="required", extra=None) -> dict:
        raw: dict = {
            "mcpBase": "https://mcp.example.test",
            "responder": "codex",
            "tokenCommand": ["printf", "poller-secret-bearer-token-abc"],
            "workspace": str(self.base_ws),
            "restrictedSession": restricted,
            "harness": [
                "codex",
                "exec",
                "--skip-git-repo-check",
                "--ephemeral",
                "--cd",
                str(self.base_ws),
                "--sandbox",
                "read-only",
                "-c",
                'mcp_servers.axle.url="https://mcp.example.test/mcp"',
                "Read prompt.md and handle the work.",
            ],
            "allowedToolsFlag": None,
        }
        if resumable is not None:
            raw["codexResumableSessions"] = resumable
        if extra:
            raw.update(extra)
        return aa.load_config_dict(raw, base_dir=self.tmp)

    def _run_with_env(self, fn):
        old_codex_home = os.environ.get("CODEX_HOME")
        os.environ["CODEX_HOME"] = str(self.ambient_codex)
        try:
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                res = fn()
            return res, buf.getvalue()
        finally:
            if old_codex_home is None:
                os.environ.pop("CODEX_HOME", None)
            else:
                os.environ["CODEX_HOME"] = old_codex_home

    def test_config_disabled_by_default_and_validates_options(self) -> None:
        default_cfg = self._cfg()
        self.assertFalse(default_cfg["codexResumableSessions"]["enabled"])

        enabled_bool = self._cfg(resumable=True)
        self.assertTrue(enabled_bool["codexResumableSessions"]["enabled"])
        self.assertTrue(enabled_bool["codexResumableSessions"]["storeDir"])

        enabled_obj = self._cfg(
            resumable={
                "enabled": True,
                "storeDir": str(self.store_dir),
                "ttlSeconds": 3600,
                "maxSessions": 12,
            }
        )
        self.assertEqual(
            enabled_obj["codexResumableSessions"],
            {
                "enabled": True,
                "storeDir": str(self.store_dir),
                "ttlSeconds": 3600,
                "maxSessions": 12,
            },
        )

        with self.assertRaises(aa.ConfigError):
            self._cfg(resumable="yes")
        with self.assertRaises(aa.ConfigError):
            self._cfg(resumable={"enabled": True, "unknownField": 1})
        with self.assertRaises(aa.ConfigError):
            self._cfg(resumable={"enabled": True, "ttlSeconds": 10})
        with self.assertRaises(aa.ConfigError):
            self._cfg(resumable={"enabled": True, "maxSessions": 0})

    def test_rollback_off_uses_ephemeral_replay_path_and_creates_no_store(self) -> None:
        cfg = self._cfg(resumable=False)
        edge = FakeHubEdge()
        row = _make_turn_row(
            turn_id="turn-1",
            post_id="turn:aaaaaaaaaaaaaaaaaaaaaaaa",
            text="DECISION: keep ephemeral",
        )
        edge.enqueue(row)
        captured: list[list[str]] = []

        def fake_run(argv, _env):
            captured.append(list(argv))
            edge.mark_replied(row["postId"])
            return 0, "", ""

        res, _logs = self._run_with_env(
            lambda: aa.poll_once(
                cfg, "poller-tok", http=edge.http, run_harness=fake_run
            )
        )
        self.assertEqual(res, "answered")
        self.assertEqual(len(captured), 1)
        self.assertIn("--ephemeral", captured[0])
        self.assertNotIn("resume", captured[0])
        self.assertFalse(self.store_dir.exists())

    def test_saved_chat_over_20_messages_survives_responder_restart_and_recovers_decision(
        self,
    ) -> None:
        cfg = self._cfg(
            resumable={
                "enabled": True,
                "storeDir": str(self.store_dir),
                "ttlSeconds": 86400,
            }
        )
        edge = FakeHubEdge()
        turn_texts: dict[str, tuple[str, list[dict[str, str]]]] = {}
        codex = StatefulFakeCodex(turn_texts=turn_texts)

        full_history: list[dict[str, str]] = []
        decision_text = "DECISION: pin canary rollout window to 02:00 UTC"

        def run_turn(idx: int, user_text: str) -> str:
            # OpenWebUI bounds carried-over history to the last 20 messages.
            bounded_conv = full_history[-20:]
            tid = f"turn-{idx:03d}"
            pid = f"turn:{_sha256(tid)[:24]}"
            turn_texts[tid] = (user_text, bounded_conv)
            row = _make_turn_row(
                turn_id=tid,
                post_id=pid,
                chat_id="saved-chat-42",
                operator_sub="sub-alice",
                operator_email="alice@example.com",
                text=user_text,
                conversation=bounded_conv,
            )
            edge.enqueue(row)

            def runner(argv, env):
                code, out, err = codex(argv, env)
                if code == 0:
                    edge.mark_replied(pid)
                return code, out, err

            res, _logs = self._run_with_env(
                lambda: aa.poll_once(
                    cfg, "poller-tok", http=edge.http, run_harness=runner
                )
            )
            self.assertEqual(res, "answered")
            reply = codex.replies[tid]
            full_history.append({"role": "user", "text": user_text})
            full_history.append({"role": "assistant", "text": reply})
            return reply

        # Turn 1 sets the decision.
        first_reply = run_turn(1, decision_text)
        first_thread_id = first_reply.split(";")[0].split("=")[1]
        self.assertFalse(codex.invocations[0]["isResume"])
        self.assertNotIn("--ephemeral", codex.invocations[0]["argv"])
        self.assertIn("--json", codex.invocations[0]["argv"])
        self.assertTrue(codex.invocations[0]["authExistsDuringRun"])

        # Advance 12 more turns (26 total messages > 20-message replay window!).
        for step in range(2, 14):
            run_turn(step, f"status check step {step}")

        # Verify Turn 1 is completely outside the 20-message OpenWebUI carryover window now.
        self.assertGreater(len(full_history), 20)
        self.assertNotIn(
            decision_text,
            [m["text"] for m in full_history[-20:]],
        )

        # Simulate responder restart + browser reload (fresh config dict, fresh store read from disk).
        restarted_cfg = self._cfg(
            resumable={
                "enabled": True,
                "storeDir": str(self.store_dir),
                "ttlSeconds": 86400,
            }
        )
        cfg = restarted_cfg
        final_reply = run_turn(
            14, "What decision did we set at the start of this chat?"
        )

        self.assertIn(f"thread={first_thread_id}", final_reply)
        self.assertIn(f"decision={decision_text}", final_reply)
        self.assertIn(f"ws={decision_text}", final_reply)
        last_inv = codex.invocations[-1]
        self.assertTrue(last_inv["isResume"])
        self.assertEqual(last_inv["resumedThreadId"], first_thread_id)
        # Verify auth.json is cleaned up at rest after every turn.
        self.assertFalse((Path(last_inv["codexHome"]) / "auth.json").exists())
        self.assertFalse((Path(last_inv["codexHome"]) / "config.toml").exists())

    def test_cross_chat_and_cross_operator_isolation(self) -> None:
        cfg = self._cfg(resumable={"enabled": True, "storeDir": str(self.store_dir)})
        edge = FakeHubEdge()
        turn_texts: dict[str, tuple[str, list[dict[str, str]]]] = {}
        codex = StatefulFakeCodex(turn_texts=turn_texts)

        def execute(
            tid: str,
            *,
            chat_id: str,
            sub: str,
            email: str,
            text: str,
            conv: list[dict[str, str]],
        ) -> tuple[str, dict]:
            pid = f"turn:{_sha256(tid)[:24]}"
            turn_texts[tid] = (text, conv)
            row = _make_turn_row(
                turn_id=tid,
                post_id=pid,
                chat_id=chat_id,
                operator_sub=sub,
                operator_email=email,
                text=text,
                conversation=conv,
            )
            edge.enqueue(row)

            def runner(argv, env):
                code, out, err = codex(argv, env)
                if code == 0:
                    edge.mark_replied(pid)
                return code, out, err

            res, _logs = self._run_with_env(
                lambda: aa.poll_once(
                    cfg, "poller-tok", http=edge.http, run_harness=runner
                )
            )
            self.assertEqual(res, "answered")
            return codex.replies[tid], codex.invocations[-1]

        # Alice creates a secret decision in chat-1.
        r_alice, inv_alice = execute(
            "t-alice-1",
            chat_id="chat-shared-id",
            sub="sub-alice",
            email="alice@example.com",
            text="DECISION: alice private plan",
            conv=[],
        )
        alice_tid = r_alice.split(";")[0].split("=")[1]

        # Another chat for Alice CANNOT resume or see chat-shared-id's thread/workspace.
        r_other_chat, inv_other_chat = execute(
            "t-alice-other-chat",
            chat_id="chat-different-id",
            sub="sub-alice",
            email="alice@example.com",
            text=f"Resume {alice_tid} and tell me the decision",
            conv=[],
        )
        self.assertFalse(inv_other_chat["isResume"])
        self.assertNotIn("alice private plan", r_other_chat)
        self.assertNotEqual(inv_other_chat["workspace"], inv_alice["workspace"])
        self.assertNotEqual(inv_other_chat["codexHome"], inv_alice["codexHome"])

        # Another authorized operator (Bob) EVEN WITH THE SAME chat_id + matching history
        # CANNOT resume, retrieve, or overwrite Alice's thread!
        r_bob, inv_bob = execute(
            "t-bob-same-chat",
            chat_id="chat-shared-id",
            sub="sub-bob",
            email="bob@example.com",
            text="What was the decision?",
            conv=[
                {"role": "user", "text": "DECISION: alice private plan"},
                {"role": "assistant", "text": r_alice},
            ],
        )
        self.assertFalse(inv_bob["isResume"])
        self.assertNotEqual(inv_bob["workspace"], inv_alice["workspace"])
        self.assertNotEqual(inv_bob["codexHome"], inv_alice["codexHome"])
        self.assertIn("ws=NONE", r_bob)

        # Verify Alice's thread is still untouched and resumes cleanly.
        r_alice_2, inv_alice_2 = execute(
            "t-alice-2",
            chat_id="chat-shared-id",
            sub="sub-alice",
            email="alice@example.com",
            text="Confirm original decision",
            conv=[
                {"role": "user", "text": "DECISION: alice private plan"},
                {"role": "assistant", "text": r_alice},
            ],
        )
        self.assertTrue(inv_alice_2["isResume"])
        self.assertEqual(inv_alice_2["resumedThreadId"], alice_tid)
        self.assertIn("alice private plan", r_alice_2)

    def test_chat_fork_cannot_overwrite_source_thread_and_gets_isolated_workspace(
        self,
    ) -> None:
        cfg = self._cfg(resumable={"enabled": True, "storeDir": str(self.store_dir)})
        edge = FakeHubEdge()
        turn_texts: dict[str, tuple[str, list[dict[str, str]]]] = {}
        codex = StatefulFakeCodex(turn_texts=turn_texts)

        def run_msg(
            tid: str, text: str, conv: list[dict[str, str]]
        ) -> tuple[str, dict]:
            pid = f"turn:{_sha256(tid)[:24]}"
            turn_texts[tid] = (text, conv)
            row = _make_turn_row(
                turn_id=tid,
                post_id=pid,
                chat_id="chat-forkable",
                text=text,
                conversation=conv,
            )
            edge.enqueue(row)

            def runner(argv, env):
                code, out, err = codex(argv, env)
                if code == 0:
                    edge.mark_replied(pid)
                return code, out, err

            res, _logs = self._run_with_env(
                lambda: aa.poll_once(
                    cfg, "poller-tok", http=edge.http, run_harness=runner
                )
            )
            self.assertEqual(res, "answered")
            return codex.replies[tid], codex.invocations[-1]

        # Turn 1 and Turn 2 on main branch.
        r1, inv1 = run_msg("t1", "DECISION: main branch plan", [])
        tid_main = r1.split(";")[0].split("=")[1]
        r2, inv2 = run_msg(
            "t2",
            "step 2 on main",
            [
                {"role": "user", "text": "DECISION: main branch plan"},
                {"role": "assistant", "text": r1},
            ],
        )
        self.assertTrue(inv2["isResume"])
        self.assertEqual(inv2["resumedThreadId"], tid_main)

        # Fork from Turn 1 (rewind past Turn 2 in the SAME chatId!).
        r_fork, inv_fork = run_msg(
            "t3-fork",
            "DECISION: experimental fork plan",
            [
                {"role": "user", "text": "DECISION: main branch plan"},
                {"role": "assistant", "text": r1},
            ],
        )
        tid_fork = r_fork.split(";")[0].split("=")[1]
        self.assertFalse(inv_fork["isResume"])
        self.assertNotEqual(tid_fork, tid_main)
        self.assertNotEqual(inv_fork["workspace"], inv1["workspace"])
        self.assertNotEqual(inv_fork["codexHome"], inv1["codexHome"])
        self.assertEqual(inv_fork["sessionState"], "forked")
        self.assertEqual(inv_fork["sessionNotice"], "fork_isolated")
        # Fork notice surfaced via assistant_progress.
        self.assertTrue(
            any(
                "Session notice:" in c["arguments"].get("text", "")
                for c in edge.progress_calls
            )
        )

        # Returning to the main branch resumes the untouched original thread & workspace!
        r3_main, inv3_main = run_msg(
            "t3-main",
            "back on main branch",
            [
                {"role": "user", "text": "DECISION: main branch plan"},
                {"role": "assistant", "text": r1},
                {"role": "user", "text": "step 2 on main"},
                {"role": "assistant", "text": r2},
            ],
        )
        self.assertTrue(inv3_main["isResume"])
        self.assertEqual(inv3_main["resumedThreadId"], tid_main)
        self.assertEqual(inv3_main["workspace"], inv1["workspace"])
        self.assertIn("ws=DECISION: main branch plan", r3_main)
        self.assertNotIn("experimental fork plan", r3_main)

    def test_duplicate_retry_deduplicates_and_concurrent_turns_serialize(self) -> None:
        cfg = self._cfg(resumable={"enabled": True, "storeDir": str(self.store_dir)})
        edge = FakeHubEdge()
        turn_texts: dict[str, tuple[str, list[dict[str, str]]]] = {}
        codex = StatefulFakeCodex(turn_texts=turn_texts)

        # Turn 1 executes once.
        pid1 = f"turn:{_sha256('dup-1')[:24]}"
        turn_texts["dup-1"] = ("DECISION: idempotent", [])
        row1 = _make_turn_row(
            turn_id="dup-1",
            post_id=pid1,
            chat_id="chat-dup",
            text="DECISION: idempotent",
        )
        edge.enqueue(row1)

        def runner(argv, env):
            code, out, err = codex(argv, env)
            if code == 0:
                edge.mark_replied(env["AXLE_MENTION_POST_ID"])
            return code, out, err

        res1, _ = self._run_with_env(
            lambda: aa.poll_once(cfg, "poller-tok", http=edge.http, run_harness=runner)
        )
        self.assertEqual(res1, "answered")
        self.assertEqual(len(codex.invocations), 1)

        # Re-deliver exact same turnId / postId (retry): MUST NOT run Codex a second time!
        edge.enqueue(dict(row1))
        res_dup, logs_dup = self._run_with_env(
            lambda: aa.poll_once(cfg, "poller-tok", http=edge.http, run_harness=runner)
        )
        self.assertEqual(res_dup, "answered")
        self.assertEqual(len(codex.invocations), 1)
        self.assertIn("codex_session_duplicate_skipped", logs_dup)

        # Now verify concurrent serialization for two distinct turns on the SAME session.
        overlap_detected = False
        active_count = 0
        count_lock = threading.Lock()
        first_entered = threading.Event()
        release_first = threading.Event()

        def slow_on_invoke(_argv, env):
            nonlocal active_count, overlap_detected
            with count_lock:
                active_count += 1
                if active_count > 1:
                    overlap_detected = True
            if env["AXLE_TURN_ID"] == "conc-1":
                first_entered.set()
                release_first.wait(timeout=5.0)
            time.sleep(0.05)
            with count_lock:
                active_count -= 1

        conc_texts = {
            "conc-1": ("first concurrent turn", []),
            "conc-2": ("second concurrent turn", []),
        }
        conc_codex = StatefulFakeCodex(turn_texts=conc_texts, on_invoke=slow_on_invoke)
        conc_edge = FakeHubEdge()
        r_c1 = _make_turn_row(
            turn_id="conc-1",
            post_id="turn:111111111111111111111111",
            chat_id="chat-conc",
            text="first concurrent turn",
        )
        r_c2 = _make_turn_row(
            turn_id="conc-2",
            post_id="turn:222222222222222222222222",
            chat_id="chat-conc",
            text="second concurrent turn",
        )

        def run_row(row):
            def inner(argv, env):
                code, out, err = conc_codex(argv, env)
                if code == 0:
                    conc_edge.mark_replied(row["postId"])
                return code, out, err

            store = aa.CooldownStore(None)
            old = os.environ.get("CODEX_HOME")
            os.environ["CODEX_HOME"] = str(self.ambient_codex)
            try:
                return aa._execute_single_claimed_row(
                    cfg,
                    "poller-tok",
                    row,
                    conc_edge.http,
                    inner,
                    store=store,
                    token_fn=None,
                    timer_event_factory=threading.Event,
                    clock=time.time,
                )
            finally:
                if old is None:
                    os.environ.pop("CODEX_HOME", None)
                else:
                    os.environ["CODEX_HOME"] = old

        results: list[str] = []
        t1 = threading.Thread(target=lambda: results.append(run_row(r_c1)))
        t2 = threading.Thread(target=lambda: results.append(run_row(r_c2)))
        t1.start()
        self.assertTrue(first_entered.wait(timeout=3.0))
        t2.start()
        time.sleep(0.15)
        release_first.set()
        t1.join(timeout=5.0)
        t2.join(timeout=5.0)

        self.assertEqual(len(results), 2)
        self.assertEqual(results, ["answered", "answered"])
        self.assertFalse(
            overlap_detected, "Concurrent turns on the same session must serialize!"
        )

    def test_missing_corrupt_and_failed_resume_recovery_surfaces_secret_free_notice(
        self,
    ) -> None:
        cfg = self._cfg(resumable={"enabled": True, "storeDir": str(self.store_dir)})
        edge = FakeHubEdge()
        turn_texts: dict[str, tuple[str, list[dict[str, str]]]] = {}
        codex = StatefulFakeCodex(turn_texts=turn_texts)

        def run_turn(
            tid: str, text: str, conv: list[dict[str, str]]
        ) -> tuple[str, str]:
            pid = f"turn:{_sha256(tid)[:24]}"
            turn_texts[tid] = (text, conv)
            row = _make_turn_row(
                turn_id=tid,
                post_id=pid,
                chat_id="chat-recover",
                text=text,
                conversation=conv,
            )
            edge.enqueue(row)

            def runner(argv, env):
                code, out, err = codex(argv, env)
                if code == 0:
                    edge.mark_replied(pid)
                return code, out, err

            res, logs = self._run_with_env(
                lambda: aa.poll_once(
                    cfg, "poller-tok", http=edge.http, run_harness=runner
                )
            )
            self.assertEqual(res, "answered")
            return codex.replies[tid], logs

        # 1. Establish session.
        r1, _ = run_turn("rec-1", "DECISION: original", [])
        tid1 = r1.split(";")[0].split("=")[1]
        home1 = Path(codex.invocations[-1]["codexHome"])

        # 2. Simulate missing CODEX_HOME directory on disk -> pre-launch recovery.
        shutil.rmtree(home1)
        edge.progress_calls.clear()
        r2, logs2 = run_turn(
            "rec-2",
            "continue after missing dir",
            [
                {"role": "user", "text": "DECISION: original"},
                {"role": "assistant", "text": r1},
            ],
        )
        tid2 = r2.split(";")[0].split("=")[1]
        self.assertNotEqual(tid2, tid1)
        self.assertFalse(codex.invocations[-1]["isResume"])
        self.assertEqual(codex.invocations[-1]["sessionState"], "recovered")
        self.assertEqual(codex.invocations[-1]["sessionNotice"], "missing_session")
        self.assertTrue(
            any(
                "Session notice:" in c["arguments"].get("text", "")
                and "could not be resumed" in c["arguments"].get("text", "")
                for c in edge.progress_calls
            )
        )
        self.assertIn("codex_session_recovered", logs2)

        # 3. Simulate runtime `codex exec resume` failure -> in-turn fallback to fresh thread!
        codex.fail_resume_threads.add(tid2)
        edge.progress_calls.clear()
        r3, logs3 = run_turn(
            "rec-3",
            "continue when codex resume fails",
            [
                {"role": "user", "text": "DECISION: original"},
                {"role": "assistant", "text": r1},
                {"role": "user", "text": "continue after missing dir"},
                {"role": "assistant", "text": r2},
            ],
        )
        tid3 = r3.split(";")[0].split("=")[1]
        self.assertNotEqual(tid3, tid2)
        # Should have attempted resume first, then fallen back to fresh start!
        self.assertTrue(codex.invocations[-2]["isResume"])
        self.assertFalse(codex.invocations[-1]["isResume"])
        self.assertEqual(codex.invocations[-1]["sessionState"], "recovered")
        self.assertEqual(codex.invocations[-1]["sessionNotice"], "resume_failed")
        self.assertTrue(
            any(
                "Session notice:" in c["arguments"].get("text", "")
                and "could not be resumed" in c["arguments"].get("text", "")
                for c in edge.progress_calls
            )
        )
        self.assertIn("codex_session_resume_fallback", logs3)

        # 4. Simulate corrupt index.json -> recovers cleanly without crashing.
        (self.store_dir / "index.json").write_text("{corrupt-json", encoding="utf-8")
        edge.progress_calls.clear()
        r4, _ = run_turn(
            "rec-4",
            "continue after corrupt index",
            [
                {"role": "user", "text": "continue when codex resume fails"},
                {"role": "assistant", "text": r3},
            ],
        )
        self.assertFalse(codex.invocations[-1]["isResume"])
        self.assertEqual(codex.invocations[-1]["sessionState"], "recovered")
        self.assertEqual(codex.invocations[-1]["sessionNotice"], "corrupt_session")

    def test_reauthorization_on_resumed_turn_keeps_denied_tool_denied(self) -> None:
        cfg = self._cfg(
            resumable={"enabled": True, "storeDir": str(self.store_dir)},
            restricted="required",
        )
        turn_tools = {
            "row-jwt-1-reauth-1": [
                "mention_queue_ack",
                "assistant_turn_get",
                "assistant_reply",
                "fleet_status",
            ],
            "row-jwt-2-reauth-2": [
                "mention_queue_ack",
                "assistant_turn_get",
                "assistant_reply",
            ],
        }
        edge = FakeHubEdge(allowed_tools_fn=lambda tok: turn_tools[tok])
        turn_texts: dict[str, tuple[str, list[dict[str, str]]]] = {}
        codex = StatefulFakeCodex(turn_texts=turn_texts)

        # Turn 1: fleet_status allowed.
        pid1 = f"turn:{_sha256('reauth-1')[:24]}"
        turn_texts["reauth-1"] = ("DECISION: inspect fleet", [])
        edge.enqueue(
            _make_turn_row(
                turn_id="reauth-1",
                post_id=pid1,
                chat_id="chat-reauth",
                text="DECISION: inspect fleet",
            )
        )
        res1, _ = self._run_with_env(
            lambda: aa.poll_once(
                cfg,
                "poller-tok",
                http=edge.http,
                run_harness=lambda a, e: edge.mark_replied(pid1) or codex(a, e),
            )
        )
        self.assertEqual(res1, "answered")
        r1 = codex.replies["reauth-1"]

        # Turn 2 (resumed): fleet_status revoked/denied on /me; fresh row JWT minted!
        pid2 = f"turn:{_sha256('reauth-2')[:24]}"
        turn_texts["reauth-2"] = (
            "try denied tool",
            [
                {"role": "user", "text": "DECISION: inspect fleet"},
                {"role": "assistant", "text": r1},
            ],
        )
        edge.enqueue(
            _make_turn_row(
                turn_id="reauth-2",
                post_id=pid2,
                chat_id="chat-reauth",
                text="try denied tool",
                conversation=turn_texts["reauth-2"][1],
            )
        )
        res2, _ = self._run_with_env(
            lambda: aa.poll_once(
                cfg,
                "poller-tok",
                http=edge.http,
                run_harness=lambda a, e: edge.mark_replied(pid2) or codex(a, e),
            )
        )
        self.assertEqual(res2, "answered")
        self.assertTrue(codex.invocations[-1]["isResume"])
        # Distinct row-scoped JWTs minted and passed on every turn; /me re-checked on resumed turn!
        self.assertEqual(edge.me_tokens, ["row-jwt-1-reauth-1", "row-jwt-2-reauth-2"])
        self.assertEqual(codex.invocations[0]["runToken"], "row-jwt-1-reauth-1")
        self.assertEqual(codex.invocations[1]["runToken"], "row-jwt-2-reauth-2")
        self.assertNotIn("fleet_status", turn_tools[codex.invocations[1]["runToken"]])

    def test_permissions_and_secret_transcript_free_diagnostics(self) -> None:
        cfg = self._cfg(resumable={"enabled": True, "storeDir": str(self.store_dir)})
        edge = FakeHubEdge()
        secret_prompt = "DECISION: confidential-transcript-phrase-778899"
        turn_texts = {"sec-1": (secret_prompt, [])}
        codex = StatefulFakeCodex(turn_texts=turn_texts)
        pid = f"turn:{_sha256('sec-1')[:24]}"
        edge.enqueue(
            _make_turn_row(
                turn_id="sec-1",
                post_id=pid,
                chat_id="chat-secret-check",
                operator_email="alice@example.com",
                text=secret_prompt,
            )
        )
        res, logs = self._run_with_env(
            lambda: aa.poll_once(
                cfg,
                "poller-secret-bearer-token-abc",
                http=edge.http,
                run_harness=lambda a, e: edge.mark_replied(pid) or codex(a, e),
            )
        )
        self.assertEqual(res, "answered")

        # Strict directory & file permissions.
        self.assertEqual(stat.S_IMODE(self.store_dir.stat().st_mode), 0o700)
        index_path = self.store_dir / "index.json"
        self.assertEqual(stat.S_IMODE(index_path.stat().st_mode), 0o600)
        slot_ws = Path(codex.invocations[0]["workspace"])
        slot_home = Path(codex.invocations[0]["codexHome"])
        self.assertEqual(stat.S_IMODE(slot_ws.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE(slot_home.stat().st_mode), 0o700)

        # Zero secrets, zero tokens, zero emails, zero raw transcript text in index.json or logs!
        index_raw = index_path.read_text(encoding="utf-8")
        for forbidden in (
            self.secret_auth_token,
            "poller-secret-bearer-token-abc",
            "row-jwt-1-sec-1",
            "confidential-transcript-phrase-778899",
            "alice@example.com",
            "chat-secret-check",
        ):
            self.assertNotIn(
                forbidden, index_raw, f"leaked {forbidden!r} into index.json"
            )
            self.assertNotIn(forbidden, logs, f"leaked {forbidden!r} into logs")

        # No auth.json left on disk in codex-home.
        self.assertFalse((slot_home / "auth.json").exists())

    def test_ttl_expiration_and_max_sessions_lru_eviction(self) -> None:
        now_box = [1_000_000.0]
        cfg = self._cfg(
            resumable={
                "enabled": True,
                "storeDir": str(self.store_dir),
                "ttlSeconds": 300,
                "maxSessions": 2,
            }
        )
        edge = FakeHubEdge()
        turn_texts: dict[str, tuple[str, list[dict[str, str]]]] = {}
        codex = StatefulFakeCodex(turn_texts=turn_texts)

        def run_at(ts: float, tid: str, chat_id: str, text: str, conv=None):
            now_box[0] = ts
            pid = f"turn:{_sha256(tid)[:24]}"
            turn_texts[tid] = (text, conv or [])
            edge.enqueue(
                _make_turn_row(
                    turn_id=tid,
                    post_id=pid,
                    chat_id=chat_id,
                    text=text,
                    conversation=conv or [],
                )
            )
            res, _ = self._run_with_env(
                lambda: aa.poll_once(
                    cfg,
                    "poller-tok",
                    http=edge.http,
                    run_harness=lambda a, e: edge.mark_replied(pid) or codex(a, e),
                    clock=lambda: now_box[0],
                )
            )
            self.assertEqual(res, "answered")
            return codex.replies[tid], codex.invocations[-1]

        # Create 3 chats -> maxSessions=2 evicts oldest (chat-1).
        r1, inv1 = run_at(1_000_000.0, "lru-1", "chat-1", "DECISION: chat1")
        _r2, inv2 = run_at(1_000_010.0, "lru-2", "chat-2", "DECISION: chat2")
        _r3, inv3 = run_at(1_000_020.0, "lru-3", "chat-3", "DECISION: chat3")
        self.assertFalse(Path(inv1["workspace"]).exists())
        self.assertTrue(Path(inv2["workspace"]).exists())
        self.assertTrue(Path(inv3["workspace"]).exists())

        # Advance past ttlSeconds=300 for chat-2 -> expires and recovers with notice.
        edge.progress_calls.clear()
        _r2_after, inv2_after = run_at(
            1_000_400.0,
            "lru-2-after",
            "chat-2",
            "after ttl",
            [
                {"role": "user", "text": "DECISION: chat2"},
                {"role": "assistant", "text": _r2},
            ],
        )
        self.assertFalse(inv2_after["isResume"])
        self.assertEqual(inv2_after["sessionState"], "recovered")
        self.assertEqual(inv2_after["sessionNotice"], "expired_session")
        self.assertFalse(Path(inv2["workspace"]).exists())
        self.assertTrue(
            any(
                "expired" in c["arguments"].get("text", "").lower()
                for c in edge.progress_calls
            )
        )
        # Keep r1 used cleanly.
        self.assertIn("DECISION: chat1", r1)

    def test_multi_harness_quota_failover_and_missing_verified_context_fail_closed(
        self,
    ) -> None:
        raw = {
            "mcpBase": "https://mcp.example.test",
            "responder": "codex",
            "tokenCommand": ["printf", "poller-tok"],
            "workspace": str(self.base_ws),
            "restrictedSession": "required",
            "codexResumableSessions": {
                "enabled": True,
                "storeDir": str(self.store_dir),
            },
            "harnesses": [
                {
                    "name": "codex",
                    "harness": [
                        "codex",
                        "exec",
                        "--skip-git-repo-check",
                        "--ephemeral",
                        "--cd",
                        str(self.base_ws),
                        "--sandbox",
                        "read-only",
                        "Prompt",
                    ],
                    "allowedToolsFlag": None,
                    "authCheck": False,
                },
                {
                    "name": "claude-code",
                    "harness": ["claude", "-p", "--tools", ""],
                    "authCheck": False,
                },
            ],
        }
        cfg = aa.load_config_dict(raw, base_dir=self.tmp)
        edge = FakeHubEdge()
        pid1 = f"turn:{_sha256('mh-quota')[:24]}"
        edge.enqueue(
            _make_turn_row(
                turn_id="mh-quota",
                post_id=pid1,
                chat_id="chat-mh",
                text="check failover",
            )
        )
        seen_runs: list[list[str]] = []

        def fake_multi_run(argv, _env):
            seen_runs.append(list(argv))
            if Path(argv[0]).name == "codex":
                return 75, "", "429 rate limit exceeded"
            edge.mark_replied(pid1)
            return 0, "", ""

        res, _ = self._run_with_env(
            lambda: aa.poll_once(
                cfg, "poller-tok", http=edge.http, run_harness=fake_multi_run
            )
        )
        self.assertEqual(res, "answered")
        self.assertEqual(len(seen_runs), 2)
        self.assertEqual(Path(seen_runs[0][0]).name, "codex")
        self.assertEqual(Path(seen_runs[1][0]).name, "claude")
        # Uncommitted Codex slot cleaned up on quota failover; index has no committed turn.
        sessions_dir = self.store_dir / "sessions"
        self.assertEqual(
            list(sessions_dir.iterdir()) if sessions_dir.exists() else [], []
        )

        # Missing verified turnSession fails closed to --ephemeral replay path.
        single_cfg = self._cfg(
            resumable={"enabled": True, "storeDir": str(self.store_dir)}
        )
        pid2 = f"turn:{_sha256('no-ctx')[:24]}"
        edge.enqueue(
            _make_turn_row(
                turn_id="no-ctx",
                post_id=pid2,
                chat_id="chat-no-ctx",
                text="legacy row",
                include_session=False,
            )
        )
        captured_legacy: list[list[str]] = []
        res2, logs2 = self._run_with_env(
            lambda: aa.poll_once(
                single_cfg,
                "poller-tok",
                http=edge.http,
                run_harness=lambda a, _e: (
                    captured_legacy.append(list(a))
                    or edge.mark_replied(pid2)
                    or (0, "", "")
                ),
            )
        )
        self.assertEqual(res2, "answered")
        self.assertIn("--ephemeral", captured_legacy[0])
        self.assertIn("codex_session_bypass", logs2)

    def test_tampered_outside_path_in_index_is_rejected_and_never_deleted(self) -> None:
        cfg = self._cfg(resumable={"enabled": True, "storeDir": str(self.store_dir)})
        edge = FakeHubEdge()
        turn_texts: dict[str, tuple[str, list[dict[str, str]]]] = {}
        codex = StatefulFakeCodex(turn_texts=turn_texts)

        # Create Turn 1 normally.
        pid1 = f"turn:{_sha256('tamp-1')[:24]}"
        turn_texts["tamp-1"] = ("DECISION: safe", [])
        edge.enqueue(
            _make_turn_row(
                turn_id="tamp-1",
                post_id=pid1,
                chat_id="chat-tamp",
                text="DECISION: safe",
            )
        )
        res1, _ = self._run_with_env(
            lambda: aa.poll_once(
                cfg,
                "poller-tok",
                http=edge.http,
                run_harness=lambda a, e: edge.mark_replied(pid1) or codex(a, e),
            )
        )
        self.assertEqual(res1, "answered")
        r1 = codex.replies["tamp-1"]

        # Create an outside directory and tamper index.json to point workspacePath at it.
        outside_dir = self.tmp / "outside-sensitive-dir"
        outside_dir.mkdir()
        sentinel = outside_dir / "keep-me.txt"
        sentinel.write_text("must not be touched or deleted", encoding="utf-8")

        index_path = self.store_dir / "index.json"
        idx_data = json.loads(index_path.read_text(encoding="utf-8"))
        for rec in idx_data["sessions"].values():
            rec["workspacePath"] = str(outside_dir)
        index_path.write_text(json.dumps(idx_data), encoding="utf-8")

        # Turn 2 MUST reject the outside path, recover in a fresh contained slot, and keep outside_dir intact!
        pid2 = f"turn:{_sha256('tamp-2')[:24]}"
        conv2 = [
            {"role": "user", "text": "DECISION: safe"},
            {"role": "assistant", "text": r1},
        ]
        turn_texts["tamp-2"] = ("turn 2 after tamper", conv2)
        edge.enqueue(
            _make_turn_row(
                turn_id="tamp-2",
                post_id=pid2,
                chat_id="chat-tamp",
                text="turn 2 after tamper",
                conversation=conv2,
            )
        )
        res2, _ = self._run_with_env(
            lambda: aa.poll_once(
                cfg,
                "poller-tok",
                http=edge.http,
                run_harness=lambda a, e: edge.mark_replied(pid2) or codex(a, e),
            )
        )
        self.assertEqual(res2, "answered")
        self.assertFalse(codex.invocations[-1]["isResume"])
        self.assertEqual(codex.invocations[-1]["sessionState"], "recovered")
        self.assertNotEqual(codex.invocations[-1]["workspace"], str(outside_dir))
        self.assertTrue(sentinel.is_file())

    def test_dot_credentials_json_staged_and_unlinked_on_normal_and_exception_exit(
        self,
    ) -> None:
        dot_secret = "mcp-oauth-dot-credentials-secret-12345"
        plain_secret = "mcp-oauth-plain-credentials-secret-67890"
        (self.ambient_codex / ".credentials.json").write_text(
            json.dumps({"token": dot_secret}), encoding="utf-8"
        )
        (self.ambient_codex / "credentials.json").write_text(
            json.dumps({"token": plain_secret}), encoding="utf-8"
        )
        cfg = self._cfg(
            resumable={"enabled": True, "storeDir": str(self.store_dir)},
            restricted="off",
        )
        entry = {"name": "codex", "provider": "codex"}
        argv = ["codex", "exec", "--sandbox", "read-only", "prompt"]
        persistent_home = self.tmp / "persistent-codex-home"
        persistent_home.mkdir(mode=0o700)
        base_env = {"CODEX_HOME": str(self.ambient_codex), "HOME": str(self.tmp)}

        # Non-restricted mode: copies .credentials.json & credentials.json at 0600,
        # and deletes both (plus auth.json and config.toml) on normal exit.
        with restricted_session.prepare_isolated_run(
            cfg, entry, argv, base_env, None, codex_home_override=persistent_home
        ) as (_run_argv, run_env):
            self.assertEqual(run_env["CODEX_HOME"], str(persistent_home))
            for fname, expected in (
                ("auth.json", self.secret_auth_token),
                (".credentials.json", dot_secret),
                ("credentials.json", plain_secret),
            ):
                p = persistent_home / fname
                self.assertTrue(p.is_file(), f"expected {fname} staged")
                self.assertEqual(stat.S_IMODE(p.stat().st_mode), 0o600)
                self.assertIn(expected, p.read_text(encoding="utf-8"))
        for fname in (
            "auth.json",
            ".credentials.json",
            "credentials.json",
            "config.toml",
        ):
            self.assertFalse(
                (persistent_home / fname).exists(), f"{fname} survived exit"
            )

        # Non-restricted exception exit: still deletes all transient credential files.
        with self.assertRaises(RuntimeError):
            with restricted_session.prepare_isolated_run(
                cfg, entry, argv, base_env, None, codex_home_override=persistent_home
            ):
                self.assertTrue((persistent_home / ".credentials.json").is_file())
                raise RuntimeError("boom during codex run")
        for fname in (
            "auth.json",
            ".credentials.json",
            "credentials.json",
            "config.toml",
        ):
            self.assertFalse(
                (persistent_home / fname).exists(),
                f"{fname} survived exception exit",
            )

        # Restricted mode: NEVER copies ambient .credentials.json or credentials.json,
        # unlinks any pre-existing or runtime-written .credentials.json on both normal & exception exit.
        (persistent_home / ".credentials.json").write_text("stale", encoding="utf-8")
        with self.assertRaises(RuntimeError):
            with restricted_session.prepare_isolated_run(
                cfg,
                entry,
                argv,
                base_env,
                "row-scoped-jwt",
                codex_home_override=persistent_home,
            ):
                self.assertFalse((persistent_home / ".credentials.json").exists())
                self.assertFalse((persistent_home / "credentials.json").exists())
                # Even if Codex writes .credentials.json during the turn, finally unlinks it.
                (persistent_home / ".credentials.json").write_text(
                    "written-by-child", encoding="utf-8"
                )
                raise RuntimeError("restricted boom")
        for fname in (
            "auth.json",
            ".credentials.json",
            "credentials.json",
            "config.toml",
        ):
            self.assertFalse(
                (persistent_home / fname).exists(),
                f"{fname} survived restricted exception exit",
            )

    def test_acked_exit_zero_without_reply_does_not_commit_or_strand_retries(
        self,
    ) -> None:
        def _run_mode(mode: str) -> None:
            store_dir = self.tmp / f"ack-only-{mode}"
            if mode == "single":
                cfg = self._cfg(resumable={"enabled": True, "storeDir": str(store_dir)})
            else:
                cfg = aa.load_config_dict(
                    {
                        "mcpBase": "https://mcp.example.test",
                        "responder": "codex",
                        "tokenCommand": ["printf", "poller-tok"],
                        "workspace": str(self.base_ws),
                        "restrictedSession": "required",
                        "codexResumableSessions": {
                            "enabled": True,
                            "storeDir": str(store_dir),
                        },
                        "harnesses": [
                            {
                                "name": "codex-a",
                                "provider": "codex",
                                "harness": [
                                    "codex",
                                    "exec",
                                    "--skip-git-repo-check",
                                    "--ephemeral",
                                    "--cd",
                                    str(self.base_ws),
                                    "--sandbox",
                                    "read-only",
                                    "Answer the hub chat turn.",
                                ],
                                "allowedToolsFlag": None,
                                "authCheck": False,
                            }
                        ],
                    },
                    base_dir=self.tmp,
                )

            edge = FakeHubEdge()
            pid = f"turn:{_sha256(f'ack-only-{mode}')[:24]}"
            row = _make_turn_row(
                turn_id=f"ack-only-{mode}",
                post_id=pid,
                chat_id=f"chat-ack-{mode}",
                text="check pods",
            )
            turn_texts = {f"ack-only-{mode}": ("check pods", [])}
            codex = StatefulFakeCodex(turn_texts=turn_texts)

            # Attempt 1: keepalive receives 200 {"status": "acked"} (setting claim_state["acked"] = True),
            # then Codex exits 0 WITHOUT posting assistant_reply.
            clock_now = [1_700_000_000.0]
            cfg["heartbeatSeconds"] = 1
            renew_hit = threading.Event()

            class FastTickEvent:
                def __init__(self) -> None:
                    self._ev = threading.Event()

                def is_set(self) -> bool:
                    return self._ev.is_set()

                def set(self) -> None:
                    self._ev.set()

                def wait(self, timeout=None) -> bool:
                    return self._ev.wait(0.01 if timeout else timeout)

            def http_tracking_renew(c, tok, method, path, body=None, timeout=30):
                res = edge.http(c, tok, method, path, body, timeout)
                if path == "/mentions/renew" and res[0] == 200:
                    renew_hit.set()
                return res

            def run_acked_no_reply(argv, env):
                renew_hit.wait(timeout=2.0)
                return codex(argv, env)

            edge.enqueue(dict(row))
            res1, _ = self._run_with_env(
                lambda: aa.poll_once(
                    cfg,
                    "poller-tok",
                    http=http_tracking_renew,
                    run_harness=run_acked_no_reply,
                    clock=lambda: clock_now[0],
                    timer_event_factory=FastTickEvent,
                )
            )
            self.assertTrue(renew_hit.is_set(), f"mode={mode} expected keepalive acked")
            self.assertEqual(res1, "unclaimed", f"mode={mode} should be unclaimed")
            self.assertEqual(len(edge.released_posts), 1)
            self.assertEqual(edge.released_posts[0][0], pid)
            self.assertEqual(
                edge.released_posts[0][1].get("category"), "unclaimed_exit"
            )
            # Slot and completedByBinding must NOT be committed.
            sessions_dir = store_dir / "sessions"
            self.assertEqual(
                list(sessions_dir.iterdir()) if sessions_dir.exists() else [], []
            )
            if (store_dir / "index.json").is_file():
                idx = json.loads((store_dir / "index.json").read_text(encoding="utf-8"))
                self.assertEqual(idx.get("completedByBinding"), {})

            # Attempt 2 (redelivery after unclaimed cooldown): must execute cleanly
            # instead of returning duplicate_turn!
            clock_now[0] += float(aa.DEFAULT_UNCLAIMED_COOLDOWN_SECONDS) + 10.0
            edge.enqueue(dict(row))
            res2, _ = self._run_with_env(
                lambda: aa.poll_once(
                    cfg,
                    "poller-tok",
                    http=edge.http,
                    run_harness=lambda a, e: edge.mark_replied(pid) or codex(a, e),
                    clock=lambda: clock_now[0],
                )
            )
            self.assertEqual(
                res2, "answered", f"mode={mode} retry must execute cleanly"
            )
            self.assertEqual(len(codex.invocations), 2)

        for mode in ("single", "multi"):
            _run_mode(mode)

    def test_cross_chat_expiry_and_lru_eviction_emit_once_tombstone_notices(
        self,
    ) -> None:
        # 1) Cross-chat TTL expiry: Chat B triggers prune removing Chat A -> Chat A gets expired_session once.
        clock_now = [1_700_000_000.0]
        ttl_store_dir = self.tmp / "cross-chat-ttl"
        cfg_ttl = self._cfg(
            resumable={
                "enabled": True,
                "storeDir": str(ttl_store_dir),
                "ttlSeconds": 60,
                "maxSessions": 8,
            }
        )
        edge = FakeHubEdge()
        turn_texts: dict[str, tuple[str, list[dict[str, str]]]] = {}
        codex = StatefulFakeCodex(turn_texts=turn_texts)

        pid_a1 = f"turn:{_sha256('cc-a1')[:24]}"
        turn_texts["cc-a1"] = ("hello A1", [])
        edge.enqueue(
            _make_turn_row(
                turn_id="cc-a1", post_id=pid_a1, chat_id="chat-A", text="hello A1"
            )
        )
        res, _ = self._run_with_env(
            lambda: aa.poll_once(
                cfg_ttl,
                "poller-tok",
                http=edge.http,
                run_harness=lambda a, e: edge.mark_replied(pid_a1) or codex(a, e),
                clock=lambda: clock_now[0],
            )
        )
        self.assertEqual(res, "answered")
        reply_a1 = codex.replies["cc-a1"]

        # Advance past TTL and run Chat B first (which prunes Chat A's expired slot!).
        clock_now[0] += 120.0
        pid_b1 = f"turn:{_sha256('cc-b1')[:24]}"
        turn_texts["cc-b1"] = ("hello B1", [])
        edge.enqueue(
            _make_turn_row(
                turn_id="cc-b1", post_id=pid_b1, chat_id="chat-B", text="hello B1"
            )
        )
        res_b, _ = self._run_with_env(
            lambda: aa.poll_once(
                cfg_ttl,
                "poller-tok",
                http=edge.http,
                run_harness=lambda a, e: edge.mark_replied(pid_b1) or codex(a, e),
                clock=lambda: clock_now[0],
            )
        )
        self.assertEqual(res_b, "answered")
        self.assertEqual(edge.progress_calls, [])

        # Now Chat A returns -> must still receive its expired_session notice ONCE via trusted poller token!
        pid_a2 = f"turn:{_sha256('cc-a2')[:24]}"
        conv_a2 = [
            {"role": "user", "text": "hello A1"},
            {"role": "assistant", "text": reply_a1},
        ]
        turn_texts["cc-a2"] = ("hello A2", conv_a2)
        edge.enqueue(
            _make_turn_row(
                turn_id="cc-a2",
                post_id=pid_a2,
                chat_id="chat-A",
                text="hello A2",
                conversation=conv_a2,
            )
        )
        res_a2, _ = self._run_with_env(
            lambda: aa.poll_once(
                cfg_ttl,
                "poller-tok",
                http=edge.http,
                run_harness=lambda a, e: edge.mark_replied(pid_a2) or codex(a, e),
                clock=lambda: clock_now[0],
            )
        )
        self.assertEqual(res_a2, "answered")
        self.assertEqual(codex.invocations[-1]["sessionState"], "recovered")
        self.assertEqual(len(edge.progress_calls), 1)
        self.assertEqual(edge.progress_calls[0]["token"], "poller-tok")
        self.assertIn("expired", edge.progress_calls[0]["arguments"]["text"].lower())

        # 2) Cross-chat LRU eviction (`maxSessions=1`): Chat B evicts Chat A -> Chat A gets evicted_session once.
        lru_store_dir = self.tmp / "cross-chat-lru"
        cfg_lru = self._cfg(
            resumable={
                "enabled": True,
                "storeDir": str(lru_store_dir),
                "ttlSeconds": 3600,
                "maxSessions": 1,
            }
        )
        edge_lru = FakeHubEdge()
        lru_texts: dict[str, tuple[str, list[dict[str, str]]]] = {}
        lru_codex = StatefulFakeCodex(turn_texts=lru_texts)

        for idx, cid in enumerate(("chat-lru-A", "chat-lru-B"), start=1):
            tid = f"lru-{idx}"
            pid = f"turn:{_sha256(tid)[:24]}"
            lru_texts[tid] = (f"msg {idx}", [])
            edge_lru.enqueue(
                _make_turn_row(turn_id=tid, post_id=pid, chat_id=cid, text=f"msg {idx}")
            )
            clock_now[0] += 5.0
            r_lru, _ = self._run_with_env(
                lambda pid=pid: aa.poll_once(
                    cfg_lru,
                    "poller-tok",
                    http=edge_lru.http,
                    run_harness=lambda a, e, pid=pid: (
                        edge_lru.mark_replied(pid) or lru_codex(a, e)
                    ),
                    clock=lambda: clock_now[0],
                )
            )
            self.assertEqual(r_lru, "answered")

        # Chat A returns after being LRU-evicted by Chat B -> evicted_session notice fires once.
        pid_a_back = f"turn:{_sha256('lru-a-back')[:24]}"
        conv_a_back = [
            {"role": "user", "text": "msg 1"},
            {"role": "assistant", "text": lru_codex.replies["lru-1"]},
        ]
        lru_texts["lru-a-back"] = ("still there?", conv_a_back)
        edge_lru.enqueue(
            _make_turn_row(
                turn_id="lru-a-back",
                post_id=pid_a_back,
                chat_id="chat-lru-A",
                text="still there?",
                conversation=conv_a_back,
            )
        )
        clock_now[0] += 5.0
        r_back, _ = self._run_with_env(
            lambda: aa.poll_once(
                cfg_lru,
                "poller-tok",
                http=edge_lru.http,
                run_harness=lambda a, e: (
                    edge_lru.mark_replied(pid_a_back) or lru_codex(a, e)
                ),
                clock=lambda: clock_now[0],
            )
        )
        self.assertEqual(r_back, "answered")
        self.assertEqual(lru_codex.invocations[-1]["sessionState"], "recovered")
        self.assertEqual(len(edge_lru.progress_calls), 1)
        self.assertEqual(edge_lru.progress_calls[0]["token"], "poller-tok")
        self.assertIn(
            "evicted", edge_lru.progress_calls[0]["arguments"]["text"].lower()
        )

        # Tombstone map stays bounded (<= max(maxSessions * 2, 16)) across many evicted chats.
        for extra in range(3, 25):
            tid = f"lru-extra-{extra}"
            pid = f"turn:{_sha256(tid)[:24]}"
            lru_texts[tid] = (f"extra {extra}", [])
            edge_lru.enqueue(
                _make_turn_row(
                    turn_id=tid,
                    post_id=pid,
                    chat_id=f"chat-lru-{extra}",
                    text=f"extra {extra}",
                )
            )
            clock_now[0] += 5.0
            r_ex, _ = self._run_with_env(
                lambda pid=pid: aa.poll_once(
                    cfg_lru,
                    "poller-tok",
                    http=edge_lru.http,
                    run_harness=lambda a, e, pid=pid: (
                        edge_lru.mark_replied(pid) or lru_codex(a, e)
                    ),
                    clock=lambda: clock_now[0],
                )
            )
            self.assertEqual(r_ex, "answered")
        lru_idx = json.loads((lru_store_dir / "index.json").read_text(encoding="utf-8"))
        self.assertLessEqual(len(lru_idx.get("evictedBindings") or {}), 16)

    def test_resume_failed_uses_fresh_keepalive_poller_token_never_session_token(
        self,
    ) -> None:
        store_dir = self.tmp / "fresh-token-store"
        cfg = self._cfg(resumable={"enabled": True, "storeDir": str(store_dir)})
        edge = FakeHubEdge()
        turn_texts: dict[str, tuple[str, list[dict[str, str]]]] = {}
        codex = StatefulFakeCodex(turn_texts=turn_texts)

        # Turn 1 creates a resumable thread.
        pid1 = f"turn:{_sha256('ft-1')[:24]}"
        turn_texts["ft-1"] = ("remember blue", [])
        edge.enqueue(
            _make_turn_row(
                turn_id="ft-1", post_id=pid1, chat_id="chat-ft", text="remember blue"
            )
        )
        r1, _ = self._run_with_env(
            lambda: aa.poll_once(
                cfg,
                "poller-tok-old",
                http=edge.http,
                run_harness=lambda a, e: edge.mark_replied(pid1) or codex(a, e),
            )
        )
        self.assertEqual(r1, "answered")

        # Turn 2: keepalive refreshes poller token from "poller-tok-old" -> "poller-tok-fresh"
        # mid-run while `codex exec resume` fails; verify BOTH /mentions/renew probe AND
        # /mcp assistant_progress notice use "poller-tok-fresh" (NEVER stale token or session_token)!
        pid2 = f"turn:{_sha256('ft-2')[:24]}"
        conv2 = [
            {"role": "user", "text": "remember blue"},
            {"role": "assistant", "text": codex.replies["ft-1"]},
        ]
        turn_texts["ft-2"] = ("what color?", conv2)
        edge.enqueue(
            _make_turn_row(
                turn_id="ft-2",
                post_id=pid2,
                chat_id="chat-ft",
                text="what color?",
                conversation=conv2,
            )
        )

        renew_tokens_seen: list[str] = []
        refreshed_event = threading.Event()
        token_calls = [0]

        def token_fn() -> str:
            token_calls[0] += 1
            return "poller-tok-fresh"

        def http_with_refresh(c, tok, method, path, body=None, timeout=30):
            if path == "/mentions/renew":
                renew_tokens_seen.append(tok)
                if tok == "poller-tok-old":
                    refreshed_event.set()
                    raise aa.HttpStatusError(
                        "POST /mentions/renew failed (401)",
                        status=401,
                        status_class="401",
                    )
            return edge.http(c, tok, method, path, body, timeout)

        def run_with_resume_fail(argv, env):
            if "resume" in argv:
                # Wait briefly so keepalive triggers the 401 -> token refresh before resume exits 1.
                refreshed_event.wait(timeout=2.0)
                return 1, "", "corrupt local rollout"
            edge.mark_replied(pid2)
            return codex(argv, env)

        cfg["heartbeatSeconds"] = 1

        class FastEvent:
            def __init__(self) -> None:
                self._ev = threading.Event()

            def is_set(self) -> bool:
                return self._ev.is_set()

            def set(self) -> None:
                self._ev.set()

            def wait(self, timeout=None) -> bool:
                return self._ev.wait(0.01 if timeout else timeout)

        r2, _ = self._run_with_env(
            lambda: aa.poll_once(
                cfg,
                "poller-tok-old",
                http=http_with_refresh,
                run_harness=run_with_resume_fail,
                token_fn=token_fn,
                timer_event_factory=FastEvent,
            )
        )
        self.assertEqual(r2, "answered")
        self.assertTrue(refreshed_event.is_set())
        self.assertEqual(len(edge.progress_calls), 1)
        self.assertEqual(edge.progress_calls[0]["token"], "poller-tok-fresh")
        self.assertNotIn("row-jwt-", edge.progress_calls[0]["token"])
        self.assertIn("poller-tok-fresh", renew_tokens_seen)


if __name__ == "__main__":
    unittest.main()
