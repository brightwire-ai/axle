# auto-router-visibility

**What it does.** Captures LiteLLM routing headers (`x-bw-routed-model`,
`x-bw-routed-tier`, `x-bw-router-alias`, `x-litellm-response-duration-ms`)
from the model response inside the gateway and, when a per-tenant flag enables
`showInChat`, appends a footer such as `Auto -> gemini-2.5-flash-lite · SIMPLE
· 333ms · 87 tok` to the delivered reply. Always emits a structured
`auto_router.visibility` log line. Implemented as a package copied into the
state volume plus three dist injection points: capture in the Agent
`onResponse` hook, footer in `deliverAgentCommandResult`, footer in
`sendFollowupPayloads`.

**Why it existed.** Operators and tenants wanted to see which backend model
the LiteLLM `Auto` alias picked, per message, while the semantic router was
being tuned (2026-08).

**Assessment against openclaw@2026.9.5.**

- The Agent `onResponse: async (response, modelLocal)` seam now lives in
  `dist/resource-loader-*.mjs`, not `sessions-*.js`. The delivery anchor
  (`projectOutboundPayloadPlanForOutbound(outboundPayloadPlan)`) is still in
  `delivery.runtime-*.mjs`. The runner footer anchor
  (`await typingSignals.signalTextDelta(payload.text)`) no longer exists;
  `sendFollowupPayloads` was restructured. The legacy script would fail on the
  first missing anchor after the `.js` -> `.mjs` rename.
- The package imported at runtime from `$HOME/.openclaw/patches/...` on a
  writable volume, which ADR-002 forbids (no writable operator layer).
- The requirement is met elsewhere in Axle: LiteLLM logs model, tier and
  latency per request with tenant and persona tags (PRD 16), the sidecar
  exports spend from LiteLLM headers (PRD 10.4), and Pulse shows routing
  tiers to the spoke admin (PRD 16, 18). A chat footer is a UX choice that
  belongs in a plugin (the `litellm-end-user` plugin already sits on the
  response path), not in a dist patch.

**Decision.** Superseded; not ported. `patch.py` is a fail-fast stub so that
enabling the name in `enabled.txt` cannot produce a half-patched image. If a
footer is wanted again, implement it in `plugins/litellm-end-user`.
