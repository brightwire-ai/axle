# envs/_template

Root composition for one Axle installation on Azure (plan unit 13). Copy nothing: a customer is this
directory plus a git-ignored `terraform.tfvars` and `backend.hcl` (kept here or in the customer's own
infra repo). The `.tf` files contain no tenant names, hostnames or secrets (CI layering gate).

## Profiles

`profile` picks the defaults in the `locals` block of `main.tf`; `profile_overrides` wins field by field.
`cost_profile` is a separate opt-in (`default` or `small`) for the central customer cost standard
(`docs/runbooks/azure-cost-standard.md`). `default` is an empty overlay, so an install
that does not set it keeps this table. `small` is not a substitute for `profile = "small"`: that value
is the plan 7.1 row below. On `cost_profile = "small"`, `profile_overrides` still win.

| | `small` | `standard` |
|---|---|---|
| AKS tier | Free | Standard (uptime SLA) |
| Workload nodes | 2 x `Standard_E4as_v5`, zones 1-2 | 3 x `Standard_E4as_v5`, zones 1-3 |
| System pool | 2 x `Standard_D2as_v5` | 2 x `Standard_D2as_v5` |
| Postgres | GP `D2ds_v5`, single zone, PITR | GP `D2ds_v5`, zone-redundant HA |
| MySQL (Books) | `B_Standard_B1ms` | `B_Standard_B1ms` |
| ACR | Standard (public, Entra RBAC only) | Premium + private endpoint |
| PaaS access | firewalls allow the nodes subnet (service endpoints) + `operator_ip_ranges`; private endpoints on Key Vault and Storage (`tenant_azure_api_access`, public access kept behind the firewall) | private endpoints on Key Vault, Storage, ACR, Foundry |
| Egress | static load-balancer outbound IP | NAT Gateway |
| Edge | NGINX Gateway Fabric on a static public IP | Application Gateway for Containers Standard |
| Logs | ContainerLogV2 on Basic, 2 GB/day cap, 1-minute interval, all streams | ContainerLogV2 on Basic, no cap, 1-minute interval, all streams |

A new subscription may not offer the profile's VM sizes, or only in some zones (Tenant A, 2026-10-26: `D2as_v5` and
`E4as_v5` were `NotAvailableForSubscription` in East US 2; the `as_v6` sizes were offered in zone 2 only). Check
before the `aks` stage (runbook step 4) and override `system_node_vm_size`, `workload_node_vm_size` and
`workload_node_zones` in `profile_overrides`, or ask Azure support to lift the restriction.

`workload_min_count` and `workload_max_count` are unset by default, so the workload pool stays a fixed count.
Set both to turn the cluster autoscaler on. `workload_extra_pool` is the optional second pool; `min_count = 0`
is an overflow pool, and `name` adopts a pool that already exists. Neither is part of a sizing profile or
`cost_profile`. See docs/runbooks/azure-foundation.md, "Workload pool autoscaling".

`ci-ephemeral` is the per-release install test's (plan unit A16, `.github/workflows/install-test.yml`, static
variables in `ci/ci-ephemeral.tfvars.json`): `small` at its floor (one system node, two workload nodes in one zone,
32 GB Postgres, 1 GB/day logs), destroyed after every run. Never an installation. `cost_profile = "small"` is
rejected on `ci-ephemeral`; the install test stays on `cost_profile = "default"`.

Cost at list price (plan 7.1, East US 2, no model tokens): `small` about 700 USD/month (about 550 with
one-year reservations), `standard` about 1,260 (about 1,005 reserved). Plan 7.1 leaves out the system pool
and node OS disks; with the defaults here add about 200 USD/month (two `D2as_v5` system nodes and Managed
P10 OS disks, because the `as_v5` sizes cannot use Ephemeral OS disks). `profile_overrides.system_node_count
= 1` trims the small profile. `small` adds about 30 USD/month for the storage and vault private endpoints that
tenant pods need (`tenant_azure_api_access`, docs/runbooks/azure-foundation.md).

### Cost standard (`cost_profile`)

The dollar figures in the paragraph above are the plan 7.1 sizing profiles. The central
customer standard is `docs/runbooks/azure-cost-standard.md`. Set
`cost_profile = "small"` to opt in. Leave it unset to keep the table above.

