#!/usr/bin/env python3
"""Register or drift-check the Hub Admin Assistant Pipe in Hub Chat (Open WebUI).

Modeled on tools/rag/register-chat.py. Uses the operator's existing kubectl
identity to mint a short-lived admin session inside the Hub Chat pod, never
writes credential files, and never prints tokens.

Defaults to read-only --check mode (makes zero mutations and exits non-zero if
the live function, valves, model access grants, or file-context setting differ
from the repository file). Pass --apply to install/update the function, enable
it, configure valves, restrict model access to hub-admins, and disable file
text injection.
"""

from __future__ import annotations

import argparse
import importlib.util
import inspect
import json
import pathlib
import re
import subprocess
import sys
from typing import Any

_RECONCILE_MODULE_PATH = (
    pathlib.Path(__file__).resolve().parents[2]
    / "modules"
    / "open-webui"
    / "functions"
    / "reconcile_pipes.py"
)


def _load_reconcile_module() -> Any:
    spec = importlib.util.spec_from_file_location(
        "_axle_reconcile_pipes", _RECONCILE_MODULE_PATH
    )
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load {_RECONCILE_MODULE_PATH}")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


_reconcile_mod = _load_reconcile_module()

FUNCTION_ID = _reconcile_mod.FUNCTION_ID
FUNCTION_NAME = _reconcile_mod.FUNCTION_NAME
FUNCTION_DESCRIPTION = _reconcile_mod.FUNCTION_DESCRIPTION
HUB_AGENTS_FUNCTION_ID = _reconcile_mod.HUB_AGENTS_FUNCTION_ID
HUB_AGENTS_FUNCTION_NAME = _reconcile_mod.HUB_AGENTS_FUNCTION_NAME
HUB_AGENTS_FUNCTION_DESCRIPTION = _reconcile_mod.HUB_AGENTS_FUNCTION_DESCRIPTION
HUB_AGENTS_MODEL_TAG = _reconcile_mod.HUB_AGENTS_MODEL_TAG
DEFAULT_NAMESPACE = "hub"
DEFAULT_DEPLOYMENT = "open-webui"
DEFAULT_ADMIN_GROUP = _reconcile_mod.DEFAULT_ADMIN_GROUP
DEFAULT_CONTROL_API_URL = _reconcile_mod.DEFAULT_CONTROL_API_URL
DEFAULT_DOOR = _reconcile_mod.DEFAULT_DOOR
DEFAULT_SIGN_IN_URL = _reconcile_mod.DEFAULT_SIGN_IN_URL
DEFAULT_PIPE_RELPATH = pathlib.Path(
    "modules/open-webui/functions/hub_admin_assistant.py"
)
DEFAULT_HUB_AGENTS_PIPE_RELPATH = pathlib.Path(
    "modules/open-webui/functions/hub_agents.py"
)

RESULT_PREFIX = _reconcile_mod.RESULT_PREFIX
_K8S_NAME_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")

normalize_hub_agent_personas = _reconcile_mod.normalize_hub_agent_personas
desired_valves = _reconcile_mod.desired_valves
desired_hub_agents_valves = _reconcile_mod.desired_hub_agents_valves
reconcile_openwebui = _reconcile_mod.reconcile_openwebui


def default_pipe_path() -> pathlib.Path:
    repo_root = pathlib.Path(__file__).resolve().parents[2]
    return repo_root / DEFAULT_PIPE_RELPATH


def default_hub_agents_pipe_path() -> pathlib.Path:
    repo_root = pathlib.Path(__file__).resolve().parents[2]
    return repo_root / DEFAULT_HUB_AGENTS_PIPE_RELPATH


