# effective-tools-full-registry

Opt-in compatibility fix for `tools.effective` on openclaw@2026.9.5.

## Root cause

`tools.effective` acquires a read-only prepared model runtime through
`acquireEffectiveToolInventoryRuntimeModelContext` →
`acquireReadOnlyPreparedModelRuntime` with
`runtimePluginSelections: [{ provider, modelId, agentId }]`, then projects
inventory inside `withPluginRuntimeGenerationScope`.

For Tenant C on `xai/grok-4.7`, that provider-only registry hides custom
plugin tools even when grants already allow them. Independent same-session
read-only evidence (support `ee8051f1-c990-43c9-a060-49e717c8f9be`):

- Normal inventory includes `control_api_request`.
- Provider-only leased inventory loses it.
- Full lease (`loadRuntimePlugins: true`, no `runtimePluginSelections`) keeps
  it. Correct `agentDir` is required.
- Not a missing grant or session-cache defect.

## Patch

In `acquireEffectiveToolInventoryRuntimeModelContext` only:

- When `process.env.AXLE_EFFECTIVE_TOOLS_FULL_REGISTRY === "1"`, omit
  `runtimePluginSelections` on the lease.
- Otherwise keep the exact upstream provider/model/agent selection.

Dynamic model resolution, transport normalization,
`withPluginRuntimeGenerationScope`, and lease disposal stay in place. The patch
does not change grants or channel/agent deny paths, and does not touch other
inventory entrypoints.

## Flag and defaults

| `AXLE_EFFECTIVE_TOOLS_FULL_REGISTRY` | Behavior |
|---|---|
| unset / empty / any value other than `1` | Upstream provider-only selection (default) |
| `1` | Full runtime plugin registry on the effective-tools lease |

Defaults everywhere stay unchanged without the flag.

## Enabling via spoke chart

To opt a spoke gateway in to the full plugin registry for `tools.effective` (so
granted custom plugin tools appear in both pre-turn and post-turn inventories),
add the env var under `gateway.extraEnv` in the spoke values:

```yaml
gateway:
  extraEnv:
    - name: AXLE_EFFECTIVE_TOOLS_FULL_REGISTRY
      value: "1"
```

When this flag is unset, `services/sidecar/src/verifyturn.js` still keeps
`expectToolPresent: false` truthful to `tools.effective`, but on fresh
`surface: "hub"` sessions it classifies a verified successful execution with no
explicit denial as `inventoryStatus: "incomplete"` (`inventoryIncomplete: true`)
instead of a missing/denied tool.

## CI-only rollout and rollback

1. Merge this patch into axle; build and sign a gateway image (no fleet pin yet).
2. Pin that digest on Tenant C only and set
   `AXLE_EFFECTIVE_TOOLS_FULL_REGISTRY=1` on that spoke's gateway.
3. Verify `tools.effective` lists the expected granted custom plugins (for
   example `control_api_request`). Confirm config denials separately against
   live policy; this patch does not alter deny filters.
4. Rollback: unset the env (or set it to anything but `1`) and/or revert the
   CI gateway pin. No grant or policy rewrite is required.

Do not enable the flag fleet-wide without a separate decision.

## Anchors

`tools-effective-inventory-*.mjs` defining
`acquireEffectiveToolInventoryRuntimeModelContext`. Every defining chunk is
patched when upstream duplicates the module. Missing anchors fail the build;
re-apply is idempotent.

## Verify

```bash
node --test services/gateway-image/patches/effective-tools-full-registry/full-registry.test.mjs
```

Tests patch a copy of the pinned `openclaw@2026.9.5` inventory chunk and run
the extracted upstream function under bounded stubs. Pack/reuse lives under
the worktree `.work/` directory (not a 256Mi `/tmp` assumption). Set
`OPENCLAW_DIST` to an extracted package `dist` to skip packing. The harness
deny filter is a boundary stub only, not proof of the live policy pipeline.
