"""Opt-in durable resumable Codex sessions bound to verified (operator, chatId).

Disabled by default (`codexResumableSessions.enabled = false`). When enabled for
`kind == "turn"` rows executed by Codex (`codex exec`):
- Binds each durable Codex thread and its isolated workspace + `CODEX_HOME` strictly
  to the server-verified `(door, operatorKey, chatKey, sessionKey)` hashes from Control API.
- Serializes concurrent turns for the same session via in-process + file locks.
- Deduplicates retried turn IDs / input fingerprints so the same input never runs twice.
- Detects chat forks (divergent history lineage) and isolates them into fresh threads
  and workspaces without mutating the source thread.
- Recovers cleanly from missing, expired, corrupt, or failed-resume sessions by starting
  a fresh thread with bounded replay and surfacing a secret-free user notice.
- Stores minimal metadata (`0o600` index, `0o700` dirs) with zero credentials, tokens,
  emails, or raw transcript text.
"""

from __future__ import annotations

import contextlib
import fcntl
import hashlib
import json
import os
import re
import shutil
import tempfile
import threading
import time
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path

import restricted_session as _restricted

DEFAULT_STORE_DIRNAME = ".axle-codex-sessions"
DEFAULT_TTL_SECONDS = 7 * 86400
MIN_TTL_SECONDS = 60
MAX_TTL_SECONDS = 90 * 86400
DEFAULT_MAX_SESSIONS = 64
MIN_MAX_SESSIONS = 1
MAX_MAX_SESSIONS = 1000
MAX_COMPLETED_PER_BINDING = 64
INDEX_VERSION = 1

_ALLOWED_CONFIG_KEYS = frozenset({"enabled", "storeDir", "ttlSeconds", "maxSessions"})
_HEX_32_RE = re.compile(r"^[0-9a-f]{32,64}$")
_HEX_INPUT_RE = re.compile(r"^[0-9a-f]{16,64}$")
_HISTORY_HASH_RE = re.compile(r"^[ua]:[0-9a-f]{16}$")
_THREAD_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{3,127}$")
_SAFE_ID_RE = re.compile(r"^[A-Za-z0-9._:/-]{1,128}$")
_SLOT_ID_RE = re.compile(r"^[0-9a-f]{16}-[0-9a-f]{12}$")

# Flags accepted by `codex exec` that consume the immediately following argument token.
_CODEX_EXEC_VALUE_FLAGS = frozenset(
    {
        "-c",
        "--config",
        "--enable",
        "--disable",
        "-i",
        "--image",
        "-m",
        "--model",
        "--local-provider",
        "-p",
        "--profile",
        "-s",
        "--sandbox",
        "-C",
        "--cd",
        "--add-dir",
        "--thread-source",
        "--cyber-access-program",
        "--output-schema",
        "--color",
        "-o",
        "--output-last-message",
    }
)

_NOTICE_MESSAGES = {
    "missing_session": (
        "Session notice: prior Codex session could not be resumed; "
        "started a fresh session using bounded chat history."
    ),
    "corrupt_session": (
        "Session notice: prior Codex session could not be resumed; "
        "started a fresh session using bounded chat history."
    ),
    "expired_session": (
        "Session notice: prior Codex session expired and could not be resumed; "
        "started a fresh session using bounded chat history."
    ),
    "evicted_session": (
        "Session notice: prior Codex session was evicted by local session retention "
        "and could not be resumed; started a fresh session using bounded chat history."
    ),
    "resume_failed": (
        "Session notice: prior Codex session could not be resumed; "
        "started a fresh session using bounded chat history."
    ),
    "fork_isolated": (
        "Session notice: chat branch/fork detected; started a fresh isolated "
        "Codex session without modifying the earlier thread."
    ),
}

_PROCESS_LOCKS_GUARD = threading.Lock()
_PROCESS_LOCKS: dict[tuple[str, str], threading.Lock] = {}


def _binding_thread_lock(store_dir: Path, binding_key: str) -> threading.Lock:
    key = (str(store_dir.resolve()), binding_key)
    with _PROCESS_LOCKS_GUARD:
        lock = _PROCESS_LOCKS.get(key)
        if lock is None:
            lock = threading.Lock()
            _PROCESS_LOCKS[key] = lock
        return lock


