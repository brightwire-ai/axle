output "repository_names" {
  description = "Fully qualified repository names, keyed by repository id."
  value       = { for k, r in google_artifact_registry_repository.repo : k => r.name }
}

output "registry_hosts" {
  description = "Docker/OCI host path per repository (<location>-docker.pkg.dev/<project>/<repo>)."
  value       = { for k, r in google_artifact_registry_repository.repo : k => "${var.location}-docker.pkg.dev/${var.project_id}/${k}" }
}
