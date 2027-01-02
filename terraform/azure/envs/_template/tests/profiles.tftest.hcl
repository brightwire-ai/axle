# Offline plan test of both sizing profiles with mocked providers:
#   terraform init -backend=false && terraform test
# It checks Terraform-side logic only (profile defaults, for_each keys known at
# plan time, preconditions, naming); provider-side validation needs a real plan.

# The provider still validates resource ids at plan, so mocked ids are ARM-shaped.
mock_provider "azurerm" {
  mock_data "azurerm_network_service_tags" {
    defaults = { ipv4_cidrs = ["40.126.0.0/18", "20.190.128.0/18"], ipv6_cidrs = ["2603:1006:2000::/48"] }
  }
  mock_resource "azurerm_resource_group" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock" }
  }
  mock_resource "azurerm_virtual_network" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.Network/virtualNetworks/vnet-mock" }
  }
  mock_resource "azurerm_subnet" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.Network/virtualNetworks/vnet-mock/subnets/mock" }
  }
  mock_resource "azurerm_network_security_group" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.Network/networkSecurityGroups/nsg-mock" }
  }
  mock_resource "azurerm_public_ip" {
    defaults = {
      id         = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.Network/publicIPAddresses/pip-mock"
      ip_address = "198.51.100.7"
    }
  }
  mock_resource "azurerm_nat_gateway" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.Network/natGateways/ng-mock" }
  }
  mock_resource "azurerm_private_dns_zone" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.Network/privateDnsZones/privatelink.mock.azure.com" }
  }
  mock_resource "azurerm_dns_zone" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.Network/dnsZones/axle.example.com" }
  }
  mock_resource "azurerm_key_vault" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.KeyVault/vaults/kv-mock" }
  }
  mock_resource "azurerm_storage_account" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.Storage/storageAccounts/stmock" }
  }
  mock_resource "azurerm_storage_container" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.Storage/storageAccounts/stmock/blobServices/default/containers/mock" }
  }
  mock_resource "azurerm_user_assigned_identity" {
    defaults = {
      id           = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-mock"
      principal_id = "44444444-4444-4444-4444-444444444444"
      client_id    = "55555555-5555-5555-5555-555555555555"
    }
  }
  mock_resource "azurerm_log_analytics_workspace" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.OperationalInsights/workspaces/log-mock" }
  }
  mock_resource "azurerm_monitor_data_collection_rule" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.Insights/dataCollectionRules/dcr-mock" }
  }
  mock_resource "azurerm_application_load_balancer" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.ServiceNetworking/trafficControllers/agc-mock" }
  }
  mock_resource "azurerm_container_registry" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.ContainerRegistry/registries/acrmock" }
  }
  mock_resource "azurerm_cognitive_account" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.CognitiveServices/accounts/ai-mock" }
  }
  mock_resource "azurerm_cognitive_account_project" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.CognitiveServices/accounts/ai-mock/projects/axle" }
  }
  mock_resource "azurerm_postgresql_flexible_server" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.DBforPostgreSQL/flexibleServers/psql-mock" }
  }
  mock_resource "azurerm_mysql_flexible_server" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.DBforMySQL/flexibleServers/mysql-mock" }
  }
  mock_resource "azurerm_bot_service_azure_bot" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.BotService/botServices/bot-mock" }
  }
  mock_resource "azurerm_key_vault_key" {
    defaults = { versionless_id = "https://kv-mock.vault.azure.net/keys/storage-cmk" }
  }
}

mock_provider "azuread" {
  mock_data "azuread_client_config" {
    defaults = {
      object_id = "11111111-1111-1111-1111-111111111111"
      tenant_id = "00000000-0000-0000-0000-000000000000"
    }
  }
  # Microsoft Graph: every permission name the entra module can ask for must resolve.
  mock_data "azuread_service_principal" {
    defaults = {
      object_id = "77777777-7777-7777-7777-777777777777"
      app_role_ids = {
        "Team.ReadBasic.All"                        = "a0000000-0000-4000-8000-000000000000"
        "Channel.ReadBasic.All"                     = "a0000000-0000-4000-8000-000000000001"
        "Channel.Create"                            = "a0000000-0000-4000-8000-000000000002"
        "ChannelSettings.ReadWrite.All"             = "a0000000-0000-4000-8000-000000000003"
        "ChannelMember.ReadWrite.All"               = "a0000000-0000-4000-8000-000000000004"
        "ChannelMessage.Read.All"                   = "a0000000-0000-4000-8000-000000000005"
        "Chat.Read.All"                             = "a0000000-0000-4000-8000-000000000022"
        "TeamSettings.ReadWrite.All"                = "a0000000-0000-4000-8000-000000000006"
        "TeamMember.ReadWrite.All"                  = "a0000000-0000-4000-8000-000000000007"
        "TeamsTab.Read.All"                         = "a0000000-0000-4000-8000-000000000008"
        "TeamsTab.Create"                           = "a0000000-0000-4000-8000-000000000009"
        "TeamsTab.ReadWriteForTeam.All"             = "a0000000-0000-4000-8000-000000000010"
        "TeamsAppInstallation.ReadWriteForTeam.All" = "a0000000-0000-4000-8000-000000000011"
        "OnlineMeetings.Read.All"                   = "a0000000-0000-4000-8000-000000000012"
        "OnlineMeetingTranscript.Read.All"          = "a0000000-0000-4000-8000-000000000013"
        "Group.ReadWrite.All"                       = "a0000000-0000-4000-8000-000000000014"
        "User.Read.All"                             = "a0000000-0000-4000-8000-000000000015"
        "Sites.Selected"                            = "a0000000-0000-4000-8000-000000000016"
        "Sites.Create.All"                          = "a0000000-0000-4000-8000-000000000017"
        "Calendars.ReadWrite"                       = "a0000000-0000-4000-8000-000000000018"
        "Mail.ReadWrite"                            = "a0000000-0000-4000-8000-000000000019"
        "Files.Read.All"                            = "a0000000-0000-4000-8000-000000000020"
        "Mail.Send"                                 = "a0000000-0000-4000-8000-000000000021"
        "GroupMember.Read.All"                      = "a0000000-0000-4000-8000-000000000023"
      }
      oauth2_permission_scope_ids = {
        "User.Read"      = "b0000000-0000-4000-8000-000000000000"
        "openid"         = "b0000000-0000-4000-8000-000000000001"
        "email"          = "b0000000-0000-4000-8000-000000000002"
        "profile"        = "b0000000-0000-4000-8000-000000000003"
        "offline_access" = "b0000000-0000-4000-8000-000000000004"
      }
    }
  }
  mock_resource "azuread_application" {
    defaults = {
      id        = "/applications/88888888-8888-8888-8888-888888888888"
      object_id = "88888888-8888-8888-8888-888888888888"
      client_id = "99999999-9999-9999-9999-999999999999"
    }
  }
  mock_resource "azuread_service_principal" {
    defaults = {
      id        = "/servicePrincipals/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
      object_id = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
    }
  }
  mock_resource "azuread_group" {
    defaults = {
      id        = "/groups/bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"
      object_id = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"
    }
  }
  mock_resource "azuread_application_password" {
    defaults = { value = "mock-client-secret" }
  }
}
mock_provider "random" {}

# Mocks cannot fill the computed kubelet_identity block, so the aks module is
# replaced by its outputs here (a real plan covers it).
override_module {
  target = module.aks
  outputs = {
    cluster_name                  = "aks-ax1"
    cluster_id                    = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.ContainerService/managedClusters/aks-ax1"
    resource_group_name           = "rg-ax1-platform"
    oidc_issuer_url               = "https://eastus2.oic.prod-aks.azure.com/00000000-0000-0000-0000-000000000000/mock/"
    cluster_identity_principal_id = "66666666-6666-6666-6666-666666666666"
    cluster_identity_id           = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-aks-ax1"
    node_resource_group           = "rg-ax1-aks-nodes"
    node_resource_group_id        = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-aks-nodes"
    get_credentials_command       = "az aks get-credentials --resource-group rg-ax1-platform --name aks-ax1"
    api_server_service_ip         = "172.16.0.1"
    pod_cidr                      = "192.168.0.0/16"
    kubelet_identity = {
      client_id = "22222222-2222-2222-2222-222222222222"
      object_id = "33333333-3333-3333-3333-333333333333"
      id        = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-aks-nodes/providers/Microsoft.ManagedIdentity/userAssignedIdentities/aks-ax1-agentpool"
    }
  }
}

variables {
  subscription_id     = "00000000-0000-0000-0000-000000000000"
  tenant_id           = "00000000-0000-0000-0000-000000000000"
  name_prefix         = "ax1"
  zone_name           = "axle.example.com"
  auth_hostname       = "auth.axle.example.com"
  hub_hostname        = "hub.axle.example.com"
  tenant_slugs        = ["example-tenant", "second"]
  tenant_module_names = ["boards", "crm"]
  mcp_servers         = ["planka"]

  github_repository_owner = "example-org"
  image_publisher_workflows = [
    { repository = "example-apps", workflow = "build-images.yml" },
  ]
  terraform_runner_workflows = [
    { repository = "example-fleet", workflow = "terraform.yml", environment = "terraform-apply" },
  ]
  content_publisher_repositories = ["example-tenant-content", "hub-content"]

  api_server_authorized_ip_ranges = ["203.0.113.10/32"]
  operator_ip_ranges              = ["203.0.113.10"]
  budget_amount                   = 900
  budget_emails                   = ["it-admin@example.com"]

  foundry_deployments = {
    "gpt-default" = { model_name = "gpt-4.1", model_version = "2025-04-14" }
  }
}

run "small_profile" {
  command = plan

  variables {
    profile = "small"
  }

  assert {
    condition     = local.sizing.aks_sku_tier == "Free" && local.sizing.workload_node_count == 2
    error_message = "small: Free tier, two workload nodes."
  }

  assert {
    condition     = local.sizing.edge_type == "ngf" && !local.sizing.nat_gateway_enabled && !local.pe
    error_message = "small: NGF edge, no NAT Gateway, no private endpoints."
  }

  assert {
    condition     = output.ngf_namespace == "nginx-gateway" && output.agc_subnet_cidr == null
    error_message = "small: ngf_namespace for the NGF control plane, no AGC subnet."
  }

  assert {
    condition     = length(module.network.private_dns_zone_ids) == 4 && toset(keys(module.network.private_dns_zone_ids)) == toset(["postgres", "mysql", "vault", "blob"])
    error_message = "small: postgres, mysql, and the vault and blob zones for tenant_azure_api_access."
  }

  # U17: tenant pods reach storage and vaults through private endpoints (about 30 USD/month), Entra through its ranges.
  assert {
    condition     = local.sizing.tenant_azure_api_access == "private-endpoints" && local.data_pe && local.data_public_access
    error_message = "small: storage and vault private endpoints on, their firewalled public access kept for operators."
  }

  assert {
    condition     = join(",", local.node_service_endpoints) == "Microsoft.Storage,Microsoft.KeyVault,Microsoft.CognitiveServices" && length(local.paas_allowed_subnets) == 1
    error_message = "small: the nodes subnet keeps its service endpoints and firewall rules (no destroy on existing installations)."
  }

  assert {
    condition     = join(",", output.azure_api_cidrs) == "10.40.18.0/24,20.190.128.0/18,40.126.0.0/18"
    error_message = "azure_api_cidrs: the private-endpoint subnet, then the sorted AzureActiveDirectory IPv4 ranges."
  }

  assert {
    condition     = module.keyvault.tenant_key_vault_names["example-tenant"] == "kv-ax1-t-${substr(sha1("example-tenant"), 0, 8)}"
    error_message = "Tenant vault name must be kv-<prefix>-t-<sha1(slug)[0:8]>."
  }

  assert {
    condition     = length(module.hibernation) == 0 && output.hibernation_workflow_id == null && output.hibernation_workflow_name == null
    error_message = "hibernation is off by default: the runner module is not created."
  }

  assert {
    condition     = alltrue([for n in values(module.keyvault.tenant_key_vault_names) : length(n) <= 24])
    error_message = "Vault names must fit 24 characters."
  }

  assert {
    condition     = module.storage.tenant_container_names["second"]["audit"] == "second-audit"
    error_message = "Tenant containers are <slug>-<purpose>."
  }

  # Plan unit A5: the fleet reads host, egress CIDR and CA bundle for each Flexible Server.
  assert {
    condition     = output.postgres_subnet_cidr == "10.40.16.0/24" && output.mysql_subnet_cidr == "10.40.17.0/24"
    error_message = "Database subnet CIDRs come from subnet_cidrs (chart network.database.cidrs)."
  }

  assert {
    condition = alltrue([for b in [output.postgres_ca_bundle, output.mysql_ca_bundle] :
      length(regexall("-----BEGIN CERTIFICATE-----", b)) == 2 && length(regexall("-----END CERTIFICATE-----", b)) == 2
    ])
    error_message = "CA bundles carry DigiCert Global Root G2 and Microsoft RSA Root CA 2017."
  }

  # Plan unit A9: platform databases on the platform server, generated passwords under their names.js names.
  assert {
    condition = (
      toset(keys(module.postgres.platform_databases)) == toset(["keycloak", "litellm", "control_api", "planka_hub"]) &&
      module.postgres.platform_databases["keycloak"].role == "keycloak" &&
      module.postgres.platform_databases["litellm"].password_secret == "platform--llm-proxy--DB_PASSWORD" &&
      module.postgres.platform_databases["control_api"].password_secret_vault_name == "platform--control-api--DB-PASSWORD" &&
      module.postgres.platform_databases["planka_hub"].role == "planka_hub" &&
      module.postgres.platform_databases["planka_hub"].password_secret_vault_name == "platform--hub-boards--PLANKA-DB-PASSWORD"
    )
    error_message = "Databases keycloak, litellm, control_api, planka_hub with their role and password secret."
  }

  assert {
    condition = output.postgres_platform_secret_names == {
      "platform--keycloak--DB_PASSWORD"          = "platform--keycloak--DB-PASSWORD"
      "platform--keycloak--ADMIN_PASSWORD"       = "platform--keycloak--ADMIN-PASSWORD"
      "platform--llm-proxy--DB_PASSWORD"         = "platform--llm-proxy--DB-PASSWORD"
      "platform--control-api--DB_PASSWORD"       = "platform--control-api--DB-PASSWORD"
      "platform--hub-boards--PLANKA_DB_PASSWORD" = "platform--hub-boards--PLANKA-DB-PASSWORD"
    }
    error_message = "Five platform passwords in the platform vault, in-vault names per names.js."
  }

  assert {
    condition     = output.aks_api_server_service_ip == "172.16.0.1" && output.aks_pod_cidr == "192.168.0.0/16"
    error_message = "aks_api_server_service_ip and aks_pod_cidr are exposed for the Keycloak values."
  }

  assert {
    condition = (
      local.sizing.log_daily_quota_gb == 2 &&
      module.observability.daily_quota_gb == 2 &&
      module.observability.container_insights_interval == "1m" &&
      module.observability.container_insights_streams == tolist(["Microsoft-ContainerInsights-Group-Default"]) &&
      module.observability.container_insights_extension_json == jsonencode({
        dataCollectionSettings = {
          interval               = "1m"
          namespaceFilteringMode = "Off"
          enableContainerLogV2   = true
        }
      })
    )
    error_message = "small: 2 GB/day cap, and the shipped Container Insights rule (1m, every stream)."
  }
}

