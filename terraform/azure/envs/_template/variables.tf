# Every value that names a customer (subscription, tenant, domain, slugs, people)
# is a variable with no default; real values live in the git-ignored
# terraform.tfvars (template: terraform.example.tfvars).

variable "subscription_id" {
  description = "Customer subscription id (GUID) that holds the installation."
  type        = string

  validation {
    condition     = can(regex("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$", var.subscription_id))
    error_message = "subscription_id must be a GUID."
  }
}

variable "tenant_id" {
  description = "Customer Entra tenant id (GUID)."
  type        = string

  validation {
    condition     = can(regex("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$", var.tenant_id))
    error_message = "tenant_id must be a GUID."
  }
}

variable "location" {
  description = "Azure region (PRD D16: East US 2). Confirm every Foundry deployment type and SKU there before the first apply."
  type        = string
  default     = "eastus2"

  validation {
    condition     = can(regex("^[a-z]+[a-z0-9]*$", var.location))
    error_message = "location must be an Azure region name such as eastus2."
  }
}

variable "name_prefix" {
  description = "Installation prefix carried by every resource name (3-6 lowercase alphanumerics, e.g. ax1). Key Vault names are global: use a prefix no other installation uses."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9]{2,5}$", var.name_prefix))
    error_message = "name_prefix must be 3-6 lowercase alphanumerics starting with a letter."
  }
}

variable "profile" {
  description = "Sizing profile (plan 7.1): small (about 700 USD/month at list) or standard (about 1,260); ci-ephemeral is the per-release install test's (plan unit A16), never an installation. This is not the central cost standard; that is cost_profile."
  type        = string
  default     = "standard"

  validation {
    condition     = contains(["small", "standard", "ci-ephemeral"], var.profile)
    error_message = "profile must be small, standard or ci-ephemeral."
  }
}

variable "cost_profile" {
  description = <<-EOT
    Central Azure cost standard (docs/runbooks/azure-cost-standard.md).
    "default" adds nothing: the sizing profile and profile_overrides behave as before, so an
    existing install that leaves this unset has no resource change.
    "small" overlays the opt-in customer shape (AKS Free, 2x Standard_D2as_v6 system,
    2x Standard_D4ads_v6 workers with ephemeral OS disks, no NAT, NGINX Gateway Fabric,
    PostgreSQL Flexible B2s at 32 GiB for a new server, MySQL B1ms, Log Analytics 1 GB/day and
    30-day retention, reduced Container Insights streams). profile_overrides still win field by field.
    An existing server must set profile_overrides.postgres_storage_mb to its live allocated size.
    Do not set profile = "small" as a substitute: that selects the older plan 7.1 shape.
    ci-ephemeral cannot select small; the install test keeps its own floor.
  EOT
  type        = string
  default     = "default"

  validation {
    condition     = contains(["default", "small"], var.cost_profile)
    error_message = "cost_profile must be default or small."
  }

  validation {
    condition     = var.cost_profile != "small" || var.profile != "ci-ephemeral"
    error_message = "cost_profile = small is a customer-install overlay. ci-ephemeral must stay cost_profile = default."
  }
}

