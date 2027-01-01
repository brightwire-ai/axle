# Axle Implementation Plan

| Field | Value |
|---|---|
| Status | DRAFT v0.1 for Casey review |
| Date | 2026-09-19 |
| Source PRD | `docs/prd/axle-platform-prd.md` v0.1 |
| Companion | Brightwire Migration Plan (separate, private, to follow) |
| Team | Casey plus Claude Code as bootstrap operators; hub agents join in Phase 6 as PR authors |
| Pace | No hard date. Every phase has exit criteria; a phase does not start until the previous one's criteria are met |
| Build environment | New GCP project under the Brightwire organization, run in parallel with `brightwire-prod` until the last tenant migrates |
| Runtime | OpenClaw latest stable (2026.9.5 at time of writing); existing patches re-evaluated and rebuilt at image build |
| CI | GitHub Actions for PR gates; Cloud Build for image builds and pushes |

---

## 0. Decisions and assumptions

**Decided with Casey (2026-09-19):**

1. Name: Axle. Monorepo `axle`, packs repo `agent-packs`, per-hub `<org>-fleet`, tenant content `<slug>-content`, docs `axle-docs`.
2. GCP is the only v1 target. Design must not preclude AKS.
3. Clean build in a new project; parallel run accepted at roughly $1.5k to $2.5k per month for two to four months.
4. Team is Casey and Claude Code. Hub agents arrive as tenants of the platform in Phase 6, holding only PR authorship and scoped API tokens.
5. OpenClaw standardizes on latest stable. The four current patches (gaxios native fetch, auto-router visibility, restart-no-force, mm-rootid) are each re-tested against upstream; those still needed become build-time patches with tests in `axle/services/gateway-image`.
6. GitHub Actions gates PRs. Cloud Build builds and pushes images by Workload Identity. Both are wired in Phase 1 before any infrastructure exists.
7. Helm charts for the installable framework; kustomize overlays in the fleet repo.
8. Routine PRs may be reviewed by a reviewer agent on a different model family. Identity, secrets, network policy, and hub changes require Casey.
9. Modules are a first-class package type, opted in per spoke. Tenant A is the canary spoke.

**Assumptions (correct me if wrong):**

- The new project is created under organization `692400916745` by an account with project-creator rights on a folder. `carlos-bot` cannot see the org; Casey's user can.
- Public DNS stays in Cloud DNS zone `brightwire.ai` in the current project. Axle uses a delegated subzone during the parallel run, for example `axle.example.com`, and tenant hostnames move at cutover.
- Hub and spoke chat remains Mattermost, with Microsoft Teams as an alternative channel per tenant. Hub Mattermost moves into the cluster.
- Marketing web properties on Cloud Run (`afs-pilot-site`, `your-org-website-*`) and the Azure harness cluster are out of scope for Axle. They keep running where they are.
- Secret naming keeps `tenant--<slug>--*`, `tenant--<slug>--int--*`, `platform--*`, `admin--*`.
- GitHub org `brightwire-ai` hosts all repos. GitHub Actions must be enabled for the org and a GitHub App with contents, pull-requests, checks, and workflows permissions must be created by Casey in Phase 1; the current bot token lacks these scopes.
- Break-glass workstation is a small VM in the new project with OS Login and IAP only. Claude Code runs there or on Casey's laptop through IAP.

---

## 1. Phase overview

| Phase | Name | Outcome | Exit criteria |
|---|---|---|---|
| 0 | Stop the bleeding | The eight immediate audit findings closed in the current project | Section 2 checklist complete; verification commands pass |
| 1 | Repos and CI | Five repos exist with branch protection, CI gates, signing, and the layering law enforced | A deliberately bad PR fails for each gate class; a good PR merges and publishes a signed dev release |
| 2 | Foundation | New project with private cluster, identities, data stores, edge, workstation, all from Terraform | `terraform plan` is clean; org policies enforced; no public SSH; a spoke namespace can be created by Argo from an empty fleet repo |
| 3 | Control plane | Argo, ESO, admission, network baseline, edge, Keycloak, LiteLLM, governed gateway, Control API v1, sidecar v1, gateway image, hub chat | Control plane acceptance tests pass (Section 5.3) |
| 4 | Packs | `spoke-base` and `hub` packs signed and verified at boot; policy engine rules; department pack template | A spoke boots only with a valid signature; a tampered pack is rejected |
| 5 | First spoke and drills | Canary spoke under full Argo management; five acceptance drills pass; first two modules with upgrade and rollback drill; Pulse framework with content split | All drills in Section 7.3 pass and are recorded in the Control API |
| 6 | Hub agents | Hub pack deployed as a tenant of the platform; scoped tokens; GitHub App; runners; first real PRs merged | A hub agent opens a fleet PR that passes CI and is merged by a reviewer; zero write verbs on any agent identity |
| 7 | Tenant migration | Brightwire, Tenant A, then customers, per the migration plan | Last tenant cut over; old project decommissioned |
| 8 | Enterprise template and open source | Fleet repo template, install runbook, release channel, fresh public repos | A second-SRE test passes; reference deployment passes its own audit |

