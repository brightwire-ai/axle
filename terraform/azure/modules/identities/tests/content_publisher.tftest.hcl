# Per-tenant content publisher identities (docs/runbooks/content-publisher-identities.md):
# shared (default) is unchanged; dual adds id-<prefix>-cp-<slug> and id-<prefix>-docs-publisher beside the
# shared identity; per_tenant removes the shared identity's federated credentials and blob grants.

mock_provider "azurerm" {
  mock_resource "azurerm_user_assigned_identity" {
    defaults = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-platform/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-mock"
    }
  }
}

variables {
  name_prefix                  = "exmpl"
  location                     = "eastus"
  platform_resource_group_name = "rg-platform"
  tenants_resource_group_name  = "rg-tenants"
  oidc_issuer_url              = "https://oidc.example.invalid/tenant/"
  platform_key_vault_id        = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-platform/providers/Microsoft.KeyVault/vaults/kv-platform"
  acr_id                       = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-platform/providers/Microsoft.ContainerRegistry/registries/acrexample"
  kubelet_object_id            = "00000000-0000-0000-0000-000000000001"
  platform_resource_group_id   = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-platform"
  data_resource_group_id       = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-data"

  github_repository_owner = "example-org"
  tenant_slugs            = ["alpha", "beta"]
  cert_manager_enabled    = false
  tenant_key_vault_ids = {
    alpha = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-tenants/providers/Microsoft.KeyVault/vaults/kv-alpha"
    beta  = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-tenants/providers/Microsoft.KeyVault/vaults/kv-beta"
  }
  content_publisher_repositories = ["alpha-content", "beta-content", "hub-content"]
  tenant_container_ids = {
    alpha = { dashboards = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-data/providers/Microsoft.Storage/storageAccounts/stexample/blobServices/default/containers/alpha-dashboards", docs = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-data/providers/Microsoft.Storage/storageAccounts/stexample/blobServices/default/containers/alpha-docs" }
    beta  = { dashboards = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-data/providers/Microsoft.Storage/storageAccounts/stexample/blobServices/default/containers/beta-dashboards", docs = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-data/providers/Microsoft.Storage/storageAccounts/stexample/blobServices/default/containers/beta-docs" }
  }
  hub_pulse_container_ids   = { dashboards = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-data/providers/Microsoft.Storage/storageAccounts/stexample/blobServices/default/containers/hub-dashboards" }
  hub_gateway_container_ids = { docs = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-data/providers/Microsoft.Storage/storageAccounts/stexample/blobServices/default/containers/hub-docs" }
}

run "shared_default_unchanged" {
  command = plan

  assert {
    condition     = contains(keys(azurerm_user_assigned_identity.github), "content-publisher") && length(azurerm_user_assigned_identity.content_publisher_tenant) == 0 && length(azurerm_user_assigned_identity.content_docs_publisher) == 0
    error_message = "shared (default): only the shared content-publisher identity exists."
  }

  assert {
    condition     = length([for k in keys(azurerm_federated_identity_credential.github) : k if startswith(k, "content-publisher/")]) == 3 && length(azurerm_role_assignment.content_publisher_blob) == 6
    error_message = "shared (default): the shared identity keeps one credential per content repository and its blob grants."
  }
}

run "dual_adds_per_tenant_identities" {
  command = apply

  variables {
    content_publisher_isolation = "dual"
  }

  assert {
    condition     = toset(keys(azurerm_user_assigned_identity.content_publisher_tenant)) == toset(["alpha", "beta"]) && azurerm_user_assigned_identity.content_publisher_tenant["alpha"].name == "id-exmpl-cp-alpha" && length(azurerm_user_assigned_identity.content_docs_publisher) == 1
    error_message = "dual: one identity per tenant slug plus docs-publisher for the hub content repository."
  }

  assert {
    condition     = length([for k in keys(azurerm_federated_identity_credential.github) : k if startswith(k, "content-publisher/")]) == 3 && length(azurerm_role_assignment.content_publisher_blob) == 6
    error_message = "dual: the shared identity keeps its credentials and grants while repositories move over."
  }

  assert {
    condition     = toset(keys(azurerm_federated_identity_credential.content_publisher_tenant)) == toset(["cp-alpha/alpha-content", "cp-beta/beta-content"]) && azurerm_federated_identity_credential.content_publisher_tenant["cp-alpha/alpha-content"].subject == "repo:example-org/alpha-content" && toset(keys(azurerm_federated_identity_credential.content_docs_publisher)) == toset(["docs-publisher/hub-content"])
    error_message = "dual: <slug>-content federates to its tenant identity; other content repositories to docs-publisher."
  }

  assert {
    condition = toset(keys(azurerm_role_assignment.content_publisher_tenant_blob)) == toset(["alpha/dashboards", "alpha/docs", "beta/dashboards", "beta/docs"]) && alltrue([
      for key, g in azurerm_role_assignment.content_publisher_tenant_blob :
      local.content_publisher_tenant_blob_grants[key].slug == split("/", key)[0] && endswith(g.scope, "/containers/${split("/", key)[0]}-${split("/", key)[1]}") && g.principal_id == azurerm_user_assigned_identity.content_publisher_tenant[split("/", key)[0]].principal_id
    ])
    error_message = "dual: each tenant container grant's principal is that tenant's publisher identity."
  }

  assert {
    condition     = toset(keys(azurerm_role_assignment.content_docs_publisher_blob)) == toset(["hub/dashboards", "hub/docs"]) && alltrue([for g in azurerm_role_assignment.content_docs_publisher_blob : g.principal_id == azurerm_user_assigned_identity.content_docs_publisher[0].principal_id])
    error_message = "dual: docs-publisher writes only the hub dashboards and docs containers."
  }
}

run "per_tenant_unbinds_shared" {
  command = apply

  variables {
    content_publisher_isolation = "per_tenant"
  }

  assert {
    condition     = contains(keys(azurerm_user_assigned_identity.github), "content-publisher") && length([for k in keys(azurerm_federated_identity_credential.github) : k if startswith(k, "content-publisher/")]) == 0 && length(azurerm_role_assignment.content_publisher_blob) == 0
    error_message = "per_tenant: the shared identity stays but has no content repository credential or blob grant."
  }

  assert {
    condition     = length(azurerm_user_assigned_identity.content_publisher_tenant) == 2 && length(azurerm_role_assignment.content_publisher_tenant_blob) == 4 && toset(keys(output.content_publisher_client_ids)) == toset(["alpha", "beta", "hub"])
    error_message = "per_tenant: the per-tenant identities remain and the output maps slug (and hub) to client id."
  }
}

run "invalid_mode_rejected" {
  command = plan

  variables {
    content_publisher_isolation = "split"
  }

  expect_failures = [var.content_publisher_isolation]
}
