"""Row-scoped restricted session minting, clean environment, and per-harness MCP isolation.

Implements the poller half of PRD hub-admin-assistant-kit section 9.6 (AX2/AX10/S3):
- Mints a short-lived Ed25519 row-scoped restricted JWT via POST /work/<rowId>/session.
- Builds a clean allowlisted environment for child harnesses (stripping cloud/GitHub/kube
  credentials and cross-provider API keys).
- Materializes per-run isolated MCP configuration for Claude Code, Codex, and Cursor CLI
  inside a 0700 temporary directory and deletes it immediately when the harness exits.
"""

from __future__ import annotations

import contextlib
import json
import os
import re
import shutil
import tempfile
import urllib.parse
from pathlib import Path

RESTRICTED_SESSION_MODES = ("off", "auto", "required")
ROW_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")
ENV_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
SERVER_NAME_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
HTTP_STATUS_RE = re.compile(r"\((\d{3})\)\s*$")

# Baseline OS/locale/TLS variables safe to pass to an isolated harness.
BASE_ENV_ALLOWLIST = (
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "TMPDIR",
    "TEMP",
    "TMP",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TZ",
    "TERM",
    "NO_COLOR",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "NODE_EXTRA_CA_CERTS",
    "XDG_CONFIG_HOME",
    "XDG_CACHE_HOME",
    "XDG_STATE_HOME",
)

# Model-provider credentials allowed ONLY for the active harness provider.
PROVIDER_ENV_ALLOWLIST: dict[str, tuple[str, ...]] = {
    "claude": (
        "ANTHROPIC_API_KEY",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "CLAUDE_CONFIG_DIR",
        "CLAUDE_CODE_USE_BEDROCK",
        "CLAUDE_CODE_USE_VERTEX",
    ),
    "codex": (
        "OPENAI_API_KEY",
        "OPENAI_BASE_URL",
        "CODEX_HOME",
    ),
    "cursor": (
        "CURSOR_API_KEY",
        "CURSOR_AUTH_TOKEN",
    ),
    "antigravity": (
        "GEMINI_API_KEY",
        "ANTIGRAVITY_API_KEY",
        "AGY_CLI_DISABLE_AUTO_UPDATE",
    ),
}

# Variables that must NEVER be forwarded into a restricted child harness.
BLOCKED_ENV_EXACT = frozenset(
    {
        "AXLE_MENTION_TEXT",
        "AXLE_POLLER_TOKEN",
        "AXLE_HUB_TOKEN",
        "GITHUB_TOKEN",
        "GH_TOKEN",
        "GH_ENTERPRISE_TOKEN",
        "KUBECONFIG",
        "KUBE_CONFIG_PATH",
        "GOOGLE_APPLICATION_CREDENTIALS",
        "CLOUDSDK_AUTH_ACCESS_TOKEN",
    }
)
BLOCKED_ENV_PREFIXES = (
    "AZURE_",
    "ARM_",
    "AWS_",
    "GH_",
    "GITHUB_",
    "KUBE",
    "CLOUDSDK_",
    "AXLE_POLLER_",
    "AXLE_HUB_",
)

DEFAULT_CLEAN_PATH = "/usr/local/bin:/usr/bin:/bin"


class RowSessionError(Exception):
    """Raised when minting a row-scoped restricted session fails."""

    def __init__(
        self, message: str, *, status: int | None = None, reason: str = "mint_failed"
    ):
        super().__init__(message)
        self.status = status
        self.reason = reason


def is_blocked_env_var(name: str) -> bool:
    upper = name.upper()
    if upper in BLOCKED_ENV_EXACT:
        return True
    return any(upper.startswith(prefix) for prefix in BLOCKED_ENV_PREFIXES)


def normalize_restricted_session_mode(raw) -> str:
    if raw is None:
        return "off"
    if isinstance(raw, bool):
        return "required" if raw else "off"
    if isinstance(raw, str) and raw in RESTRICTED_SESSION_MODES:
        return raw
    raise ValueError(
        "restrictedSession must be 'off', 'auto', 'required', or a boolean"
    )


