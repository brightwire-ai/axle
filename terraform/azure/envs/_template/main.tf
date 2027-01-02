# Axle on Azure: root composition for one installation (plan unit 13).
#
# One customer = one subscription, one copy of this directory's tfvars and
# backend.hcl. The file holds no tenant names, hostnames or secrets.
#
# Dependency order (Terraform derives it; README lists staged -target applies):
#   subscription -> observability -> network -> keyvault -> storage -> postgres/mysql
#   -> aks -> edge -> registry -> dns -> identities -> entra -> foundry -> hibernation
# (entra's AKS admins group is read by aks; its federated credentials read the AKS issuer.)

data "azuread_client_config" "current" {}

# Entra ID's published ranges (login.microsoftonline.com and friends): tenant pods exchange their workload identity
# token there. Identity only: storage and vaults are reached through private endpoints (tenant_azure_api_access).
data "azurerm_network_service_tags" "entra" {
  location = var.location
  service  = "AzureActiveDirectory"
}

locals {
  # --- Sizing profiles (plan 7.1, unit 27). Modules take explicit arguments; ---
  # --- the profile only chooses defaults here.                                ---
  profiles = {
    small = {
      aks_sku_tier              = "Free"
      system_node_count         = 2
      system_node_vm_size       = "Standard_D2as_v5"
      workload_node_count       = 2
      workload_node_vm_size     = "Standard_E4as_v5"
      workload_node_zones       = ["1", "2"]
      workload_os_disk_type     = "Managed" # E4as_v5 has no cache/temp disk: no Ephemeral OS disk
      postgres_sku_name         = "GP_Standard_D2ds_v5"
      postgres_storage_mb       = 131072
      postgres_ha_enabled       = false # single zone, point-in-time restore
      mysql_sku_name            = "B_Standard_B1ms"
      acr_sku                   = "Standard"
      private_endpoints_enabled = false               # firewalls allow the nodes subnet (service endpoints) + operators
      tenant_azure_api_access   = "private-endpoints" # storage + vault endpoints only (about 30 USD/month)
      nat_gateway_enabled       = false               # static load-balancer outbound IP instead
      edge_type                 = "ngf"               # NGINX Gateway Fabric behind the Standard Load Balancer
      basic_logs_enabled        = true
      log_daily_quota_gb        = 2
      log_retention_days        = 30
      upgrade_surge_enabled     = false # no surge node on upgrades: fits a new subscription's 10-vCPU family quota
    }
    # Per-release ephemeral install test (plan unit A16 part c, .github/workflows/install-test.yml): the small
    # profile at its floor for a run of an hour or two, destroyed afterwards. Not for an installation.
    ci-ephemeral = {
      aks_sku_tier              = "Free"
      system_node_count         = 1
      system_node_vm_size       = "Standard_D2as_v5"
      workload_node_count       = 2
      workload_node_vm_size     = "Standard_E4as_v5"
      workload_node_zones       = ["1"]
      workload_os_disk_type     = "Managed"
      postgres_sku_name         = "GP_Standard_D2ds_v5"
      postgres_storage_mb       = 32768
      postgres_ha_enabled       = false
      mysql_sku_name            = "B_Standard_B1ms"
      acr_sku                   = "Standard"
      private_endpoints_enabled = false
      tenant_azure_api_access   = "private-endpoints" # the install test needs tenant workload identity too
      nat_gateway_enabled       = false
      edge_type                 = "ngf"
      basic_logs_enabled        = true
      log_daily_quota_gb        = 1
      log_retention_days        = 30
      upgrade_surge_enabled     = false # no surge node on upgrades: fits a new subscription's 10-vCPU family quota
    }
    standard = {
      aks_sku_tier              = "Standard"
      system_node_count         = 2
      system_node_vm_size       = "Standard_D2as_v5"
      workload_node_count       = 3
      workload_node_vm_size     = "Standard_E4as_v5"
      workload_node_zones       = ["1", "2", "3"]
      workload_os_disk_type     = "Managed"
      postgres_sku_name         = "GP_Standard_D2ds_v5"
      postgres_storage_mb       = 131072
      postgres_ha_enabled       = true # zone-redundant HA
      mysql_sku_name            = "B_Standard_B1ms"
      acr_sku                   = "Premium"
      private_endpoints_enabled = true
      tenant_azure_api_access   = "private-endpoints" # already covered by private_endpoints_enabled
      nat_gateway_enabled       = true
      edge_type                 = "agc" # Application Gateway for Containers Standard (D7, D21)
      basic_logs_enabled        = true
      log_daily_quota_gb        = -1
      log_retention_days        = 30
      upgrade_surge_enabled     = false # no surge node on upgrades: fits a new subscription's 10-vCPU family quota
    }
  }

  # Central cost standard (docs/runbooks/azure-cost-standard.md).
  # "default" is an empty overlay: every attribute is null, so var.profile and
  # profile_overrides resolve exactly as they did before this variable existed.
  # "small" is opt-in. profile_overrides still win field by field.
  # System OS disks stay Managed: Standard_D2as_v6 has no local disk for Ephemeral.
  # Worker OS disks are Ephemeral at the template's existing 128 GiB. That fits
  # Standard_D4ads_v6's 220 GiB temp disk (Microsoft Learn, Dadsv6 series).
  # Confirm the SKU and zones in the subscription before apply.
  cost_profiles = {
    default = {
      aks_sku_tier                   = null
      system_node_count              = null
      system_node_vm_size            = null
      system_os_disk_type            = null
      workload_node_count            = null
      workload_node_vm_size          = null
      workload_os_disk_type          = null
      workload_os_disk_size_gb       = null
      postgres_sku_name              = null
      postgres_storage_mb            = null
      postgres_ha_enabled            = null
      mysql_sku_name                 = null
      nat_gateway_enabled            = null
      edge_type                      = null
      log_daily_quota_gb             = null
      log_retention_days             = null
      container_insights_cost_preset = null
    }
    small = {
      aks_sku_tier                   = "Free"
      system_node_count              = 2
      system_node_vm_size            = "Standard_D2as_v6"
      system_os_disk_type            = "Managed"
      workload_node_count            = 2
      workload_node_vm_size          = "Standard_D4ads_v6"
      workload_os_disk_type          = "Ephemeral"
      workload_os_disk_size_gb       = 128
      postgres_sku_name              = "B_Standard_B2s"
      postgres_storage_mb            = 32768 # 32 GiB for a new server. Existing servers must override to the live allocated size (plan 7.1 requests 131072; auto-grow may be larger). A smaller storage_mb ForceNews the server in azurerm 4.81.0.
      postgres_ha_enabled            = false # Burstable has no zone-redundant HA; the standard is a single server
      mysql_sku_name                 = "B_Standard_B1ms"
      nat_gateway_enabled            = false
      edge_type                      = "ngf"
      log_daily_quota_gb             = 1
      log_retention_days             = 30
      container_insights_cost_preset = "reduced"
    }
  }

  # --- Foundry model catalog (plan unit A10). Versions are the Data Zone Standard US ones on Microsoft Learn  ---
  # --- (2026-10-26); capacity is thousands of tokens per minute and must fit the subscription's quota per model ---
  # --- and data zone (docs/runbooks/azure-foundation.md "Models on Azure" lists what to request per profile). ---
  # GPT-6 sol (about 2/10 USD per M tokens) serves the default and premium roles; GPT-5.6 terra is the fallback rung on
  # its own quota pool; GPT-5.6 luna (about 0.2/1.2) is leaf and compactor. gpt-5.6-sol (5/30) is left out on price.
  foundry_capacity = {
    small        = { "gpt-6-sol" = 100, "gpt-5.6-terra" = 50, "gpt-5.6-luna" = 100, "text-embedding-3-large" = 150, "gpt-4o-transcribe" = 10, "claude-opus-5" = 50 }
    standard     = { "gpt-6-sol" = 300, "gpt-5.6-terra" = 100, "gpt-5.6-luna" = 200, "text-embedding-3-large" = 350, "gpt-4o-transcribe" = 20, "claude-opus-5" = 100 }
    ci-ephemeral = {}
  }
  # foundry_catalog = "bootstrap": only models a new subscription has default quota for (read with the Usages API on
  # two new eastus2 subscriptions, 2026-10-26), so day one needs no quota request. Default and premium roles on
  # gpt-5.4-mini Data Zone Standard (in-zone, the PRD default), the fallback rung gpt-4.1 and leaf/compactor
  # gpt-4.1-mini on regional Standard, the embedder on regional Standard, transcription on Data Zone. Capacity is the
  # whole default quota. Switch to "profile" once the GPT-6 / GPT-5.6 Data Zone quota is granted.
  foundry_profile_models = {
    "gpt-6-sol"              = { model_name = "gpt-6-sol", model_version = "2026-09-22", sku_name = "DataZoneStandard" }
    "gpt-5.6-terra"          = { model_name = "gpt-5.6-terra", model_version = "2026-07-09", sku_name = "DataZoneStandard" }
    "gpt-5.6-luna"           = { model_name = "gpt-5.6-luna", model_version = "2026-07-09", sku_name = "DataZoneStandard" }
    "text-embedding-3-large" = { model_name = "text-embedding-3-large", model_version = "1", sku_name = "DataZoneStandard" }
    "gpt-4o-transcribe"      = { model_name = "gpt-4o-transcribe", model_version = "2025-03-20", sku_name = "DataZoneStandard" }
  }
  foundry_bootstrap_models = {
    "gpt-5.4-mini"           = { model_name = "gpt-5.4-mini", model_version = "2026-03-17", sku_name = "DataZoneStandard", capacity = 200 }
    "gpt-4.1"                = { model_name = "gpt-4.1", model_version = "2025-04-14", sku_name = "Standard", capacity = 50 }
    "gpt-4.1-mini"           = { model_name = "gpt-4.1-mini", model_version = "2025-04-14", sku_name = "Standard", capacity = 200 }
    "text-embedding-3-large" = { model_name = "text-embedding-3-large", model_version = "1", sku_name = "Standard", capacity = 350 }
    "gpt-4o-transcribe"      = { model_name = "gpt-4o-transcribe", model_version = "2025-03-20", sku_name = "DataZoneStandard", capacity = 400 }
  }
  foundry_base = merge(
    { for k, d in local.foundry_profile_models : k => merge(d, { capacity = local.foundry_capacity[var.profile][k] })
    if var.profile != "ci-ephemeral" && var.foundry_catalog == "profile" },
    { for k, d in local.foundry_bootstrap_models : k => d if var.profile != "ci-ephemeral" && var.foundry_catalog == "bootstrap" },
  )
  foundry_base_roles = merge(
    { for r, k in {
      default    = "gpt-6-sol"
      coder      = "gpt-6-sol"
      vision     = "gpt-6-sol"
      oss-max    = "gpt-6-sol"
      planner    = "gpt-6-sol"
      reviewer   = "gpt-6-sol"
      judge      = "gpt-6-sol"
      fallback   = "gpt-5.6-terra"
      leaf       = "gpt-5.6-luna"
      compactor  = "gpt-5.6-luna"
      embed      = "text-embedding-3-large"
      transcribe = "gpt-4o-transcribe"
    } : r => k if var.profile != "ci-ephemeral" && var.foundry_catalog == "profile" },
    { for r, k in {
      default    = "gpt-5.4-mini"
      coder      = "gpt-5.4-mini"
      vision     = "gpt-5.4-mini"
      oss-max    = "gpt-5.4-mini"
      planner    = "gpt-5.4-mini"
      reviewer   = "gpt-5.4-mini"
      judge      = "gpt-5.4-mini"
      fallback   = "gpt-4.1"
      leaf       = "gpt-4.1-mini"
      compactor  = "gpt-4.1-mini"
      embed      = "text-embedding-3-large"
      transcribe = "gpt-4o-transcribe"
    } : r => k if var.profile != "ci-ephemeral" && var.foundry_catalog == "bootstrap" },
  )
  foundry_partner = merge(
    var.foundry_rerank_enabled ? {
      "cohere-rerank-v4-fast" = {
        model_format = "Cohere", model_name = "Cohere-rerank-v4.0-fast", model_version = "1", sku_name = "GlobalStandard",
        capacity     = 20, auth = var.foundry_partner_auth, rai_policy_name = null, version_upgrade_option = "NoAutoUpgrade"
      }
    } : {},
    var.foundry_claude != null ? {
      (var.foundry_claude.model_name) = {
        model_format           = "Anthropic"
        model_name             = var.foundry_claude.model_name
        model_version          = var.foundry_claude.model_version
        sku_name               = var.foundry_claude.sku_name
        capacity               = coalesce(var.foundry_claude.capacity, lookup(local.foundry_capacity[var.profile], "claude-opus-5", 50))
        auth                   = var.foundry_partner_auth
        rai_policy_name        = null
        version_upgrade_option = "NoAutoUpgrade"
      }
    } : {},
  )
  foundry_catalog = merge(
    { for k, d in local.foundry_base : k => {
      model_format = "OpenAI", model_name = d.model_name, model_version = d.model_version, sku_name = d.sku_name,
      capacity     = d.capacity, auth = "entra", rai_policy_name = null, version_upgrade_option = "NoAutoUpgrade"
    } },
    local.foundry_partner,
  )
  foundry_deployments = var.foundry_deployments != null ? var.foundry_deployments : {
    for k, d in local.foundry_catalog : k => merge(d, { capacity = lookup(var.foundry_capacity_overrides, k, d.capacity) })
  }
  # An explicit foundry_deployments map owns its roles: only foundry_role_overrides apply to it.
  foundry_roles = merge(
    { for r, k in local.foundry_base_roles : r => k if var.foundry_deployments == null },
    { for r, k in { rerank = "cohere-rerank-v4-fast" } : r => k if var.foundry_deployments == null && var.foundry_rerank_enabled },
    var.foundry_role_overrides,
  )

  p = local.profiles[var.profile]
  c = local.cost_profiles[var.cost_profile]
  o = var.profile_overrides

  # cost_profile overlays the sizing profile. Null overlay fields are skipped.
  # profile_overrides still win. With cost_profile = "default" every overlay
  # field is null, so this match is the pre-cost-profile expression.
  sizing = {
    aks_sku_tier              = coalesce(local.o.aks_sku_tier, local.c.aks_sku_tier, local.p.aks_sku_tier)
    system_node_count         = coalesce(local.o.system_node_count, local.c.system_node_count, local.p.system_node_count)
    system_node_vm_size       = coalesce(local.o.system_node_vm_size, local.c.system_node_vm_size, local.p.system_node_vm_size)
    system_os_disk_type       = coalesce(local.o.system_os_disk_type, local.c.system_os_disk_type, "Managed")
    system_os_disk_size_gb    = local.o.system_os_disk_size_gb
    workload_node_count       = coalesce(local.o.workload_node_count, local.c.workload_node_count, local.p.workload_node_count)
    workload_node_vm_size     = coalesce(local.o.workload_node_vm_size, local.c.workload_node_vm_size, local.p.workload_node_vm_size)
    workload_node_zones       = local.o.workload_node_zones != null ? local.o.workload_node_zones : local.p.workload_node_zones
    workload_os_disk_type     = coalesce(local.o.workload_os_disk_type, local.c.workload_os_disk_type, local.p.workload_os_disk_type)
    workload_os_disk_size_gb  = coalesce(local.o.workload_os_disk_size_gb, local.c.workload_os_disk_size_gb, 128)
    workload_max_pods         = local.o.workload_max_pods
    postgres_sku_name         = coalesce(local.o.postgres_sku_name, local.c.postgres_sku_name, local.p.postgres_sku_name)
    postgres_storage_mb       = coalesce(local.o.postgres_storage_mb, local.c.postgres_storage_mb, local.p.postgres_storage_mb)
    postgres_ha_enabled       = coalesce(local.o.postgres_ha_enabled, local.c.postgres_ha_enabled, local.p.postgres_ha_enabled)
    mysql_sku_name            = coalesce(local.o.mysql_sku_name, local.c.mysql_sku_name, local.p.mysql_sku_name)
    acr_sku                   = coalesce(local.o.acr_sku, local.p.acr_sku)
    private_endpoints_enabled = local.o.private_endpoints_enabled != null ? local.o.private_endpoints_enabled : local.p.private_endpoints_enabled
    tenant_azure_api_access   = coalesce(local.o.tenant_azure_api_access, local.p.tenant_azure_api_access)
    nat_gateway_enabled       = coalesce(local.o.nat_gateway_enabled, local.c.nat_gateway_enabled, local.p.nat_gateway_enabled)
    edge_type                 = coalesce(local.o.edge_type, local.c.edge_type, local.p.edge_type)
    basic_logs_enabled        = local.o.basic_logs_enabled != null ? local.o.basic_logs_enabled : local.p.basic_logs_enabled
    log_daily_quota_gb        = coalesce(local.o.log_daily_quota_gb, local.c.log_daily_quota_gb, local.p.log_daily_quota_gb)
    log_retention_days        = coalesce(local.o.log_retention_days, local.c.log_retention_days, local.p.log_retention_days)
    upgrade_surge_enabled     = local.o.upgrade_surge_enabled != null ? local.o.upgrade_surge_enabled : local.p.upgrade_surge_enabled
  }

  pe     = local.sizing.private_endpoints_enabled
  acr_pe = local.pe && local.sizing.acr_sku == "Premium"
  agc    = local.sizing.edge_type == "agc"
  # null lets each module decide (public access off when its private endpoint is on).
  public_access = local.o.public_network_access_enabled

  # Tenant namespaces reach Azure only through network.azureApis.cidrs: the private-endpoint subnet plus Entra's
  # ranges. "private-endpoints" gives the storage account and the vaults endpoints there even when the profile keeps
  # the other PaaS services on service endpoints (small); their public access stays on behind the firewall so the
  # operator and install-runner IP rules keep working. "none" leaves tenant pods without storage and vaults.
  data_pe = local.pe || local.sizing.tenant_azure_api_access == "private-endpoints"
  # Without full private endpoints, null (module default: off with an endpoint) would close the operator path.
  data_public_access = local.pe ? local.public_access : coalesce(local.public_access, true)

  # Globally unique names (storage, ACR, Postgres, MySQL, Foundry) end in a hash of the subscription.
  name_suffix = substr(sha1(lower(var.subscription_id)), 0, 8)

  tags = merge(var.tags, {
    "axle-managed-by"   = "terraform"
    "axle-installation" = var.name_prefix
    "axle-profile"      = var.profile
  })

  private_dns_zones = concat(
    ["postgres"],
    var.mysql_enabled ? ["mysql"] : [],
    local.data_pe ? ["vault", "blob"] : [],
    local.pe ? ["cognitiveservices", "openai", "aiservices"] : [],
    local.acr_pe ? ["acr"] : [],
  )

  # Without private endpoints the PaaS firewalls allow the nodes subnet through service endpoints.
  node_service_endpoints = local.pe ? [] : ["Microsoft.Storage", "Microsoft.KeyVault", "Microsoft.CognitiveServices"]
  paas_allowed_subnets   = local.pe ? [] : [module.network.subnet_ids["nodes"]]

  # Per-service allowlists. null keeps operator_ip_ranges, so an existing
  # configuration that only sets that shared list plans no firewall change.
  # A set list replaces the shared list for that service only. Copy live IP
  # rules into the matching list when adopting, so Terraform keeps those rules
  # instead of rewriting the firewall from operator_ip_ranges alone.
  key_vault_ip_ranges = var.key_vault_ip_ranges != null ? var.key_vault_ip_ranges : var.operator_ip_ranges
  storage_ip_ranges   = var.storage_ip_ranges != null ? var.storage_ip_ranges : var.operator_ip_ranges
  registry_ip_ranges  = var.registry_ip_ranges != null ? var.registry_ip_ranges : var.operator_ip_ranges
  foundry_ip_ranges   = var.foundry_ip_ranges != null ? var.foundry_ip_ranges : var.operator_ip_ranges

  # Storage IP rules reject /32 suffixes.
  storage_ip_rules = [for c in local.storage_ip_ranges : trimsuffix(c, "/32")]

  api_server_authorized_ip_ranges = length(var.api_server_authorized_ip_ranges) == 0 ? [] : distinct(concat(
    var.api_server_authorized_ip_ranges,
    ["${module.network.egress_public_ip}/32"],
  ))
}

