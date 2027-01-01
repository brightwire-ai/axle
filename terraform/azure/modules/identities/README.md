# modules/identities

Creates one user-assigned managed identity per workload (implementation plan 4.4 on Azure), a federated
credential from the AKS OIDC issuer to its Kubernetes service account, the GitHub Actions identities,
and every data-plane role assignment.

| Identity (`id-<prefix>-...`) | KSA | Grants |
|---|---|---|
| `control-api` | `platform/control-api` | Key Vault Secrets Officer on the platform vault and every tenant vault; Storage Blob Data Contributor on each tenant audit container and the hub audit container; Storage Blob Data Reader on each `<slug>-docs` container (site review). Opt-in, default off: Cost Management Reader (`control_api_cost_reader_enabled`) and the custom role `axle-<prefix>-cloud-power-reader` (`control_api_power_reader_enabled`, list and power-state read only) |
| `llm-proxy` | `platform/llm-proxy` | Secrets User on the platform vault; Foundry role in `modules/foundry` |
| `governed-gateway` | `platform/governed-gateway` | Secrets User on the platform vault |
| `mcp-<name>` | `platform/mcp-<name>` | Secrets User on the platform vault and on the vault of each tenant in `mcp_server_tenants[<name>]` (its per-tenant SecretStores) |
| `mail-inbound` | `platform/mail-inbound` | Blob Data Contributor on each `<slug>-docs` container; Secrets User on every tenant vault (hooks token and sender allowlist, one SecretStore per tenant) |
| `external-secrets` | `external-secrets/external-secrets` | Secrets User on the platform vault (platform SecretStores) |
| `argocd-registry-refresher` | `argocd/argocd-registry-refresher` | AcrPull |
| `runner` | `runners/runner` | AcrPull |
| `hub-gateway`, `hub-sidecar` | `hub/gateway`, `hub/sidecar` | Blob Data Contributor on hub `audit`, `backups`, `docs` |
| `hub-pulse` | `hub/pulse` | Blob Data Contributor on hub `dashboards`, `datasets` |
| `hub-boards` | `hub/module-planka` | Blob Data Contributor on hub `backups` (the hub boards' server and backup/restore hooks) |
| `hub-boards-secrets` | `hub/hub-boards-secrets` | Key Vault Secrets Officer on the platform vault (only the hub boards' identities, projects and human-key hooks run as it: `int--planka--hub--*`) |
| `cert-manager` | `cert-manager/cert-manager` | DNS Zone Contributor on the platform zone (DNS-01) |
| `alb-controller` (edge = agc) | `azure-alb-system/alb-controller-sa` | AppGw for Containers Configuration Manager on the AGC resource group, Network Contributor on the AGC subnet, Reader on the node resource group |
| `t-<slug>-sidecar`, `t-<slug>-pulse`, `t-<slug>-module-<name>` | `spoke-<slug>/<same>` | Secrets User on the tenant vault (`t-<slug>-module-planka`: Secrets Officer, its hooks write `int--planka--*`); Blob Data Contributor on each of the tenant's six containers |
| `t-<slug>-external-secrets` | `spoke-<slug>/external-secrets` | Secrets User on the tenant vault (the tenant SecretStore; keeps the vault boundary) |
| `image-publisher` (GitHub) | `image_publisher_workflows` | AcrPush |
| `terraform-ci` (GitHub) | `terraform_runner_workflows` | Contributor on the platform and data resource groups; Blob Data Contributor on the state container when `terraform_state_container_id` is set |
| `installer` (GitHub) | `fleet_repository`: `.github/workflows/install.yml@refs/heads/main` | Azure Kubernetes Service RBAC Cluster Admin and Cluster User on the cluster, Key Vault Secrets Officer and Key Vault Contributor (network rules: the install adds its runner's address for the run) on the platform, admin and tenant vaults, the custom role `axle-<prefix>-installer-aks-access` on the cluster and the identities, nodes subnet and egress IPs it references (the runner's /32 on the AKS API allowlist for the run), AcrPush and the custom role `axle-<prefix>-registry-network` on the registry (the runner's address on the registry firewall for the run), Reader on `installer_reader_resource_group_ids` (the fleet install workflow, plan unit A16) |
| `cluster_readers` (any principal) | none: named object ids from the env's `cluster_readers` | the custom role `axle-<prefix>-cluster-reader` (data actions `managedClusters/*/read` except `secrets/read`: every Kubernetes object, Argo CD Applications and pod logs, no Secrets, exec, port-forward or write) and Azure Kubernetes Service Cluster User Role on the cluster, so the operator seat can diagnose an install from day 0. Remove the entry and apply to revoke |
| `release-importer` (GitHub) | `fleet_repository`: `.github/workflows/adopt-release.yml@refs/heads/main` | AcrPush and `axle-<prefix>-registry-network` on the registry (the adopt-release workflow adds its runner's address to the registry firewall for the run, imports a release and opens the pins PR) |
| `content-publisher` (GitHub) | `content_publisher_repositories` | Blob Data Contributor on each tenant's `dashboards` and `docs` containers and the hub `dashboards` and `docs` containers (content repos publish brand kits, dashboards, documents, the wiki and the website source; plan unit A3) |

If a plan proposes creating `azurerm_role_assignment.control_api_docs["<slug>"]` and Azure already
has that Storage Blob Data Reader assignment for the same principal, container scope and role,
import the existing assignment into the operator workspace. Do not apply a create. The import id
is the container resource id plus `/providers/Microsoft.Authorization/roleAssignments/<assignment-id>`.
See `envs/_template/README.md` "Adopting an existing hub".

The kubelet identity gets AcrPull. Vault grants are vault-scoped: Azure RBAC on individual secrets needs
the secrets to exist, so prefix-level scoping (GCP IAM conditions) is approximated by one vault per tenant.

GitHub OIDC: credentials bind one workflow file at one ref. Set each repository's subject template once
(human step, needs repo admin):

```sh
gh api -X PUT repos/<owner>/<repo>/actions/oidc/customization/sub \
  -F use_default=false -f 'include_claim_keys[]=repo' -f 'include_claim_keys[]=context' \
  -f 'include_claim_keys[]=job_workflow_ref'
```

The resulting subject is `repo:<owner>/<repo>:ref:<ref>:job_workflow_ref:<owner>/<repo>/.github/workflows/<file>@<ref>`
(`environment:<name>` replaces `ref:<ref>` when `environment` is set); `subject` overrides it. Output
`github_subjects` lists them.

Content repositories (`content_publisher_repositories`) are bound as a whole, subject `repo:<owner>/<repo>`,
because they publish from `main`, `site-preview/<slug>` and `site-v*` tags and a federated credential matches
one exact subject. Set their template to the `repo` claim only:

```sh
gh api -X PUT repos/<owner>/<repo>/actions/oidc/customization/sub \
  -F use_default=false -f 'include_claim_keys[]=repo'
```

The content repo's publish workflow then signs in with `azure/login` from three repository variables:
`AZURE_CONTENT_PUBLISHER_CLIENT_ID` (`client_ids["content-publisher"]`), `AZURE_TENANT_ID` and
`AZURE_SUBSCRIPTION_ID`. The Control API writes them at site opt-in when it knows them (hub chart
`cloud.azure.clientIds.contentPublisher`, `cloud.azure.subscriptionId`); otherwise set them by hand.

terraform-ci holds Contributor, which cannot write role assignments: applies that touch role assignments
(this module, `keyvault`, `aks`, `storage` CMK, `foundry`) stay with the Owner identity.

The fleet repository uses the same subject template (`tools/fleet/new-fleet.sh` sets it when it creates the repository).

Outputs: `client_ids` (including `content-publisher`, and `installer` / `release-importer` with `fleet_repository`), `principal_ids`, `workload_identity_bindings`
(`<namespace>/<ksa>` -> client id), `llm_proxy_principal_id`, `github_subjects`.

## Per-tenant content publishers (opt-in)

`content_publisher_isolation` (default `shared`) can split the shared `content-publisher` identity into one
`id-<prefix>-cp-<slug>` per tenant, federated only to `<slug>-content` and granted only on that tenant's dashboards
and docs containers, plus `id-<prefix>-docs-publisher` for the hub content and docs repositories. `dual` runs both
layouts side by side while repositories move; `per_tenant` removes the shared identity's credentials and grants.
Outputs `content_publisher_client_ids`, `content_publisher_principal_ids` and `content_publisher_tenant_subjects`
list the new identities. Migration, rollback and repository settings:
[`docs/runbooks/content-publisher-identities.md`](../../../../docs/runbooks/content-publisher-identities.md).
