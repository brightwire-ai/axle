---
name: memory-upload
version: 1.0.0
schema: hub-admin-routine.v1
trigger: cron
schedule: "0 3 * * 0"
timezone: policy.hours.timezone
schedule_human: Weekly Sunday 3:00 AM hub time
required_mcp_tools:
  - operator_policy
caps:
  execution: operator-local
  script: routines/memory-upload.sh
  minutes: 15
report: hub-card-report.v1
escalation:
  report_channel: policy.channels.ops
  mention_on_blocker: policy.handles.hub_admin
---

# Weekly memory upload (kit, operator-local)

Server-scheduled weekly memory upload (PRD hub-admin-assistant-kit 9.11, AK-D4).

## Execution

The scheduler enqueues a `kind: routine` row with `caps.execution: operator-local` and `caps.script: routines/memory-upload.sh`. `axle-kit operator-tick` under the interactive operator user claims only `operator-local` rows, verifies the script SHA-256 against the signed local library manifest, and runs the upload without any local schedule or routine logic (A22).
