variable "name_prefix" {
  description = "Short installation prefix (3-6 lowercase alphanumerics)."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9]{2,5}$", var.name_prefix))
    error_message = "name_prefix must be 3-6 lowercase alphanumerics starting with a letter."
  }
}

variable "location" {
  description = "Azure region."
  type        = string
}

variable "platform_resource_group_name" {
  description = "Resource group for platform, hub and GitHub identities."
  type        = string
}

variable "tenants_resource_group_name" {
  description = "Resource group for per-tenant identities."
  type        = string
}

variable "tags" {
  description = "Tags applied to every identity."
  type        = map(string)
  default     = {}
}

variable "oidc_issuer_url" {
  description = "AKS OIDC issuer URL."
  type        = string
}

variable "namespaces" {
  description = "Kubernetes namespaces of the platform workloads (implementation plan 4.4)."
  type = object({
    platform         = optional(string, "platform")
    hub              = optional(string, "hub")
    argocd           = optional(string, "argocd")
    external_secrets = optional(string, "external-secrets")
    runners          = optional(string, "runners")
    cert_manager     = optional(string, "cert-manager")
    alb_controller   = optional(string, "azure-alb-system")
  })
  default = {}
}

variable "spoke_namespace_prefix" {
  description = "Spoke namespace = prefix + slug."
  type        = string
  default     = "spoke-"
}

variable "mcp_servers" {
  description = "MCP server names; one identity mcp-<name> each (KSA platform/mcp-<name>)."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for m in var.mcp_servers : can(regex("^[a-z][a-z0-9-]{1,30}$", m))])
    error_message = "MCP server names must be lowercase alphanumerics or hyphens."
  }
}

variable "mcp_server_tenants" {
  description = "MCP server -> the tenant slugs it serves (fleet hub values mcp.servers.<name>.tenants, without hub): mcp-<name> gets Key Vault Secrets User on exactly those tenant vaults (its per-tenant SecretStores, axle-hub mcp/servers.yaml)."
  type        = map(list(string))
  default     = {}

  validation {
    condition     = alltrue([for m in keys(var.mcp_server_tenants) : contains(var.mcp_servers, m)])
    error_message = "mcp_server_tenants keys must be listed in mcp_servers."
  }
}

variable "tenant_slugs" {
  description = "Tenant slugs."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for s in var.tenant_slugs : can(regex("^[a-z][a-z0-9-]{1,30}[a-z0-9]$", s))])
    error_message = "Tenant slugs must match ^[a-z][a-z0-9-]{1,30}[a-z0-9]$."
  }
}

variable "tenant_module_names" {
  description = "Opted-in module names; each tenant gets identity module-<name> (KSA spoke-<slug>/module-<name>)."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for m in var.tenant_module_names : can(regex("^[a-z][a-z0-9-]{1,30}$", m))])
    error_message = "Module names must be lowercase alphanumerics or hyphens."
  }
}

# --- Scopes from other modules (maps with static keys so for_each plans before apply) ---

variable "platform_key_vault_id" {
  description = "Platform vault id."
  type        = string
}

variable "tenant_key_vault_ids" {
  description = "Tenant slug -> vault id."
  type        = map(string)
  default     = {}
}

variable "tenant_container_ids" {
  description = "Tenant slug -> purpose -> container id (modules/storage tenant_container_ids)."
  type        = map(map(string))
  default     = {}
}

variable "hub_gateway_container_ids" {
  description = "Purpose -> container id for the hub gateway and hub sidecar (audit, backups, docs)."
  type        = map(string)
  default     = {}
}

variable "hub_pulse_container_ids" {
  description = "Purpose -> container id for hub Pulse (dashboards, datasets)."
  type        = map(string)
  default     = {}
}

variable "acr_id" {
  description = "Container registry id."
  type        = string
}

variable "kubelet_object_id" {
  description = "AKS kubelet identity object id (AcrPull)."
  type        = string
}

variable "platform_resource_group_id" {
  description = "Platform resource group id (terraform-ci Contributor)."
  type        = string
}

variable "data_resource_group_id" {
  description = "Data resource group id (terraform-ci Contributor)."
  type        = string
}

