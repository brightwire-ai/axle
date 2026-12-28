# Azure cost standard

One standard for Brightwire customer installs on Azure. A hub admin applies this profile and reports deltas on the repository's cost-standard tracking issue. Do not write a separate per-customer cost plan.

Dollar figures on this page are the estimates in that issue, at Tenant D pay-as-you-go rates. They are estimates, not a quote. Anything this page could not verify is marked TODO or called out as not reconciled.

The opt-in in Terraform is `cost_profile = "small"` on `terraform/azure/envs/_template`. It is not `profile = "small"`. `profile` is the older plan 7.1 sizing switch (`small`, `standard`, `ci-ephemeral`) and stays as it is. `cost_profile` defaults to `default`, which adds no settings, so an install that does not set it keeps today's resources.

## Why Tenant D and Tenant A overspent

Both installs started on the template's A17 defaults: 3× E4as, PostgreSQL General Purpose, Application Gateway for Containers, and uncapped logs. Each hub admin then built a cost plan of their own. This page replaces those plans.

Tenant D, baseline 9–11 November: about $1,664 per month (about $1,459 infrastructure plus about $205 of AI tokens). After the live cuts (logs down 75% with a 5-minute interval, reduced streams, and a 1 GB/day cap; AKS Free tier; NAT replaced by load-balancer egress; the extra worker pool removed; gateway requests trimmed), the fixed run rate is about $1,092 per month. Billing after those changes is not reconciled yet.

Tenant A (demo): the hub-admin plan saves about $300 per month while the environment is running (logging, database tier, registry tier, node disks). It keeps 2+2 nodes because they are 80–83% CPU-reserved; the earlier `demo-power` hibernation script is superseded by the Terraform hibernation module (`terraform/azure/modules/hibernation`).

