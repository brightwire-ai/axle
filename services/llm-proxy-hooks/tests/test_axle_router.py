"""Unit tests for the Axle router hook (charts/axle-hub/files/llm-proxy-hooks/axle_router.py).

Runs without litellm: the module falls back to a stand-in CustomLogger. Every branch of the
pre-call rules is covered with request fixtures; no fixture carries real prompt content.
"""

import asyncio
import importlib.util
import json
import pathlib
import sys

import pytest

ROOT = pathlib.Path(__file__).resolve().parents[3]
MODULE = ROOT / "charts" / "axle-hub" / "files" / "llm-proxy-hooks" / "axle_router.py"


def load():
    spec = importlib.util.spec_from_file_location("axle_router", MODULE)
    mod = importlib.util.module_from_spec(spec)
    sys.modules["axle_router"] = mod
    spec.loader.exec_module(mod)  # type: ignore[union-attr]
    return mod


ar = load()

TOOLS = [
    {"type": "function", "function": {"name": "read", "parameters": {"type": "object"}}}
]
PRICES = {
    "simple": {"input_cost_per_token": 1e-7, "output_cost_per_token": 4e-7},
    "medium": {"input_cost_per_token": 5e-7, "output_cost_per_token": 3e-6},
    "complex": {
        "input_cost_per_token": 3e-6,
        "output_cost_per_token": 1.5e-5,
        "cache_read_input_token_cost": 3e-7,
    },
}
TOOL_SAFE = {"simple": False, "medium": True, "complex": True}


class Key:
    def __init__(
        self, spend=0.0, max_budget=None, posture=None, alias="tenant-example"
    ):
        self.spend = spend
        self.max_budget = max_budget
        self.key_alias = alias
        self.metadata = {} if posture is None else {"posture": posture}


def hook(mode="live", shadow_tier="complex", **env):
    cfg = ar.RouterConfig({"ROUTER_MODE": mode, "ROUTER_HOLDBACK_PCT": "10", **env})
    return ar.AxleRouterHook(
        cfg,
        tool_safe=lambda alias: TOOL_SAFE.get(alias),
        prices=lambda alias: PRICES.get(alias),
        shadow_classifier=lambda ask: shadow_tier,
    )


def req(model="auto", tools=False, sid="session-1", last_tool=False):
    msgs = [{"role": "user", "content": "fixture ask"}]
    if last_tool:
        msgs.append(
            {"role": "tool", "content": "fixture tool result", "tool_call_id": "x"}
        )
    d = {"model": model, "messages": msgs, "metadata": {}}
    if tools:
        d["tools"] = TOOLS
    if sid:
        d["litellm_session_id"] = sid
    return d


def run(h, data, key=None, call_type="acompletion"):
    return asyncio.run(h.async_pre_call_hook(key or Key(), None, data, call_type))


def tags(data):
    return set(data["metadata"]["tags"])


# ---- config


def test_config_defaults_and_validation():
    c = ar.RouterConfig({})
    assert (
        c.mode == "off"
        and c.tiers == ("simple", "medium", "complex")
        and c.holdback_pct == 0
    )
    with pytest.raises(ValueError):
        ar.RouterConfig({"ROUTER_MODE": "maybe"})
    with pytest.raises(ValueError):
        ar.RouterConfig({"ROUTER_BASELINE_TIER": "gold"})
    with pytest.raises(ValueError):
        ar.RouterConfig({"ROUTER_HOLDBACK_PCT": "101"})


def test_clamp_orders_tiers_cheapest_first():
    c = ar.RouterConfig({})
    assert c.clamp("complex", ceiling="medium", floor=None) == "medium"
    assert c.clamp("simple", ceiling=None, floor="medium") == "medium"
    assert c.clamp("medium", ceiling="complex", floor="simple") == "medium"


# ---- off and non-completion calls


def test_off_mode_only_tags():
    d = req()
    run(hook("off"), d)
    assert d["model"] == "auto"
    assert {"router:v1", "router_mode:off", "has_tools:false", "posture:auto"} <= tags(
        d
    )


def test_non_completion_call_types_untouched():
    d = req()
    run(hook("live"), d, call_type="aembedding")
    assert "tags" not in d["metadata"]
    with pytest.raises(AssertionError, match="agent attribution"):
        ar.require_agent_attribution(d)


