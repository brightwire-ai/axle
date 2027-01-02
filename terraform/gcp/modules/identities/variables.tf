variable "project_id" {
  description = "Project that hosts the service accounts."
  type        = string
}

variable "project_number" {
  description = "Numeric project number (Secret Manager resource names in IAM Conditions use the number)."
  type        = string

  validation {
    condition     = can(regex("^[0-9]+$", var.project_number))
    error_message = "project_number must be numeric."
  }
}

variable "tenant_slugs" {
  description = "Tenant slugs; one GSA tenant-<slug>@ per entry."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for s in var.tenant_slugs : can(regex("^[a-z][a-z0-9-]{1,22}$", s))])
    error_message = "Tenant slugs must be 2-23 chars of lowercase letters, digits and hyphens, starting with a letter."
  }
}

variable "tenant_module_names" {
  description = "Opted-in module names; each tenant gets a Workload Identity binding for KSA module-<name> in its namespace."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for m in var.tenant_module_names : can(regex("^[a-z][a-z0-9-]{1,30}$", m))])
    error_message = "Module names must be lowercase alphanumeric/hyphen."
  }
}

variable "mcp_servers" {
  description = "MCP server names; one GSA mcp-<name>@ per entry with accessor on int--<name>--* secrets (server-first naming, PRD 15)."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for m in var.mcp_servers : can(regex("^[a-z][a-z0-9-]{1,25}$", m))])
    error_message = "MCP server names must be 2-26 chars lowercase alphanumeric/hyphen (mcp-<name> must fit a 30-char account ID)."
  }
}

variable "delegation_accounts" {
  description = "Per-tenant delegation service accounts, MCP server name => tenant slugs. Each pair creates <server>-<slug>@ (no key) and grants mcp-<server>@ roles/iam.serviceAccountTokenCreator on it; the e-mail is that tenant's int--<server>--<slug>--DWD_GSA_EMAIL. Every server must be in mcp_servers and every slug in tenant_slugs."
  type        = map(list(string))
  default     = {}

  validation {
    condition = alltrue(flatten([
      for server, slugs in var.delegation_accounts : [
        for slug in slugs : can(regex("^[a-z][a-z0-9-]{4,28}[a-z0-9]$", "${server}-${slug}"))
      ]
    ]))
    error_message = "Each <server>-<slug> must be a valid 6-30 character service account ID (lowercase alphanumeric and hyphens, starting with a letter)."
  }
}

variable "namespaces" {
  description = "Kubernetes namespaces for control plane components (PRD 8/9)."
  type = object({
    platform         = optional(string, "platform")
    hub              = optional(string, "hub")
    runners          = optional(string, "runners")
    external_secrets = optional(string, "external-secrets")
    argocd           = optional(string, "argocd")
  })
  default = {}
}

variable "spoke_namespace_prefix" {
  description = "Tenant namespace prefix (PRD T1: spoke-<slug>)."
  type        = string
  default     = "spoke-"
}

variable "extra_workload_identity_bindings" {
  description = "Additional Workload Identity bindings beyond the standard set: key => {gsa, namespace, ksa}. gsa is a key of the internal SA map (control-api, governed-gateway, llm-proxy, external-secrets, runner, hub-gateway, mcp-<name>, tenant-<slug>)."
  type = map(object({
    gsa       = string
    namespace = string
    ksa       = string
  }))
  default = {}

  validation {
    condition     = alltrue([for k, b in var.extra_workload_identity_bindings : can(regex("^[a-z0-9]([-a-z0-9]*[a-z0-9])?$", b.namespace)) && can(regex("^[a-z0-9]([-a-z0-9]*[a-z0-9])?$", b.ksa))])
    error_message = "namespace and ksa must be DNS-1123 labels."
  }
}

variable "tenant_bucket_names" {
  description = "Map slug => (purpose => bucket name) from the storage module; tenant SAs get objectAdmin on their own buckets."
  type        = map(map(string))
  default     = {}
}

variable "hub_gateway_bucket_names" {
  description = "Hub bucket names the hub gateway may write (audit, backups)."
  type        = list(string)
  default     = []
}

