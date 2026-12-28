# ---------------------------------------------------------------------------
# Image publisher (ADR-008 (3) amendment 2026-09-25, EPIC "Agent-first build pipeline", card BP02)
#
# The only identity that pushes and signs service images, and that pushes OCI charts. It federates only
# from a job of a listed workflow file at refs/heads/main (provider attribute image_publisher == "allowed").
# The caller lists those files (example-cloud: build-images.yml and publish-charts.yml). Grants: writer
# on the repositories listed, signerVerifier + viewer on the cosign key. No project roles, no actAs on any
# other service account, no Terraform. The build job of a workflow runs without an OIDC token; only its
# publish job requests one.
# ---------------------------------------------------------------------------

locals {
  image_publisher_enabled = var.github_repository_owner != null && length(var.image_publisher_workflows) > 0
}

resource "google_service_account" "image_publisher" {
  count = local.image_publisher_enabled ? 1 : 0

  project      = var.project_id
  account_id   = "image-publisher"
  display_name = "Axle image publisher"
  description  = "Pushes and cosign-signs service images from the human-owned build workflow at main only (BP02)."
}

resource "google_service_account_iam_member" "github_image_publisher" {
  count = local.image_publisher_enabled ? 1 : 0

  service_account_id = google_service_account.image_publisher[0].name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.github[0].name}/attribute.image_publisher/allowed"
}

resource "google_artifact_registry_repository_iam_member" "image_publisher_writer" {
  for_each = local.image_publisher_enabled ? toset(var.image_publisher_repositories) : toset([])

  project    = var.project_id
  location   = split("/", each.value)[3]
  repository = split("/", each.value)[5]
  role       = "roles/artifactregistry.writer"
  member     = google_service_account.image_publisher[0].member
}

# cosign's KMS signer reads the key (cloudkms.cryptoKeys.get, in roles/cloudkms.viewer) before it signs; both
# roles are bound on the one cosign key only, as for cloud-build@.
resource "google_kms_crypto_key_iam_member" "image_publisher_signer" {
  count = local.image_publisher_enabled && var.signing_key_id != null ? 1 : 0

  crypto_key_id = var.signing_key_id
  role          = "roles/cloudkms.signerVerifier"
  member        = google_service_account.image_publisher[0].member
}

resource "google_kms_crypto_key_iam_member" "image_publisher_key_viewer" {
  count = local.image_publisher_enabled && var.signing_key_id != null ? 1 : 0

  crypto_key_id = var.signing_key_id
  role          = "roles/cloudkms.viewer"
  member        = google_service_account.image_publisher[0].member
}
