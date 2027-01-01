#!/usr/bin/env python3
"""Write a hub admin assistant workspace for one hub, then run the first check.

  bootstrap.py --hub-mcp https://mcp.<zone> --responder claude-code --harness claude-code \\
      --dir ~/hub-admin-<slug> [--hub-slug <slug>] [--assistant-principal <email>] \\
      [--platform launchd|systemd|none] [--skip-check] [--force]
  bootstrap.py --check-only --dir ~/hub-admin-<slug> [--identity-json f] [--policy-json f]

Files written into --dir: CLAUDE.md and AGENTS.md (one template), .cursor/rules/hub-admin.mdc,
.cursor/mcp.json, .mcp.json (MCP server `axle` for this hub), config.json for the poller,
workspace.json (the inputs, for --check-only), the launchd plist or systemd unit with absolute
paths, and jobs/. An existing file is refused unless --force.

No token or secret is written or printed. The poller token comes from tokenCommand, which runs
the guide's client-credentials helper against a Keychain or Secret Service item.

The first check calls GET <hub-mcp>/me with that token. The checks that need a signed-in MCP
session (operator_identity, docs_list, operator_policy) are printed as next steps; their saved
output can be checked with --check-only --identity-json / --policy-json. Exit 1 on a failed check,
2 on bad input or a refused overwrite.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shlex
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

KIT_DIR = Path(__file__).resolve().parent
if str(KIT_DIR) not in sys.path:
    sys.path.insert(0, str(KIT_DIR))

import http_safe as _http_safe  # noqa: E402

TEMPLATES = KIT_DIR / "templates"
LAUNCHD_TEMPLATE = KIT_DIR / "launchd" / "axle-assistant.plist.template"
SYSTEMD_TEMPLATE = KIT_DIR / "systemd" / "axle-assistant.service"
TOKEN_HELPER = KIT_DIR / "examples" / "print-client-credentials-token.py"
POLLER = KIT_DIR / "axle_assistant.py"
PROMPT = KIT_DIR / "prompt.md"

HARNESSES = ("claude-code", "cursor", "codex", "antigravity")
HARNESS_ALIASES = {
    "claude-code": "claude-code",
    "claude": "claude-code",
    "cursor": "cursor",
    "cursor-agent": "cursor",
    "codex": "codex",
    "antigravity": "antigravity",
    "agy": "antigravity",
    "google-antigravity": "antigravity",
}
CANONICAL_HARNESS_NAMES = {
    "claude-code": "claude-code",
    "cursor": "cursor-agent",
    "codex": "codex",
    "antigravity": "antigravity",
}
PLATFORMS = ("launchd", "systemd", "none")
MCP_NAME = "axle"
REQUIRED_ME_TOOLS = ("operator_identity", "docs_list", "docs_read")
HUB_ADMIN_ROLE = "hub-admin"
SLUG = re.compile(r"^[a-z][a-z0-9-]{0,40}$")
PLACEHOLDER = re.compile(r"\{\{([a-z_]+)\}\}")
PRINCIPAL_KEYS = (
    "principal",
    "email",
    "preferred_username",
    "username",
    "subject",
    "sub",
)


class BootstrapError(Exception):
    pass


# ---------------------------------------------------------------- inputs


def default_platform(system: str = sys.platform) -> str:
    if system == "darwin":
        return "launchd"
    if system.startswith("linux"):
        return "systemd"
    return "none"


def normalize_mcp(url: str) -> str:
    """Base URL of the hub MCP edge (no /mcp suffix). https, or http on loopback only."""
    raw = (url or "").strip().rstrip("/")
    if raw.endswith("/mcp"):
        raw = raw[: -len("/mcp")]
    parsed = urllib.parse.urlparse(raw)
    loopback = parsed.hostname in ("localhost", "127.0.0.1")
    if parsed.scheme != "https" and not (parsed.scheme == "http" and loopback):
        raise BootstrapError("--hub-mcp must be an https URL (http only on localhost)")
    if (
        parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
        or not parsed.hostname
    ):
        raise BootstrapError(
            "--hub-mcp must be a plain URL with no credentials, query, or fragment"
        )
    if parsed.path not in ("", "/"):
        raise BootstrapError(
            "--hub-mcp is the edge origin, for example https://mcp.<zone>"
        )
    return raw


def derive_issuer(mcp_base: str) -> str:
    """https://mcp.<zone> -> https://auth.<zone>/realms/hub (the hub realm)."""
    parsed = urllib.parse.urlparse(mcp_base)
    host = parsed.hostname or ""
    if not host.startswith("mcp."):
        raise BootstrapError(
            "cannot derive the hub issuer from --hub-mcp; pass --issuer"
        )
    netloc = "auth." + host[len("mcp.") :]
    if parsed.port:
        netloc += f":{parsed.port}"
    return f"{parsed.scheme}://{netloc}/realms/hub"


