"""
title: Hub Agents
id: hub_agents
description: In-cluster Hub Agent chat Pipe brokered by the Axle Control API.
version: 0.1.0
"""

from __future__ import annotations

import asyncio
import http.client
import json
import re
import ssl
import threading
import urllib.parse
from collections.abc import AsyncGenerator, Awaitable, Callable
from typing import Any

try:
    from pydantic import BaseModel, Field
except ImportError:  # pragma: no cover - stdlib-only unit test environments

    def Field(default: Any = None, **_kwargs: Any) -> Any:
        return default

    class BaseModel:
        def __init__(self, **kwargs: Any) -> None:
            for cls in reversed(type(self).__mro__):
                for name, value in cls.__dict__.items():
                    if (
                        name.startswith("_")
                        or callable(value)
                        or isinstance(value, (classmethod, staticmethod, property))
                    ):
                        continue
                    setattr(self, name, kwargs.get(name, value))


PIPE_ID = "hub_agents"
PIPE_NAME = "Hub Agents"
DEFAULT_CONTROL_API_URL = "http://control-api.platform.svc.cluster.local:8080"
DEFAULT_DOOR = "openwebui"
DEFAULT_SIGN_IN_URL = "/oauth/oidc/login"

_DEFAULT_MAX_TURN_SECONDS = 600
_DEFAULT_REQUEST_TIMEOUT_SECONDS = 660.0
_DEFAULT_MAX_TEXT_CHARS = 8000
_MAX_IDENTIFIER_CHARS = 512
_PERSONA_RE = re.compile(r"^[a-z][a-z0-9-]{0,40}$")


def _first_non_empty(*values: Any) -> str:
    for value in values:
        if isinstance(value, str):
            trimmed = value.strip()
            if trimmed:
                return trimmed
    return ""


def _extract_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for item in content:
            if isinstance(item, str):
                parts.append(item)
            elif isinstance(item, dict) and item.get("type") == "text":
                text = item.get("text")
                if isinstance(text, str):
                    parts.append(text)
        return "\n".join(parts)
    return ""


def _task_response(task: Any, model_name: str = PIPE_NAME) -> str:
    name = str(task).strip().lower()
    if "title" in name:
        return json.dumps({"title": model_name})
    if "tag" in name:
        return json.dumps({"tags": []})
    if "follow_up" in name or "followup" in name:
        return json.dumps({"follow_ups": []})
    if "query" in name:
        return json.dumps({"queries": []})
    return ""


def _extract_access_token(oauth_token: Any) -> str:
    """Return only the OAuth access token; never read or forward refresh/id tokens."""
    if not isinstance(oauth_token, dict):
        return ""
    token = oauth_token.get("access_token")
    if not isinstance(token, str):
        return ""
    return token.strip()


def _sign_in_prompt(sign_in_url: str, label: str = PIPE_NAME) -> str:
    target = (sign_in_url or DEFAULT_SIGN_IN_URL).strip() or DEFAULT_SIGN_IN_URL
    return (
        "Your Hub Chat sign-in session is missing or expired; "
        f"please [sign in again]({target}) to chat with {label}."
    )


def _parse_personas(personas_json: str) -> list[dict[str, str]]:
    """Parse personas_json valve strictly in memory (zero network calls)."""
    raw = str(personas_json or "").strip()
    if not raw:
        return []
    try:
        parsed = json.loads(raw)
    except ValueError:
        return []
    if not isinstance(parsed, list):
        return []
    seen: set[str] = set()
    out: list[dict[str, str]] = []
    for item in parsed:
        if not isinstance(item, dict):
            continue
        pid = str(item.get("id") or "").strip()
        if not _PERSONA_RE.fullmatch(pid) or pid in seen:
            continue
        seen.add(pid)
        name = _first_non_empty(item.get("name"), pid)[:80]
        out.append({"id": pid, "name": name})
    return out


def _extract_last_user_message(messages: Any, max_text_chars: int) -> tuple[str, str]:
    """Return (text, user_message_id) for the latest user turn."""
    if not isinstance(messages, list):
        return "", ""
    for idx in range(len(messages) - 1, -1, -1):
        msg = messages[idx]
        if isinstance(msg, dict) and msg.get("role") == "user":
            text = _extract_text(msg.get("content"))[:max_text_chars]
            user_msg_id = _first_non_empty(msg.get("id"))
            return text, user_msg_id
    return "", ""


