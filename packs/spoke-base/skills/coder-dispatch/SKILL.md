---
name: coder-dispatch
description: "Turn a `lane:coder` work card into a Control API runner request through the sidecar proxy (`control_api_request POST /api/tenants/<slug>/runners`) with body `{\"cardId\": \"<id>\"}` only; the card description holds BRIEF / SCOPE / VERIFY / BUDGET in the one card shape; one branch per card, except an ordinary website dev edit, which calls site_preview_push (pullRequest false on site-preview/<slug> when publish-preview exists; that tool cannot open a review); when the task must update an existing pull request or branch, write `pr:` (preferred) or `branch:` in the card SCOPE so the runner updates that pull request (no second pull request, no force-push); a protected or default branch, or a fork, needs a human; mirror runner state and the PR or push link to the card as `coding-agent` reports; resubmit once on failure with the log folded into a forked card; the PR-is-not-Done rule. Use when you own a project board and a `lane:coder` card's dependencies are Done, or a runner you dispatched changed state. Do NOT use for persona cards (card-execute), to review the PR (critical-review), to push, commit or merge anything yourself, or to request a runner for a card you do not own. An unnamed platform file is read with control_api_request GET /api/tenants/<slug>/hub-repo/{tree,file,search}. The /source allowlist is not widened."
metadata:
  owner: axle-platform
  version: 1.6.4
  verification: fixtures/coder-dispatch.eval.yaml
  origin: "new (spoke project workflow PRD v0.2 6.1 C1 to C8, 5.4, 5.5; plan C03); replaces acp-router; 1.3.0 brief checklist (named files, 600s, path policy) and a failure sent the moment it happens; 1.4.0 existing head in SCOPE (pr: preferred, else branch:), no second pull request, no force-push; 1.4.1 the status a person reads uses red, yellow, or green; 1.5.0 playbook, proof, sequencing, report, retry, and babysit gates; 1.6.0 card-only dispatch {\"cardId\"} and the one card shape (BRIEF / SCOPE / VERIFY / BUDGET), with the 1.5.0 gates folded into it; 1.6.1 timeout_seconds 1200 for a run that reads several sources or rewrites several files, because the runner stops a run with no changed file at 60% of its coding time; 1.6.2 an unnamed platform file is read with control_api_request GET /hub-repo, and GET /source is not widened; 1.6.3 /hub-issue takes no issue number, and /hub-issue/<number> returns 404; 1.6.4 distinguish submission transport timeout from terminal timed-out runner and HOLD until reconciled by original dispatch identity"
---

# coder-dispatch (lane:coder cards)

A coding agent is a Control API **runner**: a job with a repository-scoped token whose output is a
pull request, except an ordinary website dev edit, which website-module sends straight to site-preview/<slug> with pullRequest false. It is never a live session. You request it, the platform runs it, a reviewer decides, a
human or the routine auto-merge merges. You never hold a repository credential and never touch
git; nothing here needs a shell. Names of lists, fields, shapes and tools are in
`board-conventions`.

## Tool

`control_api_request {method, path, body?}` (spoke-base plugin `control-api`). On a spoke the call
goes through the **sidecar** loopback proxy with the tenant token you never see and your persona
id attached; only `/api/tenants/<slug>/...` answers (`<slug>` is `TENANT_SLUG` in
`ENVIRONMENT.md`). The Control API enforces the repository and path allowlist, forces review,
and refuses anything outside the tenant's policy before a job exists.

## Platform repository

Prefer the governed `github_*` MCP tools (`github-coordination`, backed by `mcp-github`) when
available on this spoke; fall back to the legacy `control_api_request` `/hub-repo` and
`/hub-issue` routes below only until `mcp-github` is enabled.

