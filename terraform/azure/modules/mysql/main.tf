# MySQL Flexible Server 8.0 for Books (Akaunting requires MySQL; PRD D11).
# VNet-integrated, TLS required, generated administrator password in the platform vault.
# Per tenant in tenant_slugs with akaunting in tenant_module_names (plan unit A16d): the
# database akaunting_<slug> and a generated role password in that tenant's vault as
# tenant--<slug>--AKAUNTING_DB_PASSWORD; the user '<role>'@'%' REQUIRE SSL and its grant
# come from gen-sql-prepare.py <slug> akaunting --roles (the fleet install's tenants step).

locals {
  tenant_databases = var.tenant_databases_enabled && contains(var.tenant_module_names, "akaunting") ? {
    for s in var.tenant_slugs : s => {
      database        = "akaunting_${replace(s, "-", "_")}"
      role            = "akaunting_${replace(s, "-", "_")}"
      password_secret = "tenant--${s}--AKAUNTING_DB_PASSWORD"
      vault_name      = "tenant--AKAUNTING-DB-PASSWORD"
    }
  } : {}
}

resource "random_password" "admin" {
  length           = 32
  special          = true
  override_special = "-_.~"
  min_lower        = 2
  min_upper        = 2
  min_numeric      = 2
}

resource "azurerm_mysql_flexible_server" "this" {
  name                         = "mysql-${var.name_prefix}-${var.name_suffix}"
  location                     = var.location
  resource_group_name          = var.resource_group_name
  version                      = var.mysql_version
  sku_name                     = var.sku_name
  zone                         = var.zone
  backup_retention_days        = var.backup_retention_days
  geo_redundant_backup_enabled = false
  delegated_subnet_id          = var.delegated_subnet_id
  private_dns_zone_id          = var.private_dns_zone_id
  administrator_login          = var.administrator_login
  administrator_password       = random_password.admin.result
  tags                         = merge(var.tags, { "axle-plane" = "data", "axle-purpose" = "books" })

  storage {
    size_gb           = var.storage_size_gb
    auto_grow_enabled = true
  }

  lifecycle {
    ignore_changes = [zone]
  }
}

resource "azurerm_mysql_flexible_server_configuration" "require_secure_transport" {
  name                = "require_secure_transport"
  resource_group_name = var.resource_group_name
  server_name         = azurerm_mysql_flexible_server.this.name
  value               = "ON"
}

# Azure MySQL 8.0 defaults sql_generate_invisible_primary_key to ON, which refuses Akaunting's migration
# core_v305 (`alter table ak_user_roles drop primary key`: error 1235; EC, C1). Cloud SQL leaves it OFF, which is what
# the module images were built against. Tables created while it was ON keep their invisible my_row_id key.
resource "azurerm_mysql_flexible_server_configuration" "sql_generate_invisible_primary_key" {
  name                = "sql_generate_invisible_primary_key"
  resource_group_name = var.resource_group_name
  server_name         = azurerm_mysql_flexible_server.this.name
  value               = "OFF"
}

resource "azurerm_key_vault_secret" "admin_password" {
  name         = "platform--mysql--ADMIN-PASSWORD"
  value        = random_password.admin.result
  key_vault_id = var.key_vault_id
  content_type = "text/plain"
  tags = {
    "axle-component" = "mysql"
    "axle-server"    = azurerm_mysql_flexible_server.this.name
  }
}

# --- Tenant Books databases (plan unit A16d) ----------------------------------------------

resource "azurerm_mysql_flexible_database" "tenant" {
  for_each = local.tenant_databases

  name                = each.value.database
  resource_group_name = var.resource_group_name
  server_name         = azurerm_mysql_flexible_server.this.name
  charset             = "utf8mb4"
  collation           = "utf8mb4_unicode_ci"

  lifecycle {
    # A tenant's books. Decommissioning a tenant removes these from state first.
    prevent_destroy = true

    precondition {
      condition     = length(each.value.role) <= 32
      error_message = "MySQL user names have at most 32 characters: ${each.value.role} (tenant ${each.key}) is too long, so with akaunting a slug has at most 22."
    }
  }
}

resource "random_password" "tenant" {
  for_each = local.tenant_databases

  length           = 32
  special          = true
  override_special = "-_.~"
  min_lower        = 2
  min_upper        = 2
  min_numeric      = 2
}

resource "azurerm_key_vault_secret" "tenant" {
  for_each = local.tenant_databases

  name         = each.value.vault_name
  value        = random_password.tenant[each.key].result
  key_vault_id = lookup(var.tenant_key_vault_ids, each.key, null)
  content_type = "text/plain"
  tags = {
    "axle-name"       = each.value.password_secret
    "axle-managed-by" = "terraform"
    "axle-component"  = "mysql"
    "axle-tenant"     = each.key
    "axle-module"     = "akaunting"
  }

  lifecycle {
    precondition {
      condition     = contains(keys(var.tenant_key_vault_ids), each.key)
      error_message = "Tenant ${each.key} has no entry in tenant_key_vault_ids."
    }
  }
}
