# Cloud DNS public managed zone for the Axle delegated subdomain, plus an
# optional list of records. The parent zone (kept in the legacy project during
# the parallel run) must delegate with NS records pointing at name_servers.

locals {
  labels = merge(var.labels, {
    axle-component  = "dns"
    axle-managed-by = "terraform"
  })

  dns_name = endswith(var.dns_zone_domain, ".") ? var.dns_zone_domain : "${var.dns_zone_domain}."

  records = {
    for r in var.records :
    "${r.name}/${r.type}" => {
      # "" or "@" means the zone apex.
      fqdn    = (r.name == "" || r.name == "@") ? local.dns_name : "${r.name}.${local.dns_name}"
      type    = r.type
      ttl     = r.ttl
      rrdatas = r.rrdatas
    }
  }
}

resource "google_dns_managed_zone" "this" {
  project     = var.project_id
  name        = var.zone_name
  dns_name    = local.dns_name
  description = var.description
  visibility  = "public"
  labels      = local.labels

  dnssec_config {
    state = var.dnssec ? "on" : "off"
  }

  cloud_logging_config {
    enable_logging = var.enable_logging
  }
}

resource "google_dns_record_set" "this" {
  for_each = local.records

  project      = var.project_id
  managed_zone = google_dns_managed_zone.this.name
  name         = each.value.fqdn
  type         = each.value.type
  ttl          = each.value.ttl
  rrdatas      = each.value.rrdatas
}
