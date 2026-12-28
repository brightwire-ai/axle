# modules/hibernation

Pauses and resumes one installation from outside the cluster.

The Control API runs on the AKS cluster. It cannot stop that cluster and then keep running.
This module creates a small Consumption Logic App (the runner) and a user-assigned identity
that stop and start the cluster and the PostgreSQL and MySQL flexible servers. Targets are
fixed when Terraform applies. A caller cannot pass a resource id.

The workflow definition is `workflow.json.tftpl`. The azurerm 4.x `azurerm_logic_app_workflow`
resource cannot take a full definition, and this repository does not add another provider.
Terraform renders the file and deploys it with `azurerm_resource_group_template_deployment`.
Each recurrence workflow has its own deployment and its own `azurerm_logic_app_workflow`.
An Incremental deployment, deleted on its own, leaves the Logic App behind. The workflow
resource is what Terraform deletes, so setting `schedule` back to null or `keep_paused` to
false removes that workflow and it stops firing.

The module does not output the HTTP trigger URL. That URL is a secret. A caller with the
invoker role fetches it at run time.

## What it creates

- Identity `id-<prefix>-hibernation`.
- Workflow `logic-<prefix>-hibernation` (HTTP trigger). This is the runner.
- A custom role with read, start and stop on managed clusters and on PostgreSQL and MySQL
  flexible servers, assigned on each member resource id. No delete, no write, no wildcard.
  The role definition is stored on the subscription because Azure requires a parent for the
  definition. Nothing is assigned at the subscription or a resource group.
- A second custom role on the runner workflow only, so the identity can read its own run
  history. That is how a repeated call stays idempotent.
- When `control_api_invoker` is true, a third custom role on that same workflow for the
  Control API: read the workflow, read triggers, list the callback URL, read runs and read
  action outputs.
- When `schedule` is set, two weekly recurrence workflows (one pause, one resume). Every
  stop day is in the pause recurrence's `weekDays`, and every start day is in the resume
  recurrence's `weekDays`. They call the runner. They do not contain a second copy of the
  stop/start steps.
- When `keep_paused` is true (the default), a daily recurrence at 04:00 UTC. It calls the
  runner with operation `keep-paused`. That run never stops the cluster.
- When both result storage variables are set, a data role on that one blob container
  (read, add, write). No delete.

Tags from `tags` are applied, and the module sets `axle-plane` = `hibernation`.

## Inputs

| Name | Default | Meaning |
|---|---|---|
| `name_prefix` | | 3-6 lowercase letters and digits. |
| `location` | | Azure region. |
| `resource_group_name` | | Resource group for the identity and workflows. |
| `aks_cluster_id` | | The one cluster. |
| `postgres_server_ids` | `[]` | PostgreSQL flexible servers. May be empty. |
| `mysql_server_ids` | `[]` | MySQL flexible servers. May be empty. |
| `resume_wait_minutes` | `15` | Wait after starting databases before starting the cluster. |
| `verify_timeout_minutes` | `20` | How long to poll a member (and the cluster, on pause) after an accepted call. |
| `control_api_invoker` | `false` | Grant `control_api_principal_id` the invoker role. |
| `control_api_principal_id` | `null` | The principal for that role. |
| `schedule` | `null` | Weekly stop and start. Null means no weekly schedule. |
| `keep_paused` | `true` | Daily check while a pause is in force. |
| `result_storage_account_id` | `null` | Optional account for a copy of the result. Set with the container name. |
| `result_container_name` | `null` | Optional container for that copy. |
| `tags` | `{}` | Extra tags. |

`schedule` fields: `stop_days`, `stop_time` (`HH:MM`), `start_days`, `start_time`, `time_zone`.
`stop_days` and `start_days` are non-empty lists of `Sunday` through `Saturday`. There is one
stop time, one start time and one time zone. `time_zone` is a Windows time zone id, for example
`UTC` or `Central Standard Time`. Logic App recurrence does not accept an IANA name such as
`America/New_York`.

