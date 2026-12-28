# AKS: one cluster, a system pool for critical add-ons and a workload pool.
#
# Workload identity + OIDC issuer for every Axle service account (modules/identities),
# Azure CNI Overlay with the Cilium dataplane, Entra RBAC with local accounts disabled,
# Azure Policy on. The Key Vault secrets provider add-on stays off: External Secrets
# Operator syncs secrets. Credentials: `az aks get-credentials` + kubelogin (output
# get_credentials_command); no kubeconfig is ever written to state outputs.

locals {
  cluster_name = coalesce(var.cluster_name, "aks-${var.name_prefix}")

  # Both bounds together. Either one alone fails the pool precondition, and both
  # unset leaves the fixed node_count path (no autoscaler attributes in config).
  workload_autoscaling = var.workload_min_count != null && var.workload_max_count != null
  extra_pool_name      = var.workload_extra_pool == null ? null : coalesce(var.workload_extra_pool.name, "workloadx")
  extra_autoscaling    = var.workload_extra_pool != null && var.workload_extra_pool.min_count != null && var.workload_extra_pool.max_count != null
  # Rotation name must differ from the pool name and stay within 12 characters.
  # The default pool keeps its historical name so an existing pool's plan does not change.
  extra_temporary_name = local.extra_pool_name == null ? null : (
    local.extra_pool_name == "workloadx" ? "workloadxtmp" : format("%st", substr(local.extra_pool_name, 0, 11))
  )
}

# Control-plane identity created before the cluster so Network Contributor on the
# network resource group exists when AKS first joins the subnet and claims the
# outbound IP.
resource "azurerm_user_assigned_identity" "cluster" {
  name                = "id-${var.name_prefix}-aks"
  location            = var.location
  resource_group_name = var.resource_group_name
  tags                = var.tags
}

resource "azurerm_role_assignment" "cluster_network" {
  scope                = var.network_resource_group_id
  role_definition_name = "Network Contributor"
  principal_id         = azurerm_user_assigned_identity.cluster.principal_id
  principal_type       = "ServicePrincipal"
}

resource "azurerm_kubernetes_cluster" "this" {
  name                = local.cluster_name
  location            = var.location
  resource_group_name = var.resource_group_name
  dns_prefix          = local.cluster_name
  node_resource_group = "rg-${var.name_prefix}-aks-nodes"
  kubernetes_version  = var.kubernetes_version
  sku_tier            = var.sku_tier
  tags                = var.tags

  oidc_issuer_enabled               = true
  workload_identity_enabled         = true
  local_account_disabled            = true
  role_based_access_control_enabled = true
  azure_policy_enabled              = true
  image_cleaner_enabled             = true
  image_cleaner_interval_hours      = 48
  automatic_upgrade_channel         = var.automatic_upgrade_channel
  node_os_upgrade_channel           = var.node_os_upgrade_channel

  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.cluster.id]
  }

  default_node_pool {
    name                         = "system"
    vm_size                      = var.system_node_vm_size
    node_count                   = var.system_node_count
    zones                        = var.system_node_zones
    vnet_subnet_id               = var.nodes_subnet_id
    os_disk_type                 = var.system_os_disk_type
    os_disk_size_gb              = var.system_os_disk_size_gb
    only_critical_addons_enabled = true
    temporary_name_for_rotation  = "systemtmp"
    tags                         = var.tags

    upgrade_settings {
      max_surge = "1"
    }
  }

  network_profile {
    network_plugin      = "azure"
    network_plugin_mode = "overlay"
    network_data_plane  = "cilium"
    network_policy      = "cilium"
    load_balancer_sku   = "standard"
    outbound_type       = var.outbound_type
    pod_cidr            = var.pod_cidr
    service_cidr        = var.service_cidr
    dns_service_ip      = var.dns_service_ip

    dynamic "load_balancer_profile" {
      for_each = var.outbound_type == "loadBalancer" ? [1] : []
      content {
        outbound_ip_address_ids = var.outbound_ip_address_ids
      }
    }
  }

  api_server_access_profile {
    authorized_ip_ranges = var.api_server_authorized_ip_ranges
  }

  azure_active_directory_role_based_access_control {
    tenant_id              = var.tenant_id
    admin_group_object_ids = var.admin_group_object_ids
    azure_rbac_enabled     = true
  }

  oms_agent {
    log_analytics_workspace_id      = var.log_analytics_workspace_id
    msi_auth_for_monitoring_enabled = true
  }

  lifecycle {
    ignore_changes = [
      # Auto-upgrade moves these; Terraform must not roll them back.
      kubernetes_version,
      default_node_pool[0].orchestrator_version,
    ]
  }

  depends_on = [azurerm_role_assignment.cluster_network]
}