variable "cert_manager_enabled" {
  description = "Create the cert-manager identity with DNS Zone Contributor on dns_zone_id (DNS-01)."
  type        = bool
  default     = true
}

variable "dns_zone_id" {
  description = "Public DNS zone id (cert-manager scope)."
  type        = string
  default     = null
}

variable "alb_controller_enabled" {
  description = "Create the ALB controller identity (edge = agc)."
  type        = bool
  default     = false
}

variable "agc_resource_group_id" {
  description = "Resource group of the Application Gateway for Containers (Configuration Manager scope)."
  type        = string
  default     = null
}

variable "agc_subnet_id" {
  description = "AGC subnet id (Network Contributor scope for the ALB controller)."
  type        = string
  default     = null
}

variable "node_resource_group_id" {
  description = "AKS node resource group id (Reader for the ALB controller)."
  type        = string
  default     = null
}

# --- GitHub OIDC ---------------------------------------------------------------

variable "github_repository_owner" {
  description = "GitHub organisation or user that owns the repositories below. null creates no GitHub identities."
  type        = string
  default     = null
}

variable "github_subject_prefixes" {
  description = "Repository name -> the repo part of its OIDC subject, as `gh api repos/<owner>/<repo>/actions/oidc/customization/sub --jq .sub_claim_prefix` prints it. GitHub repositories created after 2026-07-15 issue immutable subjects (repo:<owner>@<owner id>/<repo>@<repo id>); a repository not listed keeps repo:<owner>/<repo>."
  type        = map(string)
  default     = {}

  validation {
    condition     = alltrue([for r, p in var.github_subject_prefixes : can(regex("^repo:[A-Za-z0-9-]+(@[0-9]+)?/[A-Za-z0-9._-]+(@[0-9]+)?$", p))])
    error_message = "github_subject_prefixes values must be repo:<owner>[@<id>]/<repo>[@<id>] (the sub_claim_prefix GitHub reports)."
  }
}

variable "image_publisher_workflows" {
  description = "Workflows allowed to push images as image-publisher (AcrPush)."
  type = list(object({
    repository  = string
    workflow    = string
    ref         = optional(string, "refs/heads/main")
    environment = optional(string)
    subject     = optional(string)
  }))
  default = []
}

variable "terraform_runner_workflows" {
  description = "Workflows allowed to run Terraform as terraform-ci (Contributor on the platform and data resource groups)."
  type = list(object({
    repository  = string
    workflow    = string
    ref         = optional(string, "refs/heads/main")
    environment = optional(string)
    subject     = optional(string)
  }))
  default = []
}

variable "content_publisher_isolation" {
  description = "Content publisher identity layout (docs/runbooks/content-publisher-identities.md): shared (default) keeps the single content-publisher identity; dual adds one identity per tenant (id-<prefix>-cp-<slug>) and docs-publisher for the hub and docs repositories beside it; per_tenant keeps those and removes the shared identity's federated credentials and blob grants. Changing it is an apply by the installation owner."
  type        = string
  default     = "shared"

  validation {
    condition     = contains(["shared", "dual", "per_tenant"], var.content_publisher_isolation)
    error_message = "content_publisher_isolation must be shared, dual or per_tenant."
  }
}

variable "content_publisher_repositories" {
  description = "Content repositories (<slug>-content, the hub content repo) whose GitHub Actions publish as content-publisher (Storage Blob Data Contributor on the tenant dashboards and docs containers and the hub's). One federated credential per repository, subject repo:<owner>/<repo>."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for r in var.content_publisher_repositories : can(regex("^[A-Za-z0-9._-]{1,100}$", r))])
    error_message = "Content repository names must be GitHub repository names (no owner prefix)."
  }
}

variable "terraform_state_container_id" {
  description = "State container id in the bootstrap account; terraform-ci gets Storage Blob Data Contributor there. null skips the grant."
  type        = string
  default     = null
}

# --- Fleet install (plan unit A16) ---------------------------------------------