run "standard_profile" {
  command = plan

  variables {
    profile = "standard"
    profile_overrides = {
      workload_node_count = 4
      system_node_vm_size = "Standard_D2as_v6"
    }
    mcp_server_tenants = { planka = ["second", "example-tenant", "second"] }
  }

  assert {
    condition     = length(module.hibernation) == 0 && output.hibernation_workflow_id == null && output.hibernation_workflow_name == null
    error_message = "hibernation stays off on the standard profile unless hibernation.enabled is true."
  }

  # Plan unit A1c: the map reaches modules/identities and comes back sorted for tools/fleet/new-fleet.py.
  assert {
    condition = (
      jsonencode(output.mcp_server_tenants) == jsonencode({ planka = ["example-tenant", "second"] }) &&
      toset(keys(module.identities.mcp_tenant_vault_grants)) == toset(["planka/example-tenant", "planka/second"])
    )
    error_message = "mcp_server_tenants: output sorted and de-duplicated, one grant per (server, tenant)."
  }

  assert {
    condition     = local.sizing.aks_sku_tier == "Standard" && local.sizing.workload_node_count == 4
    error_message = "standard: Standard tier; override wins."
  }

  assert {
    condition     = local.sizing.system_node_vm_size == "Standard_D2as_v6"
    error_message = "standard: the system pool size override wins (subscriptions without D2as_v5)."
  }

  assert {
    condition     = local.sizing.edge_type == "agc" && local.sizing.nat_gateway_enabled && local.pe && local.acr_pe
    error_message = "standard: AGC edge, NAT Gateway, private endpoints everywhere."
  }

  assert {
    condition     = output.agc_subnet_cidr == module.network.subnet_cidrs["agc"] && output.agc_subnet_cidr != null && output.ngf_namespace == null
    error_message = "standard: agc_subnet_cidr is the delegated AGC subnet (chart edge.healthCheckCidrs), no NGF namespace."
  }

  assert {
    condition     = length(module.network.private_dns_zone_ids) == 8
    error_message = "standard: all eight private DNS zones."
  }

  assert {
    condition     = local.data_pe && local.data_public_access == null && output.azure_api_cidrs[0] == "10.40.18.0/24" && length(output.azure_api_cidrs) == 3
    error_message = "standard: storage and vault endpoints with public access left to the modules (off); Entra ranges rendered."
  }

  assert {
    condition     = length(module.identities.github_subjects) == 4
    error_message = "Four GitHub federated credentials expected (two workflows, two content repositories)."
  }

  assert {
    condition     = module.identities.github_subjects["content-publisher/example-tenant-content"] == "repo:example-org/example-tenant-content" && module.identities.github_subjects["content-publisher/hub-content"] == "repo:example-org/hub-content"
    error_message = "content-publisher credentials bind the whole repository (subject repo:<owner>/<repo>)."
  }

  assert {
    condition     = contains(keys(output.identity_client_ids), "content-publisher") && contains(keys(module.identities.github_subjects), "image-publisher/example-apps/build-images.yml")
    error_message = "content-publisher is a GitHub identity beside image-publisher and terraform-ci."
  }

  assert {
    condition     = length(output.content_publisher_client_ids) == 0 && length(module.identities.content_publisher_client_ids) == 0
    error_message = "content_publisher_isolation defaults to shared: no per-tenant publisher client ids."
  }

  assert {
    condition     = toset(keys(module.identities.content_publisher_scopes)) == toset(["example-tenant/dashboards", "example-tenant/docs", "second/dashboards", "second/docs", "hub/dashboards", "hub/docs"])
    error_message = "content-publisher writes exactly the tenant dashboards/docs containers and the hub's."
  }

  assert {
    condition = (
      local.sizing.log_daily_quota_gb == -1 &&
      module.observability.daily_quota_gb == -1 &&
      module.observability.container_insights_interval == "1m" &&
      module.observability.container_insights_streams == tolist(["Microsoft-ContainerInsights-Group-Default"])
    )
    error_message = "standard: no log cap, and the shipped Container Insights rule, even with other overrides set."
  }
}

# --- Entra (modules/entra): one tenant with every flag on ------------------------

run "entra_all_flags" {
  command = plan

  variables {
    profile                     = "small"
    hub_admin_members           = ["dddddddd-dddd-dddd-dddd-dddddddddddd"]
    aks_admin_members           = ["eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee"]
    meeting_transcripts_enabled = true
    entra_admin_consent_enabled = true
    hub_sharepoint_enabled      = true
    hub_sharepoint_sites        = [{ site = "example.sharepoint.com:/sites/hub", role = "read" }]
    rag_item_acl_enabled        = true
    entra_secret_rotation       = { "example-tenant/graph" = "2027-01" }
    entra_tenants = {
      "example-tenant" = {
        hostname                   = "example-tenant.axle.example.com"
        crm_hostname               = "example-tenant-crm.axle.example.com"
        teams_bot                  = true
        bot_files_read_all_enabled = true
        bot_chat_read_all_enabled  = true
        twenty                     = true
        mail                       = true
        mail_mailboxes             = ["contact@example.com"]
        graph_mailboxes            = ["agent@example.com"]
        sharepoint_sites           = [{ site = "example.sharepoint.com:/sites/example-site" }]
        sign_in_group_object_ids   = ["cccccccc-cccc-cccc-cccc-cccccccccccc"]
      }
    }
  }

  assert {
    condition = toset(keys(output.entra_application_client_ids)) == toset([
      "hub-bot", "hub-broker", "hub-sharepoint", "example-tenant/rag-item-acl", "example-tenant/bot", "example-tenant/graph",
      "example-tenant/broker", "example-tenant/twenty", "example-tenant/mail",
    ])
    error_message = "Hub bot, hub broker, hub SharePoint reader, the spoke RAG verifier and the five tenant apps expected."
  }

  assert {
    condition = (
      contains(keys(output.graph_permissions.apps), "example-tenant/rag-item-acl") &&
      !contains(keys(output.graph_permissions.apps), "rag-item-acl") &&
      output.graph_permissions.apps["example-tenant/rag-item-acl"].tenant == "example-tenant" &&
      toset([for r in output.graph_permissions.apps["example-tenant/rag-item-acl"].applicationRoles : r.name]) == toset(["Files.Read.All", "GroupMember.Read.All"])
    )
    error_message = "graph_permissions lists the spoke RAG verifier, with its two Graph roles, and not the retired shared app."
  }

  assert {
    condition = (
      output.entra_spoke_bot_read_flags["example-tenant"].bot_files_read_all_enabled &&
      output.entra_spoke_bot_read_flags["example-tenant"].bot_chat_read_all_enabled
    )
    error_message = "The fleet renderer reads both channel-image flags from this output."
  }

  assert {
    condition     = module.entra.hub_broker_assignees == ["axle-hub-admins"]
    error_message = "With group assignment the hub broker is assigned to axle-hub-admins only."
  }

  # Previous 24, plus hub SharePoint reader 3 (platform vault) and one RAG verifier secret.
  assert {
    condition     = length(output.entra_key_vault_secrets) == 28
    error_message = "28 Key Vault secrets expected."
  }

  assert {
    condition = (
      output.entra_key_vault_secrets["tenant--example-tenant--TENANT_MSTEAMS_APP_PASSWORD"].name == "tenant--TENANT-MSTEAMS-APP-PASSWORD" &&
      output.entra_key_vault_secrets["tenant--example-tenant--TENANT_MSTEAMS_APP_PASSWORD"].vault == "tenant/example-tenant" &&
      output.entra_key_vault_secrets["int--sharepoint--example-tenant--CLIENT_SECRET"].name == "int--sharepoint--CLIENT-SECRET" &&
      output.entra_key_vault_secrets["int--mail--example-tenant--TENANT_ID"].name == "int--mail--TENANT-ID" &&
      output.entra_key_vault_secrets["tenant--example-tenant--TWENTY_MICROSOFT_CLIENT_ID"].name == "tenant--TWENTY-MICROSOFT-CLIENT-ID" &&
      output.entra_key_vault_secrets["platform--keycloak--example-tenant--MICROSOFT_IDP_CLIENT_ID"].name == "platform--keycloak--example-tenant--MICROSOFT-IDP-CLIENT-ID" &&
      output.entra_key_vault_secrets["platform--keycloak--example-tenant--MICROSOFT_IDP_CLIENT_ID"].vault == "platform" &&
      output.entra_key_vault_secrets["platform--keycloak--MICROSOFT_IDP_CLIENT_SECRET"].name == "platform--keycloak--MICROSOFT-IDP-CLIENT-SECRET" &&
      output.entra_key_vault_secrets["platform--hub-msteams--APP_ID"].name == "platform--hub-msteams--APP-ID" &&
      output.entra_key_vault_secrets["int--sharepoint--hub--CLIENT_SECRET"].name == "int--sharepoint--hub--CLIENT-SECRET" &&
      output.entra_key_vault_secrets["int--sharepoint--hub--CLIENT_SECRET"].vault == "platform" &&
      output.entra_key_vault_secrets["tenant--example-tenant--RAG_ITEM_ACL_GRAPH_CLIENT_SECRET"].name == "tenant--RAG-ITEM-ACL-GRAPH-CLIENT-SECRET" &&
      output.entra_key_vault_secrets["tenant--example-tenant--RAG_ITEM_ACL_GRAPH_CLIENT_SECRET"].vault == "tenant/example-tenant"
    )
    error_message = "In-vault names must follow names.js keyVaultSecretName()."
  }

  assert {
    condition = (
      output.entra_bots["example-tenant"].endpoint == "https://example-tenant.axle.example.com/api/messages" &&
      output.entra_bots["hub"].endpoint == "https://hub.axle.example.com/api/messages" &&
      output.entra_bots["example-tenant"].name == "bot-ax1-${substr(sha1(var.subscription_id), 0, 8)}-t-example-tenant"
    )
    error_message = "Bot endpoints are https://<host>/api/messages; names bot-<prefix>-<suffix>-{hub,t-<slug>}."
  }

  assert {
    condition     = output.teams_manifest_inputs["example-tenant"].validDomains == ["example-tenant.axle.example.com"] && length(output.teams_manifest_inputs) == 1
    error_message = "teams_manifest_inputs: one entry per tenant bot with validDomains = [hostname]."
  }

  assert {
    condition = (
      length(output.m365_post_consent_inputs.mailApps) == 1 &&
      output.m365_post_consent_inputs.mailApps[0].mailboxes == tolist(["contact@example.com"]) &&
      output.m365_post_consent_inputs.siteGrants[0].sites[0].role == "write" &&
      output.m365_post_consent_inputs.siteGrants[1].slug == "hub" &&
      output.m365_post_consent_inputs.siteGrants[1].sites[0].role == "read" &&
      length(output.m365_post_consent_inputs.graphMailboxApps) == 1 &&
      output.m365_post_consent_inputs.graphMailboxApps[0].mailboxes == tolist(["agent@example.com"]) &&
      toset(output.m365_post_consent_inputs.graphMailboxApps[0].roles) == toset(["Application Mail.ReadWrite", "Application Calendars.ReadWrite"]) &&
      output.m365_post_consent_inputs.meetingTranscripts.policyName == "axle-meetings-ax1"
    )
    error_message = "Post-consent inputs: one mail app, spoke and hub site grants, Graph mailbox scope, the transcript policy."
  }

  assert {
    condition     = length(output.entra_admin_consent_urls) == 0
    error_message = "Terraform grants consent when entra_admin_consent_enabled is true, so no admin opens a URL."
  }
}

