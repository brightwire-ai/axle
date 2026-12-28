---
name: github-coordination
description: >-
  Coordinate GitHub issues, pull requests, and repository reads through the governed
  github MCP tools (github_list_repos, github_get_file, github_list_issues,
  github_file_issue, github_create_comment, github_update_comment, github_manage_labels,
  github_get_pull, github_get_pull_diff, github_pull_review). Never use raw HTTP calls,
  tokens, or shell CLIs; keep code edits and branch pushes in coding runners; follow
  github-link-hygiene before posting any GitHub URL.
metadata:
  owner: axle-platform
  version: 1.0.2
  verification: fixtures/github-coordination.eval.yaml
  origin: "new (GH-04 mcp-github companion doctrine; thin workflow policy over governed github MCP tools)"
---

# github-coordination

## Purpose

Use the governed `github` MCP tools (`mcp-github`) for repository inspection, issue tracking,
pull-request review, and coordination comments. The governed gateway and Control API enforce
per-tenant repository allowlists, risk tiers, attribution, and secret redaction server-side.

## Hard rules

1. **Discover allowed repositories first.** Call `github_list_repos` before reading or writing an
   unfamiliar repository. Pass an explicit `owner/name` `repo` (for example
   `example-org/example-repo`) on every repo-scoped tool call.
2. **Code edits and pushes stay in coding runners.** `mcp-github` has no commit, branch-push, or
   file-write tools. Dispatch code changes through `coder-dispatch` (or `site_preview_push` for
   ordinary website previews).
3. **Never bypass the MCP tools.** Do not construct raw HTTP requests, invent credentials, or run
   local git/GitHub CLI commands for repository coordination.
4. **Search before filing.** Check `github_issue_status` and `github_list_issues` before calling
   `github_file_issue`. If an open issue already tracks the problem, add evidence with
   `github_create_comment` instead of filing a duplicate.
5. **Edit in place instead of spamming.** When fixing a typo or updating a status note you posted,
   use `github_update_comment` on your own comment ID rather than posting repeated comments. Only
   use `github_delete_comment` when an erroneous comment must be removed. Engineering and reviewer deny `github_delete_comment`.
6. **Follow `github-link-hygiene`.** Before posting any `github.com` link in chat, confirm the
   issue, commit, or PR via `github_get_issue`, `github_get_pull`, or `github_list_pulls`. Never
   post `/pull/new/` stubs, and always include SHA and branch as plain text.
7. **Do not approve your own work.** Engineering and reviewer may call `github_close_issue`,
   `github_close_pull`, and `github_pull_merge`. They deny `github_delete_comment`. Reviewers read
   `github_get_pull` and `github_get_pull_diff` before submitting `github_pull_review`.
8. **Respect refusals.** A `403` from the gateway or Control API means the repository or operation
   is outside your tenant or persona policy. Report the exact tool, repository, and error; do not
   retry with alternate arguments to probe other repositories.
9. **Never include secrets.** Never paste bearer tokens, API keys, private keys, or internal
   credentials into issue bodies, comments, or reviews.

## Tool map

| Goal | Tools |
|---|---|
| Check wiring / authorized repos | `github_status`, `github_list_repos`, `github_issue_status` |
| Inspect code and files | `github_get_tree`, `github_get_file`, `github_search_code` |
| Read issues and discussion | `github_list_issues`, `github_get_issue`, `github_list_comments`, `github_get_comment` |
| Inspect pull requests | `github_list_pulls`, `github_get_pull`, `github_get_pull_diff` |
| Coordinate on issues/PRs (write) | `github_file_issue`, `github_create_comment`, `github_update_comment`, `github_manage_labels` |
| Review & PR readiness (write) | `github_pull_draft_ready`, `github_pull_review` |
| Close and merge | `github_close_issue`, `github_close_pull`, and `github_pull_merge` are allowed for engineering and reviewer, including a seat main spawned. |
| Delete a comment | `github_delete_comment` is denied for engineering and reviewer. Main may call it only when the gateway asks. |

## Standard workflow

1. **Orient:** Call `github_list_repos` if the target `owner/name` is not already confirmed in this
   turn.
2. **Read before writing:** Fetch the current issue (`github_get_issue` + `github_list_comments`)
   or pull request (`github_get_pull` + `github_get_pull_diff`) before commenting, relabeling, or
   reviewing.
3. **Keep updates concise and verifiable:** Cite exact file paths, SHAs, test commands, and
   pass/fail counts. Quote exact errors when reporting blockers.
4. **Close the loop:** Summarize the confirmed issue or PR number, URL (verified per
   `github-link-hygiene`), and next step in the originating thread.

## Verification

A compliant GitHub coordination turn:
- uses governed `github_*` MCP tools with explicit `owner/name` `repo` values,
- checks for duplicates before filing an issue,
- keeps code edits in coding runners (`coder-dispatch`),
- follows `github-link-hygiene` before posting any link, and
- never prints tokens or probes unauthorized repositories.
