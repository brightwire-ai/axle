"""Axle router hook for the LiteLLM proxy (docs/prd/auto-router-prd.md 4.4, 4.5, 4.6).

Wraps LiteLLM's Auto Router v2 with the rules the native router does not know: tenant posture
(off / auto / economy / performance) and the budget clamp as a tier ceiling or floor, the
tool-safety constraint (a turn that carries tool definitions never reaches a tier whose models
are not `bw_tool_safe`), the holdback arm, shadow tagging, counterfactual pricing and
empty-response detection. Configuration is environment only, so a mode change is a config
reload, not an image build.

Single source: charts/axle-hub/files/llm-proxy-hooks/axle_router.py, rendered into ConfigMap
`llm-proxy-hooks` by the axle-hub chart and mounted by the fleet's litellm-helm values
(`volumes`, `volumeMounts`, `envVars.PYTHONPATH=/etc/litellm/hooks`,
`litellm_settings.callbacks: [axle_router.instance]`). Tests: services/llm-proxy-hooks/tests.

No prompt content is ever logged or tagged by this module.
"""

from __future__ import annotations

import hashlib
import logging
import os
import re
from collections.abc import Callable, Iterable, Mapping
from typing import Any

try:  # the proxy image provides litellm; tests run without it
    from litellm.integrations.custom_logger import CustomLogger  # type: ignore
except Exception:  # pragma: no cover - exercised only outside the image

    class CustomLogger:  # type: ignore[no-redef]
        """Minimal stand-in so the module imports without litellm."""

        def __init__(self, *args: Any, **kwargs: Any) -> None:  # noqa: D401
            pass


log = logging.getLogger("axle_router")

COMPLETION_CALL_TYPES = frozenset(
    {
        "completion",
        "acompletion",
        "anthropic_messages",
        "aanthropic_messages",
        "responses",
        "aresponses",
    }
)
MODES = ("off", "shadow", "live")
POSTURES = ("off", "auto", "economy", "performance")
ROUTER_VERSION = "v1"
# Explicit opt-in aliases. Never a router tier, auto alias, baseline, or counterfactual,
# and never the target of a rewrite. `max` is gpt-6-astra-xhigh, then claude-fable-5,
# then claude-opus-5-max (Casey 2026-10-27).
OPT_IN_ALIASES = frozenset({"max"})


def bare_model(model: str) -> str:
    s = str(model or "").strip()
    return s[len("litellm/") :] if s.startswith("litellm/") else s


def is_opt_in_alias(model: str) -> bool:
    return bare_model(model) in OPT_IN_ALIASES


def _env(name: str, default: str) -> str:
    return os.environ.get(name, default)


class RouterConfig:
    """Environment-backed configuration. Every field has a safe default (mode off)."""

    def __init__(self, env: Mapping[str, str] | None = None) -> None:
        e = dict(os.environ if env is None else env)
        g = lambda k, d: e.get(k, d)  # noqa: E731
        self.mode = g("ROUTER_MODE", "off")
        if self.mode not in MODES:
            raise ValueError(f"ROUTER_MODE must be one of {MODES}, got {self.mode!r}")
        self.tiers = tuple(
            t.strip()
            for t in g("ROUTER_TIERS", "simple,medium,complex").split(",")
            if t.strip()
        )
        if len(self.tiers) < 2:
            raise ValueError("ROUTER_TIERS needs at least two tiers, cheapest first")
        self.auto_alias = g("ROUTER_AUTO_ALIAS", "auto")
        # Router entry whose tier pools contain only bw_tool_safe models. When unset, tool turns
        # that would hit the router go to the baseline tier instead.
        self.tools_alias = g("ROUTER_TOOLS_ALIAS", "") or None
        self.baseline_tier = g("ROUTER_BASELINE_TIER", "medium")
        self.cf_tier = g("ROUTER_CF_TIER", self.tiers[-1])
        self.holdback_pct = int(g("ROUTER_HOLDBACK_PCT", "0"))
        if not 0 <= self.holdback_pct <= 100:
            raise ValueError("ROUTER_HOLDBACK_PCT must be 0..100")
        self.budget_clamp_pct = int(g("ROUTER_BUDGET_CLAMP_PCT", "80"))
        self.default_posture = g("ROUTER_DEFAULT_POSTURE", "auto")
        if self.default_posture not in POSTURES:
            raise ValueError(f"ROUTER_DEFAULT_POSTURE must be one of {POSTURES}")
        for t in (self.baseline_tier, self.cf_tier):
            if t not in self.tiers:
                raise ValueError(f"tier {t!r} is not in ROUTER_TIERS {self.tiers}")
        named = (*self.tiers, self.auto_alias, self.baseline_tier, self.cf_tier)
        if self.tools_alias:
            named = (*named, self.tools_alias)
        hit = next((n for n in named if is_opt_in_alias(n)), None)
        if hit:
            raise ValueError(
                f"{hit!r} is an opt-in alias and cannot be a router tier, auto alias, baseline, or counterfactual"
            )
        # Aliases served by an upstream router (Fireworks `auto`): the response names the model
        # that served the turn, and the logged cost is re-priced from that model's catalog entry.
        self.reprice_aliases = frozenset(
            a.strip() for a in g("REPRICE_ALIASES", "").split(",") if a.strip()
        )
        # Alias whose prices apply when the served model has no catalog entry (empty: keep LiteLLM's cost).
        self.reprice_fallback_alias = g("REPRICE_FALLBACK_ALIAS", "") or None

    def tier_index(self, tier: str) -> int:
        return self.tiers.index(tier)

    def clamp(self, tier: str, ceiling: str | None, floor: str | None) -> str:
        """Return `tier` bounded by ceiling and floor (both inclusive, both optional)."""
        i = self.tier_index(tier)
        if ceiling is not None:
            i = min(i, self.tier_index(ceiling))
        if floor is not None:
            i = max(i, self.tier_index(floor))
        return self.tiers[i]


