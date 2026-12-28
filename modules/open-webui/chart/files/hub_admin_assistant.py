"""
title: Hub Admin Assistant
id: hub_admin_assistant
description: Hub Admin Assistant front-door Pipe backed by the Axle Control API assistant queue.
version: 0.1.0
"""

from __future__ import annotations

import asyncio
import json
import math
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Awaitable, Callable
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


MODEL_ID = "hub_admin_assistant"
MODEL_NAME = "Hub Admin Assistant"
DEFAULT_CONTROL_API_URL = "http://control-api.platform.svc.cluster.local:8080"
DEFAULT_DOOR = "openwebui"
DEFAULT_SIGN_IN_URL = "/oauth/oidc/login"

_DEFAULT_MAX_TEXT_CHARS = 8000
_DEFAULT_MAX_CONVERSATION_MESSAGES = 20
_DEFAULT_MAX_CONVERSATION_CHARS = 32000
_DEFAULT_MAX_QUEUE_SECONDS = 900
_MAX_QUEUE_SECONDS_CEILING = 1800
_DEFAULT_MAX_TURN_SECONDS = 900
_MAX_TURN_SECONDS_CEILING = 3600
_DEFAULT_WAIT_BUFFER_SECONDS = 60
_MAX_WAIT_BUFFER_SECONDS_CEILING = 600
_DEFAULT_POLL_INTERVAL_SECONDS = 2.0
_DEFAULT_REQUEST_TIMEOUT_SECONDS = 30.0
_DEFAULT_AUTO_CONTINUE_MAX_TURNS = 0
_MAX_AUTO_CONTINUE_MAX_TURNS_CEILING = 5
_MAX_IDENTIFIER_CHARS = 512
_CONTINUE_MARKER = "<!-- axle:continue -->"
_SESSION_NOTICE_PREFIX = "Session notice:"
_MAX_SESSION_NOTICES = 4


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


def _task_response(task: Any) -> str:
    name = str(task).strip().lower()
    if "title" in name:
        return json.dumps({"title": MODEL_NAME})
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


def _sign_in_prompt(sign_in_url: str) -> str:
    target = (sign_in_url or DEFAULT_SIGN_IN_URL).strip() or DEFAULT_SIGN_IN_URL
    return (
        "Your Hub Chat sign-in session is missing or expired; "
        f"please [sign in again]({target}) to use {MODEL_NAME}."
    )


def _split_messages_with_clipping(
    messages: Any,
    *,
    max_text_chars: int,
    max_conversation_messages: int,
    max_conversation_chars: int,
) -> tuple[str, str, list[dict[str, str]], dict[str, Any]]:
    """Return (current_text, user_message_id, bounded_history, clipping_info)."""
    empty_clip: dict[str, Any] = {
        "text_clipped": False,
        "original_text_chars": 0,
        "kept_text_chars": 0,
        "history_dropped_messages": 0,
        "history_clipped_messages": 0,
    }
    if not isinstance(messages, list):
        return "", "", [], empty_clip

    last_user_idx = -1
    for idx in range(len(messages) - 1, -1, -1):
        msg = messages[idx]
        if isinstance(msg, dict) and msg.get("role") == "user":
            last_user_idx = idx
            break

    if last_user_idx < 0:
        return "", "", [], empty_clip

    last_msg = messages[last_user_idx]
    raw_current_text = _extract_text(last_msg.get("content"))
    current_text = raw_current_text[:max_text_chars]
    user_msg_id = _first_non_empty(last_msg.get("id"))

    history_entries: list[tuple[str, str, bool]] = []
    for msg in messages[:last_user_idx]:
        if not isinstance(msg, dict):
            continue
        role = msg.get("role")
        if role not in ("user", "assistant"):
            continue
        raw_text = _extract_text(msg.get("content"))
        if not raw_text:
            continue
        clipped_entry = len(raw_text) > max_text_chars
        history_entries.append((role, raw_text[:max_text_chars], clipped_entry))

    dropped_messages = 0
    if max_conversation_messages > 0:
        if len(history_entries) > max_conversation_messages:
            dropped_messages += len(history_entries) - max_conversation_messages
            history_entries = history_entries[-max_conversation_messages:]
    else:
        dropped_messages += len(history_entries)
        history_entries = []

    total_chars = sum(len(item[1]) for item in history_entries)
    while history_entries and total_chars > max_conversation_chars:
        removed = history_entries.pop(0)
        total_chars -= len(removed[1])
        dropped_messages += 1

    history = [{"role": role, "text": text} for role, text, _ in history_entries]
    clipped_history_messages = sum(
        1 for _, _, was_clipped in history_entries if was_clipped
    )

    clipping = {
        "text_clipped": len(raw_current_text) > len(current_text),
        "original_text_chars": len(raw_current_text),
        "kept_text_chars": len(current_text),
        "history_dropped_messages": dropped_messages,
        "history_clipped_messages": clipped_history_messages,
    }
    return current_text, user_msg_id, history, clipping


