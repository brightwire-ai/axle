variable "name_prefix" {
  description = "Short installation prefix (3-6 lowercase alphanumerics)."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9]{2,5}$", var.name_prefix))
    error_message = "name_prefix must be 3-6 lowercase alphanumerics starting with a letter."
  }
}

variable "location" {
  description = "Azure region for the runner identity and Logic Apps."
  type        = string
}

variable "resource_group_name" {
  description = "Resource group for the runner (rg-<prefix>-platform)."
  type        = string
}

variable "aks_cluster_id" {
  description = "Resource id of the one AKS cluster this runner may stop and start. The trigger body cannot change it."
  type        = string

  validation {
    condition     = can(regex("^/subscriptions/[^/]+/resourceGroups/[^/]+/providers/Microsoft.ContainerService/managedClusters/[^/]+$", var.aks_cluster_id))
    error_message = "aks_cluster_id must be a Microsoft.ContainerService/managedClusters resource id."
  }
}

variable "postgres_server_ids" {
  description = "PostgreSQL flexible server resource ids in the pause set. Empty is allowed. The trigger body cannot add ids."
  type        = list(string)
  default     = []

  validation {
    condition = alltrue([
      for id in var.postgres_server_ids :
      can(regex("^/subscriptions/[^/]+/resourceGroups/[^/]+/providers/Microsoft.DBforPostgreSQL/flexibleServers/[^/]+$", id))
    ])
    error_message = "postgres_server_ids must be Microsoft.DBforPostgreSQL/flexibleServers resource ids."
  }
}

variable "mysql_server_ids" {
  description = "MySQL flexible server resource ids in the pause set. Empty is allowed. The trigger body cannot add ids."
  type        = list(string)
  default     = []

  validation {
    condition = alltrue([
      for id in var.mysql_server_ids :
      can(regex("^/subscriptions/[^/]+/resourceGroups/[^/]+/providers/Microsoft.DBforMySQL/flexibleServers/[^/]+$", id))
    ])
    error_message = "mysql_server_ids must be Microsoft.DBforMySQL/flexibleServers resource ids."
  }
}

variable "resume_wait_minutes" {
  description = "Minutes to wait after starting database servers before starting the cluster. The hand-built runner waited 15."
  type        = number
  default     = 15

  validation {
    condition     = var.resume_wait_minutes == floor(var.resume_wait_minutes) && var.resume_wait_minutes >= 1 && var.resume_wait_minutes <= 120
    error_message = "resume_wait_minutes must be a whole number from 1 to 120."
  }
}

variable "verify_timeout_minutes" {
  description = "How long to poll a member after an accepted stop or start, and how long to poll the cluster after a pause stop, before recording it as not verified. The poll interval is 60 seconds."
  type        = number
  default     = 20

  validation {
    condition     = var.verify_timeout_minutes == floor(var.verify_timeout_minutes) && var.verify_timeout_minutes >= 1 && var.verify_timeout_minutes <= 120
    error_message = "verify_timeout_minutes must be a whole number from 1 to 120."
  }
}

variable "control_api_invoker" {
  description = "Grant control_api_principal_id the invoker role. A separate switch because the id is not known on a first apply."
  type        = bool
  default     = false
}

variable "control_api_principal_id" {
  description = "Principal id of the Control API identity. Used when control_api_invoker is true. The role can start and read this workflow only."
  type        = string
  default     = null

  validation {
    condition     = var.control_api_principal_id == null || can(regex("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$", var.control_api_principal_id))
    error_message = "control_api_principal_id must be an object id GUID, or null."
  }
}

variable "schedule" {
  description = <<-EOT
    Weekly pause and resume. Null means no schedule. stop_days and start_days are
    non-empty lists of Sunday through Saturday. One pause workflow and one resume
    workflow put every listed day in the recurrence weekDays. stop_time and start_time
    are one HH:MM each, in time_zone. time_zone is a Windows time zone id (for example
    UTC or Central Standard Time), which is what the Logic App recurrence accepts.
  EOT
  type = object({
    stop_days  = list(string)
    stop_time  = string
    start_days = list(string)
    start_time = string
    time_zone  = string
  })
  default = null

  validation {
    condition = var.schedule == null ? true : (
      length(var.schedule.stop_days) > 0 &&
      length(var.schedule.start_days) > 0 &&
      alltrue([
        for day in var.schedule.stop_days :
        contains(["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"], day)
      ]) &&
      alltrue([
        for day in var.schedule.start_days :
        contains(["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"], day)
      ]) &&
      can(regex("^([01][0-9]|2[0-3]):[0-5][0-9]$", var.schedule.stop_time)) &&
      can(regex("^([01][0-9]|2[0-3]):[0-5][0-9]$", var.schedule.start_time)) &&
      can(regex("^[A-Za-z0-9_()+:. -]{1,64}$", var.schedule.time_zone))
    )
    error_message = "schedule stop_days and start_days must be non-empty lists of Sunday-Saturday, times HH:MM, and time_zone a Windows time zone id (letters, numbers, space, _()+:.-)."
  }
}

variable "keep_paused" {
  description = "When true, a daily run stops a member Azure started again while the last successful operation was pause. Default true."
  type        = bool
  default     = true
}

variable "result_storage_account_id" {
  description = "Storage account id for an optional copy of the result record. Null skips the copy. A failed write does not fail the run."
  type        = string
  default     = null

  validation {
    condition     = var.result_storage_account_id == null || can(regex("^/subscriptions/[^/]+/resourceGroups/[^/]+/providers/Microsoft.Storage/storageAccounts/[^/]+$", var.result_storage_account_id))
    error_message = "result_storage_account_id must be a Microsoft.Storage/storageAccounts resource id, or null."
  }
}

variable "result_container_name" {
  description = "Blob container name for the optional result copy. Set together with result_storage_account_id."
  type        = string
  default     = null

  validation {
    condition     = var.result_container_name == null || can(regex("^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$", var.result_container_name))
    error_message = "result_container_name must be a lowercase blob container name, or null."
  }
}

variable "tags" {
  description = "Tags applied to the identity and workflows. The module adds axle-plane = hibernation."
  type        = map(string)
  default     = {}
}
