# Azure Container Registry: mirrored Axle releases (imported by digest, PRD D4)
# and the customer's own images. Admin user off; pulls by kubelet identity
# (AcrPull) and pushes by the image-publisher GitHub identity (AcrPush), both in
# modules/identities.

locals {
  premium               = var.sku == "Premium"
  public_network_access = local.premium ? coalesce(var.public_network_access_enabled, !var.private_endpoints_enabled) : true
}

resource "azurerm_container_registry" "this" {
  name                          = "acr${var.name_prefix}${var.name_suffix}"
  location                      = var.location
  resource_group_name           = var.resource_group_name
  sku                           = var.sku
  admin_enabled                 = false
  anonymous_pull_enabled        = false
  public_network_access_enabled = local.public_network_access
  zone_redundancy_enabled       = local.premium
  retention_policy_in_days      = local.premium ? var.untagged_retention_days : null
  network_rule_bypass_option    = "AzureServices"
  tags                          = var.tags

  network_rule_set = local.premium && length(var.allowed_ip_ranges) > 0 ? [{
    default_action = "Deny"
    # Azure stores a single address as /32; normalise so the converge plan stays empty.
    ip_rule = [for c in var.allowed_ip_ranges : { action = "Allow", ip_range = strcontains(c, "/") ? c : "${c}/32" }]
  }] : []

  lifecycle {
    precondition {
      condition     = local.premium || !var.private_endpoints_enabled
      error_message = "A registry private endpoint needs the Premium SKU."
    }
  }
}

resource "azurerm_container_registry_cache_rule" "this" {
  for_each = { for r in var.cache_rules : r.name => r }

  name                  = each.value.name
  container_registry_id = azurerm_container_registry.this.id
  source_repo           = each.value.source_repo
  target_repo           = each.value.target_repo
  credential_set_id     = each.value.credential_set_id
}

resource "azurerm_private_endpoint" "registry" {
  count = var.private_endpoints_enabled ? 1 : 0

  name                = "pe-${var.name_prefix}-acr"
  location            = var.location
  resource_group_name = var.resource_group_name
  subnet_id           = var.private_endpoint_subnet_id
  tags                = var.tags

  private_service_connection {
    name                           = "registry"
    private_connection_resource_id = azurerm_container_registry.this.id
    subresource_names              = ["registry"]
    is_manual_connection           = false
  }

  private_dns_zone_group {
    name                 = "registry"
    private_dns_zone_ids = [var.private_dns_zone_id]
  }

  lifecycle {
    precondition {
      condition     = var.private_endpoint_subnet_id != null && var.private_dns_zone_id != null
      error_message = "private_endpoints_enabled needs private_endpoint_subnet_id and private_dns_zone_id."
    }
  }
}
