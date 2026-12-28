# Azure AI Foundry resource (kind AIServices) with its model deployments (Azure OpenAI and, after the Marketplace
# offer, the Cohere and Anthropic partner models) and the role -> deployment map the fleet catalog reads (plan unit A10).
# Entra auth only by default; LiteLLM (llm-proxy) gets Cognitive Services OpenAI User, plus Cognitive Services User
# when a partner model is deployed. A deployment with auth = key turns local auth on and puts the key in the vault.
#
# Abuse-monitoring opt-out (ContentLogging=false) is an application to Microsoft,
# not a resource property: see README.

locals {
  account_name          = "ai-${var.name_prefix}-${var.name_suffix}"
  public_network_access = coalesce(var.public_network_access_enabled, !var.private_endpoints_enabled)
  key_auth              = anytrue([for d in values(var.deployments) : d.auth == "key"])
  local_auth            = var.local_auth_enabled || local.key_auth
  partner_models        = anytrue([for d in values(var.deployments) : d.model_format != "OpenAI"])
  llm_proxy_roles       = toset(concat(var.llm_proxy_role_names, local.partner_models ? ["Cognitive Services User"] : []))
  missing_roles         = sort([for r, k in var.roles : "${r} -> ${k}" if !contains(keys(var.deployments), k)])
}

resource "azurerm_cognitive_account" "this" {
  name                  = local.account_name
  location              = var.location
  resource_group_name   = var.resource_group_name
  kind                  = "AIServices"
  sku_name              = "S0"
  custom_subdomain_name = local.account_name
  local_auth_enabled    = local.local_auth
  # Foundry portal (ai.azure.com) works on this account only with project management on and a project (below);
  # turning it on is an in-place update, turning it off would replace the account.
  project_management_enabled    = var.project_name != null
  public_network_access_enabled = local.public_network_access
  tags                          = var.tags

  identity {
    type = "SystemAssigned"
  }

  network_acls {
    default_action = "Deny"
    bypass         = "AzureServices"
    ip_rules       = var.allowed_ip_ranges

    dynamic "virtual_network_rules" {
      for_each = toset(var.allowed_subnet_ids)
      content {
        subnet_id = virtual_network_rules.value
      }
    }
  }

  lifecycle {
    precondition {
      condition     = length(local.missing_roles) == 0
      error_message = "Foundry roles point at deployments that do not exist: ${join(", ", local.missing_roles)}. Add the deployment or move the role (env foundry_role_overrides)."
    }
    precondition {
      condition     = !local.key_auth || var.key_vault_id != null
      error_message = "A deployment with auth = key needs key_vault_id (the platform vault) for its key."
    }
  }
}

# The default Foundry project, so an administrator can open the account in the Foundry portal (ai.azure.com > the
# project > Model catalog, Deployments, Playground) instead of being sent to create a new resource. It holds no model:
# the deployments above are account-level and every project sees them. An existing project of this name (made by hand)
# is adopted with `terraform import` (README).
resource "azurerm_cognitive_account_project" "this" {
  count = var.project_name != null ? 1 : 0

  name                 = var.project_name
  cognitive_account_id = azurerm_cognitive_account.this.id
  location             = var.location
  display_name         = var.project_display_name
  description          = coalesce(var.project_description, "Axle installation ${var.name_prefix}: model deployments for the hub and spokes")
  tags                 = var.tags

  identity {
    type = "SystemAssigned"
  }

  # The account accepts one write at a time: a project created in parallel with the deployments failed with 409
  # "Another operation is in progress" on the U17 re-apply. After the deployments, the account is idle.
  depends_on = [azurerm_cognitive_deployment.this]
}

# Azure serialises deployment writes per account; if an apply hits
# "another operation is in progress", re-run it (or apply with -parallelism=1).
resource "azurerm_cognitive_deployment" "this" {
  for_each = var.deployments

  name                   = each.key
  cognitive_account_id   = azurerm_cognitive_account.this.id
  rai_policy_name        = each.value.rai_policy_name
  version_upgrade_option = each.value.version_upgrade_option

  model {
    format  = each.value.model_format
    name    = each.value.model_name
    version = each.value.model_version
  }

  sku {
    name     = each.value.sku_name
    capacity = each.value.capacity
  }
}

resource "azurerm_role_assignment" "llm_proxy" {
  for_each = local.llm_proxy_roles

  scope                = azurerm_cognitive_account.this.id
  role_definition_name = each.value
  principal_id         = var.llm_proxy_principal_id
  principal_type       = "ServicePrincipal"
}

# Key Vault fallback (U02): written only when a deployment uses auth = key. LiteLLM reads it as FOUNDRY_API_KEY from
# Secret llm-proxy-keys (the fleet generator adds the ExternalSecret entry when output api_key_secret_name is set).
resource "azurerm_key_vault_secret" "api_key" {
  count = local.key_auth ? 1 : 0

  name         = var.api_key_secret_name
  value        = azurerm_cognitive_account.this.primary_access_key
  key_vault_id = var.key_vault_id
  content_type = "text/plain"
  tags = {
    "axle-name"       = "platform--llm-proxy--FOUNDRY_API_KEY"
    "axle-managed-by" = "terraform"
    "axle-component"  = "llm-proxy"
  }
}

resource "azurerm_private_endpoint" "this" {
  count = var.private_endpoints_enabled ? 1 : 0

  name                = "pe-${var.name_prefix}-foundry"
  location            = var.location
  resource_group_name = var.resource_group_name
  subnet_id           = var.private_endpoint_subnet_id
  tags                = var.tags

  private_service_connection {
    name                           = "foundry"
    private_connection_resource_id = azurerm_cognitive_account.this.id
    subresource_names              = ["account"]
    is_manual_connection           = false
  }

  private_dns_zone_group {
    name                 = "foundry"
    private_dns_zone_ids = var.private_dns_zone_ids
  }

  lifecycle {
    precondition {
      condition     = var.private_endpoint_subnet_id != null && length(var.private_dns_zone_ids) > 0
      error_message = "private_endpoints_enabled needs private_endpoint_subnet_id and private_dns_zone_ids."
    }
  }
}
