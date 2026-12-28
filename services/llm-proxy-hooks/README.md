# llm-proxy-hooks

The Axle router hook for the LiteLLM proxy: tenant posture and budget clamp, tool-safety
constraint, holdback arm, shadow tagging, counterfactual pricing and empty-response detection
around LiteLLM's Auto Router v2. Design: `docs/prd/auto-router-prd.md` 4.4 to 4.6; plan card
AR02 in `docs/plan/auto-router-plan.md`.

## Where the code is

One source file, `charts/axle-hub/files/llm-proxy-hooks/axle_router.py`. The `axle-hub` chart
renders it into ConfigMap `llm-proxy-hooks` (`llmProxy.hooks.enabled: true`); the fleet's
litellm-helm values mount it (ADR-005: the fleet holds no code):

```yaml
envVars:
  PYTHONPATH: /etc/litellm/hooks
  ROUTER_MODE: shadow            # off | shadow | live
  ROUTER_TIERS: simple,medium,complex
  ROUTER_AUTO_ALIAS: auto
  ROUTER_TOOLS_ALIAS: auto-tools # router whose tier pools are all bw_tool_safe (optional)
  ROUTER_BASELINE_TIER: medium
  ROUTER_CF_TIER: complex
  ROUTER_HOLDBACK_PCT: "10"
  ROUTER_BUDGET_CLAMP_PCT: "80"
  ROUTER_DEFAULT_POSTURE: auto
volumes:
  - name: llm-proxy-hooks
    configMap: { name: llm-proxy-hooks }
volumeMounts:
  - name: llm-proxy-hooks
    mountPath: /etc/litellm/hooks
    readOnly: true
proxy_config:
  litellm_settings:
    callbacks: [axle_router.instance]
```

This directory holds the tests and this note. Run them with `make test-python` or
`python -m pytest services/llm-proxy-hooks/tests`.

## What the hook does per request

| Mode | Behaviour |
|---|---|
| `off` | Tags only (`router:v1`, `router_mode`, `has_tools`, `posture:*`). Never rewrites `model`. Still caps output tokens (below). |
| `shadow` | Classifies the newest human ask with the live `ComplexityRouter` (registered by the `auto` entry) and tags `route_shadow:<tier>` after posture and budget clamps, or `route_shadow:unavailable`. Never rewrites `model`. |
| `live` | For `model: auto`: holdback sessions go to the baseline tier; posture `off` pins the baseline; tool-bearing turns go to `ROUTER_TOOLS_ALIAS` or the baseline (the native router does not see tool safety); otherwise the router decides. For an explicit tier alias: clamps by posture and budget, and rewrites to the baseline when the tier is not tool-safe and the turn carries tools. |

Budget clamp: when the key's `spend / max_budget` is at or above `ROUTER_BUDGET_CLAMP_PCT`, the
ceiling becomes the baseline tier and `budget_clamp:true` is tagged (PRD 4.6, guardrail 5).

Output cap (every mode, after any live rewrite): a completion's `max_tokens`,
`max_completion_tokens`, `max_output_tokens`, and `maxOutputTokens` are lowered to the tightest
declared `model_info.max_output_tokens` across the routed alias and its reachable fallbacks. A
Gemini deployment with no declared limit uses 65536 (the `generateContent` ceiling). A request sized
for a primary that allows 131072 is then accepted by a Gemini fallback. The tag is
`output_capped:<n>`.

Account errors: a provider HTTP 412, or a suspended-account / billing answer, is rewritten in place
to `The <provider> provider account is suspended or over its limit.` The raw body is dropped. A
schema rejection is left unchanged.

After the call: `cf_spend_usd` and `baseline_spend_usd` tags priced from the tier aliases'
`model_info`, `route_empty:true` on a zero-token `stop`, and `x-axle-route-model` /
`x-axle-router-mode` headers (best effort). On failure: `route_failed:<ExceptionType>`.

## Re-pricing upstream routers

`REPRICE_ALIASES` (comma list, empty = off) names aliases served by an upstream router, such as
Fireworks `auto`, whose response `model` names the model that served the turn. In LiteLLM's
`async_logging_hook`, after LiteLLM priced the call and before the spend writers run, the hook:

- looks the served model up in the catalog (first priced deployment with the same upstream, the
  re-priced aliases themselves excluded) and prices the usage at its rates, cached input included;
- writes that cost to `response_cost` (SpendLogs) and `standard_logging_object.response_cost`
  (key and team counters), and sets the SpendLogs `model` to the served model's catalog upstream,
  so spend by model shows what actually ran;
- tags `served_model:<id>`. A served model with no catalog entry is tagged
  `served_model_unpriced:true` and priced at `REPRICE_FALLBACK_ALIAS` (or keeps LiteLLM's cost when
  that is unset). Alert on that tag: it means the upstream router started using a new model.

Fail-open: any error keeps LiteLLM's own cost.

No prompt content is logged or tagged; the chart test greps the module for that.

## Verified against the pinned image

Hook signatures (`async_pre_call_hook(user_api_key_dict, cache, data, call_type)`,
`async_post_call_success_hook(data, user_api_key_dict, response)`,
`async_post_call_failure_hook(request_data, original_exception, user_api_key_dict, traceback_str)`,
`async_logging_hook(kwargs, result, call_type)`),
`UserAPIKeyAuth` (`litellm/types/proxy/auth/user_api_key_auth.py`),
`ComplexityRouter.classify(prompt, system_prompt)`
(`litellm/router_strategy/complexity_router/complexity_router.py`), and
`Router.complexity_routers` (`dict[str, list[TaggedPreRoutingStrategy[ComplexityRouter]]]`,
unwrapped by `_unwrap_classifier`) were re-verified against `BerriAI/litellm` `v1.108.35`
(`ghcr.io/berriai/litellm:1.108.35@sha256:131a01b2ca3ae85d279c5d99b5e97de4aceaee3167d15de8fd344baef80d3556`;
OSV query reports zero known advisories for `1.108.35`).

Historical baseline (P0, 2026-09-23): the same hook signatures and `ComplexityRouter.classify`
were read from `ghcr.io/berriai/litellm@sha256:32cfd7a4...` (`1.102.0`), and tags added in the
success hook (`cf_spend_usd`, `baseline_spend_usd`) were confirmed reaching `LiteLLM_SpendLogs` on
the live proxy with `ROUTER_MODE: off`. Re-verify live on `1.108.35` during testbed rollout.
