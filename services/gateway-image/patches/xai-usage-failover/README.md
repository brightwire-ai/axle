# xai-usage-failover

Hub agents run `xai/grok-4.7`, then `openai/gpt-5.6-sol`, then `litellm/default`.
On 2026-10-03 xAI answered with:

> You've used all the included free usage for model grok-4.7 for now. Usage resets over a rolling 24-hour window — tokens (actual/limit): 833207/600000. Upgrade to a Grok subscription...

and, separately, HTTP 401. The gateway posted that text into the Mattermost
thread and did not try the next model.

## Why failover did not run

OpenClaw fails over only after `classifyFailoverSignal` returns a reason
(`auth`, `rate_limit`, `billing`, and the other failover reasons). An
assistant turn with `stopReason: "error"` and no reason is `continue_normal`:
the error text is the reply.

Two gaps in openclaw@2026.9.5 produce that outcome for xAI:

1. **Quota text is unclassified.** `extensions/xai` `classifyXaiFailoverReason`
   matches `used all available credits`, `need a Grok subscription`, and
   `rate limit exceeded` only. The subscription sentence (`included free
   usage`, `usage resets over a rolling` window, `tokens (actual/limit)`,
   `Upgrade to a Grok subscription`) matches none of those, and the shared
   billing / rate-limit tables do not either.
2. **HTTP 401 is dropped before classification.** `projectProviderError` keeps
   the body message when one exists and stores the status on `errorCode`.
   `buildAssistantFailoverSignal` reads status only from `errorMessage`, and
   `classifyFailoverReasonFromCode("401")` is not auth. A 401 whose body is
   not already an auth phrase never becomes `auth`, so it does not rotate or
   fall back.

There is no OpenClaw config key for extra failover phrases. Auth-profile
cooldowns are not the miss: the turn never entered failover.

## Patch

- The xAI hook classifies that usage-window text as `rate_limit` (a rolling
  window, same path as other retryable quota errors) and classifies
  `status === 401` or `errorCode === "401"` as `auth`. Existing credit and
  rate-limit matches stay first, so a quota body that also carries 401 still
  fails over as `rate_limit`.
- `buildAssistantFailoverSignal` promotes `errorCode === "401"` to HTTP status
  401 so the core auth rule runs even when the xAI hook is not the owner.

`rate_limit` and `auth` both throw `FailoverError`. `runWithModelFallback`
then tries the next configured model. The chain order is unchanged.

## Verify

`node --test services/gateway-image/patches/xai-usage-failover/classify.test.mjs`
feeds the exact xAI sentence, including with `code: "401"`, and the hub post
from 2026-10-05 6:14 PM CT (`623382/600000`, `for higher limits`,
`https://grok.com/supergrok`). That sentence already matches this regex. Cloud
Build `check-patches` anchor-checks the same patch against `openclaw@2026.9.5`.
