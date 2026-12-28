# PostgreSQL Flexible Server 16, VNet-integrated (delegated subnet + private DNS),
# password auth with a generated administrator password stored in the platform
# Key Vault.
# The platform databases (keycloak, litellm, control_api; plan unit A9; planka_hub, the
# hub boards, plan unit A1b) are created
# here with generated role passwords and the Keycloak bootstrap admin password in
# the platform vault; the roles and grants come from
# tools/migrate/gen-sql-prepare.py --platform --provider azure, run once as the
# server administrator (the database API cannot create roles).
#
# The tenant module databases (plan unit A16d) follow the same pattern: per tenant
# in tenant_slugs, each database-backed module of tenant_module_names gets its
# database here and a generated role password in that tenant's vault; the roles
# come from gen-sql-prepare.py <slug> <modules> --roles, run by the fleet install's
# tenants step.
#
# The passwords also sit in Terraform state: the state container is Entra-only
# (bootstrap) and must stay that way.

locals {
  servers = merge(
    {
      platform = {
        sku_name              = var.sku_name
        storage_mb            = var.storage_mb
        ha_enabled            = var.ha_enabled
        zone                  = var.zone
        standby_zone          = var.standby_zone
        backup_retention_days = var.backup_retention_days
        secret_name           = "platform--postgres--ADMIN-PASSWORD"
      }
    },
    {
      for k, s in var.extra_servers : k => {
        sku_name              = coalesce(s.sku_name, var.sku_name)
        storage_mb            = coalesce(s.storage_mb, var.storage_mb)
        ha_enabled            = coalesce(s.ha_enabled, var.ha_enabled)
        zone                  = coalesce(s.zone, var.zone)
        standby_zone          = coalesce(s.standby_zone, var.standby_zone)
        backup_retention_days = coalesce(s.backup_retention_days, var.backup_retention_days)
        secret_name           = "platform--postgres-${k}--ADMIN-PASSWORD"
      }
    },
  )

  # Platform databases on the platform server: database -> owner role and the logical name of its password
  # (the chart Secrets keycloak-db, llm-proxy-db, control-api-db and the hub boards' module-planka-db read these;
  # usernames are the role names; planka_hub is module-planka's planka_<slug> default for slug hub).
  platform_databases = var.platform_databases_enabled ? {
    keycloak    = { role = "keycloak", password_secret = "platform--keycloak--DB_PASSWORD" }
    litellm     = { role = "litellm", password_secret = "platform--llm-proxy--DB_PASSWORD" }
    control_api = { role = "control_api", password_secret = "platform--control-api--DB_PASSWORD" }
    planka_hub  = { role = "planka_hub", password_secret = "platform--hub-boards--PLANKA_DB_PASSWORD" }
  } : {}

  # Generated platform passwords, by logical name: the four role passwords and the Keycloak bootstrap admin
  # (chart Secret keycloak-admin). In-vault names follow services/control-api/src/cloud/names.js (KEY dashed).
  platform_passwords = merge(
    { for d in values(local.platform_databases) : d.password_secret => replace(d.password_secret, "_", "-") },
    var.platform_databases_enabled ? { "platform--keycloak--ADMIN_PASSWORD" = "platform--keycloak--ADMIN-PASSWORD" } : {},
  )

  # Tenant module databases on the platform server (plan unit A16d). Names as tools/migrate/mint-tenant-secrets.sh
  # and gen-sql-prepare.py use them (slug with underscores): module -> database, role (format strings) and the KEY of
  # tenant--<slug>--<KEY>_DB_PASSWORD. Modules without a Postgres database (docs, akaunting: modules/mysql) are skipped.
  tenant_db_modules = {
    planka       = { database = "planka_%s", role = "planka_%s", key = "PLANKA" }
    twenty       = { database = "twenty_%s", role = "twenty_%s", key = "TWENTY" }
    mattermost   = { database = "mattermost_%s", role = "mattermost_%s", key = "MATTERMOST" }
    "open-webui" = { database = "openwebui_%s", role = "openwebui_%s", key = "OPENWEBUI" }
    "rag-api"    = { database = "%s_rag", role = "rag_%s", key = "RAG" }
  }
  tenant_databases = var.tenant_databases_enabled ? {
    for p in setproduct(var.tenant_slugs, [for m in var.tenant_module_names : m if contains(keys(local.tenant_db_modules), m)]) :
    "${p[0]}/${p[1]}" => {
      slug            = p[0]
      module          = p[1]
      database        = format(local.tenant_db_modules[p[1]].database, replace(p[0], "-", "_"))
      role            = format(local.tenant_db_modules[p[1]].role, replace(p[0], "-", "_"))
      password_secret = "tenant--${p[0]}--${local.tenant_db_modules[p[1]].key}_DB_PASSWORD"
      # In-vault name (names.js): the slug lives in the vault name, the KEY is dashed.
      vault_name = "tenant--${local.tenant_db_modules[p[1]].key}-DB-PASSWORD"
    }
  } : {}

  configurations = merge([
    for k in keys(local.servers) : {
      "${k}/azure.extensions"         = { server = k, name = "azure.extensions", value = join(",", var.extensions) }
      "${k}/require_secure_transport" = { server = k, name = "require_secure_transport", value = "on" }
    }
  ]...)
}

