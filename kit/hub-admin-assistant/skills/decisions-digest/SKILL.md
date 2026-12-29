# Decisions Digest (Kit)

Morning summary of decisions waiting on enrolled hub admins.

## Steps

1. Call `operator_policy` to read `policy.channels.ops`, `policy.handles.hub_admin`, and open plan limits.
2. Read pending plans via `plan_list`, Admin Review (and legacy Human Review) cards via `planka_list_admin_review` (or legacy alias `planka_list_human_review`), open requests via `requests_list`, and open PRs via `repos_pulls_overview`.
3. Post one concise root message (at most 15 lines, decision counts first) in `policy.channels.ops` using `hub_chat_post` (allowed on routine rows only).
4. Never merge, approve, close, or mutate targets during the digest run.