variable "hub_pulse_bucket_names" {
  description = "Hub buckets the Pulse KSA identity may read and write (dashboards and datasets only)."
  type        = list(string)
  default     = []
}

variable "hub_chat_backup_bucket_names" {
  description = "Hub buckets the chat database backup CronJob may write into (the chat-backups bucket from module.storage). objectCreator only: the Job's GSA can upload a dump and its .sha256 sidecar and nothing else — no read, no delete, no project-level role. Empty creates the GSA and its Workload Identity binding (KSA hub/chat-backup) but no bucket grant."
  type        = list(string)
  default     = []
}

variable "bucket_prefix" {
  description = "Bucket name prefix used in the Control API's conditional storage grant."
  type        = string
}

variable "enable_signing_grants" {
  description = "Grant cloud-build@ signer/viewer on signing_key_id. Static toggle so for_each is known at plan time."
  type        = bool
  default     = true
}

variable "signing_key_id" {
  description = "KMS signing key resource ID for cosign (kms module signing_key_id). Null skips the grant."
  type        = string
  default     = null
}

variable "attestation_note_name" {
  description = "Container Analysis note name the attestor uses (gke module). Null skips the grant."
  type        = string
  default     = null
}

variable "terraform_impersonators" {
  description = "Human principals (user:, group:) allowed to impersonate terraform@."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for m in var.terraform_impersonators : can(regex("^(user|group):", m))])
    error_message = "terraform_impersonators must be user: or group: principals."
  }
}

variable "terraform_roles" {
  description = "Project-level roles for terraform@. Broad by necessity, but never editor/owner/container.admin/secretmanager.admin. Secret containers are covered by a custom role."
  type        = list(string)
  default = [
    "roles/artifactregistry.admin",
    "roles/binaryauthorization.policyAdmin",
    "roles/cloudkms.admin",
    "roles/cloudsql.admin",
    "roles/compute.instanceAdmin.v1",
    "roles/compute.networkAdmin",
    "roles/compute.securityAdmin",
    "roles/container.clusterAdmin",
    "roles/containeranalysis.notes.editor",
    "roles/dns.admin",
    "roles/iam.roleAdmin",
    "roles/iam.serviceAccountAdmin",
    "roles/iam.serviceAccountUser",
    "roles/iam.workloadIdentityPoolAdmin",
    "roles/iap.admin",
    "roles/monitoring.notificationChannelEditor",
    # roles/orgpolicy.policyAdmin is org-level only; grant by hand at the org/folder when enabling org policies.
    "roles/resourcemanager.projectIamAdmin",
    "roles/servicenetworking.networksAdmin",
    "roles/serviceusage.serviceUsageAdmin",
    "roles/storage.admin",
  ]

  validation {
    condition = length(setintersection(
      toset(var.terraform_roles),
      toset(["roles/editor", "roles/owner", "roles/container.admin", "roles/secretmanager.admin"])
    )) == 0
    error_message = "terraform_roles must not contain roles/editor, roles/owner, roles/container.admin or roles/secretmanager.admin (ADR-001)."
  }
}

variable "github_repository_owner" {
  description = "GitHub org/user whose Actions may federate through the github-actions pool (content-publisher@ per content repo; image publishing per workflow, BP02). Null disables the pool."
  type        = string
  default     = null
}

variable "content_publisher_isolation" {
  description = "Content publisher identity layout (docs/runbooks/content-publisher-identities.md): shared (default) keeps the single content-publisher@ account; dual adds one cp-<slug>@ per tenant and docs-publisher@ for the extra repositories/buckets beside it; per_tenant keeps those and removes every binding of the shared account. Changing it is an apply by the installation owner."
  type        = string
  default     = "shared"

  validation {
    condition     = contains(["shared", "dual", "per_tenant"], var.content_publisher_isolation)
    error_message = "content_publisher_isolation must be shared, dual or per_tenant."
  }
}

variable "content_publisher_extra_repositories" {
  description = "Additional <owner>/<repo> repositories (beyond <slug>-content) whose GitHub Actions may federate into content-publisher@: the product-wiki repo (axle-docs) publishes wiki/** into documents/product-wiki/ of the listed buckets. Names without the owner prefix (the owner is github_repository_owner)."
  type        = list(string)
  default     = []
}

