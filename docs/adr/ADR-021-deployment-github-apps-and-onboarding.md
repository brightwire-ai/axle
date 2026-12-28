# ADR-021: Deployment GitHub Apps, canonical permission contract, and Enterprise IT onboarding

- **Status:** Accepted (2026-12-25; resolves `#2501` and reconciles `#1785` vs. `#1875`).
- **Companions:** [`schemas/github-deployment-apps.v1.json`](../../schemas/github-deployment-apps.v1.json), [`tools/customer/github-apps.py`](../../tools/customer/github-apps.py), [`docs/runbooks/azure-hub-install.md`](../runbooks/azure-hub-install.md) (§4.4), [`ADR-005`](ADR-005-repo-layout-and-gitops.md), [`ADR-010`](ADR-010-it-operator-principal.md).

---

## Context

Rollout and testbed verification surfaced two distinct problems across customer deployments and platform maintenance:

1. **Conflicting per-deployment App proposals (`#1785` vs. `#1875`):**
   - `#1785` proposed adding a **third** GitHub App per customer deployment for hub-admin assistant workflows.
   - `#1875` described collapsing to a **single** App per customer deployment with Control API downscoping tokens by policy.
   - Existing tooling (`tools/customer/github-apps.py`) provisioned **two** Apps (`argocd` fleet reader + `control-api` writer), and historically omitted `actions: write`, causing `adopt-release` workflow dispatches and run listings to fail with HTTP 403 until patched manually in GitHub.
2. **Setup friction, drift, and platform App sprawl:**
   - Creating or auditing Apps originally required an operator workstation with a repo clone, vault access, and `tailscale serve`, which creates friction for gated Enterprise IT teams.
   - Updating App permissions in GitHub is a two-step flow (edit App registration, then accept updated permissions on the installation and wait for cached installation tokens to expire). Existing installations can silently drift to `repository_selection: all` or miss `checks: read`, `statuses: read`, `actions: write`, or `issues: read`.
   - On the central platform org, multiple overlapping maintenance Apps accumulated over time (`axle-maintainer`, `axle-reviewer`, and legacy helper Apps), without a written boundary separating central platform maintenance from customer fleet deployments.

---

## Decision

### 1. Two-App per-deployment model (no third App, no PATs)

Every customer deployment keeps **exactly two** customer-owned GitHub Apps, resolving the `#1785` vs. `#1875` discrepancy:

| Logical App | Vault & secret prefix | Repository scope | Purpose |
| --- | --- | --- | --- |
| `argocd` | Admin vault (`admin--GITHUB-APP-*`) | `<org>/<fleet>` only | Read-only GitOps reconciliation (`contents: read`, `metadata: read`). |
| `control-api` | Platform vault (`platform--control-api--GITHUB-APP-*`) | `<org>/<fleet>` plus optional same-org `<org>/<slug>-content` repos | Control API, hub-admin assistant, MCP broker, `agent_git_token`, and `workflow-token` operations. |

