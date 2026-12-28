# A retired tenant (retained_tenant_slugs) keeps its backups and audit buckets under the same keys it had when live,
# so moving a slug from tenant_slugs to retained_tenant_slugs plans no destroy for them (fleet roster.yaml retired).
mock_provider "google" {
  mock_data "google_storage_project_service_account" {
    defaults = {
      email_address = "service-1@gs-project-accounts.iam.gserviceaccount.com"
      member        = "serviceAccount:service-1@gs-project-accounts.iam.gserviceaccount.com"
    }
  }
}

variables {
  project_id    = "example-project"
  location      = "us-central1"
  bucket_prefix = "example"
  tenant_slugs  = ["live"]
  tenant_kms_key_ids = {
    live    = "projects/p/locations/l/keyRings/r/cryptoKeys/tenant-live"
    retired = "projects/p/locations/l/keyRings/r/cryptoKeys/tenant-retired"
  }
  hub_bucket_names = []
  hub_kms_key_ids  = {}
}

run "retained_keeps_backups_and_audit_only" {
  command = plan

  variables {
    retained_tenant_slugs = ["retired"]
  }

  assert {
    condition     = contains(keys(google_storage_bucket.tenant), "retired/backups") && contains(keys(google_storage_bucket.tenant), "retired/audit")
    error_message = "A retained tenant keeps its backups and audit buckets."
  }
  assert {
    condition     = length([for k in keys(google_storage_bucket.tenant) : k if startswith(k, "retired/")]) == 2
    error_message = "A retained tenant keeps no other bucket."
  }
  assert {
    condition     = google_storage_bucket.tenant["retired/backups"].name == "example-retired-backups"
    error_message = "The retained backups bucket keeps its name."
  }
  assert {
    condition     = length([for r in google_storage_bucket.tenant["retired/backups"].lifecycle_rule : r if try(length(tolist(r.condition)[0].matches_prefix), 0) > 0]) == 0
    error_message = "A retained tenant's last backups do not age out (no backup_retention_days rule)."
  }
  assert {
    condition     = length([for r in google_storage_bucket.tenant["live/backups"].lifecycle_rule : r if try(length(tolist(r.condition)[0].matches_prefix), 0) > 0]) == 1
    error_message = "A live tenant's backups keep the backup_retention_days rule."
  }
  assert {
    condition     = contains(keys(google_kms_crypto_key_iam_member.gcs), "tenant/retired")
    error_message = "The GCS agent keeps its grant on the retained tenant's CMEK, or the backups become unreadable."
  }
  assert {
    condition     = !contains(keys(output.tenant_bucket_names), "retired")
    error_message = "tenant_bucket_names (tenant GSA roles) lists live tenants only."
  }
}

run "live_and_retained_overlap_is_refused" {
  command = plan

  variables {
    retained_tenant_slugs = ["live"]
  }

  expect_failures = [google_storage_bucket.tenant]
}
