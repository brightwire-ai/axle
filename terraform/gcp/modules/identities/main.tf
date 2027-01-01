# Google service accounts, Workload Identity bindings and IAM grants for the
# Axle control plane, tenants, runners and pipelines (PRD 9.4 / plan 4.4).
#
# Rules enforced here (ADR-001, PRD S5):
#   * every actor has exactly one identity
#   * no roles/editor, roles/owner, roles/container.admin, or project-wide
#     roles/secretmanager.admin on any of them (checked at plan time)
#   * tenant SAs hold no project-level role except cloudsql.client (and
#     cloudsql.instanceUser, which IAM database authentication requires)
#   * secret access is scoped with IAM Conditions on the secret-name prefix
#   * project IAM is additive (google_project_iam_member), never authoritative

locals {
  forbidden_roles = [
    "roles/editor",
    "roles/owner",
    "roles/container.admin",
    "roles/secretmanager.admin",
  ]

  wi_pool       = "${var.project_id}.svc.id.goog"
  secret_prefix = "projects/${var.project_number}/secrets/"

  # Standard Workload Identity bindings (plan 4.4). Keys are stable strings so
  # adding a tenant or MCP server never re-creates existing bindings.
  standard_bindings = merge(
    {
      "control-api"      = { gsa = "control-api", namespace = var.namespaces.platform, ksa = "control-api" }
      "governed-gateway" = { gsa = "governed-gateway", namespace = var.namespaces.platform, ksa = "governed-gateway" }
      "llm-proxy"        = { gsa = "llm-proxy", namespace = var.namespaces.platform, ksa = "llm-proxy" }
      "external-secrets" = { gsa = "external-secrets", namespace = var.namespaces.external_secrets, ksa = "external-secrets" }
      "runner"           = { gsa = "runner", namespace = var.namespaces.runners, ksa = "runner" }
      "hub-gateway"      = { gsa = "hub-gateway", namespace = var.namespaces.hub, ksa = "gateway" }
      "hub-pulse"        = { gsa = "hub-pulse", namespace = var.namespaces.hub, ksa = "pulse" }
      # Chat database backup CronJob (charts/axle-hub chat.backup; KSA name is
      # the chart's chat.backup.serviceAccountName, default chat-backup).
      "hub-chat-backup" = { gsa = "hub-chat-backup", namespace = var.namespaces.hub, ksa = "chat-backup" }
      # Argo CD chart-registry credential refresher (axle-argocd-bootstrap CronJob).
      "argocd-registry-refresher" = { gsa = "argocd-registry-refresher", namespace = var.namespaces.argocd, ksa = "argocd-registry-refresher" }
      # Standard spoke email channel receiver (docs/prd/spoke-email-channel.md): stores inbound attachments
      # in the tenant docs buckets (objectCreator below); reads no secret through IAM (ESO hands it the keys).
      "mail-inbound" = { gsa = "mail-inbound", namespace = var.namespaces.platform, ksa = "mail-inbound" }
    },
    { for m in var.mcp_servers : "mcp-${m}" => { gsa = "mcp-${m}", namespace = var.namespaces.platform, ksa = "mcp-${m}" } },
    # Tenant SA: sidecar, the tenant SecretStore's KSA, and each opted-in module KSA.
    { for s in var.tenant_slugs : "tenant-${s}/sidecar" => { gsa = "tenant-${s}", namespace = "${var.spoke_namespace_prefix}${s}", ksa = "sidecar" } },
    { for s in var.tenant_slugs : "tenant-${s}/external-secrets" => { gsa = "tenant-${s}", namespace = "${var.spoke_namespace_prefix}${s}", ksa = "external-secrets" } },
    # Pulse console (PRD 22.1): reads and writes the tenant's own buckets with the tenant identity
    # through GKE Workload Identity (metadata server, no Kubernetes SA token; charts/axle-spoke pulse.yaml).
    { for s in var.tenant_slugs : "tenant-${s}/pulse" => { gsa = "tenant-${s}", namespace = "${var.spoke_namespace_prefix}${s}", ksa = "pulse" } },
    {
      for pair in setproduct(var.tenant_slugs, var.tenant_module_names) :
      "tenant-${pair[0]}/module-${pair[1]}" => { gsa = "tenant-${pair[0]}", namespace = "${var.spoke_namespace_prefix}${pair[0]}", ksa = "module-${pair[1]}" }
    },
  )

  workload_identity_bindings = merge(local.standard_bindings, var.extra_workload_identity_bindings)

  wi_member = {
    for k, v in local.workload_identity_bindings :
    k => "serviceAccount:${local.wi_pool}[${v.namespace}/${v.ksa}]"
  }

  # Per-tenant delegation accounts (Google Workspace parity plan GW-D3): server -> tenant slugs becomes one
  # keyless service account <server>-<slug>@ per pair that the server GSA mcp-<server>@ may sign JWTs as.
  # Its e-mail is the tenant's int--<server>--<slug>--DWD_GSA_EMAIL value (docs/runbooks/spoke-documents.md 2).
  delegation_pairs = {
    for p in flatten([
      for server, slugs in var.delegation_accounts : [
        for slug in slugs : { server = server, slug = slug }
      ]
    ]) : "${p.server}/${p.slug}" => p
  }

  # Per-tenant secret prefix condition (PRD T5).
  tenant_secret_condition = {
    for slug in var.tenant_slugs :
    slug => "resource.name.startsWith(\"${local.secret_prefix}tenant--${slug}--\")"
  }

  # Tenant SA -> its own buckets.
  tenant_bucket_grants = {
    for pair in flatten([
      for slug in var.tenant_slugs : [
        for purpose, bucket in lookup(var.tenant_bucket_names, slug, {}) : {
          key    = "${slug}/${purpose}"
          slug   = slug
          bucket = bucket
        }
      ]
    ]) : pair.key => pair
  }

  # Unconditional project-level grants (role => set of SA keys). Kept in one
  # place so the forbidden-role check below sees all of them.
  project_grants = merge(
    { for r in var.terraform_roles : "terraform/${r}" => { sa = "terraform", role = r } },
    {
      "control-api/roles/cloudsql.client"       = { sa = "control-api", role = "roles/cloudsql.client" }
      "control-api/roles/cloudsql.instanceUser" = { sa = "control-api", role = "roles/cloudsql.instanceUser" }
      "llm-proxy/roles/aiplatform.user"         = { sa = "llm-proxy", role = "roles/aiplatform.user" }
      # Vertex AI Ranking API (discoveryengine.rankingConfigs.rank) for rerank through LiteLLM
      # /rerank (docs/plan/rag-platform-plan.md RG02). Viewer carries rank; User does not.
      "llm-proxy/roles/discoveryengine.viewer"                  = { sa = "llm-proxy", role = "roles/discoveryengine.viewer" }
      "runner/roles/artifactregistry.reader"                    = { sa = "runner", role = "roles/artifactregistry.reader" }
      "argocd-registry-refresher/roles/artifactregistry.reader" = { sa = "argocd-registry-refresher", role = "roles/artifactregistry.reader" }
      "cloud-build/roles/artifactregistry.writer"               = { sa = "cloud-build", role = "roles/artifactregistry.writer" }
      "cloud-build/roles/logging.logWriter"                     = { sa = "cloud-build", role = "roles/logging.logWriter" }
      "cloud-build/roles/cloudbuild.builds.builder"             = { sa = "cloud-build", role = "roles/cloudbuild.builds.builder" }
    },
    { for slug in var.tenant_slugs : "tenant-${slug}/roles/cloudsql.client" => { sa = "tenant-${slug}", role = "roles/cloudsql.client" } },
    { for slug in var.tenant_slugs : "tenant-${slug}/roles/cloudsql.instanceUser" => { sa = "tenant-${slug}", role = "roles/cloudsql.instanceUser" } },
  )

  # Every SA in one map so grants can reference them uniformly.
  service_accounts = merge(
    {
      "control-api"               = google_service_account.control_api
      "governed-gateway"          = google_service_account.governed_gateway
      "llm-proxy"                 = google_service_account.llm_proxy
      "external-secrets"          = google_service_account.external_secrets
      "runner"                    = google_service_account.runner
      "hub-gateway"               = google_service_account.hub_gateway
      "hub-pulse"                 = google_service_account.hub_pulse
      "hub-chat-backup"           = google_service_account.hub_chat_backup
      "argocd-registry-refresher" = google_service_account.argocd_registry_refresher
      "mail-inbound"              = google_service_account.mail_inbound
      "cloud-build"               = google_service_account.cloud_build
      "terraform"                 = google_service_account.terraform
    },
    { for name, sa in google_service_account.mcp : "mcp-${name}" => sa },
    { for slug, sa in google_service_account.tenant : "tenant-${slug}" => sa },
  )
}