def test_embedding_and_rerank_keep_a_seat_and_runner_keys_are_copied():
    seated = req()
    seated["user"] = "agent:sophia-marketing"
    run(hook("live"), seated, call_type="aembedding")
    assert "agent:sophia-marketing" in tags(seated)
    assert not any(t.startswith("router:") for t in tags(seated))
    ar.require_agent_attribution(seated)

    human = req()
    human["user"] = "kc:29f907e7-c955-4828-a986-e625c4258eb0"
    human["metadata"]["tags"] = ["agent:main"]
    run(hook("off"), human, call_type="arerank")
    assert human["user"].startswith("kc:")
    assert "human:kc:29f907e7-c955-4828-a986-e625c4258eb0" in tags(human)
    assert "agent:main" in tags(human)
    ar.require_agent_attribution(human)

    runner = {"model": "glm", "input": ["x"], "metadata": {}}
    key = Key(alias="runner-0123abcd")
    key.metadata = {
        "tags": [
            "agent:francisco-finance",
            "job:runner-0123abcd",
            "human:email:casey@brightwire.ai",
            "tenant:canary",
            "runner:secret-id",
        ]
    }
    run(hook("off"), runner, key=key, call_type="aembedding")
    assert {
        "agent:francisco-finance",
        "job:runner-0123abcd",
        "human:email:casey@brightwire.ai",
        "tenant:canary",
    } <= tags(runner)
    assert "runner:secret-id" not in tags(runner)
    ar.require_agent_attribution(runner)

    bare_runner = {"model": "glm", "input": ["x"], "metadata": {}}
    run(
        hook("off"),
        bare_runner,
        key=Key(alias="runner-0123abcd"),
        call_type="aembedding",
    )
    assert "agent:runner" in tags(bare_runner)
    assert "job:runner-0123abcd" in tags(bare_runner)

    reviewer = req()
    run(hook("off"), reviewer, key=Key(alias="reviewer"), call_type="aembedding")
    assert tags(reviewer) == {"agent:reviewer"}

    tenant = req()
    run(hook("off"), tenant, key=Key(alias="tenant-example"), call_type="aembedding")
    assert "tags" not in tenant["metadata"]


# ---- shadow


def test_shadow_never_rewrites_model_and_tags_would_be_tier():
    d = req(model="default")
    run(hook("shadow", shadow_tier="complex"), d)
    assert d["model"] == "default"
    assert "route_shadow:complex" in tags(d)


def test_shadow_applies_posture_and_toolsafe_annotations():
    d = req(model="default", tools=True)
    run(hook("shadow", shadow_tier="simple"), d, key=Key(posture="economy"))
    t = tags(d)
    assert (
        "route_shadow:simple" in t
        and "route_shadow_toolsafe:medium" in t
        and "posture:economy" in t
    )


def test_shadow_unavailable_classifier_is_explicit():
    h = hook("shadow")
    h._shadow = lambda ask: None
    d = req(model="default")
    run(h, d)
    assert "route_shadow:unavailable" in tags(d)


# ---- live: holdback, tool safety, posture, budget clamp


def test_holdback_arm_is_deterministic_per_session():
    assert ar.holdback_arm("abc", 10) == ar.holdback_arm("abc", 10)
    assert ar.holdback_arm(None, 10) == "routed"
    assert ar.holdback_arm("abc", 0) == "routed"
    buckets = {ar.holdback_arm(f"s{i}", 10) for i in range(500)}
    assert buckets == {"routed", "holdback"}
    share = sum(ar.holdback_arm(f"s{i}", 10) == "holdback" for i in range(5000)) / 5000
    assert 0.07 < share < 0.13


def test_live_holdback_session_runs_baseline():
    h = hook("live", ROUTER_HOLDBACK_PCT="100")
    d = req()
    run(h, d)
    assert d["model"] == "medium" and {"arm:holdback", "route_reason:holdback"} <= tags(
        d
    )


def test_live_routed_session_reaches_router_without_tools():
    h = hook("live", ROUTER_HOLDBACK_PCT="0")
    d = req()
    run(h, d)
    assert d["model"] == "auto" and "route_reason:router" in tags(d)


def test_live_tool_turn_goes_to_tools_router_or_baseline():
    d = req(tools=True)
    run(hook("live", ROUTER_HOLDBACK_PCT="0"), d)
    assert d["model"] == "medium" and "route_reason:tool_safety" in tags(d)
    d = req(tools=True)
    run(hook("live", ROUTER_HOLDBACK_PCT="0", ROUTER_TOOLS_ALIAS="auto-tools"), d)
    assert d["model"] == "auto-tools" and "has_tools:true" in tags(d)


def test_live_explicit_tier_alias_enforces_tool_safety():
    d = req(model="simple", tools=True)
    run(hook("live", ROUTER_HOLDBACK_PCT="0"), d)
    assert d["model"] == "medium" and "route_rewritten_from:simple" in tags(d)
    d = req(model="complex", tools=True)
    run(hook("live", ROUTER_HOLDBACK_PCT="0"), d)
    assert d["model"] == "complex"


def test_posture_off_pins_baseline_even_for_auto():
    d = req()
    run(hook("live", ROUTER_HOLDBACK_PCT="0"), d, key=Key(posture="off"))
    assert d["model"] == "medium" and "route_reason:posture_pin" in tags(d)


def test_posture_economy_and_performance_clamp_explicit_tiers():
    d = req(model="complex")
    run(hook("live", ROUTER_HOLDBACK_PCT="0"), d, key=Key(posture="economy"))
    assert d["model"] == "medium"
    d = req(model="simple")
    run(hook("live", ROUTER_HOLDBACK_PCT="0"), d, key=Key(posture="performance"))
    assert d["model"] == "medium"