variable "content_publisher_extra_buckets" {
  description = "Buckets beyond the tenant dashboards/docs buckets that content-publisher@ may write (objectAdmin): the hub docs bucket for the product wiki."
  type        = list(string)
  default     = []
}

variable "tenant_planka_private_owners" {
  description = "Planka module projects hook, private items (axle modules/planka projects.items private: true): owner persona ids per tenant slug. Grants the tenant GSA secretAccessor on exactly int--planka--<slug>--<PERSONA>_API_KEY for each, so the hook can act as that persona to create and keep its private project (Planka 2.1 lets only the owner manage a private project). Each persona must also be in tenant_planka_personas (the container). Slugs not in tenant_slugs are ignored."
  type        = map(list(string))
  default     = {}
}

variable "tenant_planka_personas" {
  description = "Planka module identities hook (axle card C15): persona ids per tenant slug. The module KSA (Workload Identity to the tenant GSA) mints one Planka API key per persona plus coding-agent and writes it as a version of int--planka--<slug>--<PERSONA>_API_KEY; this grants secretVersionAdder + viewer on that prefix to the tenant GSA, plus secretAccessor on exactly int--planka--<slug>--API_KEY (the hook's tenant-key guard never mints for the Planka user that owns it). Containers come from the env's secrets module. Slugs not in tenant_slugs are ignored."
  type        = map(list(string))
  default     = {}
}

variable "hub_planka_personas" {
  description = "Hub Planka persona identities (axle modules/planka identities in the hub): hub pack persona ids whose keys the identities hook mints, running as KSA hub/gateway (hub-gateway@). Non-empty grants hub-gateway@ secretVersionAdder + viewer on int--planka--hub--* and payload access on exactly int--planka--hub--API_KEY (the hook's tenant-key guard). Personas whose existing key is kept (module identities.keepKeys, e.g. main = hub-ops) need not be listed. Containers come from the env's secrets module."
  type        = list(string)
  default     = []
}

variable "hub_planka_human_keys" {
  description = "Hub admin emails for Planka human API keys (env hub_planka_human_keys). Non-empty grants hub-gateway@ (KSA hub/gateway, the human-admins hook when apiKeys is on) secretVersionAdder and viewer on int--planka--hub--HUMAN_*, and mcp-planka@ secretAccessor on that prefix. Also turns on the hub tenant-key read grant so the hook can skip the Planka user that owns int--planka--hub--API_KEY. Containers come from the env's secrets module. Does not mint versions."
  type        = list(string)
  default     = []
}

variable "image_publisher_workflows" {
  description = "Workflow files allowed to federate into image-publisher@ at refs/heads/main, as <owner>/<repo>/<path> (e.g. brightwire-ai/axle/.github/workflows/build-images.yml). Empty disables the identity (BP02)."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for w in var.image_publisher_workflows : can(regex("^[A-Za-z0-9-]+/[A-Za-z0-9._-]+/\\.github/workflows/[A-Za-z0-9._-]+\\.ya?ml$", w))])
    error_message = "Each entry must be <owner>/<repo>/.github/workflows/<file>.yml."
  }
}

variable "terraform_runner_workflows" {
  description = "Workflow files allowed to run Terraform CI, as <owner>/<repo>/.github/workflows/<file>.yml. Apply (attribute.terraform_runner) matches only that file at refs/heads/main on workflow_dispatch in the terraform-apply environment. Plan (attribute.terraform_plan) matches that file at refs/heads/main, or the same file at refs/pull/* for a pull_request. Empty disables terraform-plan@, the WIF attributes, and the CI secret bindings."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for w in var.terraform_runner_workflows : can(regex("^[A-Za-z0-9-]+/[A-Za-z0-9._-]+/\\.github/workflows/[A-Za-z0-9._-]+\\.ya?ml$", w))])
    error_message = "Each entry must be <owner>/<repo>/.github/workflows/<file>.yml."
  }
}