`small` overlays: AKS Free tier, 2× `Standard_D2as_v6` system nodes (Managed OS disks),
2× `Standard_D4ads_v6` workers with Ephemeral OS disks at the existing 128 GiB, NAT off,
NGINX Gateway Fabric, PostgreSQL `B_Standard_B2s` at 32 GiB with HA off, MySQL
`B_Standard_B1ms`, Log Analytics cap 1 GB/day and 30-day retention, Container Insights
preset `reduced`. The collection interval stays 1 minute. 32 GiB is the size for a new
server. An existing server sets `profile_overrides.postgres_storage_mb` to its live
allocated size before plan. A plan that replaces the PostgreSQL server is a stop.
Private DNS configuration, ACR, the other private endpoints, and availability zones
stay on the sizing profile. On `profile = "standard"`, the public edge moves from
Application Gateway for Containers to NGINX Gateway Fabric (CNAME to an A record) and
NAT off changes the egress IP. Apply that cutover together, then regenerate the fleet
inputs. Estimates and the optional levers (one system node, `acr_sku = "Standard"`,
Key Vault endpoint consolidation, a spot pool, no reservations, the demo hibernation
overlay) live only in the cost-standard doc.

### Cutting Log Analytics ingestion

The profile does not change the Container Insights data collection rule. Both profiles collect every
stream (`Microsoft-ContainerInsights-Group-Default`) every minute. `standard` sets no daily cap
(`log_daily_quota_gb = -1`); `small` caps at 2 GB/day. A standard-profile installation on that rule
ingested about 2.6 GB/day (about 205 USD/month). The Perf stream was 46% of it and ContainerInventory
30%. With `cost_profile` left at `default`, leaving the overrides unset keeps that plan.
`cost_profile = "small"` selects the reduced preset and a 1 GB/day cap. The interval
stays 1 minute unless the override sets it.

A cost-sensitive install sets this in `profile_overrides` (merge the keys into an existing block):

```hcl
profile_overrides = {
  container_insights_interval    = "5m"
  container_insights_cost_preset = "reduced"
  log_daily_quota_gb             = 1
}
```

`reduced` drops `Microsoft-Perf` and `Microsoft-ContainerInventory` and keeps container logs
(`Microsoft-ContainerLogV2`), `Microsoft-KubeEvents` and the other inventory tables. Set
`container_insights_streams` to a list of streams to replace the preset. The interval is `1m` to `30m`
in one-minute steps; container logs and Kubernetes events ignore it.

Trade-offs: Container Insights perf charts that read the Perf table are lost, and ingestion stops for
the rest of the day once the 1 GB cap is reached (queries of data already stored keep working). The
apply updates the data collection rule and the workspace cap in place. Detail:
`modules/observability/README.md`.

## Human steps

Exactly five (PRD F17); everything else, admin consent included, is Terraform.

1. Create the subscription and grant the Terraform identity Owner on it plus the Entra roles Application
   Administrator, Groups Administrator and Privileged Role Administrator (`modules/entra/README.md`).
   Register nothing by hand: the provider registers resource providers.
2. Delegate the DNS subdomain: NS records for `zone_name` at the parent zone from `terraform output
   dns_name_servers`.