Tenant A measured, 2026-12-15: $786 over the 30 days to 14 December (Cost Management, actual cost), of which virtual machines $379, PostgreSQL $121, Log Analytics $117 and disks $57. Weekend hibernation started partway through that window. It stops the cluster and the database for about 54 of 168 hours a week. See [Measured on Tenant A](#measured-on-tenant-a).

## Small profile

Estimates below are the issue's EC pay-as-you-go figures.

| Item | Standard | $/mo (estimate) |
|---|---|---:|
| AKS | Free tier, 2× D2as_v6 system + 2× D4ads_v6 workers, ephemeral worker OS disks | ≈$501, disks included |
| Ingress and egress | NGINX Gateway Fabric on the cluster load balancer, no NAT, no Application Gateway for Containers | ≈$26 |
| PostgreSQL / MySQL | Flexible Server B2s, 32 GiB, single server / B1ms | ≈$68 |
| ACR, private endpoints, and DNS | left as the sizing profile set them | ≈$99 |
| Logs | reduced streams, 1 GB/day cap, 30-day retention | ≈$50 |
| **Infrastructure total** | | **≈$750** plus AI usage |

These figures are the issue's unreconciled estimates. They are not a bill, and they are not a total recomputed for each sizing profile. The five priced rows sum to $744, which the issue rounds to about $750. The about $99 line is the issue's estimate for ACR, private endpoints, and DNS as one bundle. This profile does not retune that bundle, so the result moves with the sizing profile: `standard` keeps Premium ACR and its private endpoint, and plan 7.1 `small` keeps Standard ACR without a registry private endpoint. About $750 is the issue's target, not the calculated total of both configurations.

`cost_profile = "small"` sets the rows the template can express. `profile_overrides` still wins field by field.

| Setting | Value the small cost profile sets |
|---|---|
| AKS tier | Free |
| System pool | 2× `Standard_D2as_v6`. OS disks stay Managed. The `as` size has no local disk, so Ephemeral is not available on it. |
| Workload pool | 2× `Standard_D4ads_v6`, Ephemeral OS disks at the template's existing 128 GiB. Availability zones are not changed. |
| Egress | NAT off. AKS uses the load balancer's outbound IP. |
| Edge | `edge_type = "ngf"` (NGINX Gateway Fabric). The template already has this toggle. Application Gateway for Containers is not created. |
| PostgreSQL | `B_Standard_B2s`, 32 GiB (`32768` MiB) on a new server, high availability off. Burstable Flexible Server has no zone-redundant HA. The issue's line is a single server. An existing server keeps its live allocated size (below). |
| MySQL | `B_Standard_B1ms`, which is already the sizing-profile default. The profile sets it so the standard does not drift if a sizing profile changes later. |
| Logs | Container Insights preset `reduced` (drops `Microsoft-Perf` and `Microsoft-ContainerInventory`; keeps container logs and `Microsoft-KubeEvents`), daily cap 1 GB, retention 30 days. |

The collection interval stays 1 minute. The 5-minute interval is what Tenant D used in the live cuts above. It is not a row in the standard table, so the profile does not set it. A hub that wants it sets `profile_overrides.container_insights_interval = "5m"` and reports that on the issue. The interval does not thin container logs or Kubernetes events.

What the profile does not change, on purpose:

- ACR SKU and private endpoints, until an override says otherwise. On `profile = "standard"` the registry stays Premium with a private endpoint. On `profile = "small"` it stays Standard without a registry private endpoint. Private DNS zones stay with them. The public edge record does not: see the adopt section. The ≈$99 line is the issue's estimate for that bundle, qualified above.
- Foundry capacity and the model catalog.
- The `axle-profile` tag and every other tag. Adding a tag on the default path would show up in an existing install's plan.

Worker OS disk size is the template's existing 128 GiB default, not a new size from the issue. `Standard_D4ads_v6` has a 220 GiB temp disk (Microsoft Learn, Dadsv6 series), so 128 GiB fits. `Standard_D2as_v6` has no local disk, so the system pool stays Managed. Confirm both SKUs, their restrictions, and the zones they share before apply ([Azure hub install](azure-hub-install.md) P3). East US 2 has already refused sizes (`NotAvailableForSubscription` on the `as_v5` family during the Tenant A install). The overlay does not change zones: `standard` keeps 1–3, and plan 7.1 `small` keeps 1–2.

If `D4ads_v6` is not offered, override the worker size and the disk type together. An `as_v6` size (Dasv6) has no local disk and does not support Ephemeral OS disks, so set `workload_os_disk_type = "Managed"` and a disk size that SKU accepts. An override already present in `profile_overrides` still wins over this overlay. Review it so an old size override is not left on Ephemeral by accident. TODO: no fallback SKU is priced here.

An existing install sets the storage override before the first plan. Both plan 7.1 profiles request `131072` MiB, and the Postgres module sets `auto_grow_enabled = true`, so the live disk may already be larger than 128 GiB. 32 GiB is the size for a server this profile creates. It is not a shrink.

```hcl
profile_overrides = {
  postgres_storage_mb = 131072 # the live allocated size, in MiB
}
```

Merge that key into an overrides block the install already has. Read the allocated size from the server, not from this example, when auto-grow has moved it.

The locked provider, azurerm 4.81.0, forces a new server when `storage_mb` gets smaller. The plan proposes replacing the PostgreSQL server. The server resource has no `prevent_destroy`. The platform and tenant database resources do, and that can stop the plan on a database destroy that looks unrelated to the disk size. A plan that replaces the PostgreSQL server, or destroys or replaces a database, is a stop. Do not apply it. Pin `postgres_storage_mb` to the live size and plan again.

This includes an install that already uses plan 7.1 `profile = "small"`. That profile is already NGINX Gateway Fabric, load-balancer egress, and AKS Free. The cost overlay still changes storage, the Postgres SKU from General Purpose to Burstable, the VM sizes, worker disks from Managed to Ephemeral, and the log cap from 2 GB/day to 1 GB/day.

Other plan results to review before apply:

- **Do not change the tier of an existing PostgreSQL server in place.** On Tenant D a General Purpose to Burstable apply was accepted on 2026-11-13 and never finished. The server stayed in `Updating`, could not be restarted or stopped, and had to be replaced by a point-in-time restore. A plan that shows `sku_name` changing on a live server is a stop. Keep the current SKU with `profile_overrides.postgres_sku_name` (and `profile_overrides.postgres_ha_enabled` where HA is on). To reach B2s, create a new server, dump and restore, then move the endpoint.
- A VM size change or a switch to Ephemeral OS disks replaces the node pools.
- On `profile = "standard"`, plan the edge and egress together. The public record moves from the Application Gateway for Containers CNAME to an A record for NGINX Gateway Fabric, and NAT off replaces the egress IP. Private DNS zones stay as the sizing profile set them. After apply, write `fleet-inputs.json` again with `terraform output -json` and re-run the fleet generator so the edge and egress values match.

## Optional levers

These are not applied by `cost_profile = "small"`. The issue's figure for taking them is about $560 per month fixed. The three priced levers below sum to about −$137 (about $613 from the issue's $750). About $560 also depends on the spot pool, which the issue does not price. That gap is in the issue. This page does not fill it in.

- One system node, about −$84, and less resilient. Set `profile_overrides.system_node_count = 1`. The standard itself stays at two system nodes.
- ACR Standard without a private endpoint when private networking is not required, about −$38. Set `profile_overrides.acr_sku = "Standard"`. The registry private endpoint exists only when private endpoints are on and the SKU is Premium, so Standard drops that endpoint and leaves the other private endpoints in place. The registry is then public, behind Entra RBAC and its firewall. Do not set `private_endpoints_enabled = false` to chase this number.
- Consolidate Key Vault endpoints, about −$15. Follow-up. Not in this profile. The template still creates a vault per tenant plus the platform and admin vaults.
- A spot pool for batch jobs. Follow-up. The AKS module has no spot pool, and the issue gives it no price.
- An overflow worker pool that scales from zero, instead of a fixed extra node. Not part of `cost_profile = "small"`. Set `workload_extra_pool` with `min_count = 0` and `max_count`, and set `workload_min_count` and `workload_max_count` when the main pool's autoscaler is already on. Both pairs default unset, so an install that sets nothing keeps a fixed count. See [Azure foundation](azure-foundation.md), "Workload pool autoscaling".

