# Legacy hub cron mapping (LM05)

Parent card: 9000000000000001044. Source inventory is the card description, reviewed 2026-10-04. This table does not disable anything.

Scope change 2026-10-05 21:01 CT: only the TENANT_B public dashboard and the Tenant C website migrate. Everything else in example-project-a is scale-to-zero after Casey approves the list. Nothing is deleted.

| Legacy signal | Where | Axle target | Action |
|---|---|---|---|
| fleet-health-continuous (15 min) | casey user timer | hub cron / skill `fleet-health` | keep |
| hub-diagnostic-nightly | casey user timer | hub cron / skill `hub-diagnostic` | keep |
| main-agent-contract-weekly | casey user timer | hub cron, contract weekly | keep, declare via pack-crons |
| fleet-diagnostic-produce (failed) | casey user timer | Control API telemetry | retire |
| push-spoke-diagnostics | casey user timer | Control API telemetry / `spoke-diagnostic` | retire the VM script |
| rag-sync-produce | casey user timer | module indexer, not a VM timer | retire |
| rag-hub-indexer | system timer | module indexer | retire the VM timer |
| workspace-backup | casey user timer | Cloud SQL native backups + module backup jobs | retire pg_dump timer |
| workspace-backup-freshness (failed) | casey user timer | sidecar backup freshness telemetry | retire |
| hub-mattermost-dump | casey user timer | none; archive is a Casey step on LM07 | retire |
| hub-disk-hygiene | casey user timer | none on Axle hub | retire |
| docs-token-refresh | casey user timer | none | retire |
| ghost-theme-token-refresh | casey user timer | none | retire |
| prepaid-deduction-worker | casey user timer | LM13 decision | wait |
| collect-metering (*/15) | casey crontab | Control API spend | retire |
| workrequest-owner-wake-poller (*/2) | casey crontab | project fast path | retire |
| cost-exporter | platform CronJob | Control API spend / skill `cost-review` | retire exporter |
| cost-by-model-exporter | platform CronJob | Control API spend | retire |
| model-usage-rollup | platform CronJob | Control API spend | retire |
| router-tier-usage | platform CronJob | Control API spend | retire |
| spend-friction-evaluator | platform CronJob | LM13 decision | wait |
| mcp-obs-retention | platform CronJob | none recorded as successful | retire |
| tenant-a-park-idle-scan | platform CronJob | Axle hibernation, not this VM job | retire |
| ghost-dev-idle-scan | platform CronJob | LM13 / Ghost decision | wait |
| ghost-dev-nightly-sleep | platform CronJob | LM13 / Ghost decision | wait |
| cost-aggregator (suspended) | platform CronJob | already suspended | retire |

Casey-only: disable any legacy timer or CronJob, scale, or delete. No Terraform apply.