def _split_messages(
    messages: Any,
    *,
    max_text_chars: int,
    max_conversation_messages: int,
    max_conversation_chars: int,
) -> tuple[str, str, list[dict[str, str]]]:
    """Return (current_text, user_message_id, bounded_history) from Open WebUI messages."""
    current_text, user_msg_id, history, _clipping = _split_messages_with_clipping(
        messages,
        max_text_chars=max_text_chars,
        max_conversation_messages=max_conversation_messages,
        max_conversation_chars=max_conversation_chars,
    )
    return current_text, user_msg_id, history


def _safe_non_neg_int(value: Any) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        return 0
    return value


def _format_clipping_notice(
    pipe_clip: dict[str, Any] | None,
    server_truncation: Any = None,
) -> str:
    """Build a concise user-facing clipping notice from Pipe and Control API metadata."""
    clip = pipe_clip if isinstance(pipe_clip, dict) else {}
    srv = server_truncation if isinstance(server_truncation, dict) else {}

    notes: list[str] = []
    pipe_text_clipped = bool(clip.get("text_clipped"))
    server_text_clipped = bool(srv.get("textTruncated"))
    if pipe_text_clipped:
        kept = _safe_non_neg_int(clip.get("kept_text_chars"))
        orig = _safe_non_neg_int(clip.get("original_text_chars"))
        if kept and orig > kept:
            notes.append(
                f"Your message was clipped to {kept:,} characters (from {orig:,}) at the chat boundary."
            )
        else:
            notes.append("Your message was clipped at the chat boundary.")
    if server_text_clipped:
        if pipe_text_clipped:
            notes.append(
                "Control API further clipped your message to the maximum turn length."
            )
        else:
            notes.append(
                "Your message was clipped to the maximum turn length at the chat boundary."
            )

    dropped = _safe_non_neg_int(
        clip.get("history_dropped_messages")
    ) + _safe_non_neg_int(srv.get("droppedMessages"))
    clipped_hist = max(
        _safe_non_neg_int(clip.get("history_clipped_messages")),
        _safe_non_neg_int(srv.get("clippedHistoryMessages")),
    )
    server_conv_clipped = bool(srv.get("conversationTruncated"))

    if dropped > 0 or clipped_hist > 0 or server_conv_clipped:
        details: list[str] = []
        if dropped > 0:
            details.append(f"{dropped} earlier message(s) omitted")
        if clipped_hist > 0:
            details.append(f"{clipped_hist} earlier message(s) clipped")
        if details:
            notes.append(
                f"Carried-over chat history exceeded the replay window ({'; '.join(details)})."
            )
        else:
            notes.append(
                "Carried-over chat history was clipped at the replay boundary."
            )

    return " ".join(notes)


def _extract_session_notices(poll_data: dict[str, Any]) -> list[str]:
    """Read only server-verified structured `sessionNotices` (never untrusted `progressUpdates`)."""
    notices: list[str] = []
    seen: set[str] = set()
    raw_list = poll_data.get("sessionNotices")
    if isinstance(raw_list, list):
        for item in raw_list:
            cleaned = _clean_progress_text(item)
            if cleaned.startswith(_SESSION_NOTICE_PREFIX) and cleaned not in seen:
                seen.add(cleaned)
                notices.append(cleaned)
                if len(notices) >= _MAX_SESSION_NOTICES:
                    return notices
    return notices


def _merge_notices(existing: list[str], additions: list[str]) -> list[str]:
    merged = list(existing)
    seen = set(merged)
    for item in additions:
        if item and item not in seen:
            seen.add(item)
            merged.append(item)
            if len(merged) >= _MAX_SESSION_NOTICES + 1:
                break
    return merged


def _prepend_notices(body: str, notices: list[str]) -> str:
    if not notices:
        return body
    lines = [f"> **Notice:** {notice}" for notice in notices if notice]
    if not lines:
        return body
    block = "\n\n".join(lines)
    if not body:
        return block
    return f"{block}\n\n{body}"