module "subscription" {
  source = "../../modules/subscription"

  name_prefix     = var.name_prefix
  location        = var.location
  subscription_id = var.subscription_id
  budget_amount   = var.budget_amount
  budget_emails   = var.budget_emails
  tags            = local.tags
}

module "observability" {
  source = "../../modules/observability"

  name_prefix                    = var.name_prefix
  location                       = var.location
  resource_group_name            = module.subscription.resource_group_names["platform"]
  retention_in_days              = local.sizing.log_retention_days
  daily_quota_gb                 = local.sizing.log_daily_quota_gb
  basic_logs_enabled             = local.sizing.basic_logs_enabled
  container_insights_interval    = coalesce(local.o.container_insights_interval, "1m")
  container_insights_cost_preset = coalesce(local.o.container_insights_cost_preset, local.c.container_insights_cost_preset, "default")
  container_insights_streams     = local.o.container_insights_streams
  alert_emails                   = var.budget_emails
  tags                           = merge(local.tags, { "axle-plane" = "platform" })
}

module "network" {
  source = "../../modules/network"

  name_prefix            = var.name_prefix
  location               = var.location
  resource_group_name    = module.subscription.resource_group_names["network"]
  address_space          = var.vnet_address_space
  subnet_cidrs           = var.subnet_cidrs
  mysql_subnet_enabled   = var.mysql_enabled
  agc_subnet_enabled     = local.agc
  nat_gateway_enabled    = local.sizing.nat_gateway_enabled
  node_service_endpoints = local.node_service_endpoints
  edge_inbound_open      = !local.agc
  private_dns_zones      = local.private_dns_zones
  tags                   = merge(local.tags, { "axle-plane" = "network" })
}

