# modules/identities

Creates Google service accounts, Workload Identity bindings, and scoped IAM grants for the Axle control plane, tenants, runners, and CI pipelines (enforcing ADR-001 least-privilege guardrails at plan time).

## Per-tenant content publishers (opt-in)

`content_publisher_isolation` (default `shared`) can split the shared `content-publisher@` account into one
`cp-<slug>@` per tenant, federated only to `<owner>/<slug>-content` and granted only on that tenant's dashboards
and docs buckets, plus `docs-publisher@` for `content_publisher_extra_repositories` and
`content_publisher_extra_buckets`. `dual` runs both layouts side by side while repositories move; `per_tenant`
removes the shared account's bindings and keeps the account itself. GCP installation roots live outside this
repository: declare the same variable on the root (default `shared`) and pass it to this module. Outputs
`content_publisher_tenant_emails` and `content_docs_publisher_email` list the new accounts. Migration, rollback
and repository settings:
[`docs/runbooks/content-publisher-identities.md`](../../../../docs/runbooks/content-publisher-identities.md).

<!-- BEGIN_TF_DOCS -->
## Requirements

| Name | Version |
| ---- | ------- |
| terraform | >= 1.6.0, < 2.0.0 |
| google | >= 8.0.0, < 9.0.0 |
| google-beta | >= 8.0.0, < 9.0.0 |

## Providers

| Name | Version |
| ---- | ------- |
| google | >= 8.0.0, < 9.0.0 |

## Resources