def load_hub_agents_from_values(
    values_path: pathlib.Path, *, door: str = DEFAULT_DOOR
) -> tuple[bool, list[dict[str, str]], int]:
    """Read assistantQueue.doors.<door>.hubAgents from a fleet hub/values.yaml (or JSON) file."""
    if not values_path.is_file():
        raise ValueError(f"Hub values file not found: {values_path}")
    text = values_path.read_text(encoding="utf-8")
    try:
        import yaml  # type: ignore[import-untyped]

        doc = yaml.safe_load(text)
    except ImportError:
        doc = json.loads(text)
    if not isinstance(doc, dict):
        raise ValueError(f"Hub values file must parse to a mapping: {values_path}")
    aq = (
        doc.get("assistantQueue") if isinstance(doc.get("assistantQueue"), dict) else {}
    )
    doors = aq.get("doors") if isinstance(aq.get("doors"), dict) else {}
    door_cfg = doors.get(door) if isinstance(doors.get(door), dict) else {}
    ha = (
        door_cfg.get("hubAgents") if isinstance(door_cfg.get("hubAgents"), dict) else {}
    )
    enabled = ha.get("enabled") is True
    personas = normalize_hub_agent_personas(ha.get("personas") or [])
    limits = ha.get("limits") if isinstance(ha.get("limits"), dict) else {}
    max_turn = int(limits.get("maxTurnSeconds", 600))
    return enabled, personas, max_turn


_REMOTE_BOOTSTRAP = r"""
from __future__ import annotations

import asyncio
import json
import sys
import urllib.error
import urllib.request
from datetime import timedelta
from typing import Any

from open_webui.internal.db import get_async_db_context
from open_webui.models.users import User
from open_webui.utils.auth import create_token
from sqlalchemy import select

{reconcile_src}

async def _run():
    payload = json.load(sys.stdin)
    async with get_async_db_context() as session:
        admin = (
            await session.execute(
                select(User).where(User.role == "admin").order_by(User.created_at).limit(1)
            )
        ).scalars().first()
    if not admin:
        print(
            "{result_prefix}"
            + json.dumps(
                {{
                    "mode": "apply" if payload.get("apply") else "check",
                    "ok": False,
                    "admin_ready": False,
                    "function_id": payload["function_id"],
                    "drift": ["admin_missing"],
                }}
            )
        )
        return
    token_data = {{"id": admin.id, "typ": "automation"}}
    try:
        from open_webui.utils.mfa import get_auth

        auth_row = await get_auth(admin.id)
        if auth_row is not None and hasattr(auth_row, "session_stamp"):
            token_data["session_stamp"] = auth_row.session_stamp
    except ImportError:
        pass
    token = create_token(token_data, timedelta(minutes=5))
    base = "http://127.0.0.1:8080"

    def api(method, path, body=None):
        data = json.dumps(body).encode("utf-8") if body is not None else None
        headers = {{"Authorization": "Bearer " + token, "Accept": "application/json"}}
        if data is not None:
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(base + path, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=60) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
                return resp.status, (json.loads(raw) if raw.strip() else None)
        except urllib.error.HTTPError as err:
            try:
                raw = err.read().decode("utf-8", errors="replace") if err.fp else ""
            finally:
                err.close()
            try:
                parsed = json.loads(raw) if raw.strip() else None
            except ValueError:
                parsed = {{"detail": raw}}
            return err.code, parsed

    summary = reconcile_openwebui(api, payload)
    print("{result_prefix}" + json.dumps(summary))

asyncio.run(_run())
"""


