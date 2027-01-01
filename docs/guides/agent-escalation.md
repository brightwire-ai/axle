# Agent escalation

How a spoke gets unstuck, and when that becomes a GitHub issue. Each step requires that the previous step was actually tried. Skipping ahead is how the same fault gets filed three times.

This page is platform behavior. It names no deployment, no tenant, and no host. A deployment's own hub wiki keeps that deployment's roster, hostnames, and pins. The procedure here is the same on every hub.

Related: [ADR-008](../adr/ADR-008-hub-ticket-escalation.md) (tickets versus requests), [hub tickets](../skills/hub-admin/hub-tickets/SKILL.md), [issue collaboration](../skills/hub-admin/issue-collaboration/SKILL.md), [cross-deployment issue coordination](../runbooks/cross-deployment-issue-coordination.md).

## The ladder

| Step | Who | What they do | They may go on only when |
|---|---|---|---|
| 1 | Spoke sub-agent | Troubleshoots itself | It has made two or three distinct attempts and can say what each one did |
| 2 | Spoke main agent | Fixes it, or escalates | The sub-agent reported what it tried, the exact error, and what it needs |
| 3 | Hub agent | Works a hub ticket | The main agent filed that ticket with the template below |
| 4 | Hub agent | Opens a GitHub issue | The ticket is a product change a maintainer has to make, and no open issue already covers it |

A configuration change, a permission, a fleet pin, or a pack bump is step 3. It is not a GitHub issue.

## 1. The sub-agent troubleshoots first

A spoke sub-agent does not stop at the first tool error. Before it tells anyone it cannot proceed, it makes two or three attempts that are actually different:

- Retry with a different approach, not the same call again.
- Check the inputs and the permissions the tool is using.
- Read the tool error and the runbook or skill that owns that tool.

Then it says what it still cannot do. "It failed" with one attempt is not this step.

## 2. The spoke main agent

The sub-agent asks the spoke's main agent. The message has three parts: what was tried, the exact error text, and what it needs (a permission, a different tool, a decision, or a hub fix).

The main agent either fixes it or escalates. Fixes that stay on the spoke include configuration, a permission the spoke already has a path for, and choosing another tool. Anything that needs the hub goes to step 3. The main agent does not open a GitHub issue.

## 3. The hub ticket

The main agent files a hub ticket as a Control API `support` request (`POST /api/tenants/<slug>/requests`, carrying `payload.blocker` with `callback` and `verify` when `blockerLoop.enabled` is true). Spokes do not write directly to the hub's Planka board; the Control API request is the spoke's record and the hub mirrors it onto its internal **Hub tickets** board. The request summary and payload carry these fields, and nothing secret:

```text
Symptom: <what failed, in one or two sentences>
Repro: <the smallest steps that show it again>
Attempts: <what step 1 and step 2 already tried, including the exact error>
Impact: <who is blocked, and what they cannot do>
Urgency: <red | normal>
from:<spoke>
```

`from:<spoke>` is the spoke's slug. It tells the hub who asked. It is not a GitHub label and it does not contain a secret.

The hub agent investigates, fixes what it can autonomously (configuration, a fleet pin, a pack bump, or a bounded read-only coding runner), verifies the fix mechanically (`POST /api/tenants/<slug>/verify-turns` or `payload.verify`), and records `applied` or `closed` (`completed_elsewhere` / `tracked_elsewhere`) on the Control API request. When `blockerLoop.enabled` is true, Control API automatically resumes the blocked spoke session with the outcome; spokes can also read comments and reply via `GET/POST /api/tenants/<slug>/requests/<id>/comments`. The spoke does not poll a person and does not re-file while the request is open.

## 4. A GitHub issue

The hub agent opens a GitHub issue only when the ticket needs a maintainer change in this repository or in the relevant pack repository:

- a reproducible product bug
- a missing capability
- a security or policy gap
- a feature recommendation that needs a code change

It does not open an issue for a configuration or permission mistake, a one-off flake, a question about customer data, or anything a pin or a setting can fix. Those stay on the hub ticket.

Before opening an issue, search the repository for an existing one. Comment on that issue instead of filing a duplicate. A deployment comments with `repos_issue_comment` only on issues attributed to it: `src:hub` with a private `issue_caller_links` link (`from` or `affects`) for non-hub deployments, generic `from:hub` or `affects:hub` for `hub`, or legacy `from:<this caller>` / `affects:<this caller>` labels on unmigrated issues. `src:hub` alone does not grant access, and link-store failures fail closed for non-hub attribution. Commenting is enabled by default for `hub` and verified deployments unless disabled fleet-wide, opted out per caller, or narrowed by an explicit allowlist. The daily cap still applies. See [cross-deployment issue coordination](../runbooks/cross-deployment-issue-coordination.md).

Never put a secret, a credential, a token, or customer data in the issue title, body, or comments. Describe the failure with the redacted error and the versions, not with a dump of the tenant.

