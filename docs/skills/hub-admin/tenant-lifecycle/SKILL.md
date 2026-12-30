---
name: tenant-lifecycle
description: "Check whether a tenant is still a live spoke of this hub before calling it RED, and record a tenant that migrates to another installation or is retired so sweeps stop targeting it. Use before any RED, directive, heal or escalation about one spoke; when a spoke's gateway is at 0 replicas or its directives time out; and the day a tenant moves to another hub or is decommissioned. Do NOT use to delete a namespace, bucket, secret or realm (those are runbook steps a human runs), or to change a canary (rollout-pins and the fleet roster)."
---

# Tenant lifecycle

Load this at run time with `docs_read`, repo `platform`, path `docs/skills/hub-admin/tenant-lifecycle/SKILL.md`.
It is the hub-admin half of the `fleet-health` pack skill's membership check (owner `mateo-reliability`). Both read
the same record: the hub's fleet repository `roster.yaml` `retired` list.

Why it exists: on 2026-11-04 a tenant that had moved to its own Azure installation two days earlier was still seeded
as live. The hourly fleet-health sweep, the heal ladder and `run-diagnostic` kept going RED against a gateway that
was at 0 replicas on purpose. The move was real, but nothing the sweeps read said so.

## Before RED: is this tenant still ours?

Run all four checks, in order, before you post a RED, send a directive, open an incident or wake anyone about one
spoke.

1. **Roster.** Run `tenants_list`. A slug missing from it is not a member. `tenants_get` may still return the slug
   with `status: decommissioned`. The Control API refuses directives to it with 409. Read the fleet `roster.yaml`
   (`docs_read`, the fleet repo) `retired` entry for the slug: `status` (`migrated` | `decommissioned`), `since`,
   `ownedBy`, `fleetRepo`, `gkeState`, `record`, `backups`.
2. **Migration records.** The slug is listed, but is it moving? Look for a cutover or rehearsal doc under fleet
   `docs/migration/` for the slug, a comment on a deliberate `gateway.replicas: 0` in `spokes/<slug>/values.yaml`,
   or a migration or retirement card on the hub boards (`planka_search_cards` with the slug).
3. **Cluster state, read-only.** `diagnostics_namespaces` (does `spoke-<slug>` exist), `diagnostics_argocd` (is
   there an Application, Synced/Healthy), `tenants_pods` (gateway replicas). Replicas at 0 with a declaration and a
   migration record is a move, not an outage. Replicas at 0 with no declaration is an outage.
4. **Owner.** A migrated tenant is owned by its new hub (`ownedBy`, `fleetRepo`). Its live health is that hub's job.
   Here: no RED, no directive, no restart, no incident, no tenant notice. If its new hub has its own admin
   assistant, hand anything real to it. Do not act on another installation.

Result in the report: one line per slug, `member` | `not a member (retired: <status>, owner <ownedBy>)` |
`listed but migrating (record: <link>) - roster fix needed`.

## Record a migration or retirement (same day)

When a tenant leaves this hub, or a check above finds a slug that left without a record:

1. **Card.** One card on the hub boards, linked from the move's own card (for example the cutover card), titled
   `Retire <slug> on <hub>`. A roster or decommission change is an Admin Review card first (fleet topology rule).
2. **Fleet PR 1, stop targeting** (class b). Remove the slug from `hub/values.yaml` `controlApi.tenants`. The
   Control API marks the row `decommissioned` and history stays. Set its Planka sweep entry to `enabled: false`. Add the
   `retired` entry in `roster.yaml`. Add a row to `docs/migration/README.md` "Tenants that left this hub". Use the
   `[remove:controlApi.tenants.<slug>]` token. This stops fleet-health, the heal ladder and directives at the next hub
   sync. Merge it first.
3. **Canary.** If the slug is the roster `canary`, name another canary in a separate PR before step 4
   ([rollout-pins](../rollout-pins/SKILL.md)).
4. **Fleet PR 2, remove the spoke** (core; the human runbook goes in the PR body). Remove `spokes/<slug>/`, the
   bootstrap tenant, the `order` entry and every hub list entry, with `[remove:...]` tokens. Generated
   Applications have no resources-finalizer, so the namespace, PVCs and secrets stay until the runbook deletes them
   after a final backup.
5. **Terraform** (core, a human applies). Move the slug from `tenant_slugs` to `retained_tenant_slugs` so its CMEK
   and its backups and audit buckets stay. Read the plan for any destroy of those.
6. **Never** delete or empty a backups bucket. Copy the last backups to a prefix the age rule does not match before
   the age rule can remove them. A retired tenant writes no new backups.

## Do not

- Re-add a retired slug to `controlApi.tenants` to "fix" a RED. That reactivates the old row.
- Read or act on the new installation from this hub.
- Print a secret name's value. Name the slot.

## Links

[spoke-diagnostics](../spoke-diagnostics/SKILL.md) · [project-sweep](../../shared/project-sweep/SKILL.md) ·
[rollout-pins](../rollout-pins/SKILL.md) · fleet operations guide, tenant lifecycle (section 7) · axle
`docs/operations/canary-spoke.md`
