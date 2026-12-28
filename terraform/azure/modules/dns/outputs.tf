output "zone_id" {
  description = "DNS zone id (scope for cert-manager's DNS Zone Contributor)."
  value       = azurerm_dns_zone.this.id
}

output "zone_name" {
  description = "DNS zone name."
  value       = azurerm_dns_zone.this.name
}

output "name_servers" {
  description = "Name servers to delegate zone_name to (NS records at the parent zone)."
  value       = azurerm_dns_zone.this.name_servers
}
