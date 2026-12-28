# modules/foundry

Creates the Azure AI Foundry resource, its model deployments and the role map the fleet catalog reads (plan unit A10).

- `ai-<prefix>-<suffix>`: `azurerm_cognitive_account` kind `AIServices`, SKU S0, custom subdomain = name,
  Entra auth only unless a deployment asks for a key, system-assigned identity, firewall default Deny with
  `allowed_ip_ranges` / `allowed_subnet_ids`, public access off when the private endpoint is on.
- Private endpoint (`account` sub-resource) registered in `privatelink.cognitiveservices.azure.com`,
  `privatelink.openai.azure.com` and `privatelink.services.ai.azure.com`.
- `deployments`: one `azurerm_cognitive_deployment` per entry. `model_format` is `OpenAI` (Azure OpenAI), `Cohere`
  or `Anthropic` (partner models: accept the Marketplace offer in the subscription first; Claude also needs the
  customer's written acceptance, PRD D5). `sku_name` defaults to `DataZoneStandard`; `capacity` is thousands of
  tokens per minute and must fit the quota. Azure serialises deployment writes per account; re-run the apply (or
  `-parallelism=1`) if one fails with a conflict. A zero quota fails the apply with `InsufficientQuota`.
- Default project `axle` (`azurerm_cognitive_account_project`, display name "Axle", system identity) with
  `project_management_enabled` on the account, so the Foundry portal (ai.azure.com > the project > Model catalog)
  opens the installation's account. `project_name = null` disables both. A project made by hand is adopted with
  `terraform import 'module.foundry.azurerm_cognitive_account_project.this[0]' <account id>/projects/axle`.
- `roles`: LiteLLM role alias -> deployment key. A precondition fails the plan when a role points at a deployment
  that does not exist. The env template fills it from its catalog (`foundry_catalog`: `profile`, or `bootstrap` for
  the models a new subscription has default quota for) plus `foundry_role_overrides`.
- Auth: `auth = "entra"` (default) is keyless; llm-proxy gets `Cognitive Services OpenAI User`, plus
  `Cognitive Services User` when a Cohere or Anthropic deployment exists (`azure_ai/`, token scope
  `https://ai.azure.com/.default`). `auth = "key"` on any deployment turns local auth on for the resource and writes
  its primary key to `key_vault_id` as `platform--llm-proxy--FOUNDRY-API-KEY` (logical
  `platform--llm-proxy--FOUNDRY_API_KEY`); the fleet generator then adds it to Secret `llm-proxy-keys`.

Manual steps:

- Model quota: request it per model and data zone before applying (docs/runbooks/azure-foundation.md, "Models on
  Azure", lists the numbers per profile). `tools/azure/foundry-quota.py --plan <terraform show -json>` checks a plan
  against the subscription's quota first.
- Marketplace: accept the Cohere and Anthropic offers in the subscription before enabling those deployments. If the
  provider rejects a format or version, read the exact values with
  `az cognitiveservices account list-models -g <rg> -n <account>` and set them through the env variables.
- Abuse monitoring opt-out (`ContentLogging=false`): apply through Microsoft's modified abuse monitoring form; it is
  not a resource property.

Outputs: `account_id`, `account_name`, `endpoint`, `openai_endpoint`, `services_endpoint`, `deployment_names`,
`deployments`, `roles`, `api_key_secret_name`, `project_name`, `project_id`. Needs azurerm 4.55 or later.

Test: `terraform init -backend=false && terraform test` in this directory (mocked provider; also `make -C terraform
test-azure`).
