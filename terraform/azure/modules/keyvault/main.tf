# Key Vaults (PRD D6): one per plane (platform, admin/break-glass) and one per tenant.
# RBAC authorization only, soft delete + purge protection, firewall default Deny.
#
# Names are global and capped at 24 characters, so tenant vaults use a hash of the
# slug: kv-<prefix>-t-<sha1(slug)[0:8]> (at most 20 characters). The slug -> vault
# map is the tenant_key_vault_names output; lib/cloud/azure/names.js renders the
# same function for ESO remoteRefs.

locals {
  public_network_access = coalesce(var.public_network_access_enabled, !var.private_endpoints_enabled)

  planes = {
    platform = "kv-${var.name_prefix}-platform"
    admin    = "kv-${var.name_prefix}-admin"
  }

  tenants = { for s in var.tenant_slugs : s => "kv-${var.name_prefix}-t-${substr(sha1(s), 0, 8)}" }

  all_vault_ids = merge(
    { for k, v in azurerm_key_vault.plane : k => v.id },
    { for k, v in azurerm_key_vault.tenant : "tenant-${k}" => v.id },
  )
}

# Key Vault stores a single address as x.x.x.x/32 once anything else rewrites the rules (az keyvault network-rule, as the
# install's access.sh does for its runner), and a bare address in Terraform then diffs on every plan (EC, C1). Write the
# /32 form, which is what the vault keeps either way.
locals {
  vault_ip_rules = [for c in var.allowed_ip_ranges : strcontains(c, "/") ? c : "${c}/32"]
}

resource "azurerm_key_vault" "plane" {
  for_each = local.planes

  name                          = each.value
  location                      = var.location
  resource_group_name           = var.platform_resource_group_name
  tenant_id                     = var.tenant_id
  sku_name                      = var.sku_name
  rbac_authorization_enabled    = true
  soft_delete_retention_days    = var.soft_delete_retention_days
  purge_protection_enabled      = true
  public_network_access_enabled = local.public_network_access
  tags                          = merge(var.tags, { "axle-plane" = each.key })

  network_acls {
    default_action             = "Deny"
    bypass                     = "AzureServices"
    ip_rules                   = local.vault_ip_rules
    virtual_network_subnet_ids = var.allowed_subnet_ids
  }
}

resource "azurerm_key_vault" "tenant" {
  for_each = local.tenants

  name                          = each.value
  location                      = var.location
  resource_group_name           = var.tenants_resource_group_name
  tenant_id                     = var.tenant_id
  sku_name                      = var.sku_name
  rbac_authorization_enabled    = true
  soft_delete_retention_days    = var.soft_delete_retention_days
  purge_protection_enabled      = true
  public_network_access_enabled = local.public_network_access
  tags                          = merge(var.tags, { "axle-plane" = "tenant", "axle-tenant" = each.key })

  network_acls {
    default_action             = "Deny"
    bypass                     = "AzureServices"
    ip_rules                   = local.vault_ip_rules
    virtual_network_subnet_ids = var.allowed_subnet_ids
  }
}

# Terraform writes generated passwords (modules/postgres, modules/mysql) and the
# optional storage CMK into the platform vault. Tenant vaults are written by the
# Control API (Secrets Officer, modules/identities) and the install's tenants step;
# the Terraform writes there are the tenant module database passwords of
# modules/postgres and modules/mysql (plan unit A16d, deployer_tenant below) and the
# Entra credentials of modules/entra, which grants itself Secrets Officer on the
# vaults it writes (a different role, so the two assignments never collide).
resource "azurerm_role_assignment" "deployer" {
  for_each = azurerm_key_vault.plane

  scope                = each.value.id
  role_definition_name = "Key Vault Administrator"
  principal_id         = var.deployer_object_id
}

resource "azurerm_role_assignment" "deployer_tenant" {
  for_each = azurerm_key_vault.tenant

  scope                = each.value.id
  role_definition_name = "Key Vault Administrator"
  principal_id         = var.deployer_object_id
}

resource "azurerm_private_endpoint" "vault" {
  for_each = var.private_endpoints_enabled ? toset(concat(keys(local.planes), [for s in var.tenant_slugs : "tenant-${s}"])) : toset([])

  name                = "pe-${var.name_prefix}-kv-${each.key}"
  location            = var.location
  resource_group_name = startswith(each.key, "tenant-") ? var.tenants_resource_group_name : var.platform_resource_group_name
  subnet_id           = var.private_endpoint_subnet_id
  tags                = var.tags

  private_service_connection {
    name                           = "kv-${each.key}"
    private_connection_resource_id = local.all_vault_ids[each.key]
    subresource_names              = ["vault"]
    is_manual_connection           = false
  }

  private_dns_zone_group {
    name                 = "vault"
    private_dns_zone_ids = [var.private_dns_zone_id]
  }

  lifecycle {
    precondition {
      condition     = var.private_endpoint_subnet_id != null && var.private_dns_zone_id != null
      error_message = "private_endpoints_enabled needs private_endpoint_subnet_id and private_dns_zone_id."
    }
  }
}
