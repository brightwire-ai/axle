---
name: openclaw-gateway-update
description: >-
  Canary-first upgrade doctrine for gateway images, packs, charts and modules in Axle: a
  candidate digest soaks on the canary spoke by fleet PR, verification runs, then the stable
  pin in versions.yaml moves in roster order, each step a PR; rollback is a revert. Use when a
  new signed digest or chart version is available. Do NOT roll anything in place.
metadata:
  owner: main
  version: 1.0.1
  verification: fixtures/openclaw-gateway-update.eval.yaml
  origin: "seed hub tier; triage REWRITE (canary-first doctrine as Deployment-agent pin-bump PRs, PRD 13.4); hub-customer 0.1.0: three role seats (main, engineering, reviewer), no persona names"
---

# Gateway, pack, chart and module updates (canary first)

## What moves and where

| Artefact | Candidate pin | Stable pin |
|---|---|---|
| Gateway image | `spokes/canary/values.yaml` `images.gateway` | `versions.yaml` (fleet-wide values) |
| Agent pack | `spokes/canary/values.yaml` `pack.image` + `pack.version` | `versions.yaml` `packs.<name>` |
| Spoke chart | `versions.yaml` `axle.charts.axle-spoke` (canary follows the stable pin unless overridden) | same |
| Module chart | `spokes/canary/modules.yaml` entry `version` | `versions.yaml` `modules.<name>` |

Only digest-pinned images and exact chart versions; admission rejects tags.

## Procedure

1. **Candidate**: the build log prints the digest (`PACK_DIGEST`, image digest); confirm the
   cosign signature record exists (CI does this) and the digest is what the PR pins.
2. **Canary PR** (runner brief): pin the candidate on the canary only; PR text carries the
   build id, the source commit and what changed. CI validates; a human merges.
3. **Soak**: the roster's window (default 24 h). Verify: pod restarted cleanly, init logs
   (`pack signature ok`, `pack verified`), `diagnostic` directive (plugins, skills, exec denied),
   a functional check by chat, no new error classes in `fleet-health`.
4. **Promote PR**: move the stable pin in `versions.yaml`; roster order applies if the fleet
   has more than one spoke and the change is per-spoke.
5. **Verify each spoke** after Argo syncs (same checks as the canary).
6. **Rollback** is a revert PR of the last pin change; never a manual edit.

## Rules

- One artefact class per PR; never bundle a gateway image with a pack digest.
- Never promote without the soak evidence written on the PR.
- A verify-pack failure on the canary is a **stop**, not a retry with verification disabled.
- Pack `version` and `image` move together; the fleet `controlApi.tenants[].packVersion`
  follows. A pin scalar (`versions.yaml` chart, pack or module pins; `packVersion`, `pack.image`,
  `pack.version` on an existing tenant) is not a tenant-list or canary-section change and does not
  need `human_review_card`. Adding or removing a tenant, or editing `roster.yaml`, `bootstrap/**`,
  or a `hub/values.yaml` tenant or canary section, does: Admin Review card first, directive quoted
  and linked, `human_review_card` on the brief.

## Verification

- The PR body links the build, the digest and the soak evidence.
- Post-promotion, every spoke's telemetry shows the new expected hashes.
