#!/usr/bin/env python3
"""Pull harness for an Axle mention responder.

The process long-polls the MCP edge and starts the configured harness only
when a mention is waiting. Tool names come from GET /me. This program has
no allow list. Write and merge tools stay in whatever set the server
returned; merge class is enforced on the control API.

Supports both a single `harness` command (legacy config) and an ordered
`harnesses` failover list with deterministic local quota/429 cooldowns,
per-harness heartbeat health metadata, and CLI auth-status / auth-login
helpers. State files and logs record ids and timestamps only — never
message text or OAuth/bearer tokens.

Exit 75 from the harness (or a non-zero exit with deterministic quota/429
output) triggers cooldown and immediate failover to the next ready harness,
or reports heartbeat status quota and releases the claim when all harnesses
are in cooldown.

The wait row carries a work kind: `mention`, `routine`, `event`, or `turn`.
A turn launch gets AXLE_TURN_ID and AXLE_DOOR, with no text or files in argv or the environment.
A routine launch gets AXLE_WORK_KIND, AXLE_ROUTINE, AXLE_RUN_ID, AXLE_SLOT and the caps in the environment, the
routine prompt, and the per-run budget flag (N2). A harness with no budget flag refuses a capped routine.
"""

from __future__ import annotations

import base64
import contextlib
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import UTC, datetime, timedelta
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import codex_sessions as _codex_sessions  # noqa: E402
import failover as _failover  # noqa: E402
import http_safe as _http_safe  # noqa: E402
import model_auth_worker as _model_auth  # noqa: E402
import restricted_session as _restricted  # noqa: E402

WORK_KINDS = ("mention", "routine", "event", "turn", "issue.watch", "plan.finished")
CODING_DISPATCH_KIND = "coding.dispatch"
LEGACY_WAIT_KINDS = ("mention", "routine", "event", "turn", "issue.watch")
EXIT_QUOTA = _failover.EXIT_QUOTA
DEFAULT_COOLDOWN_SECONDS = _failover.DEFAULT_COOLDOWN_SECONDS
MAX_TURN_SECONDS = 3600
DEFAULT_UNCLAIMED_COOLDOWN_SECONDS = _failover.DEFAULT_UNCLAIMED_COOLDOWN_SECONDS
MIN_COOLDOWN_SECONDS = _failover.MIN_COOLDOWN_SECONDS
MAX_COOLDOWN_SECONDS = _failover.MAX_COOLDOWN_SECONDS
CooldownStore = _failover.CooldownStore
is_quota_error = _failover.is_quota_error
check_harness_auth = _failover.check_harness_auth
evaluate_harnesses = _failover.evaluate_harnesses
responder_status_from_harnesses = _failover.responder_status_from_harnesses
subscription_eligible = _failover.subscription_eligible
run_auth_login = _failover.run_auth_login
redact_tokens = _failover.redact_tokens

TOOL_NAME = re.compile(r"^[A-Za-z][A-Za-z0-9_-]*$")
REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$")
_SAFE_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")
_SAFE_CODE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
_SAFE_REPO_RE = re.compile(r"^[A-Za-z0-9._-]{1,100}/[A-Za-z0-9._-]{1,100}$")
_SAFE_WORKFLOW_FILE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.ya?ml$")
_SAFE_LABEL_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9:._-]{0,49}$")
_DECIMAL_INT_RE = re.compile(r"^\d+$")
_ISSUE_WATCH_STATES = frozenset({"open", "closed"})
_ISSUE_WATCH_ACTIONS = frozenset({"wake", "close"})
_ISSUE_WATCH_REASONS = frozenset(
    {"external-comment", "label-signal", "closed", "reopened", "comment-and-state"}
)
_ISSUE_WATCH_CREATOR_KINDS = frozenset(
    {"human", "assistant", "hub-agent", "spoke", "discovered"}
)
_COLLABORATION_LABEL_EXACT = frozenset(
    {
        "awaiting:reporter",
        "awaiting:maintainer",
        "needs:verification",
        "needs:info",
        "needs-verification",
        "needs-info",
        "ready-for-verification",
        "status:blocked",
        "blocked",
    }
)
_PLAN_FINISHED_STATES = frozenset({"done", "failed", "unknown"})
_PLAN_FINISHED_SOURCES = frozenset({"plan", "workflow"})
_PLAN_FINISHED_EXECUTORS = frozenset({"server", "workflow"})
_MAX_ISSUE_WATCH_LABELS = 10
_MAX_SAFE_INT_ID = 1_000_000_000
_MAX_EXTERNAL_COMMENTS = 10_000
BANNED_CONFIG_KEYS = ("allowedTools", "allowed_tools", "tools")
DEFAULT_ROUTINE_PROMPT = HERE / "prompts" / "routine.md"
DEFAULT_PLAN_FINISHED_PROMPT = HERE / "prompts" / "plan-finished.md"
DEFAULT_STATE_FILENAME = ".axle-assistant-state.json"
DEFAULT_TOKEN_REFRESH_SECONDS = 240
MIN_TOKEN_REFRESH_SECONDS = 30
MAX_TOKEN_REFRESH_SECONDS = 3600
DEFAULT_MAX_CONCURRENT = 1
MIN_MAX_CONCURRENT = 1
MAX_MAX_CONCURRENT = 16
DEFAULT_MAX_PER_HARNESS = 1
MIN_MAX_PER_HARNESS = 1
MAX_MAX_PER_HARNESS = 16
DEFAULT_SHUTDOWN_GRACE_SECONDS = 5.0
DEFAULT_DUPLICATE_BACKOFF_SECONDS = 0.25
MAX_WAIT_EXCLUDE_POST_IDS = 16
DEFERRED_WAIT_TIMEOUT_CAP_SECONDS = 5
_SAFE_EXCLUDE_POST_ID_RE = re.compile(r"^[A-Za-z0-9._:@/-]{1,128}$")
PROMPT_FLAG = "--append-system-prompt-file"
ENV_FROM_ROW = (
    ("postId", "AXLE_MENTION_POST_ID"),
    ("turnId", "AXLE_TURN_ID"),
    ("door", "AXLE_DOOR"),
    ("rootId", "AXLE_MENTION_ROOT_ID"),
    ("channelId", "AXLE_CHANNEL_ID"),
    ("channelName", "AXLE_CHANNEL_NAME"),
    ("rule", "AXLE_RULE"),
    ("mention", "AXLE_MENTION"),
    ("routine", "AXLE_ROUTINE"),
    ("runId", "AXLE_RUN_ID"),
    ("slot", "AXLE_SLOT"),
    ("cardId", "AXLE_CARD_ID"),
    ("reason", "AXLE_WORK_REASON"),
    ("event", "AXLE_EVENT"),
)


class ConfigError(Exception):
    pass


