output "uri" {
  description = "Cloud Run service URL. This is the ID-token audience and the fleet render.cloudRun.url value."
  value       = google_cloud_run_v2_service.render.uri
}

output "name" {
  description = "Cloud Run service name."
  value       = google_cloud_run_v2_service.render.name
}

output "runtime_service_account" {
  description = "Runtime service account of the revision. It has no project roles; image pull and the public-key mount use the Cloud Run service agent."
  value       = google_service_account.runtime.email
}

output "subnet_cidr" {
  description = "CIDR of the render Direct VPC subnet."
  value       = google_compute_subnetwork.render.ip_cidr_range
}
