# compaction-reliability

Channel sessions compact on their own. A poster in Mattermost or Teams is not
asked to run `/compact` or `/new` when a thread gets long.

On 2026-10-17 the hub gateway's Carlos session
`agent:main:mattermost:channel:…:thread:j3ihjmykgirxzffrbimffbcjhw` was about
264,878 tokens before the turn. The turn ran on `openai/gpt-5.6-sol` through
`litellm/Auto`, whose real budget was 252,000 tokens. Preflight compaction
was required and timed out three times (`757s`, `738s`, `186s`), each logged
`provider=litellm/default attempt=1 maxAttempts=1`. The chart had pinned
compaction to `litellm/default` (Fireworks kimi-k3). An explicit compaction
model skips session fallbacks, and the hub catalog's Auto window (500k) is
larger than the budget that turn actually had, so compaction started too late.

## Behavior

The patch installs `dist/axle-compaction-reliability.mjs` and hooks the
preflight path used by every channel, including Mattermost and MS Teams.

- **Real budget.** `litellm/Auto` (and the economy/performance aliases) is
  clamped to 252,000 tokens when the declared window is larger. Other models
  keep their declared window. `contextTokens` on the chart catalog is the
  same cap, so a gateway that renders the chart agrees with the patch.
- **Early compact.** The preflight threshold is 65% of that budget (about
  164k for Auto), not `window - 20k reserve` against a 500k declaration.
  Under the hard budget the compact is scheduled after the turn, when usage
  is persisted, so the next inbound message usually finds the session
  already shrunk. A message that arrives while that job is still writing
  waits for it, then continues. At or over the budget, preflight blocks.
- **Card subscription cap.** A card session (`agent:<persona>:card:<id>`) whose
  turn is `xai`, `openai`, or `openai-codex` schedules compaction once history
  reaches 65% of 252,000 tokens, even when the catalog window is 2M. The turn
  still starts: that band defers, and the compact runs after the turn. Blocking
  there held the bounded run-turn (300s) inside preflight, so a planning-seat
  card turn never reached a model. At or over the 252k cap the prompt would be
  rejected, so preflight still compacts before the call. Channel and
  conversation sessions, and `litellm/*` turns, keep the defer-under-budget
  behavior. `AXLE_CARD_SUBSCRIPTION_GUARD=0` (chart `gateway.cardSubscriptionGuard`)
  turns the cap off without another code change. The gateway image that
  contains this patch has to be running for the flag to do anything.
- **Model chain.** The configured compaction model is tried first
  (`litellm/gemini-2.5-flash` from the chart), then
  `litellm/gemini-2.5-pro`, `openai/gpt-5.6-sol`, `litellm/default`, then
  the session fallbacks. A timeout or context overflow drops the oldest
  chunk before the next provider. `AXLE_COMPACTION_MODELS` replaces the
  default chain. Each attempt is logged with `attempt` / `maxAttempts`
  greater than 1. `axleCompactionModelPinned` stops the explicit compaction
  model from snapping every hop back to the first model.
- **Last resort.** If every model fails, the oldest turns are replaced with
  a local summary that keeps pinned instructions (custom or `pinned`
  messages, and the previous compaction summary) and the newest user turn.
  The turn proceeds. The preflight failure is logged as
  `axle_compaction_proceed` instead of being thrown, except when the caller
  aborted or the session changed. The reply builder no longer emits
  "use /compact, or use /new".
- **In-turn overflow.** The same chain is what context-overflow recovery
  calls. Its return value is the compaction result (`ok` / `compacted`),
  so a hop or a local truncate retries the prompt instead of being reported
  as a failed compact. If that still cannot finish, the runner runs the
  chain once more and retries the turn. It does not tell the poster to use
  `/compact` or `/new`.

Structured warnings use `component: "axle_compaction"` and events
`axle_compaction_deferred`, `axle_compaction_hop`, `axle_compaction_chunk`,
`axle_compaction_emergency_truncate`, and
`axle_compaction_user_error_suppressed`.

`AXLE_COMPACTION_PROACTIVE_SHARE` overrides the 0.65 share (it must be
between 0 and 1).

## Verify

`node --test services/gateway-image/patches/compaction-reliability/compaction-reliability.test.mjs`

The unit tests cover the Auto clamp, the 65% threshold, background
scheduling, the model chain, and a synthetic oversized thread (oldest chunk,
then emergency truncate). Set `OPENCLAW_DIST` to an extracted
`openclaw@2026.9.5` dist to apply the patch and `node --check` the result.
Cloud Build `check-patches` anchor-checks `enabled.txt` against that tarball
and runs this test on the pristine tree.

## How it ships

The patch is applied when the gateway image is built (`enabled.txt`,
`patches/apply.sh`). Merging to `main` does not publish an image: there is no
Cloud Build trigger on `main`. After the image is built and signed, your-org-fleet
must pin the new gateway digest and roll the gateway. Until that pin, running
pods keep the previous image. The chart change (Auto `contextTokens`,
compaction model, timeout, byte cap) rolls with the spoke chart and does not
require a new image, but the hop, the 65% threshold, and the truncate path
do.
