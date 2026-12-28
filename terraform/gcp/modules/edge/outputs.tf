output "address" {
  description = "Static external IPv4 address of the shared edge."
  value       = google_compute_global_address.edge.address
}

output "address_name" {
  description = "Name of the global address (Gateway spec.addresses NamedAddress)."
  value       = google_compute_global_address.edge.name
}

output "certificate_map_name" {
  description = "Certificate map name for the networking.gke.io/certmap Gateway annotation."
  value       = google_certificate_manager_certificate_map.edge.name
}

output "certificate_map_id" {
  description = "Full resource id of the certificate map."
  value       = google_certificate_manager_certificate_map.edge.id
}

output "certificate_id" {
  description = "Full resource id of the managed certificate."
  value       = google_certificate_manager_certificate.edge.id
}

output "certificate_name" {
  description = "Managed certificate name (poll with gcloud certificate-manager certificates describe)."
  value       = google_certificate_manager_certificate.edge.name
}

output "dns_authorization_record" {
  description = "CNAME published for the DNS authorization."
  value = {
    name = google_certificate_manager_dns_authorization.apex.dns_resource_record[0].name
    data = google_certificate_manager_dns_authorization.apex.dns_resource_record[0].data
  }
}

output "domains" {
  description = "Domains covered by the certificate."
  value       = local.domains
}

output "tenant_certificates" {
  description = "Per-tenant certificate: name, id, domains and Certificate Manager state (PROVISIONING until the DNS authorization is validated, then ACTIVE)."
  value = {
    for slug, cert in google_certificate_manager_certificate.tenant : slug => {
      name    = cert.name
      id      = cert.id
      domains = cert.managed[0].domains
      state   = cert.managed[0].state
    }
  }
}

output "tenant_dns_authorization_records" {
  description = "Per-tenant CNAME published for the DNS authorization."
  value = {
    for slug, auth in google_certificate_manager_dns_authorization.tenant : slug => {
      name = auth.dns_resource_record[0].name
      data = auth.dns_resource_record[0].data
    }
  }
}

output "site_certificates" {
  description = "Per-tenant website custom-domain certificate (custom_domains.tf): name, id, domains on the certificate (dns: apex + wildcard; lb: the declared hosts), authorization and Certificate Manager state (PROVISIONING until authorized: DNS CNAME visible for dns, hostname resolving to the edge for lb; then ACTIVE)."
  value = {
    for slug, cert in google_certificate_manager_certificate.site : slug => {
      name          = cert.name
      id            = cert.id
      domains       = cert.managed[0].domains
      state         = cert.managed[0].state
      authorization = local.site_domains[slug].authorization
    }
  }
}

output "site_dns_authorization_records" {
  description = "Per-tenant CNAME the customer publishes in their zone for a dns-authorized website certificate: one record, _acme-challenge.<apex>, covers the apex and the wildcard (keep permanently: renewals)."
  value = {
    for slug, auth in google_certificate_manager_dns_authorization.site : slug => {
      name = auth.dns_resource_record[0].name
      type = auth.dns_resource_record[0].type
      data = auth.dns_resource_record[0].data
    }
  }
}

output "site_certificate_map_entries" {
  description = "Hostname -> map entry name for the website custom domains."
  value       = { for k, e in google_certificate_manager_certificate_map_entry.site_host : e.hostname => e.name }
}
output "external_certificates" {
  description = "Per external hostname: certificate name, id and Certificate Manager state (PROVISIONING until the _acme-challenge CNAME is visible in the foreign zone, then ACTIVE)."
  value = {
    for host, cert in google_certificate_manager_certificate.external : host => {
      name  = cert.name
      id    = cert.id
      state = cert.managed[0].state
    }
  }
}

output "external_dns_authorization_records" {
  description = "Per external hostname: the CNAME (name, type, data) the operator must create in the zone that serves the hostname."
  value = {
    for host, auth in google_certificate_manager_dns_authorization.external : host => {
      name = auth.dns_resource_record[0].name
      type = auth.dns_resource_record[0].type
      data = auth.dns_resource_record[0].data
    }
  }
}