variable "profile_overrides" {
  description = "Explicit values that win over the profile defaults in main.tf locals. Unset fields keep the profile value."
  type = object({
    aks_sku_tier                   = optional(string)
    system_node_count              = optional(number)
    system_node_vm_size            = optional(string)
    system_os_disk_type            = optional(string) # unset preserves Managed; SKU support required
    system_os_disk_size_gb         = optional(number) # unset preserves Azure/provider-computed size
    workload_node_count            = optional(number)
    workload_node_vm_size          = optional(string)
    workload_node_zones            = optional(list(string))
    workload_os_disk_type          = optional(string)
    workload_os_disk_size_gb       = optional(number) # unset preserves the AKS module default (128 GiB)
    workload_max_pods              = optional(number) # unset preserves the AKS/provider default
    postgres_sku_name              = optional(string)
    postgres_storage_mb            = optional(number)
    postgres_ha_enabled            = optional(bool)
    mysql_sku_name                 = optional(string)
    acr_sku                        = optional(string)
    private_endpoints_enabled      = optional(bool)
    tenant_azure_api_access        = optional(string) # private-endpoints (storage + vault endpoints) or none
    nat_gateway_enabled            = optional(bool)
    edge_type                      = optional(string)
    basic_logs_enabled             = optional(bool)
    log_daily_quota_gb             = optional(number) # -1 = no cap; ingestion stops for the day once a positive cap is reached
    log_retention_days             = optional(number)
    container_insights_interval    = optional(string)       # 1m-30m; unset = 1m (today's plan). 5m for cost-sensitive installs
    container_insights_cost_preset = optional(string)       # default (all streams) or reduced (drop Perf and ContainerInventory)
    container_insights_streams     = optional(list(string)) # unset = the preset; set = this exact stream list
    public_network_access_enabled  = optional(bool)
    upgrade_surge_enabled          = optional(bool) # true: workload pool upgrades add a surge node (needs one node of spare family quota)
  })
  default = {}

  validation {
    condition = var.profile_overrides.system_os_disk_type == null ? true : (
      contains(["Managed", "Ephemeral"], var.profile_overrides.system_os_disk_type)
    )
    error_message = "profile_overrides.system_os_disk_type must be Managed or Ephemeral. Check system SKU support before pool rotation."
  }

  validation {
    condition = var.profile_overrides.system_os_disk_size_gb == null ? true : (
      var.profile_overrides.system_os_disk_size_gb >= 30 &&
      floor(var.profile_overrides.system_os_disk_size_gb) == var.profile_overrides.system_os_disk_size_gb
    )
    error_message = "profile_overrides.system_os_disk_size_gb must be an integer of at least 30 GiB. Check image/cache capacity and rotation compatibility."
  }

  validation {
    condition = var.profile_overrides.workload_os_disk_size_gb == null ? true : (
      var.profile_overrides.workload_os_disk_size_gb >= 30 &&
      floor(var.profile_overrides.workload_os_disk_size_gb) == var.profile_overrides.workload_os_disk_size_gb
    )
    error_message = "profile_overrides.workload_os_disk_size_gb must be an integer of at least 30 GiB. Check SKU ephemeral disk capacity separately."
  }

  validation {
    condition = var.profile_overrides.workload_max_pods == null ? true : (
      var.profile_overrides.workload_max_pods >= 10 && var.profile_overrides.workload_max_pods <= 250 &&
      floor(var.profile_overrides.workload_max_pods) == var.profile_overrides.workload_max_pods
    )
    error_message = "profile_overrides.workload_max_pods must be an integer between 10 and 250."
  }

  validation {
    condition     = var.profile_overrides.edge_type == null || contains(["agc", "ngf"], coalesce(var.profile_overrides.edge_type, "agc"))
    error_message = "profile_overrides.edge_type must be agc or ngf."
  }

  validation {
    condition     = var.profile_overrides.aks_sku_tier == null || contains(["Free", "Standard"], coalesce(var.profile_overrides.aks_sku_tier, "Free"))
    error_message = "profile_overrides.aks_sku_tier must be Free or Standard."
  }

  validation {
    condition     = var.profile_overrides.tenant_azure_api_access == null || contains(["private-endpoints", "none"], coalesce(var.profile_overrides.tenant_azure_api_access, "none"))
    error_message = "profile_overrides.tenant_azure_api_access must be private-endpoints or none."
  }

  validation {
    condition     = var.profile_overrides.acr_sku == null || contains(["Standard", "Premium"], coalesce(var.profile_overrides.acr_sku, "Standard"))
    error_message = "profile_overrides.acr_sku must be Standard or Premium."
  }

  validation {
    condition     = var.profile_overrides.container_insights_interval == null || can(regex("^([1-9]|[12][0-9]|30)m$", var.profile_overrides.container_insights_interval))
    error_message = "profile_overrides.container_insights_interval must be 1m-30m in 1m steps (for example 1m or 5m)."
  }

  validation {
    condition     = var.profile_overrides.container_insights_cost_preset == null || contains(["default", "reduced"], coalesce(var.profile_overrides.container_insights_cost_preset, "default"))
    error_message = "profile_overrides.container_insights_cost_preset must be default or reduced."
  }
}

