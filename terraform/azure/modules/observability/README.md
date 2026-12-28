# modules/observability

Creates the monitoring baseline.

- Log Analytics workspace `log-<prefix>` (PerGB2018, `retention_in_days`, `daily_quota_gb`).
  `daily_quota_gb` of `-1` (the default) is no cap. A positive cap stops ingestion for the rest of the
  day once it is reached; queries of data already stored keep working. The env template wires this from
  `profile_overrides.log_daily_quota_gb`, otherwise the profile default (`small` 2, `standard` -1,
  `ci-ephemeral` 1).
- `ContainerLogV2` on the Basic table plan when `basic_logs_enabled` (default on; plan 7.1 "Basic logs").
- Data collection rule `dcr-<prefix>-containerinsights` (ContainerInsights extension, ContainerLogV2 on)
  that `modules/aks` associates with the cluster. Defaults are the rule as it shipped: interval `1m` and
  the group stream `Microsoft-ContainerInsights-Group-Default` (every standard table). An install that
  does not set the knobs below keeps that plan.
- Action group `ag-<prefix>-ops` with `alert_emails`.

## Cutting ingestion

`container_insights_interval` is `1m` through `30m` in one-minute steps (`1m` default, `5m` for a
cost-sensitive install). It applies to performance and inventory tables. Container logs and KubeEvents
ignore it.

`container_insights_cost_preset` chooses the streams when `container_insights_streams` is null:

| Preset | Streams |
|---|---|
| `default` | `Microsoft-ContainerInsights-Group-Default` (today's plan) |
| `reduced` | every standard table except `Microsoft-Perf` and `Microsoft-ContainerInventory` |

`reduced` keeps container logs (`Microsoft-ContainerLogV2`), `Microsoft-KubeEvents`, and the other
inventory tables (`Microsoft-ContainerNodeInventory`, `Microsoft-InsightsMetrics`,
`Microsoft-KubeMonAgentEvents`, `Microsoft-KubeNodeInventory`, `Microsoft-KubePodInventory`,
`Microsoft-KubePVInventory`, `Microsoft-KubeServices`). It does not collect the legacy `ContainerLog`
stream or high-scale container logs. Container Insights charts that read the Perf table are lost.
`InsightsMetrics` remains.

`container_insights_streams` replaces the preset with an explicit list: the group stream alone, or
individual streams. Do not mix the group stream with individuals, and do not set both
`Microsoft-ContainerLogV2` and `Microsoft-ContainerLogV2-HighScale`.

A cost-sensitive install sets interval `5m`, preset `reduced` and `daily_quota_gb = 1`. The env
template passes those through `profile_overrides` (see `envs/_template/README.md`). Applying them
updates this rule and the workspace cap in place.

Not here (documented placeholder in `main.tf`): an ingestion-volume scheduled-query alert and metric alerts
on the action group. Spend alerts are the subscription budget (`modules/subscription`).

Outputs: `workspace_id`, `workspace_name`, `workspace_customer_id`, `data_collection_rule_id`,
`daily_quota_gb`, `container_insights_interval`, `container_insights_streams`,
`container_insights_extension_json`, `action_group_id`.
