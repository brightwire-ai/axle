# Workload identities (implementation plan 4.4, ported): one user-assigned
# managed identity per workload, federated to its Kubernetes service account
# through the AKS OIDC issuer, plus two GitHub Actions identities.
#
# Scoping (PRD D6): platform vault for platform readers, each tenant's vault and
# containers for that tenant's workloads only, container-scoped blob roles. No
# identity gets Owner, User Access Administrator or subscription-wide roles.
#
# Azure rejects concurrent writes of federated credentials on one identity. Each
# workload identity has exactly one; the GitHub identities can carry several, so
# if an apply fails with a concurrency error on them, re-run it.

locals {
  ns = var.namespaces

  # key -> { namespace, ksa, rg, plane, tenant }
  platform_workloads = merge(
    {
      "control-api"               = { namespace = local.ns.platform, ksa = "control-api" }
      "llm-proxy"                 = { namespace = local.ns.platform, ksa = "llm-proxy" }
      "governed-gateway"          = { namespace = local.ns.platform, ksa = "governed-gateway" }
      "mail-inbound"              = { namespace = local.ns.platform, ksa = "mail-inbound" }
      "external-secrets"          = { namespace = local.ns.external_secrets, ksa = "external-secrets" }
      "argocd-registry-refresher" = { namespace = local.ns.argocd, ksa = "argocd-registry-refresher" }
      "runner"                    = { namespace = local.ns.runners, ksa = "runner" }
      "hub-gateway"               = { namespace = local.ns.hub, ksa = "gateway" }
      "hub-sidecar"               = { namespace = local.ns.hub, ksa = "sidecar" }
      "hub-pulse"                 = { namespace = local.ns.hub, ksa = "pulse" }
      # Hub boards (module-planka in the hub, plan unit A1c): the module KSA (server, backup and restore hooks) and the
      # writer KSA of the hooks that mint int--planka--hub--* keys (identities.serviceAccount).
      "hub-boards"         = { namespace = local.ns.hub, ksa = "module-planka" }
      "hub-boards-secrets" = { namespace = local.ns.hub, ksa = "hub-boards-secrets" }
    },
    var.cert_manager_enabled ? { "cert-manager" = { namespace = local.ns.cert_manager, ksa = "cert-manager" } } : {},
    var.alb_controller_enabled ? { "alb-controller" = { namespace = local.ns.alb_controller, ksa = "alb-controller-sa" } } : {},
    { for m in var.mcp_servers : "mcp-${m}" => { namespace = local.ns.platform, ksa = "mcp-${m}" } },
  )

  # Per tenant: sidecar, pulse, the tenant SecretStore's service account and one per module.
  tenant_workload_ksas = concat(["sidecar", "pulse", "external-secrets"], [for m in var.tenant_module_names : "module-${m}"])

  tenant_workloads = merge([
    for s in var.tenant_slugs : {
      for k in local.tenant_workload_ksas : "${s}/${k}" => {
        tenant    = s
        namespace = "${var.spoke_namespace_prefix}${s}"
        ksa       = k
      }
    }
  ]...)

  # MCP server x tenant it serves: mcp-<name> reads exactly those tenant vaults (plan unit A1c).
  mcp_tenant_grants = merge([
    for m, slugs in var.mcp_server_tenants : { for s in distinct(slugs) : "${m}/${s}" => { server = m, tenant = s } }
  ]...)

  # Platform identities that read the platform vault. control-api is Secrets Officer instead.
  platform_vault_readers = concat(
    ["llm-proxy", "governed-gateway", "external-secrets"],
    [for m in var.mcp_servers : "mcp-${m}"],
  )

  # Tenant workloads x tenant containers (container-scoped Storage Blob Data Contributor).
  tenant_blob_grants = merge([
    for wk, w in local.tenant_workloads : {
      for purpose, cid in lookup(var.tenant_container_ids, w.tenant, {}) : "${wk}/${purpose}" => {
        workload     = wk
        container_id = cid
      }
    } if w.ksa != "external-secrets"
  ]...)

  hub_blob_grants = merge(
    merge([
      for wk in ["hub-gateway", "hub-sidecar"] : {
        for purpose, cid in var.hub_gateway_container_ids : "${wk}/${purpose}" => { workload = wk, container_id = cid }
      }
    ]...),
    { for purpose, cid in var.hub_pulse_container_ids : "hub-pulse/${purpose}" => { workload = "hub-pulse", container_id = cid } },
    { for purpose, cid in var.hub_gateway_container_ids : "hub-boards/${purpose}" => { workload = "hub-boards", container_id = cid } if purpose == "backups" },
  )

  # Tenants whose Planka hooks mint int--planka--<slug>--* keys into their own vault (plan unit A1c).
  planka_writers = { for k, w in local.tenant_workloads : k => w if w.ksa == "module-planka" }

  github_enabled = var.github_repository_owner != null

  # Workflow-bound identities (one credential per workflow file at one ref) plus content-publisher, the
  # tenant content repositories' publisher (plan unit A3): one credential per repository, bound to the
  # whole repository because a content repo publishes from main, site-preview/<slug> and site-v* tags.
  # Fleet install (plan unit A16): installer runs .github/workflows/install.yml of the fleet repository at main (cluster
  # admin, platform and admin vault secrets, image import); release-importer runs adopt-release.yml (image import
  # only), so the pins PR workflow never holds cluster or vault rights.
  fleet_enabled = local.github_enabled && var.fleet_repository != null
  fleet_workflow = {
    for id, wf in { "installer" = "install.yml", "release-importer" = "adopt-release.yml" } : id => [{
      repository  = var.fleet_repository
      workflow    = wf
      ref         = "refs/heads/main"
      environment = tostring(null)
      subject     = tostring(null)
    }] if local.fleet_enabled
  }

  github_identities = local.github_enabled ? merge({
    "image-publisher"   = var.image_publisher_workflows
    "terraform-ci"      = var.terraform_runner_workflows
    "content-publisher" = []
  }, local.fleet_workflow) : {}

  github_credentials = merge(
    merge([
      for id, wfs in local.github_identities : {
        for w in wfs : "${id}/${w.repository}/${w.workflow}" => {
          identity = id
          name     = substr("gh-${replace(lower("${w.repository}-${trimsuffix(trimsuffix(w.workflow, ".yml"), ".yaml")}"), "/[^a-z0-9-]/", "-")}", 0, 120)
          subject = coalesce(
            w.subject,
            "${lookup(var.github_subject_prefixes, w.repository, "repo:${var.github_repository_owner}/${w.repository}")}:${w.environment != null ? "environment:${w.environment}" : "ref:${w.ref}"}:job_workflow_ref:${var.github_repository_owner}/${w.repository}/.github/workflows/${w.workflow}@${w.ref}",
          )
        }
      }
    ]...),
    local.content_publisher_shared_bound ? {
      for r in var.content_publisher_repositories : "content-publisher/${r}" => {
        identity = "content-publisher"
        name     = substr("gh-${replace(lower(r), "/[^a-z0-9-]/", "-")}", 0, 120)
        subject  = lookup(var.github_subject_prefixes, r, "repo:${var.github_repository_owner}/${r}")
      }
    } : {},
  )

  # content-publisher writes where the content repos publish: each tenant's dashboards (brand kit,
  # dashboards) and docs (site, documents, wiki) containers, and the hub's for the hub content repo.
  content_publisher_blob_grants = local.content_publisher_shared_bound ? merge(
    merge([
      for s, c in var.tenant_container_ids : {
        for purpose in ["dashboards", "docs"] : "${s}/${purpose}" => c[purpose] if contains(keys(c), purpose)
      }
    ]...),
    { for purpose, cid in var.hub_pulse_container_ids : "hub/${purpose}" => cid if purpose == "dashboards" },
    { for purpose, cid in var.hub_gateway_container_ids : "hub/${purpose}" => cid if purpose == "docs" },
  ) : {}
}