# admin_consent_enabled false: only delegated apps, and each URL's redirect_uri is registered on that app.
run "entra_consent_urls" {
  command = plan

  module {
    source = "../../modules/entra"
  }

  variables {
    name_prefix                 = "ax1"
    name_suffix                 = "abcd1234"
    hub_resource_group_name     = "rg-ax1-platform"
    tenants_resource_group_name = "rg-ax1-tenants"
    auth_hostname               = "auth.axle.example.com"
    hub_hostname                = "hub.axle.example.com"
    aks_oidc_issuer             = "https://eastus2.oic.prod-aks.azure.com/00000000-0000-0000-0000-000000000000/mock/"
    platform_key_vault_id       = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.KeyVault/vaults/kv-ax1-platform"
    tenant_key_vault_ids = {
      "example-tenant" = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.KeyVault/vaults/kv-ax1-t-mock"
    }
    admin_consent_enabled = false
    tenants = {
      "example-tenant" = {
        hostname                 = "example-tenant.axle.example.com"
        crm_hostname             = "example-tenant-crm.axle.example.com"
        teams_bot                = true
        twenty                   = true
        mail                     = true
        graph                    = true
        sign_in_group_object_ids = ["cccccccc-cccc-cccc-cccc-cccccccccccc"]
      }
    }
  }

  assert {
    condition = (
      toset(keys(output.admin_consent_urls)) == toset(["hub-broker", "example-tenant/broker", "example-tenant/twenty"]) &&
      !contains(keys(output.admin_consent_urls), "hub-bot") &&
      !contains(keys(output.admin_consent_urls), "example-tenant/graph") &&
      !contains(keys(output.admin_consent_urls), "example-tenant/mail")
    )
    error_message = "Consent URLs are the broker and Twenty apps only."
  }

  # The consent URL string includes the app client id, which a plan does not know yet, so this
  # checks the registered reply URL. outputs.tf appends that same URI as redirect_uri.
  assert {
    condition = (
      contains(tolist(azuread_application.app["hub-broker"].web[0].redirect_uris), "https://login.microsoftonline.com/common/oauth2/nativeclient") &&
      contains(tolist(azuread_application.app["example-tenant/broker"].web[0].redirect_uris), "https://login.microsoftonline.com/common/oauth2/nativeclient") &&
      contains(tolist(azuread_application.app["example-tenant/twenty"].web[0].redirect_uris), "https://login.microsoftonline.com/common/oauth2/nativeclient") &&
      length(azuread_application.app["hub-bot"].web) == 0 &&
      length(azuread_application.app["example-tenant/mail"].web) == 0 &&
      length(azuread_application.app["example-tenant/graph"].web) == 0
    )
    error_message = "The consent landing URI is registered on the broker and Twenty apps only."
  }

  assert {
    condition = (
      length(azuread_app_role_assignment.graph) == 0 &&
      length(azuread_service_principal_delegated_permission_grant.graph) == 0
    )
    error_message = "admin_consent_enabled false plans no Graph consent resources."
  }

  assert {
    condition = (
      output.graph_permissions.adminConsentEnabled == false &&
      toset(keys(output.graph_permissions.apps)) == toset([
        "hub-bot",
        "hub-broker",
        "example-tenant/bot",
        "example-tenant/graph",
        "example-tenant/broker",
        "example-tenant/twenty",
        "example-tenant/mail",
      ]) &&
      length(output.graph_permissions.apps["example-tenant/mail"].applicationRoles) == 0 &&
      contains([for f in output.graph_permissions.apps["example-tenant/mail"].followUps : f.name], "Mail.Send") &&
      !contains([for r in output.graph_permissions.apps["example-tenant/graph"].applicationRoles : r.name], "Mail.ReadWrite") &&
      !contains([for r in output.graph_permissions.apps["example-tenant/graph"].applicationRoles : r.name], "Calendars.ReadWrite") &&
      contains([for f in output.graph_permissions.apps["example-tenant/graph"].followUps : f.name], "Mail.ReadWrite") &&
      contains([for f in output.graph_permissions.apps["example-tenant/graph"].followUps : f.name], "Calendars.ReadWrite") &&
      contains([for f in output.graph_permissions.apps["example-tenant/graph"].followUps : f.name], "Sites.Selected")
    )
    error_message = "graph_permissions lists every Entra app and keeps Exchange-scoped and Sites.Selected follow-ups out of tenant-wide applicationRoles."
  }
}

# Opt-in consent with the new flags off: meeting, chat, and file reads are absent, and nothing else is added.
run "entra_consent_flags_off" {
  command = plan

  module {
    source = "../../modules/entra"
  }

  variables {
    name_prefix                 = "ax1"
    name_suffix                 = "abcd1234"
    hub_resource_group_name     = "rg-ax1-platform"
    tenants_resource_group_name = "rg-ax1-tenants"
    auth_hostname               = "auth.axle.example.com"
    hub_hostname                = "hub.axle.example.com"
    aks_oidc_issuer             = "https://eastus2.oic.prod-aks.azure.com/00000000-0000-0000-0000-000000000000/mock/"
    platform_key_vault_id       = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.KeyVault/vaults/kv-ax1-platform"
    tenant_key_vault_ids = {
      "example-tenant" = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.KeyVault/vaults/kv-ax1-t-mock"
    }
    admin_consent_enabled       = true
    meeting_transcripts_enabled = false
    tenants = {
      "example-tenant" = {
        hostname     = "example-tenant.axle.example.com"
        teams_bot    = true
        realm_broker = false
        twenty       = false
        mail         = false
        graph        = true
      }
    }
  }

  assert {
    condition = (
      contains(keys(azuread_app_role_assignment.graph), "example-tenant/graph/Sites.Selected") &&
      contains(keys(azuread_app_role_assignment.graph), "example-tenant/bot/ChannelMessage.Read.All") &&
      contains(keys(azuread_app_role_assignment.graph), "example-tenant/bot/User.Read.All") &&
      contains(keys(azuread_app_role_assignment.graph), "hub-bot/ChannelMessage.Read.All") &&
      !contains(keys(azuread_app_role_assignment.graph), "example-tenant/bot/Files.Read.All") &&
      !contains(keys(azuread_app_role_assignment.graph), "example-tenant/bot/Chat.Read.All") &&
      !contains(keys(azuread_app_role_assignment.graph), "example-tenant/graph/OnlineMeetings.Read.All") &&
      !contains(keys(azuread_app_role_assignment.graph), "example-tenant/graph/OnlineMeetingTranscript.Read.All") &&
      !contains(keys(azuread_app_role_assignment.graph), "example-tenant/graph/Mail.ReadWrite") &&
      !contains(keys(azuread_app_role_assignment.graph), "example-tenant/graph/Calendars.ReadWrite") &&
      length(azuread_app_role_assignment.graph) == 21
    )
    error_message = "Flags off remove meeting, chat, and file grants and do not add a wider role. 16 base Graph roles, 2 bot roles, 3 hub bot roles."
  }
}

# Hub SharePoint reader and RAG verifier exist, and Terraform does not consent them.
run "entra_unmanaged_apps_are_not_consented" {
  command = plan

  module {
    source = "../../modules/entra"
  }

  variables {
    name_prefix                 = "ax1"
    name_suffix                 = "abcd1234"
    hub_resource_group_name     = "rg-ax1-platform"
    tenants_resource_group_name = "rg-ax1-tenants"
    auth_hostname               = "auth.axle.example.com"
    hub_hostname                = "hub.axle.example.com"
    aks_oidc_issuer             = "https://eastus2.oic.prod-aks.azure.com/00000000-0000-0000-0000-000000000000/mock/"
    platform_key_vault_id       = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.KeyVault/vaults/kv-ax1-platform"
    tenant_key_vault_ids = {
      "example-tenant" = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.KeyVault/vaults/kv-ax1-t-mock"
    }
    admin_consent_enabled  = true
    hub_sharepoint_enabled = true
    hub_sharepoint_sites   = [{ site = "example.sharepoint.com:/sites/hub", role = "read" }]
    rag_item_acl_enabled   = true
    tenants = {
      "example-tenant" = {
        hostname     = "example-tenant.axle.example.com"
        teams_bot    = false
        realm_broker = false
        graph        = false
      }
      "other-spoke" = {
        hostname             = "other-spoke.axle.example.com"
        teams_bot            = false
        realm_broker         = false
        graph                = false
        rag_item_acl_enabled = false
      }
    }
  }

  assert {
    condition = (
      azuread_application.app["hub-sharepoint"].display_name == "Axle hub SharePoint reader" &&
      azuread_application.app["example-tenant/rag-item-acl"].display_name == "Axle RAG verifier (example-tenant)" &&
      !contains(keys(azuread_application.app), "rag-item-acl") &&
      !contains(keys(azuread_application.app), "other-spoke/rag-item-acl") &&
      !contains(keys(output.key_vault_secrets), "tenant--other-spoke--RAG_ITEM_ACL_GRAPH_CLIENT_SECRET") &&
      !contains(keys(azuread_app_role_assignment.graph), "hub-sharepoint/Sites.Selected") &&
      !contains(keys(azuread_app_role_assignment.graph), "example-tenant/rag-item-acl/Files.Read.All") &&
      !contains(keys(azuread_app_role_assignment.graph), "example-tenant/rag-item-acl/GroupMember.Read.All") &&
      output.key_vault_secrets["int--sharepoint--hub--CLIENT_ID"].vault == "platform" &&
      output.key_vault_secrets["tenant--example-tenant--RAG_ITEM_ACL_GRAPH_CLIENT_SECRET"].vault == "tenant/example-tenant" &&
      output.m365_post_consent_inputs.siteGrants[0].slug == "hub"
    )
    error_message = "The hub SharePoint reader and each spoke RAG verifier are created without Graph admin consent."
  }
}

