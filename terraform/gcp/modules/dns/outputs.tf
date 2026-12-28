output "zone_name" {
  description = "Managed zone name."
  value       = google_dns_managed_zone.this.name
}

output "dns_name" {
  description = "Zone DNS name (with trailing dot)."
  value       = google_dns_managed_zone.this.dns_name
}

output "name_servers" {
  description = "Name servers to publish as NS records in the parent zone."
  value       = google_dns_managed_zone.this.name_servers
}

output "record_names" {
  description = "FQDNs of records created."
  value       = [for r in google_dns_record_set.this : r.name]
}