variable "zone_name" {
  description = "Delegated platform DNS zone (PRD D10), e.g. axle.example.com."
  type        = string

  validation {
    condition     = can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,}$", var.zone_name))
    error_message = "zone_name must be a lowercase DNS name."
  }
}

variable "tenant_slugs" {
  description = "Tenant (spoke) slugs; each gets a Key Vault, six containers and its workload identities. Mirrors the fleet roster."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for s in var.tenant_slugs : can(regex("^[a-z][a-z0-9-]{1,30}[a-z0-9]$", s)) && !strcontains(s, "--")])
    error_message = "Tenant slugs must match ^[a-z][a-z0-9-]{1,30}[a-z0-9]$ without consecutive hyphens."
  }

  validation {
    condition     = length(distinct(var.tenant_slugs)) == length(var.tenant_slugs)
    error_message = "tenant_slugs must be unique."
  }
}

variable "tenant_module_names" {
  description = "Modules opted in for tenants; each tenant gets identity module-<name> (KSA spoke-<slug>/module-<name>)."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for m in var.tenant_module_names : can(regex("^[a-z][a-z0-9-]{1,30}$", m))])
    error_message = "Module names must be lowercase alphanumerics or hyphens."
  }
}

variable "mcp_servers" {
  description = "Platform MCP servers; one identity mcp-<name> each (KSA platform/mcp-<name>)."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for m in var.mcp_servers : can(regex("^[a-z][a-z0-9-]{1,30}$", m))])
    error_message = "MCP server names must be lowercase alphanumerics or hyphens."
  }
}

variable "mcp_server_tenants" {
  description = "MCP server -> tenant slugs it serves: the fleet's hub values mcp.servers.<name>.tenants without hub (tools/fleet/new-fleet.py refuses a fleet whose list is not covered and prints this map). mcp-<name> reads exactly those tenant vaults."
  type        = map(list(string))
  default     = {}

  validation {
    condition     = alltrue([for m, slugs in var.mcp_server_tenants : contains(var.mcp_servers, m) && alltrue([for s in slugs : contains(var.tenant_slugs, s)])])
    error_message = "mcp_server_tenants: every key must be in mcp_servers and every slug in tenant_slugs."
  }
}

variable "control_api_cost_reader_enabled" {
  description = "Opt-in read-only Azure Cost Management grant for the control-api identity (GET /api/fleet/cloud-cost, the HubPulse Cloud Spend tab). When true, grants Cost Management Reader on control_api_cost_reader_scope. Default false: no change to an existing install."
  type        = bool
  default     = false
}

variable "control_api_cost_reader_scope" {
  description = "ARM scope (/subscriptions/<id> or /subscriptions/<id>/resourceGroups/<rg>) where control-api receives Cost Management Reader when control_api_cost_reader_enabled is true."
  type        = string
  default     = null
}

variable "control_api_power_reader_enabled" {
  description = "Opt-in read-only grant for the control-api identity (GET /api/fleet/cloud-power). When true, grants a custom role that can list resources and read power state on control_api_power_reader_scope. Default false: no change to an existing install. No stop, start, write, or delete."
  type        = bool
  default     = false
}

variable "control_api_power_reader_scope" {
  description = "ARM scope (/subscriptions/<id> or /subscriptions/<id>/resourceGroups/<rg>) where control-api receives the cloud power reader role when control_api_power_reader_enabled is true. The inventory lists the subscription, so use the subscription scope."
  type        = string
  default     = null
}