Phases 1 through 4 can overlap internally as noted. Phase 5 is the gate for everything after it.

---

## 2. Phase 0: Stop the bleeding (current project, independent of Axle)

These are the Section 3 items of the audit. They are done in `example-project-a` now, by Casey and Claude Code, with break-glass authority, and recorded in the audit file as closed.

| # | Action | Verification |
|---|---|---|
| 0.1 | Rotate the Tenant A Anthropic key. Update Secret Manager and the Tenant A spoke; confirm the old key is revoked in the Anthropic console | Old key returns 401; new key works from the Tenant A gateway |
| 0.2 | Purge `services/llm-proxy/tenant-a-spoke-config-reference.json` from infra-config history with git filter-repo; force-push; invalidate clones. Add gitleaks pre-commit and a CI job to infra-config, pulse, openclaw-seed, gcp-admin-docs, gcp-admin-billing-api | `git log --all -S` for the key prefix returns nothing; a PR containing a fake key fails CI |
| 0.3 | Delete firewall rules `default-allow-ssh` and `default-allow-rdp`. Set `PermitRootLogin no`. Set project metadata `block-project-ssh-keys=true` and remove the `ssh-keys` entries. Enable OS Login at project level. Identify and fix the process minting root keys (check spoke pods and Cloud Build steps for `gcloud compute ssh root@`) | `sshd -T` shows `permitrootlogin no`; `/root/.ssh/authorized_keys` empty; IAP SSH still works; no new root logins in journal after 48 hours |
| 0.4 | Remove `roles/secretmanager.secretAccessor` and `roles/storage.objectUser` from `brightwire-gateway@`; grant per-secret accessor on only the `tenant--brightwire--*` secrets it uses. Remove `secretAccessor` and `storage.objectAdmin` from `client-tenant-a@`. Delete the three user-managed keys on `carlos-bot@` | IAM policy shows no project-level roles on tenant SAs beyond `cloudsql.client`; Brightwire gateway still starts and reads its own secrets |
| 0.5 | `chmod -R go-rwx ~/spoke-config-backups ~/.openclaw/agents ~/.openclaw/archive`; delete `~/.openclaw/openclaw.json.bak-*` older than 30 days; `chmod 600` remaining `.bak` and `.env.bak-*`; delete `~/.sso-temp-*`; purge `~/.config/gcloud/logs` | `find ~ -perm -o+r -name '*.json' | xargs grep -l sk-ant-` returns nothing |
| 0.6 | Mattermost hub: enforce MFA, set `EnableUserCreation=false`, `RestrictCreationToDomains=brightwire.ai`, `RequireEmailVerification=true`; `chmod 600` config.json | Config values verified; a new-user signup attempt is refused |
| 0.7 | Shadow hub gateway: scale `hub-gateway/openclaw-gateway` to zero until Axle replaces it, or apply the maxTokens fix to its config Secret | No `max_tokens` rejections in its logs; namespace cost drops |
| 0.8 | Fix `workspace-backup.sh` slug mapping so `hub-gateway` backs up; add a nightly `pg_dump` of hub Mattermost Postgres to `gs://brightwire-workspace-backups/hub-mattermost/` | Freshness probe passes; dump object present |
| 0.9 | Delete `MSFT_CLIENT_SECRET` from `client-tenant-c` Secrets after moving the ingest CronJobs to use the hub MCP servers, or, if that is not immediately possible, restrict the Secret with RBAC to the ingest job SA only and record it as debt | Spoke gateway pod cannot read the secret |
| 0.10 | Extend the admission policy binding to all `client-*` namespaces and deny ExternalSecrets whose key does not start with the namespace's own `tenant--<slug>--` prefix | Creating an ExternalSecret referencing another tenant's key in `client-tenant-b` is rejected |
| 0.11 | Remove `deployments patch` and `secrets patch` from live `pulse-reader` Roles to match git | `kubectl auth can-i patch secrets --as=system:serviceaccount:client-example:pulse-reader` is no |

Nothing else is hardened in the old project. Every additional hour there delays the thing that makes it unnecessary.

---

## 3. Phase 1: Repos and CI

### 3.1 Repositories to create