module "keyvault" {
  source = "../../modules/keyvault"

  name_prefix                   = var.name_prefix
  location                      = var.location
  platform_resource_group_name  = module.subscription.resource_group_names["platform"]
  tenants_resource_group_name   = module.subscription.resource_group_names["tenants"]
  tenant_id                     = var.tenant_id
  tenant_slugs                  = var.tenant_slugs
  deployer_object_id            = data.azuread_client_config.current.object_id
  private_endpoints_enabled     = local.data_pe
  private_endpoint_subnet_id    = module.network.subnet_ids["private_endpoints"]
  private_dns_zone_id           = try(module.network.private_dns_zone_ids["vault"], null)
  public_network_access_enabled = local.data_public_access
  allowed_ip_ranges             = local.key_vault_ip_ranges
  allowed_subnet_ids            = local.paas_allowed_subnets
  tags                          = local.tags
}

module "storage" {
  source = "../../modules/storage"

  name_prefix                   = var.name_prefix
  name_suffix                   = local.name_suffix
  location                      = var.location
  resource_group_name           = module.subscription.resource_group_names["data"]
  tenant_slugs                  = var.tenant_slugs
  audit_retention_days          = var.audit_retention_days
  private_endpoints_enabled     = local.data_pe
  private_endpoint_subnet_id    = module.network.subnet_ids["private_endpoints"]
  private_dns_zone_id           = try(module.network.private_dns_zone_ids["blob"], null)
  public_network_access_enabled = local.data_public_access
  allowed_ip_ranges             = local.storage_ip_rules
  allowed_subnet_ids            = local.paas_allowed_subnets
  cmk_enabled                   = var.storage_cmk_enabled
  cmk_key_vault_id              = module.keyvault.platform_key_vault_id
  tags                          = merge(local.tags, { "axle-plane" = "data" })
}

