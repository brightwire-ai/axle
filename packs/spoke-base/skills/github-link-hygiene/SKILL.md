---
name: github-link-hygiene
description: >-
  Verify a GitHub commit, branch or pull request exists through an authenticated tool
  before posting its link; never post "create PR" stubs or claim a PR exists without
  evidence; always give SHA and branch as plain text for readers without repository
  access. Use after any git push or when reporting code status in chat. Do NOT use to
  open pull requests (that is a coding-runner or GitHub MCP write action).
metadata:
  owner: axle-platform
  version: 1.0.0
  verification: fixtures/github-link-hygiene.eval.yaml
  origin: "seed shared tier; triage KEEP (hub gh/PAT procedures replaced by tool-based verification)"
---

# github-link-hygiene

## Why this skill exists

Private repositories return **HTTP 404** to anyone without a session, so a valid link can look broken to the human reading chat, and chat unfurls fail silently. Agents also paste GitHub's **create-PR stub** (`.../compare/...` or `.../pull/new/<branch>`) as if it were a real PR. Both erode trust in everything else the agent reports.

## Hard rules

1. **Never post** `https://github.com/<org>/<repo>/pull/new/<branch>` or a `compare` page as a deliverable link.
2. **Never claim a PR exists** unless a GitHub tool call returned that PR (number and URL).
3. **Before posting any `github.com` URL**, confirm the object exists through the GitHub tool available to you (a read tool on the governed gateway, or the coding runner's result record). No tool means no link: post SHA and branch as text.
4. **Assume the reader may lack repository access.** Always include SHA, branch and a one-line summary in plain text; the URL is optional extra.
5. **Never print tokens** or embed credentials in URLs. You do not hold GitHub credentials on a spoke; write actions go through a coding runner requested via the Control API.

## When to use

- After a coding runner reports a push, when relaying branch, commit or PR status
- When a human says a GitHub link is broken or 404
- Before saying "PR opened" or "merged to main"

## When not to use

- Opening or merging PRs (coding runner via the Control API; the runner's report carries the PR URL)
- Browsing a customer's repository (GitHub read MCP tool, if the tenant has it)

## Procedure: verify, then post

1. Establish facts from the runner result or the GitHub tool: repository, branch, SHA, whether the branch is on `main` (ahead/behind), open PR for the branch (empty means none).
2. If any check fails or no tool is available, do not post an HTML link. Report SHA and branch as text and say what could not be verified.
3. Post the minimum safe package:

```text
Repo: <org>/<repo>
Branch: <name>
SHA: <7 to 40 hex>
On main?: yes | no (ahead N / behind M)
PR: none | #<n> <url>      # only when a tool confirmed it
Evidence: <runner job id or tool result reference>
```

Optionally add `GitHub (requires org login): <url>` after step 1 succeeded.

## Diagnosing "link broken"

| Symptom | Likely cause | Action |
|---|---|---|
| Browser 404, tool says it exists | Private repo, no session | Explain; post SHA/branch text; label link "needs login" |
| Tool 404 | Wrong SHA/branch/repo, or not pushed | Re-check the runner result; do not guess |
| `/pull/new/...` in your draft | Stub, not a PR | Remove it; request the PR through the runner or say `PR: none` |
| Ahead 0 / behind 0 | Already on main | Say "on main at <sha>"; no PR needed |

## Anti-patterns

- Posting stub or compare pages as done work
- Validating a private link by fetching it without auth
- Claiming a deploy from a GitHub URL without checking the live service
- Asking the human to "click the stub to open the PR"

## Verification

A status message that follows this skill contains: SHA and branch as text; whether the change is on `main`; a confirmed PR URL or an explicit `PR: none`; no `/pull/new/` links.