def derive_slug(directory: Path, explicit: str | None) -> str:
    slug = explicit
    if not slug:
        name = directory.name
        slug = name[len("hub-admin-") :] if name.startswith("hub-admin-") else name
    if not SLUG.fullmatch(slug or ""):
        raise BootstrapError(f"hub slug {slug!r} is not a short slug; pass --hub-slug")
    return slug


def parse_harnesses_list(raw: str | None) -> list[str] | None:
    if not raw:
        return None
    items = [part.strip() for part in raw.split(",") if part.strip()]
    if not items:
        raise BootstrapError("--harnesses must list at least one harness")
    out: list[str] = []
    for item in items:
        mapped = HARNESS_ALIASES.get(item)
        if not mapped:
            raise BootstrapError(
                f"--harnesses item {item!r} must be one of claude-code, cursor-agent, cursor, codex, antigravity, agy"
            )
        if mapped in out:
            raise BootstrapError(f"--harnesses lists duplicate harness {item!r}")
        out.append(mapped)
    return out


def build_options(args: argparse.Namespace, system: str = sys.platform) -> dict:
    directory = Path(os.path.abspath(os.path.expanduser(args.dir)))
    harnesses_list = parse_harnesses_list(getattr(args, "harnesses", None))
    primary_harness = harnesses_list[0] if harnesses_list else args.harness
    if primary_harness not in HARNESSES:
        raise BootstrapError(f"--harness must be one of {', '.join(HARNESSES)}")
    if not SLUG.fullmatch(args.responder or ""):
        raise BootstrapError(
            "--responder must be a short slug (the fleet responder name)"
        )
    mcp_base = normalize_mcp(args.hub_mcp)
    platform = args.platform or default_platform(system)
    if platform not in PLATFORMS:
        raise BootstrapError(f"--platform must be one of {', '.join(PLATFORMS)}")
    # Not resolved: a Homebrew python symlink must survive a version upgrade.
    python = (
        os.path.abspath(args.python) if args.python else os.path.abspath(sys.executable)
    )
    slug = derive_slug(directory, args.hub_slug)
    client_id = args.client_id or f"axle-responder-{primary_harness}"
    principal = (args.assistant_principal or "").strip() or None
    if principal and ("@" not in principal or any(ch.isspace() for ch in principal)):
        raise BootstrapError(
            "--assistant-principal must be the assistant account's email"
        )
    restricted_session = getattr(args, "restricted_session", None) or "off"
    if restricted_session not in ("off", "auto", "required"):
        raise BootstrapError("--restricted-session must be one of off, auto, required")
    return {
        "dir": directory,
        "hubSlug": slug,
        "hubMcp": mcp_base,
        "mcpUrl": mcp_base + "/mcp",
        "responder": args.responder,
        "harness": primary_harness,
        "harnesses": harnesses_list,
        "platform": platform,
        "python": python,
        "issuer": args.issuer or derive_issuer(mcp_base),
        "clientId": client_id,
        "keychainService": f"{client_id}.{slug}",
        "tokenStore": "secret-service"
        if platform == "systemd" or (platform == "none" and system.startswith("linux"))
        else "keychain",
        "assistantPrincipal": principal,
        "restrictedSession": restricted_session,
    }


# ---------------------------------------------------------------- rendering


def render(text: str, values: dict) -> str:
    def sub(match):
        key = match.group(1)
        if key not in values:
            raise BootstrapError(f"template placeholder {{{{{key}}}}} has no value")
        return str(values[key])

    return PLACEHOLDER.sub(sub, text)