def build_remote_script() -> str:
    return _REMOTE_BOOTSTRAP.format(
        reconcile_src=inspect.getsource(reconcile_openwebui),
        result_prefix=RESULT_PREFIX,
    )


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--kubeconfig", required=True, help="Path to kubeconfig for the hub cluster"
    )
    parser.add_argument("--context", help="Optional kubeconfig context name")
    parser.add_argument(
        "--namespace",
        default=DEFAULT_NAMESPACE,
        help=f"Hub Chat Kubernetes namespace (default: {DEFAULT_NAMESPACE})",
    )
    parser.add_argument(
        "--deployment",
        default=DEFAULT_DEPLOYMENT,
        help=f"Hub Chat Deployment name (default: {DEFAULT_DEPLOYMENT})",
    )
    parser.add_argument(
        "--pipe-file",
        type=pathlib.Path,
        default=default_pipe_path(),
        help="Path to the repository Pipe Python file",
    )
    parser.add_argument(
        "--control-api-url",
        default=DEFAULT_CONTROL_API_URL,
        help=f"Control API URL Valve value (default: {DEFAULT_CONTROL_API_URL})",
    )
    parser.add_argument(
        "--door",
        default=DEFAULT_DOOR,
        help=f"Assistant door name Valve value (default: {DEFAULT_DOOR})",
    )
    parser.add_argument(
        "--sign-in-url",
        default=DEFAULT_SIGN_IN_URL,
        help=f"Sign-in URL Valve value (default: {DEFAULT_SIGN_IN_URL})",
    )
    parser.add_argument(
        "--admin-group",
        default=DEFAULT_ADMIN_GROUP,
        help=f"Open WebUI group allowed to access the model (default: {DEFAULT_ADMIN_GROUP})",
    )
    parser.add_argument(
        "--max-queue-seconds",
        type=int,
        default=900,
        help="Pending queue wait budget in seconds (1..1800, default: 900)",
    )
    parser.add_argument(
        "--max-turn-seconds",
        type=int,
        default=900,
        help="Active claimed turn budget in seconds (1..3600, default: 900)",
    )
    parser.add_argument(
        "--wait-buffer-seconds",
        type=int,
        default=60,
        help="Extra Pipe polling buffer in seconds (0..600, default: 60)",
    )
    parser.add_argument("--poll-interval-seconds", type=float, default=2.0)
    parser.add_argument(
        "--hub-agents-pipe-file",
        type=pathlib.Path,
        default=default_hub_agents_pipe_path(),
        help="Path to the repository Hub Agents Pipe Python file",
    )
    ha_src = parser.add_mutually_exclusive_group()
    ha_src.add_argument(
        "--hub-agents-personas",
        default="",
        help='JSON array of allowlisted Hub Agents, e.g. \'[{"id":"main","name":"Hub Main"}]\'',
    )
    ha_src.add_argument(
        "--hub-agents-values",
        type=pathlib.Path,
        default=None,
        help="Path to fleet hub/values.yaml to read assistantQueue.doors.<door>.hubAgents",
    )
    parser.add_argument("--hub-agents-max-turn-seconds", type=int, default=600)
    parser.add_argument(
        "--hub-agents-request-timeout-seconds", type=float, default=660.0
    )
    parser.add_argument(
        "--prune-hub-agents",
        action="store_true",
        help="When Hub Agents is disabled, deactivate any existing hub_agents function and models during --apply.",
    )

    mode = parser.add_mutually_exclusive_group()
    mode.add_argument(
        "--apply",
        action="store_true",
        help="Install/update the Pipe function, enable it, set valves, restrict access, and disable file text injection.",
    )
    mode.add_argument(
        "--check",
        action="store_true",
        help="Read-only drift check (default): makes zero mutations and exits non-zero on any drift.",
    )
    return parser.parse_args(argv)