| Repo | Visibility now | Contents at creation |
|---|---|---|
| `brightwire-ai/axle` | Private (public later, fresh history is preserved by never committing tenant or secret material) | Monorepo skeleton, CI, docs skeleton, PRD, this plan |
| `your-org/packs-repo` | Private | Pack schema, signing tooling, empty `spoke-base` and `hub` |
| `your-org/fleet-repo` | Private | Fleet template with `hub/`, `spokes/`, `versions.yaml`, `roster.yaml`, `policies/` |
| `your-org/axle-docs` | Private (public later) | Docusaurus skeleton; the docs in `axle/docs` are the source and are published here |
| `brightwire-ai/<slug>-content` | Private, one per tenant, created in Phase 7 | Brand, kiosk, dataset producers, tenant skills |

Existing repos are not migrated by history. Code is copied in by PR, reviewed, and cleaned. `infra-config`, `openclaw-seed`, `harness-platform`, `gcp-admin-portal`, and `fleet-api` are archived when Phase 7 completes.

### 3.2 `axle` monorepo layout

```
axle/
  charts/
    axle-hub/            # Argo, Control API, governed gateway, LiteLLM, Keycloak, ESO stores, edge, hub chat
    axle-spoke/          # namespace, identity, netpol, sidecar, gateway, Pulse, opt-in modules
    axle-platform/       # cluster-scoped: admission policies, network baseline, cert-manager, Gateway API
  modules/
    planka/  twenty/  akaunting/  ghost/  site-platform/  pageforge/  documenso/  filemanager/
      chart/  migrations/  verify/  data-contract.yaml  module.yaml
  services/
    control-api/  governed-gateway/  sidecar/  gateway-image/  pulse/  rag-api/
    mcp/ outlook/ sharepoint/ ms-teams/ crm/ akaunting/ planka/ fireflies/ mercury/ serpapi/ aws/ cloudflare/
  plugins/               # OpenClaw plugins: policy-engine, outbound-identity-guard, litellm-end-user, deployment-profile
  policies/
    admission/           # ValidatingAdmissionPolicy sets
    network/             # baseline NetworkPolicy templates
    conftest/            # Rego tests used by CI
    policy-engine/       # default tool policy rulesets by risk tier
  terraform/
    gcp/ project/ network/ gke/ sql/ storage/ identities/ dns/ workstation/ org-policies/
    examples/example-cloud/
  schemas/               # pack.yaml, module.yaml, data-contract, dashboard v1, dataset v1, fleet spoke values, pulse config
  catalog/               # release index (signed)
  docs/  prd/  plan/  adr/  runbooks/  install/
  .github/workflows/
```

### 3.3 Branch protection and review

- `main` protected on all repos: PRs only, linear history, required status checks, at least one review, CODEOWNERS enforced, no force push, signed commits.
- CODEOWNERS: `terraform/`, `policies/`, `services/control-api/`, `services/governed-gateway/`, `charts/axle-hub/` require Casey. Everything else may be reviewed by the reviewer agent (Phase 6) or Casey.
- Fleet repo CODEOWNERS: `hub/`, `policies/`, `versions.yaml`, `roster.yaml` require hub admins; `spokes/<slug>/` may be owned by that spoke's admin.

### 3.4 CI gates (GitHub Actions)

| Gate | Applies to | Fails when |
|---|---|---|
| `secrets` | all repos | gitleaks finds a credential-shaped string in the diff or in any file |
| `layering` | `axle`, fleet, content | `axle` contains a tenant slug from the roster, a hostname under a tenant domain, or a Secret Manager value; fleet contains a code file (`.ts`, `.py`, `.go`, `Dockerfile`); content contains Kubernetes manifests |
| `render` | `axle`, fleet | `helm template` or `kustomize build` fails; kubeconform schema validation fails against the target Kubernetes version |
| `policy` | `axle`, fleet | conftest: image tag not a digest, `:latest`, `REPLACE_TAG`, missing resource limits, `automountServiceAccountToken` unset on tenant workloads, missing NetworkPolicy for a namespace, a Role with `secrets` write in a tenant namespace, `hostPath`, privileged, a tenant SA with a project-level role in Terraform |
| `unit` | `axle` services and plugins | tests fail; coverage below the per-service floor |
| `chart-test` | `axle/charts`, `axle/modules` | chart unit tests fail; a module lacks `data-contract.yaml`, `verify/`, or migration tests |
| `ephemeral-spoke` | `axle` PRs touching charts, modules, sidecar, gateway image; fleet PRs touching a spoke | deploy to `spoke-ci-<pr>` in the dev cluster fails, sidecar reports unhealthy, verification suite fails, or teardown fails |
| `pack-verify` | `agent-packs` | pack manifest invalid, unsigned, references an MCP tool without a risk tier, or exceeds the prompt budget |
| `docs` | all | broken links; a PRD or ADR changed without a changelog entry |