def template_values(opts: dict) -> dict:
    if opts["assistantPrincipal"]:
        principal_line = (
            f"sign in as `{opts['assistantPrincipal']}`, this hub's dedicated assistant account "
            "(`identity.assistant_principal` in `operator_policy`), never a person's own account."
        )
    else:
        principal_line = (
            f"authenticate with this hub's responder service client (`{opts['clientId']}`), "
            "never a person's own account. `operator_policy` may omit `identity.assistant_principal` "
            "(deprecated for service-client hubs); its absence is not a blocker on a service-client hub. "
            "Compare `operator_identity` against `identity.assistant_principal` only on a legacy hub "
            "that sets that field for a dedicated assistant account."
        )
    return {
        "hub_slug": opts["hubSlug"],
        "mcp_name": MCP_NAME,
        "mcp_url": opts["mcpUrl"],
        "principal_line": principal_line,
        "harness": opts["harness"],
        "oauth_client_id": "claude-code",
    }


def harness_prompt(opts: dict) -> str:
    return (
        f"You are the {opts['hubSlug']} hub admin assistant, responder {opts['responder']}. "
        f"Read {PROMPT} and follow it. The work ids are the AXLE_* environment variables; "
        "read them with printenv. Claim AXLE_MENTION_POST_ID with mention_queue_ack "
        f"(action ack, responder {opts['responder']}) first before any other work. "
        "There is no message text in the environment."
    )


def harness_command(opts: dict) -> dict:
    """harness argv plus the poller's tool flag settings for one harness."""
    ws = opts["dir"]
    if opts["harness"] == "claude-code":
        return {
            "harness": [
                "claude",
                "-p",
                "--strict-mcp-config",
                "--mcp-config",
                str(ws / ".mcp.json"),
                "--tools",
                "",
                "--permission-mode",
                "dontAsk",
                "--no-session-persistence",
                "--append-system-prompt-file",
                str(PROMPT),
            ],
            "allowedToolsFlag": "--allowedTools",
            "toolPrefix": f"mcp__{MCP_NAME}__",
        }
    if opts["harness"] == "cursor":
        # Cursor reads .cursor/mcp.json and .cursor/cli.json in the workspace. No tool flag:
        # the MCP edge already serves only the role's tools.
        return {
            "harness": [
                "cursor-agent",
                "-p",
                "--output-format",
                "text",
                "--workspace",
                str(ws),
                "--trust",
                "--approve-mcps",
                harness_prompt(opts),
            ],
            "allowedToolsFlag": None,
        }
    if opts["harness"] == "antigravity":
        # Antigravity CLI reads AGENTS.md and .agents/mcp_config.json from the workspace.
        # -p <prompt> must be the final argument pair.
        return {
            "harness": [
                "agy",
                "--dangerously-skip-permissions",
                "--add-dir",
                str(ws),
                "--output-format",
                "text",
                "--print-timeout",
                "14m",
                "-p",
                harness_prompt(opts),
            ],
            "allowedToolsFlag": None,
            "budgetFlag": None,
        }
    # codex: the hub's MCP URL is a per-run override so a second hub never edits ~/.codex/config.toml.
    return {
        "harness": [
            "codex",
            "exec",
            "--skip-git-repo-check",
            "--ephemeral",
            "--cd",
            str(ws),
            "--sandbox",
            "read-only",
            "-c",
            f'mcp_servers.{MCP_NAME}.url="{opts["mcpUrl"]}"',
            harness_prompt(opts),
        ],
        "allowedToolsFlag": None,
    }


def token_command(opts: dict) -> list[str]:
    cmd = [
        opts["python"],
        str(TOKEN_HELPER),
        "--issuer",
        opts["issuer"],
        "--client-id",
        opts["clientId"],
        "--keychain-service",
        opts["keychainService"],
    ]
    if opts["tokenStore"] != "keychain":
        cmd += ["--store", opts["tokenStore"]]
    return cmd