module "postgres" {
  source = "../../modules/postgres"

  name_prefix           = var.name_prefix
  name_suffix           = local.name_suffix
  location              = var.location
  resource_group_name   = module.subscription.resource_group_names["data"]
  sku_name              = local.sizing.postgres_sku_name
  storage_mb            = local.sizing.postgres_storage_mb
  ha_enabled            = local.sizing.postgres_ha_enabled
  delegated_subnet_id   = module.network.subnet_ids["postgres"]
  delegated_subnet_cidr = module.network.subnet_cidrs["postgres"]
  private_dns_zone_id   = module.network.private_dns_zone_ids["postgres"]
  key_vault_id          = module.keyvault.platform_key_vault_id
  extra_servers         = var.postgres_extra_servers
  platform_server_name  = var.postgres_platform_server_name
  tenant_slugs          = var.tenant_slugs
  tenant_module_names   = var.tenant_module_names
  tenant_key_vault_ids  = module.keyvault.tenant_key_vault_ids
  tags                  = local.tags
}

module "mysql" {
  source = "../../modules/mysql"
  count  = var.mysql_enabled ? 1 : 0

  name_prefix           = var.name_prefix
  name_suffix           = local.name_suffix
  location              = var.location
  resource_group_name   = module.subscription.resource_group_names["data"]
  sku_name              = local.sizing.mysql_sku_name
  delegated_subnet_id   = module.network.subnet_ids["mysql"]
  delegated_subnet_cidr = module.network.subnet_cidrs["mysql"]
  private_dns_zone_id   = module.network.private_dns_zone_ids["mysql"]
  key_vault_id          = module.keyvault.platform_key_vault_id
  tenant_slugs          = var.tenant_slugs
  tenant_module_names   = var.tenant_module_names
  tenant_key_vault_ids  = module.keyvault.tenant_key_vault_ids
  tags                  = local.tags
}