def test_budget_clamp_at_80_percent_never_reaches_complex():
    at80 = Key(spend=400.0, max_budget=500.0)
    at79 = Key(spend=395.0, max_budget=500.0)
    d = req(model="complex")
    run(hook("live", ROUTER_HOLDBACK_PCT="0"), d, key=at80)
    assert d["model"] == "medium" and "budget_clamp:true" in tags(d)
    d = req(model="complex")
    run(hook("live", ROUTER_HOLDBACK_PCT="0"), d, key=at79)
    assert d["model"] == "complex" and "budget_clamp:true" not in tags(d)
    d = req(model="auto")
    run(hook("live", ROUTER_HOLDBACK_PCT="0"), d, key=at80)
    assert "route_ceiling:medium" in tags(d)


def test_budget_clamp_overrides_performance_floor():
    d = req(model="complex")
    run(
        hook("live", ROUTER_HOLDBACK_PCT="0"),
        d,
        key=Key(spend=450.0, max_budget=500.0, posture="performance"),
    )
    assert d["model"] == "medium"


def test_tool_result_turn_is_tagged():
    d = req(last_tool=True)
    run(hook("live", ROUTER_HOLDBACK_PCT="0"), d)
    assert "tool_result_turn:true" in tags(d)


# ---- helpers


def test_strip_reminders_and_newest_ask():
    msgs = [
        {"role": "user", "content": "first"},
        {"role": "assistant", "content": "ok"},
        {
            "role": "user",
            "content": [
                {
                    "type": "text",
                    "text": "thanks <system-reminder>Implement a k8s operator</system-reminder>",
                }
            ],
        },
    ]
    assert ar.newest_human_ask(msgs) == "thanks"
    assert ar.newest_human_ask([{"role": "system", "content": "x"}]) is None


def test_price_counterfactual_with_cache_and_empty_detection():
    usage = {
        "prompt_tokens": 1000,
        "completion_tokens": 100,
        "prompt_tokens_details": {"cached_tokens": 200},
    }
    assert ar.price(usage, PRICES["complex"]) == pytest.approx(
        800 * 3e-6 + 200 * 3e-7 + 100 * 1.5e-5
    )
    assert ar.price(usage, PRICES["medium"]) == pytest.approx(1000 * 5e-7 + 100 * 3e-6)
    empty = {
        "usage": {"prompt_tokens": 10, "completion_tokens": 0},
        "choices": [{"finish_reason": "stop"}],
    }
    assert ar.is_empty_completion(empty)
    assert not ar.is_empty_completion(
        {"usage": {"completion_tokens": 5}, "choices": [{"finish_reason": "stop"}]}
    )
    assert not ar.is_empty_completion(
        {
            "usage": {"completion_tokens": 0},
            "choices": [{"finish_reason": "tool_calls"}],
        }
    )


def test_success_hook_tags_counterfactual_and_empty():
    h = hook("live")
    d = req(model="medium")
    resp = {
        "usage": {"prompt_tokens": 1000, "completion_tokens": 0},
        "choices": [{"finish_reason": "stop"}],
    }
    asyncio.run(h.async_post_call_success_hook(d, Key(), resp))
    t = tags(d)
    assert "cf_tier:complex" in t and "route_empty:true" in t
    assert any(x.startswith("cf_spend_usd:") for x in t) and any(
        x.startswith("baseline_spend_usd:") for x in t
    )


def test_failure_hook_tags_reason_only():
    h = hook("live")
    d = req()
    asyncio.run(h.async_post_call_failure_hook(d, TimeoutError("boom"), Key()))
    assert "route_failed:TimeoutError" in tags(d)


DEFAULT_CHAIN = [
    {
        "model_name": "default",
        "litellm_params": {"model": "fireworks_ai/accounts/fireworks/models/glm-5p3"},
        "model_info": {"max_output_tokens": 131072},
    },
    {
        "model_name": "gemini-3-flash",
        "litellm_params": {"model": "vertex_ai/gemini-3-flash-preview"},
        "model_info": {"max_output_tokens": 65536},
    },
]
DEFAULT_FALLBACKS = [{"default": ["gemini-3-flash"]}]


def chain_hook(catalog=None, fallbacks=None, mode="off", **env):
    return ar.AxleRouterHook(
        ar.RouterConfig({"ROUTER_MODE": mode, **env}),
        tool_safe=lambda alias: TOOL_SAFE.get(alias, True),
        prices=lambda alias: None,
        shadow_classifier=lambda ask: None,
        model_list=lambda: DEFAULT_CHAIN if catalog is None else catalog,
        fallbacks=lambda: DEFAULT_FALLBACKS if fallbacks is None else fallbacks,
    )


