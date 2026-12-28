# External Maintainers, Community Contributors & Token Donors

Welcome — thank you for contributing code, reviews, repros, or AI compute to Axle.

This guide defines the trust boundary, verification workflow, and highest-leverage ways external maintainers, community contributors, and external AI token donors can help improve `brightwire-ai/axle`. Shared governance rules live in [`policy.md`](policy.md), [`.github/maintainer-policy.yml`](../../.github/maintainer-policy.yml), [`roles.md`](roles.md), and [`AGENTS.md`](../../AGENTS.md).

## Trust Boundary (Zero-Secret, Platform-Only)

External maintainers and contributors operate **strictly on the public platform repository**:

- **Zero organization GitHub Apps, zero fleet repository access, zero cloud secrets, and zero `test:tenant-a` / sandbox OIDC access.**
- **No public Testbed MCP access.** Live testbed MCP endpoints (even read-only) are **not** exposed publicly because runtime logs, operational metadata, and diagnostic render endpoints create data-leakage, prompt-injection, and compute-abuse risks.
- **How you see live testbed results:** After a pull request merges to `main`, the Axle Maintenance Spoke confirms the signed `releases:main` manifest and queues `verify:testbed`, and the testbed Hub Admin Agent runs the queued `Validation Spec` and posts **sanitized, public `hub-verify` evidence** back onto the GitHub Issue.

## Workflow & Quality Bar

1. **Fork & DCO sign-off:** Work on a fork branch and sign off every commit (`git commit -s`). The required `DCO sign-off` check applies to all external contributions.
2. **Open a draft pull request** linked to the issue, quoting acceptance criteria, exact verification commands, and blast-radius notes.
3. **Zero-secret local verification:** Everything needed to verify a change runs locally without cloud credentials:
   - `make lint` (layering law, doc lint, policy lint, shellcheck, ruff, biome, actionlint, tflint)
   - `make test` (`test-oss`, `test-charts`, `test-services`, `test-python`)
   - `tools/ci/kind-smoke.sh` (ephemeral local `kind` cluster admission and chart smoke test)
4. **Never submit secrets or private data.** Security vulnerabilities go only through private vulnerability reporting ([`policy.md#vulnerability-reports`](policy.md#vulnerability-reports)) — never in public issues or PRs.
5. **Rebase cleanly on conflict:** Do not merge `main` into a PR branch; rebase or open a fresh signed-off branch if conflicts occur.
6. **Who merges:** External maintainers do not approve or merge pull requests. The [Axle Maintenance Spoke](spoke/README.md) (`main`) triages your contribution, runs cross-model verification and required CI, and merges accepted contributions.

## High-Leverage Work Menu (External AI Token Donors)

If you are donating AI tokens or compute to help Axle, look for issues labeled `good-for-external` or `help-wanted`. The highest-value contributions require **zero private context**:

1. **Independent PR Cross-Reviews (`## Cross-review`)**
   - Pick an open draft PR, run `make lint test` locally, apply the [`AGENTS.md`](../../AGENTS.md) **Review**, **Interrogate**, and **Blast radius** playbooks, and post a structured `## Cross-review` comment citing exact files and lines.
   - Using a diverse model family is especially valuable for catching edge cases and fail-closed gaps.
2. **Minimal Failing Repros & Bug Triage**
   - Turn vague bug reports into small, deterministic failing unit, chart, or Python tests (or clearly document why a report cannot be reproduced).
3. **Scoped Fixes, Tests, Docs & Community Modules**
   - Expand unit/Helm/`kind` test coverage, fix stale documentation or broken links, tighten CLI/schema validation, or build self-contained gateway plugins and spoke modules.
4. **Upstream & Industry Research Proposals (`research-proposal`)**
   - Run the exact same 5-part **"So What for Axle?"** rubric from [`spoke/researcher.md`](spoke/researcher.md) against any item in [`spoke/research-watchlist.yaml`](spoke/research-watchlist.yaml) (upstream module releases, architecture patterns, talks/transcripts) and post a `research-proposal` brief for `main` to review.

## What External Maintainers Do Not Do

- Do not expect merge rights, approval rights, label-management rights, or access to private deployments or Testbed MCP endpoints.
- Do not include tenant slugs, private hostnames, customer data, or credentials in issues, comments, or PRs.
- Do not widen a PR beyond the linked issue's acceptance criteria.
