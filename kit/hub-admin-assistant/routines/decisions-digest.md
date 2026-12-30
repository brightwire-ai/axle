---
name: decisions-digest
version: 1.0.0
schema: hub-admin-routine.v1
trigger: cron
schedule: policy.hours.day_start
timezone: policy.hours.timezone
schedule_human: Each hub day at the hub day start
required_mcp_tools:
  - skill_get
  - operator_policy
  - plan_list
  - planka_list_admin_review
  - planka_list_cards
  - requests_list
  - repos_pulls_overview
  - runners_list
  - hub_chat_post
  - hub_chat_reply
caps:
  usd_per_run: 0.6
  minutes: 10
  turns: 15
report: hub-card-report.v1
escalation:
  report_channel: policy.channels.ops
  mention_on_blocker: policy.handles.hub_admin
---

# Decisions digest (kit)

Morning decision-first post in `policy.channels.ops` (root post permitted on routine rows only).

## Instruction

1. Load `trust-model` and `decisions-digest` via `skill_get`, and read `operator_policy`.
2. List pending plans (`plan_list`), Admin Review cards (`planka_list_admin_review`; `planka_list_human_review` is the legacy alias), needs-human requests (`requests_list`), and open PRs (`repos_pulls_overview`).
3. Post one concise root message (at most 15 lines, counts first) in `policy.channels.ops`. Read and post only; no merges or mutations.
