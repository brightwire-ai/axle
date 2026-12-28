variable "name_prefix" {
  description = "Short installation prefix (3-6 lowercase alphanumerics)."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9]{2,5}$", var.name_prefix))
    error_message = "name_prefix must be 3-6 lowercase alphanumerics starting with a letter."
  }
}

variable "name_suffix" {
  description = "8 lowercase hex characters that make the global account name unique (the env root passes the first 8 hex of sha1(subscription_id))."
  type        = string

  validation {
    condition     = can(regex("^[a-f0-9]{8}$", var.name_suffix))
    error_message = "name_suffix must be 8 lowercase hex characters."
  }
}

variable "location" {
  description = "Azure region."
  type        = string
}

variable "resource_group_name" {
  description = "Resource group for the account (rg-<prefix>-data)."
  type        = string
}

variable "tags" {
  description = "Tags applied to every resource."
  type        = map(string)
  default     = {}
}

variable "replication_type" {
  description = "Account replication (LRS default; ZRS for zone redundancy)."
  type        = string
  default     = "LRS"

  validation {
    condition     = contains(["LRS", "ZRS", "GRS", "GZRS"], var.replication_type)
    error_message = "replication_type must be LRS, ZRS, GRS or GZRS."
  }
}

variable "tenant_slugs" {
  description = "Tenant slugs; each gets <slug>-<purpose> containers."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for s in var.tenant_slugs : can(regex("^[a-z][a-z0-9-]{1,30}[a-z0-9]$", s)) && !strcontains(s, "--")])
    error_message = "Tenant slugs must match ^[a-z][a-z0-9-]{1,30}[a-z0-9]$ without consecutive hyphens (container naming rules)."
  }
}

variable "tenant_container_purposes" {
  description = "Per-tenant container purposes."
  type        = list(string)
  default     = ["docs", "datasets", "dashboards", "filemanager", "backups", "audit"]
}

variable "hub_container_names" {
  description = "Hub (platform plane) containers."
  type        = list(string)
  default     = ["audit", "backups", "catalog-mirror", "docs", "dashboards", "datasets"]
}

variable "tfstate_container_enabled" {
  description = "Also create a hub tfstate container here (for other roots; this root keeps its state in the bootstrap account)."
  type        = bool
  default     = false
}

variable "audit_retention_days" {
  description = "Time-based immutability (WORM) retention on every *-audit container, in days."
  type        = number
  default     = 365

  validation {
    condition     = var.audit_retention_days >= 1 && var.audit_retention_days <= 146000
    error_message = "audit_retention_days must be 1-146000."
  }
}

variable "audit_policy_locked" {
  description = "Lock the audit immutability policies. Irreversible: a locked policy can only be extended and the container cannot be deleted until every blob expires."
  type        = bool
  default     = false
}

variable "backup_cool_after_days" {
  description = "Move blobs in *-backups containers to the Cool tier after this many days without modification."
  type        = number
  default     = 30
}

variable "backup_delete_after_days" {
  description = "Delete backup blobs after this many days without modification (null keeps them)."
  type        = number
  default     = null
}

variable "noncurrent_version_delete_days" {
  description = "Delete previous blob versions after this many days in every container."
  type        = number
  default     = 90
}

variable "soft_delete_days" {
  description = "Blob and container soft-delete retention."
  type        = number
  default     = 14
}

variable "private_endpoints_enabled" {
  description = "Create a blob private endpoint."
  type        = bool
  default     = false
}

variable "private_endpoint_subnet_id" {
  description = "Private endpoint subnet (required when private_endpoints_enabled)."
  type        = string
  default     = null
}

variable "private_dns_zone_id" {
  description = "privatelink.blob.core.windows.net zone id (required when private_endpoints_enabled)."
  type        = string
  default     = null
}

variable "public_network_access_enabled" {
  description = "Public endpoint (always behind network rules default Deny). null = off when private endpoints are on."
  type        = bool
  default     = null
}

variable "allowed_ip_ranges" {
  description = "Public IPs/CIDRs (no /31 or /32 suffix accepted by Azure: give bare IPs) allowed through the account firewall. Same-region Azure traffic must use allowed_subnet_ids."
  type        = list(string)
  default     = []
}

variable "allowed_subnet_ids" {
  description = "Subnets (with the Microsoft.Storage service endpoint) allowed through the account firewall."
  type        = list(string)
  default     = []
}

variable "cmk_enabled" {
  description = "Encrypt the account with a customer-managed key created in cmk_key_vault_id."
  type        = bool
  default     = false
}

variable "cmk_key_vault_id" {
  description = "Vault for the CMK (the platform vault; purge protection is required). Used when cmk_enabled."
  type        = string
  default     = null
}