def validate_env_allowlist(raw) -> list[str]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise ValueError("envAllowlist must be a list of environment variable names")
    out: list[str] = []
    for item in raw:
        if not isinstance(item, str) or not ENV_NAME_RE.fullmatch(item):
            raise ValueError(f"invalid envAllowlist entry {item!r}")
        if is_blocked_env_var(item):
            raise ValueError(f"envAllowlist cannot permit sensitive variable {item!r}")
        if item not in out:
            out.append(item)
    return out


def canonical_harness_kind(argv: list[str], provider: str | None = None) -> str:
    p = (provider or "").strip().lower()
    if p in ("claude", "claude-code", "anthropic"):
        return "claude"
    if p in ("codex", "openai"):
        return "codex"
    if p in ("cursor", "cursor-agent"):
        return "cursor"
    if p in ("antigravity", "agy", "google-antigravity"):
        return "antigravity"
    exe = Path(argv[0]).name.lower() if argv else ""
    if exe == "claude":
        return "claude"
    if exe == "codex":
        return "codex"
    if exe in ("cursor-agent", "cursor"):
        return "cursor"
    if exe in ("agy", "antigravity"):
        return "antigravity"
    return "generic"


def mcp_server_name(tool_prefix: str | None) -> str:
    prefix = str(tool_prefix or "").strip()
    if prefix.startswith("mcp__") and prefix.endswith("__"):
        candidate = prefix[len("mcp__") : -len("__")]
        if SERVER_NAME_RE.fullmatch(candidate):
            return candidate
    return "axle"


def extract_row_id(row: dict) -> str | None:
    if not isinstance(row, dict):
        return None
    raw = row.get("id")
    if isinstance(raw, int) and not isinstance(raw, bool):
        candidate = str(raw)
    elif isinstance(raw, str):
        candidate = raw.strip()
    else:
        return None
    if (
        not candidate
        or not ROW_ID_RE.fullmatch(candidate)
        or candidate in (".", "..")
        or ".." in candidate
    ):
        return None
    return candidate


def _extract_http_status(err: Exception) -> int | None:
    match = HTTP_STATUS_RE.search(str(err))
    return int(match.group(1)) if match else None


def mint_row_session(
    cfg: dict,
    poller_token: str,
    row: dict,
    http,
    *,
    ttl_seconds: int = 900,
) -> tuple[str, str, dict]:
    """Call POST /work/<rowId>/session as the poller and return (row_id, session_token, body)."""
    row_id = extract_row_id(row)
    if not row_id:
        raise RowSessionError("wait row has no valid id", reason="missing_row_id")
    path = f"/work/{urllib.parse.quote(row_id, safe='')}/session"
    payload = {"responder": cfg["responder"], "ttlSeconds": int(ttl_seconds)}
    try:
        status, body = http(cfg, poller_token, "POST", path, payload, 30)
    except Exception as err:
        code = _extract_http_status(err)
        raise RowSessionError(
            f"row session mint failed ({code or 'error'})",
            status=code,
            reason=f"http_{code}" if code else "mint_error",
        ) from None
    if status not in (200, 201) or not isinstance(body, dict):
        raise RowSessionError(
            f"unexpected row session response ({status})",
            status=status,
            reason=f"http_{status}",
        )
    token = body.get("token")
    if (
        not isinstance(token, str)
        or not token.strip()
        or any(ch.isspace() for ch in token)
    ):
        raise RowSessionError(
            "row session response missing token", reason="invalid_token"
        )
    return row_id, token.strip(), body