# The module on its own, so resource attributes are visible to the assertions.
run "entra_module_all_flags" {
  command = plan

  module {
    source = "../../modules/entra"
  }

  variables {
    name_prefix                 = "ax1"
    name_suffix                 = "abcd1234"
    hub_resource_group_name     = "rg-ax1-platform"
    tenants_resource_group_name = "rg-ax1-tenants"
    auth_hostname               = "auth.axle.example.com"
    hub_hostname                = "hub.axle.example.com"
    aks_oidc_issuer             = "https://eastus2.oic.prod-aks.azure.com/00000000-0000-0000-0000-000000000000/mock/"
    platform_key_vault_id       = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.KeyVault/vaults/kv-ax1-platform"
    tenant_key_vault_ids = {
      "example-tenant" = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.KeyVault/vaults/kv-ax1-t-mock"
    }
    admin_consent_enabled = true
    tenants = {
      "example-tenant" = {
        hostname                   = "example-tenant.axle.example.com"
        crm_hostname               = "example-tenant-crm.axle.example.com"
        teams_bot                  = true
        bot_files_read_all_enabled = true
        bot_chat_read_all_enabled  = true
        twenty                     = true
        mail                       = true
        sign_in_group_object_ids   = ["cccccccc-cccc-cccc-cccc-cccccccccccc"]
      }
    }
    hub_admin_members           = ["dddddddd-dddd-dddd-dddd-dddddddddddd"]
    meeting_transcripts_enabled = true
    secret_rotation             = { "example-tenant/graph" = "2027-01" }
  }

  assert {
    condition = (
      azuread_service_principal.app["hub-broker"].app_role_assignment_required &&
      azuread_service_principal.app["example-tenant/broker"].app_role_assignment_required &&
      azuread_service_principal.app["example-tenant/twenty"].app_role_assignment_required &&
      !azuread_service_principal.app["example-tenant/graph"].app_role_assignment_required
    )
    error_message = "Assignment required on the hub broker, the realm broker and Twenty only."
  }

  assert {
    condition = (
      azuread_application.app["example-tenant/twenty"].sign_in_audience == "AzureADMultipleOrgs" &&
      azuread_application.app["example-tenant/bot"].sign_in_audience == "AzureADMyOrg" &&
      one(azuread_application.app["example-tenant/broker"].web[0].redirect_uris) == "https://auth.axle.example.com/realms/client-example-tenant/broker/microsoft/endpoint" &&
      one(azuread_application.app["hub-broker"].web[0].redirect_uris) == "https://auth.axle.example.com/realms/hub/broker/microsoft/endpoint" &&
      contains(azuread_application.app["example-tenant/twenty"].web[0].redirect_uris, "https://example-tenant-crm.axle.example.com/auth/microsoft-apis/get-access-token")
    )
    error_message = "Audiences and redirect URIs per the design."
  }

  assert {
    condition = (
      contains(keys(azuread_app_role_assignment.graph), "example-tenant/bot/Files.Read.All") &&
      contains(keys(azuread_app_role_assignment.graph), "example-tenant/bot/ChannelMessage.Read.All") &&
      contains(keys(azuread_app_role_assignment.graph), "example-tenant/bot/Chat.Read.All") &&
      contains(keys(azuread_app_role_assignment.graph), "example-tenant/bot/User.Read.All") &&
      contains(keys(azuread_app_role_assignment.graph), "example-tenant/graph/Sites.Selected") &&
      contains(keys(azuread_app_role_assignment.graph), "example-tenant/graph/OnlineMeetings.Read.All") &&
      contains(keys(azuread_app_role_assignment.graph), "example-tenant/graph/OnlineMeetingTranscript.Read.All") &&
      !contains(keys(azuread_app_role_assignment.graph), "example-tenant/mail/Mail.Send") &&
      !contains(keys(azuread_app_role_assignment.graph), "example-tenant/graph/Mail.Send") &&
      !contains(keys(azuread_app_role_assignment.graph), "example-tenant/graph/Mail.ReadWrite") &&
      !contains(keys(azuread_app_role_assignment.graph), "example-tenant/graph/Calendars.ReadWrite") &&
      contains(keys(azuread_app_role_assignment.graph), "hub-bot/Team.ReadBasic.All") &&
      contains(keys(azuread_app_role_assignment.graph), "hub-bot/Channel.ReadBasic.All") &&
      contains(keys(azuread_app_role_assignment.graph), "hub-bot/ChannelMessage.Read.All") &&
      length(azuread_app_role_assignment.graph) == 25
    )
    error_message = "Opt-in consent: bot file and chat reads, meeting roles, 16 base Graph roles, hub bot's three reads. No tenant-wide Mail.ReadWrite, Calendars.ReadWrite, or Mail.Send."
  }

  assert {
    condition = (
      toset(azuread_service_principal_delegated_permission_grant.graph["example-tenant/twenty"].claim_values) == toset(["openid", "email", "profile", "offline_access", "User.Read"]) &&
      toset(azuread_service_principal_delegated_permission_grant.graph["hub-broker"].claim_values) == toset(["openid", "profile", "email", "User.Read"]) &&
      toset(azuread_service_principal_delegated_permission_grant.graph["example-tenant/broker"].claim_values) == toset(["User.Read"])
    )
    error_message = "Delegated grants: Twenty OIDC set, the hub broker OIDC + User.Read (plan unit A9), realm brokers User.Read."
  }

  # Plan unit A9: security-group claims on the sign-in brokers; the hub broker's ID token also carries the names.
  assert {
    condition = (
      toset(azuread_application.app["hub-broker"].group_membership_claims) == toset(["SecurityGroup"]) &&
      toset(azuread_application.app["example-tenant/broker"].group_membership_claims) == toset(["SecurityGroup"]) &&
      azuread_application.app["example-tenant/graph"].group_membership_claims == null &&
      toset([for c in azuread_application.app["hub-broker"].optional_claims[0].id_token : c.name]) == toset(["given_name", "family_name"]) &&
      length(azuread_application.app["example-tenant/broker"].optional_claims) == 0
    )
    error_message = "groups claim on both brokers only; given_name/family_name on the hub broker's ID token."
  }

  assert {
    condition = (
      length(azuread_application_federated_identity_credential.graph) == 3 &&
      azuread_application_federated_identity_credential.graph["example-tenant/sharepoint"].subject == "system:serviceaccount:platform:mcp-sharepoint"
    )
    error_message = "Graph app federated to the three MCP service accounts."
  }

  assert {
    condition = (
      azurerm_bot_service_azure_bot.bot["example-tenant"].microsoft_app_type == "SingleTenant" &&
      length(azurerm_bot_channel_ms_teams.bot) == 2 &&
      azuread_application_password.app["example-tenant/graph"].rotate_when_changed.rotation == "2027-01" &&
      keys(azurerm_role_assignment.deployer_tenant_vault) == ["example-tenant"] &&
      azurerm_key_vault_secret.entra["int--outlook--example-tenant--CLIENT_ID"].tags["axle-name"] == "int--outlook--example-tenant--CLIENT_ID" &&
      length(azuread_app_role_assignment.sign_in) == 2 &&
      length(azuread_group.meeting_transcripts) == 1
    )
    error_message = "Bots, rotation token, deployer vault grant, axle-name tag, sign-in assignments, transcript group."
  }
}

# Plan unit A9: the postgres module on its own, so the platform database and secret resources are visible.
run "postgres_module_platform_databases" {
  command = plan

  module {
    source = "../../modules/postgres"
  }

  variables {
    name_prefix           = "ax1"
    name_suffix           = "abcd1234"
    location              = "eastus2"
    resource_group_name   = "rg-ax1-data"
    delegated_subnet_id   = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.Network/virtualNetworks/vnet-mock/subnets/postgres"
    private_dns_zone_id   = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.Network/privateDnsZones/privatelink.postgres.database.azure.com"
    key_vault_id          = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.KeyVault/vaults/kv-ax1-platform"
    delegated_subnet_cidr = "10.40.16.0/24"
  }

  assert {
    condition = (
      toset(keys(azurerm_postgresql_flexible_server_database.platform)) == toset(["keycloak", "litellm", "control_api", "planka_hub"]) &&
      azurerm_postgresql_flexible_server_database.platform["keycloak"].charset == "UTF8"
    )
    error_message = "Databases keycloak, litellm, control_api and planka_hub on the platform server."
  }

  assert {
    condition = alltrue([for k, s in azurerm_key_vault_secret.platform :
      s.tags["axle-name"] == k && s.name == replace(k, "_", "-") && s.key_vault_id == var.key_vault_id
    ]) && length(azurerm_key_vault_secret.platform) == 5
    error_message = "Five platform passwords in the platform vault, tagged axle-name, in-vault names per names.js."
  }

  assert {
    condition     = random_password.platform["platform--keycloak--ADMIN_PASSWORD"].length == 32 && random_password.platform["platform--keycloak--DB_PASSWORD"].override_special == "-_.~"
    error_message = "Generated passwords: 32 characters, URL-safe specials."
  }
}

run "postgres_module_without_platform_databases" {
  command = plan

  module {
    source = "../../modules/postgres"
  }

  variables {
    name_prefix                = "ax1"
    name_suffix                = "abcd1234"
    location                   = "eastus2"
    resource_group_name        = "rg-ax1-data"
    delegated_subnet_id        = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.Network/virtualNetworks/vnet-mock/subnets/postgres"
    private_dns_zone_id        = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.Network/privateDnsZones/privatelink.postgres.database.azure.com"
    key_vault_id               = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.KeyVault/vaults/kv-ax1-platform"
    platform_databases_enabled = false
  }

  assert {
    condition     = length(azurerm_postgresql_flexible_server_database.platform) == 0 && length(azurerm_key_vault_secret.platform) == 0
    error_message = "platform_databases_enabled = false creates no database and no password."
  }

  assert {
    condition     = length(azurerm_postgresql_flexible_server_database.tenant) == 0 && length(azurerm_key_vault_secret.tenant) == 0
    error_message = "No tenant_slugs: no tenant database and no tenant password."
  }
}

# Plan unit A16d: per tenant, each database-backed module gets its database and a generated role password in the
# tenant vault, under the names tools/migrate/mint-tenant-secrets.sh used.
run "postgres_module_tenant_databases" {
  command = plan

  module {
    source = "../../modules/postgres"
  }

  variables {
    name_prefix         = "ax1"
    name_suffix         = "abcd1234"
    location            = "eastus2"
    resource_group_name = "rg-ax1-data"
    delegated_subnet_id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.Network/virtualNetworks/vnet-mock/subnets/postgres"
    private_dns_zone_id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.Network/privateDnsZones/privatelink.postgres.database.azure.com"
    key_vault_id        = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.KeyVault/vaults/kv-ax1-platform"
    tenant_slugs        = ["example-tenant", "second"]
    tenant_module_names = ["planka", "rag-api", "open-webui", "docs", "akaunting"]
    tenant_key_vault_ids = {
      example-tenant = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-tenants/providers/Microsoft.KeyVault/vaults/kv-ax1-t-dc6d2bbc"
      second         = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-tenants/providers/Microsoft.KeyVault/vaults/kv-ax1-t-0ab1c2d3"
    }
  }

  assert {
    condition = toset(keys(azurerm_postgresql_flexible_server_database.tenant)) == toset([
      "example-tenant/planka", "example-tenant/rag-api", "example-tenant/open-webui", "second/planka", "second/rag-api", "second/open-webui",
    ])
    error_message = "One database per tenant and database-backed module (docs has none, akaunting is MySQL)."
  }

  assert {
    condition = (
      azurerm_postgresql_flexible_server_database.tenant["example-tenant/planka"].name == "planka_example_tenant" &&
      azurerm_postgresql_flexible_server_database.tenant["example-tenant/rag-api"].name == "example_tenant_rag" &&
      azurerm_postgresql_flexible_server_database.tenant["second/open-webui"].name == "openwebui_second" &&
      output.tenant_databases["example-tenant/rag-api"].role == "rag_example_tenant" &&
      output.tenant_databases["example-tenant/planka"].role == "planka_example_tenant"
    )
    error_message = "Database and role names as mint-tenant-secrets.sh and gen-sql-prepare.py use them."
  }

  assert {
    condition = (
      azurerm_key_vault_secret.tenant["example-tenant/planka"].name == "tenant--PLANKA-DB-PASSWORD" &&
      azurerm_key_vault_secret.tenant["example-tenant/planka"].tags["axle-name"] == "tenant--example-tenant--PLANKA_DB_PASSWORD" &&
      azurerm_key_vault_secret.tenant["example-tenant/planka"].key_vault_id == var.tenant_key_vault_ids["example-tenant"] &&
      azurerm_key_vault_secret.tenant["second/rag-api"].name == "tenant--RAG-DB-PASSWORD" &&
      azurerm_key_vault_secret.tenant["second/rag-api"].key_vault_id == var.tenant_key_vault_ids["second"] &&
      azurerm_key_vault_secret.tenant["second/open-webui"].tags["axle-name"] == "tenant--second--OPENWEBUI_DB_PASSWORD" &&
      random_password.tenant["second/planka"].length == 32
    )
    error_message = "Passwords in the tenant's own vault under the names.js in-vault name, tagged axle-name."
  }
}

run "mysql_module_tenant_databases" {
  command = plan

  module {
    source = "../../modules/mysql"
  }

  variables {
    name_prefix         = "ax1"
    name_suffix         = "abcd1234"
    location            = "eastus2"
    resource_group_name = "rg-ax1-data"
    delegated_subnet_id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.Network/virtualNetworks/vnet-mock/subnets/mysql"
    private_dns_zone_id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.Network/privateDnsZones/privatelink.mysql.database.azure.com"
    key_vault_id        = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-mock/providers/Microsoft.KeyVault/vaults/kv-ax1-platform"
    tenant_slugs        = ["example-tenant", "second"]
    tenant_module_names = ["planka", "akaunting"]
    tenant_key_vault_ids = {
      example-tenant = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-tenants/providers/Microsoft.KeyVault/vaults/kv-ax1-t-dc6d2bbc"
      second         = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-tenants/providers/Microsoft.KeyVault/vaults/kv-ax1-t-0ab1c2d3"
    }
  }

  assert {
    condition = (
      toset(keys(azurerm_mysql_flexible_database.tenant)) == toset(["example-tenant", "second"]) &&
      azurerm_mysql_flexible_database.tenant["example-tenant"].name == "akaunting_example_tenant" &&
      azurerm_mysql_flexible_database.tenant["example-tenant"].charset == "utf8mb4" &&
      azurerm_key_vault_secret.tenant["second"].name == "tenant--AKAUNTING-DB-PASSWORD" &&
      azurerm_key_vault_secret.tenant["second"].tags["axle-name"] == "tenant--second--AKAUNTING_DB_PASSWORD" &&
      azurerm_key_vault_secret.tenant["second"].key_vault_id == var.tenant_key_vault_ids["second"]
    )
    error_message = "akaunting_<slug> per tenant, its password in the tenant vault as tenant--<slug>--AKAUNTING_DB_PASSWORD."
  }
}