module "aks" {
  source = "../../modules/aks"

  name_prefix                     = var.name_prefix
  location                        = var.location
  resource_group_name             = module.subscription.resource_group_names["platform"]
  sku_tier                        = local.sizing.aks_sku_tier
  tenant_id                       = var.tenant_id
  admin_group_object_ids          = concat(var.admin_group_object_ids, [module.entra.aks_admin_group_object_id])
  api_server_authorized_ip_ranges = local.api_server_authorized_ip_ranges
  nodes_subnet_id                 = module.network.subnet_ids["nodes"]
  network_resource_group_id       = module.subscription.resource_group_ids["network"]
  outbound_type                   = local.sizing.nat_gateway_enabled ? "userAssignedNATGateway" : "loadBalancer"
  outbound_ip_address_ids         = module.network.lb_outbound_ip_ids
  system_node_count               = local.sizing.system_node_count
  system_node_vm_size             = local.sizing.system_node_vm_size
  system_os_disk_type             = local.sizing.system_os_disk_type
  system_os_disk_size_gb          = local.sizing.system_os_disk_size_gb
  system_node_zones               = slice(local.sizing.workload_node_zones, 0, min(2, length(local.sizing.workload_node_zones)))
  workload_node_vm_size           = local.sizing.workload_node_vm_size
  workload_node_count             = local.sizing.workload_node_count
  workload_min_count              = var.workload_min_count
  workload_max_count              = var.workload_max_count
  workload_node_zones             = local.sizing.workload_node_zones
  workload_os_disk_type           = local.sizing.workload_os_disk_type
  workload_os_disk_size_gb        = local.sizing.workload_os_disk_size_gb
  workload_max_pods               = local.sizing.workload_max_pods
  workload_extra_pool             = var.workload_extra_pool
  # Upgrades drain one workload node at a time instead of adding a surge node (docs/runbooks/azure-foundation.md
  # "Profiles"): a new subscription's 10-vCPU per-family quota fits the pool, not the pool plus a surge node.
  workload_max_surge             = local.sizing.upgrade_surge_enabled ? "1" : null
  workload_max_unavailable       = local.sizing.upgrade_surge_enabled ? null : "1"
  log_analytics_workspace_id     = module.observability.workspace_id
  container_insights_dcr_enabled = true
  data_collection_rule_id        = module.observability.data_collection_rule_id
  tags                           = merge(local.tags, { "axle-plane" = "platform" })

