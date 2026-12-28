terraform {
  required_version = ">= 1.6.0, < 2.0.0"

  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 4.0"
    }
    azuread = {
      source  = "hashicorp/azuread"
      version = "~> 3.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.5"
    }
  }

  # Remote state lives in the storage account that ./bootstrap creates (local
  # state, run once). Backend blocks cannot read variables, so the location is a
  # partial configuration supplied at init time:
  #
  #   terraform init -backend-config=backend.hcl
  #
  # backend.hcl (git-ignored; template in backend.example.hcl) sets
  # resource_group_name, storage_account_name, container_name, key and
  # use_azuread_auth = true. Shared keys are disabled on the state account, so
  # the identity running Terraform needs Storage Blob Data Contributor on it
  # (bootstrap grants it to whoever ran the bootstrap). Step-by-step in README.md.
  backend "azurerm" {}
}
