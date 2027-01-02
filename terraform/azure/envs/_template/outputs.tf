# Everything the fleet template needs (unit 26 installer reads `terraform output -json`).

output "subscription_id" {
  description = "Subscription id."
  value       = var.subscription_id
}

output "tenant_id" {
  description = "Entra tenant id."
  value       = var.tenant_id
}

output "location" {
  description = "Region."
  value       = var.location
}

output "name_prefix" {
  description = "Resource name prefix (vault names kv-<prefix>-*): axle-hub cloud.azure.keyVaultPrefix (plan unit A16)."
  value       = var.name_prefix
}

output "profile" {
  description = "Sizing profile and the effective values after profile_overrides."
  value       = { name = var.profile, sizing = local.sizing }
}

output "resource_group_names" {
  description = "Resource group names by plane."
  value       = module.subscription.resource_group_names
}

# --- Cluster --------------------------------------------------------------------

output "cluster_name" {
  description = "AKS cluster name."
  value       = module.aks.cluster_name
}

output "get_credentials_command" {
  description = "Fetch an Entra-authenticated kubeconfig (needs az and kubelogin)."
  value       = module.aks.get_credentials_command
}

output "oidc_issuer_url" {
  description = "AKS OIDC issuer URL."
  value       = module.aks.oidc_issuer_url
}

output "node_resource_group" {
  description = "AKS node resource group."
  value       = module.aks.node_resource_group
}

output "aks_api_server_service_ip" {
  description = "In-cluster kubernetes Service address: axle-hub keycloak.realmBootstrap.network.apiServerCidrs = [\"<ip>/32\"] (plan unit A9; README)."
  value       = module.aks.api_server_service_ip
}

output "aks_pod_cidr" {
  description = "Pod CIDR: Keycloak's KC_PROXY_TRUSTED_ADDRESSES on the ngf edge (agc: agc_subnet_cidr)."
  value       = module.aks.pod_cidr
}

output "subnet_cidrs" {
  description = "Subnet CIDRs by role (nodes, postgres, mysql, private_endpoints, agc; null when not created): private_endpoints is part of azure_api_cidrs."
  value       = module.network.subnet_cidrs
}

output "azure_api_cidrs" {
  description = "Egress CIDRs for Azure APIs from tenant, module and hub namespaces (chart network.azureApis.cidrs): the private-endpoint subnet (storage and vaults; everything on standard) plus Entra ID's AzureActiveDirectory service-tag IPv4 ranges for workload identity token exchange."
  value       = concat([module.network.subnet_cidrs["private_endpoints"]], sort(data.azurerm_network_service_tags.entra.ipv4_cidrs))
}

output "workload_identity_bindings" {
  description = "<namespace>/<serviceaccount> -> managed identity client id (azure.workload.identity/client-id annotation)."
  value       = module.identities.workload_identity_bindings
}

output "mcp_server_tenants" {
  description = "MCP server -> tenant slugs whose vaults mcp-<name> reads (plan unit A1c): tools/fleet/new-fleet.py checks the hub values mcp.servers.<name>.tenants against it."
  value       = { for m, slugs in var.mcp_server_tenants : m => sort(distinct(slugs)) }
}

output "identity_client_ids" {
  description = "Identity key -> client id (includes image-publisher, terraform-ci and content-publisher when GitHub is configured, installer and release-importer with fleet_repository)."
  value       = module.identities.client_ids
}

output "github_federated_subjects" {
  description = "Subjects the GitHub federated credentials expect (repository OIDC subject template: repo, context, job_workflow_ref)."
  value       = module.identities.github_subjects
}

output "content_publisher_client_ids" {
  description = "Tenant slug -> client id of id-<prefix>-cp-<slug>, plus hub -> id-<prefix>-docs-publisher when content_publisher_isolation is dual or per_tenant (repository variable AZURE_CONTENT_PUBLISHER_CLIENT_ID of each content repository); empty in shared mode."
  value       = module.identities.content_publisher_client_ids
}