# --------------------------------------------------------------------------- request helpers


def _metadata(data: dict) -> dict:
    """The proxy's per-request metadata dict (`litellm_metadata` for some surfaces)."""
    key = "litellm_metadata" if "litellm_metadata" in data else "metadata"
    md = data.get(key)
    if not isinstance(md, dict):
        md = {}
        data[key] = md
    return md


def add_tags(data: dict, tags: Iterable[str]) -> None:
    md = _metadata(data)
    existing = md.get("tags")
    if not isinstance(existing, list):
        existing = []
    for t in tags:
        if t not in existing:
            existing.append(t)
    md["tags"] = existing


# Seat tags the spend reader counts. cron/heartbeat/subagent/unknown are jobs or nobody, not seats.
_SEAT_TAG = re.compile(
    r"^agent:(?!unknown(?:\b|[:\-])|cron(?:\b|[:\-])|heartbeat(?:\b|[:\-])|subagent(?:\b|[:\-]))[A-Za-z][A-Za-z0-9_-]{0,63}$"
)
_NON_PERSONA_USER = re.compile(
    r"^agent:(?:unknown|cron|heartbeat|subagent)(?:\b|[:\-]|$)"
)
_HUMAN_PREFIXES = ("mm:", "kc:", "msteams:")


def _tag_bags(data: Mapping[str, Any]) -> list[list[Any]]:
    bags: list[list[Any]] = []
    for key in ("litellm_metadata", "metadata"):
        md = data.get(key)
        if isinstance(md, Mapping):
            tags = md.get("tags")
            if isinstance(tags, list):
                bags.append(tags)
    return bags


def _request_user(data: Mapping[str, Any]) -> str:
    user = data.get("user")
    if isinstance(user, str) and user.strip():
        return user.strip()
    for key in ("litellm_metadata", "metadata"):
        md = data.get(key)
        if not isinstance(md, Mapping):
            continue
        for field in ("end_user", "user_api_key_end_user_id"):
            v = md.get(field)
            if isinstance(v, str) and v.strip():
                return v.strip()
    return ""


def attribute_seat(data: dict) -> None:
    """Copy agent:<seat> onto user/end_user when the caller left a non-persona tag, and
    keep job: tags for cron/heartbeat/subagent. Human end users (mm:, kc:, msteams:) stay.
    Never logs request content. Fail-open.
    """
    try:
        if not isinstance(data, dict):
            return
        bags = _tag_bags(data)
        tags = [t for bag in bags for t in bag if isinstance(t, str)]
        user = _request_user(data)
        if user.startswith(_HUMAN_PREFIXES):
            return
        original = user
        seat = next((t for t in tags if _SEAT_TAG.match(t)), None)
        if seat and (not user or _NON_PERSONA_USER.match(user)):
            data["user"] = seat
            for key in ("litellm_metadata", "metadata"):
                md = data.get(key)
                if isinstance(md, dict):
                    md["end_user"] = seat
                    md["user_api_key_end_user_id"] = seat
        extra: list[str] = []
        if original.startswith("agent:cron:"):
            job = original[len("agent:cron:") :]
            if job and not any(
                isinstance(t, str) and t.startswith("job:") for t in tags
            ):
                extra.append(f"job:{job}")
        elif original == "agent:heartbeat" or original.startswith("agent:heartbeat:"):
            if "job:heartbeat" not in tags:
                extra.append("job:heartbeat")
        elif original == "agent:subagent" or original.startswith("agent:subagent"):
            if "job:subagent" not in tags:
                extra.append("job:subagent")
        if extra:
            add_tags(data, extra)
    except Exception:
        return


_COPY_TAG_PREFIXES = ("agent:", "job:", "human:", "tenant:", "tier:")


def _existing_tags(data: Mapping[str, Any]) -> list[str]:
    return [t for bag in _tag_bags(data) for t in bag if isinstance(t, str)]


def _key_alias(key: Any) -> str:
    alias = key_field(key, "key_alias")
    if isinstance(alias, str) and alias.strip():
        return alias.strip()
    alias = key_field(key, "alias")
    return alias.strip() if isinstance(alias, str) else ""


def ensure_attribution(data: dict, key: Any = None) -> None:
    """Stamp agent:/job:/human:/tenant: on every call type when the request or the key already
    names them. Copies key-metadata tags with those prefixes (runner keys). A runner-* alias
    with no seat becomes agent:runner; a reviewer alias becomes agent:reviewer. Does not invent
    a seat for a tenant key. Fail-open: never raises, never blocks the call.
    """
    try:
        if not isinstance(data, dict):
            return
        attribute_seat(data)
        tags = _existing_tags(data)
        extra: list[str] = []
        user = _request_user(data)
        if _SEAT_TAG.match(user) and user not in tags:
            extra.append(user)
        elif user.startswith(_HUMAN_PREFIXES):
            human = f"human:{user}"
            if human not in tags and human not in extra:
                extra.append(human)
        for raw in key_metadata(key).get("tags") or []:
            if (
                isinstance(raw, str)
                and raw.startswith(_COPY_TAG_PREFIXES)
                and raw not in tags
                and raw not in extra
            ):
                extra.append(raw)
        alias = _key_alias(key)
        has_agent = any(_SEAT_TAG.match(t) for t in [*tags, *extra])
        if alias.startswith("runner-") and not has_agent:
            extra.append("agent:runner")
            job = f"job:{alias}"
            if job not in tags and job not in extra:
                extra.append(job)
            has_agent = True
        if alias == "reviewer" and not has_agent:
            extra.append("agent:reviewer")
        if extra:
            add_tags(data, extra)
    except Exception:
        return


