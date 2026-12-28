# Subscription model usage

Pulse shows one **Model usage** page on every hub and spoke (`/model-usage`, same `pulse-spoke` image). It has two sections.

1. **LiteLLM spend**, in dollars. The hub reuses the hub cost section from the Spend page (fleet spend and the `hub-agents` key, by persona and model). A spoke reads `GET /api/tenants/:slug/spend` and charts persona (agent) and model. The share logged as `default` is an approximation. It is not a count of subscription fallbacks.
2. **Subscriptions**, as percent of the current quota window. Never as dollars. Each linked account shows the window percent, the reset time when the provider reported one, tokens per agent, and how many times that account fell back to the LiteLLM default because the quota was used up. Spoke admins and pulse admins, and hub admins on the hub, see a warning at 80% or when the provider says the included quota is used up. Viewers see the percents and not the account email.

## What the providers actually return

### OpenAI ChatGPT / Codex

OpenClaw 2026.9.5 reads the subscription quota from `GET https://chatgpt.com/backend-api/wham/usage` with a Bearer token and an optional `ChatGPT-Account-Id` header (`dist/provider-usage.fetch.codex-*.mjs`, `fetchCodexUsage`). The JSON body has:

- `rate_limit.primary_window` and `secondary_window`: `used_percent`, `reset_at` (unix seconds), `limit_window_seconds`
- `plan_type`
- `credits.balance` (credits, not a subscription price; Pulse does not show it as dollars)

`fetchCodexUsage` turns the windows into `{ label, usedPercent, resetAt }` (milliseconds). `models.authStatus` already attaches that snapshot as `usage.windows` and `usage.plan`. The sidecar was already forwarding those two fields.

The failure probe in `dist/usage-*.mjs` calls the same URL. Its schema keeps `used_percent`, `reset_at`, and `reset_after_seconds`, and drops `limit_window_seconds`. The probe uses the body only to decide a cooldown. This change does not store a second percent from that probe, so the page does not show both `5h` and `primary` for one window.

Codex CLI response headers, from `openai/codex` `codex-rs/codex-api/src/rate_limits.rs` (`parse_rate_limit_for_limit`): `x-codex-primary-used-percent`, `x-codex-primary-window-minutes`, `x-codex-primary-reset-at` (unix seconds), and the secondary trio, plus `x-codex-credits-*`. Current ChatGPT-session traffic uses `/wham/usage` rather than those headers (Codex `/status` reads five-hour and weekly percents; the richer read is `account/rateLimits/read`). Sources: [openai/codex#15281](https://github.com/openai/codex/issues/15281), [openai/codex#24080](https://github.com/openai/codex/issues/24080), [OpenUsage Codex](https://openusage.sh/docs/providers/codex). The gateway patch parses the header shape in tests. The 2026.9.5 chat path we patch does not observe those headers, so they are not what Pulse displays.

### xAI OAuth

`x-ratelimit-limit-requests`, `remaining-requests`, `reset-requests`, `limit-tokens`, `remaining-tokens`, `reset-tokens`, and `Retry-After` are API-key requests-per-second and tokens-per-minute ([xAI rate limits](https://docs.x.ai/docs/rate-limits)). They are not a SuperGrok weekly percent, and this change does not convert them into one.

OpenClaw 2026.9.5 `extensions/xai` has no usage snapshot. A live hub body on 2026-10-03 (recorded in `services/gateway-image/patches/xai-usage-failover/README.md`) was:

> You've used all the included free usage for model grok-4.7 for now. Usage resets over a rolling 24-hour window — tokens (actual/limit): 833207/600000.

When that fraction is present, used percent is `N/M * 100` (capped at 100) and the label is the rolling hour count. The sentence has no reset timestamp. Pulse says "Reset time not reported". Phrases such as "usage balance exhausted" or "included free usage" with no fraction set `exhausted` and do not invent 100%. `subscription-quota-cooldown` does not invent a weekly reset either: a new billing disable is only upstream's short backoff unless that profile's snapshot names an exhausted window with a reset, and a stored Monday pin from the old clock is released on the next status read for that profile when the read is not exhausted. An empty window list does not report a reset. Pulse still shows a reset time only when the provider reported one.

Public probes of other xAI URLs (`/v1/billing` 403 or 404, `/v1/me` identity only) do not return a subscription percent. This change does not call `chat/completions` to discover one.

## What the gateway records

Patch `usage-oauth-record` (openclaw@2026.9.5), oauth and token profiles only:

- On a successful turn, token counts (`input`/`output`, `prompt_tokens`/`completion_tokens`, or `input_tokens`/`output_tokens`) are added to `usageStats[profileId].axle.tokensByAgent` inside the auth-store lock. `resetAuthProfileFailureState` spreads the previous stats, so `axle` survives the success reset.
- On `billing` or `rate_limit`, `axle.fallbacks` increments once inside that same lock. Those are the reasons the quota-fallback log uses (`subscription_exhausted_fallback`, `isError: false`, tags `lifecycle` / `agent_end` / `subscription_fallback`). The agent-end log line is not a second counter. Auth and timeout failures are not counted.
- An xAI error body with the token fraction is remembered in process memory and merged when `models.authStatus` is read. A gateway restart drops it until the next observation.

`models.authStatus` profiles gain `usageRecord` (`fallbacks`, `plan`, `windows`, `tokensByAgent`, `exhausted`). No access token, refresh token, account id, or header value is copied or logged.

The sidecar folds `usageRecord` into the status PUT the Control API already stores. The same shared profile reported on several agents contributes the max per agent and the max fallback count, not a sum. Provider snapshot windows stay; a recorded window with the same label replaces one only when its used percent is higher. `tokensByAgent` is dropped before `windows` if the body would pass 32 KB.

## Fleet follow-up

No new required environment variable. After merge, rebuild and pin the gateway image, the sidecar, the control API, and `pulse-spoke`.

`GET /api/tenants/:slug/model-auth` allows the hub token, a tenant token for its own slug, or `telemetry:read`. The hub Pulse service token is a hub token and already passes. A hub-agent token used in its place needs `telemetry:read`. Spoke tenant tokens already can read their own slug. Account email stays in that payload; Pulse shows it to a hub admin or a spoke pulse-admin only.