3. Upload the Teams app package per tenant (and the hub's) in the Teams admin center (no API); botId and
   validDomains come from `teams_manifest_inputs` / `hub_teams_manifest_inputs`.
4. Accept the Marketplace offers for Claude and Cohere, request model quota (Data Zone Standard TPM per
   model in the region) before the Foundry apply, and submit the modified-abuse-monitoring form.
5. Run `tools/azure/m365-post-consent.ps1` once as a Global Administrator with
   `terraform output -json m365_post_consent_inputs` (Exchange Application RBAC, Sites.Selected grants,
   Teams application access policy and transcript setting).

Also, once per GitHub repository listed in `image_publisher_workflows` / `terraform_runner_workflows`
(and, with the `repo` claim only, in `content_publisher_repositories`): set the OIDC subject template
(`modules/identities/README.md`). It is a repository-admin setting outside Azure and Microsoft 365, left for
the installer (unit 26) to script.

`content_publisher_isolation` (default `shared`) is passed through to `module.identities`. Leave it unset
to keep the single `content-publisher` identity. `dual` and `per_tenant` are opt-in; migration, rollback
and the repository variable `AZURE_CONTENT_PUBLISHER_CLIENT_ID` are in
[`docs/runbooks/content-publisher-identities.md`](../../../../docs/runbooks/content-publisher-identities.md).
Outputs `content_publisher_client_ids`, `content_publisher_principal_ids` and
`content_publisher_tenant_subjects` are empty while the layout is `shared`.

## Bootstrap order

### 1. Sign in as the Terraform identity

```sh
az login --service-principal -u "$TERRAFORM_CLIENT_ID" --certificate <pem> --tenant "$TENANT_ID" --allow-no-subscriptions
# app-only: security defaults block device code and user CLI sign-ins (docs/runbooks/azure-hub-install.md step 1)
az account set --subscription "$SUBSCRIPTION_ID"
```

### 2. State account (local state, once)

```sh
cd bootstrap
cp terraform.example.tfvars terraform.tfvars   # same subscription, tenant, location, name_prefix
terraform init
terraform apply
terraform output -raw backend_hcl > ../backend.hcl
terraform output -raw state_container_id       # optional: terraform_state_container_id below
cd ..
```

The account is Entra-only, versioned, soft-deleted and carries a CanNotDelete lock. The bootstrap state is
small and secret-free; keep it with the installation records.

### 3. Init the root

```sh
cp terraform.example.tfvars terraform.tfvars   # edit
terraform init -backend-config=backend.hcl
```

### 4. Staged applies

`-target` pulls in dependencies, so each stage also applies what it needs. The order follows the
dependency graph: observability comes before AKS (container insights), and identities comes after AKS,
the vaults, storage, the registry and DNS because its federated credentials need the OIDC issuer and its
role assignments need those scopes. `module.entra` comes after identities and keyvault; its AKS admins
group is pulled in earlier by the aks stage (the group is the only part the cluster reads).

```sh
terraform apply -target=module.subscription -target=module.observability -target=module.network
terraform apply -target=module.keyvault -target=module.storage
terraform apply -target=module.postgres -target=module.mysql
terraform apply -target=module.aks -target=module.edge
terraform apply -target=module.registry -target=module.dns
terraform apply -target=module.identities
terraform apply -target=module.entra
terraform apply -target=module.foundry
terraform apply                                  # converge; then `terraform plan` must be empty
```

Expect 30-45 minutes in total (AKS, zone-redundant Postgres). Known retries:

- Key Vault RBAC takes a few minutes to propagate; a 403 writing `platform--postgres--ADMIN-PASSWORD`
  right after the vaults are created clears on re-run.
- From outside the VNet on `standard`, keep `profile_overrides.public_network_access_enabled = true` (vault,
  storage, registry and Foundry stay behind default-Deny firewalls with `operator_ip_ranges`) until applies
  run from inside the VNet.
- Foundry deployments and the GitHub federated credentials are serialised by Azure per parent resource; a
  conflict error clears on re-run (or use `-parallelism=1` for that stage).

### 5. Outputs for the fleet template

```sh
terraform output -json > ../fleet-inputs.json   # do not commit; the installer reads it
```

The fleet generator (`tools/fleet/new-fleet.py`, unit 26 / A16; map in `fleet-template/README.md`) maps: `platform_cloud_azure`
to axle-hub `cloud.azure.*` (and the charts' `secrets.azure` / `tenant.azure` keys), `workload_identity_bindings`
to the `azure.workload.identity/client-id` annotations, `tenant_key_vault_names` to the ESO stores,
`postgres_fqdn` / `mysql_fqdn` and the `*_secret_name` outputs to database values, `agc_id` +
`agc_frontend_name` (or `ngf_service_annotations`) to the edge, `acr_login_server` to image pins and
`foundry_openai_endpoint` + `foundry_deployment_names` to `llm/models.yaml`.

Keycloak (plan unit A9; `docs/runbooks/azure-foundation.md` "Keycloak on AKS"):

- `aks_api_server_service_ip`: the in-cluster address of the `kubernetes` Service (first address of the AKS
  service CIDR, `172.16.0.1` by default) for the hub's `keycloak.realmBootstrap.network.apiServerCidrs:
  ["<ip>/32"]`, the realm bootstrap Job's egress to the API server (on GKE this was the control-plane range).
  Cilium translates Service addresses before policy, so confirm on the first install that the Job reaches the API;
  the fallback is the endpoint address of `kubectl get endpoints kubernetes`.
- `aks_pod_cidr` (ngf) or `agc_subnet_cidr` (agc): Keycloak's `KC_PROXY_TRUSTED_ADDRESSES`.
- `postgres_platform_databases`, `postgres_platform_secret_names`: the Terraform-created `keycloak`, `litellm`,
  `control_api` databases and their vault passwords; run `tools/migrate/gen-sql-prepare.py --platform --provider
  azure` once after the postgres apply to create the roles.
- `entra_hub_admins_group_object_id`: the hub realm's `groupClaim.value` (Entra hub realm).

## Hibernation

`hibernation` is off by default (`enabled` is false). Nothing is created and no existing resource
changes. Set `enabled = true` to add a Logic App outside the cluster that can stop and start AKS
and the PostgreSQL flexible servers (the platform server and any `postgres_extra_servers`) and the
MySQL server when `mysql_enabled` is true. The Control API identity receives a role on that workflow
only, so it can start a run and read the result. It cannot pass a resource id.

`keep_paused` defaults to true once hibernation is enabled. The daily run stops a database that
Azure started again only while the cluster is still Stopped. It never stops the cluster, and it
does nothing if an operator has started the cluster. Resume through the runner whenever possible.
`schedule` is optional. When set, one pause workflow and one resume workflow list every
`stop_days` and `start_days` entry (`Sunday` through `Saturday`) in the recurrence `weekDays`,
with one stop time, one start time and one Windows time zone id (for example `UTC` or
`Central Standard Time`). A weeknight example, Monday through Friday at 22:00 and 03:30, is in
`terraform.example.tfvars`. This is a breaking input change: `stop_days` and `start_days`
replace `stop_day` and `start_day`. The template does not read the old names and does not
convert them. Rename each field and wrap the day in a list, for example `stop_day = "Saturday"`
becomes `stop_days = ["Saturday"]`. A configuration that still sets the old names fails when
Terraform reads the variable. No installation sets `schedule`, so there is no migration of
existing values. The plan hash is the operation plus the local date,
so one scheduled pause and one scheduled resume are allowed per day. Details, the request body,
and how to resume by hand when the cluster is down: `modules/hibernation/README.md`.

Outputs when enabled: `hibernation_workflow_id`, `hibernation_workflow_name`. Both are null when
hibernation is off. The trigger URL is not an output.

## Day two

- Adding a tenant: append to `tenant_slugs`, plan, apply. Vault, six containers, identities and the module
  databases of `tenant_module_names` with their role passwords in the tenant vault appear (plan unit A16d); the
  fleet install's tenants step (`tools/install/tenants.sh`) then creates the roles and mints the tenant's other
  secrets. The tenant databases carry `prevent_destroy`: removing a tenant takes them out of state first.
- Tests: `make -C terraform test-azure` plans both profiles against mocked providers (no credentials).
- Teardown: vault names stay reserved for 90 days (purge protection), the audit containers keep blobs
  until their retention expires, and the state account lock must be removed by hand.

## Adopting an existing hub

`operator_ip_ranges` still feeds the Key Vault, storage, registry and Foundry firewalls when the
per-service lists are unset, so an existing `terraform.tfvars` plans no firewall change.

To grant an operator address access to Key Vault and storage without changing the registry or
Foundry firewalls, set `key_vault_ip_ranges` and `storage_ip_ranges` to the live lists plus that
address, and set `registry_ip_ranges` and `foundry_ip_ranges` to the live lists already on those
services. Copy every live IP rule into the matching list. Terraform writes the list it is given;
it does not merge live rules that are missing from configuration. Keep the real addresses in the
git-ignored operator `terraform.tfvars`. Do not commit them.

If a plan proposes creating `module.identities.azurerm_role_assignment.control_api_docs["<slug>"]`
and that Storage Blob Data Reader assignment already exists for the same principal, scope and
role, import it. Do not apply a create. Look up the assignment id in the operator workspace, then:

```sh
terraform import 'module.identities.azurerm_role_assignment.control_api_docs["example-tenant"]' \
  '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-data/providers/Microsoft.Storage/storageAccounts/stax1example/blobServices/default/containers/example-tenant-docs/providers/Microsoft.Authorization/roleAssignments/00000000-0000-0000-0000-000000000000'
```

The next plan must show that assignment as imported, with no create, update or delete.
