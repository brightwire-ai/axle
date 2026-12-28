---
name: thread-follow
version: 0.1.1
schema: hub-admin-routine.v1
trigger: cron
schedule: "0 7-19 * * 1-5"  # policy.routines.overrides.thread-follow.schedule wins
timezone: policy.hours.timezone
schedule_human: Hourly inside hub hours on weekdays
required_mcp_tools:
  - docs_read
  - operator_policy
  - mattermost_list_threads
  - mattermost_get_thread
  - mattermost_reply
  - planka_list_projects
  - planka_board_summary
  - planka_get_card
  - planka_move_card
  - planka_update_card
  - planka_create_comment
required_token_scope: hub-admin-automated-read-reply  # placeholder until HAR-S2 names land
cheap_precheck: list  # one mattermost_list_threads per policy channel, plus each origin channel of an open assistant-owned card; no rows ends the run
caps:
  usd_per_run: 0.4
  usd_per_day: 4
  minutes: 8
report: hub-card-report.v1  # a ## REPORT this run writes ends in the contract shape (docs/skills/hub-admin/README.md)
harness_execution:
  forbidden:
    - hub-openclaw-gateway
escalation:
  report_channel: policy.channels.ops
  mention_on_blocker: policy.handles.hub_admin
---

# Thread follow

Hourly catch of stalled hub threads. Mattermost hubs only; a Teams hub disables it in `policy.routines.disabled`.

## Instruction

1. `docs_read` `docs/skills/hub-admin/README.md` (trust model), then `docs/skills/hub-admin/thread-follow/SKILL.md`. The skill is the instruction.
2. Card REPORT delivery is a watchdog wake, not a per-job timer. The skill's open-card re-read is an interim fallback only until P9.3–P9.7 ship and the watchdog route is live on this hub (HK-D14, #1279; responders D12, #1290). Retire that duplicate scan/relay then; keep ordinary stalled-thread checks.
3. Listing first. No waiting thread: exit 0 with no post.

## Success criteria

- At most one reply per thread per run, at most `policy.follow.max_replies_per_run` replies.
- No re-mention of the hub admin inside the same day.
- On a harness quota or billing error: exit 0 without a post (the digest reports misses).