# ---------------------------------------------------------------------------
# Plan-time guardrails
# ---------------------------------------------------------------------------

check "no_forbidden_project_roles" {
  assert {
    condition = length([
      for k, g in local.project_grants : k if contains(local.forbidden_roles, g.role)
    ]) == 0
    error_message = "A forbidden role (editor/owner/container.admin/secretmanager.admin) is granted project-wide. See ADR-001."
  }
}

check "tenant_sa_project_roles" {
  assert {
    condition = alltrue([
      for k, g in local.project_grants :
      contains(["roles/cloudsql.client", "roles/cloudsql.instanceUser"], g.role)
      if startswith(g.sa, "tenant-")
    ])
    error_message = "Tenant service accounts may hold no project-level role except cloudsql.client / cloudsql.instanceUser (PRD T4, S5)."
  }
}

# ---------------------------------------------------------------------------
# Service accounts
# ---------------------------------------------------------------------------

resource "google_service_account" "control_api" {
  project      = var.project_id
  account_id   = "control-api"
  display_name = "Axle Control API"
  description  = "KSA ${var.namespaces.platform}/control-api. Provisions tenant secrets, databases and bucket IAM. No Kubernetes secret/deployment writes."
}

resource "google_service_account" "governed_gateway" {
  project      = var.project_id
  account_id   = "governed-gateway"
  display_name = "Axle governed MCP gateway"
  description  = "KSA ${var.namespaces.platform}/governed-gateway."
}

resource "google_service_account" "mcp" {
  for_each = toset(var.mcp_servers)

  project      = var.project_id
  account_id   = "mcp-${each.value}"
  display_name = "Axle MCP server: ${each.value}"
  description  = "KSA ${var.namespaces.platform}/mcp-${each.value}. Reads int--${each.value}--* secrets only (server-first naming, PRD 15)."
}

# Per-tenant delegation accounts: no key, no role anywhere; the only grant is tokenCreator for the one MCP
# server GSA that uses it (below). Workspace access comes from a Drive folder share or a Workspace admin's
# domain-wide delegation grant for this account's client id, both outside Terraform.
resource "google_service_account" "delegation" {
  for_each = local.delegation_pairs

  project      = var.project_id
  account_id   = "${each.value.server}-${each.value.slug}"
  display_name = "Axle delegation: ${each.value.server} for ${each.value.slug}"
  description  = "Signed as by mcp-${each.value.server}@ only (serviceAccountTokenCreator). Tenant ${each.value.slug}'s int--${each.value.server}--${each.value.slug}--DWD_GSA_EMAIL. No key."

  lifecycle {
    precondition {
      condition     = contains(var.mcp_servers, each.value.server)
      error_message = "delegation_accounts key ${each.value.server} is not in mcp_servers: the server GSA mcp-${each.value.server}@ must exist to be granted tokenCreator."
    }
    precondition {
      condition     = contains(var.tenant_slugs, each.value.slug)
      error_message = "delegation_accounts.${each.value.server} lists ${each.value.slug}, which is not in tenant_slugs."
    }
  }
}

resource "google_service_account_iam_member" "delegation_token_creator" {
  for_each = local.delegation_pairs

  service_account_id = google_service_account.delegation[each.key].name
  role               = "roles/iam.serviceAccountTokenCreator"
  member             = google_service_account.mcp[each.value.server].member
}

resource "google_service_account" "llm_proxy" {
  project      = var.project_id
  account_id   = "llm-proxy"
  display_name = "Axle LLM proxy (LiteLLM)"
  description  = "KSA ${var.namespaces.platform}/llm-proxy. Reads admin--*_API_KEY secrets; Vertex AI user."
}

resource "google_service_account" "external_secrets" {
  project      = var.project_id
  account_id   = "external-secrets"
  display_name = "Axle External Secrets Operator (platform stores)"
  description  = "KSA ${var.namespaces.external_secrets}/external-secrets. Reads platform--* secrets for platform-namespace SecretStores. Tenant stores use the tenant SA."
}

resource "google_service_account" "tenant" {
  for_each = toset(var.tenant_slugs)

  project      = var.project_id
  account_id   = "tenant-${each.value}"
  display_name = "Axle tenant: ${each.value}"
  description  = "Used by the spoke sidecar, the tenant SecretStore and opted-in modules in ${var.spoke_namespace_prefix}${each.value}. Own buckets, own secret prefix, Cloud SQL client."
}

resource "google_service_account" "runner" {
  project      = var.project_id
  account_id   = "runner"
  display_name = "Axle coding runner"
  description  = "KSA ${var.namespaces.runners}/runner. Artifact Registry reader only; GitHub token injected per job."
}

resource "google_service_account" "hub_gateway" {
  project      = var.project_id
  account_id   = "hub-gateway"
  display_name = "Axle hub gateway"
  description  = "KSA ${var.namespaces.hub}/gateway. Hub audit/backup buckets and hub secret prefix only."
}

resource "google_service_account" "hub_pulse" {
  project      = var.project_id
  account_id   = "hub-pulse"
  display_name = "Axle hub Pulse"
  description  = "KSA ${var.namespaces.hub}/pulse. Hub dashboards and datasets buckets only."
}