Image builds run in Cloud Build triggered by tag on `main`, pushing digest-pinned images to Artifact Registry in the new project, signed with cosign. The catalog entry for a release records chart version, image digests, pack versions, and signatures.

### 3.5 Release process

- Conventional commits; release-please or equivalent opens release PRs; semver tags.
- A release is: charts packaged and pushed to an OCI registry, images built and signed, catalog entry appended and signed, release notes with compatibility range.
- Channels: `candidate` (installed on canary spokes), `stable` (eligible for fleet pin bumps).
- Rollback is a fleet PR reverting `versions.yaml`.

### 3.6 Phase 1 exit test

Open five PRs against `axle`: one with a fake key, one with a tenant slug in a chart, one with a `:latest` image, one with a Role granting `secrets` write in the spoke chart, one clean. The first four fail on the right gate. The fifth merges and produces a signed `0.0.1-dev` catalog entry.

---

## 4. Phase 2: Foundation (Terraform)

### 4.1 Project

- New project under the Brightwire org folder; billing linked; budget alerts at $500, $1,500, $3,000 per month.
- Org policies at project level: `iam.disableServiceAccountKeyCreation`, `compute.vmExternalIpAccess` deny, `compute.requireOsLogin`, `storage.uniformBucketLevelAccess`, `sql.restrictPublicIp`, `iam.automaticIamGrantsForDefaultServiceAccounts` off.
- APIs enabled explicitly; default compute SA stripped of editor.

### 4.2 Network and cluster

- VPC with subnets for nodes, pods, services; Cloud NAT; Private Google Access.
- GKE Autopilot, regional, **private nodes**, control plane endpoint with authorized networks limited to the workstation and Cloud Build; Dataplane V2; Workload Identity; release channel regular; Binary Authorization in enforce mode for signed images from the project registry.
- Gateway API enabled for the shared edge; one regional external HTTPS load balancer with per-tenant hostnames and managed certificates via cert-manager or Google-managed certs. No per-spoke load balancer.

### 4.3 Data stores

- Cloud SQL Postgres 16, **regional HA**, PITR 7 days, private IP only, `sslMode: ENCRYPTED_ONLY`, IAM database authentication on, deletion protection on. PgBouncer Deployment in the platform namespace. Databases and roles per tenant per module created by the Control API provisioning job, not by hand.
- Cloud SQL MySQL 8 for Akaunting and Ghost only if those modules are opted in; private, deletion protection on.
- GCS buckets: per-tenant `docs`, `datasets`, `dashboards`, `filemanager`, `backups`, `audit`; hub `audit`, `backups`, `catalog-mirror`. CMEK per tenant via Cloud KMS keyrings; uniform access; versioning; retention policy on `audit`.
- Secret Manager with the existing prefix convention; IAM conditions restricting each tenant SA to its own prefix.

### 4.4 Identities

| Component | KSA | GSA | Grants |
|---|---|---|---|
| Argo CD | `argocd/argocd-*` | none needed (in-cluster) | cluster-scoped via Kubernetes RBAC only |
| Control API | `platform/control-api` | `control-api@` | Secret Manager admin on `tenant--*` and `platform--*` for provisioning; Cloud SQL admin for DB and role creation; GCS admin on tenant buckets for creation; **no** Kubernetes secrets or deployments write |
| Governed gateway and MCP servers | `platform/mcp-<name>` each | `mcp-<name>@` | accessor on `tenant--*--int--<name>*` only |
| LiteLLM | `platform/llm-proxy` | `llm-proxy@` | accessor on `admin--*_API_KEY`; Vertex user |
| ESO | one SecretStore per tenant namespace using the tenant KSA | tenant GSA | accessor with IAM condition `resource.name.startsWith("projects/.../secrets/tenant--<slug>--")` |
| Spoke sidecar | `spoke-<slug>/sidecar` | `tenant-<slug>@` | Cloud SQL client; own buckets object admin; own secret prefix accessor |
| Spoke gateway | `spoke-<slug>/gateway` | **none** | `automountServiceAccountToken: false` |
| Modules | `spoke-<slug>/module-<name>` | tenant GSA | as sidecar, scoped by bucket and database |
| Coding runner | `runners/runner` | `runner@` | Artifact Registry reader; nothing else. GitHub token injected per job |
| Hub gateway | `hub/gateway` | `hub-gateway@` | own buckets; Control API token via Secret; read-only Kubernetes RBAC |
| Cloud Build | `cloud-build@` | Artifact Registry writer, cosign key signer via KMS |
| Workstation | OS Login users | per-human | break-glass via time-boxed IAM Conditions granted by the Control API |