class HttpStatusError(ConfigError):
    """HTTP or transport failure with a safe status class (no response body or tokens)."""

    def __init__(
        self,
        message: str,
        *,
        status: int | None = None,
        status_class: str = "network",
        already_replied: bool = False,
        not_claimed: bool = False,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.status_class = status_class
        self.already_replied = already_replied
        self.not_claimed = not_claimed


class CapError(Exception):
    """The row has a cost cap this harness cannot enforce."""


def load_config(path: str | Path) -> dict:
    cfg_path = Path(path).resolve()
    return load_config_dict(
        json.loads(cfg_path.read_text(encoding="utf-8")), base_dir=cfg_path.parent
    )


def _validate_flag(value, field: str) -> str | None:
    if value is not None and not isinstance(value, str):
        raise ConfigError(f"{field} must be a string or null")
    if isinstance(value, str) and (not value.startswith("-") or " " in value):
        raise ConfigError(f"{field} must be one flag or null")
    return value


def _validate_cooldown(raw: dict, default_seconds: int) -> int:
    has_sec = "cooldownSeconds" in raw
    has_min = "cooldownMinutes" in raw
    if has_sec and has_min:
        raise ConfigError("set either cooldownSeconds or cooldownMinutes, not both")
    if has_sec:
        val = raw["cooldownSeconds"]
        if (
            isinstance(val, bool)
            or not isinstance(val, int)
            or not MIN_COOLDOWN_SECONDS <= val <= MAX_COOLDOWN_SECONDS
        ):
            raise ConfigError(
                f"cooldownSeconds must be an integer from {MIN_COOLDOWN_SECONDS} to {MAX_COOLDOWN_SECONDS}"
            )
        return val
    if has_min:
        val = raw["cooldownMinutes"]
        if (
            isinstance(val, bool)
            or not isinstance(val, int)
            or not 1 <= val <= (MAX_COOLDOWN_SECONDS // 60)
        ):
            raise ConfigError("cooldownMinutes must be an integer from 1 to 1440")
        return val * 60
    return default_seconds


def _validate_unclaimed_cooldown(raw: dict) -> int:
    if "unclaimedCooldownSeconds" not in raw:
        return DEFAULT_UNCLAIMED_COOLDOWN_SECONDS
    val = raw["unclaimedCooldownSeconds"]
    if (
        isinstance(val, bool)
        or not isinstance(val, int)
        or not MIN_COOLDOWN_SECONDS <= val <= MAX_COOLDOWN_SECONDS
    ):
        raise ConfigError(
            f"unclaimedCooldownSeconds must be an integer from {MIN_COOLDOWN_SECONDS} to {MAX_COOLDOWN_SECONDS}"
        )
    return val


def _validate_concurrency_int(
    raw: dict,
    field: str,
    default: int,
    *,
    minimum: int = MIN_MAX_CONCURRENT,
    maximum: int = MAX_MAX_CONCURRENT,
) -> int:
    if field not in raw:
        return default
    val = raw[field]
    if (
        isinstance(val, bool)
        or not isinstance(val, int)
        or not minimum <= val <= maximum
    ):
        raise ConfigError(f"{field} must be an integer from {minimum} to {maximum}")
    return val


def _validate_harness_argv(argv, label: str = "harness") -> list[str]:
    if not _string_list(argv, allow_empty=True):
        raise ConfigError(f"{label} must be a non-empty list of strings")
    for arg in argv:
        if arg == "--allowedTools" or arg.startswith("mcp__"):
            raise ConfigError(f"{label} must not name tools; the server publishes them")
    return list(argv)


def _validate_quota_exit_codes(raw) -> list[int]:
    if raw is None:
        return [EXIT_QUOTA]
    if not isinstance(raw, list) or not raw:
        raise ConfigError("quotaExitCodes must be a non-empty list of integers")
    codes: list[int] = []
    for item in raw:
        if isinstance(item, bool) or not isinstance(item, int) or not 1 <= item <= 255:
            raise ConfigError("quotaExitCodes entries must be integers from 1 to 255")
        if item not in codes:
            codes.append(item)
    return codes


def _validate_quota_patterns(raw) -> list[str]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise ConfigError("quotaPatterns must be a list of regex strings")
    patterns: list[str] = []
    for item in raw:
        if not isinstance(item, str) or not item:
            raise ConfigError("quotaPatterns entries must be non-empty strings")
        try:
            re.compile(item, re.IGNORECASE)
        except re.error as err:
            raise ConfigError(f"invalid quotaPatterns regex: {err}") from None
        patterns.append(item)
    return patterns


def _parse_harness_entry(
    raw_entry,
    *,
    default_flag,
    has_top_flag: bool,
    default_prefix: str,
    default_routine_prompt: str | None,
    default_cooldown: int,
    default_max_per_harness: int = DEFAULT_MAX_PER_HARNESS,
) -> dict:
    if not isinstance(raw_entry, dict):
        raise ConfigError("each harnesses entry must be an object")
    for key in BANNED_CONFIG_KEYS:
        if key in raw_entry:
            raise ConfigError(
                f"harness entry must not list tools ({key}); the server publishes them"
            )
    name = raw_entry.get("name")
    if not isinstance(name, str) or not _failover.SLUG_RE.fullmatch(name):
        raise ConfigError("each harnesses entry requires a short slug name")
    has_harness = "harness" in raw_entry
    has_command = "command" in raw_entry
    if has_harness == has_command:
        raise ConfigError(f"harness {name} must set exactly one of harness or command")
    argv = _validate_harness_argv(
        raw_entry["harness"] if has_harness else raw_entry["command"],
        label=f"harness {name}",
    )
    is_claude = Path(argv[0]).name == "claude"
    if "allowedToolsFlag" in raw_entry:
        flag = _validate_flag(raw_entry["allowedToolsFlag"], "allowedToolsFlag")
    elif has_top_flag:
        flag = default_flag
    else:
        flag = "--allowedTools" if is_claude else None
    prefix = raw_entry.get("toolPrefix", default_prefix)
    if not isinstance(prefix, str) or " " in prefix or "," in prefix:
        raise ConfigError("toolPrefix is one harness prefix, not a tool list")
    default_budget = "--max-budget-usd" if is_claude else None
    budget_flag = _validate_flag(
        raw_entry.get("budgetFlag", default_budget), "budgetFlag"
    )
    turns_flag = _validate_flag(raw_entry.get("turnsFlag"), "turnsFlag")
    routine_prompt = raw_entry.get("routinePrompt", default_routine_prompt)
    if routine_prompt is not None and not isinstance(routine_prompt, str):
        raise ConfigError("routinePrompt must be a path or null")
    plan_finished_prompt = raw_entry.get(
        "planFinishedPrompt", str(DEFAULT_PLAN_FINISHED_PROMPT)
    )
    if plan_finished_prompt is not None and not isinstance(plan_finished_prompt, str):
        raise ConfigError("planFinishedPrompt must be a path or null")
    cooldown = _validate_cooldown(raw_entry, default_cooldown)
    quota_codes = _validate_quota_exit_codes(raw_entry.get("quotaExitCodes"))
    quota_patterns = _validate_quota_patterns(raw_entry.get("quotaPatterns"))

    explicit_provider = raw_entry.get("provider")
    if explicit_provider is not None and (
        not isinstance(explicit_provider, str) or not explicit_provider.strip()
    ):
        raise ConfigError("provider must be a non-empty string")
    provider, detected_known_cli = _failover.infer_provider(
        argv, explicit=explicit_provider, fallback_name=name
    )

    auth_check_cmd = raw_entry.get("authCheckCommand")
    if auth_check_cmd is not None and not _string_list(auth_check_cmd):
        raise ConfigError("authCheckCommand must be a non-empty list of strings")
    auth_login_cmd = raw_entry.get("authLoginCommand")
    if auth_login_cmd is not None and not _string_list(auth_login_cmd):
        raise ConfigError("authLoginCommand must be a non-empty list of strings")
    auth_flow = raw_entry.get("authFlow")
    if auth_flow is not None and auth_flow not in ("device-code", "interactive"):
        raise ConfigError("authFlow must be device-code or interactive")
    reauth_cmd = raw_entry.get("reauthCommand")
    if reauth_cmd is not None and (
        not isinstance(reauth_cmd, str) or not reauth_cmd.strip()
    ):
        raise ConfigError("reauthCommand must be a non-empty string")
    auth_check = raw_entry.get("authCheck")
    if auth_check is not None and not isinstance(auth_check, bool):
        raise ConfigError("authCheck must be a boolean")
    auth_check_enabled = (
        auth_check
        if isinstance(auth_check, bool)
        else (bool(auth_check_cmd) or detected_known_cli)
    )
    entry_max_concurrent = _validate_concurrency_int(
        raw_entry,
        "maxConcurrent",
        default_max_per_harness,
        minimum=MIN_MAX_PER_HARNESS,
        maximum=MAX_MAX_PER_HARNESS,
    )

    entry = {
        "name": name,
        "harness": argv,
        "allowedToolsFlag": flag,
        "toolPrefix": prefix,
        "budgetFlag": budget_flag,
        "turnsFlag": turns_flag,
        "routinePrompt": routine_prompt,
        "planFinishedPrompt": plan_finished_prompt,
        "cooldownSeconds": cooldown,
        "quotaExitCodes": quota_codes,
        "quotaPatterns": quota_patterns,
        "provider": provider,
        "authCheckEnabled": auth_check_enabled,
        "maxConcurrent": entry_max_concurrent,
    }
    if auth_check_cmd is not None:
        entry["authCheckCommand"] = list(auth_check_cmd)
    if auth_login_cmd is not None:
        entry["authLoginCommand"] = list(auth_login_cmd)
    if auth_flow is not None:
        entry["authFlow"] = auth_flow
    if reauth_cmd is not None:
        entry["reauthCommand"] = reauth_cmd.strip()
    sub_owner = raw_entry.get("subscriptionOwner")
    if isinstance(sub_owner, str) and sub_owner.strip():
        entry["subscriptionOwner"] = sub_owner.strip()
    return entry


def load_config_dict(raw, *, base_dir: Path | None = None) -> dict:
    if not isinstance(raw, dict):
        raise ConfigError("config must be an object")
    for key in BANNED_CONFIG_KEYS:
        if key in raw:
            raise ConfigError(
                f"config must not list tools ({key}); the server publishes them"
            )
    mcp = str(raw.get("mcpBase") or "").rstrip("/")
    try:
        mcp = _http_safe.require_https_or_loopback(mcp, what="mcpBase")
    except ValueError as err:
        raise ConfigError(str(err)) from None
    responder = raw.get("responder")
    if not isinstance(responder, str) or not _failover.SLUG_RE.fullmatch(responder):
        raise ConfigError("responder must be a short slug")
    token_command = raw.get("tokenCommand")
    if not _string_list(token_command):
        raise ConfigError("tokenCommand must be a non-empty list of strings")

    has_single = "harness" in raw
    has_multi = "harnesses" in raw
    auto_harnesses = raw.get("autoHarnesses", False)
    if not isinstance(auto_harnesses, bool):
        raise ConfigError("autoHarnesses must be a boolean")
    model_auth_enabled = raw.get("modelAuth", True)
    if not isinstance(model_auth_enabled, bool):
        raise ConfigError("modelAuth must be a boolean")
    if has_single and has_multi:
        raise ConfigError("config must set either harness or harnesses, not both")
    if not has_single and not has_multi and not auto_harnesses:
        raise ConfigError("harness must be a non-empty list of strings")

    has_top_flag = "allowedToolsFlag" in raw
    flag = raw.get("allowedToolsFlag", "--allowedTools")
    if flag is not None and not isinstance(flag, str):
        raise ConfigError("allowedToolsFlag must be a string or null")
    if isinstance(flag, str) and (not flag.startswith("-") or " " in flag):
        raise ConfigError("allowedToolsFlag must be one flag")
    prefix = raw.get("toolPrefix", "mcp__axle__")
    if not isinstance(prefix, str) or " " in prefix or "," in prefix:
        raise ConfigError("toolPrefix is one harness prefix, not a tool list")
    routine_prompt = raw.get("routinePrompt", str(DEFAULT_ROUTINE_PROMPT))
    if routine_prompt is not None and not isinstance(routine_prompt, str):
        raise ConfigError("routinePrompt must be a path or null")
    timeout = raw.get("timeoutSeconds", 25)
    if (
        isinstance(timeout, bool)
        or not isinstance(timeout, int)
        or not 0 <= timeout <= 60
    ):
        raise ConfigError("timeoutSeconds must be an integer from 0 to 60")
    interval = raw.get("heartbeatSeconds", 30)
    if (
        isinstance(interval, bool)
        or not isinstance(interval, int)
        or not 1 <= interval <= 60
    ):
        raise ConfigError("heartbeatSeconds must be an integer from 1 to 60")
    cooldown = _validate_cooldown(raw, DEFAULT_COOLDOWN_SECONDS)
    unclaimed_cooldown = _validate_unclaimed_cooldown(raw)
    max_concurrent = _validate_concurrency_int(
        raw,
        "maxConcurrent",
        DEFAULT_MAX_CONCURRENT,
        minimum=MIN_MAX_CONCURRENT,
        maximum=MAX_MAX_CONCURRENT,
    )
    max_per_harness = _validate_concurrency_int(
        raw,
        "maxPerHarness",
        DEFAULT_MAX_PER_HARNESS,
        minimum=MIN_MAX_PER_HARNESS,
        maximum=MAX_MAX_PER_HARNESS,
    )
    token_refresh_seconds = None
    if "tokenRefreshSeconds" in raw:
        val = raw["tokenRefreshSeconds"]
        if (
            isinstance(val, bool)
            or not isinstance(val, int)
            or not MIN_TOKEN_REFRESH_SECONDS <= val <= MAX_TOKEN_REFRESH_SECONDS
        ):
            raise ConfigError(
                f"tokenRefreshSeconds must be an integer from {MIN_TOKEN_REFRESH_SECONDS} to {MAX_TOKEN_REFRESH_SECONDS}"
            )
        token_refresh_seconds = val

    if "stateFile" in raw:
        raw_state = raw["stateFile"]
        if raw_state is not None and (
            not isinstance(raw_state, str) or not raw_state.strip()
        ):
            raise ConfigError("stateFile must be a non-empty path or null")
        if raw_state is None:
            state_file = None
        else:
            state_path = Path(os.path.expanduser(raw_state))
            if not state_path.is_absolute() and base_dir is not None:
                state_path = base_dir / state_path
            state_file = str(state_path)
    elif (has_multi or auto_harnesses) and base_dir is not None:
        state_file = str(base_dir / DEFAULT_STATE_FILENAME)
    else:
        state_file = None

    if "modelAuthStateFile" in raw:
        raw_ma_state = raw["modelAuthStateFile"]
        if raw_ma_state is not None and (
            not isinstance(raw_ma_state, str) or not raw_ma_state.strip()
        ):
            raise ConfigError("modelAuthStateFile must be a non-empty path or null")
        if raw_ma_state is None:
            model_auth_state_file = None
        else:
            ma_path = Path(os.path.expanduser(raw_ma_state))
            if not ma_path.is_absolute() and base_dir is not None:
                ma_path = base_dir / ma_path
            model_auth_state_file = str(ma_path)
    else:
        model_auth_state_file = None

    workspace = raw.get("workspace")
    if workspace is not None:
        if not isinstance(workspace, str) or not workspace.strip():
            raise ConfigError("workspace must be a non-empty path")
        ws_path = Path(os.path.expanduser(workspace))
        if not ws_path.is_absolute() and base_dir is not None:
            ws_path = base_dir / ws_path
        workspace = str(ws_path)

    try:
        restricted_session = _restricted.normalize_restricted_session_mode(
            raw.get("restrictedSession")
        )
    except ValueError as err:
        raise ConfigError(str(err)) from None
    if "cleanEnv" in raw:
        clean_env = raw["cleanEnv"]
        if not isinstance(clean_env, bool):
            raise ConfigError("cleanEnv must be a boolean")
    else:
        clean_env = restricted_session != "off"
    try:
        env_allowlist = _restricted.validate_env_allowlist(raw.get("envAllowlist"))
    except ValueError as err:
        raise ConfigError(str(err)) from None
    harness_path = raw.get("harnessPath")
    if harness_path is not None and (
        not isinstance(harness_path, str) or not harness_path.strip()
    ):
        raise ConfigError("harnessPath must be a non-empty PATH string")

    try:
        codex_resumable = _codex_sessions.parse_codex_resumable_config(
            raw.get("codexResumableSessions"),
            base_dir=base_dir,
            workspace=workspace,
            state_file=state_file,
        )
    except ValueError as err:
        raise ConfigError(str(err)) from None

    restricted_fields: dict = {
        "restrictedSession": restricted_session,
        "cleanEnv": clean_env,
        "envAllowlist": env_allowlist,
        "maxConcurrent": max_concurrent,
        "maxPerHarness": max_per_harness,
        "codexResumableSessions": codex_resumable,
    }
    if harness_path is not None:
        restricted_fields["harnessPath"] = harness_path.strip()
    if token_refresh_seconds is not None:
        restricted_fields["tokenRefreshSeconds"] = token_refresh_seconds
    if isinstance(raw.get("codingDispatch"), bool):
        restricted_fields["codingDispatch"] = raw["codingDispatch"]
    if "planFinished" in raw:
        if not isinstance(raw["planFinished"], bool):
            raise ConfigError("planFinished must be a boolean")
        restricted_fields["planFinished"] = raw["planFinished"]
    op_id = raw.get("operatorId")
    if isinstance(op_id, str) and op_id.strip():
        restricted_fields["operatorId"] = op_id.strip()
    recheck_cmd = raw.get("ownershipRecheckCommand")
    if recheck_cmd is not None:
        if not _string_list(recheck_cmd):
            raise ConfigError(
                "ownershipRecheckCommand must be a non-empty list of strings"
            )
        restricted_fields["ownershipRecheckCommand"] = list(recheck_cmd)

    if has_multi:
        raw_list = raw["harnesses"]
        if not isinstance(raw_list, list) or not raw_list:
            raise ConfigError("harnesses must be a non-empty list")
        entries: list[dict] = []
        seen_names: set[str] = set()
        for item in raw_list:
            entry = _parse_harness_entry(
                item,
                default_flag=flag,
                has_top_flag=has_top_flag,
                default_prefix=prefix,
                default_routine_prompt=routine_prompt,
                default_cooldown=cooldown,
                default_max_per_harness=max_per_harness,
            )
            if entry["name"] in seen_names:
                raise ConfigError(f"duplicate harness name {entry['name']!r}")
            seen_names.add(entry["name"])
            entries.append(entry)
        result_cfg = {
            "heartbeatSeconds": interval,
            "mcpBase": mcp,
            "responder": responder,
            "tokenCommand": token_command,
            "harnesses": entries,
            "allowedToolsFlag": flag,
            "toolPrefix": prefix,
            "timeoutSeconds": timeout,
            "routinePrompt": routine_prompt,
            "cooldownSeconds": cooldown,
            "unclaimedCooldownSeconds": unclaimed_cooldown,
            "stateFile": state_file,
            "autoHarnesses": auto_harnesses,
            "modelAuth": model_auth_enabled,
            "modelAuthStateFile": model_auth_state_file,
            **restricted_fields,
        }
        if workspace is not None:
            result_cfg["workspace"] = workspace
        return result_cfg

    if auto_harnesses and not has_single:
        result_cfg = {
            "heartbeatSeconds": interval,
            "mcpBase": mcp,
            "responder": responder,
            "tokenCommand": token_command,
            "allowedToolsFlag": flag,
            "toolPrefix": prefix,
            "timeoutSeconds": timeout,
            "routinePrompt": routine_prompt,
            "cooldownSeconds": cooldown,
            "unclaimedCooldownSeconds": unclaimed_cooldown,
            "stateFile": state_file,
            "autoHarnesses": True,
            "modelAuth": model_auth_enabled,
            "modelAuthStateFile": model_auth_state_file,
            **restricted_fields,
        }
        if workspace is not None:
            result_cfg["workspace"] = workspace
        return result_cfg

    harness = _validate_harness_argv(raw.get("harness"), label="harness")
    # Claude Code takes a per-run budget; other harnesses name theirs or set null (they then refuse capped routines).
    default_budget = "--max-budget-usd" if Path(harness[0]).name == "claude" else None
    budget_flag = _validate_flag(raw.get("budgetFlag", default_budget), "budgetFlag")
    turns_flag = _validate_flag(raw.get("turnsFlag"), "turnsFlag")
    plan_finished_prompt = raw.get(
        "planFinishedPrompt", str(DEFAULT_PLAN_FINISHED_PROMPT)
    )
    if plan_finished_prompt is not None and not isinstance(plan_finished_prompt, str):
        raise ConfigError("planFinishedPrompt must be a path or null")
    result_cfg = {
        "heartbeatSeconds": interval,
        "mcpBase": mcp,
        "responder": responder,
        "tokenCommand": token_command,
        "harness": harness,
        "allowedToolsFlag": flag,
        "toolPrefix": prefix,
        "timeoutSeconds": timeout,
        "budgetFlag": budget_flag,
        "turnsFlag": turns_flag,
        "routinePrompt": routine_prompt,
        "planFinishedPrompt": plan_finished_prompt,
        "cooldownSeconds": cooldown,
        "unclaimedCooldownSeconds": unclaimed_cooldown,
        "stateFile": state_file,
        "autoHarnesses": auto_harnesses,
        "modelAuth": model_auth_enabled,
        "modelAuthStateFile": model_auth_state_file,
        **restricted_fields,
    }
    if workspace is not None:
        result_cfg["workspace"] = workspace
    return result_cfg


def _string_list(value, allow_empty=False) -> bool:
    if not isinstance(value, list) or not value:
        return False
    return all(isinstance(item, str) and (allow_empty or item) for item in value)


def is_multi_harness(cfg: dict) -> bool:
    return isinstance(cfg.get("harnesses"), list) and bool(cfg["harnesses"])


def configured_harnesses(cfg: dict) -> list[dict]:
    """Return an ordered list of normalized harness entries for single or multi-harness configs."""
    if is_multi_harness(cfg):
        return list(cfg["harnesses"])
    argv = list(cfg["harness"])
    name = cfg.get("responder") or "default"
    provider, detected_known_cli = _failover.infer_provider(
        argv, explicit=cfg.get("provider"), fallback_name=name
    )
    entry = {
        "name": name,
        "harness": argv,
        "allowedToolsFlag": cfg.get("allowedToolsFlag"),
        "toolPrefix": cfg.get("toolPrefix", "mcp__axle__"),
        "budgetFlag": cfg.get("budgetFlag"),
        "turnsFlag": cfg.get("turnsFlag"),
        "routinePrompt": cfg.get("routinePrompt", str(DEFAULT_ROUTINE_PROMPT)),
        "planFinishedPrompt": cfg.get(
            "planFinishedPrompt", str(DEFAULT_PLAN_FINISHED_PROMPT)
        ),
        "cooldownSeconds": cfg.get("cooldownSeconds", DEFAULT_COOLDOWN_SECONDS),
        "quotaExitCodes": cfg.get("quotaExitCodes", [EXIT_QUOTA]),
        "quotaPatterns": cfg.get("quotaPatterns", []),
        "provider": provider,
        "authCheckEnabled": (
            cfg["authCheck"]
            if isinstance(cfg.get("authCheck"), bool)
            else (bool(cfg.get("authCheckCommand")) or detected_known_cli)
        ),
        "maxConcurrent": cfg.get("maxPerHarness", DEFAULT_MAX_PER_HARNESS),
    }
    for extra_key in (
        "authCheckCommand",
        "authLoginCommand",
        "authFlow",
        "reauthCommand",
    ):
        if extra_key in cfg:
            entry[extra_key] = cfg[extra_key]
    return [entry]


def bearer(cfg: dict, run=subprocess.run) -> str:
    proc = run(cfg["tokenCommand"], capture_output=True, text=True, timeout=30)
    if proc.returncode != 0:
        raise ConfigError("tokenCommand failed")
    token = (proc.stdout or "").strip()
    if not token or any(ch.isspace() for ch in token):
        raise ConfigError("tokenCommand must print one bearer token")
    return token


# The MCP URL is explicit. An ambient HTTP_PROXY must not see the bearer.
# Redirects drop Authorization so a 3xx cannot carry the bearer to another host.
_OPENER = _http_safe.build_opener()
MAX_HTTP_BODY = _http_safe.MAX_HTTP_BODY


def http_status_class(value: object) -> str:
    """Map an HTTP status code or exception to a closed, safe status class."""
    code: int | None = None
    if isinstance(value, int) and not isinstance(value, bool):
        code = value
    elif isinstance(value, HttpStatusError):
        if value.status is not None:
            code = value.status
        else:
            return value.status_class
    elif isinstance(value, Exception):
        code = _http_error_code(value)
    if code == 401:
        return "401"
    if code == 403:
        return "403"
    if code == 409:
        return "409"
    if code is not None and 400 <= code < 500:
        return "4xx"
    if code is not None and 500 <= code < 600:
        return "5xx"
    return "network"


def _parse_safe_http_error_flags(raw: bytes) -> tuple[bool, bool]:
    """Extract closed boolean flags (already_replied, not_claimed) from a JSON error body without keeping text."""
    if not raw:
        return False, False
    try:
        parsed = json.loads(raw.decode("utf-8", errors="replace"))
    except (ValueError, UnicodeDecodeError):
        return False, False
    msg = parsed.get("error") if isinstance(parsed, dict) else None
    if not isinstance(msg, str):
        return False, False
    low = msg.lower()
    return ("already replied" in low), ("not claimed" in low)


def http_json(cfg: dict, token: str, method: str, path: str, body=None, timeout=30):
    url = cfg["mcpBase"] + path
    data = None if body is None else json.dumps(body).encode()
    headers = {"authorization": f"Bearer {token}", "accept": "application/json"}
    if data is not None:
        headers["content-type"] = "application/json"
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with _OPENER.open(req, timeout=timeout) as res:
            raw = _http_safe.read_capped(res, MAX_HTTP_BODY)
            if not raw:
                raise HttpStatusError(
                    f"{method} {path} returned an empty body",
                    status_class="network",
                )
            parsed = json.loads(raw.decode())
            return res.status, parsed
    except urllib.error.HTTPError as err:
        try:
            raw_err = _http_safe.read_capped(err, MAX_HTTP_BODY)
        except ValueError:
            raw_err = b""
        already_replied, not_claimed = _parse_safe_http_error_flags(raw_err)
        raise HttpStatusError(
            f"{method} {path} failed ({err.code})",
            status=err.code,
            status_class=http_status_class(err.code),
            already_replied=already_replied,
            not_claimed=not_claimed,
        ) from None
    except (
        urllib.error.URLError,
        TimeoutError,
        json.JSONDecodeError,
        ValueError,
    ) as err:
        raise HttpStatusError(
            f"{method} {path} failed",
            status=None,
            status_class="network",
        ) from err


def allowed_tools(body: dict) -> list[str]:
    tools = body.get("allowedTools") if isinstance(body, dict) else None
    if not isinstance(tools, list) or not tools:
        raise ConfigError("server returned no allowedTools")
    names = []
    for tool in tools:
        if not isinstance(tool, str) or not TOOL_NAME.fullmatch(tool):
            raise ConfigError(
                "server returned a tool name this harness cannot pass through"
            )
        if tool not in names:
            names.append(tool)
    return names


def work_kind(row: dict, cfg: dict | None = None) -> str | None:
    # Older mention rows omit kind. An explicit unknown kind must not launch.
    kind = row.get("kind", "mention") if isinstance(row, dict) else None
    if kind in WORK_KINDS:
        return kind
    if (
        kind == CODING_DISPATCH_KIND
        and isinstance(cfg, dict)
        and cfg.get("codingDispatch") is True
    ):
        return kind
    return None


def build_ownership_recheck(cfg: dict, *, run=subprocess.run):
    """Build a fail-closed failover ownership recheck callback from cfg['ownershipRecheckCommand'], if set."""
    cmd = cfg.get("ownershipRecheckCommand")
    if not _string_list(cmd):
        return None

    def _recheck(entry: dict, row: dict, attempt: int, _last_quota_failure) -> dict:
        env = os.environ.copy()
        env["AXLE_RESPONDER"] = str(cfg.get("responder") or "")
        env["AXLE_HARNESS"] = str(entry.get("name") or "")
        env["AXLE_POST_ID"] = str(row.get("postId") or "")
        env["AXLE_FAILOVER_ATTEMPT"] = str(attempt)
        canonical_issue = row.get("canonicalIssue") if isinstance(row, dict) else None
        if isinstance(canonical_issue, str) and canonical_issue.strip():
            env["AXLE_CANONICAL_ISSUE"] = canonical_issue.strip()
        try:
            proc = run(
                list(cmd),
                env=env,
                capture_output=True,
                text=True,
                timeout=30,
            )
        except (OSError, subprocess.TimeoutExpired):
            return {"ok": False, "reason": "ownership_recheck_failed"}
        stdout = (proc.stdout or "").strip()
        parsed = None
        if stdout.startswith("{"):
            try:
                obj = json.loads(stdout)
                if isinstance(obj, dict):
                    parsed = obj
            except json.JSONDecodeError:
                parsed = None
        if proc.returncode != 0:
            reason = (
                str(parsed.get("reason"))
                if parsed and parsed.get("reason")
                else "ownership_conflict"
            )
            return {"ok": False, "reason": reason}
        if parsed is not None and "ok" in parsed:
            ok = bool(parsed.get("ok"))
            if not ok:
                return {
                    "ok": False,
                    "reason": str(parsed.get("reason") or "ownership_conflict"),
                }
        return {"ok": True}

    return _recheck


def usd_cap(row: dict):
    caps = row.get("caps") if isinstance(row, dict) else None
    value = caps.get("usd_per_run") if isinstance(caps, dict) else None
    return (
        value
        if isinstance(value, (int, float)) and not isinstance(value, bool) and value > 0
        else None
    )


def wait_kinds(cfg: dict) -> str:
    """Comma-separated work kinds for /mentions/wait. Standard pollers include issue.watch; kit/planFinished pollers also add plan.finished."""
    if cfg.get("restrictedSession", "off") != "off" or cfg.get("planFinished") is True:
        return ",".join(WORK_KINDS)
    return ",".join(LEGACY_WAIT_KINDS)


def turns_cap(row: dict) -> int | None:
    caps = row.get("caps") if isinstance(row.get("caps"), dict) else {}
    turns = caps.get("turns")
    return (
        turns
        if isinstance(turns, int) and not isinstance(turns, bool) and turns > 0
        else None
    )


def minutes_cap(row: dict) -> int | None:
    caps = row.get("caps") if isinstance(row.get("caps"), dict) else {}
    minutes = caps.get("minutes")
    return (
        minutes
        if isinstance(minutes, int) and not isinstance(minutes, bool) and minutes > 0
        else None
    )


def harness_argv(cfg: dict, tools: list[str], row: dict | None = None) -> list[str]:
    """Argv for one launch. tools is the server list, unchanged. A routine row swaps in the routine prompt and the
    per-run budget (or AK-D6 turns + minutes cap); a plan.finished row swaps in the plan-finished prompt."""
    if not tools:
        raise ConfigError("refusing to start a harness with an empty tool list")
    argv = list(cfg["harness"])
    argv = _model_auth.inject_model_flag(argv, cfg.get("defaultModel"))
    row = row or {}
    kind = work_kind(row, cfg)
    if kind == "routine":
        prompt = cfg.get("routinePrompt", str(DEFAULT_ROUTINE_PROMPT))
        if prompt and PROMPT_FLAG in argv[:-1]:
            argv[argv.index(PROMPT_FLAG) + 1] = prompt
        cap = usd_cap(row)
        turns = turns_cap(row)
        minutes = minutes_cap(row)
        budget_flag = cfg.get("budgetFlag")
        turns_flag = cfg.get("turnsFlag")
        if cap is not None:
            if budget_flag:
                argv.extend([budget_flag, f"{cap:g}"])
            elif turns_flag and turns is not None and minutes is not None:
                # AK-D6: wall-clock minutes (via run_timeout) + turns cap when harness has no USD flag.
                pass
            else:
                raise CapError(
                    f"routine {row.get('routine')} has a cost cap and this harness has no budgetFlag"
                )
        if turns is not None and turns_flag:
            argv.extend([turns_flag, str(turns)])
    elif kind == "plan.finished":
        prompt = cfg.get("planFinishedPrompt", str(DEFAULT_PLAN_FINISHED_PROMPT))
        if prompt and PROMPT_FLAG in argv[:-1]:
            argv[argv.index(PROMPT_FLAG) + 1] = prompt
    flag = cfg["allowedToolsFlag"]
    if flag:
        argv.append(flag)
        argv.extend(cfg["toolPrefix"] + name for name in tools)
    return argv


def _validated_request_id(row: dict) -> str:
    """Return a bounded Control API request id from a wait row, or empty string if absent/invalid."""
    if not isinstance(row, dict):
        return ""
    caps = row.get("caps") if isinstance(row.get("caps"), dict) else {}
    for candidate in (row.get("requestId"), caps.get("requestId")):
        if isinstance(candidate, str) and REQUEST_ID_RE.fullmatch(candidate):
            return candidate
    return ""


def _validated_match(value, pattern: re.Pattern[str]) -> str:
    if not isinstance(value, str):
        return ""
    trimmed = value.strip()
    return trimmed if pattern.fullmatch(trimmed) else ""


def _validated_enum(value, allowed: frozenset[str]) -> str:
    if not isinstance(value, str):
        return ""
    trimmed = value.strip()
    return trimmed if trimmed in allowed else ""


def _validated_repo(value) -> str:
    repo = _validated_match(value, _SAFE_REPO_RE)
    if not repo:
        return ""
    owner, name = repo.split("/", 1)
    if owner in (".", "..") or name in (".", ".."):
        return ""
    return repo


def _validated_workflow(value) -> str:
    wf = _validated_match(value, _SAFE_WORKFLOW_FILE_RE)
    if not wf or ".." in wf:
        return ""
    return wf


def _validated_int(
    value, *, minimum: int = 1, maximum: int = _MAX_SAFE_INT_ID
) -> int | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, int):
        n = value
    elif isinstance(value, str):
        trimmed = value.strip()
        if not _DECIMAL_INT_RE.fullmatch(trimmed):
            return None
        n = int(trimmed)
    else:
        return None
    return n if minimum <= n <= maximum else None


def _first_valid(candidates, validator) -> str:
    for candidate in candidates:
        out = validator(candidate)
        if out:
            return out
    return ""


def _validated_issue_labels(raw) -> str:
    if not isinstance(raw, list):
        return ""
    seen: set[str] = set()
    labels: list[str] = []
    for item in raw:
        if not isinstance(item, str):
            continue
        label = item.strip().lower()
        if not _SAFE_LABEL_SLUG_RE.fullmatch(label):
            continue
        allowed = (
            label in _COLLABORATION_LABEL_EXACT
            or label.startswith("awaiting:")
            or label.startswith("needs:")
        )
        if not allowed or label in seen:
            continue
        seen.add(label)
        labels.append(label)
        if len(labels) >= _MAX_ISSUE_WATCH_LABELS:
            break
    return ",".join(labels)


def mention_env(
    cfg: dict,
    row: dict,
    *,
    harness_name: str | None = None,
    provider_kind: str | None = None,
    row_id: str | None = None,
    session_tier: str | None = None,
) -> dict:
    if cfg.get("cleanEnv"):
        env = _restricted.build_clean_env(
            provider_kind or "generic",
            harness_path=cfg.get("harnessPath"),
            extra_allowlist=cfg.get("envAllowlist", ()),
        )
    else:
        env = os.environ.copy()
    env.pop("AXLE_MENTION_TEXT", None)
    env["AXLE_RESPONDER"] = cfg["responder"]
    env["AXLE_QUEUE_RESPONDER"] = cfg["responder"]
    if harness_name:
        env["AXLE_HARNESS"] = harness_name
    kind = work_kind(row, cfg)
    env["AXLE_WORK_KIND"] = kind
    canonical_issue = row.get("canonicalIssue") if isinstance(row, dict) else None
    if isinstance(canonical_issue, str) and canonical_issue.strip():
        env["AXLE_CANONICAL_ISSUE"] = canonical_issue.strip()
    resolved_row_id = row_id or _restricted.extract_row_id(row)
    if resolved_row_id:
        env["AXLE_ROW_ID"] = resolved_row_id
    if session_tier:
        env["AXLE_SESSION_TIER"] = session_tier
    for source, dest in ENV_FROM_ROW:
        value = row.get(source)
        env[dest] = value if isinstance(value, str) else ""
    env["AXLE_REQUEST_ID"] = _validated_request_id(row)
    origin = row.get("origin")
    env["AXLE_ORIGIN_ROOT"] = (
        origin.get("rootId", "")
        if isinstance(origin, dict)
        else (row.get("rootId", "") if row.get("rootResolved") else "")
    )
    caps = row.get("caps") if isinstance(row.get("caps"), dict) else {}
    for key, dest in (
        ("usd_per_run", "AXLE_CAP_USD_PER_RUN"),
        ("usd_per_day", "AXLE_CAP_USD_PER_DAY"),
        ("minutes", "AXLE_CAP_MINUTES"),
        ("turns", "AXLE_CAP_TURNS"),
    ):
        value = caps.get(key)
        env[dest] = (
            f"{value:g}"
            if isinstance(value, (int, float)) and not isinstance(value, bool)
            else ""
        )

    # Clear structured issue.watch / plan.finished fields by default so stale parent env never leaks.
    env["AXLE_WORK_SOURCE"] = ""
    for dest in (
        "AXLE_ISSUE_WATCH_ID",
        "AXLE_ISSUE_REPO",
        "AXLE_ISSUE_NUMBER",
        "AXLE_ISSUE_URL",
        "AXLE_ISSUE_STATE",
        "AXLE_ISSUE_ACTION",
        "AXLE_ISSUE_LABELS",
        "AXLE_ISSUE_SEEN_COMMENT_ID",
        "AXLE_ISSUE_EXTERNAL_COMMENTS",
        "AXLE_ISSUE_CREATOR_KIND",
        "AXLE_PLAN_EXECUTOR",
        "AXLE_PLAN_REPO",
        "AXLE_PLAN_WORKFLOW",
        "AXLE_PLAN_PR_NUMBER",
        "AXLE_PLAN_PR_URL",
    ):
        env[dest] = ""

    if kind == "issue.watch":
        issue_repo = _first_valid((row.get("repo"), caps.get("repo")), _validated_repo)
        issue_num = _validated_int(row.get("issueNumber"))
        if issue_num is None:
            issue_num = _validated_int(caps.get("issueNumber"))
        seen_comment_id = _validated_int(
            row.get("seenCommentId"), minimum=1, maximum=9_007_199_254_740_991
        )
        if seen_comment_id is None:
            seen_comment_id = _validated_int(
                caps.get("seenCommentId"), minimum=1, maximum=9_007_199_254_740_991
            )
        ext_comments = _validated_int(
            row.get("externalComments"), minimum=0, maximum=_MAX_EXTERNAL_COMMENTS
        )
        if ext_comments is None:
            ext_comments = _validated_int(
                caps.get("externalComments"), minimum=0, maximum=_MAX_EXTERNAL_COMMENTS
            )
        labels = _validated_issue_labels(
            row.get("addedLabels")
        ) or _validated_issue_labels(caps.get("addedLabels"))
        env["AXLE_WORK_SOURCE"] = "issue.watch"
        env["AXLE_ISSUE_WATCH_ID"] = _first_valid(
            (row.get("watchId"), caps.get("watchId")),
            lambda v: _validated_match(v, _SAFE_ID_RE),
        )
        env["AXLE_ISSUE_REPO"] = issue_repo
        env["AXLE_ISSUE_NUMBER"] = str(issue_num) if issue_num is not None else ""
        env["AXLE_ISSUE_URL"] = (
            f"https://github.com/{issue_repo}/issues/{issue_num}"
            if issue_repo and issue_num is not None
            else ""
        )
        env["AXLE_ISSUE_STATE"] = _first_valid(
            (row.get("state"), caps.get("state")),
            lambda v: _validated_enum(v, _ISSUE_WATCH_STATES),
        )
        env["AXLE_ISSUE_ACTION"] = _first_valid(
            (row.get("action"), caps.get("action")),
            lambda v: _validated_enum(v, _ISSUE_WATCH_ACTIONS),
        )
        env["AXLE_WORK_REASON"] = _first_valid(
            (row.get("reason"), caps.get("reason")),
            lambda v: _validated_enum(v, _ISSUE_WATCH_REASONS),
        )
        env["AXLE_ISSUE_LABELS"] = labels
        env["AXLE_ISSUE_SEEN_COMMENT_ID"] = (
            str(seen_comment_id) if seen_comment_id is not None else ""
        )
        env["AXLE_ISSUE_EXTERNAL_COMMENTS"] = (
            str(ext_comments) if ext_comments is not None else "0"
        )
        env["AXLE_ISSUE_CREATOR_KIND"] = _first_valid(
            (row.get("creatorKind"), caps.get("creatorKind")),
            lambda v: _validated_enum(v, _ISSUE_WATCH_CREATOR_KINDS),
        )

    plan_id = _first_valid(
        (row.get("planId"), caps.get("planId")),
        lambda v: _validated_match(v, _SAFE_ID_RE),
    )
    plan_action_id = _first_valid(
        (row.get("actionId"), caps.get("actionId")),
        lambda v: _validated_match(v, _SAFE_CODE_RE),
    )
    plan_state = _first_valid(
        (row.get("state"), caps.get("state"))
        if kind == "plan.finished"
        else (caps.get("state"),),
        lambda v: _validated_enum(v, _PLAN_FINISHED_STATES),
    )
    plan_num = _validated_int(row.get("n")) if kind == "plan.finished" else None
    if plan_num is None:
        plan_num = _validated_int(caps.get("n"))
    env["AXLE_PLAN_ID"] = plan_id
    env["AXLE_PLAN_ACTION_ID"] = plan_action_id
    env["AXLE_PLAN_STATE"] = plan_state
    env["AXLE_PLAN_NUMBER"] = str(plan_num) if plan_num is not None else ""

    if kind == "plan.finished":
        plan_executor = _first_valid(
            (row.get("executor"), caps.get("executor")),
            lambda v: _validated_enum(v, _PLAN_FINISHED_EXECUTORS),
        )
        plan_source = _first_valid(
            (row.get("source"), caps.get("source")),
            lambda v: _validated_enum(v, _PLAN_FINISHED_SOURCES),
        ) or ("workflow" if plan_executor == "workflow" else "plan")
        plan_repo = _first_valid((row.get("repo"), caps.get("repo")), _validated_repo)
        plan_workflow = _first_valid(
            (row.get("workflow"), caps.get("workflow")), _validated_workflow
        )
        plan_pr_num = _validated_int(row.get("prNumber"))
        if plan_pr_num is None:
            plan_pr_num = _validated_int(caps.get("prNumber"))
        env["AXLE_WORK_SOURCE"] = plan_source
        env["AXLE_PLAN_EXECUTOR"] = plan_executor
        env["AXLE_WORK_REASON"] = _first_valid(
            (row.get("reason"), caps.get("reason")),
            lambda v: _validated_match(v, _SAFE_CODE_RE),
        )
        env["AXLE_RUN_ID"] = _first_valid(
            (row.get("runId"), caps.get("runId")),
            lambda v: _validated_match(v, _SAFE_ID_RE),
        )
        env["AXLE_CARD_ID"] = _first_valid(
            (row.get("cardId"), caps.get("cardId")),
            lambda v: _validated_match(v, _SAFE_ID_RE),
        )
        env["AXLE_PLAN_REPO"] = plan_repo
        env["AXLE_PLAN_WORKFLOW"] = plan_workflow
        env["AXLE_PLAN_PR_NUMBER"] = str(plan_pr_num) if plan_pr_num is not None else ""
        env["AXLE_PLAN_PR_URL"] = (
            f"https://github.com/{plan_repo}/pull/{plan_pr_num}"
            if plan_repo and plan_pr_num is not None
            else ""
        )

    max_turn = row.get("maxTurnSeconds")
    if kind == "turn" or (
        isinstance(max_turn, int) and not isinstance(max_turn, bool) and max_turn > 0
    ):
        budget = run_timeout(row)
        env["AXLE_MAX_TURN_SECONDS"] = str(budget)
        claimed_raw = caps.get("claimedAt")
        base_dt = None
        if isinstance(claimed_raw, str) and claimed_raw.strip():
            try:
                base_dt = datetime.fromisoformat(
                    claimed_raw.strip().replace("Z", "+00:00")
                ).astimezone(UTC)
            except ValueError:
                base_dt = None
        if base_dt is None:
            base_dt = datetime.now(UTC)
        env["AXLE_TURN_DEADLINE_AT"] = (base_dt + timedelta(seconds=budget)).strftime(
            "%Y-%m-%dT%H:%M:%SZ"
        )
    return env


def run_timeout(row: dict) -> int:
    """Seconds before the harness is stopped: turn maxTurnSeconds (default 900, max 3600), or a routine's minutes cap plus one minute when longer."""
    caps = row.get("caps") if isinstance(row.get("caps"), dict) else {}
    minutes = caps.get("minutes")
    if isinstance(minutes, int) and not isinstance(minutes, bool) and minutes > 0:
        return max(900, minutes * 60 + 60)
    max_turn = row.get("maxTurnSeconds")
    if isinstance(max_turn, int) and not isinstance(max_turn, bool) and max_turn > 0:
        return min(max_turn, MAX_TURN_SECONDS)
    return 900


def _acquire_row_session(
    cfg: dict, poller_token: str, row: dict, http
) -> tuple[str | None, str | None, str | None]:
    """Mint a row-scoped restricted JWT when configured (AX2/AX10).

    Returns (row_id, session_token, session_tier). Raises RowSessionError when the run
    must fail closed (required mode, or a claim conflict / invalid response in auto mode).
    """
    mode = cfg.get("restrictedSession", "off")
    if mode == "off":
        return _restricted.extract_row_id(row), None, None
    try:
        row_id, session_token, body = _restricted.mint_row_session(
            cfg, poller_token, row, http, ttl_seconds=run_timeout(row)
        )
        tier = body.get("tier") if isinstance(body.get("tier"), str) else "restricted"
        return row_id, session_token, tier
    except _restricted.RowSessionError as err:
        if mode == "auto" and err.status in (403, 404, 503):
            print(
                json.dumps({"event": "row_session_fallback", "reason": err.reason}),
                flush=True,
            )
            return _restricted.extract_row_id(row), None, None
        print(
            json.dumps({"event": "row_session_failed", "reason": err.reason}),
            flush=True,
        )
        raise


def fetch_allowed(cfg: dict, token: str, http=http_json) -> list[str]:
    _status, body = http(cfg, token, "GET", "/me", None, 30)
    return allowed_tools(body)


def heartbeat(
    cfg: dict,
    token: str,
    status: str,
    http=http_json,
    *,
    harnesses: list[dict] | None = None,
    active_harness: str | None = None,
    busy_slots: int | None = None,
    max_concurrent: int | None = None,
) -> None:
    payload: dict = {"responder": cfg["responder"], "status": status}
    if active_harness:
        payload["activeHarness"] = active_harness
    if busy_slots is not None:
        payload["busySlots"] = max(0, int(busy_slots))
    if max_concurrent is not None:
        payload["maxConcurrent"] = max(1, int(max_concurrent))
    if harnesses is not None:
        payload["harnesses"] = harnesses
    http(
        cfg,
        token,
        "POST",
        "/mentions/heartbeat",
        payload,
        30,
    )


def _jwt_expiry_epoch(token: str) -> tuple[float | None, float | None]:
    """Read numeric (exp, iat) from a JWT payload for proactive refresh scheduling.

    Never verifies signatures or logs token contents; returns (None, None) for opaque tokens.
    """
    if not isinstance(token, str):
        return None, None
    parts = token.split(".")
    if len(parts) != 3 or not parts[1]:
        return None, None
    try:
        padded = parts[1] + "=" * (-len(parts[1]) % 4)
        payload = json.loads(base64.urlsafe_b64decode(padded.encode("ascii")))
    except (ValueError, UnicodeDecodeError):
        return None, None
    if not isinstance(payload, dict):
        return None, None
    raw_exp = payload.get("exp")
    raw_iat = payload.get("iat")
    exp = (
        float(raw_exp)
        if isinstance(raw_exp, (int, float)) and not isinstance(raw_exp, bool)
        else None
    )
    iat = (
        float(raw_iat)
        if isinstance(raw_iat, (int, float)) and not isinstance(raw_iat, bool)
        else None
    )
    return exp, iat


def _token_needs_refresh(
    token: str,
    acquired_at: float,
    now: float,
    *,
    heartbeat_seconds: int = 30,
    refresh_seconds: int = DEFAULT_TOKEN_REFRESH_SECONDS,
) -> bool:
    exp, iat = _jwt_expiry_epoch(token)
    if exp is not None:
        base_margin = max(float(heartbeat_seconds) * 2.0, 60.0)
        if iat is not None and exp > iat:
            ttl = exp - iat
            margin = min(base_margin, max(1.0, ttl * 0.35))
        else:
            margin = base_margin
        return now >= (exp - margin)
    return (now - acquired_at) >= float(refresh_seconds)


HARNESS_VERSION_TIMEOUT_SECONDS = 3.0
HARNESS_VERSION_MAX_CHARS = 80
_VERSION_PROBE_KINDS = frozenset({"claude", "codex", "cursor", "antigravity"})
_VERSION_PROBE_ENV_KEYS = ("HOME", "LANG", "LC_ALL")
_ANSI_ESCAPE_RE = re.compile(
    r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[@-Z\\-_])"
)
_CONTROL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f]")
_harness_version_cache: dict[tuple[str, int], str | None] = {}
_harness_version_lock = threading.Lock()