def require_agent_attribution(data: Mapping[str, Any]) -> None:
    """Raises AssertionError when the body has no agent:<seat> tag. Tests only; the hook does not call it."""
    tags = _existing_tags(data) if isinstance(data, Mapping) else []
    if not any(_SEAT_TAG.match(t) for t in tags if isinstance(t, str)):
        raise AssertionError("proxy call missing agent attribution")


def has_tools(data: Mapping[str, Any]) -> bool:
    tools = data.get("tools")
    return isinstance(tools, list) and len(tools) > 0


def last_is_tool_result(data: Mapping[str, Any]) -> bool:
    msgs = data.get("messages")
    if not isinstance(msgs, list) or not msgs:
        return False
    last = msgs[-1]
    return isinstance(last, Mapping) and last.get("role") == "tool"


def session_id(data: Mapping[str, Any]) -> str | None:
    for k in ("litellm_session_id", "session_id"):
        v = data.get(k)
        if isinstance(v, str) and v:
            return v
    md = data.get("litellm_metadata") or data.get("metadata") or {}
    if isinstance(md, Mapping):
        for k in ("litellm_session_id", "session_id"):
            v = md.get(k)
            if isinstance(v, str) and v:
                return v
    return None


def holdback_arm(sid: str | None, pct: int) -> str:
    """Deterministic per-session arm: `holdback` for the first `pct` percent of the hash space."""
    if pct <= 0 or not sid:
        return "routed"
    bucket = int(hashlib.sha256(sid.encode("utf-8")).hexdigest()[:8], 16) % 100
    return "holdback" if bucket < pct else "routed"


def key_field(key: Any, name: str) -> Any:
    if key is None:
        return None
    if isinstance(key, Mapping):
        return key.get(name)
    return getattr(key, name, None)


def key_metadata(key: Any) -> Mapping[str, Any]:
    md = key_field(key, "metadata")
    return md if isinstance(md, Mapping) else {}


def budget_pressure(key: Any) -> float | None:
    """spend / max_budget for the key, or None when the key has no budget."""
    spend = key_field(key, "spend")
    cap = key_field(key, "max_budget")
    try:
        if cap is None or float(cap) <= 0:
            return None
        return float(spend or 0.0) / float(cap)
    except (TypeError, ValueError):
        return None


def newest_human_ask(messages: Any) -> str | None:
    """Text of the newest user message, reminder blocks stripped (mirrors the router's rule)."""
    if not isinstance(messages, list):
        return None
    for m in reversed(messages):
        if not isinstance(m, Mapping) or m.get("role") != "user":
            continue
        content = m.get("content")
        if isinstance(content, list):
            content = " ".join(
                str(p.get("text", ""))
                for p in content
                if isinstance(p, Mapping) and p.get("type") == "text"
            )
        if not isinstance(content, str):
            return None
        return strip_reminders(content)
    return None


def strip_reminders(
    text: str,
    pairs: Iterable[tuple[str, str]] = (("<system-reminder>", "</system-reminder>"),),
) -> str:
    out = text
    for open_m, close_m in pairs:
        lowered = out.lower()
        while True:
            i = lowered.find(open_m)
            if i < 0:
                break
            j = lowered.find(close_m, i)
            if j < 0:
                out = out[:i]
                break
            j += len(close_m)
            out = out[:i] + out[j:]
            lowered = out.lower()
    return out.strip()


# --------------------------------------------------------------------------- pricing


def price(usage: Mapping[str, Any], prices: Mapping[str, float]) -> float:
    """Counterfactual price for one response's usage at another tier's per-token prices.

    prices: base input/output/cache rates, with optional above_200k_tokens overrides.
    usage: prompt_tokens, completion_tokens, optional prompt_tokens_details.cached_tokens.
    """
    prompt = int(usage.get("prompt_tokens") or 0)
    completion = int(usage.get("completion_tokens") or 0)
    details = usage.get("prompt_tokens_details") or {}
    cached = (
        int(details.get("cached_tokens") or 0) if isinstance(details, Mapping) else 0
    )
    cached = min(cached, prompt)
    cin = float(prices.get("input_cost_per_token") or 0.0)
    cout = float(prices.get("output_cost_per_token") or 0.0)
    # Gemini's long-context rate applies to the whole request, including output,
    # when total prompt tokens (cached tokens included) exceed 200k.
    if prompt > 200_000:
        cin = float(prices.get("input_cost_per_token_above_200k_tokens", cin))
        cout = float(prices.get("output_cost_per_token_above_200k_tokens", cout))
    ccache = float(prices.get("cache_read_input_token_cost", cin))
    if prompt > 200_000:
        ccache = float(
            prices.get("cache_read_input_token_cost_above_200k_tokens", ccache)
        )
    return (prompt - cached) * cin + cached * ccache + completion * cout


def usage_dict(response: Any) -> Mapping[str, Any]:
    u = getattr(response, "usage", None)
    if u is None and isinstance(response, Mapping):
        u = response.get("usage")
    if u is None:
        return {}
    if isinstance(u, Mapping):
        return u
    if hasattr(u, "model_dump"):
        return u.model_dump()
    return {
        k: getattr(u, k)
        for k in ("prompt_tokens", "completion_tokens")
        if hasattr(u, k)
    }


_PROVIDER_PREFIXES = ("fireworks_ai/",)
_PATH_PREFIXES = ("accounts/fireworks/models/",)


def short_model_name(model: Any) -> str:
    """`fireworks_ai/accounts/fireworks/models/glm-5p3` and `glm-5p3` both become `glm-5p3`."""
    name = str(model or "").strip()
    for p in _PROVIDER_PREFIXES:
        name = name.removeprefix(p)
    for p in _PATH_PREFIXES:
        name = name.removeprefix(p)
    return name