def _format_undelivered(items: Any) -> str:
    if not isinstance(items, list) or not items:
        return ""
    blocks: list[str] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        reply = item.get("reply")
        if not isinstance(reply, str) or not reply.strip():
            continue
        meta_parts: list[str] = []
        asked_at = item.get("askedAt")
        if isinstance(asked_at, str) and asked_at.strip():
            meta_parts.append(f"asked `{asked_at.strip()}`")
        responder = item.get("responder")
        if isinstance(responder, str) and responder.strip():
            meta_parts.append(f"responder `{responder.strip()}`")
        meta_suffix = f" ({', '.join(meta_parts)})" if meta_parts else ""
        blocks.append(f"**Earlier reply**{meta_suffix}:\n\n{reply.strip()}")
    if not blocks:
        return ""
    return "\n\n---\n\n".join(blocks) + "\n\n---\n\n"


def _format_followups(items: Any) -> str:
    if not isinstance(items, list) or not items:
        return ""
    blocks: list[str] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        summary = item.get("summary")
        if not isinstance(summary, str) or not summary.strip():
            continue
        kind = str(item.get("transitionKind") or "").strip()
        meta_parts: list[str] = []
        if kind:
            meta_parts.append(f"`{kind}`")
        repo = item.get("repo")
        pr_number = item.get("prNumber")
        if (
            isinstance(repo, str)
            and repo.strip()
            and isinstance(pr_number, int)
            and pr_number > 0
        ):
            meta_parts.append(f"`{repo.strip()}#{pr_number}`")
        card_id = item.get("cardId")
        if isinstance(card_id, str) and card_id.strip():
            meta_parts.append(f"card `{card_id.strip()}`")
        meta_suffix = f" ({', '.join(meta_parts)})" if meta_parts else ""
        lines = [f"**Delegated work update**{meta_suffix}:\n\n{summary.strip()}"]
        blocker = item.get("blocker")
        if isinstance(blocker, str) and blocker.strip():
            lines.append(f"- **Blocker:** {blocker.strip()}")
        next_action = item.get("nextAction")
        if isinstance(next_action, str) and next_action.strip():
            lines.append(f"- **Next action:** {next_action.strip()}")
        blocks.append("\n".join(lines))
    if not blocks:
        return ""
    return "\n\n---\n\n".join(blocks) + "\n\n---\n\n"


def _http_json(
    method: str,
    url: str,
    headers: dict[str, str],
    body: dict[str, Any] | None,
    timeout: float,
) -> tuple[int, dict[str, Any]]:
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            parsed = json.loads(raw) if raw.strip() else {}
            return resp.status, parsed if isinstance(parsed, dict) else {}
    except urllib.error.HTTPError as err:
        try:
            raw = err.read().decode("utf-8", errors="replace") if err.fp else ""
        finally:
            err.close()
        try:
            parsed = json.loads(raw) if raw.strip() else {}
        except ValueError:
            parsed = {}
        return err.code, parsed if isinstance(parsed, dict) else {}


def _format_create_error(status: int, payload: dict[str, Any], sign_in_url: str) -> str:
    reason = str(payload.get("reason") or "").strip().lower()
    if status == 404:
        return f"The {MODEL_NAME} chat door is currently disabled."
    if status == 401:
        return _sign_in_prompt(sign_in_url)
    if status == 403:
        return f"Access to {MODEL_NAME} was refused for this account."
    if status == 429:
        if reason == "daily_cap":
            return (
                f"Daily turn limit reached for {MODEL_NAME}. Please try again tomorrow."
            )
        return (
            f"Rate limit reached for {MODEL_NAME}. Please wait a minute and try again."
        )
    if status == 503:
        if reason == "offline":
            return (
                f"{MODEL_NAME} is offline — no responder is currently available. "
                "Your message was not queued."
            )
        if reason == "full":
            return f"The {MODEL_NAME} queue is full. Please try again shortly."
        return f"{MODEL_NAME} is temporarily unavailable. Please try again shortly."
    if status == 400:
        return f"The message could not be submitted to {MODEL_NAME}."
    if status == 413:
        return f"The message exceeds the maximum size accepted by {MODEL_NAME}."
    return f"{MODEL_NAME} could not accept the turn (HTTP {status})."


def _unanswered_notice(turn_id: str) -> str:
    return f"This turn went unanswered after reaching the maximum wait time (turn {turn_id})."


def _format_timeout_with_checkpoint(
    notice: str, *, last_progress: str, responder: str
) -> str:
    if not last_progress:
        return notice
    who = f" (`{responder}`)" if responder else ""
    return (
        f"{notice}\n\n"
        f"**Last reported progress{who}:** {last_progress}\n\n"
        "_Reply **continue** to resume from the last completed step._"
    )


