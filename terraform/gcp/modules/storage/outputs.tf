output "tenant_bucket_names" {
  description = "Map slug => (purpose => bucket name)."
  value = {
    for slug in var.tenant_slugs :
    slug => {
      for purpose in var.tenant_purposes :
      purpose => google_storage_bucket.tenant["${slug}/${purpose}"].name
    }
  }
}

output "tenant_extra_bucket_names" {
  description = "Map <slug>/<purpose> => bucket name for tenant_extra_bucket_purposes."
  value       = { for pair in local.tenant_extra_pairs : "${pair[0]}/${pair[1]}" => google_storage_bucket.tenant["${pair[0]}/${pair[1]}"].name }
}

output "tenant_bucket_names_flat" {
  description = "Map <slug>/<purpose> => bucket name."
  value       = { for k, b in google_storage_bucket.tenant : k => b.name }
}

output "hub_bucket_names" {
  description = "Map hub purpose => bucket name."
  value       = { for k, b in google_storage_bucket.hub : k => b.name }
}

output "tfstate_bucket_name" {
  description = "Terraform state bucket name (null when not in hub_bucket_names)."
  value       = contains(var.hub_bucket_names, "tfstate") ? google_storage_bucket.hub["tfstate"].name : null
}

output "gcs_service_agent" {
  description = "GCS service agent email granted on the CMEKs."
  value       = data.google_storage_project_service_account.gcs.email_address
}
