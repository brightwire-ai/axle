output "platform_key_vault_id" {
  description = "Platform vault id. Available only after the deployer's data-plane role exists."
  value       = azurerm_key_vault.plane["platform"].id
  depends_on  = [azurerm_role_assignment.deployer]
}

output "platform_key_vault_name" {
  description = "Platform vault name."
  value       = azurerm_key_vault.plane["platform"].name
}

output "platform_key_vault_uri" {
  description = "Platform vault URI."
  value       = azurerm_key_vault.plane["platform"].vault_uri
}

output "admin_key_vault_id" {
  description = "Admin (break-glass) vault id."
  value       = azurerm_key_vault.plane["admin"].id
  depends_on  = [azurerm_role_assignment.deployer]
}

output "admin_key_vault_name" {
  description = "Admin (break-glass) vault name."
  value       = azurerm_key_vault.plane["admin"].name
}

output "admin_key_vault_uri" {
  description = "Admin (break-glass) vault URI."
  value       = azurerm_key_vault.plane["admin"].vault_uri
}

output "tenant_key_vault_ids" {
  description = "Tenant slug -> vault id. Available only after the deployer's data-plane role exists."
  value       = { for k, v in azurerm_key_vault.tenant : k => v.id }
  depends_on  = [azurerm_role_assignment.deployer_tenant]
}

output "tenant_key_vault_names" {
  description = "Tenant slug -> vault name (kv-<prefix>-t-<sha1(slug)[0:8]>)."
  value       = { for k, v in azurerm_key_vault.tenant : k => v.name }
}

output "tenant_key_vault_uris" {
  description = "Tenant slug -> vault URI."
  value       = { for k, v in azurerm_key_vault.tenant : k => v.vault_uri }
}
