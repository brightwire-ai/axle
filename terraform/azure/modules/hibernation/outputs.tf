output "workflow_id" {
  description = "Resource id of the runner Logic App. The trigger callback URL is not an output."
  value       = local.workflow_id
}

output "workflow_name" {
  description = "Name of the runner Logic App."
  value       = local.workflow_name
}

output "principal_id" {
  description = "Principal id of the runner's user-assigned identity."
  value       = azurerm_user_assigned_identity.runner.principal_id
}

output "identity_id" {
  description = "Resource id of the runner's user-assigned identity."
  value       = azurerm_user_assigned_identity.runner.id
}
