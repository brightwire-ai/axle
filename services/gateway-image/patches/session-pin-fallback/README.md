# session-pin-fallback

A session model pin chooses the first model to try. Rate limit, auth, overload,
and the other failover reasons still walk the agent's configured ladder.

On 2026-10-05 at 6:29 PM CT the hub lead pinned `openai/gpt-5.6-sol` for its
session. OpenClaw 2026.9.5 treats that pin as strict (`modelOverrideSource:
"user"`, and a legacy pin with no source). From 6:53 PM CT every turn returned
`⚠️ API rate limit reached. Please try again later.` and never tried
`litellm/default`. Hub agents set the ladder on the runtime overlay
(`agents.local.json5`): primary `xai/grok-4.7`, fallbacks
`openai/gpt-5.6-sol` then `litellm/default`.

## Patch

`resolveModelFallbackAvailability` no longer returns
`disabled_by_model_override` for a user or legacy pin. The pin is not a
fallback override:

- The requested model is the pin.
- Then the agent's configured fallbacks, de-duplicated.
- An agent that only inherits `agents.defaults.model` keeps `source:
  "inherited"`, so the candidate builder still appends the configured primary.
- A caller `modelFallbacksOverride` (including `[]`) and `modelSelectionLocked`
  stay strict. An automatic fallback (`modelOverrideSource: "auto"`) is
  unchanged.

For a hub agent the fallbacks array is explicit, so a pin of
`openai/gpt-5.6-sol` tries that model, then `litellm/default`. The primary is
not added again. That matches an unpinned explicit ladder, where the primary is
the requested model rather than a later hop. The pin that night already named
LiteLLM as the next fallback.

## Failover decision log

A classified provider error can still be surfaced without entering the
candidate loop (`fallbackConfigured` false, or `continue_normal` while a
reason is set). `continue_normal` used to be debug-only, so that miss was
invisible. Each embedded failover decision now logs `callKind` (`turn`,
`subagent`, `cron`, `compaction`, or `unknown`), `reason`, and
`fallbackConfigured` at warn when a failover reason is present. The model
fallback runner logs the same call kind on `model_fallback_decision`.
Compaction passes `callKind: "compaction"` because it reuses the chat session
key.

## Compaction model

An explicit `agents.defaults.compaction.model` does not use the session
fallback chain (OpenClaw `hasExplicitCompactionModel`). The spoke chart sets
that key to `litellm/gemini-2.5-flash`. The `compaction-reliability` patch
then walks its own chain and passes `axleCompactionModelPinned` so a later
hop is not snapped back to the configured model. This patch does not add a
compaction model.

## How it ships

The patch is applied when the gateway image is built (`enabled.txt`,
`patches/apply.sh`). Merging to `main` does not publish an image: there is no
Cloud Build trigger on `main`. After the image is built and signed, your-org-fleet
must pin the new gateway digest and roll the gateway. Until that pin, running
pods keep the previous image.