# --- Identities -----------------------------------------------------------------

resource "azurerm_user_assigned_identity" "platform" {
  for_each = local.platform_workloads

  name                = "id-${var.name_prefix}-${each.key}"
  location            = var.location
  resource_group_name = var.platform_resource_group_name
  tags                = merge(var.tags, { "axle-plane" = startswith(each.key, "hub-") ? "hub" : "platform", "axle-ksa" = "${each.value.namespace}.${each.value.ksa}" })
}

resource "azurerm_user_assigned_identity" "tenant" {
  for_each = local.tenant_workloads

  name                = "id-${var.name_prefix}-t-${each.value.tenant}-${each.value.ksa}"
  location            = var.location
  resource_group_name = var.tenants_resource_group_name
  tags                = merge(var.tags, { "axle-plane" = "tenant", "axle-tenant" = each.value.tenant, "axle-ksa" = "${each.value.namespace}.${each.value.ksa}" })
}

resource "azurerm_user_assigned_identity" "github" {
  for_each = local.github_identities

  name                = "id-${var.name_prefix}-${each.key}"
  location            = var.location
  resource_group_name = var.platform_resource_group_name
  tags                = merge(var.tags, { "axle-plane" = "platform", "axle-federation" = "github" })
}

# --- Federated credentials ------------------------------------------------------