An unnamed file in the platform repository is read with `control_api_request`, not with
`repo_tree`, `repo_read`, or `repo_search` (those names are hub tools). The reads are
GET `/api/tenants/<slug>/hub-repo/tree`, GET `/api/tenants/<slug>/hub-repo/file`, and
GET `/api/tenants/<slug>/hub-repo/search`. `GET /api/tenants/<slug>/hub-repo/issues` lists open platform issues.
`GET /api/tenants/<slug>/hub-repo/pulls/:number` reads pull-request metadata.
`GET /api/tenants/<slug>/hub-repo/pulls/:number/diff` reads the diff.
`GET /api/tenants/<slug>/hub-repo/issues/:number/comments` and `GET /api/tenants/<slug>/hub-repo/comments/:id` read comments.
Pass `repo` for an allowlisted repository. A name that is not allowlisted is refused.
/hub-issue takes no issue number. GET /api/tenants/<slug>/hub-issue lists issues and POST /api/tenants/<slug>/hub-issue files one. A single issue is read with GET /api/tenants/<slug>/hub-repo/issues/:number. /hub-issue/<number> returns 404. `/hub-repo` is
read-only. GET `/source` stays on `site/**` and `.github/CODEOWNERS` and is not widened.
A 403 from `/source` on any other path is that allowlist. Read the platform file with
`/hub-repo/file`.

## Dispatch

1. **Read the card** (`planka_get_card`): `lane:coder`, `owner_type: coder`, `depends_on` all
   `Done`, assignee `coding-agent`, a complete brief in the one card shape
   (`## BRIEF` / `## SCOPE` / `## VERIFY` / `## BUDGET`). A brief missing `## BRIEF`,
   `## SCOPE` with `repo:` and `owns:`, or `## BUDGET` with `budget_usd:` is not
   dispatched; `## REPORT question` to the plan author.
   A brief that grants a topology path (below) without `human_review_card` is not dispatched.
2. **One branch per card** (L5): the branch is `card/<cardId>-<slug-of-title>`; a card's fix cycle
   reuses **the same branch**; two cards never share a branch. The Control API refuses a branch
   already bound to another card. When the task must update an existing pull request or branch,
   write `pr:` or `branch:` in the card SCOPE (next section) instead of a new `card/*` branch.
3. **Brief checklist, before the POST.** A miss here is not dispatched: `## REPORT question`
   or `## REPORT blocked`, and no runner. Rewrite an old-shape card into the one shape first.
   - `## BRIEF` starts with a title line (3 to 120 characters), then a `Source:` line (plan
     link and section, never chat), then `Class: a | b | core` and who merges. Immediately
     after the Class line, write `Playbook: bug-fix | feature | refactor | babysit`, choosing
     exactly one. A brief without a playbook is not dispatched. Sub-headings `## GOAL`,
     `## ACCEPTANCE`, `## DATA SHAPE`, `## INPUTS` and `## CONSTRAINTS` stay inside BRIEF.
   - A `bug-fix` brief starts `## ACCEPTANCE` with the command that currently fails. When an
     automated failure cannot be supplied, that first line is either `repro: recorded` plus a
     link or `no-automated-repro` plus the reason. The runner's first commit adds the failing
     test; implementation follows in a later commit.
   - A `feature` brief puts `## DATA SHAPE` before every operation or implementation step.
   - A `refactor` brief lists in `## ACCEPTANCE` the current checks that must remain green and
     states that behavior does not change.
   - A `babysit` brief names the existing pull request as `pr:` in `## SCOPE`. It updates that
     pull request only, stops when it is merge-ready, and never marks it ready or merges it.
   - `## SCOPE` has `repo:` and `owns:` as exact file paths (one bullet per path, at most 20).
     A directory, a glob, or "search these trees" is not a brief. The exception is a
     topology path (below) that already carries `human_review_card`. No open-ended search.
     If the file is not named yet, you read the platform repository with
     `control_api_request` (the Platform repository section) until you can name it.
     The runner does not hunt. For every owned file,
     the brief names its callers and the check that proves those callers still work; an
     unverified guess is not a caller list. Do not write a separate `## OWNS` heading; OWNS
     is the `owns:` list under SCOPE. Any `<` or `>` in an owns glob is a 400; write real
     paths.
   - `## BUDGET` has `budget_usd:` (positive) and `timeout_seconds:` 600 for a change to
     one or two named files, or 1200 for a run that reads several sources or rewrites
     several files (wiki upkeep, a dataset refresh). The runner stops a run that has
     changed no file and pushed no checkpoint by 60% of its coding time (the timeout
     minus setup): about 5 minutes at 600, about 11 at 1200. The minimum the API accepts is 60.
     The ceiling is 1800. Do not send the ceiling as the default. Optional:
     `tier: budget` or `tier: premium`, `runner: coding`. Briefs name only the execution
     tier; they never name a model.
   - `## VERIFY` (optional): one check per line. A command line runs only as `npm ci`,
     `npm test`, or the two joined by `&&`, with an optional leading `cd {dir} &&`.
     Any other command is a 400. A prose line is accepted and is not run.
   - Anywhere in the BRIEF, a `/` next to an angle-bracket word (an angle-bracket slug path
     segment) is a 400; write real paths or curly-brace placeholders such as `{slug}`.
   - Every path in `owns:` is inside the runner path policy for that repo. Read it before
     the POST (fleet `runners.repoPolicies` for a hub runner; the tenant policy the Control
     API enforces for a spoke). A path the policy does not allow is `## REPORT blocked`
     naming the path. Do not learn the deny from a failed run.
   - The Class token is for the runner, the reviewer, and the sweep. Class a (yellow) merges
     on the reviewer's approve plus green checks. Class b and core (red) need a named human.
     One class per PR (below). A status a person reads, including the `sessions_send` to the
     fronted seat, says yellow or red and does not copy the token.