  # Destroy order (U17 destroy proof): the NGF LoadBalancer Service holds the edge public IP, and Azure refuses to
  # delete a public IP still attached to the cluster's load balancer. Without this, destroy removed module.edge in
  # parallel with the cluster and failed with PublicIPAddressCannotBeDeleted. With it, the cluster goes first.
  depends_on = [module.edge]
}

module "edge" {
  source = "../../modules/edge"

  name_prefix         = var.name_prefix
  location            = var.location
  resource_group_name = module.subscription.resource_group_names["network"]
  edge_type           = local.sizing.edge_type
  agc_subnet_id       = module.network.subnet_ids["agc"]
  agc_subnet_cidr     = module.network.subnet_cidrs["agc"]
  tags                = merge(local.tags, { "axle-plane" = "network" })
}

module "registry" {
  source = "../../modules/registry"

  name_prefix                   = var.name_prefix
  name_suffix                   = local.name_suffix
  location                      = var.location
  resource_group_name           = module.subscription.resource_group_names["platform"]
  sku                           = local.sizing.acr_sku
  private_endpoints_enabled     = local.acr_pe
  private_endpoint_subnet_id    = module.network.subnet_ids["private_endpoints"]
  private_dns_zone_id           = try(module.network.private_dns_zone_ids["acr"], null)
  public_network_access_enabled = local.public_access
  allowed_ip_ranges             = local.registry_ip_ranges
  cache_rules                   = var.acr_cache_rules
  tags                          = merge(local.tags, { "axle-plane" = "platform" })
}