resource "azurerm_federated_identity_credential" "platform" {
  for_each = local.platform_workloads

  name                      = "aks-${each.value.namespace}-${each.value.ksa}"
  user_assigned_identity_id = azurerm_user_assigned_identity.platform[each.key].id
  issuer                    = var.oidc_issuer_url
  subject                   = "system:serviceaccount:${each.value.namespace}:${each.value.ksa}"
  audience                  = ["api://AzureADTokenExchange"]
}

resource "azurerm_federated_identity_credential" "tenant" {
  for_each = local.tenant_workloads

  name                      = "aks-${each.value.namespace}-${each.value.ksa}"
  user_assigned_identity_id = azurerm_user_assigned_identity.tenant[each.key].id
  issuer                    = var.oidc_issuer_url
  subject                   = "system:serviceaccount:${each.value.namespace}:${each.value.ksa}"
  audience                  = ["api://AzureADTokenExchange"]
}

# GitHub subject: the repository must use the OIDC subject template
# include_claim_keys = ["repo", "context", "job_workflow_ref"] (README), so the
# credential binds one workflow file at one ref, like the GCP attribute condition.
# Content repositories use include_claim_keys = ["repo"] instead (subject
# repo:<owner>/<repo>): the per-repository binding of the GCP content publisher.
resource "azurerm_federated_identity_credential" "github" {
  for_each = local.github_credentials

  name                      = each.value.name
  user_assigned_identity_id = azurerm_user_assigned_identity.github[each.value.identity].id
  issuer                    = "https://token.actions.githubusercontent.com"
  subject                   = each.value.subject
  audience                  = ["api://AzureADTokenExchange"]
}

# --- Key Vault ------------------------------------------------------------------

resource "azurerm_role_assignment" "platform_vault_reader" {
  for_each = toset(local.platform_vault_readers)

  scope                = var.platform_key_vault_id
  role_definition_name = "Key Vault Secrets User"
  principal_id         = azurerm_user_assigned_identity.platform[each.key].principal_id
  principal_type       = "ServicePrincipal"
}

resource "azurerm_role_assignment" "control_api_platform_vault" {
  scope                = var.platform_key_vault_id
  role_definition_name = "Key Vault Secrets Officer"
  principal_id         = azurerm_user_assigned_identity.platform["control-api"].principal_id
  principal_type       = "ServicePrincipal"
}

# The Control API's audit stream (controlApi.audit.bucketTemplate): one object per event in each tenant's audit
# container and, for the hub's own events, the hub audit container. The containers are WORM, so the role can create
# objects but not change or delete them. Without it every audit object write failed (U17).
resource "azurerm_role_assignment" "control_api_audit" {
  for_each = merge(
    { for s, c in var.tenant_container_ids : s => c["audit"] if contains(keys(c), "audit") },
    contains(keys(var.hub_gateway_container_ids), "audit") ? { hub = var.hub_gateway_container_ids["audit"] } : {},
  )

  scope                = each.value
  role_definition_name = "Storage Blob Data Contributor"
  principal_id         = azurerm_user_assigned_identity.platform["control-api"].principal_id
  principal_type       = "ServicePrincipal"
}

# Site review reads website objects in each tenant's docs container (tenants_site_review). Audit uses
# Contributor on the audit containers above; this is read-only and only the docs container. Adding the
# role does not change or remove an existing assignment.
resource "azurerm_role_assignment" "control_api_docs" {
  for_each = { for s, c in var.tenant_container_ids : s => c["docs"] if contains(keys(c), "docs") }

  scope                = each.value
  role_definition_name = "Storage Blob Data Reader"
  principal_id         = azurerm_user_assigned_identity.platform["control-api"].principal_id
  principal_type       = "ServicePrincipal"
}

resource "azurerm_role_assignment" "control_api_tenant_vault" {
  for_each = var.tenant_key_vault_ids

  scope                = each.value
  role_definition_name = "Key Vault Secrets Officer"
  principal_id         = azurerm_user_assigned_identity.platform["control-api"].principal_id
  principal_type       = "ServicePrincipal"
}

resource "azurerm_role_assignment" "tenant_vault_reader" {
  for_each = local.tenant_workloads

  scope                = var.tenant_key_vault_ids[each.value.tenant]
  role_definition_name = "Key Vault Secrets User"
  principal_id         = azurerm_user_assigned_identity.tenant[each.key].principal_id
  principal_type       = "ServicePrincipal"
}