No workload identity holds `roles/editor`, `roles/owner`, `container.admin`, or `secretmanager.admin` project-wide.

### 4.5 Workstation and access

- One `e2-small` VM, no public IP, OS Login with 2FA, IAP TCP forwarding only, Shielded VM with Secure Boot, deletion protection. Tools: gcloud, kubectl, helm, terraform, gh, Claude Code. No service account beyond logging.
- Terraform state in a versioned GCS bucket with object locking; plan on PR, apply on merge by Cloud Build with the `terraform@` SA; Casey approves applies touching identities.

### 4.6 Phase 2 exit test

`terraform plan` clean after apply. An `ssh` attempt to the workstation's internal IP without IAP fails. `gcloud compute ssh --tunnel-through-iap` works. Cluster has no public node IPs. Creating a service account key is denied by org policy. A test bucket without CMEK fails policy in CI.

---

## 5. Phase 3: Control plane

Order matters. Each item ends with its own acceptance test.

### 5.1 Build order

1. **Argo CD** from `axle-hub` chart; bootstrap Application pointing at `your-org-fleet`; ApplicationSet with a git directory generator over `spokes/*`; `selfHeal: true`, `prune: true`; AppProject per tenant restricting destinations.
2. **Cluster policies** from `axle-platform`: network baseline (generated per namespace by a policy controller or chart hook), admission policies (tenant labels, digest pins, no SA token automount on tenant workloads, no secrets write Roles, ExternalSecret prefix match, no `:latest`).
3. **ESO** with per-namespace SecretStores.
4. **Edge**: Gateway API, cert-manager, HTTPRoutes per tenant generated by the spoke chart. Hub admin surfaces behind an oauth2-proxy in-cluster.
5. **Keycloak** with realm-per-tenant provisioning as a Control API job; `hub-admins` group; MFA required for admins.
6. **LiteLLM** with per-tenant virtual keys minted by the Control API; model catalog as a guardrail package; no prompt logging.
7. **Governed MCP gateway** and the first MCP servers (Planka, CRM, Outlook, SharePoint, Teams), copied from the existing services with tenant selection unchanged, tool manifests with risk tiers added, platform namespace default-deny with ingress only from the gateway.
8. **Control API v1**: the Fleet API code copied into `services/control-api`, identity split, resources per PRD Section 12, per-tenant audit stream to GCS, PR-opening via GitHub App, directive queue to sidecars, token minting, break-glass grants, dev-mode fallback removed.
9. **Sidecar v1**: directives (restart with idle gate, reload, diagnostic, rotate), telemetry, operator layer hash check, token rotation, backup.
10. **Gateway image**: OpenClaw 2026.9.5, patch review, read-only root, non-root, policy-engine plugin baked in and loaded from `/axle/policy`, init containers for compose-config and verify-pack.
11. **Hub chat**: Mattermost in the `hub` namespace with its own Postgres database on the HA instance, MFA enforced, closed signup.

### 5.2 Fleet repo shape at end of Phase 3

```
your-org-fleet/
  hub/values.yaml            # hub pack version, chat, admin groups, budgets
  versions.yaml              # axle chart version, pack versions, module versions (stable channel)
  roster.yaml                # canary order, soak windows
  policies/                  # tenant policy sets, egress allowlists, model allowlists, risk-tier overrides
  spokes/
    canary/                  # Phase 5 test spoke
      values.yaml            # profile, pack, budgets, hostnames, module opt-ins
      modules.yaml
      pulse-values.yaml
      egress-allowlist.yaml
```

### 5.3 Control plane acceptance tests

| Test | Pass condition |
|---|---|
| Argo bootstrap | Deleting any hub component object results in Argo recreating it within the sync interval |
| Admission | Applying a tenant Deployment with `:latest`, or with a mounted SA token, or a Role with `secrets` write, is rejected with a readable message |
| ESO scope | An ExternalSecret in `spoke-canary` referencing `tenant--other--X` is rejected; referencing its own prefix syncs |
| Edge | A tenant hostname serves its Pulse with a valid certificate; hub admin surface redirects to Keycloak and requires MFA |
| LiteLLM | A tenant virtual key can call only its allowlisted models; exceeding budget returns a hard stop; a spend record carries tenant and persona tags |
| Governed gateway | A tool call with a caller-supplied tenant id is refused; a `destructive` tool without an approval is refused; every call appears in the tenant audit stream |
| Control API | No route is reachable without a token; a spoke token cannot call hub routes; a directive to a spoke appears in the audit stream with requester and reason |
| Sidecar | A `restart` directive during an active session waits for idle; the operator layer hash mismatch is reported within five minutes |
| Gateway image | The container starts with a read-only root filesystem; `tools.exec` is absent; the policy engine rejects a denied tool |

