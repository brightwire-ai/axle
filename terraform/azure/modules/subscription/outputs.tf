output "resource_group_names" {
  description = "Resource group names by plane (network, platform, data, tenants)."
  value       = { for k, rg in azurerm_resource_group.this : k => rg.name }
}

output "resource_group_ids" {
  description = "Resource group ids by plane."
  value       = { for k, rg in azurerm_resource_group.this : k => rg.id }
}

output "budget_id" {
  description = "Subscription budget id (null when budget_amount is null)."
  value       = try(azurerm_consumption_budget_subscription.this[0].id, null)
}