# Planka persona and human keys (module-planka identities, projects and human-admins hooks; plan unit A1c). A tenant's
# module identity writes int--planka--<KEY> into its own vault (it already reads that whole vault). The hub's keys
# (int--planka--hub--*) live in the platform vault: only hub-boards-secrets, the KSA of those hooks, writes there;
# the Planka server (hub-boards) and the hub gateway hold no vault write.
resource "azurerm_role_assignment" "planka_tenant_vault_writer" {
  for_each = local.planka_writers

  scope                = var.tenant_key_vault_ids[each.value.tenant]
  role_definition_name = "Key Vault Secrets Officer"
  principal_id         = azurerm_user_assigned_identity.tenant[each.key].principal_id
  principal_type       = "ServicePrincipal"
}

resource "azurerm_role_assignment" "hub_boards_platform_vault_writer" {
  scope                = var.platform_key_vault_id
  role_definition_name = "Key Vault Secrets Officer"
  principal_id         = azurerm_user_assigned_identity.platform["hub-boards-secrets"].principal_id
  principal_type       = "ServicePrincipal"
}

# Each MCP server reads the integration credentials (int--<name>--<KEY>) of the tenants it serves from their vaults:
# one SecretStore per (server, tenant) as KSA platform/mcp-<name> (axle-hub mcp/servers.yaml; plan unit A1c).
# Vault-scoped, so the server can read every secret of those tenants' vaults, and only of those.
resource "azurerm_role_assignment" "mcp_tenant_vault" {
  for_each = local.mcp_tenant_grants

  scope                = lookup(var.tenant_key_vault_ids, each.value.tenant, null)
  role_definition_name = "Key Vault Secrets User"
  principal_id         = azurerm_user_assigned_identity.platform["mcp-${each.value.server}"].principal_id
  principal_type       = "ServicePrincipal"

  lifecycle {
    precondition {
      condition     = contains(keys(var.tenant_key_vault_ids), each.value.tenant)
      error_message = "mcp_server_tenants: tenant ${each.value.tenant} (server ${each.value.server}) has no tenant vault; add it to tenant_slugs."
    }
  }
}

# Hub mail-inbound syncs each tenant's gateway hooks token and sender allowlist from the tenant vault (axle-hub
# mail/inbound.yaml, one SecretStore per tenant as KSA platform/mail-inbound; plan unit A1b). Vault-scoped: the
# identity can read every secret in each tenant vault (no name-prefix RBAC on Key Vault).
resource "azurerm_role_assignment" "mail_inbound_tenant_vault" {
  for_each = var.tenant_key_vault_ids

  scope                = each.value
  role_definition_name = "Key Vault Secrets User"
  principal_id         = azurerm_user_assigned_identity.platform["mail-inbound"].principal_id
  principal_type       = "ServicePrincipal"
}

# --- Blob (container-scoped) ----------------------------------------------------

resource "azurerm_role_assignment" "tenant_blob" {
  for_each = local.tenant_blob_grants

  scope                = each.value.container_id
  role_definition_name = "Storage Blob Data Contributor"
  principal_id         = azurerm_user_assigned_identity.tenant[each.value.workload].principal_id
  principal_type       = "ServicePrincipal"
}

resource "azurerm_role_assignment" "hub_blob" {
  for_each = local.hub_blob_grants

  scope                = each.value.container_id
  role_definition_name = "Storage Blob Data Contributor"
  principal_id         = azurerm_user_assigned_identity.platform[each.value.workload].principal_id
  principal_type       = "ServicePrincipal"
}

# Hub mail-inbound writes inbound attachments into each tenant's docs container.
resource "azurerm_role_assignment" "mail_inbound_docs" {
  for_each = { for s, c in var.tenant_container_ids : s => c["docs"] if contains(keys(c), "docs") }

  scope                = each.value
  role_definition_name = "Storage Blob Data Contributor"
  principal_id         = azurerm_user_assigned_identity.platform["mail-inbound"].principal_id
  principal_type       = "ServicePrincipal"
}

# Tenant content repositories (GitHub Actions, content-publisher) publish into the tenant dashboards
# and docs containers; the hub content repo into the hub's.
resource "azurerm_role_assignment" "content_publisher_blob" {
  for_each = local.content_publisher_blob_grants

  scope                = each.value
  role_definition_name = "Storage Blob Data Contributor"
  principal_id         = azurerm_user_assigned_identity.github["content-publisher"].principal_id
  principal_type       = "ServicePrincipal"
}

# --- Per-tenant content publishers (docs/runbooks/content-publisher-identities.md) -------------------
# content_publisher_isolation:
#   shared     (default) only the shared content-publisher identity, exactly as before.
#   dual       adds id-<prefix>-cp-<slug> per tenant and id-<prefix>-docs-publisher for the hub and docs
#              repositories, beside the shared identity, so each content repository can move to its own
#              identity without a publishing outage.
#   per_tenant keeps the per-tenant identities and removes the shared identity's federated credentials and
#              blob grants (the identity itself stays, so a rollback to dual restores them).
# A content repository named <slug>-content belongs to that tenant; any other repository in
# content_publisher_repositories (the hub content repo, docs repositories) uses docs-publisher.