PRICE_KEYS = (
    "input_cost_per_token",
    "output_cost_per_token",
    "cache_read_input_token_cost",
    "input_cost_per_token_above_200k_tokens",
    "output_cost_per_token_above_200k_tokens",
    "cache_read_input_token_cost_above_200k_tokens",
)


def served_price_index(
    model_list: Iterable[Mapping[str, Any]], skip_aliases: Iterable[str] = ()
) -> dict[str, tuple[str, dict]]:
    """short upstream name -> (full upstream, prices) from the catalog's deployments.

    The first priced deployment per upstream wins; aliases in `skip_aliases` (the routers being
    re-priced) are ignored so a router never prices itself.
    """
    skip = set(skip_aliases)
    out: dict[str, tuple[str, dict]] = {}
    for dep in model_list or []:
        if not isinstance(dep, Mapping) or dep.get("model_name") in skip:
            continue
        upstream = str((dep.get("litellm_params") or {}).get("model") or "")
        info = dep.get("model_info") or {}
        prices = {k: info[k] for k in PRICE_KEYS if info.get(k) is not None}
        short = short_model_name(upstream)
        if short and "input_cost_per_token" in prices and short not in out:
            out[short] = (upstream, prices)
    return out


_OPAQUE_ALIASES = frozenset(
    {
        "n/a",
        "na",
        "none",
        "unknown",
        "default",
        "coder",
        "coding",
        "reviewer",
        "plan",
        "max",
        "auto",
    }
)


def _is_opaque_model(model: str) -> bool:
    s = bare_model(model).lower()
    if not s or s in _OPAQUE_ALIASES:
        return True
    tail = s.rsplit("/", 1)[-1]
    return tail in _OPAQUE_ALIASES


def _qualify_served_model(candidate: str, provider: str) -> str | None:
    s = str(candidate or "").strip()
    if not s or _is_opaque_model(s):
        return None
    if "/" in s:
        return s
    p = str(provider or "").strip().lower()
    if p and p not in _SKIP_PROVIDERS:
        return f"{p}/{s}"
    return s


def served_provenance(
    data: Mapping[str, Any],
    response: Any,
    model_list: Iterable[Mapping[str, Any]] = (),
) -> dict[str, Any]:
    """Resolve the concrete upstream deployment that served this call (never by alias)."""
    hp = getattr(response, "_hidden_params", None)
    hp = hp if isinstance(hp, Mapping) else {}
    requested_model = (
        str(data.get("model") or "").strip() if isinstance(data, Mapping) else ""
    )
    model_id = str(hp.get("model_id") or "").strip()
    model_group = str(hp.get("model_group") or "").strip()
    raw_custom_provider = str(hp.get("custom_llm_provider") or "").strip()
    custom_provider = (
        raw_custom_provider
        if raw_custom_provider and raw_custom_provider.lower() not in _SKIP_PROVIDERS
        else ""
    )
    litellm_model_name = str(hp.get("litellm_model_name") or "").strip()
    provider_resp_model = str(hp.get("provider_response_model") or "").strip()
    resp_model = response_model(response) or ""

    dep_upstream = ""
    dep_provider = ""
    dep_group = ""
    if model_id:
        for dep in model_list or ():
            if not isinstance(dep, Mapping):
                continue
            info = dep.get("model_info") or {}
            if not isinstance(info, Mapping):
                continue
            if str(info.get("id") or "").strip() != model_id:
                continue
            params = dep.get("litellm_params") or {}
            dep_upstream = (
                str(params.get("model") or "").strip()
                if isinstance(params, Mapping)
                else ""
            )
            if "/" in dep_upstream:
                prefix = dep_upstream.split("/", 1)[0].strip()
                if prefix and prefix.lower() not in _SKIP_PROVIDERS:
                    dep_provider = prefix
            if not dep_provider:
                raw_dep_provider = str(info.get("litellm_provider") or "").strip()
                if raw_dep_provider and raw_dep_provider.lower() not in _SKIP_PROVIDERS:
                    dep_provider = raw_dep_provider
            dep_group = str(dep.get("model_name") or "").strip()
            break

    effective_provider = custom_provider or dep_provider or ""
    served_model = (
        _qualify_served_model(provider_resp_model, effective_provider)
        or _qualify_served_model(dep_upstream, effective_provider)
        or _qualify_served_model(litellm_model_name, effective_provider)
        or _qualify_served_model(resp_model, effective_provider)
    )
    served_provider: str | None = None
    if served_model and "/" in served_model:
        prefix = served_model.split("/", 1)[0].strip()
        if prefix and prefix.lower() not in _SKIP_PROVIDERS:
            served_provider = prefix
    if not served_provider and effective_provider:
        served_provider = effective_provider

    effective_group = model_group or dep_group or None
    failover = bool(
        hp.get("is_fallback")
        or hp.get("fallback_used")
        or hp.get("attempted_fallbacks")
    ) or bool(
        requested_model
        and effective_group
        and bare_model(effective_group) != bare_model(requested_model)
    )
    return {
        "served_model": served_model,
        "served_provider": served_provider,
        "model_id": model_id or None,
        "model_group": effective_group,
        "failover": failover,
    }


def response_model(response: Any) -> str | None:
    """The model the upstream says served the call. A streamed response assembled by LiteLLM
    carries the requested alias in `.model`; the upstream's value is in the hidden params."""
    hp = getattr(response, "_hidden_params", None)
    if isinstance(hp, Mapping) and hp.get("provider_response_model"):
        return str(hp["provider_response_model"])
    m = getattr(response, "model", None)
    if m is None and isinstance(response, Mapping):
        m = response.get("model")
    return str(m) if m else None


