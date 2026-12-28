# Offline plan test of modules/aks upgrade settings with a mocked provider:
#   terraform init -backend=false && terraform test
# A new subscription has a 10-vCPU quota per VM family; two E4 workload nodes fit it, a surge node does not.

mock_provider "azurerm" {
  mock_resource "azurerm_user_assigned_identity" {
    defaults = {
      id           = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-aks"
      principal_id = "44444444-4444-4444-4444-444444444444"
      client_id    = "55555555-5555-5555-5555-555555555555"
    }
  }
}

variables {
  name_prefix                = "ax1"
  location                   = "eastus2"
  resource_group_name        = "rg-ax1-platform"
  tenant_id                  = "00000000-0000-0000-0000-000000000000"
  nodes_subnet_id            = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-network/providers/Microsoft.Network/virtualNetworks/vnet-ax1/subnets/nodes"
  network_resource_group_id  = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-network"
  log_analytics_workspace_id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.OperationalInsights/workspaces/log-ax1"
  # Not under test here; the env test covers container insights.
  container_insights_dcr_enabled = false
}

run "workload_pool_without_surge" {
  command = plan

  variables {
    workload_max_surge       = null
    workload_max_unavailable = "1"
  }

  assert {
    condition = (
      azurerm_kubernetes_cluster_node_pool.workload.upgrade_settings[0].max_surge == null &&
      azurerm_kubernetes_cluster_node_pool.workload.upgrade_settings[0].max_unavailable == "1" &&
      azurerm_kubernetes_cluster.this.default_node_pool[0].upgrade_settings[0].max_surge == "1"
    )
    error_message = "No surge node on the workload pool (one node drained at a time); the system pool keeps surge 1."
  }
}

run "default_keeps_surge" {
  command = plan

  assert {
    condition = (
      azurerm_kubernetes_cluster_node_pool.workload.upgrade_settings[0].max_surge == "1" &&
      azurerm_kubernetes_cluster_node_pool.workload.upgrade_settings[0].max_unavailable == null
    )
    error_message = "The module default is one surge node (the env profiles turn it off)."
  }
}

run "surge_and_unavailable_both_set_fail" {
  command = plan

  variables {
    workload_max_surge       = "1"
    workload_max_unavailable = "1"
  }

  expect_failures = [var.workload_max_unavailable]
}
