# Per-tenant content publisher identities (docs/runbooks/content-publisher-identities.md):
# shared (default) is unchanged; dual adds cp-<slug>@ and docs-publisher@ beside the shared account;
# per_tenant removes the shared account's bindings. Each per-tenant identity is federated only to its own
# <slug>-content repository and writes only that tenant's dashboards and docs buckets.

mock_provider "google" {
  mock_resource "google_service_account" {
    defaults = {
      name   = "projects/example-project/serviceAccounts/example@example-project.iam.gserviceaccount.com"
      member = "serviceAccount:example@example-project.iam.gserviceaccount.com"
    }
  }
}

variables {
  project_id              = "example-project"
  project_number          = "123456789012"
  bucket_prefix           = "example-project"
  enable_signing_grants   = false
  github_repository_owner = "example-org"
  tenant_slugs            = ["alpha", "beta"]
  tenant_bucket_names = {
    alpha = { dashboards = "example-project-alpha-dashboards", docs = "example-project-alpha-docs", backups = "example-project-alpha-backups" }
    beta  = { dashboards = "example-project-beta-dashboards", docs = "example-project-beta-docs" }
  }
  content_publisher_extra_repositories = ["hub-content", "docs-repo"]
  content_publisher_extra_buckets      = ["example-project-hub-docs", "example-project-hub-dashboards"]
}

run "shared_default_unchanged" {
  command = apply

  assert {
    condition     = length(google_service_account.content_publisher) == 1 && length(google_service_account.content_publisher_tenant) == 0 && length(google_service_account.content_docs_publisher) == 0
    error_message = "shared (default): only the shared content-publisher@ account exists."
  }

  assert {
    condition     = length(google_service_account_iam_member.github_content_publisher) == 2 && length(google_storage_bucket_iam_member.content_publisher_buckets) == 4 && length(google_service_account_iam_member.github_content_publisher_extra) == 2 && length(google_storage_bucket_iam_member.content_publisher_extra_buckets) == 2
    error_message = "shared (default): the shared account keeps its repository bindings and bucket grants."
  }
}

run "dual_adds_per_tenant_identities" {
  command = apply

  override_resource {
    target          = google_service_account.content_publisher_tenant["alpha"]
    override_during = apply
    values          = { name = "projects/example-project/serviceAccounts/cp-alpha@example-project.iam.gserviceaccount.com", member = "serviceAccount:cp-alpha@mock.iam.gserviceaccount.com" }
  }
  override_resource {
    target          = google_service_account.content_publisher_tenant["beta"]
    override_during = apply
    values          = { name = "projects/example-project/serviceAccounts/cp-beta@example-project.iam.gserviceaccount.com", member = "serviceAccount:cp-beta@mock.iam.gserviceaccount.com" }
  }
  override_resource {
    target          = google_service_account.content_docs_publisher[0]
    override_during = apply
    values          = { name = "projects/example-project/serviceAccounts/docs-publisher@example-project.iam.gserviceaccount.com", member = "serviceAccount:docs-publisher@mock.iam.gserviceaccount.com" }
  }
  override_resource {
    target          = google_service_account.content_publisher[0]
    override_during = apply
    values          = { name = "projects/example-project/serviceAccounts/content-publisher@example-project.iam.gserviceaccount.com", member = "serviceAccount:content-publisher@mock.iam.gserviceaccount.com" }
  }

  variables {
    content_publisher_isolation = "dual"
  }

  assert {
    condition     = toset(keys(google_service_account.content_publisher_tenant)) == toset(["alpha", "beta"]) && google_service_account.content_publisher_tenant["alpha"].account_id == "cp-alpha"
    error_message = "dual: one cp-<slug>@ account per tenant slug."
  }

  assert {
    condition     = length(google_service_account_iam_member.github_content_publisher) == 2 && length(google_storage_bucket_iam_member.content_publisher_buckets) == 4 && length(google_storage_bucket_iam_member.content_publisher_extra_buckets) == 2
    error_message = "dual: the shared account keeps its bindings while repositories move over."
  }

  assert {
    condition = alltrue([
      for slug, b in google_service_account_iam_member.github_content_publisher_tenant :
      endswith(b.member, "/attribute.repository/example-org/${slug}-content")
    ]) && length(google_service_account_iam_member.github_content_publisher_tenant) == 2
    error_message = "dual: cp-<slug>@ is federated only to <owner>/<slug>-content."
  }

  assert {
    condition = toset(keys(google_storage_bucket_iam_member.content_publisher_tenant_buckets)) == toset(["alpha/dashboards", "alpha/docs", "beta/dashboards", "beta/docs"]) && alltrue([
      for key, g in google_storage_bucket_iam_member.content_publisher_tenant_buckets :
      local.content_publisher_tenant_bucket_grants[key].slug == split("/", key)[0] && startswith(g.bucket, "example-project-${split("/", key)[0]}-")
    ])
    error_message = "dual: each tenant bucket grant belongs to that tenant's cp-<slug>@ and bucket."
  }

  assert {
    condition = alltrue([
      for key, g in google_storage_bucket_iam_member.content_publisher_tenant_buckets :
      g.member == "serviceAccount:cp-${split("/", key)[0]}@mock.iam.gserviceaccount.com"
    ]) && alltrue([for g in google_storage_bucket_iam_member.content_docs_publisher_buckets : g.member == "serviceAccount:docs-publisher@mock.iam.gserviceaccount.com"])
    error_message = "dual: each tenant bucket is granted to that tenant's own cp-<slug>@, and the extra buckets to docs-publisher@."
  }

  assert {
    condition     = length(google_service_account.content_docs_publisher) == 1 && toset(keys(google_service_account_iam_member.github_content_docs_publisher)) == toset(["hub-content", "docs-repo"]) && toset([for g in google_storage_bucket_iam_member.content_docs_publisher_buckets : g.bucket]) == toset(["example-project-hub-docs", "example-project-hub-dashboards"])
    error_message = "dual: docs-publisher@ serves the extra repositories and only the extra buckets."
  }
}

