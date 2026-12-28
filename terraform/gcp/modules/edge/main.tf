# Shared L7 edge for one Axle hub (plan 4.2, Phase 3 item 4): a global static
# IPv4 address, a Google-managed certificate for the delegated zone apex and
# its wildcard, and the Certificate Manager map the GKE Gateway references via
# the networking.gke.io/certmap annotation. DNS records for the certificate
# authorization and for the apex / wildcard A records land in the Cloud DNS
# zone created by modules/dns. Contains no tenant or hostname literals; every
# name comes from variables.

locals {
  labels = merge(var.labels, {
    axle-component  = "edge"
    axle-managed-by = "terraform"
  })

  # Apex without trailing dot (Certificate Manager) and with it (Cloud DNS).
  apex     = trimsuffix(var.dns_zone_domain, ".")
  apex_dot = "${local.apex}."
  wildcard = "*.${local.apex}"

  domains = [local.apex, local.wildcard]
}

# ---------------------------------------------------------------------------
# Static address (the Gateway pins it with spec.addresses NamedAddress)
# ---------------------------------------------------------------------------

resource "google_compute_global_address" "edge" {
  project      = var.project_id
  name         = "${var.name_prefix}-ipv4"
  description  = "Axle shared edge (Gateway API, global external managed)"
  address_type = "EXTERNAL"
  ip_version   = "IPV4"
  labels       = local.labels
}

# ---------------------------------------------------------------------------
# Certificate Manager: DNS authorization, managed certificate, map + entries
# ---------------------------------------------------------------------------

# One DNS authorization on the apex covers both the apex and *.apex.
resource "google_certificate_manager_dns_authorization" "apex" {
  project     = var.project_id
  name        = "${var.name_prefix}-dns-auth"
  location    = "global"
  description = "DNS authorization for ${local.apex} and ${local.wildcard}"
  domain      = local.apex
  labels      = local.labels
}

resource "google_certificate_manager_certificate" "edge" {
  project     = var.project_id
  name        = "${var.name_prefix}-cert"
  location    = "global"
  description = "Google-managed certificate for the Axle shared edge"
  scope       = "DEFAULT"
  labels      = local.labels

  managed {
    domains            = local.domains
    dns_authorizations = [google_certificate_manager_dns_authorization.apex.id]
  }
}

resource "google_certificate_manager_certificate_map" "edge" {
  project     = var.project_id
  name        = "${var.name_prefix}-certmap"
  description = "Certificate map referenced by the Gateway (networking.gke.io/certmap)"
  labels      = local.labels
}

resource "google_certificate_manager_certificate_map_entry" "apex" {
  project      = var.project_id
  name         = "${var.name_prefix}-apex"
  map          = google_certificate_manager_certificate_map.edge.name
  certificates = [google_certificate_manager_certificate.edge.id]
  hostname     = local.apex
  labels       = local.labels
}

resource "google_certificate_manager_certificate_map_entry" "wildcard" {
  project      = var.project_id
  name         = "${var.name_prefix}-wildcard"
  map          = google_certificate_manager_certificate_map.edge.name
  certificates = [google_certificate_manager_certificate.edge.id]
  hostname     = local.wildcard
  labels       = local.labels
}

# ---------------------------------------------------------------------------
# Cloud DNS: authorization CNAME(s) and the apex / wildcard A records
# ---------------------------------------------------------------------------

resource "google_dns_record_set" "dns_authorization" {
  project      = var.project_id
  managed_zone = var.dns_zone_name
  name         = google_certificate_manager_dns_authorization.apex.dns_resource_record[0].name
  type         = google_certificate_manager_dns_authorization.apex.dns_resource_record[0].type
  ttl          = var.dns_ttl
  rrdatas      = [google_certificate_manager_dns_authorization.apex.dns_resource_record[0].data]
}

resource "google_dns_record_set" "apex_a" {
  project      = var.project_id
  managed_zone = var.dns_zone_name
  name         = local.apex_dot
  type         = "A"
  ttl          = var.dns_ttl
  rrdatas      = [google_compute_global_address.edge.address]
}

resource "google_dns_record_set" "wildcard_a" {
  project      = var.project_id
  managed_zone = var.dns_zone_name
  name         = "*.${local.apex_dot}"
  type         = "A"
  ttl          = var.dns_ttl
  rrdatas      = [google_compute_global_address.edge.address]
}
