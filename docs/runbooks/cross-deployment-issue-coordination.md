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
| `repos_issue_create` | Hub admin assistant, hub agent, on every edge | Files an issue. Hub filings (`hub`) apply `from:hub` (and `affects:hub` when `affects` is `hub`). Non-hub deployments and spokes apply the neutral label `src:hub` and record the caller (and any non-hub `affects` deployment id) privately in `issue_caller_links`. |
| `repos_issues` | The same, read | Open platform issues. `query.from` and `query.affects` are deployment ids (matching both neutral linked `src:hub` issues and unmigrated legacy `from:`/`affects:` labels). Filtered queries return an opaque `nextCursor` (or `null`) and `truncated` flag; pass `query.cursor` back with the same filters to continue past 500 candidates without duplicates. Omit `from`/`affects` and the list is unchanged. |
| `repos_issue` | The same, read | One issue. A closed issue is returned only when this caller filed or is affected by it (`src:hub` with a private link in `issue_caller_links`, or a legacy `from:<caller>`/`affects:<caller>` label on an unmigrated issue). |
| `repos_issue_comments` | The same, read | Comments on one issue (paginated, secret-redacted). Customer edges delegate platform-repo reads through the platform hub. |
| `repos_issue_comment` | The same, write | One public-safe status comment on an issue linked to this caller (`src:hub` with a private link in `issue_caller_links`, or legacy `from:<this caller>`/`affects:<this caller>` on an unmigrated issue). |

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
- The issue is attributed to that caller: either `src:hub` with a private `issue_caller_links`
  row (`from` or `affects`) for that caller, `from:hub`/`affects:hub` for `hub`, or a legacy
  `from:<that caller>`/`affects:<that caller>` label on an unmigrated issue. A deployment that is
  neither the filer nor the named affects target is read-only and is refused. `affects` does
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
listed, when the issue is neither linked to nor (if unmigrated) labeled for that deployment.
Closing stays with a person who can edit the repository, or with the product agent once that lane exists.
Callers and spokes cannot add or remove `from:*`, `affects:*`, or `src:hub` through label tools or
in the `labels` array at filing time.

## Seeing another deployment

On `repos_issues`, pass query values as strings:

- `from` `tenant-a` lists open issues that deployment filed (neutral `src:hub` issues linked in
  `issue_caller_links` and unmigrated legacy `from:tenant-a` issues).
- `affects` `tenant-d` lists open issues waiting on that deployment (neutral `src:hub` issues linked
  in `issue_caller_links` and unmigrated legacy `affects:tenant-d` issues).
- Both together keep issues matching both relations.
- Filtered cursor continuations scan at most 5 GitHub pages (100 items each) per stream per request and return
  an opaque `nextCursor` (or `null`) alongside `hasNext` and `truncated`. Pass `cursor` back with
  the same filters (and without `page > 1`) to resume where the previous scan stopped without
  rescanning earlier pages or duplicating/losing matches. Invalid cursors, filter mismatches, and
  cursors combined with `page > 1` are rejected with HTTP `400`. When GitHub's 100-page limit is
  reached, the response sets `truncated: true`, `hasNext: false`, and `nextCursor: null` rather than
  repeating page 100. A cursor only encodes scan position and never grants access; every issue is
  still checked through `callerRelations`. `IssueWatcher.discover()` follows `nextCursor` across
  pages up to `discoveryMaxPages` (default 20) and stops if a hub returns no cursor or repeats a
  cursor.

- Filtered requests that use page numbers, including the first page, rescan from the beginning
  and may read up to GitHub's 100-page limit per stream. Each numeric page returns a full page of
  matches unless the results end, including when matches are sparse. Prefer a cursor, which does not rescan. Cursors use positions in a live list; an issue
  updated between requests can shift those positions.

Set `affects` at create time. It is a deployment id, not a label string. `from:*`, `affects:*`, and
`src:hub` in the `labels` array are refused. The platform hub accepts `affects` only for a known
caller: `hub`, this edge's own id, and the caller ids in `PLATFORM_REPOS_CALLERS`.

## Neutral public label and private caller links

Non-hub deployments (`REPOS_ISSUE_FROM` other than `hub`), spoke filings, and non-hub `affects`
targets no longer place deployment-identifying `from:<caller>` or `affects:<id>` labels on public
GitHub repositories.

