"""Pure lineage model for auto-continue hops and resumable sessions (issue #2656).

An auto-continue hop sends a synthetic continuation text instead of the admin's
own message. The strict linear-continuation rule then sees a previous input that
is not in the saved transcript and isolates the turn as a chat fork. This module
models the lineage of a conversation across hops so a caller can tell a hop, the
admin's next message, and a real fork apart. It also accumulates checkpoints
across hops and classifies a reply's continuation state.

Staged integration contract (issue #2656):
- Batch 1 (this PR, unwired): pure, side-effect-free lineage, checkpoint
  carryover, and continuation-classification primitives in a standalone module.
  No existing production file is modified and defaults remain unchanged
  (``codexResumableSessions.enabled = false``, ``auto_continue_max_turns = 0``).
- Follow-up poller / ``codex_sessions`` wiring (not yet wired): delegate
  ``codex_sessions.is_linear_continuation``'s history-tail check to
  ``is_linear_history`` as the single source of truth for no-hop linear
  continuation, persist ``LineageState`` per binding in the resumable session
  store, classify incoming turns with ``classify_lineage``, and keep hops
  (``hop-continued``) and post-hop turns (``resumed``) on the active thread
  while isolating ``forked`` turns.
- Follow-up Open WebUI Pipe wiring (not yet wired): update
  ``modules/open-webui/functions/hub_admin_assistant.py`` (and its chart copy
  under ``modules/open-webui/chart/files/hub_admin_assistant.py``) to adopt
  ``CONTINUE_MARKER``, ``HOP_TEXT``, ``HOP_REPLY_ID_RE``,
  ``classify_continuation``, ``record_checkpoint``, and ``carry_checkpoints`` so
  quoted markers do not trigger hops, typed states take precedence over legacy
  markers, and checkpoints carry across bounded hops.

The module is side-effect free: no I/O, no clock, no global mutable state, and it
never mutates its inputs. It is not wired into the poller, ``codex_sessions``, or
the Pipe in this batch.
"""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass, replace

CONTINUE_MARKER = "<!-- axle:continue -->"
HOP_TEXT = "Continue from the previous checkpoint and complete the remaining steps."
HOP_REPLY_ID_RE = re.compile(r"^(?P<root>.+):cont:(?P<hop>[1-9][0-9]*)$")
TYPED_STATES = ("continue", "waiting_approval", "waiting_background", "done")

CHECKPOINT_SEPARATOR = "\n\n"
CHECKPOINTS_OMITTED_NOTE = "[earlier checkpoints omitted]"

_HISTORY_ENTRY_RE = re.compile(r"^(u|a):[0-9a-f]{16}$")
_FENCE_OPEN_RE = re.compile(r"^ {0,3}(?P<fence>`{3,}|~{3,})")
_BLANK_LINE_RE = re.compile(r"\r?\n[ \t]*\r?\n")
_BACKTICK_RUN_RE = re.compile(r"`+")
_INLINE_TOKEN_RE = re.compile(r"\\[\\`]|`+")


def _history_hash(prefix: str, role: str, text: str) -> str:
    digest = hashlib.sha256(f"{role}\0{text}".encode()).hexdigest()
    return f"{prefix}:{digest[:16]}"


def input_history_hash(text: str) -> str:
    """Return the history entry of a user message: ``u:`` plus 16 hex characters."""
    return _history_hash("u", "user", text)


def assistant_history_hash(text: str) -> str:
    """Return the history entry of an assistant message: ``a:`` plus 16 hex."""
    return _history_hash("a", "assistant", text)


_HOP_INPUT_ENTRY = input_history_hash(HOP_TEXT)


def parse_hop_reply_id(reply_id: str) -> tuple[str, int] | None:
    """Return ``(root, hop)`` for ``<root>:cont:<n>`` with ``n >= 1``, else None."""
    if not isinstance(reply_id, str):
        return None
    match = HOP_REPLY_ID_RE.fullmatch(reply_id)
    if match is None:
        return None
    return match.group("root"), int(match.group("hop"))


def is_hop_turn(reply_id: str, text: str) -> bool:
    """Return True only for a hop reply id that carries the synthetic hop text."""
    return parse_hop_reply_id(reply_id) is not None and text == HOP_TEXT


@dataclass(frozen=True)
class LineageState:
    """Lineage of one chain: an admin message plus the hops that follow it.

    ``last_user_hash`` is the 16-hex digest of the admin's own message that
    started the chain (no ``u:`` prefix). ``prior_history`` is the history before
    that message.
    """

    binding_key: str
    root_reply_id: str
    last_user_hash: str
    prior_history: tuple[str, ...]
    hop_count: int
    checkpoints: tuple[str, ...]


