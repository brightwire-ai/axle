# Hostnames outside the delegated zone, served by the shared edge (a tenant's
# pre-Axle hostnames during and after its cutover). The zone that answers for
# them is NOT this project's Cloud DNS zone, so this file creates no DNS
# records: the operator copies the `_acme-challenge` CNAME of every entry
# (output `external_dns_authorization_records`) into the zone that serves the
# hostname, and the certificate turns ACTIVE once Certificate Manager sees it.
# Until the hostname's A record points at the edge address, the entry is inert.
#
# For every hostname in `external_hostnames`, WITHOUT touching the shared or the
# tenant certificates:
#
#   - a DNS authorization for exactly that hostname (FIXED_RECORD type: the
#     CNAME is published by hand in a foreign zone);
#   - one managed certificate per hostname, so a hostname whose CNAME is late
#     never blocks the others (a multi-domain certificate provisions all or
#     nothing);
#   - one entry in the SAME certificate map (the Gateway annotation does not
#     change).
#
# No hostname literals here: the list arrives through `external_hostnames`
# (tfvars). The Gateway listener admits any hostname, so the matching
# HTTPRoute lives in the tenant's fleet values, not here.

locals {
  external_hostnames = {
    for h in var.external_hostnames : h => {
      # DNS-style resource name: dots become hyphens (axle-edge-ext-pulse-example-com).
      key    = replace(trimsuffix(h, "."), ".", "-")
      host   = trimsuffix(h, ".")
      labels = merge(local.labels, { axle-external-host = replace(trimsuffix(h, "."), ".", "-") })
    }
  }
}

resource "google_certificate_manager_dns_authorization" "external" {
  for_each = local.external_hostnames

  project     = var.project_id
  name        = "${var.name_prefix}-ext-${each.value.key}-dns-auth"
  location    = "global"
  description = "DNS authorization for ${each.value.host} (CNAME published in the zone that serves it)"
  domain      = each.value.host
  type        = "FIXED_RECORD"
  labels      = each.value.labels
}

resource "google_certificate_manager_certificate" "external" {
  for_each = local.external_hostnames

  project     = var.project_id
  name        = "${var.name_prefix}-ext-${each.value.key}"
  location    = "global"
  description = "Google-managed certificate for the external hostname ${each.value.host}"
  scope       = "DEFAULT"
  labels      = each.value.labels

  managed {
    domains            = [each.value.host]
    dns_authorizations = [google_certificate_manager_dns_authorization.external[each.key].id]
  }
}

resource "google_certificate_manager_certificate_map_entry" "external" {
  for_each = local.external_hostnames

  project      = var.project_id
  name         = "${var.name_prefix}-ext-${each.value.key}"
  map          = google_certificate_manager_certificate_map.edge.name
  certificates = [google_certificate_manager_certificate.external[each.key].id]
  hostname     = each.value.host
  labels       = each.value.labels

  lifecycle {
    # custom_domains.tf creates exact-host entries in the same map for site_custom_domains; one hostname
    # cannot be both (Certificate Manager refuses two entries for one hostname).
    precondition {
      condition     = !contains([for k, h in local.site_hosts : h.host], each.value.host)
      error_message = "${each.value.host} is also declared in site_custom_domains; a hostname can have one certificate map entry."
    }
  }
}