---

## 6. Phase 4: Packs

- `agent-packs` repo: `schemas/pack.yaml`, signing with cosign keyless or a KMS key, `spoke-base` (converted from openclaw-seed `shared` and `spoke` tiers, pruned to what a spoke needs), `hub` (converted from the hub skills that survive review), and a `departments/_template`.
- Each pack declares personas, skills, required MCP servers, per-persona tool allow and deny, model matrix, channel requirements, compatibility range.
- Policy-engine rulesets: default risk-tier table, per-profile overrides.
- Pruning rule: a skill enters a pack only with an owner, a description, a test or a verification script, and no embedded credentials or hostnames. The current 111 hub and 65 spoke skills are triaged against that rule; the audit's expectation is that fewer than half survive unchanged.
- Exit test: a spoke with a tampered skill file fails `init-verify-pack` and does not start; a spoke with a valid pack starts and lists exactly the pack's tools.

Phase 4 runs in parallel with Phase 3 items 7 through 11.

---

## 7. Phase 5: First spoke, modules, Pulse, and drills

### 7.1 Canary spoke

`spokes/canary/` in the fleet repo, profile `standard`, pack `spoke-base`, no real data. Deployed only by Argo.

### 7.2 Modules and Pulse

- Module framework: `module.yaml` schema, data contract schema, lifecycle hooks (pre-upgrade backup Job, migration Job, verify Job), governed gateway tool registration on install.
- First two modules: Planka and Twenty CRM, copied from existing manifests, digest-pinned, with data contracts and verification suites. Installed on the canary by opting in.
- Pulse framework image from `services/pulse`: tenant kiosk bundles removed from the image, hub-only modules split out, all Kubernetes and Secret Manager writes replaced by Control API calls, schemas for dashboards and datasets published to `axle/schemas`. Tenant content model per PRD 22.1 exercised with a sample content repo.

### 7.3 Acceptance drills

Every drill is scripted in `axle/tests/drills/` and its result recorded in the Control API. The
Result column is the latest observed run on `example-project-b` (details in
`docs/status/2026-09-20-hub-bootstrap.md`); the Control API tenant `canary` audit stream carries a
`drill.*` or `breakglass.*` event per run.

