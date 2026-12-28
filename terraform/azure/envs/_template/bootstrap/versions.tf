terraform {
  required_version = ">= 1.6.0, < 2.0.0"

  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 4.0"
    }
  }

  # Local state on purpose: this configuration only creates the remote state
  # account for ../ (chicken-and-egg). Its own state is small and holds no
  # secrets; keep terraform.tfstate with the installation's records (or copy it
  # into the state container as bootstrap.tfstate). The account carries a
  # CanNotDelete lock, so losing this file cannot delete the state.
  backend "local" {}
}