def _extract_continue_marker(reply: str) -> tuple[str, bool]:
    if _CONTINUE_MARKER not in reply:
        return reply, False
    cleaned = reply.replace(_CONTINUE_MARKER, "").rstrip()
    return cleaned, True


def _clamp_auto_continue_turns(raw: Any) -> int:
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        return _DEFAULT_AUTO_CONTINUE_MAX_TURNS
    val = float(raw)
    if not math.isfinite(val):
        return _DEFAULT_AUTO_CONTINUE_MAX_TURNS
    return min(max(0, int(val)), _MAX_AUTO_CONTINUE_MAX_TURNS_CEILING)


def _clean_progress_text(value: Any) -> str:
    if not isinstance(value, str):
        return ""
    cleaned = "".join(
        " " if (ord(ch) < 0x20 or ord(ch) == 0x7F) else ch for ch in value
    )
    return " ".join(cleaned.split())[:500]


def _format_progress_status(responder: str, text: str) -> str:
    if responder:
        return f"online — {responder}: {text}"
    return f"online — {text}"


def _extract_progress_updates(
    poll_data: dict[str, Any],
    *,
    last_seq: int,
) -> tuple[list[tuple[int, str]], int]:
    raw_updates = poll_data.get("progressUpdates")
    if not isinstance(raw_updates, list) or not raw_updates:
        return [], last_seq

    parsed: dict[int, str] = {}
    for item in raw_updates:
        if not isinstance(item, dict):
            continue
        seq = item.get("seq")
        if isinstance(seq, bool) or not isinstance(seq, int) or seq <= 0:
            continue
        text = _clean_progress_text(item.get("text"))
        if not text:
            continue
        parsed[seq] = text

    if not parsed:
        return [], last_seq

    max_seq = max(parsed)
    effective_last_seq = 0 if max_seq < last_seq else last_seq
    ordered = [(seq, parsed[seq]) for seq in sorted(parsed) if seq > effective_last_seq]
    return ordered, max(effective_last_seq, max_seq)


_REFUSED_STATES_OR_REASONS = frozenset({"refused", "rejected", "denied"})
_CANCELLED_STATES_OR_REASONS = frozenset({"cancelled", "canceled"})
_FAILED_STATES_OR_REASONS = frozenset({"failed", "error"})
_UNANSWERED_STATES_OR_REASONS = frozenset(
    {
        "unanswered",
        "expired",
        "lease_expired",
        "max_queue_timeout",
        "max_turn_timeout",
        "timeout",
        "timed_out",
    }
)
_REPLIED_STATES = frozenset({"handled", "replied", ""})
_TERMINAL_NON_REPLY_STATES = (
    _REFUSED_STATES_OR_REASONS
    | _CANCELLED_STATES_OR_REASONS
    | _FAILED_STATES_OR_REASONS
    | _UNANSWERED_STATES_OR_REASONS
)


def _terminal_turn_outcome(
    turn_id: str,
    *,
    state: str,
    closed_reason: str,
    responder: str,
    has_reply: bool = True,
) -> tuple[str, bool, str]:
    """Derive (status_description, include_responder_footer, fallback_body) from terminal turn state."""
    norm_state = state.strip().lower()
    raw_reason = closed_reason.strip()
    norm_reason = raw_reason.lower()
    clean_responder = responder.strip()

    if (
        norm_state in _REFUSED_STATES_OR_REASONS
        or norm_reason in _REFUSED_STATES_OR_REASONS
    ):
        reason_label = raw_reason or norm_state or "refused"
        return (
            f"refused — turn {turn_id} closed ({reason_label})",
            False,
            f"Turn {turn_id} was refused.",
        )

    if (
        norm_state in _CANCELLED_STATES_OR_REASONS
        or norm_reason in _CANCELLED_STATES_OR_REASONS
    ):
        reason_label = raw_reason or norm_state or "cancelled"
        return (
            f"cancelled — turn {turn_id} closed ({reason_label})",
            False,
            f"Turn {turn_id} was cancelled.",
        )

    if (
        norm_state in _FAILED_STATES_OR_REASONS
        or norm_reason in _FAILED_STATES_OR_REASONS
    ):
        reason_label = raw_reason or norm_state or "failed"
        return (
            f"failed — turn {turn_id} closed ({reason_label})",
            False,
            f"Turn {turn_id} failed.",
        )

    if norm_reason == "replied" or (
        has_reply and not norm_reason and norm_state in _REPLIED_STATES
    ):
        if clean_responder:
            return (
                f"replied — answered by {clean_responder}",
                has_reply,
                f"Turn {turn_id} was closed (replied).",
            )
        if norm_reason == "replied":
            return (
                f"replied — turn {turn_id} closed",
                False,
                f"Turn {turn_id} was closed (replied).",
            )
        return (
            "replied — reply received",
            False,
            f"Turn {turn_id} was closed (replied).",
        )

    reason_label = raw_reason or norm_state or "unanswered"
    return (
        f"unanswered — turn {turn_id} closed ({reason_label})",
        False,
        _unanswered_notice(turn_id),
    )