variable "github_repository_owner" {
  description = "Customer GitHub organisation that owns the fleet and app repositories. null creates no GitHub identities."
  type        = string
  default     = null

  validation {
    condition     = var.github_repository_owner == null || can(regex("^[A-Za-z0-9][A-Za-z0-9-]{0,38}$", coalesce(var.github_repository_owner, "x")))
    error_message = "github_repository_owner must be a GitHub organisation or user name."
  }
}

variable "github_subject_prefixes" {
  description = "Repository name -> its OIDC sub_claim_prefix (`gh api repos/<owner>/<repo>/actions/oidc/customization/sub --jq .sub_claim_prefix`). Needed for repositories created after 2026-07-15, which issue immutable subjects repo:<owner>@<id>/<repo>@<id> (modules/identities)."
  type        = map(string)
  default     = {}
}

variable "image_publisher_workflows" {
  description = "Workflows (repository, workflow file, ref or environment) allowed to push to ACR as image-publisher."
  type = list(object({
    repository  = string
    workflow    = string
    ref         = optional(string, "refs/heads/main")
    environment = optional(string)
    subject     = optional(string)
  }))
  default = []
}

variable "content_publisher_repositories" {
  description = "Content repositories in github_repository_owner (<slug>-content and the hub content repo) whose GitHub Actions publish as content-publisher (plan unit A3). Empty creates the identity with no credential."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for r in var.content_publisher_repositories : can(regex("^[A-Za-z0-9._-]{1,100}$", r))])
    error_message = "Content repository names must be GitHub repository names (no owner prefix)."
  }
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

variable "terraform_runner_workflows" {
  description = "Workflows allowed to run Terraform as terraform-ci."
  type = list(object({
    repository  = string
    workflow    = string
    ref         = optional(string, "refs/heads/main")
    environment = optional(string)
    subject     = optional(string)
  }))
  default = []
}

variable "fleet_repository" {
  description = "Fleet repository name under github_repository_owner (tools/fleet/new-fleet.sh): identities installer (its install.yml) and release-importer (its adopt-release.yml). null: none."
  type        = string
  default     = null
}

variable "terraform_state_container_id" {
  description = "Resource id of the bootstrap state container (bootstrap output state_container_id); terraform-ci gets blob access there. null skips."
  type        = string
  default     = null
}

variable "admin_group_object_ids" {
  description = "Extra Entra group object ids with cluster-admin on AKS (the axle-aks-admins group from modules/entra is always added)."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for g in var.admin_group_object_ids : can(regex("^[0-9a-fA-F-]{36}$", g))])
    error_message = "admin_group_object_ids must be GUIDs."
  }
}

# --- Entra (modules/entra) --------------------------------------------------------

variable "auth_hostname" {
  description = "Keycloak hostname (broker redirect URIs https://<auth_hostname>/realms/<realm>/broker/microsoft/endpoint)."
  type        = string
}

variable "hub_hostname" {
  description = "Hub gateway hostname (hub Teams bot endpoint https://<hub_hostname>/api/messages)."
  type        = string
}

variable "hub_teams_bot_enabled" {
  description = "Create the hub Teams bot app, Azure Bot and Teams channel."
  type        = bool
  default     = true
}

variable "entra_tenants" {
  description = "Tenant slug -> Entra objects for that spoke (modules/entra variable tenants). Every slug must also be in tenant_slugs."
  type = map(object({
    hostname                   = string
    crm_hostname               = optional(string)
    realm                      = optional(string)
    graph                      = optional(bool, true)
    graph_roles                = optional(list(string))
    realm_broker               = optional(bool, true)
    teams_bot                  = optional(bool, false)
    bot_files_read_all_enabled = optional(bool, false)
    bot_chat_read_all_enabled  = optional(bool, false)
    rag_item_acl_enabled       = optional(bool)
    twenty                     = optional(bool, false)
    mail                       = optional(bool, false)
    mail_mailboxes             = optional(list(string), [])
    graph_mailboxes            = optional(list(string), [])
    sharepoint_sites           = optional(list(object({ site = string, role = optional(string, "write") })), [])
    sign_in_group_object_ids   = optional(list(string), [])
  }))
  default = {}
}

