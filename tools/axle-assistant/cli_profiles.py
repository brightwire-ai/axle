"""Per-CLI profile definitions for the hub admin assistant.

Resolves requested model, reasoning effort, parallel agents, resume, and
budget against what each CLI adapter supports today. Unsupported settings
are reported, not dropped. Defaults match current behavior: no model
override, no reasoning-effort flag, one parallel agent, resume off, and
no budget override.

This module is not wired into the poller, the Open WebUI Pipe, or chart
values. Resolving a profile does not change a launch.
"""

from __future__ import annotations

import math
import re
from typing import Any

SUPPORTED_CLIS = ("claude-code", "cursor", "codex", "antigravity")
CLI_ALIASES = {
    "claude-code": "claude-code",
    "claude": "claude-code",
    "cursor": "cursor",
    "cursor-agent": "cursor",
    "codex": "codex",
    "antigravity": "antigravity",
    "agy": "antigravity",
    "google-antigravity": "antigravity",
}

PROFILE_FIELDS = (
    "model",
    "reasoning_effort",
    "parallel_agents",
    "resume",
    "budget_usd",
)
RESUME_MODES = ("off", "native", "checkpoint")
DEFAULT_MAX_CONCURRENT = 1
MIN_PARALLEL_AGENTS = 1
MAX_PARALLEL_AGENTS = 16
MODEL_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$")

# Data-driven mapping of what Axle wires today. A vendor CLI may accept
# other flags; this table records the adapter, not the vendor catalog.
CLI_CAPABILITIES: dict[str, dict[str, Any]] = {
    "claude-code": {
        "model_flag": "--model",
        "reasoning_effort": False,
        "native_resume": False,
        "budget_flag": "--max-budget-usd",
        "default_resume": "off",
    },
    "cursor": {
        "model_flag": "--model",
        "reasoning_effort": False,
        "native_resume": False,
        "budget_flag": None,
        "default_resume": "off",
    },
    "codex": {
        "model_flag": "--model",
        "reasoning_effort": False,
        "native_resume": True,
        "budget_flag": None,
        "default_resume": "off",
    },
    "antigravity": {
        "model_flag": "--model",
        "reasoning_effort": False,
        "native_resume": False,
        "budget_flag": None,
        "default_resume": "off",
    },
}


class ProfileError(ValueError):
    """A profile request that cannot be resolved."""


def canonical_cli(name: object) -> str:
    if not isinstance(name, str) or not name.strip():
        raise ProfileError("cli must be a supported adapter name")
    canon = CLI_ALIASES.get(name.strip().lower())
    if canon is None:
        raise ProfileError(f"unsupported cli {name!r}")
    return canon


def current_defaults(cli: object) -> dict[str, Any]:
    """Return the effective profile that matches today's adapter defaults."""
    return resolve_profile(cli)["effective"]


