#!/usr/bin/env python3
"""In-cluster and CLI reconciler for Hub Chat Open WebUI Pipes.

Single source of truth for reconciling `hub_admin_assistant` and optional
`hub_agents` Open WebUI Functions, valves, `hub-admins`-only model access
grants, and `file_context: false`.

Used in two places:
  1. In-cluster Argo CD PostSync Job (`module-open-webui-hub-pipes`) running
     inside the digest-pinned Open WebUI image with `automountServiceAccountToken:
     false`, read-only root, and zero `kubectl`/VM access.
     With `hub.pipes.enabled: false` the same Job runs in report-only mode
     (`reportOnly` in pipes-config.json): it reads the installed
     `hub_admin_assistant` Function, compares it with the bundled source, prints
     one `PIPE_DRIFT=` line, and writes nothing to Open WebUI.
  2. Imported by `tools/assistant/register-chat-pipe.py` for manual `--check`
     / `--apply` runs.

Stdlib only at import time; `open_webui.*` and `sqlalchemy` are imported lazily
only when minting an admin JWT inside the Open WebUI container.
"""

from __future__ import annotations

import asyncio
import json
import math
import os
import pathlib
import re
import sys
import threading
import time
import urllib.error
import urllib.request
from datetime import timedelta
from typing import Any

FUNCTION_ID = "hub_admin_assistant"
FUNCTION_NAME = "Hub Admin Assistant"
FUNCTION_DESCRIPTION = "Hub Admin Assistant front-door Pipe backed by the Axle Control API assistant queue."
HUB_AGENTS_FUNCTION_ID = "hub_agents"
HUB_AGENTS_FUNCTION_NAME = "Hub Agents"
HUB_AGENTS_FUNCTION_DESCRIPTION = (
    "In-cluster Hub Agent chat Pipe brokered by the Axle Control API."
)
HUB_AGENTS_MODEL_TAG = "hub-agent"
DEFAULT_ADMIN_GROUP = "hub-admins"
DEFAULT_CONTROL_API_URL = "http://control-api.platform.svc.cluster.local:8080"
DEFAULT_DOOR = "openwebui"
DEFAULT_SIGN_IN_URL = "/oauth/oidc/login"
DEFAULT_MAX_QUEUE_SECONDS = 900
MAX_QUEUE_SECONDS_CEILING = 1800
DEFAULT_MAX_TURN_SECONDS = 900
MAX_TURN_SECONDS_CEILING = 3600
DEFAULT_WAIT_BUFFER_SECONDS = 60
MAX_WAIT_BUFFER_SECONDS = 600
DEFAULT_POLL_INTERVAL_SECONDS = 2.0
MAX_POLL_INTERVAL_SECONDS = 60.0
RESULT_PREFIX = "PIPE_RESULT="
DRIFT_PREFIX = "PIPE_DRIFT="
# Report-only statuses. `unknown` means the check could not run; it is never
# reported as `current`.
DRIFT_CURRENT = "current"
DRIFT_STALE = "stale"
DRIFT_NOT_INSTALLED = "not_installed"
DRIFT_UNKNOWN = "unknown"
_SHORT_HASH_CHARS = 12

_PERSONA_RE = re.compile(r"^[a-z][a-z0-9-]{0,40}$")
_DOOR_RE = re.compile(r"^[a-z][a-z0-9-]{0,40}$")


