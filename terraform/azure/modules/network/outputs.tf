output "vnet_id" {
  description = "VNet id."
  value       = azurerm_virtual_network.this.id
}

output "vnet_name" {
  description = "VNet name."
  value       = azurerm_virtual_network.this.name
}

output "subnet_ids" {
  description = "Subnet ids by role (mysql and agc are null when not created). nodes waits for its NSG and NAT associations."
  value = {
    nodes             = azurerm_subnet.nodes.id
    postgres          = azurerm_subnet.postgres.id
    mysql             = try(azurerm_subnet.mysql[0].id, null)
    private_endpoints = azurerm_subnet.private_endpoints.id
    agc               = try(azurerm_subnet.agc[0].id, null)
  }

  depends_on = [
    azurerm_subnet_network_security_group_association.nodes,
    azurerm_subnet_nat_gateway_association.nodes,
  ]
}

output "nat_gateway_id" {
  description = "NAT Gateway id (null when nat_gateway_enabled is false)."
  value       = try(azurerm_nat_gateway.this[0].id, null)
}

output "egress_public_ip" {
  description = "Static egress IPv4 of the cluster (NAT Gateway IP or load-balancer outbound IP)."
  value       = var.nat_gateway_enabled ? azurerm_public_ip.nat[0].ip_address : azurerm_public_ip.egress[0].ip_address
}

output "lb_outbound_ip_ids" {
  description = "Public IP ids for the AKS load balancer outbound rule (empty when the NAT Gateway carries egress)."
  value       = azurerm_public_ip.egress[*].id
}

output "private_dns_zone_ids" {
  description = "Private DNS zone ids by key; available only after the VNet link exists (Flexible Server requires the link first)."
  value       = { for k, z in azurerm_private_dns_zone.this : k => z.id }

  depends_on = [azurerm_private_dns_zone_virtual_network_link.this]
}

output "nodes_nsg_id" {
  description = "NSG id on the nodes subnet."
  value       = azurerm_network_security_group.nodes.id
}

output "subnet_cidrs" {
  description = "Subnet CIDRs by role for NetworkPolicy egress (mysql and agc are null when not created)."
  value = {
    nodes             = azurerm_subnet.nodes.address_prefixes[0]
    postgres          = azurerm_subnet.postgres.address_prefixes[0]
    mysql             = try(azurerm_subnet.mysql[0].address_prefixes[0], null)
    private_endpoints = azurerm_subnet.private_endpoints.address_prefixes[0]
    agc               = try(azurerm_subnet.agc[0].address_prefixes[0], null)
  }
}