resource "azurerm_kubernetes_cluster_node_pool" "workload" {
  name                  = "workload"
  kubernetes_cluster_id = azurerm_kubernetes_cluster.this.id
  mode                  = "User"
  vm_size               = var.workload_node_vm_size
  # azurerm 4.81 sends Count only when node_count changes, and the attribute is computed.
  # Omit it while the autoscaler is on so a later scale-up or scale-down is not reset.
  node_count                  = local.workload_autoscaling ? null : var.workload_node_count
  auto_scaling_enabled        = local.workload_autoscaling ? true : null
  min_count                   = local.workload_autoscaling ? var.workload_min_count : null
  max_count                   = local.workload_autoscaling ? var.workload_max_count : null
  zones                       = var.workload_node_zones
  vnet_subnet_id              = var.nodes_subnet_id
  os_disk_type                = var.workload_os_disk_type
  os_disk_size_gb             = var.workload_os_disk_size_gb
  max_pods                    = var.workload_max_pods
  temporary_name_for_rotation = "workloadtmp"
  tags                        = var.tags

  # One of the two is set; azurerm sends the other as 0 and keeps only the non-zero one in state. A change is in-place
  # (no rotation). The system pool keeps max_surge 1: azurerm 4.x has no max_unavailable on default_node_pool, AKS
  # rejects surge and unavailable both 0, and its D-family surge node fits the default quota.
  upgrade_settings {
    max_surge       = var.workload_max_surge
    max_unavailable = var.workload_max_unavailable
  }

  lifecycle {
    ignore_changes = [orchestrator_version]

    precondition {
      condition     = (var.workload_min_count == null) == (var.workload_max_count == null)
      error_message = "Set workload_min_count and workload_max_count together, or leave both unset for a fixed node_count."
    }

    precondition {
      condition = (var.workload_min_count == null || var.workload_max_count == null) ? true : (
        var.workload_min_count >= 0 &&
        var.workload_max_count >= var.workload_min_count &&
        var.workload_max_count >= 1 &&
        floor(var.workload_min_count) == var.workload_min_count &&
        floor(var.workload_max_count) == var.workload_max_count
      )
      error_message = "workload_min_count and workload_max_count must be integers, with min >= 0, max >= min, and max >= 1."
    }
  }
}

resource "azurerm_kubernetes_cluster_node_pool" "workload_extra" {
  count = var.workload_extra_pool == null ? 0 : 1

  name                        = local.extra_pool_name
  kubernetes_cluster_id       = azurerm_kubernetes_cluster.this.id
  mode                        = "User"
  vm_size                     = var.workload_extra_pool.vm_size
  node_count                  = local.extra_autoscaling ? null : var.workload_extra_pool.node_count
  auto_scaling_enabled        = local.extra_autoscaling ? true : null
  min_count                   = local.extra_autoscaling ? var.workload_extra_pool.min_count : null
  max_count                   = local.extra_autoscaling ? var.workload_extra_pool.max_count : null
  zones                       = coalesce(var.workload_extra_pool.zones, var.workload_node_zones)
  vnet_subnet_id              = var.nodes_subnet_id
  os_disk_type                = coalesce(var.workload_extra_pool.os_disk_type, var.workload_os_disk_type)
  os_disk_size_gb             = coalesce(var.workload_extra_pool.os_disk_size_gb, var.workload_os_disk_size_gb)
  max_pods                    = var.workload_extra_pool.max_pods
  temporary_name_for_rotation = local.extra_temporary_name
  tags                        = var.tags

  upgrade_settings {
    max_surge       = var.workload_max_surge
    max_unavailable = var.workload_max_unavailable
  }

  lifecycle {
    ignore_changes = [orchestrator_version]

    precondition {
      condition     = local.extra_temporary_name != local.extra_pool_name
      error_message = "workload_extra_pool.name collides with its rotation name. Use a shorter name, or a 12-character name that does not end in t."
    }
  }
}

# Container insights with managed-identity auth reads its configuration from a
# data collection rule (modules/observability) associated with the cluster.
resource "azurerm_monitor_data_collection_rule_association" "container_insights" {
  count = var.container_insights_dcr_enabled ? 1 : 0

  name                    = "ContainerInsightsExtension"
  target_resource_id      = azurerm_kubernetes_cluster.this.id
  data_collection_rule_id = var.data_collection_rule_id
  description             = "Container insights for ${local.cluster_name}."
}
