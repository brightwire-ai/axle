# Spoke decommission preview

Design note for the first phase of a governed spoke decommission. Hub admins can inspect what a retirement would touch. This phase does not delete, retire, or change discovery.

## Purpose

A migrated or retired spoke can stay visible and leave dedicated resources running. Operators need a preview scoped to the source hub before any later cleanup. The preview is a dry run: it inventories resources, marks what must stay, and lists backup choices.

## Default off

The Control API serves `GET /api/tenants/:slug/decommission-preview` only when `SPOKE_DECOMMISSION_PREVIEW_ENABLED=true`. The hub chart value `controlApi.spokeDecommissionPreview.enabled` stays `false`. With the flag off the route answers 404 and does not collect inventory.

Hub Pulse shows the same preview at `/fleet/<slug>/decommission` only when `FEATURE_SPOKE_DECOMMISSION_PREVIEW=true`. The page and its link stay hidden while that flag is off. The page is for hub admins and reads the Control API with the admin token. It never offers an execute action.

## What the preview returns

The response is scoped to the source hub and the named spoke:

- Workloads, schedules, reconcilers, storage, and dedicated cloud resources that belong to that spoke.
- Shared infrastructure marked protected, including hub and platform resources.
- An optional destination hub, also marked protected. Destination-hub resources are never cleanup candidates.
- Backup scope choices (`none`, `data`, `data-and-config`) and retention choices (7, 30, 90, 365 days), with a coarse retention-cost estimate and recoverability `unverified`.

`dryRun` is always `true`. `writes` is always empty. `execution.available` is always `false`.

Categories the current read-only diagnostics lane cannot list (schedules, storage, dedicated cloud objects) are reported as unobserved. The preview does not add cluster roles or cloud credentials.

## What this phase does not do

- No deletion, retirement, backup write, or discovery change.
- No lifecycle decision records and no approval flow.
- No POST or other execute route.
- An already-retired spoke can still be previewed. Its registry status is left unchanged.

Later phases can add approved execution. Those steps stay out of this change.

## Callers

Hub token, hub-admin human, and a hub-agent token with `tenants:read` may read the Control API preview. Hub Pulse admits hub admins only. A tenant token is refused. The hub slug itself is not a spoke target.