def poller_config(opts: dict) -> dict:
    cfg = {
        "mcpBase": opts["hubMcp"],
        "responder": opts["responder"],
        "tokenCommand": token_command(opts),
        "timeoutSeconds": 25,
    }
    restricted = opts.get("restrictedSession", "off")
    if restricted != "off":
        cfg["restrictedSession"] = restricted
        cfg["cleanEnv"] = True
    harnesses_list = opts.get("harnesses")
    if harnesses_list:
        entries = []
        for h in harnesses_list:
            sub_opts = {**opts, "harness": h}
            entry = {"name": CANONICAL_HARNESS_NAMES[h], **harness_command(sub_opts)}
            entries.append(entry)
        cfg["cooldownSeconds"] = 2700
        cfg["harnesses"] = entries
        return cfg
    cfg.update(harness_command(opts))
    return cfg


def unit_label(opts: dict) -> str:
    return f"axle.assistant.{opts['hubSlug']}"


def unit_file(opts: dict) -> tuple[str, str] | None:
    ws = opts["dir"]
    values = {
        "AXLE_ASSISTANT_DIR": str(ws),
        "AXLE_PYTHON3": opts["python"],
        "AXLE_ASSISTANT_PY": str(POLLER),
        "AXLE_ASSISTANT_CONFIG": str(ws / "config.json"),
        "AXLE_ASSISTANT_LOG": str(ws / "jobs" / "axle-assistant.log"),
    }
    if opts["platform"] == "launchd":
        text = LAUNCHD_TEMPLATE.read_text()
        text = re.sub(
            r"(<key>Label</key>\s*<string>)[^<]*(</string>)",
            rf"\g<1>{unit_label(opts)}\g<2>",
            text,
            count=1,
        )
        for key in sorted(values, key=len, reverse=True):
            text = text.replace(key, _xml_escape(values[key]))
        return f"launchd/{unit_label(opts)}.plist", text
    if opts["platform"] == "systemd":
        text = SYSTEMD_TEMPLATE.read_text()
        text = text.replace(
            "Description=Axle mention responder poller",
            f"Description=Axle mention responder poller ({opts['hubSlug']} hub)",
        )
        for key in sorted(values, key=len, reverse=True):
            text = text.replace(
                key,
                _systemd_quote(values[key])
                if key != "AXLE_ASSISTANT_DIR"
                else values[key],
            )
        return f"systemd/axle-assistant-{opts['hubSlug']}.service", text
    return None


def _xml_escape(value: str) -> str:
    return value.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def _systemd_quote(value: str) -> str:
    return f'"{value}"' if any(ch.isspace() for ch in value) else value


def workspace_record(opts: dict) -> dict:
    rec = {
        "schema": "axle-assistant-workspace.v1",
        "hubSlug": opts["hubSlug"],
        "hubMcp": opts["hubMcp"],
        "mcpServer": MCP_NAME,
        "responder": opts["responder"],
        "harness": opts["harness"],
        "platform": opts["platform"],
        "assistantPrincipal": opts["assistantPrincipal"],
        "keychainService": opts["keychainService"],
        "tokenStore": opts["tokenStore"],
    }
    if opts.get("harnesses"):
        rec["harnesses"] = list(opts["harnesses"])
    return rec


def plan_files(opts: dict) -> dict[str, str]:
    values = template_values(opts)
    body = render((TEMPLATES / "ASSISTANT.md.tmpl").read_text(), values)
    files = {
        "CLAUDE.md": body,
        "AGENTS.md": body,
        ".cursor/rules/hub-admin.mdc": render(
            (TEMPLATES / "cursor-rules.mdc.tmpl").read_text(),
            {**values, "assistant_body": body.rstrip("\n")},
        ),
        ".mcp.json": render((TEMPLATES / "mcp.json.tmpl").read_text(), values),
        ".cursor/mcp.json": json.dumps(
            {"mcpServers": {MCP_NAME: {"url": opts["mcpUrl"]}}}, indent=2
        )
        + "\n",
        "config.json": json.dumps(poller_config(opts), indent=2) + "\n",
        "workspace.json": json.dumps(workspace_record(opts), indent=2) + "\n",
    }
    if opts["harness"] == "cursor" or "cursor" in (opts.get("harnesses") or ()):
        # The cursor prompt reads the work ids with printenv; nothing else is allowed by default.
        files[".cursor/cli.json"] = (
            json.dumps(
                {"permissions": {"allow": ["Shell(printenv)"], "deny": []}}, indent=2
            )
            + "\n"
        )
    if opts["harness"] == "antigravity" or "antigravity" in (
        opts.get("harnesses") or ()
    ):
        files[".agents/mcp_config.json"] = (
            json.dumps(
                {"mcpServers": {MCP_NAME: {"serverUrl": opts["mcpUrl"]}}}, indent=2
            )
            + "\n"
        )
    unit = unit_file(opts)
    if unit:
        files[unit[0]] = unit[1]
    json.loads(files[".mcp.json"])  # the template must stay valid JSON
    return files


