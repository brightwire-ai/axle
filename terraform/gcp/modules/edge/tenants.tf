# Per-tenant wildcard certificates (status 2026-09-21 "Open needs-apply").
#
# The shared certificate in main.tf covers <apex> and *.<apex> only: a
# single-level wildcard, so module hosts are `<slug>-boards.<apex>` today. For
# every slug in `tenant_slugs` this file adds, WITHOUT touching the live shared
# certificate (replacing it would drop TLS while a new one provisions):
#
#   - a DNS authorization for <slug>.<apex> (covers <slug>.<apex> and
#     *.<slug>.<apex>) and its _acme-challenge CNAME in the zone;
#   - a managed certificate `<name_prefix>-tenant-<slug>` for
#     [<slug>.<apex>, *.<slug>.<apex>];
#   - two entries in the SAME certificate map (the Gateway annotation does not
#     change): the exact host and the tenant wildcard;
#   - A records for <slug>.<apex> and *.<slug>.<apex> -> the static address.
#
# Why an explicit <slug>.<apex> A record even though *.<apex> exists: the
# authorization CNAME `_acme-challenge.<slug>.<apex>` makes <slug>.<apex> an
# empty non-terminal, and RFC 4592 wildcards do not match names that exist
# (NODATA instead of the wildcard A). Why a *.<slug>.<apex> record: DNS
# wildcards are single-label, so *.<apex> never answers for x.<slug>.<apex>.
#
# The exact-host map entry lists the shared certificate as a fallback so
# <slug>.<apex>, which the shared wildcard entry serves today, keeps a valid
# certificate while the tenant certificate is PROVISIONING; Certificate
# Manager serves the first ACTIVE certificate of an entry.
#
# No tenant literals here: slugs arrive through `tenant_slugs` (tfvars).

locals {
  tenants = {
    for slug in var.tenant_slugs : slug => {
      host     = "${slug}.${local.apex}"
      wildcard = "*.${slug}.${local.apex}"
      labels   = merge(local.labels, { axle-tenant = slug })
    }
  }
}

resource "google_certificate_manager_dns_authorization" "tenant" {
  for_each = local.tenants

  project     = var.project_id
  name        = "${var.name_prefix}-tenant-${each.key}-dns-auth"
  location    = "global"
  description = "DNS authorization for ${each.value.host} and ${each.value.wildcard}"
  domain      = each.value.host
  labels      = each.value.labels
}

resource "google_certificate_manager_certificate" "tenant" {
  for_each = local.tenants

  project     = var.project_id
  name        = "${var.name_prefix}-tenant-${each.key}"
  location    = "global"
  description = "Google-managed certificate for tenant ${each.key} (host and wildcard)"
  scope       = "DEFAULT"
  labels      = each.value.labels

  managed {
    domains            = [each.value.host, each.value.wildcard]
    dns_authorizations = [google_certificate_manager_dns_authorization.tenant[each.key].id]
  }
}

# Exact host: tenant certificate first, shared certificate as the fallback
# that already serves this host through the *.<apex> entry.
resource "google_certificate_manager_certificate_map_entry" "tenant_host" {
  for_each = local.tenants

  project = var.project_id
  name    = "${var.name_prefix}-tenant-${each.key}"
  map     = google_certificate_manager_certificate_map.edge.name
  certificates = [
    google_certificate_manager_certificate.tenant[each.key].id,
    google_certificate_manager_certificate.edge.id,
  ]
  hostname = each.value.host
  labels   = each.value.labels
}

resource "google_certificate_manager_certificate_map_entry" "tenant_wildcard" {
  for_each = local.tenants

  project      = var.project_id
  name         = "${var.name_prefix}-tenant-${each.key}-wildcard"
  map          = google_certificate_manager_certificate_map.edge.name
  certificates = [google_certificate_manager_certificate.tenant[each.key].id]
  hostname     = each.value.wildcard
  labels       = each.value.labels
}

resource "google_dns_record_set" "tenant_dns_authorization" {
  for_each = local.tenants

  project      = var.project_id
  managed_zone = var.dns_zone_name
  name         = google_certificate_manager_dns_authorization.tenant[each.key].dns_resource_record[0].name
  type         = google_certificate_manager_dns_authorization.tenant[each.key].dns_resource_record[0].type
  ttl          = var.dns_ttl
  rrdatas      = [google_certificate_manager_dns_authorization.tenant[each.key].dns_resource_record[0].data]
}

resource "google_dns_record_set" "tenant_a" {
  for_each = local.tenants

  project      = var.project_id
  managed_zone = var.dns_zone_name
  name         = "${each.value.host}."
  type         = "A"
  ttl          = var.dns_ttl
  rrdatas      = [google_compute_global_address.edge.address]
}

resource "google_dns_record_set" "tenant_wildcard_a" {
  for_each = local.tenants

  project      = var.project_id
  managed_zone = var.dns_zone_name
  name         = "${each.value.wildcard}."
  type         = "A"
  ttl          = var.dns_ttl
  rrdatas      = [google_compute_global_address.edge.address]
}
