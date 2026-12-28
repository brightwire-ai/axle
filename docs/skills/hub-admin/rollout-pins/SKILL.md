---
name: rollout-pins
description: "Roll an image, pack, or chart pin out to spokes and the hub safely: pins only after main publishes, batched per spoke, merged by merge class, after an idle check and in a quiet window, verified on the spoke, rolled back by re-pinning the previous digest. Use when a merged platform change needs to reach a spoke or the hub. Do NOT use to build images (the build pipeline), to change merge classes, or for a tenant's own content changes."
---

# Rollout pins

A merged platform change is not live until a pin in the hub's fleet repo points at its published artifact and the spoke has picked it up and passed a check. This skill is the order of operations. The hub-specific facts (fleet repo name, which spokes have business hours, canary order) are in the hub's fleet repo README and the policy file, not here.

Load this at run time with `docs_read`, repo `platform`, path `docs/skills/hub-admin/rollout-pins/SKILL.md`. Read the change's card and its comments first (the last `### Learned` and `### Next` are the handoff), then `operator_policy`. When the hub's memory tools are live (PRD hub admin kit phase 10c): `hub_memory_search` on the card title, then `hub_memory_catchup` with your harness for what was filed since its last run. A harness without them still has the card and the policy, which carry most of the value ([README](../README.md#session-start)). The [trust model](../README.md#trust-model) applies.

## Order

1. **Published first.** Pin only an artifact that `main` already published (image digest, chart version, pack release on `releases:main`). Never pin a branch build.
2. **Canary.** Pin the canary spoke first when the hub has one: the fleet `roster.yaml` `canary`, then `order`. Never use a slug from memory, and never one in the roster `retired` list. Wait for its sync, its check (step 6) and `soakMinutes` before the rest. When the canary is a customer spoke, follow the canary runbook `docs/operations/canary-spoke.md` and the hub fleet README canary section: its business hours, a named watcher, no agent-alone approval, and the promotion criteria there.
3. **Batch per spoke.** One fleet pull request per spoke (or one per hub-wide file) that carries every pending pin for that spoke, so the gateway restarts once.
4. **Idle check and quiet window.** Before merging a pin that restarts a spoke gateway, run the idle check in [spoke-diagnostics](../spoke-diagnostics/SKILL.md) ("Before a pin"). An active agent turn or a spoke inside its business hours waits for the quiet window.
5. **Merge by class.** Update the branch if it is behind (`repos_pull_update_branch`), then merge only what `policy.merge` grants; list the rest for the hub admin. A tenant pin that the hub routes through the request queue goes through `requests_*` instead of a direct merge.
   - **A spoke pack pin is yellow (class a); the hub agent merges it itself** (Casey 2026-11-02). Shape: one `spokes/<slug>/values.yaml` that changes only `pack.version` and the `pack.image` `/packs/...@sha256:` digest, optionally with added `#` comment lines and with an `image: >-` block scalar kept or collapsed to one line (fleet `policies/merge-classes.yaml` depth0 `spoke-pack-pin`; no label needed). Merge it with `repos_pull_merge` once all three hold: the spoke admin or the hub admin authorised the pin (on the card, ticket or thread), the idle check and quiet window in step 4 passed, and the hub reviewer approved with checks green. `repos_pulls_overview` shows it `yellow`. A chart pin, a gateway image, `hub/values.yaml`, `versions.yaml`, any other key, or a second file in the same PR keeps its path class (red); list those for the hub admin. Restart limits below are unchanged.
6. **Verify on the spoke.** After the sync, run [spoke-acceptance](../spoke-acceptance/SKILL.md) for the change. Not done until it passes.
   - **A hub pin also needs the client drift check.** After a pin that upgrades the hub, run "Client drift after an upgrade" in [hub-diagnostics](../hub-diagnostics/SKILL.md#client-drift-after-an-upgrade). The Open WebUI Pipe and the hub admin VM poller do not follow a hub upgrade on their own. You can read the Pipe report. The VM poller check is the hub admin's step on their Mac; ask for it and record the answer.
7. **Report.** One line in the change's thread, and end the run with one `## REPORT <kind>` in the [`hub-card-report.v1`](../README.md#card-report-contract-hub-card-reportv1) shape: one paragraph, then `### Done`, `### Verified`, `### Learned`, `### Next`, and `RESULT: PASS|FAIL <one line>` on its card. `### Done` is what is pinned where, with the fleet pull request links; `### Verified` is the spoke check result; `### Learned` is a durable fact (a slow sync, a spoke's quiet window), with its source. `<kind>` is your harness: `claude-code`, `cursor`, `codex`, or `grok-bot`.

## Roll back

Re-pin the previous digest or version in the same file, with a pull request that says why. Do not revert the platform change first; the pin is the fast lever. Then open a card for the cause.

## Limits

- No pin during an active agent turn on that spoke.
- No more than one restart per spoke per window unless the hub admin asks.
- A pin to a customer-operated hub (one the platform operator does not run) is the customer's hub admin's step; write the pin and the check, do not merge it.

## Do not

- Pin an unpublished artifact, or a mutable tag.
- Split one spoke's pending pins across several restarts.
- Skip the spoke check because CI is green.
- Merge a pin the merge classes or policy do not grant.