def build_clean_env(
    provider_kind: str,
    *,
    base_env: dict[str, str] | None = None,
    harness_path: str | None = None,
    extra_allowlist: list[str] | tuple[str, ...] = (),
) -> dict[str, str]:
    """Construct an allowlisted environment for a child harness (PRD section 9.6)."""
    src = os.environ if base_env is None else base_env
    env: dict[str, str] = {}
    for key in BASE_ENV_ALLOWLIST:
        if key in src and not is_blocked_env_var(key):
            env[key] = src[key]
    env["PATH"] = (
        harness_path
        if isinstance(harness_path, str) and harness_path
        else src.get("PATH", DEFAULT_CLEAN_PATH)
    )
    for key in PROVIDER_ENV_ALLOWLIST.get(provider_kind, ()):
        if key in src and not is_blocked_env_var(key):
            env[key] = src[key]
    for key in extra_allowlist:
        if key in src and not is_blocked_env_var(key):
            env[key] = src[key]
    return env


def _write_private_file(path: Path, content: str) -> None:
    fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, content.encode("utf-8"))
    finally:
        os.close(fd)


def _toml_quote(value: str) -> str:
    return json.dumps(value)


def _rewrite_claude_argv(argv: list[str], mcp_path: Path) -> list[str]:
    cleaned: list[str] = []
    i = 0
    while i < len(argv):
        arg = argv[i]
        if arg == "--strict-mcp-config":
            i += 1
            continue
        if arg == "--mcp-config":
            i += 2
            continue
        if arg.startswith("--mcp-config="):
            i += 1
            continue
        cleaned.append(arg)
        i += 1
    if not cleaned:
        return ["--strict-mcp-config", "--mcp-config", str(mcp_path)]
    insert_at = 2 if len(cleaned) >= 2 and cleaned[1] == "-p" else 1
    return (
        cleaned[:insert_at]
        + ["--strict-mcp-config", "--mcp-config", str(mcp_path)]
        + cleaned[insert_at:]
    )


def _rewrite_codex_argv(argv: list[str], server_name: str, mcp_url: str) -> list[str]:
    prefix = f"mcp_servers.{server_name}."
    cleaned: list[str] = []
    i = 0
    while i < len(argv):
        arg = argv[i]
        if arg == "-c" and i + 1 < len(argv) and argv[i + 1].startswith(prefix):
            i += 2
            continue
        if arg.startswith(f"-c={prefix}"):
            i += 1
            continue
        cleaned.append(arg)
        i += 1
    overrides = [
        "-c",
        f"mcp_servers.{server_name}.url={_toml_quote(mcp_url)}",
        "-c",
        f'mcp_servers.{server_name}.bearer_token_env_var="AXLE_RUN_TOKEN"',
    ]
    if "--sandbox" not in cleaned and not any(
        a.startswith("--sandbox=") for a in cleaned
    ):
        overrides = ["--sandbox", "read-only"] + overrides
    if not cleaned:
        return overrides
    insert_at = 2 if len(cleaned) >= 2 and cleaned[1] == "exec" else 1
    return cleaned[:insert_at] + overrides + cleaned[insert_at:]


def _rewrite_cursor_argv(
    argv: list[str], run_ws: Path
) -> tuple[list[str], Path | None]:
    src_ws: Path | None = None
    cleaned: list[str] = []
    i = 0
    while i < len(argv):
        arg = argv[i]
        if arg == "--workspace" and i + 1 < len(argv):
            src_ws = Path(argv[i + 1])
            i += 2
            continue
        if arg.startswith("--workspace="):
            src_ws = Path(arg.split("=", 1)[1])
            i += 1
            continue
        cleaned.append(arg)
        i += 1
    if not cleaned:
        return ["--workspace", str(run_ws)], src_ws
    insert_at = 2 if len(cleaned) >= 2 and cleaned[1] == "-p" else 1
    return cleaned[:insert_at] + ["--workspace", str(run_ws)] + cleaned[
        insert_at:
    ], src_ws


def _rewrite_antigravity_argv(
    argv: list[str], run_ws: Path
) -> tuple[list[str], Path | None]:
    src_ws: Path | None = None
    cleaned: list[str] = []
    i = 0
    while i < len(argv):
        arg = argv[i]
        if arg == "--add-dir" and i + 1 < len(argv):
            if src_ws is None:
                src_ws = Path(argv[i + 1])
            i += 2
            continue
        if arg.startswith("--add-dir="):
            if src_ws is None:
                src_ws = Path(arg.split("=", 1)[1])
            i += 1
            continue
        cleaned.append(arg)
        i += 1
    if not cleaned:
        return ["--add-dir", str(run_ws)], src_ws
    # Always place --add-dir before -p <prompt> so -p remains the final pair.
    return cleaned[:1] + ["--add-dir", str(run_ws)] + cleaned[1:], src_ws