# Plan unit A16: the fleet's install and adopt-release workflows get their own GitHub OIDC identities.
run "fleet_install_identities" {
  command = plan

  variables {
    profile          = "small"
    fleet_repository = "example-fleet"
  }

  assert {
    condition = (
      contains(keys(output.identity_client_ids), "installer") &&
      contains(keys(output.identity_client_ids), "release-importer")
    )
    error_message = "identity_client_ids carries installer and release-importer when fleet_repository is set."
  }

  assert {
    condition = output.github_federated_subjects["installer/example-fleet/install.yml"] == (
      "repo:example-org/example-fleet:ref:refs/heads/main:job_workflow_ref:example-org/example-fleet/.github/workflows/install.yml@refs/heads/main"
    )
    error_message = "installer is federated to the fleet's install.yml at main."
  }

  assert {
    condition = output.github_federated_subjects["release-importer/example-fleet/adopt-release.yml"] == (
      "repo:example-org/example-fleet:ref:refs/heads/main:job_workflow_ref:example-org/example-fleet/.github/workflows/adopt-release.yml@refs/heads/main"
    )
    error_message = "release-importer is federated to the fleet's adopt-release.yml at main."
  }
}

run "no_fleet_repository_no_install_identities" {
  command = plan

  variables {
    profile = "small"
  }

  assert {
    condition     = !contains(keys(output.identity_client_ids), "installer") && !contains(keys(output.identity_client_ids), "release-importer")
    error_message = "Without fleet_repository there is no installer or release-importer."
  }
}

run "identities_module_installer_roles" {
  command = plan

  module {
    source = "../../modules/identities"
  }

  variables {
    name_prefix                  = "ax1"
    location                     = "eastus2"
    platform_resource_group_name = "rg-ax1-platform"
    tenants_resource_group_name  = "rg-ax1-tenants"
    oidc_issuer_url              = "https://eastus2.oic.prod-aks.azure.com/00000000-0000-0000-0000-000000000000/mock/"
    platform_key_vault_id        = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.KeyVault/vaults/kv-ax1-platform"
    admin_key_vault_id           = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.KeyVault/vaults/kv-ax1-admin"
    acr_id                       = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.ContainerRegistry/registries/acrax1"
    aks_cluster_id               = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.ContainerService/managedClusters/aks-ax1"
    kubelet_object_id            = "33333333-3333-3333-3333-333333333333"
    platform_resource_group_id   = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform"
    data_resource_group_id       = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-data"
    dns_zone_id                  = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-network/providers/Microsoft.Network/dnsZones/axle.example.com"
    installer_reader_resource_group_ids = {
      platform = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform"
      data     = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-data"
    }
    github_repository_owner = "example-org"
    fleet_repository        = "example-fleet"
    github_subject_prefixes = { "example-fleet" = "repo:example-org@123456/example-fleet@456789" }
    # The file-level variables are the env's; this module run starts from none of them.
    tenant_slugs                   = []
    tenant_module_names            = []
    mcp_servers                    = []
    image_publisher_workflows      = []
    terraform_runner_workflows     = []
    content_publisher_repositories = []
  }

  assert {
    condition = (
      azurerm_role_assignment.installer_cluster["admin"].role_definition_name == "Azure Kubernetes Service RBAC Cluster Admin" &&
      azurerm_role_assignment.installer_cluster["user"].role_definition_name == "Azure Kubernetes Service Cluster User Role" &&
      azurerm_role_assignment.installer_cluster["admin"].scope == var.aks_cluster_id
    )
    error_message = "installer: RBAC Cluster Admin and Cluster User on the cluster."
  }

  assert {
    condition = (
      azurerm_role_assignment.installer_vaults["platform"].scope == var.platform_key_vault_id &&
      azurerm_role_assignment.installer_vaults["admin"].scope == var.admin_key_vault_id &&
      alltrue([for r in azurerm_role_assignment.installer_vaults : r.role_definition_name == "Key Vault Secrets Officer"])
    )
    error_message = "installer: Key Vault Secrets Officer on the platform and admin vaults."
  }

  assert {
    condition = (
      toset(keys(azurerm_role_assignment.fleet_acr_push)) == toset(["installer", "release-importer"]) &&
      alltrue([for r in azurerm_role_assignment.fleet_acr_push : r.role_definition_name == "AcrPush" && r.scope == var.acr_id])
    )
    error_message = "installer and release-importer: AcrPush on the registry."
  }

  assert {
    condition = (
      toset(keys(azurerm_role_assignment.fleet_registry_network)) == toset(["installer", "release-importer"]) &&
      alltrue([for r in azurerm_role_assignment.fleet_registry_network : r.scope == var.acr_id]) &&
      toset(azurerm_role_definition.fleet_registry_network[0].permissions[0].actions) == toset(["Microsoft.ContainerRegistry/registries/read", "Microsoft.ContainerRegistry/registries/write"]) &&
      toset(azurerm_role_definition.fleet_registry_network[0].assignable_scopes) == toset([var.acr_id])
    )
    error_message = "installer and release-importer: the registry-network role (registry read/write, assignable on the registry only) for the runner's firewall rule (EC C1)."
  }

  assert {
    condition = (
      toset(keys(azurerm_role_assignment.installer_reader)) == toset(["platform", "data"]) &&
      alltrue([for r in azurerm_role_assignment.installer_reader : r.role_definition_name == "Reader"])
    )
    error_message = "installer: Reader on the listed resource groups."
  }

  assert {
    condition     = length(azurerm_federated_identity_credential.github) == 2
    error_message = "Exactly two GitHub credentials: install.yml and adopt-release.yml."
  }

  assert {
    condition     = length(azurerm_role_definition.cluster_reader) == 0 && length(azurerm_role_assignment.cluster_reader) == 0
    error_message = "No cluster_readers: no reader role and no assignment."
  }
}

# Seat access (EC C1 REPORT 9): the operator seat reads the cluster from day 0, Secrets excluded, through a named
# Terraform input instead of a temporary axle-aks-admins membership.
run "identities_module_cluster_readers" {
  command = plan

  module {
    source = "../../modules/identities"
  }

  variables {
    name_prefix                  = "ax1"
    location                     = "eastus2"
    platform_resource_group_name = "rg-ax1-platform"
    tenants_resource_group_name  = "rg-ax1-tenants"
    oidc_issuer_url              = "https://eastus2.oic.prod-aks.azure.com/00000000-0000-0000-0000-000000000000/mock/"
    platform_key_vault_id        = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.KeyVault/vaults/kv-ax1-platform"
    admin_key_vault_id           = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.KeyVault/vaults/kv-ax1-admin"
    acr_id                       = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.ContainerRegistry/registries/acrax1"
    aks_cluster_id               = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.ContainerService/managedClusters/aks-ax1"
    kubelet_object_id            = "33333333-3333-3333-3333-333333333333"
    platform_resource_group_id   = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform"
    data_resource_group_id       = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-data"
    dns_zone_id                  = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-network/providers/Microsoft.Network/dnsZones/axle.example.com"
    installer_reader_resource_group_ids = {
      platform = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform"
      data     = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-data"
    }
    github_repository_owner = "example-org"
    fleet_repository        = "example-fleet"
    github_subject_prefixes = { "example-fleet" = "repo:example-org@123456/example-fleet@456789" }
    # The file-level variables are the env's; this module run starts from none of them.
    tenant_slugs                   = []
    tenant_module_names            = []
    mcp_servers                    = []
    image_publisher_workflows      = []
    terraform_runner_workflows     = []
    content_publisher_repositories = []
    cluster_readers                = { "operator-seat" = "44444444-4444-4444-4444-444444444444" }
  }
  assert {
    condition = (
      azurerm_role_definition.cluster_reader[0].name == "axle-ax1-cluster-reader" &&
      toset(azurerm_role_definition.cluster_reader[0].permissions[0].data_actions) == toset(["Microsoft.ContainerService/managedClusters/*/read"]) &&
      toset(azurerm_role_definition.cluster_reader[0].permissions[0].not_data_actions) == toset(["Microsoft.ContainerService/managedClusters/secrets/read"]) &&
      length(coalesce(azurerm_role_definition.cluster_reader[0].permissions[0].actions, [])) == 0 &&
      toset(azurerm_role_definition.cluster_reader[0].assignable_scopes) == toset([var.aks_cluster_id])
    )
    error_message = "cluster-reader: Kubernetes read except Secrets, no control-plane action, assignable on the cluster only."
  }

  assert {
    condition = (
      toset(keys(azurerm_role_assignment.cluster_reader)) == toset(["operator-seat"]) &&
      azurerm_role_assignment.cluster_reader["operator-seat"].principal_id == "44444444-4444-4444-4444-444444444444" &&
      azurerm_role_assignment.cluster_reader["operator-seat"].scope == var.aks_cluster_id &&
      azurerm_role_assignment.cluster_reader_user["operator-seat"].role_definition_name == "Azure Kubernetes Service Cluster User Role" &&
      azurerm_role_assignment.cluster_reader_user["operator-seat"].scope == var.aks_cluster_id
    )
    error_message = "cluster_readers: the reader role and Cluster User on the cluster for each named principal."
  }
}

# Plan unit A1b: the hub mail receiver reads each tenant's hooks token and sender allowlist from the tenant vault
# (axle-hub mail/inbound.yaml, one SecretStore per tenant as KSA platform/mail-inbound).
run "identities_module_mail_inbound_tenant_vaults" {
  command = plan

  module {
    source = "../../modules/identities"
  }

  variables {
    name_prefix                  = "ax1"
    location                     = "eastus2"
    platform_resource_group_name = "rg-ax1-platform"
    tenants_resource_group_name  = "rg-ax1-tenants"
    oidc_issuer_url              = "https://eastus2.oic.prod-aks.azure.com/00000000-0000-0000-0000-000000000000/mock/"
    platform_key_vault_id        = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.KeyVault/vaults/kv-ax1-platform"
    admin_key_vault_id           = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.KeyVault/vaults/kv-ax1-admin"
    acr_id                       = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.ContainerRegistry/registries/acrax1"
    aks_cluster_id               = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.ContainerService/managedClusters/aks-ax1"
    kubelet_object_id            = "33333333-3333-3333-3333-333333333333"
    platform_resource_group_id   = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform"
    data_resource_group_id       = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-data"
    dns_zone_id                  = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-network/providers/Microsoft.Network/dnsZones/axle.example.com"
    installer_reader_resource_group_ids = {
      platform = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform"
      data     = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-data"
    }
    github_repository_owner = "example-org"
    fleet_repository        = "example-fleet"
    github_subject_prefixes = { "example-fleet" = "repo:example-org@123456/example-fleet@456789" }
    aks_linked_scope_ids = {
      control-plane = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-aks-ax1"
      log-workspace = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.OperationalInsights/workspaces/log-ax1"
    }
    # The file-level variables are the env's; this module run starts from none of them.
    tenant_slugs                   = []
    tenant_module_names            = []
    mcp_servers                    = []
    image_publisher_workflows      = []
    terraform_runner_workflows     = []
    content_publisher_repositories = []
    tenant_key_vault_ids = {
      alpha = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-tenants/providers/Microsoft.KeyVault/vaults/kv-ax1-t-be76331b"
      beta  = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-tenants/providers/Microsoft.KeyVault/vaults/kv-ax1-t-0ab1c2d3"
    }
  }
  assert {
    condition = (
      toset(keys(azurerm_role_assignment.mail_inbound_tenant_vault)) == toset(["alpha", "beta"]) &&
      alltrue([for k, r in azurerm_role_assignment.mail_inbound_tenant_vault :
        r.role_definition_name == "Key Vault Secrets User" && r.scope == var.tenant_key_vault_ids[k]
      ])
    )
    error_message = "mail-inbound: Key Vault Secrets User on every tenant vault."
  }

  assert {
    condition = (
      toset(keys(azurerm_role_assignment.installer_vaults)) == toset(["platform", "admin", "tenant/alpha", "tenant/beta"]) &&
      azurerm_role_assignment.installer_vaults["tenant/beta"].scope == var.tenant_key_vault_ids["beta"] &&
      alltrue([for r in azurerm_role_assignment.installer_vaults : r.role_definition_name == "Key Vault Secrets Officer"])
    )
    error_message = "installer: Key Vault Secrets Officer on every tenant vault too (the install's tenants step, plan unit A16d)."
  }

  assert {
    condition     = local.github_credentials["installer/example-fleet/install.yml"].subject == "repo:example-org@123456/example-fleet@456789:ref:refs/heads/main:job_workflow_ref:example-org/example-fleet/.github/workflows/install.yml@refs/heads/main"
    error_message = "installer: an immutable subject prefix replaces repo:<owner>/<repo>; job_workflow_ref keeps the names (U17)."
  }

  assert {
    condition = (
      contains(azurerm_role_definition.installer_aks_access[0].permissions[0].actions, "Microsoft.ContainerService/managedClusters/write") &&
      length(azurerm_role_definition.installer_aks_access[0].permissions[0].actions) == 10 &&
      toset([for r in azurerm_role_assignment.installer_aks_access : r.scope]) == toset(concat([var.aks_cluster_id], values(var.aks_linked_scope_ids))) &&
      toset(azurerm_role_definition.installer_aks_access[0].assignable_scopes) == toset(concat([var.aks_cluster_id], values(var.aks_linked_scope_ids)))
    )
    error_message = "installer: the AKS access role (cluster read/write, identity assign, subnet and public IP join, workspace keys) is assigned on the cluster and exactly the linked resources it references (U17)."
  }
}