locals {
  content_publisher_shared_bound = local.github_enabled && var.content_publisher_isolation != "per_tenant"
  content_publisher_split        = local.github_enabled && var.content_publisher_isolation != "shared"

  content_publisher_tenant_slugs = local.content_publisher_split ? toset(var.tenant_slugs) : toset([])

  content_publisher_repo_tenant = {
    for r in var.content_publisher_repositories : r => trimsuffix(r, "-content")
    if endswith(r, "-content") && contains(var.tenant_slugs, trimsuffix(r, "-content"))
  }
  content_docs_publisher_repositories = [
    for r in var.content_publisher_repositories : r if !contains(keys(local.content_publisher_repo_tenant), r)
  ]
  content_docs_publisher_containers = merge(
    { for purpose, cid in var.hub_pulse_container_ids : "hub/${purpose}" => cid if purpose == "dashboards" },
    { for purpose, cid in var.hub_gateway_container_ids : "hub/${purpose}" => cid if purpose == "docs" },
  )
  content_docs_publisher_enabled = local.content_publisher_split && (
    length(local.content_docs_publisher_repositories) > 0 || length(local.content_docs_publisher_containers) > 0
  )

  content_publisher_tenant_credentials = local.content_publisher_split ? {
    for r, slug in local.content_publisher_repo_tenant : "cp-${slug}/${r}" => {
      slug    = slug
      name    = substr("gh-${replace(lower(r), "/[^a-z0-9-]/", "-")}", 0, 120)
      subject = lookup(var.github_subject_prefixes, r, "repo:${var.github_repository_owner}/${r}")
    }
  } : {}
  content_docs_publisher_credentials = local.content_docs_publisher_enabled ? {
    for r in local.content_docs_publisher_repositories : "docs-publisher/${r}" => {
      name    = substr("gh-${replace(lower(r), "/[^a-z0-9-]/", "-")}", 0, 120)
      subject = lookup(var.github_subject_prefixes, r, "repo:${var.github_repository_owner}/${r}")
    }
  } : {}

  content_publisher_tenant_blob_grants = local.content_publisher_split ? merge([
    for s, c in var.tenant_container_ids : {
      for purpose in ["dashboards", "docs"] : "${s}/${purpose}" => { slug = s, container_id = c[purpose] }
      if contains(keys(c), purpose) && contains(var.tenant_slugs, s)
    }
  ]...) : {}
}

resource "azurerm_user_assigned_identity" "content_publisher_tenant" {
  for_each = local.content_publisher_tenant_slugs

  name                = "id-${var.name_prefix}-cp-${each.value}"
  location            = var.location
  resource_group_name = var.platform_resource_group_name
  tags                = merge(var.tags, { "axle-plane" = "tenant", "axle-tenant" = each.value, "axle-federation" = "github" })
}

resource "azurerm_user_assigned_identity" "content_docs_publisher" {
  count = local.content_docs_publisher_enabled ? 1 : 0

  name                = "id-${var.name_prefix}-docs-publisher"
  location            = var.location
  resource_group_name = var.platform_resource_group_name
  tags                = merge(var.tags, { "axle-plane" = "hub", "axle-federation" = "github" })
}

resource "azurerm_federated_identity_credential" "content_publisher_tenant" {
  for_each = local.content_publisher_tenant_credentials

  name                      = each.value.name
  user_assigned_identity_id = azurerm_user_assigned_identity.content_publisher_tenant[each.value.slug].id
  issuer                    = "https://token.actions.githubusercontent.com"
  subject                   = each.value.subject
  audience                  = ["api://AzureADTokenExchange"]
}

resource "azurerm_federated_identity_credential" "content_docs_publisher" {
  for_each = local.content_docs_publisher_credentials

  name                      = each.value.name
  user_assigned_identity_id = azurerm_user_assigned_identity.content_docs_publisher[0].id
  issuer                    = "https://token.actions.githubusercontent.com"
  subject                   = each.value.subject
  audience                  = ["api://AzureADTokenExchange"]
}

resource "azurerm_role_assignment" "content_publisher_tenant_blob" {
  for_each = local.content_publisher_tenant_blob_grants

  scope                = each.value.container_id
  role_definition_name = "Storage Blob Data Contributor"
  principal_id         = azurerm_user_assigned_identity.content_publisher_tenant[each.value.slug].principal_id
  principal_type       = "ServicePrincipal"
}