def _sanitize_harness_version(text: str) -> str | None:
    """Reduce version output to one short, redacted line, or None when nothing is left."""
    for line in _ANSI_ESCAPE_RE.sub("", text or "").splitlines():
        cleaned = redact_tokens(_CONTROL_CHARS_RE.sub("", line).strip())
        if cleaned:
            return cleaned[:HARNESS_VERSION_MAX_CHARS].strip() or None
    return None


def probe_harness_version(
    argv: list[str],
    provider_kind: str | None,
    *,
    search_path: str | None = None,
    run=None,
) -> str | None:
    """Return the CLI version of a known harness executable, or None.

    Runs ``<argv[0]> --version`` with a short timeout and a minimal environment
    of its own, so no harness secret reaches the probe. The result, including a
    failure, is cached per executable path and mtime for the life of the process.
    """
    if provider_kind not in _VERSION_PROBE_KINDS or not argv:
        return None
    try:
        path_value = search_path if search_path else os.environ.get("PATH")
        exe = shutil.which(str(argv[0]), path=path_value)
        if not exe:
            return None
        exe = os.path.abspath(exe)
        key = (exe, os.stat(exe).st_mtime_ns)
    except (OSError, ValueError):
        return None
    with _harness_version_lock:
        if key in _harness_version_cache:
            return _harness_version_cache[key]
    probe_env = {"PATH": path_value or os.defpath, "NO_COLOR": "1", "TERM": "dumb"}
    for name in _VERSION_PROBE_ENV_KEYS:
        if os.environ.get(name):
            probe_env[name] = os.environ[name]
    version: str | None = None
    try:
        proc = (run or subprocess.run)(
            [exe, "--version"],
            env=probe_env,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=HARNESS_VERSION_TIMEOUT_SECONDS,
        )
        if proc.returncode == 0:
            version = _sanitize_harness_version(proc.stdout or "")
    except Exception:
        version = None
    with _harness_version_lock:
        _harness_version_cache[key] = version
    return version