- **Why two instead of one:** Keeping write authority off the identity Argo CD holds preserves blast-radius isolation between continuous reconciliation and interactive/automated mutations. Control API brokers all write, PR, check, issue, and workflow operations behind policy-scoped installation tokens; Argo CD never holds write credentials.
- **Why not three (supersedes `#1785`'s third-App proposal):** Hub-admin assistant, MCP, `agent_git_token`, and `workflow-token` workflows all broker through Control API using the `control-api` App. No third per-deployment App is created, and no personal access tokens (PATs) are used for deployment automation.
- **Same-org content repos:** Optional content repositories passed via `--content-repo` or `controlApi.githubDeploymentApp.contentRepos` MUST belong to the same GitHub organization as `<org>/<fleet>`. The `argocd` App remains strictly fleet-only.

### 2. Single versioned permission contract

`schemas/github-deployment-apps.v1.json` is the single canonical permission and repository-scope contract. Control API bundles a byte-identical copy at `services/control-api/src/schemas/github-deployment-apps.v1.json` so runtime checks, manifest generation, and drift detection agree with CLI tooling (`tools/customer/github-apps.py`).

Key invariants enforced by contract v1:

- **`repositorySelection: "selected"`** on both Apps. `all` or any extra/missing repository is reported as drift and blocks vault writes during setup.
- **`argocd` required permissions:** `contents: read`, `metadata: read`. Default events: `[]`.
- **`control-api` required permissions:** `contents: write`, `pull_requests: write`, `metadata: read`, `checks: read`, `statuses: read`, `issues: read`, and `actions: write`. Optional upgrade: `issues: write` (only when local issue creation is enabled). Default events: `[]` (webhook events when enabled: `issues`, `issue_comment`, `pull_request`).
- **Forbidden permissions (both Apps):** `administration`, `secrets`, `workflows`, `members`, `organization_secrets`, `organization_administration`.
- **Fail-closed check visibility:** Missing `checks: read` or `statuses: read` MUST NOT look like zero checks; pull reads report `checks.unavailable: permission` and keep merge refused until permissions are granted and accepted on the installation.
- **Schema evolution:** Future contract changes bump `schemaVersion` in both `schemas/github-deployment-apps.v1.json` and the Control API copy in the same PR.

### 3. Hub Pulse `/admin/github` onboarding UX (default-off opt-in)

Hub Pulse exposes `/admin/github` (`DeploymentAppCard`) backed by `services/control-api/src/deployment-github-app.js`, gated behind the default-off Helm value `controlApi.githubDeploymentApp.enabled` (environment variable `GITHUB_DEPLOYMENT_APP_ADMIN_ENABLED`, plus optional same-org `GITHUB_DEPLOYMENT_APP_CONTENT_REPOS`).

- **Two onboarding paths (no local clone required):**
  1. **One-click GitHub App Manifest flow:** For IT admins signed into Hub Pulse directly.
  2. **Enterprise IT copy-paste / import mode:** Displays the canonical manifest JSON, exact permission checklist, repository allowlist (`<org>/<fleet>` plus configured content repos), CLI fallback command, and a write-only credential import form (App ID, Installation ID, private key PEM).
- **Live drift matrix:** Compares granted vs. expected permissions and `repository_selection`, surfacing direct GitHub settings links for remediation.
- **Secret handling and staged handoff:**
  - Private keys are **never persisted in Postgres** (nor returned in API responses or logs).
  - Manifest conversion stages a single bounded, actor-bound **in-memory** `pendingHandoff` slot (`PENDING_HANDOFF_TTL_MS`, 15-minute TTL) inside Control API. The slot is cleared on expiry (when checked), upon successful activation after `INSTALL_ID` is written, or when manual import completes.
  - **Multi-replica requirement:** Keep `controlApi.replicas: 1` (the chart default) or configure sticky routing for the onboarding admin whenever `controlApi.githubDeploymentApp.enabled: true` is used for manifest onboarding; running unpinned multi-replica Control API pods would route activation away from the pod holding `pendingHandoff` and trigger `409`. (If unpinned multi-replica onboarding is needed later, add a separate encrypted, ephemeral shared handoff store rather than putting private keys in Postgres.)
  - On activation after installation discovery confirms exact permissions and repository selection, the vault secret `INSTALL_ID` is written **last**, so an incomplete setup never leaves a live half-configured credential pair.
  - Because `pendingHandoff` is intentionally in-memory, a Control API restart mid-onboarding (or TTL expiry after 15 minutes) fails closed with HTTP `409`; recovery is simply re-running Connect, Enterprise IT Import, or `tools/customer/github-apps.py <org>/<fleet> --inputs ../fleet-inputs.json --only control-api --overwrite`.

### 4. Central platform maintenance boundary

- **One central maintainer App:** Consolidate central platform maintenance workflows onto a single `axle-maintainer` App on the platform organization, retiring overlapping legacy maintenance Apps as callers migrate.
- **Separate reviewer identity:** Keep `axle-reviewer` separate where automated pull-request reviews or approvals are used, because GitHub enforces non-self-approval.
- **MCP-first tenant boundary:** Customer organizations **never** install the central `axle-maintainer` App. Customer fleet work (release adoption workflow dispatches, pin PRs, diagnostics, and read-only platform triage) runs exclusively through the deployment's own Control API and customer-owned `control-api` App.
- **App identity in diagnostics:** Control API reads `GITHUB_APP_SLUG` from deployment configuration so permission errors and preflight messages identify the configured App rather than assuming a central platform App name.

---

## Consequences

- **Positive:**
  - Eliminates third-App sprawl per deployment while preserving read-only isolation for Argo CD.
  - Guarantees `actions: write`, `checks: read`, `statuses: read`, and `issues: read` are provisioned and drift-checked from one versioned schema across CLI, Control API, and Hub Pulse.
  - Lets gated Enterprise IT teams onboard or audit GitHub Apps without cloning `brightwire-ai/axle` or running `tailscale serve`.
  - Keeps private keys out of Postgres and prevents partial live vault writes during onboarding.
- **Trade-offs:**
  - An in-flight Hub Pulse manifest onboarding session does not survive a Control API pod restart (fails closed `409`, recoverable in seconds by re-submitting).
  - Two customer-owned Apps remain to create/rotate per deployment instead of one, with `--only argocd|control-api` available for independent rotation.
  - Existing deployments must accept updated permission grants in GitHub once when moving from pre-v1 registrations to `schemas/github-deployment-apps.v1.json`.

---

## Migration and rollback

### Migrating an existing deployment (non-destructive)

The canonical operational checklist lives in [`docs/runbooks/azure-hub-install.md`](../runbooks/azure-hub-install.md) (§4.4, **Migrating an existing deployment (non-destructive)**). Keeping a single copy there prevents drift between architecture rationale and operator steps; it covers the read-only `--check` inventory, preflight consumer audit (Control API, MCP, `agent_git_token`, `workflow-token`, and any other callers) before narrowing `repository_selection: all`, GitHub permission acceptance, optional Hub Pulse `controlApi.githubDeploymentApp.enabled: true` opt-in, and post-cutover verification.

### Rollback

- **Hub Pulse onboarding UX:** Disable `controlApi.githubDeploymentApp.enabled: false` in hub fleet values and reconcile; existing vault secrets and runtime GitHub App auth keep working untouched.
- **Key/App rotation rollback:** Rotate a single existing App without affecting the other (`--overwrite` replaces the existing Key Vault secret set for that App; pass repeatable `--content-repo <org>/<repo>` flags when rotating `control-api` with content repos). Substitute `<org>/<fleet>` with your fleet repository:

  ```bash
  # Rotate only control-api:
  tools/customer/github-apps.py <org>/<fleet> --inputs ../fleet-inputs.json --only control-api --overwrite

  # Rotate only argocd:
  tools/customer/github-apps.py <org>/<fleet> --inputs ../fleet-inputs.json --only argocd --overwrite
  ```

  Keep the previous secret version in the vault until post-cutover `--check` and a test PR/dispatch succeed.
- **Permission changes:** Reverting `actions: write` or `checks: read`/`statuses: read` restores the prior fail-closed behavior (`403` on workflow dispatch; `checks.unavailable: permission` refusing merges).