resource "azurerm_role_assignment" "content_docs_publisher_blob" {
  for_each = local.content_docs_publisher_enabled ? local.content_docs_publisher_containers : {}

  scope                = each.value
  role_definition_name = "Storage Blob Data Contributor"
  principal_id         = azurerm_user_assigned_identity.content_docs_publisher[0].principal_id
  principal_type       = "ServicePrincipal"
}

# --- Registry -------------------------------------------------------------------

resource "azurerm_role_assignment" "kubelet_acr_pull" {
  scope                = var.acr_id
  role_definition_name = "AcrPull"
  principal_id         = var.kubelet_object_id
  principal_type       = "ServicePrincipal"
}

resource "azurerm_role_assignment" "acr_pull" {
  for_each = toset(["runner", "argocd-registry-refresher"])

  scope                = var.acr_id
  role_definition_name = "AcrPull"
  principal_id         = azurerm_user_assigned_identity.platform[each.key].principal_id
  principal_type       = "ServicePrincipal"
}

resource "azurerm_role_assignment" "image_publisher_push" {
  count = local.github_enabled ? 1 : 0

  scope                = var.acr_id
  role_definition_name = "AcrPush"
  principal_id         = azurerm_user_assigned_identity.github["image-publisher"].principal_id
  principal_type       = "ServicePrincipal"
}

# --- Terraform CI ---------------------------------------------------------------
# Contributor cannot create role assignments, so terraform-ci can plan everything
# and apply everything except modules/identities and the vault/AKS grants: those
# applies stay with the Owner identity (README).

resource "azurerm_role_assignment" "terraform_ci" {
  for_each = local.github_enabled ? {
    platform = var.platform_resource_group_id
    data     = var.data_resource_group_id
  } : {}

  scope                = each.value
  role_definition_name = "Contributor"
  principal_id         = azurerm_user_assigned_identity.github["terraform-ci"].principal_id
  principal_type       = "ServicePrincipal"
}

resource "azurerm_role_assignment" "terraform_ci_state" {
  count = local.github_enabled && var.terraform_state_container_id != null ? 1 : 0

  scope                = var.terraform_state_container_id
  role_definition_name = "Storage Blob Data Contributor"
  principal_id         = azurerm_user_assigned_identity.github["terraform-ci"].principal_id
  principal_type       = "ServicePrincipal"
}

# --- Edge controllers -----------------------------------------------------------

resource "azurerm_role_assignment" "cert_manager_dns" {
  count = var.cert_manager_enabled ? 1 : 0

  scope                = var.dns_zone_id
  role_definition_name = "DNS Zone Contributor"
  principal_id         = azurerm_user_assigned_identity.platform["cert-manager"].principal_id
  principal_type       = "ServicePrincipal"
}

resource "azurerm_role_assignment" "alb_controller" {
  for_each = var.alb_controller_enabled ? {
    config = { scope = var.agc_resource_group_id, role = "AppGw for Containers Configuration Manager" }
    subnet = { scope = var.agc_subnet_id, role = "Network Contributor" }
    nodes  = { scope = var.node_resource_group_id, role = "Reader" }
  } : {}

  scope                = each.value.scope
  role_definition_name = each.value.role
  principal_id         = azurerm_user_assigned_identity.platform["alb-controller"].principal_id
  principal_type       = "ServicePrincipal"
}

# --- Fleet install (plan unit A16) ----------------------------------------------
# installer: what fleet-template/.github/workflows/install.yml does, nothing more. Cluster User lists the Entra
# kubeconfig (az aks get-credentials); RBAC Cluster Admin is the Kubernetes data plane (Argo CD, the root Application,
# the platform Job, the CoreDNS restart). Secrets Officer on the platform vault mints the random platform secrets, on
# the admin vault reads the GitHub App entries and on each tenant vault mints the tenant's secrets (tenants step). AcrPush imports the release (tools/release/import-release.sh).

resource "azurerm_role_assignment" "installer_cluster" {
  for_each = local.fleet_enabled ? {
    admin = "Azure Kubernetes Service RBAC Cluster Admin"
    user  = "Azure Kubernetes Service Cluster User Role"
  } : {}

  scope                = var.aks_cluster_id
  role_definition_name = each.value
  principal_id         = azurerm_user_assigned_identity.github["installer"].principal_id
  principal_type       = "ServicePrincipal"

  lifecycle {
    precondition {
      condition     = var.aks_cluster_id != null && var.admin_key_vault_id != null
      error_message = "fleet_repository needs aks_cluster_id and admin_key_vault_id (the installer's scopes)."
    }
  }
}