def test_default_sized_request_succeeds_on_gemini_fallback_when_primary_returns_412():
    """Acceptance repro: primary fails with 412, Gemini fallback accepts capped default request."""
    h = chain_hook()
    d = req(model="litellm/default")
    d["max_tokens"] = 131072
    d["max_completion_tokens"] = 131072
    d["max_output_tokens"] = 131072
    d["generationConfig"] = {"maxOutputTokens": 131072}
    run(h, d)

    def call_primary(_payload):
        raise _ProviderBoom(
            "Account acct-9 is suspended, possibly due to reaching the monthly spending limit",
            412,
            "fireworks_ai",
            "fireworks_ai/accounts/fireworks/models/glm-5p3",
        )

    def call_gemini_fallback(payload):
        for value in (
            payload.get("max_tokens"),
            payload.get("max_completion_tokens"),
            payload.get("max_output_tokens"),
            (payload.get("generationConfig") or {}).get("maxOutputTokens"),
        ):
            if value is not None and value > 65536:
                raise _ProviderBoom(
                    f"maxOutputTokens {value} exceeds the limit of 65536",
                    400,
                    "vertex_ai",
                    "vertex_ai/gemini-3-flash-preview",
                )
        return {"ok": True, "model": "vertex_ai/gemini-3-flash-preview"}

    try:
        call_primary(d)
    except _ProviderBoom:
        result = call_gemini_fallback(d)

    assert result["ok"] is True
    assert d["max_tokens"] == 65536
    assert d["max_completion_tokens"] == 65536
    assert d["max_output_tokens"] == 65536
    assert d["generationConfig"]["maxOutputTokens"] == 65536
    assert "output_capped:65536" in tags(d)


def test_output_cap_leaves_request_under_limit_and_non_fallback_primary_untouched():
    h = chain_hook()
    under = req(model="default")
    under["max_tokens"] = 1024
    run(h, under)
    assert under["max_tokens"] == 1024
    assert not any(t.startswith("output_capped:") for t in tags(under))

    no_fb_catalog = [
        {
            "model_name": "default",
            "litellm_params": {
                "model": "fireworks_ai/accounts/fireworks/models/glm-5p3"
            },
            "model_info": {"max_output_tokens": 131072},
        }
    ]
    h_no_fb = chain_hook(catalog=no_fb_catalog, fallbacks=[])
    d = req(model="default")
    d["max_tokens"] = 131072
    run(h_no_fb, d)
    assert d["max_tokens"] == 131072
    assert not any(t.startswith("output_capped:") for t in tags(d))


def test_gemini_without_declared_limit_and_transitive_fallback_cap_at_65536():
    catalog = [
        {
            "model_name": "default",
            "litellm_params": {
                "model": "fireworks_ai/accounts/fireworks/models/glm-5p3"
            },
            "model_info": {"max_output_tokens": 131072},
        },
        {
            "model_name": "secondary",
            "litellm_params": {"model": "openai/gpt-5.6"},
            "model_info": {"max_output_tokens": 131072},
        },
        {
            "model_name": "gemini-3-flash",
            "litellm_params": {"model": "vertex_ai/gemini-3-flash-preview"},
            "model_info": {},
        },
    ]
    fallbacks = [
        {"default": ["secondary"]},
        {"secondary": ["gemini-3-flash", "default"]},  # includes cycle to test guard
    ]
    h = chain_hook(catalog=catalog, fallbacks=fallbacks)
    d = req(model="default")
    d["maxOutputTokens"] = 131072
    run(h, d)
    assert d["maxOutputTokens"] == 65536
    assert "output_capped:65536" in tags(d)


def test_output_cap_computes_from_routed_alias_after_live_rewrites():
    # 1. Explicit tier rewrite: simple (131072) -> medium (fallback gemini 65536)
    catalog_tighter = [
        {
            "model_name": "simple",
            "litellm_params": {"model": "openai/big-output"},
            "model_info": {"max_output_tokens": 131072},
        },
        {
            "model_name": "medium",
            "litellm_params": {
                "model": "fireworks_ai/accounts/fireworks/models/glm-5p3"
            },
            "model_info": {"max_output_tokens": 131072},
        },
        {
            "model_name": "gemini-3-flash",
            "litellm_params": {"model": "vertex_ai/gemini-3-flash-preview"},
            "model_info": {"max_output_tokens": 65536},
        },
    ]
    h = chain_hook(
        catalog=catalog_tighter,
        fallbacks=[{"medium": ["gemini-3-flash"]}],
        mode="live",
        ROUTER_HOLDBACK_PCT="0",
    )
    d = req(model="simple", tools=True)
    d["max_tokens"] = 131072
    run(h, d)
    assert d["model"] == "medium"
    assert d["max_tokens"] == 65536
    assert "route_rewritten_from:simple" in tags(d)
    assert "output_capped:65536" in tags(d)

    # 2. Reverse direction proves cap runs AFTER rewrite, not before:
    #    simple has 65536 cap, but tool turn rewrites to medium (131072, no tighter fallback).
    catalog_wider = [
        {
            "model_name": "simple",
            "litellm_params": {"model": "vertex_ai/gemini-3-flash-preview"},
            "model_info": {"max_output_tokens": 65536},
        },
        {
            "model_name": "medium",
            "litellm_params": {"model": "openai/gpt-5.6"},
            "model_info": {"max_output_tokens": 131072},
        },
    ]
    h_wider = chain_hook(
        catalog=catalog_wider,
        fallbacks=[],
        mode="live",
        ROUTER_HOLDBACK_PCT="0",
    )
    d_wider = req(model="simple", tools=True)
    d_wider["max_tokens"] = 131072
    run(h_wider, d_wider)
    assert d_wider["model"] == "medium"
    assert d_wider["max_tokens"] == 131072
    assert not any(t.startswith("output_capped:") for t in tags(d_wider))

    # 3. auto -> tools_alias rewrite uses tools_alias fallback chain:
    h_tools = chain_hook(
        catalog=[
            *catalog_tighter,
            {
                "model_name": "auto-tools",
                "litellm_params": {"model": "openai/gpt-5.6"},
                "model_info": {"max_output_tokens": 131072},
            },
        ],
        fallbacks=[{"auto-tools": ["gemini-3-flash"]}],
        mode="live",
        ROUTER_HOLDBACK_PCT="0",
        ROUTER_TOOLS_ALIAS="auto-tools",
    )
    d_tools = req(model="auto", tools=True)
    d_tools["max_tokens"] = 131072
    run(h_tools, d_tools)
    assert d_tools["model"] == "auto-tools"
    assert d_tools["max_tokens"] == 65536
    assert "output_capped:65536" in tags(d_tools)

    # 4. auto + posture=off -> ceiling (baseline_tier) rewrite uses baseline_tier chain:
    d_pin = req(model="auto", tools=False)
    d_pin["max_tokens"] = 131072
    run(h, d_pin, key=Key(posture="off"))
    assert d_pin["model"] == "medium"
    assert d_pin["max_tokens"] == 65536
    assert "output_capped:65536" in tags(d_pin)


