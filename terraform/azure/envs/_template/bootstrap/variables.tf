variable "subscription_id" {
  description = "Subscription id (GUID); same as the main root."
  type        = string

  validation {
    condition     = can(regex("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$", var.subscription_id))
    error_message = "subscription_id must be a GUID."
  }
}

variable "tenant_id" {
  description = "Entra tenant id (GUID); same as the main root."
  type        = string

  validation {
    condition     = can(regex("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$", var.tenant_id))
    error_message = "tenant_id must be a GUID."
  }
}

variable "location" {
  description = "Region; must equal the main root's location."
  type        = string
  default     = "eastus2"
}

variable "name_prefix" {
  description = "Must equal the main root's name_prefix (3-6 lowercase alphanumerics)."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9]{2,5}$", var.name_prefix))
    error_message = "name_prefix must be 3-6 lowercase alphanumerics starting with a letter."
  }
}

variable "state_key" {
  description = "Blob name of the main root's state (backend.hcl key)."
  type        = string
  default     = "axle/terraform.tfstate"
}

variable "allowed_ip_ranges" {
  description = "Public IPs allowed through the state account firewall (bare IPs or CIDRs up to /30). Required and non-empty: the firewall denies every other source, and Entra auth is still required for the allowed ones."
  type        = list(string)

  validation {
    condition     = length(var.allowed_ip_ranges) > 0
    error_message = "allowed_ip_ranges must list at least one operator IP or CIDR; the state account firewall denies all other sources."
  }
}

variable "tags" {
  description = "Tags on the state resource group and account."
  type        = map(string)
  default     = {}
}