# Plan unit A1c: each MCP server reads only the vaults of the tenants it serves (axle-hub mcp/servers.yaml stores).
run "identities_module_mcp_tenant_vaults" {
  command = plan

  module {
    source = "../../modules/identities"
  }

  variables {
    name_prefix                  = "ax1"
    location                     = "eastus2"
    platform_resource_group_name = "rg-ax1-platform"
    tenants_resource_group_name  = "rg-ax1-tenants"
    oidc_issuer_url              = "https://eastus2.oic.prod-aks.azure.com/00000000-0000-0000-0000-000000000000/mock/"
    platform_key_vault_id        = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.KeyVault/vaults/kv-ax1-platform"
    admin_key_vault_id           = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.KeyVault/vaults/kv-ax1-admin"
    acr_id                       = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.ContainerRegistry/registries/acrax1"
    aks_cluster_id               = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.ContainerService/managedClusters/aks-ax1"
    kubelet_object_id            = "33333333-3333-3333-3333-333333333333"
    platform_resource_group_id   = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform"
    data_resource_group_id       = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-data"
    dns_zone_id                  = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-network/providers/Microsoft.Network/dnsZones/axle.example.com"
    installer_reader_resource_group_ids = {
      platform = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform"
      data     = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-data"
    }
    github_repository_owner = "example-org"
    fleet_repository        = "example-fleet"
    # The file-level variables are the env's; this module run starts from none of them.
    tenant_slugs                   = []
    tenant_module_names            = []
    mcp_servers                    = ["planka", "sharepoint"]
    mcp_server_tenants             = { planka = ["alpha", "beta"], sharepoint = ["beta"] }
    image_publisher_workflows      = []
    terraform_runner_workflows     = []
    content_publisher_repositories = []
    tenant_key_vault_ids = {
      alpha = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-tenants/providers/Microsoft.KeyVault/vaults/kv-ax1-t-be76331b"
      beta  = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-tenants/providers/Microsoft.KeyVault/vaults/kv-ax1-t-0ab1c2d3"
    }
  }
  assert {
    condition = (
      toset(keys(azurerm_role_assignment.mcp_tenant_vault)) == toset(["planka/alpha", "planka/beta", "sharepoint/beta"]) &&
      alltrue([for k, r in azurerm_role_assignment.mcp_tenant_vault :
        r.role_definition_name == "Key Vault Secrets User" && r.scope == var.tenant_key_vault_ids[split("/", k)[1]]
      ])
    )
    error_message = "mcp-<name>: Key Vault Secrets User on exactly the vaults of the tenants it serves."
  }
}

run "identities_module_mcp_tenants_need_a_server" {
  command = plan

  module {
    source = "../../modules/identities"
  }

  variables {
    name_prefix                  = "ax1"
    location                     = "eastus2"
    platform_resource_group_name = "rg-ax1-platform"
    tenants_resource_group_name  = "rg-ax1-tenants"
    oidc_issuer_url              = "https://eastus2.oic.prod-aks.azure.com/00000000-0000-0000-0000-000000000000/mock/"
    platform_key_vault_id        = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.KeyVault/vaults/kv-ax1-platform"
    admin_key_vault_id           = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.KeyVault/vaults/kv-ax1-admin"
    acr_id                       = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.ContainerRegistry/registries/acrax1"
    aks_cluster_id               = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.ContainerService/managedClusters/aks-ax1"
    kubelet_object_id            = "33333333-3333-3333-3333-333333333333"
    platform_resource_group_id   = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform"
    data_resource_group_id       = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-data"
    dns_zone_id                  = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-network/providers/Microsoft.Network/dnsZones/axle.example.com"
    installer_reader_resource_group_ids = {
      platform = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform"
      data     = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-data"
    }
    github_repository_owner = "example-org"
    fleet_repository        = "example-fleet"
    # The file-level variables are the env's; this module run starts from none of them.
    tenant_slugs                   = []
    tenant_module_names            = []
    mcp_servers                    = ["planka"]
    mcp_server_tenants             = { outlook = ["alpha"] }
    image_publisher_workflows      = []
    terraform_runner_workflows     = []
    content_publisher_repositories = []
    tenant_key_vault_ids = {
      alpha = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-tenants/providers/Microsoft.KeyVault/vaults/kv-ax1-t-be76331b"
      beta  = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-tenants/providers/Microsoft.KeyVault/vaults/kv-ax1-t-0ab1c2d3"
    }
  }
  expect_failures = [var.mcp_server_tenants]
}

run "mcp_server_tenants_need_known_tenants" {
  command = plan

  variables {
    mcp_server_tenants = { planka = ["not-a-tenant"] }
  }

  expect_failures = [var.mcp_server_tenants]
}

# Plan unit A1c: Planka persona and human keys. A tenant's module-planka identity writes its own vault; the hub boards'
# writer is a KSA of its own (hub-boards-secrets), and the hub boards' module KSA gets the backups container only.
run "identities_module_planka_key_writers" {
  command = plan

  module {
    source = "../../modules/identities"
  }

  variables {
    name_prefix                  = "ax1"
    location                     = "eastus2"
    platform_resource_group_name = "rg-ax1-platform"
    tenants_resource_group_name  = "rg-ax1-tenants"
    oidc_issuer_url              = "https://eastus2.oic.prod-aks.azure.com/00000000-0000-0000-0000-000000000000/mock/"
    platform_key_vault_id        = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.KeyVault/vaults/kv-ax1-platform"
    admin_key_vault_id           = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.KeyVault/vaults/kv-ax1-admin"
    acr_id                       = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.ContainerRegistry/registries/acrax1"
    aks_cluster_id               = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.ContainerService/managedClusters/aks-ax1"
    kubelet_object_id            = "33333333-3333-3333-3333-333333333333"
    platform_resource_group_id   = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform"
    data_resource_group_id       = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-data"
    dns_zone_id                  = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-network/providers/Microsoft.Network/dnsZones/axle.example.com"
    installer_reader_resource_group_ids = {
      platform = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform"
      data     = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-data"
    }
    github_repository_owner = "example-org"
    fleet_repository        = "example-fleet"
    # The file-level variables are the env's; this module run starts from none of them.
    tenant_slugs                   = ["alpha", "beta"]
    tenant_module_names            = ["planka", "twenty"]
    mcp_servers                    = []
    image_publisher_workflows      = []
    terraform_runner_workflows     = []
    content_publisher_repositories = []
    hub_gateway_container_ids = {
      backups = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-data/providers/Microsoft.Storage/storageAccounts/stax1/blobServices/default/containers/hub-backups"
      docs    = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-data/providers/Microsoft.Storage/storageAccounts/stax1/blobServices/default/containers/hub-docs"
    }
    tenant_key_vault_ids = {
      alpha = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-tenants/providers/Microsoft.KeyVault/vaults/kv-ax1-t-be76331b"
      beta  = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-tenants/providers/Microsoft.KeyVault/vaults/kv-ax1-t-0ab1c2d3"
    }
  }
  assert {
    condition = (
      toset(keys(azurerm_role_assignment.planka_tenant_vault_writer)) == toset(["alpha/module-planka", "beta/module-planka"]) &&
      alltrue([for k, r in azurerm_role_assignment.planka_tenant_vault_writer :
        r.role_definition_name == "Key Vault Secrets Officer" && r.scope == var.tenant_key_vault_ids[split("/", k)[0]]
      ])
    )
    error_message = "t-<slug>-module-planka: Key Vault Secrets Officer on its own tenant vault only."
  }

  assert {
    condition = (
      azurerm_role_assignment.hub_boards_platform_vault_writer.role_definition_name == "Key Vault Secrets Officer" &&
      azurerm_role_assignment.hub_boards_platform_vault_writer.scope == var.platform_key_vault_id &&
      azurerm_federated_identity_credential.platform["hub-boards-secrets"].subject == "system:serviceaccount:hub:hub-boards-secrets" &&
      azurerm_federated_identity_credential.platform["hub-boards"].subject == "system:serviceaccount:hub:module-planka"
    )
    error_message = "hub-boards-secrets (KSA hub/hub-boards-secrets) writes the platform vault; hub-boards binds hub/module-planka."
  }

  assert {
    condition = (
      contains(keys(azurerm_role_assignment.hub_blob), "hub-boards/backups") && !contains(keys(azurerm_role_assignment.hub_blob), "hub-boards/docs") &&
      !contains(keys(azurerm_role_assignment.platform_vault_reader), "hub-boards") && !contains(keys(azurerm_role_assignment.platform_vault_reader), "hub-boards-secrets")
    )
    error_message = "hub-boards: Blob Data Contributor on hub backups only, no vault role."
  }
}

# Plan unit A16 part c: the per-release ephemeral install test's profile and its static variables
# (ci/ci-ephemeral.tfvars.json, repeated here: a test cannot read a var file).
run "ci_ephemeral_profile" {
  command = plan

  variables {
    profile                     = "ci-ephemeral"
    hub_teams_bot_enabled       = false
    entra_admin_consent_enabled = false
    foundry_deployments         = {}
    tenant_slugs                = ["example-tenant"]
    tenant_module_names         = ["planka"]
    mysql_enabled               = false
    audit_retention_days        = 1
    fleet_repository            = "example-fleet-ci"
  }

  assert {
    condition = (
      local.sizing.aks_sku_tier == "Free" && local.sizing.system_node_count == 1 && local.sizing.workload_node_count == 2 &&
      local.sizing.edge_type == "ngf" && !local.pe && !local.sizing.postgres_ha_enabled
    )
    error_message = "ci-ephemeral: Free tier, one system and two workload nodes, NGF edge, no private endpoints, no HA."
  }

  assert {
    condition     = local.data_pe && length(module.network.private_dns_zone_ids) == 3
    error_message = "ci-ephemeral: storage and vault endpoints (the install test needs tenant workload identity); postgres, vault, blob zones."
  }

  assert {
    condition     = output.mysql_fqdn == null && length(output.foundry_deployment_names) == 0
    error_message = "ci-ephemeral: no MySQL, no Foundry deployments."
  }

  assert {
    condition = (
      keys(module.postgres.tenant_databases) == ["example-tenant/planka"] &&
      module.postgres.tenant_databases["example-tenant/planka"].database == "planka_example_tenant" &&
      module.postgres.tenant_databases["example-tenant/planka"].password_secret == "tenant--example-tenant--PLANKA_DB_PASSWORD"
    )
    error_message = "ci-ephemeral: example-tenant's planka database and password come from Terraform (plan unit A16d)."
  }

  assert {
    condition     = contains(keys(output.identity_client_ids), "installer")
    error_message = "ci-ephemeral: the installer identity exists for the CI fleet repository."
  }

  assert {
    condition = (
      local.sizing.log_daily_quota_gb == 1 &&
      module.observability.daily_quota_gb == 1 &&
      module.observability.container_insights_interval == "1m" &&
      module.observability.container_insights_streams == tolist(["Microsoft-ContainerInsights-Group-Default"])
    )
    error_message = "ci-ephemeral: 1 GB/day cap and the shipped Container Insights rule."
  }
}

# Cost knobs. Unset, the runs above keep the shipped rule. Set, only logs move:
# the standard node count stays 3.
run "container_insights_cost_sensitive" {
  command = plan

  variables {
    profile = "standard"
    profile_overrides = {
      container_insights_interval    = "5m"
      container_insights_cost_preset = "reduced"
      log_daily_quota_gb             = 1
    }
  }

  assert {
    condition = (
      local.sizing.aks_sku_tier == "Standard" && local.sizing.workload_node_count == 3 && local.sizing.system_node_count == 2 &&
      local.sizing.log_daily_quota_gb == 1 &&
      module.observability.daily_quota_gb == 1 &&
      module.observability.container_insights_interval == "5m" &&
      contains(module.observability.container_insights_streams, "Microsoft-ContainerLogV2") &&
      contains(module.observability.container_insights_streams, "Microsoft-KubeEvents") &&
      !contains(module.observability.container_insights_streams, "Microsoft-Perf") &&
      !contains(module.observability.container_insights_streams, "Microsoft-ContainerInventory") &&
      module.observability.container_insights_extension_json == jsonencode({
        dataCollectionSettings = {
          interval               = "5m"
          namespaceFilteringMode = "Off"
          enableContainerLogV2   = true
        }
      })
    )
    error_message = "Cost overrides change logs only: 5m, Perf and ContainerInventory dropped, 1 GB/day. Standard nodes stay."
  }
}