def _launch_harness_version(
    argv: list[str], provider_kind: str | None, env: dict, run_harness
) -> str | None:
    """Version for a launch record. An injected runner starts no CLI, so it has none."""
    if run_harness is not None:
        return None
    return probe_harness_version(argv, provider_kind, search_path=env.get("PATH"))


def _launch_harness_name(cfg: dict, entry: dict, argv: list[str]) -> str:
    """Name of the harness that executes: the configured entry, else the executable."""
    if is_multi_harness(cfg) and entry.get("name"):
        return str(entry["name"])
    return (os.path.basename(str(argv[0])) if argv else "") or "unknown"


def _harness_launch_event(
    cfg: dict,
    row: dict,
    *,
    harness_name: str,
    provider_kind: str | None,
    attempt: int,
    harness_version: str | None,
) -> dict:
    """Build the launch record (no prompt text, output, environment, or credentials)."""
    return {
        "event": "harness_launch",
        "postId": row.get("postId", ""),
        "responder": cfg["responder"],
        "harness": harness_name,
        "provider": (
            provider_kind if provider_kind in _VERSION_PROBE_KINDS else "custom"
        ),
        "attempt": max(0, int(attempt)),
        "harnessVersion": harness_version,
    }


def _log_harness_exit(
    *,
    row_id: str | None,
    post_id: str,
    provider: str | None,
    harness_name: str | None,
    elapsed_seconds: float,
    exit_category: str,
    exit_code: int | None = None,
    already_replied: bool = False,
    responder: str | None = None,
    harness_version: str | None = None,
) -> None:
    """Emit a structured sanitized exit event (no prompt text, output, or credentials)."""
    event: dict = {
        "event": "harness_exit",
        "rowId": row_id or post_id,
        "postId": post_id,
        "responder": responder,
        "harnessVersion": harness_version,
        "provider": provider or "custom",
        "elapsedSeconds": round(max(0.0, float(elapsed_seconds)), 3),
        "exitCategory": exit_category,
        "alreadyReplied": bool(already_replied),
    }
    if harness_name:
        event["harness"] = harness_name
    if exit_code is not None:
        event["exitCode"] = int(exit_code)
    print(json.dumps(event), flush=True)


def release_mention(
    cfg: dict,
    token: str,
    post_id: str,
    http=http_json,
    *,
    category: str | None = None,
    defer: bool = False,
    token_fn=None,
    on_token=None,
) -> str:
    """Drop a reservation when this launch failed (or defer a waking hold when defer=True).

    Returns one of: 'skipped', 'released', 'already_replied', 'conflict', 'error'.
    """
    if not post_id:
        return "skipped"
    payload: dict = {"postId": post_id, "responder": cfg["responder"]}
    if defer:
        payload["defer"] = True
    elif category:
        payload["category"] = category
    active_token = token
    for attempt in range(2):
        try:
            status, body = http(
                cfg,
                active_token,
                "POST",
                "/mentions/release",
                payload,
                30,
            )
            if status == 409:
                msg = (
                    str(body.get("error", "")).lower() if isinstance(body, dict) else ""
                )
                return "conflict" if "not claimed" in msg else "already_replied"
            if status == 200:
                return "released"
            return "error"
        except HttpStatusError as err:
            if err.status == 401 and attempt == 0 and token_fn is not None:
                try:
                    active_token = token_fn()
                    if on_token is not None:
                        on_token(active_token)
                    continue
                except Exception:
                    return "error"
            if err.status == 409:
                return "conflict" if err.not_claimed else "already_replied"
            return "error"
        except ConfigError as err:
            code = _http_error_code(err)
            if code == 401 and attempt == 0 and token_fn is not None:
                try:
                    active_token = token_fn()
                    if on_token is not None:
                        on_token(active_token)
                    continue
                except Exception:
                    return "error"
            if code == 409:
                return (
                    "conflict"
                    if "not claimed" in str(err).lower()
                    else "already_replied"
                )
            return "error"
        except OSError:
            return "error"
    return "error"


_HTTP_CODE_RE = re.compile(r"\((\d{3})\)\s*$")


def _http_error_code(err: Exception) -> int | None:
    if isinstance(err, HttpStatusError):
        return err.status
    match = _HTTP_CODE_RE.search(str(err))
    return int(match.group(1)) if match else None


def _record_renew_outcome(
    claim_state: dict | None, status: int | None, body: object
) -> None:
    if claim_state is None:
        return
    claim_state["renew_calls"] = claim_state.get("renew_calls", 0) + 1
    if status == 200:
        claim_state["renew_ok"] = claim_state.get("renew_ok", 0) + 1
        claim_state["consecutive_transient_errors"] = 0
        row_status = body.get("status") if isinstance(body, dict) else None
        if row_status == "waking":
            claim_state["waking"] = True
        else:
            # Real Control API returns {"status": "acked", ...}; legacy mocks return {"ok": True}.
            claim_state["acked"] = True
    elif status == 409:
        claim_state["renew_refused"] = claim_state.get("renew_refused", 0) + 1
    else:
        # 401/403/5xx/network errors are transient or auth issues, never an immediate lost claim.
        claim_state["renew_transient_errors"] = (
            claim_state.get("renew_transient_errors", 0) + 1
        )
        claim_state["consecutive_transient_errors"] = (
            claim_state.get("consecutive_transient_errors", 0) + 1
        )


def _verify_claim_after_exit_zero(
    cfg: dict,
    token: str,
    post_id: str,
    http,
    claim_state: dict,
    *,
    token_fn=None,
) -> tuple[bool, bool]:
    """Verify whether a harness that exited 0 actually claimed or answered the row.

    Returns (claimed_or_answered, already_released).
    """
    if claim_state.get("acked"):
        return True, False
    payload = {"postId": post_id, "responder": cfg["responder"]}
    active_token = token
    renew_status: int | None = None
    renew_body: object = None
    for attempt in range(2):
        try:
            renew_status, renew_body = http(
                cfg, active_token, "POST", "/mentions/renew", payload, 30
            )
            break
        except ConfigError as err:
            renew_status = _http_error_code(err)
            if renew_status == 401 and attempt == 0 and token_fn is not None:
                try:
                    active_token = token_fn()
                    continue
                except Exception:
                    break
            break
        except OSError:
            renew_status = None
            break

    if renew_status == 200:
        row_status = renew_body.get("status") if isinstance(renew_body, dict) else None
        if row_status == "waking":
            return False, False
        return True, False

    if renew_status == 409:
        # On Control API, 409 from /mentions/renew occurs for BOTH handled/replied rows
        # (answered) and pending rows whose wake expired without a claim (unclaimed).
        # POST /mentions/release is a safe discriminator: it returns 409 without mutating
        # replied/handled rows, and 200 only for pending or unclaimed waking rows.
        release_status: int | None = None
        for attempt in range(2):
            try:
                release_status, _release_body = http(
                    cfg, active_token, "POST", "/mentions/release", payload, 30
                )
                break
            except ConfigError as err:
                release_status = _http_error_code(err)
                if release_status == 401 and attempt == 0 and token_fn is not None:
                    try:
                        active_token = token_fn()
                        continue
                    except Exception:
                        break
                break
            except OSError:
                release_status = None
                break

        if release_status == 409:
            return True, False
        if release_status == 200:
            return False, True
        if claim_state.get("waking") or claim_state.get("renew_refused", 0) > 0:
            return False, False
        return True, False

    if claim_state.get("waking"):
        return False, False
    return True, False


def _finalize_exit_zero(
    cfg: dict,
    token: str,
    post_id: str,
    http,
    claim_state: dict,
    store: CooldownStore,
    clock,
    *,
    harness_name: str | None = None,
    token_fn=None,
) -> str:
    claimed, already_released = _verify_claim_after_exit_zero(
        cfg, token, post_id, http, claim_state, token_fn=token_fn
    )
    if claimed:
        return "answered"
    if not already_released:
        release_mention(cfg, token, post_id, http, token_fn=token_fn)
    duration = cfg.get("unclaimedCooldownSeconds", DEFAULT_UNCLAIMED_COOLDOWN_SECONDS)
    cd = None
    try:
        cd = store.set_row_cooldown(post_id, duration, now=clock())
    except ValueError:
        cd = None
    event: dict = {"event": "harness_unclaimed", "postId": post_id}
    if harness_name:
        event["harness"] = harness_name
    if cd is not None:
        event["cooldownUntil"] = cd["cooldownUntil"]
    print(json.dumps(event), flush=True)
    return "unclaimed"


def _renew_body_already_replied(body: object) -> bool:
    if not isinstance(body, dict):
        return False
    status = str(body.get("status") or "").strip().lower()
    if status in ("replied", "handled"):
        return True
    err_msg = str(body.get("error") or "").strip().lower()
    return "already replied" in err_msg


def _verify_codex_turn_replied_after_exit_zero(
    cfg: dict,
    token: str,
    post_id: str,
    http,
    *,
    token_fn=None,
    on_token=None,
) -> tuple[bool, bool]:
    """Strictly verify server-side terminal reply before committing resumable Codex state.

    Never treats bare `status == "acked"` or `claim_state["acked"]` as replied.
    Returns (replied, already_released).
    """
    payload = {"postId": post_id, "responder": cfg["responder"]}
    active_token = token
    renew_status: int | None = None
    renew_body: object = None
    renew_already_replied = False
    for attempt in range(2):
        try:
            renew_status, renew_body = http(
                cfg, active_token, "POST", "/mentions/renew", payload, 30
            )
            if renew_status == 409:
                renew_already_replied = _renew_body_already_replied(renew_body)
            break
        except HttpStatusError as err:
            renew_status = err.status
            if renew_status == 401 and attempt == 0 and token_fn is not None:
                try:
                    active_token = token_fn()
                    if on_token is not None:
                        on_token(active_token)
                    continue
                except Exception:
                    break
            if renew_status == 409:
                renew_already_replied = bool(err.already_replied)
            break
        except ConfigError as err:
            renew_status = _http_error_code(err)
            if renew_status == 401 and attempt == 0 and token_fn is not None:
                try:
                    active_token = token_fn()
                    if on_token is not None:
                        on_token(active_token)
                    continue
                except Exception:
                    break
            if renew_status == 409:
                renew_already_replied = "already replied" in str(err).lower()
            break
        except OSError:
            renew_status = None
            break

    if renew_status == 200:
        if _renew_body_already_replied(renew_body):
            return True, False
        return False, False

    if renew_status == 409:
        if renew_already_replied:
            return True, False
        rel = release_mention(
            cfg,
            active_token,
            post_id,
            http,
            category="unclaimed_exit",
            token_fn=token_fn,
            on_token=on_token,
        )
        if rel == "already_replied":
            return True, False
        if rel == "released":
            return False, True
        return False, False

    return False, False


def _finalize_codex_exit_zero(
    cfg: dict,
    token: str,
    post_id: str,
    http,
    store: CooldownStore,
    clock,
    *,
    harness_name: str | None = None,
    token_fn=None,
    on_token=None,
) -> str:
    """Finalize exit-0 for resumable Codex runs strictly on confirmed terminal reply."""
    latest_token = [token]

    def _remember_token(fresh: str) -> None:
        latest_token[0] = fresh
        if on_token is not None:
            on_token(fresh)

    replied, already_released = _verify_codex_turn_replied_after_exit_zero(
        cfg,
        latest_token[0],
        post_id,
        http,
        token_fn=token_fn,
        on_token=_remember_token,
    )
    if replied:
        return "answered"
    if not already_released:
        rel = release_mention(
            cfg,
            latest_token[0],
            post_id,
            http,
            category="unclaimed_exit",
            token_fn=token_fn,
            on_token=_remember_token,
        )
        if rel == "already_replied":
            return "answered"
    duration = cfg.get("unclaimedCooldownSeconds", DEFAULT_UNCLAIMED_COOLDOWN_SECONDS)
    cd = None
    try:
        cd = store.set_row_cooldown(post_id, duration, now=clock())
    except ValueError:
        cd = None
    event: dict = {"event": "harness_unclaimed", "postId": post_id}
    if harness_name:
        event["harness"] = harness_name
    if cd is not None:
        event["cooldownUntil"] = cd["cooldownUntil"]
    print(json.dumps(event), flush=True)
    return "unclaimed"


def keepalive(
    cfg: dict,
    token: str,
    post_id: str,
    stop,
    http=http_json,
    token_fn=None,
    on_token=None,
    *,
    heartbeat_meta_fn=None,
    claim_state: dict | None = None,
    clock=time.time,
    slot_tracker: SlotTracker | None = None,
) -> None:
    """Keep the responder and claim alive while the main thread waits on the harness."""
    hb_seconds = cfg.get("heartbeatSeconds", 30)
    refresh_seconds = cfg.get("tokenRefreshSeconds", DEFAULT_TOKEN_REFRESH_SECONDS)
    token_acquired_at = float(clock())
    while not stop.wait(hb_seconds):
        refreshed_this_tick = False
        now = float(clock())
        if token_fn is not None and _token_needs_refresh(
            token,
            token_acquired_at,
            now,
            heartbeat_seconds=hb_seconds,
            refresh_seconds=refresh_seconds,
        ):
            try:
                token = token_fn()
                token_acquired_at = float(clock())
                refreshed_this_tick = True
                if on_token is not None:
                    on_token(token)
            except Exception:
                # A transient credential helper failure must not stop the harness,
                # drop the existing still-valid token, or leak output.
                print(
                    json.dumps({"event": "token_refresh_failed", "proactive": True}),
                    flush=True,
                )

        heartbeat_failed = False
        renew_auth_failed = False
        try:
            extra_harnesses = None
            active_harness = None
            if heartbeat_meta_fn is not None:
                extra_harnesses, active_harness = heartbeat_meta_fn()
            hb_kwargs: dict = {
                "harnesses": extra_harnesses,
                "active_harness": active_harness,
            }
            if slot_tracker is not None:
                hb_kwargs["busy_slots"] = slot_tracker.busy_slots()
                hb_kwargs["max_concurrent"] = slot_tracker.max_concurrent
            heartbeat(cfg, token, "up", http, **hb_kwargs)
        except (ConfigError, OSError) as err:
            heartbeat_failed = True
            print(
                json.dumps(
                    {
                        "event": "heartbeat_failed",
                        "statusClass": http_status_class(err),
                    }
                ),
                flush=True,
            )
        try:
            status, body = http(
                cfg,
                token,
                "POST",
                "/mentions/renew",
                {"postId": post_id, "responder": cfg["responder"]},
                30,
            )
            if status != 200:
                _record_renew_outcome(claim_state, status, body)
                raise HttpStatusError(
                    "renew refused",
                    status=status,
                    status_class=http_status_class(status),
                )
            _record_renew_outcome(claim_state, status, body)
        except (ConfigError, OSError) as err:
            err_code = _http_error_code(err)
            if str(err) != "renew refused":
                _record_renew_outcome(claim_state, err_code, None)
            sc = http_status_class(err)
            if sc == "401":
                renew_auth_failed = True
            # The harness may not have claimed yet, or this may be a transient HTTP blip.
            # Never stop the harness or drop the claim for a single refused/failed renew.
            print(
                json.dumps({"event": "renew_refused", "statusClass": sc}),
                flush=True,
            )
        # Reactive fallback: refresh on heartbeat failure or 401 renew, never on 409 renew alone.
        if (
            (heartbeat_failed or renew_auth_failed)
            and token_fn is not None
            and not refreshed_this_tick
        ):
            try:
                token = token_fn()
                token_acquired_at = float(clock())
                if on_token is not None:
                    on_token(token)
            except Exception:
                # A failed credential helper must not stop the harness or leak its output.
                print(json.dumps({"event": "token_refresh_failed"}), flush=True)


