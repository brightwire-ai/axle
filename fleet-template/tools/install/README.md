# tools/install

The steps of `.github/workflows/install.yml` and `adopt-release.yml` (plan unit A16), one script each, run in this
order by the install workflow. Every step is idempotent; the one-time ones record a hash of their inputs in ConfigMap
`argocd/axle-install-state`, so a re-run on a healthy hub changes nothing. No value is ever printed or passed in argv.

| Step | Does | Replaces (runbook argocd-bootstrap / azure-foundation) |
|---|---|---|
| `access.sh open` | adds this runner's public IPv4 address to the platform, admin and tenant vault firewalls (only where it is not already allowed) and waits until each vault answers; adds the runner's /32 to the AKS API allowlist when `api_server_authorized_ip_ranges` is set and excludes it (`ACCESS_AKS=0`: stop instead) | adding the runner to `operator_ip_ranges` by hand |
| `credentials.sh` | `az aks get-credentials` + `kubelogin convert-kubeconfig -l azurecli`; checks cluster admin | the break-glass workstation kubeconfig |
| `import.sh` | `tools/axle/tools/release/import-release.sh <release> <acr>`; `ci/pins_consistent.py --strict --pins` | "Import a release", the chart push |
| `secrets.sh` | renders the hub, hub agents and hub boards charts; `mint-platform-secrets.sh --provider azure` | platform secrets minted by hand |
| `argocd.sh` | `helm upgrade --install argo-cd` (`versions.yaml` `upstream.argo-cd`) with the bootstrap chart's `argocd-values.yaml` and `bootstrap/values/argocd-overrides.yaml` | step 1 |
| `repo-secrets.sh` | `repo-fleet` from the admin vault's GitHub App entries, `repo-axle-charts` with a first ACR token | step 2 |
| `root.sh` | the root Application, rendered from the bootstrap chart | step 3 |
| `wait.sh platform` | argocd-bootstrap, platform, external-secrets Synced/Healthy | step 4 |
| `coredns.sh` | CoreDNS restart after the split-horizon ConfigMap changes | "TLS back-channel and split-horizon DNS" |
| `platform-sql.sh` | the `gen-sql-prepare.py --platform --provider azure` Job | "Platform databases" |
| `litellm-keys.sh` | the Control API's LiteLLM admin key (user `axle-control-api`, `proxy_admin`) and spend key, once llm-proxy runs: the hub Application's ExternalSecrets read them, so the hub turns Healthy only after this step (U17) | `platform--control-api--LITELLM_*` minted by hand |
| `wait.sh core` | hub, keycloak, llm-proxy | |
| `models.sh` | model probe gate (plan unit A10): `llm_probe.py` sends one small request per `llm/models.yaml` entry with the master key (chat, embeddings at 1,536 dimensions, rerank) and stops the install naming the cause: 404 missing Foundry deployment, 429 zero quota, 401/403 the llm-proxy identity | the LiteLLM probe after the Foundry stage |
| `hub-keys.sh` | the hub agents' LiteLLM key, Control API token and Pulse client secret; one Control API hub-agent token per hub seat (`.axle-fleet.yaml` `generated.install.hubSeats`); the governed gateway's hub token hash | hand-minted hub agent credentials |
| `tenants.sh` | per `.axle-fleet.yaml` `generated.tenants`: `mint-tenant-secrets.sh --provider azure --skip-databases` (random tenant and module secrets, LiteLLM keys, Control API tenant upsert and token, governed gateway hash), then the `gen-sql-prepare.py <slug> <modules> --provider azure --roles` Job with the Terraform-generated role passwords; state key `tenant-<slug>`, `FORCE=1` re-runs (plan unit A16d) | `mint-tenant-secrets.sh` run by hand from inside the VNet (runbook azure-hub-install section 6) |
| `argocd-oidc.sh` | `platform/keycloak-client-argocd` -> `argocd-secret` `oidc.keycloak.clientSecret` | the Argo OIDC client secret patched by hand |
| `wait.sh all` | every Application. Before waiting, each phase terminates an operation still running on a superseded revision for over `STALE_OP_SECONDS` (600), and syncs once an Application whose last sync failed (OutOfSync, or Synced with a failed hook; `stale-ops.py`). Argo CD does neither by itself | |
| `conformance.sh [<check>...]` | `tools/axle/tools/conformance/run.py --provider azure` (plan unit A15) with no person's credential (`operator-principal`'s live probe and `hub-conversation` SKIP; ADR-010); `report.md` plus the `report.json` notes to the job summary and `docs/install/<date>-<run>.md`. The next operator step is [docs/ACCEPTANCE.md](../../docs/ACCEPTANCE.md) | |
| `commit-report.sh` | commits the report to main (or a PR when main is protected) | |
| `testbed-report.sh` | when `AXLE_TESTBED=true`, writes and optionally posts a redacted `[hub-agent]` `## Report` (`AXLE_TESTBED_REPORT_REPO`, `AXLE_TESTBED_REPORT_ISSUE`, `AXLE_TESTBED_REPORT_TOKEN`) | |
| `testbed-revert.sh` | when `AXLE_TESTBED=true` and an adoption push fails verification, opens and auto-merges (when CI passes) a revert PR | |
| `access.sh close` | always, last: removes only the vault rules and the AKS allowlist entry `access.sh open` added | |
| `adopt.sh <version>` | adopt-release: import, `tools/axle/tools/fleet/apply-pins.py`, generated-block drift (`block-drift.py`: block names and a redacted diff on the pins PR; a block is rewritten only when the secrets and inputs it assumes exist), the guard, the pins PR on `release/<version>` (auto-merges after CI passes only when `AXLE_TESTBED=true`) | pin PRs by hand |

