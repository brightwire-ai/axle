variable "name_prefix" {
  description = "Short installation prefix (3-6 lowercase alphanumerics)."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9]{2,5}$", var.name_prefix))
    error_message = "name_prefix must be 3-6 lowercase alphanumerics starting with a letter."
  }
}

variable "name_suffix" {
  description = "8 lowercase hex characters that make the global server name unique."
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
  description = "Resource group for the server (rg-<prefix>-data)."
  type        = string
}

variable "tags" {
  description = "Tags applied to the server."
  type        = map(string)
  default     = {}
}

variable "mysql_version" {
  description = "MySQL version (8.0.21 is the provider value for MySQL 8.0)."
  type        = string
  default     = "8.0.21"
}

variable "sku_name" {
  description = "Server SKU (Burstable B_Standard_B1ms by default; Books is light)."
  type        = string
  default     = "B_Standard_B1ms"

  validation {
    condition     = can(regex("^(B|GP|MO)_Standard_", var.sku_name))
    error_message = "sku_name must look like B_Standard_B1ms."
  }
}

variable "storage_size_gb" {
  description = "Storage size in GiB (auto-grow on)."
  type        = number
  default     = 20

  validation {
    condition     = var.storage_size_gb >= 20
    error_message = "storage_size_gb must be at least 20."
  }
}

variable "zone" {
  description = "Availability zone (null lets Azure choose)."
  type        = string
  default     = null
}

variable "backup_retention_days" {
  description = "Point-in-time restore window (1-35 days)."
  type        = number
  default     = 7
}

variable "delegated_subnet_id" {
  description = "Subnet delegated to Microsoft.DBforMySQL/flexibleServers."
  type        = string
}

variable "delegated_subnet_cidr" {
  description = "CIDR of the delegated subnet, passed through as output subnet_cidr (chart network.database.cidrs)."
  type        = string
  default     = null

  validation {
    condition     = var.delegated_subnet_cidr == null || can(cidrhost(var.delegated_subnet_cidr, 0))
    error_message = "delegated_subnet_cidr must be a CIDR such as 10.40.16.0/24."
  }
}

variable "private_dns_zone_id" {
  description = "privatelink.mysql.database.azure.com zone id, already linked to the VNet."
  type        = string
}

variable "key_vault_id" {
  description = "Platform vault that receives the administrator password."
  type        = string
}

variable "administrator_login" {
  description = "Administrator login name."
  type        = string
  default     = "axleadmin"

  validation {
    condition     = can(regex("^[a-z][a-z0-9_]{2,31}$", var.administrator_login)) && !contains(["admin", "administrator", "root", "azure_superuser", "sa", "guest", "public"], var.administrator_login)
    error_message = "administrator_login must be a lowercase identifier and not a reserved name."
  }
}

variable "tenant_slugs" {
  description = "Tenant slugs (the env's tenant_slugs); each gets akaunting_<slug> when akaunting is in tenant_module_names (plan unit A16d)."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for s in var.tenant_slugs : can(regex("^[a-z][a-z0-9-]{1,30}[a-z0-9]$", s))])
    error_message = "Tenant slugs must match ^[a-z][a-z0-9-]{1,30}[a-z0-9]$."
  }
}

variable "tenant_module_names" {
  description = "Modules opted in for tenants (the env's tenant_module_names); akaunting is the MySQL-backed one."
  type        = list(string)
  default     = []
}

variable "tenant_key_vault_ids" {
  description = "Tenant slug -> vault id (modules/keyvault tenant_key_vault_ids) that receives tenant--<slug>--AKAUNTING_DB_PASSWORD."
  type        = map(string)
  default     = {}
}

variable "tenant_databases_enabled" {
  description = "Create akaunting_<slug> per tenant and generate its role password into the tenant vault. User and grant: tools/migrate/gen-sql-prepare.py <slug> akaunting --roles."
  type        = bool
  default     = true
}
