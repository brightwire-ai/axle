# Runbook: hub agents — coding runners and the PR reviewer

Scope: the Control API paths hub personas use to delegate card-backed work and change fleet
repositories without GitHub credentials of their own: `POST /api/runners` (for both `runner: coding`
Jobs that open a PR as the fleet GitHub App and `runner: subagent` cards that start a `run-subagent`
directive on the hub gateway; `POST /api/tenants/<slug>/runners` is spoke-only and returns 403 for
hub-agent tokens) and `reviews` (the Control API's built-in reviewer reviews that PR through LiteLLM
alias `reviewer` and posts a GitHub PR review; `controlApi.reviewer.persona` is its audit actor),
plus the rename of the hub's review persona (section 4). Hub personas from hub pack 0.2.x: `main`
(Hub Ops, agent id `main`), the specialists `sonya-support`, `mateo-reliability`, `diego-deployment`
and `miguel-model-ops`, and the standard seats `engineering` and `reviewer`
(backplane), which replaces the former `governance` persona. Chat handle `@hub-ops`. The Planka username for `main` stays `carlos`. `@carlos-admin` still wakes `main` during the alias window. First-name seat ids move one at a time after this cut. Service reference:
`services/control-api/README.md` ("Runners", "Reviews"); chart: `charts/axle-hub` (`runners.*`,
`controlApi.reviewer.*`); status: `docs/status/2026-09-21-phase6-hub-agents.md`.

Azure Entra consent for a hub deployment is a separate list, generated before consent ([Entra permissions manifest](entra-consent-manifest.md)). It is not a permission of the coding runner, and the generator does not grant it.

## 1. Reviewer identity

### Finding (2026-09-21, review `c9be69e3`)

The first live auto review reached LiteLLM, produced an `approve` verdict, and failed on
`POST /repos/your-org/fleet-repo/pulls/116/reviews` with `422 Unprocessable Entity`
(audit `review.failed`). The response body, reproduced once with the App token against the
already-merged PR (a 422 leaves no trace):

```json
{"message":"Unprocessable Entity","errors":["Review Can not approve your own pull request"]}
```