When the issue does not also require a human gate, the hub agent closes the Control API `support` ticket with `closeReason: "tracked_elsewhere"` and `trackingRef` set to the GitHub issue URL so the spoke receives a clear terminal status and link (or parks `needs-human` when a human approval gate applies). The hub agent relays upstream fixes back down the ladder: onto the hub ticket, then to the spoke. The spoke still waits on the hub ticket, not on the GitHub thread.

## Automatic issue watching (opt-out)

Every hub runs the deterministic Control API issue watcher (`ISSUE_WATCH_ENABLED=true`, chart `controlApi.issueWatch.enabled: true`) by default on an opt-out basis. No model is called during polling, and no manual Planka board setup is required:

- Issues filed through `repos_issue_create` or `hub_issue_file` are registered automatically in `issue_watches` with their creator identity (`hub-agent` persona, `human`/`assistant`, or `spoke`). Periodic discovery also baselines existing open issues linked to this caller — neutral `src:hub` issues via private `issue_caller_links`, generic `from:hub` / `affects:hub` for `hub`, and unmigrated legacy `from:<caller>` / `affects:<caller>` issues — without replaying historical comments.
- Customer edges poll through `PLATFORM_REPOS_URL` using their existing fleet GitHub App key (no PAT and no inbound webhook port). A hub reachable by GitHub can optionally enable `POST /api/hooks/github` (`controlApi.githubWebhook.enabled: true`) for near-instant HMAC-SHA256 verified wakeups.
- When maintainers comment, add collaboration labels (`awaiting:reporter`, `needs:verification`, `needs:info`), or close the issue, Control API wakes the original creator with a metadata-only prompt (never copying raw GitHub text): hub agents receive a bounded `run-turn` directive, assistants/humans receive an `ISSUE_FOLLOW` event, and spoke filings route to `hubSeats.triage`.
- The woken creator collaborates with maintainers and posts structured `## Verification` evidence via `repos_issue_comment` following [issue collaboration](../skills/hub-admin/issue-collaboration/SKILL.md). Polling stops after one terminal wake when the issue closes. Individual watches can be listed or muted via `GET /api/issues/watches` and `POST /api/issues/watches/:id/{mute,unmute}`.

## Planka follows the GitHub issue

When a hub also tracks issues on an **Axle Issues** Planka board, creating a card with the issue URL keeps the board in sync alongside automatic issue watching. The Control API sweep updates the `## ISSUE-FOLLOW` cursor comment and moves closed cards to Done, deduplicating assistant wakeups whenever `issue_watches` already actively tracks that issue:

- the card is `from:<hub>`
- the description contains the issue URL (`https://github.com/<owner>/<repo>/issues/<number>`)
- the hub ticket links to both the issue and this card

The Planka board follow pass is gated by `ISSUE_FOLLOW_ENABLED` and `ISSUE_FOLLOW_BOARD_ID`. While the sweep mode is `report` or `comment`, the pass only reads unless `ISSUE_FOLLOW_MODE=act` (`controlApi.sweep.issueFollow.mode: act`) overrides just the issue-follow pass. Card comments, wakes (when not already covered by `issue_watches`), and the move to Done happen in `act` mode. Customer edges delegate platform-repository reads through `PLATFORM_REPOS_URL` using their existing fleet GitHub App key (no extra token). The first pass records a baseline and does not replay historical comments, and card comments never copy raw GitHub comment bodies.

## Spoke charter

The default spoke persona instructions are the pack charter (`AGENTS.md` under `defaults/personas/` and the runtime-specialist templates) in the `spoke-base` pack. That pack lives under `packs/spoke-base` in this repository. Private tenant packs stay in the installation's private pack repository. The charter should include the following section, unchanged in substance:

```markdown
## Troubleshoot, then escalate

Do not say you cannot until you have tried. Each step requires that the previous one was actually tried.

1. Troubleshoot yourself first. Make two or three distinct attempts: retry a different approach, check the inputs and the permissions, and read the tool error and the runbook. Only then say what you cannot do.
2. Ask the spoke main agent. Report what you tried, the exact error, and what you need. The main agent fixes it (configuration, permissions, or another tool) or escalates. You do not file a hub ticket and you do not open a GitHub issue.
3. The main agent files a hub ticket as a Control API `support` request (`POST /api/tenants/<slug>/requests`, including `payload.blocker` when enabled) with symptom, repro, attempts, impact, urgency, and `from:<spoke>`. The hub fixes and verifies what it can (a fleet pin, configuration, pack bump, or bounded read-only fix) and records `applied` or `closed` on the request. Read comments and reply via `/api/tenants/<slug>/requests/<id>/comments`, and do not re-file while the request is open.
4. A GitHub issue is a hub step, and only for a reproducible product bug, a missing capability, a security or policy gap, or a feature that needs a maintainer code change. Not for a configuration or permission mistake, a one-off flake, a customer-data question, or anything a pin or a setting fixes.
```

Until that pack carries the section, spoke agents load this guide with `docs_read` on the platform repository, path `docs/guides/agent-escalation.md`.