def _validate_int_range(name: str, value: Any, lo: int, hi: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValueError(f"{name} must be an integer from {lo} to {hi}")
    if value < lo or value > hi:
        raise ValueError(f"{name} must be an integer from {lo} to {hi} (got {value})")
    return value


def _validate_float_range(
    name: str, value: Any, lo_exclusive: float, hi: float
) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{name} must be a number > {lo_exclusive} and <= {hi}")
    num = float(value)
    if not math.isfinite(num) or num <= lo_exclusive or num > hi:
        raise ValueError(
            f"{name} must be a number > {lo_exclusive} and <= {hi} (got {num})"
        )
    return num


def normalize_hub_agent_personas(raw: Any) -> list[dict[str, str]]:
    """Validate and canonicalize Hub Agents persona entries [{id, name, description?}]."""
    if isinstance(raw, str):
        text = raw.strip()
        if not text:
            return []
        raw = json.loads(text)
    if not isinstance(raw, list):
        raise ValueError("hub agents personas must be a JSON array")
    if len(raw) > 32:
        raise ValueError("hub agents personas may list at most 32 entries")
    seen: set[str] = set()
    out: list[dict[str, str]] = []
    for idx, item in enumerate(raw):
        if not isinstance(item, dict):
            raise ValueError(f"hub agents personas[{idx}] must be an object")
        pid = str(item.get("id") or "").strip()
        if not _PERSONA_RE.fullmatch(pid):
            raise ValueError(f"hub agents personas[{idx}].id is invalid: {pid!r}")
        if pid in seen:
            raise ValueError(f"hub agents personas duplicates persona {pid!r}")
        seen.add(pid)
        name = str(item.get("name") or pid).strip()
        if not name or len(name) > 80:
            raise ValueError(f"hub agents personas[{idx}].name is invalid")
        desc = str(item.get("description") or "").strip()
        if len(desc) > 240:
            raise ValueError(f"hub agents personas[{idx}].description is too long")
        entry: dict[str, str] = {"id": pid, "name": name}
        if desc:
            entry["description"] = desc
        out.append(entry)
    return out


def desired_valves(
    *,
    control_api_url: str = DEFAULT_CONTROL_API_URL,
    door: str = DEFAULT_DOOR,
    sign_in_url: str = DEFAULT_SIGN_IN_URL,
    max_queue_seconds: int = DEFAULT_MAX_QUEUE_SECONDS,
    max_turn_seconds: int = DEFAULT_MAX_TURN_SECONDS,
    wait_buffer_seconds: int = DEFAULT_WAIT_BUFFER_SECONDS,
    poll_interval_seconds: float = DEFAULT_POLL_INTERVAL_SECONDS,
    request_timeout_seconds: float = 30.0,
    max_text_chars: int = 8000,
    max_conversation_messages: int = 20,
    max_conversation_chars: int = 32000,
) -> dict[str, Any]:
    validated_queue = _validate_int_range(
        "max_queue_seconds", max_queue_seconds, 1, MAX_QUEUE_SECONDS_CEILING
    )
    validated_turn = _validate_int_range(
        "max_turn_seconds", max_turn_seconds, 1, MAX_TURN_SECONDS_CEILING
    )
    validated_buffer = _validate_int_range(
        "wait_buffer_seconds", wait_buffer_seconds, 0, MAX_WAIT_BUFFER_SECONDS
    )
    validated_poll = _validate_float_range(
        "poll_interval_seconds", poll_interval_seconds, 0.0, MAX_POLL_INTERVAL_SECONDS
    )
    return {
        "control_api_url": control_api_url.strip().rstrip("/"),
        "door": door.strip(),
        "sign_in_url": sign_in_url.strip(),
        "max_queue_seconds": validated_queue,
        "max_turn_seconds": validated_turn,
        "wait_buffer_seconds": validated_buffer,
        "poll_interval_seconds": validated_poll,
        "request_timeout_seconds": float(request_timeout_seconds),
        "max_text_chars": int(max_text_chars),
        "max_conversation_messages": int(max_conversation_messages),
        "max_conversation_chars": int(max_conversation_chars),
    }


def desired_hub_agents_valves(
    *,
    personas: list[dict[str, str]],
    control_api_url: str = DEFAULT_CONTROL_API_URL,
    door: str = DEFAULT_DOOR,
    sign_in_url: str = DEFAULT_SIGN_IN_URL,
    max_turn_seconds: int = 600,
    request_timeout_seconds: float = 660.0,
    max_text_chars: int = 8000,
) -> dict[str, Any]:
    pipe_entries = [{"id": p["id"], "name": p["name"]} for p in personas]
    return {
        "control_api_url": control_api_url.strip().rstrip("/"),
        "door": door.strip(),
        "sign_in_url": sign_in_url.strip(),
        "personas_json": json.dumps(pipe_entries, separators=(",", ":")),
        "max_turn_seconds": int(max_turn_seconds),
        "request_timeout_seconds": float(request_timeout_seconds),
        "max_text_chars": int(max_text_chars),
    }


def reconcile_openwebui(api: Any, payload: dict[str, Any]) -> dict[str, Any]:
    """Read-only drift check or idempotent registration against Open WebUI's admin API.

    Must stay self-contained (stdlib only) because its source is shipped into
    the Hub Chat pod by register-chat-pipe.py's build_remote_script() and also
    executed directly by the in-cluster PostSync Job.
    """
    import hashlib
    import urllib.parse

    function_id = str(payload["function_id"])
    function_name = str(payload["function_name"])
    function_description = str(payload["function_description"])
    repo_content = str(payload["content"])
    expected_valves = dict(payload["valves"])
    admin_group_name = str(payload["admin_group"])
    apply_changes = bool(payload.get("apply", False))
    defer_if_admin_missing = bool(payload.get("defer_if_admin_missing", False))
    hub_agents_cfg = (
        dict(payload["hub_agents"])
        if isinstance(payload.get("hub_agents"), dict)
        else None
    )

    repo_sha256 = hashlib.sha256(repo_content.encode("utf-8")).hexdigest()

    def is_not_found(status: int, data: Any) -> bool:
        if status == 404 or data is None:
            return True
        if status == 401 and isinstance(data, dict):
            detail = str(data.get("detail") or "").lower()
            if "not found" in detail or "could not find" in detail:
                return True
        return False

    def find_admin_group() -> tuple[str | None, list[dict[str, Any]]]:
        status, groups = api("GET", "/api/v1/groups/")
        if status != 200 or not isinstance(groups, list):
            raise RuntimeError(f"failed to list groups (HTTP {status})")
        for grp in groups:
            if isinstance(grp, dict) and grp.get("name") == admin_group_name:
                gid = grp.get("id")
                if isinstance(gid, str) and gid:
                    return gid, groups
        return None, groups

    def list_functions() -> list[dict[str, Any]]:
        status, funcs = api("GET", "/api/v1/functions/")
        if status != 200 or not isinstance(funcs, list):
            raise RuntimeError(f"failed to list functions (HTTP {status})")
        return [f for f in funcs if isinstance(f, dict)]

    def get_function(target_id: str) -> dict[str, Any] | None:
        funcs = list_functions()
        exists = any(f.get("id") == target_id for f in funcs)
        if not exists:
            return None
        q_id = urllib.parse.quote(target_id, safe="")
        f_status, func = api("GET", f"/api/v1/functions/id/{q_id}")
        if is_not_found(f_status, func):
            return None
        if f_status != 200 or not isinstance(func, dict):
            raise RuntimeError(f"failed to read function {target_id} (HTTP {f_status})")
        return func

    def get_valves(target_id: str) -> dict[str, Any] | None:
        q_id = urllib.parse.quote(target_id, safe="")
        status, valves = api("GET", f"/api/v1/functions/id/{q_id}/valves")
        if is_not_found(status, valves):
            return None
        if status != 200:
            raise RuntimeError(f"failed to read valves for {target_id} (HTTP {status})")
        return valves if isinstance(valves, dict) else {}

    def get_model(model_id: str) -> dict[str, Any] | None:
        query = urllib.parse.urlencode({"id": model_id})
        status, model = api("GET", f"/api/v1/models/model?{query}")
        if is_not_found(status, model):
            return None
        if status != 200 or not isinstance(model, dict):
            raise RuntimeError(f"failed to read model {model_id} (HTTP {status})")
        return model

    def list_models_best_effort() -> list[dict[str, Any]]:
        for path in ("/api/v1/models/base", "/api/v1/models/list"):
            status, items = api("GET", path)
            if status == 200 and isinstance(items, list):
                return [m for m in items if isinstance(m, dict)]
            if (
                status == 200
                and isinstance(items, dict)
                and isinstance(items.get("items"), list)
            ):
                return [m for m in items["items"] if isinstance(m, dict)]
        return []

    def normalize_grants(grants: Any) -> set[tuple[str, str, str]]:
        if not isinstance(grants, list):
            return set()
        out: set[tuple[str, str, str]] = set()
        for grant in grants:
            if not isinstance(grant, dict):
                continue
            out.add(
                (
                    str(grant.get("principal_type") or ""),
                    str(grant.get("principal_id") or ""),
                    str(grant.get("permission") or ""),
                )
            )
        return out

    def valves_equal(live: Any, expected: dict[str, Any]) -> tuple[bool, list[str]]:
        if not isinstance(live, dict):
            return False, sorted(expected.keys())
        drifted: list[str] = []
        for key, want in expected.items():
            if key not in live:
                drifted.append(key)
                continue
            got = live[key]
            if isinstance(want, bool):
                ok = got is want
            elif isinstance(want, (int, float)):
                ok = (
                    isinstance(got, (int, float))
                    and not isinstance(got, bool)
                    and float(got) == float(want)
                )
            else:
                ok = (
                    str(got).rstrip("/") == str(want).rstrip("/")
                    if key == "control_api_url"
                    else got == want
                )
            if not ok:
                drifted.append(key)
        return len(drifted) == 0, sorted(drifted)

    def upsert_function(
        target_id: str,
        target_name: str,
        target_description: str,
        content: str,
        valves: dict[str, Any],
    ) -> None:
        existing_func = get_function(target_id)
        func_form = {
            "id": target_id,
            "name": target_name,
            "content": content,
            "meta": {"description": target_description},
        }
        q_id = urllib.parse.quote(target_id, safe="")
        if existing_func is None:
            status, saved_func = api("POST", "/api/v1/functions/create", func_form)
        else:
            status, saved_func = api(
                "POST", f"/api/v1/functions/id/{q_id}/update", func_form
            )
        if status != 200 or not isinstance(saved_func, dict):
            raise RuntimeError(f"failed to upsert function {target_id} (HTTP {status})")

        if saved_func.get("is_active") is not True:
            t_status, toggled = api("POST", f"/api/v1/functions/id/{q_id}/toggle")
            if (
                t_status != 200
                or not isinstance(toggled, dict)
                or toggled.get("is_active") is not True
            ):
                raise RuntimeError(
                    f"failed to enable function {target_id} (HTTP {t_status})"
                )

        v_status, _saved_valves = api(
            "POST", f"/api/v1/functions/id/{q_id}/valves/update", valves
        )
        if v_status != 200:
            raise RuntimeError(
                f"failed to update valves for {target_id} (HTTP {v_status})"
            )

    def upsert_model(
        model_id: str,
        model_name: str,
        description: str,
        desired_grants: list[dict[str, str]],
        *,
        tags: list[dict[str, str]] | None = None,
        is_active: bool = True,
    ) -> None:
        existing_model = get_model(model_id)
        meta = (
            dict(existing_model.get("meta"))
            if isinstance(existing_model, dict)
            and isinstance(existing_model.get("meta"), dict)
            else {}
        )
        meta["description"] = (
            description if description else meta.get("description", "")
        )
        if tags is not None:
            meta["tags"] = tags
        caps = (
            dict(meta.get("capabilities"))
            if isinstance(meta.get("capabilities"), dict)
            else {}
        )
        caps["file_context"] = False
        meta["capabilities"] = caps
        params = (
            dict(existing_model.get("params"))
            if isinstance(existing_model, dict)
            and isinstance(existing_model.get("params"), dict)
            else {}
        )
        model_form = {
            "id": model_id,
            "base_model_id": None,
            "name": model_name,
            "meta": meta,
            "params": params,
            "access_grants": desired_grants,
            "is_active": is_active,
        }
        if existing_model is None:
            m_status, _ = api("POST", "/api/v1/models/create", model_form)
        else:
            m_status, _ = api("POST", "/api/v1/models/model/update", model_form)
        if m_status != 200:
            raise RuntimeError(f"failed to upsert model {model_id} (HTTP {m_status})")

        a_status, _ = api(
            "POST",
            "/api/v1/models/model/access/update",
            {"id": model_id, "access_grants": desired_grants},
        )
        if a_status != 200:
            raise RuntimeError(
                f"failed to restrict model access for {model_id} (HTTP {a_status})"
            )

    def inspect_hub_agents(
        group_id: str | None, drift: list[str]
    ) -> dict[str, Any] | None:
        ha_id = (
            str(hub_agents_cfg.get("function_id") or "hub_agents")
            if hub_agents_cfg
            else "hub_agents"
        )
        if not hub_agents_cfg or not hub_agents_cfg.get("enabled"):
            unexpected = get_function(ha_id)
            if unexpected is not None and unexpected.get("is_active") is True:
                drift.append("unexpected_hub_agents_function")
            return None

        ha_repo_content = str(hub_agents_cfg["content"])
        ha_repo_sha256 = hashlib.sha256(ha_repo_content.encode("utf-8")).hexdigest()
        ha_expected_valves = dict(hub_agents_cfg["valves"])
        ha_personas = list(hub_agents_cfg.get("personas") or [])
        ha_tag = str(hub_agents_cfg.get("model_tag") or "hub-agent")

        ha_func = get_function(ha_id)
        ha_live_sha256: str | None = None
        ha_content_matches = False
        ha_active = False
        ha_valves_match = False
        ha_drifted_valves: list[str] = []

        if ha_func is None:
            drift.append("hub_agents_function_missing")
        else:
            live_content = ha_func.get("content")
            if isinstance(live_content, str):
                ha_live_sha256 = hashlib.sha256(
                    live_content.encode("utf-8")
                ).hexdigest()
                ha_content_matches = live_content == ha_repo_content
            if not ha_content_matches:
                drift.append("hub_agents_content_drift")
            ha_active = ha_func.get("is_active") is True
            if not ha_active:
                drift.append("hub_agents_function_inactive")
            live_valves = get_valves(ha_id)
            ha_valves_match, ha_drifted_valves = valves_equal(
                live_valves, ha_expected_valves
            )
            if not ha_valves_match:
                drift.append("hub_agents_valves_drift")

        expected_model_ids: set[str] = set()
        models_summary: dict[str, dict[str, Any]] = {}
        for persona in ha_personas:
            pid = str(persona["id"])
            mid = f"{ha_id}.{pid}"
            expected_model_ids.add(mid)
            model = get_model(mid)
            m_active = False
            m_access_ok = False
            m_file_ctx_off = False
            m_tag_ok = False
            if model is None:
                drift.append(f"hub_agents_model_missing:{pid}")
            else:
                m_active = model.get("is_active") is True
                if not m_active:
                    drift.append(f"hub_agents_model_inactive:{pid}")
                meta = model.get("meta") if isinstance(model.get("meta"), dict) else {}
                caps = (
                    meta.get("capabilities")
                    if isinstance(meta.get("capabilities"), dict)
                    else {}
                )
                m_file_ctx_off = caps.get("file_context") is False
                if not m_file_ctx_off:
                    drift.append(f"hub_agents_file_context_enabled:{pid}")
                tags = meta.get("tags") if isinstance(meta.get("tags"), list) else []
                m_tag_ok = any(
                    isinstance(t, dict) and t.get("name") == ha_tag for t in tags
                )
                if not m_tag_ok:
                    drift.append(f"hub_agents_tag_missing:{pid}")
                if group_id:
                    expected_grants = {("group", group_id, "read")}
                    actual_grants = normalize_grants(model.get("access_grants"))
                    m_access_ok = actual_grants == expected_grants
                    if not m_access_ok:
                        drift.append(f"hub_agents_access_grants_drift:{pid}")
            models_summary[mid] = {
                "active": m_active,
                "access_restricted": m_access_ok,
                "file_context_disabled": m_file_ctx_off,
                "tagged": m_tag_ok,
            }

        prefix = f"{ha_id}."
        unexpected_models: list[str] = []
        for m in list_models_best_effort():
            mid = str(m.get("id") or "")
            if (
                mid.startswith(prefix)
                and mid not in expected_model_ids
                and m.get("is_active") is True
            ):
                unexpected_models.append(mid)
        if unexpected_models:
            drift.append("hub_agents_unexpected_models")

        return {
            "enabled": True,
            "function_id": ha_id,
            "repo_sha256": ha_repo_sha256,
            "live_sha256": ha_live_sha256,
            "content_matches": ha_content_matches,
            "function_active": ha_active,
            "valves_match": ha_valves_match,
            "drifted_valves": ha_drifted_valves,
            "models": models_summary,
            "unexpected_models": sorted(unexpected_models),
        }

    def inspect_state() -> dict[str, Any]:
        drift: list[str] = []
        func = get_function(function_id)
        live_sha256: str | None = None
        content_matches = False
        function_active = False
        valves_match = False
        drifted_valves: list[str] = []

        if func is None:
            drift.append("function_missing")
        else:
            live_content = func.get("content")
            if isinstance(live_content, str):
                live_sha256 = hashlib.sha256(live_content.encode("utf-8")).hexdigest()
                content_matches = live_content == repo_content
            if not content_matches:
                drift.append("content_drift")
            function_active = func.get("is_active") is True
            if not function_active:
                drift.append("function_inactive")
            live_valves = get_valves(function_id)
            valves_match, drifted_valves = valves_equal(live_valves, expected_valves)
            if not valves_match:
                drift.append("valves_drift")

        group_id, _ = find_admin_group()
        if not group_id:
            drift.append("admin_group_missing")

        model = get_model(function_id)
        model_active = False
        access_restricted = False
        file_context_disabled = False

        if model is None:
            drift.append("model_missing")
        else:
            model_active = model.get("is_active") is True
            if not model_active:
                drift.append("model_inactive")
            meta = model.get("meta") if isinstance(model.get("meta"), dict) else {}
            caps = (
                meta.get("capabilities")
                if isinstance(meta.get("capabilities"), dict)
                else {}
            )
            file_context_disabled = caps.get("file_context") is False
            if not file_context_disabled:
                drift.append("file_context_enabled")
            if group_id:
                expected_grants = {("group", group_id, "read")}
                actual_grants = normalize_grants(model.get("access_grants"))
                access_restricted = actual_grants == expected_grants
                if not access_restricted:
                    drift.append("access_grants_drift")

        ha_summary = inspect_hub_agents(group_id, drift)
        out: dict[str, Any] = {
            "mode": "apply" if apply_changes else "check",
            "ok": len(drift) == 0,
            "admin_ready": True,
            "function_id": function_id,
            "repo_sha256": repo_sha256,
            "live_sha256": live_sha256,
            "content_matches": content_matches,
            "function_active": function_active,
            "valves_match": valves_match,
            "drifted_valves": drifted_valves,
            "admin_group": admin_group_name,
            "admin_group_present": bool(group_id),
            "model_active": model_active,
            "access_restricted": access_restricted,
            "file_context_disabled": file_context_disabled,
            "drift": drift,
        }
        if ha_summary is not None:
            out["hub_agents"] = ha_summary
        return out

    if not apply_changes:
        return inspect_state()

    # Apply mode: ensure admin group exists before mutating anything.
    group_id, _ = find_admin_group()
    if not group_id:
        if defer_if_admin_missing:
            return {
                "mode": "apply",
                "ok": True,
                "deferred": True,
                "reason": "admin_group_missing",
                "admin_ready": True,
                "function_id": function_id,
                "admin_group": admin_group_name,
                "admin_group_present": False,
                "drift": ["admin_group_missing"],
            }
        raise RuntimeError(
            f"group {admin_group_name!r} not found in Open WebUI; "
            "sign in once as a hub-admins user before registering the Pipe"
        )

    desired_grants = [
        {"principal_type": "group", "principal_id": group_id, "permission": "read"}
    ]

    upsert_function(
        function_id,
        function_name,
        function_description,
        repo_content,
        expected_valves,
    )
    upsert_model(
        function_id,
        function_name,
        function_description,
        desired_grants,
    )

    if hub_agents_cfg:
        ha_id = str(hub_agents_cfg.get("function_id") or "hub_agents")
        if hub_agents_cfg.get("enabled"):
            upsert_function(
                ha_id,
                str(hub_agents_cfg["function_name"]),
                str(hub_agents_cfg["function_description"]),
                str(hub_agents_cfg["content"]),
                dict(hub_agents_cfg["valves"]),
            )
            ha_tag = str(hub_agents_cfg.get("model_tag") or "hub-agent")
            expected_ids: set[str] = set()
            for persona in list(hub_agents_cfg.get("personas") or []):
                pid = str(persona["id"])
                mid = f"{ha_id}.{pid}"
                expected_ids.add(mid)
                upsert_model(
                    mid,
                    str(persona.get("name") or pid),
                    str(persona.get("description") or f"In-cluster Hub Agent ({pid})"),
                    desired_grants,
                    tags=[{"name": ha_tag}],
                    is_active=True,
                )
            prefix = f"{ha_id}."
            for m in list_models_best_effort():
                mid = str(m.get("id") or "")
                if (
                    mid.startswith(prefix)
                    and mid not in expected_ids
                    and m.get("is_active") is True
                ):
                    upsert_model(
                        mid,
                        str(m.get("name") or mid),
                        str(
                            (m.get("meta") or {}).get("description") or ""
                            if isinstance(m.get("meta"), dict)
                            else ""
                        ),
                        desired_grants,
                        is_active=False,
                    )
        elif hub_agents_cfg.get("prune"):
            existing_ha = get_function(ha_id)
            if existing_ha is not None and existing_ha.get("is_active") is True:
                q_ha = urllib.parse.quote(ha_id, safe="")
                t_status, _ = api("POST", f"/api/v1/functions/id/{q_ha}/toggle")
                if t_status != 200:
                    raise RuntimeError(
                        f"failed to disable function {ha_id} (HTTP {t_status})"
                    )
            prefix = f"{ha_id}."
            for m in list_models_best_effort():
                mid = str(m.get("id") or "")
                if mid.startswith(prefix) and m.get("is_active") is True:
                    upsert_model(
                        mid,
                        str(m.get("name") or mid),
                        "",
                        desired_grants,
                        is_active=False,
                    )

    return inspect_state()


def report_pipe_drift(api: Any, *, function_id: str, content: str) -> dict[str, Any]:
    """Compare the installed Function source with the bundled source, read-only.

    Sends GET requests only. The result carries short SHA-256 prefixes, never
    source, valves, or tokens. A Function that is not installed is `not_installed`, not `stale`.
    Raises RuntimeError when the comparison cannot be made.
    """
    import hashlib
    import urllib.parse

    def read(path: str) -> tuple[int, Any]:
        return api("GET", path)

    def short_sha(text: str) -> str:
        digest = hashlib.sha256(text.encode("utf-8")).hexdigest()
        return digest[:_SHORT_HASH_CHARS]

    out: dict[str, Any] = {
        "mode": "report",
        "function_id": function_id,
        "status": DRIFT_NOT_INSTALLED,
        "bundled_sha256": short_sha(content),
        "installed_sha256": None,
        "function_active": None,
    }
    status, funcs = read("/api/v1/functions/")
    if status != 200 or not isinstance(funcs, list):
        raise RuntimeError(f"failed to list functions (HTTP {status})")
    if not any(isinstance(f, dict) and f.get("id") == function_id for f in funcs):
        return out
    q_id = urllib.parse.quote(function_id, safe="")
    f_status, func = read(f"/api/v1/functions/id/{q_id}")
    if f_status == 404:
        return out
    if f_status != 200 or not isinstance(func, dict):
        raise RuntimeError(f"failed to read function {function_id} (HTTP {f_status})")
    live_content = func.get("content")
    if not isinstance(live_content, str):
        raise RuntimeError(f"function {function_id} returned no source to compare")
    out["installed_sha256"] = short_sha(live_content)
    out["function_active"] = func.get("is_active") is True
    out["status"] = DRIFT_CURRENT if live_content == content else DRIFT_STALE
    return out


# Time limits for report-only mode. The report is a diagnostic, so it has to print
# `unknown` and exit 0 well inside the Job's activeDeadlineSeconds (chart default
# 900): a Job that Kubernetes stops at the deadline fails the PostSync hook and
# with it the sync. The verify hook (wave 0) has already waited for Open WebUI,
# so a short health wait is enough here. REPORT_BUDGET_SECONDS caps the whole
# check, including steps with no timeout of their own (imports, the admin token
# query, name resolution).
REPORT_HEALTH_ATTEMPTS = 6
REPORT_HEALTH_DELAY_SECONDS = 5.0
REPORT_HEALTH_REQUEST_TIMEOUT_SECONDS = 10.0
REPORT_API_TIMEOUT_SECONDS = 15.0
REPORT_API_REQUESTS = 2
REPORT_BUDGET_SECONDS = 300.0
# Set when a report check was abandoned at the budget; main() then leaves without
# waiting for threads the abandoned check may still hold.
_report_abandoned = threading.Event()


def report_only_request_seconds() -> float:
    """Longest the health wait and the API reads can take with the limits above."""
    health = (
        REPORT_HEALTH_ATTEMPTS * 2 * REPORT_HEALTH_REQUEST_TIMEOUT_SECONDS
        + (REPORT_HEALTH_ATTEMPTS - 1) * REPORT_HEALTH_DELAY_SECONDS
    )
    return health + REPORT_API_REQUESTS * REPORT_API_TIMEOUT_SECONDS


def _report_only_summary(
    pipes_dir: pathlib.Path,
    app_url: str,
    *,
    wait_health: Any,
    mint_admin_token: Any,
    api_factory: Any,
) -> dict[str, Any]:
    summary: dict[str, Any] = {
        "mode": "report",
        "function_id": FUNCTION_ID,
        "status": DRIFT_UNKNOWN,
    }
    step = "bundled_pipe_unreadable"
    try:
        content = (pipes_dir / "hub_admin_assistant.py").read_text(encoding="utf-8")
        if not content.strip():
            raise ValueError("bundled Pipe file is empty")
        step = "openwebui_not_ready"
        wait_health(
            app_url,
            attempts=REPORT_HEALTH_ATTEMPTS,
            delay_seconds=REPORT_HEALTH_DELAY_SECONDS,
            request_timeout=REPORT_HEALTH_REQUEST_TIMEOUT_SECONDS,
        )
        step = "admin_token_error"
        token = mint_admin_token()
        if not token:
            summary["reason"] = "admin_missing"
        else:
            step = "api_error"
            read_api = api_factory(app_url, token, timeout=REPORT_API_TIMEOUT_SECONDS)
            summary = report_pipe_drift(
                read_api, function_id=FUNCTION_ID, content=content
            )
    except Exception as err:  # every failure becomes status unknown
        # Only the step and the exception class leave the Job: messages can
        # carry URLs, and nothing here may echo source or credentials.
        summary["reason"] = step
        summary["error_class"] = type(err).__name__
    return summary


def run_report_only(
    config: dict[str, Any],
    pipes_dir: pathlib.Path,
    app_url: str,
    *,
    wait_health: Any,
    mint_admin_token: Any,
    api_factory: Any,
    budget_seconds: float | None = None,
) -> int:
    """Print one PIPE_DRIFT line for hub_admin_assistant and write nothing.

    Exit 0 unless the Pipe is stale and `failOnStale` is set. A check that could
    not run prints `status: unknown` with a reason class and still exits 0: the
    report is a diagnostic for an opt-out setting, not a sync gate. A check that
    is still running after `budget_seconds` is abandoned and reported the same
    way (`report_timed_out`).
    """
    fail_on_stale = config.get("failOnStale") is True
    done: list[dict[str, Any]] = []

    def work() -> None:
        done.append(
            _report_only_summary(
                pipes_dir,
                app_url,
                wait_health=wait_health,
                mint_admin_token=mint_admin_token,
                api_factory=api_factory,
            )
        )

    # A daemon thread, so a step that never returns cannot keep the Job alive
    # after the line is printed.
    worker = threading.Thread(target=work, name="pipe-drift-report", daemon=True)
    worker.start()
    worker.join(REPORT_BUDGET_SECONDS if budget_seconds is None else budget_seconds)
    if done:
        summary = done[0]
    else:
        timed_out = worker.is_alive()
        if timed_out:
            _report_abandoned.set()
        summary = {
            "mode": "report",
            "function_id": FUNCTION_ID,
            "status": DRIFT_UNKNOWN,
            "reason": "report_timed_out" if timed_out else "report_aborted",
        }

    print(f"{DRIFT_PREFIX}{json.dumps(summary, sort_keys=True)}", flush=True)
    status = summary["status"]
    if status == DRIFT_STALE:
        print(
            "[hub-pipes] WARNING: the installed hub_admin_assistant Pipe differs from "
            "the Pipe bundled in this chart, and hub.pipes.enabled is false so nothing "
            "updated it. Set hub.pipes.enabled: true, or run "
            "tools/assistant/register-chat-pipe.py --apply (docs/runbooks/hub-chat.md).",
            file=sys.stderr,
            flush=True,
        )
    elif status == DRIFT_UNKNOWN:
        print(
            f"[hub-pipes] drift check did not run ({summary.get('reason')}); "
            "the Pipe is neither confirmed current nor stale",
            file=sys.stderr,
            flush=True,
        )
    return 1 if status == DRIFT_STALE and fail_on_stale else 0


def build_incluster_payload(
    config: dict[str, Any], pipes_dir: pathlib.Path
) -> dict[str, Any]:
    """Build the reconcile_openwebui payload from mounted ConfigMap files."""
    if not isinstance(config, dict):
        raise ValueError("pipes config must be a JSON object")

    door = str(config.get("door") or DEFAULT_DOOR).strip()
    if not _DOOR_RE.fullmatch(door):
        raise ValueError(f"invalid door: {door!r}")

    control_api_url = (
        str(config.get("controlApiUrl") or DEFAULT_CONTROL_API_URL).strip().rstrip("/")
    )
    if not (
        control_api_url.startswith("http://") or control_api_url.startswith("https://")
    ):
        raise ValueError(f"invalid controlApiUrl: {control_api_url!r}")

    sign_in_url = str(config.get("signInUrl") or DEFAULT_SIGN_IN_URL).strip()
    admin_group = str(config.get("adminGroup") or DEFAULT_ADMIN_GROUP).strip()
    if not admin_group:
        raise ValueError("adminGroup must be non-empty")

    haa_path = pipes_dir / "hub_admin_assistant.py"
    if not haa_path.is_file():
        raise ValueError(f"Hub Admin Assistant Pipe file not found: {haa_path}")
    haa_content = haa_path.read_text(encoding="utf-8")
    if not haa_content.strip():
        raise ValueError(f"Hub Admin Assistant Pipe file is empty: {haa_path}")

    raw_max_queue = config.get("maxQueueSeconds", DEFAULT_MAX_QUEUE_SECONDS)
    raw_max_turn = config.get("maxTurnSeconds", DEFAULT_MAX_TURN_SECONDS)
    raw_wait_buffer = config.get("waitBufferSeconds", DEFAULT_WAIT_BUFFER_SECONDS)
    raw_poll_interval = config.get("pollIntervalSeconds", DEFAULT_POLL_INTERVAL_SECONDS)
    require_admin = bool(config.get("requireAdmin", False))
    payload: dict[str, Any] = {
        "function_id": FUNCTION_ID,
        "function_name": FUNCTION_NAME,
        "function_description": FUNCTION_DESCRIPTION,
        "content": haa_content,
        "valves": desired_valves(
            control_api_url=control_api_url,
            door=door,
            sign_in_url=sign_in_url,
            max_queue_seconds=raw_max_queue,
            max_turn_seconds=raw_max_turn,
            wait_buffer_seconds=raw_wait_buffer,
            poll_interval_seconds=raw_poll_interval,
        ),
        "admin_group": admin_group,
        "apply": not bool(config.get("checkOnly", False)),
        "defer_if_admin_missing": not require_admin,
    }

    ha_raw = config.get("hubAgents")
    ha_cfg = ha_raw if isinstance(ha_raw, dict) else {}
    if ha_cfg.get("enabled") is True:
        personas = normalize_hub_agent_personas(ha_cfg.get("personas") or [])
        if not personas:
            raise ValueError(
                "hubAgents.enabled is true but hubAgents.personas is empty"
            )
        ha_path = pipes_dir / "hub_agents.py"
        if not ha_path.is_file():
            raise ValueError(f"Hub Agents Pipe file not found: {ha_path}")
        ha_content = ha_path.read_text(encoding="utf-8")
        if not ha_content.strip():
            raise ValueError(f"Hub Agents Pipe file is empty: {ha_path}")
        ha_max_turn = int(ha_cfg.get("maxTurnSeconds", 600))
        ha_req_timeout = float(
            ha_cfg.get("requestTimeoutSeconds", max(660, ha_max_turn + 60))
        )
        payload["hub_agents"] = {
            "enabled": True,
            "function_id": HUB_AGENTS_FUNCTION_ID,
            "function_name": HUB_AGENTS_FUNCTION_NAME,
            "function_description": HUB_AGENTS_FUNCTION_DESCRIPTION,
            "model_tag": HUB_AGENTS_MODEL_TAG,
            "content": ha_content,
            "personas": personas,
            "valves": desired_hub_agents_valves(
                personas=personas,
                control_api_url=control_api_url,
                door=door,
                sign_in_url=sign_in_url,
                max_turn_seconds=ha_max_turn,
                request_timeout_seconds=ha_req_timeout,
            ),
        }
    elif ha_cfg.get("prune") is True:
        payload["hub_agents"] = {
            "enabled": False,
            "prune": True,
            "function_id": HUB_AGENTS_FUNCTION_ID,
        }

    return payload


def wait_for_health(
    base_url: str,
    *,
    attempts: int = 36,
    delay_seconds: float = 5.0,
    request_timeout: float = 10.0,
    opener: Any = None,
    sleep: Any = time.sleep,
) -> None:
    """Wait until Open WebUI /health and /health/db both return HTTP 200."""
    base = base_url.rstrip("/")
    fetch = opener or urllib.request.urlopen
    last_err = "no response"
    for attempt in range(max(1, attempts)):
        ok_both = True
        for path in ("/health", "/health/db"):
            try:
                req = urllib.request.Request(f"{base}{path}", method="GET")
                with fetch(req, timeout=request_timeout) as resp:
                    status = getattr(resp, "status", 200)
                if status != 200:
                    ok_both = False
                    last_err = f"{path} returned HTTP {status}"
                    break
            except (urllib.error.URLError, OSError) as err:
                ok_both = False
                last_err = f"{path}: {err}"
                break
        if ok_both:
            return
        if attempt + 1 < attempts:
            sleep(delay_seconds)
    raise RuntimeError(f"Open WebUI not ready at {base}: {last_err}")


def make_http_api(base_url: str, token: str, *, timeout: float = 60.0) -> Any:
    """Create a stdlib urllib JSON API client bound to Open WebUI."""
    base = base_url.rstrip("/")

    def api(method: str, path: str, body: Any = None) -> tuple[int, Any]:
        data = json.dumps(body).encode("utf-8") if body is not None else None
        headers = {"Authorization": f"Bearer {token}", "Accept": "application/json"}
        if data is not None:
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(
            f"{base}{path}", data=data, headers=headers, method=method
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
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
                parsed = {"detail": raw}
            return err.code, parsed

    return api


async def _mint_admin_token_async() -> str | None:
    """Query Open WebUI's Postgres for an admin user and mint a 5-minute JWT."""
    from open_webui.internal.db import get_async_db_context
    from open_webui.models.users import User
    from open_webui.utils.auth import create_token
    from sqlalchemy import select

    async with get_async_db_context() as session:
        admin = (
            (
                await session.execute(
                    select(User)
                    .where(User.role == "admin")
                    .order_by(User.created_at)
                    .limit(1)
                )
            )
            .scalars()
            .first()
        )
    if not admin:
        return None
    token_data: dict[str, Any] = {"id": admin.id, "typ": "automation"}
    try:
        from open_webui.utils.mfa import get_auth

        auth_row = await get_auth(admin.id)
        if auth_row is not None and hasattr(auth_row, "session_stamp"):
            token_data["session_stamp"] = auth_row.session_stamp
    except ImportError:
        # Older Open WebUI builds without open_webui.utils.mfa do not use session_stamp.
        pass
    return str(create_token(token_data, timedelta(minutes=5)))


def mint_openwebui_admin_token() -> str | None:
    return asyncio.run(_mint_admin_token_async())


def run_in_cluster(
    config_path: pathlib.Path,
    pipes_dir: pathlib.Path,
    app_url: str,
    *,
    wait_health: Any = wait_for_health,
    mint_admin_token: Any = mint_openwebui_admin_token,
    api_factory: Any = make_http_api,
    report_budget_seconds: float | None = None,
) -> int:
    """Execute one in-cluster pass: reconcile (PIPE_RESULT) or report only (PIPE_DRIFT)."""
    config = json.loads(config_path.read_text(encoding="utf-8"))
    if isinstance(config, dict) and config.get("reportOnly") is True:
        return run_report_only(
            config,
            pipes_dir,
            app_url,
            wait_health=wait_health,
            mint_admin_token=mint_admin_token,
            api_factory=api_factory,
            budget_seconds=report_budget_seconds,
        )
    require_admin = bool(config.get("requireAdmin", False))
    payload = build_incluster_payload(config, pipes_dir)

    wait_health(app_url)
    token = mint_admin_token()
    if not token:
        summary: dict[str, Any] = {
            "mode": "apply" if payload["apply"] else "check",
            "ok": not require_admin,
            "deferred": not require_admin,
            "reason": "admin_missing",
            "admin_ready": False,
            "function_id": payload["function_id"],
            "drift": ["admin_missing"],
        }
        print(f"{RESULT_PREFIX}{json.dumps(summary)}", flush=True)
        if not require_admin:
            print(
                "[hub-pipes] deferred: no Open WebUI admin user exists yet; sign in once "
                "via Keycloak as a member of hub-chat-admins and re-sync hub-chat",
                file=sys.stderr,
                flush=True,
            )
            return 0
        return 1

    api = api_factory(app_url, token)
    summary = reconcile_openwebui(api, payload)
    print(f"{RESULT_PREFIX}{json.dumps(summary)}", flush=True)
    if summary.get("deferred"):
        print(
            f"[hub-pipes] deferred: {summary.get('reason')}; sign in once via Keycloak "
            "as a hub-admins member and re-sync hub-chat",
            file=sys.stderr,
            flush=True,
        )
        return 0
    return 0 if summary.get("ok") is True else 1


def main() -> int:
    app_url = os.environ.get("APP_URL", "").strip()
    if not app_url:
        print("[hub-pipes] APP_URL environment variable is required", file=sys.stderr)
        return 2
    pipes_dir = pathlib.Path(os.environ.get("PIPES_DIR", "/pipes"))
    config_path = pathlib.Path(
        os.environ.get("PIPES_CONFIG_PATH", str(pipes_dir / "pipes-config.json"))
    )
    code = run_in_cluster(config_path, pipes_dir, app_url)
    if _report_abandoned.is_set():
        # Normal interpreter exit joins non-daemon helper threads (for example a
        # name lookup the abandoned check started) and could outlast the Job
        # deadline. The report line is already printed.
        sys.stdout.flush()
        sys.stderr.flush()
        os._exit(code)
    return code


if __name__ == "__main__":
    raise SystemExit(main())