def _extract_run_result(outcome) -> tuple[int, str, str]:
    if isinstance(outcome, int):
        return outcome, "", ""
    if isinstance(outcome, tuple):
        if len(outcome) == 2:
            return int(outcome[0]), "", str(outcome[1] or "")
        if len(outcome) == 3:
            return int(outcome[0]), str(outcome[1] or ""), str(outcome[2] or "")
    if hasattr(outcome, "returncode"):
        return (
            int(outcome.returncode),
            str(getattr(outcome, "stdout", "") or ""),
            str(getattr(outcome, "stderr", "") or ""),
        )
    raise ConfigError("harness runner returned an unexpected result")


def conversation_key(row: dict) -> str | None:
    """Return a stable local serialization key for a turn or mention conversation, or None."""
    if not isinstance(row, dict):
        return None
    kind = work_kind(row)
    if kind == "turn":
        turn_session = row.get("turnSession")
        if isinstance(turn_session, dict):
            skey = turn_session.get("sessionKey")
            if isinstance(skey, str) and skey.strip():
                scope = row.get("door") or row.get("rule") or ""
                return f"turn:{scope}:session:{skey.strip()}"
        conv = row.get("conversationId") or row.get("rootId")
        if isinstance(conv, str) and conv.strip():
            scope = row.get("door") or row.get("rule") or ""
            return f"turn:{scope}:{conv.strip()}"
        return None
    if kind == "mention":
        conv = row.get("conversationId") or row.get("rootId")
        if isinstance(conv, str) and conv.strip():
            scope = row.get("channelId") or row.get("rule") or ""
            return f"mention:{scope}:{conv.strip()}"
        return None
    return None


def _terminate_process(proc: subprocess.Popen) -> None:
    if proc.poll() is not None:
        return
    if os.name == "posix":
        try:
            os.killpg(proc.pid, signal.SIGTERM)
            return
        except ProcessLookupError:
            return
        except OSError:
            pass
    try:
        proc.terminate()
    except OSError:
        pass


def _kill_process(proc: subprocess.Popen) -> None:
    if proc.poll() is not None:
        return
    if os.name == "posix":
        try:
            os.killpg(proc.pid, signal.SIGKILL)
            return
        except ProcessLookupError:
            return
        except OSError:
            pass
    try:
        proc.kill()
    except OSError:
        pass


class SlotTracker:
    """Thread-safe coordinator for concurrent worker slots, per-harness capacity, and conversation ordering."""

    def __init__(
        self,
        max_concurrent: int = DEFAULT_MAX_CONCURRENT,
        max_per_harness: int = DEFAULT_MAX_PER_HARNESS,
    ) -> None:
        self.max_concurrent = max(1, int(max_concurrent))
        self.max_per_harness = max(1, int(max_per_harness))
        self._cond = threading.Condition(threading.Lock())
        self._in_flight_posts: set[str] = set()
        self._in_flight_convs: set[str] = set()
        self._deferred_by_conv: dict[str, set[str]] = {}
        self._busy_harnesses: dict[str, int] = {}
        self._active_workers = 0
        self._active_procs: set[subprocess.Popen] = set()

    def entry_cap(self, entry: dict) -> int:
        raw = entry.get("maxConcurrent")
        if isinstance(raw, int) and not isinstance(raw, bool) and raw >= 1:
            return raw
        return self.max_per_harness

    def busy_counts(self) -> dict[str, int]:
        with self._cond:
            return dict(self._busy_harnesses)

    def busy_slots(self) -> int:
        with self._cond:
            return max(self._active_workers, sum(self._busy_harnesses.values()))

    def active_workers(self) -> int:
        with self._cond:
            return self._active_workers

    def is_post_in_flight(self, post_id: str) -> bool:
        with self._cond:
            return post_id in self._in_flight_posts

    def excluded_post_ids(self, limit: int = MAX_WAIT_EXCLUDE_POST_IDS) -> list[str]:
        with self._cond:
            ordered: list[str] = []
            seen: set[str] = set()
            for post_id in sorted(self._in_flight_posts):
                if len(ordered) >= limit:
                    return ordered
                if not _SAFE_EXCLUDE_POST_ID_RE.match(post_id):
                    continue
                seen.add(post_id)
                ordered.append(post_id)
            deferred_posts = sorted(
                {pid for posts in self._deferred_by_conv.values() for pid in posts}
            )
            for post_id in deferred_posts:
                if len(ordered) >= limit:
                    break
                if post_id not in seen and _SAFE_EXCLUDE_POST_ID_RE.match(post_id):
                    seen.add(post_id)
                    ordered.append(post_id)
            return ordered

    def has_deferred_posts(self) -> bool:
        with self._cond:
            return any(self._deferred_by_conv.values())

    def defer_post_for_conversation(self, post_id: str, conv_key: str) -> str:
        """Track a deferred postId while conv_key is active. Returns 'deferred', 'freed', or 'capped'."""
        with self._cond:
            if conv_key not in self._in_flight_convs:
                return "freed"
            bucket = self._deferred_by_conv.get(conv_key)
            if bucket is not None and post_id in bucket:
                return "deferred"
            total_deferred = sum(len(v) for v in self._deferred_by_conv.values())
            if total_deferred >= MAX_WAIT_EXCLUDE_POST_IDS:
                return "capped"
            self._deferred_by_conv.setdefault(conv_key, set()).add(post_id)
            self._cond.notify_all()
            return "deferred"

    def has_capacity_for_any(self, entries: list[dict], states: list[dict]) -> bool:
        with self._cond:
            if self._active_workers >= self.max_concurrent:
                return False
            ready_names = {
                item["name"] for item in states if item.get("status") == "ready"
            }
            free_ready_slots = sum(
                max(
                    0,
                    self.entry_cap(entry) - self._busy_harnesses.get(entry["name"], 0),
                )
                for entry in entries
                if entry["name"] in ready_names
            )
            unassigned_workers = max(
                0, self._active_workers - sum(self._busy_harnesses.values())
            )
            return free_ready_slots > unassigned_workers

    def try_reserve_worker(
        self,
        post_id: str,
        *,
        conv_key: str | None = None,
        ready_entries: list[dict] | None = None,
    ) -> tuple[str, bool, dict | None]:
        """Atomically reserve a worker slot, non-blockingly acquiring conv_key and an idle ready harness.

        Returns (status, conv_acquired, preacquired_harness) where status is one of:
        'reserved', 'in_flight', 'conversation_busy', 'at_capacity'.
        """
        with self._cond:
            if post_id in self._in_flight_posts:
                return "in_flight", False, None
            if conv_key is not None and conv_key in self._in_flight_convs:
                return "conversation_busy", False, None
            if self._active_workers >= self.max_concurrent:
                return "at_capacity", False, None
            preacquired: dict | None = None
            if ready_entries is not None:
                preacquired = self._pick_and_acquire_locked(ready_entries)
                if preacquired is None:
                    return "at_capacity", False, None
            self._in_flight_posts.add(post_id)
            self._active_workers += 1
            conv_acquired = False
            if conv_key is not None:
                self._in_flight_convs.add(conv_key)
                conv_acquired = True
            self._cond.notify_all()
            return "reserved", conv_acquired, preacquired

    def release_worker(self, post_id: str) -> None:
        with self._cond:
            if post_id in self._in_flight_posts:
                self._in_flight_posts.discard(post_id)
                self._active_workers = max(0, self._active_workers - 1)
                self._cond.notify_all()

    def try_acquire_conversation(self, conv_key: str | None) -> bool:
        if conv_key is None:
            return True
        with self._cond:
            if conv_key in self._in_flight_convs:
                return False
            self._in_flight_convs.add(conv_key)
            self._cond.notify_all()
            return True

    def release_conversation(self, conv_key: str | None) -> None:
        if conv_key is None:
            return
        with self._cond:
            self._in_flight_convs.discard(conv_key)
            self._deferred_by_conv.pop(conv_key, None)
            self._cond.notify_all()

    def _pick_and_acquire_locked(self, candidates: list[dict]) -> dict | None:
        best: tuple[int, int, dict] | None = None
        for idx, entry in enumerate(candidates):
            name = entry["name"]
            busy = self._busy_harnesses.get(name, 0)
            if busy >= self.entry_cap(entry):
                continue
            key = (busy, idx)
            if best is None or key < (best[0], best[1]):
                best = (busy, idx, entry)
        if best is None:
            return None
        chosen = best[2]
        name = chosen["name"]
        self._busy_harnesses[name] = self._busy_harnesses.get(name, 0) + 1
        return chosen

    def select_and_acquire_harness(self, candidates: list[dict]) -> dict | None:
        """Select the least-busy eligible harness (config priority tie-breaker) and mark it busy."""
        with self._cond:
            chosen = self._pick_and_acquire_locked(candidates)
            if chosen is not None:
                self._cond.notify_all()
            return chosen

    def release_harness(self, name: str) -> None:
        with self._cond:
            cur = self._busy_harnesses.get(name, 0)
            if cur <= 1:
                self._busy_harnesses.pop(name, None)
            else:
                self._busy_harnesses[name] = cur - 1
            self._cond.notify_all()

    def notify_all(self) -> None:
        with self._cond:
            self._cond.notify_all()

    def wait_for_change(self, timeout: float, *, stop_fn=None) -> None:
        deadline = time.monotonic() + max(0.0, float(timeout))
        with self._cond:
            while True:
                if stop_fn is not None and stop_fn():
                    return
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return
                # Short wait slices guarantee signal-safe stop flags wake promptly.
                before_workers = self._active_workers
                before_busy = dict(self._busy_harnesses)
                before_convs = len(self._in_flight_convs)
                before_deferred = sum(len(v) for v in self._deferred_by_conv.values())
                self._cond.wait(timeout=min(remaining, 0.05))
                if (
                    self._active_workers != before_workers
                    or self._busy_harnesses != before_busy
                    or len(self._in_flight_convs) != before_convs
                    or sum(len(v) for v in self._deferred_by_conv.values())
                    != before_deferred
                ):
                    return

    def register_process(self, proc: subprocess.Popen) -> None:
        with self._cond:
            self._active_procs.add(proc)

    def unregister_process(self, proc: subprocess.Popen) -> None:
        with self._cond:
            self._active_procs.discard(proc)

    def terminate_processes(self) -> None:
        with self._cond:
            procs = list(self._active_procs)
        for proc in procs:
            _terminate_process(proc)

    def kill_processes(self) -> None:
        with self._cond:
            procs = list(self._active_procs)
        for proc in procs:
            _kill_process(proc)


def _execute_harness(
    argv: list[str],
    env: dict,
    row: dict,
    run_harness,
    *,
    slot_tracker: SlotTracker | None = None,
) -> tuple[int, str, str]:
    if run_harness is not None:
        return _extract_run_result(run_harness(argv, env))
    if slot_tracker is None:
        proc = subprocess.run(
            argv,
            env=env,
            timeout=run_timeout(row),
            capture_output=True,
            text=True,
        )
        return proc.returncode, proc.stdout or "", proc.stderr or ""
    popen_kwargs: dict = {
        "env": env,
        "stdout": subprocess.PIPE,
        "stderr": subprocess.PIPE,
        "text": True,
    }
    if os.name == "posix":
        popen_kwargs["start_new_session"] = True
    proc = subprocess.Popen(argv, **popen_kwargs)
    slot_tracker.register_process(proc)
    try:
        stdout, stderr = proc.communicate(timeout=run_timeout(row))
        return proc.returncode, stdout or "", stderr or ""
    except subprocess.TimeoutExpired:
        _terminate_process(proc)
        try:
            proc.communicate(timeout=5)
        except subprocess.TimeoutExpired:
            _kill_process(proc)
            proc.communicate()
        raise
    finally:
        slot_tracker.unregister_process(proc)


def _execute_harness_classified(
    argv: list[str],
    env: dict,
    row: dict,
    run_harness,
    *,
    clock=time.time,
    slot_tracker: SlotTracker | None = None,
) -> tuple[str | None, int | None, str, str, float]:
    """Run the harness and classify subprocess timeouts and spawn errors without leaking output.

    Returns (failure_category, exit_code, stdout, stderr, elapsed_seconds).
    Bare TimeoutError is re-raised so unexpected runner exceptions still surface.
    """
    started_at = float(clock())
    try:
        code, stdout, stderr = _execute_harness(
            argv, env, row, run_harness, slot_tracker=slot_tracker
        )
        elapsed = max(0.0, float(clock()) - started_at)
        return None, code, stdout, stderr, elapsed
    except subprocess.TimeoutExpired:
        elapsed = max(0.0, float(clock()) - started_at)
        return "subprocess_timeout", None, "", "", elapsed
    except OSError as err:
        if isinstance(err, TimeoutError):
            raise
        elapsed = max(0.0, float(clock()) - started_at)
        return "spawn_error", None, "", "", elapsed


def _send_codex_session_notice(
    cfg: dict,
    token: str,
    row: dict,
    notice_text: str,
    http,
    *,
    token_fn=None,
    on_token=None,
) -> None:
    """Best-effort, secret-free session notice via trusted poller token on `assistant_progress`."""
    if not notice_text or not isinstance(row, dict) or not row.get("postId"):
        return
    payload = {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": {
            "name": "assistant_progress",
            "arguments": {
                "postId": row["postId"],
                "responder": cfg["responder"],
                "text": notice_text[:500],
            },
        },
    }
    active_token = token
    for attempt in range(2):
        try:
            http(cfg, active_token, "POST", "/mcp", payload, 15)
            return
        except ConfigError as err:
            if _http_error_code(err) == 401 and attempt == 0 and token_fn is not None:
                try:
                    active_token = token_fn()
                    if on_token is not None:
                        on_token(active_token)
                    continue
                except Exception:
                    return
            return
        except Exception:
            return


def _probe_turn_already_replied(
    cfg: dict,
    token: str,
    post_id: str,
    http,
    *,
    token_fn=None,
    on_token=None,
) -> bool:
    """Non-mutating check whether a turn already received its terminal reply."""
    if not post_id:
        return False
    payload = {"postId": post_id, "responder": cfg["responder"]}
    active_token = token
    for attempt in range(2):
        try:
            status, body = http(
                cfg,
                active_token,
                "POST",
                "/mentions/renew",
                payload,
                15,
            )
            if status == 409:
                return _renew_body_already_replied(body)
            return status == 200 and _renew_body_already_replied(body)
        except HttpStatusError as err:
            if err.status == 401 and attempt == 0 and token_fn is not None:
                try:
                    active_token = token_fn()
                    if on_token is not None:
                        on_token(active_token)
                    continue
                except Exception:
                    return False
            return err.status == 409 and bool(err.already_replied)
        except ConfigError as err:
            code = _http_error_code(err)
            if code == 401 and attempt == 0 and token_fn is not None:
                try:
                    active_token = token_fn()
                    if on_token is not None:
                        on_token(active_token)
                    continue
                except Exception:
                    return False
            return code == 409 and "already replied" in str(err).lower()
        except OSError:
            return False
    return False


def _log_codex_session_event(
    event_name: str,
    turn_ctx: dict,
    *,
    slot_id: str | None = None,
    reason: str | None = None,
) -> None:
    """Emit a strictly secret-free and transcript-free Codex session lifecycle event."""
    payload: dict = {
        "event": event_name,
        "turnId": turn_ctx["turnId"],
        "postId": turn_ctx["postId"],
        "bindingKey": turn_ctx["bindingKey"],
    }
    if slot_id:
        payload["slotId"] = slot_id
    if reason:
        payload["reason"] = reason
    print(json.dumps(payload), flush=True)


def _finalize_codex_session(
    codex_run: dict | None,
    *,
    answered: bool,
    clock=time.time,
) -> None:
    """Commit persisted session state on answered turns or clean up uncommitted slots."""
    if not codex_run or codex_run.get("duplicate"):
        return
    store = codex_run["store"]
    turn_ctx = codex_run["turn_ctx"]
    plan = codex_run["plan"]
    if answered:
        store.commit_turn_success(
            turn_ctx,
            plan,
            thread_id=codex_run.get("thread_id"),
            now=clock(),
        )
    else:
        store.cleanup_uncommitted_slot(plan)


