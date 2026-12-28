# Bootstrap: the Terraform state account, created with a local backend.
#
# Entra-only (shared keys off), versioned, soft-deleted, delete-locked. The
# identity that runs this gets Storage Blob Data Contributor on the account so
# `terraform init -backend-config=../backend.hcl` works right after.

provider "azurerm" {
  subscription_id     = var.subscription_id
  tenant_id           = var.tenant_id
  storage_use_azuread = true

  features {}
}

data "azurerm_client_config" "current" {}

locals {
  name_suffix = substr(sha1(lower(var.subscription_id)), 0, 8)
  tags = merge(var.tags, {
    "axle-plane"        = "tfstate"
    "axle-managed-by"   = "terraform-bootstrap"
    "axle-installation" = var.name_prefix
  })
}

resource "azurerm_resource_group" "tfstate" {
  name     = "rg-${var.name_prefix}-tfstate"
  location = var.location
  tags     = local.tags
}

resource "azurerm_storage_account" "tfstate" {
  name                     = "sttf${var.name_prefix}${local.name_suffix}"
  location                 = var.location
  resource_group_name      = azurerm_resource_group.tfstate.name
  account_kind             = "StorageV2"
  account_tier             = "Standard"
  account_replication_type = "ZRS"
  tags                     = local.tags

  min_tls_version                  = "TLS1_2"
  https_traffic_only_enabled       = true
  allow_nested_items_to_be_public  = false
  shared_access_key_enabled        = false
  default_to_oauth_authentication  = true
  cross_tenant_replication_enabled = false

  blob_properties {
    versioning_enabled = true

    delete_retention_policy {
      days = 30
    }

    container_delete_retention_policy {
      days = 30
    }
  }

  # Deny by default: the state account is reachable only from the operator
  # ranges listed in allowed_ip_ranges (required, non-empty). A CI identity on
  # GitHub-hosted runners needs its own range added here, or a self-hosted
  # runner inside the VNet (the Azure CI workflow is a later unit).
  network_rules {
    default_action = "Deny"
    bypass         = ["AzureServices"]
    ip_rules       = [for c in var.allowed_ip_ranges : trimsuffix(c, "/32")]
  }

  lifecycle {
    prevent_destroy = true
  }
}

resource "azurerm_storage_container" "tfstate" {
  name                  = "tfstate"
  storage_account_id    = azurerm_storage_account.tfstate.id
  container_access_type = "private"
}

resource "azurerm_role_assignment" "deployer" {
  scope                = azurerm_storage_account.tfstate.id
  role_definition_name = "Storage Blob Data Contributor"
  principal_id         = data.azurerm_client_config.current.object_id
}

resource "azurerm_management_lock" "tfstate" {
  name       = "tfstate-cannot-delete"
  scope      = azurerm_storage_account.tfstate.id
  lock_level = "CanNotDelete"
  notes      = "Axle Terraform state. Remove the lock deliberately before any teardown."
}
