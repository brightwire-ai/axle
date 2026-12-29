---
name: decisions-digest
version: 0.1.0
schema: hub-admin-routine.v1
trigger: cron
schedule: policy.hours.day_start  # the scheduler turns day_start + weekdays_only into a cron slot
timezone: policy.hours.timezone
schedule_human: Each hub day at the hub's day start
required_mcp_tools:
  - docs_read
  - operator_policy
  - planka_list_admin_review
  - planka_list_human_review
  - planka_list_mentions
  - planka_list_cards
  - planka_create_comment
  - requests_list
  - repos_pulls_overview
  - runners_list
  - mattermost_list_threads
  - hub_chat_post
  - hub_chat_reply
required_token_scope: hub-admin-automated-read-reply  # placeholder until HAR-S2 names land
cheap_precheck: none  # one decision-first post a day
caps:
  usd_per_run: 0.6
  minutes: 10
report: hub-card-report.v1  # a ## REPORT this run writes ends in the contract shape (docs/skills/hub-admin/README.md)
harness_execution:
  forbidden:
    - hub-openclaw-gateway
escalation:
  report_channel: policy.channels.ops
  mention_on_blocker: policy.handles.hub_admin
---

# Decisions digest

The hub admin's morning post: what is waiting on them, decision first.

## Instruction

1. `docs_read` `docs/skills/hub-admin/README.md` (trust model), then `docs/skills/hub-admin/decisions-digest/SKILL.md`. The skill is the instruction.
2. `operator_policy` for handles, channels, and merge grants.
3. On a day the project sweep already posted its summary root, reply under it instead of posting a second root.

## Limits

No merge, close, approve, reject, archive, or spend. Read and post only.

## Success criteria

- One root in `policy.channels.ops`, at most 15 lines, first line the counts.
- Every Admin Review (or legacy Human Review) card, every `needs-admin` (wire `needs-human`) request, and every open `Decision needed:` thread listed with a link.
- On a harness quota or billing error: post `skipped: <harness> quota` once and exit 0.