_ANTIGRAVITY_PROMPT_MARKER = "Assigned work (claim first):"
_SAFE_WORK_ID_RE = re.compile(r"^[A-Za-z0-9._:/-]{1,128}$")
_ANTIGRAVITY_PROMPT_ENV_KEYS = (
    "AXLE_WORK_KIND",
    "AXLE_WORK_SOURCE",
    "AXLE_MENTION_POST_ID",
    "AXLE_ROW_ID",
    "AXLE_RESPONDER",
    "AXLE_TURN_ID",
    "AXLE_DOOR",
    "AXLE_CARD_ID",
    "AXLE_ROUTINE",
    "AXLE_RUN_ID",
    "AXLE_ISSUE_WATCH_ID",
    "AXLE_ISSUE_REPO",
    "AXLE_ISSUE_NUMBER",
    "AXLE_PLAN_ID",
)


def augment_antigravity_prompt(argv: list[str], env: dict[str, str]) -> list[str]:
    """Append safe work IDs and a claim-first directive to agy's -p prompt argument.

    Only validated opaque IDs from env are included; untrusted text, channel names,
    and tokens are never placed in argv.
    """
    if not argv or not env:
        return list(argv)
    prompt_idx: int | None = None
    for idx in range(len(argv) - 2, -1, -1):
        if argv[idx] == "-p":
            prompt_idx = idx + 1
            break
    if prompt_idx is None:
        return list(argv)
    if _ANTIGRAVITY_PROMPT_MARKER in argv[prompt_idx]:
        return list(argv)

    pairs: list[str] = []
    safe_vals: dict[str, str] = {}
    for key in _ANTIGRAVITY_PROMPT_ENV_KEYS:
        val = env.get(key)
        if isinstance(val, str) and val and _SAFE_WORK_ID_RE.fullmatch(val):
            pairs.append(f"{key}={val}")
            safe_vals[key] = val
    if "AXLE_MENTION_POST_ID" not in safe_vals and "AXLE_WORK_KIND" not in safe_vals:
        return list(argv)

    post_id = safe_vals.get("AXLE_MENTION_POST_ID", "")
    responder = safe_vals.get("AXLE_RESPONDER", "")
    ack_parts = ['action="ack"']
    if post_id:
        ack_parts.append(f'postId="{post_id}"')
    if responder:
        ack_parts.append(f'responder="{responder}"')
    ack_desc = ", ".join(ack_parts)
    footer = (
        f"\n\n{_ANTIGRAVITY_PROMPT_MARKER} "
        + ", ".join(pairs)
        + f". Your FIRST tool call MUST be mention_queue_ack ({ack_desc}) "
        "before reading policy, reading docs, or deciding whether you can answer. "
        "Do not call mention_queue_list to discover work."
    )
    out = list(argv)
    out[prompt_idx] = out[prompt_idx] + footer
    return out


def _copy_if_file(src: Path, dst: Path, mode: int | None = None) -> None:
    if src.is_file():
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src, dst)
        if mode is not None:
            os.chmod(dst, mode)


def _unlink_quiet(path: Path) -> None:
    try:
        path.unlink()
    except OSError:
        pass


def _resolve_ambient_codex_dir(run_env: dict[str, str]) -> Path | None:
    src_codex = run_env.get("CODEX_HOME") or os.environ.get("CODEX_HOME")
    if src_codex:
        return Path(src_codex)
    src_home = run_env.get("HOME") or os.environ.get("HOME")
    return Path(src_home) / ".codex" if src_home else None


