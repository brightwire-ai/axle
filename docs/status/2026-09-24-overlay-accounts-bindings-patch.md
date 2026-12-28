# Status: overlay patch for channel accounts and bindings (2026-09-24)

## Why
Channel account policy lives in the spoke overlay (`accounts.local.json5`, `bindings.local.json5`). After first boot, pack defaults do not rewrite those files. Hub operators need a durable way to change `dmPolicy` / route bindings without pod exec. Sidecar `apply-overlay-patch` previously only accepted `agents.local.json5` and `mcp.local.json5` (see `docs/runbooks/tenant-migration.md` §5b and `docs/runbooks/channels.md` §5).

## What shipped (product)
1. **Sidecar overlay contract** (`services/sidecar/src/overlay.js`, axle#292): patch kinds for
   - `accounts.local.json5` — per-channel account maps (`dmPolicy`, `allowFrom`, `groupPolicy`, `${ENV}` bot tokens only)
   - `bindings.local.json5` — route upsert / replace / remove
   - existing `agents` / `mcp` behavior unchanged
2. **Tests** in `services/sidecar/test/overlay.test.js`
3. **Control API** (this change): hub-agent personas with `directives:restart` may issue `apply-overlay-patch` for any tenant slug. Hub-token-only types remain: rotate-tokens, pause, resume.

No tenant slug, customer name, or persona display name is part of the product contract. Tenant-specific account ids and policies stay in that spoke’s overlay / pack defaults (fleet + packs), never in axle.

## Follow-ups
1. Sidecar image Cloud Build + fleet pin so running spokes pick up the #292 contract.
2. Control API image pin so `DIRECTIVE_SCOPE` is live.
3. Adoption: a spoke that needs a live account-policy change uses the generic directive (or an approved request that becomes one), then `restart` when bindings require it.

## Sources
- brightwire-ai/axle:services/sidecar/src/overlay.js
- brightwire-ai/axle:services/control-api/src/app.js
- brightwire-ai/axle:docs/runbooks/tenant-migration.md
- brightwire-ai/axle:docs/runbooks/channels.md
