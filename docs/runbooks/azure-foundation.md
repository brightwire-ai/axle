# Azure foundation (Terraform)

The Azure counterpart of `terraform/gcp`: `terraform/azure/` (plan unit 13 of
`docs/plan/azure-enterprise-deployment-plan.md`). One installation = one customer subscription, one
`envs/_template` tfvars + backend file, one fleet repo from the template.

This page is the Terraform reference. The install procedure, in order and with every command, is the
[Azure hub install](azure-hub-install.md) runbook; it links here for depth. Index of every install document:
[docs/install](../install/README.md).

## What the root creates

- Resource groups `rg-<prefix>-{network,platform,data,tenants}` and a monthly budget with alerts.
- VNet with `nodes`, `postgres`, `mysql`, `private-endpoints` and (AGC edge) `agc` subnets; static egress
  (NAT Gateway or a load-balancer outbound IP); private DNS zones.
- AKS with workload identity, OIDC issuer, Azure CNI Overlay + Cilium, Entra RBAC, local accounts off,
  Azure Policy, container insights; a system pool and a workload pool.
- Key Vaults: `kv-<prefix>-platform`, `kv-<prefix>-admin`, `kv-<prefix>-t-<sha1(slug)[0:8]>` per tenant (PRD D6).
- One storage account with hub and `<slug>-<purpose>` containers, WORM on every `*-audit` container.
- Postgres Flexible Server 16 (pgvector, pg_trgm, uuid-ossp allowed; TLS required) and MySQL Flexible
  Server 8.0 for Books; administrator passwords in the platform vault (PRD D11).
- Public DNS zone for the delegated subdomain with edge records; the edge resource (AGC or the NGF IP).
- ACR, a Foundry (AIServices) resource with Azure OpenAI deployments, Log Analytics.
- One managed identity per workload service account (platform, hub, each tenant workload, cert-manager,
  ALB controller) plus GitHub OIDC identities `image-publisher`, `terraform-ci` and `content-publisher`, with
  all role assignments; the read-only cluster role for `cluster_readers` (section "Cluster access").
- Entra objects (`modules/entra`, unit A14): the hub Teams bot and hub sign-in app; per tenant the spoke
  Teams bot, the Graph agent app (federated to the MCP service accounts), the realm sign-in app, the Twenty
  sign-in app and the site-forms mail app; admin consent; groups `axle-hub-admins`, `axle-aks-admins`
  (added to the AKS admin groups) and the optional meeting-transcript group; the Azure Bots with their
  Teams channel. Every credential lands in Key Vault under its `names.js` in-vault name.
  Before consent, generate one Entra permissions manifest and checklist from those
  same flags with `tools/azure/entra_consent.py`
  ([Entra permissions manifest](entra-consent-manifest.md)). The command does not
  grant consent. After apply, its read-only check compares effective grants with
  that list and does not add any.

## Profiles

`small` (about 890 USD/month at list, about 710 with one-year reservations): Free tier, 2 workload nodes in 2
zones, single-zone Postgres, Standard ACR, firewalls instead of private endpoints except for the storage account and
the vaults, LB outbound instead of NAT, NGINX Gateway Fabric edge. `standard` (about 1,435, about 1,130 reserved): Standard tier, 3 nodes in 3 zones,
zone-redundant Postgres, Premium ACR, private endpoints everywhere, NAT Gateway, Application Gateway for Containers.
Both figures are plan 7.1 after its 2026-10-22 correction, which added the AKS system pool and the node OS disks;
`small` adds about 30 for the storage and vault private endpoints (U17, below).
Details: `terraform/azure/envs/_template/README.md`.

The central customer cost standard is separate from these two sizing profiles. It is the opt-in `cost_profile = "small"` in [Azure cost standard](azure-cost-standard.md). `cost_profile` defaults to `default`, which leaves the sizing profile unchanged. Set that variable to adopt the standard. Do not switch `profile` to `small` as a substitute.

### Log Analytics ingestion

Both profiles collect every Container Insights stream (`Microsoft-ContainerInsights-Group-Default`) every
minute. `small` caps the workspace at 2 GB/day. `standard` sets no cap. The Tenant D `standard`
install on that rule ingested about 2.6 GB/day (about 205 USD/month): the Perf stream was 46% and
ContainerInventory 30%.

A cost-sensitive install adds three keys to `profile_overrides`. With `cost_profile` left at `default`, unset matches the rule above. `cost_profile = "small"` selects the reduced preset and a 1 GB/day cap on its own; the interval stays 1 minute unless the override sets it.
`log_daily_quota_gb` was already wired to the workspace `daily_quota_gb`.

```hcl
container_insights_interval    = "5m"
container_insights_cost_preset = "reduced"
log_daily_quota_gb             = 1
```

`reduced` drops `Microsoft-Perf` and `Microsoft-ContainerInventory` and keeps container logs
(`Microsoft-ContainerLogV2`), `Microsoft-KubeEvents` and the other inventory tables.
`container_insights_streams` replaces the preset with an explicit list. The interval is `1m` to `30m` in
one-minute steps and does not apply to container logs or Kubernetes events.

Trade-offs: Container Insights perf charts that read the Perf table are lost, and ingestion stops for the
rest of the day once the 1 GB cap is reached. Queries of data already stored keep working. The apply
updates the data collection rule and the workspace cap in place. Node pools are untouched. Detail:
`terraform/azure/modules/observability/README.md`.

### How tenant pods reach Azure (`tenant_azure_api_access`)

Spoke, module and hub namespaces run under a default-deny egress policy. Their only path to Azure is
`network.azureApis.cidrs`, which the fleet generator renders from the `azure_api_cidrs` output: the
private-endpoint subnet (`10.40.18.0/24` by default) plus Entra ID's `AzureActiveDirectory` service-tag IPv4
ranges, for the workload identity token exchange. Storage and Key Vault are not opened by service tag, because that
would reach every account in the region.

