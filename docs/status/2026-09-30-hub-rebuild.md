# Hub rebuild (GT12)

| Field | Value |
|---|---|
| Date | 2026-09-30 |
| Plan | `docs/plan/gateway-templates-plan.md` GT10–GT12 |
| ADR | ADR-009 Accepted (hub redeployed from the template) |
| Pack | hub 0.3.0 `@sha256:e5a8691c` |

## What ran

| Step | Result |
|---|---|
| Single bot account | Merged 2026-09-29 in the fleet repository. One Mattermost account (`main` = Carlos). Specialist bot accounts removed from the gateway. |
| Chart / sidecar | Fleet pin update. Chart `0.0.0-dev.20260930132006`, sidecar `4dddeff4`. `archive-personas` writes a boot request; compose-config moves the trees before the gateway starts. |
| Engineering token | Re-minted with `digest:read` (Secret Manager version 3). Digest read from the gateway pod returned 200. The previous engineering token is revoked. |
| GT11 | Deactivated in hub-chat: `sonya-support`, `mateo-reliability`, `diego-deployment`, `miguel-modelops`, `gabriela-governance`. `carlos-admin` stays. Go-ahead is on HR01. |
| GT12 | Directive `d328d333-47e9-446d-9a28-19319d842015`. Backup, then 18 trees moved to `archive/personas/gt12-2026-09-30` (`main`, `sonya-support`, `mateo-reliability`, `diego-deployment`, `miguel-model-ops`, `engineering`, `reviewer`, `governance`, plus the roster file). Compose-config reseeded each pack persona, including Carlos's `MEMORY.md`, from pack 0.3.0. The shared palace was left in place. |

## Verify

- `hub-agents` Synced/Healthy. Gateway pod Running. Mattermost connected only as `@carlos-admin`.
- Wiki cron `hub-wiki-upkeep` is declared on `engineering` (`0 13 * * *` UTC).
- An earlier directive the same day (`f0e7eda0`, and `4e0b3945` on 2026-09-29) failed before anything moved: the sidecar's `/state` mount is read-only, so it could not create `archive/`. A follow-up Axle change moved that work into the init container. A separate Axle change adds `sidecar.stateWritable` (default false) and is not what the hub is pinned to.

## Still open

Five conflicted Axle drafts were left in place because they were still the only copy of that work; one earlier draft was closed and replaced by a merged change. Allowlist widenings stay with the operator.

## Second run and verification (coordinator seat, 2026-09-30 14:00Z)

- **Duplicate archive.** Directive `fd565946-b0b4-4669-bc2b-160ae679703c` ran 23 minutes after `d328d333`. Two sessions were driving GT12 in parallel. It took a fresh backup (`gs://example-project-b-hub-backups/hub/state-2026-09-30T13-51-58-714Z.tar.gz`) and moved 15 trees to `archive/personas/hub-rebuild-2026-09-30`. Those trees were the 0.3.0 seeds of the first run: main `MEMORY.md` is 1 529 bytes there, against 13 937 bytes plus `legacy-hub/` in `gt12-2026-09-30`. **The legacy hub state is in `gt12-2026-09-30`.** Compose-config reseeded all seven seats again.
- **Memory index.** Moving `openclaw-agent.sqlite` left each seat's index empty, with vector search paused (`metadata_missing`). Startup logged "Skipped missing registered agent database". Rebuilt with `openclaw memory status --index --agent <id>` for all seven seats: 1/1 files, 10–13 chunks each.
- **F9 checks (all pass):**
  - `openclaw agents list --bindings`: seven seats, one route (`mattermost accountId=main` → `main`).
  - Mattermost connected only as `@carlos-admin`.
  - `hub-wiki-upkeep` is on `engineering`.
  - A non-delivering turn on `main` (session `gt12-verify`) answered from the 0.3.0 `MEMORY.md` ("Carlos — Chief of Staff … route to the six backplane seats"). `sessions_send` reached all six backplane seats, and each replied with its id and role.

## Follow-ups

- **O1 queue drain missing.** No support-triage cron exists on `sonya-support`: the only per-seat jobs are the `skill-collection-review-*` jobs, `heartbeat-main` and Memory Dreaming. The hub pack needs a declared cron if Sonya drains the queue.
- **Legacy recall entries survive.** `memory-core` short-term recall (plugin state) still holds 49 entries on `main`; the archive does not cover plugin state. Decide whether to clear it or let Dreaming age it out (maxAgeDays 30).
- **Diagnostic noise.** Every `openclaw` CLI call on the hub prints `[litellm-end-user]` undici require diagnostics from an earlier agent-packs change included in pack 0.3.0.
- **Handler follow-up.** `archive-personas` should also move the `openclaw-agent.sqlite.*-lock` / `-writer` files, and rebuild the index after reseeding.