# Chat database backup CronJob (charts/axle-hub chat.backup, axle card
# 1904587618964735108): uploads the daily pg_dump of the hub chat database and
# its .sha256 sidecar into the hub chat-backups bucket. objectCreator there
# only; the dump contains the chat database, so this account must never be able
# to read or delete objects.
resource "google_service_account" "hub_chat_backup" {
  project      = var.project_id
  account_id   = "hub-chat-backup"
  display_name = "Axle hub chat database backup"
  description  = "KSA ${var.namespaces.hub}/chat-backup (chat.backup CronJob). objectCreator on the hub chat-backups bucket only; no read, no delete, no project-level role."
}

# Argo CD pulls charts from Artifact Registry with a short-lived OAuth token
# (Argo has no native Workload Identity registry auth). A CronJob in the
# argocd namespace runs as this identity and rewrites the repository Secret.
resource "google_service_account" "argocd_registry_refresher" {
  project      = var.project_id
  account_id   = "argocd-registry-refresher"
  display_name = "Axle Argo CD registry credential refresher"
  description  = "KSA ${var.namespaces.argocd}/argocd-registry-refresher. Artifact Registry reader only; mints the OCI pull token for Argo CD."
}

resource "google_service_account" "mail_inbound" {
  project      = var.project_id
  account_id   = "mail-inbound"
  display_name = "Axle mail-inbound (standard spoke email channel receiver)"
  description  = "KSA ${var.namespaces.platform}/mail-inbound. Writes inbound mail attachments into <bucket_prefix>-<slug>-docs (objectCreator); no secret access through IAM."
}

resource "google_service_account" "cloud_build" {
  project      = var.project_id
  account_id   = "cloud-build"
  display_name = "Axle Cloud Build"
  description  = "Builds and pushes digest-pinned images to Artifact Registry and signs them with the KMS cosign key."
}

resource "google_service_account" "terraform" {
  project      = var.project_id
  account_id   = "terraform"
  display_name = "Axle Terraform"
  description  = "Applies this configuration (Cloud Build on merge; operators by impersonation). Created manually during bootstrap and imported."
}

# ---------------------------------------------------------------------------
# Workload Identity bindings
# ---------------------------------------------------------------------------

resource "google_service_account_iam_member" "workload_identity" {
  for_each = local.workload_identity_bindings

  service_account_id = local.service_accounts[each.value.gsa].name
  role               = "roles/iam.workloadIdentityUser"
  member             = local.wi_member[each.key]
}

# ---------------------------------------------------------------------------
# Custom roles (narrower than the predefined admin roles)
# ---------------------------------------------------------------------------

# Control API: create secrets (creation is checked against the project, so it
# cannot be scoped by an IAM Condition on the secret name). Everything else on
# secrets is granted below with a prefix condition.
resource "google_project_iam_custom_role" "control_api_secret_creator" {
  project     = var.project_id
  role_id     = "axleControlApiSecretCreator"
  title       = "Axle Control API secret creator"
  description = "secretmanager.secrets.create/list only. Creation is checked on the project and cannot be conditioned, so the Control API's name allowlist is the control on which containers it creates; admin is conditioned on tenant--/platform--, version add + metadata read on int--."
  permissions = [
    "secretmanager.secrets.create",
    "secretmanager.secrets.list",
  ]
}

# Control API: database and IAM-user provisioning without roles/cloudsql.admin.
resource "google_project_iam_custom_role" "control_api_sql_provisioner" {
  project     = var.project_id
  role_id     = "axleControlApiSqlProvisioner"
  title       = "Axle Control API Cloud SQL provisioner"
  description = "Create/delete databases and IAM users on Cloud SQL instances. No instance create/delete/update."
  permissions = [
    "cloudsql.instances.get",
    "cloudsql.instances.list",
    "cloudsql.databases.create",
    "cloudsql.databases.delete",
    "cloudsql.databases.get",
    "cloudsql.databases.list",
    "cloudsql.databases.update",
    "cloudsql.users.create",
    "cloudsql.users.delete",
    "cloudsql.users.list",
    "cloudsql.users.update",
  ]
}

# Terraform: manage secret *containers* and their IAM, but never read or add
# versions. This replaces project-wide roles/secretmanager.admin.
resource "google_project_iam_custom_role" "terraform_secret_containers" {
  project     = var.project_id
  role_id     = "axleTerraformSecretContainers"
  title       = "Axle Terraform secret containers"
  description = "Create/update/delete Secret Manager secrets and their IAM policies. No version access."
  permissions = [
    "secretmanager.secrets.create",
    "secretmanager.secrets.delete",
    "secretmanager.secrets.get",
    "secretmanager.secrets.list",
    "secretmanager.secrets.update",
    "secretmanager.secrets.getIamPolicy",
    "secretmanager.secrets.setIamPolicy",
  ]
}

# ---------------------------------------------------------------------------
# Unconditional project-level grants
# ---------------------------------------------------------------------------

resource "google_project_iam_member" "project" {
  for_each = local.project_grants

  project = var.project_id
  role    = each.value.role
  member  = local.service_accounts[each.value.sa].member

  lifecycle {
    precondition {
      condition     = !contains(local.forbidden_roles, each.value.role)
      error_message = "Refusing to grant ${each.value.role} to ${each.value.sa}: forbidden by ADR-001."
    }
  }
}

resource "google_project_iam_member" "control_api_custom" {
  for_each = {
    secret_creator  = google_project_iam_custom_role.control_api_secret_creator.id
    sql_provisioner = google_project_iam_custom_role.control_api_sql_provisioner.id
  }

  project = var.project_id
  role    = each.value
  member  = google_service_account.control_api.member
}

resource "google_project_iam_member" "terraform_secret_containers" {
  project = var.project_id
  role    = google_project_iam_custom_role.terraform_secret_containers.id
  member  = google_service_account.terraform.member
}

# ---------------------------------------------------------------------------
# Conditional grants: Secret Manager by name prefix
# ---------------------------------------------------------------------------

# Control API: admin on tenant--* and platform--* secrets only.
resource "google_project_iam_member" "control_api_secret_admin" {
  project = var.project_id
  role    = "roles/secretmanager.admin"
  member  = google_service_account.control_api.member

  condition {
    title       = "axle-control-api-tenant-and-platform-secrets"
    description = "Only tenant--* and platform--* secrets."
    expression  = "resource.name.startsWith(\"${local.secret_prefix}tenant--\") || resource.name.startsWith(\"${local.secret_prefix}platform--\")"
  }
}

