# usage-oauth-record

Pulse Model usage needs two numbers the gateway did not keep: tokens per agent
on an OAuth profile, and how many times that profile failed over because the
subscription quota was used up. ChatGPT percent-used already arrives on
`models.authStatus` `usage.windows` (the wham snapshot). xAI percent-used does
not.

**Status: on** (`enabled.txt`). Anchors were read off openclaw@2026.9.5.

## What is recorded

`usageStats[profileId].axle`, written inside the auth-store lock so a later
`resetAuthProfileFailureState` (it spreads `...existing`) does not drop it:

- `tokensByAgent`: prompt, completion, and total for the successful turn.
  OAuth and token profiles only. API keys are unchanged. A turn with no token
  counts is skipped.
- `fallbacks`: incremented once when `markAuthProfileFailure` runs for
  `billing` or `rate_limit` on an oauth or token profile. Those are the same
  reasons `subscription-quota-cooldown` logs as `subscription_exhausted_fallback`
  (`isError: false`). This patch does not increment again at agent end.
- quota windows, when an xAI error body contains `tokens (actual/limit): N/M`.
  The percent is `N/M*100`. The label comes from `rolling N-hour` when that
  phrase is present. There is no reset time in that sentence, so none is stored.
  `usage balance exhausted` and the same family of phrases set `exhausted`
  without a percent. `x-ratelimit-*` headers are not read.

`models.authStatus` adds `usageRecord` on each profile from that field, and
merges a process-memory xAI observation if the lock has not seen one yet.
That memory is lost on gateway restart until the next exhausted response.

Nothing in this patch logs. The module does not read access tokens, refresh
tokens, or account ids.

## Apply order

`apply.sh` sorts names. `subscription-quota-cooldown` runs first and rewrites
the agent-end warn line. This patch anchors the line above that
(`classifyAssistantFailoverReason`) and the `lastUsedAt` spread in
`models.authStatus`, which `auth-status-health` does not change.

## Verify

`node --test services/gateway-image/patches/usage-oauth-record/usage.test.mjs`

Cloud Build `check-patches` anchor-checks this patch against the pristine
package and runs that test. It does not need a patched dist.
