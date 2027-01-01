#!/usr/bin/env python3
"""Unified model-auth v1 pull worker, model discovery, and dynamic failover for axle-assistant.

Runs in the isolated axle-runtime environment using only outbound HTTPS requests
to mcpBase with the responder's Bearer token. Never logs tokens, cookies, one-time
codes, account emails, or raw CLI stdout/stderr.
"""

from __future__ import annotations

import base64
import json
import os
import queue
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import UTC, datetime
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import failover as _failover  # noqa: E402
import http_safe as _http_safe  # noqa: E402

MODEL_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$")
MODEL_REF_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}/[A-Za-z0-9._:-]{1,120}$")
DIRECTIVE_ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,128}$")
DEVICE_CODE_RE = re.compile(r"^[A-Za-z0-9-]{4,32}$")
EMAIL_RE = re.compile(r"^[^\s@]+@[^\s@]+\.[^\s@]+$")
ANSI_ESCAPE_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")
URL_CANDIDATE_RE = re.compile(r"https://[^\s<>\"'`]+")
LABELED_CODE_RE = re.compile(
    r"(?i)\b(?:user[\s_-]*code|device[\s_-]*code|enter\s+(?:the\s+)?code|one[\s_-]*time\s+code|code)\s*[:=]\s*([A-Za-z0-9-]{4,32})\b"
)
STANDALONE_CODE_RE = re.compile(r"^\s*([A-Z0-9]{4,8}-[A-Z0-9]{4,8})\s*$")

HAA_PROVIDERS: tuple[str, ...] = ("cursor", "claude", "codex", "antigravity")
MAX_MODEL_IDS = 64
# Same cap as Control API (modelauth.js validateProgress). Google OAuth links from `agy acp --login` are ~700 chars.
MAX_VERIFICATION_URL_LENGTH = 2048
DEFAULT_PROMPT_TEXT = (
    "Read prompt.md and follow it. The work ids are the AXLE_* environment variables; "
    "read them with printenv. Claim AXLE_MENTION_POST_ID with mention_queue_ack "
    "(action ack, responder AXLE_RESPONDER) first before any other work."
)
DEFAULT_MODEL_AUTH_STATE_FILENAME = ".axle-model-auth-config.json"
MODEL_AUTH_CONFIG_SCHEMA = "axle-model-auth-config.v1"

PROVIDER_ALIASES: dict[str, str] = {
    "cursor": "cursor",
    "cursor-agent": "cursor",
    "agent": "cursor",
    "claude": "claude",
    "claude-code": "claude",
    "anthropic": "claude",
    "codex": "codex",
    "openai": "codex",
    "openai-codex": "codex",
    "antigravity": "antigravity",
    "agy": "antigravity",
    "google-antigravity": "antigravity",
}

PROVIDER_TO_FAILOVER_KEY: dict[str, str] = {
    "cursor": "cursor-agent",
    "claude": "claude-code",
    "codex": "codex",
    "antigravity": "antigravity",
}

PROVIDER_CLI_BINARIES: dict[str, str] = {
    "cursor": "cursor-agent",
    "claude": "claude",
    "codex": "codex",
    "antigravity": "agy",
}

OWN_PROVIDER_PREFIXES: dict[str, tuple[str, ...]] = {
    "cursor": ("cursor/", "cursor-agent/"),
    "claude": ("claude/", "claude-code/", "anthropic/"),
    "codex": ("codex/", "openai/", "openai-codex/"),
    "antigravity": ("antigravity/", "agy/", "google-antigravity/"),
}

AUTH_CHOICE_TO_PROVIDER: dict[str, str] = {
    "cursor/cursor-browser-link": "cursor",
    "openai/openai-device-code": "codex",
    "claude/claude-code-oauth": "claude",
    "antigravity/antigravity-oauth": "antigravity",
}

VERIFICATION_HOSTS: dict[str, tuple[str, ...]] = {
    "cursor": ("cursor.com",),
    "codex": ("openai.com", "chatgpt.com"),
    "claude": ("claude.ai", "claude.com", "anthropic.com"),
    "antigravity": ("accounts.google.com",),
}

CURATED_DEFAULT_MODELS: dict[str, tuple[str, ...]] = {
    "cursor": ("auto", "sonnet-4.5", "opus-4.5", "gpt-5.3-codex", "composer-1"),
    "claude": ("claude-sonnet-4-5", "claude-opus-4-5", "claude-haiku-4-5"),
    "codex": ("gpt-5.3-codex", "gpt-5.2-codex", "o3", "o4-mini"),
    "antigravity": (
        "gemini-4-neon",
        "gemini-4-carbon",
        "gemini-4-hydrogen",
        "gemini-3.5-flash-lite",
    ),
}

LOG_ALLOWED_FIELDS = frozenset(
    {
        "directiveId",
        "directiveType",
        "provider",
        "stage",
        "status",
        "code",
        "reason",
        "httpStatus",
        "count",
        "failoverOrder",
        "hasDefaultModels",
    }
)

_MODEL_LIST_IGNORE_TOKENS = frozenset(
    {
        "models",
        "model",
        "available",
        "default",
        "name",
        "id",
        "description",
        "provider",
        "cursor",
        "claude",
        "codex",
        "antigravity",
    }
)

# The MCP URL is explicit. An ambient HTTP_PROXY must not see the bearer token.
_OPENER = _http_safe.build_opener()


class ModelAuthTransportError(Exception):
    """Raised when an outbound model-auth HTTP call fails at the transport layer."""