- **Public label:** Non-hub filings apply the neutral label `src:hub` (already defined in
  `.github/labels.yml`). Filings where the caller is `hub` keep `from:hub`, and `affects: 'hub'`
  keeps `affects:hub`, because `hub` is already generic. A non-hub `affects` target applies no
  public `affects:<id>` label (only `src:hub`).
- **Private mapping:** Control API stores the deployment-to-issue mapping in Postgres
  (`issue_caller_links(repo, issue_number, caller, relation, source, created_at)` and
  `issue_caller_migrations(repo, issue_number, migrated_at)`). On link write failure during filing
  (or when no link store is wired), Control API logs a warning and falls back to adding the legacy
  label(s) so authorization is not lost.
- **Transition behavior:** During rollout, the platform hub accepts delegated filings from older
  edges carrying legacy `from:<caller>`/`affects:<id>` labels and from newer edges sending
  `src:hub`. It strips every non-hub legacy `from:`/`affects:` label before creating the GitHub
  issue, applies `src:hub`, and records the private links.
- **Lazy seeding and migration lockout:** Whenever the hub observes an unmigrated issue carrying a
  legacy non-hub `from:<id>` or `affects:<id>` label (via read, list, discovery, or comment), it
  lazily seeds `issue_caller_links` with `source = 'legacy'`. Once `src:hub` is present and a
  linked legacy label is removed, the issue is marked migrated in `issue_caller_migrations`; from
  that point forward, legacy labels no longer grant access on that issue (so re-adding a legacy
  label later cannot grant access).
- **Store read failures:** Control API fails closed on any `issue_caller_links` read failure or
  lazy-seeding/migration write failure during authorization: it refuses access through both
  `src:hub` links and non-hub legacy `from:`/`affects:` labels, and does not treat the issue as
  unmigrated. Non-hub legacy labels are honored only when the store affirmatively confirms the
  issue is not migrated. Generic `from:hub` and `affects:hub` checks remain unchanged. On filtered
  `repos_issues` queries (`from` / `affects`), any store failure fails closed with HTTP `503`
  instead of falling back to legacy label listing; unfiltered issue lists remain unchanged.
- **No store wired:** Production `server.js` always wires `PgIssueCallerLinkStore`. When no link
  store is wired at all (for example, minimal unit tests), legacy non-hub label access is preserved
  only on issues that do not carry `src:hub`. If an issue carries `src:hub` and no store is wired,
  non-hub access is refused entirely because migration state cannot be verified (`src:hub` alone
  never grants access).

### Migrating existing legacy-labeled issues

1. Deploy the updated Control API to the platform hub first, then to customer edges.
2. Let the platform hub observe each legacy-labeled issue once (a read, list, discovery pass, or
   comment) so the private link is seeded with `source = 'legacy'`, or seed `issue_caller_links`
   explicitly.
3. Add the `src:hub` label to the issue. (Do not remove the legacy label yet.)
4. Verify that the filing/affected deployment can still comment and read the issue.
5. Remove the legacy deployment-identifying `from:<caller>` / `affects:<id>` label(s).
6. Confirm that the linked deployment still has comment and closed-issue read access (the hub marks
   the issue migrated once `src:hub` is present and the legacy label is gone).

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
   relays it, applies `src:hub`, records the caller (and any validated non-hub `affects` id)
   privately in `issue_caller_links`, redacts the title and body, writes `repo.write` on both
   edges, links a hub support request, and enforces the filing cap. The edge holds no GitHub PAT.
2. A second hub reads that open issue with `repos_issues` (`query.from` set to the filer) and
   `repos_issue`. It is refused on comment when it is neither the filer nor the `affects` target,
   and it is refused on close, reopen, relabel, assign, and edit.
3. The filer, or a deployment recorded as the `affects` target for that issue, posts one bounded
   result with `repos_issue_comment`. The body is redacted and capped. The caller list and the
   daily cap still apply. A deployment that is neither is refused.
   Both edges audit `issue-comment`. The filer is refused on close, reopen, relabel, assign, and
   edit.
4. A person or the product agent closes the issue and names the fix release and the adoption
   evidence. This slice does not add that close. Customer hubs never get a general close permission.

Done when steps 1–3 pass on a deployment whose caller id is listed, and step 2 stays a refusal
for a caller that did not file the issue and is not its `affects` target. Step 4 stays outside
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
  Periodic discovery (`ISSUE_WATCH_DISCOVERY_ENABLED=true`) also baselines existing open issues
  linked to this caller (neutral `src:hub` issues via `issue_caller_links` and legacy
  `from:<caller>` / `affects:<caller>` issues) without replaying historical comments.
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
