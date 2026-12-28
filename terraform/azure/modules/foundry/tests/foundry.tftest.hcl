# Offline plan test of modules/foundry with a mocked provider (plan unit A10):
#   terraform init -backend=false && terraform test
# Covers the role -> deployment map, keyless vs Key Vault key auth, the partner-model role and the preconditions.

mock_provider "azurerm" {
  mock_resource "azurerm_cognitive_account" {
    defaults = {
      id                 = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.CognitiveServices/accounts/ai-ax1-0123abcd"
      endpoint           = "https://ai-ax1-0123abcd.cognitiveservices.azure.com/"
      primary_access_key = "mock-key"
    }
  }
  mock_resource "azurerm_cognitive_deployment" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.CognitiveServices/accounts/ai-ax1-0123abcd/deployments/mock" }
  }
  mock_resource "azurerm_cognitive_account_project" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.CognitiveServices/accounts/ai-ax1-0123abcd/projects/axle" }
  }
  mock_resource "azurerm_key_vault_secret" {
    defaults = { id = "https://kv-ax1-platform.vault.azure.net/secrets/platform--llm-proxy--FOUNDRY-API-KEY/0" }
  }
}

variables {
  name_prefix            = "ax1"
  name_suffix            = "0123abcd"
  location               = "eastus2"
  resource_group_name    = "rg-ax1-platform"
  llm_proxy_principal_id = "44444444-4444-4444-4444-444444444444"
  deployments = {
    "gpt-5.6-sol"            = { model_name = "gpt-5.6-sol", model_version = "2026-07-09", capacity = 100 }
    "gpt-5.6-luna"           = { model_name = "gpt-5.6-luna", model_version = "2026-07-09", capacity = 100 }
    "text-embedding-3-large" = { model_name = "text-embedding-3-large", model_version = "1", capacity = 150 }
  }
  roles = {
    default = "gpt-5.6-sol"
    leaf    = "gpt-5.6-luna"
    embed   = "text-embedding-3-large"
  }
}

run "keyless_openai_catalog" {
  command = plan

  assert {
    condition     = output.roles == { default = "gpt-5.6-sol", leaf = "gpt-5.6-luna", embed = "text-embedding-3-large" }
    error_message = "roles maps each alias to its deployment name."
  }
  assert {
    condition     = azurerm_cognitive_account.this.local_auth_enabled == false && output.api_key_secret_name == null && length(azurerm_key_vault_secret.api_key) == 0
    error_message = "Keyless by default: no local auth, no key in the vault."
  }
  assert {
    condition     = keys(azurerm_role_assignment.llm_proxy) == ["Cognitive Services OpenAI User"]
    error_message = "An OpenAI-only catalog grants llm-proxy Cognitive Services OpenAI User only."
  }
  assert {
    condition = (
      azurerm_cognitive_deployment.this["gpt-5.6-sol"].sku[0].name == "DataZoneStandard" &&
      azurerm_cognitive_deployment.this["gpt-5.6-sol"].sku[0].capacity == 100 &&
      azurerm_cognitive_deployment.this["gpt-5.6-sol"].model[0].format == "OpenAI" &&
      azurerm_cognitive_deployment.this["gpt-5.6-sol"].version_upgrade_option == "NoAutoUpgrade"
    )
    error_message = "Deployments default to Data Zone Standard, OpenAI format, no auto upgrade."
  }
  assert {
    condition = (
      output.deployments["text-embedding-3-large"].model_version == "1" && output.deployments["text-embedding-3-large"].auth == "entra" &&
      output.services_endpoint == "https://ai-ax1-0123abcd.services.ai.azure.com/" &&
      output.openai_endpoint == "https://ai-ax1-0123abcd.openai.azure.com/"
    )
    error_message = "deployments, services_endpoint and openai_endpoint feed the fleet catalog."
  }
}

run "default_project_for_the_foundry_portal" {
  command = plan

  assert {
    condition = (
      azurerm_cognitive_account.this.project_management_enabled == true && azurerm_cognitive_account.this.identity[0].type == "SystemAssigned" &&
      azurerm_cognitive_account_project.this[0].name == "axle" && azurerm_cognitive_account_project.this[0].display_name == "Axle" &&
      azurerm_cognitive_account_project.this[0].description == "Axle installation ax1: model deployments for the hub and spokes" &&
      azurerm_cognitive_account_project.this[0].identity[0].type == "SystemAssigned" && output.project_name == "axle"
    )
    error_message = "The account has project management on, a system identity and the default project axle (Foundry portal access)."
  }
}

run "no_project" {
  command = plan

  variables {
    project_name = null
  }

  assert {
    condition     = azurerm_cognitive_account.this.project_management_enabled == false && length(azurerm_cognitive_account_project.this) == 0 && output.project_name == null
    error_message = "project_name = null: no project, project management off."
  }
}

run "partner_models_with_key_fallback" {
  command = plan

  variables {
    deployments = {
      "gpt-5.6-sol"           = { model_name = "gpt-5.6-sol", model_version = "2026-07-09" }
      "cohere-rerank-v4-fast" = { model_format = "Cohere", model_name = "Cohere-rerank-v4.0-fast", model_version = "1", sku_name = "GlobalStandard", capacity = 1, auth = "key" }
      "claude-opus-5"         = { model_format = "Anthropic", model_name = "claude-opus-5", model_version = "2", capacity = 50 }
    }
    roles        = { default = "gpt-5.6-sol", rerank = "cohere-rerank-v4-fast", planner = "claude-opus-5" }
    key_vault_id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.KeyVault/vaults/kv-ax1-platform"
  }

  assert {
    condition     = azurerm_cognitive_account.this.local_auth_enabled == true && length(azurerm_key_vault_secret.api_key) == 1
    error_message = "A deployment with auth = key turns local auth on and writes the key to the vault."
  }
  assert {
    condition = (
      output.api_key_secret_name == "platform--llm-proxy--FOUNDRY-API-KEY" &&
      azurerm_key_vault_secret.api_key[0].tags["axle-name"] == "platform--llm-proxy--FOUNDRY_API_KEY"
    )
    error_message = "The key lands under the A1 name of logical platform--llm-proxy--FOUNDRY_API_KEY."
  }
  assert {
    condition     = toset(keys(azurerm_role_assignment.llm_proxy)) == toset(["Cognitive Services OpenAI User", "Cognitive Services User"])
    error_message = "A partner model adds Cognitive Services User (azure_ai/ with Entra)."
  }
  assert {
    condition     = output.roles.planner == "claude-opus-5" && output.deployments["claude-opus-5"].model_format == "Anthropic"
    error_message = "A role moves onto Claude through the roles map."
  }
}

run "role_without_deployment_fails" {
  command = plan

  variables {
    roles = { default = "gpt-5.6-sol", reviewer = "gpt-6-sol" }
  }

  expect_failures = [azurerm_cognitive_account.this]
}

run "key_auth_without_vault_fails" {
  command = plan

  variables {
    deployments = { "gpt-5.6-sol" = { model_name = "gpt-5.6-sol", model_version = "2026-07-09", auth = "key" } }
    roles       = { default = "gpt-5.6-sol" }
  }

  expect_failures = [azurerm_cognitive_account.this]
}

run "unknown_format_fails" {
  command = plan

  variables {
    deployments = { "gemini" = { model_format = "Google", model_name = "gemini-3-flash", model_version = "1" } }
    roles       = {}
  }

  expect_failures = [var.deployments]
}