@contextlib.contextmanager
def prepare_isolated_run(
    cfg: dict,
    entry: dict,
    argv: list[str],
    env: dict[str, str],
    session_token: str | None,
    *,
    codex_home_override: Path | None = None,
):
    """Yield (run_argv, run_env) with per-run MCP isolation when session_token is present.

    When `codex_home_override` is provided for a Codex run (opt-in resumable sessions),
    Codex thread state stays inside that isolated directory while transient `auth.json`,
    `.credentials.json`, `credentials.json`, and `config.toml` are always deleted on exit.
    Always removes any temporary run directory on exit (including exceptions).
    """
    kind = canonical_harness_kind(argv, entry.get("provider"))
    if not session_token:
        run_argv = list(argv)
        run_env = dict(env)
        if kind == "antigravity":
            run_argv = augment_antigravity_prompt(run_argv, run_env)
            yield run_argv, run_env
            return
        if kind == "codex" and codex_home_override is not None:
            codex_home = Path(codex_home_override)
            codex_home.mkdir(parents=True, exist_ok=True)
            os.chmod(codex_home, 0o700)
            src_codex_dir = _resolve_ambient_codex_dir(run_env)
            try:
                if (
                    src_codex_dir is not None
                    and src_codex_dir.resolve() != codex_home.resolve()
                ):
                    for cred_name in (
                        "auth.json",
                        ".credentials.json",
                        "credentials.json",
                    ):
                        _unlink_quiet(codex_home / cred_name)
                        _copy_if_file(
                            src_codex_dir / cred_name, codex_home / cred_name, 0o600
                        )
                server_name = mcp_server_name(
                    entry.get("toolPrefix") or cfg.get("toolPrefix")
                )
                mcp_url = cfg["mcpBase"].rstrip("/") + "/mcp"
                config_toml = (
                    f"[mcp_servers.{server_name}]\nurl = {_toml_quote(mcp_url)}\n"
                )
                _write_private_file(codex_home / "config.toml", config_toml)
                run_env["CODEX_HOME"] = str(codex_home)
                yield run_argv, run_env
            finally:
                for transient in (
                    "auth.json",
                    ".credentials.json",
                    "credentials.json",
                    "config.toml",
                ):
                    _unlink_quiet(codex_home / transient)
            return
        yield run_argv, run_env
        return

    run_dir = Path(tempfile.mkdtemp(prefix="axle-run-"))
    os.chmod(run_dir, 0o700)
    persistent_codex_home: Path | None = None
    try:
        server_name = mcp_server_name(entry.get("toolPrefix") or cfg.get("toolPrefix"))
        mcp_url = cfg["mcpBase"].rstrip("/") + "/mcp"
        run_env = dict(env)
        run_argv = list(argv)

        if kind == "claude":
            mcp_path = run_dir / "mcp.json"
            payload = {
                "mcpServers": {
                    server_name: {
                        "type": "http",
                        "url": mcp_url,
                        "headers": {"Authorization": f"Bearer {session_token}"},
                    }
                }
            }
            _write_private_file(mcp_path, json.dumps(payload, indent=2) + "\n")
            run_argv = _rewrite_claude_argv(run_argv, mcp_path)

        elif kind == "codex":
            if codex_home_override is not None:
                codex_home = Path(codex_home_override)
                codex_home.mkdir(parents=True, exist_ok=True)
                os.chmod(codex_home, 0o700)
                persistent_codex_home = codex_home
            else:
                codex_home = run_dir / "codex-home"
                codex_home.mkdir(mode=0o700)
            src_codex_dir = _resolve_ambient_codex_dir(run_env)
            _unlink_quiet(codex_home / ".credentials.json")
            _unlink_quiet(codex_home / "credentials.json")
            if (
                src_codex_dir is not None
                and src_codex_dir.resolve() != codex_home.resolve()
            ):
                _unlink_quiet(codex_home / "auth.json")
                _copy_if_file(
                    src_codex_dir / "auth.json", codex_home / "auth.json", 0o600
                )
            config_toml = (
                f"[mcp_servers.{server_name}]\n"
                f"url = {_toml_quote(mcp_url)}\n"
                'bearer_token_env_var = "AXLE_RUN_TOKEN"\n'
            )
            _write_private_file(codex_home / "config.toml", config_toml)
            run_env["CODEX_HOME"] = str(codex_home)
            run_env["AXLE_RUN_TOKEN"] = session_token
            run_argv = _rewrite_codex_argv(run_argv, server_name, mcp_url)

        elif kind == "cursor":
            run_ws = run_dir / "workspace"
            cursor_dir = run_ws / ".cursor"
            cursor_dir.mkdir(parents=True, mode=0o700)
            run_argv, argv_ws = _rewrite_cursor_argv(run_argv, run_ws)
            src_ws = argv_ws or (
                Path(cfg["workspace"]) if cfg.get("workspace") else None
            )
            if src_ws is not None and src_ws.is_dir():
                _copy_if_file(src_ws / ".cursor" / "cli.json", cursor_dir / "cli.json")
                src_rules = src_ws / ".cursor" / "rules"
                if src_rules.is_dir():
                    shutil.copytree(src_rules, cursor_dir / "rules")
                _copy_if_file(src_ws / "AGENTS.md", run_ws / "AGENTS.md")
                _copy_if_file(src_ws / "CLAUDE.md", run_ws / "CLAUDE.md")
                _copy_if_file(src_ws / "prompt.md", run_ws / "prompt.md")
            mcp_payload = {
                "mcpServers": {
                    server_name: {
                        "url": mcp_url,
                        "headers": {"Authorization": "Bearer ${env:AXLE_RUN_TOKEN}"},
                    }
                }
            }
            _write_private_file(
                cursor_dir / "mcp.json", json.dumps(mcp_payload, indent=2) + "\n"
            )
            run_env["AXLE_RUN_TOKEN"] = session_token

        elif kind == "antigravity":
            run_ws = run_dir / "workspace"
            agents_dir = run_ws / ".agents"
            agents_dir.mkdir(parents=True, mode=0o700)
            run_argv, argv_ws = _rewrite_antigravity_argv(run_argv, run_ws)
            run_argv = augment_antigravity_prompt(run_argv, run_env)
            src_ws = argv_ws or (
                Path(cfg["workspace"]) if cfg.get("workspace") else None
            )
            if src_ws is not None and src_ws.is_dir():
                _copy_if_file(src_ws / "AGENTS.md", run_ws / "AGENTS.md")
                _copy_if_file(src_ws / "GEMINI.md", run_ws / "GEMINI.md")
                _copy_if_file(src_ws / "prompt.md", run_ws / "prompt.md")
            if not (run_ws / "prompt.md").is_file():
                _copy_if_file(
                    Path(__file__).resolve().parent / "prompt.md",
                    run_ws / "prompt.md",
                )
            mcp_payload = {
                "mcpServers": {
                    server_name: {
                        "serverUrl": mcp_url,
                        "headers": {"Authorization": f"Bearer {session_token}"},
                    }
                }
            }
            _write_private_file(
                agents_dir / "mcp_config.json",
                json.dumps(mcp_payload, indent=2) + "\n",
            )
            run_env["AXLE_RUN_TOKEN"] = session_token

        else:
            mcp_path = run_dir / "mcp.json"
            payload = {
                "mcpServers": {
                    server_name: {
                        "type": "http",
                        "url": mcp_url,
                        "headers": {"Authorization": f"Bearer {session_token}"},
                    }
                }
            }
            _write_private_file(mcp_path, json.dumps(payload, indent=2) + "\n")
            run_env["AXLE_RUN_TOKEN"] = session_token
            run_env["AXLE_MCP_CONFIG"] = str(mcp_path)

        yield run_argv, run_env
    finally:
        if persistent_codex_home is not None:
            for transient in (
                "auth.json",
                ".credentials.json",
                "credentials.json",
                "config.toml",
            ):
                _unlink_quiet(persistent_codex_home / transient)
        shutil.rmtree(run_dir, ignore_errors=True)