def start_lineage(
    binding_key: str,
    reply_id: str,
    user_text: str,
    history_hashes: list[str] | tuple[str, ...],
) -> LineageState:
    """Start a new chain from the admin's message ``user_text``."""
    return LineageState(
        binding_key=binding_key,
        root_reply_id=reply_id,
        last_user_hash=input_history_hash(user_text)[2:],
        prior_history=tuple(history_hashes),
        hop_count=0,
        checkpoints=(),
    )


def _malformed_reason(turn: object) -> str | None:
    if not isinstance(turn, dict):
        return "malformed-turn"
    for field in ("bindingKey", "replyId"):
        value = turn.get(field)
        if not isinstance(value, str) or not value:
            return f"malformed-{field}"
    if not isinstance(turn.get("text"), str):
        return "malformed-text"
    history = turn.get("historyHashes")
    if not isinstance(history, list):
        return "malformed-history"
    for entry in history:
        if not isinstance(entry, str) or _HISTORY_ENTRY_RE.fullmatch(entry) is None:
            return "malformed-history"
    if "conversationTruncated" in turn and not isinstance(
        turn["conversationTruncated"], bool
    ):
        return "malformed-conversationTruncated"
    return None


def _prefix_matches(
    prefix: tuple[str, ...], prior_history: tuple[str, ...], truncated: bool
) -> bool:
    """Apply the tail rule of the linear-continuation check to ``prefix``."""
    if not prior_history:
        return not prefix
    if len(prefix) > len(prior_history):
        return False
    if not prefix:
        return truncated
    return prior_history[-len(prefix) :] == prefix


def _chain_tail_ok(
    history: tuple[str, ...], state: LineageState, truncated: bool
) -> bool:
    """Decide whether ``history`` ends with the chain's message and its replies.

    This one rule serves a hop and the admin's next message after hops. The
    anchor is the latest occurrence of the chain's user entry. Starting from
    the anchor, the tail must follow user/assistant sequencing: the chain's
    user entry followed by one or more ``a:`` entries, optionally followed by
    up to ``state.hop_count`` saved synthetic hop turns, each consisting of
    ``u:<HOP_TEXT>`` followed by one or more ``a:`` entries. Any unanswered
    user entry, consecutive user entries without an assistant reply between
    them, extra saved hop beyond ``state.hop_count``, or other user entry
    means the history is divergent. The entries before the anchor must pass
    the prefix rule against ``prior_history``.

    When the admin's own message equals the hop text, a saved hop input has the
    same entry as the chain's message. Then each matching entry in the valid
    tail is tried as the anchor, under the same checks.
    """
    user_entry = f"u:{state.last_user_hash}"
    has_assistant_after = False
    saved_hops = 0
    for index in range(len(history) - 1, -1, -1):
        entry = history[index]
        if entry.startswith("a:"):
            has_assistant_after = True
            continue
        if not has_assistant_after:
            return False
        if entry == user_entry and _prefix_matches(
            history[:index], state.prior_history, truncated
        ):
            return True
        if entry != _HOP_INPUT_ENTRY or saved_hops >= state.hop_count:
            return False
        saved_hops += 1
        has_assistant_after = False
    return False


def is_linear_history(
    history: list[str] | tuple[str, ...],
    last_user_hash: str,
    prior_history: list[str] | tuple[str, ...],
    *,
    truncated: bool = False,
) -> bool:
    """Return True iff ``history`` is a strict linear continuation with no hops.

    Pure no-hop linear-continuation rule used by ``classify_lineage`` (when
    ``hop_count == 0``), matching ``codex_sessions.is_linear_continuation`` so
    follow-up wiring can delegate to a single implementation. Fails closed on
    invalid input types and never mutates its inputs.
    """
    if not isinstance(history, (list, tuple)) or not isinstance(
        prior_history, (list, tuple)
    ):
        return False
    if not isinstance(last_user_hash, str) or len(last_user_hash) < 16:
        return False
    if not isinstance(truncated, bool):
        return False
    if len(history) < 2:
        return False
    if history[-2] != f"u:{last_user_hash[:16]}":
        return False
    if not isinstance(history[-1], str) or not history[-1].startswith("a:"):
        return False
    return _prefix_matches(tuple(history[:-2]), tuple(prior_history), truncated)


def _decision(decision: str, reason: str, next_state: LineageState | None) -> dict:
    return {"decision": decision, "reason": reason, "next_state": next_state}