def _bounded_budget_value(raw: Any, *, ceiling: float) -> float | None:
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        return None
    val = float(raw)
    if not math.isfinite(val) or val <= 0.0:
        return None
    return min(val, ceiling)


def _clamp_valve_seconds(raw: Any, *, default: float, ceiling: float) -> float:
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        return default
    val = float(raw)
    if not math.isfinite(val):
        return default
    return min(max(0.0, val), ceiling)


def _compute_wait_budget(valves: Any, created: dict[str, Any] | None) -> float:
    """Compute bounded Pipe polling budget aligned with Control API turn limits."""
    queue_seconds = _clamp_valve_seconds(
        valves.max_queue_seconds,
        default=float(_DEFAULT_MAX_QUEUE_SECONDS),
        ceiling=float(_MAX_QUEUE_SECONDS_CEILING),
    )
    turn_seconds = _clamp_valve_seconds(
        valves.max_turn_seconds,
        default=float(_DEFAULT_MAX_TURN_SECONDS),
        ceiling=float(_MAX_TURN_SECONDS_CEILING),
    )
    wait_buffer = _clamp_valve_seconds(
        valves.wait_buffer_seconds,
        default=float(_DEFAULT_WAIT_BUFFER_SECONDS),
        ceiling=float(_MAX_WAIT_BUFFER_SECONDS_CEILING),
    )

    server_limits = created.get("limits") if isinstance(created, dict) else None
    if isinstance(server_limits, dict):
        server_queue = _bounded_budget_value(
            server_limits.get("maxQueueSeconds"),
            ceiling=float(_MAX_QUEUE_SECONDS_CEILING),
        )
        if server_queue is not None and queue_seconds > 0.0:
            queue_seconds = max(queue_seconds, server_queue)
        server_turn = _bounded_budget_value(
            server_limits.get("maxTurnSeconds"),
            ceiling=float(_MAX_TURN_SECONDS_CEILING),
        )
        if server_turn is not None and turn_seconds > 0.0:
            turn_seconds = max(turn_seconds, server_turn)

    return queue_seconds + turn_seconds + wait_buffer