# Control API: integration secrets (int--<server>--<slug>--<KEY>, PRD 15) for the provision
# routes (docs/plan/control-api-provision-plan.md 4.4). Same shape as the Planka persona-key
# writer below: add versions and read metadata (exists, version count) on the int-- prefix; no
# admin and no payload access, so the Control API can mint or place-hold an integration secret
# but never read one. Payload access stays with the one MCP GSA per server (mcp_secrets).
#
# Secret entry (Casey, 2026-10-09; PRD 12.3 as amended): POST /api/secrets/:name/value stores a value
# a person typed in Pulse. For int-- names it needs exactly secretmanager.secrets.create (the
# unconditioned axleControlApiSecretCreator role above: creation cannot be conditioned on the name)
# and secretmanager.versions.add (this binding, conditioned on int--). Both already exist, so the
# route adds no grant here; tenant--/platform-- placeholders are covered by the conditioned
# secretmanager.admin binding. No secretAccessor on int--: the Control API still cannot read a value.
resource "google_project_iam_member" "control_api_integration_secret_writer" {
  project = var.project_id
  role    = "roles/secretmanager.secretVersionAdder"
  member  = google_service_account.control_api.member

  condition {
    title       = "axle-control-api-integration-secrets-add"
    description = "Only int--* secrets: version add for provision (generate), no payload access."
    expression  = "resource.name.startsWith(\"${local.secret_prefix}int--\")"
  }
}

resource "google_project_iam_member" "control_api_integration_secret_viewer" {
  project = var.project_id
  role    = "roles/secretmanager.viewer"
  member  = google_service_account.control_api.member

  condition {
    title       = "axle-control-api-integration-secrets-view"
    description = "Only int--* secrets: metadata and version listing for idempotent provision, no payload access."
    expression  = "resource.name.startsWith(\"${local.secret_prefix}int--\")"
  }
}

# Governed gateway: its own platform secrets.
resource "google_project_iam_member" "governed_gateway_secrets" {
  project = var.project_id
  role    = "roles/secretmanager.secretAccessor"
  member  = google_service_account.governed_gateway.member

  condition {
    title       = "axle-governed-gateway-secrets"
    description = "Only platform--governed-gateway--* secrets."
    expression  = "resource.name.startsWith(\"${local.secret_prefix}platform--governed-gateway--\")"
  }
}

# MCP servers: tenant--<any-slug>--int--<name>* only.
resource "google_project_iam_member" "mcp_secrets" {
  for_each = toset(var.mcp_servers)

  project = var.project_id
  role    = "roles/secretmanager.secretAccessor"
  member  = google_service_account.mcp[each.value].member

  condition {
    title = "axle-mcp-${each.value}-integration-secrets"
    # IAM Conditions support startsWith/endsWith/extract but not matches(), so
    # integration secrets are named server-first: int--<server>--<slug>--<KEY>.
    description = each.value == "sign" ? "Only tenant--*--DOCUMENSO_API_TOKEN module secrets." : "Only int--${each.value}--* secrets (all tenants, this integration only)."
    # Sign uses the existing module token slot. AccessSecretVersion evaluates
    # the version resource name, so check its extracted secret ID as well.
    # Type guards keep version aliases from satisfying the secret-only suffix check.
    # https://cloud.google.com/iam/docs/conditions-resource-attributes#resource-name
    expression = each.value == "sign" ? "resource.name.startsWith(\"${local.secret_prefix}tenant--\") && ((resource.type == \"secretmanager.googleapis.com/Secret\" && resource.name.endsWith(\"--DOCUMENSO_API_TOKEN\")) || (resource.type == \"secretmanager.googleapis.com/SecretVersion\" && resource.name.extract(\"secrets/{secret}/versions/\").endsWith(\"--DOCUMENSO_API_TOKEN\")))" : "resource.name.startsWith(\"${local.secret_prefix}int--${each.value}--\")"
  }
}

# LiteLLM: admin--*_API_KEY only.
resource "google_project_iam_member" "llm_proxy_secrets" {
  project = var.project_id
  role    = "roles/secretmanager.secretAccessor"
  member  = google_service_account.llm_proxy.member

  condition {
    title       = "axle-llm-proxy-provider-keys"
    description = "Only admin--*_API_KEY secrets."
    expression  = "resource.name.startsWith(\"${local.secret_prefix}admin--\") && resource.name.endsWith(\"_API_KEY\")"
  }
}

# Platform ESO: platform--* only.
resource "google_project_iam_member" "external_secrets_platform" {
  project = var.project_id
  role    = "roles/secretmanager.secretAccessor"
  member  = google_service_account.external_secrets.member

  condition {
    title       = "axle-external-secrets-platform-prefix"
    description = "Only platform--* secrets."
    expression  = "resource.name.startsWith(\"${local.secret_prefix}platform--\")"
  }
}

# Platform ESO, hub mail-inbound receiver (charts/axle-hub templates/mail/inbound.yaml): the platform
# ClusterSecretStore syncs each mail-inbound tenant's gateway hooks token and optional sender allowlist
# into platform/mail-inbound-tenant-<slug>[-senders]. Exactly those two secrets per listed tenant, no prefix.
resource "google_project_iam_member" "external_secrets_mail_inbound" {
  for_each = toset(var.mail_inbound_tenants)

  project = var.project_id
  role    = "roles/secretmanager.secretAccessor"
  member  = google_service_account.external_secrets.member

  condition {
    title       = "axle-eso-mail-inbound-${each.value}"
    description = "Only tenant--${each.value}--GATEWAY_HOOKS_TOKEN and tenant--${each.value}--MAIL_ALLOWED_SENDERS (mail-inbound)."
    expression = join(" || ", flatten([
      for key in ["GATEWAY_HOOKS_TOKEN", "MAIL_ALLOWED_SENDERS"] : [
        "resource.name == \"${local.secret_prefix}tenant--${each.value}--${key}\"",
        "resource.name.startsWith(\"${local.secret_prefix}tenant--${each.value}--${key}/\")",
      ]
    ]))
  }
}

# Hub gateway: platform--hub--* only.
resource "google_project_iam_member" "hub_gateway_secrets" {
  project = var.project_id
  role    = "roles/secretmanager.secretAccessor"
  member  = google_service_account.hub_gateway.member

  condition {
    title       = "axle-hub-gateway-secrets"
    description = "Only platform--hub--* secrets."
    expression  = "resource.name.startsWith(\"${local.secret_prefix}platform--hub--\")"
  }
}

# Hub Planka persona identities (axle modules/planka identities in the hub, bootstrap hub-boards): the
# identities hook runs as KSA hub/gateway (hooks.serviceAccountName; Workload Identity hub-gateway@)
# and writes the hub personas' keys as versions of int--planka--hub--<PERSONA>_API_KEY. Same posture
# as the tenant grants below (tenant_planka_key_writer/viewer): version add and metadata read on the
# hub's own int--planka--hub-- prefix only, no payload access (that stays with mcp-planka@). Off
# while hub_planka_personas is empty.
resource "google_project_iam_member" "hub_planka_key_writer" {
  count = length(var.hub_planka_personas) > 0 ? 1 : 0

  project = var.project_id
  role    = "roles/secretmanager.secretVersionAdder"
  member  = google_service_account.hub_gateway.member

  condition {
    title       = "axle-hub-gateway-planka-persona-keys-add"
    description = "Only int--planka--hub--* secrets (hub Planka persona keys written by the module hook)."
    expression  = "resource.name.startsWith(\"${local.secret_prefix}int--planka--hub--\")"
  }
}

