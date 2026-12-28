# Release, chart adoption, and Merge Queue playbook

This skill documents the practical GitHub CLI, Merge Queue, container build, and chart-adoption mechanics that every maintainer assistant needs when shipping changes from `brightwire-ai/axle` to a testbed fleet.

Shared merge authority and tier rules stay in [policy.md](policy.md), [`.github/tier-rules.yml`](../../.github/tier-rules.yml), and [software-factory-maintenance.md](software-factory-maintenance.md). This page names no tenant, customer hostname, project ID, or secret.

## 1. Pull request evidence and GitHub CLI habits

- **PR body sections (`sf-evidence` gate):** Every pull request must include `## What changed for users` and `## Verification evidence` (`Repro / test:`, `VERIFY:`, `Blast radius:`) matching [`.github/pull_request_template.md`](../../.github/pull_request_template.md).
- **DCO sign-off:** Sign off every non-merge commit (`git commit -s`) with a matching `Signed-off-by:` trailer, including fixup commits on another contributor's PR.
- **Watching CI checks cleanly:** Tokens without `checks:read` receive HTTP `403` (`Resource not accessible by integration`) from `gh pr checks` and `/commits/<sha>/check-runs`. Watch workflow runs directly instead:
  ```bash
  gh run list --branch <branch> --limit 10 --json databaseId,workflowName,status,conclusion,headSha
  gh run watch <run-id> --exit-status
  ```
- **Inspecting PR merge state:** Use valid `gh pr view` JSON fields (`state,mergeCommit,mergedAt,mergeStateStatus`), not nonexistent GraphQL shortcuts such as `isInMergeQueue`.

## 2. Merge Queue conventions on `main`

- **Never merge `main` into a PR branch to stay current.** The GitHub Merge Queue tests the PR on top of `main`. Rebase only when there is an actual conflict.
- **Never pass `--delete-branch` (`-d`) when enqueueing.** When a Merge Queue is enabled on `main`, `gh pr merge <PR> --squash --delete-branch` fails immediately. Authorized mergers enqueue with:
  ```bash
  gh pr merge <PR> --squash
  ```
- **Verify `merge_group` completion:** After enqueueing, watch the `merge_group` workflow runs (`gh run list --event merge_group --limit 5`) and confirm `gh pr view <PR> --json state,mergeCommit` transitions to `MERGED` before starting release adoption.

## 3. Image builds and `extraPaths` triggers

- **Per-service build manifests (`services/*/build.yaml`):** `.github/workflows/build-images.yml` decides which container images to rebuild based on each service's directory plus `extraPaths` in its `build.yaml`.
- **Docs-only PRs skip `publish-charts` and service rebuilds** unless the modified path is listed in a service's `extraPaths`.
  - When updating files baked into an image (for example, `docs/maintainers/agents/**` or shared maintainer docs baked into `services/control-api/Dockerfile`), confirm those paths are listed in `services/control-api/build.yaml` `extraPaths` so live MCP `agent_profile` endpoints receive the updated SHA-256 digests on the next release.
- **Record exact artifacts after merge:** Before the testbed Hub Admin Agent adopts a build (per [policy.md#testbed-verify](policy.md#testbed-verify)), capture the published `0.0.0-dev.<UTC>` version and signed image `DIST_DIGEST`s from the post-merge `build-images` and `publish-charts` runs on `main` for the `verify:testbed` handoff comment.

## 4. Chart-first adoption and fleet generator hygiene

- **Pin the updated chart before flipping new `values.yaml` flags.** Argo CD validates `hub/values.yaml` against `charts/axle-hub/values.schema.json`. Adding a newly introduced key to a fleet repository before adopting the chart version that declares it in `values.schema.json` causes an Argo CD schema sync failure.
  1. Ship the chart + schema + service change in `axle` and wait for `publish-charts` and `build-images` on `main`.
  2. The testbed Hub Admin Agent adopts the new release (`adopt-release.yml`) on the testbed fleet so the pinned chart version includes the new schema keys (general maintainers do not run live adoption).
  3. Enable the opt-in flags in the testbed fleet's `hub/values.yaml` in a separate, revertible PR.
- **Verify `tools/fleet/new-fleet.py` preservation.** Release adoption (`adopt-release.yml`) updates image digests and chart versions in place, preserving custom keys such as `controlApi.repos.workflowAllowlist`. Whenever adding a new field inside the generated install block of `hub/values.yaml`, verify whether `tools/fleet/new-fleet.py` emits or preserves it so a future fleet re-render does not silently drop testbed settings.
