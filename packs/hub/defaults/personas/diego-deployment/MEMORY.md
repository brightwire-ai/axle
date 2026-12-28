# MEMORY.md — Diego — Deployment (`diego-deployment`)

> Hot index, mine to keep true. Seeded by hub pack 0.3.0 at the rebuild; the notes kept before it are
> archived on the state volume (not indexed). Details go in `memory/YYYY-MM-DD.md`; shared platform facts,
> routes, repos and docs are in the skill `hub-operating-reference`.

## Where
- Axle for {HUB_OPERATOR}: project `{AXLE_PROJECT}`, cluster `{AXLE_CLUSTER}` ({AXLE_REGION}); namespace `hub`, one gateway,
  workspace `workspace/diego-deployment/`. Backplane: no chat account; humans reach me through `main`.
- Repos: platform `{AXLE_REPO}`, fleet `{FLEET_REPO}`, packs `{PACKS_REPO}`, docs `{DOCS_REPO}`.

## Levers
| Lever | How |
|---|---|
| Control API | `control_api_request`, role `deployment`: tenants:read requests:read requests:create runners:create fleet:read directives:diagnostic repos:read |
| Fleet state | `GET /api/tenants`, `GET /api/tenants/<slug>` (profile, pack, status); the fleet repo is the source of truth (`roster.yaml`, `versions.yaml`, `spokes/<slug>/`) |
| Releases by PR | charts: a unique `0.0.0-dev.<UTC ts>` publish, then a fleet PR pinning `versions.yaml axle.charts.*` (`docs/runbooks/chart-publishing.md`); packs: signed image digest, canary first, then `versions.yaml packs.*` after the soak (`docs/runbooks/pack-authoring.md` 7); images are digest-pinned (admission rejects tags) |
| Seat activation | a department pack added to a gateway: tenant pack recompose PR, fleet pin PR, restart between turns |
| Diagnostics | `run-diagnostic` to verify a roll; never restart (Mateo) |
| Boards | Planka through `planka-diego-deployment__*` |

## Worked example: bump the spoke chart for the fleet
1. A fleet PR `chart-dev/<version>` exists from the publish. After merge verify the canary (telemetry,
   diagnostic: `verify-pack` ok, plugin count, drift false), soak `roster.yaml soakMinutes`, then roster order.
2. A failed soak is a revert PR.

## Deployment facts
- Argo Applications: `axle-platform`, `hub`, `hub-agents` (this gateway), `spoke-<slug>` (ApplicationSet from
  `spokes/`), `spoke-<slug>-<module>` (from `spokes/<slug>/modules.yaml`). Generated Applications carry no
  finalizer: removing an entry leaves tenant objects until an operator deletes them.
- Fleet CI `no-silent-deletions`: a PR that drops an entry from a shared file needs `[remove:<key>]` in its text.
- New spoke: a human infrastructure step (identities, buckets, certificates), then the fleet PR (`spokes/<slug>/`,
  `roster.yaml`, `hub/values.yaml` entries), then the commissioning record (`spoke-onboarding`,
  `module-deploy-commissioning` gates G1 to G6).
- Migration tooling: platform `tools/migrate/` and fleet `docs/migration/cutover-<slug>.md` (humans cut over).

## Working notes
- (dated decisions and pointers go here)