resource "google_project_iam_member" "hub_planka_key_viewer" {
  count = length(var.hub_planka_personas) > 0 ? 1 : 0

  project = var.project_id
  role    = "roles/secretmanager.viewer"
  member  = google_service_account.hub_gateway.member

  condition {
    title       = "axle-hub-gateway-planka-persona-keys-list"
    description = "Only int--planka--hub--* secrets: version listing for idempotent minting, no payload access."
    expression  = "resource.name.startsWith(\"${local.secret_prefix}int--planka--hub--\")"
  }
}

# Planka module identities hook (axle card C15, PRD 5.5 / D9): the module KSA (WI to the tenant
# GSA) mints one Planka API key per persona plus coding-agent and writes it as a new version of
# int--planka--<slug>--<PERSONA>_API_KEY, listing versions first (idempotent). Version add and
# metadata read on the tenant's own int--planka-- prefix only; payload access stays with the
# mcp-planka GSA (mcp_secrets above). Tenants without personas get no grant.
locals {
  planka_persona_tenants = toset([for s in keys(var.tenant_planka_personas) : s if contains(var.tenant_slugs, s)])
}

resource "google_project_iam_member" "tenant_planka_key_writer" {
  for_each = local.planka_persona_tenants

  project = var.project_id
  role    = "roles/secretmanager.secretVersionAdder"
  member  = google_service_account.tenant[each.value].member

  condition {
    title       = "axle-tenant-${each.value}-planka-persona-keys-add"
    description = "Only int--planka--${each.value}--* secrets (Planka persona keys written by the module hook)."
    expression  = "resource.name.startsWith(\"${local.secret_prefix}int--planka--${each.value}--\")"
  }
}

resource "google_project_iam_member" "tenant_planka_key_viewer" {
  for_each = local.planka_persona_tenants

  project = var.project_id
  role    = "roles/secretmanager.viewer"
  member  = google_service_account.tenant[each.value].member

  condition {
    title       = "axle-tenant-${each.value}-planka-persona-keys-list"
    description = "Only int--planka--${each.value}--* secrets: version listing for idempotent minting, no payload access."
    expression  = "resource.name.startsWith(\"${local.secret_prefix}int--planka--${each.value}--\")"
  }
}

# Planka identities hook tenant-key guard: Planka 2.1 holds one API key per user, so the hook reads
# the tenant integration key int--planka--<slug>--API_KEY (the one mcp-planka uses for tenant calls),
# asks Planka whose it is and never mints a persona key for that user (it would replace the tenant
# key). Payload access on exactly that one secret for the same GSAs that write the persona keys;
# nothing else under the prefix becomes readable.
resource "google_project_iam_member" "tenant_planka_tenant_key_reader" {
  for_each = local.planka_persona_tenants

  project = var.project_id
  role    = "roles/secretmanager.secretAccessor"
  member  = google_service_account.tenant[each.value].member

  condition {
    title       = "axle-tenant-${each.value}-planka-tenant-key-read"
    description = "Only int--planka--${each.value}--API_KEY (identities hook: never mint for the tenant key's Planka user)."
    expression  = "resource.name == \"${local.secret_prefix}int--planka--${each.value}--API_KEY\" || resource.name.startsWith(\"${local.secret_prefix}int--planka--${each.value}--API_KEY/\")"
  }
}

resource "google_project_iam_member" "hub_planka_tenant_key_reader" {
  # The identities hook and the human-admins hook (apiKeys) both read this one payload so they
  # never mint a second key for the Planka user that owns the sweep credential.
  count = length(var.hub_planka_personas) > 0 || length(var.hub_planka_human_keys) > 0 ? 1 : 0

  project = var.project_id
  role    = "roles/secretmanager.secretAccessor"
  member  = google_service_account.hub_gateway.member

  condition {
    title       = "axle-hub-gateway-planka-tenant-key-read"
    description = "Only int--planka--hub--API_KEY (hooks: never mint for the hub key's Planka user)."
    expression  = "resource.name == \"${local.secret_prefix}int--planka--hub--API_KEY\" || resource.name.startsWith(\"${local.secret_prefix}int--planka--hub--API_KEY/\")"
  }
}

# Hub Planka human API keys (docs/runbooks/axle-mcp-hub-planka.md, Terraform hub_planka_human_keys).
# The human-admins hook, when humanAdmins.apiKeys is later turned on, runs as KSA hub/gateway
# (Workload Identity hub-gateway@). It lists versions, then adds one, on
# int--planka--hub--HUMAN_<LOCAL>_<HASH>_API_KEY only. secretVersionAdder does not include
# versions.list, so the hook also gets viewer, the same pair as the persona-key grants above.
# Payload access stays with mcp-planka@. Off while hub_planka_human_keys is empty. This does not
# enable the chart flags.
resource "google_project_iam_member" "hub_planka_human_key_writer" {
  count = length(var.hub_planka_human_keys) > 0 ? 1 : 0

  project = var.project_id
  role    = "roles/secretmanager.secretVersionAdder"
  member  = google_service_account.hub_gateway.member

  condition {
    title       = "axle-hub-gateway-planka-human-keys-add"
    description = "Only int--planka--hub--HUMAN_* secrets (human-admins hook mints hub admin Planka keys)."
    expression  = "resource.name.startsWith(\"${local.secret_prefix}int--planka--hub--HUMAN_\")"
  }
}

resource "google_project_iam_member" "hub_planka_human_key_viewer" {
  count = length(var.hub_planka_human_keys) > 0 ? 1 : 0

  project = var.project_id
  role    = "roles/secretmanager.viewer"
  member  = google_service_account.hub_gateway.member

  condition {
    title       = "axle-hub-gateway-planka-human-keys-list"
    description = "Only int--planka--hub--HUMAN_* secrets: version listing for idempotent minting, no payload access."
    expression  = "resource.name.startsWith(\"${local.secret_prefix}int--planka--hub--HUMAN_\")"
  }
}

resource "google_project_iam_member" "mcp_planka_human_keys" {
  count = length(var.hub_planka_human_keys) > 0 && contains(var.mcp_servers, "planka") ? 1 : 0

  project = var.project_id
  role    = "roles/secretmanager.secretAccessor"
  member  = google_service_account.mcp["planka"].member

  condition {
    title       = "axle-mcp-planka-hub-human-keys"
    description = "Only int--planka--hub--HUMAN_* secrets (mcp-planka reads the hub admin's Planka key)."
    expression  = "resource.name.startsWith(\"${local.secret_prefix}int--planka--hub--HUMAN_\")"
  }
}

check "hub_planka_human_keys_need_mcp_planka" {
  assert {
    condition     = length(var.hub_planka_human_keys) == 0 || contains(var.mcp_servers, "planka")
    error_message = "hub_planka_human_keys requires mcp_servers to include planka so mcp-planka@ can read int--planka--hub--HUMAN_*."
  }
}