def write_files(directory: Path, files: dict[str, str], force: bool) -> list[str]:
    existing = [rel for rel in files if (directory / rel).exists()]
    if existing and not force:
        raise BootstrapError(
            "refusing to overwrite " + ", ".join(sorted(existing)) + " (pass --force)"
        )
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "jobs").mkdir(exist_ok=True)
    for rel, text in files.items():
        path = directory / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
    return sorted(files)


# ---------------------------------------------------------------- first check

# The MCP URL is explicit. An ambient HTTP_PROXY must not see the bearer.
_OPENER = _http_safe.build_opener()


def http_get_json(url: str, token: str, timeout: int = 30):
    req = urllib.request.Request(
        url,
        method="GET",
        headers={"authorization": f"Bearer {token}", "accept": "application/json"},
    )
    try:
        with _OPENER.open(req, timeout=timeout) as res:
            raw = _http_safe.read_capped(res)
            return res.status, json.loads(raw.decode() or "null")
    except urllib.error.HTTPError as err:
        try:
            _http_safe.read_capped(err)
        except ValueError:
            # Error responses only need the status; a body over the cap is ignored.
            pass
        return err.code, None
    except (
        urllib.error.URLError,
        TimeoutError,
        json.JSONDecodeError,
        UnicodeDecodeError,
    ) as err:
        raise BootstrapError(f"GET {url} failed ({type(err).__name__})") from None


def get_token(cmd: list[str], run=subprocess.run) -> str:
    try:
        proc = run(cmd, capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.TimeoutExpired):
        raise BootstrapError("tokenCommand could not run") from None
    if proc.returncode != 0:
        raise BootstrapError(f"tokenCommand failed (exit {proc.returncode})")
    token = (proc.stdout or "").strip()
    if not token or any(ch.isspace() for ch in token):
        raise BootstrapError("tokenCommand must print one bearer token")
    return token


def check_me(status: int, body) -> list[str]:
    """Problems with GET /me. Empty means pass."""
    if status != 200 or not isinstance(body, dict):
        return [f"GET /me returned HTTP {status}"]
    problems = []
    if body.get("role") != HUB_ADMIN_ROLE:
        problems.append(
            f"GET /me role is {body.get('role')!r}, expected {HUB_ADMIN_ROLE!r} "
            "(the responder client's service account must be in the hub-admin group)"
        )
    tools = body.get("allowedTools")
    tools = tools if isinstance(tools, list) else []
    missing = [name for name in REQUIRED_ME_TOOLS if name not in tools]
    if missing:
        problems.append("GET /me allowedTools is missing " + ", ".join(missing))
    return problems


def identity_principal(body) -> str | None:
    if not isinstance(body, dict):
        return None
    for key in PRINCIPAL_KEYS:
        value = body.get(key)
        if isinstance(value, dict):
            nested = identity_principal(value)
            if nested:
                return nested
        elif isinstance(value, str) and value.strip():
            return value.strip()
    return None


def check_identity(body, expected: str | None) -> tuple[list[str], list[str]]:
    """(problems, notes) for saved operator_identity output."""
    problems, notes = [], []
    if not isinstance(body, dict):
        return ["operator_identity output is not a JSON object"], notes
    if body.get("role") != HUB_ADMIN_ROLE:
        problems.append(
            f"operator_identity role is {body.get('role')!r}, expected {HUB_ADMIN_ROLE!r}"
        )
    named = identity_principal(body)
    if named and expected and named.lower() != expected.lower():
        problems.append(
            f"operator_identity names {named}, but this hub's assistant principal is {expected} "
            "(identity.assistant_principal, HK-D7). Sign the harness in to the MCP server as "
            f"{expected}, not as a person's own account."
        )
    elif named and not expected:
        notes.append(
            f"operator_identity names {named}; no identity.assistant_principal configured "
            "(service-client mode; pass --assistant-principal for legacy dedicated-account hubs)"
        )
    elif not named:
        notes.append(
            "operator_identity does not name the principal on this edge; confirm the MCP "
            "session uses the responder service client (or the dedicated assistant account on "
            "legacy hubs), never a person's own account"
        )
    return problems, notes


