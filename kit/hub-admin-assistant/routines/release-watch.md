---
name: release-watch
version: 1.0.0
schema: hub-admin-routine.v1
trigger: cron
schedule: "0 9 * * 1-5"
timezone: policy.hours.timezone
schedule_human: Weekdays 9:00 AM hub time
required_mcp_tools:
  - skill_get
  - action_get
  - operator_policy
  - plan_list
  - plan_record
  - repos_pulls_overview
  - hub_chat_post
  - hub_chat_reply
caps:
  usd_per_run: 0.5
  minutes: 10
  turns: 15
report: hub-card-report.v1
escalation:
  report_channel: policy.channels.ops
  mention_on_blocker: policy.handles.hub_admin
---

# Release watch (kit)

Watches signed releases and records a `fleet-adopt-release` plan when a newer signed release is ready for adoption.

## Instruction

1. Load `trust-model` and `release-watch` via `skill_get`, read `operator_policy`, and fetch the `fleet-adopt-release` action spec via `action_get`.
2. Check open plans (`plan_list`) to avoid recording a duplicate adoption plan for the same release digest.
3. When a newer signed release matches `policy.release.signer`, record one typed `fleet-adopt-release` plan via `plan_record` pinned to the immutable release digest. Never merge or mutate fleet branches directly.
