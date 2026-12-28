variable "name_prefix" {
  description = "Short installation prefix (3-6 lowercase alphanumerics). Key Vault names are global: pick a prefix no other Axle installation uses."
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

variable "platform_resource_group_name" {
  description = "Resource group for the platform and admin vaults."
  type        = string
}

variable "tenants_resource_group_name" {
  description = "Resource group for the per-tenant vaults."
  type        = string
}

variable "tenant_id" {
  description = "Entra tenant id."
  type        = string
}

variable "tenant_slugs" {
  description = "Tenant slugs; one vault kv-<prefix>-t-<sha1(slug)[0:8]> each."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for s in var.tenant_slugs : can(regex("^[a-z][a-z0-9-]{1,30}[a-z0-9]$", s)) && !strcontains(s, "--")])
    error_message = "Tenant slugs must match ^[a-z][a-z0-9-]{1,30}[a-z0-9]$ without consecutive hyphens."
  }
}

variable "tags" {
  description = "Tags applied to every vault (plane and tenant tags are added)."
  type        = map(string)
  default     = {}
}

variable "sku_name" {
  description = "Key Vault SKU (standard or premium)."
  type        = string
  default     = "standard"

  validation {
    condition     = contains(["standard", "premium"], var.sku_name)
    error_message = "sku_name must be standard or premium."
  }
}

variable "soft_delete_retention_days" {
  description = "Soft-delete retention (7-90 days)."
  type        = number
  default     = 90

  validation {
    condition     = var.soft_delete_retention_days >= 7 && var.soft_delete_retention_days <= 90
    error_message = "soft_delete_retention_days must be 7-90."
  }
}

variable "deployer_object_id" {
  description = "Object id of the identity running Terraform; gets Key Vault Administrator on the platform and admin vaults (it writes generated database passwords and the optional storage CMK)."
  type        = string
}

variable "private_endpoints_enabled" {
  description = "Create one private endpoint per vault in private_endpoint_subnet_id."
  type        = bool
  default     = false
}

variable "private_endpoint_subnet_id" {
  description = "Private endpoint subnet (required when private_endpoints_enabled)."
  type        = string
  default     = null
}

variable "private_dns_zone_id" {
  description = "privatelink.vaultcore.azure.net zone id (required when private_endpoints_enabled)."
  type        = string
  default     = null
}

variable "public_network_access_enabled" {
  description = "Public endpoint on the vaults (always behind network_acls default Deny). null = off when private endpoints are on, on otherwise."
  type        = bool
  default     = null
}

variable "allowed_ip_ranges" {
  description = "Public IPs/CIDRs allowed through the vault firewall (operator machines, CI runners)."
  type        = list(string)
  default     = []
}

variable "allowed_subnet_ids" {
  description = "Subnets (with the Microsoft.KeyVault service endpoint) allowed through the vault firewall."
  type        = list(string)
  default     = []
}
