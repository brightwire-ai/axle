# modules/aks

Creates the AKS cluster.

- `aks-<prefix>` with `sku_tier` Free (small) or Standard (standard), OIDC issuer and workload identity on,
  Azure CNI Overlay with the Cilium dataplane and network policy, Entra RBAC (`azure_rbac_enabled`, admin
  groups from `admin_group_object_ids`), local accounts disabled, Azure Policy on, Key Vault secrets
  provider add-on off (ESO syncs secrets), image cleaner on.
- Control-plane identity `id-<prefix>-aks` with Network Contributor on the network resource group,
  granted before the cluster is created (subnet join, outbound IP, NGINX Gateway Fabric edge IP).
- Pools: `system` (critical add-ons only, default 2 x `Standard_D2as_v5`) and `workload` (`vm_size`,
  `count`, `zones`, OS disk type). Optional `workload_min_count` and `workload_max_count` turn the cluster
  autoscaler on for `workload` (a minimum of 0 is allowed). With both unset, the pool stays a fixed
  `node_count` and Terraform does not set autoscaler attributes. While they are set, `node_count` is omitted
  so a later scale-up or scale-down is not reset. `workload_extra_pool` is an optional second User pool
  (default name `workloadx`, or `name` to adopt an existing pool) with the same optional bounds.
- Container insights: `oms_agent` with managed-identity auth plus an association to the data collection
  rule from `modules/observability`.

Inputs that matter: `sku_tier`, `outbound_type` (`loadBalancer` with `outbound_ip_address_ids` for small,
`userAssignedNATGateway` for standard), `api_server_authorized_ip_ranges`, the workload pool variables.

OS disks: `Standard_E4as_v5` and `Standard_D2as_v5` have no cache or temp disk, so Ephemeral OS disks are
not available on them and both pools default to `Managed`. To use Ephemeral, switch to an `...ads_v5`
size (for example `Standard_E4ads_v5`) and set `workload_os_disk_type = "Ephemeral"` with an
`os_disk_size_gb` that fits its temp disk.

Outputs: `cluster_name`, `cluster_id`, `oidc_issuer_url`, `kubelet_identity`, `node_resource_group`,
`node_resource_group_id`, `get_credentials_command`, `api_server_service_ip` (first address of `service_cidr`,
the `kubernetes` Service; axle-hub `keycloak.realmBootstrap.network.apiServerCidrs`), `pod_cidr` (Keycloak's
`KC_PROXY_TRUSTED_ADDRESSES` on the ngf edge). No kubeconfig is output.

Workload pool autoscaling and adopting an existing extra pool: docs/runbooks/azure-foundation.md,
"Workload pool autoscaling".

Workload pool upgrades: set exactly one of `workload_max_surge` (default `"1"`) and `workload_max_unavailable`.
The env profiles set `workload_max_unavailable = "1"` (azurerm sends `maxSurge = 0`), so an upgrade drains one node
at a time instead of adding a surge node that a new subscription's 10-vCPU family quota cannot hold
(docs/runbooks/azure-foundation.md, "VM quota and upgrades without a surge node"). Changing it is in-place.
Test: `terraform init -backend=false && terraform test` in this directory.