output "content_publisher_principal_ids" {
  description = "Tenant slug (and hub) -> principal id of the per-tenant content publisher identities; empty in shared mode."
  value       = module.identities.content_publisher_principal_ids
}

output "content_publisher_tenant_subjects" {
  description = "Federated credential key (cp-<slug>/<repo> or docs-publisher/<repo>) -> subject of the per-tenant content publisher credentials; empty in shared mode."
  value       = module.identities.content_publisher_tenant_subjects
}

# --- Secrets --------------------------------------------------------------------

output "platform_key_vault_name" {
  description = "Platform vault name."
  value       = module.keyvault.platform_key_vault_name
}

output "platform_key_vault_uri" {
  description = "Platform vault URI."
  value       = module.keyvault.platform_key_vault_uri
}

output "admin_key_vault_name" {
  description = "Admin (break-glass) vault name."
  value       = module.keyvault.admin_key_vault_name
}

output "admin_key_vault_uri" {
  description = "Admin (break-glass) vault URI."
  value       = module.keyvault.admin_key_vault_uri
}

output "tenant_key_vault_names" {
  description = "Tenant slug -> vault name."
  value       = module.keyvault.tenant_key_vault_names
}

output "tenant_key_vault_uris" {
  description = "Tenant slug -> vault URI."
  value       = module.keyvault.tenant_key_vault_uris
}

# --- Objects --------------------------------------------------------------------

output "storage_account_name" {
  description = "Storage account name."
  value       = module.storage.account_name
}

output "storage_blob_endpoint" {
  description = "Blob endpoint."
  value       = module.storage.primary_blob_endpoint
}

output "hub_container_names" {
  description = "Hub purpose -> container."
  value       = module.storage.hub_container_names
}

output "tenant_container_names" {
  description = "Tenant slug -> purpose -> container."
  value       = module.storage.tenant_container_names
}

# --- Databases ------------------------------------------------------------------

output "postgres_fqdn" {
  description = "Platform Postgres FQDN."
  value       = module.postgres.fqdn
}

output "postgres_admin_login" {
  description = "Platform Postgres administrator login."
  value       = module.postgres.admin_login
}

output "postgres_admin_password_secret_name" {
  description = "Platform vault secret with the Postgres administrator password."
  value       = module.postgres.admin_password_secret_name
}

output "postgres_subnet_cidr" {
  description = "Delegated Postgres subnet CIDR (chart network.database.cidrs)."
  value       = module.postgres.subnet_cidr
}

output "postgres_ca_bundle" {
  description = "PEM CA bundle for verify-full against the Postgres servers (chart database.sslCa)."
  value       = module.postgres.ca_bundle
}

output "postgres_platform_databases" {
  description = "Platform databases (keycloak, litellm, control_api, planka_hub) -> owner role and password secret: input of tools/migrate/gen-sql-prepare.py --platform (plan unit A9)."
  value       = module.postgres.platform_databases
}

output "postgres_platform_secret_names" {
  description = "Logical -> in-vault name of the generated platform passwords (role passwords, platform--keycloak--ADMIN_PASSWORD)."
  value       = module.postgres.platform_secret_names
}

output "postgres_servers" {
  description = "All Postgres servers (platform + extra) with FQDN and password secret name."
  value       = module.postgres.servers
}

output "mysql_fqdn" {
  description = "MySQL FQDN (null when mysql_enabled is false)."
  value       = try(module.mysql[0].fqdn, null)
}

output "mysql_subnet_cidr" {
  description = "Delegated MySQL subnet CIDR (null when mysql_enabled is false)."
  value       = try(module.mysql[0].subnet_cidr, null)
}

output "mysql_ca_bundle" {
  description = "PEM CA bundle for server-certificate verification against MySQL (null when mysql_enabled is false)."
  value       = try(module.mysql[0].ca_bundle, null)
}

