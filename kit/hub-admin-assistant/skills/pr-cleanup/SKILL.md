# Pull Request Cleanup (Kit)

Nightly queue hygiene over MCP using typed plans and resolved `operator_policy`.

## Steps

1. Call `operator_policy` to read `policy.assistant_merge`, `policy.pr_cleanup`, and `policy.routines.authority['pr-cleanup']`.
2. Inspect open pull requests via `repos_pulls_overview` and `repos_pull`.
3. For stale branches on non-protected PRs, use `update-branch` when granted in routine authority; otherwise record a plan via `plan_record`.
4. Never merge `core` or protected-set paths directly. Any merge or close outside `assistant_merge` MUST be recorded as a typed `merge-pr` plan via `plan_record` for human approval.
5. Reply with the six-line summary (`open before`, `closed`, `updated`, `rerun`, `needs-admin` / `needs-human`, `open after`).