resource "random_password" "admin" {
  for_each = local.servers

  length           = 32
  special          = true
  override_special = "-_.~"
  min_lower        = 2
  min_upper        = 2
  min_numeric      = 2
}

resource "azurerm_postgresql_flexible_server" "this" {
  for_each = local.servers

  name                          = each.key == "platform" && var.platform_server_name != null ? var.platform_server_name : "psql-${var.name_prefix}-${each.key}-${var.name_suffix}"
  location                      = var.location
  resource_group_name           = var.resource_group_name
  version                       = var.postgres_version
  sku_name                      = each.value.sku_name
  storage_mb                    = each.value.storage_mb
  auto_grow_enabled             = true
  zone                          = each.value.zone
  backup_retention_days         = each.value.backup_retention_days
  geo_redundant_backup_enabled  = var.geo_redundant_backup_enabled
  delegated_subnet_id           = var.delegated_subnet_id
  private_dns_zone_id           = var.private_dns_zone_id
  public_network_access_enabled = false
  administrator_login           = var.administrator_login
  administrator_password        = random_password.admin[each.key].result
  tags                          = merge(var.tags, { "axle-plane" = "data", "axle-purpose" = each.key })

  authentication {
    password_auth_enabled         = true
    active_directory_auth_enabled = false
  }

  dynamic "high_availability" {
    for_each = each.value.ha_enabled ? [1] : []
    content {
      mode                      = "ZoneRedundant"
      standby_availability_zone = each.value.standby_zone
    }
  }

  lifecycle {
    # Azure swaps primary and standby zones on failover.
    ignore_changes = [zone, high_availability[0].standby_availability_zone]
  }
}

resource "azurerm_postgresql_flexible_server_configuration" "this" {
  for_each = local.configurations

  server_id = azurerm_postgresql_flexible_server.this[each.value.server].id
  name      = each.value.name
  value     = each.value.value
}

resource "azurerm_key_vault_secret" "admin_password" {
  for_each = local.servers

  name         = each.value.secret_name
  value        = random_password.admin[each.key].result
  key_vault_id = var.key_vault_id
  content_type = "text/plain"
  tags = {
    "axle-component" = "postgres"
    "axle-server"    = azurerm_postgresql_flexible_server.this[each.key].name
  }
}

# --- Platform databases (plan unit A9) ---------------------------------------------------

resource "azurerm_postgresql_flexible_server_database" "platform" {
  for_each = local.platform_databases

  name      = each.key
  server_id = azurerm_postgresql_flexible_server.this["platform"].id
  charset   = "UTF8"
  collation = "en_US.utf8"

  lifecycle {
    # Keycloak realms, LiteLLM keys, the Control API ledger and the hub boards live here.
    prevent_destroy = true
  }
}

resource "random_password" "platform" {
  for_each = local.platform_passwords

  length           = 32
  special          = true
  override_special = "-_.~"
  min_lower        = 2
  min_upper        = 2
  min_numeric      = 2
}

resource "azurerm_key_vault_secret" "platform" {
  for_each = local.platform_passwords

  name         = each.value
  value        = random_password.platform[each.key].result
  key_vault_id = var.key_vault_id
  content_type = "text/plain"
  tags = {
    "axle-name"       = each.key
    "axle-managed-by" = "terraform"
    "axle-component"  = "postgres"
  }
}

# --- Tenant module databases (plan unit A16d) ---------------------------------------------

resource "azurerm_postgresql_flexible_server_database" "tenant" {
  for_each = local.tenant_databases

  name      = each.value.database
  server_id = azurerm_postgresql_flexible_server.this["platform"].id
  charset   = "UTF8"
  collation = "en_US.utf8"

  lifecycle {
    # A tenant's boards, CRM, chat and RAG data. Decommissioning a tenant removes these from state first.
    prevent_destroy = true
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
  key_vault_id = lookup(var.tenant_key_vault_ids, each.value.slug, null)
  content_type = "text/plain"
  tags = {
    "axle-name"       = each.value.password_secret
    "axle-managed-by" = "terraform"
    "axle-component"  = "postgres"
    "axle-tenant"     = each.value.slug
    "axle-module"     = each.value.module
  }

  lifecycle {
    precondition {
      condition     = contains(keys(var.tenant_key_vault_ids), each.value.slug)
      error_message = "Tenant ${each.value.slug} has no entry in tenant_key_vault_ids."
    }
  }
}
