# RL01 — OpenClaw 2026.9.5 admission anchors (research record)

> **Design-only / no runtime effect.** This file is a research record for card RL01
> (Hub Operations, card `1878438989057230593`). Nothing in this file is rendered,
> configured, packaged, or applied. No runtime key, chart value, schema change, or
> patch is proposed for landing from this document; any implementation derived from
> it requires its own reviewed change.

**Status:** draft for review · **Date:** 2026-10-04 · **Author:** hub-agent:engineering (deterministic edit runner)

## Provenance of the anchor packet

Runner sandboxes cannot reach the npm registry (RL02 `bfca6616`), so the anchors
below come from a **verified** `npm pack openclaw@2026.9.5` performed outside the
sandbox (Hub Admin Assistant, 2026-10-04 22:26Z, card comment `1878722744116315968`):

- tarball sha256: `1fb6ef4fae447af14f1e3b1028334f39146d181a66a4cce2848d4f741c636340`
- registry `dist.integrity` matched at pack time
- the full extracted package and hash packet is attached to RL02 (card `1878439133156738819`)

All line numbers and per-file sha256 values below are quoted from that packet, not
re-derived in the sandbox.

## 1. Strict config schema — where a new `agents.*` key must be registered

File: `dist/zod-schema-DN2u5FdA.mjs`
(whole-file sha256 `8c529aa3affc863301c419667e4401308a260aa285fce9f74e5f1c2c8541a428`)

| Anchor | Content | Meaning |
|---|---|---|
| L89 | `const AgentDefaultsSchema = object({` | schema for `agents.defaults` |
| L269 | `maxConcurrent: number().int().positive().optional(),` | the existing **global** default run limit |
| L270–273 | `subagents: object({ … maxConcurrent … maxSpawnDepth … maxChildrenPerAgent … })` | subagent run limits, still defaults-scoped |
| L305 | per-agent entry = `AgentEntrySchema.omit({ id: true }).extend({ default: boolean().optional() })` | per-agent overrides live in `AgentEntrySchema` |

**Conclusion recorded from the packet:** OpenClaw 2026.9.5 config validation is
strict. A per-agent concurrency key must be added to `AgentEntrySchema`, and its
default to `AgentDefaultsSchema`; any config key rendered without the matching
schema extension is rejected at load. This is why a chart-render-only change is
unsafe and why schema, rendering, and admission behavior must ship together.

Note: existing `agents.defaults.maxConcurrent` / `subagents.maxConcurrent` are
global/default run limits. They do not form one combined per-agent admission
limit across inbound thread sessions and subagents (RL01 P0 research, 13:07Z).

## 2. Common admission seam — candidate anchors

Primary candidate file: `dist/session-placement-admission-BzwOsL_E.mjs`
(187 lines, whole-file sha256 `eed0cfa4bd470227e09bd8a62bb9bb8003d8e85c89f3f7492cb0c7df5a7ed88c`)

| Anchor | Symbol | Role |
|---|---|---|
| L22 | `shouldNoteLaneWait` | uses `queuedCount` / `activeCount >= maxConcurrent` — a lane queue already exists |
| L36 | `resolveEmbeddedRunSessionLanePolicy(trigger, inputProvenance)` | lane policy resolution per trigger/provenance |
| L60 | `installSessionPlacementAdmissionProvider(provider)` | **pluggable admission provider hook** |
| L78 | `withSessionPlacementTurnAdmission(claim, params, task, onAdmitted)` | admission wrapper around a turn |
| L117 | `withLocalSessionPlacementTurnSettlement` | the release path |

Recorded importers of this module (from the packet):
`run-executor.runtime-4SVuXm9s.mjs`, `agent-runner.runtime-DRp6jmuv.mjs`,
`embedded-agent-BEeEP6_K.mjs`, `attempt-execution.runtime-BAZg0UFu.mjs`,
`server-worker-placement-startup-DKgPfp0-.mjs`, `btw-CFjStdaF.mjs`,
`compaction-successor-b2AYBhBF.mjs`,
`diagnostic-stuck-session-recovery.runtime-BQ4YzQWG.mjs`.