run "container_insights_streams_replace_the_preset" {
  command = plan

  variables {
    profile = "small"
    profile_overrides = {
      container_insights_cost_preset = "reduced"
      container_insights_streams     = ["Microsoft-ContainerLogV2", "Microsoft-KubeEvents"]
    }
  }

  assert {
    condition = (
      local.sizing.log_daily_quota_gb == 2 &&
      module.observability.container_insights_interval == "1m" &&
      module.observability.container_insights_streams == tolist(["Microsoft-ContainerLogV2", "Microsoft-KubeEvents"])
    )
    error_message = "An explicit stream list wins over the preset; the small quota and 1m interval stay."
  }
}

run "container_insights_interval_is_validated" {
  command = plan

  variables {
    profile_overrides = { container_insights_interval = "90s" }
  }

  expect_failures = [var.profile_overrides]
}

# --- Entra on the free edition (no P1): hub admins assigned directly, renamed apps ---

run "entra_free_edition" {
  command = plan

  variables {
    profile                        = "small"
    entra_display_name_prefix      = "Axle Azure"
    entra_group_assignment_enabled = false
    entra_tenants = {
      "example-tenant" = {
        hostname                 = "example-tenant.axle.example.com"
        crm_hostname             = "example-tenant-crm.axle.example.com"
        twenty                   = true
        sign_in_group_object_ids = ["cccccccc-cccc-cccc-cccc-cccccccccccc"]
      }
    }
    hub_admin_members = ["dddddddd-dddd-dddd-dddd-dddddddddddd", "ffffffff-ffff-ffff-ffff-ffffffffffff"]
  }

  assert {
    condition     = module.entra.hub_broker_assignees == ["dddddddd-dddd-dddd-dddd-dddddddddddd", "ffffffff-ffff-ffff-ffff-ffffffffffff"]
    error_message = "Without group assignment the hub broker is assigned to each hub admin, never to the group."
  }
}

# --- Foundry model catalog (plan unit A10) ------------------------------------------------------------------------

