---
name: pr-cleanup
version: 0.2.0
schema: hub-admin-routine.v1
trigger: cron
schedule: "30 1 * * *"
timezone: policy.hours.timezone
schedule_human: Nightly 1:30 AM hub time
required_mcp_tools:
  - docs_read
  - operator_policy
  - repos_pulls_overview
  - repos_pull
  - repos_pull_update_branch
  - repos_pull_merge
  - repos_pull_state
  - repos_comment
  - repos_labels
  - planka_create_comment
  - hub_chat_post
  - hub_chat_reply
required_token_scope: hub-admin-automated-read-reply  # placeholder until HAR-S2 names land
cheap_precheck: none
caps:
  usd_per_run: 1.0
  minutes: 20
report: hub-card-report.v1  # a ## REPORT this run writes ends in the contract shape (docs/skills/hub-admin/README.md)
harness_execution:
  forbidden:
    - hub-openclaw-gateway
escalation:
  report_channel: policy.channels.ops
  mention_on_blocker: policy.handles.hub_admin
---

# Pull request cleanup

Nightly queue hygiene for this hub's repositories. Values come from `policy.pr_cleanup` on this hub. A new hub's fleet template ships that block.

## Instruction

1. `docs_read` `docs/skills/hub-admin/README.md` (trust model), then `docs/skills/hub-admin/pr-cleanup/SKILL.md`. The skill is the instruction.
2. `operator_policy`: repositories, thresholds, exempt labels, and hold labels are `policy.pr_cleanup`. Merge only what `policy.merge` grants. Never class core.
3. When `policy.pr_cleanup.stale_drafts.adopted` is true, the same pass closes stale drafts. Otherwise list them.
4. Reply with the summary: open before, closed, updated, rerun, needs-human, open after.

## Success criteria

- Every open pull request in this hub's scope is merged (when granted), updated, rerun once, closed as superseded (when granted), closed as a stale draft (when adopted), or listed with the one thing that moves it.
- The summary is six lines: `open before`, `closed`, `updated`, `rerun`, `needs-human`, `open after`.
- No class core merge, no merge or ready of human-gated work, no close of a non-draft that a merged pull request did not supersede, no deleted branch, no touch of a hold.
- On a harness quota or billing error: post `skipped: <harness> quota` once and exit 0.
