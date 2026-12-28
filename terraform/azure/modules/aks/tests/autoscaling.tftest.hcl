# Offline plan test of workload-pool autoscaling. Defaults stay a fixed count.
#   terraform init -backend=false && terraform test

mock_provider "azurerm" {
  mock_resource "azurerm_user_assigned_identity" {
    defaults = {
      id           = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-aks"
      principal_id = "44444444-4444-4444-4444-444444444444"
      client_id    = "55555555-5555-5555-5555-555555555555"
    }
  }

  mock_resource "azurerm_kubernetes_cluster" {
    defaults = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.ContainerService/managedClusters/aks-ax1"
    }
  }
}

variables {
  name_prefix                    = "ax1"
  location                       = "eastus2"
  resource_group_name            = "rg-ax1-platform"
  tenant_id                      = "00000000-0000-0000-0000-000000000000"
  nodes_subnet_id                = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-network/providers/Microsoft.Network/virtualNetworks/vnet-ax1/subnets/nodes"
  network_resource_group_id      = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-network"
  log_analytics_workspace_id     = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.OperationalInsights/workspaces/log-ax1"
  container_insights_dcr_enabled = false
}

run "defaults_leave_autoscaling_off" {
  command = plan

  assert {
    condition = (
      azurerm_kubernetes_cluster_node_pool.workload.auto_scaling_enabled == null &&
      azurerm_kubernetes_cluster_node_pool.workload.min_count == null &&
      azurerm_kubernetes_cluster_node_pool.workload.max_count == null &&
      azurerm_kubernetes_cluster_node_pool.workload.node_count == 3 &&
      length(azurerm_kubernetes_cluster_node_pool.workload_extra) == 0
    )
    error_message = "Unset bounds keep a fixed workload node_count and do not create an extra pool."
  }
}

run "workload_pool_autoscaling_omits_node_count" {
  command = plan

  variables {
    workload_node_count = 9
    workload_min_count  = 2
    workload_max_count  = 4
  }

  assert {
    condition = (
      azurerm_kubernetes_cluster_node_pool.workload.auto_scaling_enabled == true &&
      azurerm_kubernetes_cluster_node_pool.workload.min_count == 2 &&
      azurerm_kubernetes_cluster_node_pool.workload.max_count == 4
    )
    error_message = "The workload pool turns the autoscaler on at the given bounds. node_count is computed (not the configured 9); the apply/plan run below checks an existing count is kept."
  }
}

run "workload_pool_can_scale_from_zero" {
  command = plan

  variables {
    workload_min_count = 0
    workload_max_count = 1
  }

  assert {
    condition = (
      azurerm_kubernetes_cluster_node_pool.workload.auto_scaling_enabled == true &&
      azurerm_kubernetes_cluster_node_pool.workload.min_count == 0 &&
      azurerm_kubernetes_cluster_node_pool.workload.max_count == 1
    )
    error_message = "The workload pool accepts a minimum of 0."
  }
}

run "extra_pool_fixed_count_is_unchanged" {
  command = plan

  variables {
    workload_extra_pool = {
      vm_size    = "Standard_E4as_v7"
      node_count = 1
    }
  }

  assert {
    condition = (
      azurerm_kubernetes_cluster_node_pool.workload_extra[0].name == "workloadx" &&
      azurerm_kubernetes_cluster_node_pool.workload_extra[0].node_count == 1 &&
      azurerm_kubernetes_cluster_node_pool.workload_extra[0].auto_scaling_enabled == null &&
      azurerm_kubernetes_cluster_node_pool.workload_extra[0].min_count == null &&
      azurerm_kubernetes_cluster_node_pool.workload_extra[0].max_count == null &&
      azurerm_kubernetes_cluster_node_pool.workload_extra[0].temporary_name_for_rotation == "workloadxtmp"
    )
    error_message = "An extra pool with no bounds stays a fixed node_count on the default name."
  }
}

run "extra_pool_overflow_scales_from_zero" {
  command = plan

  variables {
    workload_extra_pool = {
      name         = "workload2"
      vm_size      = "Standard_D4as_v6"
      os_disk_type = "Managed"
      min_count    = 0
      max_count    = 1
    }
  }

  assert {
    condition = (
      azurerm_kubernetes_cluster_node_pool.workload_extra[0].name == "workload2" &&
      azurerm_kubernetes_cluster_node_pool.workload_extra[0].vm_size == "Standard_D4as_v6" &&
      azurerm_kubernetes_cluster_node_pool.workload_extra[0].os_disk_type == "Managed" &&
      azurerm_kubernetes_cluster_node_pool.workload_extra[0].auto_scaling_enabled == true &&
      azurerm_kubernetes_cluster_node_pool.workload_extra[0].min_count == 0 &&
      azurerm_kubernetes_cluster_node_pool.workload_extra[0].max_count == 1 &&
      azurerm_kubernetes_cluster_node_pool.workload_extra[0].temporary_name_for_rotation == "workload2t"
    )
    error_message = "An overflow pool uses the given name, min 0, and does not send node_count."
  }
}