resource "azurerm_role_assignment" "installer_vaults" {
  # The tenant vaults: the install's tenants step mints each tenant's random secrets there (plan unit A16d).
  for_each = local.fleet_enabled ? merge(
    { platform = var.platform_key_vault_id, admin = var.admin_key_vault_id },
    { for s, id in var.tenant_key_vault_ids : "tenant/${s}" => id },
  ) : {}

  scope                = each.value
  role_definition_name = "Key Vault Secrets Officer"
  principal_id         = azurerm_user_assigned_identity.github["installer"].principal_id
  principal_type       = "ServicePrincipal"
}

# The install's access step (fleet tools/install/access.sh) adds the GitHub runner's /32 to the AKS API allowlist for
# one run and removes it again (U17). No built-in role is narrower than Contributor for that: a cluster update is a
# PUT of the managed cluster, and ARM's linked-access check needs assign on the identities, join on the subnet and
# public IPs and the shared keys of the Log Analytics workspace the cluster references. This role grants exactly those,
# on the cluster and those resources only.
resource "azurerm_role_definition" "installer_aks_access" {
  count = local.fleet_enabled ? 1 : 0

  name        = "axle-${var.name_prefix}-installer-aks-access"
  scope       = regex("^/subscriptions/[^/]+", var.aks_cluster_id)
  description = "Axle install: update the AKS API server authorized IP ranges for the install runner (fleet tools/install/access.sh)."

  permissions {
    actions = [
      "Microsoft.ContainerService/managedClusters/read",
      "Microsoft.ContainerService/managedClusters/write",
      "Microsoft.ManagedIdentity/userAssignedIdentities/read",
      "Microsoft.ManagedIdentity/userAssignedIdentities/assign/action",
      "Microsoft.Network/virtualNetworks/subnets/join/action",
      "Microsoft.Network/publicIPAddresses/join/action",
      # Container insights: the cluster references the Log Analytics workspace, and its update re-puts the
      # ContainerInsights solution there. sharedKeys lets the installer read that workspace's ingestion keys (send
      # logs, not query them); all four are assignable on that workspace only.
      "Microsoft.OperationalInsights/workspaces/sharedKeys/action",
      "Microsoft.OperationalInsights/workspaces/read",
      "Microsoft.OperationsManagement/solutions/read",
      "Microsoft.OperationsManagement/solutions/write",
    ]
  }

  assignable_scopes = concat([var.aks_cluster_id], values(var.aks_linked_scope_ids))
}

resource "azurerm_role_assignment" "installer_aks_access" {
  for_each = local.fleet_enabled ? merge({ cluster = var.aks_cluster_id }, var.aks_linked_scope_ids) : {}

  scope              = each.value
  role_definition_id = azurerm_role_definition.installer_aks_access[0].role_definition_resource_id
  principal_id       = azurerm_user_assigned_identity.github["installer"].principal_id
  principal_type     = "ServicePrincipal"
}

# Read-only cluster access for named principals (the operator seat diagnosing an install, EC C1 REPORT 9): AKS runs
# Azure RBAC for Kubernetes authorization, so this is a data-action role. It reads every Kubernetes object, Argo CD
# Applications and pod logs included, except Secrets; it cannot exec, port-forward or write. Cluster User lists the
# Entra kubeconfig (az aks get-credentials) and grants no Kubernetes rights by itself.
resource "azurerm_role_definition" "cluster_reader" {
  count = length(var.cluster_readers) > 0 ? 1 : 0

  name        = "axle-${var.name_prefix}-cluster-reader"
  scope       = regex("^/subscriptions/[^/]+", var.aks_cluster_id)
  description = "Axle: read every Kubernetes object on the cluster except Secrets (operator diagnosis; cluster_readers)."

  permissions {
    data_actions     = ["Microsoft.ContainerService/managedClusters/*/read"]
    not_data_actions = ["Microsoft.ContainerService/managedClusters/secrets/read"]
  }

  assignable_scopes = [var.aks_cluster_id]

  lifecycle {
    precondition {
      condition     = var.aks_cluster_id != null
      error_message = "cluster_readers needs aks_cluster_id."
    }
  }
}

resource "azurerm_role_assignment" "cluster_reader" {
  for_each = var.cluster_readers

  scope              = var.aks_cluster_id
  role_definition_id = azurerm_role_definition.cluster_reader[0].role_definition_resource_id
  principal_id       = each.value
}

resource "azurerm_role_assignment" "cluster_reader_user" {
  for_each = var.cluster_readers

  scope                = var.aks_cluster_id
  role_definition_name = "Azure Kubernetes Service Cluster User Role"
  principal_id         = each.value
}

