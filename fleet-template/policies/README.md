# policies/

Hub-owned policy inputs referenced by name from `spokes/<slug>/values.yaml` and `hub/values.yaml`. Changes here need
a hub admin review (CODEOWNERS); `merge-classes.yaml` makes every path here `core`.

- `tool-policies/<set>.yaml`: tool policy sets by risk tier (governed gateway, PRD 14.1), written as axle-hub values
  fragments (`governedGateway.policySets.<set>`) and fed to the hub Application through
  `bootstrap/values/axle-argocd-bootstrap.yaml` `hubApplication.extraValueFiles`. Every set file a tenant names must
  be listed there, or the tenant's tool calls are denied ("tenant policy set not found"). `default` ships with the
  template; a non-empty `tools.allow` is exclusive, so keep it empty unless the set is an allow list on purpose.
- `model-allowlist.yaml`: models a tenant virtual key may call; generated from the Foundry deployments
  (`llm/models.yaml`), checked by `ci/model_catalog_guard.py`.
- `merge-classes.yaml`: merge classes (core / b / a) by path glob for this repository (and the packs repository when
  the install answers name one), plus the depth-0 review patterns. Read by the Control API merge rules.
- `delegation.yaml`: what the hub agents may approve without a human (PRD 12.1).
- `hub-admin.yaml`: the hub admin assistant's installation values and the hub admin's standing rules (handles,
  channels, hours, what the assistant may merge, when it asks, delegation routes, routine overrides and caps).
  `pr_cleanup` is this hub's repository list, stale-draft threshold, and exempt and hold labels. An empty `repos`
  list means every repository this hub's allowlist returns. Schema `hub-admin-policy.v1` (copy in
  `ci/hub-admin-policy.v1.json`), checked by `ci/hub_admin_policy_guard.py`. Read by the Control API when
  `controlApi.hubAdminPolicy.enabled` and served as MCP `operator_policy`. A hub admin's correction to the
  assistant is a pull request here.