def _resolve_persona_id(model: Any) -> str:
    raw = str(model or "").strip()
    if not raw:
        return ""
    prefix = f"{PIPE_ID}."
    if raw.startswith(prefix):
        raw = raw[len(prefix) :]
    elif "." in raw:
        raw = raw.split(".", 1)[1]
    return raw.strip()


def _format_http_error(
    status: int, payload: dict[str, Any], sign_in_url: str, label: str
) -> str:
    reason = str(payload.get("reason") or "").strip().lower()
    if status == 404:
        return f"Hub Agents chat is currently disabled for {label}."
    if status == 401:
        return _sign_in_prompt(sign_in_url, label)
    if status == 403:
        if reason == "persona":
            return f"{label} is not enabled for Hub Chat."
        return f"Access to {label} was refused for this account."
    if status == 409 or reason == "session_busy":
        return (
            f"{label} is still working on an earlier message in this chat. "
            "Wait for it to finish before sending another message."
        )
    if status == 429:
        if reason == "daily_cap":
            return f"Daily Hub Agent turn limit reached for {label}. Please try again tomorrow."
        return f"Rate limit reached for {label}. Please wait a minute and try again."
    if status == 413:
        return f"The message exceeds the maximum size accepted by {label}."
    if status == 400:
        return f"The message could not be submitted to {label}."
    if status in (502, 503):
        return f"{label} is temporarily unavailable (hub gateway unreachable). Please try again shortly."
    return f"{label} could not process the turn (HTTP {status})."


def _stream_sse_worker(
    url: str,
    headers: dict[str, str],
    payload: dict[str, Any],
    timeout: float,
    cancel_event: threading.Event,
    conn_holder: list[http.client.HTTPConnection],
    emit: Callable[[tuple[str, Any]], None],
) -> None:
    """Stream SSE frames from Control API on a worker thread with immediate abort support."""
    parsed = urllib.parse.urlsplit(url)
    host = parsed.hostname or ""
    port = parsed.port
    path = parsed.path or "/"
    if parsed.query:
        path = f"{path}?{parsed.query}"

    conn: http.client.HTTPConnection | None = None
    try:
        if parsed.scheme == "https":
            conn = http.client.HTTPSConnection(
                host,
                port or 443,
                timeout=timeout,
                context=ssl.create_default_context(),
            )
        else:
            conn = http.client.HTTPConnection(host, port or 80, timeout=timeout)
        conn_holder.append(conn)
        if cancel_event.is_set():
            return
        body_bytes = json.dumps(payload).encode("utf-8")
        req_headers = {**headers, "Content-Length": str(len(body_bytes))}
        conn.request("POST", path, body=body_bytes, headers=req_headers)
        resp = conn.getresponse()
        if resp.status != 200:
            raw = resp.read().decode("utf-8", errors="replace")
            try:
                err_payload = json.loads(raw) if raw.strip() else {}
            except ValueError:
                err_payload = {}
            emit(
                (
                    "http_error",
                    (resp.status, err_payload if isinstance(err_payload, dict) else {}),
                )
            )
            return

        event_name = "message"
        data_lines: list[str] = []
        while not cancel_event.is_set():
            raw_line = resp.readline()
            if not raw_line:
                break
            line = raw_line.decode("utf-8", errors="replace").rstrip("\r\n")
            if not line:
                if data_lines:
                    raw_data = "\n".join(data_lines)
                    try:
                        parsed_data = json.loads(raw_data)
                    except ValueError:
                        parsed_data = {}
                    if isinstance(parsed_data, dict):
                        emit(("sse", (event_name, parsed_data)))
                event_name = "message"
                data_lines = []
                continue
            if line.startswith(":"):
                continue
            if line.startswith("event:"):
                event_name = line[6:].strip() or "message"
            elif line.startswith("data:"):
                data_lines.append(line[5:].lstrip(" "))
        if data_lines and not cancel_event.is_set():
            try:
                parsed_data = json.loads("\n".join(data_lines))
            except ValueError:
                parsed_data = {}
            if isinstance(parsed_data, dict):
                emit(("sse", (event_name, parsed_data)))
    except OSError:
        if not cancel_event.is_set():
            emit(("network_error", None))
    finally:
        if conn is not None:
            try:
                conn.close()
            except OSError:
                # Best-effort cleanup: ignore close-time OS errors when tearing down the connection.
                pass
        emit(("eof", None))


