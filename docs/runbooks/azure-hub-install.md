# Azure hub install

The install runbook for one Axle installation on a customer's Azure subscription: the `NEW_HUB.md` of plan Phase 8
(`docs/plan/axle-implementation-plan.md` section 10; plan unit 16 / A13 of
`docs/plan/azure-enterprise-deployment-plan.md`). The fleet repository's own `NEW_HUB.md` points here.

Version 2 (2026-10-28). It was rewritten after two installs that followed this page alone: Tenant A (rehearsal,
`small` profile; hub conformance green 2026-10-27, then a destroy and re-apply on 2026-10-28) and Tenant D
(first customer, `standard` profile; foundation 2026-10-26, install 2026-10-28). Every deviation found on those
installs is either fixed in code, so it has no step here, or still manual, so it is a numbered person step below with
its command and the reason it is manual. The gaps that still need code are GitHub issues labelled
[`azure`](https://github.com/brightwire-ai/axle/issues?q=label%3Aazure); each manual step names its issue.

Every command below is the command the automation runs: the fleet's `install` workflow
(`fleet-template/.github/workflows/install.yml` and the step scripts in `fleet-template/tools/install/`) and Axle's
per-release ephemeral install test (`.github/workflows/install-test.yml`). Where you type a command by hand, it is the
same command those workflows type. `ci/doc_lint.py` checks that every Terraform output and chart value this page
names exists.

Depth lives elsewhere and is linked, not copied: the Terraform reference is [Azure foundation](azure-foundation.md),
the customer admin's own page is [Customer admin bootstrap](customer-admin-bootstrap.md), the fleet repository
contract is [fleet-template/README.md](../../fleet-template/README.md), the install steps are
[fleet-template/tools/install/README.md](../../fleet-template/tools/install/README.md), the checks are
[tools/conformance/README.md](../../tools/conformance/README.md). Card verification, which the hub admin
assistant runs on the customer VM, is [deploy/verify/README.md](../../deploy/verify/README.md). A card with a
verify id stays open until those checks pass.

**Who does what.** The customer admin does every step on this page. The names below are roles that admin fills, or
assigns to someone in their own organization. No vendor seat runs a step, and the install needs no vendor-issued token.

| Actor | Who | Signs in as |
|---|---|---|
| Customer admin | the customer's Global Administrator (and billing owner, for the subscription). This person does every step | themself, in the Azure portal and Cloud Shell, and in each role below |
| Operator | the customer admin, or someone in the customer's own IT | the Terraform identity (an app with a certificate), never a person |
| Org owner | an owner of the customer's GitHub organization. The customer admin does this when they own the organization | themself, in a browser |

A step a person must do is marked **Person step** with the role that signs in. The customer admin fills that role.

Placeholders: `<prefix>` is the Terraform `name_prefix` (3-6 characters), `<zone>` the delegated DNS zone
(`zone_name`, for example `axle.example.com`), `<release>` the Axle release (an immutable version: `vX.Y.Z`, or
`0.0.0-dev.<timestamp>` until the first tag), `<acr>` the registry login server
(`terraform output -raw acr_login_server`), `<org>/<fleet>` the customer's GitHub fleet repository, `<slug>` the short
customer name (`tenant-a`, `ec`), `<region>` the Azure region (`eastus2`).

## Preflight checklist

Do all of it before section 3. Each row takes minutes and removes one failed apply or one waiting day. The Azure rows
(P2, P3, P4, P5, P8, P9) are one command, run as the Terraform identity right after the customer admin's paste
(step 1). It prints the `profile_overrides` and `entra_*` lines to copy into `terraform.tfvars`, and exits non-zero
only on a blocker:

```bash
python3 "$(git rev-parse --show-toplevel)/tools/azure/preflight.py" --region <region> --profile <small|standard>
```

`--fix` raises the regional cores quota (P2) when it is under the profile's need. A `standard` install whose VM
family quota is the new-subscription default of 10 is printed as two nodes of the profile size plus
`workload_extra_pool` on another offered 4-vCPU size, so the cluster still has three workload nodes. Foundry quota
stays `foundry-quota.py` on the foundry plan (`--foundry-plan` runs it from here). The commands under the table are
what that tool runs, kept so one row can be repeated by hand.

| # | Item | Check | Pass | If not | Owner |
|---|---|---|---|---|---|
| P1 | Subscription and Terraform identity | `tools/customer/verify-sp.sh <slug> summary.json` | signs in, reads the subscription, three directory roles present | the paste's `todo` lines (step 1) | customer admin, then operator |
| P2 | Regional vCPU quota | P2 command below | limit at least 24 | raise it with the same command (auto-approved) | operator |
| P3 | VM sizes and zones | P3 command below | the profile's sizes have no `restrictions` in the zones you use | `profile_overrides` sizes and zones (`as_v6`, offered zones) | operator |
| P4 | VM family quota | P4 command below, or `preflight.py` | family limit covers the nodes, or a second family takes the third node | `workload_node_count = 2` plus `workload_extra_pool` (keeps three nodes). A single family needs a quota request to 12 before the install. Two nodes alone leave pods Pending | operator; the request is the customer admin |
| P5 | Postgres zone-redundant HA | P5 command below | `Enabled` or `true` | `profile_overrides.postgres_ha_enabled = false` | operator |
| P6 | Foundry quota | none on day 0 | — | always start on `foundry_catalog = "bootstrap"` (default quota); request profile quota in parallel (step 4) | operator; form by customer admin |
| P7 | Entra security defaults | not needed | — | the install signs in as an app on every tenant, so security defaults never block it | — |
| P8 | Entra ID P1 | P8 command below | a P1-bearing licence | `entra_group_assignment_enabled = false` (works on every edition: when unsure, set it) | operator |
| P9 | Existing Axle apps in the tenant | P9 command below | no `Axle ...` apps | `entra_display_name_prefix = "Axle Azure"` (a tenant migrated from the Brightwire cloud already has them) | operator |
| P10 | GitHub organization | P10 command below | Team plan, 2FA required, Actions may open pull requests | person step 6 | org owner |
| P11 | Release read token | `SOURCE_USERNAME` and `SOURCE_PASSWORD` unset | anonymous pull from the public registry is the default | set them only for a private mirror (step 8); never on a card or in chat | customer admin |
| P12 | DNS delegation | who can add four NS records at the parent zone, and when | a named person, or an API token the operator may use | person step 2 | parent zone owner |
| P13 | Operator address | P13 command below | one stable public IPv4; IPv6 either works or is off | put the address in `operator_ip_ranges`; on a broken IPv6 route set IPv6 to link-local only (macOS) | operator |
| P14 | Seat cluster access | the seat's principal for `cluster_readers` | the Terraform identity's `servicePrincipalObjectId` from the paste summary | section 3.7 | operator |
| P15 | Workstation tools | the table in section 1 | versions match | install them | operator |
| P16 | Spoke slugs | section 6.1 | one slug per spoke, a short department name (`operations`), unique in this installation | choose before the first `terraform apply`: a rename later is a full re-migration | customer admin |

P2. Regional vCPUs. A new subscription allows 10, and `small` needs 12 plus one system surge node:

```bash
az extension add --name quota --upgrade --only-show-errors
az quota update --resource-name cores --resource-type dedicated \
  --scope /subscriptions/<subscription id>/providers/Microsoft.Compute/locations/<region> --limit-object value=24
```

P3. VM sizes and zones offered to this subscription (an entry under `restrictions` means not offered there). Both
installs had no `as_v5` sizes; Tenant A had `as_v6` in zone 2 only, EC in zones 1 and 3:

```bash
az rest --url "https://management.azure.com/subscriptions/<subscription id>/providers/Microsoft.Compute/skus?api-version=2021-07-01&\$filter=location eq '<region>'" \
  --query "value[?resourceType=='virtualMachines' && contains(['Standard_D2as_v5','Standard_E4as_v5','Standard_D2as_v6','Standard_E4as_v6','Standard_D4ads_v6'], name)].{size:name, zones:locationInfo[0].zones, restrictions:restrictions[].{type:type, zones:restrictionInfo.zones}}"
```

`cost_profile = "small"` selects `Standard_D2as_v6` (Managed OS disks) and `Standard_D4ads_v6` (Ephemeral OS disks at 128 GiB). Check both sizes, their restrictions, and the zones the two pools share. The overlay does not change zones (`standard` keeps 1–3, plan 7.1 `small` keeps 1–2). A fallback size has to set the disk type as well: an `as_v6` size has no local disk, so Ephemeral fails and `workload_os_disk_type` must be `Managed`. An override already in `profile_overrides` still wins over the overlay. Review it before apply.

P4. VM family limits (a new subscription has 10 per family, and the quota API cannot raise them, `QuotaNotAvailableForResource`). `standard` is 3 × `Standard_E4as_v5` = 12 vCPU in `standardEAsv5Family`, which does not fit. Do not drop to two nodes: that is the packing failure (hub gateway, hub boards, Argo CD repo-server and a module stayed Pending). `preflight.py` prints two of the profile size plus `workload_extra_pool` on another offered 4-vCPU size. A customer who wants a single family requests 12 vCPU before the install (bootstrap runbook, "Later steps"). The hand check:

```bash
az vm list-usage --location <region> --query "[?contains(name.value,'Family')].{family:name.value, used:currentValue, limit:limit}" -o table
```

P5. Postgres zone-redundant HA (EC: restricted, `MultiAzHaIsOfferRestricted`, which cost one failed stage):

```bash
az postgres flexible-server list-skus --location <region> -o json | grep -io '"zoneRedundantHa[a-z]*": *"*[a-z]*' | sort -u
```

P8. Licences that carry Entra ID P1 (`AAD_PREMIUM`, `AAD_PREMIUM_P2`, `SPB`, `SPE_E3`, `SPE_E5`, `EMS*`). Microsoft 365
Business Standard (`O365_BUSINESS_PREMIUM`) does not. If Graph refuses the call, set the variable to `false`:

```bash
az rest --url https://graph.microsoft.com/v1.0/subscribedSkus --query "value[].skuPartNumber" -o tsv
```

P9. Apps that would clash with the names Terraform creates:

```bash
az ad app list --filter "startswith(displayName,'Axle')" --query "[].displayName" -o tsv
```

P10. The organization as the org owner sees it (`true`, `true` and `team` expected). Person step 6 fixes each:

```bash
gh api orgs/<org> --jq '{plan: .plan.name, two_factor: .two_factor_requirement_enabled}'
gh api orgs/<org>/actions/permissions/workflow --jq .can_approve_pull_request_reviews
```

P13. The address and the IPv6 route (on 2026-10-28 the seat Mac's Wi-Fi advertised IPv6 that timed out, and `az` and
`kubectl` hung while IPv4 worked):

```bash
curl -4 -s https://ifconfig.me; echo
curl -6 -s -m 5 -o /dev/null -w '%{http_code}\n' https://login.microsoftonline.com || echo "IPv6 broken: set IPv6 to link-local only"
```

## Day-0 to green

Measured on the two installs (UTC wall clock from the card reports and the workflow runs). Tenant A is `small` with the
NGINX edge; EC is `standard` with AGC and Premium ACR.

| Phase | Section | Tenant A (`small`) | EC (`standard`) | Plan for |
|---|---|---|---|---|
| Customer admin paste, SP signs in, roles replicated | step 1 | (bootstrap made by hand earlier) | 36 min by portal, with two refused user sign-ins | 15 min with the paste |
| Subscription created, Owner readable by the SP | step 1 | — | 28 min (waiting on the admin and RBAC) | 10-30 min |
| Preflight, tfvars from the tenant | preflight, 3.3 | — | 53 min (Entra checks, sizes, quota, vCPU raise) | 30 min |
| State account | 3.2 | — | 4 min | 5 min |
| Staged applies to an empty converge plan | 3.4 | 49 min (re-apply, 2026-10-28) | 57 min, of which 7 min a failed Postgres HA attempt | 50-60 min |
| DNS delegation live at public resolvers | step 2 | under 30 min (by hand at Cloudflare) | 1 min (Cloudflare API) | 5-30 min |
| Foundry `715-123420` detour | 3.4 | not hit | 1 h 55 min, waiting on the admin's Cloud Shell | 15 min with the admin at hand |
| Release dry run and pins | 4.1 | 14 min (with a network diagnosis) | — | 5 min |
| Generator, fleet repository, OIDC prefixes, identities apply | 4.3 | 26 min (two generator fixes) | 4 min | 10 min |
| GitHub Apps (owner's clicks, vault writes) | 4.4 | worked over an SSH tunnel, then a re-login for the vault writes | minutes once the owner had the `--public-url` link | 10 min |
| Install workflow on a fresh cluster | 5.1 | 23 min to conformance after the re-apply (run 40721415006; conformance not green, section 8) | attempt 2: 40 min, ended on four unhealthy Applications (in progress, C1) | 30-60 min |
| Install workflow on a converged cluster | 5.1 | 16 min 11 s (run 40582255534, conformance PASS 13 SKIP 1) | — | 15-20 min |
| Release import in the workflow | 5.1 | 5 min 32 s (re-run), 9 min 14 s (empty registry) | 9 min (adopt-release, 43 copied) | 10 min |
| Conformance | 5.2 | 3 min 13 s | — | 5 min |
| Destroy | 8 | 20 min (one retry, fixed by #1128) | — | 20 min |
| Re-apply | 8 | 49 min; the install after it failed conformance on stale LiteLLM keys, which the install steps now re-mint (#1146) | — | 50 min |

Day 0 to a green conformance report is about three hours of operator time when every person is reachable. The
waits that dominated both installs were people: the subscription, the GitHub organization, the App clicks, the
`715-123420` deployment. Quota requests no longer block day 0 (bootstrap catalog). Microsoft's quota form and the
abuse monitoring form can take days and run in parallel.

## 0. What you get and what it costs

One installation is one hub and its spokes inside one Azure subscription (plan section 4):

- AKS with Argo CD, the platform plane (Keycloak, Control API, LiteLLM, governed gateway, MCP servers), the hub
  (agents on Microsoft Teams; boards; hub Pulse; Axle MCP) and one namespace per spoke (tenant).
- The hub agents are the agent pack `hub-customer`:
  exactly three seats, role names only, no persona (D9 as amended 2026-10-29):

  | Seat | Display name | Surface | Does |
  |---|---|---|---|
  | `main` | Hub Ops | fronted, the only Teams binding | answers people; runs support, reliability, deployment and model ops; answers "which spokes" from the Control API (`GET /api/tenants`), never from this table |
  | `engineering` | Hub Engineering | backplane | code and config changes through coding runners |
  | `reviewer` | Hub Reviewer | backplane | reviews of runner PRs, plans and PRDs; audit and policy PRs |

  The generator pins `hub-customer` when the release carries it, else the seven-seat `hub` pack of a release from
  before it (check `versions.yaml` `packs`, and `hub/agents-values.yaml` `pack.name`).
  On `hub-customer`, `pack.refreshPersonaPolicy: true` refreshes the seats' tools, skills and spawn targets at every
  boot, including when an existing hub switches packs. It does not reseed `MEMORY.md` (#1242). A seat that first
  booted on the seven-seat `hub` pack keeps that file, including GCP wording and unfilled `{AXLE_PROJECT}` tokens.
  Attended step, after a sidecar backup of the state PVC: replace `workspace/main/MEMORY.md`,
  `workspace/engineering/MEMORY.md` and `workspace/reviewer/MEMORY.md` with the hub-customer seeds, or edit the
  placeholders in place. Do not delete `memory/` daily notes. Restoring the backup is the rollback.
  `AXLE_REPO`, `PACKS_REPO` and `DOCS_REPO` still name the upstream repositories from the `hubPack` answers. A
  customer Control API allowlist is the fleet repo (and content repos). Whether those upstream repos are granted
  or the placeholders are left unset is a product decision; this runbook does not choose it.
  Existing display names and charter files still need a backed-up
  migration; changing the image alone does not replace those files. It also renders the three seats wherever the hub names its seats:
  - `hub/values.yaml` `governedGateway.tenants.hub.personas` lists them, plus `coding-agent`;
  - `bootstrap/values/hub-boards.yaml` `identities.personas` mints a Planka key for each seat;
  - `hub/agents-values.yaml` gives each seat a `planka-<seat>` client (`gateway.mcpPersonaClients`) and a Control API
    token: `secrets.extra` `CONTROL_API_TOKEN_<SEAT>`, env `AXLE_CONTROL_API_TOKEN_<SEAT>`;
  - `.axle-fleet.yaml` `generated.install.hubSeats` lists `<seat>:<role>`. From it, the install step `hub-keys.sh`
    mints `platform--hub-agents--CONTROL-API-TOKEN-<SEAT>`: `main` `admin`, `engineering` `reliability`, `reviewer`
    `governance`.

  The Control API sends ticket and blocker wakes, and the seat-activation hand-off, to `controlApi.hubSeats`. Those
  default to the operator hub's `sonya-support` and `diego-deployment`. When a seat is missing from the hub's minted
  hub-agent tokens, they fall back to `main`.

  A hub that moves to `hub-customer` by a re-render has no seat tokens yet. Run the install workflow, or
  `bash tools/install/hub-keys.sh`, once after the re-render merges. It mints the missing tokens and restarts the hub
  gateway so the gateway reads them.
- Key Vaults (`kv-<prefix>-platform`, `kv-<prefix>-admin`, one per tenant), Postgres and MySQL Flexible Servers, one
  storage account, an ACR that holds the imported release, Azure DNS and the edge, an Azure AI Foundry resource with
  project `axle`.
- Entra objects created by Terraform: the bots, the sign-in apps, the Graph agent apps, the groups
  `axle-hub-admins` and `axle-aks-admins`.

Two sizing profiles (Terraform `profile`; full table in `terraform/azure/envs/_template/README.md`):

| Profile | For | Shape |
|---|---|---|
| `small` | staging, a small firm, the Tenant A reference deployment | AKS Free tier, 2 workload nodes in 2 zones, single-zone Postgres with PITR, Standard ACR, firewalls instead of private endpoints except storage and vaults (tenant pods reach those only through private endpoints), load-balancer outbound, NGINX Gateway Fabric edge |
| `standard` | production | AKS Standard tier, 3 nodes in 3 zones, zone-redundant Postgres, Premium ACR, private endpoints, NAT Gateway, Application Gateway for Containers |

Run cost at list price, East US 2, platform only, no model tokens (plan section 7.1, corrected 2026-10-22):

| Profile | USD per month | With 1-year reservations | Hibernated outside working hours |
|---|---:|---:|---:|
| `small` | about 890 | about 710 | about 510 |
| `standard` | about 1,435 | about 1,130 | not offered |

`small` includes about 30 for the storage and vault private endpoints (`tenant_azure_api_access`,
`docs/runbooks/azure-foundation.md`). Add about 95 for the AGC WAF SKU and about 270 for a second Postgres server.
Model tokens are billed by Foundry per token on the same subscription. Hibernation is plan unit A17 and is not built
yet (section 8). A new subscription usually runs `standard` with 2 workload nodes and single-zone Postgres (P4, P5),
which costs less than the table.

## Move a hub to the three customer seats

Use this when a hub still runs the seven-seat `hub` pack (`main` plus named seats) and should run `hub-customer` (`main`, `engineering`, `reviewer`). #1486.

1. **Pack version.** The generator pins `hub-customer` when the adopted release carries it, and `hub` otherwise. Import that release into the customer ACR (`tools/release/import-release.sh`) and adopt it. Do not hand-pin an older digest that happens to already be in the registry. Which signed version Brightwire publishes next is a release decision; this runbook does not name one.
2. **Seat tokens.** After the re-render merges, run the install workflow or `bash tools/install/hub-keys.sh`. It reads `generated.install.hubSeats` and mints `platform--hub-agents--CONTROL-API-TOKEN-MAIN`, `-ENGINEERING` and `-REVIEWER`. The gateway restarts so it reads them.
3. **Roster.** `controlApi.hubSeats` for `hub-customer` is `triage: main` and `deployment: main` (support triage and seat activation both belong to main). `governedGateway.tenants.hub.personas` lists the three seats plus `coding-agent`. `hub_conversation` accepts `main`, `engineering` and `reviewer` once those tokens exist and the gateway has restarted. A call that returns `unknown_persona` is still on the old roster.
4. **Retiring named seats.** Keep each seat's workspace, memory and history. Remove the old display names and charters only in an attended change, after a sidecar backup of the state PVC. The workstation procedure for that overlay is not in this repository. Do not delete the PVC. Rollback is the backup plus the previous pack pin.

### Pulse render hairpin

On an `ngf` edge (`edge.flavor: ngf`), `axle-spoke` (`pulse.inCluster: null` -> `true`) admits `browse_port CONNECT <pulse.hostname>` on `443` ahead of `denied_dst` and opens port `443` to `edge.gatewayPodLabels`, `axle-platform` admits `edge.routeNamespaceLabel` namespaces on `443`, and `tools/fleet/new-fleet.py` maps `hub-pulse.<zone>` and `<slug>-pulse.<zone>` to `axle-edge-nginx.platform.svc.cluster.local` in `edge.splitHorizon.hosts` (CoreDNS restart required after editing `coredns-custom`). Existing `ngf` fleets that adopted before this change must add those Pulse hostnames to `bootstrap/values/axle-platform.yaml` `edge.splitHorizon.hosts` and restart CoreDNS. Site verify (`www.<site>/.manifest.json`) stays out of scope here.

## 1. Prerequisites

| What | Detail |
|---|---|
| Azure subscription | Empty, in the customer's Entra tenant, named `<slug>-axle`. The customer admin's paste creates it on a Microsoft Customer Agreement invoice section, or finds it by name (step 1) |
| Terraform identity | App registration `<slug>-axle-terraform` with a certificate credential (the operator's key, never a client secret), Owner on the subscription with the recommended condition, and the Entra roles Application Administrator, Groups Administrator and Privileged Role Administrator. Created by the paste (step 1). Not a person: Entra security defaults block device code and user CLI sign-in (step 1) |
| GitHub organization | Owned by the customer, Team plan, 2FA required, Actions allowed to open pull requests (person step 6). `gh` signed in with `repo` scope on it (the generator creates the private fleet repository). Two GitHub Apps on the fleet repository only, made with the manifest tool (section 4.4) |
| DNS | A zone the customer controls, from which one subdomain (`<zone>`) is delegated to Azure DNS (person step 2) |
| Microsoft 365 | Teams for the hub and the spokes; Exchange Online for mail ([mail runbook](mail-exchange-online.md)) |
| People | The customer admin for one Cloud Shell paste, and on call for steps 2-5. The org owner for the organization and the App clicks. At least one person in `hub_admin_members` who signs in to the hub |
| Workstation | `az`, `terraform` 1.16.4, `kubectl`, `kubelogin` 0.2.20, `helm` 4.3.0, Python 3.12 with PyYAML, `git`, `gh`, `oras` 1.3.1 (at least 1.2), `cosign` 3 or newer, `jq`, `dig`, `openssl`; `tailscale` when the org owner clicks from another machine (section 4.4). These are the versions the install workflow pins. PowerShell 7 modules are only needed in the customer admin's Cloud Shell (step 5) |
| Network | The workstation's public IPv4 address (P13). It goes into `operator_ip_ranges`, `api_server_authorized_ip_ranges` and the state account's `allowed_ip_ranges`. The install and adopt-release workflows run on GitHub-hosted runners with no fixed address: their first step adds the runner's address to the vault and registry firewalls and to the AKS API allowlist for the run, and removes it at the end, also on failure, so no runner range is listed anywhere |
| Axle source | A checkout of the Axle repository at the release's commit (section 4.1): `terraform/azure/` and `tools/` come from it |

Note (2026-10-24): how a customer receives the Axle source while the repository is private is not decided; plan Phase
8 makes `axle` public. The release's `axle-fleet-template-<release>.tgz` carries the generator and the tools but not
`terraform/azure`.

### Microsoft-side limits on a new subscription

Found on both installs (East US 2, new Microsoft Customer Agreement subscriptions, 2026-10-26). Each has a fix that
needs no Microsoft support ticket.

**Support tickets.** The ticket API (`az support in-subscription tickets create`) needs a Standard or Professional
Direct support plan. On a Free or Developer plan every category returns `InvalidSupportPlan`, quota included, and
buying the Developer plan did not change that. Do not buy a plan to unblock an install: no step on this page needs a
ticket.

**Model deployments refused with `715-123420`** ("Our system has detected this request as unusual activity"). On a
new subscription, Azure can refuse an Azure OpenAI deployment that the Terraform service principal requests in the
`foundry` stage. Retrying does not help. The identical deployment succeeds when the customer admin creates it from
Cloud Shell. Section 3.4 has the commands (person step 7).

**Quotas and offers:**

| Limit | Value | Fix |
|---|---|---|
| Total regional vCPUs | 10 | P2: raise to 24 before the `aks` stage (auto-approved) |
| VM family vCPUs | 10 per family; the API cannot raise them | Every profile upgrades the workload pool without a surge node (#1074), so 2 E4 nodes fit. `standard`'s 3 nodes need `workload_node_count = 2` (P4) |
| `as_v5` sizes | not offered (`NotAvailableForSubscription`) | `profile_overrides` with offered sizes and `workload_node_zones` (P3). On `cost_profile = "small"` the worker is `Standard_D4ads_v6` with Ephemeral disks; an `as_v6` fallback must also set `workload_os_disk_type = "Managed"` |
| Foundry Data Zone chat quota | 0 for every profile model | `foundry_catalog = "bootstrap"` (section 5.6); `tools/azure/foundry-quota.py` checks the plan (section 3.4) |
| Foundry quota increases | not raisable by API or in the portal | Microsoft's form only: <https://aka.ms/oai/stuquotarequest> (step 4) |
| Postgres zone-redundant HA | `MultiAzHaIsOfferRestricted` | `profile_overrides.postgres_ha_enabled = false` (single zone, point-in-time restore; `small` already is). Turn HA on later in place, once Azure offers it (P5) |

**Entra.** With security defaults on, device code and user CLI sign-in are refused (error 530035), and a tenant
without Entra ID P1 cannot add a Conditional Access exception. The install therefore always runs as an app-only
certificate identity, which the customer admin creates with one Cloud Shell paste (step 1). Group-based app assignment
needs P1 (P8). GitHub has no API for creating an organization: the org owner creates it in the browser (step 6).

## 2. Person steps

Everything else is Terraform, the operator's tools and the install workflow. In order of occurrence:

| Step | When | Who | Why it is manual | Tracked |
|---|---|---|---|---|
| 1. Cloud Shell paste: subscription, Terraform identity, roles | day 0, first | customer admin | only the tenant's own admin can create the app and grant directory roles; a service principal cannot create a Customer Agreement subscription | — |
| 6. GitHub organization: create, Team plan, 2FA, Actions may open PRs | day 0, before section 3.3 | org owner | GitHub has no API to create an organization; the org-level PR setting is an owner setting | open issue |
| 4. Foundry quota form, abuse monitoring form, Claude offer | day 0, in parallel | customer admin | Microsoft forms; no API | — |
| 2. DNS delegation | after the `registry` + `dns` stage | parent zone owner | the parent zone is outside the subscription | — |
| 7. Foundry deployment refused with `715-123420` | during the `foundry` stage, only if it happens | customer admin | Azure's fraud system refuses the service principal, not the admin | open issue |
| 8. Release read token | before section 5, only for a private mirror | customer admin | the public registry needs no token; a private mirror needs a `read:packages` token | — |
| 9. GitHub App clicks and repository selection | section 4.4 | org owner | GitHub's manifest flow needs the owner's browser; no API narrows an "all repositories" installation | open issue |
| 3. Teams app packages | after the install (section 5.4) | Teams administrator | not yet rehearsed on Azure | open issue |
| 5. `m365-post-consent.ps1` | after the full apply, when its inputs have work | Global Administrator | Exchange, SharePoint and Teams admin cmdlets run as a person | — |
| 10. `operator-principal`, then `hub-conversation` | after the install | a hub admin | both need a person's token (ADR-010), obtained by signing in to the Axle MCP (section 5.3). `operator-principal` distinguishes a rejected token (401) from a missing `axle-hub-admins` membership (403) | — |
| 11. Hub admin assistant workspace and poller | after step 10 | hub admin | one macOS user per deployment; Claude Code login, MCP config and keychain unlock are in [hub admin kit install](hub-admin-kit-install.md) "Per-deployment macOS user" | — |

Portal labels below were read in October 2026; Microsoft renames portal menus often, so search for the blade name if
the path moved.

### Entra permissions manifest

Generate the permissions list before any consent. The selection carries the release, the sizing profile, and the same Entra feature flags as the tfvars. Hub channel administration, the hub SharePoint reader, and the RAG per-item verifier are included only when those features are on. A disabled feature adds no row. Site grants are listed apart from Graph application roles.

```bash
python3 tools/azure/entra_consent.py generate \
  --selection selection.json \
  --manifest entra-consent-manifest.json \
  --checklist entra-consent-checklist.md
```

Review the checklist, then consent as a person. The command does not grant consent. After apply, `verify` compares effective grants and does not add any. Procedure: [Entra permissions manifest](entra-consent-manifest.md).

### Step 1. Subscription and the Terraform identity

Every command in this runbook runs as an app-only identity, never as a person. A tenant on Microsoft Entra security
defaults (on by default in tenants created since October 22, 2019 and the usual setting without Entra ID P1) blocks
device code flow and requires multifactor authentication for every user that reaches Azure Resource Manager, the
Azure CLI included; from July 1, 2026 every new tenant blocks device code flow. Security defaults do not apply to a
service principal. Source: [Configure security defaults](https://learn.microsoft.com/en-us/entra/fundamentals/security-defaults),
read 2026-10-26. On EC the admin's `az login --use-device-code` and browser `az login` were both refused (error
530035).

1. Operator: make the customer's key pair and render the paste line. The private key stays on the workstation, under
   `~/.azure-<slug>/sp`, mode 600. Add `--billing-scope` with the customer's invoice section when they gave it, so the
   paste creates the subscription:

   ```bash
   tools/customer/make-paste.sh --new-key <slug> --region <region> --budget-amount <amount> \
     --budget-email <customer it>,<operator> --github-org <org> -o ~/.azure-<slug>/sp/paste.txt
   ```

   Send `paste.txt` to the customer admin (it is public material), and the printed certificate thumbprint through a
   second channel.
2. **Person step (customer admin):** paste the line in Azure Cloud Shell (Bash, no storage account) and answer `y`.
   It creates or finds `<slug>-axle`, the app, its certificate, the three directory roles, conditioned Owner, the
   budget and the resource providers, and prints one summary line of ids. Full page:
   [Customer admin bootstrap](customer-admin-bootstrap.md#one-command-bootstrap-in-cloud-shell). A tenant with no
   subscription at all creates `<slug>-axle` in the portal first (Cloud Shell needs one).
3. Operator: save the summary line as `~/.azure-<slug>/summary.json`, then sign in as the app and wait for
   replication (up to 15 minutes):

   ```bash
   tools/customer/verify-sp.sh <slug> ~/.azure-<slug>/summary.json
   ```

Register no resource provider by hand: the paste does it ahead of time and the provider would do it anyway.

**Consent** defaults to a person. `entra_admin_consent_enabled` is false unless a deployment sets it true to keep
the previous Terraform path (Privileged Role Administrator, and only the roles that are still org-wide). Generate
the checklist before apply ([Entra permissions manifest](entra-consent-manifest.md)). `commands` prints the `az`
lines for runtime Graph rows and does not run them. Do not use the portal "Grant admin consent" button on the
spoke Graph app.

`terraform output entra_admin_consent_urls` is empty when Terraform consent is on. When it is off, the output lists
only delegated apps: `hub-broker`, each `<slug>/broker`, and `<slug>/twenty` when that app exists. Bot, Graph and
mail apps are not listed. Those links fail with `AADSTS500113` (no reply address). Mail send, mailbox write, and
calendar write are scoped by `m365-post-consent.ps1` (step 5), not by an org-wide grant. The upgrade section of the
manifest runbook lists every grant an apply removes or narrows.

Each URL sets `redirect_uri` to `https://login.microsoftonline.com/common/oauth2/nativeclient`, which is also
registered on that app. After **Accept**, the browser lands there with `admin_consent=True` in the address. That
is the signal the click worked. A page on hub Pulse that says "consent granted" would have to be reachable without
signing in, and hub Pulse is behind the sign-in gate.

The operator checks each broker with its client id from `terraform output -json entra_application_client_ids`. The
delegated grant must show `AllPrincipals` with `openid profile email User.Read`:

```bash
sp=$(az ad sp list --filter "appId eq '<client id>'" --query "[0].id" -o tsv) && az rest --url "https://graph.microsoft.com/v1.0/oauth2PermissionGrants?\$filter=clientId eq '$sp'" --query "value[].{type:consentType, scope:scope}" -o table && az rest --url "https://graph.microsoft.com/v1.0/servicePrincipals/$sp/appRoleAssignments" --query "value[].appRoleId" -o tsv
```

The output no longer lists the links that fail. The landing host is Microsoft's reply page, not a hub Pulse page.

### Step 2. DNS delegation

**Person step (parent zone owner)**, right after the `-target=module.registry -target=module.dns` stage (section 3.4).
The operator reads the name servers and sends them:

```bash
terraform output -json dns_name_servers
```

The owner adds one NS record per name server for the subdomain at the parent zone. At Cloudflare or any other DNS
host, that is four records in its console. If the parent zone is in Azure DNS, this is the command the ephemeral
install test runs (`<label>` is `<zone>` without the parent zone, for example `axle` for `axle.example.com`), once per
name server:

```bash
az network dns record-set ns add-record -g <parent zone resource group> -z <parent zone> -n <label> --nsdname <name server>
```

Operator: check before section 5, because certificates are issued by DNS-01 in this zone:

```bash
dig +short NS <zone> @1.1.1.1
```

### Step 3. Teams app packages

**Person step (Teams administrator)**, after the install (section 5.4) for the hub and per spoke in section 6. The
package is built by the Control API from the fleet's `teams-app.yaml` and the bot app id that Terraform wrote to Key
Vault; never zip one by hand. `terraform output -json teams_manifest_inputs` and
`terraform output -json hub_teams_manifest_inputs` show the botId and validDomains each package must carry. The
package must be manifest v1.25 or later with `supportsChannelFeatures: tier1`.

1. Download both the hub package and each spoke's package from one place: hub Pulse → Admin → Integrations → Microsoft Teams
   (signed in as a hub admin: the Admin menu needs the hub realm group `hub-admins`, the section needs
   `featureFlags.integrations`, both rendered by the generator). Hub Pulse lists one Teams tile for the hub and one for
   each spoke on the hub's roster; the downloads are `/api/hub/integrations/teams/package` (hub) and
   `/api/hub/integrations/teams/package?slug=<slug>` (each spoke), called as the signed-in hub admin. Hub Pulse also
   needs `CONTROL_API_TOKEN_PULSE` (`hub-keys.sh` mints it). A spoke's own Pulse (`https://<slug>-pulse.<zone>` → Admin
   → Integrations) also serves that spoke's package to a `pulse-admins` member of the tenant realm (`groupMembers`,
   applied by the install run after that person's first sign-in). The hub package needs a `teams-app.yaml` in the
   fleet's `hub/` directory, and a spoke's needs `spokes/<slug>/teams-app.yaml`.
2. Publish it to the organization's catalog, in Azure Cloud Shell, PowerShell (Manage files → Upload the zip first).
   Use `Set-TeamsApp -AppId <id> -Path <zip>` when the app is already published:

   ```powershell
   Connect-MicrosoftTeams; New-TeamsApp -DistributionMethod organization -Path ./hub-teams.zip | Select-Object Id, DisplayName
   ```

   If `Connect-MicrosoftTeams` asks for a device code and the tenant refuses it (security defaults), use the portal
   path, which does the same: Teams admin center → Teams apps → Manage apps → Upload new app.
3. Install it in the ops team (the team that holds the ops and alerts channels), and from Teams in each private
   channel that should reach it. Then send the operator the team id and the ops and alerts channel ids (section 5.4):

   ```powershell
   $team = Get-Team -DisplayName "<ops team>"; $team.GroupId; Get-TeamChannel -GroupId $team.GroupId | Select-Object DisplayName, Id
   ```

Not yet rehearsed on an Azure hub (2026-10-28): both Tenant A and EC still have this step open. The commands are the
MicrosoftTeams module's documented ones; an issue records the
rehearsal. Full order for the hub: [Spoke Teams and website](spoke-teams-and-website.md) section 3; for a spoke,
section 1, "App Package".

### Step 4. Marketplace offers, Foundry quota, abuse monitoring

**Person step (customer admin)**, filed on day 0 because they have lead times. None blocks the install: day 0 runs on
the bootstrap catalog.

- Quota: request Data Zone Standard tokens-per-minute for each model of the profile, in the installation's region,
  with Microsoft's form <https://aka.ms/oai/stuquotarequest>. The numbers per profile are in section 5.6. When they
  are granted, the operator switches to `foundry_catalog = "profile"` (section 5.6).
- Abuse monitoring: Microsoft's modified abuse monitoring application (the Limited Access form linked from the Azure
  OpenAI "abuse monitoring" page on Microsoft Learn), with the subscription id and the Foundry resource name
  (`ai-<prefix>-<suffix>`). Approval sets `ContentLogging=false` on the resource; it is not a Terraform property. It
  covers Azure OpenAI models, not Claude (PRD Q4).
- Marketplace (only if the customer accepted Claude, PRD D5): accept the Anthropic offer in the subscription and
  record the customer's written acceptance; section 5.6 has the switch. The Claude and Cohere rerank deployments are
  Terraform (`foundry_claude`, `foundry_rerank_enabled`), not portal steps.

### Step 5. `m365-post-consent.ps1`

**Person step (Global Administrator, or the Exchange, SharePoint and Teams administrators together)**, after the full
apply. It applies Exchange RBAC for Applications for the site-forms mail apps (send as the listed mailboxes only)
and for spoke Graph mailbox and calendar write (`graph_mailboxes`), the `Sites.Selected` grants, the Teams
application access policy for meeting transcripts and the transcript API setting.
Read the inputs first: a deployment with no forms mailbox, no Graph mailboxes, no site grant, and no transcripts
has nothing to do, so the step waits until one of those is configured.

```bash
terraform -chdir=terraform/azure/envs/_template output -json m365_post_consent_inputs > m365.json
```

The operator sends `m365.json` (ids only). The admin uploads it and `tools/azure/m365-post-consent.ps1` to Cloud Shell
(PowerShell) and runs:

```powershell
./m365-post-consent.ps1 -InputPath ./m365.json -WhatIf; ./m365-post-consent.ps1 -InputPath ./m365.json; Remove-Item ./m365.json
```

It is idempotent: re-run it after adding a tenant, a mailbox or a site. `-Skip Exchange,SharePoint,Teams` leaves a
section out.

**Email is not part of an install or a cutover.** The spoke email channel
(#964, plan EM00-EM13) is not built, and no install step depends on a
mailbox. Leave every `entra_tenants.<slug>.mail_mailboxes` empty, so `m365_post_consent_inputs` lists no mailboxes and
the mail app stays unscoped, until the email channel and the site-form receiver ship. Then name a real mailbox: an
address such as `contact@` is often a distribution list, and Exchange Application RBAC (`Mail.Send` scoping) needs a
mailbox (decided 2026-10-28 for EC).

### Step 6. GitHub organization

**Person step (org owner)**, on day 0, because the Terraform identities stage names the organization:

1. github.com → your picture → Settings → Organizations → New organization, **Team** plan. Send the org login to the
   operator.
2. Settings → Authentication security → **Require two-factor authentication**.
3. Let Actions open pull requests, at the organization first. The adopt-release pins PR needs it, and a new
   organization refuses it. While the org setting is off, the repository-level call fails with `409 The organization
   does not allow GitHub Actions to create or approve pull requests` (EC, 2026-10-28):

   ```bash
   gh api -X PUT orgs/<org>/actions/permissions/workflow -f default_workflow_permissions=read -F can_approve_pull_request_reviews=true
   ```

4. After section 4.3 creates the fleet repository, the repository-level call. `new-fleet.sh` runs the organization
   call first and then this one, and exits non-zero if a read-back is still `false`. When its token lacks
   `admin:org`, it prints both calls in this order for the owner:

   ```bash
   gh api -X PUT repos/<org>/<fleet>/actions/permissions/workflow -f default_workflow_permissions=read -F can_approve_pull_request_reviews=true
   ```

Check with P10.

### Step 7. A Foundry deployment refused with `715-123420`

**Person step (customer admin)**, only when the `foundry` stage fails with that error (section 3.4 has the operator's
side). On EC the service principal's `text-embedding-3-large` was refused four times; the admin's identical deployment
succeeded at once, and the next three deployments went through from the service principal.

The operator sends one Cloud Shell (Bash) line per refused deployment, the `ADMIN:` lines from section 3.4
(`foundry-quota.py --commands`). The admin runs each exactly as sent, for example:

```bash
az cognitiveservices account deployment create -g rg-<prefix>-platform -n ai-<prefix>-<suffix> --deployment-name text-embedding-3-large --model-format OpenAI --model-name text-embedding-3-large --model-version 1 --sku-name Standard --sku-capacity 350 --version-upgrade-option NoAutoUpgrade
```

### Step 8. Release read token

Anonymous pull is the default. The public distribution registry needs no token, so this step is not part of the
install. Leave `SOURCE_USERNAME` and `SOURCE_PASSWORD` unset, and leave the fleet secrets in section 4.5 unset.

**Person step (customer admin)**, only when the source is a private mirror of that registry. Create a token with
only `read:packages` for the mirror and set the section 4.5 secrets from it. Keep the token off cards and out of chat.

### Step 9. GitHub App clicks

**Person step (org owner)**, in section 4.4: four clicks per App, then **Only select repositories** → `<fleet>`.

### Step 10. The hub conversation check

**Person step (hub admin)**, after the install: section 5.5.

## 3. Terraform

The reference for every module, output and known retry is [Azure foundation](azure-foundation.md) and
`terraform/azure/envs/_template/README.md`. This section is the order. Terraform runs in place in
`terraform/azure/envs/_template` with a git-ignored `terraform.tfvars` and `backend.hcl`; keep copies of both, and of
`fleet-inputs.json` and `install.yaml`, in the installation records outside git.

### 3.1 Sign in as the Terraform identity

`verify-sp.sh` already signed `az` in. In every new shell, one Azure CLI configuration directory per customer, so no
other tenant's sign-in is in reach:

```bash
export AZURE_CONFIG_DIR=~/.azure-<slug>
az login --service-principal -u "$TERRAFORM_CLIENT_ID" --tenant "$TENANT_ID" \
  --certificate ~/.azure-<slug>/sp/<slug>-axle-terraform.pem --allow-no-subscriptions
az account set --subscription "$SUBSCRIPTION_ID"
az account show --query '{user:user.name,type:user.type,tenantId:tenantId,id:id,name:name}' -o json

# Terraform signs in the same way (azurerm and azuread read the same variables).
export ARM_TENANT_ID="$TENANT_ID" ARM_SUBSCRIPTION_ID="$SUBSCRIPTION_ID" ARM_CLIENT_ID="$TERRAFORM_CLIENT_ID"
export ARM_CLIENT_CERTIFICATE_PATH=~/.azure-<slug>/sp/<slug>-axle-terraform.pfx ARM_CLIENT_CERTIFICATE_PASSWORD=
```

`user.type` must be `servicePrincipal`. The ids are in `summary.json` (`appId`, `tenantId`, `subscriptionId`). A person's
session is never used: on Tenant A, continuous access evaluation revoked the user's Graph token mid-install
(`TokenIssuedBeforeRevocationTimestamp`) and every `module.entra` plan failed until a new sign-in.

### 3.2 State account (once, local state)

```bash
cd terraform/azure/envs/_template/bootstrap
cp terraform.example.tfvars terraform.tfvars   # same subscription, tenant, location, name_prefix; allowed_ip_ranges = your IP
terraform init
terraform apply
terraform output -raw backend_hcl > ../backend.hcl
cd ..
```

The account is Entra-only, versioned and locked against deletion. Keep the small bootstrap state with the
installation records.

### 3.3 Variables and init

```bash
cp terraform.example.tfvars terraform.tfvars   # git-ignored; edit
terraform init -backend-config=backend.hcl
```

`make -C terraform test-azure` runs `terraform test` from a copy of this directory that omits `*.tfvars`, so a
customer `terraform.tfvars` in the checkout does not change the test. Leave the file where it is.

The variables the install depends on (all in `terraform/azure/envs/_template/variables.tf`):

| Variable | Set to |
|---|---|
| `profile` | `small` or `standard`; the install answers must name the same profile. This is the plan 7.1 sizing switch, not the central cost standard |
| `cost_profile` | `default` (leave the sizing profile unchanged) or `small`. `small` is the central cost standard ([Azure cost standard](azure-cost-standard.md)). `profile_overrides` still win |
| `profile_overrides` | from `preflight.py`: `system_node_vm_size`, `workload_node_vm_size`, `workload_node_zones` (P3), on `standard` a family quota of 10 is `workload_node_count = 2` plus `workload_extra_pool` (P4, keeps three nodes), `postgres_ha_enabled = false` (P5) |
| `profile_overrides` log knobs | optional. Cost-sensitive installs set `container_insights_interval = "5m"`, `container_insights_cost_preset = "reduced"` (drops Perf and ContainerInventory; keeps container logs and KubeEvents) and `log_daily_quota_gb = 1`. With `cost_profile` left at `default`, unset leaves the shipped rule (1-minute interval, every stream, the sizing profile's cap). `cost_profile = "small"` already selects the reduced preset and a 1 GB/day cap; the interval stays 1 minute unless this override sets it. Perf charts are lost, and ingestion stops for the day at the cap. Foundation, "Log Analytics ingestion" |
| `zone_name`, `auth_hostname`, `hub_hostname` | `<zone>`, `auth.<zone>`, `hub.<zone>` (Entra redirect URIs are registered with these) |
| `tenant_slugs`, `tenant_module_names`, `mcp_servers` | the spokes; the module chart names they use (`planka`, `twenty`, `akaunting`, `docs`, `rag-api`, `site`, ...); the platform MCP servers |
| `mcp_server_tenants` | MCP server -> the spokes it serves, without `hub` (every server serves the hub). At install, `planka = [<every tenant with the planka module>]` and the same for every module server a tenant runs (EC: `akaunting`, `planka`). `tools/fleet/new-fleet.py` prints the map when a tenant's modules need a grant it lacks |
| `control_api_cost_reader_enabled`, `control_api_cost_reader_scope` | Opt-in, default off. `true` plus an ARM scope (`/subscriptions/<id>` or `/subscriptions/<id>/resourceGroups/<rg>`) grants the `control-api` identity the read-only built-in `Cost Management Reader` role that the HubPulse Cloud Spend tab (`/spend`, `GET /api/fleet/cloud-cost`) needs. It is an access change: plan, review and apply it like any role assignment |
| `control_api_power_reader_enabled`, `control_api_power_reader_scope` | Opt-in, default off. `true` plus the subscription scope grants the `control-api` identity the custom read role `axle-<prefix>-cloud-power-reader` for [Cloud power inventory](cloud-power-inventory.md). List and power-state read only. No stop or start. Use the subscription scope |
| `hibernation` | Opt-in, default `enabled = false`. Deploys `terraform/azure/modules/hibernation` (out-of-cluster Logic App runner, optional multi-day weekly `schedule` with `stop_days`/`start_days` and Windows `time_zone`, daily `keep_paused` check). Outputs `hibernation_workflow_id` and `hibernation_workflow_name` feed `controlApi.cloudPower.runnerWorkflowId` and `controlApi.cloudPower.runnerWorkflowName` ([Azure foundation](azure-foundation.md), "Hibernation and governed pause/resume") |
| `entra_tenants` | per spoke: hostname, Teams bot, Twenty sign-in, mail mailboxes, SharePoint sites, sign-in groups |
| `entra_group_assignment_enabled` | `false` without Entra ID P1 (P8): hub admins are assigned to the sign-in app one by one |
| `entra_display_name_prefix` | `"Axle Azure"` when the tenant already holds `Axle ...` apps (P9) |
| `hub_admin_members`, `aks_admin_members` | object ids of the people (or groups) who become `axle-hub-admins` and `axle-aks-admins` (cluster-admin). People only: the operator seat's read access is `cluster_readers` |
| `cluster_readers` | `{ "operator-seat" = "<servicePrincipalObjectId>" }`: read-only cluster access for the seat from day 0 (section 3.7) |
| `github_repository_owner`, `fleet_repository` | `<org>` and `<fleet>` (person step 6 first): creates the identities `installer` and `release-importer` the workflows sign in as |
| `content_publisher_repositories` | `<slug>-content` repositories, when the customer publishes sites or docs (section 4.3) |
| `github_subject_prefixes` | empty on the first apply; filled in section 4.3 |
| `operator_ip_ranges` | your public IP (P13). Not the workflows' runners: they open the firewalls for themselves (section 5.1). Optional `key_vault_ip_ranges`, `storage_ip_ranges`, `registry_ip_ranges` and `foundry_ip_ranges` override that shared list per service. Leave them unset to keep today's plan. When adopting an existing hub, copy each service's live IP rules into the matching list (`terraform/azure/envs/_template/README.md`, "Adopting an existing hub") |
| `api_server_authorized_ip_ranges` | your public IP. The install workflow adds its runner's /32 for the run and removes it (custom role `axle-<prefix>-installer-aks-access`: cluster read/write, assign on its identities, join on its nodes subnet and egress IPs and the Log Analytics workspace keys, the linked-access checks of a cluster update) |
| `foundry_catalog` | `"bootstrap"` on a new subscription (section 5.6). `foundry_capacity_overrides`, `foundry_rerank_enabled`, `foundry_claude`, `foundry_role_overrides` stay unset on day 0; `foundry_deployments` replaces the catalog entirely |
| `budget_amount`, `budget_emails` | `budget_amount = null` when the paste created `<slug>-axle-monthly` (otherwise the subscription gets two budgets, as EC did) |

Use chart module names in `tenant_module_names`: each spoke module's identity is `spoke-<slug>/module-<name>`, and the
generator refuses a module whose identity binding is missing.

### 3.4 Staged applies

The same stages, in the same order, as the ephemeral install test (`-target` pulls in dependencies; the README
explains the order). Apply each from a saved plan whose change list you read first; on a new subscription every stage
plans adds only:

```bash
terraform apply -target=module.subscription -target=module.observability -target=module.network
terraform apply -target=module.keyvault -target=module.storage
terraform apply -target=module.postgres -target=module.mysql
terraform apply -target=module.aks -target=module.edge
terraform apply -target=module.registry -target=module.dns
# Before the identities stage, create the empty fleet and content repositories and paste the
# printed github_subject_prefixes (section 4.3, tools/fleet/new-repos.sh). The first identities
# apply then carries the final subjects.
terraform apply -target=module.identities
terraform apply -target=module.entra
terraform plan -target=module.foundry -out foundry.tfplan        # quota preflight before the foundry stage:
terraform show -json foundry.tfplan > foundry-plan.json
python3 "$(git rev-parse --show-toplevel)/tools/azure/foundry-quota.py" --plan foundry-plan.json
terraform apply foundry.tfplan
terraform apply
terraform plan -detailed-exitcode                # must exit 0: no changes
```

Person step 2 (DNS delegation) goes right after the `registry` + `dns` stage. Person step 5 comes after the full
apply.

Measured per stage (minutes; Tenant A re-apply on `small`, EC first apply on `standard`): subscription 3 / 3,
keyvault + storage 10 / 6, postgres + mysql 7 / 7, aks + edge 8 / 9, registry + dns 1 / 1, identities 6 / 5, entra 5 / 1,
foundry 1 / 4, full apply under 1 / under 1. About 50 minutes in total.

**When the `foundry` stage fails with `715-123420`** (person step 7). Re-plan the stage, which now knows the account,
and print the customer admin's commands and your import lines for the deployments still to create:

```bash
terraform plan -target=module.foundry -out foundry.tfplan && terraform show -json foundry.tfplan > foundry-plan.json
python3 "$(git rev-parse --show-toplevel)/tools/azure/foundry-quota.py" --plan foundry-plan.json --commands
```

Each create is an `ADMIN:` line (the same name, model, SKU and capacity, plus `--version-upgrade-option` and
`--rai-policy-name` when the plan sets one, so the import shows no change) and the matching `IMPORT:` line. Send
only the `ADMIN:` lines for the refused deployments (the error names them). When the admin reports success, run
the matching `IMPORT:` lines. Never recreate the deployment. Then continue with the full apply.

Retries that are expected, not failures:

- A 403 writing a Key Vault secret right after the vaults were created: RBAC propagation; re-run the stage.
- `foundry-quota.py` FAIL: a planned model has no quota in the region. Stay on (or go back to)
  `foundry_catalog = "bootstrap"` (section 5.6).
- A conflict creating Foundry deployments, the Foundry project or GitHub federated credentials: Azure serialises
  them per parent; re-run, or run that stage with `-parallelism=1`. Since
  #1128 the project waits for the deployments.
- `MultiAzHaIsOfferRestricted` in the postgres stage: P5 was skipped; set `postgres_ha_enabled = false` and re-run.
- The state upload at the end of an apply fails on a flaky network (`HTTP response was nil; connection may have been
  reset`). The resources exist; push the state Terraform saved locally, then plan again:
  `terraform state push errored.tfstate`.
- On `standard` from outside the VNet: keep `profile_overrides.public_network_access_enabled = true` until applies
  run from inside the VNet.

### 3.5 Outputs for the fleet

```bash
terraform output -json > ../fleet-inputs.json   # never commit it
```

`fleet-inputs.json` is the generator's input. It holds ids, names and CA bundles, no credential, but keep it out of
git anyway. Every output and the fleet value it becomes: [fleet-template/README.md](../../fleet-template/README.md)
"Inputs". Write it again after every apply that changes an output, then re-render (section 5.4, step 3).

### 3.6 After the apply

- Converge: `terraform plan -detailed-exitcode` exits 0. Both installs reached it after the fixes in #1058 and #1069; a
  plan that still proposes a change is a defect to file, not a step to work around.
- Microsoft limits you met: write each one (quota, zones, HA) into the installation records, so the next apply
  starts from the same `profile_overrides`.

### 3.7 Seat access

The operator seat diagnoses an install from day 0 without cluster-admin. AKS runs Azure RBAC for Kubernetes
authorization, so read access is a role on the cluster. `cluster_readers` (Terraform, from
#1133) gives each named principal the custom role
`axle-<prefix>-cluster-reader`, which reads every Kubernetes object, Argo CD Applications and pod logs included, but not
Secrets, and cannot exec, port-forward or write. It also gives Cluster User, which lists the Entra kubeconfig. Why: on
EC (C1 REPORT 9) the install's last wait timed out with four Applications unhealthy, and the seat, signed in as the
Terraform identity, got `Forbidden` on `applications.argoproj.io`. The only quick fix was adding the service principal
to `aks_admin_members`, which makes it cluster-admin.

1. Set it in `terraform.tfvars` before the identities stage. The value is `servicePrincipalObjectId` from the paste's
   summary:

   ```hcl
   cluster_readers = { "operator-seat" = "<servicePrincipalObjectId>" }
   ```

2. The identities stage applies it. To add it to a running installation:

   ```bash
   terraform plan -target=module.identities -out seat.tfplan && terraform apply seat.tfplan
   ```

3. Sign in and check. Use `$(terraform output -raw get_credentials_command)`, then the conversion that makes kubectl
   use the `az` sign-in:

   ```bash
   eval "$(terraform output -raw get_credentials_command)" && kubelogin convert-kubeconfig -l azurecli && kubectl auth can-i get applications.argoproj.io -A && ! kubectl auth can-i get secrets -A
   ```

   Expected output: `yes`, then `no`. Diagnosis then works as on any cluster: `kubectl -n argocd get applications.argoproj.io`,
   `kubectl -n <namespace> describe`, `kubectl -n <namespace> logs`, `kubectl get events -A`.
4. Remove it when the customer withdraws the seat, or at hand-over. Delete the entry from `terraform.tfvars`, then:

   ```bash
   terraform plan -target=module.identities -out seat-off.tfplan && terraform apply seat-off.tfplan
   ```

   The plan destroys exactly two role assignments per entry, plus the role definition with the last entry.

An installation that used the earlier workaround (EC: `tenant-d-axle-terraform` in `aks_admin_members`) swaps it in one
change. Add the `cluster_readers` entry, remove the service principal from `aks_admin_members`, then apply
`-target=module.identities -target=module.entra` from one reviewed saved plan. The plan adds two assignments (and the
role) and changes `axle-aks-admins` in place.

Not covered by the reader role: conformance and the install steps, which create scratch namespaces, Jobs and Secrets.
They run in the install workflow (section 5.2) as `installer`, never from the seat.

## 4. The fleet repository

### 4.1 Import the release and write the pins

Pick an immutable release, never `main`: `main` moves with every build, and the workflow's later import would not
match the pins. Until the first `v*` tag, a release is `0.0.0-dev.<timestamp>`. The dry run names the version and the
commit `main` points to now. Check out that commit in the Axle checkout, so the generator, the tools and
`terraform/azure` all come from the release.

Anonymous pull is the default. `tools/release/import-release.sh --public` reads the allowlisted public manifest
(`public-releases`) from `ghcr.io/brightwire-ai/axle` when `AXLE_DIST_REGISTRY` is unset and ignores ambient registry
credentials. Leave `SOURCE_USERNAME` and `SOURCE_PASSWORD` unset. Set them only when `--from` (or
`AXLE_DIST_REGISTRY`) names a private mirror (or `--deployment <id>` reads a private per-deployment manifest), and only
through the environment, never as a flag or in a file.

```bash
tools/release/import-release.sh --public --dry-run main <acr> 2>&1 | grep -m1 '^release main'
```

The generator needs the release's pins with this installation's registry. On a workstation with a reliable network,
import and write them, as an identity with `AcrPush` (the Terraform identity is Owner):

```bash
az acr login --name <acr name>
tools/release/import-release.sh --public <release> <acr> --pins release.pins.yaml --tenants "<tenant slugs>"
```

On a workstation whose network resets large uploads (both seats, 2026-10-26: "bad record mac", connection resets on
48-64 MB layers), verify at the source and write the pins without copying. The install workflow does the copy (it
imports again anyway):

```bash
tools/release/import-release.sh --public --pins-only <release> <acr> --pins release.pins.yaml --tenants "<tenant slugs>"
```

`import-release.sh` verifies the signed release manifest with `keys/brightwire-release.pub`, copies every image, chart
and shared pack (`hub`, `hub-customer`, `spoke-base`) by digest into `<acr>/axle/`, verifies each again there and writes the pins. A
tenant pack (`packs/tenants/<slug>`) is copied only for a slug in `--tenants` (the `install.yaml` tenants; the fleet's
`import.sh` and `adopt.sh` pass `.axle-fleet.yaml` `generated.tenants`); every other customer's pack is listed as
`skipped`. Nothing is ever deleted from the ACR. A re-run copies nothing that is already there. `--from <registry>` (or `AXLE_DIST_REGISTRY`) names another distribution registry. The target can use an ACR access token.
A private mirror adds `SOURCE_USERNAME` and `SOURCE_PASSWORD` to that command:

```bash
SOURCE_USERNAME=<registry user> SOURCE_PASSWORD=<read-only token> \
TARGET_USERNAME=00000000-0000-0000-0000-000000000000 \
TARGET_PASSWORD="$(az acr login --name <acr name> --expose-token --query accessToken -o tsv)" \
  tools/release/import-release.sh <release> <acr> --pins release.pins.yaml --tenants "<tenant slugs>"
```

### 4.2 Install answers

`install.yaml` holds what Terraform cannot know (schema `schemas/fleet-install-answers.v1.json`). A first install
starts without Teams, because the hub's channel ids exist only after the hub bot is in a team (section 5.4):

```yaml
schemaVersion: 1
github:
  org: example-org
  fleetRepo: example-fleet
profile: small                # equal to the Terraform profile
release: 0.0.0-dev.20261028134025   # the immutable release of 4.1
admin:
  group: hub-admins
  emails: [it-admin@example.com]
acme:
  email: it-admin@example.com
chat:
  provider: none              # teams after section 5.4
canary: example-tenant
tenants:
  - slug: example-tenant
    displayName: Example Tenant
    modules: [planka, twenty, rag-api, docs]
    teams: true
    monthlyUsd: 300
runners:
  controller: false           # true turns the runner controller on (runners_list). Omitted is the same as false.
hubPack:                      # the hub pack's {KEY} placeholders; optional
  operator: Example Operator  # HUB_OPERATOR (default: github.org)
  axleRepo: example-vendor/axle
  packsRepo: example-vendor/agent-packs
  docsRepo: example-vendor/axle-docs
```

`axleRepo`, `packsRepo` and `docsRepo` above are `example-vendor/...` placeholders. `hubPack.packsRepo` only fills the
`PACKS_REPO` text placeholder in hub seat files (`hub/agents-values.yaml` `pack.placeholders`); it does not configure
where pack OCI images are pulled or imported from. Generic pack source is public under
[`packs/`](../../packs/README.md) (`packs/spoke-base`, `packs/hub`, `packs/hub-customer`, `packs/departments`), while
signed generic pack OCI publication from the release workflow is still pending (#433; `packs/hub` and
`packs/spoke-base` are allowlisted in `tools/release/public-allowlist.txt`). On the public install path, keep the
`example-vendor/...` placeholders until signed public pack publication is wired (#433); do not fetch generic packs from
a private repository (a missing generic pack fails the [launch test](../install/launch-test.md)). Private tenant packs
stay outside this repository and outside `public-releases`; see [Tenant packs](#64-tenant-packs) (following that
section does not require changing `hubPack.packsRepo`).

`admin.group` is the Keycloak group Entra `axle-hub-admins` maps into (default `hub-admins`). The generator writes
`controlApi.operator` from it: hub realm, audiences `mcp-axle` and `control-api`, that group as `hub-admin`, MFA claim
check off. It also writes read-only Axle MCP hub chat (when the provider is Teams) and runners (`allowWrites: false`).
Optional `admin.hubSecondFactor` (`mfa` or `otp`) asks the hub for that second factor after Entra returns; omitted or
`none` writes nothing. Existing sessions stay signed in until the next sign-in. Confirm a second hub admin or another
recovery path before enabling. Rollback is to remove the answer and regenerate. See
[Hub admin second factor](hub-admin-mfa.md).
`runners.controller` is the choice the install has to make: false leaves `runners.enabled` false, and `runners_list`
returns 503 until you set it true and re-render. Create stays off until `hubRunners.allowWrites` is set. The mention
queue stays off; it is Mattermost-only and the chart refuses to render it on a Teams hub.

`hubPack` fills the hub pack's placeholders in each seat's SOUL, AGENTS, IDENTITY and MEMORY files
(`hub/agents-values.yaml` `pack.placeholders`). The generator fills some of them without it: `FLEET_REPO` is
`<org>/<fleetRepo>`, `HUB_CHAT_URL` is the Teams ops channel, and `PACKS_REPO` falls back to
`<org>/<github.packsRepo>`. A key that nothing names stays as a literal `{KEY}` in the seat's files. compose-config
fills placeholders only when it first seeds a seat, so set `hubPack` before the hub's first boot.

The model roles come from Terraform (`foundry_roles`), so the answers name no model. `llm.default` and
`llm.embedding` exist only for a Terraform root older than A10.

`auth` and `hub` come from the Terraform `auth_hostname` and `hub_hostname` (normally `auth.<zone>` and
`hub.<zone>`); `hostnames.auth` and `hostnames.hub`, if set, must equal them. The others default to `argocd.<zone>`,
`boards.<zone>`, `mcp.<zone>` and, for hub Pulse, `hub-pulse.<zone>` (not `pulse.<zone>`, which returns 404).
`hub.<zone>` is the hub gateway (the Teams bot endpoint `/api/messages`), not a page to sign in to. A spoke serves
`<slug>.<zone>` (its gateway), `<slug>-pulse.<zone>` and `<slug>-<module>.<zone>` for each module (for example
`tenant-d-crm.<zone>`). The rendered values are the record: `hostname` in `hub/pulse-values.yaml`,
`hub/values.yaml` and `spokes/<slug>/`.

### 4.3 Generate and create the repository

Create the repositories once the GitHub organization exists and **before** the identities stage, so
`github_subject_prefixes` is final in that one apply. `new-repos.sh` creates each one private and empty, sets
its OIDC claim keys (fleet: repo, context, job_workflow_ref; content: repo) and the Actions pull-request
permission, and prints the tfvars:

```bash
tools/fleet/new-repos.sh <org> --fleet <fleet> --content <slug>-content
```

Paste the printed block into `terraform.tfvars`, then apply identities (section 3.4). An existing repository is
refused unless `--adopt`, which does not rewrite it and only sets the OIDC template and the Actions permission.
`--dry-run` prints the `gh` commands.

Then render into the empty fleet repository:

```bash
tools/fleet/new-fleet.sh <org>/<fleet> --existing --inputs ../fleet-inputs.json --answers install.yaml --release <release> \
  --pins release.pins.yaml
```

`--existing` pushes the rendered commit. Without it, `new-fleet.sh` creates the repository itself (the path
below, for an install that applied identities before the repositories existed).

```bash
tools/fleet/new-fleet.sh <org>/<fleet> --inputs ../fleet-inputs.json --answers install.yaml --release <release> \
  --pins release.pins.yaml
```

It renders the repository with `tools/fleet/new-fleet.py`, commits it on `main`, and creates `<org>/<fleet>` as a
private repository. It pushes, sets the repository's OIDC subject template to repo + context + job_workflow_ref (the
claims the `installer` and `release-importer` federated credentials match), and lets the repository's workflows open
pull requests. `--dry-run` renders and prints the `gh` commands without running them. It refuses an existing
repository: re-render an existing fleet with `tools/fleet/new-fleet.py <checkout> ...` instead.

GitHub repositories created after 2026-07-15 issue immutable OIDC subjects: the repository part is
`repo:<org>@<org id>/<repo>@<repo id>`, and federated credentials created before the repository existed do not match
it (the install's `azure/login` fails with `AADSTS700213 ... presented assertion subject`). `new-repos.sh` prints
the prefixes before the identities stage, which is the path that applies identities once. `new-fleet.sh` still
prints the line when it created the repository itself. Add it to `terraform.tfvars`, with the prefix of every
content repository in `content_publisher_repositories`, and apply identities again only in that case:

```bash
gh api repos/<org>/<fleet>/actions/oidc/customization/sub --jq .sub_claim_prefix
```

```hcl
github_subject_prefixes = {
  "<fleet>"        = "repo:<org>@<org id>/<fleet>@<repo id>"
  "<content repo>" = "repo:<org>@<org id>/<content repo>@<repo id>"
}
```

```bash
terraform plan -target=module.identities -out subjects.tfplan && terraform apply subjects.tfplan
```

A content repository (`<slug>-content`, only when the customer publishes sites or docs) is created by
`new-repos.sh` above: private and empty, with the OIDC template `repo` only, because the `content-publisher`
subjects match the `repo` claim. The hand form, when a content repository is added later, is the same:

```bash
gh repo create <org>/<slug>-content --private --add-readme && gh api -X PUT repos/<org>/<slug>-content/actions/oidc/customization/sub -F use_default=false -f 'include_claim_keys[]=repo'
```

A planned change moves both repositories before the first identities apply,
so this second apply goes away.

Check that Actions may open pull requests (`true`). If not, run person step 6's items 3 and 4, in that order. The
repository call returns 409 until the org call has run:

```bash
gh api repos/<org>/<fleet>/actions/permissions/workflow --jq .can_approve_pull_request_reviews
```

What the generator produced (map: [fleet-template/README.md](../../fleet-template/README.md)):

| Path | What |
|---|---|
| `bootstrap/` and `bootstrap/values/` | the Argo CD root app of apps and its value files (platform, Keycloak, LiteLLM, ESO, hub boards) |
| `hub/values.yaml`, `hub/agents-values.yaml`, `hub/pulse-values.yaml` | the hub chart (with the MCP servers and governed-gateway tenants from Terraform), the hub agents and hub Pulse |
| `spokes/<slug>/` | one tenant each: `values.yaml`, `modules.yaml`, `pulse-values.yaml`, `egress-allowlist.yaml` |
| `llm/models.yaml`, `policies/` | the LiteLLM catalog on the Foundry deployments; tool policies, model allowlist, merge classes |
| `versions.yaml`, `roster.yaml` | the release pins (single source) and the rollout order with the canary |
| `.github/workflows/`, `ci/`, `tools/` | the install and adopt-release workflows, the fleet's PR guards, the vendored Axle tools under `tools/axle/` |
| `.axle-fleet.yaml` | template and release versions, the ids the workflows sign in with, the sha256 of the inputs |

What you may edit: every seeded file outside its `# >>> axle-generated: <id>` / `# <<< axle-generated: <id>` blocks.
To change a generated value, change its input (Terraform, `install.yaml`, the release) and re-render; to take a block
over, delete its two marker lines. Template-owned paths (workflows, `ci/`, `tools/`, `docs/NEW_HUB.md`) are rewritten
on every render: change them in Axle's `fleet-template/` instead. `new-fleet.py --check` exits 0 when a re-render
would change nothing.

### 4.4 The two GitHub Apps

The canonical permission and repository-scope contract lives in `schemas/github-deployment-apps.v1.json`.
`tools/customer/github-apps.py` creates both Apps with GitHub's app manifest flow and writes their values into
the vaults itself:

- **Argo CD App** (admin vault `admin--GITHUB-APP-*`, fleet repo only): `contents: read`, `metadata: read`.
- **Control API App** (platform vault `platform--control-api--GITHUB-APP-*`, fleet repo plus optional same-org
  `--content-repo` entries): `contents: write`, `pull_requests: write`, `metadata: read`, `checks: read`,
  `statuses: read`, `issues: read` (`issues: write` is allowed as an optional upgrade when local issue creation
  is enabled), and `actions: write` (for `adopt-release` workflow dispatches and listing runs).

`checks` and `statuses` are read-only. They let a merge see check runs and commit statuses. A missing grant
must not look like a commit with zero checks: the pull read reports `checks.unavailable: permission` and names
`checks`, `statuses`, or both. Merge stays refused. Updating the App registration is not enough. The org owner
accepts the new permissions on the installation (**Only select repositories** stays as it was), and any token
minted before that acceptance is discarded by waiting for it to expire. The tool keeps no client secret, never
prints a value and deletes its files. Two Apps rather than one keep write access off the identity Argo CD holds.

1. Operator, on a workstation that can reach the vaults (an `operator_ip_ranges` address), signed in as the Terraform
   identity. The org owner is usually on another machine. GitHub redirects the owner's browser back to the tool, so
   publish its page on the tailnet over HTTPS. Nothing is exposed to the internet, and the page holds no secret:

   ```bash
   tailscale serve --bg --https=8791 http://127.0.0.1:8791 && tools/customer/github-apps.py <org>/<fleet> --inputs ../fleet-inputs.json --public-url https://<this-machine>.<tailnet>.ts.net:8791
   ```

   Pass repeatable `--content-repo <org>/<repo>` flags if the Control API App should also manage same-org content
   repositories (`argocd` stays strictly fleet-only). Pass `--only argocd` or `--only control-api` to create or
   rotate one App without touching the other.

   When the owner sits at this workstation, drop `tailscale serve` and `--public-url`, and open the printed local
   page. Do not use an SSH tunnel: the redirect must land where the browser is.
2. **Person step (org owner)**: open the `https://` link. For each App, click its button, then **Create GitHub App**,
   then **Install**. The install link asks GitHub for `<org>/<fleet>` only (`target_id` and `repository_ids[]`).
   GitHub still preselects **All repositories**. Choose **Only select repositories** and pick the exact
   repositories listed for that App (`<org>/<fleet>` for Argo CD; `<org>/<fleet>` plus any `--content-repo` entries
   for Control API). The tool does not write the vault secrets while the installation is **All repositories** or any
   wider set (paginating all pages of `/installation/repositories`). The page shows **Configure**
   (`https://github.com/organizations/<org>/settings/installations/<id>`) and refreshes until the selection matches.
3. Operator: when the tool reports both Apps stored, close the tailnet port:

   ```bash
   tailscale serve --https=8791 off
   ```

4. **Check** (drift verification against `schemas/github-deployment-apps.v1.json`). The command starts no HTTP
   server, writes no vault secrets, confirms `GET /app` matches the stored App ID, briefly mints and immediately
   revokes (`DELETE /installation/token`) an ephemeral installation token solely to paginate
   `/installation/repositories`, never prints PEMs or tokens, verifies exact granted permissions and repository sets,
   and exits `0` only when clean (`1` on drift with direct GitHub settings links):

   ```bash
   tools/customer/github-apps.py <org>/<fleet> --inputs ../fleet-inputs.json --check
   ```

   Add repeatable `--content-repo <org>/<repo>` flags matching your deployment, `--only argocd|control-api` to
   check one App, or `--json` for structured output.

   GitHub has no API that narrows an installation. If `--check` reports `repository_selection: all` or extra/missing
   repositories, open the printed **fix installation** link, choose **Only select repositories**, pick the exact set,
   and save. If it reports missing or forbidden permissions, open the printed **fix permissions** link and accept the
   updated permissions on the installation.

If a vault write fails with `AADSTS50173` or a 403, the signed-in session expired or the workstation's address
changed. Sign in again and keep the tool running: it retries, and nothing has to be redone (Tenant A deviation 22).

By hand instead (no manifest tool): create each App in Organization settings → Developer settings → GitHub Apps with
the permissions above, no webhook, then write the values from files, never from the command line:

```bash
vault=$(terraform -chdir=terraform/azure/envs/_template output -raw admin_key_vault_name)
az keyvault secret set --vault-name "$vault" --name admin--GITHUB-APP-ID --file app-id.txt
az keyvault secret set --vault-name "$vault" --name admin--GITHUB-APP-INSTALL-ID --file install-id.txt
az keyvault secret set --vault-name "$vault" --name admin--GITHUB-APP-PRIVATE-KEY --file app-private-key.pem
```

```bash
pvault=$(terraform -chdir=terraform/azure/envs/_template output -raw platform_key_vault_name)
az keyvault secret set --vault-name "$pvault" --name platform--control-api--GITHUB-APP-ID --file capi-app-id.txt --tags axle-name=platform--control-api--GITHUB_APP_ID
az keyvault secret set --vault-name "$pvault" --name platform--control-api--GITHUB-APP-INSTALL-ID --file capi-install-id.txt --tags axle-name=platform--control-api--GITHUB_APP_INSTALL_ID
az keyvault secret set --vault-name "$pvault" --name platform--control-api--GITHUB-APP-PRIVATE-KEY --file capi-private-key.pem --tags axle-name=platform--control-api--GITHUB_APP_PRIVATE_KEY
```

Delete the six files afterwards. The generated hub values turn the Control API's App on (`controlApi.fleet`,
repository `<org>/<fleet>`); the install's `secrets.sh` step stops with "the Control API's GitHub App is missing" until
all three exist.

#### Migrating an existing deployment (non-destructive)

See [`ADR-021`](../adr/ADR-021-deployment-github-apps-and-onboarding.md) for the settled two-App model and
canonical contract rationale. This section is the canonical operational checklist for bringing an existing
deployment into compliance without downtime or deleting existing vault secrets:

1. **Inventory drift and repository consumers (read-only):**
   - Run `--check` against the deployment's fleet repo (plus any repeatable `--content-repo <org>/<repo>` flags
     currently configured for `control-api`):

     ```bash
     tools/customer/github-apps.py <org>/<fleet> --inputs ../fleet-inputs.json --check
     ```

   - Before narrowing `repository_selection: all`, audit **every repository** currently accessed through this
     installation by Control API, MCP callers, `agent_git_token`, `workflow-token`, and any other automation.
     Confirm each legitimate same-org content repository is registered via `--content-repo` (and
     `controlApi.githubDeploymentApp.contentRepos` if Hub Pulse drift checking is enabled), and migrate or
     re-point any caller touching repositories outside `<org>/<fleet>` and declared content repos.
2. **Remediate permission and event drift on both Apps:** using the printed **fix permissions** links from
   `--check`, reconcile each App registration against `schemas/github-deployment-apps.v1.json`:
   - **`argocd`:** ensure `contents: read` and `metadata: read` only.
   - **`control-api`:** ensure all seven required grants (`contents: write`, `pull_requests: write`,
     `metadata: read`, `checks: read`, `statuses: read`, `issues: read`, and `actions: write`). Leave
     `issues: write` disabled unless local issue creation is enabled; otherwise require only `issues: read`.
   - **Forbidden permissions and events (both Apps):** remove any forbidden permission (`administration`,
     `secrets`, `workflows`, `members`, `organization_secrets`, `organization_administration`) and any
     unexpected event subscription (default `[]`; `control-api` allows `issues`, `issue_comment`, and
     `pull_request` only when webhooks are enabled).
   - After editing either App registration, **accept the updated permissions on the installation** (GitHub
     does not apply new grants until accepted).
3. **Narrow repository scope (after step 1 consumer sign-off):** if `--check` reports
   `repository_selection: all` or extra/missing repositories, open the printed **fix installation** link,
   switch to **Only select repositories**, select `<org>/<fleet>` (fleet-only for `argocd`; `<org>/<fleet>`
   plus every confirmed same-org content repo for `control-api`), and save.
4. **Optional Hub Pulse UI opt-in:** to enable `/admin/github` live drift checks, one-click manifest creation,
   and Enterprise IT copy-paste/import onboarding (default off; private keys are never stored in Postgres), set
   `controlApi.githubDeploymentApp.enabled: true` (and optional `controlApi.githubDeploymentApp.contentRepos`)
   in the hub fleet values and reconcile.
5. **Verify cutover:** re-run `tools/customer/github-apps.py <org>/<fleet> --inputs ../fleet-inputs.json --check`
   (with the same `--content-repo` flags) and confirm exit `0`. Wait for any pre-acceptance cached installation
   tokens to expire before re-testing a previously blocked workflow dispatch or pull check read. (Central
   platform maintenance App consolidation is tracked separately on the platform org; customer orgs never
   install the central `axle-maintainer` App.)

### 4.5 Repository secrets

Anonymous pull is the default. The `install` and `adopt-release` workflows read `AXLE_DIST_USERNAME` and
`AXLE_DIST_TOKEN` only when the source is a private mirror (step 8). Leave them unset for the public registry
`ghcr.io/brightwire-ai/axle`. The command below is that private-mirror case. The second command prompts for the
value, so it never reaches the shell history:

```bash
gh secret set AXLE_DIST_USERNAME --repo <org>/<fleet> --body <github user> && gh secret set AXLE_DIST_TOKEN --repo <org>/<fleet>
```

Leave both unset for a public registry. Optional repository variable `AXLE_DIST_REGISTRY` overrides the release
source. Setting repository variable `AXLE_TESTBED` to `true` opts the fleet into scheduled weekday `main` adoption
(section 7).

## 5. The install workflow

### 5.1 Run it

In `<org>/<fleet>`: Actions → install → Run workflow on `main` (empty input = the whole conformance install profile),
or:

```bash
gh workflow run install.yml --repo <org>/<fleet> --ref main
```

It signs in as `installer` through GitHub OIDC (no stored Azure credential) and runs, in order, the scripts of
`fleet-template/tools/install/`. Measured on Tenant A: the green run on a converged cluster (run 40582255534, 16 min 11 s),
and the first run on the re-applied, empty cluster (run 40721415006, 2026-10-28):

| Step | Script | Converged | Fresh cluster |
|---|---|---:|---:|
| the runner's address on the vault and registry firewalls and the AKS API allowlist (removed again as the last step, also on failure) | `access.sh open` | 2 min 03 s | 2 min 32 s |
| kubeconfig, cluster-admin check | `credentials.sh` | 48 s | 10 s |
| import the release, check the pins | `import.sh` | 5 min 32 s | 4-9 min |
| platform secrets (random ones minted if absent) | `secrets.sh` | 43 s | 34 s |
| Argo CD, repository Secrets, root Application | `argocd.sh`, `repo-secrets.sh`, `root.sh` | 19 s | 15 s |
| wait for the platform wave | `wait.sh platform` | 19 s | 16 s (EC: 8 min) |
| CoreDNS split horizon, platform database roles | `coredns.sh`, `platform-sql.sh` | 3 s | 29 s |
| the Control API's LiteLLM keys, once llm-proxy runs | `litellm-keys.sh` | 4 s | 5 min 03 s |
| wait for hub, Keycloak, LiteLLM | `wait.sh core` | 9 s | 9 s |
| model probe gate: every catalog entry answers on Foundry | `models.sh` | 19 s | 21 s |
| hub agents' credentials | `hub-keys.sh` | 7 s | 6 s |
| tenants: secrets, LiteLLM keys, Control API token, database roles | `tenants.sh` | 3 s | 44 s |
| Argo CD Keycloak client secret | `argocd-oidc.sh` | 2 s | 16 s |
| wait for every Application | `wait.sh all` | 29 s | 2 min 42 s |
| conformance | `conformance.sh` | 3 min 13 s | 2 min 24 s (FAIL, section 8) |
| commit the report | `commit-report.sh` | seconds | seconds |
| remove the runner's access | `access.sh close` | 1 min 45 s | 2 min 21 s |

The job times out at 120 minutes. Every step is idempotent and records one-time actions in ConfigMap
`argocd/axle-install-state`, so the recovery for a failed step is: fix the cause, run the workflow again. The waits
already handle what forced hand steps on Tenant A. They wait for Applications that do not exist yet, wait through a
transient Degraded on a new cluster, end an Argo operation stuck on a superseded revision, and sync once an
Application whose last sync or hook failed (#1075, #1099, #1109, #1130).

The workflow refuses to run when `.axle-fleet.yaml` has no installer client id (Terraform `fleet_repository` was not
set: set it, apply, re-render). The `secrets.sh` step stops when a Terraform-owned secret is missing (finish
`terraform apply`), when the Control API's GitHub App is missing (section 4.4), or when a chart reads a secret nothing
classifies; its table is in the job summary.

When a run fails and the job log does not name the cause, diagnose from the seat with the reader role (section 3.7):

```bash
kubectl -n argocd get applications.argoproj.io && kubectl get externalsecrets.external-secrets.io -A | grep -v 'SecretSynced' && kubectl get events -A --field-selector type=Warning --sort-by=.lastTimestamp | tail -30
```

### 5.2 Read the conformance report

The run summary carries `report.md`, and the same report is committed as `docs/install/<date>-<run>-<attempt>.md` (or
proposed as a pull request when `main` is protected). One row per check:

- PASS: proven.
- SKIP: not run, with the reason. The expected SKIPs on an install are `operator-principal`'s live probe and
  `hub-conversation` (both need a person's token; section 5.5). The values half of `operator-principal` still runs
  and FAILs the install when `controlApi.operator` is missing. Tenant A's green report, from before that check: PASS 13,
  FAIL 0, SKIP 1.
- FAIL: the evidence is under the table. The workflow run fails when any check FAILed.

What each check proves and what it needs: [tools/conformance/README.md](../../tools/conformance/README.md). To re-run
some checks, start the workflow with their names in the input. The install steps before it change nothing on a
healthy hub:

```bash
gh workflow run install.yml --repo <org>/<fleet> --ref main -f conformance_checks="edge-certificates keycloak-brokering"
```

### Verify the Axle MCP

Conformance `axle-mcp` only proves the OAuth metadata and the unsigned-call 401. A generated hub can
pass that and still fail most read tools. `axle-mcp-reads` calls each advertised read tool once and
records misses as notes. It does not fail the install. Run it with a hub-admin token when you want
the list:

```bash
AXLE_OPERATOR_TOKEN=<mcp-axle access token> python3 tools/axle/tools/conformance/run.py \
  --provider azure --fleet . --report /tmp/conformance --check axle-mcp-reads
```

The same call from the hub admin VM is `axle-mcp-verify.py` (hub admin VM section 5).
It skips write tools, including `repos_issue_create`. `tenants_podLogs` and `diagnostics_logs` take
`tail` (the same number as `tailLines`).

### Hub Team site (SharePoint)

Teams channel access does not grant SharePoint tools. Decide this during installation, before the conformance report is treated as complete.

`entra_tenants` in `terraform/azure/envs/_template` is a map of spoke slugs. It grants `sharepoint_sites` on each spoke's Graph app. It does not provision the hub's own Team site, and a hub must not copy a spoke's client id, secret, or site grant. The hub connector uses its own app, `Sites.Selected`, and a site grant of `read` or `write` on that one site. Those rows are the hub SharePoint section of [Entra permissions manifest](entra-consent-manifest.md), not a spoke Graph role. Vault names are the hub prefix `int--sharepoint--hub--*` (on Azure the key segment is dashed, tagged `axle-name` with the logical name). Bootstrap administration that creates the app and the site grant is separate from the connector's runtime permissions.

When `mcp.servers.sharepoint.tenants` includes `hub`, the chart labels those ExternalSecrets `axle.dev/credential-required: "true"`. `secrets-synced` fails a Ready=True / SecretDeleted result on that label. The same reason on an optional integration is a note, "credential absent, integration not proven", not a pass. A green Argo application, tool discovery, or a generic chat reply is not document-access acceptance.

Acceptance, after the secrets exist and the kubelet has projected the files:

1. A persona-bound signed call lists the hub Team site's document libraries.
2. The same call against a site outside the allowlist is refused.
3. Write acceptance, only where write was approved, is a separate disposable create, read, update, and delete in an agreed folder. A successful read is not write acceptance.
4. Record the fleet commit, image digest, and UTC time. Do not record message bodies, documents, or tokens.

`onBehalfOf` on `POST /api/tenants/<slug>/verify-turns` and `POST /api/conversations` is the person's display name (`Casey`), not an email. An email is `400` `person must be a display name`. Omission is `missing_person`. The maintained contract is [spoke verification](../skills/hub-agent/spoke-verification/SKILL.md). A delegated SharePoint policy may allow `list_sites` and `list_drives` while `sharepoint_status` stays off the hub-agent allowlist. Exercise the tool the policy allows. Do not widen the allowlist to turn that denial into a pass.

The customer repair of an existing hub stays in that installation's fleet. This runbook is the platform check.
The opt-in Azure `small` cost profile is an issue.
Human Planka writes and standing projects are an issue.
Seeding an install board is #1483. None of those are
this table.

| Tool family | Setting | Expected answer |
|---|---|---|
| `repos_*` reads | `controlApi.repos.allowlist` includes the fleet repo. The generator also adds `<org>/<slug>-content`. The GitHub App still has to be installed on a repo before a read of it succeeds | 200 for the fleet repo. Empty allowlist is 503 `repository access is not configured` |
| `repos_issue_create`, `repos_issues`, `repos_issue` on `axle` | `controlApi.repos.issueFrom` and, on a customer edge, `platformHubUrl`. Not derived. See hub admin VM section 6a | a customer edge without `platformHubUrl` cannot file on the platform repo |
| `tenants_projects`, `fleet_projects` | `controlApi.sweep.tenants` with `mode: report` for `hub` and each spoke. Report mode does not comment, move a card, or wake a persona | 200. Missing sweep is 503 `sweep not configured` |
| `hub_memory_search`, `hub_memory_note` | `controlApi.hubMemory.enabled: true` queues notes. The palace stays `unavailable` until the hub gateway runs MemPalace over HTTP | search returns `palace: "unavailable"` and still lists queued notes. That is the expected answer before the palace step below |
| `tenants_site_review` and inventory / compare | `runners.tenantContentRepos.<slug>: <org>/<slug>-content`, rendered even when `runners.enabled` is false. Terraform grants the Control API identity Storage Blob Data Reader on `<slug>-docs` | 200, or a GitHub 404 when that content repo does not exist yet. `no content repository` means the map is missing. 500 `AuthorizationPermissionMismatch` means the blob role is missing |
| `planka_*` | hub boards synced, and `int--planka--hub--API_KEY` copied from the main persona key. [Hub Planka](axle-mcp-hub-planka.md) "Generated hub: the tenant key" | `planka_status` or `planka_list_projects` returns the hub's projects. `tenant key for 'hub' is not configured` means the copy has not run |
| `operator_policy` | `policies/hub-admin.yaml` `chat_provider` matches the hub (`teams` on a Teams hub) and `hub_admin_principal` is a real admin email. The generator replaces those two template placeholders. `identity.assistant_principal` is deprecated and omitted by default (service-client hubs authenticate pollers as `axle-responder-<harness>`, HK-D7 v0.3 / HK-D8); its absence is never a blocker | the tool returns the file. Mattermost on a Teams hub means the placeholder was not replaced |
| `cloud_cost_report` | pass `provider=azure`. The route then does not query the GCP billing export. Cost Management itself is not wired yet | 200, `provider: azure`, `unavailable.billingExport` naming Azure rather than `GCP_BILLING_EXPORT_TABLE_REFS` |
| `cloud_power_inventory` | Azure only. The opt-in reader role and the chart values are in [Cloud power inventory](cloud-power-inventory.md). Copy output `hibernation_workflow_id` and output `hibernation_workflow_name` when a power runner is installed | 200, `provider: azure`, and only resources that carry this installation's mark. Another provider answers `not supported yet` |
| `tenants_podLogs`, `diagnostics_logs` | query `tail` or `tailLines` | `tailLines` in the answer equals that number |

What the generator cannot derive, so it stays a post-install edit **outside** the `axle-generated`
markers (a re-render replaces everything between the markers):

- `identity.assistant_principal` in `policies/hub-admin.yaml` is optional and deprecated (only legacy hubs
  that still use a dedicated assistant account need to uncomment and set it; service-client hubs leave it
  omitted). The file is outside any generated block.
- A content repo whose name is not `<org>/<slug>-content`. `apply-pins` and `new-fleet` only fill a
  slug that has no entry. Adopt the `hub/values.yaml` block (delete its two marker lines) before
  replacing one that was derived.
- MemPalace for `hub_memory_search`. `new-fleet` defaults new hubs to
  `gateway.memory.mempalace.transport: http`, and `hub-keys.sh` mints
  `platform--hub-agents--MEMPALACE-HUB-TOKEN` idempotently (create-if-absent; existing live bearers
  are never rotated). Hubs rendered before this default can opt in by setting
  `gateway.memory.mempalace.transport: http` and re-running `hub-keys.sh`.
  [Agent memory](agent-memory.md) section 3 is the check. Until then `palace: "unavailable"` is expected.
- `controlApi.repos.platformHubUrl`, `issueFrom` for a customer edge, and `mergeHumanLogins`. The
  platform hub origin is not this hub's `mcp` hostname. The minimum chart that accepts
  `platformHubUrl` is in hub admin VM section 6a.
- `controlApi.repos.platformCallers` on the platform hub (a GitHub App id, not known at generate time).

A hub rendered by this release's `new-fleet.py` already has the derived keys inside the generated
block. `adopt-release` adds any of those keys that are still missing, and only those, via
`apply-pins.py`. A fleet runs that copy after its vendored `tools/axle` is refreshed from this
release (the template refresh at the end of section 7). An adopted block (markers removed) is left
alone.

### Pulse render on an ngf edge

`tenants_pulse_render` on an Azure hub whose edge is NGINX Gateway Fabric cannot reach the edge's own public LoadBalancer IP (`TCP_TUNNEL/503` / browser timeout) from inside the cluster.

Option 1 below is implemented:

1. `charts/axle-spoke` (`pulse.inCluster`, default `null` -> `true` on `cloud.provider: azure` + `edge.flavor: ngf`) admits `CONNECT` on `443` from the browser `browse` port only for `pulse.hostname` ahead of `denied_dst`, and allows `egress-proxy` egress on `443` to `edge.gatewayPodLabels` in `edge.gateway.namespace`. `charts/axle-platform` admits `edge.routeNamespaceLabel` namespaces into the NGF data-plane pods on `443`, and `tools/fleet/new-fleet.py` renders `hub-pulse.<zone>` and `<slug>-pulse.<zone>` -> `axle-edge-nginx.platform.svc.cluster.local` into `edge.splitHorizon.hosts`.
2. Existing `ngf` fleets adopting this release (outside `new-fleet.py`) must add `hub-pulse.<zone>` and `<slug>-pulse.<zone>` pointing to `axle-edge-nginx.platform.svc.cluster.local` under `edge.splitHorizon.hosts` in `bootstrap/values/axle-platform.yaml` and run `kubectl -n kube-system rollout restart deployment coredns`.
3. Do not treat a conformance PASS alone as Pulse render working without restarting CoreDNS after updating `edge.splitHorizon.hosts`. Note that `control-api`'s external fetch of `https://www.<site>/.manifest.json` stays unchanged.

### 5.3 First sign-in

All three sign in through Keycloak's hub realm, which brokers Entra (`sso-only`). Only members of `axle-hub-admins`
can sign in (assigned one by one when `entra_group_assignment_enabled = false`), and they land in the Keycloak group
`hub-admins` on every sign-in. Before the first Axle MCP sign-in, confirm the operator is a member of
`axle-hub-admins` (Terraform `hub_admin_members` when that group is Terraform-owned). A token from someone outside
that group is 403 `human principal is in no hub-admin group`, which is a different failure from 401 `invalid token`.

| Where | URL | Check |
|---|---|---|
| Argo CD | `https://argocd.<zone>` | every Application Synced and Healthy; you are `role:admin` |
| Hub Pulse | `https://hub-pulse.<zone>` | you land with an **Admin** menu (Keycloak group `hub-admins`). A fleet generated from this change sets `pulse.profile: hub`, so `/fleet`, `/queue` and `/spend` answer. A fleet generated earlier still runs the spoke profile until it is re-rendered. The hub Teams package is on that Admin page (Microsoft Teams), not under the spoke `/api/admin` path |
| Axle MCP | `https://mcp.<zone>/mcp` | `https://mcp.<zone>/.well-known/oauth-protected-resource` answers (the `axle-mcp` conformance check); add it as a remote MCP server in your assistant (Claude Code: `claude mcp add --transport http axle https://mcp.<zone>/mcp`, then `/mcp` to sign in; the [hub admin kit bootstrap](hub-admin-kit-install.md) writes the same server into the workspace) and sign-in opens Entra through the hub realm as a `hub-admins` member. Served by generated fleets from 2026-10-29; an older fleet re-renders `hub/values.yaml` |

`https://hub.<zone>` is the hub gateway, not a sign-in page: its root shows the OpenClaw control UI page "Browser
origin not allowed" by design.

There is no Microsoft button on the hub realm: `sso-only` forwards straight to Entra, so a browser that already holds
an Entra session signs in without a prompt. A hub admin who lands as a **viewer** (no Admin menu) is on a hub Pulse
rendered before the generator set the hub realm's groups (2026-10-29; the chart's defaults are the tenant-realm names
`pulse-admins` / `pulse-viewers`): re-render `hub/pulse-values.yaml` (`adminGroup: hub-admins`, `viewerGroup:
hub-viewers`), let Argo CD roll Pulse, and sign in again.

If Entra signs you in but Keycloak shows no admin rights, check the group claim (more than 200 groups produces an
overage marker): [Azure foundation](azure-foundation.md) "Hub realm on Entra".

### 5.4 Hub on Teams

A hub installed with `chat.provider: none` still gets `egress.proxy` and the source-control allowlist, so hub agents can reach GitHub before Teams is turned on. The `microsoft-teams` class is added only when `chat.provider` is `teams` (#1206). A hand-written egress block outside the generated markers is left in place; delete it on the next re-render once this block is present.

1. Person step 3: add a `teams-app.yaml` to the fleet's `hub/` directory (a PR), then the Teams administrator downloads, publishes and
   installs the hub app and sends the team id and the ops and alerts channel ids.
2. Put the ids into `install.yaml`:

   ```yaml
   chat:
     provider: teams
     teams:
       serviceUrl: https://smba.trafficmanager.net/amer/
       opsConversationId: "19:...@thread.tacv2"
       alertsConversationId: "19:...@thread.tacv2"
       teamId: <groupId of the team>
   ```

3. Re-render on a checkout of the fleet and open a pull request:

   ```bash
   python3 tools/fleet/new-fleet.py <fleet checkout> --inputs ../fleet-inputs.json --answers install.yaml \
     --release <release> --pins release.pins.yaml
   ```

   The re-render changes two files: `hub/values.yaml` (the Control API's hub chat: provider, channel ids, team) and
   `hub/agents-values.yaml` (the hub gateway: the msteams channel on `hub.<zone>/api/messages`, the hub bot credential
   `platform--hub-msteams--*` as `HUB_MSTEAMS_*`, the msteams → `main` binding, the Bot Framework egress class and the
   ops channel link as the pack's `HUB_CHAT_URL`). Before 2026-10-29 the generator wrote only the first, and the hub
   answered 404 on `/api/messages`. The hub pack must list msteams in `channels.supported`: `hub-customer` (any
   version) or `hub` 0.3.29 or later (check `versions.yaml` `packs`); a release pinned to an older hub pack needs a
   newer release first. The Teams binding is `main` (Hub Ops) only; `engineering` and `reviewer` stay backplane.
   Outbound: the hub and every spoke run their own egress proxy (`egress.proxy.enabled: true`; the generator writes
   it for the hub, the spoke seed carries it). An Azure install has no platform egress proxy, which is where the
   chart points a gateway without one, so a fleet generated before 2026-10-29 adds `proxy: {enabled: true}` under
   `egress:` in each `spokes/<slug>/values.yaml` (outside the generated block) before any bot can answer.
4. Merge it; Argo rolls the hub onto Teams. Verify with the five checks of
   [Spoke Teams and website](spoke-teams-and-website.md) section 3, "Verify".

Not yet rehearsed (2026-10-28): installing with
`chat.provider: none` first and switching to `teams` follows from the answers schema (Teams needs the channel ids).

### 5.5 The checks a person runs

**Person step 10 (hub admin).** The install workflow never holds a person's token. After it, sign in to the Axle MCP
and run two checks.

1. `operator-principal`. `GET /api/tenants` with your token must be 200.
   - **401 `invalid token`** with no reason: control-api has no OIDC issuer. `hub/values.yaml` `controlApi.operator`
     is missing or the pod has not rolled. Re-render from this release (hub realm, audiences `mcp-axle` and
     `control-api`, `admin.group` mapped to `hub-admin`, `mfa.required: false`) and sync the hub.
   - **401 `invalid token: audience not accepted`**: the token's `aud` is not in that audience list.
   - **403 `human principal is in no hub-admin group`**: the token was accepted. The account is not in
     `axle-hub-admins`. Add it, sign out, and sign in again so the new token carries the group.
   - **403 `human principal needs multi-factor authentication`**: `mfa.required` is on. Azure leaves it false;
     Entra Conditional Access is the second factor.
2. `hub-conversation` posts a turn as a hub admin. Close it from your own assistant with the spoke-acceptance skill
   (`docs/skills/hub-admin/spoke-acceptance/SKILL.md`) through Axle MCP (`https://mcp.<zone>/mcp`), signed in with the
   customer's Entra account. The skill posts one turn to `main` on the hub and on the spoke and reads the reply back.
   A fleet generated before 2026-10-29 has no Axle MCP endpoint: re-render `hub/values.yaml` from the current generator
   (it turns `mcpAxle` on with the pinned image and adds the realm's `mcp-axle` exchange client), let Argo roll the hub,
   and check with `--check axle-mcp` before signing in.

The workstation that signs in is a per-deployment macOS user (Claude Code login, MCP config, keychain unlock over
`ssh <user>@localhost`). That procedure is [hub admin kit install](hub-admin-kit-install.md) "Per-deployment macOS user".

From a checkout of the fleet with your Axle MCP access token in the environment:

```bash
AXLE_OPERATOR_TOKEN=<your mcp-axle access token> python3 tools/axle/tools/conformance/run.py --provider azure \
  --fleet . --report /tmp/conformance --check operator-principal --check hub-conversation --azure-prefix <prefix>
```

### 5.6 Models on Azure

Every model call goes through the platform LiteLLM proxy to Foundry deployments in this subscription. There is no
OpenAI, Anthropic, Google or Fireworks account. Terraform deploys the catalog. The generator writes
`llm/models.yaml` with every role alias the agents call (`default`, `leaf`, `planner`, `coder`, `reviewer`, `judge`,
`compactor`, `vision`, `embed`, `transcribe`, `auto`), each on an Azure deployment. The `models.sh` step proves each
one answers. Full reference: [Azure foundation](azure-foundation.md) "Models on Azure".

Day 0: `foundry_catalog = "bootstrap"`. A new subscription has no quota for the profile models, and the bootstrap
catalog deploys only models with default quota (gpt-5.4-mini in the data zone for the default and premium roles,
gpt-4.1 and gpt-4.1-mini, the embedder and transcription). It needs no request
([Azure foundation](azure-foundation.md), "Day one: the bootstrap catalog", has the default-quota table).

Quota to request on day 0 for the profile catalog (person step 4; Data Zone Standard, tokens per minute, per model):

| Model | `small` | `standard` | Serves |
|---|---|---|---|
| gpt-6-sol | 100,000 | 300,000 | default, coder, vision, planner, reviewer, judge |
| gpt-5.6-terra | 50,000 | 100,000 | fallback when gpt-6-sol is throttled |
| gpt-5.6-luna | 100,000 | 200,000 | leaf, compactor |
| text-embedding-3-large | 150,000 | 350,000 | rag-api and agent memory (1,536 dimensions) |
| gpt-4o-transcribe | 10,000 | 20,000 | transcription (Data Zone in `eastus2` and `centralus` only) |
| claude-opus-5 (only after the Claude switch) | 50,000 | 100,000 | the roles you move onto it |

When the requests are granted, switch to `foundry_catalog = "profile"` in one quiet window: run the quota preflight,
apply the `foundry` stage, write `fleet-inputs.json` again, re-render, merge the fleet PR. Model calls fail from the
apply until Argo syncs the new catalog, and the embedder is recreated because its deployment type changes.

Options, all Terraform variables followed by `terraform apply -target=module.foundry`, `terraform output -json`, a
fleet re-render and its PR:

- More capacity: `foundry_capacity_overrides = { "gpt-6-sol" = 400 }`.
- Rerank for retrieval: `foundry_rerank_enabled = true` deploys Cohere rerank v4 fast. It is Global Standard, so
  queries are processed outside the data zone. Without it, rag-api runs hybrid search alone.
- Claude, after the Marketplace offer and the customer's written acceptance (PRD D5):
  `foundry_claude = { acceptance_reference = "<document and date>" }`, plus `foundry_role_overrides = { planner =
  "claude-opus-5" }` for each role that should run on it. Agents keep calling the same alias.
- No keys by default: LiteLLM signs in with its workload identity. If Cohere or Claude refuse that, set
  `foundry_partner_auth = "key"`. The resource key then goes to the platform vault and LiteLLM reads it from there.

When `models.sh` fails, its table names each entry's cause: "deployment missing" (apply the `foundry` stage, or move
the role), "quota zero or exhausted" (request quota, or go back to the bootstrap catalog, then re-run the workflow), or
"not authorised" (the llm-proxy identity: section 9).

## 6. The first spoke

### 6.1 Naming a spoke

The slug is the spoke's technical id. It is set when the spoke is created, and it names the tenant pack, the LiteLLM
key namespace, the realm client, the hostnames, the tenant vault, the fleet path `spokes/<slug>/` and every
`tenant--<slug>--*` secret. Renaming a spoke is a full re-migration, so choose slugs before the first
`terraform apply` (preflight P16):

1. One spoke per business department of the customer.
2. Slug = the department's short name in lowercase (`operations`, `finance`), unique within this hub and matching
   `^[a-z][a-z0-9-]{1,30}[a-z0-9]$` with no `--`. Not `hub`, `auth`, `argocd`, `boards` or `mcp`: those are the hub's
   own hostnames.
3. Hostnames follow the slug: `<slug>.<zone>` for the spoke gateway and `<slug>-<app>.<zone>` for the rest
   (`operations-pulse.<zone>`, `operations-crm.<zone>`, `operations-boards.<zone>`).
4. The slug is unique inside this installation. A vendor-managed install that still copies tenant packs by bare
   slug across the installations it operates keeps those slugs distinct on its own. The customer admin does not
   run that check.

A spoke migrated from another installation keeps its slug. On EC the migrated spoke stays `tenant-d` as the
firm admin spoke, and the second spoke is `operations` (`operations-pulse.axle.tenant-d.com`).

Everything people see is a setting, not the slug. Use department words ("Firm Admin", "Operations") in:

- `displayName` of the tenant in `install.yaml` (rendered into the spoke's `tenant.displayName`, its realm and the roster);
- the agent's name in its persona;
- `name.short` and `name.full` of `spokes/<slug>/teams-app.yaml` (person step 3);
- the agent mailbox, once the email channel ships (person step 5).

These can change at any time with a fleet pull request and, for Teams, a new package version.

### 6.2 Adding a spoke

A spoke the install answers listed is already rendered and installed by sections 4-5. The install provisions each
tenant (plan unit A16d): Terraform creates the tenant's module databases and their role passwords in the tenant vault
(`terraform/azure/modules/postgres`, `terraform/azure/modules/mysql` for akaunting, from `tenant_slugs` and
`tenant_module_names`), and the workflow's `tenants.sh` step mints the tenant's random secrets, its LiteLLM keys, its
Control API tenant record and token and the governed gateway's token hash, and runs the database roles Job
(`gen-sql-prepare.py <slug> <modules> --provider azure --roles`), all into the tenant vault, idempotently and without
printing a value. Conformance `tenant-acceptance` in the same run proves it with `tools/migrate/test-spoke.sh`.

A new spoke later:

1. Terraform: add it to `tenant_slugs`, `tenant_module_names`, `entra_tenants` and to each module server it uses in
   `mcp_server_tenants`. Plan, read, apply, write `fleet-inputs.json`.
2. Add it to `tenants` in `install.yaml`, re-render, merge. Pass `--new-spoke <slug>` so only that
   new spoke is marked as new. Existing spokes keep their current Teams restrictions. A Teams spoke
   added this way receives the open DM and group defaults (`dmPolicy`/`groupPolicy` `open`,
   `allowFrom`/`groupAllowFrom` `["*"]`). `*` on a SingleTenant bot admits every user in that bot's
   Entra directory, not just one spoke's users.

   ```bash
   python3 tools/fleet/new-fleet.py <fleet checkout> --inputs ../fleet-inputs.json --answers install.yaml \
     --release <release> --pins release.pins.yaml --new-spoke <slug>
   ```
3. Run the install workflow; its log line is `tenant <slug> provisioned`.
4. Person step 3 for the spoke's Teams package, with `spokes/<slug>/teams-app.yaml`.
5. Person step 10 for the spoke: one hub admin turn on the spoke's `main` with the spoke-acceptance skill.

Recovery (a rotated database password, a half-provisioned tenant): re-run the install workflow; `FORCE=1` on the
`tenants.sh` step re-applies every tenant's role passwords and keeps every existing secret.

A tenant migrated from another installation (the Brightwire cloud, for example) takes the migration path instead:
`tools/migrate/provision-spoke.sh <slug> --provider azure --tf-outputs fleet-inputs.json` renders its files from the
legacy inventory, and [Azure spoke migration](../migration/azure-spoke-migration.md) has the order. It needs the
inventory and is not the path for a new tenant.

### 6.3 Hub agent entry, and how an existing hub adopts it

The hub agent entry does not consent Entra permissions. Generate that list before consent ([Entra permissions manifest](entra-consent-manifest.md)). The hub agent entry for a second spoke is the customer hub skill `spoke-onboarding` (pack `hub-customer`,
owner `main`). Skill 1.1.0 ships in pack 0.1.33. It is not the Brightwire `hub` pack copy. The skill follows
this section for a new Azure spoke, [Azure spoke migration](../migration/azure-spoke-migration.md) for a
migration, and the GCP provision row in the Fleet Operations Guide for a GCP hub. A fleet-only runner whose
checkout lacks the current Terraform outputs (`fleet-inputs.json`, uncommitted, in the installation records)
and the install answers (`install.yaml`) stops before a coding run and names the authorized infrastructure executor.
That stop is the result. It does not report the runner failure `no changes produced`, which is what
an empty fleet diff returns when those inputs were never in the checkout. Raw state, plans, install answers
and secrets stay in the authorized workspace. The same card resumes when the inputs arrive.

An existing hub adopts skill 1.1.0 by adopting the release that pins `hub-customer` 0.1.33 (section 7). The
pin is `versions.yaml` under `packs` and the hub agents image. After that pull request merges, the next hub
gateway boot refreshes the skill when `pack.refreshPersonaPolicy` is true. Do not copy the skill into the
fleet repository, and do not guess a digest. Until the signed image is in a release, the adoption step is
pack release needed. Which release carries the digest is a release decision; this runbook does not name one.

### 6.4 Tenant packs

Generic pack source is public under [`packs/`](../../packs/README.md) (`packs/spoke-base`, `packs/hub`,
`packs/hub-customer`, and `packs/departments`). Signed generic pack OCI publication from the release workflow is still
pending (#433); `tools/release/public-allowlist.txt` allowlists `packs/hub` and `packs/spoke-base`. Private tenant packs
stay outside this public repository (`ci/pack_public_guard.py` rejects `packs/tenants/*` in Axle) and outside
`public-releases`.

To layer a private tenant pack on a chosen version of `spoke-base`, using `example-tenant` as the example slug:

1. **Keep the private tenant pack as `tenants/<slug>/`.** Store it in the installation's own private pack repository
   (for example `tenants/example-tenant/pack.yaml`), declaring `extends: spoke-base` (and optional `composes:`
   department packs) conforming to `packs/schemas/pack.schema.json` and the pinned `OPENCLAW_VERSION` in
   `services/gateway-image/build.yaml`. Minimal example:

   ```yaml
   apiVersion: axle.dev/v1
   kind: AgentPack
   name: tenant-example-tenant
   version: 0.1.0
   description: Example private tenant pack extending spoke-base.
   extends: spoke-base
   compatibility:
     openclaw: ">=2026.9.5 <2026.11.0"
     axleSpokeChart: ">=0.0.0-dev"
     profiles: [lite, standard, regulated]
   channels:
     supported: [mattermost, msteams]
     required: []
   requiredMcpServers: []
   modelMatrix:
     default: litellm/default
     lanes:
       budget: litellm/default
       plan: litellm/default
       review: litellm/gemini-2.5-pro
   plugins: []
   skills: []
   personas: []
   files: []
   ```

   See [Pack authoring](pack-authoring.md#5-composition-extends) for `inherit`, `composes`, persona merging, and
   inherited-skill fragments.

2. **Pick a specific Axle revision.** From the **Axle checkout root**, choose an immutable release tag (`vX.Y.Z`) or
   the `commit` SHA from the release manifest in section 4.1 rather than floating `main`, and check it out detached:

   ```bash
   git checkout --detach <axle-revision>
   git rev-parse HEAD
   ```

   The `spoke-base` version baked into your tenant pack comes from this checkout (`packs/spoke-base/pack.yaml`).

3. **Compose with `packs/tools/compose-pack.sh`.** Run the script from the **Axle checkout root**, passing the private
   tenant pack directory and a dedicated output directory outside the Axle checkout:

   ```bash
   packs/tools/compose-pack.sh ../private-packs/tenants/example-tenant /tmp/composed-example-tenant
   ```

   > **Warning:** `packs/tools/compose-pack.sh` deletes `<out-dir>` (`rm -rf`) before recreating it. Always pass a
   > dedicated empty or scratch output directory, never a directory containing files you need to keep.

   `compose-pack.sh` runs `packs/tools/validate-pack.py` on the source pack, flattens `extends` (and any `composes`
   packs), splices `packs/spoke-base/templates/human-reply.md` into every persona `SOUL.md`, writes fresh `files[]`
   sha256 hashes with `packs/tools/build-pack.sh`, and validates the output with `validate-pack.py --composed`. When
   the tenant pack adds skills or skill fragments, also run from the **Axle checkout root**:

   ```bash
   packs/tools/lint-skill.sh --pack ../private-packs/tenants/example-tenant
   packs/tools/eval-skill.sh --pack ../private-packs/tenants/example-tenant
   ```

   With `skills: []`, both commands exit 0 with `0 skill(s)`.

   **Keep the provenance path neutral.** Line 1 of the composed `pack.yaml` records
   `# Composed by tools/compose-pack.sh from <relpath>`, where `<relpath>` is computed relative to
   `<axle-checkout>/packs` (`os.path.relpath(os.path.abspath(<pack-dir>), <axle-checkout>/packs)`). Because `pack.sig`
   signs `pack.yaml`, any local directory or private repository names in that relative path become part of the signed
   manifest shipped in the OCI image. To keep it neutral, store the private pack checkout — or stage a temporary clean
   copy — in a neutrally named sibling directory next to the Axle checkout (such as
   `../private-packs/tenants/example-tenant`), which records only
   `# Composed by tools/compose-pack.sh from ../../private-packs/tenants/example-tenant` with no usernames, workspace
   paths, or private repository names. Never place `tenants/<slug>/` inside `<axle-checkout>/packs/`
   (`ci/pack_public_guard.py` rejects `packs/tenants/*`).

4. **Check the provenance header and base version.** From the **Axle checkout root**, inspect the provenance header of
   the composed `pack.yaml`:

   ```bash
   head -n 5 /tmp/composed-example-tenant/pack.yaml
   ```

   Verify that line 1 (`# Composed by tools/compose-pack.sh from ...`) exposes no unwanted local path, that the
   `# extends spoke-base <base-version> (spoke-base)` comment matches `packs/spoke-base/pack.yaml` (along with any
   `# composes ...` lines when department packs are included), that `extends:` is absent from the composed manifest
   body, and that the composed tree passes both checks (run from the **Axle checkout root**):

   ```bash
   packs/tools/build-pack.sh --check /tmp/composed-example-tenant
   python3 packs/tools/validate-pack.py --composed /tmp/composed-example-tenant
   ```

5. **Sign, build, and understand the current adoption limitation.** Never pin a pack by tag (`:<version>`).

   - When spoke `pack.verify.signature.enabled` is true, sign the composed manifest before building the image (run from
     the **Axle checkout root**):

     ```bash
     packs/tools/sign-pack.sh /tmp/composed-example-tenant <key-ref> <public-key.pem>
     ```

     Usage is `packs/tools/sign-pack.sh <pack-dir> <key-ref> [public-key.pem]`. `cosign` must be on `PATH` (or set
     `COSIGN=/path/to/cosign`). The third argument `[public-key.pem]` defaults to `packs/keys/cosign.pub` (Brightwire's
     pack public key); omitting it for a customer-signed pack causes `sign-pack.sh` to stop at `cosign verify-blob`
     (it never reaches `verify-sig.js`) while leaving an unverified `pack.sig` behind in the composed directory, so
     always pass the customer's `<public-key.pem>` file and remove any unverified `pack.sig` before retrying or
     building. `<key-ref>` is passed to `cosign sign-blob --key` (accepting a local key file or a KMS URI such as
     `azurekms://...`, `gcpkms://...`, or `awskms://...`), while `<public-key.pem>` must be a local SPKI PEM file.
     Both `packs/tools/verify-sig.js` (run automatically by `sign-pack.sh` when `node` is on `PATH`) and the spoke
     chart's `verify-pack` init container when using inline spoke `pack.verify.signature.publicKey` verify an
     **ECDSA key signing with SHA-256** (base64-encoded DER signature over SHA-256, such as `cosign generate-key-pair`
     default ECDSA P-256 or KMS `EC_SIGN_P256_SHA256`). Both check only that the key type is EC (not the specific
     curve), so RSA and Ed25519 keys are rejected (`verify-sig.js` prints
     `unexpected key type ...; expected ec (P-256)`, and the spoke chart's `verify-pack` init container prints
     `pack verification failed: signing key is not EC`). Confirm standalone from the **Axle checkout root** with:

     ```bash
     node packs/tools/verify-sig.js <public-key.pem> /tmp/composed-example-tenant/pack.sig /tmp/composed-example-tenant/pack.yaml
     ```

     `packs/keys/cosign.pub` verifies Brightwire-signed packs; a customer-signed tenant pack must configure the
     customer's matching SPKI PEM in spoke `pack.verify.signature.publicKey`. Even with signature verification off,
     `verify-pack` always verifies every `files[]` sha256 digest.
   - Build and push the OCI image from the composed directory with `packs/tools/Dockerfile.pack` (run from the **Axle
     checkout root**):

     ```bash
     docker build -f packs/tools/Dockerfile.pack \
       --build-arg PACK=tenants/example-tenant \
       -t <acr>/axle/packs/tenants/example-tenant:<version> \
       /tmp/composed-example-tenant
     docker push <acr>/axle/packs/tenants/example-tenant:<version>
     ```

     Record the immutable `<acr>/axle/packs/tenants/example-tenant@sha256:<digest>` printed by the push (never pin the
     tag).
   - **Adopting the digest (and current fleet workflow limitation):** Adding the entry below under `packs:` in a local
     copy of the release pins file and rendering from the **Axle checkout root** with
     `python3 tools/fleet/new-fleet.py <fleet-checkout> ... --pins <local-pins-file>` writes `versions.yaml`
     (`packs.tenants/<slug>`) and sets `spokes/<slug>/values.yaml` `pack.name: tenant-<slug>`, `pack.version`, and
     `pack.image`:

     ```yaml
     packs:
       tenants/example-tenant:
         version: "0.1.0"
         image: <acr>/axle/packs/tenants/example-tenant@sha256:<digest>
     ```

     Running the pin check **from the fleet repository root** (and fleet PR CI's `python3 ci/pins_consistent.py`,
     neither of which passes `--pins`) passes when `versions.yaml` and `spokes/<slug>/values.yaml` agree:

     ```bash
     python3 ci/pins_consistent.py --strict
     ```

     (Without `--strict`, `ci/pins_consistent.py` allows candidate pins on the roster canary.)

     **Limitation:** No complete automated fleet-workflow-compatible route exists yet for a self-built tenant pack.
     Both fleet workflows re-run `tools/release/import-release.sh` and compare the fleet against the freshly written
     `$RUN/release.pins.yaml` from the signed release manifest, which does not contain a self-built tenant pack pushed
     directly to the installation's ACR:

     - **Install workflow (`fleet-template/.github/workflows/install.yml` -> `tools/install/import.sh`):** runs
       `tools/release/import-release.sh <release> <acr> --pins "$RUN/release.pins.yaml" --tenants <tenants>` and then
       `python3 ci/pins_consistent.py --root <fleet> --strict --pins "$RUN/release.pins.yaml"`. Because
       `tenants/example-tenant` is in `versions.yaml` (`packs`) and absent from `$RUN/release.pins.yaml`,
       `pins_consistent.py` reports `versions.yaml packs differs from ...: tenants/example-tenant` and `import.sh` stops
       (`versions.yaml is not release <release> as imported; run the adopt-release workflow first`).
     - **Adopt-release workflow (`fleet-template/.github/workflows/adopt-release.yml` -> `tools/install/adopt.sh`,
       section 7):** runs
       `tools/release/import-release.sh <version> <acr> --pins "$RUN/release.pins.yaml" --tenants <tenants>` and then
       `tools/fleet/apply-pins.py <fleet> --pins "$RUN/release.pins.yaml" --release <version>`. Because
       `<acr>/axle/packs/tenants/example-tenant` is under `<acr>/axle/` and absent from the imported release pins,
       `apply-pins.py` exits 1 (`spokes/<slug>/values.yaml#install: <acr>/axle/packs/tenants/example-tenant is not in the
       new release`, or `spokes/<slug>/values.yaml: ...` if the block was adopted outside markers) and `adopt.sh` stops.
     - **Per-deployment manifests (`tools/release/import-release.sh [--public] --deployment <id> --tenants`):**
       With `--public`, `import-release.sh` merges packs from the private per-deployment manifest
       (`<from>/deployments/<id>/releases:<version>`) onto the public release; without `--public`, that per-deployment
       manifest is the release itself. In either mode it verifies the manifest(s) and every pack artifact with `--key`
       (default `keys/brightwire-release.pub`). That applies only to release-key-signed manifests in the distribution
       registry, not customer-signed local builds, and neither `tools/install/import.sh` nor `tools/install/adopt.sh`
       currently passes `--deployment` or `--key`.

   - **Upgrade later:** Advance the Axle checkout to the new revision, bump `version` in `tenants/<slug>/pack.yaml`,
     re-run steps 3-5 from the **Axle checkout root**, and confirm the new
     `# extends spoke-base <base-version> (spoke-base)` comment and new `@sha256:<digest>`. When updating a local fleet
     checkout directly with `tools/fleet/apply-pins.py` (run from the **Axle checkout root**, or using the fleet's
     vendored `tools/axle/tools/fleet/apply-pins.py`), pass a **local pins file** — a copy of the release's
     `release.pins.yaml` updated with the new `packs.tenants/example-tenant` entry:

     ```bash
     python3 tools/fleet/apply-pins.py <fleet-checkout> --pins <local-pins-file> --release <release>
     ```

     `apply-pins.py` updates `versions.yaml` (`packs.tenants/<slug>`) and rewrites `pack.image` in
     `spokes/<slug>/values.yaml` to the new digest, but it looks up `pack.version` by `pack.name` (`tenant-<slug>`)
     rather than `tenants/<slug>` (and `ci/pins_consistent.py` matches on the same lookup), so update `pack.version` in
     `spokes/<slug>/values.yaml` in the same PR or re-render with
     `python3 tools/fleet/new-fleet.py <fleet-checkout> ... --pins <local-pins-file>`, then run
     `python3 ci/pins_consistent.py --strict` from the **fleet repository root**. The `install.yml` and
     `adopt-release.yml` workflow limitation above still applies to a self-built tenant pack.

See also [Pack authoring](pack-authoring.md) and [`packs/README.md`](../../packs/README.md).

## 7. Adopting a release

1. Pick the immutable release (section 4.1), then start the workflow:

   ```bash
   gh workflow run adopt-release.yml --repo <org>/<fleet> --ref main -f version=<release>
   ```

   It signs in as `release-importer` (AcrPush and the registry-network role only). It adds its runner's address to a
   firewalled registry for the run (Premium ACR on `standard`) and removes it at the end. It runs
   `tools/install/adopt.sh <release>`: the import into the ACR, every generated pin moved by
   `tools/axle/tools/fleet/apply-pins.py`, a generated-block drift check
   (`tools/axle/tools/fleet/block-drift.py`), and `ci/pins_consistent.py --strict`. The drift check
   compares each generated block with the block the adopted release's generator would write. A registry
   copy of that generator runs only when the cosign-verified release manifest names `fleetTemplate.digest`
   and the pulled bytes match, or when the artifact's own signature verifies with the release public key.
   A missing entry or a digest mismatch leaves the blocks unchanged. The pull request lists the block
   names and a diff; secret-like values are redacted. A drifted block is written only when the secrets
   and inputs it assumes already exist. A missing one is named and that block is left unchanged.
   `.axle-replay/` keeps names and non-secret inputs from the render, not secret values. From the release that
   fills them, `apply-pins.py` also adds a missing `controlApi.repos.allowlist`, `controlApi.sweep.tenants`,
   `controlApi.hubMemory.enabled`, and `runners.tenantContentRepos` inside the generated `hub/values.yaml`
   block, and replaces the `policies/hub-admin.yaml` placeholders `chat_provider: mattermost` (only when
   the hub is Teams) and `hub_admin_principal: admin@example.com`. A value already set is not changed.
   Then it opens a pull request "Adopt Axle release <release>" on branch `release/<release>` and dispatches
   the fleet CI on it. Measured: 5 minutes on Tenant A, 9 minutes on EC (43 artifacts copied).

   A dev release id such as `0.0.0-dev.20261113004046` is an OCI tag on the release manifest
   (`<dist>/releases:<version>`), not a git tag. `.github/workflows/release.yml` runs only for `v*` tags
   and attaches the manifest to that GitHub Release. `build-images.yml` and `publish-charts.yml` publish
   the dev manifest with `release_publish.sh` and do not create a git ref. The manifest's `commit` field
   is the git SHA that produced it. Match a running release to source by reading that field, not by
   `git checkout` of the version string.
2. If the workflow logs that it could not open the pull request, the org or repository refuses Actions pull requests.
   Run person step 6's org-level command, then the repository's own:

   ```bash
   gh api -X PUT repos/<org>/<fleet>/actions/permissions/workflow -f default_workflow_permissions=read -F can_approve_pull_request_reviews=true
   ```

   Then open the PR from the pushed branch this once:

   ```bash
   gh pr create --repo <org>/<fleet> --head release/<release> --title "Adopt Axle release <release>" --fill
   ```

3. Review and merge it. Merging is the rollout: Argo syncs in `roster.yaml` order, the canary first. Reverting it is
   the rollback (`git revert <merge commit>` on `main`). Drilled on Tenant A on 2026-10-28: adopting the previous
   release reached Synced and Healthy 135 s after its merge, and its `git revert` brought the hub back to the
   current release 301 s after that merge.

   **Testbed schedule (opt-in).** A testbed fleet can opt in by setting the repository variable `AXLE_TESTBED` to
   `true` (`gh variable set AXLE_TESTBED --repo <org>/<fleet> --body true`). `adopt-release.yml` then also runs on
   weekdays at 11:00 UTC, resolves `main`, skips opening a PR if the fleet already pins that resolved release, keeps
   any higher pack pin already on the fleet, waits for CI checks on the PR head, and merges the PR once checks pass.
   If any check fails, the PR stays open and the workflow run fails. Any other fleet (with `AXLE_TESTBED` unset or
   any value other than `true`) skips scheduled runs and never merges its own adoption pull request. To pause the
   schedule, unset `AXLE_TESTBED` (`gh variable delete AXLE_TESTBED --repo <org>/<fleet>`). Rollback remains a
   `git revert` of the merged adoption pull request.
4. Soak on the canary for `soakMinutes` (`roster.yaml`, 60 by default) before the other spokes move; the order and
   the canary role are ADR-017: Tenant A is the feature testbed, and the roster canary on the GCP hub is the
   spoke ADR-017 names.
5. Run the release conformance profile in the install workflow (the steps before it change nothing on a healthy hub),
   then person step 10 for `hub-conversation`:

   ```bash
   gh workflow run install.yml --repo <org>/<fleet> --ref main -f conformance_checks="argo-health admission edge-certificates litellm-probe-gate release-pins secrets-synced"
   ```

A release that changes the template itself (workflows, `ci/`, `tools/`) is not part of the pins pull request:
re-render the fleet from that release's template (`new-fleet.py`, section 5.4 step 3) in its own pull request.

## 8. Day two

### Destroy and re-apply

Rehearsed on Tenant A on 2026-10-28. The destroy took 20 minutes, the re-apply 49 minutes, and the first install after
it 23 minutes. Conformance was not green: see the end of this section. The fleet repository, the GitHub Apps and the
bootstrap state account were kept.

1. Destroy from a reviewed saved plan, from the Axle checkout that contains
   #1128. Without it, the edge public IP is deleted while the
   cluster's load balancer still holds it (`PublicIPAddressCannotBeDeleted`); a second destroy after the cluster is
   gone finishes the teardown.

   ```bash
   terraform plan -destroy -out destroy.tfplan && terraform apply destroy.tfplan
   ```

2. Re-apply: the staged applies of section 3.4, in the same order. The vaults are recovered from soft delete with
   their secrets, so the GitHub App entries and the minted secrets come back, and the Apps need no new clicks. Without
   #1128, the `foundry` stage can stop once on `409 RequestConflict` (project and deployments in parallel): re-run
   it.
3. Write `fleet-inputs.json` again and compare the name servers with the delegation (Tenant A got the same four). If they
   changed, repeat person step 2:

   ```bash
   terraform output -json dns_name_servers && dig +short NS <zone> @1.1.1.1
   ```

4. Re-render the fleet if any generated value changed (`new-fleet.py --check` exits non-zero), merge, then run the
   install workflow (section 5.1). The registry is new and empty, so its import takes the full 9 minutes.

The first install after Tenant A's re-apply on 2026-10-28 (run 40721415006) passed every step in 23 minutes, then
conformance scored PASS 9, FAIL 4: `litellm-probe-gate` and `spend-report` got 401 from LiteLLM, and
`tenant-acceptance` and `argo-health` (rag-api) also failed. The recovered vaults still held LiteLLM keys the new
database had never seen. The install steps now check a stored key before keeping it. `litellm-keys.sh` calls
`llm_key_live` (`GET /key/info` as that key) for the Control API admin and spend keys and mints again when LiteLLM
rejects them, then force-syncs the ExternalSecrets and restarts the Control API. `hub-keys.sh` does the same for the
hub agents' LiteLLM key and Control API token. `tenants.sh` re-mints a tenant LiteLLM key and Control API token the
new services reject, and restarts that spoke's Deployments. Those paths are covered by `STUB_STALE_KEYS` in
`tools/fleet/tests/test_install_steps.py`. A destroy and re-apply has not been repeated on Tenant A since that check
landed, so the 2026-10-28 report is not a current proof. Planka keys are not rotated here: a 401 from the hub Planka
tenant key is the rotation runbook, not a mint.

### Other day-two work

- Hibernation and governed pause/resume: set `hibernation.enabled = true` to deploy the out-of-cluster Logic App runner, optional multi-day weekly `schedule`, and daily `keep_paused` check ([Azure foundation](azure-foundation.md), "Hibernation and governed pause/resume"). Use `cloud_power_inventory` to inspect owned resources and `cloud_power_request` to submit audited `cloud-power-pause` / `cloud-power-resume` plans requiring operator approval ([Cloud power inventory](cloud-power-inventory.md)). Manual `az aks stop` and `az postgres flexible-server stop` are break-glass only when the hibernation module is not installed. Final teardown is the destroy above plus the steps in
  `terraform/azure/envs/_template/README.md` "Day two": vault names stay reserved for 90 days, audit blobs keep their
  retention, and the state account lock is removed by hand.
- Acceptance drills (implementation plan 7.3). All five drills have a `hub-admin` path (no `HUB_TOKEN` needed).
  Live execution of the directive audit, secret rotation, and break-glass drills on a test installation from a
  `hub-admin` session closes an issue (the Control API authorization
  and audit contract is covered by `services/control-api/test/acceptance_drills_hub_admin.test.js`).
  1. **Pin rollback by revert:** revert the fleet pin commit (section 7, step 3) and wait for Argo CD to sync back.
  2. **Backup restore:** run
     `tools/conformance/run.py --profile weekly --drills --tenant <slug>` (full restore of the boards database into a
     scratch database; [tools/conformance/README.md](../../tools/conformance/README.md) "Safety"). Passed on Tenant A.
  3. **Directive audit (`run-diagnostic`):** through Axle MCP (`https://mcp.<zone>/mcp`), call
     `tenants_diagnostic_run` with `{ "slug": "<slug>", "reason": "acceptance drill 7.3", "ticket": "DRILL-1144" }`,
     then poll `tenants_diagnostic_get` with the returned `directiveId`. Or with `AXLE_OPERATOR_TOKEN` (hub-admin OIDC
     access token, `aud: control-api`) against the Control API (`<hub-url>`, e.g. `https://api.example.com`):
     - `POST <hub-url>/api/tenants/<slug>/directives` with
       `{"type":"run-diagnostic","reason":"acceptance drill 7.3","ticket":"DRILL-1144"}`
     - `GET <hub-url>/api/tenants/<slug>/directives/<id>`
     Verify the `directive.created` audit event names `human:<email> via <client>`. Non-diagnostic types such as
     `restart` or `reload-config` are refused (`403`) for `hub-admin`.
  4. **Tenant secret rotation:** both paths require a human `hub-admin` session (agents cannot delegate `secret-rotate`
     or call value-entry).
     - *Generated secret (`secret-rotate` request):* through Axle MCP, call `requests_preview` on the request id and
       then `requests_approve` with `payloadHash` and `updatedAt` (or via REST:
       `POST <hub-url>/api/confirmations` with `{"action":"request.approve","requestId":"<id>"}` →
       `POST <hub-url>/api/confirmations/<confirm-id>/accept` →
       `POST <hub-url>/api/requests/<id>/approve` with `{"confirmationId":"<confirm-id>","note":"drill 7.3"}`).
       Verify the `secret.rotated` audit event and version bump (and optional consumer restart directive).
     - *Placeholder or integration credential (write-only value entry):* with `AXLE_OPERATOR_TOKEN`:
       `POST <hub-url>/api/confirmations` with `{"action":"secret.value.set","name":"tenant--<slug>--<KEY>"}` →
       `POST <hub-url>/api/confirmations/<confirm-id>/accept` →
       `POST <hub-url>/api/secrets/tenant--<slug>--<KEY>/value` with
       `{"value":"<new-value>","confirmationId":"<confirm-id>","note":"drill 7.3"}`.
       Verify the response returns only `{name, version, createdAt}` and the `secret.value.set` audit event never
       carries the value.
  5. **Time-boxed break-glass:** with `AXLE_OPERATOR_TOKEN` (records and times the window only; does not modify IAM):
     - Grant (identity is derived from the verified token email; passing a different identity returns `403`):
       `POST <hub-url>/api/tenants/<slug>/breakglass` with
       `{"ticket":"DRILL-1144","reason":"acceptance drill 7.3","durationMinutes":5}`
     - Revoke:
       `POST <hub-url>/api/tenants/<slug>/breakglass/<id>/revoke` with `{"note":"drill complete"}`
     Verify the `breakglass.granted` and `breakglass.revoked` audit events name `human:<email> via <client>`.
- Break-glass: the admin vault `kv-<prefix>-admin` holds only `admin--*`; the hub token
  (`platform--control-api--HUB-TOKEN` in the platform vault) is break-glass and every use leaves a `breakglass`
  record. Cluster-admin for a person is membership of `axle-aks-admins` and
  `terraform output -raw get_credentials_command`; read-only for the seat is `cluster_readers` (section 3.7).
- Rotation: an Entra app's client secret rotates when its token in `entra_secret_rotation` changes
  (`"<key>" = "<new token>"`, then apply); Terraform writes the new value to Key Vault and External Secrets syncs it.
  Random platform secrets: write a new version in Key Vault with the same name; after a database password rotation
  re-run the platform SQL step (`FORCE=1` on `platform-sql.sh`). Details: [Azure foundation](azure-foundation.md)
  "Secrets on Azure".
- Cost: the budget alert is the paste's `<slug>-axle-monthly` (or Terraform's `budget_amount`). A scheduled cost
  export per resource group is unit A17 and not built; use Cost Management → Cost analysis grouped by resource group
  (`rg-<prefix>-*`).
- Profile catalog: when the Foundry quota is granted, section 5.6.
- New tenants, releases and template changes: sections 6 and 7.

## 9. Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `az login --use-device-code` or browser `az login` refused (530035) | Entra security defaults. Never sign in as a person: step 1 makes the app-only identity |
| `az` or `kubectl` hang from the workstation while GitHub works | A broken IPv6 route (P13). macOS: System Settings → Network → Wi-Fi → Details → TCP/IP → Configure IPv6 → Link-local only |
| A stage fails with `AvailabilityZoneNotSupported` or `NotAvailableForSubscription` | P3 was skipped: set the offered sizes and zones in `profile_overrides` |
| `MultiAzHaIsOfferRestricted` | P5: `profile_overrides.postgres_ha_enabled = false` |
| The `foundry` stage fails with `715-123420` | Person step 7 with the commands of section 3.4. Never recreate the imported deployment |
| `azure/login` fails `AADSTS700213 ... presented assertion subject` | Immutable OIDC subjects: section 4.3, `github_subject_prefixes`, apply the identities |
| adopt-release: "GitHub Actions is not permitted to create or approve pull requests" | Person step 6's org setting, then section 7 step 2 |
| `409 The organization does not allow GitHub Actions to create or approve pull requests` on the repository call | The org-level call first (person step 6, item 3), then the repository call |
| A consent link fails with `AADSTS500113: No reply address is registered` | A bot, Graph or mail app: it needs no click. Open only the broker links (step 1, "Consent links") |
| `https://pulse.<zone>` returns 404 | Hub Pulse is `https://hub-pulse.<zone>` (section 4.2, hostnames) |
| `https://hub.<zone>` shows "Browser origin not allowed" | By design: that host is the hub gateway (Teams bot endpoint), not a sign-in page |
| Keycloak "Missing state parameter in response from identity provider" after a consent **Accept** | An old consent URL with no `redirect_uri`. Use `terraform output entra_admin_consent_urls`; the current URL lands on Microsoft's reply page with `admin_consent=True`. Confirm with the Graph command of step 1, "Consent links" |
| `import.sh` or `import-release.sh` fails | It names a missing registry credential: the `AXLE_DIST_*` secrets (section 4.5). `az acr login` refused: the identity lacks `AcrPush`, or the registry firewall refused the runner (the workflows open it; a workstation needs `operator_ip_ranges`). Signature verification fails: no egress to `tuf-repo-cdn.sigstore.dev` or the distribution registry, or the release was not signed with `keys/brightwire-release.pub`. "versions.yaml is not release ... as imported": run adopt-release first |
| A workstation import or a state upload fails with "bad record mac" or a connection reset | The workstation's network corrupts large uploads. Pins from the dry run (section 4.1); `terraform state push errored.tfstate` (section 3.4) |
| OIDC clients fail discovery, `issuer` mismatch, or `auth.<zone>` resolves to the edge from inside the cluster | AKS reads `kube-system/coredns-custom` only on a CoreDNS restart. The install's `coredns.sh` restarts it once per change; after a hand edit or an Argo prune run `kubectl -n kube-system rollout restart deployment coredns`. [Azure foundation](azure-foundation.md) "TLS back-channel and split-horizon DNS" |
| Certificates stay not Ready | The zone is not delegated yet (step 2): `dig +short NS <zone>`. cert-manager started before the Gateway API CRDs: `kubectl -n cert-manager rollout restart deploy/cert-manager`. More than 50 new certificates a week for one registered domain hits Let's Encrypt's limit: add tenants in batches (`edge.tenantSlugs`) |
| The hub realm bootstrap Job times out writing a client Secret | Cilium translates the `kubernetes` Service address before policy, so `apiServerCidrs` on `aks_api_server_service_ip/32` may not match. Use the endpoint addresses of `kubectl get endpoints kubernetes` as `/32` entries in hub `keycloak.realmBootstrap.network.apiServerCidrs`. Not hit on Tenant A or EC |
| Argo shows `repo-axle-charts` authentication errors after a few hours | The registry credential refresher (bootstrap `registryCredentialRefresher.azure`) did not run or lacks `AcrPull`: `kubectl -n argocd get cronjob argocd-registry-refresher` and its last Job's log. The first token, written by `repo-secrets.sh`, lives about three hours |
| `wait.sh platform` times out; Argo shows "could not find gateway.networking.k8s.io/HTTPRoute" (or Gateway, ClusterIssuer) | A fleet rendered before #1076 lacks `SkipDryRunOnMissingResource=true` on its first-wave Applications (seeded files: take the edit by hand). An Application already retrying keeps the sync options it started with: `kubectl -n argocd patch application <name> --type merge -p '{"status":{"operationState":{"phase":"Terminating"}}}'` (needs cluster-admin) |
| `wait.sh all` times out | The log names the Applications that are not healthy. Diagnose from the seat (section 3.7, section 5.1's command): an ExternalSecret "could not get secret data from provider" names the vault secret nothing wrote; a Degraded module names its Deployment. File it as a product defect; a sync stuck on a hook: [Argo CD bootstrap](argocd-bootstrap.md) "Stuck sync" |
| Applications of akaunting, twenty or documenso Degraded: `module-<name>-oidc` waits on `tenant--<slug>--keycloak-client-<name>` | The tenant realm had no client for the module (EC deviation 13). Fixed by #1129: re-render and merge once it is in the release |
| `models.sh` fails | Read its table in the job summary. A 404 means a role points at a deployment that does not exist: re-apply the `foundry` stage, then `terraform output -json` and re-render. A 429 means the model's quota is zero or exhausted: back to the bootstrap catalog, or request it (section 5.6) and re-run. A 401 or 403 means the llm-proxy identity: pod label `azure.workload.identity/use`, the federated credential `platform/llm-proxy`, and the Cognitive Services OpenAI User role on `ai-<prefix>-*`. An embedding with 3,072 dimensions means the request lost its `dimensions` parameter |
| `platform-sql.sh` fails | ClusterSecretStore `axle-platform` not Ready (the `external-secrets` identity), or the Job log names the database error. Re-run with `FORCE=1` after fixing |
| Axle MCP `operator_identity` works but every Control API tool returns `invalid token` | `hub/values.yaml` has no `controlApi.operator` block, or the pod has not rolled, so `OIDC_ISSUERS` is unset and auth.js returns a bare 401. Re-render (section 4.2) and run `operator-principal` (section 5.5). A 403 `human principal is in no hub-admin group` is the next failure: the account is not in Entra `axle-hub-admins`. The customer assistant's path, including when the block is present and the 401 remains, is [How to report a deployment issue](hub-admin-kit-install.md#how-to-report-a-deployment-issue) |
| `runners_list` returns 503 `runners are not configured` | `runners.controller` is false, so `runners.enabled` is false. That is the recorded choice. Set `runners.controller: true` in `install.yaml` and re-render when this hub should serve list and get. `hubRunners.allowWrites` stays false until create is a separate choice |
| Helm render fails with `mentionRouter is Mattermost-only` | The mention queue cannot be enabled when `controlApi.chat.provider` is `teams`. Set `mentionRouter.enabled: false`. Teams mentions stay on the hub gateway's msteams channel |
| Every sidecar logs `tenant mcp jwt refresh failed` with `503: tenant JWT signing is not configured` once a minute; the gateway logs `[bundle-mcp] failed to start server "<name>" (http://127.0.0.1:8090/mcp/<name>)`; the governed gateway logs no `axle.audit` line | A fleet generated before 2026-10-30 leaves hub `controlApi.tenantJwt` and `governedGateway.tenantJwt` at the chart default (off), so no tenant gets its governed MCP servers (they are all on the sidecar's JWT proxy), and the project sweep, fast path, runner card reports and hub Planka stay off. The install minted the key pair (`platform--control-api--TENANT-JWT-SIGNING-KEY` and `-PUBLIC-KEY`, `secrets.sh`): re-render the fleet (section 5.4 step 3) and merge. `identity-tokens` in the conformance suite fails on it |
| The governed gateway's start line shows `"signing":false`; `mcp-<name>` start lines show `"verifyingGatewaySignature":false` (the `gateway-signing` conformance check FAILs) | A fleet generated before 2026-10-30 leaves `governedGateway.signing` at the chart default (off), so every MCP server trusts unsigned `X-Axle-Tenant`, `X-Axle-Persona` and `X-Axle-Actor` headers with NetworkPolicy as the only guard. Re-render the fleet (section 5.4 step 3), merge, then run the install workflow: its `secrets.sh` step derives `platform--governed-gateway--PUBLIC-KEY` from the existing `-SIGNING-KEY`. Until then the new `mcp-<name>` pods wait for Secret `governed-gateway-public-key` and the old ones keep serving. The same re-render turns on the in-cluster render service when the release carries the `render` image |
| GitHub Apps installed on all repositories | Section 4.4, item 4 |

## 10. What Brightwire can and cannot see

Nothing leaves the tenant by default: Brightwire has no account, credential or network path into the installation.
The vendor relationship is GitHub issues, signed releases, an opt-in outbound installation status (release and
conformance results only) and, if the customer grants it, a time-boxed hub-admin account and the `cluster_readers`
entry for the operator seat (section 3.7), both revocable by the customer. Brightwire has no Control API access to the
hub. All of it is in the [MSP access runbook](msp-access.md).