| Name | Type |
| ---- | ---- |
| [google_artifact_registry_repository_iam_member.image_publisher_writer](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/artifact_registry_repository_iam_member) | resource |
| [google_bigquery_dataset_iam_member.control_api_billing_export_viewer](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/bigquery_dataset_iam_member) | resource |
| [google_container_analysis_note_iam_member.cloud_build_attacher](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/container_analysis_note_iam_member) | resource |
| [google_iam_workload_identity_pool.github](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/iam_workload_identity_pool) | resource |
| [google_iam_workload_identity_pool_provider.github](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/iam_workload_identity_pool_provider) | resource |
| [google_kms_crypto_key_iam_member.cloud_build_signer](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/kms_crypto_key_iam_member) | resource |
| [google_kms_crypto_key_iam_member.image_publisher_key_viewer](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/kms_crypto_key_iam_member) | resource |
| [google_kms_crypto_key_iam_member.image_publisher_signer](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/kms_crypto_key_iam_member) | resource |
| [google_kms_crypto_key_iam_member.terraform_plan_signing_public_key](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/kms_crypto_key_iam_member) | resource |
| [google_project_iam_custom_role.control_api_power_reader](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_iam_custom_role) | resource |
| [google_project_iam_custom_role.control_api_secret_creator](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_iam_custom_role) | resource |
| [google_project_iam_custom_role.control_api_sql_provisioner](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_iam_custom_role) | resource |
| [google_project_iam_custom_role.terraform_plan_managed_folders](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_iam_custom_role) | resource |
| [google_project_iam_custom_role.terraform_plan_state_lock](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_iam_custom_role) | resource |
| [google_project_iam_custom_role.terraform_secret_containers](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_iam_custom_role) | resource |
| [google_project_iam_member.control_api_bigquery_job_user](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_iam_member) | resource |
| [google_project_iam_member.control_api_custom](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_iam_member) | resource |
| [google_project_iam_member.control_api_integration_secret_viewer](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_iam_member) | resource |
| [google_project_iam_member.control_api_integration_secret_writer](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_iam_member) | resource |
| [google_project_iam_member.control_api_power_reader](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_iam_member) | resource |
| [google_project_iam_member.control_api_secret_admin](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_iam_member) | resource |
| [google_project_iam_member.control_api_tenant_audit_objects](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_iam_member) | resource |
| [google_project_iam_member.control_api_tenant_buckets](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_iam_member) | resource |
| [google_project_iam_member.external_secrets_mail_inbound](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_iam_member) | resource |
| [google_project_iam_member.external_secrets_platform](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_iam_member) | resource |
| [google_project_iam_member.governed_gateway_secrets](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_iam_member) | resource |
| [google_project_iam_member.hub_gateway_secrets](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_iam_member) | resource |
| [google_project_iam_member.hub_planka_human_key_viewer](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_iam_member) | resource |
| [google_project_iam_member.hub_planka_human_key_writer](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_iam_member) | resource |
| [google_project_iam_member.hub_planka_key_viewer](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_iam_member) | resource |
| [google_project_iam_member.hub_planka_key_writer](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_iam_member) | resource |
| [google_project_iam_member.hub_planka_tenant_key_reader](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_iam_member) | resource |
| [google_project_iam_member.llm_proxy_secrets](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_iam_member) | resource |
| [google_project_iam_member.mcp_planka_human_keys](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_iam_member) | resource |
| [google_project_iam_member.mcp_secrets](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_iam_member) | resource |
| [google_project_iam_member.project](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_iam_member) | resource |
| [google_project_iam_member.tenant_planka_key_viewer](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_iam_member) | resource |
| [google_project_iam_member.tenant_planka_key_writer](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_iam_member) | resource |
| [google_project_iam_member.tenant_planka_private_owner_keys](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_iam_member) | resource |
| [google_project_iam_member.tenant_planka_tenant_key_reader](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_iam_member) | resource |
| [google_project_iam_member.tenant_secrets](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_iam_member) | resource |
| [google_project_iam_member.terraform_plan_managed_folders](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_iam_member) | resource |
| [google_project_iam_member.terraform_plan_security_reviewer](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_iam_member) | resource |
| [google_project_iam_member.terraform_plan_service_usage](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_iam_member) | resource |
| [google_project_iam_member.terraform_plan_viewer](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_iam_member) | resource |
| [google_project_iam_member.terraform_secret_containers](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_iam_member) | resource |
| [google_secret_manager_secret.terraform_ci](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/secret_manager_secret) | resource |
| [google_secret_manager_secret_iam_member.terraform_plan_secrets](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/secret_manager_secret_iam_member) | resource |
| [google_secret_manager_secret_iam_member.terraform_runner_secrets](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/secret_manager_secret_iam_member) | resource |
| [google_service_account.argocd_registry_refresher](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/service_account) | resource |
| [google_service_account.cloud_build](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/service_account) | resource |
| [google_service_account.content_docs_publisher](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/service_account) | resource |
| [google_service_account.content_publisher](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/service_account) | resource |
| [google_service_account.content_publisher_tenant](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/service_account) | resource |
| [google_service_account.control_api](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/service_account) | resource |
| [google_service_account.delegation](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/service_account) | resource |
| [google_service_account.external_secrets](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/service_account) | resource |
| [google_service_account.governed_gateway](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/service_account) | resource |
| [google_service_account.hub_chat_backup](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/service_account) | resource |
| [google_service_account.hub_gateway](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/service_account) | resource |
| [google_service_account.hub_pulse](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/service_account) | resource |
| [google_service_account.image_publisher](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/service_account) | resource |
| [google_service_account.llm_proxy](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/service_account) | resource |
| [google_service_account.mail_inbound](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/service_account) | resource |
| [google_service_account.mcp](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/service_account) | resource |
| [google_service_account.runner](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/service_account) | resource |
| [google_service_account.tenant](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/service_account) | resource |
| [google_service_account.terraform](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/service_account) | resource |
| [google_service_account.terraform_plan](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/service_account) | resource |
| [google_service_account_iam_member.cloud_build_uses_terraform](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/service_account_iam_member) | resource |
| [google_service_account_iam_member.delegation_token_creator](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/service_account_iam_member) | resource |
| [google_service_account_iam_member.github_content_docs_publisher](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/service_account_iam_member) | resource |
| [google_service_account_iam_member.github_content_publisher](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/service_account_iam_member) | resource |
| [google_service_account_iam_member.github_content_publisher_extra](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/service_account_iam_member) | resource |
| [google_service_account_iam_member.github_content_publisher_tenant](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/service_account_iam_member) | resource |
| [google_service_account_iam_member.github_image_publisher](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/service_account_iam_member) | resource |
| [google_service_account_iam_member.github_terraform_plan](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/service_account_iam_member) | resource |
| [google_service_account_iam_member.github_terraform_runner](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/service_account_iam_member) | resource |
| [google_service_account_iam_member.terraform_impersonators](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/service_account_iam_member) | resource |
| [google_service_account_iam_member.workload_identity](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/service_account_iam_member) | resource |
| [google_storage_bucket_iam_member.content_docs_publisher_buckets](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/storage_bucket_iam_member) | resource |
| [google_storage_bucket_iam_member.content_publisher_buckets](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/storage_bucket_iam_member) | resource |
| [google_storage_bucket_iam_member.content_publisher_extra_buckets](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/storage_bucket_iam_member) | resource |
| [google_storage_bucket_iam_member.content_publisher_tenant_buckets](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/storage_bucket_iam_member) | resource |
| [google_storage_bucket_iam_member.control_api_tenant_website_objects](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/storage_bucket_iam_member) | resource |
| [google_storage_bucket_iam_member.hub_chat_backup_buckets](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/storage_bucket_iam_member) | resource |
| [google_storage_bucket_iam_member.hub_gateway_buckets](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/storage_bucket_iam_member) | resource |
| [google_storage_bucket_iam_member.hub_pulse_buckets](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/storage_bucket_iam_member) | resource |
| [google_storage_bucket_iam_member.mail_inbound_docs_buckets](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/storage_bucket_iam_member) | resource |
| [google_storage_bucket_iam_member.tenant_buckets](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/storage_bucket_iam_member) | resource |
| [google_storage_bucket_iam_member.terraform_plan_state_lock](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/storage_bucket_iam_member) | resource |
| [google_storage_bucket_iam_member.terraform_plan_state_reader](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/storage_bucket_iam_member) | resource |
| [google_storage_managed_folder.control_api_tenant_pageforge](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/storage_managed_folder) | resource |
| [google_storage_managed_folder_iam_member.control_api_tenant_pageforge_objects](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/storage_managed_folder_iam_member) | resource |

