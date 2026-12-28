---
name: pr-cleanup
version: 1.0.0
schema: hub-admin-routine.v1
trigger: cron
schedule: "30 1 * * *"
timezone: policy.hours.timezone
schedule_human: Nightly 1:30 AM hub time
required_mcp_tools:
  - skills_list
  - skill_get
  - action_get
  - operator_policy
  - plan_list
  - plan_record
  - repos_pulls_overview
  - repos_pull
  - repos_comment
  - hub_chat_reply
caps:
  usd_per_run: 1.0
  minutes: 20
  turns: 25
report: hub-card-report.v1
escalation:
  report_channel: policy.channels.ops
  mention_on_blocker: policy.handles.hub_admin
---

# Pull request cleanup (kit)

Nightly queue hygiene using resolved policy and typed plans (`plan_record`).

## Instruction

1. Load `trust-model` and `pr-cleanup` via `skill_get`, and read resolved policy via `operator_policy`.
2. Inspect open pull requests with `repos_pulls_overview` and `repos_pull`.
3. `update-branch` is a low-risk server action when granted in `policy.routines.authority['pr-cleanup']`. Any merge or close outside `policy.assistant_merge` MUST be recorded as a typed plan via `plan_record` for human approval. Never merge `core` or protected-set paths.
4. Reply with the six-line summary: `open before`, `closed`, `updated`, `rerun`, `needs-human`, `open after`.