module "dns" {
  source = "../../modules/dns"

  zone_name           = var.zone_name
  resource_group_name = module.subscription.resource_group_names["network"]
  edge_record_type    = local.agc ? "CNAME" : "A"
  edge_ipv4           = module.edge.public_ip
  edge_cname          = module.edge.hostname
  tags                = merge(local.tags, { "axle-plane" = "network" })
}

module "identities" {
  source = "../../modules/identities"

  name_prefix                  = var.name_prefix
  location                     = var.location
  platform_resource_group_name = module.subscription.resource_group_names["platform"]
  tenants_resource_group_name  = module.subscription.resource_group_names["tenants"]
  oidc_issuer_url              = module.aks.oidc_issuer_url
  mcp_servers                  = var.mcp_servers
  mcp_server_tenants           = var.mcp_server_tenants
  tenant_slugs                 = var.tenant_slugs
  tenant_module_names          = var.tenant_module_names

  platform_key_vault_id = module.keyvault.platform_key_vault_id
  tenant_key_vault_ids  = module.keyvault.tenant_key_vault_ids
  tenant_container_ids  = module.storage.tenant_container_ids
  hub_gateway_container_ids = {
    for p in ["audit", "backups", "docs"] : p => module.storage.hub_container_ids[p]
  }
  hub_pulse_container_ids = {
    for p in ["dashboards", "datasets"] : p => module.storage.hub_container_ids[p]
  }

  acr_id                     = module.registry.id
  kubelet_object_id          = module.aks.kubelet_identity.object_id
  platform_resource_group_id = module.subscription.resource_group_ids["platform"]
  data_resource_group_id     = module.subscription.resource_group_ids["data"]

  cert_manager_enabled   = true
  dns_zone_id            = module.dns.zone_id
  alb_controller_enabled = local.agc
  agc_resource_group_id  = module.subscription.resource_group_ids["network"]
  agc_subnet_id          = module.network.subnet_ids["agc"]
  node_resource_group_id = module.aks.node_resource_group_id

  github_repository_owner        = var.github_repository_owner
  github_subject_prefixes        = var.github_subject_prefixes
  image_publisher_workflows      = var.image_publisher_workflows
  terraform_runner_workflows     = var.terraform_runner_workflows
  content_publisher_repositories = var.content_publisher_repositories
  content_publisher_isolation    = var.content_publisher_isolation
  terraform_state_container_id   = var.terraform_state_container_id