# Planka private projects (modules/planka projects.items private: true): the projects hook reads the
# key of each listed owner persona and acts as it, because Planka 2.1 lets only a private project's
# owner create it, add boards and add members. Payload access on exactly those keys, nothing else
# under the prefix; the other persona keys stay readable by the mcp-planka GSA only.
locals {
  planka_private_owner_secrets = {
    for slug, personas in var.tenant_planka_private_owners :
    slug => sort(distinct([for p in personas : "${local.secret_prefix}int--planka--${slug}--${upper(replace(p, "-", "_"))}_API_KEY"]))
    if contains(var.tenant_slugs, slug) && length(personas) > 0
  }
}

resource "google_project_iam_member" "tenant_planka_private_owner_keys" {
  for_each = local.planka_private_owner_secrets

  project = var.project_id
  role    = "roles/secretmanager.secretAccessor"
  member  = google_service_account.tenant[each.key].member

  condition {
    title       = "axle-tenant-${each.key}-planka-private-owner-keys"
    description = "Only the Planka keys of the owner personas of private projects (module projects hook)."
    expression  = join(" || ", [for n in each.value : "resource.name == \"${n}\" || resource.name.startsWith(\"${n}/\")"])
  }
}

# Tenant SA: tenant--<slug>--* only (PRD T5).
resource "google_project_iam_member" "tenant_secrets" {
  for_each = toset(var.tenant_slugs)

  project = var.project_id
  role    = "roles/secretmanager.secretAccessor"
  member  = google_service_account.tenant[each.value].member

  condition {
    title       = "axle-tenant-${each.value}-secret-prefix"
    description = "Only tenant--${each.value}--* secrets."
    expression  = local.tenant_secret_condition[each.value]
  }
}

# ---------------------------------------------------------------------------
# Storage grants
# ---------------------------------------------------------------------------

# Tenant SA: object admin on its own buckets only (bucket-level IAM).
resource "google_storage_bucket_iam_member" "tenant_buckets" {
  for_each = local.tenant_bucket_grants

  bucket = each.value.bucket
  role   = "roles/storage.objectAdmin"
  member = google_service_account.tenant[each.value.slug].member
}

# mail-inbound: create objects (inbound-mail/<id>/<file>) in every tenant docs bucket, nothing else
# (no read, no delete; the docs module and RAG indexer read them with the tenant identity).
resource "google_storage_bucket_iam_member" "mail_inbound_docs_buckets" {
  for_each = { for k, g in local.tenant_bucket_grants : k => g if endswith(k, "/docs") }

  bucket = each.value.bucket
  role   = "roles/storage.objectCreator"
  member = google_service_account.mail_inbound.member
}

# Hub gateway: hub audit/backups buckets.
resource "google_storage_bucket_iam_member" "hub_gateway_buckets" {
  for_each = toset(var.hub_gateway_bucket_names)

  bucket = each.value
  role   = "roles/storage.objectAdmin"
  member = google_service_account.hub_gateway.member
}

resource "google_storage_bucket_iam_member" "hub_pulse_buckets" {
  for_each = toset(var.hub_pulse_bucket_names)

  bucket = each.value
  role   = "roles/storage.objectAdmin"
  member = google_service_account.hub_pulse.member
}

# Hub chat backup: create objects (chat/<hub slug>/<timestamp>.sql.gz and the
# .sha256 sidecar) in the chat-backups bucket, nothing else. No read and no
# delete: the backup Job verifies its dump before the upload (it cannot read the
# bucket back), and the bucket's 365-day retention policy is what protects the
# written objects.
resource "google_storage_bucket_iam_member" "hub_chat_backup_buckets" {
  for_each = toset(var.hub_chat_backup_bucket_names)

  bucket = each.value
  role   = "roles/storage.objectCreator"
  member = google_service_account.hub_chat_backup.member
}

# Control API: manage IAM and objects on tenant buckets, scoped by name prefix.
# TODO(storage): bucket *creation* is checked on the project and cannot be
# conditioned on the bucket name; tenant buckets are therefore created by
# Terraform (adding a slug to tenant_slugs), not by the Control API. Revisit
# if plan 4.4 "GCS admin for creation" must hold literally.
resource "google_project_iam_member" "control_api_tenant_buckets" {
  project = var.project_id
  role    = "roles/storage.admin"
  member  = google_service_account.control_api.member

  condition {
    title       = "axle-control-api-tenant-buckets"
    description = "Only buckets named ${var.bucket_prefix}-* excluding hub buckets."
    expression  = "resource.type == \"storage.googleapis.com/Bucket\" && resource.name.startsWith(\"projects/_/buckets/${var.bucket_prefix}-\") && !resource.name.startsWith(\"projects/_/buckets/${var.bucket_prefix}-hub-\")"
  }
}

# Control API: write the per-tenant append-only audit stream (PRD 12.4) into
# <bucket_prefix>-<slug>-audit. Object operations are evaluated against the
# Object resource type, which the bucket-scoped grant above does not cover
# (verified live 2026-09-20: 403 on objects.create). objectCreator only: the
# stream is append-only, so no delete/overwrite even for the Control API. The hub is a tenant of
# the Control API too (Phase 6: hub-agent tokens, runners, reviews), so its audit bucket is included.
resource "google_project_iam_member" "control_api_tenant_audit_objects" {
  project = var.project_id
  role    = "roles/storage.objectCreator"
  member  = google_service_account.control_api.member

  condition {
    title       = "axle-control-api-tenant-audit-objects"
    description = "Objects in buckets named ${var.bucket_prefix}-*-audit (tenants and the hub tenant)."
    expression  = "resource.type == \"storage.googleapis.com/Object\" && resource.name.startsWith(\"projects/_/buckets/${var.bucket_prefix}-\") && resource.name.extract(\"projects/_/buckets/{bucket}/objects/\").endsWith(\"-audit\")"
  }
}

# Control API: read the site module's website/** objects (dev and prod .manifest.json, the content CI .source.json
# snapshots, release.json) in each tenant docs bucket for the site-review read model (Pulse Website review plan
# 2.2, WR04; WR-D3: the Control API reads, the builder gets no new credential). objectViewer on objects under
# website/ only (IAM condition on the object name); nothing else in the docs bucket (documents/, site/,
# inbound-mail/) and no list. Requires uniform bucket-level access, which every tenant bucket has.
resource "google_storage_bucket_iam_member" "control_api_tenant_website_objects" {
  for_each = { for k, g in local.tenant_bucket_grants : k => g if endswith(k, "/docs") }

  bucket = each.value.bucket
  role   = "roles/storage.objectViewer"
  member = google_service_account.control_api.member

  condition {
    title       = "axle-control-api-website-objects"
    description = "Objects under website/ in ${each.value.bucket} (site-review read model)."
    expression  = "resource.name.startsWith(\"projects/_/buckets/${each.value.bucket}/objects/website/\")"
  }
}

