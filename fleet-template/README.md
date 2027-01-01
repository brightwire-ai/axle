# ${FLEET_REPO}

Fleet repository (desired state) of one Axle installation on Azure, rendered from the Axle fleet template
(plan unit A16; PRD F18, F19, D19). Argo CD applies `bootstrap/` (app of apps), `hub/` and `spokes/<slug>/`; nothing
here is a credential. Start with [docs/NEW_HUB.md](docs/NEW_HUB.md).

| Path | What it is |
|---|---|
| `bootstrap/` | Argo CD Applications of the `root` app of apps; `values/` are their value files |
| `hub/` | `values.yaml` (axle-hub), `agents-values.yaml` and `pulse-values.yaml` (axle-spoke in hub mode) |
| `spokes/<slug>/` | one tenant: `values.yaml`, `modules.yaml`, `pulse-values.yaml`, `egress-allowlist.yaml` |
| `llm/models.yaml`, `policies/` | LiteLLM catalog; tool policy sets, model allowlist, merge classes, delegation |
| `versions.yaml`, `roster.yaml` | release pins (single source, `ci/pins_consistent.py`); rollout order and canary |
| `ci/` | the fleet's PR guards (`.github/workflows/ci.yml`) |
| `tools/` | the install and adopt-release workflow steps (`.github/workflows/install.yml`, `adopt-release.yml`) |
| `.axle-fleet.yaml` | template and release versions and the sha256 of the inputs this repository was rendered from |
| `.axle-replay/` | the render inputs (`inputs.json`, `answers.yaml`) so adopt-release can compare generated blocks. Not a secret store |

## How it is generated

```bash
terraform -chdir=terraform/azure/envs/_template output -json > fleet-inputs.json     # scratch file; the generator copies it to .axle-replay/
tools/release/import-release.sh <release> <acr>.azurecr.io --pins release.pins.yaml  # or the template's own pins
tools/fleet/new-fleet.py <checkout> --inputs fleet-inputs.json --answers install.yaml --release <release> \
  [--pins release.pins.yaml]
```

`tools/fleet/new-fleet.sh <org>/<repo> ...` does the same and also creates the private repository and pushes the
first commit. Files are of two kinds:

- **Template-owned** (`.axle-fleet.yaml` `owned`: workflows, `ci/`, `tools/`, lint and leak configs,
  `docs/NEW_HUB.md`): rewritten on every run. Change them in the Axle repository (`fleet-template/`).
- **Seeded**: written once. Afterwards a run rewrites only the lines between `# >>> axle-generated: <id>` and
  `# <<< axle-generated: <id>`; everything else is yours. To change a generated value, change its input (Terraform,
  the answers, a release); to take a block over, delete its two marker lines (the generator records the blocks it
  rendered and does not bring an adopted one back). A re-run with unchanged inputs changes nothing
  (`new-fleet.py --check` exits 0). adopt-release compares each generated block with the block the adopted
  release's generator would write and puts the block names and a diff on the pins pull request. Secret-like
  values in that diff are redacted. A drifted block is written only when the secrets and inputs it assumes
  already exist; a missing one is named and the block is left unchanged.

The generator refuses an output it does not know (a newer Terraform root: use the generator of the same release) and
names every missing output or identity binding it needs.

## Inputs

### `fleet-inputs.json` (`terraform output -json`)

| Output | Becomes |
|---|---|
| `tenant_id`, `subscription_id`, `name_prefix` | `cloud.azure.{tenantId, subscriptionId, keyVaultPrefix}` (hub), every `secrets.azure.tenantId`, the edge controllers' and refresher's tenant |
| `platform_key_vault_uri`, `tenant_key_vault_uris` | hub `cloud.azure.platformVaultUrl`, hub agents and hub boards `secrets.azure.vaultUrl`; spoke `secrets.azure.vaultUrl` |
| `workload_identity_bindings` (`<ns>/<ksa>` -> client id) | every `azure.workload.identity/client-id`: hub `cloud.azure.*ClientId(s)`, `mcpClientIds`; spoke `tenant.azure.{clientId, pulseClientId}`, `secrets.azure.clientId`; module `tenant.azure.clientId` (`spoke-<slug>/module-<name>`); external-secrets service account; refresher; cert-manager; ALB controller |
| `identity_client_ids["content-publisher"]` | hub `cloud.azure.clientIds.contentPublisher` |
| `mcp_server_tenants` | hub `mcp.servers.<name>.tenants` (`hub` plus the granted tenants), `governedGateway.tenants.<slug>.servers`, and the Planka identities hook of each served tenant. A fleet that owns `mcp:` outside the generated block keeps it, and the generator refuses a tenant listed there without its grant |
| `storage_account_name`, `hub_container_names`, `tenant_container_names` | `az://<account>/<container>` objects: sidecar backups, Pulse dashboards/datasets/docs, rag-api indexer, docs and site buckets, the audit template |
| `postgres_fqdn`, `postgres_ca_bundle`, `postgres_subnet_cidr` | Keycloak `database.hostname`; hub `controlApi.db`, `keycloak.database.sslCa`; module `database`; LiteLLM `db.endpoint`; `network.database.cidrs` and the platform egress |
| `mysql_fqdn`, `mysql_ca_bundle`, `mysql_subnet_cidr` | the Books (akaunting) module database (null without MySQL) |
| `subnet_cidrs.private_endpoints` | `network.azureApis.cidrs` (Blob and Key Vault private endpoints) |
| `aks_api_server_service_ip` | `apiServerCidrs` of the Control API, the realm bootstrap and the spoke sidecars |
| `aks_pod_cidr` (ngf) / `agc_subnet_cidr` (agc) | Keycloak `KC_PROXY_TRUSTED_ADDRESSES`, spoke `gateway.trustedProxies`, hub `edgeCidrs` (agc) |
| `edge_type`, `agc_id`, `agc_frontend_name`, `ngf_namespace`, `ngf_service_annotations` | `edge.flavor` everywhere; platform `edge.agc` / `edge.ngf`; bootstrap `edgeControllers` |
| `edge_hostname` (agc) / `edge_public_ip` (ngf) | hub `controlApi.siteEdge` |
| `dns_zone_name`, `resource_group_names["network"]` | platform `edge.domain`, `edge.certManager.azureDNS`; default hostnames |
| `auth_hostname`, `hub_hostname` | Keycloak hostname and split horizon; hub agents `tenant.hostname` |
| `entra_hub_admins_group_object_id` | hub realm `groupClaim.value` (Entra `axle-hub-admins` -> the admin group) |
| `entra_application_client_ids` | a tenant realm signs in with Entra when `<slug>/broker` exists; Twenty's Microsoft sign-in when `<slug>/twenty` exists |
| `acr_login_server` | `axle.registry` (`<acr>/axle/charts`), the admission policy's registry prefix, the refresher |
| `foundry_deployments`, `foundry_roles`, `foundry_openai_endpoint`, `foundry_services_endpoint`, `foundry_deployment_names` | `llm/models.yaml` (every role alias on `azure/<deployment>` or `azure_ai/<deployment>`, keyless through the llm-proxy identity, fallbacks, the `auto` router), `policies/model-allowlist.yaml`, the spoke and hub agents gateway model menu, memory index and compaction model, rag-api `rerank` (plan unit A10; docs/runbooks/azure-foundation.md "Models on Azure") |
| `foundry_api_key_secret_name` | `hub/values.yaml` `platformSecrets` adds `FOUNDRY_API_KEY` to Secret `llm-proxy-keys` when a deployment uses the Key Vault fallback |