variable "entra_display_name_prefix" {
  description = "Prefix of every app registration display name. Change it when the tenant already holds Axle apps of another installation (for example 'Axle Azure' beside a managed-service spoke's 'Axle CRM (<slug>)'), so admins and consent prompts can tell them apart."
  type        = string
  default     = "Axle"
}

variable "entra_group_assignment_enabled" {
  description = "Group-based app assignment (needs Entra ID P1 or P2). false on the free edition: hub_admin_members are assigned to the hub sign-in app directly, and entra_tenants sign_in_group_object_ids must list users, not groups."
  type        = bool
  default     = true
}

variable "hub_admin_members" {
  description = "Object ids of axle-hub-admins (the only assignment of the hub sign-in app)."
  type        = list(string)
  default     = []
}

variable "workload_min_count" {
  description = "Cluster autoscaler minimum for the workload pool (modules/aks). Set with workload_max_count. Null leaves autoscaling off."
  type        = number
  default     = null
}

variable "workload_max_count" {
  description = "Cluster autoscaler maximum for the workload pool (modules/aks). Set with workload_min_count. Null leaves autoscaling off."
  type        = number
  default     = null
}

variable "workload_extra_pool" {
  description = "Optional second workload pool in another VM family (modules/aks workload_extra_pool). name defaults to workloadx. min_count and max_count together enable the autoscaler (min 0 is an overflow pool). With both unset, node_count stays fixed."
  type = object({
    vm_size         = string
    name            = optional(string) # unset: workloadx
    node_count      = optional(number, 1)
    min_count       = optional(number)
    max_count       = optional(number)
    zones           = optional(list(string))
    os_disk_type    = optional(string) # unset: the workload pool's
    os_disk_size_gb = optional(number) # unset: the workload pool's
    max_pods        = optional(number) # unset: provider default (not the workload pool's)
  })
  default = null
}

variable "aks_admin_members" {
  description = "Object ids of axle-aks-admins (AKS cluster-admin)."
  type        = list(string)
  default     = []
}

variable "cluster_readers" {
  description = "Named principals (object ids) with read-only Kubernetes access on the cluster, Secrets excluded: the operator seat's diagnosis from day 0 (docs/runbooks/azure-hub-install.md, \"Seat access\"). Remove an entry and apply to revoke."
  type        = map(string)
  default     = {}
}

variable "meeting_transcripts_enabled" {
  description = "Create the meeting-transcript scope group for the Teams application access policy."
  type        = bool
  default     = false
}

variable "meeting_transcript_members" {
  description = "Object ids of the organizers whose meetings the Graph apps may read."
  type        = list(string)
  default     = []
}

variable "entra_admin_consent_enabled" {
  description = "Opt in to granting admin consent from Terraform (needs Privileged Role Administrator). Default false: a person reviews the Entra permissions checklist and consents. The broker links in entra_admin_consent_urls cover delegated sign-in only. Set true to keep the previous Terraform consent path."
  type        = bool
  default     = false
}

variable "hub_sharepoint_enabled" {
  description = "Create the hub SharePoint reader app. Terraform does not consent it."
  type        = bool
  default     = false
}

variable "hub_sharepoint_sites" {
  description = "Site grants for the hub SharePoint reader (modules/entra hub_sharepoint_sites)."
  type        = list(object({ site = string, role = optional(string, "read") }))
  default     = []
}

variable "rag_item_acl_enabled" {
  description = "Default for each spoke's RAG verifier app. A spoke's entra_tenants rag_item_acl_enabled overrides this. Terraform does not consent these apps."
  type        = bool
  default     = false
}

variable "entra_secret_rotation" {
  description = "Application key -> rotation token; a changed token replaces that app's client secret (modules/entra/README.md)."
  type        = map(string)
  default     = {}
}