def is_empty_completion(response: Any) -> bool:
    """Zero completion tokens with finish_reason stop: an error for routing purposes (PRD 7.3)."""
    u = usage_dict(response)
    if int(u.get("completion_tokens") or 0) != 0:
        return False
    choices = getattr(response, "choices", None)
    if choices is None and isinstance(response, Mapping):
        choices = response.get("choices")
    if not choices:
        return True
    first = choices[0]
    fr = (
        first.get("finish_reason")
        if isinstance(first, Mapping)
        else getattr(first, "finish_reason", None)
    )
    return fr in (None, "stop")


def _unwrap_classifier(obj: Any, depth: int = 0) -> Any:
    """Find the object with a `classify()` method inside Router.complexity_routers[...].

    In 1.102 the map holds a list of TaggedPreRoutingStrategy wrappers per deployment; the
    ComplexityRouter sits one attribute below. Search shallowly and stop at the first match.
    """
    if obj is None or depth > 2:
        return None
    if isinstance(obj, (list, tuple)):
        for item in obj:
            hit = _unwrap_classifier(item, depth)
            if hit is not None:
                return hit
        return None
    if callable(getattr(obj, "classify", None)):
        return obj
    # Wrappers may be NamedTuples or slotted objects (no __dict__): walk public attributes.
    names = list(getattr(type(obj), "_fields", ())) or [
        n for n in dir(obj) if not n.startswith("_")
    ]
    for name in names:
        try:
            value = getattr(obj, name)
        except Exception:
            continue
        if (
            value is None
            or isinstance(value, (str, int, float, bool, dict, bytes))
            or callable(value)
            and not hasattr(value, "classify")
        ):
            continue
        hit = _unwrap_classifier(value, depth + 1)
        if hit is not None:
            return hit
    return None


# A Gemini generateContent call rejects maxOutputTokens above 65536. The gateway
# sizes litellm/default from the primary catalog (131072). LiteLLM then replays
# that same request onto a Gemini fallback. Cap to the tightest output limit in
# the routed alias and its reachable fallbacks before the first attempt, so every
# rung can accept a request sized for the primary. A Gemini deployment with no
# declared limit still uses this ceiling. Other providers use only their declared
# limit.
GEMINI_OUTPUT_TOKEN_CAP = 65536
_OUTPUT_TOKEN_FIELDS = (
    "max_tokens",
    "max_completion_tokens",
    "max_output_tokens",
    "maxOutputTokens",
)
_ACCOUNT_TEXT_RE = re.compile(
    r"\baccount\b[^.\n]{0,80}\bsuspended\b|\bsuspended\b[^.\n]{0,80}\baccount\b|"
    r"(?:monthly\s+)?spend(?:ing)?\s+limit|\bunpaid invoice\b|\bfailure to pay\b|"
    r"\bpayment required\b|\binsufficient (?:credits|funds|balance)\b",
    re.IGNORECASE,
)
_HTTP_412_RE = re.compile(
    r"(?:^|\bhttp\s*)412\b|\b(?:error|status|code|http)\W{0,12}412\b|"
    r"""["'](?:status|code)["']\s*:\s*["']?412\b""",
    re.IGNORECASE,
)
# Match `openai-compatible` before `openai` so the word boundary at `-` never
# falsely extracts `openai` from `openai-compatible`.
_PROVIDER_RE = re.compile(
    r"\b(openai-compatible|fireworks_ai|fireworks|vertex_ai|vertex|anthropic|"
    r"openai|gemini|xai|azure_ai|azure|groq|together|deepseek|bedrock|cohere|"
    r"mistral|openrouter|perplexity|google)\b",
    re.IGNORECASE,
)
# The gateway's own proxy alias is not the upstream provider account that answered.
_SKIP_PROVIDERS = frozenset({"litellm", "openai-compatible", "unknown"})


def _positive_int(value: object) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int) and value > 0:
        return value
    if isinstance(value, float) and value.is_integer() and value > 0:
        return int(value)
    return None


def _provider_label(*candidates: object) -> str:
    """Short provider id from the first candidate that names one. Never raw text."""
    for raw in candidates:
        for match in _PROVIDER_RE.finditer(str(raw or "")):
            token = match.group(1).lower()
            if token in _SKIP_PROVIDERS:
                continue
            token = token.removesuffix("_ai")
            if token == "google":
                token = "gemini"
            if token not in _SKIP_PROVIDERS:
                return token
    return ""


def provider_account_message(provider: str) -> str:
    if provider:
        return f"The {provider} provider account is suspended or over its limit."
    return "The provider account is suspended or over its limit."


def is_provider_account_problem(status: object, message: object) -> bool:
    """HTTP 412, or a suspended-account / billing answer. Not a schema rejection."""
    text = message if isinstance(message, str) else ""
    is_412 = isinstance(status, int) and not isinstance(status, bool) and status == 412
    if is_412 or _HTTP_412_RE.search(text):
        return True
    return bool(_ACCOUNT_TEXT_RE.search(text))


def apply_provider_account_error(
    exc: BaseException, model: object = None
) -> str | None:
    """Rewrite a provider account failure in place. The raw body is not kept."""
    status = getattr(exc, "status_code", None)
    if not isinstance(status, int) or isinstance(status, bool):
        status = getattr(exc, "status", None)
    if not isinstance(status, int) or isinstance(status, bool):
        status = None
    message = getattr(exc, "message", None)
    if not isinstance(message, str) or not message:
        message = str(exc)
    if not is_provider_account_problem(status, message):
        return None
    text = provider_account_message(
        _provider_label(
            getattr(exc, "llm_provider", None),
            getattr(exc, "model", None),
            model,
            message,
        )
    )
    try:
        exc.message = text  # type: ignore[attr-defined]
        args = getattr(exc, "args", ())
        if args:
            exc.args = (text, *args[1:])
    except Exception:
        return None
    return text


