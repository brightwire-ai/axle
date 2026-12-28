variable "name_prefix" {
  description = "Short installation prefix (3-6 lowercase alphanumerics)."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9]{2,5}$", var.name_prefix))
    error_message = "name_prefix must be 3-6 lowercase alphanumerics starting with a letter."
  }
}

variable "name_suffix" {
  description = "8 lowercase hex characters that make the global server names unique."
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
  description = "Resource group for the servers (rg-<prefix>-data)."
  type        = string
}

variable "tags" {
  description = "Tags applied to every server."
  type        = map(string)
  default     = {}
}

variable "postgres_version" {
  description = "PostgreSQL major version."
  type        = string
  default     = "16"
}

variable "sku_name" {
  description = "Server SKU for the platform server (General Purpose, e.g. GP_Standard_D2ds_v5)."
  type        = string
  default     = "GP_Standard_D2ds_v5"

  validation {
    condition     = can(regex("^(B|GP|MO)_Standard_", var.sku_name))
    error_message = "sku_name must look like GP_Standard_D2ds_v5."
  }
}

variable "storage_mb" {
  description = "Storage size in MiB (32768, 65536, 131072, ...)."
  type        = number
  default     = 131072
}

variable "zone" {
  description = "Primary availability zone."
  type        = string
  default     = "1"
}

variable "ha_enabled" {
  description = "Zone-redundant high availability (standard profile)."
  type        = bool
  default     = true
}

variable "standby_zone" {
  description = "Standby availability zone when ha_enabled."
  type        = string
  default     = "2"
}

variable "backup_retention_days" {
  description = "Point-in-time restore window (7-35 days)."
  type        = number
  default     = 14

  validation {
    condition     = var.backup_retention_days >= 7 && var.backup_retention_days <= 35
    error_message = "backup_retention_days must be 7-35."
  }
}

variable "geo_redundant_backup_enabled" {
  description = "Geo-redundant backups (cannot be changed after creation)."
  type        = bool
  default     = false
}

variable "delegated_subnet_id" {
  description = "Subnet delegated to Microsoft.DBforPostgreSQL/flexibleServers."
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
  description = "privatelink.postgres.database.azure.com zone id, already linked to the VNet."
  type        = string
}

variable "key_vault_id" {
  description = "Platform vault that receives the administrator passwords."
  type        = string
}

variable "administrator_login" {
  description = "Administrator login name."
  type        = string
  default     = "axleadmin"

  validation {
    condition     = can(regex("^[a-z][a-z0-9_]{2,62}$", var.administrator_login)) && !contains(["admin", "administrator", "root", "azure_superuser", "azure_pg_admin", "postgres", "guest", "public"], var.administrator_login)
    error_message = "administrator_login must be a lowercase identifier and not a reserved name."
  }
}

variable "extensions" {
  description = "Values for the azure.extensions allow-list (every extension a module creates: rag-api and Twenty need vector, pg_trgm, uuid-ossp, postgres_fdw, unaccent; pgcrypto for module migrations)."
  type        = list(string)
  default     = ["VECTOR", "PG_TRGM", "UUID-OSSP", "POSTGRES_FDW", "UNACCENT", "PGCRYPTO"]
}

variable "platform_server_name" {
  description = <<-EOT
    Adopt an existing server as the platform server under another name (null: psql-<prefix>-platform-<suffix>).
    For a point-in-time restore that replaced the original: import the restored server and its databases at the
    platform addresses after `terraform state rm` of the original. A change of this value forces replacement.
  EOT
  type        = string
  default     = null

  validation {
    condition     = var.platform_server_name == null ? true : can(regex("^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$", var.platform_server_name))
    error_message = "platform_server_name must be 3-63 lowercase letters, digits and hyphens."
  }
}

variable "extra_servers" {
  description = "Additional servers (e.g. a customer's own system of record), keyed by a short lowercase name. Unset fields inherit the platform server's values."
  type = map(object({
    sku_name              = optional(string)
    storage_mb            = optional(number)
    ha_enabled            = optional(bool)
    zone                  = optional(string)
    standby_zone          = optional(string)
    backup_retention_days = optional(number)
  }))
  default = {}

  validation {
    condition     = alltrue([for k in keys(var.extra_servers) : can(regex("^[a-z][a-z0-9]{1,15}$", k)) && k != "platform"])
    error_message = "extra_servers keys must be 2-16 lowercase alphanumerics and not \"platform\"."
  }
}

variable "platform_databases_enabled" {
  description = "Create the platform databases keycloak, litellm, control_api and planka_hub (hub boards) on the platform server, and generate their role passwords plus the Keycloak bootstrap admin password into the platform vault (platform--{keycloak,llm-proxy,control-api}--DB_PASSWORD, platform--hub-boards--PLANKA_DB_PASSWORD, platform--keycloak--ADMIN_PASSWORD). Roles and grants: tools/migrate/gen-sql-prepare.py --platform."
  type        = bool
  default     = true
}

variable "tenant_slugs" {
  description = "Tenant slugs whose module databases live on the platform server (plan unit A16d; the env's tenant_slugs)."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for s in var.tenant_slugs : can(regex("^[a-z][a-z0-9-]{1,30}[a-z0-9]$", s))])
    error_message = "Tenant slugs must match ^[a-z][a-z0-9-]{1,30}[a-z0-9]$."
  }
}

variable "tenant_module_names" {
  description = "Modules opted in for tenants (the env's tenant_module_names); the database-backed ones (planka, twenty, mattermost, open-webui, rag-api) get a database per tenant."
  type        = list(string)
  default     = []
}

variable "tenant_key_vault_ids" {
  description = "Tenant slug -> vault id (modules/keyvault tenant_key_vault_ids) that receives tenant--<slug>--<MODULE>_DB_PASSWORD."
  type        = map(string)
  default     = {}
}

variable "tenant_databases_enabled" {
  description = "Create the tenant module databases and generate their role passwords into the tenant vaults (tenant--<slug>--<MODULE>_DB_PASSWORD). Roles and grants: tools/migrate/gen-sql-prepare.py <slug> <modules> --roles (the fleet install's tenants step)."
  type        = bool
  default     = true
}
