# GitHub governance setup

This runbook explains how an organization owner bootstraps GitHub Teams, sandbox Environment Protection Rules, the default-branch ruleset, and the repository label catalog using [`tools/maintainers/configure-github-governance.sh`](../../tools/maintainers/configure-github-governance.sh).

This page does not name a deployment, a tenant, or a person. Use your organization's real slugs and repository name in place of `example-org` and `example-repo`. Repository-specific teams and merge policy live in [MAINTAINER.md](../../MAINTAINER.md).

## Prerequisites

- GitHub organization owner and repository administrator permissions on `example-org/example-repo`.
- [`gh`](https://cli.github.com/) authenticated with scopes that can manage organization teams (`admin:org`) and repository settings, environments, rulesets, and labels (`repo`). Confirm with `gh auth status`; if `admin:org` is missing, run `gh auth refresh -h github.com -s admin:org`.
- `python3` available on `PATH` (uses the Python standard library only).
- A clean checkout of the repository so `--labels-file` reads the current [`.github/labels.yml`](../../.github/labels.yml).

## What the bootstrap configures

The script is idempotent and runs four steps through `gh api`:

1. **Organization teams (`privacy: closed`):** Ensures the maintainers team (`--maintainers-team`, default `org-maintainers`) and the Core / Security Owners team (`--owners-team`, default `core-owners`) exist under `/orgs/<org>/teams`, and resolves the maintainers team's numeric ID.
2. **Sandbox Environment Protection:** Before the maintainers team is set as a required reviewer, checks `GET /orgs/<org>/teams/<slug>/repos/<org>/<repo>` with `Accept: application/vnd.github.v3.repository+json`. The default GitHub media type answers that check with 204 and an empty body when the team has access; an empty body is treated as access and is not parsed as JSON. Any other failed read, including 403, stops the script in dry-run and in `--apply`. GitHub drops an environment reviewer whose team cannot read the repository and leaves the required-reviewers list empty. When the team is not on the repository, the script grants `{"permission": "pull"}`. When the team is already on the repository without `pull`, the script stops instead of replacing that role. A team that already has `pull` or a higher role is left as it is. Then configures `/repos/<org>/<repo>/environments/<sandbox-env>` (default `sandbox-verify`) with the maintainers team as required reviewer and `deployment_branch_policy` set to custom branch policies (`protected_branches: false`, `custom_branch_policies: true`), and idempotently adds the allowed branch pattern (`--sandbox-branch-pattern`, default `*`, covering same-repo PR branches while forks stay blocked by workflow head-repo checks and required maintainer reviewers).
3. **Default-branch ruleset (`axle-main-governance`):** Creates or updates the active ruleset targeting `~DEFAULT_BRANCH` with:
   - `bypass_actors`: defaults to Repository Admins (`actor_type: "RepositoryRole"`, `actor_id: 5`, `bypass_mode: "pull_request"`) so a solo human owner is not deadlocked on their own Red PRs (since GitHub forbids authors from approving their own PRs), while granting **zero** bypass to bots or apps. Once at least two human owners are in `--owners-team`, re-run with `--no-admin-bypass` to set `bypass_actors: []`.
   - Branch `deletion` and `non_fast_forward` protection.
   - `required_linear_history`: merge commits cannot land on the default branch. The queue's squash method satisfies this rule. Turning off merge commits in the repository is a separate setting the owner changes; see [Repository settings the owner changes](#repository-settings-the-owner-changes).
   - `pull_request`: `required_approving_review_count: 0` (configurable via `--required-approvals <N>`), `dismiss_stale_reviews_on_push: true`, `require_code_owner_review: true`, `require_last_push_approval: false`. Setting `required_approving_review_count: 0` alongside `require_code_owner_review: true` enforces Code Owner GitHub approvals on Red (TCB) paths while letting Green and Yellow PRs proceed via required status checks (`ci required`, `DCO sign-off`, and optional `axle/independent-review`) without deadlocking Green PRs that do not receive human GitHub approvals.
   - `required_status_checks`: `strict_required_status_checks_policy: true`. Each check is pinned with `integration_id`, so a status of the same name from any other app or user does not satisfy it ([ruleset status checks](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets#require-status-checks-to-pass-before-merging)).
     - `ci required` and `DCO sign-off` are pinned to the GitHub Actions app, integration id `15368`.
     - `axle/independent-review` is included only with `--require-independent-review`, and it is pinned to `--independent-review-integration-id` (the reviewer App that posts that status). Do not pin that status to `15368`. GitHub Actions does not write it, so that pin would block every pull request.
   - `merge_queue`: `merge_method: "SQUASH"`, `grouping_strategy: "ALLGREEN"`, `check_response_timeout_minutes: 60`.

### DCO on the merge queue

`DCO sign-off` stays the job in [`.github/workflows/dco.yml`](../../.github/workflows/dco.yml). That workflow runs on `pull_request` and on `merge_group`. The ruleset requires the check, pinned to GitHub Actions (`15368`).

On `pull_request`, [`ci/dco_check.py`](../../ci/dco_check.py) checks the pull request's own commits. `dco.yml` checks out the full history, its token is read-only (`contents: read` and `pull-requests: read`), and it runs on draft pull requests. The `ci required` job in [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) aggregates the other gates, skips drafts, and its Python job runs the DCO unit tests on a shallow checkout.

On `merge_group`, the job does not sign off the queue squash. That squash is authored as the GitHub noreply identity of the person who opened the pull request, so a `Signed-off-by` line from the pull request's commits does not match it, and a pull request whose own commits came from an exempt author has no sign-off on the squash at all. The job reads `merge_group.head_ref` (`gh-readonly-queue/<base>/pr-<n>-<sha>`, with one `pr-<n>-<sha>` segment per queued pull request), loads each pull request's commits with the read-only token, and runs the same per-commit check. The queue check uses the pull request's current commits, and GitHub drops a pull request from the queue when new commits are pushed. The `<sha>` in `pr-<n>-<sha>` is the queue base, not the pull request head, so it is not compared. The commits list returns at most 250 commits, so the job reads the pull request's commit count and fails when that count is over 250 or differs from the commits it read. A ref that is not that shape, or a pull request that cannot be read, fails the check. [GitHub's merge queue docs](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue) say a required check must be reported on the `merge_group` commit or the queue fails the merge because the check never arrives.

### A BEHIND pull request and `strict_required_status_checks_policy`

The ruleset keeps `strict_required_status_checks_policy: true` next to the merge queue. That is the ruleset form of "Require branches to be up to date before merging."

[GitHub's merge queue documentation](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue) says the queue provides the same benefit as that setting, and that it does not require a pull request author to update their pull request branch and wait for status checks to finish before trying to merge. After the required checks pass, someone with write access adds the pull request to the queue. The queue then runs those checks on a temporary commit that includes the latest target branch and any pull requests already queued. [Merging a pull request with a merge queue](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/incorporating-changes-from-a-pull-request/merging-a-pull-request-with-a-merge-queue) says "Merge when ready" can be used before every requirement has passed; GitHub adds the pull request to the queue when the requirements are met.

[Available rules for rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets) describes the strict status-check rule as: the topic branch must be up to date with the base branch before merging. The [rules REST schema](https://docs.github.com/en/rest/repos/rules) describes `strict_required_status_checks_policy` as whether pull requests targeting a matching branch must be tested with the latest code, and it allows that parameter beside a `merge_queue` rule. Neither page says the strict policy refuses a pull request whose merge state is `BEHIND` at the moment it is queued, and neither page describes a conflict that would make the ruleset API reject the combination.

Read together, the queue is the test against the latest code. A green pull request that has fallen behind the default branch (the race in issue 1877) can be queued. The queue's temporary commit is what the required checks run on. The script therefore leaves `strict_required_status_checks_policy` set to `true`. A merge that the queue does not build still has to be tested with the latest code.

### Repository settings the owner changes

`required_linear_history` rejects a merge commit pushed to the default branch. [GitHub's ruleset docs](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets#require-linear-history) say the repository must allow squash merging or rebase merging before that rule can be enforced. The queue uses squash, so squash merging stays allowed.

Turning off merge commits is a repository setting the owner changes. In **Settings -> General -> Pull Requests**, clear **Allow merge commits**. This script does not call the repository settings API. The ruleset's default admin bypass is `pull_request` mode, so an admin can merge a pull request past the ruleset, including past `required_linear_history` and the merge queue. Clearing **Allow merge commits** is what removes merge commit from the merge box for that path. Leave **Allow squash merging** on.
4. **Label catalog sync:** Parses [`.github/labels.yml`](../../.github/labels.yml) and creates or updates every real catalog label via `POST` / `PATCH`. The `maintainer:name` claim prefix placeholder is intentionally skipped so it is never created as a live label.

### Advisory hub reviewer on `tier:green` and `tier:yellow`

On pull requests in the main axle repository, the hub reviewer is advisory for `tier:green` and `tier:yellow`: findings that would request changes are posted as comment reviews. It remains blocking (`REQUEST_CHANGES`) for `tier:red` and unlabeled pull requests.

## Step 1: Preview the plan (`--dry-run`)

The script defaults to `--dry-run` and performs **zero** mutating (`POST`, `PUT`, `PATCH`, `DELETE`) API calls. Run it first and inspect every planned endpoint and JSON payload:

```bash
tools/maintainers/configure-github-governance.sh \
  --org example-org \
  --repo example-repo \
  --maintainers-team org-maintainers \
  --owners-team core-owners \
  --sandbox-env sandbox-verify
```

Review the printed output carefully:

- Confirm the target organization, repository, team slugs, sandbox environment name, and `--sandbox-branch-pattern` match your operating manual.
- Confirm no `[warn]` about missing `admin:org` scope is printed.
- Confirm `bypass_actors` grants `pull_request` bypass only to Repository Admins (or `[]` when `--no-admin-bypass` is set).
- Confirm `required_status_checks` lists `ci required` and `DCO sign-off`, each with `"integration_id": 15368`, and `strict_required_status_checks_policy` is `true`.
- Confirm the rules include `required_linear_history`.
- Confirm the plan grants the maintainers team `{"permission": "pull"}` when that team is not already on the repository. GitHub drops an environment reviewer without read access.
- Confirm `maintainer:name` is reported as skipped while all real labels from [`.github/labels.yml`](../../.github/labels.yml) appear in the plan.

## Step 2: Apply the configuration (`--apply`)

Once the dry-run plan looks right, pass `--apply` explicitly to execute the mutations:

```bash
tools/maintainers/configure-github-governance.sh \
  --org example-org \
  --repo example-repo \
  --maintainers-team org-maintainers \
  --owners-team core-owners \
  --sandbox-env sandbox-verify \
  --apply
```

Re-running the same command later is safe: existing teams are reused, an existing `axle-main-governance` ruleset is updated in place via `PUT`, and existing labels are reconciled via `PATCH`.

### Enabling `axle/independent-review` on the ruleset

Because the ruleset also enables a merge queue (`check_response_timeout_minutes: 60`), GitHub requires `axle/independent-review` on every merge group's temporary commit (`gh-readonly-queue/<base>/pr-<n>-<sha>`), not only on the pull request head. If the reviewer App reports only on pull request heads, every queued pull request waits 60 minutes and leaves the queue unmerged.

**Precondition before `--apply`:** confirm the Control API is reporting `axle/independent-review` on `gh-readonly-queue/*` group commits for the target repository:

- `REVIEW_REQUIRE_VERIFIED=true` is enabled in the Control API, a dedicated reviewer GitHub App (`REVIEWER_GITHUB_APP_*`) is configured (the Control API never posts this status with the fleet App), and the repository is included in the review sweep (`sweepRepos`, populated from the runner `allowedRepos` list).
- During each sweep poll, `Reviews.sweepMergeQueueStatuses` lists active `gh-readonly-queue/*` refs and posts `axle/independent-review` on the group head sha as `success` only when every pull request in the group carries a latest `success` status for that context created by the reviewer App on its current head sha; otherwise it posts `failure` (for `failure`/`error`/missing PR) or `pending` (for `pending`, missing status, or a status from another creator).
- Verify on a real queued pull request before enabling the required check on the ruleset:

```bash
GROUP_SHA="$(gh api repos/example-org/example-repo/git/matching-refs/heads/gh-readonly-queue/ --jq '.[0].object.sha')"
gh api "repos/example-org/example-repo/commits/${GROUP_SHA}/statuses" \
  --jq '.[] | select(.context=="axle/independent-review") | {state, creator: .creator.login}'
```

Confirm that an entry appears with `creator` matching the reviewer App login (the integration id you pass to `--independent-review-integration-id`) before running `--apply`.

Once that precondition holds and the independent cross-model reviewer is actively posting `axle/independent-review` commit statuses (see [Software Factory for platform maintenance](software-factory-maintenance.md)), re-run the script with `--require-independent-review` and that App's integration id (dry-run first, then `--apply`). The id is the GitHub App that writes the status. Passing `15368` would pin the check to GitHub Actions, which does not write it.

```bash
tools/maintainers/configure-github-governance.sh \
  --org example-org \
  --repo example-repo \
  --maintainers-team org-maintainers \
  --owners-team core-owners \
  --sandbox-env sandbox-verify \
  --require-independent-review \
  --independent-review-integration-id "$REVIEWER_APP_INTEGRATION_ID" \
  --apply
```

## Step 3: Populate teams and configure environment policies

After `--apply` completes:

1. Add trusted maintainers to `@example-org/org-maintainers` and designated Core / Security Owners (at least two humans where possible) to `@example-org/core-owners` in GitHub organization settings.
2. Grant each team the minimum repository access required for its role (write/maintain for review and merge-queue participation; admin only for Core Owners).
3. In the repository's **Settings -> Environments -> `<sandbox-env>`** page, add the custom deployment branch policy matching your non-fork workflow branches and set any environment-scoped OIDC variables required by your sandbox workflow.

## Step 4: Migrate `.github/CODEOWNERS` to the owners team

Before the owners team exists, [`.github/CODEOWNERS`](../../.github/CODEOWNERS) may reference a single owner's personal GitHub handle on Red Trusted Computing Base (TCB) paths. Once `@example-org/core-owners` exists and has active members with repository access:

1. Open a pull request updating the owner handle in [`.github/CODEOWNERS`](../../.github/CODEOWNERS) to `@example-org/core-owners`.
2. Confirm GitHub validates the `CODEOWNERS` file with no syntax or team-permission warnings.
3. Have a Core Owner review and merge the pull request (paths under `.github/` are Red).

## Step 5: Verify live enforcement

1. Check the ruleset in **Settings -> Rules -> Rulesets** and confirm `axle-main-governance` is **Active** on the default branch, Merge Queue is enabled, `ci required` and `DCO sign-off` are required from GitHub Actions, linear history is required, and `Require review from Code Owners` is enabled. Confirm **Allow merge commits** is off and **Allow squash merging** is on, which are repository settings this script does not change.
2. Check **Settings -> Environments** and confirm `<sandbox-env>` requires approval from `@example-org/org-maintainers`.
3. Check **Issues -> Labels** and confirm the catalog labels from [`.github/labels.yml`](../../.github/labels.yml) are present and `maintainer:name` was not created.
