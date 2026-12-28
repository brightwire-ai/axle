output "account_id" {
  description = "Foundry (AIServices) resource id."
  value       = azurerm_cognitive_account.this.id
}

output "account_name" {
  description = "Foundry resource name (also its custom subdomain)."
  value       = azurerm_cognitive_account.this.name
}

output "endpoint" {
  description = "Resource endpoint (https://<name>.cognitiveservices.azure.com/)."
  value       = azurerm_cognitive_account.this.endpoint
}

output "openai_endpoint" {
  description = "Azure OpenAI endpoint for LiteLLM azure/<deployment> api_base."
  value       = "https://${azurerm_cognitive_account.this.custom_subdomain_name}.openai.azure.com/"
}

output "services_endpoint" {
  description = "Foundry models endpoint for LiteLLM azure_ai/ (Cohere: <this>providers/cohere/v2/rerank, Claude: <this>anthropic)."
  value       = "https://${azurerm_cognitive_account.this.custom_subdomain_name}.services.ai.azure.com/"
}

output "deployments" {
  description = "Deployment name -> model, version, format, sku, capacity and auth (entra|key): the fleet catalog's input."
  value = { for k, d in azurerm_cognitive_deployment.this : d.name => {
    model_name    = var.deployments[k].model_name
    model_version = var.deployments[k].model_version
    model_format  = var.deployments[k].model_format
    sku_name      = var.deployments[k].sku_name
    capacity      = var.deployments[k].capacity
    auth          = var.deployments[k].auth
  } }
}

output "roles" {
  description = "LiteLLM role alias -> deployment name."
  value       = { for r, k in var.roles : r => azurerm_cognitive_deployment.this[k].name }
}

output "api_key_secret_name" {
  description = "Key Vault secret holding the resource key when a deployment uses auth = key; null when keyless."
  value       = local.key_auth ? azurerm_key_vault_secret.api_key[0].name : null
}

output "deployment_names" {
  description = "Deployment key -> deployment name (LiteLLM model azure/<name>)."
  value       = { for k, d in azurerm_cognitive_deployment.this : k => d.name }
}

output "project_name" {
  description = "Default Foundry project (Foundry portal: ai.azure.com > this project > Model catalog); null when disabled."
  value       = var.project_name != null ? azurerm_cognitive_account_project.this[0].name : null
}

output "project_id" {
  description = "Resource id of the default Foundry project (the terraform import id); null when disabled."
  value       = var.project_name != null ? azurerm_cognitive_account_project.this[0].id : null
}
