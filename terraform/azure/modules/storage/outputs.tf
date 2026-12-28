output "account_name" {
  description = "Storage account name."
  value       = azurerm_storage_account.this.name
}

output "account_id" {
  description = "Storage account id."
  value       = azurerm_storage_account.this.id
}

output "primary_blob_endpoint" {
  description = "Blob endpoint (https://<account>.blob.core.windows.net/)."
  value       = azurerm_storage_account.this.primary_blob_endpoint
}

output "hub_container_names" {
  description = "Hub purpose -> container name."
  value       = { for k, c in local.hub_containers : c.purpose => azurerm_storage_container.this[k].name }
}

output "hub_container_ids" {
  description = "Hub purpose -> container resource id (scope for container-level role assignments)."
  value       = { for k, c in local.hub_containers : c.purpose => azurerm_storage_container.this[k].id }
}

output "tenant_container_names" {
  description = "Tenant slug -> purpose -> container name."
  value = {
    for s in var.tenant_slugs : s => {
      for p in var.tenant_container_purposes : p => azurerm_storage_container.this["${s}/${p}"].name
    }
  }
}

output "tenant_container_ids" {
  description = "Tenant slug -> purpose -> container resource id."
  value = {
    for s in var.tenant_slugs : s => {
      for p in var.tenant_container_purposes : p => azurerm_storage_container.this["${s}/${p}"].id
    }
  }
}
