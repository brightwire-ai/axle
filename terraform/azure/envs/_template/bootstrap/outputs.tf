output "resource_group_name" {
  description = "State resource group."
  value       = azurerm_resource_group.tfstate.name
}

output "storage_account_name" {
  description = "State storage account."
  value       = azurerm_storage_account.tfstate.name
}

output "state_container_id" {
  description = "State container resource id (main root variable terraform_state_container_id, for terraform-ci)."
  value       = azurerm_storage_container.tfstate.id
}

output "backend_hcl" {
  description = "Contents for ../backend.hcl."
  value       = <<-EOT
    subscription_id      = "${var.subscription_id}"
    tenant_id            = "${var.tenant_id}"
    resource_group_name  = "${azurerm_resource_group.tfstate.name}"
    storage_account_name = "${azurerm_storage_account.tfstate.name}"
    container_name       = "${azurerm_storage_container.tfstate.name}"
    key                  = "${var.state_key}"
    use_azuread_auth     = true
  EOT
}