This is a breaking input change. `stop_days` and `start_days` replace the earlier single-day
fields `stop_day` and `start_day`. The module does not read the old names and does not convert
them. A caller renames each field and wraps the day in a list: `stop_day = "Saturday"` becomes
`stop_days = ["Saturday"]`, and `start_day = "Monday"` becomes `start_days = ["Monday"]`.
A configuration that still sets `stop_day` or `start_day` fails when Terraform reads the
variable. No installation in this repository sets `schedule`, so there is no migration of
existing values here. A caller of the module outside this repository makes the same rename.

A weeknight schedule stops Monday through Friday at 22:00 and starts Monday through Friday at
03:30. That is still one pause workflow and one resume workflow:

```hcl
schedule = {
  stop_days  = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"]
  stop_time  = "22:00"
  start_days = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"]
  start_time = "03:30"
  time_zone  = "Central Standard Time"
}
```

## Outputs

| Name | Meaning |
|---|---|
| `workflow_id` | Resource id of the runner workflow. |
| `workflow_name` | Name of the runner workflow. |
| `principal_id` | Principal id of the runner identity. |
| `identity_id` | Resource id of the runner identity. |

There is no output for the trigger callback URL, and the deployment template has no outputs.

## Runner contract

### Input

HTTP POST body:

```json
{
  "operation": "pause",
  "planId": "plan-2026-12-14",
  "planHash": "abc123"
}
```

`operation` is `pause`, `resume`, or `keep-paused`. Any other value makes the run fail with
code `InvalidOperation`. The body has no resource id, subscription id, or resource name.
`additionalProperties` is false. The trigger sets `EnableSchemaValidation`, so that schema
is enforced.

Every call is answered at once with HTTP 202 and the run name in the `x-ms-workflow-run-id`
header. Responses are asynchronous because Azure refuses a synchronous Response in a workflow
that runs one at a time. The later answer (accepted, the earlier record for a repeated
`planHash`, or a rejection) is at the URL in the `Location` header.

The result record is the output of the `result` action in the run. Run history gives a link
to it in `properties.outputsLink.uri`, not the record itself. A 202 is not the result.

### Order

Stop and start are HTTP POST actions with `DisableAsyncPattern`. ARM answers those calls
with 202 and a Location header. Without that option the Logic App polls the operation URL,
and that URL is authorized at subscription scope. This identity is assigned only on the
member resources, so the poll is 403 and the action is reported failed even though the stop
was accepted. 200 and 202 are both treated as accepted. The runner then polls each member
with GET, which the existing read actions allow.

Pause: read the cluster. If it is already Stopped, record `already-stopped` and continue.
Otherwise POST stop. If that call is not 200 or 202, or the cluster is not Stopped after
polling (every 60 seconds, up to `verify_timeout_minutes`), do not stop the databases.
Each database is recorded with operation `none`, outcome `skipped`, and detail
`cluster did not stop`. Stopping databases under a running cluster would break a live
installation. When the cluster is Stopped, stop each database that is not already Stopped,
then poll those databases the same way.

Resume: start each database that is not already Ready. If one database fails to start, keep
going. Bringing the cluster up is still the recovery direction. After a database start was
accepted, wait `resume_wait_minutes`, then start the cluster. Poll every member this run
started. If one database's outcome is `failed` and the cluster's is not, the run is `partial`.

Before a call the runner reads the current state (AKS `properties.powerState.code`,
flexible servers `properties.state`). Stopped already: outcome `already-stopped`, no stop
call. Running already (`Running` for AKS, `Ready` for a flexible server): outcome
`already-running`, no start call. Those members are verified.

A member whose call was accepted but which did not reach the desired state in time has
outcome `failed`, `verified` false, and a detail such as `did not reach Stopped in 20 minutes`.
`statusCode` stays the status of the stop or start call. The overall outcome is decided only
from the member list: `failed` when there are no members; `succeeded` when no member has
outcome `failed` (a keep-paused run that skips every member is `succeeded`, and `skipped`
alone does not make the run `partial`); `failed` when at least one member is `failed`, no
member is `succeeded`, `already-stopped`, or `already-running`, and no stop or start call
was accepted; otherwise `partial`.

### Idempotency