variable "api_server_authorized_ip_ranges" {
  description = "CIDRs allowed to reach the AKS API server. Empty = any address (Entra auth still required). When set, the cluster egress IP is added automatically."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for c in var.api_server_authorized_ip_ranges : can(cidrhost(c, 0)) && c != "0.0.0.0/0"])
    error_message = "api_server_authorized_ip_ranges must be CIDRs and never 0.0.0.0/0."
  }
}

variable "operator_ip_ranges" {
  description = "Public IPv4 addresses or CIDRs (/30 or larger, or /32) of the machines that run Terraform and operate the install; allowed through the Key Vault, Storage, ACR and Foundry firewalls unless a per-service list below is set."
  type        = list(string)
  default     = []

  validation {
    condition = alltrue([for c in var.operator_ip_ranges :
      can(regex("^[0-9]{1,3}(\\.[0-9]{1,3}){3}(/(3[02]|[12]?[0-9]))?$", c)) && can(cidrhost(strcontains(c, "/") ? c : "${c}/32", 0))
    ])
    error_message = "operator_ip_ranges entries must be IPv4 addresses or CIDRs (no /31)."
  }
}

variable "key_vault_ip_ranges" {
  description = "Optional Key Vault firewall allowlist. null (the default) uses operator_ip_ranges, so an existing configuration plans no firewall change. Set this list to grant vault access without changing the registry or Foundry firewalls. When adopting, copy the live vault IP rules into this list so Terraform keeps those rules."
  type        = list(string)
  default     = null

  validation {
    condition = var.key_vault_ip_ranges == null || alltrue([for c in var.key_vault_ip_ranges :
      can(regex("^[0-9]{1,3}(\\.[0-9]{1,3}){3}(/(3[02]|[12]?[0-9]))?$", c)) && can(cidrhost(strcontains(c, "/") ? c : "${c}/32", 0))
    ])
    error_message = "key_vault_ip_ranges entries must be IPv4 addresses or CIDRs (no /31)."
  }
}

variable "storage_ip_ranges" {
  description = "Optional storage-account firewall allowlist. null (the default) uses operator_ip_ranges. Set this list to grant storage access without changing the registry or Foundry firewalls. When adopting, copy the live storage IP rules into this list so Terraform keeps those rules."
  type        = list(string)
  default     = null

  validation {
    condition = var.storage_ip_ranges == null || alltrue([for c in var.storage_ip_ranges :
      can(regex("^[0-9]{1,3}(\\.[0-9]{1,3}){3}(/(3[02]|[12]?[0-9]))?$", c)) && can(cidrhost(strcontains(c, "/") ? c : "${c}/32", 0))
    ])
    error_message = "storage_ip_ranges entries must be IPv4 addresses or CIDRs (no /31)."
  }
}

variable "registry_ip_ranges" {
  description = "Optional Azure Container Registry firewall allowlist (Premium). null (the default) uses operator_ip_ranges. When adopting, copy the live registry IP rules into this list so Terraform keeps those rules."
  type        = list(string)
  default     = null

  validation {
    condition = var.registry_ip_ranges == null || alltrue([for c in var.registry_ip_ranges :
      can(regex("^[0-9]{1,3}(\\.[0-9]{1,3}){3}(/(3[02]|[12]?[0-9]))?$", c)) && can(cidrhost(strcontains(c, "/") ? c : "${c}/32", 0))
    ])
    error_message = "registry_ip_ranges entries must be IPv4 addresses or CIDRs (no /31)."
  }
}

variable "foundry_ip_ranges" {
  description = "Optional Foundry firewall allowlist. null (the default) uses operator_ip_ranges. When adopting, copy the live Foundry IP rules into this list so Terraform keeps those rules."
  type        = list(string)
  default     = null

  validation {
    condition = var.foundry_ip_ranges == null || alltrue([for c in var.foundry_ip_ranges :
      can(regex("^[0-9]{1,3}(\\.[0-9]{1,3}){3}(/(3[02]|[12]?[0-9]))?$", c)) && can(cidrhost(strcontains(c, "/") ? c : "${c}/32", 0))
    ])
    error_message = "foundry_ip_ranges entries must be IPv4 addresses or CIDRs (no /31)."
  }
}

