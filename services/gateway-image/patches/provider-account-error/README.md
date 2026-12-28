# provider-account-error

A provider HTTP 412, or a suspended-account / billing answer, is that provider's
account problem. It is not a schema rejection, and one upstream provider's 412
or spending-limit error must never put the gateway's shared `litellm` auth
profile into billing cooldown.

**Status: on** (`enabled.txt`). Anchors were read off `openclaw@2026.10.35`.

## Where the `format` label and cooldown blast radius come from

Upstream OpenClaw, not this repository's Control API:

1. In `classification-rules-*.mjs`, `classifyFailoverClassificationFromHttpStatus`
   maps HTTP 400 and 422 to failover reason `format`, and `invalid_request_error`
   maps to `format` as well. `formatUserFacingAssistantErrorText` then shows the
   schema-rejection sentence (older builds: "provider rejected the request schema
   or tool payload"; `openclaw@2026.10.35`: "The AI service couldn't accept this
   request"). HTTP 412 has no status case, so a 412 with `invalid_request_error`
   and no billing phrase becomes reason `format`.
2. Conversely, upstream `ERROR_PATTERNS.billing` in `message-patterns-*.mjs`
   matches `/(?:monthly\s+)?spend(?:ing)?\s+limit/i`. When a Fireworks 412 body
   mentions "monthly spending limit" through `litellm`, upstream classifies it
   as `billing` and disables the shared `litellm` auth profile / inline API key,
   blocking subsequent `litellm/default` calls.

## Patch

- `embedded-agent-helpers-*.mjs` (`axleProviderAccountCopy`, wired into
  `formatAssistantErrorText` and `formatUserFacingAssistantErrorText`): returns
  `The <provider> provider account is suspended or over its limit.` The provider
  is extracted from the error text or model/provider metadata (`fireworks_ai`,
  `vertex_ai`, `gemini`, etc.), skipping `litellm`, `openai-compatible`, and
  `unknown`. Raw bodies and account IDs are never shown.
- `usage-*.mjs` (`markAuthProfileFailure` and `markInlineProviderApiKeyFailure`):
  bypasses `reason === "billing"` cooldown/disable when `normalizeProviderId` is
  `litellm`, because `litellm` is a multi-provider proxy whose aliases back
  independent upstream provider accounts. Direct provider billing cooldowns and
  `litellm` `auth` / `auth_permanent` cooldowns are unchanged.
- `classification-rules-*.mjs` and `message-patterns-*.mjs` are left untouched.

The LiteLLM pre-call hook caps output tokens for tighter fallback rungs
separately (`charts/axle-hub/files/llm-proxy-hooks/axle_router.py`). Provider
billing itself is not changed here.

## Verify

`node --test services/gateway-image/patches/provider-account-error/account.test.mjs`

Anchor check against the pinned package:

```
OPENCLAW_DIST=<extracted openclaw@2026.10.35 dist> \
OPENCLAW_ROOT=<that package> \
python3 services/gateway-image/patches/provider-account-error/patch.py \
  --dist "$OPENCLAW_DIST" --root "$OPENCLAW_ROOT" --mode check
```
