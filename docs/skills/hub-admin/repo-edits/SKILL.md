---
name: repo-edits
version: 0.1.1
description: "Edit repositories as a hub admin with card-first briefs and draft pull requests."
---

# Edit a repository as a hub admin

Read this skill first. The caller is the signed-in hub admin (Keycloak group `hub-admins`, binding `hub`), or the brief is handed to a hub agent that has `runners:create`. The harness is not a second identity. A client id is not a permission.

## Workstation jobs are cards

Every Mac Studio / workstation coding job (Codex, Claude Code, Cursor) must create a hub Planka card or reuse an existing covering card **before launch**, including an unattended or background start. Follow [delegation: before launching a workstation job](../delegation/SKILL.md#before-launching-a-workstation-job) for the preflight and worker prompt. The job folder's `STATUS.md` begins with `card:` and `thread:` as its first two lines. Set card STATE `owner_type: assistant` and `origin: "thread:<rootId>"` when there is a Mattermost origin; keep the `card-state.v1` block first. Post `## DISPATCH <kind>` with `report_by` (policy default, else 90 minutes).

The prompt requires card comments for progress and a final `## REPORT <kind>` in `hub-card-report.v1`, plus accurate card state/list updates. A dispatched CLI worker is not the nested sub-agent that reports only to its parent. A sandboxed attended worker without MCP uses the #1290 D12 reporting path (lead-relayed milestones until the card-bound worker-report route ships); never share the hub admin's sign-in.

The hub Planka watchdog tracks the card just as for hub tasks, routing assistant-owned events through the responders ladder. Its wake tells the assistant to update the card and relay the outcome to the origin Mattermost thread (no origin: card reply and ops link). Do not create ad hoc completion timers. Ad hoc follow-up routines and the job sweeper, including hourly card re-reads, are fallbacks only until P9.3–P9.7 ship and the watchdog route is live on this hub; then retire the duplicate delivery path. See [hub-admin-kit §6.12, HK-D14](../../../prd/hub-admin-kit.md#612-one-card-watchdog-for-hub-agents-and-the-assistant-v08-hk-d14-decided-a) and the responders PRD §7.0.1, D12.

## Brief

The card shape `runners_create` validates is [Delegating coding work](../delegating-coding-work/SKILL.md). Coding goes there first. This skill is the permission list and the merge rules. Repository rules are [AGENTS.md](../../../../AGENTS.md).

1. A person calls `runners_create`. A hub agent calls `POST /api/runners`. Cite a source in the body (`owner/repo#N`, `ADR-00N`, `docs/status/<note>.md`, or `owner/repo:path`).
2. Paths may include `.github/workflows/**`. A new brief is a draft pull request. Auto-merge does not take it. When checks are green and the pull request is no longer a draft, `repos_pull_merge` squash-merges it. The class is recomputed from the files on the current head. Green (a tenant routine path, or a `green` glob in `policies/merge-classes.yaml`, when no higher class matches) and class `a` (yellow) need a hub-reviewer or reserved-human GitHub approval and green checks: at least one completed check, none pending, none failed. When those checks are already green and GitHub reports the head BEHIND, that same call updates a green or class `a` pull request once from the base and does not merge it; wait for the new head's checks, then merge that sha. Class `b` and `core` (a red or core merge, including `.github/**`, tool allowlists, and policy files) are the hub-admin human principal only. A hub agent is refused on those, and a red or core pull request is not updated. A spoke agent, a spoke user, and a tenant token cannot merge.
3. To repair an open pull request whose checks went red, a hub agent calls `POST /api/runners` with `pull` set to that pull request number and an edit task. The Control API reads the current head, refuses when that head or the fix paths are red, pins the branch to the pull request head, and does not mark the pull request draft. An `llm` task is refused because the diff is not known yet. A human, the hub token, and a spoke caller cannot pass `pull`. A brief without `pull` is still a new draft, including on a red path, and still cannot be merged by the agent when the class is red. Site publish is a different request.
4. To update an existing pull request from a card (hub `runners_create` or a hub seat's `POST /api/runners`, including Engineering), write `pr: owner/repo#N` or `branch: <head>` under SCOPE, in the same repository as `repo:`. `pr` may also be a number or `https://github.com/owner/repo/pull/N`. Dispatch the card as usual. The runner checks out that head, commits, and pushes with a normal push. It does not force-push. When `pr` is set it updates that pull request and does not open a second one; the pull request keeps its draft state. The head must already exist and must not be the default branch, a protected branch, or `site-preview/<slug>`. OWNS still limits the diff. Leave both fields off to open a new `card/<id>-<slug>` draft. A later dispatch of that card continues the same branch (`resume: false` under BUDGET starts a fresh one). A coding card that omits `timeout_seconds` runs for `min(3600, RUNNER_TIMEOUT_SECONDS)`. `model_tier: max` under BUDGET or STATE needs `budget_usd` of at least 8. This is not the edit-task `pull` repair in step 3.
5. `repos_issue_create` opens an issue, not a pull request, on the issue allowlist (`REPOS_ISSUE_ALLOWLIST`; the default is the platform repository only). It is on by default for every hub agent and hub admin assistant, on every edge, with no per-spoke opt-in and no explicit human approval required (`policy.issues.create` defaults to `auto`, which gates `repos_issue_create`). Both filing GitHub issues (`repos_issue_create`) and posting platform-repo issue comments (`repos_issue_comment`) are pre-approved and encouraged as agents see fit without asking permission (within secret-redaction, daily-cap, and deployment-scope rules); general-allowlist PR comments (`repos_comment`) are governed separately by the general allowlist and do not share `policy.issues.create` or the issue daily cap. The platform applies `from:hub` on the platform hub, or the neutral `src:hub` label plus a private `issue_caller_links` row on a customer edge. Non-hub `from:<caller>` / `affects:<id>` labels are legacy. `labels` must come from the allowed set (`REPOS_ISSUE_LABELS`, default `bug`, `docs`, `enhancement`, `question`). The title and body are redacted of secrets. A customer edge also opens a hub support request; a hub-side caller files directly. The cap is 50 issues per caller per UTC day (`REPOS_ISSUE_DAILY_CAP`). A customer VM never uses a GitHub PAT or `gh` to file on that repository. On a customer edge the Control API does not call GitHub for that repository. It signs the call with the fleet App key it already uses for its own repositories and forwards it to the platform hub (`PLATFORM_REPOS_URL`, path `/platform-repos`). The platform hub allows that App id only when `PLATFORM_REPOS_CALLERS` maps it to the edge id, then uses the platform hub's fleet App. The edge and the platform hub each write a `repo.write` audit row. Read that repository with `repos_tree`, `repos_file`, `repos_search`, `repos_issues`, `repos_issue`, and `repos_issue_comments` even when it is not on the general allowlist: open issues, and a closed issue only when this caller filed or is affected by it. Those reads take the same path. `repos_issues` accepts optional `query.from` and `query.affects` (deployment ids). Those filters match current `src:hub` issues through the private `issue_caller_links` row, generic `from:hub` / `affects:hub` for `hub`, and unmigrated legacy `from:<id>` / `affects:<id>` labels. Pull requests, general-allowlist comments, pushes, and merges stay on the general allowlist and on the edge's own App. `repos_issue_comment` is the only platform-repo comment: a status note on an issue linked to this caller (`src:hub` with a private `issue_caller_links` row, generic `from:hub` / `affects:hub` for `hub`, or a legacy `from:<this caller>` / `affects:<this caller>` label on an unmigrated issue), forwarded the same way, off unless `REPOS_ISSUE_COMMENT_CALLERS` on the platform hub lists the caller. The daily cap still applies. A deployment that is neither the filer nor the affects target is refused. When to open the issue at all is [agent escalation](../../../guides/agent-escalation.md). Close, reopen, relabel, assign, and edit are refused. See [cross-deployment issue coordination](../../../runbooks/cross-deployment-issue-coordination.md). Plain spoke agents use `hub_issue_file` (on unless `SPOKE_ISSUE_ENABLED` is off or the slug is opted out) and the read tools `hub_repo_tree`, `hub_repo_file`, `hub_repo_search`, `hub_issues`, `hub_issue`, and `hub_issue_status`. They do not comment, even on an issue they filed. The single product persona named by `controlApi.repos.productDecision` (`tenant` and `persona`) may additionally record bounded triage decisions (`POST /api/tenants/<slug>/hub-issue/<number>/decision`) using its dedicated GitHub App; comment reads continue to use `GET /api/tenants/<slug>/hub-repo/issues/<number>/comments`. Pass `repo` as the bare name `axle` on `repos_issue_create`, `repos_issue_comment`, and on `repos_tree`, `repos_file`, `repos_search`, `repos_issues`, and `repos_issue`. `owner/name` is rejected as an invalid path parameter. These tools do not close an issue (except the bounded `not_planned` close on the product-decision route). A person with access to the platform repository closes a test issue. `repos_pull_state` closes pull requests only. Do not use a PAT or `gh` to file or close on that repository.

## Published client permission list

A missing entry makes the harness ask or refuse. A present entry cannot make the server allow a call the role refuses. For Claude Code, allow each id as `mcp__axle__<tool_name>`. Decision tools (`requests_approve` and the rest) stay out of this unattended list. They keep the preview-hash flow in the request-decisions skill. If this list and the catalog drift, the catalog wins.

```text
docs_list
docs_read
repos_list
repos_tree
repos_file
repos_search
repos_pulls
repos_pulls_overview
repos_pull
repos_pull_files
repos_pull_diff
repos_pull_comments
repos_pull_reviews
repos_issues
repos_issue
repos_issue_comments
repos_commits
repos_branches
repos_comment
repos_issue_create
repos_issue_comment
repos_pull_open
repos_pull_state
repos_pull_draft
repos_pull_ready
repos_pull_reviewers
repos_pull_review
repos_labels
repos_pull_update_branch
repos_branch_create
repos_pull_merge
runners_create
runners_get
runners_list
```

## Links

No copied procedures.

- [Merge own pull requests](../merge-own-prs/SKILL.md) — interactive merge step for hub-admin-requested pull requests when `policy.merge` grants it
- [Hub runners](../../../runbooks/axle-mcp-hub-runners.md)
- [Fleet operations guide](../../../operations/fleet-operations-guide.md) sections 4–6
- [Axle MCP](../../../architecture/axle-mcp.md)
- [Mattermost mention events](../../../guides/mattermost-mention-events.md)
- [Mention router](../../../runbooks/mattermost-mention-router.md)