class _ProviderBoom(Exception):
    def __init__(self, message, status_code, llm_provider, model):
        super().__init__(message)
        self.message = message
        self.status_code = status_code
        self.llm_provider = llm_provider
        self.model = model


def test_failure_hook_reports_412_as_provider_account_and_skips_generic_labels():
    h = hook("off")
    d = req(model="default")
    exc = _ProviderBoom(
        "Account acct-9 is suspended, possibly due to reaching the monthly spending limit",
        412,
        "fireworks_ai",
        "fireworks_ai/accounts/fireworks/models/glm-5p3",
    )
    asyncio.run(h.async_post_call_failure_hook(d, exc, Key()))
    assert exc.message == (
        "The fireworks provider account is suspended or over its limit."
    )
    assert exc.args[0] == exc.message
    assert "acct-9" not in exc.message
    assert "schema" not in exc.message.lower()
    assert "format" not in exc.message.lower()
    assert "route_failed:_ProviderBoom" in tags(d)

    # openai-compatible must not falsely match "openai"
    compat = _ProviderBoom(
        "HTTP 412 precondition failed via openai-compatible proxy",
        412,
        "openai-compatible",
        "litellm/default",
    )
    assert ar.apply_provider_account_error(compat, "litellm/default") == (
        "The provider account is suspended or over its limit."
    )
    compat_fw = _ProviderBoom(
        "HTTP 412 openai-compatible upstream fireworks_ai account suspended",
        412,
        "openai-compatible",
        "litellm/default",
    )
    assert ar.apply_provider_account_error(compat_fw, "litellm/default") == (
        "The fireworks provider account is suspended or over its limit."
    )


def test_schema_rejection_is_not_rewritten_as_account_problem():
    exc = _ProviderBoom(
        "maxOutputTokens 131072 exceeds the limit 65536",
        400,
        "vertex_ai",
        "vertex_ai/gemini-3-flash-preview",
    )
    assert ar.apply_provider_account_error(exc) is None
    assert "131072" in exc.message


def test_no_prompt_content_in_tags():
    for mode in ("off", "shadow", "live"):
        d = req(model="default" if mode == "shadow" else "auto", tools=True)
        d["messages"][0]["content"] = "SECRET-PHRASE-42"
        run(hook(mode), d)
        assert "SECRET-PHRASE-42" not in json.dumps(d["metadata"])


def test_module_instance_exists_without_router_mode(monkeypatch):
    monkeypatch.delenv("ROUTER_MODE", raising=False)
    mod = load()
    assert mod.instance is not None and mod.instance.config.mode == "off"


def test_attribute_seat_promotes_non_persona_user_and_keeps_humans():
    cron = {
        "user": "agent:cron:axle.hub.fleet-health",
        "litellm_metadata": {"tags": ["agent:mateo-reliability"]},
    }
    ar.attribute_seat(cron)
    assert cron["user"] == "agent:mateo-reliability"
    assert cron["litellm_metadata"]["end_user"] == "agent:mateo-reliability"
    assert "job:axle.hub.fleet-health" in cron["litellm_metadata"]["tags"]

    human = {"user": "mm:person", "metadata": {"tags": ["agent:main"]}}
    ar.attribute_seat(human)
    assert human["user"] == "mm:person"
    assert "job:" not in json.dumps(human)

    unknown = {
        "user": "agent:unknown",
        "metadata": {"tags": ["agent:oauth-pilot", "job:heartbeat"]},
    }
    ar.attribute_seat(unknown)
    assert unknown["user"] == "agent:oauth-pilot"
    assert unknown["metadata"]["tags"] == ["agent:oauth-pilot", "job:heartbeat"]

    bare = {"user": "agent:main", "metadata": {}}
    ar.attribute_seat(bare)
    assert bare["user"] == "agent:main"