# Control API: PageForge 2.0 CRUD/CAS + prefix-scoped listing strictly under pageforge/
# in each tenant docs bucket (issue #2632). Using a GCS managed folder scopes both object
# operations and storage.objects.list (with prefix=pageforge/...) exclusively to pageforge/,
# leaving documents/, site/, inbound-mail/, and bucket-root listing unreachable.
resource "google_storage_managed_folder" "control_api_tenant_pageforge" {
  for_each = { for k, g in local.tenant_bucket_grants : k => g if endswith(k, "/docs") }

  bucket = each.value.bucket
  name   = "pageforge/"
}

resource "google_storage_managed_folder_iam_member" "control_api_tenant_pageforge_objects" {
  for_each = { for k, g in local.tenant_bucket_grants : k => g if endswith(k, "/docs") }

  bucket         = google_storage_managed_folder.control_api_tenant_pageforge[each.key].bucket
  managed_folder = google_storage_managed_folder.control_api_tenant_pageforge[each.key].name
  role           = "roles/storage.objectUser"
  member         = google_service_account.control_api.member
}

# ---------------------------------------------------------------------------
# Signing: Cloud Build signs with the KMS key and attaches attestations
# ---------------------------------------------------------------------------

resource "google_kms_crypto_key_iam_member" "cloud_build_signer" {
  for_each = var.enable_signing_grants ? toset(["roles/cloudkms.signerVerifier", "roles/cloudkms.viewer"]) : toset([])

  crypto_key_id = var.signing_key_id
  role          = each.value
  member        = google_service_account.cloud_build.member
}

resource "google_container_analysis_note_iam_member" "cloud_build_attacher" {
  count = var.attestation_note_name == null ? 0 : 1

  project = var.project_id
  note    = var.attestation_note_name
  role    = "roles/containeranalysis.notes.attacher"
  member  = google_service_account.cloud_build.member
}

# ---------------------------------------------------------------------------
# Impersonation: who may act as terraform@ (operators, Cloud Build)
# ---------------------------------------------------------------------------

resource "google_service_account_iam_member" "terraform_impersonators" {
  for_each = toset(var.terraform_impersonators)

  service_account_id = google_service_account.terraform.name
  role               = "roles/iam.serviceAccountTokenCreator"
  member             = each.value
}

# Cloud Build runs Terraform applies as terraform@ (plan 4.5).
resource "google_service_account_iam_member" "cloud_build_uses_terraform" {
  service_account_id = google_service_account.terraform.name
  role               = "roles/iam.serviceAccountUser"
  member             = google_service_account.cloud_build.member
}

# ---------------------------------------------------------------------------
# GitHub Actions -> Workload Identity Federation (enabled when github_repository_owner is set).
# Each service account below binds its own narrow principal set; none binds the whole owner.
# ---------------------------------------------------------------------------

resource "google_iam_workload_identity_pool" "github" {
  count = var.github_repository_owner == null ? 0 : 1

  project                   = var.project_id
  workload_identity_pool_id = "github-actions"
  display_name              = "GitHub Actions"
  description               = "OIDC federation for GitHub Actions in ${var.github_repository_owner}."
}

resource "google_iam_workload_identity_pool_provider" "github" {
  count = var.github_repository_owner == null ? 0 : 1

  project                            = var.project_id
  workload_identity_pool_id          = google_iam_workload_identity_pool.github[0].workload_identity_pool_id
  workload_identity_pool_provider_id = "github-oidc"
  display_name                       = "GitHub OIDC"

  # terraform_ci_attribute_mapping is empty unless terraform_runner_workflows is set, so this
  # provider is unchanged while Terraform CI is off (terraform_ci.tf).
  attribute_mapping = merge({
    "google.subject"             = "assertion.sub"
    "attribute.repository"       = "assertion.repository"
    "attribute.repository_owner" = "assertion.repository_owner"
    "attribute.ref"              = "assertion.ref"
    # BP02 (ADR-008 (3) amendment 2026-09-25): "allowed" only for a job of a listed image-publishing workflow file
    # running at refs/heads/main. job_workflow_ref names the workflow file that defines the job, so a workflow on
    # another branch, in another repository or in another file never matches; has() keeps tokens without the
    # claim exchangeable for the other bindings of this pool.
    "attribute.image_publisher" = length(var.image_publisher_workflows) == 0 ? "'denied'" : "has(assertion.job_workflow_ref) && assertion.ref == 'refs/heads/main' && assertion.job_workflow_ref in [${join(", ", [for w in var.image_publisher_workflows : "'${w}@refs/heads/main'"])}] ? 'allowed' : 'denied'"
  }, local.terraform_ci_attribute_mapping)

  attribute_condition = "assertion.repository_owner == \"${var.github_repository_owner}\""

  oidc {
    issuer_uri = "https://token.actions.githubusercontent.com"
  }
}

# No GitHub workflow federates into cloud-build@ (2026-09-25). The former binding `github_cloud_build` granted
# workloadIdentityUser on cloud-build@ to every workflow of every repository of the owner, on any branch; with
# cloud-build@ holding the cosign signer and serviceAccountUser on terraform@, that was Terraform-level reach for
# any workflow file pushed anywhere in the org. Nothing used it (content repos use content-publisher@). Image
# publishing federates into a dedicated identity bound to one workflow at main (ADR-008 (3) amendment, card BP02).
removed {
  from = google_service_account_iam_member.github_cloud_build

  lifecycle {
    destroy = true
  }
}

# ---------------------------------------------------------------------------
# Tenant content publisher (PRD 22.1, 13.1 "<slug>-content" repos)
#
# GitHub Actions in <owner>/<slug>-content publish brand kits, dashboards and
# kiosk bundles to that tenant's dashboards and docs buckets. cloud-build@ must
# not hold tenant bucket rights (it builds and signs images), so the content
# repos federate into a dedicated account that holds objectAdmin on exactly the
# tenant dashboards/docs buckets. The WIF binding is per repository
# (attribute.repository == <owner>/<slug>-content), not per owner.
# ---------------------------------------------------------------------------

locals {
  content_publisher_purposes = ["dashboards", "docs"]
  content_publisher_bucket_grants = var.github_repository_owner == null ? {} : {
    for pair in flatten([
      for slug in var.tenant_slugs : [
        for purpose in local.content_publisher_purposes : {
          key    = "${slug}/${purpose}"
          bucket = lookup(lookup(var.tenant_bucket_names, slug, {}), purpose, null)
        }
      ]
    ]) : pair.key => pair.bucket if pair.bucket != null
  }
}

# Per-tenant publisher identities (docs/runbooks/content-publisher-identities.md). content_publisher_isolation:
#   shared     (default) only the shared content-publisher@ account, exactly as before.
#   dual       adds cp-<slug>@ per tenant and docs-publisher@ for the extra repositories/buckets, beside the shared
#              account, so each content repository can move to its own identity without a publishing outage.
#   per_tenant keeps the per-tenant identities and removes every binding of the shared account (the account itself
#              stays, so a rollback to dual restores its bindings without recreating it).
locals {
  content_publisher_shared_bound = var.github_repository_owner != null && var.content_publisher_isolation != "per_tenant"
  content_publisher_split        = var.github_repository_owner != null && var.content_publisher_isolation != "shared"
  content_publisher_tenant_slugs = local.content_publisher_split ? toset(var.tenant_slugs) : toset([])
  content_publisher_tenant_bucket_grants = local.content_publisher_split ? {
    for key, bucket in local.content_publisher_bucket_grants : key => {
      slug   = split("/", key)[0]
      bucket = bucket
    }
  } : {}
  content_docs_publisher_enabled = local.content_publisher_split && (
    length(var.content_publisher_extra_repositories) > 0 || length(var.content_publisher_extra_buckets) > 0
  )
}