def check_policy(
    body, slug: str, principal: str | None
) -> tuple[list[str], str | None]:
    """(problems, assistant principal from the policy) for saved operator_policy output."""
    if isinstance(body, dict) and isinstance(body.get("policy"), dict):
        body = body["policy"]
    if not isinstance(body, dict):
        return ["operator_policy output is not a JSON object"], None
    problems = []
    hub = body.get("hub") if isinstance(body.get("hub"), dict) else {}
    if hub.get("slug") != slug:
        problems.append(
            f"operator_policy hub.slug is {hub.get('slug')!r}, this workspace is {slug!r}"
        )
    ident = body.get("identity") if isinstance(body.get("identity"), dict) else {}
    raw_principal = ident.get("assistant_principal")
    from_policy = (
        raw_principal.strip() or None if isinstance(raw_principal, str) else None
    )
    if from_policy and principal and from_policy.lower() != principal.lower():
        problems.append(
            f"--assistant-principal {principal} differs from the policy's "
            f"identity.assistant_principal {from_policy}"
        )
    return problems, from_policy


def first_check(
    opts: dict, run=subprocess.run, fetch=http_get_json, identity=None, policy=None
) -> tuple[bool, list[str]]:
    lines, ok = [], True
    try:
        token = get_token(token_command(opts), run)
    except BootstrapError as err:
        return False, [
            f"FAIL token: {err}. Load the responder client secret into the "
            f"{opts['tokenStore']} item {opts['keychainService']} (account client-secret); "
            "see guides/claude-code.md, Token"
        ]
    try:
        status, body = fetch(opts["hubMcp"] + "/me", token)
    except BootstrapError as err:
        return False, [f"FAIL GET /me: {err}"]
    problems = check_me(status, body)
    if problems:
        ok = False
        lines += [f"FAIL {p}" for p in problems]
    else:
        lines.append(
            f"PASS GET /me: role {HUB_ADMIN_ROLE}, {len(body['allowedTools'])} tools including "
            + ", ".join(REQUIRED_ME_TOOLS)
        )
    principal = opts["assistantPrincipal"]
    if policy is not None:
        problems, from_policy = check_policy(policy, opts["hubSlug"], principal)
        principal = principal or from_policy
        if problems:
            ok = False
            lines += [f"FAIL {p}" for p in problems]
        elif from_policy:
            lines.append(
                f"PASS operator_policy: hub.slug {opts['hubSlug']}, assistant principal {from_policy}"
            )
        elif principal:
            lines.append(
                f"PASS operator_policy: hub.slug {opts['hubSlug']}, no identity.assistant_principal "
                f"(checking operator_identity against configured {principal})"
            )
        else:
            lines.append(
                f"PASS operator_policy: hub.slug {opts['hubSlug']}, service-client mode "
                "(no identity.assistant_principal)"
            )
    if identity is not None:
        problems, notes = check_identity(identity, principal)
        if problems:
            ok = False
            lines += [f"FAIL {p}" for p in problems]
        else:
            lines.append(f"PASS operator_identity: role {HUB_ADMIN_ROLE}")
        lines += [f"NOTE {n}" for n in notes]
    return ok, lines


def session_checks(opts: dict, identity_done: bool, policy_done: bool) -> list[str]:
    steps = []
    if not identity_done:
        if opts["assistantPrincipal"]:
            steps.append(
                f"operator_identity: role {HUB_ADMIN_ROLE}, principal {opts['assistantPrincipal']}"
            )
        else:
            steps.append(
                f"operator_identity: role {HUB_ADMIN_ROLE} (service client {opts['clientId']}; "
                "compare against identity.assistant_principal only if operator_policy sets it)"
            )
    steps.append("docs_list repo platform path docs/skills/hub-admin: lists README.md")
    if not policy_done:
        steps.append(f"operator_policy: hub.slug {opts['hubSlug']}")
    return steps