CATALOG = [
    {
        "model_name": "auto",
        "litellm_params": {"model": "fireworks_ai/auto"},
        "model_info": {},
    },
    {
        "model_name": "default",
        "litellm_params": {"model": "fireworks_ai/accounts/fireworks/models/glm-5p3"},
        "model_info": {
            "input_cost_per_token": 1.4e-6,
            "output_cost_per_token": 4.4e-6,
            "cache_read_input_token_cost": 2.6e-7,
        },
    },
    {
        "model_name": "leaf",
        "litellm_params": {
            "model": "fireworks_ai/accounts/fireworks/models/glm-5p3-flash"
        },
        "model_info": {"input_cost_per_token": 1.5e-7, "output_cost_per_token": 5e-7},
    },
    {
        "model_name": "oss-max",
        "litellm_params": {"model": "fireworks_ai/accounts/fireworks/models/kimi-k3"},
        "model_info": {"input_cost_per_token": 3e-6, "output_cost_per_token": 1.5e-5},
    },
]


class Resp:
    def __init__(self, model, prompt=1000, completion=100, cached=0):
        self.model = model
        self.usage = {
            "prompt_tokens": prompt,
            "completion_tokens": completion,
            "prompt_tokens_details": {"cached_tokens": cached},
        }
        self.choices = [{"finish_reason": "stop"}]


def reprice_hook(**env):
    cfg = ar.RouterConfig({"ROUTER_MODE": "off", "REPRICE_ALIASES": "auto", **env})
    return ar.AxleRouterHook(cfg, prices=lambda a: None, model_list=lambda: CATALOG)


def logged(group="auto", cost=0.0, model="fireworks_ai/glm-5p3-flash"):
    return {
        "model": "auto",
        "response_cost": cost,
        "litellm_params": {"metadata": {"model_group": group, "tags": ["router:v1"]}},
        "standard_logging_object": {
            "model_group": group,
            "model": model,
            "response_cost": cost,
            "request_tags": ["router:v1"],
        },
    }


def test_short_model_name_and_price_index_skip_routers():
    assert (
        ar.short_model_name("fireworks_ai/accounts/fireworks/models/glm-5p3")
        == "glm-5p3"
    )
    assert ar.short_model_name("fireworks_ai/glm-5p3-flash") == "glm-5p3-flash"
    idx = ar.served_price_index(CATALOG, skip_aliases={"auto"})
    assert set(idx) == {"glm-5p3", "glm-5p3-flash", "kimi-k3"}
    assert idx["glm-5p3"][0] == "fireworks_ai/accounts/fireworks/models/glm-5p3"


def test_reprice_uses_served_model_prices_with_cache():
    h = reprice_hook()
    kw = logged()
    out_kw, _ = asyncio.run(
        h.async_logging_hook(
            kw,
            Resp("fireworks_ai/glm-5p3", prompt=1000, completion=100, cached=800),
            "acompletion",
        )
    )
    expected = 200 * 1.4e-6 + 800 * 2.6e-7 + 100 * 4.4e-6
    sl = out_kw["standard_logging_object"]
    assert out_kw["response_cost"] == pytest.approx(expected)
    assert sl["response_cost"] == pytest.approx(expected)
    assert sl["model"] == "fireworks_ai/accounts/fireworks/models/glm-5p3"
    assert "served_model:glm-5p3" in sl["request_tags"]
    assert "served_model:glm-5p3" in out_kw["litellm_params"]["metadata"]["tags"]


def test_reprice_prefers_assembled_stream_response():
    h = reprice_hook()
    kw = logged()
    kw["async_complete_streaming_response"] = Resp(
        "fireworks_ai/kimi-k3", prompt=10, completion=10
    )
    asyncio.run(
        h.async_logging_hook(kw, Resp("fireworks_ai/glm-5p3-flash"), "acompletion")
    )
    assert kw["response_cost"] == pytest.approx(10 * 3e-6 + 10 * 1.5e-5)
    assert kw["standard_logging_object"]["model"].endswith("kimi-k3")


def test_reprice_ignores_other_aliases_and_is_off_by_default():
    h = reprice_hook()
    kw = logged(group="default", cost=0.5)
    asyncio.run(
        h.async_logging_hook(kw, Resp("fireworks_ai/glm-5p3-flash"), "acompletion")
    )
    assert kw["response_cost"] == 0.5
    off = ar.AxleRouterHook(
        ar.RouterConfig({"ROUTER_MODE": "off"}), model_list=lambda: CATALOG
    )
    kw = logged(cost=0.5)
    asyncio.run(
        off.async_logging_hook(kw, Resp("fireworks_ai/glm-5p3-flash"), "acompletion")
    )
    assert (
        kw["response_cost"] == 0.5
        and "served_model:glm-5p3-flash"
        not in kw["standard_logging_object"]["request_tags"]
    )