resource "google_service_account" "content_publisher" {
  count = var.github_repository_owner == null ? 0 : 1

  project      = var.project_id
  account_id   = "content-publisher"
  display_name = "Axle tenant content publisher"
  description  = "GitHub Actions of <owner>/<slug>-content repositories (Workload Identity Federation). Object admin on tenant dashboards and docs buckets only; no project-level roles."
}

resource "google_service_account_iam_member" "github_content_publisher" {
  for_each = local.content_publisher_shared_bound ? toset(var.tenant_slugs) : toset([])

  service_account_id = google_service_account.content_publisher[0].name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.github[0].name}/attribute.repository/${var.github_repository_owner}/${each.value}-content"
}

resource "google_storage_bucket_iam_member" "content_publisher_buckets" {
  for_each = local.content_publisher_shared_bound ? local.content_publisher_bucket_grants : {}

  bucket = each.value
  role   = "roles/storage.objectAdmin"
  member = google_service_account.content_publisher[0].member
}

# Product wiki (axle docs/status/2026-09-21-product-wiki.md): the docs repository's GitHub Actions
# publish wiki/** into documents/product-wiki/ of the Brightwire (internal tenant) docs bucket and the
# hub docs bucket with the same identity and the same per-repository binding shape.
resource "google_service_account_iam_member" "github_content_publisher_extra" {
  for_each = local.content_publisher_shared_bound ? toset(var.content_publisher_extra_repositories) : toset([])

  service_account_id = google_service_account.content_publisher[0].name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.github[0].name}/attribute.repository/${var.github_repository_owner}/${each.value}"
}

resource "google_storage_bucket_iam_member" "content_publisher_extra_buckets" {
  for_each = local.content_publisher_shared_bound ? toset(var.content_publisher_extra_buckets) : toset([])

  bucket = each.value
  role   = "roles/storage.objectAdmin"
  member = google_service_account.content_publisher[0].member
}

# Per-tenant content publishers: cp-<slug>@ is federated only to <owner>/<slug>-content and holds objectAdmin
# only on that tenant's dashboards and docs buckets.
resource "google_service_account" "content_publisher_tenant" {
  for_each = local.content_publisher_tenant_slugs

  project      = var.project_id
  account_id   = "cp-${each.value}"
  display_name = "Axle content publisher (${each.value})"
  description  = "GitHub Actions of <owner>/${each.value}-content (Workload Identity Federation). Object admin on that tenant's dashboards and docs buckets only; no project-level roles."

  lifecycle {
    precondition {
      condition     = can(regex("[a-z0-9]$", each.value))
      error_message = "Per-tenant publisher account ids are cp-<slug>; the slug must not end with a hyphen."
    }
  }
}

resource "google_service_account_iam_member" "github_content_publisher_tenant" {
  for_each = local.content_publisher_tenant_slugs

  service_account_id = google_service_account.content_publisher_tenant[each.value].name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.github[0].name}/attribute.repository/${var.github_repository_owner}/${each.value}-content"
}

resource "google_storage_bucket_iam_member" "content_publisher_tenant_buckets" {
  for_each = local.content_publisher_tenant_bucket_grants

  bucket = each.value.bucket
  role   = "roles/storage.objectAdmin"
  member = google_service_account.content_publisher_tenant[each.value.slug].member
}

# Hub and docs repositories (content_publisher_extra_repositories) publish with docs-publisher@, which holds
# objectAdmin only on content_publisher_extra_buckets.
resource "google_service_account" "content_docs_publisher" {
  count = local.content_docs_publisher_enabled ? 1 : 0

  project      = var.project_id
  account_id   = "docs-publisher"
  display_name = "Axle hub and docs content publisher"
  description  = "GitHub Actions of the repositories in content_publisher_extra_repositories (Workload Identity Federation). Object admin on content_publisher_extra_buckets only; no project-level roles."
}

resource "google_service_account_iam_member" "github_content_docs_publisher" {
  for_each = local.content_docs_publisher_enabled ? toset(var.content_publisher_extra_repositories) : toset([])

  service_account_id = google_service_account.content_docs_publisher[0].name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.github[0].name}/attribute.repository/${var.github_repository_owner}/${each.value}"
}

resource "google_storage_bucket_iam_member" "content_docs_publisher_buckets" {
  for_each = local.content_docs_publisher_enabled ? toset(var.content_publisher_extra_buckets) : toset([])

  bucket = each.value
  role   = "roles/storage.objectAdmin"
  member = google_service_account.content_docs_publisher[0].member
}

# ---------------------------------------------------------------------------
# Opt-in read-only cloud cost reporting (GET /api/fleet/cloud-cost)
# ---------------------------------------------------------------------------

resource "google_project_iam_member" "control_api_bigquery_job_user" {
  count = length(var.control_api_billing_export_datasets) > 0 ? 1 : 0

  project = var.project_id
  role    = "roles/bigquery.jobUser"
  member  = google_service_account.control_api.member
}

resource "google_bigquery_dataset_iam_member" "control_api_billing_export_viewer" {
  for_each = {
    for d in var.control_api_billing_export_datasets :
    "${d.project_id}.${d.dataset_id}" => d
  }

  project    = each.value.project_id
  dataset_id = each.value.dataset_id
  role       = "roles/bigquery.dataViewer"
  member     = google_service_account.control_api.member
}

# ---------------------------------------------------------------------------
# Opt-in read-only cloud power inventory (GET /api/fleet/cloud-power)
# ---------------------------------------------------------------------------

# Permissions are get/list only. No update, stop, start, patch, restart, or delete.
resource "google_project_iam_custom_role" "control_api_power_reader" {
  count = var.control_api_power_reader_enabled ? 1 : 0

  project     = var.project_id
  role_id     = "axleControlApiPowerReader"
  title       = "Axle Control API cloud power reader"
  description = "Read Cloud SQL instances, Compute Engine instances, and GKE clusters for the cloud power inventory. No update, stop, start, patch, restart, or delete."
  permissions = [
    "cloudsql.instances.get",
    "cloudsql.instances.list",
    "compute.instances.get",
    "compute.instances.list",
    "container.clusters.get",
    "container.clusters.list",
  ]
}

resource "google_project_iam_member" "control_api_power_reader" {
  count = var.control_api_power_reader_enabled ? 1 : 0

  project = var.project_id
  role    = google_project_iam_custom_role.control_api_power_reader[0].id
  member  = google_service_account.control_api.member
}
