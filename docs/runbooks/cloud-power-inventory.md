# Cloud power inventory

A hub admin, a hub agent, or the hub admin assistant can list what this installation could pause, the service impact, and what would keep billing. The list is read-only. It does not stop or start anything.

## Support matrix

The matrix is data in `services/control-api/src/cloud/power-matrix.json` (`cloud-power-matrix.v1`). One row per provider and resource type:

| Field | Meaning |
|---|---|
| `provider` | `azure` or `gcp` |
| `resourceType` | the provider resource type |
| `label` | a short name for the row |
| `supported` | whether pause and resume exist for that type |
| `pause`, `resume` | the operation names when `supported` is true, otherwise null |
| `impact` | what stops working |
| `keepsBilling` | what still costs money while paused, including a provider restart limit when the row states one |
| `reason` | why a row is unsupported, otherwise null |
| `docs` | an `https` link to the provider documentation the row was checked against |

Every row has a documentation link. An unsupported row has a reason and null pause and resume. A resource type that is not in the matrix is still listed, with reason `not in the support matrix`.

The matrix includes the Azure rows and Google Cloud rows.

## Inventory

`GET /api/fleet/cloud-power` and the Axle MCP tool `cloud_power_inventory` return `cloud-power-inventory.v1`. The tool calls that route as the signed-in session. It holds no cloud credential.

Callers:

| Caller | What admits them |
|---|---|
| Hub token | the hub credential |
| Human hub admin | hub realm, and `fleet:read` |
| Hub agent | hub-bound, with `fleet:read` or `cloud-power:read` |
| Hub admin assistant | the restricted assistant scope `assistant:cloud-power-read` |

A spoke token, a spoke agent, a spoke admin, and a tenant token are refused. A poller assistant, which does not hold `assistant:cloud-power-read`, is refused.

Optional query `provider` is `gcp` or `azure`. Omitted, the route uses this installation's `AXLE_CLOUD_PROVIDER`. Any other name is `400`.

### Azure

The adapter lists resources in `AZURE_SUBSCRIPTION_ID` whose tag `axle-installation` (override `CLOUD_POWER_TAG_KEY`) equals this installation's mark. The mark is `CLOUD_POWER_INSTALLATION`, or `AXLE_KEYVAULT_PREFIX` when that is unset. A resource without that mark is left out, even if the list call returned it.

Each kept resource has its id, name, type, live `state` when the type can pause, and the matrix fields (`supported`, `pause`, `resume`, `impact`, `keepsBilling`, `reason`, `docs`). A failed state read sets `state` to `unknown` and adds the id under `unavailable`. The other resources are still returned.

`runner.installed` is true only when `CLOUD_POWER_RUNNER_WORKFLOW_ID` is set. `runner.name` is `CLOUD_POWER_RUNNER_WORKFLOW_NAME`, or null. Those two settings are the Terraform outputs `hibernation_workflow_id` and `hibernation_workflow_name`. An empty id means the hibernation module is off and no power runner is installed. The route does not start that workflow.

On the hub chart, set `controlApi.cloudPower.runnerWorkflowId` and `controlApi.cloudPower.runnerWorkflowName` from those outputs. `controlApi.cloudPower.installation` overrides the ownership mark. Leave it empty to use the key vault prefix.

Absent subscription, mark, or workload-identity settings still answer `200`. `resources` is empty and `unavailable` names the reason. That is not `not supported yet`.

### Google Cloud

The GCP adapter lists resources in `GCP_PROJECT` whose label `axle-installation` (override `CLOUD_POWER_TAG_KEY`) equals this installation's mark. The mark is `CLOUD_POWER_INSTALLATION`, or `GCP_PROJECT` when that is unset. Unlabelled resources, and resources labelled for another installation, are left out.

The live list is GKE clusters, Cloud SQL instances, and Compute Engine instances. GKE Autopilot is unsupported: no cluster stop; tenant-level scale to zero is the lever. Cloud SQL and Compute Engine instances are supported. With no runner workflow id the reason is `runner not installed`. The inventory does not stop or start anything.

Unset `GCP_PROJECT` fails closed. The route still answers `200`. `resources` is empty and `unavailable` names the reason. No cloud API is called. That is not `not supported yet`.

### Other providers

A request for a provider other than this installation's still answers `not supported yet`. `resources` is empty and `runner.installed` is false. That provider is not queried.

### Opt-in read grant

The Control API identity has no power-state read until an installation opts in. The grant is in `terraform/azure`, opt-in and default off: `control_api_power_reader_enabled` and `control_api_power_reader_scope`, custom read-only role `axle-<prefix>-cloud-power-reader`.

Set `control_api_power_reader_enabled = true` and `control_api_power_reader_scope` to the subscription (`/subscriptions/<id>`). The inventory lists that subscription, so a resource-group scope can make the list fail; the failure is reported under `unavailable`.

The role grants only read actions: list resources in the subscription, and read an AKS cluster, a PostgreSQL flexible server, and a MySQL flexible server. It has no stop, start, write, or delete. Default is off, so an existing install does not change until someone plans and applies it.

### Opt-in read grant (Google Cloud)

The Control API identity has no cloud power inventory read on Google Cloud until an installation opts in. The grant is in `terraform/gcp`, opt-in and default off: `control_api_power_reader_enabled` (default false), custom role `axleControlApiPowerReader`, project scope.

The role grants only `cloudsql.instances.get`, `cloudsql.instances.list`, `compute.instances.get`, `compute.instances.list`, `container.clusters.get`, and `container.clusters.list`. It has no stop, start, write, or delete.

The root sets label `axle-installation` from `installation`, defaulting to `project_id`.

### Audit

A successful read appends `cloud-power.read` on the hub audit stream, subject `fleet/cloud-power`. The record is the provider, resource count, unavailable count, whether a runner is installed, and `reason` when the provider is not supported yet. It does not include resource ids.