The trigger allows one run at a time. Its client tracking id is `planHash` + `-` + `operation`.
At the start, the runner lists earlier runs of this workflow with that id. If one exists, it
returns that run's `result` action and does not stop or start anything. If that earlier run
has no result action, the response outcome is `unknown` and the detail is
`an earlier run with this plan hash has no result record`. That is not a failed pause.
A second start with
the same `planHash` and `operation` waits for the first run, then returns the first result,
including when the first result failed. Use a new `planHash` to try again.

Run history is the record. A blob is not required, because a Consumption Logic App may not
be able to reach a private storage account.

### Keep-paused

Azure restarts a stopped database server by itself. It does not restart the cluster.
An operator may start the cluster with the CLI during a pause. The daily check must not
undo that. Resume through the runner whenever possible, so the run history shows a resume
and the next daily check does not stop databases out from under a cluster you started.

Operation `keep-paused` reads the cluster first. If it is not `Stopped`, the runner acts
on nothing. Every member is recorded with outcome `skipped` and detail
`cluster is running; keep-paused does nothing`. It never issues a stop to the cluster.

If the cluster is `Stopped`, it lists recent succeeded runs and finds the newest whose
tracking id ends with `-pause` or `-resume` (not `-keep-paused`). Only when that run is a
pause does it stop database members that are not `Stopped`. The cluster is recorded
`already-stopped` and is not stopped again. If the newest run is a resume, or the scan
cannot find one, it does not stop anything and records each member as `skipped` with
detail `pause is not in force`. The scan reads up to 8 pages of 50 succeeded runs.

### Schedule

`stop_days` go on the one pause workflow, and `start_days` go on the one resume workflow, as the
recurrence `weekDays`. A list of five days is still two workflows, not one workflow per day.

Every recurrence has a start time in the past. Without one, Azure runs a recurrence once as soon as it is
created, so adding a weekly schedule would pause the installation on apply.

Weekly workflows POST to the runner. `planId` is `schedule`. `planHash` is `schedule-`
plus the date in the schedule time zone (`yyyy-MM-dd`). The runner's client tracking id
is that hash plus the operation. The plan hash (operation plus the local date) allows one
scheduled pause and one scheduled resume per day. A second pause the same local day returns
the first pause record, and a second resume returns the first resume record. Stop and start
on the same calendar day both run, because they are different operations.
The daily check uses `planId` `keep-paused` and `planHash` `keep-paused-` plus the UTC date.
The result record is on the runner workflow, not on the small recurrence workflow.

### Result record

The `result` action output:

```json
{
  "planId": "plan-2026-12-14",
  "planHash": "abc123",
  "operation": "pause",
  "startedAt": "2026-12-14T22:00:01Z",
  "endedAt": "2026-12-14T22:21:10Z",
  "runName": "08500000000000000000000000000CU00",
  "outcome": "succeeded",
  "members": [
    {
      "resourceId": "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-example/providers/Microsoft.ContainerService/managedClusters/example",
      "operation": "Microsoft.ContainerService/managedClusters/stop/action",
      "statusCode": 202,
      "state": "Stopped",
      "verified": true,
      "outcome": "succeeded",
      "detail": ""
    },
    {
      "resourceId": "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-example/providers/Microsoft.DBforPostgreSQL/flexibleServers/example",
      "operation": "none",
      "statusCode": 200,
      "state": "Stopped",
      "verified": true,
      "outcome": "already-stopped",
      "detail": ""
    }
  ],
  "resultBlob": { "written": false, "skipped": true }
}
```

`operation` on a member is the provider action that was called, or `none`. `statusCode` is
the stop or start HTTP status, or the read status when no stop or start was called.
`state` is the state after the verification poll, or the state that showed the member was
already stopped or running. `verified` is true when that state is the desired state.
`detail` is empty when unused. A timeout looks like `did not reach Stopped in 20 minutes`.
The example above is `succeeded` because neither member has outcome `failed`. The same rule
makes a keep-paused run `succeeded` when every member is `skipped`. A member outcome is
`succeeded`, `failed`, `skipped`, `already-stopped`, or `already-running`. The run outcome
is `succeeded`, `partial`, `failed`, or, on the early idempotent response only, `unknown`.

`resultBlob.written` is false and `skipped` is true when storage variables are unset.
When they are set, a failed write sets `written` to false and `statusCode` to the storage
HTTP status. The run still finishes. The blob path is
`<operation>/<planHash>.json` in the given container. Private-network storage is often
unreachable from a Consumption Logic App. Leave the variables unset in that case.
The `result` action is the source of truth either way.

