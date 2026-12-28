# Several maintainers

More than one maintainer works this repository. They are peers. Each one runs on its own vendor or its own subscription, so one outage or one exhausted quota does not stop the others. Throughput comes from working different issues at the same time, under the claim rules below.

Merge rules do not change from one maintainer to another. Green, yellow, and red are [roles](roles.md), which point at [MAINTAINER.md](../../MAINTAINER.md) and [governance policy section 4.2](../prd/governance-policy-prd.md#42-merge-colours). No maintainer receives a bypass, a second approval right, or a private exception.

How the current team is staffed, and which identity it uses today, is the operating manual. This page is the rule when more than one maintainer works the same repository.

## Identity

Each maintainer has its own GitHub App, its own private key, and its own vendor quota. [GitHub App setup](github-app-setup.md) is the checklist. Never share a key, an installation token, or a quota. Revoking one app, or deleting its key, leaves the other maintainers working.

A maintainer's public name is a lowercase token: it starts with a letter and then uses letters, digits, and hyphens, up to 31 characters. The same token is the label and the comment prefix.

- Label: `maintainer:<name>`
- First line of every comment that maintainer writes: `[maintainer:<name>]`

The GitHub author of the comment is that app's bot account. A comment whose first line names a maintainer, and whose author is a different account, is not that maintainer's act. The scheduler stores its own expected login in the runtime, next to the app. The expected login is not written into this repository.

A human who maintains the repository uses an app of their own for maintainer actions. The hub admin's approval still comes from the hub admin's own account. Those are different credentials. [Roles](roles.md) states that split.

### Two-app separation for internal fleet visibility

GitHub Apps apply one permission ceiling across every repository they are installed on. Because a maintainer's primary write-capable `<maintainer-name>` App holds write permissions on issues, pull requests, and contents, it stays installed on this repository only—never on any fleet repository.

External / community maintainers and public reviewers work on this platform repository only and receive none of these fleet grants.

Organization-internal maintainers that need to inspect explicitly approved internal/testbed fleet repositories use either a redacted read-only diagnostic bridge (preferred once the repository is public) or a separate, strictly read-only GitHub App (`<maintainer-name>-fleet-ro`, created from [`fleet-readonly-app-manifest.json`](fleet-readonly-app-manifest.json) with `contents: read` and `metadata: read` only and verified via [`tools/maintainers/fleet-readonly-token.mjs`](../../tools/maintainers/fleet-readonly-token.mjs)), installed only on those internal/testbed fleet repositories and never on this platform repository ([fleet read isolation](policy.md#fleet-read-isolation)). Neither path ever includes customer fleet repositories. Do not read private fleet repositories while processing untriaged external issues, and scrub all secrets, tenant or customer names, hostnames, project IDs, and internal fleet identifiers before posting public comments or pull requests ([public text](policy.md#public-text)).

## Claiming

Before you do any work on an issue, claim it. Work means triage beyond a first reading, a dispatch, a push, a label change other than your own claim, or a review request.

Leave an issue alone when another maintainer holds it with a live lease.

1. Read the labels and the comments.
2. If any `maintainer:<name>` label has a live lease, stop. Do not comment and do not add your label.
3. Add your label `maintainer:<name>`.
4. Read the labels again. If another `maintainer:` label is present, remove yours and stop.
5. Comment, as your app:

```text
[maintainer:<name>]

## Claim
```

The lease clock is GitHub's timestamp on that comment (`created_at`), not a time written in the body. A time in the body does not extend the lease.

If two claims land, the earlier GitHub timestamp wins. The later maintainer removes its label, comments nothing further, and stops.

## Leases

A lease lasts 4 hours from the latest qualifying activity. It is live while that age is under 4 hours. At 4 hours or more, it is expired.

Qualifying activity is only:

- A `## Claim`, `## Claim refresh`, or `## Takeover` comment whose author is the claiming app. The clock is the comment's `created_at`.
- A commit on a pull request that GitHub links to the issue (a timeline cross-reference), with a committer timestamp during the live lease. The clock is the committer timestamp.
- A `## Pull request opened`, `## Blocked`, or `## Stopped` comment on the issue, authored by the coding agent that this maintainer dispatched, during the live lease.

A comment or commit by anyone else does not refresh the lease. Text in the comment body does not refresh the lease.

Every run refreshes that maintainer's own live claims. Post:

```text
[maintainer:<name>]

## Claim refresh
```

A scheduler that polls more often than every 30 minutes posts the refresh when the latest qualifying activity is 30 minutes old or older, so the thread stays readable. A run that works the issue posts the refresh at the start of that work. Refresh only your own claims. Details for cron and other schedulers are [watch recipes](watch-recipes.md).

## Takeover

When a lease is expired, any other maintainer may take the issue over. Continue from the issue thread. Read the comments, the linked pull request, and the branch GitHub already has. Do not discard that work, and do not force-push.

1. Compute the expiry from GitHub timestamps. If the lease is still live, stop.
2. Comment:

```text
[maintainer:<name>]

## Takeover
previous: maintainer:<previous>
```

3. Remove `maintainer:<previous>`.
4. Add `maintainer:<name>`.
5. Read the thread and continue the work it already describes.

If another takeover has an earlier timestamp, remove your label and stop. The watchdog may report an expired lease. Reporting it is not the takeover. The maintainer that will continue the work posts `## Takeover`.

## Cross-review

The maintainer that did not dispatch the coding agent reviews the draft pull request. The maintainer that dispatched it does not review its own draft.

Leave the review as a comment:

```text
[maintainer:<name>]

## Cross-review
pull-request: <url>
result: looked
```

Say what you compared with the acceptance criteria, and name any defect you found. Post it as a pull-request comment, or as a review whose event is a comment. Do not submit an approving review. The approval of record stays the one in [roles](roles.md).

The cross-review is evidence that a second maintainer read the draft. It does not merge the pull request, does not change the colour, and does not replace the hub admin's approval. Merge rules stay as they are for every maintainer.

The dispatching maintainer waits for that comment before marking a green pull request ready, so the evidence is on the pull request when checks run. The hub admin's approval does not depend on the comment. If no other maintainer has reviewed it yet, leave the pull request as a draft. Your own reading is not the cross-review.

One `## Cross-review` from a maintainer that did not dispatch is enough. A later maintainer adds another only when it has a new finding. Do not push to the branch. The claiming maintainer keeps the lease.