## Before the first run

- Terraform applied with `fleet_repository = "<this repository>"`, so the identities `installer` and
  `release-importer` exist; re-render this repository after the apply so `.axle-fleet.yaml` carries their client ids.
  Every tenant of the install answers is in `tenant_slugs` and its modules in `tenant_module_names`: Terraform creates
  their databases and role passwords, which `tenants.sh` stops without.
- The repository's OIDC subject template is repo + context + job_workflow_ref (`tools/fleet/new-fleet.sh` sets it).
- A GitHub App installed on this repository with contents: read, its id, installation id and private key in the admin
  vault as `admin--GITHUB-APP-ID`, `admin--GITHUB-APP-INSTALL-ID`, `admin--GITHUB-APP-PRIVATE-KEY` (Argo CD).
- A second GitHub App installed on this repository with contents: write, pull requests: write, metadata: read,
  checks: read and statuses: read, its values in the platform
  vault as `platform--control-api--GITHUB-APP-ID`, `-INSTALL-ID`, `-PRIVATE-KEY` (the Control API's fleet pull
  requests, `controlApi.fleet`). `checks` and `statuses` are read-only. An existing installation gains them only
  when the org owner accepts the update. `secrets.sh` stops while the three values are missing (mint-platform-secrets.sh exit 5).
- Optional repository variable `AXLE_DIST_REGISTRY` (the release source; default the one import-release.sh knows).
- Optional testbed schedule: set repository variable `AXLE_TESTBED=true` to opt in to weekday scheduled `main`
  adoptions (`adopt-release.yml` at 11:00 UTC) that wait for CI checks and merge once checks pass (leaving the PR open
  on any failure). Leave `AXLE_TESTBED` unset or delete it to pause scheduled runs; rollback is `git revert` of the
  merged adoption pull request.
- Optional testbed verification settings when `AXLE_TESTBED=true`: `AXLE_TESTBED_REPORT_REPO`, `AXLE_TESTBED_REPORT_ISSUE`, and secret `AXLE_TESTBED_REPORT_TOKEN`. Adoption commits on `main` automatically run `install.yml` in `verify_only` mode (`wait.sh all`, `conformance.sh`, `testbed-report.sh`, and `testbed-revert.sh` on failure).

Pull requests opened with the workflow's `GITHUB_TOKEN` (the pins PR, a protected-main report) do not start other
workflows; close and reopen the PR, or push to it, to run CI on it.

Everything under `tools/axle/` is vendored from the Axle release by `tools/fleet/new-fleet.py` (template-owned: a
generator run refreshes it). The tests of these steps live in the Axle repository (`tools/fleet/tests`).