variable "fleet_repository" {
  description = "Fleet repository (name under github_repository_owner) whose workflows install and update the hub: identity installer for .github/workflows/install.yml and release-importer for adopt-release.yml, both at refs/heads/main. null creates neither."
  type        = string
  default     = null

  validation {
    condition     = var.fleet_repository == null || can(regex("^[A-Za-z0-9._-]{1,100}$", var.fleet_repository))
    error_message = "fleet_repository must be a GitHub repository name (no owner prefix)."
  }
}

variable "aks_linked_scope_ids" {
  description = "Resources the managed cluster references, by role (control-plane and kubelet identities, nodes subnet, egress public IPs, Log Analytics workspace). With fleet_repository, the installer may assign or join them: ARM checks that for every cluster update (the install's runner address on api_server_authorized_ip_ranges)."
  type        = map(string)
  default     = {}
}

variable "aks_cluster_id" {
  description = "AKS cluster id: installer gets Azure Kubernetes Service RBAC Cluster Admin and Cluster User there. Required with fleet_repository."
  type        = string
  default     = null
}

variable "cluster_readers" {
  description = "Named principals (object ids of a user, group or service principal, for example the operator seat's Terraform identity) that get read-only Kubernetes access on the cluster: every object but Secrets, no exec, port-forward or write. Remove an entry to revoke."
  type        = map(string)
  default     = {}

  validation {
    condition     = alltrue([for id in values(var.cluster_readers) : can(regex("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$", id))])
    error_message = "cluster_readers values must be object ids (GUIDs)."
  }
  validation {
    condition     = alltrue([for k in keys(var.cluster_readers) : can(regex("^[a-z0-9][a-z0-9-]{0,62}$", k))])
    error_message = "cluster_readers keys are short names (lower case, digits, dashes), for example operator-seat."
  }
}

variable "admin_key_vault_id" {
  description = "Admin (break-glass) vault id: installer gets Key Vault Secrets Officer there (GitHub App credentials for the Argo CD repository Secret). Required with fleet_repository."
  type        = string
  default     = null
}

variable "installer_reader_resource_group_ids" {
  description = "Resource group ids (by plane) installer reads (Reader): what the install workflow inspects (cluster, vaults, registry)."
  type        = map(string)
  default     = {}
}

variable "control_api_cost_reader_enabled" {
  description = "Opt-in read-only Azure Cost Management grant for control-api (GET /api/fleet/cloud-cost). When true, grants Cost Management Reader on control_api_cost_reader_scope."
  type        = bool
  default     = false
}

variable "control_api_cost_reader_scope" {
  description = "ARM scope (/subscriptions/<id> or /subscriptions/<id>/resourceGroups/<rg>) where control-api receives Cost Management Reader when control_api_cost_reader_enabled is true."
  type        = string
  default     = null

  validation {
    condition     = var.control_api_cost_reader_scope == null || can(regex("^/subscriptions/[A-Za-z0-9-]{8,64}(/resourceGroups/[A-Za-z0-9._()-]{1,90})?$", var.control_api_cost_reader_scope))
    error_message = "control_api_cost_reader_scope must be /subscriptions/<id> or /subscriptions/<id>/resourceGroups/<rg>."
  }
}

variable "control_api_power_reader_enabled" {
  description = "Opt-in read-only grant for control-api (GET /api/fleet/cloud-power). When true, grants a custom role that can list resources and read power state on control_api_power_reader_scope. Default false. No stop, start, write, or delete."
  type        = bool
  default     = false
}

variable "control_api_power_reader_scope" {
  description = "ARM scope (/subscriptions/<id> or /subscriptions/<id>/resourceGroups/<rg>) where control-api receives the cloud power reader role when control_api_power_reader_enabled is true. The inventory lists the subscription, so use the subscription scope."
  type        = string
  default     = null

  validation {
    condition     = var.control_api_power_reader_scope == null || can(regex("^/subscriptions/[A-Za-z0-9-]{8,64}(/resourceGroups/[A-Za-z0-9._()-]{1,90})?$", var.control_api_power_reader_scope))
    error_message = "control_api_power_reader_scope must be /subscriptions/<id> or /subscriptions/<id>/resourceGroups/<rg>."
  }
}