4. **Prove one runner before scaling out.** Dispatch one independent card, wait for its checks and
   report to pass, and only then dispatch several independent cards. Never run dependent cards in
   parallel.
5. **Request one runner.** The body is only the card reference:
   ```json
   {"cardId": "<id>"}
   ```
   `control_api_request POST /api/tenants/<slug>/runners` with that body (or
   `{"card": "<https Planka card URL>"}`). Any other key is 400
   `dispatch carries only a card; <key> is not accepted`. Named 400 answers for a bad
   card: `missing BRIEF`, `missing SCOPE.repo`, `missing BUDGET.budget_usd`, and
   `is not accepted`. Fix the card, then dispatch again. The platform reads the brief from
   the card description, forces review, and opens the pull request. Keep the runner id.
6. **`## DISPATCH`** on the card (`planka_create_comment`): implementer `coding-agent`, runner id,
   branch, due date, budget from `budget_usd` and tier; `planka_move_card` to `In Progress`; block
   `status: in-progress`. Nothing is posted in chat. Do not tell a human the work is dispatched
   or that a pull request exists until a later GET shows `pr.url`, and then the message carries
   that link.
7. A **403** naming the repository or a path means the platform does not allow that target:
   **do not retry** with a different target or repository; file a `support` request through
   `spoke-fleet-comms` (`POST /api/tenants/<slug>/requests {kind: support, category:
   configuration, summary: "runner target for card <cardId>: …"}`), `## REPORT blocked` on the
   card, `Blockers`.

## Existing pull request or branch

When the task must update an existing pull request or branch, write the head in the card
`## SCOPE`. Prefer `pr:`. `pr:` is a number (`pr: 1272`), `owner/repo#N`
(`pr: owner/repo#1272`), or a pull request URL
(`pr: https://github.com/owner/repo/pull/1272`). `branch:` names the existing head
(`branch: <name>`). The runner checks that head out, commits on the tip, and pushes with a
normal push (no force-push). It does not create the branch. With `pr:` set, it updates that
pull request and opens no second pull request, and the pull request keeps its draft state.
`branch:` without `pr:` reuses an open pull request for that head when one exists. Without
`pr:` and `branch:`, the run still lands on `card/<id>-<slug>`.

Do not ask the runner to rebase onto a new `card/*` branch. Do not open a second pull request
for the same change.