variable "vnet_address_space" {
  description = "VNet address space. Must not overlap networks the customer peers with."
  type        = list(string)
  default     = ["10.40.0.0/16"]
}

variable "subnet_cidrs" {
  description = "Subnet CIDRs inside vnet_address_space (see modules/network for defaults)."
  type = object({
    nodes             = optional(string, "10.40.0.0/20")
    postgres          = optional(string, "10.40.16.0/24")
    mysql             = optional(string, "10.40.17.0/24")
    private_endpoints = optional(string, "10.40.18.0/24")
    agc               = optional(string, "10.40.20.0/24")
  })
  default = {}
}

variable "budget_amount" {
  description = "Monthly subscription budget (billing currency). null skips the budget."
  type        = number
  default     = null
}

variable "budget_emails" {
  description = "Budget and ops-alert recipients."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for e in var.budget_emails : can(regex("^[^@\\s]+@[^@\\s]+$", e))])
    error_message = "budget_emails must be e-mail addresses."
  }
}

variable "mysql_enabled" {
  description = "Create the MySQL Flexible Server for Books."
  type        = bool
  default     = true
}

variable "postgres_platform_server_name" {
  description = "Name of an adopted platform PostgreSQL server (e.g. a point-in-time restore). null keeps psql-<name_prefix>-platform-<suffix>. See modules/postgres platform_server_name."
  type        = string
  default     = null
}

variable "postgres_extra_servers" {
  description = "Additional Postgres servers (e.g. a customer's system of record), keyed by a short name; unset fields inherit the platform server."
  type = map(object({
    sku_name              = optional(string)
    storage_mb            = optional(number)
    ha_enabled            = optional(bool)
    zone                  = optional(string)
    standby_zone          = optional(string)
    backup_retention_days = optional(number)
  }))
  default = {}
}

variable "foundry_deployments" {
  description = <<-EOT
    Foundry model deployments keyed by deployment name (see modules/foundry). null (the default) = the profile's
    catalog in main.tf locals (GPT-6 sol, GPT-5.6 terra and luna, text-embedding-3-large, gpt-4o-transcribe, Data Zone
    Standard, capacity by profile), plus Cohere rerank and Claude when foundry_rerank_enabled / foundry_claude are
    set. A map replaces the catalog: then foundry_role_overrides must name every role the fleet needs.
  EOT
  type = map(object({
    model_format           = optional(string, "OpenAI")
    model_name             = string
    model_version          = string
    sku_name               = optional(string, "DataZoneStandard")
    capacity               = optional(number, 10)
    rai_policy_name        = optional(string)
    version_upgrade_option = optional(string, "NoAutoUpgrade")
    auth                   = optional(string, "entra")
  }))
  default = null
}

variable "foundry_catalog" {
  description = <<-EOT
    Which model catalog to deploy when foundry_deployments is null. "profile" (default): GPT-6 sol, GPT-5.6 terra and
    luna, the embedder and transcription on Data Zone Standard, sized by profile; needs the quota requests of
    docs/runbooks/azure-foundation.md "Models on Azure". "bootstrap": only models with default quota on a new
    subscription (gpt-5.4-mini Data Zone, gpt-4.1 and gpt-4.1-mini regional, the embedder, transcription), usable on
    day one; switch to "profile" once the quota is granted, then re-render the fleet.
  EOT
  type        = string
  default     = "profile"

  validation {
    condition     = contains(["profile", "bootstrap"], var.foundry_catalog)
    error_message = "foundry_catalog must be profile or bootstrap."
  }
}

variable "foundry_capacity_overrides" {
  description = "Deployment name -> capacity (thousands of tokens per minute) that wins over the profile catalog's value."
  type        = map(number)
  default     = {}
}