def build_payload(args: argparse.Namespace) -> dict[str, Any]:
    if not _K8S_NAME_RE.fullmatch(args.namespace):
        raise ValueError("invalid Kubernetes namespace name")
    if not _K8S_NAME_RE.fullmatch(args.deployment):
        raise ValueError("invalid Kubernetes deployment name")
    pipe_path = pathlib.Path(args.pipe_file)
    if not pipe_path.is_file():
        raise ValueError(f"Pipe file not found: {pipe_path}")
    content = pipe_path.read_text(encoding="utf-8")
    if not content.strip():
        raise ValueError(f"Pipe file is empty: {pipe_path}")

    ha_enabled = False
    ha_personas: list[dict[str, str]] = []
    ha_max_turn = int(getattr(args, "hub_agents_max_turn_seconds", 600))
    ha_req_timeout = float(getattr(args, "hub_agents_request_timeout_seconds", 660.0))
    ha_values_path = getattr(args, "hub_agents_values", None)
    ha_personas_raw = str(getattr(args, "hub_agents_personas", "") or "").strip()

    if ha_values_path is not None:
        ha_enabled, ha_personas, loaded_max = load_hub_agents_from_values(
            pathlib.Path(ha_values_path), door=args.door
        )
        ha_max_turn = loaded_max
        ha_req_timeout = max(ha_req_timeout, float(ha_max_turn + 60))
    elif ha_personas_raw:
        ha_personas = normalize_hub_agent_personas(ha_personas_raw)
        ha_enabled = len(ha_personas) > 0

    payload: dict[str, Any] = {
        "function_id": FUNCTION_ID,
        "function_name": FUNCTION_NAME,
        "function_description": FUNCTION_DESCRIPTION,
        "content": content,
        "valves": desired_valves(
            control_api_url=args.control_api_url,
            door=args.door,
            sign_in_url=args.sign_in_url,
            max_queue_seconds=args.max_queue_seconds,
            max_turn_seconds=args.max_turn_seconds,
            wait_buffer_seconds=args.wait_buffer_seconds,
            poll_interval_seconds=args.poll_interval_seconds,
        ),
        "admin_group": args.admin_group,
        "apply": bool(args.apply),
    }

    if ha_enabled:
        if not ha_personas:
            raise ValueError(
                "Hub Agents is enabled but no personas are listed in the allowlist"
            )
        ha_pipe_path = pathlib.Path(
            getattr(args, "hub_agents_pipe_file", default_hub_agents_pipe_path())
        )
        if not ha_pipe_path.is_file():
            raise ValueError(f"Hub Agents Pipe file not found: {ha_pipe_path}")
        ha_content = ha_pipe_path.read_text(encoding="utf-8")
        if not ha_content.strip():
            raise ValueError(f"Hub Agents Pipe file is empty: {ha_pipe_path}")
        payload["hub_agents"] = {
            "enabled": True,
            "function_id": HUB_AGENTS_FUNCTION_ID,
            "function_name": HUB_AGENTS_FUNCTION_NAME,
            "function_description": HUB_AGENTS_FUNCTION_DESCRIPTION,
            "model_tag": HUB_AGENTS_MODEL_TAG,
            "content": ha_content,
            "personas": ha_personas,
            "valves": desired_hub_agents_valves(
                personas=ha_personas,
                control_api_url=args.control_api_url,
                door=args.door,
                sign_in_url=args.sign_in_url,
                max_turn_seconds=ha_max_turn,
                request_timeout_seconds=ha_req_timeout,
            ),
        }
    elif bool(getattr(args, "prune_hub_agents", False)):
        payload["hub_agents"] = {
            "enabled": False,
            "prune": True,
            "function_id": HUB_AGENTS_FUNCTION_ID,
        }

    return payload


def run_registration(
    args: argparse.Namespace,
    *,
    runner: Any = subprocess.run,
) -> tuple[int, dict[str, Any]]:
    payload = build_payload(args)
    cmd = ["kubectl", "--kubeconfig", args.kubeconfig]
    if args.context:
        cmd.extend(["--context", args.context])
    cmd.extend(
        [
            "-n",
            args.namespace,
            "exec",
            "-i",
            f"deploy/{args.deployment}",
            "--",
            "python",
            "-c",
            build_remote_script(),
        ]
    )
    result = runner(
        cmd,
        input=json.dumps(payload),
        capture_output=True,
        text=True,
        timeout=180,
    )
    lines = [
        line.removeprefix(RESULT_PREFIX)
        for line in (result.stdout or "").splitlines()
        if line.startswith(RESULT_PREFIX)
    ]
    if result.returncode != 0 or len(lines) != 1:
        raise RuntimeError(
            "Hub Chat Pipe registration/check failed; verify kubectl access, "
            "Hub Chat deployment readiness, and hub-chat-admins first sign-in."
        )
    summary = json.loads(lines[0])
    if not isinstance(summary, dict):
        raise RuntimeError("Hub Chat Pipe check returned an invalid summary")
    exit_code = 0 if summary.get("ok") is True else 1
    return exit_code, summary


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    exit_code, summary = run_registration(args)
    print(json.dumps({"namespace": args.namespace, **summary}))
    return exit_code


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (
        subprocess.SubprocessError,
        OSError,
        ValueError,
        RuntimeError,
        json.JSONDecodeError,
    ) as exc:
        sys.exit(f"Error: {exc}")
