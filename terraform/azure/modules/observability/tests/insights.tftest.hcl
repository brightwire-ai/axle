# Offline plan of the Container Insights cost knobs with a mocked provider:
#   terraform init -backend=false && terraform test
# Defaults must match the rule as it shipped (group stream, 1m, no cap).

mock_provider "azurerm" {
  mock_resource "azurerm_log_analytics_workspace" {
    defaults = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.OperationalInsights/workspaces/log-mock"
    }
  }
  mock_resource "azurerm_log_analytics_workspace_table" {
    defaults = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.OperationalInsights/workspaces/log-mock/tables/ContainerLogV2"
    }
  }
  mock_resource "azurerm_monitor_data_collection_rule" {
    defaults = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.Insights/dataCollectionRules/dcr-mock"
    }
  }
  mock_resource "azurerm_monitor_action_group" {
    defaults = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.Insights/actionGroups/ag-mock"
    }
  }
}

variables {
  name_prefix         = "ax1"
  location            = "eastus2"
  resource_group_name = "rg-ax1-platform"
}

run "defaults_match_the_shipped_rule" {
  command = plan

  assert {
    condition = (
      azurerm_log_analytics_workspace.this.daily_quota_gb == -1 &&
      azurerm_log_analytics_workspace.this.retention_in_days == 30 &&
      azurerm_log_analytics_workspace.this.sku == "PerGB2018" &&
      tolist(azurerm_monitor_data_collection_rule.container_insights.data_flow[0].streams) == local.container_insights_group_streams &&
      tolist(azurerm_monitor_data_collection_rule.container_insights.data_sources[0].extension[0].streams) == local.container_insights_group_streams &&
      azurerm_monitor_data_collection_rule.container_insights.data_sources[0].extension[0].extension_json == jsonencode({
        dataCollectionSettings = {
          interval               = "1m"
          namespaceFilteringMode = "Off"
          enableContainerLogV2   = true
        }
      })
    )
    error_message = "Defaults stay the shipped rule: no cap, group stream, 1m interval, ContainerLogV2 on."
  }
}

run "reduced_preset_drops_perf_and_container_inventory" {
  command = plan

  variables {
    container_insights_interval    = "5m"
    container_insights_cost_preset = "reduced"
    daily_quota_gb                 = 1
  }

  assert {
    condition = (
      azurerm_log_analytics_workspace.this.daily_quota_gb == 1 &&
      local.container_insights_streams == local.container_insights_reduced_streams &&
      tolist(azurerm_monitor_data_collection_rule.container_insights.data_flow[0].streams) == local.container_insights_reduced_streams &&
      tolist(azurerm_monitor_data_collection_rule.container_insights.data_sources[0].extension[0].streams) == local.container_insights_reduced_streams &&
      contains(local.container_insights_streams, "Microsoft-ContainerLogV2") &&
      contains(local.container_insights_streams, "Microsoft-KubeEvents") &&
      !contains(local.container_insights_streams, "Microsoft-Perf") &&
      !contains(local.container_insights_streams, "Microsoft-ContainerInventory") &&
      azurerm_monitor_data_collection_rule.container_insights.data_sources[0].extension[0].extension_json == jsonencode({
        dataCollectionSettings = {
          interval               = "5m"
          namespaceFilteringMode = "Off"
          enableContainerLogV2   = true
        }
      })
    )
    error_message = "reduced: 5m interval, 1 GB/day cap, Perf and ContainerInventory dropped, container logs and KubeEvents kept."
  }
}

run "explicit_streams_win_over_the_preset" {
  command = plan

  variables {
    container_insights_cost_preset = "reduced"
    container_insights_streams     = ["Microsoft-KubeEvents", "Microsoft-ContainerLogV2"]
  }

  assert {
    condition     = tolist(azurerm_monitor_data_collection_rule.container_insights.data_flow[0].streams) == tolist(["Microsoft-KubeEvents", "Microsoft-ContainerLogV2"])
    error_message = "An explicit container_insights_streams list replaces the cost preset."
  }
}

run "interval_rejects_a_non_minute_step" {
  command = plan

  variables {
    container_insights_interval = "90s"
  }

  expect_failures = [var.container_insights_interval]
}

run "unknown_stream_is_rejected" {
  command = plan

  variables {
    container_insights_streams = ["Microsoft-NotAStream"]
  }

  expect_failures = [azurerm_monitor_data_collection_rule.container_insights]
}

run "group_stream_cannot_mix_with_individuals" {
  command = plan

  variables {
    container_insights_streams = ["Microsoft-ContainerInsights-Group-Default", "Microsoft-KubeEvents"]
  }

  expect_failures = [azurerm_monitor_data_collection_rule.container_insights]
}
