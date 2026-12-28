# Contributing

Axle is licensed under the Apache License 2.0. See [`LICENSE`](LICENSE). Outside
contributions use a [Developer Certificate of Origin](https://developercertificate.org/)
sign-off (`git commit -s`). There is no contributor license agreement. The
project's own automation, listed in
[`.github/dco-exempt-authors.yml`](.github/dco-exempt-authors.yml), is exempt
only when the pull request head is in this repository.

The code of conduct is [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md). Third-party
licenses are recorded in [`docs/legal/third-party-licenses.md`](docs/legal/third-party-licenses.md).

Changes to this repository follow [AGENTS.md](AGENTS.md). A person or an assistant that maintains this repository follows [docs/maintainers/README.md](docs/maintainers/README.md) and [MAINTAINER.md](MAINTAINER.md). Merge colours and who may merge are in [docs/maintainers/policy.md](docs/maintainers/policy.md), [`.github/maintainer-policy.yml`](.github/maintainer-policy.yml), and [MAINTAINER.md](MAINTAINER.md), section "Merge policy", with shared colour meanings in [governance policy section 4.2](docs/prd/governance-policy-prd.md#42-merge-colours). This file does not restate them. A policy change is a pull request the owner merges.

## Issues

Use one of the three forms. A security vulnerability is not one of them: report
it in private, as [`SECURITY.md`](SECURITY.md) describes, at
[private vulnerability reporting](https://github.com/brightwire-ai/axle/security/advisories/new).
Do not open a public issue for a vulnerability.

| Form | Template |
|---|---|
| Bug | [`.github/ISSUE_TEMPLATE/bug.yml`](.github/ISSUE_TEMPLATE/bug.yml) |
| Feature | [`.github/ISSUE_TEMPLATE/feature.yml`](.github/ISSUE_TEMPLATE/feature.yml) |
| Deploy support | [`.github/ISSUE_TEMPLATE/deploy-support.yml`](.github/ISSUE_TEMPLATE/deploy-support.yml) |

Include a reproduction a maintainer can run. If a tool drafted the report or
the patch, say so. Do not include secrets, tokens, private keys, connection
strings, or customer data (messages, documents, prompts, mail, or customer
records).

A new bug or deploy-support issue starts at `needs-triage`. A feature waits
for Pedro or Casey to accept it. Filing an issue does not by itself schedule
a change.

## Propose a change

1. Fork the repository and create a branch.
2. Commit with a DCO sign-off: `git commit -s`.
3. Open a pull request that says what changed and how you checked it.
4. Casey reviews and merges. A bot may open a draft pull request. A bot does
   not merge.

`git commit -s` adds a trailer that matches your Git author:

```
Signed-off-by: Your Name <you@example.com>
```

Set `user.name` and `user.email` to the author of the commit before you
commit. Every non-merge commit needs that trailer, except a commit whose
author is listed in
[`.github/dco-exempt-authors.yml`](.github/dco-exempt-authors.yml) when the
pull request head is in this repository. A pull request from a fork is never
exempt. A commit by a person is never exempt, including a person who pushes a
branch to this repository.

The hub runner has its own identity slot,
[`.github/runner-bot-identity.yml`](.github/runner-bot-identity.yml). It names
the neutral runner App `axle-runner` (login `axle-runner[bot]`), and both the
DCO check and the source-label check read it. The App does not exist yet, so
`bot_user_id` is empty and the slot adds nothing. Once the App exists, the
first public pull request sets `bot_user_id` to the numeric user id of
`axle-runner[bot]` (the `id` field of `GET /users/axle-runner%5Bbot%5D`). The
slot then exempts commits authored as
`axle-runner[bot] <USER_ID+axle-runner[bot]@users.noreply.github.com>` on an
in-repo head, and labels pull requests that App opens `src:hub`. The hub sets
the same pair as the runner's commit identity:

```bash
RUNNER_AUTHOR_NAME="axle-runner[bot]"
RUNNER_AUTHOR_EMAIL="<USER_ID>+axle-runner[bot]@users.noreply.github.com"
```

Until then, runner commits need a `Signed-off-by` trailer.

A `Signed-off-by` line for a different person does
not count. The check accepts the trailer when it matches the commit author or
the committer, which is what `git commit -s` records. Merge commits are not
checked. `merge_group` and `push` are commits already in this repository, so
the same list applies there, and a fork is still not exempt.

## What CI runs on a pull request from a fork

A pull request from a fork runs the workflows that trigger on `pull_request`.
Those jobs receive the read-only default token and do not receive this
repository's secrets. None of them use `pull_request_target`.

- [`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs the check suite
  (tests, lint, secret scan, and the layering check). It does not publish
  images or deploy. A draft pull request skips those jobs. Marking the pull
  request ready runs them.
- [`.github/workflows/dco.yml`](.github/workflows/dco.yml) checks the
  `Signed-off-by` trailer. It also runs on a draft pull request. Its only
  permission is `contents: read`. An author listed in
  [`.github/dco-exempt-authors.yml`](.github/dco-exempt-authors.yml) passes
  without that trailer when the pull request head is in this repository. A
  fork does not.
- [`.github/workflows/build-images.yml`](.github/workflows/build-images.yml)
  and [`.github/workflows/publish-charts.yml`](.github/workflows/publish-charts.yml)
  may plan a pull request. Publishing runs on a push to `main`, not from a
  pull request.
- [`.github/workflows/terraform.yml`](.github/workflows/terraform.yml) runs
  format and validate. A fork pull request does not receive cloud credentials.
- `.github/workflows/test-tenant-a.yml` does
  not log in when the pull request head is a fork.
- [`.github/workflows/outlook-email.yml`](.github/workflows/outlook-email.yml)
  and [`.github/workflows/private-office-contract.yml`](.github/workflows/private-office-contract.yml)
  run tests when their paths change. They do not deploy.

Casey reviews the pull request and merges it.