def deployment_output_limit(dep: Mapping[str, Any]) -> int | None:
    if not isinstance(dep, Mapping):
        return None
    info = dep.get("model_info")
    info = info if isinstance(info, Mapping) else {}
    declared = _positive_int(info.get("max_output_tokens"))
    if declared is None:
        declared = _positive_int(info.get("max_tokens"))
    params = dep.get("litellm_params")
    params = params if isinstance(params, Mapping) else {}
    upstream = str(params.get("model") or "")
    name = str(dep.get("model_name") or "")
    gemini = "gemini" in upstream.lower() or "gemini" in name.lower()
    if gemini:
        if declared:
            return min(declared, GEMINI_OUTPUT_TOKEN_CAP)
        return GEMINI_OUTPUT_TOKEN_CAP
    return declared


def _fallback_names(alias: str, fallbacks: object) -> list[str]:
    """Return the alias and all reachable fallback aliases (BFS, cycle-safe)."""
    names: list[str] = []
    seen: set[str] = set()
    queue: list[str] = []

    def enqueue(name: object) -> None:
        if not isinstance(name, str) or not name:
            return
        bare = bare_model(name)
        if not bare or bare in seen:
            return
        seen.add(bare)
        names.append(bare)
        queue.append(bare)

    items: object = fallbacks
    if isinstance(items, Mapping):
        items = [items]
    mappings = (
        [item for item in items if isinstance(item, Mapping)]
        if isinstance(items, list)
        else []
    )

    enqueue(alias)
    while queue:
        current = queue.pop(0)
        for item in mappings:
            for key, rungs in item.items():
                if not isinstance(key, str) or not isinstance(rungs, list):
                    continue
                if key == current or bare_model(key) == current:
                    for rung in rungs:
                        enqueue(rung)
    return names


def chain_output_cap(alias: str, model_list: object, fallbacks: object) -> int | None:
    names = set(_fallback_names(alias, fallbacks))
    if not names:
        return None
    limits: list[int] = []
    for dep in model_list or []:
        if not isinstance(dep, Mapping):
            continue
        dep_name = dep.get("model_name")
        if not isinstance(dep_name, str) or bare_model(dep_name) not in names:
            continue
        limit = deployment_output_limit(dep)
        if limit:
            limits.append(limit)
    return min(limits) if limits else None


def cap_request_output_tokens(
    data: dict, model_list: object, fallbacks: object
) -> int | None:
    """Lower output-token fields to the chain cap. Returns the cap when lowered."""
    if not isinstance(data, dict):
        return None
    cap = chain_output_cap(str(data.get("model") or ""), model_list, fallbacks)
    if not cap:
        return None
    lowered = False
    for field in _OUTPUT_TOKEN_FIELDS:
        current = _positive_int(data.get(field))
        if current is not None and current > cap:
            data[field] = cap
            lowered = True
    config = data.get("generationConfig")
    if isinstance(config, dict):
        for field in ("maxOutputTokens", "max_output_tokens"):
            current = _positive_int(config.get(field))
            if current is not None and current > cap:
                config[field] = cap
                lowered = True
    if lowered:
        add_tags(data, [f"output_capped:{cap}"])
    return cap if lowered else None


# --------------------------------------------------------------------------- the hook


