output "network_id" {
  description = "VPC resource ID."
  value       = google_compute_network.vpc.id
}

output "network_name" {
  description = "VPC name."
  value       = google_compute_network.vpc.name
}

output "network_self_link" {
  description = "VPC self link (for Cloud SQL private_network)."
  value       = google_compute_network.vpc.self_link
}

output "subnet_id" {
  description = "Primary subnet ID."
  value       = google_compute_subnetwork.gke.id
}

output "subnet_name" {
  description = "Primary subnet name."
  value       = google_compute_subnetwork.gke.name
}

output "subnet_self_link" {
  description = "Primary subnet self link."
  value       = google_compute_subnetwork.gke.self_link
}

output "subnet_cidr" {
  description = "Primary subnet CIDR."
  value       = google_compute_subnetwork.gke.ip_cidr_range
}

output "pods_range_name" {
  description = "Secondary range name for pods."
  value       = var.pods_range_name
}

output "services_range_name" {
  description = "Secondary range name for services."
  value       = var.services_range_name
}

output "psa_range_name" {
  description = "Name of the reserved Private Service Access range."
  value       = google_compute_global_address.psa.name
}

output "psa_connection_id" {
  description = "Service networking connection ID; depend on this before creating Cloud SQL instances."
  value       = google_service_networking_connection.psa.id
}

output "nat_name" {
  description = "Cloud NAT name (null when disabled)."
  value       = var.enable_nat ? google_compute_router_nat.nat[0].name : null
}

output "workstation_tag" {
  description = "Network tag the workstation must carry for IAP SSH."
  value       = var.workstation_tag
}