resource "azurerm_role_assignment" "installer_vault_network" {
  # The install's access step (fleet tools/install/access.sh) adds the GitHub runner's address to these vaults'
  # firewalls for one run and removes it again: a GitHub-hosted runner has no fixed address (U17). Network rules are
  # control plane, which Key Vault Secrets Officer does not cover. Key Vault Contributor could also switch a vault to
  # access policies; the installer already holds Secrets Officer on exactly these vaults, so it reaches no new secret.
  for_each = azurerm_role_assignment.installer_vaults

  scope                = each.value.scope
  role_definition_name = "Key Vault Contributor"
  principal_id         = azurerm_user_assigned_identity.github["installer"].principal_id
  principal_type       = "ServicePrincipal"
}

resource "azurerm_role_assignment" "fleet_acr_push" {
  for_each = local.fleet_enabled ? toset(["installer", "release-importer"]) : toset([])

  scope                = var.acr_id
  role_definition_name = "AcrPush"
  principal_id         = azurerm_user_assigned_identity.github[each.key].principal_id
  principal_type       = "ServicePrincipal"
}

# A Premium registry with operator_ip_ranges denies every other address, GitHub-hosted runners included (EC, C1). The
# install and adopt-release runs add their runner's address to the registry firewall for the run and remove it again
# (fleet tools/install/access.sh), as they do for the vaults. Network rules are control plane, which AcrPush does not
# cover; this role is registry read and write on this registry only (no listCredentials, no data-plane rights).
resource "azurerm_role_definition" "fleet_registry_network" {
  count = local.fleet_enabled ? 1 : 0

  name        = "axle-${var.name_prefix}-registry-network"
  scope       = regex("^/subscriptions/[^/]+", var.acr_id)
  description = "Axle install and adopt-release: add the GitHub runner's address to the registry firewall for one run (fleet tools/install/access.sh)."

  permissions {
    actions = [
      "Microsoft.ContainerRegistry/registries/read",
      "Microsoft.ContainerRegistry/registries/write",
    ]
  }

  assignable_scopes = [var.acr_id]
}

resource "azurerm_role_assignment" "fleet_registry_network" {
  for_each = local.fleet_enabled ? toset(["installer", "release-importer"]) : toset([])

  scope              = var.acr_id
  role_definition_id = azurerm_role_definition.fleet_registry_network[0].role_definition_resource_id
  principal_id       = azurerm_user_assigned_identity.github[each.key].principal_id
  principal_type     = "ServicePrincipal"
}

resource "azurerm_role_assignment" "installer_reader" {
  for_each = local.fleet_enabled ? var.installer_reader_resource_group_ids : {}

  scope                = each.value
  role_definition_name = "Reader"
  principal_id         = azurerm_user_assigned_identity.github["installer"].principal_id
  principal_type       = "ServicePrincipal"
}

# Opt-in read-only Azure Cost Management Reader for control-api (GET /api/fleet/cloud-cost).
resource "azurerm_role_assignment" "control_api_cost_reader" {
  count = var.control_api_cost_reader_enabled ? 1 : 0

  scope                = var.control_api_cost_reader_scope
  role_definition_name = "Cost Management Reader"
  principal_id         = azurerm_user_assigned_identity.platform["control-api"].principal_id
  principal_type       = "ServicePrincipal"

  lifecycle {
    precondition {
      condition     = var.control_api_cost_reader_scope != null
      error_message = "control_api_cost_reader_enabled requires control_api_cost_reader_scope."
    }
  }
}

# Opt-in read of tagged resources and their power state for GET /api/fleet/cloud-power.
# Actions are read only. This role cannot stop, start, write, or delete.
resource "azurerm_role_definition" "control_api_power_reader" {
  count = var.control_api_power_reader_enabled ? 1 : 0

  name        = "axle-${var.name_prefix}-cloud-power-reader"
  scope       = regex("^/subscriptions/[^/]+", var.control_api_power_reader_scope)
  description = "Read tagged resources and their power state for the cloud power inventory. No stop, start, write, or delete."

  permissions {
    actions = [
      "Microsoft.Resources/subscriptions/resources/read",
      "Microsoft.ContainerService/managedClusters/read",
      "Microsoft.DBforPostgreSQL/flexibleServers/read",
      "Microsoft.DBforMySQL/flexibleServers/read",
    ]
  }

  assignable_scopes = [regex("^/subscriptions/[^/]+", var.control_api_power_reader_scope)]
}

resource "azurerm_role_assignment" "control_api_power_reader" {
  count = var.control_api_power_reader_enabled ? 1 : 0

  scope              = var.control_api_power_reader_scope
  role_definition_id = azurerm_role_definition.control_api_power_reader[0].role_definition_resource_id
  principal_id       = azurerm_user_assigned_identity.platform["control-api"].principal_id
  principal_type     = "ServicePrincipal"

  lifecycle {
    precondition {
      condition     = var.control_api_power_reader_scope != null
      error_message = "control_api_power_reader_enabled requires control_api_power_reader_scope."
    }
  }
}
