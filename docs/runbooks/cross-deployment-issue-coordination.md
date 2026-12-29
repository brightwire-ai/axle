# Cross-deployment issue coordination

Hub admin assistants on separate Axle deployments (the Brightwire platform hub, Tenant A,
Tenant D, and later customer hubs) coordinate on `brightwire-ai/axle` GitHub issues.
They do not chat with each other, and a customer edge never holds a Brightwire GitHub token.

Filing and reading shipped with governed issue intake. This note is the status comment and the
way one deployment sees what another filed or is waiting on. Closing an issue stays with a person
or the product agent.

## What an assistant can do

| Tool | Who | What it does |
|---|---|---|
| `repos_issue_create` | Hub admin assistant, hub agent, on every edge | Files an issue. The platform applies `from:<caller>` (`REPOS_ISSUE_FROM`). Optional `affects` is a deployment id and becomes `affects:<id>` when that id is a known caller. |
| `repos_issues` | The same, read | Open platform issues. `query.from` and `query.affects` are deployment ids. Omit them and the list is unchanged. |
| `repos_issue` | The same, read | One issue. A closed issue is returned only when this caller filed or is affected by it (`from:<caller>` or `affects:<caller>`). |
| `repos_issue_comments` | The same, read | Comments on one issue (paginated, secret-redacted). Customer edges delegate platform-repo reads through the platform hub. |
| `repos_issue_comment` | The same, write | One public-safe status comment on an issue labeled `from:<this caller>` or `affects:<this caller>`. |

Pass `repo` as `axle`. A slash is rejected.

`repos_comment`, `repos_labels`, and `repos_pull_state` are the general-allowlist tools. They are
not the platform-repo coordination path, and a customer edge still cannot use them against
`brightwire-ai/axle`.

## Comments

`repos_issue_comment` posts only when all of these hold:

- `REPOS_ISSUE_COMMENT_ENABLED` is on (default `true`, opt-out), this deployment's caller id is not
  listed in `REPOS_ISSUE_COMMENT_OPT_OUT`, and either `REPOS_ISSUE_COMMENT_CALLERS` is empty (allowing
  `hub` and every verified `PLATFORM_REPOS_CALLERS` edge) or it explicitly lists this caller id.
  Unknown callers are always refused fail-closed.
- The issue carries `from:<that caller>` or `affects:<that caller>`. A deployment that is
  neither the filer nor the named affects target is read-only and is refused. `affects:` does
  not skip the opt-out/caller checks or the daily cap.
- The body is public-safe. The same secret redactor runs on the filing edge and again on the
  platform hub. A private-key-shaped body is refused before it is posted. The posted text is at
  most 2000 characters, including the attribution footer. The footer names the deployment
  (`hub admin (<caller>)`, or `REPOS_PUBLIC_HANDLE` when that deployment sets a display
  name or chat handle). It does not include a person's email address. The audit row
  on the filing edge keeps the full identity.
- This caller is under the daily cap. `REPOS_ISSUE_COMMENT_DAILY_CAP` defaults to 15 comments per
  caller per UTC day. That counter is separate from the hub filing cap (`REPOS_ISSUE_DAILY_CAP`, 50)
  and the plain-spoke filing cap (`SPOKE_ISSUE_DAILY_CAP`, 10).

A customer edge does not call GitHub for this. It signs with the fleet App key it already uses
and forwards to the platform hub (`PLATFORM_REPOS_URL`, path `/platform-repos/issues/<number>/comments`).
The hub allows that App id only when `PLATFORM_REPOS_CALLERS` maps it to the edge id, then posts
with the hub's own App. No new token is added on the customer edge.

Each accepted comment writes `repo.write` with `op` `issue-comment` on the filing edge and again
on the platform hub. The audit row stores the caller, the issue number, the character count, and
the redaction count. It does not store the comment text.

## Refused

Every edge caller is refused on close, reopen, relabel, assign, and edit. The coordination route
answers 403 and does not call GitHub. A second deployment is refused on comment even when it is
listed, when the issue is labeled neither `from:<that deployment>` nor `affects:<that deployment>`.
Closing stays with a person who can edit the repository, or with the product agent once that lane exists.

## Seeing another deployment

On `repos_issues`, pass query values as strings:

- `from` `tenant-a` lists open issues that deployment filed (`from:tenant-a`).
- `affects` `tenant-d` lists open issues waiting on that deployment (`affects:tenant-d`).
- Both together keep issues that carry both labels.

Set `affects` at create time. It is a deployment id, not a label string. `from:*` and `affects:*`
in the `labels` array are refused. The platform hub accepts `affects` only for a known caller:
`hub`, this edge's own id, and the caller ids in `PLATFORM_REPOS_CALLERS`.

## Opting out or narrowing

The code default is **on (opt-out)** for `hub` and every verified deployment in
`PLATFORM_REPOS_CALLERS` once the platform hub adopts this Control API build—no per-deployment
opt-in list or new credential is needed. To disable comments fleet-wide, set
`controlApi.repos.issueCommentEnabled: false` (`REPOS_ISSUE_COMMENT_ENABLED=false`). To opt out
specific deployments, list their caller ids in `controlApi.repos.issueCommentOptOut`
(`REPOS_ISSUE_COMMENT_OPT_OUT`). Setting a non-empty `controlApi.repos.issueCommentCallers`
(`REPOS_ISSUE_COMMENT_CALLERS`) narrows comments to that explicit allowlist.