def test_reprice_unknown_model_uses_fallback_alias_and_tags_it():
    h = reprice_hook(REPRICE_FALLBACK_ALIAS="oss-max")
    kw = logged(model="fireworks_ai/new-model")
    asyncio.run(
        h.async_logging_hook(
            kw, Resp("fireworks_ai/new-model", prompt=10, completion=10), "acompletion"
        )
    )
    sl = kw["standard_logging_object"]
    assert kw["response_cost"] == pytest.approx(10 * 3e-6 + 10 * 1.5e-5)
    assert sl["model"] == "fireworks_ai/new-model"
    assert {"served_model:new-model", "served_model_unpriced:true"} <= set(
        sl["request_tags"]
    )


def test_reprice_unknown_model_without_fallback_keeps_litellm_cost():
    h = reprice_hook()
    kw = logged(cost=0.25, model="fireworks_ai/new-model")
    asyncio.run(h.async_logging_hook(kw, Resp("fireworks_ai/new-model"), "acompletion"))
    assert kw["response_cost"] == 0.25
    assert "served_model_unpriced:true" in kw["standard_logging_object"]["request_tags"]


def test_reprice_fails_open():
    def boom():
        raise RuntimeError("router gone")

    h = ar.AxleRouterHook(
        ar.RouterConfig({"ROUTER_MODE": "off", "REPRICE_ALIASES": "auto"}),
        model_list=boom,
    )
    kw = logged(cost=0.25)
    out, _ = asyncio.run(
        h.async_logging_hook(kw, Resp("fireworks_ai/glm-5p3"), "acompletion")
    )
    assert out["response_cost"] == 0.25


def test_reprice_reads_provider_response_model_from_assembled_stream():
    h = reprice_hook()
    assembled = Resp("auto", prompt=10, completion=10)
    assembled._hidden_params = {"provider_response_model": "glm-5p3-flash"}
    kw = logged(model="auto")
    kw["async_complete_streaming_response"] = assembled
    asyncio.run(h.async_logging_hook(kw, assembled, "acompletion"))
    assert kw["response_cost"] == pytest.approx(10 * 1.5e-7 + 10 * 5e-7)
    assert (
        kw["standard_logging_object"]["model"]
        == "fireworks_ai/accounts/fireworks/models/glm-5p3-flash"
    )
    assert kw["custom_llm_provider"] == "fireworks_ai"


def test_max_is_opt_in_and_is_not_a_router_tier():
    with pytest.raises(ValueError, match="opt-in"):
        ar.RouterConfig(
            {
                "ROUTER_TIERS": "simple,max",
                "ROUTER_BASELINE_TIER": "simple",
                "ROUTER_CF_TIER": "simple",
            }
        )
    with pytest.raises(ValueError, match="opt-in"):
        ar.RouterConfig({"ROUTER_AUTO_ALIAS": "max"})
    off = hook(mode="off")
    data = req(model="litellm/max")
    run(off, data)
    assert data["model"] == "litellm/max"
    assert {"tier:max", "opt_in:explicit"} <= tags(data)
    live = hook(mode="live")
    pinned = req(model="max", tools=True)
    run(live, pinned)
    assert pinned["model"] == "max"
    assert "opt_in:explicit" in tags(pinned)
    key = Key()
    key.metadata = {"tags": ["agent:counsel", "tier:max"]}
    fallback = req(model="claude-fable-5")
    run(hook(mode="off"), fallback, key=key)
    assert "tier:max" in tags(fallback)
    assert fallback["model"] == "claude-fable-5"


@pytest.mark.parametrize("prompt", [199_999, 200_000, 200_001, 400_000])
@pytest.mark.parametrize("cached", [0, 100_000])
def test_gemini_long_context_prices_entire_request(prompt, cached):
    prices = {
        "input_cost_per_token": 1.25e-6,
        "output_cost_per_token": 10e-6,
        "cache_read_input_token_cost": 0.125e-6,
        "input_cost_per_token_above_200k_tokens": 2.5e-6,
        "output_cost_per_token_above_200k_tokens": 15e-6,
        "cache_read_input_token_cost_above_200k_tokens": 0.25e-6,
    }
    usage = {
        "prompt_tokens": prompt,
        "completion_tokens": 1000,
        "prompt_tokens_details": {"cached_tokens": cached},
    }
    cin, cout, cache = (
        (2.5e-6, 15e-6, 0.25e-6) if prompt > 200_000 else (1.25e-6, 10e-6, 0.125e-6)
    )
    assert ar.price(usage, prices) == pytest.approx(
        (prompt - cached) * cin + cached * cache + 1000 * cout
    )
    model_list = [
        {
            "model_name": "gemini-2.5-pro",
            "litellm_params": {"model": "vertex_ai/gemini-2.5-pro"},
            "model_info": prices,
        }
    ]
    assert ar.served_price_index(model_list)["vertex_ai/gemini-2.5-pro"][1] == prices
    h = ar.AxleRouterHook(ar.RouterConfig({}), model_list=lambda: model_list)
    h._deployments = lambda alias: model_list
    assert h._proxy_prices("gemini-2.5-pro") == prices
    # Both spend writers must receive the tier-aware result when re-pricing is enabled.
    h = ar.AxleRouterHook(
        ar.RouterConfig({"REPRICE_ALIASES": "auto"}), model_list=lambda: model_list
    )
    kw = logged()
    response = Resp(
        "vertex_ai/gemini-2.5-pro", prompt=prompt, completion=1000, cached=cached
    )
    asyncio.run(h.async_logging_hook(kw, response, "acompletion"))
    assert kw["response_cost"] == pytest.approx(ar.price(usage, prices))
    assert kw["standard_logging_object"]["response_cost"] == pytest.approx(
        ar.price(usage, prices)
    )


