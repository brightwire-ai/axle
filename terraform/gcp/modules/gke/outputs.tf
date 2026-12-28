output "cluster_name" {
  description = "Cluster name."
  value       = google_container_cluster.this.name
}

output "cluster_id" {
  description = "Cluster resource ID."
  value       = google_container_cluster.this.id
}

output "location" {
  description = "Cluster region."
  value       = google_container_cluster.this.location
}

output "endpoint" {
  description = "Control plane endpoint IP."
  value       = google_container_cluster.this.endpoint
}

output "master_version" {
  description = "Current control plane version."
  value       = google_container_cluster.this.master_version
}

output "workload_identity_pool" {
  description = "Workload Identity pool (<project>.svc.id.goog)."
  value       = local.workload_pool
}

output "node_service_account_email" {
  description = "Node service account email."
  value       = google_service_account.nodes.email
}

output "attestor_name" {
  description = "Binary Authorization attestor name (null when not managed)."
  value       = local.manage_attestor ? google_binary_authorization_attestor.release[0].name : null
}

output "attestation_note_name" {
  description = "Container Analysis note used by the attestor (null when not managed). Cloud Build needs notes.attacher on it."
  value       = local.manage_attestor ? google_container_analysis_note.attestor[0].name : null
}