class Pipe:
    """Single-model Open WebUI Pipe for Hub Admin Assistant."""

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
        max_queue_seconds: int = Field(
            default=_DEFAULT_MAX_QUEUE_SECONDS,
            description=(
                "Server unclaimed queue timeout (seconds, default 900, opt-in max 1800), "
                "used to bound Pipe waiting."
            ),
        )
        max_turn_seconds: int = Field(
            default=_DEFAULT_MAX_TURN_SECONDS,
            description=(
                "Server claimed turn timeout (seconds, default 900, opt-in max 3600), "
                "used to bound Pipe waiting."
            ),
        )
        wait_buffer_seconds: int = Field(
            default=_DEFAULT_WAIT_BUFFER_SECONDS,
            description="Extra seconds (0..600) to wait past max_queue_seconds + max_turn_seconds.",
        )
        poll_interval_seconds: float = Field(
            default=_DEFAULT_POLL_INTERVAL_SECONDS,
            description="Seconds between stored-reply poll requests.",
        )
        request_timeout_seconds: float = Field(
            default=_DEFAULT_REQUEST_TIMEOUT_SECONDS,
            description="HTTP timeout (seconds) for each Control API request.",
        )
        max_text_chars: int = Field(
            default=_DEFAULT_MAX_TEXT_CHARS,
            description="Maximum characters for turn text and each history entry (PRD 8.1).",
        )
        max_conversation_messages: int = Field(
            default=_DEFAULT_MAX_CONVERSATION_MESSAGES,
            description="Maximum earlier messages sent with a turn (PRD 8.1).",
        )
        max_conversation_chars: int = Field(
            default=_DEFAULT_MAX_CONVERSATION_CHARS,
            description="Maximum total characters across earlier messages (PRD 8.1).",
        )
        auto_continue_max_turns: int = Field(
            default=_DEFAULT_AUTO_CONTINUE_MAX_TURNS,
            description=(
                "Maximum automatic continuation turns (0..5, default 0 opt-in) when a "
                "responder emits a checkpoint continuation marker."
            ),
        )

    def __init__(self) -> None:
        self.id = MODEL_ID
        self.name = MODEL_NAME
        self.type = "pipe"
        self.valves = self.Valves()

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
    ) -> str:
        meta = __metadata__ if isinstance(__metadata__, dict) else {}

        # PRD F22: Open WebUI background task calls (title, tags, follow-up, query, etc.)
        # are answered directly inside the Pipe with zero calls to control-api.
        task = __task__ if __task__ else meta.get("task")
        if task:
            return _task_response(task)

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

        # PRD F5: require a stored OAuth access token; never send a refresh token anywhere.
        access_token = _extract_access_token(__oauth_token__)
        if not access_token:
            return _sign_in_prompt(self.valves.sign_in_url)

        base_url = str(self.valves.control_api_url or "").strip().rstrip("/")
        if not (base_url.startswith("http://") or base_url.startswith("https://")):
            return f"{MODEL_NAME} is misconfigured: invalid Control API URL."

        body_dict = body if isinstance(body, dict) else {}
        text, user_msg_id, conversation, pipe_clipping = _split_messages_with_clipping(
            body_dict.get("messages"),
            max_text_chars=max(1, int(self.valves.max_text_chars)),
            max_conversation_messages=max(
                0, int(self.valves.max_conversation_messages)
            ),
            max_conversation_chars=max(0, int(self.valves.max_conversation_chars)),
        )
        if not text.strip():
            return "Please enter a message to send to Hub Admin Assistant."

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
            return (
                "Could not identify this chat message; "
                f"please retry from a {MODEL_NAME} conversation."
            )

        turn_payload: dict[str, Any] = {
            "conversationId": conversation_id,
            "messageId": message_id,
            "replyId": reply_id,
            "text": text,
            "conversation": conversation,
        }
        if isinstance(__user__, dict):
            door_user_id = _first_non_empty(__user__.get("id"))[:_MAX_IDENTIFIER_CHARS]
            if door_user_id:
                turn_payload["doorUserId"] = door_user_id
            display = _first_non_empty(__user__.get("name"), __user__.get("email"))[
                :_MAX_IDENTIFIER_CHARS
            ]
            if display:
                turn_payload["display"] = display

        door = str(self.valves.door or DEFAULT_DOOR).strip() or DEFAULT_DOOR
        create_headers = {
            "Authorization": f"Bearer {access_token}",
            "x-assistant-door": door,
            "Content-Type": "application/json",
            "Accept": "application/json",
        }
        timeout = max(1.0, float(self.valves.request_timeout_seconds))
        max_hops = _clamp_auto_continue_turns(self.valves.auto_continue_max_turns)
        max_text_chars = max(1, int(self.valves.max_text_chars))
        max_conv_msgs = max(0, int(self.valves.max_conversation_messages))
        max_conv_chars = max(0, int(self.valves.max_conversation_chars))
        parts: list[str] = []
        undelivered_prefix = ""
        latest_step_text = ""
        turn_notices: list[str] = []

        def render_final() -> str:
            body_joined = "\n\n---\n\n".join(parts)
            return f"{undelivered_prefix}{_prepend_notices(body_joined, turn_notices)}"

        for hop in range(max_hops + 1):
            if hop == 0:
                hop_reply_id = reply_id
                hop_text = text
                hop_conversation = conversation
            else:
                hop_reply_id = f"{reply_id}:cont:{hop}"[:_MAX_IDENTIFIER_CHARS]
                hop_text = "Continue from the previous checkpoint and complete the remaining steps."
                hop_conversation = list(conversation)
                hop_conversation.append({"role": "user", "text": text[:max_text_chars]})
                hop_conversation.append(
                    {"role": "assistant", "text": latest_step_text[:max_text_chars]}
                )
                if max_conv_msgs > 0:
                    hop_conversation = hop_conversation[-max_conv_msgs:]
                else:
                    hop_conversation = []
                total_chars = sum(len(item["text"]) for item in hop_conversation)
                while hop_conversation and total_chars > max_conv_chars:
                    removed = hop_conversation.pop(0)
                    total_chars -= len(removed["text"])

            hop_payload = dict(turn_payload)
            hop_payload["replyId"] = hop_reply_id
            hop_payload["text"] = hop_text
            hop_payload["conversation"] = hop_conversation

            try:
                status_code, created = await asyncio.to_thread(
                    _http_json,
                    "POST",
                    f"{base_url}/api/hub/assistant/turns",
                    create_headers,
                    hop_payload,
                    timeout,
                )
            except OSError:
                await emit_status("offline — could not reach Control API", done=True)
                err_msg = f"Could not reach Control API for {MODEL_NAME}. Please try again shortly."
                if parts:
                    parts.append(err_msg)
                    return render_final()
                return err_msg

            if status_code != 200:
                reason = str(created.get("reason") or "").strip().lower()
                if status_code == 503 and reason == "offline":
                    await emit_status("offline — no responder available", done=True)
                elif status_code == 403:
                    await emit_status("refused — access denied", done=True)
                else:
                    await emit_status("turn not accepted", done=True)
                err_msg = _format_create_error(
                    status_code, created, self.valves.sign_in_url
                )
                if parts:
                    parts.append(err_msg)
                    return render_final()
                return err_msg

            turn_id = str(created.get("turnId") or "").strip()
            initial_state = str(created.get("state") or "queued").strip().lower()
            handle = str(created.get("handle") or "").strip()
            if hop == 0:
                undelivered_prefix = _format_undelivered(
                    created.get("undelivered")
                ) + _format_followups(created.get("followups"))
                clip_notice = _format_clipping_notice(
                    pipe_clipping, created.get("truncation")
                )
                if clip_notice:
                    turn_notices = _merge_notices(turn_notices, [clip_notice])
                    await emit_status(f"online — notice: {clip_notice}", done=False)

            if not turn_id:
                await emit_status("turn response invalid", done=True)
                parts.append(f"{MODEL_NAME} returned an invalid turn response.")
                return render_final()

            # Idempotent repeat for the same (conversationId, replyId): server does not reissue handle.
            if not handle:
                await emit_status(
                    f"online — turn {turn_id} already {initial_state}", done=True
                )
                parts.append(
                    f"This message was already submitted "
                    f"(turn `{turn_id}`, state: `{initial_state}`)."
                )
                return render_final()

            if initial_state == "busy":
                await emit_status(
                    "busy — all responders are working; your turn is queued", done=False
                )
            else:
                await emit_status(
                    "online — turn queued, waiting for a responder", done=False
                )

            wait_budget = _compute_wait_budget(self.valves, created)
            poll_interval = max(0.01, float(self.valves.poll_interval_seconds))
            deadline = time.monotonic() + wait_budget
            read_url = f"{base_url}/api/hub/assistant/turns/{urllib.parse.quote(turn_id, safe='')}"
            read_headers = {
                "x-assistant-turn-handle": handle,
                "Accept": "application/json",
            }

            last_progress_seq = 0
            last_progress_responder = ""
            last_progress = ""
            last_responder = ""
            emitted_session_notices: set[str] = set()

            while True:
                try:
                    poll_status, poll_data = await asyncio.to_thread(
                        _http_json,
                        "GET",
                        read_url,
                        read_headers,
                        None,
                        timeout,
                    )
                except OSError:
                    poll_status, poll_data = 503, {}

                if poll_status == 200:
                    reply = poll_data.get("reply")
                    responder = str(poll_data.get("responder") or "").strip()
                    state = str(poll_data.get("state") or "").strip().lower()
                    progress = _clean_progress_text(poll_data.get("progress"))
                    raw_closed_reason = poll_data.get("closedReason")
                    closed_reason = (
                        raw_closed_reason.strip()
                        if isinstance(raw_closed_reason, str)
                        else ""
                    )
                    if responder:
                        last_responder = responder
                    if progress:
                        last_progress = progress
                    if (
                        responder
                        and last_progress_responder
                        and responder != last_progress_responder
                    ):
                        last_progress_seq = 0
                    new_progress_updates, last_progress_seq = _extract_progress_updates(
                        poll_data, last_seq=last_progress_seq
                    )
                    if new_progress_updates:
                        last_progress = new_progress_updates[-1][1]
                        if responder:
                            last_progress_responder = responder
                    poll_session_notices = _extract_session_notices(poll_data)
                    if poll_session_notices:
                        turn_notices = _merge_notices(
                            turn_notices, poll_session_notices
                        )

                    if isinstance(reply, str):
                        for _seq, prog_text in new_progress_updates:
                            await emit_status(
                                _format_progress_status(responder, prog_text),
                                done=False,
                            )
                        for sn in poll_session_notices:
                            if sn not in emitted_session_notices:
                                emitted_session_notices.add(sn)
                                await emit_status(
                                    _format_progress_status(responder, sn),
                                    done=False,
                                )
                        status_desc, include_footer, fallback_body = (
                            _terminal_turn_outcome(
                                turn_id,
                                state=state,
                                closed_reason=closed_reason,
                                responder=responder,
                                has_reply=True,
                            )
                        )
                        if status_desc.startswith("unanswered"):
                            await emit_status(status_desc, done=True)
                            body_text = reply if reply.strip() else fallback_body
                            parts.append(
                                _format_timeout_with_checkpoint(
                                    body_text,
                                    last_progress=last_progress,
                                    responder=last_responder,
                                )
                            )
                            return render_final()

                        if status_desc.startswith("replied"):
                            cleaned_reply, should_continue = _extract_continue_marker(
                                reply
                            )
                            if should_continue and hop < max_hops:
                                await emit_status(
                                    f"online — step {hop + 1} complete, continuing...",
                                    done=False,
                                )
                                parts.append(cleaned_reply)
                                latest_step_text = cleaned_reply
                                break
                            await emit_status(status_desc, done=True)
                            if include_footer:
                                parts.append(
                                    f"{cleaned_reply}\n\n_Answered by `{responder}`_"
                                )
                            else:
                                parts.append(cleaned_reply)
                            return render_final()

                        await emit_status(status_desc, done=True)
                        if not reply.strip():
                            parts.append(fallback_body)
                        else:
                            parts.append(reply)
                        return render_final()

                    if state in _TERMINAL_NON_REPLY_STATES or closed_reason:
                        for sn in poll_session_notices:
                            if sn not in emitted_session_notices:
                                emitted_session_notices.add(sn)
                                await emit_status(
                                    _format_progress_status(responder, sn),
                                    done=False,
                                )
                        status_desc, _include_footer, fallback_body = (
                            _terminal_turn_outcome(
                                turn_id,
                                state=state,
                                closed_reason=closed_reason,
                                responder=responder,
                                has_reply=False,
                            )
                        )
                        await emit_status(status_desc, done=True)
                        if status_desc.startswith("unanswered"):
                            parts.append(
                                _format_timeout_with_checkpoint(
                                    fallback_body,
                                    last_progress=last_progress,
                                    responder=last_responder,
                                )
                            )
                        else:
                            parts.append(fallback_body)
                        return render_final()

                    emitted_poll_update = False
                    for _seq, prog_text in new_progress_updates:
                        emitted_poll_update = True
                        await emit_status(
                            _format_progress_status(responder, prog_text),
                            done=False,
                        )
                    for sn in poll_session_notices:
                        if sn not in emitted_session_notices:
                            emitted_session_notices.add(sn)
                            emitted_poll_update = True
                            await emit_status(
                                _format_progress_status(responder, sn),
                                done=False,
                            )
                    if emitted_poll_update:
                        pass
                    elif state == "acked" and responder:
                        if progress:
                            await emit_status(
                                _format_progress_status(responder, progress), done=False
                            )
                        elif last_progress_seq == 0:
                            await emit_status(
                                f"online — {responder} is working on your turn",
                                done=False,
                            )
                    elif state == "waking" and responder:
                        if progress:
                            await emit_status(
                                _format_progress_status(responder, progress), done=False
                            )
                        elif last_progress_seq == 0:
                            await emit_status(
                                f"online — waking responder {responder}", done=False
                            )
                    elif initial_state == "busy":
                        await emit_status(
                            "busy — all responders are working; your turn is queued",
                            done=False,
                        )
                    else:
                        await emit_status(
                            "online — turn queued, waiting for a responder", done=False
                        )
                elif poll_status == 403:
                    await emit_status(
                        f"refused — turn {turn_id} access refused", done=True
                    )
                    parts.append(f"Turn {turn_id} access was refused.")
                    return render_final()
                elif poll_status == 404:
                    await emit_status(
                        f"unanswered — turn {turn_id} is no longer available", done=True
                    )
                    parts.append(
                        _format_timeout_with_checkpoint(
                            _unanswered_notice(turn_id),
                            last_progress=last_progress,
                            responder=last_responder,
                        )
                    )
                    return render_final()

                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    await emit_status(
                        f"unanswered — timed out waiting for turn {turn_id}", done=True
                    )
                    parts.append(
                        _format_timeout_with_checkpoint(
                            _unanswered_notice(turn_id),
                            last_progress=last_progress,
                            responder=last_responder,
                        )
                    )
                    return render_final()
                await asyncio.sleep(min(poll_interval, remaining))

        return render_final()