run "per_tenant_unbinds_shared" {
  command = apply

  override_resource {
    target          = google_service_account.content_publisher_tenant["alpha"]
    override_during = apply
    values          = { name = "projects/example-project/serviceAccounts/cp-alpha@example-project.iam.gserviceaccount.com", member = "serviceAccount:cp-alpha@mock.iam.gserviceaccount.com" }
  }
  override_resource {
    target          = google_service_account.content_publisher_tenant["beta"]
    override_during = apply
    values          = { name = "projects/example-project/serviceAccounts/cp-beta@example-project.iam.gserviceaccount.com", member = "serviceAccount:cp-beta@mock.iam.gserviceaccount.com" }
  }
  override_resource {
    target          = google_service_account.content_docs_publisher[0]
    override_during = apply
    values          = { name = "projects/example-project/serviceAccounts/docs-publisher@example-project.iam.gserviceaccount.com", member = "serviceAccount:docs-publisher@mock.iam.gserviceaccount.com" }
  }
  override_resource {
    target          = google_service_account.content_publisher[0]
    override_during = apply
    values          = { name = "projects/example-project/serviceAccounts/content-publisher@example-project.iam.gserviceaccount.com", member = "serviceAccount:content-publisher@mock.iam.gserviceaccount.com" }
  }

  variables {
    content_publisher_isolation = "per_tenant"
  }

  assert {
    condition     = length(google_service_account.content_publisher) == 1 && length(google_service_account_iam_member.github_content_publisher) == 0 && length(google_storage_bucket_iam_member.content_publisher_buckets) == 0 && length(google_service_account_iam_member.github_content_publisher_extra) == 0 && length(google_storage_bucket_iam_member.content_publisher_extra_buckets) == 0
    error_message = "per_tenant: the shared account stays but holds no repository binding or bucket grant."
  }

  assert {
    condition     = length(google_service_account.content_publisher_tenant) == 2 && length(google_storage_bucket_iam_member.content_publisher_tenant_buckets) == 4 && length(google_service_account.content_docs_publisher) == 1
    error_message = "per_tenant: the per-tenant identities and docs-publisher@ remain."
  }

  assert {
    condition     = toset(keys(output.content_publisher_tenant_emails)) == toset(["alpha", "beta"])
    error_message = "per_tenant: output maps every tenant slug to its publisher."
  }

  assert {
    condition = alltrue([
      for key, g in google_storage_bucket_iam_member.content_publisher_tenant_buckets :
      g.member == "serviceAccount:cp-${split("/", key)[0]}@mock.iam.gserviceaccount.com"
    ])
    error_message = "per_tenant: each tenant bucket is granted to that tenant's own cp-<slug>@."
  }
}

run "invalid_mode_rejected" {
  command = plan

  variables {
    content_publisher_isolation = "split"
  }

  expect_failures = [var.content_publisher_isolation]
}
