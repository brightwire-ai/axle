# ---------------------------------------------------------------------------
# Terraform CI (docs/runbooks/terraform-ci.md)
#
# Opt-in. With terraform_runner_workflows empty, this file creates nothing and adds no
# attribute to the GitHub Workload Identity provider, so an apply that does not set the
# variables does not change live resources.
#
# Two identities, both reached only from the listed workflow file:
#   terraform-plan@  attribute.terraform_plan   read-only plan (viewer, state read, lock object)
#   terraform@       attribute.terraform_runner apply, and only when all of these hold:
#                    ref refs/heads/main, event workflow_dispatch, environment terraform-apply,
#                    job_workflow_ref <file>@refs/heads/main
# A pull request token cannot satisfy the apply attribute. Fork pull requests do not receive
# an OIDC token from GitHub; the workflow also refuses to ask for one.
# ---------------------------------------------------------------------------

locals {
  terraform_ci_enabled = var.github_repository_owner != null && length(var.terraform_runner_workflows) > 0

  # join of the distinct owner/repo prefixes. Empty while CI is off. More than one repository fails the check below.
  terraform_runner_repository = join("", distinct([
    for w in var.terraform_runner_workflows : regex("^([^/]+/[^/]+)/", w)[0]
  ]))

  terraform_runner_main_refs = join(", ", [for w in var.terraform_runner_workflows : "'${w}@refs/heads/main'"])

  terraform_plan_pull_clauses = join(" || ", [
    for w in var.terraform_runner_workflows :
    "assertion.job_workflow_ref.startsWith('${w}@refs/pull/')"
  ])

  # Apply. has(assertion.environment) keeps tokens from jobs that do not select an environment
  # exchangeable for the other bindings of this pool (same shape as attribute.image_publisher).
  terraform_runner_attribute = join(" && ", [
    "has(assertion.job_workflow_ref)",
    "assertion.repository == '${local.terraform_runner_repository}'",
    "assertion.ref == 'refs/heads/main'",
    "assertion.event_name == 'workflow_dispatch'",
    "has(assertion.environment)",
    "assertion.environment == 'terraform-apply'",
    "assertion.job_workflow_ref in [${local.terraform_runner_main_refs}]",
  ])

  # Plan on main (workflow_dispatch) or on a pull_request whose workflow ref is refs/pull/*.
  # The pull_request clause is the plan identity only. It is not the apply attribute.
  terraform_plan_attribute = join("", [
    "has(assertion.job_workflow_ref) && assertion.repository == '${local.terraform_runner_repository}' && (",
    "(assertion.ref == 'refs/heads/main' && assertion.job_workflow_ref in [${local.terraform_runner_main_refs}])",
    " || (assertion.event_name == 'pull_request' && assertion.ref.startsWith('refs/pull/') && (${local.terraform_plan_pull_clauses}))",
    ") ? 'allowed' : 'denied'",
  ])

  terraform_ci_attribute_mapping = local.terraform_ci_enabled ? {
    "attribute.terraform_runner" = "${local.terraform_runner_attribute} ? 'allowed' : 'denied'"
    "attribute.terraform_plan"   = local.terraform_plan_attribute
  } : {}

  terraform_ci_secrets = local.terraform_ci_enabled ? toset(var.terraform_ci_secret_ids) : toset([])

  # Null stays out of the template: module validate runs with the defaults (bucket and prefix null).
  terraform_plan_lock_object = (
    var.terraform_state_bucket == null || var.terraform_state_prefix == null
    ? ""
    : "projects/_/buckets/${var.terraform_state_bucket}/objects/${var.terraform_state_prefix}/default.tflock"
  )

  terraform_runner_owner_prefix = var.github_repository_owner == null ? "" : "${var.github_repository_owner}/"
}

check "terraform_ci_needs_pool" {
  assert {
    condition     = length(var.terraform_runner_workflows) == 0 || var.github_repository_owner != null
    error_message = "terraform_runner_workflows requires github_repository_owner (the github-actions Workload Identity pool)."
  }
}

check "terraform_ci_one_repository" {
  assert {
    condition = length(distinct([
      for w in var.terraform_runner_workflows : regex("^([^/]+/[^/]+)/", w)[0]
    ])) <= 1
    error_message = "terraform_runner_workflows must all live in one GitHub repository."
  }
}

check "terraform_ci_owner_matches" {
  assert {
    condition     = !local.terraform_ci_enabled || startswith(local.terraform_runner_repository, local.terraform_runner_owner_prefix)
    error_message = "terraform_runner_workflows must belong to github_repository_owner."
  }
}

check "terraform_ci_state_and_secrets" {
  assert {
    condition = !local.terraform_ci_enabled || (
      var.terraform_state_bucket != null &&
      var.terraform_state_prefix != null &&
      length(var.terraform_ci_secret_ids) == 2
    )
    error_message = "Enabling terraform_runner_workflows requires terraform_state_bucket, terraform_state_prefix, and both CI secret ids."
  }
}

resource "google_service_account" "terraform_plan" {
  count = local.terraform_ci_enabled ? 1 : 0

  project      = var.project_id
  account_id   = "terraform-plan"
  display_name = "Axle Terraform plan"
  description  = "Plans this environment from the listed GitHub Actions workflow. Project viewer and state read; no apply roles and no actAs on terraform@."
}

# roles/viewer is not in the forbidden set (editor, owner, container.admin, secretmanager.admin).
# It does not include secret payloads or object reads. serviceusage.serviceUsageConsumer is
# required because the Google provider sets user_project_override (providers.tf).
resource "google_project_iam_member" "terraform_plan_viewer" {
  count = local.terraform_ci_enabled ? 1 : 0

  project = var.project_id
  role    = "roles/viewer"
  member  = google_service_account.terraform_plan[0].member
}

