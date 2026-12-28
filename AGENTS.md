# Axle

Axle is the platform repository. Core code does not name a tenant. Tenant slugs, tenant hostnames, and customer project ids live only in the fleet repositories. Docs use placeholders such as `example.com`. The layering check (`make lint`, and the `layering` CI job) fails when those identifiers appear in core.

A person or an assistant that maintains this repository reads [docs/maintainers/README.md](docs/maintainers/README.md) at the start of each run, then [MAINTAINER.md](MAINTAINER.md). This file remains the playbook for a change to the repository.

## Before a pull request

Run `make lint test`. `make lint` is blocking in CI. `make test` runs `test-charts`, `test-services`, and `test-python`. A package with its own test command uses that command for the change.

## Changes

- Ship a test with every fix. Write the failing repro first, then the fix.
- Keep each pull request small and focused on one change.
- Delete dead code before adding a replacement.
- Never commit secrets, tokens, keys, or credentials.
- Sign off every commit: `git commit -s`. The required `DCO sign-off` check fails any non-merge commit whose author is a person and that has no matching `Signed-off-by` (see [CONTRIBUTING.md](CONTRIBUTING.md)). This holds for an agent that commits under a person's Git identity, and for a fixup commit added to someone else's pull request.
- Do not merge `main` into a pull request branch to bring it up to date. The merge queue tests the pull request on top of `main`. Rebase only when the branch has a conflict.

## Playbooks

### Bug fix

1. Add a repro test that fails on the current code.
2. Fix the cause with the smallest change that makes the repro pass.
3. Re-run the repro and `make lint test`.

### Refactor

1. Delete the dead path before adding a new shape.
2. Keep the existing tests green. A behavior change is a separate bug fix.
3. If the result is not clearer, revert the refactor.

### Review

Before marking a pull request ready, review the diff as an adversary. Check for a broken caller, a missing test, a tenant identifier in core, and a committed secret. Fix what that review finds before marking the pull request ready.

### Runtime verify

1. Exercise the changed behavior in the real runtime or local test harness, not only by static inspection.
2. Prove every exit criterion or VERIFY check and record the exact commands and outcomes.
3. Stop every spawned process and remove every temporary file or directory before exiting.

### Interrogate

1. Question every assumption in the diff: empty, malformed, oversized, or concurrent inputs, and partial failures.
2. Check failure modes and invariants: defaults stay off when flagged, errors fail closed, and no secret or tenant identifier leaks.
3. Fix each real defect found before accepting the diff; cite the file, line, or command for any remaining risk.

### Blast radius

1. Search for callers, schemas, charts, workflows, and consumers outside the modified files.
2. Confirm every downstream caller and contract still passes with the new behavior or signature.
3. Keep unrelated callers intact or update them in the same focused change with test coverage.

### Handoff note

When stopping or checkpointing before a task is merged, leave a bounded summary covering:

1. What is verified, with the exact commands run and pass/fail counts.
2. What failed, is blocked, or remains to be done.
3. The exact files and tests touched on the branch.
4. The next concrete step to resume cleanly.