class AxleRouterHook(CustomLogger):
    """LiteLLM CustomLogger implementing the Axle routing rules."""

    def __init__(
        self,
        config: RouterConfig | None = None,
        tool_safe: Callable[[str], bool | None] | None = None,
        prices: Callable[[str], Mapping[str, float] | None] | None = None,
        shadow_classifier: Callable[[str], str | None] | None = None,
        model_list: Callable[[], list] | None = None,
        fallbacks: Callable[[], list] | None = None,
    ) -> None:
        super().__init__()
        self.config = config or RouterConfig()
        self._tool_safe = tool_safe or self._proxy_tool_safe
        self._prices = prices or self._proxy_prices
        self._shadow = shadow_classifier or self._proxy_shadow_classify
        self._model_list = model_list or self._proxy_model_list
        self._fallbacks = fallbacks or self._proxy_fallbacks

    # ---- lookups against the running proxy (overridable in tests)

    @staticmethod
    def _deployments(alias: str) -> list:
        try:
            from litellm.proxy.proxy_server import llm_router  # type: ignore
        except Exception:
            return []
        if llm_router is None:
            return []
        try:
            return llm_router.get_model_list(model_name=alias) or []
        except Exception:
            return []

    @staticmethod
    def _proxy_model_list() -> list:
        try:
            from litellm.proxy.proxy_server import llm_router  # type: ignore
        except Exception:
            return []
        return list(getattr(llm_router, "model_list", None) or [])

    @staticmethod
    def _proxy_fallbacks() -> list:
        try:
            from litellm.proxy.proxy_server import llm_router  # type: ignore
        except Exception:
            return []
        if llm_router is None:
            return []
        found = getattr(llm_router, "fallbacks", None) or []
        return list(found) if isinstance(found, list) else []

    def _proxy_tool_safe(self, alias: str) -> bool | None:
        deps = self._deployments(alias)
        if not deps:
            return None
        flags = [bool((d.get("model_info") or {}).get("bw_tool_safe")) for d in deps]
        return all(flags)

    def _proxy_prices(self, alias: str) -> Mapping[str, float] | None:
        deps = self._deployments(alias)
        if not deps:
            return None
        info = deps[0].get("model_info") or {}
        return {k: info[k] for k in PRICE_KEYS if info.get(k) is not None}

    def _proxy_shadow_classify(self, ask: str) -> str | None:
        """Ask the proxy's own ComplexityRouter for the `auto` entry (Router.complexity_routers)."""
        try:
            from litellm.proxy.proxy_server import llm_router  # type: ignore

            # Router.complexity_routers: model_name -> list of ComplexityRouter (one per deployment)
            routers = getattr(llm_router, "complexity_routers", None) or {}
            found = routers.get(self.config.auto_alias) or (
                next(iter(routers.values())) if routers else None
            )
            cr = _unwrap_classifier(found)
            if cr is None:
                return None
            tier, _score, _signals = cr.classify(ask)
            name = (
                getattr(tier, "value", None) or getattr(tier, "name", None) or str(tier)
            )
            return str(name).lower()
        except Exception as exc:  # pragma: no cover - depends on the image
            log.debug("shadow classify unavailable: %s", exc)
            return None

    # ---- posture and clamps

    def bounds(self, key: Any) -> tuple[str | None, str | None, list[str]]:
        """(ceiling, floor, tags) from the key's posture and budget pressure."""
        c = self.config
        posture = str(key_metadata(key).get("posture") or c.default_posture)
        if posture not in POSTURES:
            posture = c.default_posture
        ceiling: str | None = None
        floor: str | None = None
        tags = [f"posture:{posture}"]
        if posture == "off":
            ceiling = floor = c.baseline_tier
        elif posture == "economy":
            ceiling = c.baseline_tier
        elif posture == "performance":
            floor = c.baseline_tier
        pressure = budget_pressure(key)
        if pressure is not None and pressure * 100 >= c.budget_clamp_pct:
            ceiling = (
                c.baseline_tier
                if ceiling is None
                else c.tiers[min(c.tier_index(ceiling), c.tier_index(c.baseline_tier))]
            )
            if floor is not None and c.tier_index(floor) > c.tier_index(ceiling):
                floor = ceiling
            tags.append("budget_clamp:true")
        return ceiling, floor, tags

    def _tier_shadow_tier(
        self, ceiling: str | None, floor: str | None, tier: str | None
    ) -> str | None:
        if tier is None or tier not in self.config.tiers:
            return None
        return self.config.clamp(tier, ceiling, floor)

    # ---- LiteLLM hooks

    async def async_pre_call_hook(
        self, user_api_key_dict: Any, cache: Any, data: dict, call_type: str
    ) -> Any:  # type: ignore[override]
        ensure_attribution(data, user_api_key_dict)
        if call_type not in COMPLETION_CALL_TYPES:
            return None
        c = self.config
        tags = [f"router:{ROUTER_VERSION}", f"router_mode:{c.mode}"]
        tools = has_tools(data)
        tags.append(f"has_tools:{'true' if tools else 'false'}")
        if last_is_tool_result(data):
            tags.append("tool_result_turn:true")
        ceiling, floor, ptags = self.bounds(user_api_key_dict)
        tags.extend(ptags)
        requested = data.get("model")
        sid = session_id(data)

        # An explicit max call is never rewritten and never reached by climbing a tier.
        if is_opt_in_alias(str(requested or "")):
            add_tags(data, [*tags, f"tier:{bare_model(requested)}", "opt_in:explicit"])
            self._cap_output(data)
            return None

        if c.mode == "off":
            add_tags(data, tags)
            self._cap_output(data)
            return None

        if c.mode == "shadow":
            ask = newest_human_ask(data.get("messages"))
            tier = self._shadow(ask) if ask else None
            bounded = self._tier_shadow_tier(ceiling, floor, tier)
            tags.append(f"route_shadow:{bounded or 'unavailable'}")
            if bounded and tools and self._tool_safe(bounded) is False:
                tags.append(f"route_shadow_toolsafe:{c.baseline_tier}")
            add_tags(data, tags)
            self._cap_output(data)
            return None

        # live
        arm = holdback_arm(sid, c.holdback_pct)
        tags.append(f"arm:{arm}")
        if requested == c.auto_alias:
            if arm == "holdback":
                data["model"] = c.baseline_tier
                tags.append("route_reason:holdback")
            elif ceiling is not None and ceiling == floor:
                data["model"] = ceiling
                tags.append("route_reason:posture_pin")
            elif tools:
                # The router cannot see tool safety; send tool turns to a router whose pools are
                # all tool-safe, or to the baseline tier when no such router is configured.
                data["model"] = c.tools_alias or c.baseline_tier
                tags.append("route_reason:tool_safety")
            else:
                tags.append("route_reason:router")
            if ceiling is not None and ceiling != floor:
                tags.append(f"route_ceiling:{ceiling}")
            if floor is not None and ceiling != floor:
                tags.append(f"route_floor:{floor}")
        elif requested in c.tiers:
            # An explicit tier alias (a pack lane, or a previous rewrite): enforce tool safety and clamps.
            target = c.clamp(str(requested), ceiling, floor)
            if tools and self._tool_safe(target) is False:
                target = c.baseline_tier
                tags.append("route_reason:tool_safety")
            if target != requested:
                data["model"] = target
                tags.append(f"route_rewritten_from:{requested}")
        if is_opt_in_alias(str(data.get("model") or "")) and not is_opt_in_alias(
            str(requested or "")
        ):
            data["model"] = requested
            tags.append("opt_in:refused")
        add_tags(data, tags)
        # Compute output cap AFTER any route rewrite so it follows the routed alias's chain.
        self._cap_output(data)
        return None

    def _cap_output(self, data: dict) -> None:
        """Lower output tokens to the chain that `data["model"]` names now."""
        try:
            cap_request_output_tokens(data, self._model_list(), self._fallbacks())
        except Exception as exc:
            log.warning("axle_router: output cap skipped: %s", type(exc).__name__)

    async def async_post_call_success_hook(
        self, data: dict, user_api_key_dict: Any, response: Any
    ) -> Any:  # type: ignore[override]
        c = self.config
        usage = usage_dict(response)
        tags: list[str] = []
        if usage:
            cf = self._prices(c.cf_tier)
            base = self._prices(c.baseline_tier)
            if cf:
                tags.append(f"cf_tier:{c.cf_tier}")
                tags.append(f"cf_spend_usd:{price(usage, cf):.6f}")
            if base:
                tags.append(f"baseline_spend_usd:{price(usage, base):.6f}")
        if is_empty_completion(response):
            tags.append("route_empty:true")
            log.warning(
                "axle_router: empty completion (zero output tokens, finish_reason=stop) model=%s",
                data.get("model"),
            )
        if tags:
            add_tags(data, tags)
        try:  # best effort: surface the decision and served-model provenance to the caller
            hp = getattr(response, "_hidden_params", None)
            if isinstance(hp, dict):
                headers = hp.setdefault("additional_headers", {})
                if isinstance(headers, dict):
                    headers["x-axle-route-model"] = str(data.get("model", ""))
                    headers["x-axle-router-mode"] = c.mode
                    prov = served_provenance(data, response, self._model_list())
                    if prov["served_model"]:
                        headers["x-axle-served-model"] = prov["served_model"]
                    if prov["served_provider"]:
                        headers["x-axle-served-provider"] = prov["served_provider"]
                    if prov["model_id"]:
                        headers["x-axle-model-id"] = prov["model_id"]
                    if prov["model_group"]:
                        headers["x-axle-model-group"] = prov["model_group"]
                    if prov["failover"]:
                        headers["x-axle-failover"] = "true"
        except Exception:  # pragma: no cover
            pass
        return response

    def reprice(self, kwargs: dict, result: Any) -> None:
        """Re-price a call to an upstream router alias at the served model's catalog prices.

        Runs from LiteLLM's logging hook, after LiteLLM priced the call and before the spend
        writers read `standard_logging_object.response_cost` (key and team counters) and
        `response_cost` (SpendLogs). The SpendLogs model becomes the served model's catalog
        upstream, so spend by model shows what actually ran. Fail-open: on any surprise the
        call keeps LiteLLM's own cost.
        """
        c = self.config
        if not c.reprice_aliases or not isinstance(kwargs, dict):
            return
        sl = kwargs.get("standard_logging_object")
        sl = sl if isinstance(sl, dict) else None
        lp_md = (kwargs.get("litellm_params") or {}).get("metadata") or {}
        group = (
            (sl or {}).get("model_group")
            or lp_md.get("model_group")
            or kwargs.get("model")
        )
        if group not in c.reprice_aliases:
            return
        response = (
            kwargs.get("async_complete_streaming_response")
            or kwargs.get("complete_streaming_response")
            or result
        )
        served = short_model_name(response_model(response))
        usage = usage_dict(response)
        if not served or not usage:
            return
        models = self._model_list()
        index = served_price_index(models, skip_aliases=c.reprice_aliases)
        tags = [f"served_model:{served}"]
        hit = index.get(served)
        if hit is None and c.reprice_fallback_alias:
            fallback = next(
                (
                    d
                    for d in models
                    if isinstance(d, Mapping)
                    and d.get("model_name") == c.reprice_fallback_alias
                ),
                None,
            )
            if fallback is not None:
                fb_short = short_model_name(
                    (fallback.get("litellm_params") or {}).get("model")
                )
                hit = index.get(fb_short)
            tags.append("served_model_unpriced:true")
            log.warning(
                "axle_router: served model %s has no catalog price; priced at %s",
                served,
                c.reprice_fallback_alias,
            )
        elif hit is None:
            tags.append("served_model_unpriced:true")
            log.warning(
                "axle_router: served model %s has no catalog price; keeping LiteLLM's cost",
                served,
            )
        if hit is not None:
            upstream, prices = hit
            cost = price(usage, prices)
            kwargs["response_cost"] = cost
            if sl is not None:
                sl["response_cost"] = cost
            if index.get(served) is not None:
                # The router alias is reached through a generic provider (openai/auto); log the
                # served model under its catalog upstream and provider, like a direct call.
                provider = upstream.split("/", 1)[0] if "/" in upstream else None
                if sl is not None:
                    sl["model"] = upstream
                    if provider:
                        sl["custom_llm_provider"] = provider
                if provider:
                    kwargs["custom_llm_provider"] = provider
        if sl is not None:
            existing = sl.get("request_tags")
            if isinstance(existing, list):
                sl["request_tags"] = existing + [t for t in tags if t not in existing]
        if isinstance(lp_md, dict):
            add_tags({"metadata": lp_md}, tags)

    async def async_logging_hook(
        self, kwargs: dict, result: Any, call_type: str
    ) -> tuple[dict, Any]:  # type: ignore[override]
        try:
            self.reprice(kwargs, result)
        except Exception as exc:  # never block the spend writers
            log.warning("axle_router: reprice failed: %s", type(exc).__name__)
        return kwargs, result

    async def async_post_call_failure_hook(
        self,
        request_data: dict,
        original_exception: Exception,
        user_api_key_dict: Any,
        traceback_str: str | None = None,
    ) -> Any:  # type: ignore[override]
        try:
            requested = (
                request_data.get("model") if isinstance(request_data, dict) else None
            )
            apply_provider_account_error(original_exception, requested)
        except Exception as exc:
            log.warning(
                "axle_router: account error rewrite skipped: %s",
                type(exc).__name__,
            )
        reason = type(original_exception).__name__
        add_tags(request_data, [f"route_failed:{reason}"])
        log.warning(
            "axle_router: upstream failure model=%s reason=%s",
            request_data.get("model"),
            reason,
        )
        return None


# The proxy loads `axle_router.instance` from litellm_settings.callbacks.
instance = AxleRouterHook() if os.environ.get("ROUTER_MODE") is not None else None
if instance is None:
    # Importing without ROUTER_MODE (tests, tooling) must not fail; the proxy always sets it.
    instance = AxleRouterHook(RouterConfig({"ROUTER_MODE": "off"}))