Every other output is known and ignored (operator outputs such as `get_credentials_command`, `dns_name_servers`,
`entra_admin_consent_urls`, `m365_post_consent_inputs`); the install workflow reads some of them itself.

### `install.yaml` (answers, `schemas/fleet-install-answers.v1.json`)

GitHub org and fleet repository (and the optional packs repository and CODEOWNERS), the release, the profile (must
equal Terraform's), hostnames per role (defaults `<role>.<dns_zone_name>`; `auth` and `hub` must equal Terraform's),
the hub admin group and e-mails, the optional hub second factor (`admin.hubSecondFactor`: `mfa` or `otp` asks
Keycloak for that factor after the identity provider returns; omitted or `none` writes nothing), the ACME e-mail,
the chat provider (`teams` with the Teams channel ids, or `none`), the Foundry deployments behind `default` and
the embedding alias, the canary, the tenants (slug, display name, hostname, profile, modules, Teams, budget), and
`runners.controller` (whether the runner controller is on; omitted means off, and the generated `hub/values.yaml`
records that). Existing sessions stay signed in until the next sign-in. At that next sign-in, a user with no
enrolled factor sets up an authenticator and, with `mfa`, saves recovery codes. Confirm a second hub admin or
another recovery path before enabling. Rollback is to remove the answer (or set `none`) and regenerate.

### Release pins

The pins file `tools/release/import-release.sh <release> <acr>` writes (`axle.registry`, `axle.charts`, `modules`,
`images`, `packs`). A released template carries `release-pins.yaml` with the registry as `@ACR@`.

## Secrets and identities

No value is ever in this repository. Platform secrets live in the platform vault (`kv-<prefix>-platform`) under the
logical names below (in-vault: `_` -> `-`), tenant secrets in the tenant vault; the hub chart's
`platformSecrets.secrets` (generated) is the list ESO syncs.

| Secret | Written by |
|---|---|
| `platform--keycloak--{DB_PASSWORD,ADMIN_PASSWORD}`, `platform--llm-proxy--DB_PASSWORD`, `platform--control-api--DB_PASSWORD`, `platform--postgres--ADMIN_PASSWORD` | Terraform (`modules/postgres`) |
| `platform--keycloak--MICROSOFT_IDP_*`, `platform--hub-msteams--*`, tenant Entra credentials | Terraform (`modules/entra`) |
| `platform--llm-proxy--{MASTER_KEY,SALT_KEY}`, `platform--control-api--HUB_TOKEN`, `platform--governed-gateway--{TENANT_TOKENS,SIGNING_KEY}` and the other random platform secrets | the install workflow (`mint-platform-secrets.sh`), once, if absent |
| `admin--GITHUB_APP_{ID,INSTALL_ID,PRIVATE_KEY}` (admin vault) | a hub admin: the GitHub App Argo CD reads this repository with |
| `platform--control-api--GITHUB_APP_{ID,INSTALL_ID,PRIVATE_KEY}` | a hub admin: the GitHub App (contents and pull requests write) the Control API opens this repository's pull requests with; the install stops while it is missing |
| `platform--mail--SMTP_*` and provider API keys | the customer (reported missing by the install workflow, never invented) |
| `tenant--<slug>--*` | the Control API when it provisions a tenant |

| Identity (`modules/identities`) | Used by |
|---|---|
| one managed identity per workload service account (`workload_identity_bindings`) | the pods above, by workload identity federation |
| `installer` (GitHub OIDC, `.github/workflows/install.yml@refs/heads/main`) | the install workflow: AKS RBAC Cluster Admin, Key Vault Secrets Officer on the platform and admin vaults, AcrPush, Reader on the resource groups |
| `image-publisher`, `terraform-ci`, `content-publisher` | Axle image imports, Terraform CI, tenant content repositories |
