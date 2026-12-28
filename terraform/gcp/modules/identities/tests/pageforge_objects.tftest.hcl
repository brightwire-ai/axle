# Least-privilege PageForge 2.0 IAM via GCS managed folders on tenant /docs buckets (issue #2632):
# - Managed folder "pageforge/" scopes both object CRUD/CAS and storage.objects.list
#   (prefix=pageforge/...) strictly to pageforge/, leaving documents/, site/, inbound-mail/,
#   and bucket-root listing unreachable.
# - terraform_plan_managed_folders custom role stays off unless Terraform CI is enabled.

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

run "no_docs_buckets" {
  command = plan

  assert {
    condition     = length(google_storage_managed_folder.control_api_tenant_pageforge) == 0
    error_message = "control_api_tenant_pageforge managed folder must not be created when no docs buckets exist."
  }

  assert {
    condition     = length(google_storage_managed_folder_iam_member.control_api_tenant_pageforge_objects) == 0
    error_message = "control_api_tenant_pageforge_objects must not be created when no docs buckets exist."
  }

  assert {
    condition     = length(google_project_iam_custom_role.terraform_plan_managed_folders) == 0
    error_message = "terraform_plan_managed_folders custom role must not be created when Terraform CI is off."
  }

  assert {
    condition     = length(google_project_iam_member.terraform_plan_managed_folders) == 0
    error_message = "terraform_plan_managed_folders binding must not be created when Terraform CI is off."
  }
}

run "docs_bucket_scoped_pageforge_grants" {
  command = plan

  variables {
    tenant_slugs = ["acme"]
    tenant_bucket_names = {
      acme = {
        docs   = "example-project-acme-docs"
        backup = "example-project-acme-backup"
      }
    }
  }

  assert {
    condition     = keys(google_storage_managed_folder.control_api_tenant_pageforge) == ["acme/docs"]
    error_message = "pageforge managed folder must be created only on /docs buckets."
  }

  assert {
    condition     = google_storage_managed_folder.control_api_tenant_pageforge["acme/docs"].bucket == "example-project-acme-docs"
    error_message = "pageforge managed folder must target the tenant docs bucket."
  }

  assert {
    condition     = google_storage_managed_folder.control_api_tenant_pageforge["acme/docs"].name == "pageforge/"
    error_message = "pageforge managed folder name must be pageforge/."
  }

  assert {
    condition     = keys(google_storage_managed_folder_iam_member.control_api_tenant_pageforge_objects) == ["acme/docs"]
    error_message = "pageforge objectUser grant must apply only to /docs buckets."
  }

  assert {
    condition     = google_storage_managed_folder_iam_member.control_api_tenant_pageforge_objects["acme/docs"].managed_folder == "pageforge/"
    error_message = "pageforge objectUser grant must be bound to the pageforge/ managed folder."
  }

  assert {
    condition     = google_storage_managed_folder_iam_member.control_api_tenant_pageforge_objects["acme/docs"].role == "roles/storage.objectUser"
    error_message = "control_api_tenant_pageforge_objects must grant roles/storage.objectUser."
  }

  assert {
    condition     = keys(google_storage_bucket_iam_member.control_api_tenant_website_objects) == ["acme/docs"]
    error_message = "existing bucket-level control_api grant must remain limited to website/ only."
  }
}
