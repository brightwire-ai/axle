# Log Analytics for container insights, the container insights data collection
# rule (associated with the cluster in modules/aks) and the ops action group.
#
# Placeholder, documented only: a scheduled-query alert on daily ingestion
# (Usage | where IsBillable | summarize sum(Quantity)) wired to the action group,
# and metric alerts for node memory and Postgres storage. Add them once the
# first standing installation (unit 17) shows real volumes.
#
# Cost knobs (defaults reproduce this rule as it shipped: group stream, 1m, cap
# from daily_quota_gb). container_insights_cost_preset = "reduced" drops
# Microsoft-Perf and Microsoft-ContainerInventory. The interval does not thin
# container logs or KubeEvents.

locals {
  # Individual streams from Microsoft Learn "Stream values":
  # https://learn.microsoft.com/en-us/azure/azure-monitor/containers/container-insights-data-collection-configure
  # The group stream is the shorthand for every standard table and the only value that keeps today's plan.
  container_insights_known_streams = toset([
    "Microsoft-ContainerInventory",
    "Microsoft-ContainerLog",
    "Microsoft-ContainerLogV2",
    "Microsoft-ContainerLogV2-HighScale",
    "Microsoft-ContainerNodeInventory",
    "Microsoft-InsightsMetrics",
    "Microsoft-KubeEvents",
    "Microsoft-KubeMonAgentEvents",
    "Microsoft-KubeNodeInventory",
    "Microsoft-KubePodInventory",
    "Microsoft-KubePVInventory",
    "Microsoft-KubeServices",
    "Microsoft-Perf",
  ])

  # Standard tables except Perf and ContainerInventory. stdout/stderr stay on
  # ContainerLogV2 because enableContainerLogV2 is on; the legacy ContainerLog
  # stream and high-scale mode are not part of that collection.
  # tolist: a conditional that mixes these with a list(string) variable would
  # otherwise be a tuple, and a tuple does not compare equal to a list.
  container_insights_group_streams = tolist(["Microsoft-ContainerInsights-Group-Default"])
  container_insights_reduced_streams = tolist([
    "Microsoft-ContainerLogV2",
    "Microsoft-ContainerNodeInventory",
    "Microsoft-InsightsMetrics",
    "Microsoft-KubeEvents",
    "Microsoft-KubeMonAgentEvents",
    "Microsoft-KubeNodeInventory",
    "Microsoft-KubePodInventory",
    "Microsoft-KubePVInventory",
    "Microsoft-KubeServices",
  ])

  container_insights_streams = (
    var.container_insights_streams != null ? var.container_insights_streams :
    var.container_insights_cost_preset == "reduced" ? local.container_insights_reduced_streams :
    local.container_insights_group_streams
  )

  container_insights_unknown_streams = setsubtract(toset(local.container_insights_streams), local.container_insights_known_streams)

  container_insights_streams_valid = (
    local.container_insights_streams == local.container_insights_group_streams ||
    (
      length(local.container_insights_streams) > 0 &&
      length(local.container_insights_unknown_streams) == 0 &&
      !(contains(local.container_insights_streams, "Microsoft-ContainerLogV2") && contains(local.container_insights_streams, "Microsoft-ContainerLogV2-HighScale"))
    )
  )

  # Same object the rule used when the interval was the literal "1m".
  # jsonencode sorts keys, so the default plan string does not move.
  container_insights_extension_json = jsonencode({
    dataCollectionSettings = {
      interval               = var.container_insights_interval
      namespaceFilteringMode = "Off"
      enableContainerLogV2   = true
    }
  })
}

resource "azurerm_log_analytics_workspace" "this" {
  name                = "log-${var.name_prefix}"
  location            = var.location
  resource_group_name = var.resource_group_name
  sku                 = "PerGB2018"
  retention_in_days   = var.retention_in_days
  daily_quota_gb      = var.daily_quota_gb
  tags                = var.tags
}

resource "azurerm_log_analytics_workspace_table" "container_log_v2" {
  count = var.basic_logs_enabled ? 1 : 0

  name         = "ContainerLogV2"
  workspace_id = azurerm_log_analytics_workspace.this.id
  plan         = "Basic"
  # Azure sets the table's total retention when the plan changes; left unset, every later plan tries to send null
  # and the API rejects it (U17). Basic tables keep 30 days interactive, so total = the workspace retention.
  total_retention_in_days = var.retention_in_days
}

resource "azurerm_monitor_data_collection_rule" "container_insights" {
  name                = "dcr-${var.name_prefix}-containerinsights"
  location            = var.location
  resource_group_name = var.resource_group_name
  kind                = "Linux"
  description         = "Container insights (ContainerLogV2) for the Axle cluster."
  tags                = var.tags

  destinations {
    log_analytics {
      name                  = "ciworkspace"
      workspace_resource_id = azurerm_log_analytics_workspace.this.id
    }
  }

  data_flow {
    streams      = local.container_insights_streams
    destinations = ["ciworkspace"]
  }

  data_sources {
    extension {
      name           = "ContainerInsightsExtension"
      extension_name = "ContainerInsights"
      streams        = local.container_insights_streams
      extension_json = local.container_insights_extension_json
    }
  }

  lifecycle {
    precondition {
      condition     = local.container_insights_streams_valid
      error_message = "container_insights_streams must be [\"Microsoft-ContainerInsights-Group-Default\"] or individual Container Insights streams (not both ContainerLogV2 and ContainerLogV2-HighScale). Unknown: ${join(", ", tolist(local.container_insights_unknown_streams))}."
    }

    precondition {
      condition = (
        var.container_insights_streams != null ||
        var.container_insights_cost_preset != "reduced" ||
        (
          contains(local.container_insights_streams, "Microsoft-ContainerLogV2") &&
          contains(local.container_insights_streams, "Microsoft-KubeEvents") &&
          !contains(local.container_insights_streams, "Microsoft-Perf") &&
          !contains(local.container_insights_streams, "Microsoft-ContainerInventory")
        )
      )
      error_message = "container_insights_cost_preset = \"reduced\" must drop Microsoft-Perf and Microsoft-ContainerInventory and keep Microsoft-ContainerLogV2 and Microsoft-KubeEvents."
    }

    precondition {
      condition     = var.container_insights_streams != null || var.container_insights_cost_preset != "default" || local.container_insights_streams == local.container_insights_group_streams
      error_message = "container_insights_cost_preset = \"default\" must keep the group stream Microsoft-ContainerInsights-Group-Default."
    }
  }
}

resource "azurerm_monitor_action_group" "ops" {
  name                = "ag-${var.name_prefix}-ops"
  resource_group_name = var.resource_group_name
  short_name          = "axle${var.name_prefix}"
  tags                = var.tags

  dynamic "email_receiver" {
    for_each = toset(var.alert_emails)
    content {
      name                    = "email-${substr(sha1(email_receiver.value), 0, 8)}"
      email_address           = email_receiver.value
      use_common_alert_schema = true
    }
  }
}