def classify_lineage(state: LineageState | None, turn: dict) -> dict:
    """Classify an incoming turn against the stored lineage.

    Returns ``{"decision", "reason", "next_state"}``. ``decision`` is one of
    ``started``, ``resumed``, ``hop-continued``, ``forked``, or ``rejected``. An
    orphan hop turn with ``state is None`` is rejected with ``reason="orphan-hop"``
    and ``next_state=None``. On ``forked`` and ``rejected`` the ``next_state`` is
    the input ``state``.
    """
    reason = _malformed_reason(turn)
    if reason is not None:
        return _decision("rejected", reason, state)
    if state is not None and not isinstance(state, LineageState):
        return _decision("rejected", "malformed-state", state)

    binding_key = turn["bindingKey"]
    reply_id = turn["replyId"]
    text = turn["text"]
    history = tuple(turn["historyHashes"])
    truncated = turn.get("conversationTruncated", False)

    if state is None:
        if is_hop_turn(reply_id, text):
            return _decision("rejected", "orphan-hop", state)
        return _decision(
            "started",
            "no-lineage",
            start_lineage(binding_key, reply_id, text, history),
        )
    if binding_key != state.binding_key:
        return _decision("rejected", "binding-mismatch", state)

    if is_hop_turn(reply_id, text):
        root, hop = parse_hop_reply_id(reply_id)
        if root != state.root_reply_id:
            return _decision("forked", "hop-root-mismatch", state)
        if hop != state.hop_count + 1:
            return _decision("forked", "hop-out-of-sequence", state)
        if not _chain_tail_ok(history, state, truncated):
            return _decision("forked", "hop-history-mismatch", state)
        return _decision(
            "hop-continued", "hop-in-sequence", replace(state, hop_count=hop)
        )

    if state.hop_count > 0:
        matched = _chain_tail_ok(history, state, truncated)
        match_reason = "continuation-after-hops"
    else:
        matched = is_linear_history(
            history, state.last_user_hash, state.prior_history, truncated=truncated
        )
        match_reason = "linear-continuation"
    if not matched:
        return _decision("forked", "history-diverged", state)
    return _decision(
        "resumed", match_reason, start_lineage(binding_key, reply_id, text, history)
    )


def record_checkpoint(state: LineageState, checkpoint_text: str) -> LineageState:
    """Append a checkpoint unless it is empty or repeats the last one."""
    if not isinstance(checkpoint_text, str) or not checkpoint_text.strip():
        return state
    if state.checkpoints and state.checkpoints[-1] == checkpoint_text:
        return state
    return replace(state, checkpoints=(*state.checkpoints, checkpoint_text))


def carry_checkpoints(state: LineageState, *, max_chars: int) -> str:
    """Join the recorded checkpoints in order, bounded by ``max_chars``.

    Over the bound, the most recent whole checkpoints that fit are kept behind an
    omission note. A checkpoint is cut only when the most recent one alone exceeds
    ``max_chars``; then its tail is kept. When the note itself does not fit, it is
    left out rather than cutting a checkpoint that fits. A bound of zero or less
    yields an empty string.
    """
    checkpoints = state.checkpoints
    if not checkpoints or isinstance(max_chars, bool) or not isinstance(max_chars, int):
        return ""
    if max_chars <= 0:
        return ""
    joined = CHECKPOINT_SEPARATOR.join(checkpoints)
    if len(joined) <= max_chars:
        return joined

    separator_len = len(CHECKPOINT_SEPARATOR)
    kept: list[str] = []
    used = len(CHECKPOINTS_OMITTED_NOTE)
    for checkpoint in reversed(checkpoints):
        cost = separator_len + len(checkpoint)
        if used + cost > max_chars:
            break
        kept.append(checkpoint)
        used += cost
    if kept:
        return CHECKPOINT_SEPARATOR.join([CHECKPOINTS_OMITTED_NOTE, *reversed(kept)])

    latest = checkpoints[-1]
    if len(latest) <= max_chars:
        return latest
    budget = max_chars - len(CHECKPOINTS_OMITTED_NOTE) - separator_len
    if budget <= 0:
        return latest[-max_chars:]
    return CHECKPOINT_SEPARATOR.join([CHECKPOINTS_OMITTED_NOTE, latest[-budget:]])


