variable "project_id" {
  description = "Project that hosts the secrets."
  type        = string
}

variable "secret_names" {
  description = "Secret IDs to create (containers only, no versions). Must follow the Axle naming convention: tenant--<slug>--<name>, int--<server>--<slug>--<name>, platform--<component>--<name>, admin--<NAME>."
  type        = list(string)
  default     = []

  validation {
    condition = alltrue([
      for n in var.secret_names :
      can(regex("^(tenant--[a-z][a-z0-9-]{1,22}--[A-Za-z0-9_-]+|int--[a-z][a-z0-9-]+--[a-z][a-z0-9-]{1,22}--[A-Za-z0-9_-]+|platform--[A-Za-z0-9_-]+|admin--[A-Za-z0-9_-]+)$", n))
    ])
    error_message = "Every secret name must start with tenant--<slug>--, platform-- or admin-- and contain only letters, digits, '_' and '-'."
  }

  validation {
    condition     = alltrue([for n in var.secret_names : length(n) <= 255])
    error_message = "Secret IDs must be at most 255 characters."
  }
}

variable "replica_locations" {
  description = "Regions for user-managed replication. Null uses automatic replication."
  type        = list(string)
  default     = null
}

variable "annotations" {
  description = "Annotations applied to every secret (non-sensitive metadata only)."
  type        = map(string)
  default     = {}
}

variable "labels" {
  description = "Labels applied to secrets."
  type        = map(string)
  default     = {}
}