So every profile sets `tenant_azure_api_access = "private-endpoints"`: the storage account (blob) and every vault
(platform, admin, one per tenant) get a private endpoint in that subnet, with the `privatelink.blob.core.windows.net`
and `privatelink.vaultcore.azure.net` zones linked to the VNet. On `small` the rest of the PaaS stays on service
endpoints, and the storage account and vaults keep their public access behind the firewall (`operator_ip_ranges`
and the install runner's address). In-cluster lookups resolve to the endpoints. The cost is about 30 USD/month:
four endpoints at about 7.30 each for one tenant, about 7.30 more per tenant vault, plus the zones.
`profile_overrides.tenant_azure_api_access = "none"` removes the endpoints, but tenant backups, Pulse files, the
search indexer, docs and site storage then fail.

An installation from before U17 gains the endpoints, the zones, their VNet links and the A records on its next
plan, and nothing is destroyed. Apply it, write `fleet-inputs.json` again with `terraform output -json`, and re-run
the generator. The generator refuses outputs without `azure_api_cidrs`.

### VM quota and upgrades without a surge node

A new subscription gets 10 vCPUs per VM family in a region (for example `standardEav6Family` in `eastus2`), and the
quota API refuses to raise it on a new subscription. By default AKS upgrades a node pool by adding one surge node
first. Two E4 workload nodes (8 vCPUs) fit the family limit, but the surge node (4 more) does not, so the first
Kubernetes upgrade would stop on quota.

Every profile therefore upgrades the workload pool without a surge node: `max_unavailable = 1`, which azurerm sends
with `maxSurge = 0`. AKS cordons and drains one node, upgrades it and moves to the next. This is why the install
needs no VM-family quota ticket on `small`. The trade-off: during an upgrade the workload pool runs one node short,
so pods on the drained node restart elsewhere and capacity is tight until it returns. Upgrade outside business
hours. A pod disruption budget that allows no eviction blocks the drain, and the upgrade fails after AKS's drain timeout.

- `profile_overrides.upgrade_surge_enabled = true` restores one surge node, for a subscription with a spare node of
  family quota.
- The system pool keeps its surge node. azurerm has no `max_unavailable` on the default node pool, AKS rejects
  surge and unavailable both at 0, and its D-family surge node (2 vCPUs) fits the default quota.
- `standard` runs 3 workload nodes (12 vCPUs), more than the 10 of a new subscription. Two workload nodes do not hold
  the hub plus a full spoke: EC's 6-module spoke left the hub gateway Pending on `Insufficient cpu`. On a
  subscription that cannot raise the family limit (`az quota update` answers `QuotaNotAvailableForResource`), keep
  `profile_overrides.workload_node_count = 2` and add the third node in another family with `workload_extra_pool`,
  for example `{ vm_size = "Standard_E4as_v7" }` (Easv7, same price as E4as_v6): a second User pool `workloadx` with
  the workload pool's subnet, disk and upgrade settings, no taints or labels, in the workload zones unless `zones`
  is set. Check the size's zones first: `az vm list-skus -l <region> --size <size> -o table`. Otherwise request the
  family increase (portal Quotas, free on any support plan) before the install.
- Switching an existing cluster is an in-place update of the workload pool's upgrade settings. No node is recreated.

### Workload pool autoscaling

Both worker pools stay at a fixed `node_count` until an install sets autoscaler bounds. Leaving the bounds unset is the default. An install that sets nothing does not see an autoscaler change in its plan.

The main pool takes `workload_min_count` and `workload_max_count` together. A minimum of 0 is allowed. With both set, Terraform turns the cluster autoscaler on and does not send `node_count`, so a later scale-up or scale-down is not written back on the next plan. Set the bounds to the live minimum and maximum when the autoscaler was turned on outside Terraform. Otherwise a full plan turns it off.

`workload_extra_pool` takes the same optional `min_count` and `max_count`. A minimum of 0 is an overflow pool: it costs nothing while it is empty. `name` defaults to `workloadx`. Set `name` to the live pool name before import so Terraform adopts that pool instead of creating another one. With both bounds unset, `node_count` stays fixed (default 1) and an existing extra pool's plan does not gain autoscaler attributes.

```hcl
workload_min_count = 2
workload_max_count = 4

workload_extra_pool = {
  name         = "workload2"
  vm_size      = "Standard_D4as_v6"
  os_disk_type = "Managed"
  min_count    = 0
  max_count    = 1
}
```

`Standard_D4as_v6` is an `as` size: it has no local disk, so set `os_disk_type = "Managed"` when the workload pool uses Ephemeral. Disk size and zones follow the workload pool when unset. This is not part of `cost_profile = "small"`.

Import a pool that already exists after the variables match it. The id is the `id` field from `az aks nodepool show`:

```bash
terraform import 'module.aks.azurerm_kubernetes_cluster_node_pool.workload_extra[0]' \
  /subscriptions/<subscription-id>/resourceGroups/<platform-rg>/providers/Microsoft.ContainerService/managedClusters/<cluster>/agentPools/<pool-name>
```

Then plan. A name that does not match the live pool, or a change to `vm_size`, zones, or the OS disk, replaces the pool. Do not apply a replace. The first plan can also set `temporary_name_for_rotation`, which Terraform uses only while it is already replacing the pool. That update does not add or remove nodes. Upgrade settings follow the workload pool and change in place.

The spoke gateway chart sets `cluster-autoscaler.kubernetes.io/safe-to-evict: "false"` when `cloud.provider` is azure, so a scale-down does not evict the gateway in the middle of a turn. A gateway pod that is already on the overflow node keeps that node up until the pod is gone. The annotation is not set on gcp: on GKE Autopilot, `safe-to-evict: "false"` raises the pod's CPU request. `gateway.podAnnotations` can override the azure value.

### Hibernation and governed pause/resume

The opt-in `hibernation` variable (`enabled = true`, default `false`) deploys [modules/hibernation](../../terraform/azure/modules/hibernation/README.md) outside the cluster so the Control API does not need to stop its own AKS host:

- **Runner and identity:** Creates the Consumption Logic App `logic-<prefix>-hibernation` and user-assigned identity `id-<prefix>-hibernation` with stop/start roles scoped strictly to the fixed AKS, PostgreSQL, and MySQL resource IDs at apply time (callers cannot supply resource IDs).
- **Control API wiring:** Sets `control_api_invoker = true` for the `control-api` principal. Copy Terraform outputs `hibernation_workflow_id` and `hibernation_workflow_name` into `controlApi.cloudPower.runnerWorkflowId` and `controlApi.cloudPower.runnerWorkflowName`, and optionally enable `control_api_power_reader_enabled` / `control_api_power_reader_scope` for read-only inventory.
- **Schedule and drift guard:** Optional `schedule` accepts non-empty `stop_days` and `start_days` lists (`Sunday`–`Saturday`), `stop_time`, `start_time`, and a Windows `time_zone` id (for example `UTC` or `Central Standard Time`). `keep_paused = true` (default) adds a daily check that stops databases Azure auto-restarts after 7 days while leaving AKS stopped; it never stops the cluster. `result_storage_account_id` and `result_container_name` optionally save result copies.
- **Governed flow:** Hub admins, hub agents, and the hub admin assistant inspect resources with `cloud_power_inventory` (`GET /api/fleet/cloud-power`) and submit audited `cloud-power-pause` / `cloud-power-resume` plans with `cloud_power_request` requiring operator approval. See [Cloud power inventory](cloud-power-inventory.md).

### Cluster access

AKS runs Entra sign-in with Azure RBAC for Kubernetes authorization and local accounts off, so every kind of cluster
access is an Azure role on the cluster:

| Who | Variable | Kubernetes rights |
|---|---|---|
| People who administer the cluster | `aks_admin_members` (group `axle-aks-admins`, the cluster's admin group) | cluster-admin |
| The install workflow | `fleet_repository` (identity `installer`) | Azure Kubernetes Service RBAC Cluster Admin, for the run's steps |
| The operator seat, for diagnosis | `cluster_readers` (`{ "<name>" = "<object id>" }`) | custom role `axle-<prefix>-cluster-reader`: every object but Secrets, no exec, port-forward or write; plus Cluster User for the kubeconfig |

`cluster_readers` replaces adding a service principal to `aks_admin_members` (EC, 2026-10-28). Removing an entry and
applying `-target=module.identities` revokes it. The install runbook has the check and the removal
([Azure hub install](azure-hub-install.md) section 3.7).

## Human steps

Summary of the five Microsoft-side ones. The install runbook's section 2 lists every person step of an install in
order, with its owner, the reason it is manual and its issue, and has the portal paths and commands of each. The five
below are the ones that touch Azure, Entra or Microsoft 365. The others are the GitHub organization, the App clicks,
the `715-123420` deployment, the release read token and the hub conversation check.

1. Create the subscription and grant the Terraform identity Owner on it, plus the Entra roles Application
   Administrator and Groups Administrator. Privileged Role Administrator is not required: `entra_admin_consent_enabled`
   defaults to false, and a person consents from the [Entra permissions manifest](entra-consent-manifest.md).
   Set `entra_admin_consent_enabled = true` only to keep the previous Terraform consent path; that still needs
   Privileged Role Administrator, and it still does not grant mailbox write, the hub SharePoint reader, or the
   RAG verifier. Delegated sign-in uses the broker links of `entra_admin_consent_urls` (install runbook step 1,
   "Consent links"). Application roles use the printed `az` commands, which a person runs after review. The
   upgrade notes in the manifest runbook list every grant a later apply removes or narrows.
2. Delegate the DNS subdomain (`dns_name_servers`).
3. Upload the Teams app package per tenant (and the hub's) in the Teams admin center; there is no API.
   `teams_manifest_inputs` / `hub_teams_manifest_inputs` give botId and validDomains.
4. Accept the Marketplace offers, request Foundry model quota (per profile: "Models on Azure") and submit the
   modified-abuse-monitoring form.
5. Run `tools/azure/m365-post-consent.ps1` once as a Global Administrator:
   `terraform output -json m365_post_consent_inputs > m365.json`, then
   `pwsh tools/azure/m365-post-consent.ps1 -InputPath m365.json` (`-WhatIf` first). It applies Exchange
   RBAC for Applications for the mail apps and for spoke Graph mailbox and calendar write, the Sites.Selected
   grants (spoke Graph apps and the hub SharePoint reader), the Teams application access policy and
   the transcript API setting; re-run it after adding a tenant, mailbox or site.

Outside the five: the GitHub OIDC subject template on the listed repositories is a repository-admin
setting, not an Azure or Microsoft 365 one (`modules/identities/README.md`). For the fleet repository,
`tools/fleet/new-fleet.sh` sets it when it creates the repository; for any other listed repository a
repository admin sets it.

Content repositories (plan unit A3): `content_publisher_repositories` lists the `<slug>-content` repos and
the hub content repo; each gets a federated credential on the `content-publisher` identity (subject
`repo:<owner>/<repo>`, so the repo's OIDC subject template is the `repo` claim only) and the identity holds
Storage Blob Data Contributor on the tenant `dashboards` and `docs` containers and the hub's. A content
repo's publish workflow signs in with `azure/login` from the repository variables
`AZURE_CONTENT_PUBLISHER_CLIENT_ID` (`identity_client_ids["content-publisher"]`), `AZURE_TENANT_ID` and
`AZURE_SUBSCRIPTION_ID`; the Control API writes them at site opt-in when the hub chart carries
`cloud.azure.clientIds.contentPublisher` and `cloud.azure.subscriptionId`, otherwise a repo admin sets them.
Per-tenant publisher identities (opt-in, `content_publisher_isolation`) are described in
[`content-publisher-identities.md`](content-publisher-identities.md).

An existing customer's apps are imported into that customer's env with `import` blocks
(`module.entra.azuread_application.app["<key>"]` and the matching service principal), never recreated.

## Bootstrap order

1. Human step 1.
2. `envs/_template/bootstrap`: local-state apply that creates the Entra-only state account; its firewall
   denies every source except `allowed_ip_ranges` (required: the operator's public IPs), so add any
   CI runner range there too; write `backend.hcl` from its `backend_hcl` output.
3. `terraform init -backend-config=backend.hcl` in `envs/_template`.
4. Staged `-target` applies: subscription + observability + network, keyvault + storage, postgres + mysql,
   aks + edge, registry + dns, identities, entra, foundry, then a full apply; `terraform plan` must end empty.
   The commands are in the install runbook (section 3.4) and in `.github/workflows/install-test.yml`, which runs
   the same stages.
5. Person steps 2-5 and the fleet ([Azure hub install](azure-hub-install.md) sections 2 and 4).

## Outputs to the fleet template

`terraform output -json > fleet-inputs.json` feeds the fleet generator (unit 26); the complete output-to-value map is
`fleet-template/README.md` "Inputs", and `ci/doc_lint.py` checks that every output this page names exists in
`envs/_template/outputs.tf`. In short: `platform_cloud_azure` (tenant, vault URIs, storage
account, workload identity client ids, registry) for axle-hub `cloud.azure.*`; `workload_identity_bindings`
for service account annotations; database FQDNs and password secret names; `agc_id` / `agc_frontend_name`
`agc_subnet_cidr`, or `ngf_service_annotations` and `ngf_namespace` for the Gateway (section "Edge on AKS"); `foundry_deployments`, `foundry_roles`,
`foundry_openai_endpoint`, `foundry_services_endpoint` and `foundry_api_key_secret_name` for `llm/models.yaml`
(section "Models on Azure"); `get_credentials_command` for operators; `entra_application_client_ids`, `entra_bots`,
`entra_group_object_ids` and `entra_key_vault_secrets` (credentials are already in Key Vault, so the fleet
template carries ids only); for Keycloak (section "Keycloak on AKS") `postgres_platform_databases`,
`postgres_platform_secret_names`, `aks_api_server_service_ip`, `aks_pod_cidr` and
`entra_hub_admins_group_object_id`.

Hub on Teams (plan unit A11, PRD D9): with `hub_teams_bot_enabled` the hub values carry
`controlApi.chat.provider: teams` and `controlApi.chat.teams.{serviceUrl, opsConversationId, alertsConversationId,
teamId, hubHostname (= hub_hostname), tools}`, `chat.enabled`, `hubMattermost.enabled` and `mentionRouter.enabled`
false, and `platformSecrets.extraNamespaces: [hub]`; the hub gateway values start from
`docs/templates/fleet/hub/agents-values-teams.yaml` (`tenant.hostname` = `hub_hostname`, the bot credential
`platform--hub-msteams--*` from `entra_key_vault_secrets`). The channel ids come from the ops team after human
step 3; `docs/runbooks/spoke-teams-and-website.md` section 3 has the order.

The generator `tools/fleet/new-fleet.py` (plan unit A16) does that mapping: `tools/fleet/new-fleet.sh <org>/<repo> --inputs
fleet-inputs.json --answers install.yaml --release <version>` renders the fleet repository from the fleet template and creates
it; a re-run with new outputs changes only the generated blocks. It refuses an output it does not know and names every output
or workload identity binding it misses. Map and contract: `fleet-template/README.md`.

## Import a release

Brightwire publishes signed releases to its distribution registry; the customer cluster pulls only from the
ACR this root creates (PRD D4, plan unit A6; the two-registry picture is in
[release and deploy](../architecture/release-and-deploy.md#two-registries-and-the-customer-import)). Importing
is a copy by digest, so the digests in the fleet are the ones Brightwire signed.

```bash
az acr login --name <acr>                       # or TARGET_USERNAME/TARGET_PASSWORD with an ACR token
tools/release/import-release.sh --dry-run v1.4.0 <acr>.azurecr.io     # verify at the source, show the pin diff
tools/release/import-release.sh v1.4.0 <acr>.azurecr.io --pins fleet/release-pins.yaml
```

The script verifies the release manifest `<dist>/releases:<version>` with `keys/brightwire-release.pub`,
copies every image, chart and pack with `oras cp -r` to `<acr>.azurecr.io/axle/<path>` (the cosign signature,
SLSA provenance and SBOM bundles travel along as OCI referrers), verifies each one again in the ACR, then
writes the pins: `axle.registry` (`<acr>.azurecr.io/axle/charts`), `axle.charts`, `modules`, `images.<name>`
and `packs.<name>.image`. A re-run copies nothing that is already there and verifies. Needs `oras` >= 1.2,
`cosign` >= 3 and `jq`; cosign fetches the Sigstore trust root on first use, so allow egress to
`tuf-repo-cdn.sigstore.dev` (and to the distribution registry) from wherever the import runs.

The manifest lists agent packs (`packs`) and the images Brightwire builds with Cloud Build alongside the rest; Brightwire
adds them with the `distribute` job ([chart publishing](chart-publishing.md#packs-and-cloud-build-images)). Before an
import, check that every pack and image the fleet needs is there, and ask Brightwire to distribute any that is missing
rather than copying it by hand:

```bash
oras pull ghcr.io/brightwire-ai/axle/releases:<version> && jq -r '.packs[], .images[] | "\(.name) \(.version // .tag) \(.digest)"' release.json
```

The import copies the shared packs and only the fleet's own tenant packs (`--tenants`,
#1131); another customer's pack is listed as `skipped`. Name an immutable version, never `main`: `main` moves with every build.

To record the release in the hub's catalog, add `--intake https://<control api host>` with `AXLE_INTAKE_TOKEN` set
to the hub token, or to a token with scope `releases:write` (roles admin and deployment). The rows are graded `imported` and can be adopted into pin requests.
Azure hubs run `controlApi.releases.ingest: github` and leave `controlApi.releases.workflows` empty (no build on a customer hub).

The identity that runs it needs `AcrPush` on the ACR (the GitHub `image-publisher` identity has it; an
operator can use an ACR token whose scope map covers the `axle/` repositories). Nodes and Argo CD only read: kubelet, runner and the
registry-credential refresher hold `AcrPull` (`modules/identities`).

Fleet values that go with an import:

- `axle-argocd-bootstrap`: `charts.registry: <acr>.azurecr.io/axle/charts` (also the AppProject's allowed
  source repository) and the refresher's ACR branch from unit A2 for the OCI credential.
- `axle-platform`: `admission.imageDigest.allowedRegistries: [<acr>.azurecr.io/axle]`, so a pod whose image
  points anywhere else is rejected at admission. Third-party images the fleet runs (module upstream images,
  for example) have to be imported under that prefix too, or listed as another prefix. The generator lists the
  module upstreams and the platform namespace's (Keycloak, its alpine/k8s hook, LiteLLM, the NGINX Gateway Fabric
  data plane), which conformance `release-pins` holds every running image to.
- Every module entry in `spokes/<slug>/modules.yaml` sets its image keys from the pins; module charts ship
  only `registry.example.com/axle/...` defaults.

The `registry` module's cache rules (`cache_rules`) stay an optional pull-through convenience for
interactive pulls. They are never a pin source: pins always come from an import, by digest.

## Edge on AKS (plan unit A4)

`edge.flavor` (every chart: platform, bootstrap, hub, spoke values, which the module charts read too) picks the
edge: empty means `gke` on gcp and `agc` (Application Gateway for Containers, `standard`) on azure; the `small`
profile sets `ngf` (NGINX Gateway Fabric behind the Standard Load Balancer) in all four value sets. A flavour on
the wrong cloud fails the render.

Controllers (`axle-argocd-bootstrap` `edgeControllers`, azure only, AppProject `axle-edge`, wave -15):
cert-manager v1.21.2 with the Gateway API integration on, plus the ALB controller 1.12.3 (agc) or NGINX Gateway
Fabric 2.8.0 and the Gateway API v1.6.3 CRDs pinned by commit (ngf). Argo CD pins Helm charts by version only;
the OCI digest of each version sits beside it and `tools/azure/verify-edge-charts.sh` compares them with the
registries (run it before a bump). cert-manager reads the Gateway API only if its CRDs existed when it started:
after a first sync where the CRDs arrived later, `kubectl -n cert-manager rollout restart deploy/cert-manager`.

| Terraform output | Fleet value |
|---|---|
| `dns_zone_name` | platform `edge.domain` (the ClusterIssuer's DNS-01 zone) |
| `subscription_id`, `resource_group_names["network"]` | platform `edge.certManager.azureDNS.subscriptionId` / `.resourceGroupName` |
| `identity_client_ids["cert-manager"]` | platform `edge.certManager.azureDNS.managedIdentityClientId`, bootstrap `edgeControllers.certManager.clientId` |
| `identity_client_ids["alb-controller"]` (agc) | bootstrap `edgeControllers.albController.clientId` |
| `agc_id`, `agc_frontend_name` (agc) | platform `edge.agc.albId`, `edge.agc.frontendName` |
| `agc_subnet_cidr` (agc) | platform, spoke and module `edge.healthCheckCidrs`; spoke `gateway.trustedProxies`; hub `keycloak.network.edgeCidrs`, `mcpAxle.network.edgeCidrs`, `mail.inbound.network.edgeCidrs` and the chat ingress |
| `ngf_service_annotations`, `ngf_namespace` (ngf) | platform `edge.ngf.serviceAnnotations`, `edge.ngf.controlPlaneNamespace`; bootstrap `edgeControllers.ngf.namespace` |
| `edge_hostname` (agc) / `edge_public_ip` (ngf) | hub `controlApi.siteEdge.hostname` / `.addresses` (site custom domains) |
| (fleet roster) | platform `edge.tenantSlugs` (hub-wide, like `network.cloudSql.cidrs`), `edge.externalHostnames` |

Listeners and certificates. The platform Gateway carries `cert-manager.io/cluster-issuer` and one HTTPS listener
per hostname, each with its own Secret that cert-manager fills: `<domain>`, `*.<domain>` (named `https`),
`*.<slug>.<domain>` per tenant (`<slug>.<domain>` and `<slug>-pulse.<domain>` are covered by `*.<domain>`), then
`edge.externalHostnames` (spoke `edge.redirects` and `edge.rewrites` names, hub chat `legacyHostnames`) and
`edge.siteCustomDomains`. Names in the zone validate by DNS-01 (Azure DNS, the `cert-manager` identity); configured
external Cloudflare zones also use DNS-01. Other names use HTTP-01 through the `:80` listener, so their DNS
must point at the edge before they are listed. Routes
on agc/ngf name no `sectionName` and bind every listener their hostnames match; routes in the Gateway's own
namespace (`platform`: mcp-axle, mail inbound, the fleet's Keycloak route) keep `sectionName: https` so they
never bind `:80`, which admits only that namespace for the https redirect and the ACME solver.

For customer website domains still pointing at the source edge, configure the optional Cloudflare DNS-01
solver before adding the listeners; see [external site TLS before cutover](azure-external-site-tls.md).
Do not move production DNS merely to satisfy HTTP-01. The runbook covers the existing GCP ACME
authorization CNAME and the renewal checkpoint needed while rollback remains available.

Limits to plan for:

- 64 listeners per Gateway (Gateway API): 3 platform listeners + one per tenant + external and custom names.
  The render fails above that. Gateway API v1.6 ListenerSets would lift it once the controllers support them.
- AGC (per AGC): 200 listeners, 200 routes, 200 rules, 100 services, 100 certificate references. Each spoke
  brings two routes and Services (gateway, Pulse) plus one per module with a hostname, so one AGC carries about
  20-30 tenants; beyond that a second AGC and Gateway (not built).
- Let's Encrypt: 50 new certificates per registered domain per week; a first fleet sync with more tenants than
  that must be staged (`edge.tenantSlugs` in batches).

Health checks and timeouts follow the flavour (`templates/_edge.tpl`): gke keeps the GKE `HealthCheckPolicy` and
`GCPBackendPolicy`; agc renders `alb.networking.azure.io/v1` `HealthCheckPolicy` (same path, port, thresholds,
2xx) and `RoutePolicy` `routeTimeout`; ngf renders no health check (NGINX marks upstreams down passively and only
Ready endpoints are upstreams) and `ProxySettingsPolicy` read/send timeouts. ngf also gets one Gateway-wide
`ProxySettingsPolicy` (`axle-edge-buffers`, platform `edge.ngf.proxyBuffers`: 32k header buffer, 8 x 32k) because
nginx's default 4k `proxy_buffer_size` cannot hold an Auth.js sign-in callback's Set-Cookie headers. Symptom
without it (U17, hub Pulse): the edge-nginx log shows `upstream sent too big header` on
`/api/auth/callback/keycloak` and the browser gets a 502; its retry reuses the code, Keycloak logs
`CODE_TO_TOKEN_ERROR invalid_code` ("already used") and Pulse shows `/api/auth/error?error=Configuration`.

Source ranges. agc: AGC proxies and probes come from the delegated subnet (`agc_subnet_cidr`). ngf: nginx runs in
the `platform` namespace (NGF 2.x puts the data plane beside the Gateway); the platform chart opens it to the
internet on 80/443 and to every namespace with the edge label, tenant charts already admit
`edge.gateway.namespace` (narrow it with `edge.gatewayPodLabels: {gateway.networking.k8s.io/gateway-name:
axle-edge}`), and `gateway.trustedProxies` plus the hub's ipBlock-only `edgeCidrs` take the AKS pod CIDR
(`pod_cidr`).

Keycloak egress. An AGC frontend has no stable address, so `platform.keycloak.egressCidrs` and the modules'
`network.keycloak.cidrs` stay empty on azure. Plan unit A9 closes the gap without a CIDR: split-horizon DNS and
in-cluster TLS (section "Keycloak on AKS").

Site custom domains: `docs/runbooks/site-module.md` section 8, "Azure".

## Models on Azure (plan unit A10)

Every model call of an installation goes through the platform LiteLLM proxy to Foundry deployments in the customer's
subscription (PRD G2, D5). Terraform creates the deployments and a role map; `tools/fleet/new-fleet.py` turns them into
the fleet catalog `llm/models.yaml`; the install's model probe gate proves each entry answers before any key is minted.

### What Terraform deploys

`foundry_deployments` left unset deploys the profile's catalog (`terraform/azure/envs/_template/main.tf` locals,
versions read from Microsoft Learn 2026-10-26). Capacity is thousands of tokens per minute (TPM):

| Deployment | Model, version | Type | `small` | `standard` | Roles |
|---|---|---|---|---|---|
| `gpt-6-sol` | gpt-6-sol 2026-09-22 | Data Zone Standard | 100 | 300 | default, coder, vision, oss-max, planner, reviewer, judge |
| `gpt-5.6-terra` | gpt-5.6-terra 2026-07-09 | Data Zone Standard | 50 | 100 | fallback rung (its own quota pool) |
| `gpt-5.6-luna` | gpt-5.6-luna 2026-07-09 | Data Zone Standard | 100 | 200 | leaf, compactor |
| `text-embedding-3-large` | text-embedding-3-large 1 | Data Zone Standard | 150 | 350 | embed |
| `gpt-4o-transcribe` | gpt-4o-transcribe 2025-03-20 | Data Zone Standard | 10 | 20 | transcribe |
| `cohere-rerank-v4-fast` (`foundry_rerank_enabled`) | Cohere-rerank-v4.0-fast 1 | Global Standard | 1 | 1 | rerank |
| `claude-opus-5` (`foundry_claude`) | claude-opus-5 2 | Data Zone Standard | 50 | 100 | none until `foundry_role_overrides` moves one |

gpt-4o-transcribe is in Data Zone Standard only in `eastus2` and `centralus`; GPT-6 sol, GPT-5.6 and the embedder in
every US region. tts and gpt-image-2 are Global only and are not deployed (add them through `foundry_deployments` if
the customer accepts global processing). `ci-ephemeral` deploys nothing.

### Day one: the bootstrap catalog

A new subscription has no quota for GPT-6 or GPT-5.6, so the profile catalog fails at the `foundry` stage until the
requests are granted, which can take days. It does have default quota for older and smaller models. Read on two new
`eastus2` subscriptions with the usages API (2024-10-01) on 2026-10-26, in thousands of tokens per minute:

| Quota (`<provider>.<type>.<model>`) | Default | Bootstrap deployment |
|---|---|---|
| OpenAI.DataZoneStandard.gpt-5.4-mini | 200 | `gpt-5.4-mini`: default, coder, vision, oss-max, planner, reviewer, judge |
| OpenAI.Standard.gpt4.1 | 50 | `gpt-4.1`: the fallback rung |
| OpenAI.Standard.gpt4.1-mini (also Global) | 200 | `gpt-4.1-mini`: leaf, compactor |
| OpenAI.Standard.text-embedding-3-large | 350 | `text-embedding-3-large`: embed, at 1,536 dimensions |
| OpenAI.DataZoneStandard.gpt-4o-transcribe | 400 | `gpt-4o-transcribe`: transcribe |
| AIServices.GlobalStandard.Cohere-Rerank-V4-Fast (and Pro) | 20 | `cohere-rerank-v4-fast`, only with `foundry_rerank_enabled` |
| OpenAI.GlobalStandard.gpt-5-mini | 500 | not used (Global) |
| OpenAI.Standard.gpt-4o, gpt-4o-mini | 50, 200 | not used |
| OpenAI.Standard.text-embedding-3-small; AIServices Cohere-Embed-V5 | 1000; 20 | not used |
| gpt-6-sol, gpt-5.6-*, Data Zone gpt-4o and text-embedding-3-large | 0 | the profile catalog, after the request |

`foundry_catalog = "bootstrap"` deploys the third column at the whole default quota, so the hub and its spokes work on
day one without a quota request. Agents call the same aliases as on the profile catalog. gpt-5.4-mini is a reasoning
model and takes the per-role effort; gpt-4.1 and gpt-4.1-mini are not, so the catalog sends them none. The chat
aliases fall back to `gpt-4.1` (its own quota pool) and then `leaf`.

Why Data Zone where there is a choice: a Data Zone deployment processes prompts and completions only inside the data
zone (the US), which is the PRD's data-residency default. Global Standard may process them in any Azure region, so the
bootstrap catalog uses it for nothing by default. Regional Standard (gpt-4.1, gpt-4.1-mini, the embedder) stays in
the installation's region, which is stricter still; it is used where Data Zone has no default quota. Cohere rerank is
Global only in the US, which is why it stays opt-in and why the A10b eval decides whether a customer needs it.

Before every `foundry` stage, run the quota preflight on the plan. It reads the planned deployments and the
subscription's usages, and fails naming each deployment whose quota is 0 or below its capacity, with the request
form <https://aka.ms/oai/stuquotarequest>:

```bash
terraform plan -target=module.foundry -out foundry.tfplan
terraform show -json foundry.tfplan > foundry-plan.json
python3 "$(git rev-parse --show-toplevel)/tools/azure/foundry-quota.py" --plan foundry-plan.json
terraform apply foundry.tfplan
```

It needs Reader (or Cognitive Services Usages Reader) on the subscription. A capacity above what is left only warns,
because this subscription's own existing deployments count as in use.

Once the profile quota is granted, set `foundry_catalog = "profile"` (the default). Run the preflight, apply the
`foundry` stage, write `terraform output -json` again, re-render, and merge the fleet PR. The same apply creates the
new deployments and removes the bootstrap ones; `text-embedding-3-large` is recreated because its deployment type
changes. Model calls therefore fail from the apply until Argo syncs the new catalog, so do it in one quiet window.

An installation that wrote its own `foundry_deployments` map (Tenant A's first install: `gpt-default` and `embed`) also
works. The generator serves every chat role the map does not name on its `default` deployment. Moving such an
installation to `foundry_catalog` renames its deployments, so drop the map in the same change.

Change it without forking the catalog:

- `foundry_capacity_overrides = { "gpt-6-sol" = 400 }` raises one deployment.
- `foundry_role_overrides = { planner = "claude-opus-5" }` moves a role; packs keep calling `litellm/planner`.
- `foundry_deployments = { ... }` replaces the catalog entirely; then `foundry_role_overrides` must name every role
  (the module refuses a role that points at a missing deployment at plan time).

Outputs for the generator: `foundry_deployments` (name, model, version, format, type, capacity, auth),
`foundry_roles` (alias to deployment), `foundry_openai_endpoint` (`azure/`), `foundry_services_endpoint`
(`azure_ai/`: Cohere at `providers/cohere/v2/rerank`, Claude at `anthropic`) and `foundry_api_key_secret_name`.

### Quota to request (human step 4)

Request Data Zone Standard TPM per model in the installation's region before the `foundry` stage: Foundry portal →
Operate → Quota, or the quota request form linked there. Deployments of one model share one quota pool per data zone
and subscription, so request the sum of all installations in the subscription. A model whose quota is zero fails the
apply with `InsufficientQuota`, and later shows up in the probe gate as a 429.

| Model (Data Zone Standard, US) | `small` | `standard` |
|---|---|---|
| gpt-6-sol | 100,000 TPM | 300,000 TPM |
| gpt-5.6-terra | 50,000 TPM | 100,000 TPM |
| gpt-5.6-luna | 100,000 TPM | 200,000 TPM |
| text-embedding-3-large | 150,000 TPM | 350,000 TPM |
| gpt-4o-transcribe | 10,000 TPM | 20,000 TPM |
| claude-opus-5, only with `foundry_claude` | 50,000 TPM | 100,000 TPM |

A new pay-as-you-go subscription's default (tier 1) is about 100,000 TPM per GPT-5.6 model, so `small` mostly fits
the defaults. Check the GPT-6 and embedding defaults on the quota page, because they can be lower.
Cohere-rerank-v4.0-fast is billed per call and needs no TPM request.

### Roles, fallbacks and the router

The catalog serves every model-matrix alias the packs and charts call, each as `azure/<deployment>` with `store:
false`. Reasoning effort is set per alias: medium for default, coder, oss-max and judge; high for planner and reviewer;
low for leaf, compactor and vision. Each deployment is also served under its own name.

- Fallbacks (`router_settings.fallbacks` in `llm/models.yaml`) only drop to a different deployment: default, coder and
  oss-max fall to the catalog's fallback deployment and then `leaf`; planner, reviewer, judge and vision fall to the
  fallback deployment. Terraform names it as role `fallback` (profile: `gpt-5.6-terra`, bootstrap: `gpt-4.1`); it is
  a hint for the chains, not an alias.
- `auto` is LiteLLM's complexity router over Azure aliases only: SIMPLE to `leaf`, MEDIUM to `default`, COMPLEX and
  REASONING to `planner`. Nothing in the catalog reaches Fireworks, Vertex, xAI or a subscription sign-in.
- Compatibility names: `gemini-2.5-pro` (the review lane in the hub and spoke-base packs) is served by the reviewer
  deployment, and `gemini-2.5-flash` (the axle-spoke compaction default) by the compactor deployment. Both carry
  `bw_compat_for`. They go once the packs name `litellm/reviewer`.
- Spoke and hub agents values: the gateway model menu lists these aliases, `gateway.memory.search.model` is
  `text-embedding-3-large`, and compaction runs on `litellm/compactor`.

### The Foundry portal

The account has project management on and one project, `axle`, created by Terraform (display name "Axle"). Open
<https://ai.azure.com>, pick the subscription's `ai-<prefix>-<suffix>` resource and the `axle` project. Model
catalog, Deployments and the Playground all work there against the installation's own deployments. The deployments
are account-level, so the project shows every one of them and holds none itself. Without a project the portal sends
the administrator to create a new resource instead. Output `foundry_project_name` names the project.

An account whose project was made by hand before this change (EC, 2026-10-26) adopts it rather than creating a
second one. Import it once, from the env directory, before the next `foundry` apply:

```bash
terraform import 'module.foundry.azurerm_cognitive_account_project.this[0]' \
  "/subscriptions/<subscription id>/resourceGroups/rg-<prefix>-platform/providers/Microsoft.CognitiveServices/accounts/ai-<prefix>-<suffix>/projects/axle"
```

After the import, the plan shows no change to the account if project management and its system identity were
already on; otherwise it shows them as an in-place update. The project shows at most an in-place update of its
description and tags (Terraform's: "Axle installation <prefix>: model deployments for the hub and spokes" and the
installation tags). Terraform's project has a system-assigned identity, so give a hand-made one `identity:
SystemAssigned` too, or the plan shows an identity change. `project_name = null` on the module removes the project and leaves project management off.

### Auth: keyless, with a Key Vault fallback

Keyless is the default. The llm-proxy pod carries `azure.workload.identity/use: "true"` (fleet
`bootstrap/values/llm-proxy.yaml`), its ServiceAccount the llm-proxy client id (hub `llmProxy.serviceAccount`), and
LiteLLM's `enable_azure_ad_token_refresh` makes `azure/` entries use that identity. Terraform grants it Cognitive
Services OpenAI User on the Foundry resource, plus Cognitive Services User when a Cohere or Claude deployment exists.
`azure_ai/` entries ask for a token with scope `https://ai.azure.com/.default`.

Fallback, if keyless `azure_ai/` fails the U02 smoke test: set `foundry_partner_auth = "key"` and apply. Terraform
turns local auth on for the resource and writes its key to the platform vault (`foundry_api_key_secret_name`). The
generator then adds `FOUNDRY_API_KEY` to Secret `llm-proxy-keys`, and the Cohere and Claude entries read it. Azure
OpenAI entries stay keyless.

### Claude after the Marketplace offer (PRD D5)

Claude stays off until two things are true: the Anthropic offer is accepted in the subscription's Azure Marketplace,
and the customer's written acceptance is on record (Anthropic is the processor under its own DPA, and flagged content
can reach Anthropic Trust and Safety). Then:

1. Request claude-opus-5 Data Zone Standard quota (table above).
2. Set `foundry_claude = { acceptance_reference = "<document and date>" }`. Optionally also set
   `foundry_role_overrides = { planner = "claude-opus-5" }`, or another role the customer wants on Claude.
3. `terraform apply -target=module.foundry`, then `terraform output -json > ../fleet-inputs.json`.
4. Re-render the fleet (`tools/fleet/new-fleet.py`) and merge the PR. The catalog gains `claude-opus-5`, and the moved
   role switches.
5. Run the install workflow's model probe again, or wait for the next conformance run.

The switch back is the reverse: drop the override, then set `foundry_claude = null`.

### Rerank

`foundry_rerank_enabled = true` deploys Cohere-rerank-v4.0-fast and the fleet routes rag-api's rerank to the
`rerank` alias. Otherwise rag-api runs hybrid search without rerank. In the US the model is Global Standard only, so
queries and chunk text are processed outside the data zone. Plan unit A10b's retrieval eval decides between rerank and
hybrid-only for each customer.

### Probe gate

- Install step `tools/install/models.sh` runs right after LiteLLM is up and before any key is minted. It sends one
  small request per `llm/models.yaml` entry with the master key: a chat completion, an embedding at 1,536 dimensions,
  or a rerank. A 404 is reported as a missing deployment, a 429 as zero or exhausted quota, and a 401 or 403 as the
  llm-proxy identity. Any of them stops the install. The table is in the job summary.
- Conformance `litellm-probe-gate` repeats that with a tenant key over the allowlist, using the catalog mode for each
  alias. It also checks that every serving provider, including the router's tiers, and every spend row is Azure.

### Embeddings

The Foundry `text-embedding-3-large` deployment produces 3,072 dimensions natively, but pgvector's HNSW index on
`vector` is capped at 2,000 dimensions and rag-api has no `halfvec` path. Decision (recorded with A12, built in
A10): every Azure spoke embeds with `text-embedding-3-large` shortened to **1,536** dimensions (the OpenAI
`dimensions` parameter, `embedding.sendDimensions: true`), so `chunks.embedding` stays `vector(1536)` with its HNSW
index. Only if the A10b retrieval eval needs the full 3,072 does that unit add `halfvec` support first.

| Where | Value |
|---|---|
| module `rag-api` entry (`spokes/<slug>/modules.yaml`) | `embedding.model: text-embedding-3-large`, `embedding.dimensions: 1536`, `embedding.sendDimensions: true` |
| spoke `values.yaml` | `gateway.memory.search.model: text-embedding-3-large` (memorySearch, class 4: rebuilt, never migrated) |
| LiteLLM (`llm/models.yaml`) | the embedding alias routed to the Foundry deployment; the tenant key's allowlist carries it |

A corpus that already exists (a migrated spoke, or a spoke switched from another model) changes dimension once,
by the sequence in `modules/rag-api/migrations/migrate.md` ("Embedding switch"), which
`tools/migrate/rag-reindex.sh <slug>` runs: render the fleet change with `indexer.forceReindex: true`,
`--drop` the `chunks` table as the module role right before the merge, let the migrate hook create
`vector(1536)` and rewrite `rag_schema`, then `--unset` the forced re-index after the indexer run.

## Keycloak on AKS (plan unit A9)

Keycloak runs from the fleet's codecentric/keycloakx Application as on GCP; the azure values are
`docs/templates/fleet/bootstrap/values/keycloak-azure.yaml` (its header names every Terraform output it takes).
Realm state stays in the hub chart (`realmsJson` + `bootstrap.sh`).

| Terraform output | Fleet value |
|---|---|
| `postgres_fqdn` | keycloak `database.hostname` |
| `postgres_ca_bundle` | hub `keycloak.database.sslCa` (ConfigMap `keycloak-db-ca`, mounted at `/etc/axle/db-ca`; `KC_DB_URL_PROPERTIES=?sslmode=verify-full&sslrootcert=/etc/axle/db-ca/ca.crt`) |
| `agc_subnet_cidr` (agc) / `aks_pod_cidr` (ngf) | keycloak `KC_PROXY_TRUSTED_ADDRESSES`; hub `keycloak.network.edgeCidrs` (agc) |
| `aks_api_server_service_ip` | hub `keycloak.realmBootstrap.network.apiServerCidrs: ["<ip>/32"]` (see the caveat below) |
| `entra_hub_admins_group_object_id`, `tenant_id` | hub `hubRealm.identityProviders[microsoft].groupClaim.value`, `.tenantId` |
| `dns_zone_name` | platform `edge.splitHorizon.hosts[0].name: auth.<zone>`; keycloak `KC_HOSTNAME`, `httpRoute.hostnames` |

### Platform databases

Terraform `modules/postgres` creates the databases `keycloak`, `litellm`, `control_api` and `planka_hub` (the hub
boards) on the platform server and writes generated passwords to the platform vault:
`platform--keycloak--DB-PASSWORD`, `platform--keycloak--ADMIN-PASSWORD`, `platform--llm-proxy--DB-PASSWORD`,
`platform--control-api--DB-PASSWORD`, `platform--hub-boards--PLANKA-DB-PASSWORD` (tag `axle-name` = the logical
`..._PASSWORD` name the hub chart's `platformSecrets` and the hub boards' `module-planka-db` read). The Flexible Server API
cannot create roles, so once after the postgres apply (and after any password rotation) an operator runs:

```bash
terraform output -raw postgres_ca_bundle > ca.pem
tools/migrate/gen-sql-prepare.py --platform --provider azure --host "$(terraform output -raw postgres_fqdn)" --ca-file ca.pem --out sql-prepare-platform.yaml
kubectl apply -f sql-prepare-platform.yaml
kubectl -n platform wait --for=condition=complete job/sql-prepare-platform --timeout=5m
kubectl -n platform logs job/sql-prepare-platform
kubectl delete -f sql-prepare-platform.yaml
```

The Job (as the server administrator, `verify-full`) creates the login roles `keycloak`, `litellm`,
`control_api`, `planka_hub` with the vault passwords (read into psql variables, never into the SQL file), makes each the owner of
its database, revokes CONNECT from PUBLIC and leaves the roles without CREATEROLE, CREATEDB or `azure_pg_admin`.
It needs the ExternalSecrets operator and the `axle-platform` store, i.e. it runs after the platform chart and
before Keycloak, LiteLLM, the Control API and the hub boards first connect (the install workflow, A16, runs it at
that point, and again whenever a release changes the Job).
On GCP these databases and secrets stay hand-made.

### TLS back-channel and split-horizon DNS

Every OIDC client (Pulse, oauth2-proxy for docs/site/twenty/akaunting, Planka, Mattermost, Open WebUI, Documenso,
hub chat, Argo CD, mcp-axle) keeps `https://auth.<domain>` as its issuer: oauth4webapi, oauth2-proxy and
openid-client compare the discovery document's issuer with the configured URL, so the back-channel must answer at
that URL. Instead of sending it to the edge (no stable AGC address to allow), the cluster answers it:

- The hub chart renders cert-manager `Certificate/keycloak-tls` for `auth.<domain>` in `platform`
  (`keycloak.tls`, default on azure, the edge's `axle-letsencrypt` ClusterIssuer, DNS-01). keycloakx mounts it
  and serves HTTPS on 8443 behind Service port 443 (`service.httpsPort: 443`); 8080 keeps serving the edge.
  `KC_HTTP_MANAGEMENT_SCHEME=http` keeps the management port (probes, realm bootstrap, AGC health check) on HTTP.
- The platform chart renders `kube-system/coredns-custom` key `axle-split-horizon.override` from
  `edge.splitHorizon.hosts` (`rewrite stop name exact auth.<domain> keycloak-http.platform.svc.cluster.local`;
  an exact rewrite also rewrites the answer back to `auth.<domain>`). AKS reads the ConfigMap only on a CoreDNS
  restart, so after the first sync and after every change:

  ```bash
  kubectl -n kube-system rollout restart deployment coredns
  kubectl -n kube-system rollout status deployment coredns
  kubectl -n kube-system logs deployment/coredns | grep -i -E 'error|rewrite' || echo "no CoreDNS error"
  ```

  The platform Application must be allowed to write that one ConfigMap in `kube-system` (AppProject destination)
  and syncs it server-side so other `coredns-custom` keys stay; an Argo prune of the key (empty hosts) needs the
  same restart.
- NetworkPolicies follow: on azure `platform.keycloak.inCluster` (spoke Pulse and egress proxy),
  `network.keycloak.inCluster` (every module) and `chat.network.keycloakInCluster` (hub chat) default to true and
  render a rule to the Keycloak pods on 8443 instead of the CIDR values; Keycloak's ingress admits 8443 from its own
  namespace and every namespace labelled `axle.dev/edge: "true"` (`keycloak.network.httpsFromNamespaceLabels`).
  The tenant egress proxy admits `CONNECT auth.<domain>:443` ahead of its private-range refusal (the name now
  resolves to a Service address) and may reach the Keycloak pods.
- Renewal: Keycloak 26 re-reads the files every `KC_HTTPS_CERTIFICATES_RELOAD_PERIOD` (1h), and the Secret volume
  is not a subPath, so a renewed certificate is served within the hour with no restart. Where Stakater Reloader
  runs, `statefulsetAnnotations: {secret.reloader.stakater.com/reload: keycloak-tls}` restarts the pod instead (a
  short outage at one replica, `small`; `standard` runs two).

Check from a tenant namespace: `kubectl -n spoke-<slug> exec deploy/pulse -- wget -qO- https://auth.<domain>/realms/client-<slug>/.well-known/openid-configuration`
answers with `"issuer":"https://auth.<domain>/realms/client-<slug>"` and a verified certificate.

### Hub realm on Entra

The hub realm signs in with the installation's Entra tenant (A14's `hub-broker` app, credentials already in
`platform--keycloak--MICROSOFT-IDP-*`):

```yaml
keycloak:
  realmBootstrap:
    identityProviderCredentials:
      google: null                 # no Google broker on azure (otherwise its ExternalSecret waits forever)
    hubRealm:
      groups: [hub-admins]
      identityProviders:
        - alias: microsoft         # the broker redirect A14 registered: /realms/hub/broker/microsoft/endpoint
          providerId: microsoft
          tenantId: <tenant_id>
          dedicatedApp: true
          firstBrokerLogin: auto-create
          groupClaim: {claim: groups, value: <entra_hub_admins_group_object_id>, group: hub-admins}
      browserLogin: {mode: sso-only, identityProvider: microsoft}
      exclusiveUsers: false
```

Sign-in is limited to the members of `axle-hub-admins` by the app's assignment requirement; the group claim puts
them in `/hub-admins` on every sign-in (and takes a removed member out), which `controlApi.operator.groupRoles`
maps to `hub-admin` as before. MFA is Entra Conditional Access (`mfa.required` stays false). Details and limits
(200-group overage): `charts/axle-hub/README.md` "Entra hub realm".

Caveat, `apiServerCidrs`: AKS runs Cilium, which translates a Service address before policy is enforced, so an
ipBlock on the `kubernetes` Service address (`aks_api_server_service_ip/32`) may not match the realm bootstrap's API
calls. If the Job logs a timeout writing a client Secret, use the API server endpoint instead
(`kubectl get endpoints kubernetes -o jsonpath='{.subsets[0].addresses[*].ip}'`, each as `/32`). Neither AKS install
(Tenant A, EC, 2026-10-27/28) hit it with the generated value.

## Secrets on Azure (plan units A1, A1b)

Everything above Key Vault (the Control API, the charts, the packs, `tools/migrate`) speaks one logical secret name,
as on GCP: `tenant--<slug>--<KEY>`, `int--<server>--<slug>--<KEY>`, `platform--<group>--<KEY>`, `admin--<KEY>`.
Key Vault allows only `[0-9a-zA-Z-]` in a name and has no prefix-scoped RBAC, so tenancy is a vault per tenant and
the name inside a vault is derived from the logical name by one rule
([services/control-api/src/cloud/names.js](../../services/control-api/src/cloud/names.js), the reference; the
charts' `axle-spoke.kvName`, `axle-hub.kvName` and every module chart's `module.kvName` apply the same rule):

- the tenant slug segment is dropped (the vault is the tenant): `tenant--acme--LLM_PROXY_KEY` -> `tenant--LLM-PROXY-KEY`
  in acme's vault, `int--planka--acme--API_KEY` -> `int--planka--API-KEY`;
- the KEY is written with dashes: `platform--hub-boards--PLANKA_DB_PASSWORD` -> `platform--hub-boards--PLANKA-DB-PASSWORD`;
- the hub's own integration credentials keep their slug and live in the platform vault: `int--planka--hub--API_KEY`
  -> `int--planka--hub--API-KEY`.

Slugs, servers and groups never contain underscores and KEYs are upper case, so the mapping is exact both ways.
On azure every ExternalSecret `remoteRef.key` is the in-vault name; on gcp it stays the logical name.

| Vault | Holds | Read by (Key Vault Secrets User unless noted) |
|---|---|---|
| `kv-<prefix>-platform` | `platform--*`, `int--<server>--hub--*`, the Postgres and MySQL administrator passwords | ClusterSecretStore `axle-platform` (identity `external-secrets`), `llm-proxy`, `governed-gateway`, `mcp-<name>`; Secrets Officer: `control-api`, `installer`, `hub-boards-secrets` (the hub boards' key hooks: `int--planka--hub--*`) |
| `kv-<prefix>-admin` | `admin--*` (break-glass, the GitHub App of Argo CD) | `installer` (Secrets Officer); never the Control API |
| `kv-<prefix>-t-<first 8 hex of sha1(slug)>` | one tenant's `tenant--*` and `int--<server>--*` | the tenant's SecretStore (identity `t-<slug>-external-secrets`, which every module chart's ExternalSecrets also go through), the tenant workloads `t-<slug>-*`, hub `mail-inbound` (A1b: one SecretStore per tenant in the platform namespace), hub `mcp-<name>` for each tenant in `mcp_server_tenants[<name>]` (A1c: one SecretStore per server and tenant); Secrets Officer: `control-api`, `t-<slug>-module-planka` (its identities, projects and human-key hooks write `int--planka--*`) |

`terraform output tenant_key_vault_uris` gives each tenant's vault URL (spoke and module values
`secrets.azure.vaultUrl`); the hub derives it from `cloud.azure.keyVaultPrefix`. The hub boards (module `planka`
for slug `hub`, fleet `bootstrap/values/hub-boards.yaml`) read `platform--hub-boards--*` and the platform mail relay
`platform--mail--*` from the platform vault; their database `planka_hub` and its role are platform databases
(Terraform `modules/postgres`, then `gen-sql-prepare.py --platform`), and `platform--hub-boards--PLANKA_DB_PASSWORD`
is a Terraform secret like the other role passwords.

RBAC caveat: Key Vault roles are granted on a whole vault. An identity that may read one secret of a tenant vault
can read every secret in it: the tenant's own workloads share one blast radius, and hub `mail-inbound`, which needs
only each tenant's hooks token and sender allowlist, can read every tenant vault. On GCP the same reads are limited
by IAM name-prefix conditions. Keep platform identities off tenant vaults unless a hub component must read tenant
secrets, and review `modules/identities` grants (README table) when adding one.

MCP servers are the narrow case (plan unit A1c): `mcp-<name>` reads only the vaults of the tenants it serves.
Terraform `mcp_server_tenants` (a map server -> slugs, without `hub`, whose credentials sit in the platform vault)
makes one grant per pair, and its output of the same name drives the generator (U17). Every server in `mcp_servers`
serves the hub, plus each tenant it is granted. The generator renders `mcp.servers.<name>` (image, tenants) and
`governedGateway.tenants.<slug>.servers` (the hub included) in the hub values' generated block, and turns on the
Planka identities hook for each tenant mcp-planka serves. A tenant that runs a module whose server does not serve it
gets a note with the map to set. Adding a tenant to an MCP server is therefore `mcp_server_tenants` in the tfvars,
`terraform apply`, `terraform output -json > fleet-inputs.json` and a generator run. A fleet that keeps `mcp:` in
`hub/values.yaml` outside the generated block owns it instead: the generator renders no `mcp` there, takes the
gateway's server lists from it, and refuses a tenant listed without its grant.

Planka keys are written, not only read (plan unit A1c): the module's identities, private-projects and human-key hooks
mint `int--planka--<slug>--*` through `modules/planka/chart/scripts/secret-store.sh`, which on azure writes the in-vault
name (`axle-name` tag set) to `secrets.azure.vaultUrl`. A tenant's `t-<slug>-module-planka` holds Secrets Officer on
its own vault, so on Azure it can also overwrite or delete that tenant's other secrets. The hub boards keep the write
off the Planka server: their module KSA (`hub-boards`) has the backups container only, and the key hooks run as
`hub-boards-secrets` (module value `identities.serviceAccount`), the one identity with Secrets Officer on the platform
vault besides the Control API and the installer.

Find a secret by its logical name: every writer (Terraform, the Control API, `tools/migrate`, the install workflow)
sets tag `axle-name` to the exact logical name, so

```bash
az keyvault secret list --vault-name kv-<prefix>-t-<hash> --query "[?tags.\"axle-name\"=='tenant--acme--LLM_PROXY_KEY'].name" -o tsv
az keyvault secret list --vault-name kv-<prefix>-platform --query "[].{name:name, logical:tags.\"axle-name\"}" -o table
```

and the vault of a tenant is `kv-<prefix>-t-$(printf %s <slug> | sha1sum | cut -c1-8)`. A secret without the tag was
made by hand; `logicalNameFrom` in `names.js` still recovers its logical name when it follows the rule.

## Checks without credentials

`make -C terraform validate-azure` (init `-backend=false` + validate for every module and both roots) and
`make -C terraform test-azure` (plans both profiles with mocked providers) run in the `azure validate` job
of `.github/workflows/terraform.yml`. A real `terraform plan` needs the customer subscription.

## Checks

After an install, after every release adoption and in the per-release ephemeral install test, run the
conformance suite (PRD F16, plan unit A15) from a seat with `kubectl` on the cluster and `az` logged in:

```
python3 tools/conformance/run.py --provider azure --fleet <fleet checkout> --report <dir> \
  [--profile install|release|weekly] [--tenant <slug>]... [--drills] [--login]
```

It reads the hostnames, tenants, chat provider, edge flavour and image pins from the fleet checkout, reads the hub
token from Key Vault (`platform--control-api--HUB-TOKEN`), writes `report.md` (one table, then evidence for every
non-PASS check) and `report.json` (`schemas/conformance-report.v1.json`), and exits 0 only when nothing FAILed.
`install` runs every check, `release` the adoption set, `weekly` everything but the hub
conversation. The only cluster writes are a scratch namespace (deleted at the end), the planka backup Job and its
verify-only restore Job, and the `--drills` steps (VAP self-heal, full restore into a scratch database).
`operator-principal` checks the generated operator block on every run. Its live probe, and `hub-conversation`, need a
hub-admin person's token (`AXLE_OPERATOR_TOKEN`; ADR-010), which the install workflow never
holds: they SKIP there, and a hub admin runs them afterwards (`--check operator-principal` then the spoke-acceptance
skill, or `--check hub-conversation`). A 401 `invalid token` means the Control API has no OIDC issuer or rejected the
audience. A 403 `human principal is in no hub-admin group` means the account is not in Entra `axle-hub-admins`. Every check,
its requirements and its SKIP reasons: [tools/conformance/README.md](../../tools/conformance/README.md).

## Not yet covered

- The edge controllers and the issuer are Argo bootstrap and platform chart objects (section "Edge on AKS"),
  not Terraform: this root only creates their cloud resources and identities.
- The cost export: unit A17 (hibernation and governed pause/resume are covered in [Hibernation and governed pause/resume](#hibernation-and-governed-pauseresume)). A destroy and re-apply by hand
  was rehearsed on Tenant A on 2026-10-28 (install runbook section 8), with the ordering fixes of
  #1128. The install after it is not green until
  An issue lands (recovered vaults keep stale LiteLLM keys).
- The AGC WAF SKU, a subscription policy assignment and ingestion alerts: documented manual steps or TODOs in the
  module READMEs. (Claude and Cohere Foundry deployments are Terraform since A10: "Models on Azure".)
- Terraform CI plan/apply for a customer's own repository (`terraform-ci` identity exists; no workflow ships in
  the fleet template). Axle's own CI validates the root and runs the ephemeral install test
  ([Terraform from GitHub Actions](terraform-ci.md), "Azure: validate and the ephemeral install test").