Cause: the runner opens the PR as the `your-org-agent` GitHub App, so the PR author is
`your-org-agent[bot]`; the reviewer posts with the same App installation, and GitHub refuses
`APPROVE` and `REQUEST_CHANGES` reviews from the PR's own author
(<https://docs.github.com/rest/pulls/reviews#create-a-review-for-a-pull-request>). `COMMENT`
reviews are allowed.

### Behaviour now (Control API image with the fix)

Before posting, `reviews.postAndRecord` compares the PR author (`GET /pulls/{n}` `user.login`)
with the posting App's login (`GET /app` slug + `[bot]`, cached per process):

- same identity and verdict `approve` / `request_changes`: the review is posted as a `COMMENT`
  review whose body starts with
  `**Reviewer verdict: APPROVE|REQUEST_CHANGES** (posted as a comment: same GitHub identity as the author; a separate reviewer App is a Casey item)`,
  followed by the usual reviewer header, summary and findings. The record keeps the true
  `verdict` and `postedAs: comment`; `status` still follows the verdict (`approved` /
  `changes-requested`); audit `review.posted` carries `{verdict, postedAs, prAuthor}`.
- different identity (a human-authored PR, or a separate reviewer App): the real event is
  posted, `postedAs: review`, and the approval counts towards branch protection.
- a 422 self-review refusal that slips past the check (App renamed) is retried once as the
  comment above; any other GitHub failure marks the review `failed` with GitHub's truncated,
  token-redacted response body in `summary` and in the `review.failed` audit event.

Consequence: until a second identity exists, reviewer approvals on runner PRs are visible and
audited but do not count as GitHub approvals, so branch protection must stay at 0 required
approvals for the fleet repos (as today).

### Casey item: `axle-reviewer` GitHub App (one-time, human)

1. GitHub org `brightwire-ai` -> Settings -> Developer settings -> GitHub Apps -> New GitHub App:
   name `axle-reviewer`, no webhook, permissions **Pull requests: Read and write** and
   **Contents: Read-only** only (no workflows, no administration, no metadata beyond the default).
2. Install it on the org for the fleet repositories (`your-org-fleet` at least; `axle` if the
   reviewer should also review axle runner PRs). Note the App ID and the installation ID
   (`https://github.com/organizations/brightwire-ai/settings/installations/<INSTALL_ID>`).
3. Generate one private key (PEM) and store the three values in Secret Manager of `example-project-b`
   as `platform--control-api--REVIEWER_GITHUB_APP_ID`, `platform--control-api--REVIEWER_GITHUB_APP_INSTALL_ID`,
   `platform--control-api--REVIEWER_GITHUB_APP_PRIVATE_KEY` (same convention as the fleet App's
   `platform--control-api--GITHUB_APP_*`; the platform ClusterSecretStore already reads the
   `platform--control-api--` prefix, no IAM change). Delete the downloaded PEM afterwards.
4. Fleet PR: `hub/values.yaml` -> `controlApi.reviewer.githubApp.enabled: true` (chart
   `axle-hub` renders `ExternalSecret/control-api-reviewer-github` and the
   `REVIEWER_GITHUB_APP_*` env). After the hub sync the Control API posts reviews as
   `axle-reviewer[bot]`: `postedAs: review`, approvals count, and the comment fallback is no
   longer taken (the `GET /app` check now compares `your-org-agent[bot]` with
   `axle-reviewer[bot]`).
5. Then, and only then, raise fleet branch protection to 1 required approval with the reviewer
   counted (follow-up already listed in the Phase 6 status doc).

### Verify

```bash
export CLOUDSDK_CONFIG=$HOME/.config/gcloud-axle KUBECONFIG=$HOME/.kube/axle-config
kubectl port-forward -n platform svc/control-api 18080:8080 &
# request a routine runner task as a hub persona (see /tmp/runner-demo-2.sh pattern: token read into a
# variable from Secret Manager, never printed), then:
curl -s -H "Authorization: Bearer $CT" 'http://127.0.0.1:18080/api/reviews?limit=3' | jq '.[] | {status, verdict, postedAs, summary}'
gh pr view <n> --repo your-org/fleet-repo --comments   # the review body; prefixed only while postedAs=comment
```

Expected before the Casey item: `status: approved`, `verdict: approve`, `postedAs: comment`,
audit `review.posted`. After it: `postedAs: review` and an `Approved` review by `axle-reviewer[bot]`.

## 2. Rules

- The Control API never merges, with one exception (section 3): a reviewer-approved routine wiki PR
  (`wiki/**`) in the docs repo. Humans (or `~/bin/axle-merge`) merge every fleet, platform and packs PR.
- Reviewer approvals are limited to routine paths (`REVIEW_ROUTINE_PATHS`); outside them the
  verdict is downgraded to a comment regardless of identity.
- After a well-formed no-blocker review on the current head, the reviewer dismisses its own
  earlier `CHANGES_REQUESTED` reviews that are strictly older and were submitted against a
  different commit (`REVIEWS_SELF_DISMISS_SUPERSEDED`, chart
  `controlApi.reviewer.selfDismissSuperseded`, default on). Findings with an explicitly delimited
  blocking-severity label (`blocking`, `blocker`, `important`, `critical`, `high`, `major`, `P0`,
  or `P1` — bracketed, parenthesized, bold, colon-prefixed, or `Severity: <level>`) upgrade the
  verdict to `request_changes` and block dismissal. A leading non-blocking label does not hide a
  later blocking label. Dismissal requires `no_blockers: true` and no
  blocking-severity labeled finding, and it does not run when independent verification failed or
  the reviewed input was incomplete. Unlabeled prose and findings whose only delimited labels are
  non-blocking (`nit`, `minor`, `informational`, `non-blocking`) do not prevent dismissal. The review sweep also catches up an
  already-decided no-blocker head that still has leftover change requests: non-manual hub reviews
  with recorded `dismissEligible: true` dismiss directly, while older hub reviews without recorded
  eligibility are never used to dismiss directly and instead trigger at most one fresh automatic
  review of that head (audited `review.rerequested` with reason `self-dismiss-legacy-catchup`) when
  a strictly older own `CHANGES_REQUESTED` review remains on a different commit. Another reviewer's
  review is not dismissed, and
  non-routine paths are still not approved. Branch rules that restrict who may dismiss a review
  can still refuse the call; a refusal is audited and does not fail the posted review.
- Both GitHub Apps' credentials live only in Secret Manager under `platform--control-api--*`;
  never paste them into values files, tickets or chat.

## 3. Wiki auto-merge (the one merge the Control API makes)

Scope: the product wiki (`wiki/**` in the docs repo `axle-docs`; Fleet Operations Guide section 13,
ADR-006 amended 2026-09-21). Every other repository and path keeps "nothing merges itself".

### Configuration (chart `axle-hub`, set by the fleet `hub/values.yaml`)

| Env (chart value) | Meaning |
|---|---|
| `DOCS_EXTRA_REPOS` (`controlApi.docs.extraRepos`) | extra read-only repos for `GET /api/docs` and `GET /api/docs/list`, `owner/repo[:glob]`; the docs repo restricted to `wiki/**` |
| `RUNNER_ALLOWED_REPOS` + `RUNNER_REPO_POLICIES` (`runners.allowedRepos`, `runners.repoPolicies`) | the docs repo is allowlisted for runners, and its policy refuses a card whose OWNS leave `wiki/**` with 403 before a Job exists; `ops` binds only edit tasks such as the tenant route's cardless `site_preview_push` |
| `REVIEW_ROUTINE_PATHS` (`controlApi.reviewer.routinePaths`) | entries may be repo-scoped: `your-org/axle-docs:wiki/**` makes wiki pages routine in the docs repo only; plain globs apply everywhere as before |
| `REVIEW_AUTO_MERGE` (`controlApi.reviewer.autoMerge`) | JSON per repo: `{paths: [wiki/**], method: squash, waitSeconds: 600}`; an empty map disables auto-merge entirely |
| `REVIEW_CORE_REQUIRES_HUMAN` (`controlApi.reviewer.coreRequiresHuman`) | Off by default. When true, auto-merge skips a pull request whose diff touches a `core` glob in `policies/merge-classes.yaml`. The reviewer approve is recorded and does not merge it. `coreMergeSkipped` on `GET /api/runners/report` counts those skips |
| `REVIEW_REQUIRE_VERIFIED` (`controlApi.reviewer.requireIndependentVerification`) | Off by default. When true, a pull request the fleet App opened, or one that carries a runner commit, merges through auto-merge or the person's merge route only when every required context of the base branch is present and concluded `success` on the head sha, the work-topology reviewer approved that same sha, and the approval of record for the changed paths exists. The Control API reads those contexts from the base branch's branch protection at merge time. A branch with no required contexts keeps the strict rule. Any other check may be `skipped` or `neutral`, but not `failed`, `cancelled`, or `pending`. Check runs of a superseded workflow run on the same sha are ignored. `unverifiedMergeRefused` counts those refusals. The reviewer App posts `axle/independent-review` on the sha it read. See Independent verification below |

### Flow

1. The runner PR completes; `reviews.requestForRunner` records the review (`routine: true` when every
   file matches a routine glob for that repo).
2. Auto review. For a wiki review the reviewer prompt carries the diff, the PR body and a "Sources"
   section: the title and changed files of every `owner/repo#N` the body cites, fetched through the
   fleet App; ADR references are listed as given. A wiki PR whose body cites no source gets
   `request_changes` deterministically (no model call). Otherwise the built-in reviewer (`reviewer`
   lane, second model family) answers and the verdict is posted as `axle-reviewer[bot]`.
3. On `approve`, when the repo is in `REVIEW_AUTO_MERGE` and every changed file matches its `paths`:
   the Control API polls the head commit's check runs until all have completed with `success`,
   `neutral` or `skipped` (up to `waitSeconds`). When the base branch has a merge queue, it enqueues
   the pull request (`enqueuePullRequest`) and audits `review.queued` `{pr, sha, position, state}`.
   The review record's `merge` field carries `{status: queued, sha, position, state, at}`. The queue
   runs the required checks on the combined commit and then merges. A behind head is not updated
   first. Strict status checks stay on. When the repository has no merge queue, it squash-merges
   with the fleet App's installation token and audits `review.merged` `{pr, sha, method}`. The
   review record's `merge` field then carries `{status: merged, sha, at}`. A failed merge group, or
   a pull request removed from the queue, is `review.merge-skipped` and is not a direct merge.
   That aggregate is the default (Q11): `skipped` and `neutral` count as
   passed, and a missing check list does not stop auto-merge. `REVIEW_REQUIRE_VERIFIED` does not
   use that aggregate for a pull request it covers; see Independent verification below.
4. Refusals audit `review.merge-skipped` `{pr, reason}` and leave the PR open for a human: a file
   outside the allowlisted paths, a verdict other than `approve`, a failing or still-pending check at
   the end of the wait, a PR GitHub reports as not mergeable (conflict, closed), or a merge call the
   App is not permitted to make (branch protection the App cannot satisfy is kept intact, never
   bypassed). With `REVIEW_CORE_REQUIRES_HUMAN` (secure software factory phase 3, F11) a diff that
   touches a `core` glob is the same refusal, reason `core path requires a human`, `data.core: true`.
   The reviewer approve stays on the pull request and is not the approval of record. A path that
   matches no core glob still merges, including persona text and tenant content. The Control API
   never retries a refused merge on its own; the next wiki PR starts clean.

### Factory-control globs (F11)

The glob list is `policies/merge-classes.yaml` in the fleet repository, read at merge time. This
chart does not ship the list. A person merges it. `core` wins an equal-specificity tie against
class `a` or `b`. Do not add a class `a` glob with a longer literal prefix over a core glob: that
prefix would hide the core path and auto-merge would take it. In particular, do not mark
`tenants/**` class `a`, because that prefix is longer than `**/skills/**`.

Example, added to the repositories that already have classes:

| Repository | Core globs | Stays on auto-merge |
|---|---|---|
| Platform (this repository) | `.github/**`, `services/control-api/src/runners.js`, `services/control-api/src/reviews.js`, `services/control-api/src/config.js`, `services/runner/src/runner.mjs`, `charts/axle-hub/templates/runners/**`, `charts/axle-hub/values.yaml` | none. `REVIEW_AUTO_MERGE` (`controlApi.reviewer.autoMerge`) does not list this repository |
| Deployment | `.github/**`, `policies/**`, `hub/values.yaml` (runner policies and the auto-merge map; more specific than `hub/**`) | the rest of `hub/**`, including `hub/agents-values.yaml` |
| Packs | `.github/**`, `**/skills/**`, `**/pack.yaml`, `**/agents.local.json5*`, `**/tools/**` | `**/personas/**`, and tenant content that is not a skill, a tool list, or a pack manifest |

`hub/values.yaml` is the deployment file that holds `runners.repoPolicies` and
`controlApi.reviewer.autoMerge`. `charts/axle-hub/values.yaml` is the chart default of the same
lists. `charts/axle-hub/templates/runners/**` is the runner job template. The Control API policy
files are the binding, the auto-merge, and the env parse. `services/runner/src/runner.mjs` is the
job-side path check. On the packs repository, skills, tool lists, and pack manifests are core.
Persona text and tenant content stay on auto-merge (Casey, 2026-12-01).

Rollback is `controlApi.reviewer.coreRequiresHuman: false`. The path lists in `REVIEW_AUTO_MERGE`
do not change. `GET /api/runners/report` and `GET /api/tenants/<slug>/runners/report` include
`coreMergeSkipped`, the count of `review.merge-skipped` events with `data.core` true in the same
window. A checks failure or a draft skip is not that count.

### Independent verification (F1)

`REVIEW_REQUIRE_VERIFIED` (`controlApi.reviewer.requireIndependentVerification`) defaults off.
Rollback is the value false. `markReady` is unchanged: it still only checks `readyPaths`, and
marking ready is what starts CI. A tenant review and a site-preview push are not this gate.

When the flag is on, F1 covers a pull request the fleet App opened and a pull request that carries
a runner commit. On auto-merge, a review row that already has a runner id counts. The person's
merge route does not read the review row; it uses the pull request author and the commit list.
A merge from the base that GitHub made and verified does not: two or more parents, committer login
`web-flow`, and a verified commit. A runner commit that GitHub rebased does, because that exclusion
is only the verified merge. A commit counts when its author or committer login is the fleet App, or
when the author or committer name or email is the deployment's configured runner author (`runners.author`, env `RUNNER_AUTHOR_NAME` and `RUNNER_AUTHOR_EMAIL`).
An unreadable commit list counts. A list of
250 or more commits counts, because GitHub returns at most 250 and the list may be incomplete.
When the fleet App login cannot be read, an author login that ends in `[bot]` counts. When the
client cannot list commits at all, only the author login is used. A tenant review does not, and
`markReady` does not call this gate. Such a pull request merges through `REVIEW_AUTO_MERGE` or
through `POST /api/repos/:repo/pulls/:number/merge` only when all three hold for one sha:

1. Every required context of the base branch is present on the head sha and concluded `success`.
   The Control API reads that list from the base branch's branch protection at merge time
   (`required_status_checks` on the branch). A branch with no required contexts keeps the strict
   rule: every check run and commit status on the head sha must have concluded `success`, and
   `skipped`, `neutral`, `cancelled`, or a missing list does not pass. An unprotected branch, and
   a protection read that fails, are that case. Any other check may be `skipped` or `neutral`, but
   not `failed`, `cancelled`, or `pending`. Check runs of a superseded workflow run on the same sha
   are ignored: once the newest run of a workflow, event, and head branch has completed, older runs
   of that group are not counted. A required context that is missing is refused as
   `required check missing on the head sha (<name>)`. One that is skipped, neutral, or cancelled is
   `required checks did not conclude success on the head sha (<name>=<state>)`. One that is pending,
   and any other check that is still pending, is
   `checks still pending on the head sha (<name>=pending)`. A required context that failed, and any
   other check that failed or was cancelled, is `checks failed on the head sha (<name>=<state>)`.
2. The work-topology reviewer approved that same sha. An approve on sha A does not cover a later
   push to sha B. The merge gate reads that GitHub review, not the commit status below.
3. The approval of record the governance policy names for the changed paths exists on that sha.
   Green and class `a` accept the reviewer's approval. Class `b` and `core` need a reserved human
   approval. The reviewer is not the record for a red class.

Anything else is `review.merge-skipped` with `data.unverified` true (auto-merge) or a 409
`merge refused: <reason>` with the same audit (the person's route). `unverifiedMergeRefused` on
`GET /api/runners/report` and `GET /api/tenants/<slug>/runners/report` counts those events. A core
skip (`data.core`) is not this count.

The reviewer App, not the fleet App, posts the commit status `axle/independent-review` on the sha
it read, so branch protection can require that context later. It is posted only while this flag is
on. A runner pull request is `pending` (`Independent review has not approved this sha`) when the
review row is created, `success` (`Independent review approved this sha`) when an approve is posted
as a review, and `failure` (`Independent review requested changes`) on `request_changes`. An approve
that is posted only as a comment does not post `success`. A pull request that is not runner work is
`success` at creation (`Not a runner pull request`). The sha is the commit GitHub returned for the
review, otherwise the sha the reviewer read; when neither is known, the current head is read. A
post appends `review.status-posted`. A post that does not land (no reviewer App, no head sha, or
the post failed) appends `review.status-failed` and does not fail the review. A re-review keeps the
runner id: when the head moves, the new review row keeps the runner id of the review it replaces,
including when that run did not succeed.

This repository's branch protection is not changed here. The merge gate does not read the list
below: it reads the base branch's branch protection at merge time. A person applies the following on
`brightwire-ai/axle` `main`, and does not require a context until the job or the status exists.
Requiring a context that never reports blocks every pull request. The dependency-review
check context is `dependency review`, the job name in `.github/workflows/ci.yml`. It runs
on `pull_request`, including `ready_for_review`, and on `merge_group`. It is skipped
while the pull request is a draft. `fail-on-severity` is `high`, so a lockfile change
that introduces a high or critical advisory fails that job when the compare API
answers. On 2026-12-02 the compare API returned 403 for this private repository
(`contents=read` was the accepted permission). That refusal is not an advisory.
The job warns and stays green in that case, so a person can enable the dependency
graph before requiring the context. `control-api (unit tests)` is a job in that workflow and
reports on every pull request that is not a draft. `axle/independent-review` is posted only while
this flag is on.

`enforcement_level`: `everyone`

Required contexts, in order. Keep the charts check pinned to app id 15368. Adding a context is
not a pin change.

1. `secrets (gitleaks)`
2. `layering law (core knows no tenants)`
3. `docs present and linked`
4. `charts (chart test suites)`
5. `dependency review`
6. `control-api (unit tests)`
7. `axle/independent-review`

Until that list is required, a merge in the GitHub UI or with `gh`, including hub-admin
`auto_when_green`, can land without these conditions. That bypass is the accepted risk named in
the secure software factory PRD.

### Child scope (F2)

`RUNNER_CHILD_SCOPE` (`runners.childScope`) defaults off. Rollback is the value false.
Spoke gateway profiles keep `subagentsMaxSpawnDepth` (the chart default, 3). This flag
does not change that depth.

When the flag is on, a `runner: subagent` card dispatched by a caller that is working a
card gets a parent from that caller, not from card text. The child's budget is at most
the parent's remainder and is enforced on the child's own model key. A child of a child
and a cardless preview push from that child are refused. Child identity comes from the
authenticated token or the gateway-stamped session, never from a caller persona header.
When the flag is on, a tenant runner dispatch with no trusted session stamp is refused.
A governed coding job from that admitted seat is not refused as a recursive
subagent; policy, owner, scope, and the child's budget cap still apply. OWNS on a sub-agent card is not
a boundary on the gateway turn. A repository write goes through the child's own coding
card. The coder config in the job sets child depth 1 on the job's model key. One seat
has at most one active sub-agent run: a replay of the same card returns that run, and a
second active admission of the seat is a conflict.

`childScopeRefused` on `GET /api/runners/report` and
`GET /api/tenants/<slug>/runners/report` counts those refusals. The count is the audit
event `runner.child-scope-refused`, not a runner row.

### Brief is data (F3)

`RUNNER_BRIEF_IS_DATA` (`runners.briefIsData`) defaults off. Rollback is the value false.

When the flag is on, a second `## SCOPE`, `## VERIFY`, `## BUDGET`, or `## OWNS` heading
anywhere outside a fenced code block refuses the dispatch with 400 before a row or a Job.
The reason names the heading and says to fence the quoted text. `## OWNS` is honored once,
as a section. A heading inside a fence is text and does not start a section. The run stores
provenance `chat`, `issue`, `web`, or `unattributed`, and a source id when the dispatcher
has one. The dispatcher sets both from the channel that created the brief. A line in the
brief cannot set them. Provenance does not make the text trusted. A card with no channel
label stores `unattributed` and still runs.

While the flag is off, the first heading wins, a second copy is ignored, a fence does not
hide a heading, and a `## OWNS` heading anywhere is merged into the owns list. Provenance
is not stored.

`briefRefused` on `GET /api/runners/report` and
`GET /api/tenants/<slug>/runners/report` counts those refusals. The count is the audit
event `runner.brief-refused`, not a runner row.

### Egress allowlist and spend ceiling (F4)

`RUNNER_EGRESS_ALLOWLIST` (`runners.egressAllowlist`) and `RUNNER_SPEND_CEILING`
(`runners.spendCeiling`) default off. Rollback of either is the value false.

When the egress flag is on, runner pods stay default-deny. Allowed destinations are
DNS, the Control API, the model proxy, and the egress proxy. The proxy allows the
source host and the configured package mirrors by name and denies every other host.
`internetCidrs` (`0.0.0.0/0`) is not rendered for runner pods. A render with an empty
source host, empty package mirrors, or the model proxy or Control API allow turned
off fails. The runner pod does not carry `azure.workload.identity/use`: the runner
image does not read that token. `egressDenied` on `GET /api/runners/report` and
`GET /api/tenants/<slug>/runners/report` sums the unlisted connections recorded on
the run.

When the ceiling flag is on, the per-run key keeps `soft_budget` at `budget_usd`
(warn and keep serving) and sets `max_budget` to twice that budget, capped by
`RUNNER_MAX_BUDGET_USD` (`runners.maxBudgetUsd`, default 500). Spend past the
estimate warns and the run continues. Spend that reaches the ceiling checkpoints
in-scope work, makes no further model call, and ends the job. `ceilingStopped` on
the same report counts those runs.

The GitHub token stays in the coder's container and uid. The coder's environment
and its `git` do not receive it. Moving the token to a proxy outside that container
is a later phase and an accepted risk until then. The job template mounts no Secret.

### Toolchain admission (F5)

`RUNNER_PACKAGE_MIRROR_ONLY` (`runners.packageMirrorOnly`) defaults off. Rollback
is the value false.

The runner image base in `services/runner/Dockerfile` is pinned by digest. The
egress-proxy image the runner pods use is already a digest. With the flag off,
or with the flag on and `runners.egressAllowlist` off, the runner Job does not
set npm, yarn, or pip registry variables, so package clients keep today's
registries.

When both flags are on, the Job points npm, yarn, and pip at
`runners.network.packageMirrors`. A host is classified by name: `npm` selects
the npm registry, `yarn` selects yarn, `pypi` selects the pip index, and
`pythonhosted` is a pip trusted host. The render fails when that list has no
npm-class mirror. A package-registry host that is not one of those mirrors is
refused in the job. `mirrorBypassDenied` on `GET /api/runners/report` and
`GET /api/tenants/<slug>/runners/report` sums those refusals.

Dependency review is the check context `dependency review` in
`.github/workflows/ci.yml`, next to the F1 required contexts above. It runs
once a pull request leaves draft, and on `merge_group`. A high or critical
advisory fails the job when GitHub's compare API answers. A 403 from that API
warns and leaves the job green. The platform image SBOM stays on the image
build. Branch protection is unchanged; a person adds the context after the
dependency graph is enabled.

### Audit record (F6, F7, F12, F13)

`RUNNER_AUDIT_RECORD` (`runners.auditRecord`) defaults off. Rollback is the
value false.

When the flag is on, a coding run writes one append-only record before the Job
starts. The object write is `ifNoneMatch`. If that write fails, no Job starts.
`audit_events` rejects UPDATE and DELETE. The coding agent has no API that
updates the record. The record stores token scopes, the image digest, and the
policy digest. It does not store the GitHub token, the model key, or the brief.
The pull request body names the run id. `GET /api/runners/report?run=<id>` and
`GET /api/tenants/<slug>/runners/report?run=<id>` return the record.
`auditRecorded` on those reports counts opening records. The same reports keep
`forcedDraft`, `policyRefused`, `coreMergeSkipped`, `unverifiedMergeRefused`,
`childScopeRefused`, `briefRefused`, `egressDenied`, `ceilingStopped`, and
`mirrorBypassDenied`. `ciMergeRefused` and `reviewMergeRefused` split the
unverified merge count into check failures and review failures.

Drift in the required checks on `main`, or a deployment value that reopens
`0.0.0.0/0` for runner egress, is reported by `.github/workflows/factory-drift.yml`.
That workflow is not a pull-request check. It skips when the fleet Actions
secret `AXLE_ADMINISTRATION_READ` is absent. The secret is a GitHub App
installation token with read-only Administration on this repository. It is not
a personal access token. A person adds it on the fleet repository. Adding a
required context is not drift. Removing one, or changing the charts check app
pin, is.

### Verify

`GET /api/reviews?status=approved` (hub token or `reviews:post`/`runners:read`): the wiki review shows
`routine: true`, `verdict: approve` and `merge.status: merged`; `GET /api/tenants/hub/audit?event=review.merged`
carries the PR and sha; `gh pr view <n> --repo your-org/axle-docs` shows the squash merge by the
fleet App and, a few minutes later, the docs repo's `publish` workflow run.

### Platform repository

`REVIEW_AUTO_MERGE` (`controlApi.reviewer.autoMerge`) does not list this repository. Hub agents
(the hub's GitHub App and the hub reviewer) do not merge that repository to `main`. Until a main ruleset exists, the owner merges green and yellow pull requests there. The maintainer bot may merge a red pull request through the axle-maintainer GitHub App, never as a human account, once every required CI check is green and the branch is up to date, without waiting for a ruleset. The owner still merges a change to a maintainer policy file, an identity, authentication, or delegated-auth change, and a change under .github/workflows. The bot does not approve a pull request, tag a release, change settings, secrets, or visibility, force-push, or bypass branch protection. After the ruleset exists, merges follow merge
classes through the ruleset. The ruleset gives the hub's GitHub App no bypass.

On the public repository the hub runner uses a neutral GitHub App, `axle-runner`. Its identity slot is [`.github/runner-bot-identity.yml`](../../.github/runner-bot-identity.yml). Set the hub's `RUNNER_AUTHOR_NAME=axle-runner[bot]` and `RUNNER_AUTHOR_EMAIL=<bot_user_id>+axle-runner[bot]@users.noreply.github.com` to the slot's values (see MAINTAINER.md, "Hub runner identity").

### Disable

Fleet PR: `controlApi.reviewer.autoMerge: {}` in `hub/values.yaml` (`hub/**`: human reviewer). Wiki
PRs then wait for a human merge like every other PR; nothing else changes. This repository stays
off that map either way.

## 4. Persona rename: governance to reviewer (RS40)

Hub pack 0.2.x retires the persona `governance` (Gabriela) in favour of the spoke-base standard seat
`reviewer`, with Gabriela's charter merged over it, and adds the standard seat `engineering`
(reviewer seat PRD `docs/prd/reviewer-seat-prd.md`; plan `docs/plan/reviewer-seat-plan.md` RS40 and
RS41). OpenClaw keys a persona's state by its agent id, so a rename is a new seat plus a one-time carry
of the old seat's workspace files; the old agent store stays where it is. The same procedure applies
to any later rename. Placeholders: `<slug>` (the tenant slug; `hub` for the hub), `<old>` and `<new>`
(here `governance` and `reviewer`), `<ticket>`, `<project>`, `<zone>`, `<state-disk>` (the GCE disk
behind the gateway state PVC), `<backup-location>` (a restricted bucket path).

Every step below is ticketed. The carry and the backups are break-glass steps run by a human; no agent
turn is part of the sequence.

### What moves, what is archived, what stays

| State | Where it goes | Notes |
|---|---|---|
| Memory dailies `workspace/<old>/memory/**` | `workspace/<new>/memory/**` | indexed by memory search; a first-run collision keeps the destination byte-for-byte and archives the source under `legacy-<old>/conflicts/memory/` |
| `workspace/<old>/USER.md` | `workspace/<new>/USER.md`, only when absent | always archived as well |
| Charter files (`SOUL.md`, `AGENTS.md`, `IDENTITY.md`, `MEMORY.md`, `USER.md`) and every other non-dot top-level entry except `ENVIRONMENT.md`, `memory/`, `skills/` | `workspace/<new>/legacy-<old>/<name>` | verbatim archive; not loaded, not indexed (memory search reads `MEMORY.md`, `memory/` and the configured extra paths only) |
| Workspace skills `workspace/<old>/skills/**` | `legacy-<old>/skills/**` | archived, not loaded |
| Workshop skills `runtime/agents/<old>/agent/workshop-skills/**` | `legacy-<old>/workshop-skills/**` | archived, not loaded: an unreviewed skill never lands at top precedence in the merge-gate seat and never shadows the seat's own Workshop. A human reads it and promotes it only through an agent-packs PR |
| The new seat's pack charter (`SOUL.md`, `AGENTS.md`, `IDENTITY.md`, `MEMORY.md`) and `skills/` | stay | never written by the carry |
| Agent store `runtime/agents/<old>/agent/` (SQLite: sessions, transcripts, memory index, standing intents) | stays | owner-bound in OpenClaw 2026.9.5: it cannot be attached to another id, and a copy under the new id would be quarantined or leave the seat degraded. Covered by the disk snapshot (step 0) and the per-agent backup (step 2) |
| `ENVIRONMENT.md` | stays | platform-owned, re-rendered at every boot for every workspace |
| MemPalace | stays | one shared palace; the new seat reaches it as before |
| `workspace/<old>/`, `runtime/agents/<old>/` | stay | no step modifies, renames or deletes anything under `<old>` |

The carry also writes, each only when absent: `legacy-<old>/README.md` (provenance, what was archived
and why it is not loaded, what was not carried), `memory/legacy-<old>.md` (a short recall note: the
former id, the archive path, that archived Workshop skills await human review, that session history
stays in the retained `<old>` store) and, last, `legacy-<old>/.carry-manifest.json` (sha256 of every
carried file). Dot-entries, symlinks (never followed), hard-linked files, SQLite families and files
over 10 MiB are never carried; each one is listed in the plan.

### Before the window

- The Control API tokens of the new seats have an enabled secret version (mint first). The fleet PR
  references them as optional env entries, so a missing key degrades only those seats, but the
  mint-first gate still holds.
- The carry tool (`tools/migrate/carry-persona-state.sh`) is on axle main.
- The fleet PR is reviewed: pack pin, `maxPersonas` equal to the pack's persona count, the old seat's
  chat account, route binding and token env removed. OpenClaw refuses at config load any binding whose
  `agentId` is not in the roster, so its render must validate against every roster state of the
  sequence below and of each rollback.
- LiteLLM headroom for the new seat's model is known, and `openclaw cron list --json` has been
  checked for jobs owned by `<old>` (they are re-pointed after step 5).

### Mandatory order

| # | Step | Done when |
|---|---|---|
| 0 | Disk snapshot of the gateway state volume, immediately before the fleet PR merges: `gcloud compute snapshots create <name> --source-disk <state-disk> --source-disk-zone <zone> --project <project>`. The snapshot holds `tokens/`: restrict its IAM | snapshot `READY`; name on the ticket |
| 1 | Pack-pin boot: the fleet PR merges and syncs. The gateway pod is recreated on the new pack; compose-config seeds `workspace/<new>/` and `workspace/engineering/` from the pack and keeps the overlay roster unchanged | pod Ready with 0 restarts; the compose-config log shows `seeded persona file .../workspace/<new>/<file>.md` lines (not `keep`); no `BOOTSTRAP.md` in `workspace/<new>/`; no `invalid config` or `Unknown agent id` in the gateway log; `openclaw config validate --json` is ok |
| 2 | Agent-store backup while `<old>` is still in the roster: `openclaw backup sqlite create --agent <old> --repository /home/node/.openclaw/runtime/backups/sqlite --json` (break-glass exec), then copy the snapshot directory off the volume to `<backup-location>` (it may hold auth profiles) | backup path on the ticket. After step 3, `--agent <old>` no longer resolves |
| 3 | Remove the old id: directive `apply-overlay-patch`, op `remove`, `{entries: {<old>: {}}}` | wait conditions below; `result.count` one less, `<old>` absent from `result.agents` |
| 4 | Carry: `carry-persona-state.sh <slug> --from <old> --to <new>` (dry-run), review the plan, the same with `--apply`, then the dry-run again | the re-check shows only `keep` or `adopt` for carried files |
| 5 | Merge the new ids: directive `apply-overlay-patch`, op `merge`, `{entries: {engineering: {...}, <new>: {...}}}` with the name, description and model of the pack's `defaults/agents.local.json5` | wait conditions below; `openclaw config validate --json` ok; `openclaw agents list --json` lists every pack id, none degraded; no `BOOTSTRAP.md` in `workspace/<new>/` or `workspace/engineering/` |
| 6 | Re-point any cron job owned by `<old>` to `<new>` (record the ids for a rollback); verify (below) | |

No overlay directive for the rename is sent before the step 1 gate: the pod on the new pack is Ready
and has logged its seed lines. Under the old pack the remove would pass on a gateway that still has no
successor seat, and under the new pack's `maxPersonas` merging before removing is refused
(`maxPersonas N reached (would be N+1)`), which is the intended guard: the roster never exceeds the
pack's persona count and no spare delegated slot opens. This order (remove, then merge) deliberately
differs from the original RS40 text in the plan ("overlay merge then remove"), because a merge first is
refused at `maxPersonas N`.

Directives (`POST /api/tenants/<slug>/directives`, hub token; body
`{type: apply-overlay-patch, reason, ticket: <ticket>, params: {file: agents.local.json5, op, reloadWaitSeconds: 120, patch}}`):

- Send one only while the gateway pod is Ready; the sidecar applies it and then waits for OpenClaw's
  hybrid reload.
- Done means: status `done`, `result.reloaded === true`, and `result.agents` (read from the gateway's
  `agents.list`) contains, or no longer contains, the ids of the patch, with the expected
  `result.count`.
- `result.reloaded: null` means the gateway RPC was unreachable and the write stands unverified:
  confirm with `openclaw agents list --json` and `openclaw config validate --json` before the next step.
- Status `failed` or `reloaded: false` means the sidecar restored the previous file: stop. The state is
  safe (the roster is unchanged); take it to the ticket instead of editing the overlay by hand.
- Status `timed-out` or `rejected` is not done, and it does not say whether the file was written or
  restored: stop, confirm the roster with `openclaw agents list --json` and `openclaw config validate
  --json`, and take it to the ticket before sending another directive.

### The carry tool

`tools/migrate/carry-persona-state.sh <slug> --from <old> --to <new> [--apply] [--break-stale-lock]`
(and `<slug> --park <id> [--apply]`, rollback only). It uses `AXLE_KUBECONFIG` (default
`~/.kube/axle-config`; the legacy kubeconfig is refused) and the caller's gcloud configuration
(`AXLE_CLOUDSDK_CONFIG`, else `CLOUDSDK_CONFIG`, else `~/.config/gcloud`). It needs exactly one
Running, Ready gateway pod, reads the live roster with `openclaw agents list --json` and refuses while
it names `<old>`, then streams `tools/migrate/lib/carry_persona_state.py` into the gateway container
(`kubectl exec -i ... -- python3 -`, uid 1000). Inside, the script refuses (exit 3, nothing written)
unless `workspace/<new>/IDENTITY.md` carries the pack's identity marker (the backticked new id, as in
`` agentId:** `reviewer` ``; OpenClaw's generic template does not), `workspace/<new>/BOOTSTRAP.md` is
absent, and neither the live roster nor `overlay/agents.local.json5` names `<old>`.

- Output: one JSON summary per run in `$MIGRATE_HOME/<slug>/carry/<ts>.json` with an action per file
  (`copy`, `refresh`, `adopt`, `keep`, `conflict`, `conflict-archived`, `skip`, `generate`), paths,
  sizes and sha256 prefixes only, never contents.
- Idempotent: a manifest keyed by destination records the source and destination sha256; an
  untouched destination is refreshed when the source changed, an edited one is kept and reported as a
  conflict, and identical bytes are adopted. Writes are atomic (tmp file, fsync, rename) under an
  `O_EXCL` lock (`legacy-<old>/.carry.lock`); the manifest is written last. An interrupted run exits 5
  and the next run sweeps its tmp files and completes it. A run killed with SIGKILL (a container stop
  past SIGTERM, the OOM killer) leaves its lock behind, and every later carry and park exits 6. Once
  the lock is older than one hour, the wrapper's `--break-stale-lock` (carry mode only:
  `carry-persona-state.sh <slug> --from <old> --to <new> --apply --break-stale-lock`) removes it and
  completes the carry; a younger lock still exits 6.
- Exit codes: 0 ok (also "no source"), 2 usage, 3 precondition, 4 unsafe path (a symlink on a
  destination path, an escape), 5 I/O failure, 6 lock held.
- Offline tests: `python3 -m unittest -v tools/migrate/tests/test_carry_persona_state.py` (fixtures in
  the post-remove and post-merge shapes, a fake `kubectl` for the transport).
- The carried tree is covered by the credential sweep (`tools/migrate/redact-memory-sweep.sh <slug>`
  reads `legacy-*/**`) and by the sidecar's workspace backup; `runtime/` is not.

### Successor is a runtime seat

Follow [accounting plan U5](../plan/accounting-specialist-plan.md) and
[accounting PRD section 6.6](../prd/accounting-specialist-prd.md#66-memory-carry-on-retire-a9)
for the runtime hand-over. The successor already exists in the specialist registry and live roster;
verify its rendered `IDENTITY.md` has `` - agentId: `<new>` `` and no `BOOTSTRAP.md` is present.
Do not use `--expect-identity` to bypass a wrong target. Preserve both seats' workspace/state and
schedule declarations with the ticketed snapshot and SQLite backups before the window.

1. Keep the successor in dry-run. Stop predecessor posting and drain in-flight writes; require an
   observed terminal outcome for every attempt before continuing. Retire the old id through the
   applicable pack/pin and overlay steps, and verify it is absent from both live and overlay rosters
   before carry.
2. Run step 4 dry-run, review, apply, dry-run with the default identity marker. Skip step 5, "merge
   the new ids": the runtime seat is already live. Step 6 is **disable the pack cron**, with evidence
   on the ticket; do not re-point it alongside the successor's registry cron or remove unrelated seats.
3. Have a human review every `conflict-archived` file and its summary reason. Preserve both originals;
   either leave the predecessor copy archived with a recorded exclusion reason, or copy it to a
   distinct indexed `memory/` filename with a provenance line naming source id, original date/path
   and hash. Never overwrite the successor's file. Disposition every `skip` and its summary reason
   on the ticket too. For facts intended to carry, verify both same-date facts through memory search.
   A keep/adopt rerun alone is not acceptance.
4. Reconcile active operational state separately from archived files: both seats' approved rules,
   mappings/payment method, held items and approval references, skipped ids, watermark/lookback and
   posted-id cache against current Books rows. Preserve successor dry-run work. Keep dry-run until
   reviewed state and conflict/skip dispositions pass, the old cron is disabled, and exactly one
   intended posting schedule is verified before enabling successor apply-rules.

For rollback, first disable the successor's authoritative sync cron in the specialist registry,
including any explicit-job-mode message that overrides file mode. Drain in-flight writes and require
an observed terminal outcome for every attempt; an attempt without an observed outcome blocks the
rollback. Then retire the successor in the registry or verify its sync is dry-run there. Keep its
workspace: registry retirement never deletes files. Reconcile twice and verify exactly one enabled
poster, no in-flight successor mutation, and preserved workspace; overlay removal or pin rollback
alone is insufficient. Reconcile post-cutover Books rows and retained state into the predecessor
before its job resumes, and verify the resumed job cannot duplicate posts. Rehearse before and after
a synthetic apply-rules run. Never remove unrelated seats such as `engineering` or park/delete the
runtime workspace by following the pack-rename rollback mechanically.

### Later pack template fixes

compose-config seeds a persona file only when it is absent, so once `workspace/<new>/` and
`workspace/engineering/` exist, a later pack release that fixes their templates does not reach them.
Such a fix needs an explicit, ticketed re-seed of the affected files for the existing seats (move the
stale file aside so the next boot seeds it, or have the agent apply the change); never delete a
workspace to force a re-seed.

### Verify

- Roster: `openclaw agents list --json` shows every pack id, none degraded; `openclaw config validate
  --json` is ok; the gateway log has no `Unknown agent id` and no missing-token line for any seat.
- Workspace (name-only listings): `workspace/<new>/` holds the pack files, `ENVIRONMENT.md`,
  `USER.md`, `memory/` (with `legacy-<old>.md`) and `legacy-<old>/`, and no `BOOTSTRAP.md` and no
  `skills/`; `legacy-<old>/` holds the charter files, `README.md`, `.carry-manifest.json` and
  `workshop-skills/`; `workspace/engineering/` is seeded without `BOOTSTRAP.md`; `workspace/<old>/`
  and `runtime/agents/<old>/` still exist. A carry dry-run shows only `keep` or `adopt`.
- The seat: `main` reaches it with `sessions_send` and it answers under the new name, knows which seat
  it is and can say what `legacy-<old>/` and `memory/legacy-<old>.md` are. A `sessions_send` to `<old>`
  now fails, as expected.
- Attribution: the Control API audit shows `hub-agent:<new>` for the seat's own calls (for example a
  non-approving review decision); the built-in reviewer's verdicts carry its own persona label
  (`controlApi.reviewer.persona`), not the seat's.

### Rollback by stage

| Stage (roster) | Steps |
|---|---|
| Before step 3: only the fleet PR is live (old count, `<old>` present) | 1. Revert the fleet PR; the restored binding validates because `<old>` is still in the roster, and its token and bot secret versions are still enabled. 2. Once the pod is Ready, park the never-registered seeded workspaces: `carry-persona-state.sh <slug> --park <new>` and `--park engineering`, dry-run then `--apply`. Park renames `workspace/<id>` to `workspace/.parked-<id>-<ts>` (never deletes) so that a later forward attempt re-seeds from the pack, and refuses while the overlay roster or the live roster names the id or `runtime/agents/<id>` exists |
| After step 3, before step 5 (one less) | 0. A carry dry-run must not exit 6 (lock held); if it does, clear the lock first (below the table). 1. Directive merge `{<old>: {name: ...}}`, wait for `reloaded === true`; it is valid under the new fleet values because no binding names `<old>`. 2. Revert the fleet PR; wait for Ready and `config validate` ok. 3. Park `<new>` and `engineering`; park also moves the carried files aside, since they live under `workspace/<new>/` |
| After step 5 (full pack count) | In this order: 1. one directive remove `{engineering, <new>}`; 2. merge `{<old>}`; 3. revert the fleet PR and wait for Ready and `config validate` ok; 4. point re-pointed cron jobs back to `<old>`. Merging `<old>` first is refused (`would be N+1`), and reverting first renders a binding for `<old>` while it is absent, which the gateway refuses at config load. The new seat's state from the meantime (`workspace/<new>/`, `runtime/agents/<new>/`, its sessions) is abandoned in place, not undone; park refuses here because the seat was registered |
| After the rollback window is closed (old token revoked, secret versions disabled, chat bot deactivated) | Forward-fix only: a revert would reference disabled secrets and keep every persona in `CreateContainerConfigError`. A revert first needs the old token re-minted with the same scopes, a version of its chat bot token re-enabled and the bot reactivated, confirmed from secret metadata, and then the "after step 5" order |

If park refuses because a carry lock is held (exit 6: a carry killed after it took its lock), first run
the carry with `--apply --break-stale-lock` once the lock is older than one hour, which completes the
carry and removes the lock, then park. The carry refuses while `<old>` is in the roster, so in the
"after step 3, before step 5" stage this happens before the rollback's merge of `<old>` (step 0 there).

If re-adding `<old>` does not reattach its store (the agent is degraded or its sessions are missing):
restore the step 2 backup with `openclaw backup sqlite restore` to a fresh target, or, failing that,
extract `runtime/agents/<old>/` from a disk created from the step 0 snapshot through a temporary
read-only mount (break-glass, ticketed). Treat the hot-remove and re-add leg as unverified unless it
was exercised on the pinned gateway image.

The Control API side reverts with the fleet PR (the built-in reviewer's persona label returns to its
old value). Reviews posted in between keep their audit actors. The new seats' tokens can stay unused
or be revoked.

### Known gaps

- No review wake: RS21-RS23 are not built, so nothing pushes a pending review into the reviewer
  seat's session. The built-in LiteLLM reviewer keeps posting the automatic verdicts; the seat reads
  and decides reviews with its own token when it is handed the work (`sessions_send`).
- The Planka persona header is not bound to the calling agent: every agent can reach every
  `planka-<persona>` client, so a card comment by the reviewer's Planka user does not prove that the
  reviewer seat wrote it. Planka authorship is no evidence of who decided, and no code may trust a card
  verdict for a merge until `X-Axle-Persona` is bound to the calling agent id (RS31 follow-up).
- The old seat's chat history, sessions, transcripts and standing intents stay in its retained store;
  OpenClaw 2026.9.5 cannot move them to another agent id.