  fleet_repository = var.fleet_repository
  aks_cluster_id   = module.aks.cluster_id
  aks_linked_scope_ids = merge(
    {
      control-plane = module.aks.cluster_identity_id, kubelet = module.aks.kubelet_identity.id,
      nodes-subnet  = module.network.subnet_ids["nodes"], log-workspace = module.observability.workspace_id,
    },
    { for i, id in module.network.lb_outbound_ip_ids : "egress-ip-${i}" => id },
  )
  admin_key_vault_id                  = module.keyvault.admin_key_vault_id
  installer_reader_resource_group_ids = module.subscription.resource_group_ids
  cluster_readers                     = var.cluster_readers

  control_api_cost_reader_enabled = var.control_api_cost_reader_enabled
  control_api_cost_reader_scope   = var.control_api_cost_reader_scope

  control_api_power_reader_enabled = var.control_api_power_reader_enabled
  control_api_power_reader_scope   = var.control_api_power_reader_scope

  tags = local.tags
}

module "entra" {
  source = "../../modules/entra"

  name_prefix                 = var.name_prefix
  name_suffix                 = local.name_suffix
  hub_resource_group_name     = module.subscription.resource_group_names["platform"]
  tenants_resource_group_name = module.subscription.resource_group_names["tenants"]
  auth_hostname               = var.auth_hostname
  hub_hostname                = var.hub_hostname
  hub_teams_bot_enabled       = var.hub_teams_bot_enabled
  tenants                     = var.entra_tenants

  display_name_prefix      = var.entra_display_name_prefix
  group_assignment_enabled = var.entra_group_assignment_enabled

  hub_admin_members           = var.hub_admin_members
  aks_admin_members           = var.aks_admin_members
  meeting_transcripts_enabled = var.meeting_transcripts_enabled
  meeting_transcript_members  = var.meeting_transcript_members

  admin_consent_enabled  = var.entra_admin_consent_enabled
  hub_sharepoint_enabled = var.hub_sharepoint_enabled
  hub_sharepoint_sites   = var.hub_sharepoint_sites
  rag_item_acl_enabled   = var.rag_item_acl_enabled
  secret_rotation        = var.entra_secret_rotation
  aks_oidc_issuer        = module.aks.oidc_issuer_url
  mcp_namespace          = "platform"

  platform_key_vault_id = module.keyvault.platform_key_vault_id
  tenant_key_vault_ids  = module.keyvault.tenant_key_vault_ids

  tags = local.tags
}

module "foundry" {
  source = "../../modules/foundry"

  name_prefix                   = var.name_prefix
  name_suffix                   = local.name_suffix
  location                      = var.location
  resource_group_name           = module.subscription.resource_group_names["platform"]
  private_endpoints_enabled     = local.pe
  private_endpoint_subnet_id    = module.network.subnet_ids["private_endpoints"]
  private_dns_zone_ids          = local.pe ? [for z in ["cognitiveservices", "openai", "aiservices"] : module.network.private_dns_zone_ids[z]] : []
  public_network_access_enabled = local.public_access
  allowed_ip_ranges             = local.foundry_ip_ranges
  allowed_subnet_ids            = local.paas_allowed_subnets
  deployments                   = local.foundry_deployments
  roles                         = local.foundry_roles
  key_vault_id                  = module.keyvault.platform_key_vault_id
  llm_proxy_principal_id        = module.identities.llm_proxy_principal_id
  tags                          = merge(local.tags, { "axle-plane" = "platform" })
}

# Off unless var.hibernation.enabled. Count 0 creates nothing and does not change existing resources.
module "hibernation" {
  source = "../../modules/hibernation"
  count  = var.hibernation.enabled ? 1 : 0

  name_prefix               = var.name_prefix
  location                  = var.location
  resource_group_name       = module.subscription.resource_group_names["platform"]
  aks_cluster_id            = module.aks.cluster_id
  postgres_server_ids       = [for server in values(module.postgres.servers) : server.id]
  mysql_server_ids          = [for server in module.mysql : server.id]
  resume_wait_minutes       = var.hibernation.resume_wait_minutes
  verify_timeout_minutes    = var.hibernation.verify_timeout_minutes
  control_api_invoker       = true
  control_api_principal_id  = module.identities.principal_ids["control-api"]
  schedule                  = var.hibernation.schedule
  keep_paused               = var.hibernation.keep_paused
  result_storage_account_id = var.hibernation.result_storage_account_id
  result_container_name     = var.hibernation.result_container_name
  tags                      = merge(local.tags, { "axle-plane" = "hibernation" })
}
