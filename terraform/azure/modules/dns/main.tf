# Public Azure DNS zone for the delegated platform subdomain and the edge records.
# cert-manager answers DNS-01 challenges in this zone (DNS Zone Contributor via
# workload identity, modules/identities).

resource "azurerm_dns_zone" "this" {
  name                = var.zone_name
  resource_group_name = var.resource_group_name
  tags                = var.tags
}

resource "azurerm_dns_a_record" "edge" {
  for_each = var.edge_record_type == "A" ? toset(["@", "*"]) : toset([])

  name                = each.key
  zone_name           = azurerm_dns_zone.this.name
  resource_group_name = var.resource_group_name
  ttl                 = var.ttl
  records             = [var.edge_ipv4]
  tags                = var.tags

  lifecycle {
    precondition {
      condition     = var.edge_ipv4 != null
      error_message = "edge_record_type = A needs edge_ipv4."
    }
  }
}

# A CNAME cannot sit at the zone apex, so with AGC only the wildcard is created;
# serve the apex from a redirect elsewhere or leave it unused.
resource "azurerm_dns_cname_record" "edge" {
  count = var.edge_record_type == "CNAME" ? 1 : 0

  name                = "*"
  zone_name           = azurerm_dns_zone.this.name
  resource_group_name = var.resource_group_name
  ttl                 = var.ttl
  record              = var.edge_cname
  tags                = var.tags

  lifecycle {
    precondition {
      condition     = var.edge_cname != null
      error_message = "edge_record_type = CNAME needs edge_cname."
    }
  }
}
