# ADR-017: Tenant A is the feature testbed

- **Status:** Accepted 2026-12-07. Casey decided it in a Claude Code session ("I think we should make the Tenant A deployment the primary sandbox testbed for new features", then "Proceed with your recommendations").
  - **Amended 2026-12-08 (#1907):** Tenant A is the sole required pre-tag release verification gate for Azure and shared/platform changes; a pre-tag Brightwire GCP (`brightwire` spoke) soak is required only when the release delta since the previous `v*` tag touches GCP-specific paths (for example `terraform/gcp/**`, Cloud Build / Pub/Sub ingest, GCP WIF) or features that do not run on Azure. Promotion uses **immutable signed manifests** (`main` → `<dist>/releases:main` → Tenant A verified → `v*` tag) rather than a separate `dev` branch.
  - **Supersedes from ADR-016:** decision 1 (Tenant C is the roster canary) and decision 6 (the customer is told before the first canary pin).
  - **Restated from ADR-016:** decisions 2 to 4, in item 4 below.
  - **Amends:** the release train of the [maintenance PRD](../prd/axle-oss-maintenance-prd.md), section 9.1.
  - **Takes effect for the Brightwire GCP hub** when the `your-org-fleet` `roster.yaml` sets `canary: brightwire`.
  - **Current state 2027-01-01:** catalog labels `verify:testbed` and `needs-testbed-verify` are the testbed checks. The retired label `test:tenant-a` and `.github/workflows/test-tenant-a.yml` are not in this repository. The alternatives and follow-up below keep the wording recorded when this ADR was accepted.
- **Context:**
  - **ADR-016 put new builds on a paying customer first.** It made `tenant-c` the canary because Tenant A had moved to Azure and the generic `fleet-canary` of ADR-012 was never built.
  - **Tenant A has since become a complete installation of its own.** Tenant A is Brightwire's own demo company:
    - it holds mock data and has its own Microsoft 365 tenant;
    - it is built from the same Terraform template, in the same region, as the Tenant D installation;
    - it already runs `main` builds: `0.0.0-dev.20261204182655`, adopted on 2026-12-04.
  - **But Tenant A is updated ad hoc.** It adopted `main` on 2026-10-29, 11-02, 11-17 and 12-04, and nothing reports what each adoption proved.
  - **Casey already chose Tenant A for Azure architecture.** On 2026-12-04 he made it the sandbox where new Azure architecture lands before Tenant D.
  - **No signed `v*` tag has been cut yet.** Tenant D's Azure installation has not cut over, and runs `0.0.0-dev.20261116181231`.
- **Decision:**
  1. **Tenant A is the feature testbed.**
     - It runs the newest signed `main` build. Its fleet adopts `main` by exact pin on a weekday schedule, and the adoption pull request merges itself once its checks pass (#1664).
     - This is the only installation that adopts without a person approving. Rollback is a revert of the adoption pull request.
     - Until #1664 ships, the Tenant A hub admin runs `adopt-release` with `main` before a build is offered to any other installation.
  2. **New features are on at Tenant A.**
     - A feature that ships off by default (section 9.2 of the PRD) is turned on in Tenant A's fleet values in the first adoption that carries it.
     - A feature that cannot run on Azure is tested on the `brightwire` spoke instead (item 4).
  3. **Tenant A reports what each build proved.**
     - After each adoption, Tenant A runs the conformance suite and the acceptance check of each issue in the build.
     - It posts one result per adoption on a standing `from:tenant-a` testbed issue in this repository.
     - A failed check blocks offering that build to anyone else until it is fixed or the feature is switched off.
  4. **On the Brightwire GCP hub, Brightwire's own spoke goes first.**
     - The roster canary is `brightwire`, first in `order`. Tenant C is an ordinary customer spoke in roster order.
     - A GCP path that `brightwire` does not run lands first on the first spoke in `order` that runs it.
     - Any customer spoke that receives a candidate first keeps ADR-016's customer-canary rules: a business-hours window, a named watcher, the soak, and same-hour rollback.
     - The delegation policy does not change. A canary pin on `brightwire` still needs a person, because that spoke runs Brightwire's own business.
  5. **Offering a build to customers.**
     - Customer installations never pull floating `main` builds once cut over; they adopt signed `vX.Y.Z` tags built only from verified manifests through their own reviewed fleet pull requests (PRD section 9.5).
     - Casey tags `vX.Y.Z` once the candidate `<dist>/releases:main` manifest passes at Tenant A — no `brightwire` GCP soak is required for Azure or shared/platform changes.
     - When the delta since the prior `v*` tag modifies GCP-specific paths or features excluded from Azure, the release must also soak on `brightwire` (item 4) before tagging or before GCP hubs adopt it.
     - An installation that has not cut over yet (Tenant D's Azure installation on 2026-12-07) may instead adopt the exact dev build that last passed at Tenant A. It moves to tags at its cut-over.
- **Consequences:**
  - No customer receives a build before Brightwire does.
  - Azure-only paths are covered before any customer installation sees them: the Teams hub, Entra, ACR import and Key Vault.
  - Tenant A breaks more often, and that is its job. Its demos run on whatever passed that morning.
  - No new tenant cost. Tenant A is already funded as the Azure canary (Azure PRD D3).
  - Tenant A has to stay current with `main`. A stalled schedule is a defect, not a pause.
  - The one GCP hub still has no canary of its own. Hub changes keep their existing rollout rules.
- **Alternatives rejected:**
  - **Keep Tenant C first.** A paying customer would keep taking every defect first.
  - **Build `fleet-canary` on GCP (ADR-012).** It costs a tenant and still covers nothing on Azure.
  - **An ephemeral environment per pull request.** The `test:tenant-a` label already gives Azure-specific pull requests a sandbox check (PRD section 9.3, tracked in #1909).
  - **A separate `dev` branch before `main`.** Splitting build and publish across a `dev` branch rebuilds images on promotion (breaking digest parity between what Tenant A verified and what ships), duplicates signing keys/steps, and fragments OIDC trust (`refs/heads/main`). Instead, Axle promotes immutable signed manifests: `main` publishes `<dist>/releases:main`, Tenant A verifies those exact digests, and only verified manifests are tagged `vX.Y.Z` for customers.
- **Follow-up:**
  - The `your-org-fleet` roster change (hub card).
  - The adoption schedule (#1664).
  - Automated post-adoption Tenant A verification, auto-revert on failure, and `release.yml` verification gate (#1908).
  - Ephemeral `TENANT_A_NAMESPACE` deploy and smoke checks in `.github/workflows/test-tenant-a.yml` (#1909).
  - Tenant A's standing testbed issue (#1708) and its acceptance run (Tenant A hub admin).
  - The rewrite of [the canary runbook](../operations/canary-spoke.md) for a canary that is not a customer.
