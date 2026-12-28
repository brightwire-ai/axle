#!/usr/bin/env python3
"""Multi-subscription failover, local cooldown state, and CLI auth helpers for axle-assistant.

State files persist harness slugs and UTC timestamps only — never message text,
harness output, or OAuth/bearer tokens.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from datetime import UTC, datetime
from pathlib import Path

EXIT_QUOTA = 75
DEFAULT_COOLDOWN_SECONDS = 45 * 60
DEFAULT_UNCLAIMED_COOLDOWN_SECONDS = 5 * 60
MIN_COOLDOWN_SECONDS = 1
MAX_COOLDOWN_SECONDS = 24 * 60 * 60
MAX_ROW_COOLDOWNS = 256
STATE_SCHEMA = "axle-assistant-state.v1"
SLUG_RE = re.compile(r"^[a-z][a-z0-9-]{0,40}$")
ROW_COOLDOWN_KEY_RE = re.compile(r"^[A-Za-z0-9._:/-]{1,128}$")

PROVIDER_ALIASES = {
    "cursor": "cursor-agent",
    "cursor-agent": "cursor-agent",
    "agent": "cursor-agent",
    "codex": "codex",
    "openai": "codex",
    "openai-codex": "codex",
    "claude": "claude-code",
    "claude-code": "claude-code",
    "anthropic": "claude-code",
    "antigravity": "antigravity",
    "agy": "antigravity",
    "google-antigravity": "antigravity",
    "xai": "xai",
    "xai-oauth": "xai",
    "grok": "xai",
}

PROVIDER_SPECS: dict[str, dict] = {
    "cursor-agent": {
        "authFlow": "interactive",
        "checkCommand": ["cursor-agent", "status", "--format", "json"],
        "loginCommand": ["cursor-agent", "login"],
        "logoutCommand": ["cursor-agent", "logout"],
        "reauthCommand": "cursor-agent login",
    },
    "codex": {
        "authFlow": "device-code",
        "checkCommand": ["codex", "login", "status"],
        "loginCommand": ["codex", "login", "--device-auth"],
        "logoutCommand": ["codex", "logout"],
        "reauthCommand": "codex login --device-auth",
    },
    "claude-code": {
        "authFlow": "interactive",
        "checkCommand": ["claude", "auth", "status", "--json"],
        "loginCommand": ["claude", "auth", "login"],
        "logoutCommand": ["claude", "auth", "logout"],
        "reauthCommand": "claude auth login",
    },
    "antigravity": {
        "authFlow": "interactive",
        "checkCommand": ["agy", "usage"],
        "loginCommand": ["agy", "acp", "--login"],
        # agy 1.5.27+ has no `auth logout` subcommand; ModelAuthWorker removes local session files and verifies via checkCommand.
        "logoutCommand": None,
        "reauthCommand": "agy acp --login",
    },
    "xai": {
        "authFlow": "device-code",
        "checkCommand": ["xai", "auth", "status"],
        "loginCommand": ["xai", "auth", "login", "--device-code"],
        "logoutCommand": ["xai", "auth", "logout"],
        "reauthCommand": "xai auth login --device-code",
    },
}

COMMON_QUOTA_PATTERNS: tuple[re.Pattern[str], ...] = tuple(
    re.compile(pattern, re.IGNORECASE)
    for pattern in (
        r"\bhttp(?:\s+status)?\s*[:=]?\s*429\b",
        r"\bstatus(?:\s+code)?\s*[:=]?\s*429\b",
        r"\berror(?:\s+code)?\s*[:=]?\s*429\b",
        r"\b429\b.*\b(?:too\s+many\s+requests|rate[\s_-]?limit|quota)\b",
        r"\btoo\s+many\s+requests\b",
        r"\brate[\s_-]?limit(?:ed|s|[\s_-]+(?:exceeded|reached|error))?\b",
        r"\binsufficient[\s_-]?quota\b",
        r"\bquota[\s_-]?(?:exceeded|exhausted|reached|limit)\b",
        r"\bout\s+of\s+quota\b",
        r"\bexceeded\s+(?:your|the)\s+(?:current\s+)?(?:usage\s+|api\s+|plan\s+|subscription\s+)?quota\b",
        r"\busage[\s_-]?limit(?:s)?(?:[\s_-]+(?:exceeded|reached))?\b",
        r"\bcredit\s+balance\s+is\s+too\s+low\b",
        r"\bhit\s+(?:your|the)\s+(?:usage\s+|plan\s+|rate\s+)?limit\b",
    )
)

PROVIDER_QUOTA_PATTERNS: dict[str, tuple[re.Pattern[str], ...]] = {
    "cursor-agent": tuple(
        re.compile(pattern, re.IGNORECASE)
        for pattern in (
            r"\bfast\s+requests?\s+(?:exhausted|used\s+up|limit)\b",
            r"\bspending\s+limit\s+reached\b",
        )
    ),
    "codex": tuple(
        re.compile(pattern, re.IGNORECASE)
        for pattern in (
            r"\byou\s+have\s+hit\s+your\s+usage\s+limit\b",
            r"\busage_limit_reached\b",
        )
    ),
    "claude-code": tuple(
        re.compile(pattern, re.IGNORECASE)
        for pattern in (
            r"\bclaude\s+usage\s+limit\b",
            r"\b5-hour\s+limit\b",
            r"\bweekly\s+limit\b",
        )
    ),
    "antigravity": tuple(
        re.compile(pattern, re.IGNORECASE)
        for pattern in (
            r"\bresource_exhausted\b",
            r"\bantigravity\s+quota\b",
            r"\b5-hour\s+limit\b",
            r"\bweekly\s+limit\b",
        )
    ),
    "xai": tuple(
        re.compile(pattern, re.IGNORECASE)
        for pattern in (r"\bmonthly\s+spending\s+limit\b",)
    ),
}

UNAUTH_TEXT_RE = re.compile(
    r"\b(?:not\s+logged\s+in|logged\s+out|unauthenticated|not\s+authenticated|"
    r"no\s+credentials|login\s+required|sign\s+in\s+required)\b",
    re.IGNORECASE,
)

TOKEN_REDACTION_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (
        re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b"),
        "[REDACTED]",
    ),
    (
        re.compile(r"\bBearer\s+[A-Za-z0-9._~+/=-]{8,}", re.IGNORECASE),
        "Bearer [REDACTED]",
    ),
    (
        re.compile(
            r"\b(?:sk|xai|ant|ghp|gho|ghu|ghs|ghr|pat|crsr)_[A-Za-z0-9_-]{12,}\b"
        ),
        "[REDACTED]",
    ),
    (
        re.compile(r"\b(?:sk|xai)-[A-Za-z0-9_-]{16,}\b"),
        "[REDACTED]",
    ),
    (
        re.compile(
            r'(["\']?(?:access_token|refresh_token|id_token|oauth_token|'
            r'client_secret|api_key|authorization)["\']?\s*[:=]\s*["\']?)([^\s"\',}]+)',
            re.IGNORECASE,
        ),
        r"\1[REDACTED]",
    ),
)


def utc_iso(epoch: float) -> str:
    return datetime.fromtimestamp(int(epoch), tz=UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def normalize_provider(value: str | None) -> str | None:
    if not isinstance(value, str) or not value.strip():
        return None
    key = value.strip().lower()
    return PROVIDER_ALIASES.get(key, key)


def infer_provider(
    argv: list[str] | None,
    explicit: str | None = None,
    *,
    fallback_name: str | None = None,
) -> tuple[str, bool]:
    """Return (provider_slug, detected_known_cli).

    detected_known_cli is True only when explicit provider was supplied or the
    executable basename is a known AI CLI (so stub harnesses using python3 do
    not accidentally probe the host's real CLI credentials during poll_once).
    """
    if explicit:
        norm = normalize_provider(explicit)
        if norm:
            return norm, True
    if argv:
        exe = Path(argv[0]).name.lower()
        if exe in PROVIDER_ALIASES:
            return PROVIDER_ALIASES[exe], True
    if fallback_name:
        norm = normalize_provider(fallback_name)
        if norm in PROVIDER_SPECS:
            return norm, False
    return "custom", False


def provider_spec(provider: str | None) -> dict | None:
    norm = normalize_provider(provider)
    return PROVIDER_SPECS.get(norm) if norm else None


def redact_tokens(text: str) -> str:
    if not text:
        return ""
    sanitized = text
    for pattern, repl in TOKEN_REDACTION_PATTERNS:
        sanitized = pattern.sub(repl, sanitized)
    return sanitized


def is_quota_error(
    entry: dict,
    returncode: int,
    stdout: str = "",
    stderr: str = "",
) -> bool:
    """Deterministic quota / HTTP 429 classifier for one harness run.

    Exit 0 is never treated as a quota error so assistant replies mentioning
    rate limits or 429 never trigger false cooldowns.
    """
    if returncode == 0:
        return False
    quota_codes = entry.get("quotaExitCodes")
    if not isinstance(quota_codes, (list, tuple)):
        quota_codes = (EXIT_QUOTA,)
    if returncode in quota_codes:
        return True
    combined = f"{stderr or ''}\n{stdout or ''}"
    if not combined.strip():
        return False
    for pattern in COMMON_QUOTA_PATTERNS:
        if pattern.search(combined):
            return True
    provider = entry.get("provider")
    for pattern in PROVIDER_QUOTA_PATTERNS.get(provider, ()):
        if pattern.search(combined):
            return True
    extra = entry.get("quotaPatterns") or ()
    for raw in extra:
        pattern = (
            raw if isinstance(raw, re.Pattern) else re.compile(str(raw), re.IGNORECASE)
        )
        if pattern.search(combined):
            return True
    return False


class CooldownStore:
    """Persist local per-harness quota cooldowns and per-row unclaimed cooldowns using ids and timestamps only."""

    def __init__(self, path: str | Path | None = None, *, clock=time.time):
        self.path = Path(path) if path else None
        self.clock = clock
        self._lock = threading.RLock()
        self._cooldowns: dict[str, dict] = {}
        self._row_cooldowns: dict[str, dict] = {}
        if self.path is not None:
            self._cooldowns, self._row_cooldowns = self._read_disk(self.clock())

    def _now(self, now: float | None) -> float:
        return float(self.clock() if now is None else now)

    def _sanitize_map(
        self,
        raw_map: object,
        now: float,
        *,
        key_re: re.Pattern[str],
        reason: str,
        max_items: int | None = None,
    ) -> dict[str, dict]:
        if not isinstance(raw_map, dict):
            return {}
        clean: dict[str, dict] = {}
        for name, item in raw_map.items():
            if not isinstance(name, str) or not key_re.fullmatch(name):
                continue
            if not isinstance(item, dict):
                continue
            until = item.get("untilEpoch")
            if isinstance(until, bool) or not isinstance(until, (int, float)):
                continue
            until_int = int(until)
            if until_int <= now:
                continue
            started = item.get("startedAt")
            if not isinstance(started, str) or not re.fullmatch(
                r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z", started
            ):
                started = utc_iso(now)
            clean[name] = {
                "reason": reason,
                "startedAt": started,
                "cooldownUntil": utc_iso(until_int),
                "untilEpoch": until_int,
            }
        if max_items is not None and len(clean) > max_items:
            # Keep the most recently expiring bounded set.
            keep = sorted(
                clean.items(), key=lambda pair: pair[1]["untilEpoch"], reverse=True
            )[:max_items]
            clean = dict(keep)
        return clean

    def _sanitize(self, raw: object, now: float) -> dict[str, dict]:
        if not isinstance(raw, dict):
            return {}
        return self._sanitize_map(
            raw.get("cooldowns"), now, key_re=SLUG_RE, reason="quota"
        )

    def _sanitize_rows(self, raw: object, now: float) -> dict[str, dict]:
        if not isinstance(raw, dict):
            return {}
        return self._sanitize_map(
            raw.get("rowCooldowns"),
            now,
            key_re=ROW_COOLDOWN_KEY_RE,
            reason="unclaimed",
            max_items=MAX_ROW_COOLDOWNS,
        )

    def _read_disk(self, now: float) -> tuple[dict[str, dict], dict[str, dict]]:
        if self.path is None or not self.path.exists():
            return {}, {}
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError, UnicodeDecodeError):
            return {}, {}
        return self._sanitize(raw, now), self._sanitize_rows(raw, now)

    def _write_disk(
        self,
        cooldowns: dict[str, dict],
        row_cooldowns: dict[str, dict] | None = None,
    ) -> None:
        if self.path is None:
            return
        rows = self._row_cooldowns if row_cooldowns is None else row_cooldowns
        payload: dict = {
            "schema": STATE_SCHEMA,
            "cooldowns": cooldowns,
        }
        if rows:
            payload["rowCooldowns"] = rows
        self.path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp_name = tempfile.mkstemp(
            prefix=".axle-state-", suffix=".tmp", dir=str(self.path.parent)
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

    def load(self, now: float | None = None) -> dict[str, dict]:
        with self._lock:
            ts = self._now(now)
            if self.path is not None:
                raw_exists = self.path.exists()
                disk_raw = None
                if raw_exists:
                    try:
                        disk_raw = json.loads(self.path.read_text(encoding="utf-8"))
                    except (OSError, json.JSONDecodeError, UnicodeDecodeError):
                        disk_raw = None
                clean = self._sanitize(disk_raw, ts)
                clean_rows = self._sanitize_rows(disk_raw, ts)
                self._cooldowns = clean
                self._row_cooldowns = clean_rows
                if raw_exists and isinstance(disk_raw, dict):
                    disk_rows = disk_raw.get("rowCooldowns") or {}
                    if disk_raw.get("cooldowns") != clean or (
                        ("rowCooldowns" in disk_raw) != bool(clean_rows)
                        or disk_rows != clean_rows
                    ):
                        self._write_disk(clean, clean_rows)
            else:
                self._cooldowns = {
                    name: entry
                    for name, entry in self._cooldowns.items()
                    if entry["untilEpoch"] > ts
                }
                self._row_cooldowns = {
                    row_key: entry
                    for row_key, entry in self._row_cooldowns.items()
                    if entry["untilEpoch"] > ts
                }
            return dict(self._cooldowns)

    def set_cooldown(
        self, name: str, duration_seconds: int, now: float | None = None
    ) -> dict:
        if not isinstance(name, str) or not SLUG_RE.fullmatch(name):
            raise ValueError("harness name must be a short slug")
        with self._lock:
            ts = self._now(now)
            active = self.load(ts)
            until_int = int(ts) + int(duration_seconds)
            entry = {
                "reason": "quota",
                "startedAt": utc_iso(ts),
                "cooldownUntil": utc_iso(until_int),
                "untilEpoch": until_int,
            }
            active[name] = entry
            self._cooldowns = active
            self._write_disk(active, self._row_cooldowns)
            return dict(entry)

    def get_active(self, name: str, now: float | None = None) -> dict | None:
        with self._lock:
            active = self.load(now)
            item = active.get(name)
            return dict(item) if item else None

    def clear_cooldown(self, name: str, now: float | None = None) -> bool:
        """Clear an active cooldown entry if present; returns True when removed."""
        if not isinstance(name, str) or not SLUG_RE.fullmatch(name):
            return False
        with self._lock:
            active = self.load(now)
            if name not in active:
                return False
            active.pop(name, None)
            self._cooldowns = active
            self._write_disk(active, self._row_cooldowns)
            return True

    def set_row_cooldown(
        self, post_id: str, duration_seconds: int, now: float | None = None
    ) -> dict:
        """Record a bounded cooldown for one unclaimed work row id (no message text)."""
        if not isinstance(post_id, str) or not ROW_COOLDOWN_KEY_RE.fullmatch(post_id):
            raise ValueError("row post_id must be a safe work id")
        with self._lock:
            ts = self._now(now)
            self.load(ts)
            bounded = max(
                MIN_COOLDOWN_SECONDS, min(int(duration_seconds), MAX_COOLDOWN_SECONDS)
            )
            until_int = int(ts) + bounded
            entry = {
                "reason": "unclaimed",
                "startedAt": utc_iso(ts),
                "cooldownUntil": utc_iso(until_int),
                "untilEpoch": until_int,
            }
            rows = dict(self._row_cooldowns)
            rows[post_id] = entry
            if len(rows) > MAX_ROW_COOLDOWNS:
                keep = sorted(
                    rows.items(), key=lambda pair: pair[1]["untilEpoch"], reverse=True
                )[:MAX_ROW_COOLDOWNS]
                rows = dict(keep)
            self._row_cooldowns = rows
            self._write_disk(self._cooldowns, rows)
            return dict(entry)

    def get_row_cooldown(self, post_id: str, now: float | None = None) -> dict | None:
        if not isinstance(post_id, str) or not ROW_COOLDOWN_KEY_RE.fullmatch(post_id):
            return None
        with self._lock:
            self.load(now)
            item = self._row_cooldowns.get(post_id)
            return dict(item) if item else None

    def clear_row_cooldown(self, post_id: str, now: float | None = None) -> bool:
        if not isinstance(post_id, str) or not ROW_COOLDOWN_KEY_RE.fullmatch(post_id):
            return False
        with self._lock:
            self.load(now)
            if post_id not in self._row_cooldowns:
                return False
            rows = dict(self._row_cooldowns)
            rows.pop(post_id, None)
            self._row_cooldowns = rows
            self._write_disk(self._cooldowns, rows)
            return True


def _resolve_check_command(entry: dict) -> list[str] | None:
    custom = entry.get("authCheckCommand")
    if isinstance(custom, list) and custom:
        return list(custom)
    spec = provider_spec(entry.get("provider"))
    if not spec:
        return None
    cmd = list(spec["checkCommand"])
    harness_argv = entry.get("harness") or []
    if harness_argv:
        exe = harness_argv[0]
        if Path(exe).name.lower() == Path(cmd[0]).name.lower():
            cmd[0] = exe
    return cmd


def _resolve_login_command(entry: dict) -> list[str] | None:
    custom = entry.get("authLoginCommand")
    if isinstance(custom, list) and custom:
        return list(custom)
    spec = provider_spec(entry.get("provider"))
    if not spec:
        return None
    cmd = list(spec["loginCommand"])
    harness_argv = entry.get("harness") or []
    if harness_argv:
        exe = harness_argv[0]
        if Path(exe).name.lower() == Path(cmd[0]).name.lower():
            cmd[0] = exe
    return cmd


def auth_flow_for(entry: dict) -> str:
    explicit = entry.get("authFlow")
    if explicit in ("device-code", "interactive"):
        return explicit
    spec = provider_spec(entry.get("provider"))
    return spec["authFlow"] if spec else "interactive"


def reauth_command_for(entry: dict) -> str:
    explicit = entry.get("reauthCommand")
    if isinstance(explicit, str) and explicit.strip():
        return explicit.strip()
    spec = provider_spec(entry.get("provider"))
    if spec:
        return spec["reauthCommand"]
    cmd = _resolve_login_command(entry)
    return " ".join(cmd) if cmd else f"{entry.get('name', 'harness')} login"


_SAFE_EMAIL_RE = re.compile(r"^[^\s@]+@[^\s@]+\.[^\s@]+$")
_TEXT_EMAIL_RE = re.compile(
    r"(?i)(?:logged\s+in\s+as|email\s*[:=]|account\s*[:=])\s*([^\s@,;]+@[^\s@,;]+\.[^\s@,;]+)"
)


def _valid_email(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    cleaned = value.strip().rstrip(".,;:!?)]}>'\"")
    if not cleaned or len(cleaned) > 254 or not _SAFE_EMAIL_RE.fullmatch(cleaned):
        return None
    return cleaned


def _extract_email_from_json(parsed: dict) -> str | None:
    for key in ("email", "accountEmail"):
        email = _valid_email(parsed.get(key))
        if email:
            return email
    for container_key in ("user", "account"):
        container = parsed.get(container_key)
        if isinstance(container, dict):
            email = _valid_email(
                container.get("email") or container.get("accountEmail")
            )
            if email:
                return email
    return None


def _extract_email_from_text(text: str) -> str | None:
    if not text:
        return None
    sanitized = redact_tokens(text)
    match = _TEXT_EMAIL_RE.search(sanitized)
    if not match:
        return None
    return _valid_email(match.group(1))


def check_harness_auth_details(
    entry: dict,
    *,
    run=subprocess.run,
    which=shutil.which,
) -> dict:
    """Return {installed, authenticated, reason, accountEmail} without exposing tokens."""
    cmd = _resolve_check_command(entry)
    if not cmd:
        return {
            "installed": True,
            "authenticated": True,
            "reason": "unchecked",
            "accountEmail": None,
        }
    exe = cmd[0]
    if os.path.isabs(exe):
        if not os.path.exists(exe):
            return {
                "installed": False,
                "authenticated": False,
                "reason": "cli-not-found",
                "accountEmail": None,
            }
    elif which(exe) is None:
        return {
            "installed": False,
            "authenticated": False,
            "reason": "cli-not-found",
            "accountEmail": None,
        }
    try:
        proc = run(cmd, capture_output=True, text=True, timeout=15)
    except FileNotFoundError:
        return {
            "installed": False,
            "authenticated": False,
            "reason": "cli-not-found",
            "accountEmail": None,
        }
    except subprocess.TimeoutExpired:
        return {
            "installed": True,
            "authenticated": False,
            "reason": "check-timeout",
            "accountEmail": None,
        }
    except OSError:
        return {
            "installed": True,
            "authenticated": False,
            "reason": "check-error",
            "accountEmail": None,
        }
    stdout = (proc.stdout or "").strip()
    stderr = (proc.stderr or "").strip()
    if stdout.startswith("{"):
        try:
            parsed = json.loads(stdout)
        except json.JSONDecodeError:
            parsed = None
        if isinstance(parsed, dict):
            email = _extract_email_from_json(parsed)
            if isinstance(parsed.get("loggedIn"), bool):
                ok = parsed["loggedIn"]
                return {
                    "installed": True,
                    "authenticated": ok,
                    "reason": "ok" if ok else "not-logged-in",
                    "accountEmail": email if ok else None,
                }
            if isinstance(parsed.get("authenticated"), bool):
                ok = parsed["authenticated"]
                return {
                    "installed": True,
                    "authenticated": ok,
                    "reason": "ok" if ok else "not-logged-in",
                    "accountEmail": email if ok else None,
                }
            status_val = parsed.get("status")
            if isinstance(status_val, str):
                low = status_val.strip().lower()
                if low in ("authenticated", "logged_in", "logged-in", "ok", "active"):
                    return {
                        "installed": True,
                        "authenticated": True,
                        "reason": "ok",
                        "accountEmail": email,
                    }
                if low in (
                    "unauthenticated",
                    "logged_out",
                    "logged-out",
                    "missing",
                    "expired",
                    "not_logged_in",
                ):
                    return {
                        "installed": True,
                        "authenticated": False,
                        "reason": "not-logged-in",
                        "accountEmail": None,
                    }
    if proc.returncode != 0:
        return {
            "installed": True,
            "authenticated": False,
            "reason": "not-logged-in",
            "accountEmail": None,
        }
    combined = f"{stdout}\n{stderr}"
    if UNAUTH_TEXT_RE.search(combined):
        return {
            "installed": True,
            "authenticated": False,
            "reason": "not-logged-in",
            "accountEmail": None,
        }
    return {
        "installed": True,
        "authenticated": True,
        "reason": "ok",
        "accountEmail": _extract_email_from_text(combined),
    }


def check_harness_auth(
    entry: dict,
    *,
    run=subprocess.run,
    which=shutil.which,
) -> tuple[bool, str]:
    """Check one harness CLI's authentication state without exposing tokens or output."""
    details = check_harness_auth_details(entry, run=run, which=which)
    return bool(details["authenticated"]), str(details["reason"])


def subscription_eligible(
    entry: dict,
    *,
    operator_id: str | None = None,
    row: dict | None = None,
    eligibility_checker=None,
) -> tuple[bool, str | None]:
    """Fail-closed single-operator subscription eligibility check before dispatch or failover."""
    if eligibility_checker is not None:
        res = eligibility_checker(entry, row)
        if isinstance(res, tuple):
            ok = bool(res[0])
            reason = str(res[1]) if len(res) > 1 and res[1] else None
        else:
            ok = bool(res)
            reason = None
        if not ok:
            return False, reason or "subscription_ineligible"
    if isinstance(operator_id, str) and operator_id.strip():
        owner = entry.get("subscriptionOwner")
        if isinstance(owner, str) and owner.strip():
            if owner.strip().lower() != operator_id.strip().lower():
                return False, "cross_operator_ineligible"
    return True, None


def evaluate_harnesses(
    entries: list[dict],
    store: CooldownStore,
    *,
    now: float | None = None,
    auth_checker=None,
    force_auth_check: bool = False,
    busy_counts: dict[str, int] | None = None,
    operator_id: str | None = None,
    row: dict | None = None,
    eligibility_checker=None,
) -> list[dict]:
    """Compute safe per-harness health metadata (ready | quota-cooldown | auth-missing | ineligible)."""
    active_cooldowns = store.load(now)
    states: list[dict] = []
    for entry in entries:
        name = entry["name"]
        provider = entry.get("provider") or "custom"
        auth_flow = auth_flow_for(entry)
        authenticated = True
        if auth_checker is not None:
            result = auth_checker(entry)
            authenticated = (
                bool(result[0]) if isinstance(result, tuple) else bool(result)
            )
        elif force_auth_check or entry.get("authCheckEnabled"):
            authenticated, _reason = check_harness_auth(entry)
        eligible, _elig_reason = subscription_eligible(
            entry,
            operator_id=operator_id,
            row=row,
            eligibility_checker=eligibility_checker,
        )
        cd = active_cooldowns.get(name)
        if not eligible:
            status = "ineligible"
        elif not authenticated:
            status = "auth-missing"
        elif cd is not None:
            status = "quota-cooldown"
        else:
            status = "ready"
        item: dict = {
            "name": name,
            "provider": provider,
            "status": status,
            "authFlow": auth_flow,
        }
        if status == "quota-cooldown" and cd is not None:
            item["cooldownUntil"] = cd["cooldownUntil"]
        if busy_counts is not None:
            item["busySlots"] = max(0, int(busy_counts.get(name, 0)))
        states.append(item)
    return states


def responder_status_from_harnesses(states: list[dict]) -> tuple[str, str | None]:
    """Map ordered per-harness states to Control API heartbeat status + active harness."""
    first_ready: str | None = None
    for item in states:
        if item.get("status") == "ready":
            if first_ready is None:
                first_ready = item.get("name")
            if item.get("busySlots", 0) == 0:
                return "up", item.get("name")
    if first_ready is not None:
        return "up", first_ready
    if any(item.get("status") == "quota-cooldown" for item in states):
        return "quota", None
    return "down", None


def run_auth_login(
    entry: dict,
    *,
    run=None,
    which=shutil.which,
    out=None,
    as_json: bool = False,
) -> int:
    """Trigger device-code OAuth where supported, or print the exact one-line interactive command."""
    stream = sys.stdout if out is None else out
    name = entry["name"]
    provider = entry.get("provider") or "custom"
    flow = auth_flow_for(entry)
    reauth = reauth_command_for(entry)
    if flow != "device-code":
        if as_json:
            print(
                json.dumps(
                    {
                        "event": "auth_login",
                        "harness": name,
                        "provider": provider,
                        "authFlow": "interactive",
                        "command": reauth,
                    }
                ),
                file=stream,
                flush=True,
            )
        else:
            print(
                f"{name} requires interactive browser sign-in. Run on this host:",
                file=stream,
                flush=True,
            )
            print(reauth, file=stream, flush=True)
        return 0

    cmd = _resolve_login_command(entry)
    if not cmd:
        print(
            json.dumps(
                {
                    "event": "auth_login",
                    "harness": name,
                    "provider": provider,
                    "authFlow": "device-code",
                    "status": "unsupported",
                }
            ),
            file=stream,
            flush=True,
        )
        return 1

    exe = cmd[0]
    missing = (not os.path.exists(exe)) if os.path.isabs(exe) else (which(exe) is None)
    if missing:
        print(
            json.dumps(
                {
                    "event": "auth_login",
                    "harness": name,
                    "provider": provider,
                    "authFlow": "device-code",
                    "status": "cli-not-found",
                    "command": reauth,
                }
            ),
            file=stream,
            flush=True,
        )
        return 1

    collected_lines: list[str] = []
    try:
        if run is not None:
            proc = run(cmd, capture_output=True, text=True, timeout=300)
            returncode = proc.returncode
            for chunk in (proc.stdout or "", proc.stderr or ""):
                for raw_line in chunk.splitlines():
                    cleaned = redact_tokens(raw_line)
                    collected_lines.append(cleaned)
                    if not as_json and cleaned:
                        print(cleaned, file=stream, flush=True)
        else:
            # Stream device-code URL and user code immediately while redacting any tokens.
            with subprocess.Popen(
                cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                bufsize=1,
            ) as proc:
                assert proc.stdout is not None
                for raw_line in proc.stdout:
                    cleaned = redact_tokens(raw_line.rstrip("\r\n"))
                    collected_lines.append(cleaned)
                    if not as_json:
                        print(cleaned, file=stream, flush=True)
                returncode = proc.wait(timeout=300)
    except FileNotFoundError:
        print(
            json.dumps(
                {
                    "event": "auth_login",
                    "harness": name,
                    "provider": provider,
                    "authFlow": "device-code",
                    "status": "cli-not-found",
                }
            ),
            file=stream,
            flush=True,
        )
        return 1
    except (subprocess.TimeoutExpired, OSError):
        print(
            json.dumps(
                {
                    "event": "auth_login",
                    "harness": name,
                    "provider": provider,
                    "authFlow": "device-code",
                    "status": "failed",
                }
            ),
            file=stream,
            flush=True,
        )
        return 1

    payload: dict = {
        "event": "auth_login",
        "harness": name,
        "provider": provider,
        "authFlow": "device-code",
        "status": "ok" if returncode == 0 else "failed",
    }
    if as_json:
        instructions = "\n".join(line for line in collected_lines if line).strip()
        if instructions:
            payload["instructions"] = instructions
    print(json.dumps(payload), file=stream, flush=True)
    return 0 if returncode == 0 else 1