# Refresh reads every *_iam_member's policy (storage.buckets.getIamPolicy, pubsub *.getIamPolicy, ...),
# which roles/viewer does not grant: the first CI plan past the state lock failed with 403s on
# bucket and Pub/Sub IAM policies (2026-10-08). roles/iam.securityReviewer is read-only (get/list
# IAM policies on all resources); it reads no secret payloads and no objects.
resource "google_project_iam_member" "terraform_plan_security_reviewer" {
  count = local.terraform_ci_enabled ? 1 : 0

  project = var.project_id
  role    = "roles/iam.securityReviewer"
  member  = google_service_account.terraform_plan[0].member
}

# roles/viewer and roles/iam.securityReviewer grant storage.managedFolders.list and
# getIamPolicy, but omit storage.managedFolders.get; grant that single read-only
# metadata permission so terraform plan can refresh managed folders without object reads.
resource "google_project_iam_custom_role" "terraform_plan_managed_folders" {
  count = local.terraform_ci_enabled ? 1 : 0

  project     = var.project_id
  role_id     = "axleTerraformPlanManagedFolders"
  title       = "Axle Terraform plan managed folder reader"
  description = "Read-only storage.managedFolders.get for Terraform plan refreshes; no object reads."
  permissions = ["storage.managedFolders.get"]
}

resource "google_project_iam_member" "terraform_plan_managed_folders" {
  count = local.terraform_ci_enabled ? 1 : 0

  project = var.project_id
  role    = google_project_iam_custom_role.terraform_plan_managed_folders[0].name
  member  = google_service_account.terraform_plan[0].member
}

# The kms module reads the cosign signing key's public half (data google_kms_crypto_key_version.signing,
# feeding the GKE attestor), which needs cloudkms.cryptoKeyVersions.viewPublicKey. Scoped to that one key;
# publicKeyViewer cannot sign or decrypt, and the key is already published as agent-packs keys/cosign.pub.
resource "google_kms_crypto_key_iam_member" "terraform_plan_signing_public_key" {
  count = local.terraform_ci_enabled && var.signing_key_id != null ? 1 : 0

  crypto_key_id = var.signing_key_id
  role          = "roles/cloudkms.publicKeyViewer"
  member        = google_service_account.terraform_plan[0].member
}

resource "google_project_iam_member" "terraform_plan_service_usage" {
  count = local.terraform_ci_enabled ? 1 : 0

  project = var.project_id
  role    = "roles/serviceusage.serviceUsageConsumer"
  member  = google_service_account.terraform_plan[0].member
}

resource "google_storage_bucket_iam_member" "terraform_plan_state_reader" {
  count = local.terraform_ci_enabled ? 1 : 0

  bucket = coalesce(var.terraform_state_bucket, "axle-terraform-ci-unset")
  role   = "roles/storage.objectViewer"
  member = google_service_account.terraform_plan[0].member
}

# Plan takes the GCS lock (insert ifGenerationMatch=0, then delete). Create and delete are
# bound only to the default-workspace lock object, so this identity cannot write state.
resource "google_project_iam_custom_role" "terraform_plan_state_lock" {
  count = local.terraform_ci_enabled ? 1 : 0

  project     = var.project_id
  role_id     = "axleTerraformPlanStateLock"
  title       = "Axle Terraform plan state lock"
  description = "Create and delete the Terraform GCS lock object. No state write."
  permissions = [
    "storage.objects.create",
    "storage.objects.delete",
  ]
}

resource "google_storage_bucket_iam_member" "terraform_plan_state_lock" {
  count = local.terraform_ci_enabled ? 1 : 0

  bucket = coalesce(var.terraform_state_bucket, "axle-terraform-ci-unset")
  role   = google_project_iam_custom_role.terraform_plan_state_lock[0].id
  member = google_service_account.terraform_plan[0].member

  condition {
    title       = "axle-terraform-plan-tflock"
    description = "Only the default workspace lock object."
    expression  = "resource.name == \"${coalesce(local.terraform_plan_lock_object, "unset")}\""
  }
}

resource "google_service_account_iam_member" "github_terraform_plan" {
  count = local.terraform_ci_enabled ? 1 : 0

  service_account_id = google_service_account.terraform_plan[0].name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.github[0].name}/attribute.terraform_plan/allowed"
}

resource "google_service_account_iam_member" "github_terraform_runner" {
  count = local.terraform_ci_enabled ? 1 : 0

  service_account_id = google_service_account.terraform.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.github[0].name}/attribute.terraform_runner/allowed"
}

# Containers only. Versions are the gitignored tfvars and backend.hcl, added with
# gcloud secrets versions add after this apply. Not the secrets module: that module's
# names are tenant--, int--, platform--, and admin--.
resource "google_secret_manager_secret" "terraform_ci" {
  for_each = local.terraform_ci_secrets

  project   = var.project_id
  secret_id = each.value

  replication {
    auto {}
  }

  labels = {
    axle-managed-by = "terraform"
    axle-component  = "terraform-ci"
  }
}

resource "google_secret_manager_secret_iam_member" "terraform_plan_secrets" {
  for_each = local.terraform_ci_secrets

  project   = var.project_id
  secret_id = google_secret_manager_secret.terraform_ci[each.key].secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.terraform_plan[0].member
}

resource "google_secret_manager_secret_iam_member" "terraform_runner_secrets" {
  for_each = local.terraform_ci_secrets

  project   = var.project_id
  secret_id = google_secret_manager_secret.terraform_ci[each.key].secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.terraform.member
}
