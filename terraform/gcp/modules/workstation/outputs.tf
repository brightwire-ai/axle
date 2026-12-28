output "instance_name" {
  description = "Workstation instance name."
  value       = google_compute_instance.workstation.name
}

output "zone" {
  description = "Workstation zone."
  value       = google_compute_instance.workstation.zone
}

output "internal_ip" {
  description = "Internal IP (no external IP exists)."
  value       = google_compute_instance.workstation.network_interface[0].network_ip
}

output "service_account_email" {
  description = "Workstation service account email."
  value       = google_service_account.workstation.email
}

output "iap_ssh_command" {
  description = "Command to reach the workstation through IAP."
  value       = "gcloud compute ssh ${google_compute_instance.workstation.name} --project ${var.project_id} --zone ${var.zone} --tunnel-through-iap"
}
