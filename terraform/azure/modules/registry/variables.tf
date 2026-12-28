variable "name_prefix" {
  description = "Short installation prefix (3-6 lowercase alphanumerics)."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9]{2,5}$", var.name_prefix))
    error_message = "name_prefix must be 3-6 lowercase alphanumerics starting with a letter."
  }
}

variable "name_suffix" {
  description = "8 lowercase hex characters that make the global registry name unique."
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
  description = "Resource group for the registry (rg-<prefix>-platform)."
  type        = string
}

variable "tags" {
  description = "Tags applied to every resource."
  type        = map(string)
  default     = {}
}

variable "sku" {
  description = "Standard (small) or Premium (standard: private endpoint, network rules, retention, zone redundancy)."
  type        = string
  default     = "Premium"

  validation {
    condition     = contains(["Standard", "Premium"], var.sku)
    error_message = "sku must be Standard or Premium."
  }
}

variable "private_endpoints_enabled" {
  description = "Create a registry private endpoint (Premium only)."
  type        = bool
  default     = false
}

variable "private_endpoint_subnet_id" {
  description = "Private endpoint subnet (required when private_endpoints_enabled)."
  type        = string
  default     = null
}

variable "private_dns_zone_id" {
  description = "privatelink.azurecr.io zone id (required when private_endpoints_enabled)."
  type        = string
  default     = null
}

variable "public_network_access_enabled" {
  description = "Public endpoint. null = off when the private endpoint is on. Standard SKU is always public (no network rules exist below Premium)."
  type        = bool
  default     = null
}

variable "allowed_ip_ranges" {
  description = "CIDRs allowed through the registry firewall (Premium only; ignored on Standard)."
  type        = list(string)
  default     = []
}

variable "untagged_retention_days" {
  description = "Delete untagged manifests after this many days (Premium only)."
  type        = number
  default     = 7
}

variable "cache_rules" {
  description = "Artifact cache rules pulling from the distribution registry (PRD D4). credential_set_id is optional: create the credential set by hand (README) and pass its id."
  type = list(object({
    name              = string
    source_repo       = string
    target_repo       = string
    credential_set_id = optional(string)
  }))
  default = []

  validation {
    condition     = alltrue([for r in var.cache_rules : can(regex("^[a-zA-Z0-9-]{5,50}$", r.name))])
    error_message = "Cache rule names must be 5-50 alphanumerics or hyphens."
  }
}