def _run_harness_for_attempt(
    cfg: dict,
    entry: dict,
    argv: list[str],
    env: dict[str, str],
    row: dict,
    *,
    token: str | None = None,
    get_token=None,
    token_fn=None,
    on_token=None,
    session_token: str | None,
    http,
    run_harness,
    clock,
    slot_tracker: SlotTracker | None,
    lock_stack: contextlib.ExitStack,
    launch_event: dict | None = None,
) -> tuple[str | None, int | None, str, str, float, dict | None]:
    """Execute one harness attempt, activating opt-in resumable Codex sessions when configured."""

    def _log_launch() -> None:
        if launch_event is not None:
            sys.stdout.write(json.dumps(launch_event) + "\n")
            sys.stdout.flush()

    resumable_cfg = cfg.get("codexResumableSessions")
    if (
        not isinstance(resumable_cfg, dict)
        or resumable_cfg.get("enabled") is not True
        or work_kind(row, cfg) != "turn"
        or not _codex_sessions.is_codex_exec_argv(argv, entry.get("provider"))
    ):
        with _restricted.prepare_isolated_run(cfg, entry, argv, env, session_token) as (
            run_argv,
            run_env,
        ):
            _log_launch()
            failure_category, code, stdout, stderr, elapsed = (
                _execute_harness_classified(
                    run_argv,
                    run_env,
                    row,
                    run_harness,
                    clock=clock,
                    slot_tracker=slot_tracker,
                )
            )
        return failure_category, code, stdout, stderr, elapsed, None

    def _poller_token() -> str:
        return get_token() if get_token is not None else (token or "")

    turn_ctx = _codex_sessions.extract_verified_turn_session(
        row, responder=cfg["responder"]
    )
    if turn_ctx is None or not resumable_cfg.get("storeDir"):
        print(
            json.dumps(
                {
                    "event": "codex_session_bypass",
                    "postId": row.get("postId", ""),
                    "reason": "missing_verified_session_context",
                }
            ),
            flush=True,
        )
        with _restricted.prepare_isolated_run(cfg, entry, argv, env, session_token) as (
            run_argv,
            run_env,
        ):
            _log_launch()
            failure_category, code, stdout, stderr, elapsed = (
                _execute_harness_classified(
                    run_argv,
                    run_env,
                    row,
                    run_harness,
                    clock=clock,
                    slot_tracker=slot_tracker,
                )
            )
        return failure_category, code, stdout, stderr, elapsed, None

    sess_store = _codex_sessions.CodexSessionStore(
        resumable_cfg["storeDir"],
        ttl_seconds=resumable_cfg.get(
            "ttlSeconds", _codex_sessions.DEFAULT_TTL_SECONDS
        ),
        max_sessions=resumable_cfg.get(
            "maxSessions", _codex_sessions.DEFAULT_MAX_SESSIONS
        ),
        clock=clock,
    )
    lock_stack.enter_context(sess_store.acquire_binding_lock(turn_ctx["bindingKey"]))
    base_ws = _codex_sessions.extract_codex_base_workspace(argv, cfg)
    plan = sess_store.plan_turn(turn_ctx, base_workspace=base_ws, now=clock())

    if plan.action == "duplicate_skip":
        _log_codex_session_event("codex_session_duplicate_skipped", turn_ctx)
        return None, 0, "", "", 0.0, {"duplicate": True}

    _log_codex_session_event(
        f"codex_session_{plan.session_state or 'started'}",
        turn_ctx,
        slot_id=plan.slot_id,
        reason=plan.notice_reason or None,
    )
    if plan.notice_text:
        _send_codex_session_notice(
            cfg,
            _poller_token(),
            row,
            plan.notice_text,
            http,
            token_fn=token_fn,
            on_token=on_token,
        )

    def _invoke(active_plan) -> tuple[str | None, int | None, str, str, float]:
        attempt_argv = _codex_sessions.build_codex_resumable_argv(
            argv,
            workspace_path=active_plan.workspace_path,
            resume_thread_id=(
                active_plan.thread_id if active_plan.action == "resume" else None
            ),
        )
        attempt_env = dict(env)
        attempt_env["AXLE_CODEX_SESSION_STATE"] = active_plan.session_state
        attempt_env["AXLE_CODEX_SESSION_NOTICE"] = active_plan.notice_reason
        with _restricted.prepare_isolated_run(
            cfg,
            entry,
            attempt_argv,
            attempt_env,
            session_token,
            codex_home_override=active_plan.codex_home_path,
        ) as (run_argv, run_env):
            _log_launch()
            return _execute_harness_classified(
                run_argv,
                run_env,
                row,
                run_harness,
                clock=clock,
                slot_tracker=slot_tracker,
            )

    failure_category, code, stdout, stderr, elapsed = _invoke(plan)

    if (
        plan.action == "resume"
        and failure_category is None
        and code not in (None, 0)
        and not is_quota_error(entry, code, stdout, stderr)
        and not _probe_turn_already_replied(
            cfg,
            _poller_token(),
            row["postId"],
            http,
            token_fn=token_fn,
            on_token=on_token,
        )
    ):
        plan = sess_store.allocate_resume_fallback(
            turn_ctx,
            failed_slot_id=plan.slot_id,
            base_workspace=base_ws,
            now=clock(),
        )
        _log_codex_session_event(
            "codex_session_resume_fallback",
            turn_ctx,
            slot_id=plan.slot_id,
            reason=plan.notice_reason,
        )
        if plan.notice_text:
            _send_codex_session_notice(
                cfg,
                _poller_token(),
                row,
                plan.notice_text,
                http,
                token_fn=token_fn,
                on_token=on_token,
            )
        failure_category, code, stdout, stderr, fb_elapsed = _invoke(plan)
        elapsed += fb_elapsed

    extracted_tid = _codex_sessions.extract_thread_id_from_jsonl(stdout)
    codex_run = {
        "duplicate": False,
        "store": sess_store,
        "turn_ctx": turn_ctx,
        "plan": plan,
        "thread_id": extracted_tid or plan.thread_id,
    }
    return failure_category, code, stdout, stderr, elapsed, codex_run


def _make_cached_auth_checker(auth_checker):
    auth_cache: dict[str, bool] = {}

    def cached_auth_checker(entry: dict) -> bool:
        name = entry["name"]
        if name not in auth_cache:
            if auth_checker is not None:
                res = auth_checker(entry)
                auth_cache[name] = bool(res[0]) if isinstance(res, tuple) else bool(res)
            elif entry.get("authCheckEnabled"):
                ok, _reason = check_harness_auth(entry)
                auth_cache[name] = ok
            else:
                auth_cache[name] = True
        return auth_cache[name]

    return cached_auth_checker


def _execute_multi_claimed_row(
    cfg: dict,
    token: str,
    row: dict,
    http,
    run_harness,
    *,
    entries: list[dict],
    initial_states: list[dict],
    initial_active: str | None,
    store: CooldownStore,
    cached_auth_checker,
    token_fn,
    timer_event_factory,
    clock,
    on_cooldown_change=None,
    slot_tracker: SlotTracker | None = None,
    stop_fn=None,
    conv_preacquired: bool = False,
    preacquired_harness: dict | None = None,
    eligibility_checker=None,
    ownership_recheck=None,
) -> str:
    operator_id = cfg.get("operatorId")
    effective_recheck = (
        ownership_recheck
        if ownership_recheck is not None
        else build_ownership_recheck(cfg)
    )

    def is_eligible(cand: dict, active_row: dict | None = None) -> bool:
        ok, _reason = subscription_eligible(
            cand,
            operator_id=operator_id,
            row=active_row,
            eligibility_checker=eligibility_checker,
        )
        return ok

    conv_key = conversation_key(row) if slot_tracker is not None else None
    conv_held = conv_preacquired
    held_initial = preacquired_harness

    def _release_initial_resources() -> None:
        nonlocal conv_held, held_initial
        if held_initial is not None and slot_tracker is not None:
            slot_tracker.release_harness(held_initial["name"])
            held_initial = None
        if conv_held and slot_tracker is not None:
            slot_tracker.release_conversation(conv_key)
            conv_held = False

    try:
        try:
            row_id, session_token, session_tier = _acquire_row_session(
                cfg, token, row, http
            )
        except _restricted.RowSessionError:
            release_mention(cfg, token, row["postId"], http)
            return "session_unavailable"
        try:
            tools = fetch_allowed(cfg, session_token or token, http)
        except ConfigError:
            return "tools_unavailable"

        state_lock = threading.Lock()
        live_meta = {"harnesses": initial_states, "active": initial_active}

        def heartbeat_meta():
            if slot_tracker is not None:
                live_states = evaluate_harnesses(
                    entries,
                    store,
                    now=clock(),
                    auth_checker=cached_auth_checker,
                    busy_counts=slot_tracker.busy_counts(),
                    operator_id=operator_id,
                    row=row,
                    eligibility_checker=eligibility_checker,
                )
                _st, live_active = responder_status_from_harnesses(live_states)
                return live_states, live_active
            with state_lock:
                return list(live_meta["harnesses"]), live_meta["active"]

        current_token = [token]
        claim_state: dict = {}
        stop = timer_event_factory()
        worker = threading.Thread(
            target=keepalive,
            args=(
                cfg,
                token,
                row["postId"],
                stop,
                http,
                token_fn,
                lambda fresh: current_token.__setitem__(0, fresh),
            ),
            kwargs={
                "heartbeat_meta_fn": heartbeat_meta,
                "claim_state": claim_state,
                "clock": clock,
                "slot_tracker": slot_tracker,
            },
            daemon=True,
        )
        worker.start()

        attempted = 0
        saw_cap_error = False
        saw_quota = False
        last_quota_failure: dict | None = None
        terminal_result: str | None = None
        last_harness_name: str | None = None
        last_harness_version: str | None = None
        last_provider: str | None = None
        last_exit_category: str | None = None
        last_exit_code: int | None = None
        last_elapsed: float = 0.0
        codex_run: dict | None = None
        with contextlib.ExitStack() as codex_lock_stack:
            try:
                if slot_tracker is not None and not conv_held:
                    if not slot_tracker.try_acquire_conversation(conv_key):
                        release_mention(
                            cfg,
                            current_token[0],
                            row["postId"],
                            http,
                            defer=True,
                            token_fn=token_fn,
                        )
                        return "conversation_busy"
                    conv_held = True

                cap_failed: set[str] = set()
                quota_failed: set[str] = set()
                seq_idx = 0
                while True:
                    if stop_fn is not None and stop_fn():
                        break
                    entry = None
                    acquired_slot = False
                    if slot_tracker is None:
                        while seq_idx < len(entries):
                            cand = entries[seq_idx]
                            seq_idx += 1
                            if not is_eligible(cand, row):
                                continue
                            if not cached_auth_checker(cand):
                                continue
                            if store.get_active(cand["name"], now=clock()) is not None:
                                continue
                            entry = cand
                            break
                        if entry is None:
                            break
                    else:
                        if held_initial is not None:
                            cand = held_initial
                            held_initial = None
                            if (
                                is_eligible(cand, row)
                                and cached_auth_checker(cand)
                                and store.get_active(cand["name"], now=clock()) is None
                                and cand["name"] not in cap_failed
                                and cand["name"] not in quota_failed
                            ):
                                entry = cand
                                acquired_slot = True
                            else:
                                slot_tracker.release_harness(cand["name"])
                        if entry is None:
                            eligible = [
                                item
                                for item in entries
                                if is_eligible(item, row)
                                and cached_auth_checker(item)
                                and store.get_active(item["name"], now=clock()) is None
                                and item["name"] not in cap_failed
                                and item["name"] not in quota_failed
                            ]
                            if not eligible:
                                break
                            entry = slot_tracker.select_and_acquire_harness(eligible)
                            if entry is None:
                                slot_tracker.wait_for_change(0.25, stop_fn=stop_fn)
                                continue
                            acquired_slot = True
                    try:
                        if attempted > 0 and effective_recheck is not None:
                            recheck = effective_recheck(
                                entry, row, attempted, last_quota_failure
                            )
                            recheck_ok = (
                                bool(recheck.get("ok", True))
                                if isinstance(recheck, dict)
                                else bool(recheck)
                            )
                            if not recheck_ok:
                                reason = (
                                    recheck.get("reason")
                                    if isinstance(recheck, dict)
                                    and recheck.get("reason")
                                    else "ownership_conflict"
                                )
                                print(
                                    json.dumps(
                                        {
                                            "event": "harness_failover_aborted",
                                            "harness": entry["name"],
                                            "postId": row["postId"],
                                            "reason": reason,
                                        }
                                    ),
                                    flush=True,
                                )
                                terminal_result = "ownership_conflict"
                                break
                        try:
                            argv = harness_argv(entry, tools, row)
                        except CapError:
                            saw_cap_error = True
                            cap_failed.add(entry["name"])
                            continue
                        busy_counts = (
                            slot_tracker.busy_counts()
                            if slot_tracker is not None
                            else None
                        )
                        states = evaluate_harnesses(
                            entries,
                            store,
                            now=clock(),
                            auth_checker=cached_auth_checker,
                            busy_counts=busy_counts,
                            operator_id=operator_id,
                            row=row,
                            eligibility_checker=eligibility_checker,
                        )
                        with state_lock:
                            live_meta["harnesses"] = states
                            live_meta["active"] = entry["name"]
                        if attempted > 0:
                            try:
                                hb_kwargs: dict = {
                                    "harnesses": states,
                                    "active_harness": entry["name"],
                                }
                                if slot_tracker is not None:
                                    hb_kwargs["busy_slots"] = slot_tracker.busy_slots()
                                    hb_kwargs["max_concurrent"] = (
                                        slot_tracker.max_concurrent
                                    )
                                heartbeat(
                                    cfg, current_token[0], "up", http, **hb_kwargs
                                )
                            except (ConfigError, OSError) as err:
                                print(
                                    json.dumps(
                                        {
                                            "event": "heartbeat_failed",
                                            "statusClass": http_status_class(err),
                                        }
                                    ),
                                    flush=True,
                                )
                        provider_kind = _restricted.canonical_harness_kind(
                            argv, entry.get("provider")
                        )
                        env = mention_env(
                            cfg,
                            row,
                            harness_name=entry["name"],
                            provider_kind=provider_kind,
                            row_id=row_id,
                            session_tier=session_tier,
                        )
                        harness_version = _launch_harness_version(
                            argv, provider_kind, env, run_harness
                        )
                        launch_event = _harness_launch_event(
                            cfg,
                            row,
                            harness_name=entry["name"],
                            provider_kind=provider_kind,
                            attempt=attempted,
                            harness_version=harness_version,
                        )
                        attempted += 1
                        last_harness_name = entry["name"]
                        last_harness_version = harness_version
                        last_provider = entry.get("provider") or provider_kind
                        if codex_run is not None:
                            _finalize_codex_session(
                                codex_run, answered=False, clock=clock
                            )
                            codex_run = None
                            codex_lock_stack.close()
                        (
                            failure_category,
                            code,
                            stdout,
                            stderr,
                            elapsed,
                            codex_run,
                        ) = _run_harness_for_attempt(
                            cfg,
                            entry,
                            argv,
                            env,
                            row,
                            get_token=lambda: current_token[0],
                            token_fn=token_fn,
                            on_token=lambda fresh: current_token.__setitem__(0, fresh),
                            session_token=session_token,
                            http=http,
                            run_harness=run_harness,
                            clock=clock,
                            slot_tracker=slot_tracker,
                            lock_stack=codex_lock_stack,
                            launch_event=launch_event,
                        )
                        last_elapsed = elapsed
                        last_exit_code = code
                        if codex_run and codex_run.get("duplicate"):
                            terminal_result = "duplicate_skip"
                            break
                        if failure_category is not None:
                            last_exit_category = failure_category
                            terminal_result = "harness_error"
                            break
                        if code == 0:
                            terminal_result = "exit_zero"
                            break
                        if code is not None and is_quota_error(
                            entry, code, stdout, stderr
                        ):
                            saw_quota = True
                            last_quota_failure = {
                                "harness": entry["name"],
                                "code": code,
                                "stdout": redact_tokens(stdout)[:500],
                                "stderr": redact_tokens(stderr)[:500],
                            }
                            quota_failed.add(entry["name"])
                            last_exit_category = "quota_exhausted"
                            cd = store.set_cooldown(
                                entry["name"], entry["cooldownSeconds"], now=clock()
                            )
                            if on_cooldown_change is not None:
                                try:
                                    on_cooldown_change()
                                except Exception:
                                    pass
                            states = evaluate_harnesses(
                                entries,
                                store,
                                now=clock(),
                                auth_checker=cached_auth_checker,
                                busy_counts=(
                                    slot_tracker.busy_counts()
                                    if slot_tracker is not None
                                    else None
                                ),
                                operator_id=operator_id,
                                row=row,
                                eligibility_checker=eligibility_checker,
                            )
                            remaining = (
                                entries[seq_idx:] if slot_tracker is None else entries
                            )
                            next_candidate = None
                            for candidate in remaining:
                                if (
                                    candidate["name"] != entry["name"]
                                    and candidate["name"] not in cap_failed
                                    and candidate["name"] not in quota_failed
                                    and is_eligible(candidate, row)
                                    and cached_auth_checker(candidate)
                                    and store.get_active(candidate["name"], now=clock())
                                    is None
                                ):
                                    next_candidate = candidate["name"]
                                    break
                            with state_lock:
                                live_meta["harnesses"] = states
                                live_meta["active"] = next_candidate
                            _log_harness_exit(
                                row_id=row_id,
                                post_id=row["postId"],
                                provider=last_provider,
                                harness_name=entry["name"],
                                elapsed_seconds=elapsed,
                                exit_category="quota_exhausted",
                                exit_code=code,
                                already_replied=False,
                                responder=cfg["responder"],
                                harness_version=harness_version,
                            )
                            print(
                                json.dumps(
                                    {
                                        "event": "harness_quota_cooldown",
                                        "harness": entry["name"],
                                        "cooldownUntil": cd["cooldownUntil"],
                                    }
                                ),
                                flush=True,
                            )
                            if next_candidate is not None:
                                print(
                                    json.dumps(
                                        {
                                            "event": "harness_failover",
                                            "from": entry["name"],
                                            "to": next_candidate,
                                            "postId": row["postId"],
                                        }
                                    ),
                                    flush=True,
                                )
                                continue
                            break
                        last_exit_category = "nonzero_exit"
                        terminal_result = "harness_error"
                        break
                    finally:
                        if acquired_slot and slot_tracker is not None:
                            slot_tracker.release_harness(entry["name"])
            finally:
                stop.set()
                worker.join()

            token = current_token[0]
            if terminal_result == "duplicate_skip":
                rel = release_mention(
                    cfg, token, row["postId"], http, token_fn=token_fn
                )
                return "answered" if rel == "already_replied" else "duplicate_turn"
            if terminal_result == "exit_zero":
                if codex_run is not None:
                    result = _finalize_codex_exit_zero(
                        cfg,
                        token,
                        row["postId"],
                        http,
                        store,
                        clock,
                        harness_name=last_harness_name,
                        token_fn=token_fn,
                        on_token=lambda fresh: current_token.__setitem__(0, fresh),
                    )
                else:
                    result = _finalize_exit_zero(
                        cfg,
                        token,
                        row["postId"],
                        http,
                        claim_state,
                        store,
                        clock,
                        harness_name=last_harness_name,
                        token_fn=token_fn,
                    )
                _finalize_codex_session(
                    codex_run, answered=(result == "answered"), clock=clock
                )
                return result
            if terminal_result == "ownership_conflict":
                _finalize_codex_session(codex_run, answered=False, clock=clock)
                release_mention(cfg, token, row["postId"], http, token_fn=token_fn)
                return "ownership_conflict"
            if terminal_result == "harness_error":
                category = last_exit_category or "nonzero_exit"
                release_outcome = release_mention(
                    cfg,
                    token,
                    row["postId"],
                    http,
                    category=category,
                    token_fn=token_fn,
                )
                already_replied = release_outcome == "already_replied"
                _finalize_codex_session(
                    codex_run, answered=already_replied, clock=clock
                )
                _log_harness_exit(
                    row_id=row_id,
                    post_id=row["postId"],
                    provider=last_provider,
                    harness_name=last_harness_name,
                    elapsed_seconds=last_elapsed,
                    exit_category=category,
                    exit_code=last_exit_code,
                    already_replied=already_replied,
                    responder=cfg["responder"],
                    harness_version=last_harness_version,
                )
                return "answered" if already_replied else "harness_error"
            if saw_quota:
                busy_counts = (
                    slot_tracker.busy_counts() if slot_tracker is not None else None
                )
                final_states = evaluate_harnesses(
                    entries,
                    store,
                    now=clock(),
                    auth_checker=cached_auth_checker,
                    busy_counts=busy_counts,
                    operator_id=operator_id,
                    row=row,
                    eligibility_checker=eligibility_checker,
                )
                final_status, final_active = responder_status_from_harnesses(
                    final_states
                )
                release_outcome = release_mention(
                    cfg,
                    token,
                    row["postId"],
                    http,
                    category="quota_exhausted",
                    token_fn=token_fn,
                    on_token=lambda fresh: current_token.__setitem__(0, fresh),
                )
                token = current_token[0]
                already_replied = release_outcome == "already_replied"
                _finalize_codex_session(
                    codex_run, answered=already_replied, clock=clock
                )
                hb_kwargs: dict = {
                    "harnesses": final_states,
                    "active_harness": final_active,
                }
                if slot_tracker is not None:
                    hb_kwargs["busy_slots"] = slot_tracker.busy_slots()
                    hb_kwargs["max_concurrent"] = slot_tracker.max_concurrent
                heartbeat(cfg, token, final_status, http, **hb_kwargs)
                return "answered" if already_replied else "quota"
            _finalize_codex_session(codex_run, answered=False, clock=clock)
            if saw_cap_error:
                release_mention(cfg, token, row["postId"], http, token_fn=token_fn)
                return "cap_unsupported"
            release_mention(cfg, token, row["postId"], http, token_fn=token_fn)
            return "harness_error"
    finally:
        _release_initial_resources()


