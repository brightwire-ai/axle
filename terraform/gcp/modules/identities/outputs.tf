output "service_account_emails" {
  description = "Map SA key => email for every service account managed here."
  value       = { for k, sa in local.service_accounts : k => sa.email }
}

output "control_api_email" {
  description = "Control API GSA email."
  value       = google_service_account.control_api.email
}

output "governed_gateway_email" {
  description = "Governed gateway GSA email."
  value       = google_service_account.governed_gateway.email
}

output "mcp_emails" {
  description = "Map MCP server name => GSA email."
  value       = { for k, sa in google_service_account.mcp : k => sa.email }
}

output "delegation_account_emails" {
  description = "Map \"<server>/<slug>\" => delegation account e-mail (the tenant's int--<server>--<slug>--DWD_GSA_EMAIL value)."
  value       = { for k, sa in google_service_account.delegation : k => sa.email }
}

output "llm_proxy_email" {
  description = "LLM proxy GSA email."
  value       = google_service_account.llm_proxy.email
}

output "external_secrets_email" {
  description = "Platform ESO GSA email."
  value       = google_service_account.external_secrets.email
}

output "tenant_emails" {
  description = "Map slug => tenant GSA email."
  value       = { for k, sa in google_service_account.tenant : k => sa.email }
}

output "runner_email" {
  description = "Runner GSA email."
  value       = google_service_account.runner.email
}

output "hub_gateway_email" {
  description = "Hub gateway GSA email."
  value       = google_service_account.hub_gateway.email
}

output "hub_chat_backup_email" {
  description = "Chat database backup GSA email (chat.backup.gsaEmail in charts/axle-hub; objectCreator on the hub chat-backups bucket only)."
  value       = google_service_account.hub_chat_backup.email
}

output "argocd_registry_refresher_email" {
  description = "Argo CD registry refresher GSA email."
  value       = google_service_account.argocd_registry_refresher.email
}

output "cloud_build_email" {
  description = "Cloud Build GSA email."
  value       = google_service_account.cloud_build.email
}

output "terraform_email" {
  description = "Terraform GSA email."
  value       = google_service_account.terraform.email
}

output "workload_identity_members" {
  description = "Map binding key => Workload Identity member string."
  value       = local.wi_member
}

output "custom_role_ids" {
  description = "Custom role IDs created."
  value = {
    control_api_secret_creator  = google_project_iam_custom_role.control_api_secret_creator.id
    control_api_sql_provisioner = google_project_iam_custom_role.control_api_sql_provisioner.id
    terraform_secret_containers = google_project_iam_custom_role.terraform_secret_containers.id
  }
}

output "github_workload_identity_provider" {
  description = "Full WIF provider name for GitHub Actions (null when disabled)."
  value       = var.github_repository_owner == null ? null : google_iam_workload_identity_pool_provider.github[0].name
}

output "content_publisher_email" {
  description = "Tenant content publisher GSA email (GitHub Actions of <owner>/<slug>-content via WIF); null when github_repository_owner is unset."
  value       = var.github_repository_owner == null ? null : google_service_account.content_publisher[0].email
}

output "content_publisher_tenant_emails" {
  description = "Tenant slug -> cp-<slug>@ email (the identity <owner>/<slug>-content publishes with once content_publisher_isolation is dual or per_tenant); empty in shared mode."
  value       = { for slug, sa in google_service_account.content_publisher_tenant : slug => sa.email }
}

output "content_docs_publisher_email" {
  description = "docs-publisher@ email (hub and docs repositories in content_publisher_extra_repositories); null unless content_publisher_isolation is dual or per_tenant and extra repositories or buckets are set."
  value       = length(google_service_account.content_docs_publisher) == 0 ? null : google_service_account.content_docs_publisher[0].email
}

output "image_publisher_email" {
  description = "image-publisher@ email (repository variable AXLE_PUBLISHER_SA), null while disabled."
  value       = length(google_service_account.image_publisher) == 0 ? null : google_service_account.image_publisher[0].email
}

output "terraform_plan_email" {
  description = "terraform-plan@ email (repository variable AXLE_TERRAFORM_PLAN_SA). Null while Terraform CI is off."
  value       = length(google_service_account.terraform_plan) == 0 ? null : google_service_account.terraform_plan[0].email
}

output "terraform_ci_secret_ids" {
  description = "Secret Manager containers the Terraform CI identities may read. No versions are stored here."
  value       = sort([for s in google_secret_manager_secret.terraform_ci : s.secret_id])
}
