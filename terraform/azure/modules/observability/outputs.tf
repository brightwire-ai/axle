output "workspace_id" {
  description = "Log Analytics workspace resource id."
  value       = azurerm_log_analytics_workspace.this.id
}

output "workspace_name" {
  description = "Log Analytics workspace name."
  value       = azurerm_log_analytics_workspace.this.name
}

output "workspace_customer_id" {
  description = "Workspace (customer) id used by query clients."
  value       = azurerm_log_analytics_workspace.this.workspace_id
}

output "data_collection_rule_id" {
  description = "Container insights data collection rule id."
  value       = azurerm_monitor_data_collection_rule.container_insights.id
}

output "daily_quota_gb" {
  description = "Workspace daily ingestion cap in GB (-1 = no cap)."
  value       = azurerm_log_analytics_workspace.this.daily_quota_gb
}

output "container_insights_interval" {
  description = "Container Insights collection interval on the data collection rule."
  value       = var.container_insights_interval
}

output "container_insights_streams" {
  description = "Streams on the Container Insights data collection rule."
  value       = local.container_insights_streams
}

output "container_insights_extension_json" {
  description = "Container Insights extension settings (interval, namespace filter, ContainerLogV2)."
  value       = local.container_insights_extension_json
}

output "action_group_id" {
  description = "Ops action group id."
  value       = azurerm_monitor_action_group.ops.id
}