variable "foundry_role_overrides" {
  description = <<-EOT
    LiteLLM role alias -> deployment name, merged over the catalog's roles (default, leaf, planner, coder, reviewer,
    judge, compactor, oss-max, vision, embed, transcribe, rerank, and fallback: the deployment the chat aliases fall
    back to, not an alias itself). Moves an alias without touching packs, e.g.
    { planner = "claude-opus-5" } once Claude is deployed (docs/runbooks/azure-foundation.md "Models on Azure").
  EOT
  type        = map(string)
  default     = {}
}

variable "foundry_rerank_enabled" {
  description = "Deploy Cohere-rerank-v4.0-fast (Global Standard: queries and chunks are processed outside the data zone) and route rag-api rerank to it. Off: hybrid search without rerank."
  type        = bool
  default     = false
}

variable "foundry_claude" {
  description = <<-EOT
    Claude on Foundry (PRD D5), off when null. Set only after the Azure Marketplace offer is accepted in the
    subscription and the customer's written acceptance (Anthropic as processor under its own DPA) is on record;
    acceptance_reference names that record. The deployment is served as claude-opus-5; foundry_role_overrides moves
    roles onto it.
  EOT
  type = object({
    acceptance_reference = string
    model_name           = optional(string, "claude-opus-5")
    model_version        = optional(string, "2")
    sku_name             = optional(string, "DataZoneStandard")
    capacity             = optional(number)
  })
  default = null

  validation {
    condition     = var.foundry_claude == null || length(trimspace(try(var.foundry_claude.acceptance_reference, ""))) > 0
    error_message = "foundry_claude needs acceptance_reference: the customer's written acceptance of Claude on Foundry (PRD D5)."
  }
}

variable "foundry_partner_auth" {
  description = "Auth of the Cohere and Claude deployments (azure_ai/): entra (keyless, scope https://ai.azure.com/.default) or key (Key Vault fallback; turns local auth on for the resource)."
  type        = string
  default     = "entra"

  validation {
    condition     = contains(["entra", "key"], var.foundry_partner_auth)
    error_message = "foundry_partner_auth must be entra or key."
  }
}

variable "acr_cache_rules" {
  description = "ACR artifact cache rules from the distribution registry (see modules/registry)."
  type = list(object({
    name              = string
    source_repo       = string
    target_repo       = string
    credential_set_id = optional(string)
  }))
  default = []
}

variable "audit_retention_days" {
  description = "WORM retention on every audit container (days)."
  type        = number
  default     = 365
}

variable "storage_cmk_enabled" {
  description = "Encrypt the storage account with a customer-managed key in the platform vault."
  type        = bool
  default     = false
}

variable "hibernation" {
  description = <<-EOT
    Pause and resume this installation from a Logic App outside the cluster (modules/hibernation).
    enabled = false (the default) creates nothing. keep_paused defaults to true when the object is
    enabled: a daily run stops a database Azure started again, and only while the cluster is
    still Stopped. It never stops the cluster. schedule null means no weekly schedule.
    When set, stop_days and start_days are non-empty lists of Sunday through Saturday.
    One pause workflow and one resume workflow list every day. There is one stop time,
    one start time and one Windows time zone id (UTC, Central Standard Time).
  EOT
  type = object({
    enabled                = optional(bool, false)
    keep_paused            = optional(bool, true)
    resume_wait_minutes    = optional(number, 15)
    verify_timeout_minutes = optional(number, 20)
    schedule = optional(object({
      stop_days  = list(string)
      stop_time  = string
      start_days = list(string)
      start_time = string
      time_zone  = string
    }))
    result_storage_account_id = optional(string)
    result_container_name     = optional(string)
  })
  default = {}
}

variable "tags" {
  description = "Extra tags on every resource. Azure tag names cannot contain '/', so Kubernetes-style axle.dev/* keys become axle-* (axle-plane, axle-tenant)."
  type        = map(string)
  default     = {}

  validation {
    condition     = alltrue([for k in keys(var.tags) : !can(regex("[<>%&\\\\?/]", k))])
    error_message = "Azure tag names cannot contain < > % & \\ ? or /."
  }
}