output "mysql_admin_password_secret_name" {
  description = "Platform vault secret with the MySQL administrator password."
  value       = try(module.mysql[0].admin_password_secret_name, null)
}

# --- Edge, DNS, registry, models ------------------------------------------------

output "dns_zone_name" {
  description = "Delegated platform zone."
  value       = module.dns.zone_name
}

output "dns_name_servers" {
  description = "Name servers for the NS delegation at the parent zone (human step)."
  value       = module.dns.name_servers
}

output "auth_hostname" {
  description = "Keycloak hostname the Entra redirect URIs were registered with (fleet keycloak.hostname, KC_HOSTNAME)."
  value       = var.auth_hostname
}

output "hub_hostname" {
  description = "Hub hostname (Bot messaging endpoint https://<hub_hostname>/api/messages): fleet hub agents tenant.hostname."
  value       = var.hub_hostname
}

output "edge_type" {
  description = "agc or ngf."
  value       = module.edge.edge_type
}

output "edge_public_ip" {
  description = "Edge public IPv4 (ngf); null for agc."
  value       = module.edge.public_ip
}

output "edge_hostname" {
  description = "AGC frontend FQDN (agc); null for ngf."
  value       = module.edge.hostname
}

output "agc_id" {
  description = "Application Gateway for Containers id for the Gateway alb-id annotation (agc)."
  value       = module.edge.agc_id
}

output "agc_frontend_name" {
  description = "AGC frontend name (agc)."
  value       = module.edge.agc_frontend_name
}

output "agc_subnet_cidr" {
  description = "AGC delegated subnet CIDR (agc): axle-platform/spoke/module edge.healthCheckCidrs and spoke gateway.trustedProxies."
  value       = module.edge.agc_subnet_cidr
}

output "ngf_namespace" {
  description = "NGINX Gateway Fabric control-plane namespace (ngf): axle-argocd-bootstrap edgeControllers.ngf.namespace, axle-platform edge.ngf.controlPlaneNamespace."
  value       = module.edge.ngf_namespace
}

output "ngf_service_annotations" {
  description = "LoadBalancer Service annotations that bind NGINX Gateway Fabric to the edge IP (ngf)."
  value       = module.edge.ngf_service_annotations
}

output "egress_public_ip" {
  description = "Static cluster egress IP (allow-list it at third parties)."
  value       = module.network.egress_public_ip
}

output "acr_login_server" {
  description = "ACR login server."
  value       = module.registry.login_server
}

output "foundry_endpoint" {
  description = "Foundry resource endpoint."
  value       = module.foundry.endpoint
}

output "foundry_openai_endpoint" {
  description = "Azure OpenAI endpoint (LiteLLM api_base for azure/<deployment>)."
  value       = module.foundry.openai_endpoint
}

output "foundry_deployment_names" {
  description = "Deployment key -> name."
  value       = module.foundry.deployment_names
}

output "foundry_deployments" {
  description = "Deployment name -> model, version, format, sku, capacity, auth: input of the fleet catalog llm/models.yaml (plan unit A10)."
  value       = module.foundry.deployments
}

output "foundry_roles" {
  description = "LiteLLM role alias -> deployment name (default, leaf, planner, coder, reviewer, judge, compactor, oss-max, vision, embed, transcribe, rerank)."
  value       = module.foundry.roles
}

output "foundry_services_endpoint" {
  description = "Foundry models endpoint for LiteLLM azure_ai/ (Cohere rerank, Claude)."
  value       = module.foundry.services_endpoint
}

output "foundry_project_name" {
  description = "Default Foundry project on the account: open it in the Foundry portal (ai.azure.com) to browse the model catalog and deployments."
  value       = module.foundry.project_name
}

output "foundry_api_key_secret_name" {
  description = "Platform-vault secret holding the Foundry key when a deployment uses auth = key; null when keyless."
  value       = module.foundry.api_key_secret_name
}

