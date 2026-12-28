variable "project_id" {
  description = "Project that hosts the instances."
  type        = string
}

variable "region" {
  description = "Region for the instances (same as the cluster)."
  type        = string
}

variable "network_self_link" {
  description = "VPC self link with an existing Private Service Access peering."
  type        = string
}

variable "postgres_instance_name" {
  description = "Postgres instance name. Cloud SQL names cannot be reused for about a week after deletion."
  type        = string
  default     = "axle-pg"
}

variable "postgres_tier" {
  description = "Machine tier for Postgres."
  type        = string
  default     = "db-custom-2-7680"

  validation {
    condition     = can(regex("^db-(custom-[0-9]+-[0-9]+|perf-optimized-N-[0-9]+|[a-z0-9-]+)$", var.postgres_tier))
    error_message = "postgres_tier must be a Cloud SQL tier such as db-custom-2-7680."
  }
}

variable "postgres_extra_flags" {
  description = "Additional Postgres database flags."
  type = list(object({
    name  = string
    value = string
  }))
  default = []
}

variable "postgres_iam_service_accounts" {
  description = "Service account emails to create as CLOUD_IAM_SERVICE_ACCOUNT users on the Postgres instance (Control API, tenant SAs)."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for e in var.postgres_iam_service_accounts : endswith(e, ".gserviceaccount.com")])
    error_message = "Entries must be service account emails ending in .gserviceaccount.com."
  }
}

variable "disk_size_gb" {
  description = "Initial disk size in GB (autoresize is on)."
  type        = number
  default     = 20

  validation {
    condition     = var.disk_size_gb >= 10
    error_message = "disk_size_gb must be at least 10."
  }
}

variable "deletion_protection" {
  description = "Deletion protection (Terraform and API)."
  type        = bool
  default     = true
}

variable "backup_start_time" {
  description = "Daily backup window start (HH:MM, UTC)."
  type        = string
  default     = "02:00"

  validation {
    condition     = can(regex("^([01][0-9]|2[0-3]):[0-5][0-9]$", var.backup_start_time))
    error_message = "backup_start_time must be HH:MM."
  }
}

variable "backup_location" {
  description = "Backup location (region or multi-region such as us). Null lets Cloud SQL choose."
  type        = string
  default     = null
}

variable "pitr_days" {
  description = "Transaction log retention for point-in-time recovery (1-7 for Postgres)."
  type        = number
  default     = 7

  validation {
    condition     = var.pitr_days >= 1 && var.pitr_days <= 7
    error_message = "pitr_days must be between 1 and 7."
  }
}

variable "retained_backups" {
  description = "Number of daily automated backups to retain."
  type        = number
  default     = 14

  validation {
    condition     = var.retained_backups >= 7 && var.retained_backups <= 365
    error_message = "retained_backups must be between 7 and 365."
  }
}

variable "maintenance_window" {
  description = "Maintenance window: day 1-7 (Monday=1), hour 0-23 UTC."
  type = object({
    day  = number
    hour = number
  })
  default = {
    day  = 7
    hour = 4
  }

  validation {
    condition     = var.maintenance_window.day >= 1 && var.maintenance_window.day <= 7 && var.maintenance_window.hour >= 0 && var.maintenance_window.hour <= 23
    error_message = "maintenance_window.day must be 1-7 and hour 0-23."
  }
}

variable "encryption_key_name" {
  description = "Optional CMEK resource ID for both instances (must be in the same region). Null uses Google-managed encryption."
  type        = string
  default     = null
}

variable "enable_mysql" {
  description = "Create the optional MySQL 8 instance (Akaunting, Ghost)."
  type        = bool
  default     = false
}

variable "mysql_instance_name" {
  description = "MySQL instance name."
  type        = string
  default     = "axle-mysql"
}

variable "mysql_tier" {
  description = "Machine tier for MySQL (axle-mysql, Books/Akaunting). db-g1-small is a shared-core machine with 1.7 GB RAM and no Cloud SQL SLA. October 2026 memory p95 on db-custom-1-3840 was about 790 MB. Rollback is db-custom-1-3840, which restarts the instance again. axle-pg uses postgres_tier and stays REGIONAL."
  type        = string
  default     = "db-g1-small"

  validation {
    condition     = can(regex("^db-(custom-[0-9]+-[0-9]+|perf-optimized-N-[0-9]+|[a-z0-9-]+)$", var.mysql_tier))
    error_message = "mysql_tier must be a Cloud SQL tier such as db-g1-small."
  }
}

variable "postgres_availability_type" {
  description = "ZONAL or REGIONAL for axle-pg. REGIONAL adds a standby in a second zone (about double the vCPU and RAM cost); ZONAL relies on automated backups and point-in-time recovery."
  type        = string
  default     = "REGIONAL"

  validation {
    condition     = contains(["ZONAL", "REGIONAL"], var.postgres_availability_type)
    error_message = "postgres_availability_type must be ZONAL or REGIONAL."
  }
}

variable "mysql_availability_type" {
  description = "ZONAL or REGIONAL for MySQL."
  type        = string
  default     = "ZONAL"

  validation {
    condition     = contains(["ZONAL", "REGIONAL"], var.mysql_availability_type)
    error_message = "mysql_availability_type must be ZONAL or REGIONAL."
  }
}

variable "mysql_extra_flags" {
  description = "Additional MySQL database flags."
  type = list(object({
    name  = string
    value = string
  }))
  default = []
}

variable "labels" {
  description = "User labels applied to instances."
  type        = map(string)
  default     = {}
}