def enable_command(opts: dict) -> str | None:
    unit = unit_file(opts)
    if not unit:
        return None
    path = shlex.quote(str(opts["dir"] / unit[0]))
    if opts["platform"] == "launchd":
        dest = f"~/Library/LaunchAgents/{unit_label(opts)}.plist"
        return f"cp {path} {dest} && launchctl bootstrap gui/$(id -u) {dest}"
    name = Path(unit[0]).name
    return (
        f"mkdir -p ~/.config/systemd/user && cp {path} ~/.config/systemd/user/{name} && "
        f"systemctl --user daemon-reload && systemctl --user enable --now {name}"
    )


def next_steps(
    opts: dict, identity_done: bool = False, policy_done: bool = False
) -> list[str]:
    ws = shlex.quote(str(opts["dir"]))
    out = ["", "Next steps:"]
    if opts["assistantPrincipal"]:
        out.append(
            f"1. Sign in: open {opts['dir']} in the harness and log in to MCP server `{MCP_NAME}` "
            f"({opts['mcpUrl']}) as `{opts['assistantPrincipal']}` (legacy dedicated assistant account, "
            "never a person's own account)."
        )
    else:
        out.append(
            f"1. Sign in: authenticate MCP server `{MCP_NAME}` ({opts['mcpUrl']}) with the responder "
            f"service client `{opts['clientId']}` (or, on a legacy hub that sets "
            "`identity.assistant_principal`, its dedicated assistant account), never a person's own account."
        )
    out.append(
        "2. In that signed-in session, check (MCP tool calls need the interactive login):"
    )
    out += [f"   - {s}" for s in session_checks(opts, identity_done, policy_done)]
    out.append(
        "   Save operator_identity and operator_policy output as JSON and rerun:"
    )
    out.append(
        f"   python3 {shlex.quote(str(Path(__file__).resolve()))} --check-only --dir {ws} "
        "--identity-json <file> --policy-json <file>"
    )
    out.append(
        "3. First read in every session: docs_read repo platform path docs/skills/hub-admin/README.md, then operator_policy."
    )
    out.append(
        f"4. Test the poller once (the log says idle and no harness starts): "
        f"{shlex.quote(opts['python'])} {shlex.quote(str(POLLER))} --config {shlex.quote(str(opts['dir'] / 'config.json'))} once"
    )
    cmd = enable_command(opts)
    if cmd:
        out.append(f"5. Enable the poller: {cmd}")
    else:
        out.append(
            f"5. Enable the poller: run `{POLLER} --config {opts['dir'] / 'config.json'} run` under your service manager."
        )
    return out


# ---------------------------------------------------------------- main


def parse_args(argv):
    p = argparse.ArgumentParser(
        description="Write a hub admin assistant workspace and run the first check."
    )
    p.add_argument("--hub-mcp", help="hub MCP edge origin, https://mcp.<zone>")
    p.add_argument(
        "--responder",
        default="claude-code",
        help="fleet responder name (default claude-code)",
    )
    p.add_argument("--harness", default="claude-code", choices=HARNESSES)
    p.add_argument(
        "--harnesses",
        help="comma-separated failover order, e.g. cursor-agent,codex,claude-code (overrides --harness)",
    )
    p.add_argument(
        "--dir", required=True, help="workspace folder, for example ~/hub-admin-<slug>"
    )
    p.add_argument(
        "--hub-slug", help="hub slug (default: --dir name without hub-admin-)"
    )
    p.add_argument(
        "--assistant-principal",
        help="legacy dedicated assistant account email (optional; deprecated for service-client hubs, HK-D7)",
    )
    p.add_argument(
        "--platform",
        choices=PLATFORMS,
        help="poller unit (default: launchd on macOS, systemd on Linux)",
    )
    p.add_argument(
        "--issuer", help="hub realm issuer (default https://auth.<zone>/realms/hub)"
    )
    p.add_argument(
        "--client-id", help="responder client id (default axle-responder-<harness>)"
    )
    p.add_argument(
        "--python",
        help="absolute python3 for the unit and tokenCommand (default: this one)",
    )
    p.add_argument("--skip-check", action="store_true", help="write files only")
    p.add_argument("--force", action="store_true", help="overwrite existing files")
    p.add_argument(
        "--check-only",
        action="store_true",
        help="run the first check on an existing workspace",
    )
    p.add_argument(
        "--restricted-session",
        default="off",
        choices=("off", "auto", "required"),
        help="mint AX2 row-scoped restricted session JWTs and isolate per-run MCP config/env (default: off)",
    )
    p.add_argument("--identity-json", help="saved operator_identity output to check")
    p.add_argument("--policy-json", help="saved operator_policy output to check")
    return p.parse_args(argv)