Subagent spawn path: `dist/sessions-spawn-tool-CE1WiS6Q.mjs`
(whole-file sha256 `a3c584632359d1e91b8ac5825b83e0d6b434bcc83da9d4c172f4e9b154a848ab`)
also references `maxConcurrent`.

### Provider-hook hunch — stated, not yet confirmed

Hunch (from the packet author, to be verified against the extracted dist): the
`installSessionPlacementAdmissionProvider` hook (L60) may allow a per-agent cap
to be installed **behind a provider** with no deep runtime patch — but only if
both (a) inbound root/thread turns and RPC/followups, and (b) `sessions_spawn`,
pass through `withSessionPlacementTurnAdmission` (L78).

**What this record can and cannot say:** the importer list shows the admission
module is wired into the run executor, agent runner, embedded agent, attempt
execution, and worker placement startup paths — consistent with a common seam.
Whether `sessions-spawn-tool-CE1WiS6Q.mjs` routes its `maxConcurrent` accounting
through the same provider hook (rather than an independent check) is **not
established by the packet** and must be confirmed by reading the extracted dist
in an environment that has it (the RL02 packet location), before any patch design
is approved. Same-thread reuse, shared inbound+subagent accounting, and
release-in-`finally` (settlement at L117) carry the same caveat.

## 3. Proposed config shape and chart render point

**Proposed shape (design only):** a default plus per-agent override, with `0`
meaning unlimited (rollback-safe: cap `0` restores today's behavior).

- default: one new key under `AgentDefaultsSchema` (see section 1, L89/L269 area)
- per-agent: the matching key on `AgentEntrySchema` (section 1, L305)

**Starting cap rationale (from RL01, measured 2026-10-04):**
fixed gateway RSS ≈ 1.5 GiB; per-live-session set ≈ 330 MiB worst case
(two palace Python children ~90 MiB each + relays/anchors ~60–75 MiB each).
70% of the 6 GiB limit = 4.2 GiB. Default **N=1** with `main=2` gives at most
8 simultaneous hub sessions: 1.5 + 8×0.33 = **4.14 GiB (~69%)**.
Revisit only after a reviewed off-hours/spoke canary measures actual peak RSS.

**Chart render point:** `charts/axle-spoke/templates/configmaps.yaml`, alongside
the existing render of `agents.defaults.maxConcurrent` from the selected profile
(`standard=4`) and `agents.defaults.subagents.maxConcurrent`. A future
`gateway.agents.sessionConcurrency` fleet value (e.g. `hub/agents-values.yaml`)
would render there — but only after the runtime schema key exists (section 1);
rendering it earlier would crash strict validation on the hub.

## Explicitly out of scope for this record

No rendered runtime key, no chart/values/schema change, no gateway-image patch
body, no fleet change, no load test, no merge, no apply. Implementation slices
that may follow, each independently reviewed: (1) runtime schema + admission
provider patch behind the L60 hook, if the hunch is confirmed; (2) chart values/
schema/render plumbing; (3) fleet values selecting default 1 / main 2;
(4) Mateo's canary load test (~15 concurrent threads, peak sessions and peak RSS
recorded, every thread eventually answered).

## Sources

- Card RL01 `1878438989057230593`: P0 research report (13:07Z), deterministic-route
  assessment (16:33Z), Casey decisions `1878692928797279868` (research-first slice)
  and `1878753521952621873` (option A: `docs/status/**` path).
- Verified anchor packet: card comment `1878722744116315968`; full extracted
  package on RL02 card `1878439133156738819`.
- `brightwire-ai/axle:charts/axle-spoke/templates/configmaps.yaml` (render point).