run "foundry_catalog_small" {
  command = plan

  variables {
    profile             = "small"
    foundry_deployments = null
  }

  assert {
    condition     = toset(keys(module.foundry.deployments)) == toset(["gpt-6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "text-embedding-3-large", "gpt-4o-transcribe"])
    error_message = "small: the profile catalog deploys GPT-6 sol, GPT-5.6 terra and luna, the embedder and transcription; no partner model."
  }
  assert {
    condition = (
      module.foundry.deployments["gpt-6-sol"].capacity == 100 && module.foundry.deployments["gpt-5.6-terra"].capacity == 50 &&
      module.foundry.deployments["text-embedding-3-large"].capacity == 150 &&
      alltrue([for d in values(module.foundry.deployments) : d.sku_name == "DataZoneStandard" && d.auth == "entra"])
    )
    error_message = "small: capacities from the profile; every deployment Data Zone Standard and keyless."
  }
  assert {
    condition = output.foundry_roles == {
      default  = "gpt-6-sol", coder = "gpt-6-sol", vision = "gpt-6-sol", oss-max = "gpt-6-sol", planner = "gpt-6-sol",
      reviewer = "gpt-6-sol", judge = "gpt-6-sol", leaf = "gpt-5.6-luna", compactor = "gpt-5.6-luna",
      embed    = "text-embedding-3-large", transcribe = "gpt-4o-transcribe", fallback = "gpt-5.6-terra"
    }
    error_message = "small: every role alias the packs use resolves to an Azure deployment."
  }
  assert {
    condition     = output.foundry_api_key_secret_name == null && module.foundry.deployments["gpt-6-sol"].model_version == "2026-09-22"
    error_message = "small: keyless (no key in the vault); GPT-6 sol at its Data Zone version."
  }
  assert {
    condition     = output.foundry_project_name == "axle"
    error_message = "small: the account carries the default Foundry project axle."
  }
}

run "foundry_catalog_standard_partner_models" {
  command = plan

  variables {
    profile                    = "standard"
    foundry_deployments        = null
    foundry_rerank_enabled     = true
    foundry_claude             = { acceptance_reference = "customer letter 2026-10-24" }
    foundry_partner_auth       = "key"
    foundry_role_overrides     = { planner = "claude-opus-5" }
    foundry_capacity_overrides = { "gpt-6-sol" = 400 }
  }

  assert {
    condition = (
      module.foundry.deployments["gpt-6-sol"].capacity == 400 && module.foundry.deployments["gpt-5.6-luna"].capacity == 200 &&
      module.foundry.deployments["claude-opus-5"].capacity == 100 && module.foundry.deployments["claude-opus-5"].model_format == "Anthropic" &&
      module.foundry.deployments["cohere-rerank-v4-fast"].sku_name == "GlobalStandard"
    )
    error_message = "standard: capacity override wins; Claude (Data Zone) and Cohere rerank (Global) join the catalog."
  }
  assert {
    condition     = output.foundry_roles.planner == "claude-opus-5" && output.foundry_roles.rerank == "cohere-rerank-v4-fast" && output.foundry_roles.reviewer == "gpt-6-sol"
    error_message = "standard: foundry_role_overrides moves planner onto Claude; rerank comes with foundry_rerank_enabled."
  }
  assert {
    condition     = output.foundry_api_key_secret_name == "platform--llm-proxy--FOUNDRY-API-KEY" && module.foundry.deployments["gpt-6-sol"].auth == "entra"
    error_message = "standard: foundry_partner_auth = key puts the resource key in the platform vault; OpenAI deployments stay keyless."
  }
}

run "foundry_catalog_bootstrap" {
  command = plan

  variables {
    profile                    = "standard"
    foundry_deployments        = null
    foundry_catalog            = "bootstrap"
    foundry_rerank_enabled     = true
    foundry_capacity_overrides = { "gpt-4.1" = 40 }
  }

  assert {
    condition = (
      toset(keys(module.foundry.deployments)) == toset(["gpt-5.4-mini", "gpt-4.1", "gpt-4.1-mini", "text-embedding-3-large", "gpt-4o-transcribe", "cohere-rerank-v4-fast"]) &&
      module.foundry.deployments["gpt-5.4-mini"].sku_name == "DataZoneStandard" && module.foundry.deployments["gpt-5.4-mini"].capacity == 200 &&
      module.foundry.deployments["gpt-4.1"].sku_name == "Standard" && module.foundry.deployments["gpt-4.1"].capacity == 40 &&
      module.foundry.deployments["gpt-4.1-mini"].capacity == 200 && module.foundry.deployments["text-embedding-3-large"].capacity == 350 &&
      module.foundry.deployments["gpt-4o-transcribe"].sku_name == "DataZoneStandard" && module.foundry.deployments["gpt-4o-transcribe"].capacity == 400 &&
      module.foundry.deployments["cohere-rerank-v4-fast"].sku_name == "GlobalStandard" && module.foundry.deployments["cohere-rerank-v4-fast"].capacity == 20
    )
    error_message = "bootstrap: the default-quota models at their default quota, whatever the profile; rerank opt-in on Global."
  }
  assert {
    condition = (
      output.foundry_roles.default == "gpt-5.4-mini" && output.foundry_roles.reviewer == "gpt-5.4-mini" &&
      output.foundry_roles.fallback == "gpt-4.1" && output.foundry_roles.leaf == "gpt-4.1-mini" &&
      output.foundry_roles.compactor == "gpt-4.1-mini" && output.foundry_roles.embed == "text-embedding-3-large" &&
      output.foundry_roles.transcribe == "gpt-4o-transcribe" && output.foundry_roles.rerank == "cohere-rerank-v4-fast"
    )
    error_message = "bootstrap: default and premium roles on gpt-5.4-mini, fallback gpt-4.1, leaf and compactor gpt-4.1-mini."
  }
}

run "foundry_claude_needs_acceptance" {
  command = plan

  variables {
    foundry_deployments = null
    foundry_claude      = { acceptance_reference = " " }
  }

  expect_failures = [var.foundry_claude]
}

# --- AKS upgrades without a surge node (a new subscription's 10-vCPU per-family quota) ------------------------------

run "workload_pool_upgrades_without_surge" {
  command = plan

  variables {
    profile = "small"
  }

  assert {
    condition = (
      local.sizing.upgrade_surge_enabled == false
    )
    error_message = "small: no surge node on upgrades by default (module aks test checks the pool's settings)."
  }
}

run "workload_pool_surge_restored" {
  command = plan

  variables {
    profile           = "standard"
    profile_overrides = { upgrade_surge_enabled = true }
  }

  assert {
    condition     = local.sizing.upgrade_surge_enabled == true
    error_message = "profile_overrides.upgrade_surge_enabled restores the surge node on a subscription with the quota."
  }
}

# U17: tenant_azure_api_access = "none" keeps small's earlier shape (no storage or vault endpoints).
run "small_without_tenant_azure_api_endpoints" {
  command = plan

  variables {
    profile           = "small"
    profile_overrides = { tenant_azure_api_access = "none" }
  }

  assert {
    condition     = !local.data_pe && length(module.network.private_dns_zone_ids) == 2
    error_message = "none: no storage or vault private endpoints, only the postgres and mysql zones."
  }
}

run "tenant_azure_api_access_is_validated" {
  command = plan

  variables {
    profile           = "small"
    profile_overrides = { tenant_azure_api_access = "service-tags" }
  }

  expect_failures = [var.profile_overrides]
}

# U17: the Control API writes one audit object per event into each tenant's audit container and the hub's.
run "identities_module_control_api_audit" {
  command = plan

  module {
    source = "../../modules/identities"
  }

  variables {
    name_prefix                  = "ax1"
    location                     = "eastus2"
    platform_resource_group_name = "rg-ax1-platform"
    tenants_resource_group_name  = "rg-ax1-tenants"
    oidc_issuer_url              = "https://eastus2.oic.prod-aks.azure.com/00000000-0000-0000-0000-000000000000/mock/"
    platform_key_vault_id        = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.KeyVault/vaults/kv-ax1-platform"
    admin_key_vault_id           = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.KeyVault/vaults/kv-ax1-admin"
    acr_id                       = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.ContainerRegistry/registries/acrax1"
    aks_cluster_id               = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.ContainerService/managedClusters/aks-ax1"
    kubelet_object_id            = "33333333-3333-3333-3333-333333333333"
    platform_resource_group_id   = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform"
    data_resource_group_id       = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-data"
    dns_zone_id                  = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-network/providers/Microsoft.Network/dnsZones/axle.example.com"
    installer_reader_resource_group_ids = {
      platform = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform"
      data     = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-data"
    }
    github_repository_owner = "example-org"
    fleet_repository        = "example-fleet"
    github_subject_prefixes = { "example-fleet" = "repo:example-org@123456/example-fleet@456789" }
    # The file-level variables are the env's; this module run starts from none of them.
    tenant_slugs                   = []
    tenant_module_names            = []
    mcp_servers                    = []
    image_publisher_workflows      = []
    terraform_runner_workflows     = []
    content_publisher_repositories = []
    tenant_container_ids = {
      alpha = { audit = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-data/providers/Microsoft.Storage/storageAccounts/stax1/blobServices/default/containers/alpha-audit", docs = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-data/providers/Microsoft.Storage/storageAccounts/stax1/blobServices/default/containers/alpha-docs" }
    }
    hub_gateway_container_ids = { audit = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-data/providers/Microsoft.Storage/storageAccounts/stax1/blobServices/default/containers/audit", backups = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-data/providers/Microsoft.Storage/storageAccounts/stax1/blobServices/default/containers/backups" }
  }

  assert {
    condition = (
      toset(keys(azurerm_role_assignment.control_api_audit)) == toset(["alpha", "hub"]) &&
      azurerm_role_assignment.control_api_audit["alpha"].scope == "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-data/providers/Microsoft.Storage/storageAccounts/stax1/blobServices/default/containers/alpha-audit" &&
      azurerm_role_assignment.control_api_audit["hub"].scope == "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-data/providers/Microsoft.Storage/storageAccounts/stax1/blobServices/default/containers/audit" &&
      alltrue([for r in azurerm_role_assignment.control_api_audit : r.role_definition_name == "Storage Blob Data Contributor"])
    )
    error_message = "control-api: Storage Blob Data Contributor on every tenant audit container and the hub audit container only."
  }

  assert {
    condition = (
      toset(keys(azurerm_role_assignment.control_api_docs)) == toset(["alpha"]) &&
      azurerm_role_assignment.control_api_docs["alpha"].scope == "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-data/providers/Microsoft.Storage/storageAccounts/stax1/blobServices/default/containers/alpha-docs" &&
      azurerm_role_assignment.control_api_docs["alpha"].role_definition_name == "Storage Blob Data Reader"
    )
    error_message = "control-api: Storage Blob Data Reader on each tenant docs container (site review). Not the audit containers."
  }
}

# Central cost standard (docs/runbooks/azure-cost-standard.md). "default" is an empty
# overlay, so the standard sizing profile is unchanged. "small" opts in. Overrides win.
run "cost_profile_default_leaves_standard" {
  command = plan

  variables {
    profile      = "standard"
    cost_profile = "default"
  }

  assert {
    condition = (
      local.sizing.aks_sku_tier == "Standard" &&
      local.sizing.system_node_count == 2 &&
      local.sizing.system_node_vm_size == "Standard_D2as_v5" &&
      local.sizing.system_os_disk_type == "Managed" &&
      local.sizing.workload_node_count == 3 &&
      local.sizing.workload_node_vm_size == "Standard_E4as_v5" &&
      local.sizing.workload_os_disk_type == "Managed" &&
      local.sizing.workload_os_disk_size_gb == 128 &&
      local.sizing.postgres_sku_name == "GP_Standard_D2ds_v5" &&
      local.sizing.postgres_storage_mb == 131072 &&
      local.sizing.postgres_ha_enabled &&
      local.sizing.mysql_sku_name == "B_Standard_B1ms" &&
      local.sizing.nat_gateway_enabled &&
      local.sizing.edge_type == "agc" &&
      local.sizing.acr_sku == "Premium" &&
      local.pe &&
      local.acr_pe &&
      local.sizing.log_daily_quota_gb == -1 &&
      local.sizing.log_retention_days == 30 &&
      module.observability.daily_quota_gb == -1 &&
      module.observability.container_insights_interval == "1m" &&
      module.observability.container_insights_streams == tolist(["Microsoft-ContainerInsights-Group-Default"])
    )
    error_message = "cost_profile default: standard sizing, AGC, NAT, uncapped logs, every Container Insights stream."
  }
}

run "cost_profile_small_on_standard" {
  command = plan

  variables {
    profile      = "standard"
    cost_profile = "small"
  }

  assert {
    condition = (
      local.sizing.aks_sku_tier == "Free" &&
      local.sizing.system_node_count == 2 &&
      local.sizing.system_node_vm_size == "Standard_D2as_v6" &&
      local.sizing.system_os_disk_type == "Managed" &&
      local.sizing.workload_node_count == 2 &&
      local.sizing.workload_node_vm_size == "Standard_D4ads_v6" &&
      local.sizing.workload_node_zones == tolist(["1", "2", "3"]) &&
      local.sizing.workload_os_disk_type == "Ephemeral" &&
      local.sizing.workload_os_disk_size_gb == 128 &&
      local.sizing.postgres_sku_name == "B_Standard_B2s" &&
      local.sizing.postgres_storage_mb == 32768 &&
      !local.sizing.postgres_ha_enabled &&
      local.sizing.mysql_sku_name == "B_Standard_B1ms" &&
      !local.sizing.nat_gateway_enabled &&
      local.sizing.edge_type == "ngf" &&
      local.sizing.log_daily_quota_gb == 1 &&
      local.sizing.log_retention_days == 30 &&
      local.sizing.acr_sku == "Premium" &&
      local.pe &&
      local.acr_pe &&
      local.sizing.upgrade_surge_enabled == false &&
      output.ngf_namespace == "nginx-gateway" &&
      output.agc_subnet_cidr == null &&
      module.observability.daily_quota_gb == 1 &&
      module.observability.container_insights_interval == "1m" &&
      contains(module.observability.container_insights_streams, "Microsoft-ContainerLogV2") &&
      contains(module.observability.container_insights_streams, "Microsoft-KubeEvents") &&
      !contains(module.observability.container_insights_streams, "Microsoft-Perf") &&
      !contains(module.observability.container_insights_streams, "Microsoft-ContainerInventory")
    )
    error_message = "cost_profile small on standard: Free tier, D2as_v6 + D4ads_v6 ephemeral, no NAT, NGF, B2s 32 GiB, 1 GB logs, reduced streams. ACR and private endpoints stay."
  }
}

run "cost_profile_small_overrides_win" {
  command = plan

  variables {
    profile      = "standard"
    cost_profile = "small"
    profile_overrides = {
      workload_node_vm_size          = "Standard_E4as_v5"
      workload_os_disk_type          = "Managed"
      postgres_sku_name              = "GP_Standard_D2ds_v5"
      postgres_storage_mb            = 131072
      postgres_ha_enabled            = true
      log_daily_quota_gb             = -1
      container_insights_cost_preset = "default"
      edge_type                      = "agc"
      nat_gateway_enabled            = true
    }
  }

  assert {
    condition = (
      local.sizing.aks_sku_tier == "Free" &&
      local.sizing.system_node_vm_size == "Standard_D2as_v6" &&
      local.sizing.workload_node_vm_size == "Standard_E4as_v5" &&
      local.sizing.workload_os_disk_type == "Managed" &&
      local.sizing.postgres_sku_name == "GP_Standard_D2ds_v5" &&
      local.sizing.postgres_storage_mb == 131072 &&
      local.sizing.postgres_ha_enabled &&
      local.sizing.nat_gateway_enabled &&
      local.sizing.edge_type == "agc" &&
      local.sizing.log_daily_quota_gb == -1 &&
      module.observability.container_insights_streams == tolist(["Microsoft-ContainerInsights-Group-Default"])
    )
    error_message = "profile_overrides win over cost_profile small; unset cost fields stay."
  }
}

run "cost_profile_is_validated" {
  command = plan

  variables {
    cost_profile = "tiny"
  }

  expect_failures = [var.cost_profile]
}

run "cost_profile_default_leaves_small" {
  command = plan

  variables {
    profile      = "small"
    cost_profile = "default"
  }

  assert {
    condition = (
      local.sizing.aks_sku_tier == "Free" &&
      local.sizing.system_node_count == 2 &&
      local.sizing.system_node_vm_size == "Standard_D2as_v5" &&
      local.sizing.workload_node_count == 2 &&
      local.sizing.workload_node_vm_size == "Standard_E4as_v5" &&
      local.sizing.workload_node_zones == tolist(["1", "2"]) &&
      local.sizing.workload_os_disk_type == "Managed" &&
      local.sizing.postgres_sku_name == "GP_Standard_D2ds_v5" &&
      local.sizing.postgres_storage_mb == 131072 &&
      !local.sizing.postgres_ha_enabled &&
      !local.sizing.nat_gateway_enabled &&
      local.sizing.edge_type == "ngf" &&
      local.sizing.acr_sku == "Standard" &&
      !local.pe &&
      !local.acr_pe &&
      local.sizing.log_daily_quota_gb == 2 &&
      module.observability.container_insights_interval == "1m" &&
      module.observability.container_insights_streams == tolist(["Microsoft-ContainerInsights-Group-Default"])
    )
    error_message = "cost_profile default on plan 7.1 small: E4as_v5, GP 128 GiB, 2 GB logs, every stream."
  }
}

run "cost_profile_default_leaves_ci_ephemeral" {
  command = plan

  variables {
    profile      = "ci-ephemeral"
    cost_profile = "default"
  }

  assert {
    condition = (
      local.sizing.aks_sku_tier == "Free" &&
      local.sizing.system_node_count == 1 &&
      local.sizing.system_node_vm_size == "Standard_D2as_v5" &&
      local.sizing.workload_node_count == 2 &&
      local.sizing.workload_node_vm_size == "Standard_E4as_v5" &&
      local.sizing.workload_node_zones == tolist(["1"]) &&
      local.sizing.workload_os_disk_type == "Managed" &&
      local.sizing.postgres_sku_name == "GP_Standard_D2ds_v5" &&
      local.sizing.postgres_storage_mb == 32768 &&
      local.sizing.edge_type == "ngf" &&
      local.sizing.log_daily_quota_gb == 1 &&
      module.observability.container_insights_streams == tolist(["Microsoft-ContainerInsights-Group-Default"])
    )
    error_message = "cost_profile default on ci-ephemeral: one system node, GP 32 GiB, the shipped Container Insights rule."
  }
}

run "cost_profile_small_on_small" {
  command = plan

  variables {
    profile      = "small"
    cost_profile = "small"
  }

  assert {
    condition = (
      local.sizing.aks_sku_tier == "Free" &&
      local.sizing.system_node_count == 2 &&
      local.sizing.system_node_vm_size == "Standard_D2as_v6" &&
      local.sizing.system_os_disk_type == "Managed" &&
      local.sizing.workload_node_count == 2 &&
      local.sizing.workload_node_vm_size == "Standard_D4ads_v6" &&
      local.sizing.workload_node_zones == tolist(["1", "2"]) &&
      local.sizing.workload_os_disk_type == "Ephemeral" &&
      local.sizing.workload_os_disk_size_gb == 128 &&
      local.sizing.postgres_sku_name == "B_Standard_B2s" &&
      local.sizing.postgres_storage_mb == 32768 &&
      !local.sizing.postgres_ha_enabled &&
      local.sizing.mysql_sku_name == "B_Standard_B1ms" &&
      !local.sizing.nat_gateway_enabled &&
      local.sizing.edge_type == "ngf" &&
      local.sizing.acr_sku == "Standard" &&
      !local.pe &&
      !local.acr_pe &&
      local.sizing.log_daily_quota_gb == 1 &&
      module.observability.container_insights_interval == "1m" &&
      contains(module.observability.container_insights_streams, "Microsoft-ContainerLogV2") &&
      !contains(module.observability.container_insights_streams, "Microsoft-Perf") &&
      !contains(module.observability.container_insights_streams, "Microsoft-ContainerInventory")
    )
    error_message = "cost_profile small on plan 7.1 small: D4ads_v6 ephemeral, B2s 32 GiB, 1 GB reduced logs. Zones, ACR Standard, and no full private endpoints stay."
  }
}

run "default_operator_ip_ranges_feed_every_paas_firewall" {
  command = plan

  assert {
    condition = (
      join(",", local.key_vault_ip_ranges) == "203.0.113.10" &&
      join(",", local.storage_ip_ranges) == "203.0.113.10" &&
      join(",", local.storage_ip_rules) == "203.0.113.10" &&
      join(",", local.registry_ip_ranges) == "203.0.113.10" &&
      join(",", local.foundry_ip_ranges) == "203.0.113.10"
    )
    error_message = "Unset per-service lists keep operator_ip_ranges on Key Vault, storage, registry and Foundry."
  }
}

run "split_allowlists_leave_registry_and_foundry_unchanged" {
  command = plan

  variables {
    operator_ip_ranges  = ["203.0.113.10"]
    key_vault_ip_ranges = ["203.0.113.10", "203.0.113.20"]
    storage_ip_ranges   = ["203.0.113.10", "203.0.113.20/32"]
    registry_ip_ranges  = ["203.0.113.10"]
    foundry_ip_ranges   = ["203.0.113.10"]
  }

  assert {
    condition = (
      join(",", local.key_vault_ip_ranges) == "203.0.113.10,203.0.113.20" &&
      join(",", local.storage_ip_ranges) == "203.0.113.10,203.0.113.20/32" &&
      join(",", local.storage_ip_rules) == "203.0.113.10,203.0.113.20" &&
      join(",", local.registry_ip_ranges) == "203.0.113.10" &&
      join(",", local.foundry_ip_ranges) == "203.0.113.10"
    )
    error_message = "Split allowlists add the operator address on Key Vault and storage only; registry and Foundry keep the original list."
  }
}

run "key_vault_ip_ranges_are_validated" {
  command = plan

  variables {
    key_vault_ip_ranges = ["203.0.113.10/31"]
  }

  expect_failures = [var.key_vault_ip_ranges]
}

run "cost_profile_small_on_ci_ephemeral_is_rejected" {
  command = plan

  variables {
    profile      = "ci-ephemeral"
    cost_profile = "small"
  }

  expect_failures = [var.cost_profile]
}

run "content_publisher_isolation_dual_is_passed_through" {
  command = plan

  variables {
    content_publisher_isolation = "dual"
  }

  assert {
    condition     = contains(keys(output.identity_client_ids), "content-publisher") && toset(keys(output.content_publisher_client_ids)) == toset(["example-tenant", "second", "hub"])
    error_message = "dual: the root passes content_publisher_isolation through; shared content-publisher stays and per-tenant client ids appear."
  }
}

run "content_publisher_isolation_rejects_unknown_mode" {
  command = plan

  variables {
    content_publisher_isolation = "split"
  }

  expect_failures = [var.content_publisher_isolation]
}
