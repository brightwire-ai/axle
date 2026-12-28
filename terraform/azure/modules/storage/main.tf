# One storage account for hub and tenant objects. Containers are the tenant
# boundary: role assignments are container-scoped (modules/identities).
#
# Shared keys are disabled; everything (Terraform included, provider
# storage_use_azuread = true) authenticates with Entra.

locals {
  account_name          = "st${var.name_prefix}${var.name_suffix}"
  public_network_access = coalesce(var.public_network_access_enabled, !var.private_endpoints_enabled)

  hub_names = concat(var.hub_container_names, var.tfstate_container_enabled ? ["tfstate"] : [])

  hub_containers = { for n in local.hub_names : "hub/${n}" => { name = n, purpose = n, tenant = null } }

  tenant_containers = merge([
    for s in var.tenant_slugs : {
      for p in var.tenant_container_purposes : "${s}/${p}" => { name = "${s}-${p}", purpose = p, tenant = s }
    }
  ]...)

  containers = merge(local.hub_containers, local.tenant_containers)

  audit_keys  = [for k, c in local.containers : k if c.purpose == "audit"]
  backup_keys = [for k, c in local.containers : k if c.purpose == "backups"]
}

# --- Optional customer-managed key ------------------------------------------------
resource "azurerm_user_assigned_identity" "cmk" {
  count = var.cmk_enabled ? 1 : 0

  name                = "id-${var.name_prefix}-storage-cmk"
  location            = var.location
  resource_group_name = var.resource_group_name
  tags                = var.tags
}

resource "azurerm_role_assignment" "cmk" {
  count = var.cmk_enabled ? 1 : 0

  scope                = var.cmk_key_vault_id
  role_definition_name = "Key Vault Crypto Service Encryption User"
  principal_id         = azurerm_user_assigned_identity.cmk[0].principal_id
  principal_type       = "ServicePrincipal"
}

resource "azurerm_key_vault_key" "cmk" {
  count = var.cmk_enabled ? 1 : 0

  name         = "storage-cmk"
  key_vault_id = var.cmk_key_vault_id
  key_type     = "RSA"
  key_size     = 3072
  key_opts     = ["wrapKey", "unwrapKey"]

  rotation_policy {
    automatic {
      time_before_expiry = "P30D"
    }
    expire_after         = "P2Y"
    notify_before_expiry = "P30D"
  }

  lifecycle {
    precondition {
      condition     = var.cmk_key_vault_id != null
      error_message = "cmk_enabled needs cmk_key_vault_id."
    }
  }
}

# --- Account --------------------------------------------------------------------
resource "azurerm_storage_account" "this" {
  name                     = local.account_name
  location                 = var.location
  resource_group_name      = var.resource_group_name
  account_kind             = "StorageV2"
  account_tier             = "Standard"
  account_replication_type = var.replication_type
  access_tier              = "Hot"
  tags                     = var.tags

  min_tls_version                  = "TLS1_2"
  https_traffic_only_enabled       = true
  allow_nested_items_to_be_public  = false
  shared_access_key_enabled        = false
  default_to_oauth_authentication  = true
  cross_tenant_replication_enabled = false
  public_network_access_enabled    = local.public_network_access

  blob_properties {
    versioning_enabled = true

    delete_retention_policy {
      days = var.soft_delete_days
    }

    container_delete_retention_policy {
      days = var.soft_delete_days
    }
  }

  network_rules {
    default_action             = "Deny"
    bypass                     = ["AzureServices"]
    ip_rules                   = var.allowed_ip_ranges
    virtual_network_subnet_ids = var.allowed_subnet_ids
  }

  dynamic "identity" {
    for_each = var.cmk_enabled ? [1] : []
    content {
      type         = "UserAssigned"
      identity_ids = [azurerm_user_assigned_identity.cmk[0].id]
    }
  }

  dynamic "customer_managed_key" {
    for_each = var.cmk_enabled ? [1] : []
    content {
      key_vault_key_id          = azurerm_key_vault_key.cmk[0].versionless_id
      user_assigned_identity_id = azurerm_user_assigned_identity.cmk[0].id
    }
  }

  depends_on = [azurerm_role_assignment.cmk]
}

resource "azurerm_storage_container" "this" {
  for_each = local.containers

  name                  = each.value.name
  storage_account_id    = azurerm_storage_account.this.id
  container_access_type = "private"
  metadata = merge(
    { axle_purpose = replace(each.value.purpose, "-", "_") },
    each.value.tenant == null ? { axle_plane = "hub" } : { axle_plane = "tenant", axle_tenant = replace(each.value.tenant, "-", "_") },
  )
}

# WORM on every audit container. Unlocked by default so a mistaken retention
# can still be corrected; lock it (audit_policy_locked) once the value is final.
resource "azurerm_storage_container_immutability_policy" "audit" {
  for_each = toset(local.audit_keys)

  storage_container_resource_manager_id = azurerm_storage_container.this[each.key].id
  immutability_period_in_days           = var.audit_retention_days
  protected_append_writes_enabled       = true
  locked                                = var.audit_policy_locked
}

# Lifecycle: cool (and optionally delete) old backups, prune old versions.
# One rule per backups container: a rule accepts at most 10 prefixes.
resource "azurerm_storage_management_policy" "this" {
  storage_account_id = azurerm_storage_account.this.id

  dynamic "rule" {
    for_each = toset(local.backup_keys)
    content {
      name    = "cool${replace(local.containers[rule.value].name, "-", "")}"
      enabled = true

      filters {
        blob_types   = ["blockBlob"]
        prefix_match = ["${local.containers[rule.value].name}/"]
      }

      actions {
        base_blob {
          tier_to_cool_after_days_since_modification_greater_than = var.backup_cool_after_days
          delete_after_days_since_modification_greater_than       = var.backup_delete_after_days
        }
      }
    }
  }

  rule {
    name    = "prunenoncurrentversions"
    enabled = true

    filters {
      blob_types = ["blockBlob", "appendBlob"]
    }

    actions {
      version {
        delete_after_days_since_creation = var.noncurrent_version_delete_days
      }
    }
  }
}

resource "azurerm_private_endpoint" "blob" {
  count = var.private_endpoints_enabled ? 1 : 0

  name                = "pe-${var.name_prefix}-blob"
  location            = var.location
  resource_group_name = var.resource_group_name
  subnet_id           = var.private_endpoint_subnet_id
  tags                = var.tags

  private_service_connection {
    name                           = "blob"
    private_connection_resource_id = azurerm_storage_account.this.id
    subresource_names              = ["blob"]
    is_manual_connection           = false
  }

  private_dns_zone_group {
    name                 = "blob"
    private_dns_zone_ids = [var.private_dns_zone_id]
  }

  lifecycle {
    precondition {
      condition     = var.private_endpoint_subnet_id != null && var.private_dns_zone_id != null
      error_message = "private_endpoints_enabled needs private_endpoint_subnet_id and private_dns_zone_id."
    }
  }
}