def test_flat_flash_pricing_stays_flat_above_200k():
    assert ar.price(
        {"prompt_tokens": 300_000, "completion_tokens": 1000},
        {
            "input_cost_per_token": 0.30e-6,
            "output_cost_per_token": 2.5e-6,
        },
    ) == pytest.approx(0.0925)


# ---- served-model provenance headers (#2769)


PROVENANCE_CATALOG = [
    {
        "model_name": "reviewer",
        "litellm_params": {"model": "openai/gpt-5.6-luna"},
        "model_info": {"id": "dep-openai-1", "litellm_provider": "openai"},
    },
    {
        "model_name": "reviewer-fallback",
        "litellm_params": {"model": "xai/grok-4.7"},
        "model_info": {"id": "dep-xai-2", "litellm_provider": "xai"},
    },
    {
        "model_name": "auto",
        "litellm_params": {"model": "openai/auto"},
        "model_info": {"id": "dep-auto-1", "litellm_provider": "openai"},
    },
]


def test_served_provenance_resolves_exact_model_id_and_emits_headers():
    h = ar.AxleRouterHook(
        ar.RouterConfig({"ROUTER_MODE": "off"}),
        prices=lambda a: None,
        model_list=lambda: PROVENANCE_CATALOG,
    )
    response = Resp("reviewer")
    response._hidden_params = {
        "model_id": "dep-openai-1",
        "model_group": "reviewer",
        "custom_llm_provider": "openai",
    }
    data = {"model": "reviewer", "metadata": {}}
    asyncio.run(h.async_post_call_success_hook(data, Key(alias="reviewer"), response))
    headers = response._hidden_params["additional_headers"]
    assert headers["x-axle-served-model"] == "openai/gpt-5.6-luna"
    assert headers["x-axle-served-provider"] == "openai"
    assert headers["x-axle-model-id"] == "dep-openai-1"
    assert headers["x-axle-model-group"] == "reviewer"
    assert "x-axle-failover" not in headers


def test_served_provenance_prefers_concrete_provider_response_model_for_router():
    response = Resp("auto")
    response._hidden_params = {
        "model_id": "dep-auto-1",
        "model_group": "auto",
        "custom_llm_provider": "openai",
        "provider_response_model": "gpt-5.6-luna",
    }
    prov = ar.served_provenance({"model": "auto"}, response, PROVENANCE_CATALOG)
    assert prov == {
        "served_model": "openai/gpt-5.6-luna",
        "served_provider": "openai",
        "model_id": "dep-auto-1",
        "model_group": "auto",
        "failover": False,
    }


def test_served_provenance_marks_failover_when_group_or_flag_changes():
    h = ar.AxleRouterHook(
        ar.RouterConfig({"ROUTER_MODE": "off"}),
        prices=lambda a: None,
        model_list=lambda: PROVENANCE_CATALOG,
    )
    response = Resp("reviewer")
    response._hidden_params = {
        "model_id": "dep-xai-2",
        "model_group": "reviewer-fallback",
        "custom_llm_provider": "xai",
        "attempted_fallbacks": ["reviewer"],
    }
    data = {"model": "reviewer", "metadata": {}}
    asyncio.run(h.async_post_call_success_hook(data, Key(alias="reviewer"), response))
    headers = response._hidden_params["additional_headers"]
    assert headers["x-axle-served-model"] == "xai/grok-4.7"
    assert headers["x-axle-served-provider"] == "xai"
    assert headers["x-axle-model-id"] == "dep-xai-2"
    assert headers["x-axle-model-group"] == "reviewer-fallback"
    assert headers["x-axle-failover"] == "true"

    # Also detect failover from explicit is_fallback even when model_group matches.
    same_group = Resp("reviewer")
    same_group._hidden_params = {
        "model_id": "dep-xai-2",
        "model_group": "reviewer",
        "is_fallback": True,
    }
    prov = ar.served_provenance({"model": "reviewer"}, same_group, PROVENANCE_CATALOG)
    assert prov["failover"] is True
    assert prov["served_model"] == "xai/grok-4.7"


def test_served_provenance_refuses_to_qualify_opaque_alias():
    h = ar.AxleRouterHook(
        ar.RouterConfig({"ROUTER_MODE": "off"}),
        prices=lambda a: None,
        model_list=lambda: PROVENANCE_CATALOG,
    )
    response = Resp("reviewer")
    response._hidden_params = {
        "custom_llm_provider": "openai",
        "provider_response_model": "reviewer",
    }
    data = {"model": "reviewer", "metadata": {}}
    asyncio.run(h.async_post_call_success_hook(data, Key(alias="reviewer"), response))
    headers = response._hidden_params["additional_headers"]
    assert "x-axle-served-model" not in headers
    assert "x-axle-failover" not in headers
