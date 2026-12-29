# Runbook: `_Default` log exclusions, flow-log sampling, and axle-mysql tier

Low-risk cost changes from the November 2026 right-sizing review. Terraform
changes the GKE logging components, VPC flow-log sampling, and the `axle-mysql`
tier. The `_Default` sink exclusions are not a Terraform apply: the sink is
created by Google, and this repo records the filters without attaching them.

Nothing in this runbook is applied by opening or merging the pull request.
Do not run the `gcloud logging sinks update` commands until a person has
previewed the filters and intends to change the live project.

`axle-pg` stays `db-custom-2-7680` and REGIONAL. This runbook does not change
it.

> **Update 2026-12-15 (COST-DEC):** `axle-pg` is now ZONAL (`postgres_availability_type`
> in the installation's GCP environment root). Changed live with `gcloud sql instances patch axle-pg
> --availability-type=ZONAL` in a 02:00 CT window. The REGIONAL checks below describe the November
> change and no longer hold: a plan after that date shows no availability diff for `axle-pg`.

## What Terraform changes

| Resource | Before | After |
|---|---|---|
| GKE `logging_config.enable_components` | `SYSTEM_COMPONENTS`, `WORKLOADS`, `APISERVER`, `CONTROLLER_MANAGER`, `SCHEDULER` | `SYSTEM_COMPONENTS`, `WORKLOADS` |
| GKE monitoring components | unchanged | `APISERVER`, `CONTROLLER_MANAGER` and `SCHEDULER` dropped (December 2026, see below) |
| VPC flow logs on the GKE subnet and the Cloud Run render subnet | sampling `0.5` | sampling `0.1` |
| `axle-mysql` tier | `db-custom-1-3840` (1 vCPU, 3.75 GB), ZONAL | `db-g1-small` (shared core, 1.7 GB), ZONAL |
| `axle-pg` tier and availability | `db-custom-2-7680`, REGIONAL | unchanged |

Flow-log sampling and the MySQL tier are wired in
the installation's GCP environment root (`flow_log_sampling`, `mysql_tier`).
This repository ships the GKE and SQL modules under `terraform/gcp/modules/`.
Logging components are the GKE module default.

## Terraform plan and apply

Plan and apply follow [Terraform from GitHub Actions](terraform-ci.md). Apply
is `workflow_dispatch` of `.github/workflows/terraform.yml` on `main`, after
the `terraform-apply` environment approves. A draft pull request does not run
the plan job.

On the plan, confirm all of the following before apply:

- `module.gke.google_container_cluster.this` updates in place. `logging_config`
  drops `APISERVER`, `CONTROLLER_MANAGER` and `SCHEDULER`. It is not a replace.
  `monitoring_config` is unchanged.
- `module.network.google_compute_subnetwork.gke` updates `flow_sampling` from
  `0.5` to `0.1`. If the render service is enabled,
  `module.render.google_compute_subnetwork.render` does the same. Neither is a
  replace.
- `module.sql.google_sql_database_instance.mysql` updates `settings.tier` from
  `db-custom-1-3840` to `db-g1-small` in place. It must not be a replace
  (a replace would rebuild the instance).
- `module.sql.google_sql_database_instance.postgres` has no tier change and no
  availability change. It stays REGIONAL.

The MySQL machine-type change restarts `axle-mysql`. Expect a few minutes
where Books (Akaunting) cannot reach MySQL. Postgres, Keycloak, LiteLLM,
Mattermost and the Control API use `axle-pg` and are not restarted by this
change. `db-g1-small` is shared-core and has no Cloud SQL SLA. October 2026
memory p95 was about 790 MB of 3.75 GB, and connection count was about 8.
Rollback is `mysql_tier = "db-custom-1-3840"` and another apply, which
restarts MySQL again.

Subnet flow-log and GKE logging-component updates do not recreate nodes or
the cluster.

## `_Default` sink exclusions

`$PROJECT_ID` is `project_id` in the gitignored tfvars for
the installation's GCP environment root. On this hub that is `example-project-b`.

These commands need permission to update logging sinks (Logging Admin, or
`roles/logging.configWriter`). They do not run from Terraform. The filters
are the `default_log_exclusions` output. The strings live in
`terraform/gcp/modules/logging-exclusions/main.tf` and the installation
environment root re-exports them. Filters are one
line and contain no commas, because `gcloud` splits `--add-exclusion` on
commas.

Read the sink first. Exclusions should be empty before the first run. If a
name below already exists, skip that command or use `--update-exclusion`
with the same `name` and `filter`.

```sh
PROJECT_ID=example-project-b
gcloud logging sinks describe _Default \
  --project="$PROJECT_ID" \
  --format='yaml(destination,filter,exclusions)'
```

Preview each filter with a read before adding it. Each preview prints five
recent matches and changes nothing. Confirm the lines are the noise you
expect: kube-system below WARNING, Argo CD controller and repo-server info,
spoke nginx access lines (they start with an address, then ` - `), llm-proxy
info, and DEBUG. WARNING and ERROR from those workloads should not appear
in the preview.

```sh
gcloud logging read \
  'resource.type="k8s_container" AND resource.labels.namespace_name="kube-system" AND severity<WARNING' \
  --project="$PROJECT_ID" --freshness=1d --limit=5 \
  --format='value(timestamp,severity,resource.labels.namespace_name,resource.labels.container_name)'

gcloud logging read \
  'resource.type="k8s_container" AND resource.labels.namespace_name="argocd" AND (resource.labels.container_name="application-controller" OR resource.labels.container_name="repo-server" OR resource.labels.pod_name=~"^argocd-application-controller" OR resource.labels.pod_name=~"^argocd-repo-server") AND (severity=INFO OR textPayload=~"level=info" OR jsonPayload.level="info")' \
  --project="$PROJECT_ID" --freshness=1d --limit=5 \
  --format='value(timestamp,severity,resource.labels.pod_name,resource.labels.container_name)'

gcloud logging read \
  'resource.type="k8s_container" AND resource.labels.container_name="nginx" AND resource.labels.namespace_name=~"^spoke-" AND textPayload=~"^[0-9a-fA-F:.]+ - "' \
  --project="$PROJECT_ID" --freshness=1d --limit=5 \
  --format='value(timestamp,resource.labels.namespace_name,resource.labels.pod_name,textPayload)'

gcloud logging read \
  'resource.type="k8s_container" AND resource.labels.namespace_name="platform" AND (resource.labels.container_name="litellm" OR resource.labels.container_name="llm-proxy" OR resource.labels.pod_name=~"^llm-proxy-") AND (severity=INFO OR textPayload=~"^INFO[: ]" OR jsonPayload.level="INFO")' \
  --project="$PROJECT_ID" --freshness=1d --limit=5 \
  --format='value(timestamp,severity,resource.labels.container_name,textPayload)'

gcloud logging read \
  'severity=DEBUG' \
  --project="$PROJECT_ID" --freshness=1d --limit=5 \
  --format='value(timestamp,resource.type,logName)'
```

Add the exclusions. `_Required` audit logs are not routed through `_Default`
and are not affected. Each command adds one exclusion and leaves the sink
filter and destination as they are.

```sh
gcloud logging sinks update _Default --project="$PROJECT_ID" \
  --add-exclusion='name=axle-kube-system-below-warning,description=Drop kube-system container logs below WARNING,filter=resource.type="k8s_container" AND resource.labels.namespace_name="kube-system" AND severity<WARNING'

gcloud logging sinks update _Default --project="$PROJECT_ID" \
  --add-exclusion='name=axle-argocd-controller-repo-info,description=Drop Argo CD application-controller and repo-server INFO,filter=resource.type="k8s_container" AND resource.labels.namespace_name="argocd" AND (resource.labels.container_name="application-controller" OR resource.labels.container_name="repo-server" OR resource.labels.pod_name=~"^argocd-application-controller" OR resource.labels.pod_name=~"^argocd-repo-server") AND (severity=INFO OR textPayload=~"level=info" OR jsonPayload.level="info")'

gcloud logging sinks update _Default --project="$PROJECT_ID" \
  --add-exclusion='name=axle-spoke-nginx-access,description=Drop spoke site and docs nginx access logs,filter=resource.type="k8s_container" AND resource.labels.container_name="nginx" AND resource.labels.namespace_name=~"^spoke-" AND textPayload=~"^[0-9a-fA-F:.]+ - "'

gcloud logging sinks update _Default --project="$PROJECT_ID" \
  --add-exclusion='name=axle-llm-proxy-info,description=Drop llm-proxy INFO,filter=resource.type="k8s_container" AND resource.labels.namespace_name="platform" AND (resource.labels.container_name="litellm" OR resource.labels.container_name="llm-proxy" OR resource.labels.pod_name=~"^llm-proxy-") AND (severity=INFO OR textPayload=~"^INFO[: ]" OR jsonPayload.level="INFO")'

gcloud logging sinks update _Default --project="$PROJECT_ID" \
  --add-exclusion='name=axle-severity-debug,description=Drop DEBUG severity,filter=severity=DEBUG'

gcloud logging sinks update _Default --project="$PROJECT_ID" \
  --add-exclusion='name=axle-k8s-node-below-warning,description=Drop GKE node logs below WARNING,filter=resource.type="k8s_node" AND severity<WARNING'

gcloud logging sinks update _Default --project="$PROJECT_ID" \
  --add-exclusion='name=axle-cloudsql-below-warning,description=Drop Cloud SQL database logs below WARNING,filter=resource.type="cloudsql_database" AND severity<WARNING'
```

Describe the sink again and confirm those seven names are present, the
destination is still the `_Default` bucket, and the sink filter is unchanged.

What each filter keeps:

- kube-system WARNING and above still land. INFO, NOTICE, DEBUG and DEFAULT
  in that namespace do not.
- Argo CD server, applicationset-controller and other controllers are not
  matched. Controller and repo-server WARNING and ERROR still land. The
  alternative to this exclusion is `--loglevel warn` on those two components
  in the fleet repo (`bootstrap/values/argocd-overrides.yaml`). This runbook
  does not change that file.
- Spoke nginx lines that are not access logs (they do not start with an
  address and ` - `) still land. The only containers named `nginx` in this
  platform are the site and docs modules. An nginx error line that quotes a
  request but does not start with the access-log prefix is kept.
- llm-proxy WARNING and ERROR still land. The container name in the LiteLLM
  chart is `litellm`; the pod name is `llm-proxy-*`. Both are matched.
- `severity=DEBUG` drops DEBUG only. It does not drop DEFAULT or INFO.
  Admin-activity audit logs stay on `_Required`.
- GKE node logs (`k8s_node`) WARNING and above still land. Below that they
  are mostly image-streaming daemon lines (`gcfsd`, `gcfs-snapshotter`, no
  severity) and container-runtime INFO: about 4.2 GiB a week in December 2026.
- Cloud SQL (`cloudsql_database`) WARNING and above still land, so Postgres
  and MySQL errors stay. Below that it is Postgres INFO, about 3.1 GiB a week.

The two exclusions above were added on 2026-12-14 (cost rollout COST-DEC) to
bring `_Default` ingestion (about 79 GiB in 30 days) under the 50 GiB monthly
free allotment.

GKE control-plane logs (`APISERVER`, `CONTROLLER_MANAGER`, `SCHEDULER`) are
stopped by the Terraform logging-component change, not by an exclusion. Do
not also add `resource.type="k8s_control_plane_component" AND severity<ERROR`
after that apply: the components are no longer collected, including ERROR.
Monitoring for those components is off as well since 2026-12-14: the GKE
module's `monitoring_components` default no longer lists them. Their
`apiserver_*` and `workqueue_*` series were about 60% of Managed Prometheus
samples and nothing in this repo or the fleet reads them. The live cluster was
changed the same day with
`gcloud container clusters update axle --monitoring=SYSTEM,STORAGE,POD,DEPLOYMENT,STATEFULSET,DAEMONSET,HPA`,
so the next Terraform apply shows no monitoring diff.

## Remove an exclusion

```sh
gcloud logging sinks update _Default --project="$PROJECT_ID" \
  --remove-exclusion=axle-kube-system-below-warning
```

Repeat with `axle-argocd-controller-repo-info`, `axle-spoke-nginx-access`,
`axle-llm-proxy-info`, `axle-severity-debug`, `axle-k8s-node-below-warning`
or `axle-cloudsql-below-warning`. Removing an exclusion does
not restore logs that were already dropped.