variable "terraform_ci_secret_ids" {
  description = "Secret Manager secret ids (containers only) the Terraform CI identities may read: one tf--<env>--tfvars and one tf--<env>--backend. Empty creates nothing. Versions are added out of band."
  type        = list(string)
  default     = []

  validation {
    condition = alltrue([
      for s in var.terraform_ci_secret_ids :
      can(regex("^tf--[a-z][a-z0-9-]{0,48}--(tfvars|backend)$", s))
    ]) && length(var.terraform_ci_secret_ids) == length(distinct(var.terraform_ci_secret_ids))
    error_message = "Each terraform_ci_secret_ids entry must be unique and look like tf--<env>--tfvars or tf--<env>--backend."
  }

  validation {
    condition = length(var.terraform_ci_secret_ids) == 0 || (
      length(var.terraform_ci_secret_ids) == 2 &&
      length([for s in var.terraform_ci_secret_ids : s if endswith(s, "--tfvars")]) == 1 &&
      length([for s in var.terraform_ci_secret_ids : s if endswith(s, "--backend")]) == 1
    )
    error_message = "Set both a tf--<env>--tfvars secret and a tf--<env>--backend secret, or leave the list empty."
  }
}

variable "terraform_state_bucket" {
  description = "GCS bucket holding this environment's Terraform state. Used only when terraform_runner_workflows is non-empty, so terraform-plan@ can read state."
  type        = string
  default     = null

  validation {
    condition     = var.terraform_state_bucket == null || can(regex("^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$", var.terraform_state_bucket))
    error_message = "terraform_state_bucket must be a GCS bucket name."
  }
}

variable "terraform_state_prefix" {
  description = "GCS object prefix of the Terraform state (backend.hcl prefix, no leading slash). The plan identity may create and delete only <prefix>/default.tflock. Null until Terraform CI is enabled."
  type        = string
  default     = null

  validation {
    condition     = var.terraform_state_prefix == null || can(regex("^[A-Za-z0-9][A-Za-z0-9._/-]{0,200}$", var.terraform_state_prefix))
    error_message = "terraform_state_prefix must be a relative object prefix (letters, digits, and . _ / -)."
  }
}

variable "image_publisher_repositories" {
  description = "Artifact Registry repositories image-publisher@ may write, as full names (projects/<p>/locations/<l>/repositories/<r>)."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for r in var.image_publisher_repositories : can(regex("^projects/[^/]+/locations/[^/]+/repositories/[^/]+$", r))])
    error_message = "Each entry must be projects/<p>/locations/<l>/repositories/<r>."
  }
}

variable "mail_inbound_tenants" {
  description = "Tenant slugs the hub mail-inbound receiver serves (fleet hub/values.yaml mail.inbound.tenants). Grants external-secrets@ secretAccessor on exactly tenant--<slug>--GATEWAY_HOOKS_TOKEN and tenant--<slug>--MAIL_ALLOWED_SENDERS for each. Every slug must be in tenant_slugs."
  type        = list(string)
  default     = []
  validation {
    condition     = alltrue([for s in var.mail_inbound_tenants : can(regex("^[a-z][a-z0-9-]{1,22}$", s))])
    error_message = "mail_inbound_tenants entries must be tenant slugs."
  }
}

variable "control_api_billing_export_datasets" {
  description = "Opt-in BigQuery billing export datasets for read-only cloud cost reporting (GET /api/fleet/cloud-cost). Each entry grants control-api@ dataset-scoped roles/bigquery.dataViewer, and any non-empty list grants roles/bigquery.jobUser on var.project_id. Empty list grants nothing."
  type = list(object({
    project_id = string
    dataset_id = string
  }))
  default = []

  validation {
    condition = alltrue([
      for d in var.control_api_billing_export_datasets :
      can(regex("^[a-z][a-z0-9-]{4,29}$", d.project_id)) &&
      can(regex("^[A-Za-z0-9_]+$", d.dataset_id)) &&
      length(d.dataset_id) <= 1024
    ])
    error_message = "Each billing export dataset needs a valid GCP project_id and BigQuery dataset_id."
  }
}

variable "control_api_power_reader_enabled" {
  description = "Opt-in read-only grant for control-api (GET /api/fleet/cloud-power). When true, creates a custom role (axleControlApiPowerReader) granting only get/list on Cloud SQL instances, Compute Engine instances, and GKE clusters. Default false. No update, stop, start, patch, restart, or delete."
  type        = bool
  default     = false
}