def resolve_profile(
    cli: object,
    requested: dict[str, Any] | None = None,
    *,
    limits: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Compare requested profile fields with what the adapter supports today."""
    canon = canonical_cli(cli)
    caps = CLI_CAPABILITIES[canon]
    raw = requested if isinstance(requested, dict) else {}
    limit_map = limits if isinstance(limits, dict) else {}

    requested_view = {
        "model": None,
        "reasoning_effort": None,
        "parallel_agents": DEFAULT_MAX_CONCURRENT,
        "resume": caps["default_resume"],
        "budget_usd": None,
    }
    effective = dict(requested_view)
    unsupported: list[dict[str, Any]] = []
    clamped: list[dict[str, Any]] = []
    flags: list[str] = []

    for key in raw:
        if key not in PROFILE_FIELDS:
            unsupported.append(
                {
                    "field": str(key),
                    "requested": raw[key],
                    "reason": "unknown profile field",
                }
            )

    if "model" in raw:
        requested_view["model"] = raw["model"]
        model = _clean_model(raw["model"])
        if raw["model"] is None or raw["model"] == "":
            effective["model"] = None
        elif model is None:
            unsupported.append(
                {
                    "field": "model",
                    "requested": raw["model"],
                    "reason": "model id is not a valid CLI --model value",
                }
            )
        else:
            effective["model"] = model
            flags.extend([caps["model_flag"], model])

    if "reasoning_effort" in raw:
        requested_view["reasoning_effort"] = raw["reasoning_effort"]
        if raw["reasoning_effort"] not in (None, ""):
            unsupported.append(
                {
                    "field": "reasoning_effort",
                    "requested": raw["reasoning_effort"],
                    "reason": (
                        f"{canon} adapter does not pass a reasoning-effort flag"
                    ),
                }
            )

    if "parallel_agents" in raw:
        requested_view["parallel_agents"] = raw["parallel_agents"]
        requested_parallel = _as_int(raw["parallel_agents"])
        ceiling = _concurrency_ceiling(limit_map)
        if requested_parallel is None:
            unsupported.append(
                {
                    "field": "parallel_agents",
                    "requested": raw["parallel_agents"],
                    "reason": "parallel_agents must be an integer",
                }
            )
        else:
            effective_parallel = min(
                max(requested_parallel, MIN_PARALLEL_AGENTS), ceiling
            )
            effective["parallel_agents"] = effective_parallel
            if effective_parallel != requested_parallel:
                clamped.append(
                    {
                        "field": "parallel_agents",
                        "requested": requested_parallel,
                        "effective": effective_parallel,
                        "reason": (
                            f"clamped to poller maxConcurrent (limit {ceiling})"
                        ),
                    }
                )

    if "resume" in raw:
        requested_view["resume"] = raw["resume"]
        mode = raw["resume"]
        if mode in (None, "", "off", False):
            effective["resume"] = "off"
        elif mode in ("native", True):
            if caps["native_resume"]:
                effective["resume"] = "native"
            else:
                unsupported.append(
                    {
                        "field": "resume",
                        "requested": raw["resume"],
                        "reason": (
                            f"{canon} adapter has no native session resume; "
                            "continuity is bounded chat replay"
                        ),
                    }
                )
        elif mode == "checkpoint":
            unsupported.append(
                {
                    "field": "resume",
                    "requested": raw["resume"],
                    "reason": (
                        "checkpoint resume is owned by the Open WebUI Pipe "
                        "auto_continue_max_turns valve, not the CLI adapter"
                    ),
                }
            )
        else:
            unsupported.append(
                {
                    "field": "resume",
                    "requested": raw["resume"],
                    "reason": "resume must be off, native, or checkpoint",
                }
            )

    if "budget_usd" in raw:
        requested_view["budget_usd"] = raw["budget_usd"]
        budget = _as_budget(raw["budget_usd"])
        if raw["budget_usd"] in (None, ""):
            effective["budget_usd"] = None
        elif budget is None:
            unsupported.append(
                {
                    "field": "budget_usd",
                    "requested": raw["budget_usd"],
                    "reason": "budget_usd must be a positive number",
                }
            )
        elif not caps["budget_flag"]:
            unsupported.append(
                {
                    "field": "budget_usd",
                    "requested": raw["budget_usd"],
                    "reason": (
                        f"{canon} adapter has no budget flag; a capped "
                        "routine fails closed"
                    ),
                }
            )
        else:
            cap = _as_budget(limit_map.get("max_budget_usd"))
            effective_budget = budget if cap is None else min(budget, cap)
            effective["budget_usd"] = effective_budget
            flags.extend([caps["budget_flag"], _format_budget(effective_budget)])
            if cap is not None and effective_budget != budget:
                clamped.append(
                    {
                        "field": "budget_usd",
                        "requested": budget,
                        "effective": effective_budget,
                        "reason": f"clamped to max_budget_usd {cap:g}",
                    }
                )

    return {
        "cli": canon,
        "requested": requested_view,
        "effective": effective,
        "unsupported": unsupported,
        "clamped": clamped,
        "flags": flags,
        "applied": False,
    }


def _clean_model(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    cleaned = value.strip()
    if not cleaned or not MODEL_ID_RE.fullmatch(cleaned):
        return None
    return cleaned


def _as_int(value: object) -> int | None:
    if isinstance(value, bool) or not isinstance(value, int):
        return None
    return value


def _as_budget(value: object) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    number = float(value)
    if not math.isfinite(number) or number <= 0:
        return None
    return number


def _format_budget(value: float) -> str:
    if float(value).is_integer():
        return str(int(value))
    return f"{value:g}"


def _concurrency_ceiling(limits: dict[str, Any]) -> int:
    raw = limits.get("max_concurrent", DEFAULT_MAX_CONCURRENT)
    parsed = _as_int(raw)
    if parsed is None:
        return DEFAULT_MAX_CONCURRENT
    return min(max(parsed, MIN_PARALLEL_AGENTS), MAX_PARALLEL_AGENTS)
