# Session compaction

Channel threads on the hub and every spoke compact without a person managing
context. Mattermost and MS Teams use the same gateway path.

## What the poster sees

Nothing about context size, and not "use /compact or /new". Compaction stays
off the chat (`notifyUser: false`). A failure is a gateway log line with
`component: "axle_compaction"`, not a reply.

## When it runs

OpenClaw's turn budget for `litellm/Auto` is the real routed budget, 252,000
tokens (gpt-5.6-sol via Auto on 2026-10-17), not a 500k catalog window. The
chart sets that cap as `models.providers.litellm` model `Auto` with
`contextTokens: 252000` and `contextWindow: 272000`. The gateway image clamps
a larger declared Auto window to 252,000 even if a fleet values file still
says 500k.

Compaction is due at 65% of that budget (about 164k for Auto). While the
session is under the budget, the compact runs in the background after the
turn, so the next inbound message does not wait on it. A message that lands
while that job is still writing waits for the job, then continues. At or
over the budget, the turn waits for compaction before the model is called.
A stale token counter still trips a byte backstop at `768kb`.

## How a compact finishes

The chart sets `agents.defaults.compaction.model` to
`litellm/gemini-2.5-flash` and `timeoutSeconds` to 120 on every profile.
The image does not stop on that one model. The chain is:

1. `litellm/gemini-2.5-flash`
2. `litellm/gemini-2.5-pro`
3. `openai/gpt-5.6-sol`
4. `litellm/default`
5. the session's own fallbacks, without duplicates

The `openai/gpt-5.6-sol` hop, and preflight compaction of a session already on
that model, use the gateway's built-in harness. The chart sets
`models.providers.openai.agentRuntime.id` to `openclaw`. The current spoke chart pins OpenClaw 2026.10.35. Whether that pin still projects an unset official OpenAI route onto the `codex` harness, including preflight, is unverified on 2026.10.35. This image does not ship `@openclaw/codex`. A
session whose model selection is locked to `codex` still cannot compact
until that lock is cleared. `gateway.baseConfigOverrides` can replace the pin.
The same chart sets `plugins.deny` to include `codex` and does not render
`plugins.entries.codex` or a `codex` load path. OpenClaw treats a configured
harness runtime of `codex` as a plugin to npm-install from `@openclaw/codex`
at startup; the deny list is what stops that install, including when a seat
model is `openai/gpt-5.6-sol` and the pin is absent. Do not run
`openclaw doctor --fix` or `openclaw update repair`. `doctor --fix` rewrites
a legacy `codex-cli` runtime id to `codex` and, unless `plugins.deny` contains
`codex` or `plugins.entries.codex.enabled` is false, enables that plugin and
installs the package.

A timeout or a context-length error summarizes the oldest turns first (a
local excerpt plus pinned instructions), then the next provider tries the
smaller history. If every provider fails, the oldest turns are dropped, the
newest user turn and a short summary remain, and the user's turn still runs.

The same chain is the in-turn overflow recovery. A hop or a local truncate
is a successful compact, and the prompt is retried. If that recovery still
cannot finish, the runner runs the chain once more and retries the turn.
The poster is not told to use `/compact` or `/new`.

`AXLE_COMPACTION_MODELS` (comma-separated provider/model refs) replaces steps
2–4. `AXLE_COMPACTION_PROACTIVE_SHARE` replaces 0.65.

## Rollout

The chain, the 65% threshold, and the truncate path are in the gateway image
(`services/gateway-image/patches/compaction-reliability`, including the
overflow retry from an earlier change). Merging the chart and the patch does not
publish an image. Build and sign the gateway image, then pin the digest in
your-org-fleet and roll the hub and the spokes. The chart's Auto cap,
compaction model, and openai harness pin apply on the next spoke sync. The
pin and the `plugins.deny` entry for `codex` are chart config: each gateway
still needs a restart in a quiet window so the pod reloads `openclaw-base`.
Neither requires a new gateway image. Pods on the previous image still use
one compaction attempt, because the chain lives in the image. A gateway that
already recorded a pending `codex` plugin migration can keep logging that
warning from its state database after the restart; the deny list stops a new
npm install. Do not clear that row with `openclaw doctor --fix`.

Logs to watch after the roll: `axle_compaction_deferred`,
`axle_compaction_hop`, `axle_compaction_chunk`,
`axle_compaction_emergency_truncate`, `axle_compaction_overflow_recover`. A hop on every thread means the first
model is not on that tenant's LiteLLM allowlist; the chain still ends on
`litellm/default`.

The product requirements are [context management](../prd/context-management-prd.md).
The file-level audit is [automated context management](../design/context-management.md).
This runbook stays the description of what a running gateway does today.