def _poll_once_multi(
    cfg: dict,
    token: str,
    http,
    run_harness,
    *,
    token_fn,
    timer_event_factory,
    cooldown_store: CooldownStore | None,
    auth_checker,
    clock,
    on_cooldown_change=None,
    eligibility_checker=None,
    ownership_recheck=None,
) -> str:
    store = cooldown_store or CooldownStore(cfg.get("stateFile"), clock=clock)
    entries = cfg["harnesses"]
    cached_auth_checker = _make_cached_auth_checker(auth_checker)
    operator_id = cfg.get("operatorId")
    effective_recheck = (
        ownership_recheck
        if ownership_recheck is not None
        else build_ownership_recheck(cfg)
    )

    def is_eligible(entry: dict, active_row: dict | None = None) -> bool:
        ok, _reason = subscription_eligible(
            entry,
            operator_id=operator_id,
            row=active_row,
            eligibility_checker=eligibility_checker,
        )
        return ok

    states = evaluate_harnesses(
        entries,
        store,
        now=clock(),
        auth_checker=cached_auth_checker,
        operator_id=operator_id,
        eligibility_checker=eligibility_checker,
    )
    hb_status, active_name = responder_status_from_harnesses(states)
    heartbeat(cfg, token, hb_status, http, harnesses=states, active_harness=active_name)
    if hb_status != "up":
        return "quota" if hb_status == "quota" else "auth_missing"

    query = urllib.parse.urlencode(
        {
            "responder": cfg["responder"],
            "timeout": cfg["timeoutSeconds"],
            "kinds": wait_kinds(cfg),
        }
    )
    _status, body = http(
        cfg, token, "GET", f"/mentions/wait?{query}", None, cfg["timeoutSeconds"] + 15
    )
    mentions = body.get("mentions") if isinstance(body, dict) else None
    if not mentions:
        return "idle"
    row = mentions[0]
    if (
        not isinstance(row, dict)
        or not isinstance(row.get("postId"), str)
        or not row["postId"]
    ):
        raise ConfigError("wait returned a mention without a post id")
    if work_kind(row, cfg) is None:
        release_mention(cfg, token, row["postId"], http)
        return "unsupported_kind"
    row_cd = store.get_row_cooldown(row["postId"], now=clock())
    if row_cd is not None:
        release_mention(cfg, token, row["postId"], http)
        print(
            json.dumps(
                {
                    "event": "row_cooldown_skip",
                    "postId": row["postId"],
                    "cooldownUntil": row_cd["cooldownUntil"],
                }
            ),
            flush=True,
        )
        return "row_cooldown"
    return _execute_multi_claimed_row(
        cfg,
        token,
        row,
        http,
        run_harness,
        entries=entries,
        initial_states=states,
        initial_active=active_name,
        store=store,
        cached_auth_checker=cached_auth_checker,
        token_fn=token_fn,
        timer_event_factory=timer_event_factory,
        clock=clock,
        on_cooldown_change=on_cooldown_change,
        eligibility_checker=eligibility_checker,
        ownership_recheck=effective_recheck,
    )


def _execute_single_claimed_row(
    cfg: dict,
    token: str,
    row: dict,
    http,
    run_harness,
    *,
    store: CooldownStore,
    token_fn,
    timer_event_factory,
    clock,
    on_cooldown_change=None,
    slot_tracker: SlotTracker | None = None,
    stop_fn=None,
    conv_preacquired: bool = False,
    preacquired_harness: dict | None = None,
) -> str:
    single_entry = configured_harnesses(cfg)[0]
    conv_key = conversation_key(row) if slot_tracker is not None else None
    conv_held = conv_preacquired
    harness_held = preacquired_harness is not None

    def _release_resources() -> None:
        nonlocal conv_held, harness_held
        if harness_held and slot_tracker is not None:
            slot_tracker.release_harness(single_entry["name"])
            harness_held = False
        if conv_held and slot_tracker is not None:
            slot_tracker.release_conversation(conv_key)
            conv_held = False

    try:
        try:
            row_id, session_token, session_tier = _acquire_row_session(
                cfg, token, row, http
            )
        except _restricted.RowSessionError:
            release_mention(cfg, token, row["postId"], http)
            return "session_unavailable"
        try:
            tools = fetch_allowed(cfg, session_token or token, http)
        except ConfigError:
            return "tools_unavailable"
        try:
            argv = harness_argv(cfg, tools, row)
        except CapError:
            release_mention(cfg, token, row["postId"], http)
            return "cap_unsupported"
        provider_kind = _restricted.canonical_harness_kind(
            argv, single_entry.get("provider")
        )
        env = mention_env(
            cfg,
            row,
            provider_kind=provider_kind,
            row_id=row_id,
            session_tier=session_tier,
        )
        harness_name = _launch_harness_name(cfg, single_entry, argv)
        harness_version = _launch_harness_version(argv, provider_kind, env, run_harness)
        launch_event = _harness_launch_event(
            cfg,
            row,
            harness_name=harness_name,
            provider_kind=provider_kind,
            attempt=0,
            harness_version=harness_version,
        )
        current_token = [token]
        claim_state: dict = {}
        stop = timer_event_factory()
        worker = threading.Thread(
            target=keepalive,
            args=(
                cfg,
                token,
                row["postId"],
                stop,
                http,
                token_fn,
                lambda fresh: current_token.__setitem__(0, fresh),
            ),
            kwargs={
                "claim_state": claim_state,
                "clock": clock,
                "slot_tracker": slot_tracker,
            },
            daemon=True,
        )
        worker.start()
        codex_run: dict | None = None
        with contextlib.ExitStack() as codex_lock_stack:
            try:
                if slot_tracker is not None and not conv_held:
                    if not slot_tracker.try_acquire_conversation(conv_key):
                        release_mention(
                            cfg,
                            current_token[0],
                            row["postId"],
                            http,
                            defer=True,
                            token_fn=token_fn,
                        )
                        return "conversation_busy"
                    conv_held = True
                if slot_tracker is not None and not harness_held:
                    while not harness_held:
                        if stop_fn is not None and stop_fn():
                            release_mention(
                                cfg,
                                current_token[0],
                                row["postId"],
                                http,
                                token_fn=token_fn,
                            )
                            return "shutdown"
                        if (
                            slot_tracker.select_and_acquire_harness([single_entry])
                            is not None
                        ):
                            harness_held = True
                            break
                        slot_tracker.wait_for_change(0.25, stop_fn=stop_fn)
                (
                    failure_category,
                    code,
                    stdout,
                    stderr,
                    elapsed,
                    codex_run,
                ) = _run_harness_for_attempt(
                    cfg,
                    single_entry,
                    argv,
                    env,
                    row,
                    get_token=lambda: current_token[0],
                    token_fn=token_fn,
                    on_token=lambda fresh: current_token.__setitem__(0, fresh),
                    session_token=session_token,
                    http=http,
                    run_harness=run_harness,
                    clock=clock,
                    slot_tracker=slot_tracker,
                    lock_stack=codex_lock_stack,
                    launch_event=launch_event,
                )
            finally:
                stop.set()
                worker.join()
            token = current_token[0]
            if codex_run and codex_run.get("duplicate"):
                rel = release_mention(
                    cfg, token, row["postId"], http, token_fn=token_fn
                )
                return "answered" if rel == "already_replied" else "duplicate_turn"
            provider_label = single_entry.get("provider") or provider_kind
            if failure_category is not None:
                release_outcome = release_mention(
                    cfg,
                    token,
                    row["postId"],
                    http,
                    category=failure_category,
                    token_fn=token_fn,
                )
                already_replied = release_outcome == "already_replied"
                _finalize_codex_session(
                    codex_run, answered=already_replied, clock=clock
                )
                _log_harness_exit(
                    row_id=row_id,
                    post_id=row["postId"],
                    provider=provider_label,
                    harness_name=harness_name,
                    elapsed_seconds=elapsed,
                    exit_category=failure_category,
                    exit_code=None,
                    already_replied=already_replied,
                    responder=cfg["responder"],
                    harness_version=harness_version,
                )
                return "answered" if already_replied else "harness_error"
            if code is not None and is_quota_error(single_entry, code, stdout, stderr):
                if on_cooldown_change is not None:
                    try:
                        on_cooldown_change()
                    except Exception:
                        pass
                release_outcome = release_mention(
                    cfg,
                    token,
                    row["postId"],
                    http,
                    category="quota_exhausted",
                    token_fn=token_fn,
                    on_token=lambda fresh: current_token.__setitem__(0, fresh),
                )
                token = current_token[0]
                already_replied = release_outcome == "already_replied"
                _finalize_codex_session(
                    codex_run, answered=already_replied, clock=clock
                )
                _log_harness_exit(
                    row_id=row_id,
                    post_id=row["postId"],
                    provider=provider_label,
                    harness_name=harness_name,
                    elapsed_seconds=elapsed,
                    exit_category="quota_exhausted",
                    exit_code=code,
                    already_replied=already_replied,
                    responder=cfg["responder"],
                    harness_version=harness_version,
                )
                if already_replied:
                    return "answered"
                hb_kwargs: dict = {}
                if slot_tracker is not None:
                    hb_kwargs["busy_slots"] = slot_tracker.busy_slots()
                    hb_kwargs["max_concurrent"] = slot_tracker.max_concurrent
                heartbeat(cfg, token, "quota", http, **hb_kwargs)
                return "quota"
            if code != 0:
                release_outcome = release_mention(
                    cfg,
                    token,
                    row["postId"],
                    http,
                    category="nonzero_exit",
                    token_fn=token_fn,
                )
                already_replied = release_outcome == "already_replied"
                _finalize_codex_session(
                    codex_run, answered=already_replied, clock=clock
                )
                _log_harness_exit(
                    row_id=row_id,
                    post_id=row["postId"],
                    provider=provider_label,
                    harness_name=harness_name,
                    elapsed_seconds=elapsed,
                    exit_category="nonzero_exit",
                    exit_code=code,
                    already_replied=already_replied,
                    responder=cfg["responder"],
                    harness_version=harness_version,
                )
                return "answered" if already_replied else "harness_error"
            if codex_run is not None:
                result = _finalize_codex_exit_zero(
                    cfg,
                    token,
                    row["postId"],
                    http,
                    store,
                    clock,
                    harness_name=single_entry.get("name"),
                    token_fn=token_fn,
                    on_token=lambda fresh: current_token.__setitem__(0, fresh),
                )
            else:
                result = _finalize_exit_zero(
                    cfg,
                    token,
                    row["postId"],
                    http,
                    claim_state,
                    store,
                    clock,
                    harness_name=single_entry.get("name"),
                    token_fn=token_fn,
                )
            _finalize_codex_session(
                codex_run, answered=(result == "answered"), clock=clock
            )
            return result
    finally:
        _release_resources()


def poll_once(
    cfg: dict,
    token: str,
    http=http_json,
    run_harness=None,
    *,
    token_fn=None,
    timer_event_factory=threading.Event,
    cooldown_store: CooldownStore | None = None,
    auth_checker=None,
    clock=time.time,
    model_auth_config: dict | None = None,
    on_cooldown_change=None,
    eligibility_checker=None,
    ownership_recheck=None,
) -> str:
    """One loop. Returns idle, answered, quota, auth_missing, harness_error, tools_unavailable, session_unavailable, cap_unsupported, unsupported_kind, or ownership_conflict.

    The harness starts only after /me returns names. Those names are the only
    ones appended. An empty wait does not start it.
    """
    if model_auth_config is not None or cfg.get("autoHarnesses"):
        cfg = _model_auth.apply_model_auth_config(cfg, model_auth_config)

    if is_multi_harness(cfg):
        return _poll_once_multi(
            cfg,
            token,
            http,
            run_harness,
            token_fn=token_fn,
            timer_event_factory=timer_event_factory,
            cooldown_store=cooldown_store,
            auth_checker=auth_checker,
            clock=clock,
            on_cooldown_change=on_cooldown_change,
            eligibility_checker=eligibility_checker,
            ownership_recheck=ownership_recheck,
        )

    if "harness" not in cfg:
        heartbeat(cfg, token, "down", http)
        return "auth_missing"

    single_entry = configured_harnesses(cfg)[0]
    eligible, _elig_reason = subscription_eligible(
        single_entry,
        operator_id=cfg.get("operatorId"),
        eligibility_checker=eligibility_checker,
    )
    if not eligible:
        heartbeat(cfg, token, "down", http)
        return "auth_missing"

    heartbeat(cfg, token, "up", http)
    query = urllib.parse.urlencode(
        {
            "responder": cfg["responder"],
            "timeout": cfg["timeoutSeconds"],
            "kinds": wait_kinds(cfg),
        }
    )
    _status, body = http(
        cfg, token, "GET", f"/mentions/wait?{query}", None, cfg["timeoutSeconds"] + 15
    )
    mentions = body.get("mentions") if isinstance(body, dict) else None
    if not mentions:
        return "idle"
    row = mentions[0]
    if (
        not isinstance(row, dict)
        or not isinstance(row.get("postId"), str)
        or not row["postId"]
    ):
        raise ConfigError("wait returned a mention without a post id")
    if work_kind(row, cfg) is None:
        release_mention(cfg, token, row["postId"], http)
        return "unsupported_kind"
    store = cooldown_store or CooldownStore(cfg.get("stateFile"), clock=clock)
    row_cd = store.get_row_cooldown(row["postId"], now=clock())
    if row_cd is not None:
        release_mention(cfg, token, row["postId"], http)
        print(
            json.dumps(
                {
                    "event": "row_cooldown_skip",
                    "postId": row["postId"],
                    "cooldownUntil": row_cd["cooldownUntil"],
                }
            ),
            flush=True,
        )
        return "row_cooldown"
    return _execute_single_claimed_row(
        cfg,
        token,
        row,
        http,
        run_harness,
        store=store,
        token_fn=token_fn,
        timer_event_factory=timer_event_factory,
        clock=clock,
        on_cooldown_change=on_cooldown_change,
    )


def _state_mtime(path: str | None) -> int | None:
    if not path:
        return None
    try:
        return os.stat(path).st_mtime_ns
    except OSError:
        return None


