output "client_ids" {
  description = "Identity key -> client id (platform keys, <slug>/<ksa> tenant keys, image-publisher, terraform-ci, content-publisher)."
  value = merge(
    { for k, i in azurerm_user_assigned_identity.platform : k => i.client_id },
    { for k, i in azurerm_user_assigned_identity.tenant : k => i.client_id },
    { for k, i in azurerm_user_assigned_identity.github : k => i.client_id },
  )
}

output "principal_ids" {
  description = "Identity key -> principal (object) id."
  value = merge(
    { for k, i in azurerm_user_assigned_identity.platform : k => i.principal_id },
    { for k, i in azurerm_user_assigned_identity.tenant : k => i.principal_id },
    { for k, i in azurerm_user_assigned_identity.github : k => i.principal_id },
  )
}

output "workload_identity_bindings" {
  description = "<namespace>/<serviceaccount> -> client id, for the azure.workload.identity/client-id annotation in the fleet template."
  value = merge(
    { for k, w in local.platform_workloads : "${w.namespace}/${w.ksa}" => azurerm_user_assigned_identity.platform[k].client_id },
    { for k, w in local.tenant_workloads : "${w.namespace}/${w.ksa}" => azurerm_user_assigned_identity.tenant[k].client_id },
  )
}

output "llm_proxy_principal_id" {
  description = "Principal id of llm-proxy (Foundry role assignment)."
  value       = azurerm_user_assigned_identity.platform["llm-proxy"].principal_id
}

output "github_subjects" {
  description = "Federated credential subjects per GitHub workflow (check them against the repository's OIDC subject template)."
  value       = { for k, c in local.github_credentials : k => c.subject }
}

output "content_publisher_scopes" {
  description = "<slug>/<purpose> (and hub/<purpose>) -> container id content-publisher writes (empty without GitHub identities)."
  value       = local.content_publisher_blob_grants
}

output "mcp_tenant_vault_grants" {
  description = "<server>/<tenant> -> tenant vault id of each MCP server's per-tenant Key Vault Secrets User grant."
  value       = { for k, g in local.mcp_tenant_grants : k => var.tenant_key_vault_ids[g.tenant] }
}
