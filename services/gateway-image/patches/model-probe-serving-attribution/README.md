# model-probe-serving-attribution

Names the model that actually served a gateway `agent` turn, so a caller that
pinned a subscription model can tell `served` from `served-on-fallback`
(openai-subscription-model-probe plan, Q1/OP04; prior hub finding).

## What openclaw@2026.9.5 does (build-context evidence, 2026-11-15)

The final `agent` RPC response carries `status`, `summary`, `stopReason`,
`result.payloads` and `result.meta` (`durationMs`, `agentMeta` with
`usage`/`lastCallUsage`) — enumerated by the sidecar's dist-informed readers
(`services/sidecar/src/handlers.js` `replyOf`/`usageOf`, `verifyturn.js`,
`run-subagent`). `agent.wait` (`run-wait-*.mjs` `waitForAgentRunReply`) answers
`status`/`replyText`/`endedAt`/`stopReason`/`livenessState`
(`async-session-reply.mjs`). No field names the serving model:

- `model-fallback-runner-*.mjs` `runObs` keeps only `requestedProvider` /
  `requestedModel` (the ask, not the serve) — anchor quoted by
  `session-pin-fallback/patch.py`.
- The served identity exists only inside the run: the final fallback cycle
  returns `resolved: { provider: fallbackCycleState.attemptedRuntimeProvider,
  model: fallbackCycleState.attemptedRuntimeModel }` in
  `agent-runner.runtime-*.mjs` (anchor quoted by `compaction-reliability/patch.py`),
  and the embedded agent's settle path knows `input.provider` /
  `input.modelId` — but neither is serialized into the RPC result.
- Corroborating: per-profile model usage for Pulse had to be recorded through
  the auth store (`usage-oauth-record`), not read off the run result, and the
  legacy `auto-router-visibility` patch existed precisely to append the
  selected model to the reply because the result did not name it.

## Patch

| Hunk | File | Change |
|---|---|---|
| serving stamp | `embedded-agent-*.mjs` | immediately before `markEmbeddedRunAuthProfileSuccess`, stamp `input.agentMeta.axleServed = { provider, model }` (the provider/model of the settling attempt, `?? null` guarded). `input.agentMeta` is the object the result's `meta.agentMeta` serializes — the same source `usage-oauth-record` reads for per-turn token counts, which the sidecar already surfaces as `usage.cost` on `deliver: false` turns |

Additive only: one guarded field on an existing object; no control-flow
change, no logging, no credential or account id touched (`provider` and
`modelId` only). The RPC `agent` result gains `result.meta.agentMeta.axleServed
= { provider: "openai", model: "gpt-5.6-sol" }` on a turn the subscription
model served, and the fallback's identity when a fallback served. The probe
(OP01) compares it with the configured subscription model
(`sidecar.modelAuthChain.models.openai`) and classifies `served` /
`served-on-fallback`; a missing field (an unpatched gateway or an image rolled
back) must classify as unknown, never as `served`.

## Apply order and anchor sharing

`apply.sh` sorts names, so this patch runs before `oauth-expired-refresh`,
`session-pin-fallback` and `usage-oauth-record` on `embedded-agent-*.mjs`
(m < o < s < u). The `markEmbeddedRunAuthProfileSuccess` block is re-emitted
byte-identical, so `usage-oauth-record`'s anchor on the same block still
matches exactly once afterwards; `attribution.test.mjs` asserts this.

## Enablement (out of this card's OWNS — named on the card)

The patch is inert until `patches/enabled.txt` lists
`model-probe-serving-attribution`, and `patches/README.md`'s summary table
gains its row. Both files are outside this card's allowed paths and are named
on the card for the reviewer: **the `build.yaml` smoke grep fails until the
enabled.txt line lands, so the two must merge together.** Once enabled, the
existing pipelines machine-verify it with no further wiring:
`cloudbuild.yaml`'s `check-patches` runs `apply.sh --check` (and a full apply
into `/tmp/oc/applied`) against the pristine openclaw@2026.9.5 package, which
also exercises the apply-order compatibility with `usage-oauth-record`, and
the image build's `smoke:` grep finds the marker in `embedded-agent-*.mjs`.
The one remaining wiring line, also named on the card: add
`node --test services/gateway-image/patches/model-probe-serving-attribution/attribution.test.mjs`
to ci.yml's gateway-image-patches job (and cloudbuild.yaml's check-patches
test list) so the script-invocation subtests run there.

## Verify

`node --test services/gateway-image/patches/model-probe-serving-attribution/attribution.test.mjs`
(passes without python3: the always-on subtests apply the patch's own anchors
extracted from patch.py; the script-invocation subtests skip without python3)

Anchor check without building (needs the extracted package, not available in
runner sandboxes — RL02):

```
npm pack openclaw@2026.9.5 && tar xzf openclaw-2026.9.5.tgz
OPENCLAW_DIST=$PWD/package/dist OPENCLAW_ROOT=$PWD/package patches/apply.sh --check
```

Behavior (which model's identity is stamped after a profile/provider
rotation) is verified on the canary in OP06: a healthy sign-in probes `served`
with `axleServed.model` equal to the configured subscription model, and the
plan's negative path (quota exhausted, fallback serving) reports
`served-on-fallback` with the LiteLLM identity.