def _iso_utc(ts: float) -> str:
    return datetime.fromtimestamp(ts, tz=UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def _parse_iso_epoch(raw: object) -> float | None:
    if not isinstance(raw, str) or not raw.strip():
        return None
    try:
        return datetime.fromisoformat(raw.strip().replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def _ensure_private_dir(path: Path) -> None:
    path.mkdir(parents=True, exist_ok=True)
    os.chmod(path, 0o700)


def _path_is_contained(path: Path, parent: Path) -> bool:
    try:
        if path.is_symlink():
            return False
        resolved_parent = parent.resolve()
        resolved_path = path.resolve()
        return (
            resolved_path.is_relative_to(resolved_parent)
            and resolved_path != resolved_parent
        )
    except OSError:
        return False


def _safe_rmtree(path: Path, parent: Path) -> None:
    if not path.exists() and not path.is_symlink():
        return
    if not _path_is_contained(path, parent):
        return
    shutil.rmtree(path, ignore_errors=True)


def parse_codex_resumable_config(
    raw,
    *,
    base_dir: Path | None = None,
    workspace: str | None = None,
    state_file: str | None = None,
) -> dict:
    """Validate opt-in `codexResumableSessions` config (disabled by default)."""
    default_store: Path | None = None
    if base_dir is not None:
        default_store = base_dir / DEFAULT_STORE_DIRNAME
    elif workspace:
        default_store = Path(workspace) / DEFAULT_STORE_DIRNAME
    elif state_file:
        default_store = Path(state_file).parent / DEFAULT_STORE_DIRNAME

    if raw is None or raw is False:
        return {
            "enabled": False,
            "storeDir": None,
            "ttlSeconds": DEFAULT_TTL_SECONDS,
            "maxSessions": DEFAULT_MAX_SESSIONS,
        }

    if raw is True:
        if default_store is None:
            raise ValueError(
                "codexResumableSessions requires storeDir, workspace, or stateFile when enabled"
            )
        return {
            "enabled": True,
            "storeDir": str(default_store),
            "ttlSeconds": DEFAULT_TTL_SECONDS,
            "maxSessions": DEFAULT_MAX_SESSIONS,
        }

    if not isinstance(raw, dict):
        raise ValueError("codexResumableSessions must be a boolean or an object")

    unknown = sorted(set(raw.keys()) - _ALLOWED_CONFIG_KEYS)
    if unknown:
        raise ValueError(f"unknown codexResumableSessions field: {unknown[0]}")

    enabled = raw.get("enabled", False)
    if not isinstance(enabled, bool):
        raise ValueError("codexResumableSessions.enabled must be a boolean")

    ttl = raw.get("ttlSeconds", DEFAULT_TTL_SECONDS)
    if (
        isinstance(ttl, bool)
        or not isinstance(ttl, int)
        or not MIN_TTL_SECONDS <= ttl <= MAX_TTL_SECONDS
    ):
        raise ValueError(
            f"codexResumableSessions.ttlSeconds must be an integer from {MIN_TTL_SECONDS} to {MAX_TTL_SECONDS}"
        )

    max_sessions = raw.get("maxSessions", DEFAULT_MAX_SESSIONS)
    if (
        isinstance(max_sessions, bool)
        or not isinstance(max_sessions, int)
        or not MIN_MAX_SESSIONS <= max_sessions <= MAX_MAX_SESSIONS
    ):
        raise ValueError(
            f"codexResumableSessions.maxSessions must be an integer from {MIN_MAX_SESSIONS} to {MAX_MAX_SESSIONS}"
        )

    raw_store = raw.get("storeDir")
    store_dir: str | None
    if raw_store is None:
        if enabled:
            if default_store is None:
                raise ValueError(
                    "codexResumableSessions requires storeDir, workspace, or stateFile when enabled"
                )
            store_dir = str(default_store)
        else:
            store_dir = None
    else:
        if not isinstance(raw_store, str) or not raw_store.strip():
            raise ValueError("codexResumableSessions.storeDir must be a non-empty path")
        sp = Path(os.path.expanduser(raw_store.strip()))
        if not sp.is_absolute() and base_dir is not None:
            sp = base_dir / sp
        store_dir = str(sp)

    return {
        "enabled": enabled,
        "storeDir": store_dir,
        "ttlSeconds": ttl,
        "maxSessions": max_sessions,
    }


def is_codex_exec_argv(argv: list[str], provider: str | None = None) -> bool:
    return (
        _restricted.canonical_harness_kind(argv, provider) == "codex"
        and len(argv) >= 2
        and argv[1] == "exec"
    )


def _split_codex_exec_argv(argv: list[str]) -> tuple[list[str], list[str], Path | None]:
    """Split `codex exec [opts] [prompt]` into (filtered_opts, positionals, base_cd)."""
    opts: list[str] = []
    positionals: list[str] = []
    base_cd: Path | None = None
    i = 2
    after_dd = False
    while i < len(argv):
        tok = argv[i]
        if after_dd:
            positionals.append(tok)
            i += 1
            continue
        if tok == "--":
            after_dd = True
            i += 1
            continue
        if tok == "--ephemeral" or tok == "--json":
            i += 1
            continue
        if tok in ("--cd", "-C") and i + 1 < len(argv):
            base_cd = Path(argv[i + 1])
            i += 2
            continue
        if tok.startswith("--cd="):
            base_cd = Path(tok.split("=", 1)[1])
            i += 1
            continue
        if tok.startswith("-C="):
            base_cd = Path(tok.split("=", 1)[1])
            i += 1
            continue
        if tok in _CODEX_EXEC_VALUE_FLAGS and i + 1 < len(argv):
            opts.extend([tok, argv[i + 1]])
            i += 2
            continue
        if tok.startswith("-"):
            opts.append(tok)
            i += 1
            continue
        positionals.append(tok)
        i += 1
    return opts, positionals, base_cd


def extract_codex_base_workspace(argv: list[str], cfg: dict) -> Path | None:
    _opts, _pos, base_cd = _split_codex_exec_argv(argv)
    if base_cd is not None:
        return base_cd
    ws = cfg.get("workspace")
    return Path(ws) if isinstance(ws, str) and ws.strip() else None


def build_codex_resumable_argv(
    argv: list[str],
    *,
    workspace_path: Path,
    resume_thread_id: str | None = None,
) -> list[str]:
    """Build `codex exec ... --json --cd <ws> [resume <thread_id>] <prompt>` without `--ephemeral`."""
    if not argv or len(argv) < 2 or argv[1] != "exec":
        return list(argv)
    if resume_thread_id is not None and not _THREAD_ID_RE.fullmatch(resume_thread_id):
        raise ValueError("invalid codex thread id")
    opts, positionals, _base_cd = _split_codex_exec_argv(argv)
    out = [argv[0], "exec", *opts, "--cd", str(workspace_path), "--json"]
    if resume_thread_id is not None:
        out.extend(["resume", resume_thread_id])
    out.extend(positionals)
    return out


def extract_thread_id_from_jsonl(stdout: str) -> str | None:
    """Parse validated Codex `thread_id` from `codex exec --json` JSONL stdout."""
    if not isinstance(stdout, str) or not stdout:
        return None
    for line in stdout.splitlines():
        trimmed = line.strip()
        if not trimmed.startswith("{"):
            continue
        try:
            obj = json.loads(trimmed)
        except json.JSONDecodeError:
            continue
        if not isinstance(obj, dict):
            continue
        ev_type = obj.get("type")
        if ev_type in ("thread.started", "session.started", None):
            for key in ("thread_id", "session_id", "threadId"):
                val = obj.get(key)
                if isinstance(val, str) and _THREAD_ID_RE.fullmatch(val.strip()):
                    return val.strip()
    return None


def extract_verified_turn_session(row: dict, *, responder: str) -> dict | None:
    """Validate server-computed `turnSession` metadata from a `kind == 'turn'` wait row."""
    if not isinstance(row, dict) or row.get("kind") != "turn":
        return None
    raw = row.get("turnSession")
    if not isinstance(raw, dict):
        return None
    door = row.get("door")
    turn_id = row.get("turnId") or row.get("id")
    post_id = row.get("postId")
    if (
        not isinstance(door, str)
        or not door.strip()
        or not isinstance(turn_id, str)
        or not _SAFE_ID_RE.fullmatch(turn_id.strip())
        or not isinstance(post_id, str)
        or not _SAFE_ID_RE.fullmatch(post_id.strip())
        or not isinstance(responder, str)
        or not responder.strip()
    ):
        return None
    operator_key = raw.get("operatorKey")
    chat_key = raw.get("chatKey")
    session_key = raw.get("sessionKey")
    input_hash = raw.get("inputHash")
    if (
        not isinstance(operator_key, str)
        or not _HEX_32_RE.fullmatch(operator_key)
        or not isinstance(chat_key, str)
        or not _HEX_32_RE.fullmatch(chat_key)
        or not isinstance(session_key, str)
        or not _HEX_32_RE.fullmatch(session_key)
        or not isinstance(input_hash, str)
        or not _HEX_INPUT_RE.fullmatch(input_hash)
    ):
        return None
    raw_hashes = raw.get("historyHashes")
    if not isinstance(raw_hashes, list) or len(raw_hashes) > 50:
        return None
    history_hashes: list[str] = []
    for item in raw_hashes:
        if not isinstance(item, str) or not _HISTORY_HASH_RE.fullmatch(item):
            return None
        history_hashes.append(item)
    raw_count = raw.get("historyCount", len(history_hashes))
    if (
        isinstance(raw_count, bool)
        or not isinstance(raw_count, int)
        or not 0 <= raw_count <= 50
    ):
        return None

    clean_door = door.strip()
    clean_responder = responder.strip()
    binding_key = hashlib.sha256(
        f"{clean_responder}:{clean_door}:{operator_key}:{chat_key}:{session_key}".encode()
    ).hexdigest()[:32]
    clean_post = post_id.strip()
    return {
        "bindingKey": binding_key,
        "operatorKey": operator_key,
        "chatKey": chat_key,
        "sessionKey": session_key,
        "door": clean_door,
        "responder": clean_responder,
        "turnId": turn_id.strip(),
        "postId": clean_post,
        "inputHash": input_hash,
        "turnFingerprint": f"{clean_post}:{input_hash}",
        "historyHashes": history_hashes,
        "historyCount": raw_count,
        "textTruncated": bool(raw.get("textTruncated")),
        "conversationTruncated": bool(raw.get("conversationTruncated")),
    }


def is_linear_continuation(record: dict, ctx: dict) -> bool:
    """Return True iff `ctx` is a strict linear continuation of `record` (not a chat fork)."""
    if not isinstance(record, dict) or record.get("status") != "active":
        return False
    for field in (
        "bindingKey",
        "operatorKey",
        "chatKey",
        "sessionKey",
        "door",
        "responder",
    ):
        if record.get(field) != ctx.get(field):
            return False
    prev_input = record.get("lastInputHash")
    prev_history = record.get("lastHistoryHashes")
    if (
        not isinstance(prev_input, str)
        or len(prev_input) < 16
        or not isinstance(prev_history, list)
    ):
        return False
    new_history = ctx["historyHashes"]
    if len(new_history) < 2:
        return False
    # Expect the immediately preceding user message + assistant reply at the tail of new_history.
    if new_history[-2] != f"u:{prev_input[:16]}":
        return False
    if not new_history[-1].startswith("a:"):
        return False
    tail = new_history[:-2]
    if not prev_history:
        return len(tail) == 0
    if len(tail) > len(prev_history):
        return False
    if not tail:
        return bool(ctx.get("conversationTruncated"))
    return prev_history[-len(tail) :] == tail


def _seed_isolated_workspace(workspace_dir: Path, base_workspace: Path | None) -> None:
    _ensure_private_dir(workspace_dir)
    if base_workspace is not None and base_workspace.is_dir():
        for name in ("AGENTS.md", "prompt.md"):
            src = base_workspace / name
            dst = workspace_dir / name
            if src.is_file() and not src.is_symlink() and not dst.exists():
                shutil.copyfile(src, dst)
                os.chmod(dst, 0o600)
    if not (workspace_dir / "prompt.md").is_file():
        kit_prompt = Path(__file__).resolve().parent / "prompt.md"
        if kit_prompt.is_file():
            shutil.copyfile(kit_prompt, workspace_dir / "prompt.md")
            os.chmod(workspace_dir / "prompt.md", 0o600)


@dataclass
class TurnPlan:
    action: str  # "start", "resume", "duplicate_skip"
    binding_key: str
    slot_id: str | None = None
    thread_id: str | None = None
    workspace_path: Path | None = None
    codex_home_path: Path | None = None
    session_state: str = ""  # "started", "resumed", "forked", "recovered"
    notice_reason: str = ""
    notice_text: str = ""
    is_new_slot: bool = False


class CodexSessionStore:
    """Durable, permission-hardened, per-(operator, chatId) Codex thread & workspace store."""

    def __init__(
        self,
        store_dir: str | Path,
        *,
        ttl_seconds: int = DEFAULT_TTL_SECONDS,
        max_sessions: int = DEFAULT_MAX_SESSIONS,
        clock=time.time,
    ) -> None:
        self.store_dir = Path(store_dir)
        self.sessions_dir = self.store_dir / "sessions"
        self.locks_dir = self.store_dir / "locks"
        self.index_path = self.store_dir / "index.json"
        self.ttl_seconds = int(ttl_seconds)
        self.max_sessions = int(max_sessions)
        self.clock = clock

    def _ensure_layout(self) -> None:
        _ensure_private_dir(self.store_dir)
        _ensure_private_dir(self.sessions_dir)
        _ensure_private_dir(self.locks_dir)

    @contextlib.contextmanager
    def acquire_binding_lock(self, binding_key: str):
        """Serialize all operations and Codex runs for the same (operator, chatId) session."""
        if not _HEX_32_RE.fullmatch(binding_key):
            raise ValueError("invalid binding key")
        self._ensure_layout()
        t_lock = _binding_thread_lock(self.store_dir, binding_key)
        lock_file = self.locks_dir / f"{binding_key}.lock"
        with t_lock:
            fd = os.open(str(lock_file), os.O_CREAT | os.O_RDWR, 0o600)
            try:
                os.chmod(lock_file, 0o600)
                fcntl.flock(fd, fcntl.LOCK_EX)
                try:
                    yield
                finally:
                    fcntl.flock(fd, fcntl.LOCK_UN)
            finally:
                os.close(fd)

    @contextlib.contextmanager
    def _index_lock(self):
        self._ensure_layout()
        t_lock = _binding_thread_lock(self.store_dir, "__index__")
        lock_file = self.locks_dir / "index.lock"
        with t_lock:
            fd = os.open(str(lock_file), os.O_CREAT | os.O_RDWR, 0o600)
            try:
                os.chmod(lock_file, 0o600)
                fcntl.flock(fd, fcntl.LOCK_EX)
                try:
                    yield
                finally:
                    fcntl.flock(fd, fcntl.LOCK_UN)
            finally:
                os.close(fd)

    def _empty_index(self) -> dict:
        return {
            "version": INDEX_VERSION,
            "sessions": {},
            "completedByBinding": {},
            "evictedBindings": {},
        }

    def _load_index_locked(self) -> tuple[dict, bool]:
        if not self.index_path.exists():
            return self._empty_index(), False
        if self.index_path.is_symlink():
            try:
                self.index_path.unlink()
            except OSError:
                pass
            return self._empty_index(), True
        try:
            raw = json.loads(self.index_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError, UnicodeDecodeError):
            return self._empty_index(), True
        if (
            not isinstance(raw, dict)
            or raw.get("version") != INDEX_VERSION
            or not isinstance(raw.get("sessions"), dict)
            or not isinstance(raw.get("completedByBinding"), dict)
        ):
            return self._empty_index(), True
        raw_evicted = raw.get("evictedBindings")
        if raw_evicted is None:
            raw["evictedBindings"] = {}
        elif not isinstance(raw_evicted, dict):
            return self._empty_index(), True
        return raw, False

    def _save_index_locked(self, data: dict) -> None:
        self._ensure_layout()
        fd, tmp_name = tempfile.mkstemp(
            prefix=".index-", suffix=".tmp", dir=str(self.store_dir)
        )
        tmp_path = Path(tmp_name)
        try:
            os.chmod(tmp_path, 0o600)
            payload = json.dumps(data, indent=2, sort_keys=True) + "\n"
            os.write(fd, payload.encode("utf-8"))
            os.fsync(fd)
            os.close(fd)
            fd = -1
            os.replace(tmp_path, self.index_path)
            os.chmod(self.index_path, 0o600)
        finally:
            if fd >= 0:
                os.close(fd)
            if tmp_path.exists():
                try:
                    tmp_path.unlink()
                except OSError:
                    pass

    def _prune_locked(self, data: dict, now: float) -> bool:
        sessions: dict = data["sessions"]
        evicted: dict = data.setdefault("evictedBindings", {})
        expired_bindings: set[str] = set()
        lru_evicted_bindings: set[str] = set()
        to_remove: list[str] = []
        dirty = False
        for slot_id, rec in list(sessions.items()):
            if not isinstance(rec, dict) or not _SLOT_ID_RE.fullmatch(slot_id):
                to_remove.append(slot_id)
                dirty = True
                continue
            last_epoch = _parse_iso_epoch(rec.get("lastUsedAt")) or _parse_iso_epoch(
                rec.get("createdAt")
            )
            if last_epoch is None or (now - last_epoch) > self.ttl_seconds:
                bkey = rec.get("bindingKey")
                if (
                    rec.get("status") == "active"
                    and isinstance(bkey, str)
                    and _HEX_32_RE.fullmatch(bkey)
                ):
                    expired_bindings.add(bkey)
                to_remove.append(slot_id)
                dirty = True
            elif rec.get("status") != "active":
                to_remove.append(slot_id)
                dirty = True

        for slot_id in to_remove:
            sessions.pop(slot_id, None)
            _safe_rmtree(self.sessions_dir / slot_id, self.sessions_dir)

        if len(sessions) > self.max_sessions:
            ordered = sorted(
                sessions.items(),
                key=lambda item: (
                    _parse_iso_epoch(item[1].get("lastUsedAt")) or 0.0,
                    item[0],
                ),
            )
            excess = len(sessions) - self.max_sessions
            for slot_id, rec in ordered[:excess]:
                bkey = rec.get("bindingKey") if isinstance(rec, dict) else None
                if isinstance(bkey, str) and _HEX_32_RE.fullmatch(bkey):
                    lru_evicted_bindings.add(bkey)
                sessions.pop(slot_id, None)
                _safe_rmtree(self.sessions_dir / slot_id, self.sessions_dir)
                dirty = True

        remaining_bindings = {
            rec.get("bindingKey")
            for rec in sessions.values()
            if isinstance(rec, dict)
            and rec.get("status") == "active"
            and isinstance(rec.get("bindingKey"), str)
        }
        now_iso = _iso_utc(now)
        for bkey in expired_bindings - remaining_bindings:
            evicted[bkey] = {"reason": "expired_session", "at": now_iso}
            dirty = True
        for bkey in lru_evicted_bindings - remaining_bindings - expired_bindings:
            evicted[bkey] = {"reason": "evicted_session", "at": now_iso}
            dirty = True

        tombstone_ttl = max(self.ttl_seconds, 86400)
        for bkey, entry in list(evicted.items()):
            if (
                not isinstance(bkey, str)
                or not _HEX_32_RE.fullmatch(bkey)
                or bkey in remaining_bindings
                or not isinstance(entry, dict)
                or entry.get("reason") not in ("expired_session", "evicted_session")
            ):
                evicted.pop(bkey, None)
                dirty = True
                continue
            at_epoch = _parse_iso_epoch(entry.get("at"))
            if at_epoch is None or (now - at_epoch) > tombstone_ttl:
                evicted.pop(bkey, None)
                dirty = True

        max_tombstones = max(self.max_sessions * 2, 16)
        if len(evicted) > max_tombstones:
            ordered_tombstones = sorted(
                evicted.items(),
                key=lambda item: (
                    _parse_iso_epoch(item[1].get("at")) or 0.0,
                    item[0],
                ),
            )
            for bkey, _entry in ordered_tombstones[: len(evicted) - max_tombstones]:
                evicted.pop(bkey, None)
                dirty = True

        return dirty

    def _allocate_slot_dirs(
        self, binding_key: str, *, base_workspace: Path | None
    ) -> tuple[str, Path, Path]:
        slot_id = f"{binding_key[:16]}-{uuid.uuid4().hex[:12]}"
        slot_root = self.sessions_dir / slot_id
        ws_dir = slot_root / "workspace"
        codex_home = slot_root / "codex-home"
        _ensure_private_dir(slot_root)
        _seed_isolated_workspace(ws_dir, base_workspace)
        _ensure_private_dir(codex_home)
        return slot_id, ws_dir, codex_home

    def _validate_slot_on_disk(
        self, slot_id: str, rec: dict
    ) -> tuple[Path, Path, str] | None:
        if not _SLOT_ID_RE.fullmatch(slot_id):
            return None
        tid = rec.get("threadId")
        if not isinstance(tid, str) or not _THREAD_ID_RE.fullmatch(tid):
            return None
        slot_root = self.sessions_dir / slot_id
        if (
            not _path_is_contained(slot_root, self.sessions_dir)
            or not slot_root.is_dir()
        ):
            return None
        ws_raw = rec.get("workspacePath")
        home_raw = rec.get("codexHomePath")
        if not isinstance(ws_raw, str) or not isinstance(home_raw, str):
            return None
        ws_path = Path(ws_raw)
        home_path = Path(home_raw)
        if not _path_is_contained(ws_path, slot_root) or not ws_path.is_dir():
            return None
        if not _path_is_contained(home_path, slot_root) or not home_path.is_dir():
            return None
        return ws_path, home_path, tid

    def _is_duplicate_locked(self, data: dict, ctx: dict) -> bool:
        bkey = ctx["bindingKey"]
        completed = data["completedByBinding"].get(bkey)
        if isinstance(completed, dict):
            turn_ids = completed.get("turnIds") or []
            fps = completed.get("fingerprints") or []
            if ctx["turnId"] in turn_ids or ctx["turnFingerprint"] in fps:
                return True
        for rec in data["sessions"].values():
            if not isinstance(rec, dict) or rec.get("bindingKey") != bkey:
                continue
            if ctx["turnId"] in (rec.get("completedTurnIds") or []) or ctx[
                "turnFingerprint"
            ] in (rec.get("completedTurnFingerprints") or []):
                return True
        return False

    def plan_turn(
        self,
        ctx: dict,
        *,
        base_workspace: Path | None = None,
        now: float | None = None,
    ) -> TurnPlan:
        """Select resume, fresh start, fork isolation, recovery, or duplicate skip for `ctx`."""
        ts = float(self.clock() if now is None else now)
        bkey = ctx["bindingKey"]
        with self._index_lock():
            data, was_corrupt = self._load_index_locked()
            dirty = self._prune_locked(data, ts)

            if self._is_duplicate_locked(data, ctx):
                if was_corrupt or dirty:
                    self._save_index_locked(data)
                return TurnPlan(action="duplicate_skip", binding_key=bkey)

            binding_slots = [
                (sid, rec)
                for sid, rec in data["sessions"].items()
                if isinstance(rec, dict)
                and rec.get("bindingKey") == bkey
                and rec.get("status") == "active"
            ]
            binding_slots.sort(
                key=lambda item: _parse_iso_epoch(item[1].get("lastUsedAt")) or 0.0,
                reverse=True,
            )

            missing_matched_slot: str | None = None
            for sid, rec in binding_slots:
                if is_linear_continuation(rec, ctx):
                    validated = self._validate_slot_on_disk(sid, rec)
                    if validated is not None:
                        ws_path, home_path, tid = validated
                        if data["evictedBindings"].pop(bkey, None) is not None:
                            dirty = True
                        if dirty:
                            self._save_index_locked(data)
                        return TurnPlan(
                            action="resume",
                            binding_key=bkey,
                            slot_id=sid,
                            thread_id=tid,
                            workspace_path=ws_path,
                            codex_home_path=home_path,
                            session_state="resumed",
                            is_new_slot=False,
                        )
                    missing_matched_slot = sid
                    break

            if missing_matched_slot is not None:
                data["sessions"].pop(missing_matched_slot, None)
                data["evictedBindings"].pop(bkey, None)
                _safe_rmtree(
                    self.sessions_dir / missing_matched_slot, self.sessions_dir
                )
                self._save_index_locked(data)
                slot_id, ws_dir, home_dir = self._allocate_slot_dirs(
                    bkey, base_workspace=base_workspace
                )
                return TurnPlan(
                    action="start",
                    binding_key=bkey,
                    slot_id=slot_id,
                    workspace_path=ws_dir,
                    codex_home_path=home_dir,
                    session_state="recovered",
                    notice_reason="missing_session",
                    notice_text=_NOTICE_MESSAGES["missing_session"],
                    is_new_slot=True,
                )

            tombstone = data["evictedBindings"].pop(bkey, None)
            if tombstone is not None:
                dirty = True
            if was_corrupt or dirty:
                self._save_index_locked(data)

            slot_id, ws_dir, home_dir = self._allocate_slot_dirs(
                bkey, base_workspace=base_workspace
            )
            if was_corrupt and ctx["historyCount"] > 0:
                return TurnPlan(
                    action="start",
                    binding_key=bkey,
                    slot_id=slot_id,
                    workspace_path=ws_dir,
                    codex_home_path=home_dir,
                    session_state="recovered",
                    notice_reason="corrupt_session",
                    notice_text=_NOTICE_MESSAGES["corrupt_session"],
                    is_new_slot=True,
                )
            tombstone_reason = (
                tombstone.get("reason") if isinstance(tombstone, dict) else None
            )
            if tombstone_reason in ("expired_session", "evicted_session"):
                return TurnPlan(
                    action="start",
                    binding_key=bkey,
                    slot_id=slot_id,
                    workspace_path=ws_dir,
                    codex_home_path=home_dir,
                    session_state="recovered",
                    notice_reason=tombstone_reason,
                    notice_text=_NOTICE_MESSAGES[tombstone_reason],
                    is_new_slot=True,
                )
            if binding_slots:
                # Existing active thread(s) exist for this (operator, chatId), but the
                # incoming turn diverged from every known branch tip -> isolate as a fork!
                return TurnPlan(
                    action="start",
                    binding_key=bkey,
                    slot_id=slot_id,
                    workspace_path=ws_dir,
                    codex_home_path=home_dir,
                    session_state="forked",
                    notice_reason="fork_isolated",
                    notice_text=_NOTICE_MESSAGES["fork_isolated"],
                    is_new_slot=True,
                )
            return TurnPlan(
                action="start",
                binding_key=bkey,
                slot_id=slot_id,
                workspace_path=ws_dir,
                codex_home_path=home_dir,
                session_state="started",
                is_new_slot=True,
            )

    def allocate_resume_fallback(
        self,
        ctx: dict,
        *,
        failed_slot_id: str | None,
        base_workspace: Path | None = None,
        now: float | None = None,
    ) -> TurnPlan:
        """Retire a slot whose `codex exec resume` failed and allocate a fresh recovery slot."""
        ts = float(self.clock() if now is None else now)
        bkey = ctx["bindingKey"]
        with self._index_lock():
            data, _was_corrupt = self._load_index_locked()
            if failed_slot_id and failed_slot_id in data["sessions"]:
                data["sessions"].pop(failed_slot_id, None)
                _safe_rmtree(self.sessions_dir / failed_slot_id, self.sessions_dir)
            self._prune_locked(data, ts)
            self._save_index_locked(data)
        slot_id, ws_dir, home_dir = self._allocate_slot_dirs(
            bkey, base_workspace=base_workspace
        )
        return TurnPlan(
            action="start",
            binding_key=bkey,
            slot_id=slot_id,
            workspace_path=ws_dir,
            codex_home_path=home_dir,
            session_state="recovered",
            notice_reason="resume_failed",
            notice_text=_NOTICE_MESSAGES["resume_failed"],
            is_new_slot=True,
        )

    def commit_turn_success(
        self,
        ctx: dict,
        plan: TurnPlan,
        *,
        thread_id: str | None,
        now: float | None = None,
    ) -> None:
        """Persist updated minimal metadata after a turn was answered."""
        ts = float(self.clock() if now is None else now)
        now_iso = _iso_utc(ts)
        bkey = ctx["bindingKey"]
        resolved_tid = thread_id or plan.thread_id
        if resolved_tid is not None and not _THREAD_ID_RE.fullmatch(resolved_tid):
            resolved_tid = None

        with self._index_lock():
            data, _was_corrupt = self._load_index_locked()
            completed = data["completedByBinding"].setdefault(
                bkey, {"turnIds": [], "fingerprints": []}
            )
            turn_ids = list(completed.get("turnIds") or [])
            fps = list(completed.get("fingerprints") or [])
            if ctx["turnId"] not in turn_ids:
                turn_ids.append(ctx["turnId"])
            if ctx["turnFingerprint"] not in fps:
                fps.append(ctx["turnFingerprint"])
            completed["turnIds"] = turn_ids[-MAX_COMPLETED_PER_BINDING:]
            completed["fingerprints"] = fps[-MAX_COMPLETED_PER_BINDING:]

            if (
                resolved_tid is not None
                and plan.slot_id is not None
                and plan.workspace_path is not None
                and plan.codex_home_path is not None
            ):
                existing = data["sessions"].get(plan.slot_id)
                created_at = (
                    existing.get("createdAt", now_iso)
                    if isinstance(existing, dict)
                    else now_iso
                )
                prev_turns = (
                    int(existing.get("turnCount", 0))
                    if isinstance(existing, dict)
                    else 0
                )
                prev_c_ids = (
                    list(existing.get("completedTurnIds") or [])
                    if isinstance(existing, dict)
                    else []
                )
                prev_c_fps = (
                    list(existing.get("completedTurnFingerprints") or [])
                    if isinstance(existing, dict)
                    else []
                )
                if ctx["turnId"] not in prev_c_ids:
                    prev_c_ids.append(ctx["turnId"])
                if ctx["turnFingerprint"] not in prev_c_fps:
                    prev_c_fps.append(ctx["turnFingerprint"])
                data["sessions"][plan.slot_id] = {
                    "slotId": plan.slot_id,
                    "bindingKey": bkey,
                    "operatorKey": ctx["operatorKey"],
                    "chatKey": ctx["chatKey"],
                    "sessionKey": ctx["sessionKey"],
                    "door": ctx["door"],
                    "responder": ctx["responder"],
                    "threadId": resolved_tid,
                    "workspacePath": str(plan.workspace_path),
                    "codexHomePath": str(plan.codex_home_path),
                    "status": "active",
                    "turnCount": prev_turns + 1,
                    "lastTurnId": ctx["turnId"],
                    "lastPostId": ctx["postId"],
                    "lastInputHash": ctx["inputHash"],
                    "lastHistoryHashes": list(ctx["historyHashes"]),
                    "completedTurnIds": prev_c_ids[-MAX_COMPLETED_PER_BINDING:],
                    "completedTurnFingerprints": prev_c_fps[
                        -MAX_COMPLETED_PER_BINDING:
                    ],
                    "createdAt": created_at,
                    "lastUsedAt": now_iso,
                }
            elif plan.is_new_slot and plan.slot_id:
                _safe_rmtree(self.sessions_dir / plan.slot_id, self.sessions_dir)

            data.setdefault("evictedBindings", {}).pop(bkey, None)
            self._prune_locked(data, ts)
            self._save_index_locked(data)

    def cleanup_uncommitted_slot(self, plan: TurnPlan) -> None:
        """Delete a newly allocated slot if the turn did not complete."""
        if plan.is_new_slot and plan.slot_id:
            _safe_rmtree(self.sessions_dir / plan.slot_id, self.sessions_dir)