def _fenced_ranges(text: str) -> list[tuple[int, int]]:
    """Return ``(start, end)`` offsets of fenced code blocks, fences included.

    An unclosed fence runs to the end of the text.
    """
    ranges: list[tuple[int, int]] = []
    offset = 0
    open_start = -1
    open_fence = ""
    for line in text.splitlines(keepends=True):
        line_start = offset
        offset += len(line)
        match = _FENCE_OPEN_RE.match(line)
        if match is None:
            continue
        fence = match.group("fence")
        if open_start < 0:
            # A backtick fence cannot carry a backtick in its info string.
            if fence[0] == "`" and "`" in line[match.end() :]:
                continue
            open_start = line_start
            open_fence = fence
            continue
        closes = (
            fence[0] == open_fence[0]
            and len(fence) >= len(open_fence)
            and not line[match.end() :].strip()
        )
        if closes:
            ranges.append((open_start, offset))
            open_start = -1
    if open_start >= 0:
        ranges.append((open_start, len(text)))
    return ranges


def _inline_code_ranges(text: str, start: int, end: int) -> list[tuple[int, int]]:
    """Return offsets of inline code spans in ``text[start:end]``.

    A span opens with an unescaped backtick run and closes with the next run of
    the same length in the same paragraph. Outside code spans, backslashes
    escape a following backslash or backtick; inside code spans, backslashes
    are literal.
    """
    ranges: list[tuple[int, int]] = []
    paragraph_start = start
    bounds = [m.start() for m in _BLANK_LINE_RE.finditer(text, start, end)]
    for paragraph_end in [*bounds, end]:
        pos = paragraph_start
        while pos < paragraph_end:
            token = _INLINE_TOKEN_RE.search(text, pos, paragraph_end)
            if token is None:
                break
            if token.group(0)[0] == "\\":
                pos = token.end()
                continue
            width = token.end() - token.start()
            closer = next(
                (
                    candidate
                    for candidate in _BACKTICK_RUN_RE.finditer(
                        text, token.end(), paragraph_end
                    )
                    if candidate.end() - candidate.start() == width
                ),
                None,
            )
            if closer is None:
                pos = token.end()
                continue
            ranges.append((token.start(), closer.end()))
            pos = closer.end()
        paragraph_start = paragraph_end
    return ranges


def _code_ranges(text: str) -> list[tuple[int, int]]:
    fenced = _fenced_ranges(text)
    ranges = list(fenced)
    cursor = 0
    for fence_start, fence_end in fenced:
        ranges.extend(_inline_code_ranges(text, cursor, fence_start))
        cursor = fence_end
    ranges.extend(_inline_code_ranges(text, cursor, len(text)))
    return ranges


def _marker_positions(text: str) -> list[int]:
    positions: list[int] = []
    index = text.find(CONTINUE_MARKER)
    while index >= 0:
        positions.append(index)
        index = text.find(CONTINUE_MARKER, index + len(CONTINUE_MARKER))
    return positions


def _unquoted_marker_positions(text: str, positions: list[int]) -> list[int]:
    ranges = _code_ranges(text)
    width = len(CONTINUE_MARKER)
    return [
        position
        for position in positions
        if not any(
            start <= position and position + width <= end for start, end in ranges
        )
    ]


def _strip_marker_positions(text: str, positions: list[int]) -> str:
    if not positions:
        return text
    width = len(CONTINUE_MARKER)
    parts: list[str] = []
    cursor = 0
    for position in positions:
        parts.append(text[cursor:position])
        cursor = position + width
    parts.append(text[cursor:])
    return "".join(parts).rstrip()


def classify_continuation(reply: str, typed_state: str | None = None) -> dict:
    """Classify a reply's continuation state.

    Returns ``{"state", "source", "cleaned_reply"}``. A known typed state wins. An
    unknown typed state fails closed to ``done``. With no typed state the legacy
    marker rule applies, except that a marker that only appears inside a fenced
    code block or an inline code span is a quotation and does not continue. Only
    the state ``continue`` continues. Only unquoted control markers are stripped
    from ``cleaned_reply``; quoted markers in fenced blocks or inline code spans
    are preserved.
    """
    text = reply if isinstance(reply, str) else ""
    positions = _marker_positions(text)
    unquoted = _unquoted_marker_positions(text, positions) if positions else []
    cleaned = _strip_marker_positions(text, unquoted)

    if typed_state is not None:
        if isinstance(typed_state, str) and typed_state in TYPED_STATES:
            return {"state": typed_state, "source": "typed", "cleaned_reply": cleaned}
        return {"state": "done", "source": "invalid-typed", "cleaned_reply": cleaned}
    if not positions:
        return {"state": "done", "source": "marker", "cleaned_reply": cleaned}
    if not unquoted:
        return {"state": "done", "source": "marker-quoted", "cleaned_reply": cleaned}
    return {"state": "continue", "source": "marker", "cleaned_reply": cleaned}