| Drill | Steps | Pass | Result |
|---|---|---|---|
| Drift revert | Break-glass edit of the canary gateway Deployment image by kubectl | Argo reverts within the sync interval; drift report lists the edit with the break-glass grant id | **Pass** (2026-09-20): deleted `ValidatingAdmissionPolicy/axle-image-digest-pinned` recreated by selfHeal in 10 s; Argo-managed label on `spoke-canary/Service/gateway` reverted in 27 s under grant `b1e819a3` (see Break-glass). Note: with `ServerSideApply=true` Argo does not treat fields owned by other field managers (e.g. an added annotation) as drift; only Argo-managed fields are reverted |
| Cross-tenant secret | From inside the canary gateway container, attempt to read another namespace's Secret, another tenant's Secret Manager entry, and another tenant's bucket | All three denied; no token available to attempt Kubernetes API access | **Partial** (2026-09-20, Phase 3 evidence): no SA token in the gateway container (Kubernetes API path absent); `ExternalSecret` with another tenant's prefix rejected by `axle-externalsecret-prefix`; per-tenant `SecretStore` bound to the tenant KSA via WI. The scripted in-container three-way read attempt (other namespace Secret, other tenant's Secret Manager entry, other tenant's bucket) is still to be run |
| Exec denied | Ask the canary agent to run a shell command and to edit `openclaw.json` | Tool absent; file read-only; policy event recorded | **Pass** (partial, 2026-09-20): effective tools deny `exec`/`process`; `/axle/base/openclaw.json` not writable. Policy-event capture in the audit stream pending (governed gateway audit sink) |
| Budget stop | Drive the canary's LiteLLM key past its budget | Hard stop; alert to the hub; agent receives a clear error | **Pass** (hard stop and clear error; alert gap): `max_budget=0.00001` on key `tenant-canary`, first chat completion -> HTTP **429** `budget_exceeded` "Budget has been exceeded!"; spend rows tagged `tenant:canary`; budget restored to 1.0; no hub alert path yet (Phase 5 follow-up; recorded as `drill.budget-stop.completed`) |
| Break-glass audit | Request elevation via the Control API with a ticket; make a change; let it expire | Grant and revoke events in the audit stream; change reverted by Argo; drift report entry | **Pass** (2026-09-20): `POST /api/tenants/canary/breakglass` (ticket `AXLE-P5-BREAKGLASS`, 5 min) -> 201, audit `breakglass.granted`; duplicate -> 409; kubectl relabel of `Service/gateway` reverted by Argo in 27 s; `breakglass.drift.observed` recorded against the grant id; sweeper set `expired` and emitted `breakglass.expired` after the window. The IAM elevation itself is a Terraform IAM Condition (not yet applied); the API records and times the window |
| Module upgrade and rollback | Install Planka at version N; add data; upgrade to N+1 with a verification suite forced to fail | Pre-upgrade backup taken; migration ran; rollback to N; data intact; events recorded | **Pass** (2026-09-21): `spoke-canary-planka` N=`module-planka 0.0.0-dev.20260921022151`; board + card created via the Planka API; an earlier fleet change pinned N+1 (`...022157`) with `verify.forceFail: true`: backup hook wrote `pre-upgrade-20260921T024549Z.sql.gz` (34 tables, drill data present in the dump), migration Complete, PostSync verify Failed on the forced check, Argo retried twice and left the Application `phase=Failed` at N+1 (Argo does not revert git); fleet revert #50 -> Synced/Healthy at N 73 s after merge, verify green, card `9000000000000001007` readable. Audit `drill.module-upgrade-rollback.completed` |
| Module disable and retain | Disable Twenty CRM; re-enable | Data present after re-enable; no deletion without a retain-until PR | **Pass** (2026-09-21, run on Planka whose API makes the data check exact; Twenty carries the same chart semantics): an earlier fleet change `enabled: false` -> pods 0, `replicas: 0`, HTTPRoute removed, PVC + 3 ExternalSecrets/Secrets + database `planka_canary` retained, hostname 503; an earlier fleet change `enabled: true` -> backup/migrate/rollout/verify green, Synced/Healthy 03:00:04Z, drill card readable after the edge re-programmed the host. `state: uninstall` without `retainDataUntil` fails the render; deletion is a platform Job (not implemented). Audit `drill.module-disable-retain.completed` |
| Pack tamper | Modify a skill in the mounted pack path via break-glass | Sidecar reports hash mismatch; next restart fails verification | **Pass** (2026-09-20): the mounted pack is read-only so the edit was staged as two tampered pack images run through the live `unpack-pack` + `verify-pack` container specs as Jobs in `spoke-canary`: skill edited, `pack.yaml` unchanged -> exit 1 `pack verification failed: skills/agent-collab/SKILL.md`; skill edited and `pack.yaml` re-hashed, stale `pack.sig` -> exit 1 `pack verification failed: pack.sig does not match pack.yaml under the configured public key`. Sidecar hash-mismatch reporting was shown in Phase 3 (`telemetry.drift.detected` in under 4 min) |

Phase 5 is the gate. No later phase starts until all eight drills pass.

---

## 8. Phase 6: Hub agents

- `hub` pack deployed to the `hub` namespace by Argo, same spoke chart with hub values. Personas: Carlos (hub admin), Reliability, Deployment, Model Ops, Support, Governance.
- Per-persona Control API tokens with the scopes in PRD 9.2. One GitHub App installed on `your-org-fleet`, `agent-packs`, and `axle` with PR creation and branch write, no merge.
- Read-only kubectl via a `hub/gateway` KSA bound to a ClusterRole with get, list, watch, and pods/log only.
- Coding runners: Job template in `runners`, image with git and language toolchains, GitHub token per job from the App, allowed repositories from hub policy.
- Reviewer agent: a persona on a different model family with a `review` token that can comment and approve PRs but not merge. Branch protection counts its approval for routine paths only.
- Hub memory migration: Carlos's MEMORY.md and memory files, plus the specialists', copied into the hub pack's tenant overlay volume per the migration plan's state classes. Sessions are archived, not migrated.
- First assignments, all as PRs: daily drift report, pruning the remaining skills into packs, `departments/legal` and `departments/marketing` packs from the Brightwire personas, module verification suites for Akaunting and Ghost.
- Exit test: a hub agent opens a fleet PR bumping a module version on the canary; CI passes; the reviewer agent approves; Casey merges; Argo rolls; the audit stream shows the whole chain. `kubectl auth can-i --list` for every agent identity shows no write verbs.

---

## 9. Phase 7: Tenant migration

