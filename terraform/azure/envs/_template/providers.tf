provider "azurerm" {
  subscription_id = var.subscription_id
  tenant_id       = var.tenant_id

  # Shared keys are disabled on every storage account; use Entra for data-plane calls.
  storage_use_azuread = true

  # "extended" covers the services used here; ServiceNetworking (Application
  # Gateway for Containers) is listed explicitly in case the set does not include it.
  resource_provider_registrations = "extended"
  resource_providers_to_register  = ["Microsoft.ServiceNetworking"]

  features {
    key_vault {
      # Purge protection is on; never purge on destroy, recover on re-create.
      purge_soft_delete_on_destroy    = false
      recover_soft_deleted_key_vaults = true
    }

    resource_group {
      prevent_deletion_if_contains_resources = true
    }
  }
}

# Entra applications, service principals, groups and admin consent (modules/entra).
# The identity running Terraform needs Application Administrator, Groups
# Administrator and Privileged Role Administrator (modules/entra/README.md).
provider "azuread" {
  tenant_id = var.tenant_id
}
