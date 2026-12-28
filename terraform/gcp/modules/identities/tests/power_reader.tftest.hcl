# Opt-in read-only cloud power reader IAM role (issue #2240):
# defaults off, and when enabled grants only get/list permissions on Cloud SQL instances,
# Compute Engine instances, and GKE clusters — zero update, stop, start, patch, restart, or delete.

mock_provider "google" {
  mock_resource "google_service_account" {
    defaults = {
      name   = "projects/example-project/serviceAccounts/example@example-project.iam.gserviceaccount.com"
      member = "serviceAccount:example@example-project.iam.gserviceaccount.com"
    }
  }
}

variables {
  project_id            = "example-project"
  project_number        = "123456789012"
  bucket_prefix         = "example-project"
  enable_signing_grants = false
}

run "default_off" {
  command = plan

  assert {
    condition     = length(google_project_iam_custom_role.control_api_power_reader) == 0
    error_message = "control_api_power_reader custom role must not be created by default."
  }

  assert {
    condition     = length(google_project_iam_member.control_api_power_reader) == 0
    error_message = "control_api_power_reader IAM binding must not be created by default."
  }
}

run "enabled_read_only_permissions" {
  command = plan

  variables {
    control_api_power_reader_enabled = true
  }

  assert {
    condition     = length(google_project_iam_custom_role.control_api_power_reader) == 1
    error_message = "control_api_power_reader custom role must be created when enabled."
  }

  assert {
    condition     = length(google_project_iam_member.control_api_power_reader) == 1
    error_message = "control_api_power_reader IAM binding must be created when enabled."
  }

  assert {
    condition     = google_project_iam_custom_role.control_api_power_reader[0].role_id == "axleControlApiPowerReader"
    error_message = "control_api_power_reader must use role_id axleControlApiPowerReader."
  }

  assert {
    condition = toset(google_project_iam_custom_role.control_api_power_reader[0].permissions) == toset([
      "cloudsql.instances.get",
      "cloudsql.instances.list",
      "compute.instances.get",
      "compute.instances.list",
      "container.clusters.get",
      "container.clusters.list",
    ])
    error_message = "control_api_power_reader must contain only the six get/list permissions."
  }

  assert {
    condition     = google_project_iam_member.control_api_power_reader[0].project == "example-project"
    error_message = "control_api_power_reader must be scoped to var.project_id."
  }
}
