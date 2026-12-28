# Customer domains for the site module (docs/plan/site-module-plan.md 3.8.1). For every slug in
# `site_custom_domains` this file adds, WITHOUT touching the shared or the tenant certificates:
#
#   - one managed certificate `<name_prefix>-site-<slug>-<hash>` for the declared domains, named by a
#     hash of the domain list so a change creates the new certificate before the old one goes
#     (create_before_destroy) and no hostname is left without a certificate;
#   - with `authorization = "dns"`: a DNS authorization for the apex and a certificate for
#     [<apex>, *.<apex>]. Certificate Manager matches a DNS authorization to the exact domain and to
#     its wildcard only: an explicitly listed `www.<apex>` would need a second authorization and a
#     second customer record (`Error 400: DNS authorization not provided for domain "www..."`,
#     tenant-a-energy 2026-09-22), whereas the wildcard is covered by the apex authorization, so the
#     customer publishes one `_acme-challenge.<apex>` CNAME (`site_dns_authorization_records`) and
#     every declared host (apex, www, one label deep) is served by the exact-hostname map entries
#     below. The certificate turns ACTIVE before any traffic moves (zero-downtime cutover). With
#     `lb` (default) the certificate lists the declared hostnames (no wildcards) and provisioning
#     starts once each resolves to the edge address and the map entry exists;
#   - one entry per hostname in the SAME certificate map (the Gateway annotation does not change).
#
# No DNS records: the zone is the customer's. The module's HTTPRoutes admit the hostnames
# (modules/site chart `site.prod.domains`); the fleet declares them per spoke. No tenant literals
# here: domains arrive through `site_custom_domains` (site-domains.auto.tfvars.json in the env).

locals {
  site_domains = {
    for slug, d in var.site_custom_domains : slug => {
      domains       = d.domains
      authorization = d.authorization
      # The apex is the domain every other declared domain ends with (the shortest common suffix).
      apex   = [for a in d.domains : a if alltrue([for b in d.domains : b == a || endswith(b, ".${a}")])][0]
      labels = merge(local.labels, { axle-tenant = slug, axle-module = "site" })
    }
  }

  # Domains on the certificate: dns -> apex + wildcard (one authorization); lb -> the declared hosts.
  site_certificate_domains = {
    for slug, d in local.site_domains : slug => (
      d.authorization == "dns" ? [d.apex, "*.${d.apex}"] : d.domains
    )
  }
  # The hash of the certificate's domain list is part of its name (create_before_destroy).
  site_certificate_hash = {
    for slug, domains in local.site_certificate_domains : slug => substr(md5(join(",", sort(domains))), 0, 6)
  }

  site_dns_authorized = { for slug, d in local.site_domains : slug => d if d.authorization == "dns" }

  site_hosts = merge([
    for slug, d in local.site_domains : {
      for host in d.domains : "${slug}/${host}" => {
        slug   = slug
        host   = host
        labels = d.labels
      }
    }
  ]...)
}

resource "google_certificate_manager_dns_authorization" "site" {
  for_each = local.site_dns_authorized

  project     = var.project_id
  name        = "${var.name_prefix}-site-${each.key}-dns-auth"
  location    = "global"
  description = "DNS authorization for the ${each.key} site domains (${each.value.apex} and *.${each.value.apex})"
  domain      = each.value.apex
  labels      = each.value.labels
}

resource "google_certificate_manager_certificate" "site" {
  for_each = local.site_domains

  project     = var.project_id
  name        = "${var.name_prefix}-site-${each.key}-${local.site_certificate_hash[each.key]}"
  location    = "global"
  description = "Google-managed certificate for the ${each.key} website custom domains (${join(", ", each.value.domains)})"
  scope       = "DEFAULT"
  labels      = each.value.labels

  managed {
    domains            = local.site_certificate_domains[each.key]
    dns_authorizations = each.value.authorization == "dns" ? [google_certificate_manager_dns_authorization.site[each.key].id] : null
  }

  lifecycle {
    create_before_destroy = true
  }
}

# Exact hostname -> customer certificate (the wildcard certificate covers www under dns
# authorization). Certificate Manager picks the exact entry over the wildcard ones, and the
# shared / tenant entries are untouched.
resource "google_certificate_manager_certificate_map_entry" "site_host" {
  for_each = local.site_hosts

  project      = var.project_id
  name         = "${var.name_prefix}-site-${each.value.slug}-${replace(each.value.host, ".", "-")}"
  map          = google_certificate_manager_certificate_map.edge.name
  certificates = [google_certificate_manager_certificate.site[each.value.slug].id]
  hostname     = each.value.host
  labels       = each.value.labels
}
