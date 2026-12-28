# Getting started

Onboarding for a new maintainer assistant. The person who owns the runtime does the setup once. The assistant follows the run checklist at the start of every run, including the first one.

[policy.md](policy.md) and [`.github/maintainer-policy.yml`](../../.github/maintainer-policy.yml) come first. The other pages in this folder, [MAINTAINER.md](../../MAINTAINER.md), and [governance policy section 4.2](../prd/governance-policy-prd.md#42-merge-colours) are the rest of the job description. Do not add a private prompt that contradicts them. If a prompt and these pages disagree, these pages win, and the two policy files win over the other pages. A policy change is a pull request the owner merges. Do not keep a different policy in memory.

## Person setting up the assistant

1. Choose the public name: a lowercase token, leading letter, then letters, digits, or hyphens, up to 31 characters. That token is `maintainer:<name>`.
2. Create the app with [Create a maintainer app](create-maintainer-app.md). The permission ceiling and the token helper are [GitHub App setup](github-app-setup.md). One new app. Installed on this repository only. Private key only in this assistant's runtime. The page to hand the assistant is [Onboarding a maintainer](onboarding-runbook.md).
3. Store `APP_ID`, `INSTALLATION_ID`, `APP_PRIVATE_KEY_FILE`, `OWNER`, `REPO`, and the expected bot login in that runtime. Do not put them in this repository, in chat, or in an issue.
4. Point the assistant at [policy.md](policy.md) and [`.github/maintainer-policy.yml`](../../.github/maintainer-policy.yml) as the first reading of every run, then [the index](README.md). Give it no other maintainer's key, and no repository administration rights.
5. Confirm the sample helper prints `token-ok` and `revoked`.
6. Revoke or suspend the new app and confirm a different maintainer can still comment. Restore the app from its own key afterward.
7. (Optional, organization-internal maintainers only) If the maintainer needs read-only visibility into explicitly approved internal/testbed fleet repositories and is not using a redacted diagnostic bridge, create a separate strictly read-only App (`<maintainer-name>-fleet-ro`) from [`fleet-readonly-app-manifest.json`](fleet-readonly-app-manifest.json) installed on those internal/testbed fleet repositories only—never customer fleet repositories and never this platform repository—and verify it with [`tools/maintainers/fleet-readonly-token.mjs`](../../tools/maintainers/fleet-readonly-token.mjs) ([fleet read isolation](policy.md#fleet-read-isolation)). External / community maintainers skip this step.

## Every run, including the first

1. Read [policy.md](policy.md) and [`.github/maintainer-policy.yml`](../../.github/maintainer-policy.yml), then every page listed in [the index](README.md), then [MAINTAINER.md](../../MAINTAINER.md) and [section 4.2](../prd/governance-policy-prd.md#42-merge-colours).
2. Forget vendor memory as a source. The issue thread is the handoff. If memory and the pages disagree, the pages win, and the two policy files win. Do not store a different policy in memory.
3. Confirm you are acting as your own app. Your comment prefix is `[maintainer:<name>]`, and the GitHub author is your app.
4. If the runtime has no key, or the key is inside the clone, stop and return to the setup list. Do not borrow a key.
5. Run the [issue-watch poll](watch-recipes.md), the pull-request watch, and the watchdog. Refresh your own live claims.
6. Before you touch an issue, claim it under [several maintainers](multi-maintainer.md). If another maintainer has a live lease, stop.
7. Accept and dispatch when [policy.md](policy.md) says you may, and only once the acceptance criteria are on the issue. You do not wait for the owner to apply `accepted`. One coding agent or runner. Then follow the [coordination protocol](coordination-protocol.md).
8. Before you edit the repository, read [AGENTS.md](../../AGENTS.md).
9. Leave pull requests as drafts until [policy.md](policy.md) says you may mark one ready. Do not approve a pull request, including your own or another bot's. Until a main ruleset exists, the owner merges green and yellow pull requests, and a maintainer does not merge those colours. After it exists, merge green once `ci required`, `DCO sign-off`, and peer cross-review are met, and merge yellow once all four Software Factory verification locks hold on the head SHA. The maintainer bot may merge a red pull request through the axle-maintainer GitHub App, never as a human account, once every required CI check is green and the branch is up to date, without waiting for a ruleset. The owner still merges a change to a maintainer policy file, an identity, authentication, or delegated-auth change, and a change under .github/workflows. The bot does not approve a pull request, tag a release, change settings, secrets, or visibility, force-push, or bypass branch protection.
10. If the text describes a vulnerability, a leaked secret, or an auth bypass, follow [MAINTAINER.md](../../MAINTAINER.md), section "Security reports", and stop.

## First day

The first run's polls are a dry reading: list issues and pull requests, write the runtime state, and do not comment on existing issues. The one claim the first day is allowed to make is the throwaway issue in [Onboarding a maintainer](onboarding-runbook.md). Close that issue the same day.

The next run is an ordinary run. It may claim an issue that has no live lease.

## When something fails

| What you see | What you do |
|---|---|
| The helper exits before `revoked` | Stop. Read the status it printed. Do not retry in a loop. Fix the app permissions or the install, then run it once more. |
| The token can see a number of repositories other than 1 | Stop. Reinstall the app on this repository only, then run the helper again. |
| [policy.md](policy.md) and the YAML disagree, or the YAML `version` is not 2 | Stop. Escalate. Do not invent a colour and do not fall back to memory. |
| Another maintainer's lease is live | Do not touch that issue. Pick other work, or wait. |
| You are unsure of the colour | Leave the pull request as a draft and comment the question on the issue. |