Refused before a job exists: a missing branch, the default or a protected branch, a tag,
`site-preview/*`, a fork head, a closed pull request, a branch/PR mismatch, or a branch
already bound to another card. A protected or default branch, or a fork, needs a human. Do not
drop `pr:` or `branch:` and dispatch a new `card/*` branch for that same task. A preview push
does not read these fields; that path stays `site-preview/<slug>` with pullRequest false.

## Website dev edits

An ordinary website dev edit changes only site/** on the tenant content repo. This is the default path, not an optional extra preview. Follow website-module. Do not use the card branch or a pull-request card dispatch above.

When publish.yml has a publish-preview job: call `site_preview_push`. That tool sets branch to site-preview/<slug>, pullRequest to false, and base to main. It cannot open a pull request. Do not build this brief with `control_api_request`, and do not set review true. Do not open a pull request per tweak. Follow-ups use that same branch. The runner reports push.sha and push.ref. There is no pr.url and no review.

Open a pull request into main only when a person asks to promote. File site-publish only for a sha on main, and do not approve it. Production is a human approval of that exact main sha.

If publish.yml has no publish-preview job, keep the card branch card/<cardId>-<slug> and dispatch the card with `{"cardId": "<id>"}`.

A succeeded preview push has push.sha and push.ref and no pr.url. The dev tweak is done when site-review shows that sha. The promote pull request still follows PR is not Done.

## Topology paths (before any runner pull request)

Fleet-topology, roster, decommission, or tenant re-designation changes are proposed as a
**Admin Review** card, with the human directive quoted and linked, before any runner pull request
touches these paths. Do not `POST` the runner until the brief carries `human_review_card` set to
that card's URL:

- `bootstrap/**` (any path under `bootstrap/`, including the glob)
- `roster.yaml`
- `versions.yaml` tenant lists (the `tenants` list only). Chart, pack and module pins in
  `versions.yaml` are not this list.
- `hub/values.yaml` tenant or canary sections: `controlApi.tenants`,
  `keycloak.realmBootstrap.tenantRealms`, `governedGateway.tenants`, `mcp.servers.*.tenants`, and
  a canary entry in those sections. A pin scalar on an existing tenant (`packVersion`,
  `pack.image`, `pack.version`) is not this list. Granting `hub/values.yaml` with no narrower key
  includes those sections and is refused.

`human_review_card` empty, missing, or not a link is a refusal: `## REPORT blocked` naming the
missing card. Do not retry by dropping the field and keeping the path, and do not substitute a
chat line for the card. The linked card is in Admin Review and quotes the human directive. Spoke
value files (`spokes/<slug>/values.yaml`) and docs are not this list. The same check is the lint
fixture `fixtures/topology-brief.lint.yaml`.

## Mirror runner state to the card

### Durable terminal notifications and watcher claims

Card-dispatched runners automatically create a durable `runner_id`-keyed terminal notification
subscription on the Control API (not tied to the initiating agent session). When the runner reaches
any terminal state (`completed`, `failed`, `timed_out`, or `cancelled`), the Control API delivers
exactly one final status update (carrying the runner id, final state, and error or PR link) to the
originating conversation and wakes the dispatch owner within two minutes, even after the initiating
turn has ended. If delivery fails, the Control API creates a visible blocker comment on the card
and retries durably.

- **Never claim a watcher is active** unless the durable `runner_id`-keyed subscription exists and
  is confirmed via `control_api_request GET /api/tenants/<slug>/runners/<id>/subscription` (or
  `GET /api/runners/<id>/subscription` on the hub). A turn-local or session-only watch ends when
  your turn ends and is not a watcher.
- Do not poll in a loop waiting for completion. Confirm the subscription once if needed, then end
  the turn cleanly and act when the terminal wake arrives.

### Submission transport timeout vs. terminal `timed-out` runner

A **submission transport timeout** (lost submission response — no acknowledgement and no `runnerId`)
is **not** a terminal `timed-out` runner. The job may or may not have been accepted on the server,
so its outcome is **unknown**.

- **HOLD** after any lost submission response. Do not resubmit or fork the card until the original
  dispatch is reconciled by its **original dispatch identity** (`cardId` and, once known, original
  `runnerId`) against the authoritative runner inventory
  (`GET /api/tenants/<slug>/runners`, `GET /api/tenants/<slug>/runners/<id>`).
- Count only **distinct authoritative runner IDs** as attempts; duplicate notices for the same
  runner id count once.
- Report **attempt count** and **retry budget** as **unknown** until verified against a complete
  authoritative inventory. A single known submission, a partial/stale read, or an empty unverified
  inventory is never evidence of acceptance, terminal status, or retries left.
- If reconciliation finds a late-accepted active runner (`queued`, `running`, or `partial`), **adopt**
  it and wait — never start another runner. If it finds `succeeded`, treat the run as done. If the
  inventory is partial, stale, unreadable, or ambiguous, continue to **HOLD**.
- A **confirmed terminal failure** (`failed` or `timed-out`) with an acknowledged original `runnerId`,
  a complete inventory, no sibling active or unrecognized runner, an unused retry budget, and passing
  ownership and policy checks is the only case allowed to retry once.
- When retrying a confirmed terminal failure (including via a forked card), pass the original
  reconciliation metadata in `submission`
  (`{"cardId": "<id>", "submission": {"acknowledged": true, "runnerId": "<original-runner-id>", "transport": "response"}}`)
  or via `X-Axle-Dispatch-Acknowledged` / `X-Axle-Dispatch-Runner-Id` / `X-Axle-Dispatch-Transport`
  headers (optional `X-Axle-Dispatch-Id` correlates the dispatch). Omitting reconciliation metadata
  still triggers server-side enforcement: active runs across all branches and unacknowledged
  `failed` or `timed-out` rows hold with HTTP `409`. The hold follows the latest relevant
  run for that card and brief: a plain re-dispatch after `succeeded`, `cancelled`, or
  `needs-input` starts the next generation, including when an earlier run failed or timed
  out. Lost-response `submission` metadata still holds a late completion.

On a later turn (an event wakes you, or the sweep's turn): `control_api_request GET
/api/tenants/<slug>/runners/<id>`. The runner's `status` is one of **queued**, **running**,
**succeeded** (with `pr.url`, `pr.number`), **failed** (with a log excerpt), **timed-out**. For
each change post a `## REPORT` as `coding-agent` (the Control API writes it under that identity
where the platform supports it; until then you post it and name the runner id as the author):

- `succeeded`: `## REPORT qa` with `outcome:` the `pr.url`, `acceptance:` per criterion from the
  runner's result, `spend:` from the runner record; move the card to **QA**; the reviewer runs
  `critical-review` in **code mode** and decides through the Control API review.
- `failed` or `timed-out` (confirmed terminal failure only — never a submission transport timeout):
  **resubmit once** with the **log excerpt** folded into the brief of a
  **forked card** `<cardId>.1` (`fork_reason: fix`, `fix_cycle` +1, same branch, parent's report
  in `## INPUTS`) and dispatch that card with the original `submission` metadata (`acknowledged: true`,
  original `runnerId`, `transport: "response"`) or matching `X-Axle-Dispatch-*` headers only after
  verifying the original dispatch identity, complete inventory, unused retry budget, and passing
  ownership and policy checks. The server resolves the fork's parent card server-side and reconciles
  against the parent's runner ledger and single-retry budget (unresolved forks hold with HTTP `409`).
  A second failure is `## REPORT blocked` and **Blockers** with the two log excerpts; there is no third attempt. In that same turn,
  `sessions_send` the fronted seat (`main` on the hub) the plain status: what failed, the
  retry already under way or that the card is Blocked, the color and who merges (red,
  yellow, or green; no class name), and the card link. On the hub, a red pull request or
  a blocker only a person can clear includes the `hub-operating-reference` notice (both
  handles, the pull request link, why it is red or what was tried, checks, and the one
  ask) so `main` can post it. Do not wait to be asked. The card comment is the record;
  the send is how a human hears it.
- `queued` or `running`: `## REPORT progress` only after a GET in this turn. Name the state
  and the America/Chicago time of that GET. A queued or running job is not a pull request. A running
  note is not a failure and is not a reason to page a human. Past the card's
  `timeout_seconds`, the same progress note; the sweep's `CODER_FAILED` and `NO_REPORT`
  rules cover the rest.

## PR is not Done

A card is **never done because a PR exists**. `Done` requires the PR **merged** (by the routine
auto-merge on `approve` plus green checks for routine paths, otherwise by a human) and the
acceptance criteria **re-checked** on the merged result (deployed preview, published manifest,
rendered page). The reviewer, not you, moves the card to `Done`; you dispatch the next ready
card when the PR opens (the event turn), within the EPIC cap. Overnight dispatch is allowed
within budget; over `cap_usd` the sweep stops dispatch on the board.

## Tools this skill calls

`control_api_request` (`POST /api/tenants/<slug>/runners`, `GET /api/tenants/<slug>/runners/<id>`,
`GET /api/tenants/<slug>/runners/<id>/subscription`, `POST /api/tenants/<slug>/runners/<id>/subscription`,
`POST /api/tenants/<slug>/requests` for support, and the read-only
`GET /api/tenants/<slug>/hub-repo/{tree,file,search,issues,issues/:number}` plus
`GET`/`POST /api/tenants/<slug>/hub-issue` when the platform repository is the subject),
`planka_get_card`, `planka_list_comments`,
`planka_create_card` (the forked card), `planka_create_comment`, `planka_move_card`,
`planka_update_card`, `planka_add_label`, `planka_assign_member`.

## `## STATE` fields this skill writes

| Card | Field | Value |
|---|---|---|
| coder card | `status` | `in-progress` at dispatch; `qa` or `blocked` with the mirror |
| forked card | `card`, `parent`, `fork_reason: fix`, `fix_cycle`, the copied fields | at resubmit |

## Rules

- One runner per card at a time; a runner cannot request another runner; you cannot request a
  runner for another persona's card.
- Briefs stay inside the card's `owns:` list; the reviewer checks the PR diff against it.
- **One merge class per PR** (fleet `policies/merge-classes.yaml`; hub plan `merge-classes-plan.md` M5):
  every path in `owns:` must fall in the same class (a, b or core). A brief that mixes a docs page with
  a chart or config change, or a `bootstrap/**` line with a spoke value, is split into two cards before
  dispatch; a mixed PR takes the highest class and its cheap part waits for the expensive gate. One
  PR per change, not one per spoke: a change to several `spokes/<slug>/` directories is one brief that
  lists every path. Write the class in the BRIEF (`Class: a`) so the reviewer and the sweep see it.
- No repository credential, no shell, no direct pushes or merges by you or anyone on the spoke:
  the runner opens the PR, the review path merges.
- The PR body carries the BRIEF (cut at 7,500 bytes) so a human can trace it back via Source and Class.
- Topology paths (the list above) are not granted in `owns:` without
  `human_review_card`. The human directive is quoted and linked on that Admin Review card.

## Verification

- The card shows `## DISPATCH` with a runner id and one `## REPORT` per runner state change.
- `GET /api/tenants/<slug>/runners?status=succeeded` lists the card's runner with `pr.url`; the
  PR touches only `owns:` paths and its body names the card URL.
- No card of yours reached `Done` before its PR merged.

## Who dispatches

The standard `engineering` seat owns `lane:coder` cards (spoke-base 0.3.0): the chief of staff
(`main`) and department personas hand it the card with `sessions_send` to `agent:engineering:main`
and it runs this skill. `Reviewer:` in the brief names the `reviewer` seat unless the EPIC names
another persona on a different model family. Engineering never reviews its own runner's PR.