class Pipe:
    """Multi-persona Open WebUI Manifold Pipe for in-cluster Hub Agents."""

    class Valves(BaseModel):
        control_api_url: str = Field(
            default=DEFAULT_CONTROL_API_URL,
            description="In-cluster Axle Control API base URL.",
        )
        door: str = Field(
            default=DEFAULT_DOOR,
            description="Assistant queue door name sent in x-assistant-door.",
        )
        sign_in_url: str = Field(
            default=DEFAULT_SIGN_IN_URL,
            description="Sign-in URL shown when the user's OAuth session is missing or expired.",
        )
        personas_json: str = Field(
            default="[]",
            description="JSON array of allowlisted Hub Agent entries [{id, name}], managed by register-chat-pipe.py.",
        )
        max_turn_seconds: int = Field(
            default=_DEFAULT_MAX_TURN_SECONDS,
            description="Expected upper bound for a hub agent turn (seconds).",
        )
        request_timeout_seconds: float = Field(
            default=_DEFAULT_REQUEST_TIMEOUT_SECONDS,
            description="HTTP socket timeout (seconds) for streaming Control API turns.",
        )
        max_text_chars: int = Field(
            default=_DEFAULT_MAX_TEXT_CHARS,
            description="Maximum characters for user turn text.",
        )

    def __init__(self) -> None:
        self.id = PIPE_ID
        self.name = PIPE_NAME
        self.type = "manifold"
        self.valves = self.Valves()

    def pipes(self) -> list[dict[str, str]]:
        return _parse_personas(self.valves.personas_json)

    async def pipe(
        self,
        body: dict[str, Any],
        __user__: dict[str, Any] | None = None,
        __oauth_token__: dict[str, Any] | None = None,
        __event_emitter__: Callable[[dict[str, Any]], Awaitable[Any]] | None = None,
        __chat_id__: str | None = None,
        __message_id__: str | None = None,
        __task__: Any = None,
        __metadata__: dict[str, Any] | None = None,
    ) -> AsyncGenerator[str, None]:
        meta = __metadata__ if isinstance(__metadata__, dict) else {}
        body_dict = body if isinstance(body, dict) else {}

        # PRD F22: answer Open WebUI background task calls locally with zero calls to control-api.
        task = __task__ if __task__ else meta.get("task")
        if task:
            yield _task_response(task, PIPE_NAME)
            return

        personas = self.pipes()
        by_id = {entry["id"]: entry["name"] for entry in personas}
        persona = _resolve_persona_id(body_dict.get("model"))
        label = by_id.get(persona, persona or PIPE_NAME)

        last_status: str | None = None

        async def emit_status(description: str, *, done: bool = False) -> None:
            nonlocal last_status
            if __event_emitter__ is None:
                return
            if not done and description == last_status:
                return
            last_status = description
            await __event_emitter__(
                {
                    "type": "status",
                    "data": {"description": description, "done": done},
                }
            )

        # PRD F5: require stored OAuth access token; never read or forward refresh/id tokens.
        access_token = _extract_access_token(__oauth_token__)
        if not access_token:
            yield _sign_in_prompt(self.valves.sign_in_url, label)
            return

        if not persona or persona not in by_id:
            await emit_status("hub agent not enabled", done=True)
            yield f"{label} is not enabled for Hub Chat."
            return

        base_url = str(self.valves.control_api_url or "").strip().rstrip("/")
        if not (base_url.startswith("http://") or base_url.startswith("https://")):
            yield f"{PIPE_NAME} is misconfigured: invalid Control API URL."
            return

        text, user_msg_id = _extract_last_user_message(
            body_dict.get("messages"),
            max_text_chars=max(1, int(self.valves.max_text_chars)),
        )
        if not text.strip():
            yield f"Please enter a message to send to {label}."
            return

        conversation_id = _first_non_empty(
            __chat_id__,
            meta.get("chat_id"),
            body_dict.get("chat_id"),
        )[:_MAX_IDENTIFIER_CHARS]
        reply_id = _first_non_empty(
            __message_id__,
            meta.get("message_id"),
            body_dict.get("message_id"),
        )[:_MAX_IDENTIFIER_CHARS]
        message_id = _first_non_empty(
            meta.get("user_message_id"),
            user_msg_id,
            reply_id,
        )[:_MAX_IDENTIFIER_CHARS]

        if not conversation_id or not reply_id:
            yield f"Could not identify this chat message; please retry from a {label} conversation."
            return

        door = str(self.valves.door or DEFAULT_DOOR).strip() or DEFAULT_DOOR
        headers = {
            "Authorization": f"Bearer {access_token}",
            "x-assistant-door": door,
            "Content-Type": "application/json",
            "Accept": "text/event-stream",
        }
        payload = {
            "persona": persona,
            "conversationId": conversation_id,
            "messageId": message_id,
            "replyId": reply_id,
            "text": text,
        }
        timeout = max(5.0, float(self.valves.request_timeout_seconds))
        turn_url = f"{base_url}/api/hub/chat-agents/turns"

        loop = asyncio.get_running_loop()
        queue: asyncio.Queue[tuple[str, Any]] = asyncio.Queue()
        cancel_event = threading.Event()
        conn_holder: list[http.client.HTTPConnection] = []

        def emit_threadsafe(item: tuple[str, Any]) -> None:
            try:
                loop.call_soon_threadsafe(queue.put_nowait, item)
            except RuntimeError:
                # Event loop was already closed during shutdown or generator cancellation.
                pass

        worker = threading.Thread(
            target=_stream_sse_worker,
            args=(
                turn_url,
                headers,
                payload,
                timeout,
                cancel_event,
                conn_holder,
                emit_threadsafe,
            ),
            daemon=True,
        )
        worker.start()
        await emit_status(f"connecting to {label}...", done=False)

        emitted_any_text = False
        try:
            while True:
                kind, data = await queue.get()
                if kind == "eof":
                    break
                if kind == "network_error":
                    await emit_status(
                        "offline — could not reach Control API", done=True
                    )
                    if not emitted_any_text:
                        yield f"Could not reach Control API for {label}. Please try again shortly."
                    return
                if kind == "http_error":
                    status_code, err_payload = data
                    await emit_status("turn not accepted", done=True)
                    yield _format_http_error(
                        status_code, err_payload, self.valves.sign_in_url, label
                    )
                    return
                if kind == "sse":
                    ev_name, ev_data = data
                    if ev_name == "status":
                        phase = str(ev_data.get("phase") or "").strip().lower()
                        tool = str(ev_data.get("tool") or "").strip()
                        if phase == "accepted":
                            await emit_status(f"{label} is thinking...", done=False)
                        elif phase == "tool_start" and tool:
                            await emit_status(
                                f"{label} is running `{tool}`...", done=False
                            )
                        elif phase == "tool_end" and tool:
                            await emit_status(f"{label} finished `{tool}`", done=False)
                    elif ev_name == "delta":
                        chunk = ev_data.get("text")
                        if isinstance(chunk, str) and chunk:
                            emitted_any_text = True
                            yield chunk
                    elif ev_name == "done":
                        final_text = ev_data.get("text")
                        aborted = ev_data.get("aborted") is True
                        if (
                            not emitted_any_text
                            and isinstance(final_text, str)
                            and final_text
                        ):
                            yield final_text
                        await emit_status(
                            f"{label} stopped" if aborted else f"answered by {label}",
                            done=True,
                        )
                        return
                    elif ev_name == "error":
                        code = str(ev_data.get("code") or "error").strip()
                        msg = str(ev_data.get("message") or "").strip()
                        await emit_status(f"{label} error ({code})", done=True)
                        if not emitted_any_text:
                            if code == "timeout":
                                yield f"{label} timed out before completing the turn."
                            else:
                                yield msg or f"{label} failed to complete the turn."
                        return
            await emit_status(f"answered by {label}", done=True)
        finally:
            cancel_event.set()
            for conn in list(conn_holder):
                try:
                    sock = getattr(conn, "sock", None)
                    if sock is not None:
                        sock.close()
                    conn.close()
                except OSError:
                    # Best-effort cleanup: ignore close-time OS errors when aborting or exiting.
                    pass