def _run_forever_concurrent(
    cfg: dict,
    token_fn,
    *,
    http,
    run_harness,
    sleep,
    store: CooldownStore,
    model_worker,
    stop_fn,
    shutdown_grace_seconds: float,
) -> None:
    max_concurrent = cfg.get("maxConcurrent", DEFAULT_MAX_CONCURRENT)
    max_per_harness = cfg.get("maxPerHarness", DEFAULT_MAX_PER_HARNESS)
    slot_tracker = SlotTracker(
        max_concurrent=max_concurrent,
        max_per_harness=max_per_harness,
    )
    workers_lock = threading.Lock()
    active_threads: set[threading.Thread] = set()
    last_hb_at: float | None = None
    last_hb_key: tuple | None = None

    def maybe_heartbeat(
        eff_cfg: dict,
        tok: str,
        status: str,
        *,
        multi: bool,
        states: list[dict] | None,
        active_name: str | None,
        hb_interval: float,
    ) -> None:
        nonlocal last_hb_at, last_hb_key
        busy_slots = slot_tracker.busy_slots()
        busy_counts = tuple(sorted(slot_tracker.busy_counts().items()))
        hb_key = (status, active_name if multi else None, busy_slots, busy_counts)
        now_mono = time.monotonic()
        if (
            last_hb_key is not None
            and hb_key == last_hb_key
            and last_hb_at is not None
            and now_mono - last_hb_at < hb_interval
        ):
            return
        heartbeat(
            eff_cfg,
            tok,
            status,
            http,
            harnesses=states if multi else None,
            active_harness=active_name if multi else None,
            busy_slots=busy_slots,
            max_concurrent=slot_tracker.max_concurrent,
        )
        last_hb_at = now_mono
        last_hb_key = hb_key

    def notify_cooldown_change() -> None:
        if model_worker is not None:
            model_worker.notify_status_changed()

    def prune_threads() -> None:
        with workers_lock:
            done = [t for t in active_threads if not t.is_alive()]
            for t in done:
                active_threads.discard(t)

    def spawn_worker(
        eff_cfg: dict,
        tok: str,
        row: dict,
        *,
        multi: bool,
        entries: list[dict],
        states: list[dict],
        active_name: str | None,
        cached_auth_checker,
        conv_preacquired: bool,
        preacquired_harness: dict | None,
    ) -> None:
        post_id = row["postId"]

        def _target() -> None:
            before_mtime = _state_mtime(cfg.get("stateFile"))
            result = "harness_error"
            try:
                if multi:
                    result = _execute_multi_claimed_row(
                        eff_cfg,
                        tok,
                        row,
                        http,
                        run_harness,
                        entries=entries,
                        initial_states=states,
                        initial_active=active_name,
                        store=store,
                        cached_auth_checker=cached_auth_checker,
                        token_fn=token_fn,
                        timer_event_factory=threading.Event,
                        clock=time.time,
                        on_cooldown_change=notify_cooldown_change,
                        slot_tracker=slot_tracker,
                        stop_fn=stop_fn,
                        conv_preacquired=conv_preacquired,
                        preacquired_harness=preacquired_harness,
                    )
                else:
                    result = _execute_single_claimed_row(
                        eff_cfg,
                        tok,
                        row,
                        http,
                        run_harness,
                        store=store,
                        token_fn=token_fn,
                        timer_event_factory=threading.Event,
                        clock=time.time,
                        on_cooldown_change=notify_cooldown_change,
                        slot_tracker=slot_tracker,
                        stop_fn=stop_fn,
                        conv_preacquired=conv_preacquired,
                        preacquired_harness=preacquired_harness,
                    )
            except ConfigError as err:
                print(json.dumps({"event": "error", "error": str(err)}), flush=True)
                result = "harness_error"
            finally:
                slot_tracker.release_worker(post_id)
            print(
                json.dumps(
                    {
                        "event": result,
                        "postId": post_id,
                        "busySlots": slot_tracker.busy_slots(),
                        "maxConcurrent": slot_tracker.max_concurrent,
                    }
                ),
                flush=True,
            )
            if model_worker is not None and (
                result == "quota" or _state_mtime(cfg.get("stateFile")) != before_mtime
            ):
                model_worker.notify_status_changed()

        thread = threading.Thread(target=_target, daemon=True)
        with workers_lock:
            active_threads.add(thread)
        thread.start()

    try:
        while not stop_fn():
            prune_threads()
            effective_cfg = cfg
            try:
                token = token_fn()
                if model_worker is not None:
                    model_worker.set_token(token)
                    dynamic_cfg = model_worker.get_cached_config()
                    if (
                        dynamic_cfg.get("failoverOrder")
                        or dynamic_cfg.get("defaultModels")
                        or cfg.get("autoHarnesses")
                    ):
                        effective_cfg = _model_auth.apply_model_auth_config(
                            cfg, dynamic_cfg
                        )
                elif cfg.get("autoHarnesses"):
                    effective_cfg = _model_auth.apply_model_auth_config(cfg, None)

                multi = is_multi_harness(effective_cfg)
                hb_interval = effective_cfg.get("heartbeatSeconds", 30)
                if not multi and "harness" not in effective_cfg:
                    maybe_heartbeat(
                        effective_cfg,
                        token,
                        "down",
                        multi=False,
                        states=None,
                        active_name=None,
                        hb_interval=hb_interval,
                    )
                    print(json.dumps({"event": "auth_missing"}), flush=True)
                    slot_tracker.wait_for_change(hb_interval, stop_fn=stop_fn)
                    continue

                entries = (
                    list(effective_cfg["harnesses"])
                    if multi
                    else configured_harnesses(effective_cfg)
                )
                cached_auth_checker = _make_cached_auth_checker(None)
                states = evaluate_harnesses(
                    entries,
                    store,
                    now=time.time(),
                    auth_checker=cached_auth_checker,
                    busy_counts=slot_tracker.busy_counts(),
                )
                hb_status, active_name = responder_status_from_harnesses(states)

                if hb_status != "up":
                    maybe_heartbeat(
                        effective_cfg,
                        token,
                        hb_status,
                        multi=multi,
                        states=states,
                        active_name=active_name,
                        hb_interval=hb_interval,
                    )
                    result_name = "quota" if hb_status == "quota" else "auth_missing"
                    print(json.dumps({"event": result_name}), flush=True)
                    slot_tracker.wait_for_change(hb_interval, stop_fn=stop_fn)
                    continue

                if not slot_tracker.has_capacity_for_any(entries, states):
                    maybe_heartbeat(
                        effective_cfg,
                        token,
                        "up",
                        multi=multi,
                        states=states,
                        active_name=active_name,
                        hb_interval=hb_interval,
                    )
                    slot_tracker.wait_for_change(min(hb_interval, 0.5), stop_fn=stop_fn)
                    continue

                maybe_heartbeat(
                    effective_cfg,
                    token,
                    "up",
                    multi=multi,
                    states=states,
                    active_name=active_name,
                    hb_interval=hb_interval,
                )

                wait_timeout = effective_cfg["timeoutSeconds"]
                if slot_tracker.has_deferred_posts():
                    wait_timeout = min(wait_timeout, DEFERRED_WAIT_TIMEOUT_CAP_SECONDS)
                wait_params = {
                    "responder": effective_cfg["responder"],
                    "timeout": wait_timeout,
                    "kinds": wait_kinds(effective_cfg),
                }
                excluded = slot_tracker.excluded_post_ids(MAX_WAIT_EXCLUDE_POST_IDS)
                if excluded:
                    wait_params["excludePostIds"] = ",".join(excluded)
                query = urllib.parse.urlencode(wait_params)
                _status, body = http(
                    effective_cfg,
                    token,
                    "GET",
                    f"/mentions/wait?{query}",
                    None,
                    wait_timeout + 15,
                )
                mentions = body.get("mentions") if isinstance(body, dict) else None
                if not mentions:
                    if wait_timeout == 0:
                        slot_tracker.wait_for_change(0.02, stop_fn=stop_fn)
                    continue
                row = mentions[0]
                if (
                    not isinstance(row, dict)
                    or not isinstance(row.get("postId"), str)
                    or not row["postId"]
                ):
                    raise ConfigError("wait returned a mention without a post id")
                post_id = row["postId"]
                if slot_tracker.is_post_in_flight(post_id):
                    slot_tracker.wait_for_change(
                        DEFAULT_DUPLICATE_BACKOFF_SECONDS, stop_fn=stop_fn
                    )
                    continue
                if stop_fn():
                    release_mention(
                        effective_cfg, token, post_id, http, token_fn=token_fn
                    )
                    break
                if work_kind(row, effective_cfg) is None:
                    release_mention(effective_cfg, token, post_id, http)
                    print(json.dumps({"event": "unsupported_kind"}), flush=True)
                    continue
                row_cd = store.get_row_cooldown(post_id, now=time.time())
                if row_cd is not None:
                    release_mention(effective_cfg, token, post_id, http)
                    print(
                        json.dumps(
                            {
                                "event": "row_cooldown_skip",
                                "postId": post_id,
                                "cooldownUntil": row_cd["cooldownUntil"],
                            }
                        ),
                        flush=True,
                    )
                    continue

                ready_names = {s["name"] for s in states if s.get("status") == "ready"}
                ready_entries = [e for e in entries if e["name"] in ready_names]
                conv_key = conversation_key(row)
                reserve_status, conv_acquired, preacquired = (
                    slot_tracker.try_reserve_worker(
                        post_id,
                        conv_key=conv_key,
                        ready_entries=ready_entries,
                    )
                )
                if reserve_status == "conversation_busy":
                    release_mention(
                        effective_cfg,
                        token,
                        post_id,
                        http,
                        defer=True,
                        token_fn=token_fn,
                    )
                    defer_state = (
                        slot_tracker.defer_post_for_conversation(post_id, conv_key)
                        if conv_key is not None
                        else "freed"
                    )
                    print(
                        json.dumps(
                            {"event": "conversation_busy_deferred", "postId": post_id}
                        ),
                        flush=True,
                    )
                    if defer_state == "capped":
                        slot_tracker.wait_for_change(
                            DEFAULT_DUPLICATE_BACKOFF_SECONDS, stop_fn=stop_fn
                        )
                    continue
                if reserve_status == "at_capacity":
                    release_mention(
                        effective_cfg,
                        token,
                        post_id,
                        http,
                        defer=True,
                        token_fn=token_fn,
                    )
                    slot_tracker.wait_for_change(
                        DEFAULT_DUPLICATE_BACKOFF_SECONDS, stop_fn=stop_fn
                    )
                    continue
                if reserve_status != "reserved":
                    slot_tracker.wait_for_change(
                        DEFAULT_DUPLICATE_BACKOFF_SECONDS, stop_fn=stop_fn
                    )
                    continue

                spawn_worker(
                    effective_cfg,
                    token,
                    row,
                    multi=multi,
                    entries=entries,
                    states=states,
                    active_name=active_name,
                    cached_auth_checker=cached_auth_checker,
                    conv_preacquired=conv_acquired,
                    preacquired_harness=preacquired,
                )
            except ConfigError as err:
                print(json.dumps({"event": "error", "error": str(err)}), flush=True)
                sleep(5)
                continue
    finally:
        slot_tracker.notify_all()
        with workers_lock:
            threads = list(active_threads)
        deadline = time.monotonic() + max(0.0, float(shutdown_grace_seconds))
        for thread in threads:
            remaining = max(0.0, deadline - time.monotonic())
            thread.join(timeout=remaining)
        still_alive = [t for t in threads if t.is_alive()]
        if still_alive:
            slot_tracker.terminate_processes()
            term_deadline = time.monotonic() + 2.0
            for thread in still_alive:
                remaining = max(0.0, term_deadline - time.monotonic())
                thread.join(timeout=remaining)
            still_alive = [t for t in still_alive if t.is_alive()]
            if still_alive:
                slot_tracker.kill_processes()
                kill_deadline = time.monotonic() + 2.0
                for thread in still_alive:
                    remaining = max(0.0, kill_deadline - time.monotonic())
                    thread.join(timeout=remaining)


def run_forever(
    cfg: dict,
    token_fn,
    http=http_json,
    run_harness=None,
    sleep=time.sleep,
    *,
    shutdown_grace_seconds: float = DEFAULT_SHUTDOWN_GRACE_SECONDS,
    ownership_recheck=None,
) -> None:
    stop = False

    def handle(_signum, _frame):
        nonlocal stop
        stop = True

    signal.signal(signal.SIGTERM, handle)
    signal.signal(signal.SIGINT, handle)
    store = CooldownStore(cfg.get("stateFile"))
    worker = None
    if cfg.get("modelAuth", True):
        worker_http = _model_auth.model_auth_http if http is http_json else http
        worker = _model_auth.ModelAuthWorker(
            cfg,
            store,
            http=worker_http,
            token_fn=token_fn,
        )
        worker.start()

    try:
        if cfg.get("maxConcurrent", DEFAULT_MAX_CONCURRENT) > 1:
            _run_forever_concurrent(
                cfg,
                token_fn,
                http=http,
                run_harness=run_harness,
                sleep=sleep,
                store=store,
                model_worker=worker,
                stop_fn=lambda: stop,
                shutdown_grace_seconds=shutdown_grace_seconds,
            )
            return

        while not stop:
            before_mtime = _state_mtime(cfg.get("stateFile"))
            effective_cfg = cfg
            try:
                token = token_fn()
                if worker is not None:
                    worker.set_token(token)
                    dynamic_cfg = worker.get_cached_config()
                    if (
                        dynamic_cfg.get("failoverOrder")
                        or dynamic_cfg.get("defaultModels")
                        or cfg.get("autoHarnesses")
                    ):
                        effective_cfg = _model_auth.apply_model_auth_config(
                            cfg, dynamic_cfg
                        )
                result = poll_once(
                    effective_cfg,
                    token,
                    http,
                    run_harness,
                    token_fn=token_fn,
                    cooldown_store=store,
                    ownership_recheck=(
                        ownership_recheck
                        if ownership_recheck is not None
                        else build_ownership_recheck(effective_cfg)
                    ),
                )
            except ConfigError as err:
                print(json.dumps({"event": "error", "error": str(err)}), flush=True)
                sleep(5)
                continue
            print(json.dumps({"event": result}), flush=True)
            if worker is not None and (
                result == "quota" or _state_mtime(cfg.get("stateFile")) != before_mtime
            ):
                worker.notify_status_changed()
            if result == "tools_unavailable":
                sleep(5)
            elif result in ("unclaimed", "row_cooldown"):
                sleep(min(effective_cfg.get("heartbeatSeconds", 30), 30))
            elif result in ("quota", "auth_missing") and is_multi_harness(
                effective_cfg
            ):
                sleep(effective_cfg.get("heartbeatSeconds", 30))
    finally:
        if worker is not None:
            worker.stop()
            worker.join(timeout=2.0)


def auth_status_report(
    cfg: dict,
    *,
    cooldown_store: CooldownStore | None = None,
    auth_checker=None,
    clock=time.time,
) -> dict:
    """Return safe JSON-serializable auth and cooldown status for every configured harness."""
    store = cooldown_store or CooldownStore(cfg.get("stateFile"), clock=clock)
    entries = configured_harnesses(cfg)
    states = evaluate_harnesses(
        entries,
        store,
        now=clock(),
        auth_checker=auth_checker,
        force_auth_check=True,
    )
    enriched: list[dict] = []
    for entry, state in zip(entries, states, strict=True):
        item = dict(state)
        item["reauthCommand"] = _failover.reauth_command_for(entry)
        enriched.append(item)
    overall, active = responder_status_from_harnesses(states)
    report: dict = {
        "event": "auth_status",
        "responder": cfg["responder"],
        "status": overall,
        "harnesses": enriched,
    }
    if active:
        report["activeHarness"] = active
    return report


def _resolve_login_entry(cfg: dict | None, harness_name: str) -> dict:
    if cfg is not None:
        for entry in configured_harnesses(cfg):
            if entry["name"] == harness_name:
                return entry
        raise ConfigError(f"harness {harness_name!r} is not in config")
    provider = _failover.normalize_provider(harness_name)
    spec = _failover.provider_spec(provider)
    if not spec or not provider:
        raise ConfigError(
            f"unknown harness {harness_name!r}; pass --config or one of: "
            + ", ".join(sorted(_failover.PROVIDER_SPECS))
        )
    return {
        "name": harness_name,
        "provider": provider,
        "harness": list(spec["loginCommand"][:1]),
    }


def _parse_cli(args: list[str]) -> tuple[str | None, str | None, str | None, bool]:
    """Parse CLI args supporting both `--config <f> <cmd>` and `<cmd> --config <f>`."""
    config_path: str | None = None
    command: str | None = None
    harness_name: str | None = None
    as_json = False
    i = 0
    while i < len(args):
        tok = args[i]
        if tok == "--config":
            if i + 1 >= len(args) or config_path is not None:
                raise ConfigError("usage")
            config_path = args[i + 1]
            i += 2
        elif tok == "--harness":
            if i + 1 >= len(args) or harness_name is not None:
                raise ConfigError("usage")
            harness_name = args[i + 1]
            i += 2
        elif tok == "--json":
            as_json = True
            i += 1
        elif tok in ("once", "run", "auth-status", "auth-login") and command is None:
            command = tok
            i += 1
        else:
            raise ConfigError("usage")
    if command is None:
        raise ConfigError("usage")
    if command in ("once", "run", "auth-status"):
        if config_path is None or harness_name is not None:
            raise ConfigError("usage")
        if command in ("once", "run") and as_json:
            raise ConfigError("usage")
    elif command == "auth-login":
        if not harness_name:
            raise ConfigError("usage")
    return command, config_path, harness_name, as_json


def _usage() -> str:
    return (
        "usage: axle-assistant --config <file> once|run|auth-status [--json]\n"
        "       axle-assistant [--config <file>] auth-login --harness <name> [--json]"
    )


def main(
    argv: list[str] | None = None,
    *,
    auth_checker=None,
    login_run=None,
    which=shutil.which,
    out=None,
) -> int:
    stream = sys.stdout if out is None else out
    args = list(sys.argv[1:] if argv is None else argv)
    try:
        command, config_path, harness_name, as_json = _parse_cli(args)
    except ConfigError:
        print(_usage(), file=sys.stderr)
        return 2

    cfg: dict | None = None
    if config_path is not None:
        try:
            cfg = load_config(config_path)
        except (ConfigError, OSError, json.JSONDecodeError) as err:
            print(
                json.dumps({"event": "error", "error": str(err)}),
                file=stream,
                flush=True,
            )
            return 2

    if command == "auth-status":
        assert cfg is not None
        report = auth_status_report(cfg, auth_checker=auth_checker)
        print(json.dumps(report), file=stream, flush=True)
        return 0

    if command == "auth-login":
        assert harness_name is not None
        try:
            entry = _resolve_login_entry(cfg, harness_name)
        except ConfigError as err:
            print(
                json.dumps({"event": "error", "error": str(err)}),
                file=stream,
                flush=True,
            )
            return 2
        return run_auth_login(
            entry,
            run=login_run,
            which=which,
            out=stream,
            as_json=as_json,
        )

    assert cfg is not None
    if command == "once":
        try:
            token = bearer(cfg)
            result = poll_once(
                cfg,
                token,
                token_fn=lambda: bearer(cfg),
                ownership_recheck=build_ownership_recheck(cfg),
            )
        except ConfigError as err:
            print(
                json.dumps({"event": "error", "error": str(err)}),
                file=stream,
                flush=True,
            )
            return 1
        print(json.dumps({"event": result}), file=stream, flush=True)
        return 0

    run_forever(
        cfg,
        lambda: bearer(cfg),
        ownership_recheck=build_ownership_recheck(cfg),
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