def utc_iso(epoch: float | None = None) -> str:
    ts = time.time() if epoch is None else epoch
    return datetime.fromtimestamp(int(ts), tz=UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def strip_ansi(text: str) -> str:
    return ANSI_ESCAPE_RE.sub("", text or "")


def canonical_provider(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    key = value.strip().lower()
    if not key:
        return None
    return PROVIDER_ALIASES.get(key)


def provider_from_profile_id(profile_id: object) -> str | None:
    if not isinstance(profile_id, str) or ":" not in profile_id:
        return None
    prefix = profile_id.split(":", 1)[0]
    return canonical_provider(prefix)


def validate_model_id(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    cleaned = value.strip()
    if not cleaned or not MODEL_ID_RE.fullmatch(cleaned):
        return None
    return cleaned


def cli_model_arg(provider: str, model_id: object) -> str | None:
    """Return a validated CLI --model value, stripping own-provider prefix if present."""
    valid = validate_model_id(model_id)
    if not valid:
        return None
    canon = canonical_provider(provider)
    prefixes = OWN_PROVIDER_PREFIXES.get(canon or "", ())
    low = valid.lower()
    for prefix in prefixes:
        if low.startswith(prefix):
            remainder = valid[len(prefix) :]
            return validate_model_id(remainder)
    return valid


def format_model_ref(provider: str, model_id: object) -> str | None:
    """Return a <provider>/<id> ref suitable for model-auth v1 status payloads."""
    canon = canonical_provider(provider)
    if not canon:
        return None
    bare = cli_model_arg(canon, model_id)
    if not bare:
        return None
    ref = f"{canon}/{bare}"
    if MODEL_REF_RE.fullmatch(ref):
        return ref
    return None


def _host_allowed(hostname: str, allowed_hosts: tuple[str, ...]) -> bool:
    host = hostname.lower()
    return any(
        host == allowed or host.endswith(f".{allowed}") for allowed in allowed_hosts
    )


def trusted_verification_url(url: object, allowed_hosts: tuple[str, ...]) -> str | None:
    if not isinstance(url, str):
        return None
    candidate = url.strip().rstrip(".,;:!?)]}>'\"")
    if not candidate or len(candidate) > MAX_VERIFICATION_URL_LENGTH:
        return None
    try:
        parsed = urllib.parse.urlparse(candidate)
    except ValueError:
        return None
    if (
        parsed.scheme != "https"
        or parsed.username
        or parsed.password
        or not parsed.hostname
    ):
        return None
    if not _host_allowed(parsed.hostname, allowed_hosts):
        return None
    return parsed.geturl()


def extract_verification_url(line: str, allowed_hosts: tuple[str, ...]) -> str | None:
    cleaned = strip_ansi(line)
    for match in URL_CANDIDATE_RE.finditer(cleaned):
        url = trusted_verification_url(match.group(0), allowed_hosts)
        if url:
            return url
    return None


def extract_device_code(line: str) -> str | None:
    cleaned = strip_ansi(line).strip()
    if not cleaned:
        return None
    labeled = LABELED_CODE_RE.search(cleaned)
    if labeled:
        candidate = labeled.group(1).strip()
        if DEVICE_CODE_RE.fullmatch(candidate):
            return candidate
    standalone = STANDALONE_CODE_RE.fullmatch(cleaned)
    if standalone:
        candidate = standalone.group(1).strip()
        if DEVICE_CODE_RE.fullmatch(candidate):
            return candidate
    return None


def _safe_log_value(val: object) -> object:
    if isinstance(val, (bool, int)):
        return val
    if isinstance(val, (list, tuple)):
        return [_safe_log_value(item) for item in val[:8]]
    if isinstance(val, str):
        return _failover.redact_tokens(val).replace("\n", " ").replace("\r", " ")[:120]
    return None


def log_event(event: str, *, out=None, **fields) -> None:
    payload: dict = {"event": _safe_log_value(event)}
    for key, val in fields.items():
        if key not in LOG_ALLOWED_FIELDS or val is None:
            continue
        safe = _safe_log_value(val)
        if safe is not None:
            payload[key] = safe
    stream = sys.stdout if out is None else out
    print(json.dumps(payload), file=stream, flush=True)


def model_auth_http(
    cfg: dict,
    token: str,
    method: str,
    path: str,
    body=None,
    timeout: int = 30,
) -> tuple[int, dict | None]:
    """Perform an outbound HTTPS JSON call to mcpBase, returning (status, body) on HTTP errors too."""
    url = str(cfg["mcpBase"]).rstrip("/") + path
    data = None if body is None else json.dumps(body).encode("utf-8")
    headers = {"authorization": f"Bearer {token}", "accept": "application/json"}
    if data is not None:
        headers["content-type"] = "application/json"
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with _OPENER.open(req, timeout=timeout) as res:
            raw = _http_safe.read_capped(res)
            if not raw:
                return int(res.status), None
            try:
                parsed = json.loads(raw.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                parsed = None
            return int(res.status), parsed if isinstance(parsed, dict) else None
    except urllib.error.HTTPError as err:
        try:
            _http_safe.read_capped(err)
        except (OSError, ValueError):
            # Error responses only need the status; drain failures are ignored.
            pass
        return int(err.code), None
    except (urllib.error.URLError, TimeoutError, OSError, ValueError) as err:
        raise ModelAuthTransportError(f"{method} {path} transport failed") from err


def sanitize_model_auth_config(raw: object) -> dict:
    """Validate {failoverOrder, defaultModels} from GET /model-auth/config or disk cache."""
    if not isinstance(raw, dict):
        return {"failoverOrder": [], "defaultModels": {}}
    source = raw.get("config") if isinstance(raw.get("config"), dict) else raw

    order: list[str] = []
    raw_order = source.get("failoverOrder")
    if isinstance(raw_order, list):
        for item in raw_order:
            canon = canonical_provider(item)
            if canon and canon not in order:
                order.append(canon)

    defaults: dict[str, str] = {}
    raw_defaults = source.get("defaultModels")
    if isinstance(raw_defaults, dict):
        for raw_key, raw_model in raw_defaults.items():
            canon = canonical_provider(raw_key)
            if not canon:
                continue
            model_arg = cli_model_arg(canon, raw_model)
            if model_arg:
                defaults[canon] = model_arg

    return {"failoverOrder": order, "defaultModels": defaults}


class ModelAuthConfigCache:
    """Thread-safe in-memory + optional atomic non-secret disk cache for dynamic model-auth config."""

    def __init__(self, path: str | Path | None = None, *, clock=time.time):
        self.path = Path(path) if path else None
        self.clock = clock
        self._lock = threading.Lock()
        self._config: dict = {"failoverOrder": [], "defaultModels": {}}
        if self.path is not None:
            self._config = self._read_disk()

    def _read_disk(self) -> dict:
        if self.path is None or not self.path.exists():
            return {"failoverOrder": [], "defaultModels": {}}
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError, UnicodeDecodeError):
            return {"failoverOrder": [], "defaultModels": {}}
        return sanitize_model_auth_config(raw)

    def _write_disk(self, cfg: dict) -> None:
        if self.path is None:
            return
        payload = {
            "schema": MODEL_AUTH_CONFIG_SCHEMA,
            "updatedAt": utc_iso(self.clock()),
            "failoverOrder": list(cfg["failoverOrder"]),
            "defaultModels": dict(cfg["defaultModels"]),
        }
        self.path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp_name = tempfile.mkstemp(
            prefix=".axle-model-auth-", suffix=".tmp", dir=str(self.path.parent)
        )
        try:
            os.chmod(tmp_name, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                json.dump(payload, handle, indent=2, sort_keys=True)
                handle.write("\n")
            os.replace(tmp_name, self.path)
            os.chmod(self.path, 0o600)
        except Exception:
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
            raise

    def get(self) -> dict:
        with self._lock:
            return {
                "failoverOrder": list(self._config["failoverOrder"]),
                "defaultModels": dict(self._config["defaultModels"]),
            }

    def update(self, raw: object) -> dict:
        clean = sanitize_model_auth_config(raw)
        with self._lock:
            changed = clean != self._config
            self._config = clean
            if changed:
                self._write_disk(clean)
            return {
                "failoverOrder": list(self._config["failoverOrder"]),
                "defaultModels": dict(self._config["defaultModels"]),
            }


def inject_model_flag(argv: list[str], model_id: object) -> list[str]:
    """Return argv with `--model <id>` injected as separate items when valid and absent."""
    args = list(argv)
    valid = validate_model_id(model_id)
    if not valid or not args:
        return args
    for item in args:
        if item == "--model" or item.startswith("--model="):
            return args
    insert_at = 2 if len(args) >= 2 and args[1] == "exec" else 1
    return args[:insert_at] + ["--model", valid] + args[insert_at:]


def _resolve_provider_binary(
    provider: str,
    cfg: dict | None = None,
    *,
    entry: dict | None = None,
    which=None,
) -> str | None:
    which_fn = shutil.which if which is None else which
    canon = canonical_provider(provider)
    if not canon:
        return None
    default_bin = PROVIDER_CLI_BINARIES[canon]

    if entry and isinstance(entry.get("harness"), list) and entry["harness"]:
        exe = entry["harness"][0]
        if Path(exe).name.lower() == default_bin.lower():
            if os.path.isabs(exe) and os.path.exists(exe):
                return exe
            found = which_fn(exe)
            if found:
                return found

    if cfg:
        overrides = cfg.get("cliBinaries")
        if isinstance(overrides, dict):
            for k, v in overrides.items():
                if canonical_provider(k) == canon and isinstance(v, str) and v.strip():
                    return v.strip()
        for h in cfg.get("harnesses") or []:
            h_prov = canonical_provider(h.get("provider")) or canonical_provider(
                h.get("name")
            )
            if h_prov == canon and isinstance(h.get("harness"), list) and h["harness"]:
                exe = h["harness"][0]
                if Path(exe).name.lower() == default_bin.lower():
                    if os.path.isabs(exe) and os.path.exists(exe):
                        return exe
                    found = which_fn(exe)
                    if found:
                        return found

    return which_fn(default_bin)


_VALUE_TAKING_FLAGS = frozenset(
    {
        "--workspace",
        "--cd",
        "--sandbox",
        "--model",
        "--output-format",
        "--mcp-config",
        "--append-system-prompt-file",
        "--add-dir",
        "--print-timeout",
        "--permission-mode",
        "--tools",
        "--max-budget-usd",
        "-c",
        "--config",
    }
)
_PROMPT_FILE_REF_RE = re.compile(r"\bRead\s+([^\s\"'`,;]+\.md)\b", re.IGNORECASE)


def _flag_value(argv: list[str], *flags: str) -> str | None:
    for idx in range(len(argv) - 1):
        if argv[idx] in flags:
            val = argv[idx + 1]
            if isinstance(val, str) and val.strip():
                return val.strip()
    return None


def _extract_primary_overrides(cfg: dict) -> dict[str, str | None]:
    """Extract custom prompt, workspace, MCP config, and sandbox overrides from a configured single harness."""
    overrides: dict[str, str | None] = {
        "prompt_text": None,
        "prompt_file": None,
        "workspace": None,
        "mcp_config": None,
        "sandbox": None,
    }
    raw_argv = cfg.get("harness")
    if not isinstance(raw_argv, list) or not raw_argv:
        return overrides
    argv = [str(item) for item in raw_argv]

    workspace = cfg.get("workspace") or _flag_value(
        argv, "--workspace", "--cd", "--add-dir"
    )
    if isinstance(workspace, str) and workspace.strip():
        overrides["workspace"] = workspace.strip()

    overrides["mcp_config"] = _flag_value(argv, "--mcp-config")
    overrides["sandbox"] = _flag_value(argv, "--sandbox")

    prompt_file = _flag_value(argv, "--append-system-prompt-file")
    if prompt_file:
        overrides["prompt_file"] = prompt_file

    prompt_text: str | None = None
    if len(argv) >= 2 and argv[-2] == "-p":
        cand = argv[-1]
        if cand.strip() and not cand.startswith("-"):
            prompt_text = cand
    elif len(argv) >= 2:
        cand = argv[-1]
        prev = argv[-2]
        if (
            cand.strip()
            and not cand.startswith("-")
            and prev not in _VALUE_TAKING_FLAGS
            and cand not in ("exec",)
        ):
            prompt_text = cand

    if prompt_text:
        overrides["prompt_text"] = prompt_text
        if overrides["prompt_file"] is None:
            match = _PROMPT_FILE_REF_RE.search(prompt_text)
            if match:
                ref = match.group(1)
                if ref != "prompt.md":
                    ref_path = Path(ref)
                    if not ref_path.is_absolute() and overrides["workspace"]:
                        candidate = Path(overrides["workspace"]) / ref_path
                        if candidate.exists():
                            ref = str(candidate)
                    overrides["prompt_file"] = ref
    elif prompt_file and prompt_file not in ("prompt.md", str(HERE / "prompt.md")):
        overrides["prompt_text"] = DEFAULT_PROMPT_TEXT.replace(
            "Read prompt.md and follow it.",
            f"Read {prompt_file} and follow it.",
            1,
        )

    return overrides


def _auto_entry_for_provider(
    provider: str,
    cfg: dict,
    binary: str,
    *,
    overrides: dict[str, str | None] | None = None,
) -> dict:
    inherited = overrides or {}
    workspace = str(cfg.get("workspace") or inherited.get("workspace") or os.getcwd())
    mcp_url = str(cfg.get("mcpBase", "")).rstrip("/") + "/mcp"
    tool_prefix = cfg.get("toolPrefix", "mcp__axle__")
    cooldown = cfg.get("cooldownSeconds", _failover.DEFAULT_COOLDOWN_SECONDS)
    routine_prompt = cfg.get("routinePrompt", str(HERE / "prompts" / "routine.md"))
    max_per_harness = cfg.get("maxPerHarness", 1)
    prompt_text = inherited.get("prompt_text") or DEFAULT_PROMPT_TEXT
    sandbox = inherited.get("sandbox") or "read-only"

    if provider == "cursor":
        return {
            "name": "cursor-agent",
            "harness": [
                binary,
                "-p",
                "--output-format",
                "text",
                "--workspace",
                workspace,
                "--trust",
                "--approve-mcps",
                prompt_text,
            ],
            "allowedToolsFlag": None,
            "toolPrefix": tool_prefix,
            "budgetFlag": None,
            "routinePrompt": routine_prompt,
            "cooldownSeconds": cooldown,
            "quotaExitCodes": [_failover.EXIT_QUOTA],
            "quotaPatterns": [],
            "provider": "cursor-agent",
            "authCheckEnabled": True,
            "maxConcurrent": max_per_harness,
        }
    if provider == "codex":
        return {
            "name": "codex",
            "harness": [
                binary,
                "exec",
                "--skip-git-repo-check",
                "--ephemeral",
                "--cd",
                workspace,
                "--sandbox",
                sandbox,
                "-c",
                f'mcp_servers.axle.url="{mcp_url}"',
                prompt_text,
            ],
            "allowedToolsFlag": None,
            "toolPrefix": tool_prefix,
            "budgetFlag": None,
            "routinePrompt": routine_prompt,
            "cooldownSeconds": cooldown,
            "quotaExitCodes": [_failover.EXIT_QUOTA],
            "quotaPatterns": [],
            "provider": "codex",
            "authCheckEnabled": True,
            "maxConcurrent": max_per_harness,
        }
    if provider == "antigravity":
        return {
            "name": "antigravity",
            "harness": [
                binary,
                "--dangerously-skip-permissions",
                "--add-dir",
                workspace,
                "--output-format",
                "text",
                "--print-timeout",
                "14m",
                "-p",
                prompt_text,
            ],
            "allowedToolsFlag": None,
            "toolPrefix": tool_prefix,
            "budgetFlag": None,
            "routinePrompt": routine_prompt,
            "cooldownSeconds": cooldown,
            "quotaExitCodes": [_failover.EXIT_QUOTA],
            "quotaPatterns": [],
            "provider": "antigravity",
            "authCheckEnabled": True,
            "maxConcurrent": max_per_harness,
        }
    ws_dot_mcp = Path(workspace) / ".mcp.json"
    ws_axle_mcp = Path(workspace) / "mcp-axle.json"
    if inherited.get("mcp_config"):
        mcp_cfg = str(inherited["mcp_config"])
    elif ws_dot_mcp.exists():
        mcp_cfg = str(ws_dot_mcp)
    elif ws_axle_mcp.exists():
        mcp_cfg = str(ws_axle_mcp)
    else:
        mcp_cfg = str(ws_dot_mcp)
    prompt_path = str(inherited.get("prompt_file") or (HERE / "prompt.md"))
    claude_argv = [binary, "-p"]
    if inherited.get("prompt_text") and not inherited.get("prompt_file"):
        claude_argv.append(str(inherited["prompt_text"]))
    claude_argv.extend(
        [
            "--strict-mcp-config",
            "--mcp-config",
            mcp_cfg,
            "--tools",
            "",
            "--permission-mode",
            "dontAsk",
            "--no-session-persistence",
            "--append-system-prompt-file",
            prompt_path,
        ]
    )
    return {
        "name": "claude-code",
        "harness": claude_argv,
        "allowedToolsFlag": cfg.get("allowedToolsFlag") or "--allowedTools",
        "toolPrefix": tool_prefix,
        "budgetFlag": "--max-budget-usd",
        "routinePrompt": routine_prompt,
        "cooldownSeconds": cooldown,
        "quotaExitCodes": [_failover.EXIT_QUOTA],
        "quotaPatterns": [],
        "provider": "claude-code",
        "authCheckEnabled": True,
        "maxConcurrent": max_per_harness,
    }


def build_auto_harnesses(cfg: dict, *, which=None) -> list[dict]:
    """Build ordered multi-harness entries for all installed HAA CLIs."""
    which_fn = shutil.which if which is None else which
    overrides = _extract_primary_overrides(cfg)
    existing_by_prov: dict[str, dict] = {}
    if isinstance(cfg.get("harnesses"), list):
        for entry in cfg["harnesses"]:
            prov = canonical_provider(entry.get("provider")) or canonical_provider(
                entry.get("name")
            )
            if prov and prov not in existing_by_prov:
                existing_by_prov[prov] = dict(entry)
    elif isinstance(cfg.get("harness"), list) and cfg["harness"]:
        inferred, _ = _failover.infer_provider(
            cfg["harness"],
            explicit=cfg.get("provider"),
            fallback_name=cfg.get("responder"),
        )
        prov = canonical_provider(inferred)
        if prov:
            preserved: dict = {
                "name": PROVIDER_TO_FAILOVER_KEY[prov],
                "harness": list(cfg["harness"]),
                "allowedToolsFlag": cfg.get("allowedToolsFlag"),
                "toolPrefix": cfg.get("toolPrefix", "mcp__axle__"),
                "budgetFlag": cfg.get("budgetFlag"),
                "routinePrompt": cfg.get("routinePrompt"),
                "cooldownSeconds": cfg.get(
                    "cooldownSeconds", _failover.DEFAULT_COOLDOWN_SECONDS
                ),
                "quotaExitCodes": cfg.get("quotaExitCodes", [_failover.EXIT_QUOTA]),
                "quotaPatterns": cfg.get("quotaPatterns", []),
                "provider": PROVIDER_TO_FAILOVER_KEY[prov],
                "authCheckEnabled": True,
                "maxConcurrent": cfg.get("maxPerHarness", 1),
            }
            if cfg.get("turnsFlag") is not None:
                preserved["turnsFlag"] = cfg["turnsFlag"]
            if "planFinishedPrompt" in cfg:
                preserved["planFinishedPrompt"] = cfg["planFinishedPrompt"]
            existing_by_prov[prov] = preserved

    entries: list[dict] = []
    for prov in HAA_PROVIDERS:
        if prov in existing_by_prov:
            entries.append(existing_by_prov[prov])
            continue
        binary = _resolve_provider_binary(prov, cfg, which=which_fn)
        if binary:
            entries.append(
                _auto_entry_for_provider(prov, cfg, binary, overrides=overrides)
            )
    return entries


def _entry_canonical_provider(entry: dict) -> str | None:
    return (
        canonical_provider(entry.get("provider"))
        or canonical_provider(entry.get("name"))
        or (
            canonical_provider(Path(entry["harness"][0]).name)
            if isinstance(entry.get("harness"), list) and entry["harness"]
            else None
        )
    )


def apply_model_auth_config(
    cfg: dict,
    dynamic_cfg: dict | None,
    *,
    which=None,
) -> dict:
    """Return a copy of cfg with dynamic failoverOrder and defaultModels applied."""
    which_fn = shutil.which if which is None else which
    clean = sanitize_model_auth_config(dynamic_cfg)
    order: list[str] = clean["failoverOrder"]
    defaults: dict[str, str] = clean["defaultModels"]

    out = dict(cfg)
    has_multi = isinstance(cfg.get("harnesses"), list) and bool(cfg["harnesses"])
    auto_enabled = bool(cfg.get("autoHarnesses"))

    if has_multi or auto_enabled:
        base_entries = (
            [dict(e) for e in cfg["harnesses"]]
            if has_multi
            else build_auto_harnesses(cfg, which=which_fn)
        )
        if base_entries:
            rank = {prov: idx for idx, prov in enumerate(order)}
            indexed = list(enumerate(base_entries))
            indexed.sort(
                key=lambda pair: (
                    rank.get(_entry_canonical_provider(pair[1]) or "", len(order)),
                    pair[0],
                )
            )
            reordered: list[dict] = []
            for _orig_idx, entry in indexed:
                updated = dict(entry)
                prov = _entry_canonical_provider(updated)
                if prov and prov in defaults:
                    updated["defaultModel"] = defaults[prov]
                reordered.append(updated)
            out["harnesses"] = reordered
            return out

    # Single-harness backwards-compatible path
    if isinstance(cfg.get("harness"), list) and cfg["harness"]:
        inferred, _ = _failover.infer_provider(
            cfg["harness"],
            explicit=cfg.get("provider"),
            fallback_name=cfg.get("responder"),
        )
        prov = canonical_provider(inferred)
        if prov and prov in defaults:
            out["defaultModel"] = defaults[prov]
    return out


def _parse_models_output(provider: str, stdout: str) -> list[str]:
    text = strip_ansi(stdout).strip()
    if not text:
        return []
    ids: list[str] = []

    def add(candidate: object) -> None:
        if len(ids) >= MAX_MODEL_IDS:
            return
        bare = cli_model_arg(provider, candidate)
        if bare and bare.lower() not in _MODEL_LIST_IGNORE_TOKENS and bare not in ids:
            ids.append(bare)

    if text.startswith("{") or text.startswith("["):
        try:
            parsed = json.loads(text)
        except json.JSONDecodeError:
            parsed = None
        rows = (
            parsed
            if isinstance(parsed, list)
            else parsed.get("models")
            if isinstance(parsed, dict) and isinstance(parsed.get("models"), list)
            else parsed.get("data")
            if isinstance(parsed, dict) and isinstance(parsed.get("data"), list)
            else None
        )
        if rows is not None:
            for item in rows:
                if isinstance(item, str):
                    add(item)
                elif isinstance(item, dict):
                    add(item.get("id") or item.get("name") or item.get("slug"))
            return ids

    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or set(line) <= set("-=_"):
            continue
        token = line.split()[0].lstrip("*-•").strip()
        if not token or token.endswith(":"):
            continue
        add(token)
    return ids


def _codex_home_dir(codex_home: str | Path | None = None) -> Path:
    return (
        Path(codex_home)
        if codex_home is not None
        else Path(os.environ.get("CODEX_HOME") or (Path.home() / ".codex"))
    )


def _claude_home_dir(claude_home: str | Path | None = None) -> Path:
    return (
        Path(claude_home)
        if claude_home is not None
        else Path(os.environ.get("CLAUDE_CONFIG_DIR") or (Path.home() / ".claude"))
    )


def _discover_codex_cached_models(codex_home: str | Path | None = None) -> list[str]:
    """Read Codex CLI's local `models_cache.json` (`visibility != 'hide'`, `supported_in_api != False`)."""
    cache_path = _codex_home_dir(codex_home) / "models_cache.json"
    try:
        if not cache_path.is_file() or cache_path.stat().st_size > 2 * 1024 * 1024:
            return []
        parsed = json.loads(cache_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, UnicodeDecodeError):
        return []
    rows = parsed.get("models") if isinstance(parsed, dict) else None
    if not isinstance(rows, list):
        return []

    visible: list[str] = []
    fallback: list[str] = []
    for item in rows:
        if not isinstance(item, dict):
            continue
        bare = cli_model_arg(
            "codex", item.get("slug") or item.get("id") or item.get("name")
        )
        if not bare:
            continue
        if bare not in fallback and len(fallback) < MAX_MODEL_IDS:
            fallback.append(bare)
        if item.get("visibility") == "hide" or item.get("supported_in_api") is False:
            continue
        if bare not in visible and len(visible) < MAX_MODEL_IDS:
            visible.append(bare)
    return visible or fallback


def _discover_codex_live_models(
    binary: str,
    *,
    popen=subprocess.Popen,
    timeout: float = 8.0,
) -> list[str]:
    """Query signed-in Codex CLI live via `codex app-server` JSON-RPC `model/list` (also warms models_cache.json)."""
    proc = None
    try:
        proc = popen(
            [binary, "app-server"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            bufsize=1,
        )
        if proc.stdin is None or proc.stdout is None:
            return []
        proc.stdin.write(
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "initialize",
                    "params": {
                        "clientInfo": {"name": "axle-assistant", "version": "1.0"}
                    },
                }
            )
            + "\n"
            + json.dumps(
                {"jsonrpc": "2.0", "id": 2, "method": "model/list", "params": {}}
            )
            + "\n"
        )
        proc.stdin.flush()
        lines_q, _reader = _start_line_reader(proc.stdout)
        deadline = time.monotonic() + timeout
        while True:
            rem = deadline - time.monotonic()
            if rem <= 0:
                return []
            try:
                line = lines_q.get(timeout=min(0.25, rem))
            except queue.Empty:
                if proc.poll() is not None and lines_q.empty():
                    return []
                continue
            if line is None:
                return []
            try:
                msg = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(msg, dict) or msg.get("id") != 2:
                continue
            result = msg.get("result")
            rows = (
                result.get("data") or result.get("models")
                if isinstance(result, dict)
                else None
            )
            if not isinstance(rows, list):
                return []
            ids: list[str] = []
            for item in rows:
                if not isinstance(item, dict):
                    continue
                if item.get("hidden") is True or item.get("visibility") == "hide":
                    continue
                bare = cli_model_arg(
                    "codex",
                    item.get("slug")
                    or item.get("id")
                    or item.get("model")
                    or item.get("name"),
                )
                if bare and bare not in ids and len(ids) < MAX_MODEL_IDS:
                    ids.append(bare)
            return ids
    except (FileNotFoundError, OSError):
        return []
    finally:
        if proc is not None:
            _terminate_process(proc, grace_seconds=1.0)


def _discover_claude_live_models(
    binary: str,
    *,
    popen=subprocess.Popen,
    timeout: float = 8.0,
) -> list[str]:
    """Query signed-in Claude Code CLI live via stream-json `initialize` control request (zero tokens spent)."""
    proc = None
    try:
        proc = popen(
            [
                binary,
                "-p",
                "--input-format",
                "stream-json",
                "--output-format",
                "stream-json",
                "--verbose",
                "--tools",
                "",
                "--no-session-persistence",
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            bufsize=1,
        )
        if proc.stdin is None or proc.stdout is None:
            return []
        proc.stdin.write(
            json.dumps(
                {
                    "type": "control_request",
                    "request_id": "1",
                    "request": {"subtype": "initialize"},
                }
            )
            + "\n"
        )
        proc.stdin.flush()
        lines_q, _reader = _start_line_reader(proc.stdout)
        deadline = time.monotonic() + timeout
        while True:
            rem = deadline - time.monotonic()
            if rem <= 0:
                return []
            try:
                line = lines_q.get(timeout=min(0.25, rem))
            except queue.Empty:
                if proc.poll() is not None and lines_q.empty():
                    return []
                continue
            if line is None:
                return []
            try:
                msg = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(msg, dict) or msg.get("type") != "control_response":
                continue
            resp = msg.get("response")
            inner = resp.get("response") if isinstance(resp, dict) else None
            rows = inner.get("models") if isinstance(inner, dict) else None
            if not isinstance(rows, list):
                return []
            ids: list[str] = []
            for item in rows:
                if not isinstance(item, dict):
                    continue
                raw = item.get("resolvedModel")
                if not isinstance(raw, str) or not raw.strip():
                    val = item.get("value")
                    raw = val if isinstance(val, str) and val != "default" else None
                bare = cli_model_arg("claude", raw)
                if bare and bare not in ids and len(ids) < MAX_MODEL_IDS:
                    ids.append(bare)
            return ids
    except (FileNotFoundError, OSError):
        return []
    finally:
        if proc is not None:
            _terminate_process(proc, grace_seconds=1.0)


def discover_provider_models(
    provider: str,
    *,
    cfg: dict | None = None,
    entry: dict | None = None,
    run=subprocess.run,
    popen=subprocess.Popen,
    which=None,
    codex_home: str | Path | None = None,
    claude_home: str | Path | None = None,
    refresh: bool = False,
) -> list[str]:
    """Safely discover available models via read-only CLI query or cache, falling back to curated defaults."""
    which_fn = shutil.which if which is None else which
    canon = canonical_provider(provider)
    if not canon:
        return []

    cmd: list[str] | None = None
    if (
        entry
        and isinstance(entry.get("modelListCommand"), list)
        and entry["modelListCommand"]
    ):
        cmd = list(entry["modelListCommand"])
    elif canon in ("cursor", "antigravity"):
        binary = _resolve_provider_binary(canon, cfg, entry=entry, which=which_fn)
        if binary:
            cmd = [binary, "models"]

    discovered: list[str] = []
    if cmd:
        exe = cmd[0]
        resolved_exe = exe if os.path.isabs(exe) else which_fn(exe)
        exists = os.path.exists(resolved_exe) if resolved_exe else False
        if exists and resolved_exe:
            try:
                proc = run(
                    [resolved_exe, *cmd[1:]], capture_output=True, text=True, timeout=10
                )
                if proc.returncode == 0:
                    discovered = _parse_models_output(canon, proc.stdout or "")
            except (FileNotFoundError, subprocess.TimeoutExpired, OSError):
                discovered = []

    if not discovered and canon == "codex":
        if not refresh:
            discovered = _discover_codex_cached_models(codex_home=codex_home)
        if not discovered and (_codex_home_dir(codex_home) / "auth.json").is_file():
            binary = _resolve_provider_binary("codex", cfg, entry=entry, which=which_fn)
            if binary:
                discovered = _discover_codex_live_models(binary, popen=popen)
        if not discovered and refresh:
            discovered = _discover_codex_cached_models(codex_home=codex_home)

    if not discovered and canon == "claude":
        if (_claude_home_dir(claude_home) / ".credentials.json").is_file():
            binary = _resolve_provider_binary(
                "claude", cfg, entry=entry, which=which_fn
            )
            if binary:
                discovered = _discover_claude_live_models(binary, popen=popen)

    if discovered:
        return discovered[:MAX_MODEL_IDS]
    return list(CURATED_DEFAULT_MODELS.get(canon, ()))


def _active_cooldown_for_provider(
    provider: str,
    cooldown_store: _failover.CooldownStore,
    entry: dict | None,
    now: float,
) -> dict | None:
    candidates: list[str] = []
    if entry and isinstance(entry.get("name"), str):
        candidates.append(entry["name"])
    failover_key = PROVIDER_TO_FAILOVER_KEY.get(provider)
    if failover_key and failover_key not in candidates:
        candidates.append(failover_key)
    if provider not in candidates:
        candidates.append(provider)
    for key, canon in PROVIDER_ALIASES.items():
        if canon == provider and key not in candidates:
            candidates.append(key)
    for name in candidates:
        cd = cooldown_store.get_active(name, now=now)
        if cd is not None:
            return cd
    return None


def _provider_entry_map(cfg: dict) -> dict[str, dict]:
    mapping: dict[str, dict] = {}
    if isinstance(cfg.get("harnesses"), list):
        for entry in cfg["harnesses"]:
            prov = _entry_canonical_provider(entry)
            if prov and prov not in mapping:
                mapping[prov] = entry
    elif isinstance(cfg.get("harness"), list) and cfg["harness"]:
        inferred, _ = _failover.infer_provider(
            cfg["harness"],
            explicit=cfg.get("provider"),
            fallback_name=cfg.get("responder"),
        )
        prov = canonical_provider(inferred)
        if prov:
            mapping[prov] = {
                "name": cfg.get("responder") or PROVIDER_TO_FAILOVER_KEY[prov],
                "harness": list(cfg["harness"]),
                "provider": PROVIDER_TO_FAILOVER_KEY[prov],
                **{
                    k: cfg[k]
                    for k in (
                        "authCheckCommand",
                        "authLoginCommand",
                        "modelListCommand",
                    )
                    if k in cfg
                },
            }
    return mapping


def _ordered_providers(cfg: dict, dynamic_cfg: dict) -> list[str]:
    ordered: list[str] = []
    for prov in dynamic_cfg.get("failoverOrder") or []:
        canon = canonical_provider(prov)
        if canon and canon not in ordered:
            ordered.append(canon)
    if isinstance(cfg.get("harnesses"), list):
        for entry in cfg["harnesses"]:
            prov = _entry_canonical_provider(entry)
            if prov and prov not in ordered:
                ordered.append(prov)
    for prov in HAA_PROVIDERS:
        if prov not in ordered:
            ordered.append(prov)
    return ordered


def build_status_payload(
    cfg: dict,
    cooldown_store: _failover.CooldownStore,
    *,
    dynamic_cfg: dict | None = None,
    auth_checker=None,
    model_discoverer=None,
    run=subprocess.run,
    which=None,
    clock=time.time,
) -> dict:
    """Build a model-auth v1 PUT /model-auth/status payload for hub-assistant."""
    which_fn = shutil.which if which is None else which
    now = float(clock())
    reported_at = utc_iso(now)
    clean_dyn = sanitize_model_auth_config(dynamic_cfg)
    entry_map = _provider_entry_map(cfg)
    ordered_providers = _ordered_providers(cfg, clean_dyn)

    providers_out: list[dict] = []
    chain_refs: list[str] = []

    for rank_idx, prov in enumerate(ordered_providers, start=1):
        entry = entry_map.get(prov)
        binary = _resolve_provider_binary(prov, cfg, entry=entry, which=which_fn)
        check_entry = (
            dict(entry)
            if entry
            else {
                "name": PROVIDER_TO_FAILOVER_KEY[prov],
                "provider": PROVIDER_TO_FAILOVER_KEY[prov],
            }
        )
        if binary:
            if check_entry.get("harness"):
                check_entry["harness"] = [binary, *check_entry["harness"][1:]]
            else:
                check_entry["harness"] = [binary]

        if auth_checker is not None:
            raw_auth = auth_checker(prov, check_entry)
            if isinstance(raw_auth, dict):
                installed = bool(raw_auth.get("installed", True))
                authenticated = bool(raw_auth.get("authenticated", False))
                account_email = raw_auth.get("accountEmail")
            elif isinstance(raw_auth, tuple):
                installed = True
                authenticated = bool(raw_auth[0])
                account_email = None
            else:
                installed = True
                authenticated = bool(raw_auth)
                account_email = None
        else:
            if not binary and not check_entry.get("authCheckCommand"):
                installed = False
                authenticated = False
                account_email = None
            else:
                details = _failover.check_harness_auth_details(
                    check_entry, run=run, which=which_fn
                )
                installed = bool(details["installed"])
                authenticated = bool(details["authenticated"])
                account_email = details.get("accountEmail")

        cd = _active_cooldown_for_provider(prov, cooldown_store, entry, now)
        if not installed:
            status = "missing"
        elif not authenticated:
            status = "signin-required"
        elif cd is not None:
            status = "cooldown"
        else:
            status = "ok"

        raw_default = clean_dyn["defaultModels"].get(prov)
        if not raw_default and entry:
            raw_default = cli_model_arg(prov, entry.get("defaultModel"))
        default_ref = format_model_ref(prov, raw_default) if raw_default else None

        if model_discoverer is not None:
            raw_models = list(model_discoverer(prov, check_entry) or [])
        else:
            raw_models = discover_provider_models(
                prov, cfg=cfg, entry=check_entry, run=run, which=which_fn
            )
        model_refs: list[str] = []
        for item in raw_models:
            ref = format_model_ref(prov, item)
            if ref and ref not in model_refs:
                model_refs.append(ref)
        if default_ref and default_ref not in model_refs:
            model_refs.append(default_ref)

        prov_obj: dict = {
            "provider": prov,
            "status": status,
            "priority": rank_idx,
            "models": {"ids": model_refs[:MAX_MODEL_IDS], "readAt": reported_at},
            "gatewayModels": {"ids": model_refs[:MAX_MODEL_IDS]},
        }
        if default_ref:
            prov_obj["defaultModel"] = default_ref
            chain_refs.append(default_ref)
        elif model_refs:
            chain_refs.append(model_refs[0])

        if cd is not None:
            prov_obj["cooldownUntil"] = cd["cooldownUntil"]
            prov_obj["health"] = {
                "cooldownUntil": cd["cooldownUntil"],
                "disabledReason": "rate_limit",
            }
        if (
            isinstance(account_email, str)
            and account_email
            and len(account_email) <= 254
            and EMAIL_RE.fullmatch(account_email)
        ):
            prov_obj["accountEmail"] = account_email

        providers_out.append(prov_obj)

    return {
        "reportedAt": reported_at,
        "agents": [
            {
                "agentId": "hub-assistant",
                "chain": chain_refs,
                "providers": providers_out,
            }
        ],
    }


def _terminate_process(proc: subprocess.Popen, grace_seconds: float = 2.0) -> None:
    if proc is None:
        return
    try:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=grace_seconds)
            except subprocess.TimeoutExpired:
                proc.kill()
                try:
                    proc.wait(timeout=grace_seconds)
                except subprocess.TimeoutExpired:
                    pass
    finally:
        for stream in (
            getattr(proc, "stdin", None),
            getattr(proc, "stdout", None),
            getattr(proc, "stderr", None),
        ):
            if stream is not None:
                try:
                    stream.close()
                except OSError:
                    pass


def _start_line_reader(stream) -> tuple[queue.Queue[str | None], threading.Thread]:
    lines: queue.Queue[str | None] = queue.Queue()

    def _pump() -> None:
        try:
            if stream is not None:
                for raw_line in iter(stream.readline, ""):
                    lines.put(raw_line.rstrip("\r\n"))
        except (OSError, ValueError):
            pass
        finally:
            lines.put(None)

    thread = threading.Thread(target=_pump, daemon=True)
    thread.start()
    return lines, thread


TOKEN_REFRESH_MARGIN_SECONDS = 60.0


def _jwt_seconds_left(token: str, now: float) -> float | None:
    """Seconds until a JWT bearer's `exp`, or None when the token is not a decodable JWT."""
    if not isinstance(token, str) or token.count(".") != 2:
        return None
    try:
        payload_b64 = token.split(".")[1]
        payload_b64 += "=" * (-len(payload_b64) % 4)
        payload = json.loads(base64.urlsafe_b64decode(payload_b64.encode("ascii")))
        exp = payload.get("exp")
    except Exception:
        return None
    if not isinstance(exp, (int, float)) or isinstance(exp, bool):
        return None
    return float(exp) - now


class ModelAuthWorker:
    """Pulls model-auth directives, drives CLI auth flows, syncs config, and reports status."""

    def __init__(
        self,
        cfg: dict,
        cooldown_store: _failover.CooldownStore,
        *,
        http=model_auth_http,
        token_fn=None,
        popen=subprocess.Popen,
        run=subprocess.run,
        which=None,
        auth_checker=None,
        model_discoverer=None,
        clock=time.time,
        poll_interval: float = 3.0,
        status_interval: float = 60.0,
        config_interval: float = 60.0,
        code_poll_interval: float = 2.0,
        progress_heartbeat_interval: float = 15.0,
        login_timeout_seconds: float = 900.0,
        initial_delay: float = 0.1,
        out=None,
    ):
        self.cfg = cfg
        self.cooldown_store = cooldown_store
        self.http = http
        self.token_fn = token_fn
        self.popen = popen
        self.run = run
        self.which = shutil.which if which is None else which
        self.auth_checker = auth_checker
        self.model_discoverer = model_discoverer
        self.clock = clock
        self.poll_interval = float(poll_interval)
        self.status_interval = float(status_interval)
        self.config_interval = float(config_interval)
        self.code_poll_interval = float(code_poll_interval)
        self.progress_heartbeat_interval = float(progress_heartbeat_interval)
        self.login_timeout_seconds = float(login_timeout_seconds)
        self.initial_delay = float(initial_delay)
        self.out = out

        cache_path = cfg.get("modelAuthStateFile")
        if cache_path is None and cfg.get("stateFile"):
            cache_path = str(
                Path(cfg["stateFile"]).parent / DEFAULT_MODEL_AUTH_STATE_FILENAME
            )
        self.config_cache = ModelAuthConfigCache(cache_path, clock=clock)

        self._token_lock = threading.Lock()
        self._token: str | None = None
        self._stop = threading.Event()
        self._wake = threading.Event()
        self._status_dirty = threading.Event()
        self._proc_lock = threading.Lock()
        self._active_proc: subprocess.Popen | None = None
        self._thread: threading.Thread | None = None
        self._discovered_models_cache: dict[str, list[str]] = {}
        self._last_status_at = 0.0
        self._last_config_at = 0.0
        self._unsupported_until = 0.0

    def set_token(self, token: str) -> None:
        if isinstance(token, str) and token:
            with self._token_lock:
                self._token = token

    def _get_token(self) -> str | None:
        with self._token_lock:
            tok = self._token
        if tok:
            return tok
        if self.token_fn is not None:
            try:
                tok = self.token_fn()
                if isinstance(tok, str) and tok:
                    self.set_token(tok)
                    return tok
            except Exception:
                return None
        return None

    def get_cached_config(self) -> dict:
        return self.config_cache.get()

    def notify_status_changed(self) -> None:
        self._status_dirty.set()
        self._wake.set()

    def start(self) -> None:
        if self._thread is not None and self._thread.is_alive():
            return
        self._stop.clear()
        self._thread = threading.Thread(target=self._loop, daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        self._wake.set()
        with self._proc_lock:
            proc = self._active_proc
        if proc is not None:
            _terminate_process(proc)

    def join(self, timeout: float | None = 2.0) -> None:
        if self._thread is not None:
            self._thread.join(timeout=timeout)

    def _refresh_token(self) -> str | None:
        """Mint a new bearer through token_fn and cache it; None when unavailable."""
        if self.token_fn is None:
            return None
        try:
            tok = self.token_fn()
        except Exception:
            return None
        if isinstance(tok, str) and tok:
            self.set_token(tok)
            return tok
        return None

    def _usable_token(self, token: str) -> str:
        """Return a bearer that is not about to expire.

        A sign-in that waits for a person (Claude Code code paste, browser links) runs for up to
        login_timeout_seconds, far past the 300 s access-token lifetime, so the token handed to
        run_once must not be reused blindly: refresh it when its JWT `exp` is within
        TOKEN_REFRESH_MARGIN_SECONDS. Opaque (non-JWT) tokens are used as given.
        """
        left = _jwt_seconds_left(token, float(self.clock()))
        if left is None or left > TOKEN_REFRESH_MARGIN_SECONDS:
            return token
        with self._token_lock:
            cached = self._token
        if cached and cached != token:
            cached_left = _jwt_seconds_left(cached, float(self.clock()))
            if cached_left is not None and cached_left > TOKEN_REFRESH_MARGIN_SECONDS:
                return cached
        return self._refresh_token() or token

    def _safe_http(
        self, token: str, method: str, path: str, body=None, timeout: int = 30
    ) -> tuple[int, dict | None]:
        token = self._usable_token(token)
        try:
            status, resp = self.http(self.cfg, token, method, path, body, timeout)
            if status == 401:
                fresh = self._refresh_token()
                if fresh and fresh != token:
                    return self.http(self.cfg, fresh, method, path, body, timeout)
            return status, resp
        except ModelAuthTransportError as err:
            log_event("model_auth_transport_error", out=self.out, reason=str(err))
            return 0, None
        except Exception as err:
            if err.__class__.__name__ == "ConfigError":
                msg = str(err)
                m = re.search(r"\((\d{3})\)", msg)
                if m:
                    return int(m.group(1)), None
            log_event("model_auth_http_error", out=self.out, reason="request_failed")
            return 0, None

    def sync_config(self, token: str) -> dict:
        status, body = self._safe_http(token, "GET", "/model-auth/config", None, 20)
        if status == 200 and isinstance(body, dict):
            updated = self.config_cache.update(body)
            self._last_config_at = float(self.clock())
            return updated
        if status in (404, 501):
            self._last_config_at = float(self.clock())
        return self.config_cache.get()

    def _discover_for_status(
        self, provider: str, entry: dict, *, refresh: bool = False
    ) -> list[str]:
        if self.model_discoverer is not None:
            models = list(self.model_discoverer(provider, entry) or [])
            self._discovered_models_cache[provider] = models
            return models
        if not refresh and provider in self._discovered_models_cache:
            return list(self._discovered_models_cache[provider])
        models = discover_provider_models(
            provider,
            cfg=self.cfg,
            entry=entry,
            run=self.run,
            popen=self.popen,
            which=self.which,
            refresh=refresh,
        )
        self._discovered_models_cache[provider] = models
        return list(models)

    def push_status(self, token: str, *, force_discover: bool = False) -> bool:
        if force_discover:
            self._discovered_models_cache.clear()
        payload = build_status_payload(
            self.cfg,
            self.cooldown_store,
            dynamic_cfg=self.config_cache.get(),
            auth_checker=self.auth_checker,
            model_discoverer=lambda p, e: self._discover_for_status(
                p, e, refresh=force_discover
            ),
            run=self.run,
            which=self.which,
            clock=self.clock,
        )
        status, _body = self._safe_http(token, "PUT", "/model-auth/status", payload, 20)
        self._last_status_at = float(self.clock())
        return 200 <= status < 300

    def pull_directive(self, token: str) -> dict | None:
        status, body = self._safe_http(
            token, "GET", "/model-auth/directives/pull", None, 20
        )
        if status in (404, 501):
            self._unsupported_until = float(self.clock()) + max(
                self.status_interval, 60.0
            )
            return None
        if status == 204 or status != 200 or not isinstance(body, dict):
            return None
        directive = (
            body.get("directive") if isinstance(body.get("directive"), dict) else None
        )
        if (
            directive is None
            and isinstance(body.get("directives"), list)
            and body["directives"]
        ):
            first = body["directives"][0]
            directive = first if isinstance(first, dict) else None
        if (
            directive is None
            and isinstance(body.get("id"), str)
            and isinstance(body.get("type"), str)
        ):
            directive = body
        return directive

    def _post_progress(self, token: str, directive_id: str, progress: dict) -> str:
        encoded = urllib.parse.quote(directive_id, safe="")
        status, _body = self._safe_http(
            token,
            "POST",
            f"/model-auth/directives/{encoded}/progress",
            {"progress": progress},
            20,
        )
        if status in (409, 410):
            return "cancelled"
        if 200 <= status < 300:
            return "ok"
        return "error"

    def _consume_code(self, token: str, directive_id: str) -> tuple[str, str | None]:
        encoded = urllib.parse.quote(directive_id, safe="")
        status, body = self._safe_http(
            token,
            "POST",
            f"/model-auth/directives/{encoded}/consume-code",
            {},
            20,
        )
        if status in (409, 410):
            return "cancelled", None
        if status == 200 and isinstance(body, dict):
            for key in ("code", "authCode", "oneTimeCode"):
                raw = body.get(key)
                if isinstance(raw, str) and raw.strip():
                    return "code", raw.strip()
        if status in (200, 204, 404):
            return "waiting", None
        return "error", None

    def _complete_directive(
        self, token: str, directive_id: str, status: str, result: dict
    ) -> bool:
        encoded = urllib.parse.quote(directive_id, safe="")
        code, _body = self._safe_http(
            token,
            "POST",
            f"/model-auth/directives/{encoded}/complete",
            {"status": status, "result": result},
            20,
        )
        return 200 <= code < 300

    def _resolve_command(self, provider: str, argv: list[str]) -> list[str] | None:
        binary = _resolve_provider_binary(provider, self.cfg, which=self.which)
        if not binary:
            return None
        return [binary, *argv[1:]]

    def _spawn_child(
        self, cmd: list[str], *, env: dict, need_stdin: bool
    ) -> subprocess.Popen:
        proc = self.popen(
            cmd,
            stdin=subprocess.PIPE if need_stdin else subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            bufsize=1,
            env=env,
        )
        with self._proc_lock:
            self._active_proc = proc
        return proc

    def _clear_active_proc(self, proc: subprocess.Popen) -> None:
        with self._proc_lock:
            if self._active_proc is proc:
                self._active_proc = None

    def _execute_login(
        self, token: str, directive_id: str, params: dict
    ) -> tuple[str, dict]:
        auth_choice = params.get("authChoice")
        provider = AUTH_CHOICE_TO_PROVIDER.get(str(auth_choice or ""))
        if not provider:
            return "rejected", {
                "code": "invalid-params",
                "error": "unsupported authChoice",
            }

        env = os.environ.copy()
        if auth_choice == "cursor/cursor-browser-link":
            env["NO_OPEN_BROWSER"] = "1"
            raw_cmd = ["cursor-agent", "login"]
            stage = "browser-link"
            need_code_paste = False
            need_device_code = False
        elif auth_choice == "openai/openai-device-code":
            raw_cmd = ["codex", "login", "--device-auth"]
            stage = "device-code"
            need_code_paste = False
            need_device_code = True
        elif auth_choice == "antigravity/antigravity-oauth":
            env["BROWSER"] = "echo"
            env["NO_OPEN_BROWSER"] = "1"
            env["AGY_CLI_DISABLE_AUTO_UPDATE"] = "true"
            env.pop("DISPLAY", None)
            env.pop("WAYLAND_DISPLAY", None)
            raw_cmd = ["agy", "acp", "--login"]
            stage = "awaiting-code"
            need_code_paste = True
            need_device_code = False
        else:
            env["BROWSER"] = "echo"
            env["NO_OPEN_BROWSER"] = "1"
            env.pop("DISPLAY", None)
            env.pop("WAYLAND_DISPLAY", None)
            raw_cmd = ["claude", "auth", "login", "--claudeai"]
            stage = "awaiting-code"
            need_code_paste = True
            need_device_code = False

        cmd = self._resolve_command(provider, raw_cmd)
        if not cmd:
            return "failed", {
                "provider": provider,
                "status": "missing",
                "code": "cli-not-found",
                "error": f"{provider} CLI binary not found",
            }

        log_event(
            "model_auth_login_start",
            out=self.out,
            directiveId=directive_id,
            provider=provider,
            stage=stage,
        )
        try:
            proc = self._spawn_child(cmd, env=env, need_stdin=need_code_paste)
        except FileNotFoundError:
            return "failed", {
                "provider": provider,
                "status": "missing",
                "code": "cli-not-found",
                "error": f"{provider} CLI binary not found",
            }
        except OSError:
            return "failed", {
                "provider": provider,
                "status": "unknown",
                "code": "spawn-error",
                "error": "failed to start login subprocess",
            }

        allowed_hosts = VERIFICATION_HOSTS[provider]
        deadline = float(self.clock()) + self.login_timeout_seconds
        lines_q, reader = _start_line_reader(proc.stdout)
        verification_url: str | None = None
        user_code: str | None = None
        last_progress_sent: dict | None = None
        last_progress_at = 0.0
        last_code_poll_at = 0.0
        code_submitted = False
        eof_seen = False

        try:
            while True:
                now = float(self.clock())
                if self._stop.is_set():
                    _terminate_process(proc)
                    return "failed", {
                        "provider": provider,
                        "code": "cancelled",
                        "cancelled": True,
                        "error": "worker stopped",
                    }
                if now >= deadline:
                    _terminate_process(proc)
                    return "failed", {
                        "provider": provider,
                        "code": "timeout",
                        "error": "sign-in timed out",
                    }

                wait_slice = min(0.25, max(0.01, deadline - now))
                try:
                    item = lines_q.get(timeout=wait_slice)
                except queue.Empty:
                    item = "__NO_LINE__"

                if item is None:
                    eof_seen = True
                elif item != "__NO_LINE__":
                    if verification_url is None:
                        found_url = extract_verification_url(item, allowed_hosts)
                        if found_url:
                            verification_url = found_url
                    if need_device_code and user_code is None:
                        found_code = extract_device_code(item)
                        if found_code:
                            user_code = found_code

                # Send initial progress as soon as required prompt fields are captured.
                progress_payload: dict | None = None
                if need_device_code:
                    if verification_url and user_code:
                        progress_payload = {
                            "stage": "device-code",
                            "verificationUrl": verification_url,
                            "userCode": user_code,
                        }
                elif need_code_paste:
                    if verification_url and not code_submitted:
                        progress_payload = {
                            "stage": "awaiting-code",
                            "verificationUrl": verification_url,
                        }
                else:
                    if verification_url:
                        progress_payload = {
                            "stage": "browser-link",
                            "verificationUrl": verification_url,
                        }

                now = float(self.clock())
                if progress_payload is not None and (
                    progress_payload != last_progress_sent
                    or (now - last_progress_at) >= self.progress_heartbeat_interval
                ):
                    prog_state = self._post_progress(
                        token, directive_id, progress_payload
                    )
                    last_progress_at = now
                    if prog_state == "cancelled":
                        _terminate_process(proc)
                        return "failed", {
                            "provider": provider,
                            "code": "cancelled",
                            "cancelled": True,
                            "error": "sign-in cancelled",
                        }
                    last_progress_sent = dict(progress_payload)
                    log_event(
                        "model_auth_login_progress",
                        out=self.out,
                        directiveId=directive_id,
                        provider=provider,
                        stage=progress_payload["stage"],
                    )

                if (
                    need_code_paste
                    and verification_url is not None
                    and not code_submitted
                    and (
                        last_code_poll_at == 0.0
                        or (now - last_code_poll_at) >= self.code_poll_interval
                    )
                ):
                    last_code_poll_at = now
                    poll_state, auth_code = self._consume_code(token, directive_id)
                    if poll_state == "cancelled":
                        _terminate_process(proc)
                        return "failed", {
                            "provider": provider,
                            "code": "cancelled",
                            "cancelled": True,
                            "error": "sign-in cancelled or expired",
                        }
                    if poll_state == "code" and auth_code is not None:
                        try:
                            assert proc.stdin is not None
                            proc.stdin.write(auth_code + "\n")
                            proc.stdin.flush()
                            proc.stdin.close()
                        except OSError:
                            _terminate_process(proc)
                            return "failed", {
                                "provider": provider,
                                "code": "stdin-error",
                                "error": "failed to deliver confirmation code to CLI",
                            }
                        code_submitted = True
                        if (
                            self._post_progress(
                                token, directive_id, {"stage": "saving"}
                            )
                            == "cancelled"
                        ):
                            _terminate_process(proc)
                            return "failed", {
                                "provider": provider,
                                "code": "cancelled",
                                "cancelled": True,
                                "error": "sign-in cancelled",
                            }
                        log_event(
                            "model_auth_login_progress",
                            out=self.out,
                            directiveId=directive_id,
                            provider=provider,
                            stage="saving",
                        )

                rc = proc.poll()
                if rc is not None and (eof_seen or lines_q.empty()):
                    reader.join(timeout=0.5)
                    if rc == 0:
                        if not need_code_paste or not code_submitted:
                            if (
                                self._post_progress(
                                    token, directive_id, {"stage": "saving"}
                                )
                                == "cancelled"
                            ):
                                return "failed", {
                                    "provider": provider,
                                    "code": "cancelled",
                                    "cancelled": True,
                                    "error": "sign-in cancelled",
                                }
                        return "done", {"provider": provider, "status": "ok"}
                    return "failed", {
                        "provider": provider,
                        "status": "expired",
                        "code": "login-failed",
                        "error": f"login CLI exited with status {rc}",
                    }
        finally:
            self._clear_active_proc(proc)
            _terminate_process(proc)

    def _execute_antigravity_logout(self, spec: dict | None) -> tuple[str, dict]:
        """Remove local Antigravity OAuth/session files and confirm sign-out via `agy usage`."""
        home_raw = os.environ.get("HOME")
        home_dir = Path(home_raw) if home_raw else Path.home()
        agy_dir = home_dir / ".gemini" / "antigravity-cli"
        targets = (
            agy_dir / "antigravity-oauth-token",
            agy_dir / "cache" / "onboarding.json",
        )
        for path in targets:
            try:
                if path.exists() or path.is_symlink():
                    path.unlink()
            except OSError as exc:
                return "failed", {
                    "provider": "antigravity",
                    "code": "logout-error",
                    "error": f"failed to remove local antigravity session: {exc}",
                }

        check_cmd = (
            list(spec["checkCommand"])
            if spec and spec.get("checkCommand")
            else ["agy", "usage"]
        )
        cmd = self._resolve_command("antigravity", check_cmd)
        if not cmd:
            return "done", {"provider": "antigravity", "status": "missing"}

        try:
            proc = self.run(cmd, capture_output=True, text=True, timeout=30)
        except FileNotFoundError:
            return "done", {"provider": "antigravity", "status": "missing"}
        except subprocess.TimeoutExpired:
            return "failed", {
                "provider": "antigravity",
                "code": "timeout",
                "error": "logout verification command timed out",
            }
        except OSError:
            return "failed", {
                "provider": "antigravity",
                "code": "logout-error",
                "error": "logout verification command failed",
            }

        if proc.returncode == 1:
            return "done", {"provider": "antigravity", "status": "missing"}
        if proc.returncode == 0:
            return "failed", {
                "provider": "antigravity",
                "code": "logout-failed",
                "error": "antigravity session is still active after removing local token",
            }
        return "failed", {
            "provider": "antigravity",
            "code": "logout-failed",
            "error": f"logout verification CLI exited with status {proc.returncode}",
        }

    def _execute_logout(self, params: dict) -> tuple[str, dict]:
        provider = canonical_provider(params.get("provider"))
        if not provider:
            return "rejected", {
                "code": "invalid-params",
                "error": "unsupported provider",
            }

        spec = _failover.provider_spec(PROVIDER_TO_FAILOVER_KEY[provider])
        if provider == "antigravity":
            return self._execute_antigravity_logout(spec)

        logout_cmd = (
            list(spec["logoutCommand"]) if spec and spec.get("logoutCommand") else None
        )
        if not logout_cmd:
            return "rejected", {
                "code": "invalid-params",
                "error": "logout not supported",
            }

        cmd = self._resolve_command(provider, logout_cmd)
        if not cmd:
            return "done", {"provider": provider, "status": "missing"}

        try:
            proc = self.run(cmd, capture_output=True, text=True, timeout=30)
        except FileNotFoundError:
            return "done", {"provider": provider, "status": "missing"}
        except subprocess.TimeoutExpired:
            return "failed", {
                "provider": provider,
                "code": "timeout",
                "error": "logout command timed out",
            }
        except OSError:
            return "failed", {
                "provider": provider,
                "code": "logout-error",
                "error": "logout command failed",
            }

        if proc.returncode != 0:
            return "failed", {
                "provider": provider,
                "code": "logout-failed",
                "error": f"logout CLI exited with status {proc.returncode}",
            }
        return "done", {"provider": provider, "status": "missing"}

    def _execute_clear_cooldown(self, params: dict) -> tuple[str, dict]:
        provider = canonical_provider(params.get("provider"))
        if not provider:
            provider = provider_from_profile_id(params.get("profileId"))
        if not provider:
            return "rejected", {
                "code": "invalid-params",
                "error": "unsupported provider or profileId",
            }

        candidates = [provider, PROVIDER_TO_FAILOVER_KEY[provider]]
        for alias, canon in PROVIDER_ALIASES.items():
            if canon == provider and alias not in candidates:
                candidates.append(alias)
        for entry in self.cfg.get("harnesses") or []:
            if (
                _entry_canonical_provider(entry) == provider
                and entry.get("name") not in candidates
            ):
                candidates.append(entry["name"])

        cleared = False
        for name in candidates:
            if self.cooldown_store.clear_cooldown(name, now=self.clock()):
                cleared = True
        log_event(
            "model_auth_clear_cooldown",
            out=self.out,
            provider=provider,
            status="cleared" if cleared else "none",
        )
        return "done", {"provider": provider, "status": "ok"}

    def execute_directive(self, token: str, directive: dict) -> dict:
        directive_id = directive.get("id")
        dtype = directive.get("type")
        if not isinstance(directive_id, str) or not DIRECTIVE_ID_RE.fullmatch(
            directive_id
        ):
            return {"status": "rejected", "result": {"code": "invalid-directive"}}
        if not isinstance(dtype, str) or not dtype:
            return {"status": "rejected", "result": {"code": "invalid-directive"}}

        params = (
            directive.get("params") if isinstance(directive.get("params"), dict) else {}
        )
        log_event(
            "model_auth_directive_received",
            out=self.out,
            directiveId=directive_id,
            directiveType=dtype,
        )

        if dtype == "model-auth-login":
            term_status, result = self._execute_login(token, directive_id, params)
            if result.get("cancelled"):
                # Cancelled by hub (409/410) or worker stop: best-effort complete if stopped locally.
                if self._stop.is_set():
                    self._complete_directive(token, directive_id, term_status, result)
            else:
                self._complete_directive(token, directive_id, term_status, result)
            self._discovered_models_cache.clear()
            self.push_status(token, force_discover=True)
            log_event(
                "model_auth_directive_finished",
                out=self.out,
                directiveId=directive_id,
                directiveType=dtype,
                provider=result.get("provider"),
                status=term_status,
                code=result.get("code"),
            )
            return {"status": term_status, "result": result}

        if dtype == "model-auth-logout":
            term_status, result = self._execute_logout(params)
            self._complete_directive(token, directive_id, term_status, result)
            self._discovered_models_cache.clear()
            self.push_status(token, force_discover=True)
            log_event(
                "model_auth_directive_finished",
                out=self.out,
                directiveId=directive_id,
                directiveType=dtype,
                provider=result.get("provider"),
                status=term_status,
                code=result.get("code"),
            )
            return {"status": term_status, "result": result}

        if dtype == "model-auth-clear-cooldown":
            term_status, result = self._execute_clear_cooldown(params)
            self._complete_directive(token, directive_id, term_status, result)
            self.push_status(token)
            log_event(
                "model_auth_directive_finished",
                out=self.out,
                directiveId=directive_id,
                directiveType=dtype,
                provider=result.get("provider"),
                status=term_status,
                code=result.get("code"),
            )
            return {"status": term_status, "result": result}

        if dtype == "model-auth-refresh":
            self.sync_config(token)
            ok = self.push_status(token, force_discover=True)
            term_status = "done" if ok else "failed"
            result = (
                {"status": "ok"}
                if ok
                else {"code": "status-failed", "error": "status push failed"}
            )
            self._complete_directive(token, directive_id, term_status, result)
            log_event(
                "model_auth_directive_finished",
                out=self.out,
                directiveId=directive_id,
                directiveType=dtype,
                status=term_status,
                code=result.get("code"),
            )
            return {"status": term_status, "result": result}

        result = {
            "code": "unsupported-directive",
            "error": f"unsupported directive type {dtype}",
        }
        self._complete_directive(token, directive_id, "rejected", result)
        return {"status": "rejected", "result": result}

    def run_once(self, token: str) -> bool:
        now = float(self.clock())
        if now < self._unsupported_until:
            return False
        if (
            self._last_config_at == 0.0
            or (now - self._last_config_at) >= self.config_interval
        ):
            self.sync_config(token)
        if (
            self._status_dirty.is_set()
            or self._last_status_at == 0.0
            or (now - self._last_status_at) >= self.status_interval
        ):
            self._status_dirty.clear()
            self.push_status(token)
        directive = self.pull_directive(token)
        if directive is not None:
            self.execute_directive(token, directive)
            return True
        return False

    def _loop(self) -> None:
        if self.initial_delay > 0 and self._stop.wait(self.initial_delay):
            return
        while not self._stop.is_set():
            token = self._get_token()
            if token:
                try:
                    self.run_once(token)
                except Exception:
                    log_event(
                        "model_auth_worker_error", out=self.out, reason="tick_failed"
                    )
            self._wake.clear()
            if self._stop.is_set():
                break
            now = float(self.clock())
            wait_for = self.poll_interval
            if now < self._unsupported_until:
                wait_for = max(self.poll_interval, self._unsupported_until - now)
            self._wake.wait(timeout=wait_for)
            self._stop.wait(timeout=0)