run "workload_bounds_must_be_paired" {
  command = plan

  variables {
    workload_max_count = 4
  }

  expect_failures = [azurerm_kubernetes_cluster_node_pool.workload]
}

run "workload_min_without_max_fails_cleanly" {
  command = plan

  variables {
    workload_min_count = 2
    workload_max_count = null
  }

  expect_failures = [azurerm_kubernetes_cluster_node_pool.workload]
}

run "workload_max_must_cover_min" {
  command = plan

  variables {
    workload_min_count = 4
    workload_max_count = 2
  }

  expect_failures = [azurerm_kubernetes_cluster_node_pool.workload]
}

run "extra_pool_bounds_must_be_paired" {
  command = plan

  variables {
    workload_extra_pool = {
      vm_size   = "Standard_E4as_v7"
      min_count = 0
    }
  }

  expect_failures = [var.workload_extra_pool]
}

run "extra_pool_fixed_count_cannot_be_zero" {
  command = plan

  variables {
    workload_extra_pool = {
      vm_size    = "Standard_E4as_v7"
      node_count = 0
    }
  }

  expect_failures = [var.workload_extra_pool]
}

run "extra_pool_name_must_be_a_node_pool_name" {
  command = plan

  variables {
    workload_extra_pool = {
      name    = "Workload2"
      vm_size = "Standard_E4as_v7"
    }
  }

  expect_failures = [var.workload_extra_pool]
}

run "extra_pool_name_must_not_collide_with_rotation_name" {
  command = plan

  variables {
    workload_extra_pool = {
      name    = "workloadxxxt"
      vm_size = "Standard_E4as_v7"
    }
  }

  expect_failures = [var.workload_extra_pool]
}

run "extra_pool_name_cannot_be_system" {
  command = plan

  variables {
    workload_extra_pool = {
      name    = "system"
      vm_size = "Standard_E4as_v7"
    }
  }

  expect_failures = [var.workload_extra_pool]
}

run "extra_pool_name_cannot_be_workload" {
  command = plan

  variables {
    workload_extra_pool = {
      name    = "workload"
      vm_size = "Standard_E4as_v7"
    }
  }

  expect_failures = [var.workload_extra_pool]
}

# Apply, then plan with a different workload_node_count. The live count must stay.
run "apply_fixed_workload_count" {
  command = apply

  variables {
    workload_node_count = 3
  }

  assert {
    condition     = azurerm_kubernetes_cluster_node_pool.workload.node_count == 3
    error_message = "The fixed pool records its node_count."
  }
}

run "plan_does_not_reset_count_when_autoscaling_turns_on" {
  command = plan

  variables {
    workload_node_count = 9
    workload_min_count  = 2
    workload_max_count  = 4
  }

  assert {
    condition = (
      azurerm_kubernetes_cluster_node_pool.workload.auto_scaling_enabled == true &&
      azurerm_kubernetes_cluster_node_pool.workload.min_count == 2 &&
      azurerm_kubernetes_cluster_node_pool.workload.max_count == 4 &&
      azurerm_kubernetes_cluster_node_pool.workload.node_count == 3
    )
    error_message = "Turning autoscaling on must keep the live node_count, not apply workload_node_count."
  }
}

run "apply_autoscaling_keeps_count" {
  command = apply

  variables {
    workload_node_count = 9
    workload_min_count  = 2
    workload_max_count  = 4
  }

  assert {
    condition     = azurerm_kubernetes_cluster_node_pool.workload.node_count == 3
    error_message = "Applying autoscaling must not write a new node_count."
  }
}

run "later_plan_still_keeps_count" {
  command = plan

  variables {
    workload_node_count = 1
    workload_min_count  = 2
    workload_max_count  = 4
  }

  assert {
    condition     = azurerm_kubernetes_cluster_node_pool.workload.node_count == 3
    error_message = "A later plan must not reset the live node_count while autoscaling stays on."
  }
}

run "apply_fixed_extra_pool" {
  command = apply

  variables {
    workload_node_count = 3
    workload_extra_pool = {
      vm_size    = "Standard_E4as_v7"
      node_count = 1
    }
  }

  assert {
    condition     = azurerm_kubernetes_cluster_node_pool.workload_extra[0].node_count == 1
    error_message = "The extra pool records its fixed node_count."
  }
}

run "overflow_plan_keeps_extra_count" {
  command = plan

  variables {
    workload_extra_pool = {
      vm_size      = "Standard_E4as_v7"
      node_count   = 5
      min_count    = 0
      max_count    = 1
      os_disk_type = "Managed"
    }
  }

  assert {
    condition = (
      azurerm_kubernetes_cluster_node_pool.workload_extra[0].name == "workloadx" &&
      azurerm_kubernetes_cluster_node_pool.workload_extra[0].auto_scaling_enabled == true &&
      azurerm_kubernetes_cluster_node_pool.workload_extra[0].min_count == 0 &&
      azurerm_kubernetes_cluster_node_pool.workload_extra[0].max_count == 1 &&
      azurerm_kubernetes_cluster_node_pool.workload_extra[0].node_count == 1
    )
    error_message = "Turning the extra pool into an overflow pool must keep its live node_count."
  }
}