No compute reservations. That is Brightwire policy. This profile does not buy them.

Getting below about $500 per month likely needs a shared Brightwire Azure hub with small customers as spokes. That is a separate costing item, not this profile.

## Demo overlay

A demo uses the same profile, and hibernates by default between tests using `hibernation.enabled = true` (`terraform/azure/modules/hibernation` with a multi-day `schedule` and `keep_paused = true`) and the governed pause/resume flow (`cloud_power_inventory` and `cloud_power_request`). See [Azure foundation](azure-foundation.md), "Hibernation and governed pause/resume", and [Cloud power inventory](cloud-power-inventory.md).

Application Gateway for Containers keeps billing while the cluster is hibernated. NGINX Gateway Fabric does not add that gateway charge, which is why the profile uses it, and why a demo that still has Application Gateway for Containers will not see the hibernation saving on the gateway.

## How a hub admin adopts it

Do this in the installation's own Terraform root, `terraform/azure/envs/_template`, on that install's git-ignored `terraform.tfvars`. Do not commit customer values, and do not edit another customer's file.

```hcl
cost_profile = "small"
```

An install that already has a PostgreSQL server also pins storage before the plan. `131072` is what the plan 7.1 profiles request. Use the live allocated size when it is different:

```hcl
profile_overrides = {
  postgres_storage_mb = 131072
}
```

Leave `profile` as that install already set it. Switching `profile` from `standard` to `small` selects the older plan 7.1 shape, not this standard.

Then use the install's normal Terraform path ([Azure hub install](azure-hub-install.md), section 3). Sign in as that install's Terraform identity, init with its `backend.hcl` if the working directory is new, and run `terraform plan`. Review the plan against the caveats above. A plan that replaces the PostgreSQL server or a database is a stop. Apply only after that review, with the same staged applies the install already uses. On `standard`, apply the edge and egress change together, then regenerate the fleet inputs. Nothing in this repository applies a subscription.

`profile_overrides` still wins. Use it to keep a value Azure will not change in place, and report that choice on the issue.

## Measured on Tenant A

- **Logs.** `Perf` was 46% of ingestion and `ContainerInventory` 28%. With the default preset the 2 GB/day cap was reached every full day, so container logs were dropped for the rest of that day. The `reduced` preset, the 5-minute interval and the 1 GB/day cap were applied on 2026-12-15. The apply changes the workspace and the data collection rule in place. Nothing restarts.
- **Read the usage history first.** `Perf` holds the per-container CPU and memory history that right-sizing needs. Query it before you select `reduced`. A day that reached the cap has no samples after that point.
- **Requests, not usage, set the node count.** Nodes ran at 4–7% CPU while requests filled them. The two agent gateways reserved 3.5 and 4 GiB and used about 1.5 GiB of process memory each. Reserving 2.5 and 3 GiB, with limits unchanged, removed the need for a third worker.
- **Overflow instead of a fixed extra node.** An extra worker pool with the cluster autoscaler at minimum 0 and maximum 1 costs nothing while it is empty. A pod that did not fit was running on a new node in about 2.5 minutes. `workload_extra_pool` takes optional `min_count` and `max_count` (a minimum of 0 is allowed) and a `name` for a pool that already exists. The main pool's `workload_min_count` and `workload_max_count` declare an autoscaler that was turned on by hand, so a full plan does not turn it off. Both pairs stay unset unless the install sets them. Import steps are in [Azure foundation](azure-foundation.md), "Workload pool autoscaling".
- **PostgreSQL to Burstable B2s, by dump and restore.** On 2026-12-15 seven databases (about 184 MB) moved from a D2ds_v5 server with 128 GiB to a new B2s server with 32 GiB. Sign-in and the apps were interrupted for about 4 minutes. A rehearsal against the live server came first and found a missing extension (`pg_trgm`). Create every extension before the restore, and compare row counts before you move the endpoint. After the move the server ran at about 5% CPU and 36% memory.
- **A stopped PostgreSQL server starts again after 7 days.** Azure does this by itself. Put a date on the deletion of the old server, and point every pause and resume schedule at the new one.
- **Weeknight stop.** Since 2026-12-15 the cluster and the database also stop on weeknights. Kubernetes CronJobs with a short starting deadline skip a run that falls in the stop, so move them to after the start.

## Where to report deltas

Open or comment on the cost-standard tracking issue in this repository. Post per-customer deltas and blockers there.

Still unverified, as the issue states them:

- Tenant D billing after the live cuts is not reconciled yet.
- Tenant A billing after the 2026-12-15 cuts is not reconciled yet.
