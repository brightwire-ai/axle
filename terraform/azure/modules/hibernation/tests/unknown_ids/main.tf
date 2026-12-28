terraform {
  required_version = ">= 1.6.0, < 2.0.0"

  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = ">= 4.0, < 5.0"
    }
  }
}

# A first apply: every id comes from a resource that does not exist yet.
resource "terraform_data" "ids" {
  input = "created-by-apply"
}

module "hibernation" {
  source = "../.."

  name_prefix               = "ax1"
  location                  = "eastus2"
  resource_group_name       = "rg-ax1-platform"
  aks_cluster_id            = "/subscriptions/s/resourceGroups/r/providers/Microsoft.ContainerService/managedClusters/${terraform_data.ids.id}"
  postgres_server_ids       = ["/subscriptions/s/resourceGroups/r/providers/Microsoft.DBforPostgreSQL/flexibleServers/${terraform_data.ids.id}"]
  mysql_server_ids          = ["/subscriptions/s/resourceGroups/r/providers/Microsoft.DBforMySQL/flexibleServers/${terraform_data.ids.id}"]
  result_storage_account_id = "/subscriptions/s/resourceGroups/r/providers/Microsoft.Storage/storageAccounts/${terraform_data.ids.id}"
  result_container_name     = "hibernation"
  control_api_invoker       = true
  control_api_principal_id  = terraform_data.ids.id
}

output "workflow_name" {
  value = module.hibernation.workflow_name
}
