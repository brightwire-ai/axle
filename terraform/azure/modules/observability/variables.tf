variable "name_prefix" {
  description = "Short installation prefix (3-6 lowercase alphanumerics)."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9]{2,5}$", var.name_prefix))
    error_message = "name_prefix must be 3-6 lowercase alphanumerics starting with a letter."
  }
}

variable "location" {
  description = "Azure region."
  type        = string
}

variable "resource_group_name" {
  description = "Resource group for the workspace, rule and action group (rg-<prefix>-platform)."
  type        = string
}

variable "tags" {
  description = "Tags applied to every resource."
  type        = map(string)
  default     = {}
}

variable "retention_in_days" {
  description = "Analytics retention of the workspace (30-730 days)."
  type        = number
  default     = 30

  validation {
    condition     = var.retention_in_days >= 30 && var.retention_in_days <= 730
    error_message = "retention_in_days must be 30-730."
  }
}

variable "daily_quota_gb" {
  description = "Daily ingestion cap in GB (-1 = no cap). Ingestion stops for the day once reached. The env template wires this from profile_overrides.log_daily_quota_gb, otherwise the profile default."
  type        = number
  default     = -1
}

variable "container_insights_interval" {
  description = "How often Container Insights collects performance and inventory (1m-30m, one-minute steps). 1m is the Azure default and today's plan. 5m is the cost-sensitive setting. Container logs and KubeEvents ignore the interval."
  type        = string
  default     = "1m"

  validation {
    condition     = can(regex("^([1-9]|[12][0-9]|30)m$", var.container_insights_interval))
    error_message = "container_insights_interval must be 1m-30m in 1m steps (for example 1m or 5m)."
  }
}

variable "container_insights_cost_preset" {
  description = <<-EOT
    Which Container Insights streams to collect when container_insights_streams is null.
    "default" is Microsoft-ContainerInsights-Group-Default (every standard table, today's plan).
    "reduced" drops Microsoft-Perf and Microsoft-ContainerInventory and keeps container logs
    (Microsoft-ContainerLogV2), Microsoft-KubeEvents and the other inventory tables.
    An explicit container_insights_streams list wins over this preset.
  EOT
  type        = string
  default     = "default"

  validation {
    condition     = contains(["default", "reduced"], var.container_insights_cost_preset)
    error_message = "container_insights_cost_preset must be default or reduced."
  }
}

variable "container_insights_streams" {
  description = <<-EOT
    Streams on the Container Insights data collection rule. null (the default) uses
    container_insights_cost_preset. Set a list to collect exactly those streams:
    ["Microsoft-ContainerInsights-Group-Default"], or individual streams such as
    Microsoft-ContainerLogV2 and Microsoft-KubeEvents. Do not mix the group stream
    with individuals, and do not set both Microsoft-ContainerLogV2 and
    Microsoft-ContainerLogV2-HighScale.
  EOT
  type        = list(string)
  default     = null
}

variable "basic_logs_enabled" {
  description = "Put ContainerLogV2 on the Basic table plan (cheaper ingestion, limited queries, 30-day interactive retention)."
  type        = bool
  default     = true
}

variable "alert_emails" {
  description = "E-mail receivers of the ops action group."
  type        = list(string)
  default     = []
}