output "log_analytics_workspace_id" {
  description = "Log Analytics workspace id."
  value       = module.observability.workspace_id
}

# Summary of the installation's cloud identity (plan section 4). No chart has a platform.cloud.azure block: the fleet
# generator (tools/fleet, plan unit A16) maps these to axle-hub cloud.azure.* and the per-chart secrets.azure / tenant.azure keys.
output "platform_cloud_azure" {
  description = "Tenant, vault URIs, storage account, workload identity client ids and registry (axle-hub cloud.azure.* and the per-chart azure keys; tools/fleet)."
  value = {
    tenantId       = var.tenant_id
    subscriptionId = var.subscription_id
    keyVaults = {
      platform = module.keyvault.platform_key_vault_uri
      admin    = module.keyvault.admin_key_vault_uri
      tenants  = module.keyvault.tenant_key_vault_uris
    }
    storageAccount   = module.storage.account_name
    blobEndpoint     = module.storage.primary_blob_endpoint
    workloadIdentity = module.identities.workload_identity_bindings
    registry         = module.registry.login_server
  }
}

# --- Entra ----------------------------------------------------------------------

output "entra_application_client_ids" {
  description = "Application key (hub-bot, hub-broker, <slug>/{bot,graph,broker,twenty,mail}) -> client id."
  value       = module.entra.application_client_ids
}

output "entra_bots" {
  description = "Azure Bots (hub, <slug>): name, id, app id, endpoint."
  value       = module.entra.bots
}

output "entra_group_object_ids" {
  description = "axle-hub-admins, axle-aks-admins and the meeting-transcript group."
  value       = module.entra.group_object_ids
}

output "entra_hub_admins_group_object_id" {
  description = "axle-hub-admins object id: axle-hub keycloak.realmBootstrap.hubRealm.identityProviders[microsoft].groupClaim.value (plan unit A9)."
  value       = module.entra.group_object_ids["hub_admins"]
}

output "entra_key_vault_secrets" {
  description = "Logical secret name -> vault and in-vault name of every Entra credential Terraform wrote."
  value       = module.entra.key_vault_secrets
}

output "entra_spoke_bot_read_flags" {
  description = "Spoke slug -> channel-image Graph role flags. The fleet renderer sets graphMediaFallback only when both are true."
  value = {
    for slug, tenant in var.entra_tenants : slug => {
      bot_files_read_all_enabled = tenant.bot_files_read_all_enabled
      bot_chat_read_all_enabled  = tenant.bot_chat_read_all_enabled
    }
  }
}

output "entra_admin_consent_urls" {
  description = "Delegated consent URLs. Empty when entra_admin_consent_enabled is true. Application roles are not in this list; a person uses the printed consent commands."
  value       = module.entra.admin_consent_urls
}

output "teams_manifest_inputs" {
  description = "Tenant slug -> Teams app package inputs (botId, validDomains); hub package inputs under hub_teams_manifest_inputs."
  value       = module.entra.teams_manifest_inputs
}

output "hub_teams_manifest_inputs" {
  description = "Hub Teams app package inputs (botId, validDomains)."
  value       = module.entra.hub_teams_manifest_inputs
}

output "m365_post_consent_inputs" {
  description = "Input file of tools/azure/m365-post-consent.ps1."
  value       = module.entra.m365_post_consent_inputs
}

output "hibernation_workflow_id" {
  description = "Resource id of the hibernation runner workflow. Null when hibernation is disabled. The trigger URL is not an output."
  value       = one(module.hibernation[*].workflow_id)
}

output "hibernation_workflow_name" {
  description = "Name of the hibernation runner workflow. Null when hibernation is disabled."
  value       = one(module.hibernation[*].workflow_name)
}

output "graph_permissions" {
  description = "Declared Microsoft Graph permissions per Entra app for Pulse Admin > Integrations (hub and spoke Cloud Shell grant cards)."
  value       = module.entra.graph_permissions
}