def _load_json(path: str | None):
    if not path:
        return None
    try:
        return json.loads(Path(os.path.expanduser(path)).read_text())
    except (OSError, json.JSONDecodeError) as err:
        raise BootstrapError(f"cannot read {path}: {type(err).__name__}") from None


def _options_from_workspace(args) -> dict:
    directory = Path(os.path.abspath(os.path.expanduser(args.dir)))
    try:
        rec = json.loads((directory / "workspace.json").read_text())
        cfg = json.loads((directory / "config.json").read_text())
    except (OSError, json.JSONDecodeError):
        raise BootstrapError(
            f"{directory} has no readable workspace.json and config.json; run the bootstrap first"
        ) from None
    ns = argparse.Namespace(
        dir=str(directory),
        hub_mcp=rec["hubMcp"],
        responder=rec["responder"],
        harness=rec["harness"],
        harnesses=",".join(rec["harnesses"]) if rec.get("harnesses") else None,
        hub_slug=rec["hubSlug"],
        assistant_principal=args.assistant_principal or rec.get("assistantPrincipal"),
        platform=rec["platform"],
        issuer=None,
        client_id=None,
        python=None,
        restricted_session=cfg.get("restrictedSession", "off"),
    )
    opts = build_options(ns)
    # The written tokenCommand is the source of truth for the check.
    tc = cfg.get("tokenCommand")
    if isinstance(tc, list) and tc and all(isinstance(x, str) for x in tc):
        opts["_tokenCommand"] = tc
    return opts


def main(
    argv=None,
    run=subprocess.run,
    fetch=http_get_json,
    out=None,
    system: str = sys.platform,
) -> int:
    out = out or sys.stdout
    args = parse_args(sys.argv[1:] if argv is None else argv)

    def say(line=""):
        print(line, file=out)

    try:
        identity = _load_json(args.identity_json)
        policy = _load_json(args.policy_json)
        if args.check_only:
            opts = _options_from_workspace(args)
        else:
            if not args.hub_mcp:
                raise BootstrapError("--hub-mcp is required")
            opts = build_options(args, system)
            written = write_files(opts["dir"], plan_files(opts), args.force)
            say(
                f"Wrote {len(written)} files in {opts['dir']} for hub {opts['hubSlug']} "
                f"(harness {opts['harness']}, responder {opts['responder']}, poller {opts['platform']}):"
            )
            for rel in written + ["jobs/"]:
                say(f"  {rel}")
            if opts["platform"] == "launchd" and opts["python"] == "/usr/bin/python3":
                say(
                    "WARN /usr/bin/python3 may be the Command Line Tools stub under launchd; pass --python"
                )
    except BootstrapError as err:
        print(f"bootstrap: {err}", file=sys.stderr)
        return 2

    if args.skip_check and not args.check_only:
        say("First check skipped (--skip-check).")
        for line in next_steps(opts):
            say(line)
        return 0

    tc = opts.pop("_tokenCommand", None)
    check_run = run
    if tc:

        def check_run(_cmd, **kw):
            return run(tc, **kw)

    say("")
    say("First check:")
    ok, lines = first_check(opts, check_run, fetch, identity=identity, policy=policy)
    for line in lines:
        say(f"  {line}")
    for line in next_steps(opts, identity is not None, policy is not None):
        say(line)
    say("")
    if not ok:
        say("First check FAILED.")
    elif identity is not None and policy is not None:
        say("First check passed.")
    else:
        say("First check passed for GET /me. Finish step 2 in a signed-in session.")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