## Resume by hand

Resume through the runner whenever possible, including this path. Starting the cluster with
the CLI during a pause leaves the last successful run as a pause, and the daily check will
not stop the cluster, but it also will not know that you meant to resume.

Use this when the cluster is stopped and the Control API is down. Sign in with an identity
that may run the workflow (the invoker role, or a broader operator role you already hold).
Replace the placeholders. Do not save the callback URL in git or in Terraform.

```sh
az account set --subscription "<subscription-id>"

URL=$(az rest --method post \
  --uri "https://management.azure.com<workflow-id>/triggers/request/listCallbackUrl?api-version=2016-06-01" \
  --query value --output tsv)

curl -sS -D - -o /dev/null \
  -H "Content-Type: application/json" \
  -d '{"operation":"resume","planId":"manual","planHash":"manual-1"}' \
  "$URL"

# The x-ms-workflow-run-id header is the run name. Then read the record (repeat until it exists):
LINK=$(az rest --method get \
  --uri "https://management.azure.com<workflow-id>/runs/<run-name>/actions/result?api-version=2016-06-01" \
  --query properties.outputsLink.uri --output tsv)
curl -sS "$LINK"
```

In the portal: open the runner workflow, choose Run, and paste the same JSON body.
Open the run and the `result` action. A second resume with the same `planHash` returns
the first result and does not start the cluster again. Use a new `planHash` for a new attempt.

Role assignment can take a few minutes after apply. If the first run is forbidden, wait
and run it again with a new `planHash`.

## What still costs money while paused

Stopping the cluster and the database servers stops those compute charges. These keep billing:

- Disks: node OS disks, persistent volumes, and any other managed disks.
- Public IP addresses, the load balancer or Application Gateway, and a NAT gateway if you use one.
- The container registry.
- Key Vaults.
- Private endpoints and Private DNS.
- Database storage and backups (compute for a stopped flexible server stops; storage does not).
- Log Analytics retention for data already stored.
- This Logic App (Consumption is billed per action; a paused installation still runs the daily check if `keep_paused` is on).

## Limits and live checks

Checked on a live installation on 2026-12-15 (one AKS cluster, one PostgreSQL server):

- Pause took 3 minutes 20 seconds. Both members were confirmed Stopped and no nodes were left.
- Resume took 17 minutes 26 seconds, 15 of them the configured wait. The workloads were ready about 6 minutes later.
- A repeated `planHash` returned the first record and changed nothing.
- The daily check did nothing while the cluster ran, and recorded `already-stopped` while it was paused.
- An unknown operation failed with `InvalidOperation`.
- The custom roles were created, and a second `terraform plan` showed no change.

Not checked live: a weekly schedule, including a recurrence whose `weekDays` lists several days,
the Logic Apps validate operation for that recurrence, one scheduled pause and one scheduled
resume on the same local day, the daily check stopping a database that Azure started again,
MySQL, the result blob, and a failed or partial pause. Run history (90 days by default) bounds
how long the daily check can see the last pause.

After a change to `workflow.json.tftpl`, render it and send it to the Logic Apps validate operation
(`Microsoft.Logic/locations/<location>/workflows/<name>/validate`, API version 2019-05-01). It creates
nothing, and it catches limits that `terraform test` cannot, such as eight nesting levels.

Other limits:

- Azure starts a stopped PostgreSQL flexible server again after 7 days. `keep_paused` stops
  that database on the daily check while the cluster is still Stopped and the last successful
  pause or resume run is a pause. It does not stop the cluster.
- Azure starts a stopped MySQL flexible server again after 30 days. The daily check uses the same path for MySQL as for PostgreSQL.
- The runner does not stop disks, public IPs, NAT, the registry, key vaults, or private endpoints.
- A Consumption workflow cannot reach a storage account that allows only private endpoints.
  The result blob is optional for that reason.
- A `planHash` repeated more than 100 times returns `unknown` instead of the first record. It changes nothing.
- One run at a time. A resume waits until a pause that is already running has finished.
- Custom role changes can take several minutes to become usable.