## Synthetic check: customer issue lifecycle

This is the PRD section 14 check "Customer issue lifecycle", run as a synthetic drill. No tenant
content, host name, log, or credential belongs in the issue.

1. A customer edge files one issue with `repos_issue_create` (`repo` `axle`). The platform hub
   relays it, applies `from:<edge>` and any validated `affects:<other>`, redacts the title and
   body, writes `repo.write` on both edges, links a hub support request, and enforces the filing
   cap. The edge holds no GitHub PAT.
2. A second hub reads that open issue with `repos_issues` (`query.from` set to the filer) and
   `repos_issue`. It is refused on comment when it is neither the filer nor the `affects:` target,
   and it is refused on close, reopen, relabel, assign, and edit.
3. The filer, or a deployment the issue labels `affects:<that deployment>`, posts one bounded
   result with `repos_issue_comment`. The body is redacted and capped. The caller list and the
   daily cap still apply. A deployment that is neither is refused.
   Both edges audit `issue-comment`. The filer is refused on close, reopen, relabel, assign, and
   edit.
4. A person or the product agent closes the issue and names the fix release and the adoption
   evidence. This slice does not add that close. Customer hubs never get a general close permission.

Done when steps 1–3 pass on a deployment whose caller id is listed, and step 2 stays a refusal
for a caller that did not file the issue and is not its `affects:` target. Step 4 stays outside
this tool.

When the issue is a product bug rather than a status note between deployments, the path is
[agent escalation](../guides/agent-escalation.md): a hub ticket first, a GitHub issue only for a
maintainer change, and automatic issue watching for follow-ups. This runbook covers the comment
permission and watch behavior; it is not the decision to open the issue.

## Automatic watching and closed-loop verification

Every deployment runs the Control API issue watch poller (`ISSUE_WATCH_ENABLED=true`, chart
`controlApi.issueWatch.enabled: true`) by default on an opt-out basis:

- Issues filed through `repos_issue_create` or `hub_issue_file` are recorded automatically in
  `issue_watches` with their creator identity (`hub-agent`, `human`/`assistant`, or `spoke`).
  Periodic discovery (`ISSUE_WATCH_DISCOVERY_ENABLED=true`) also baselines existing open
  `from:<caller>` and `affects:<caller>` issues without replaying historical comments.
- Customer edges poll through `PLATFORM_REPOS_URL` using their existing fleet GitHub App key
  (no PAT and no inbound webhook port). The platform hub does not dispatch a wake directive to a
  customer-edge gateway. Hubs reachable by GitHub can optionally enable
  `POST /api/hooks/github` (`controlApi.githubWebhook.enabled: true`) for instant HMAC-SHA256
  verified wakeups.
- When maintainers post comments, add collaboration labels (`awaiting:reporter`,
  `needs:verification`, `needs:info`), or close the issue, Control API wakes the original creator
  with a metadata-only prompt (no raw GitHub text). The creator responds and posts structured
  `## Verification` evidence via `repos_issue_comment` following
  [issue collaboration](../skills/hub-admin/issue-collaboration/SKILL.md).
- Operators inspect or mute individual watches through `GET /api/issues/watches` and
  `POST /api/issues/watches/:id/{mute,unmute}`, or opt out via `ISSUE_WATCH_ENABLED=off` /
  `ISSUE_WATCH_OPT_OUT_REPOS`.

## Product decisions (bounded spoke route)

One named product persona (`controlApi.repos.productDecision.tenant` and `persona`) may record
feature decisions on open platform issues without holding a GitHub credential:

- `POST /api/tenants/<slug>/hub-issue/<number>/decision`: applies bounded changes on an open issue:
  add/remove `accepted`, add/remove `needs-triage`, set one `priority/P0`..`priority/P3` (replacing
  any existing priority label), set one kind label (`feature`, `bug`, `deploy-support`), set or
  clear `milestone`, post a comment, or close as `not_planned` with `closeReason`. Pull requests,
  closed issues, reopening, editing issue text, locking, arbitrary labels, and other repositories are
  refused.

Comment reads continue to use the existing spoke route
`GET /api/tenants/<slug>/hub-repo/issues/<number>/comments`.

Every write requires `idempotencyKey`, posts one redacted comment with an attribution footer naming
the persona in the same call, enforces the daily cap (`PRODUCT_DECISION_DAILY_CAP`, default 30),
and writes `repo.write` audit rows on both the spoke and the platform hub. When `tenant` or
`persona` is unset, the route is off (403) and any call is refused and audited. If the dedicated
GitHub App credentials are absent while `tenant` and `persona` are set, authorized calls fail closed
with 503.

### Org-owner setup for the dedicated GitHub App

1. In GitHub organization settings, create a dedicated GitHub App (no webhook needed) with only:
   - **Issues:** Read and write
   - **Metadata:** Read-only
   All other permissions remain **No access**.
2. Install the App on the platform repository (`brightwire-ai/axle`) only.
3. Store `PRODUCT_DECISION_GITHUB_APP_ID`, `PRODUCT_DECISION_GITHUB_APP_INSTALL_ID`, and
   `PRODUCT_DECISION_GITHUB_APP_PRIVATE_KEY` in the hub secret store (`control-api-product-decision-github`).
4. Set `controlApi.repos.productDecision.tenant` and `controlApi.repos.productDecision.persona` in
   the hub fleet values.
