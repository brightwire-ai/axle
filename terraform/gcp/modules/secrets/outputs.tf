output "secret_ids" {
  description = "Map secret name => full resource ID (projects/<project>/secrets/<name>)."
  value       = { for k, s in google_secret_manager_secret.this : k => s.id }
}

output "secret_names" {
  description = "Secret names created."
  value       = sort([for s in google_secret_manager_secret.this : s.secret_id])
}