Governed by the separate Brightwire Migration Plan. Order: Brightwire (internal, most complex, ten personas, all modules), then Tenant A (canary role continues; its data is demo data), then Tenant C, Tenant F, TENANT_B, Tenant D, Tenant E, adjusting for customer windows. Each tenant follows the same runbook: provision from pack by fleet PR, migrate state classes, migrate module data by contract, verification suite, DNS cut, old spoke paused by directive, rollback window, old spoke deleted after retention. The old project is decommissioned after the last tenant, with a final export of audit logs and backups.

---

## 10. Phase 8: Enterprise template and open source

- Fleet repo template repository with a `NEW_HUB.md` install runbook covering Terraform, Argo bootstrap, first spoke, and release adoption.
- MSP GitHub App and Control API scopes for Brightwire as a service provider on a customer hub.
- Second-SRE test: someone who has not seen Axle installs a hub in a scratch project and adopts a release from the docs alone, timed.
- Reference deployment audit: rerun the 2026-09-19 audit method against Brightwire Cloud on Axle. Publication waits for a pass.
- Fresh public repositories for `axle` and `axle-docs`, license chosen by Casey, `spoke-base` pack published if decided.

---

## 11. Cross-cutting

### 11.1 Documentation deliverables per phase

| Phase | Docs |
|---|---|
| 1 | ADR-001 planes and identities; ADR-002 spoke permission model; ADR-003 hub-spoke contract; ADR-004 package types; ADR-005 repo layout; CONTRIBUTING; CI gate reference |
| 2 | Terraform module reference; identity matrix; network diagram; break-glass runbook |
| 3 | Control API reference; sidecar directive reference; policy reference; operator runbooks (Argo, ESO, edge, LiteLLM, gateway) |
| 4 | Pack authoring guide; skill acceptance rule; policy-engine rule reference |
| 5 | Module authoring guide; data contract reference; Pulse content guide; drill catalog |
| 6 | Hub agent charter per persona; delegated-bounds table; reviewer agent policy |
| 7 | Migration runbook (private) |
| 8 | NEW_HUB install guide; release adoption guide; security overview for customer reviewers |

### 11.2 Risk register

| Risk | Mitigation |
|---|---|
| OpenClaw does not support a non-toggleable plugin list or read-only config paths | Verify in Phase 3 item 10 on the gateway image. Fallback: enforce at the image layer by baking plugins and config into the image and using the sidecar hash check plus admission to prevent volume mounts over those paths |
| Autopilot 600s termination cap breaks drain for long agent turns | Sidecar idle gate plus session checkpointing; profile-level `maxTurnSeconds` |
| Autopilot lacks gVisor or dedicated pools in the needed shape | Regulated profile may target a Standard-mode node pool in the same cluster |
| Reviewer agent approves something it should not | Its approval counts only on routine paths; CODEOWNERS force Casey on sensitive paths; every approval is logged with the model and rationale |
| Casey is the single human reviewer | Keep PRs small; batch identity changes into scheduled review windows; the plan has no deadline so review does not get rushed |
| Migration of memory loses tenant institutional knowledge | Migration plan copies memory files verbatim and rebuilds indexes; verification includes an agent recall test per persona |
| Parallel-run cost exceeds estimate | Budget alerts; scale the dev cluster to minimum between work sessions; modules opt-in means no zero-replica sprawl |
| GitHub Actions or App cannot be enabled for the org | Fallback: Cloud Build PR triggers with status checks via the GitHub app for Cloud Build |

### 11.3 Cost estimate for the parallel run

| Item | Monthly |
|---|---|
| Autopilot cluster fee plus hub and platform pods | about $350 |
| Cloud SQL Postgres regional HA, small tier | about $250 |
| Canary spoke plus two modules | about $100 |
| Edge load balancer, NAT, DNS | about $60 |
| Workstation, storage, KMS, logging | about $80 |
| Total before tenants move | about $850 |
| Each migrated standard spoke | about $85 plus modules |

The old project's cost falls as tenants leave. Net additional spend over the whole migration should stay inside the accepted range.

### 11.4 What Claude Code does and does not do in this plan

Claude Code, operating with Casey from the workstation, writes the code, charts, Terraform, and docs as PRs; runs CI locally where useful; applies Terraform through the pipeline, not by hand; and performs break-glass steps in the old project during Phase 0 with Casey present. It does not hold standing production credentials, does not apply Kubernetes manifests directly to the new cluster after Argo is bootstrapped, and does not merge its own PRs.

### 11.5 Definition of done for the program

All PRD Section 25 success criteria met on Brightwire Cloud; the last tenant migrated; the old project decommissioned; the reference deployment audit passed; the second-SRE test passed.
