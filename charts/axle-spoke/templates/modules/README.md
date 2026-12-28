# Modules are not embedded here

`modules.<name>.enabled` in the spoke values is an opt-in flag only (PRD 14.2,
M2). This chart does not render module workloads and never will: a module is a
package in `axle/modules/<name>/` with its own chart, `data-contract.yaml`,
migrations, verification suite, and `module.yaml` (M1).

How a module reaches a spoke:

1. `spokes/<slug>/modules.yaml` in the fleet repo lists the opt-ins:
   `modules: [{name: planka, enabled: true, values: {...}}, ...]` (schema
   `$defs.moduleEntry`; the map form `modules.<name>.enabled` is still accepted
   as flags only). The stable version per module is pinned in the fleet's
   `versions.yaml` and mirrored into the bootstrap chart
   (`moduleApplicationSet.versions`); an entry may set `version` to run ahead.
2. The `spoke-modules` ApplicationSet (charts/axle-argocd-bootstrap) creates
   one Application `spoke-<slug>-<name>` per entry in project `spoke-<slug>`,
   sourcing chart `module-<name>` from the chart registry with this spoke's
   `values.yaml` plus the entry's `values`. Composition is a separate
   Application per module, not a subchart here, so a module upgrade never
   re-renders the gateway and a module's lifecycle hooks (pre-upgrade backup,
   migration Job, verify Job) run as Argo hooks of their own Application (M5).
   `enabled: false` scales the module to zero and keeps its data;
   `state: uninstall` with `retainDataUntil` keeps only the data (M6).
3. Module pods inherit this chart's network baseline: they label themselves
   `axle.dev/cloudsql-client: "true"` to reach the tenant's own database
   (`allow-cloudsql-clients`) and `axle.dev/same-namespace: "true"` when they
   need intra-namespace traffic (`network.allowSameNamespace`). They may not
   reach the Kubernetes API, other tenants, or the hub (M3).
4. The flags rendered by this chart surface in `NOTES.txt` and in the
   `axle-tenant.json` metadata read by the sidecar so telemetry can report
   what the tenant opted into; the governed gateway registers the module's
   tools for this tenant on install (M8).

Nothing in this directory renders Kubernetes objects.