## Inputs

| Name | Description | Type | Default | Required |
| ---- | ----------- | ---- | ------- | :------: |
| bucket\_prefix | Bucket name prefix used in the Control API's conditional storage grant. | `string` | n/a | yes |
| project\_id | Project that hosts the service accounts. | `string` | n/a | yes |
| project\_number | Numeric project number (Secret Manager resource names in IAM Conditions use the number). | `string` | n/a | yes |
| attestation\_note\_name | Container Analysis note name the attestor uses (gke module). Null skips the grant. | `string` | `null` | no |
| content\_publisher\_extra\_buckets | Buckets beyond the tenant dashboards/docs buckets that content-publisher@ may write (objectAdmin): the hub docs bucket for the product wiki. | `list(string)` | `[]` | no |
| content\_publisher\_extra\_repositories | Additional <owner>/<repo> repositories (beyond <slug>-content) whose GitHub Actions may federate into content-publisher@: the product-wiki repo (axle-docs) publishes wiki/** into documents/product-wiki/ of the listed buckets. Names without the owner prefix (the owner is github\_repository\_owner). | `list(string)` | `[]` | no |
| content\_publisher\_isolation | Content publisher identity layout (docs/runbooks/content-publisher-identities.md): shared (default) keeps the single content-publisher@ account; dual adds one cp-<slug>@ per tenant and docs-publisher@ for the extra repositories/buckets beside it; per\_tenant keeps those and removes every binding of the shared account. Changing it is an apply by the installation owner. | `string` | `"shared"` | no |
| control\_api\_billing\_export\_datasets | Opt-in BigQuery billing export datasets for read-only cloud cost reporting (GET /api/fleet/cloud-cost). Each entry grants control-api@ dataset-scoped roles/bigquery.dataViewer, and any non-empty list grants roles/bigquery.jobUser on var.project\_id. Empty list grants nothing. | ```list(object({ project_id = string dataset_id = string }))``` | `[]` | no |
| control\_api\_power\_reader\_enabled | Opt-in read-only grant for control-api (GET /api/fleet/cloud-power). When true, creates a custom role (axleControlApiPowerReader) granting only get/list on Cloud SQL instances, Compute Engine instances, and GKE clusters. Default false. No update, stop, start, patch, restart, or delete. | `bool` | `false` | no |
| delegation\_accounts | Per-tenant delegation service accounts, MCP server name => tenant slugs. Each pair creates <server>-<slug>@ (no key) and grants mcp-<server>@ roles/iam.serviceAccountTokenCreator on it; the e-mail is that tenant's int--<server>--<slug>--DWD\_GSA\_EMAIL. Every server must be in mcp\_servers and every slug in tenant\_slugs. | `map(list(string))` | `{}` | no |
| enable\_signing\_grants | Grant cloud-build@ signer/viewer on signing\_key\_id. Static toggle so for\_each is known at plan time. | `bool` | `true` | no |
| extra\_workload\_identity\_bindings | Additional Workload Identity bindings beyond the standard set: key => {gsa, namespace, ksa}. gsa is a key of the internal SA map (control-api, governed-gateway, llm-proxy, external-secrets, runner, hub-gateway, mcp-<name>, tenant-<slug>). | ```map(object({ gsa = string namespace = string ksa = string }))``` | `{}` | no |
| github\_repository\_owner | GitHub org/user whose Actions may federate through the github-actions pool (content-publisher@ per content repo; image publishing per workflow, BP02). Null disables the pool. | `string` | `null` | no |
| hub\_chat\_backup\_bucket\_names | Hub buckets the chat database backup CronJob may write into (the chat-backups bucket from module.storage). objectCreator only: the Job's GSA can upload a dump and its .sha256 sidecar and nothing else — no read, no delete, no project-level role. Empty creates the GSA and its Workload Identity binding (KSA hub/chat-backup) but no bucket grant. | `list(string)` | `[]` | no |
| hub\_gateway\_bucket\_names | Hub bucket names the hub gateway may write (audit, backups). | `list(string)` | `[]` | no |
| hub\_planka\_human\_keys | Hub admin emails for Planka human API keys (env hub\_planka\_human\_keys). Non-empty grants hub-gateway@ (KSA hub/gateway, the human-admins hook when apiKeys is on) secretVersionAdder and viewer on int--planka--hub--HUMAN\_*, and mcp-planka@ secretAccessor on that prefix. Also turns on the hub tenant-key read grant so the hook can skip the Planka user that owns int--planka--hub--API\_KEY. Containers come from the env's secrets module. Does not mint versions. | `list(string)` | `[]` | no |
| hub\_planka\_personas | Hub Planka persona identities (axle modules/planka identities in the hub): hub pack persona ids whose keys the identities hook mints, running as KSA hub/gateway (hub-gateway@). Non-empty grants hub-gateway@ secretVersionAdder + viewer on int--planka--hub--* and payload access on exactly int--planka--hub--API\_KEY (the hook's tenant-key guard). Personas whose existing key is kept (module identities.keepKeys, e.g. main = hub-ops) need not be listed. Containers come from the env's secrets module. | `list(string)` | `[]` | no |
| hub\_pulse\_bucket\_names | Hub buckets the Pulse KSA identity may read and write (dashboards and datasets only). | `list(string)` | `[]` | no |
| image\_publisher\_repositories | Artifact Registry repositories image-publisher@ may write, as full names (projects/<p>/locations/<l>/repositories/<r>). | `list(string)` | `[]` | no |
| image\_publisher\_workflows | Workflow files allowed to federate into image-publisher@ at refs/heads/main, as <owner>/<repo>/<path> (e.g. brightwire-ai/axle/.github/workflows/build-images.yml). Empty disables the identity (BP02). | `list(string)` | `[]` | no |
| mail\_inbound\_tenants | Tenant slugs the hub mail-inbound receiver serves (fleet hub/values.yaml mail.inbound.tenants). Grants external-secrets@ secretAccessor on exactly tenant--<slug>--GATEWAY\_HOOKS\_TOKEN and tenant--<slug>--MAIL\_ALLOWED\_SENDERS for each. Every slug must be in tenant\_slugs. | `list(string)` | `[]` | no |
| mcp\_servers | MCP server names; one GSA mcp-<name>@ per entry with accessor on int--<name>--* secrets (server-first naming, PRD 15). | `list(string)` | `[]` | no |
| namespaces | Kubernetes namespaces for control plane components (PRD 8/9). | ```object({ platform = optional(string, "platform") hub = optional(string, "hub") runners = optional(string, "runners") external_secrets = optional(string, "external-secrets") argocd = optional(string, "argocd") })``` | `{}` | no |
| signing\_key\_id | KMS signing key resource ID for cosign (kms module signing\_key\_id). Null skips the grant. | `string` | `null` | no |
| spoke\_namespace\_prefix | Tenant namespace prefix (PRD T1: spoke-<slug>). | `string` | `"spoke-"` | no |
| tenant\_bucket\_names | Map slug => (purpose => bucket name) from the storage module; tenant SAs get objectAdmin on their own buckets. | `map(map(string))` | `{}` | no |
| tenant\_module\_names | Opted-in module names; each tenant gets a Workload Identity binding for KSA module-<name> in its namespace. | `list(string)` | `[]` | no |
| tenant\_planka\_personas | Planka module identities hook (axle card C15): persona ids per tenant slug. The module KSA (Workload Identity to the tenant GSA) mints one Planka API key per persona plus coding-agent and writes it as a version of int--planka--<slug>--<PERSONA>\_API\_KEY; this grants secretVersionAdder + viewer on that prefix to the tenant GSA, plus secretAccessor on exactly int--planka--<slug>--API\_KEY (the hook's tenant-key guard never mints for the Planka user that owns it). Containers come from the env's secrets module. Slugs not in tenant\_slugs are ignored. | `map(list(string))` | `{}` | no |
| tenant\_planka\_private\_owners | Planka module projects hook, private items (axle modules/planka projects.items private: true): owner persona ids per tenant slug. Grants the tenant GSA secretAccessor on exactly int--planka--<slug>--<PERSONA>\_API\_KEY for each, so the hook can act as that persona to create and keep its private project (Planka 2.1 lets only the owner manage a private project). Each persona must also be in tenant\_planka\_personas (the container). Slugs not in tenant\_slugs are ignored. | `map(list(string))` | `{}` | no |
| tenant\_slugs | Tenant slugs; one GSA tenant-<slug>@ per entry. | `list(string)` | `[]` | no |
| terraform\_ci\_secret\_ids | Secret Manager secret ids (containers only) the Terraform CI identities may read: one tf--<env>--tfvars and one tf--<env>--backend. Empty creates nothing. Versions are added out of band. | `list(string)` | `[]` | no |
| terraform\_impersonators | Human principals (user:, group:) allowed to impersonate terraform@. | `list(string)` | `[]` | no |
| terraform\_roles | Project-level roles for terraform@. Broad by necessity, but never editor/owner/container.admin/secretmanager.admin. Secret containers are covered by a custom role. | `list(string)` | ```[ "roles/artifactregistry.admin", "roles/binaryauthorization.policyAdmin", "roles/cloudkms.admin", "roles/cloudsql.admin", "roles/compute.instanceAdmin.v1", "roles/compute.networkAdmin", "roles/compute.securityAdmin", "roles/container.clusterAdmin", "roles/containeranalysis.notes.editor", "roles/dns.admin", "roles/iam.roleAdmin", "roles/iam.serviceAccountAdmin", "roles/iam.serviceAccountUser", "roles/iam.workloadIdentityPoolAdmin", "roles/iap.admin", "roles/monitoring.notificationChannelEditor", "roles/resourcemanager.projectIamAdmin", "roles/servicenetworking.networksAdmin", "roles/serviceusage.serviceUsageAdmin", "roles/storage.admin" ]``` | no |
| terraform\_runner\_workflows | Workflow files allowed to run Terraform CI, as <owner>/<repo>/.github/workflows/<file>.yml. Apply (attribute.terraform\_runner) matches only that file at refs/heads/main on workflow\_dispatch in the terraform-apply environment. Plan (attribute.terraform\_plan) matches that file at refs/heads/main, or the same file at refs/pull/* for a pull\_request. Empty disables terraform-plan@, the WIF attributes, and the CI secret bindings. | `list(string)` | `[]` | no |
| terraform\_state\_bucket | GCS bucket holding this environment's Terraform state. Used only when terraform\_runner\_workflows is non-empty, so terraform-plan@ can read state. | `string` | `null` | no |
| terraform\_state\_prefix | GCS object prefix of the Terraform state (backend.hcl prefix, no leading slash). The plan identity may create and delete only <prefix>/default.tflock. Null until Terraform CI is enabled. | `string` | `null` | no |

## Outputs

| Name | Description |
| ---- | ----------- |
| argocd\_registry\_refresher\_email | Argo CD registry refresher GSA email. |
| cloud\_build\_email | Cloud Build GSA email. |
| content\_docs\_publisher\_email | docs-publisher@ email (hub and docs repositories in content\_publisher\_extra\_repositories); null unless content\_publisher\_isolation is dual or per\_tenant and extra repositories or buckets are set. |
| content\_publisher\_email | Tenant content publisher GSA email (GitHub Actions of <owner>/<slug>-content via WIF); null when github\_repository\_owner is unset. |
| content\_publisher\_tenant\_emails | Tenant slug -> cp-<slug>@ email (the identity <owner>/<slug>-content publishes with once content\_publisher\_isolation is dual or per\_tenant); empty in shared mode. |
| control\_api\_email | Control API GSA email. |
| custom\_role\_ids | Custom role IDs created. |
| delegation\_account\_emails | Map "<server>/<slug>" => delegation account e-mail (the tenant's int--<server>--<slug>--DWD\_GSA\_EMAIL value). |
| external\_secrets\_email | Platform ESO GSA email. |
| github\_workload\_identity\_provider | Full WIF provider name for GitHub Actions (null when disabled). |
| governed\_gateway\_email | Governed gateway GSA email. |
| hub\_chat\_backup\_email | Chat database backup GSA email (chat.backup.gsaEmail in charts/axle-hub; objectCreator on the hub chat-backups bucket only). |
| hub\_gateway\_email | Hub gateway GSA email. |
| image\_publisher\_email | image-publisher@ email (repository variable AXLE\_PUBLISHER\_SA), null while disabled. |
| llm\_proxy\_email | LLM proxy GSA email. |
| mcp\_emails | Map MCP server name => GSA email. |
| runner\_email | Runner GSA email. |
| service\_account\_emails | Map SA key => email for every service account managed here. |
| tenant\_emails | Map slug => tenant GSA email. |
| terraform\_ci\_secret\_ids | Secret Manager containers the Terraform CI identities may read. No versions are stored here. |
| terraform\_email | Terraform GSA email. |
| terraform\_plan\_email | terraform-plan@ email (repository variable AXLE\_TERRAFORM\_PLAN\_SA). Null while Terraform CI is off. |
| workload\_identity\_members | Map binding key => Workload Identity member string. |
<!-- END_TF_DOCS -->
