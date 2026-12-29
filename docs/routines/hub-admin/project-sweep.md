---
name: project-sweep
version: 0.5.1
schema: hub-admin-routine.v1
timezone: America/Chicago
schedule_human: Manual full sweep only; scheduled work moved to unblock-pass
trigger: webhook
inputs:
  hub_admin_mattermost_user: policy.handles.hub_admin  # the hub admin's chat username, from the hub policy file
required_mcp_tools:
  - docs_read
  - operator_policy
  - tenants_projects
  - planka_list_projects
  - planka_list_boards
  - planka_board_summary
  - planka_list_admin_review
  - planka_list_human_review
  - planka_get_card
  - planka_list_comments
  - planka_list_mentions
  - planka_create_comment
  - planka_archive_board
  - runners_list
  - requests_list
  - requests_get
  - requests_preview
  - requests_comment
  - requests_close
  - requests_applied
  - repos_pulls_overview
  - repos_pull
  - mattermost_list_channels
  - mattermost_list_mentions
  - mattermost_list_threads
  - mattermost_get_thread
  - mattermost_reply
  - mattermost_post
  - mention_queue_list
  - hub_conversation
required_token_scope: hub-admin-automated-read-reply  # placeholder until HAR-S2 names land
cheap_precheck: none  # daily reasoning pass; skip cleanly when the harness quota is exhausted
report: hub-card-report.v1  # a ## REPORT this run writes ends in the contract shape (docs/skills/hub-admin/README.md)
harness_execution:
  preferred:
    - cursor-cloud-agent
    - cursor-local-agent
    - claude-code-headless
  forbidden:
    - hub-openclaw-gateway  # do not spend fleet LiteLLM on hub-admin subscription cron
escalation:
  report_channel: policy.channels.ops
  hand_off: policy.handles.chief_of_staff  # the chief-of-staff seat, persona main
  mention_on_blocker: policy.handles.hub_admin
---

# Project sweep

Manual full run of the [project-sweep](../../skills/shared/project-sweep/SKILL.md) skill in the hub-admin assistant role. The skill is the instruction. Read it with `docs_read` at the start of every run and follow the shared core, then the hub-admin assistant section, with the default thresholds.

This legacy routine is unscheduled and stays disabled in policy. Use [unblock-pass](unblock-pass.md) for hourly work; Monday main housekeeping proposes the rest. Explicit full sweeps retain the instructions below.

## Instruction

1. Weekdays: read watchdog flags first (`tenants_projects`, `params.slug` `hub`, `query.flags` `1`), then the core, then Admin Review / legacy Human Review (A) from the `human-only` flags, Casey's unanswered mentions (B), hub tickets (C), and escalations to the assistant (D), then the summary with the hub tickets digest line. `user` for B is `inputs.hub_admin_mattermost_user`. The ticket read is every `open` and `needs-admin` (wire `needs-human`) request, not a sample: split it when a read comes back at `limit`. Do not scan every board for stalls. Monday archive candidates are the exception in the skill.
2. Mondays: board hygiene first. `planka_archive_board` runs with `dryRun: true` only. The run proposes archives and does not archive. Archive is a server-checked rename to `[ARCHIVED yyyy-mm-dd] <name>`, with a 30-day idle minimum, and never a delete. In the summary, eligible `epic_done` and `all_cards_done` boards go under "Ready for Casey": the hub-admin assistant may archive them in session. `idle` and `superseded` boards are proposed to Casey first and archived only after he approves.
3. Teams hubs have no thread or mention listing. There, skip the stale-thread step and the Mattermost half of B, nudge on cards, and say so in the summary. This is an accepted limitation.
4. Before any item says a spoke is RED, down, or timing out, run the membership check in [tenant-lifecycle](../../skills/hub-admin/tenant-lifecycle/SKILL.md). A migrated or retired tenant is reported once as "not a member" (or "roster fix needed" when the `retired` record is missing), never as RED.
5. Post the summary root in `policy.channels.ops`, and the `## REPORT sweep hub-admin` comment on the `Project sweep` card.
6. A repository change is not started from this sweep. The next action on the card is a hub-runner dispatch (`runner: coding`, `runners_create`), not a Cursor cloud agent or a private worker. The rule is [Delegating coding work](../../skills/hub-admin/delegating-coding-work/SKILL.md) and [AGENTS.md](../../../AGENTS.md). A later fallback brief names the card, cites a failed job id when the runner failed for an infrastructure reason, and posts `## REPORT` when the pull request opens, when CI is green, and when it is blocked.

## Limits

An unattended run does not merge, close a pull request, archive a board, approve or reject a request, or start anything that costs money. On tickets it comments, posts close notices, closes with a reason and evidence (duplicate, superseded, tracked or completed elsewhere, no longer needed), and marks applied only work it finished and checked in that run. It finishes or moves an Admin Review (or legacy Human Review) card only when the evidence is verified, and it answers a mention only with a fact it checked. Everything else is proposed for Casey. It never prints a secret.

## Success criteria

- One summary root in `policy.channels.ops` by `policy.hours.day_start`, decision-first. On a sweep day this root is also the decisions digest ([decisions-digest](../../skills/hub-admin/decisions-digest/SKILL.md) replies under it instead of posting a second root).
- Per-project detail as replies in the project threads, not new roots.
- At most 15 thread nudges and 30 ticket nudge comments.
- Every open hub ticket counted in the digest line, and every blocked or pending-human ticket either handled, nudged, or on Casey's list.
- On a harness quota or billing error: post `skipped: <harness> quota` once and exit 0.
