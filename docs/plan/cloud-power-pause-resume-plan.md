# Governed pause and resume of deployment cloud resources: implementation plan

| Field | Value |
|---|---|
| Status | locked (owner decisions recorded 2026-12-14, section 8; Azure first, Google Cloud second) |
| Author | hub admin seat (premium session), for Casey |
| Reviewer(s) | Casey (owner: decisions in section 8, IAM units); Axle Maintainer (dispatch) |
| PRD | none: the acceptance criteria on `brightwire-ai/axle#2209` are the requirement |
| Date | 2026-12-14 |
| Cost estimate | dev: phase A (Azure) about 7 runner days plus 1 owner day; phase B (Google Cloud) about 3 runner days · run: under 5 USD per month per installation (section 7) |

## 1. Summary

An installation that nobody is using still pays for its cluster nodes and database compute. This plan lets the hub agent and the hub admin assistant see what an installation can pause, preview a pause or resume, and record it as a plan that a human hub admin approves before anything runs. It builds on the hub admin assistant's existing plans and kit actions for preview, approval, idempotency and audit. The stop and start calls are made by a small provider-native runner that lives outside the cluster, because a Control API cannot verify or undo the stop of the cluster it runs on. The work runs in two phases by owner decision: Azure installations first (phase A), Google Cloud second (phase B). It replaces the hand-run `az aks stop` steps in the Azure runbooks, the out-of-repo `demo-power` script, and the unbuilt hibernation option of Azure plan unit A17.

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Stop and start code | None in this repository. The Azure runbooks tell a person to run `az aks stop` and `az postgres flexible-server stop`. | `brightwire-ai/axle:docs/runbooks/azure-foundation.md` (line 783), `docs/runbooks/azure-hub-install.md` |
| Hibernation option | Specified as plan unit A17 (PRD F21): a Terraform hibernation schedule. Not built. | `brightwire-ai/axle:docs/plan/azure-enterprise-deployment-plan.md` (unit 27), `docs/prd/azure-enterprise-deployment-prd.md` |
| `demo-power` | Named by the cost standard as the demo overlay. Not in this repository. | `brightwire-ai/axle:docs/runbooks/azure-cost-standard.md` (lines 92-94), `brightwire-ai/axle#1481` |
| Plans and kit actions | Preview with a plan hash, approval by a live human hub admin in chat, an idempotent outbox, server executors, an `unknown` state that is reconciled and never retried, and an audit record of requester, approver, executor and outcome. | `brightwire-ai/axle:services/control-api/src/plans.js`, `services/control-api/src/plans-contract.js` |
| Who may record a plan | The hub token, a human hub admin, or the restricted assistant with `assistant:plans-write`. A hub-agent persona may not. | `brightwire-ai/axle:services/control-api/src/plans.js` (`_assertPlanCaller`) |
| Kit action defaults | `actions.allow: []`: an action is off until an installation's policy overlay allows it. Protected effects cannot be planned for in-hub execution. | `brightwire-ai/axle:kit/hub-admin-assistant/policy-defaults.yaml`, `kit/hub-admin-assistant/security-floor.yaml` |
| Requests workflow | Tenant-scoped change requests whose execution is mostly a fleet pull request or a directive. No installation-level kind, and adding a kind means editing five places. | `brightwire-ai/axle:services/control-api/src/requests.js` |
| Cloud access from the Control API | REST with workload identity on both providers. Read-only on Azure Resource Manager. No role that can stop or start a cluster, a database or a virtual machine on either provider. | `brightwire-ai/axle:services/control-api/src/cloud/identity.js`, `terraform/azure/modules/identities/main.tf`, `terraform/gcp/modules/identities/main.tf` |
| Closest existing tool | `cloud_cost_report`: MCP tool, fleet route, audit event, per-provider adapters, an opt-in reader role. | `brightwire-ai/axle:services/mcp-axle/src/edge.js`, `services/control-api/src/cloudcost.js` |
| Ownership marks | Azure resources carry `axle-installation` and `axle-plane` tags. Google Cloud resources carry `axle-env` and `axle-managed-by` only. | `brightwire-ai/axle:terraform/azure/envs/_template/main.tf`, `terraform/gcp/envs/example-env/main.tf` |
| Tenant-level hibernation | A fleet pull request sets `gateway.replicas: 0` for one spoke. This plan does not change it. | `brightwire-ai/axle:docs/operations/fleet-operations-guide.md` |
| Cold start after a resume | Agent gateways can stay Pending on a two-worker cluster. | `brightwire-ai/axle#1707` |

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| Q1 | Requests or plans as the base? | Decides how much new approval and audit code is written. | Plans. They already carry preview, hash, human approval, outbox, reconciliation and audit, and they are installation-level. Requests are tenant-scoped. (`plans.js`, `requests.js`) | answered |
| Q2 | Can the Control API execute the stop itself? | It runs on the cluster it would stop. | No. It would lose its process before it could verify, and it could never run the resume. An out-of-cluster runner is required. | answered |
| Q3 | What can each provider pause, and what keeps billing? | Acceptance criterion 1. | Draft matrix in section 4.2 from provider behaviour. Unit 1 re-reads the provider documentation for each row and records the link. | answered (to re-verify in unit 1) |
| Q4 | Can a hub agent record a pause plan? | Acceptance criterion 2 names both roles. | Not today. Decision D2: a hub-agent persona may record, never approve, these two plans. | answered |
| Q5 | Where do the live demonstrations run? | The only Google Cloud root also hosts the platform hub. | Decision D3: on Tenant A, in its Azure tenant. No live run on Google Cloud in this round. | answered |

### 3.2 What was read

- `brightwire-ai/axle:services/control-api/src/plans.js`, `plans-contract.js`, `hub-admin-policy.js` — plan recording, approval, execution, audit, action validation.
- `brightwire-ai/axle:kit/hub-admin-assistant/` (`actions/*/action.yaml`, `policy-defaults.yaml`, `security-floor.yaml`) — action shape, default-off, protected effects.
- `brightwire-ai/axle:services/control-api/src/requests.js`, `app.js` — request kinds, approval, apply, audit.
- `brightwire-ai/axle:services/control-api/src/cloud/` and `cloudcost.js`, `foundry.js` — cloud identity and the read-only adapters.
- `brightwire-ai/axle:services/mcp-axle/src/edge.js`, `allowed-tools.js`; `services/control-api/src/scopes.js` — tool catalog and scopes.
- `brightwire-ai/axle:terraform/azure/` and `terraform/gcp/` — owned resource types, identities, role assignments, tags and labels.
- `brightwire-ai/axle:docs/runbooks/azure-cost-standard.md`, `azure-foundation.md`; `docs/adr/ADR-017-tenant-a-is-the-feature-testbed.md`; `docs/maintainers/policy.md`; `MAINTAINER.md`.
- `brightwire-ai/axle#2209`, `#1481`, `#1707`.

### 3.3 Findings that change the plan

- The Control API cannot stop its own cluster and report on it. Section 4.1 puts execution in a runner outside the cluster.
- With a runner, the Control API needs no stop or start role at all, only the right to start a runner run and read state. Section 4.4.
- Google Cloud Autopilot has no cluster stop. Its row in section 4.2 is "unsupported", with tenant-level scale to zero named as the lever.
- Azure restarts a stopped PostgreSQL flexible server by itself after seven days. Section 4.3 adds a keep-paused check.
- Plans run one action per plan. Section 4.3 makes the pause one action over a fixed set and puts per-resource results in the outcome.

### 3.4 Exit

`plan_ok`. The owner decided D1 to D3 on 2026-12-14 (section 8).

## 4. Target design

### 4.1 Shape

```mermaid
flowchart LR
  A[Hub agent or hub admin assistant] -->|cloud_power_inventory| C[Control API]
  A -->|record plan: cloud-power-pause or -resume| C
  H[Human hub admin] -->|approves the plan hash in chat| C
  C -->|start run: plan id, plan hash, operation| R[Power runner, outside the cluster]
  R -->|stop or start, in order, then read back state| P[(Cluster, databases, virtual machines)]
  R -->|result record| S[(Audit object store)]
  C -->|reconcile on next start| S
  T[Schedule or operator, when the Control API is down] -->|resume| R
```

- **Control API (core).** Serves the inventory, records the plan, checks the approval, starts the runner, and reconciles the result. It knows only its own installation.
- **Power runner (Terraform, per installation, opt-in).** A provider-native workflow with its own identity: a Logic App on Azure. The same contract fits a Workflow on Google Cloud, which is deferred (decision D3). Its target list is fixed at `terraform apply`. A caller passes an operation (`pause` or `resume`), a plan id and a plan hash, never a resource id.
- **Result record.** The runner writes one record per run to the installation's audit object store: plan id, plan hash, operation, and for each resource the provider operation, the provider's answer and the state read back afterwards.

### 4.2 Support matrix (draft; unit 1 ships it as data and re-verifies each row)

| Provider | Resource | Pause / resume | Service impact | Keeps billing while paused |
|---|---|---|---|---|
| Azure | Kubernetes cluster (AKS) | stop / start | Everything on the cluster is down, the Control API included. | Persistent disks, public addresses. |
| Azure | PostgreSQL and MySQL flexible servers | stop / start | Databases unavailable. | Storage and backups. Azure restarts a stopped PostgreSQL server after seven days. |
| Azure | Application Gateway for Containers, NAT gateway, public addresses | unsupported: no stop operation | none | Full charge. |
| Azure | Container registry, key vaults, private endpoints, storage, log workspace, DNS zone, bot service | unsupported: no stop operation | none | Full charge (usage-based parts fall to near zero). |
| Google Cloud | Autopilot cluster | unsupported: no cluster stop | none | Cluster fee. Pod charges fall only when workloads scale to zero (tenant-level hibernation). |
| Google Cloud | Cloud SQL instance | stop / start (activation policy) | Databases unavailable. | Storage and reserved addresses. |
| Google Cloud | Compute Engine instance (workstation) | stop / start | That machine is off. | Disks and reserved addresses. |
| Google Cloud | Cloud NAT, load-balancer addresses, registry, buckets, keys, DNS | unsupported: no stop operation | none | Full charge. |
| Google Cloud | Cloud Run render | not needed: already scales to zero | none | none when idle |

Deleting anything is outside this workflow. The runner's role has no delete permission.

### 4.3 Behaviour

- **Pause sets, not free targets.** An installation's Terraform declares its pause set (for example cluster plus databases). The inventory shows the set, each member's live state, and every owned resource the set leaves out, with the reason.
- **Order.** Pause stops the cluster, waits, then stops the databases. Resume starts the databases, waits, then starts the cluster.
- **Preview.** Recording the plan returns the set, the order, the expected impact, the continuing charges, and the resume route. The plan hash covers all of it. A changed set invalidates the plan.
- **Approval.** Always a human hub admin, through the existing plan approval. Both actions are barred from `auto_run`.
- **Resume when the Control API is down.** Pause requires a resume route chosen at preview: a wake time held by the runner's own schedule, or "until an operator resumes". An operator with the installation's cloud access can start the runner's resume run directly. That is the documented recovery path, and the Control API records it when it starts.
- **Retries.** The runner reads state first. Stopping a stopped resource is a success with `already-stopped`. The run is keyed by plan hash, so a repeated start returns the first run.
- **Partial failure.** Each resource has its own result. If any step fails the outcome is `partial`, the plan closes as failed with the per-resource table, and the next plan offered is a resume (to roll back) or a pause (to finish).
- **Keep paused.** While a pause is in force the runner checks daily and stops a resource the provider restarted, and adds that to the record.
- **Reconciliation.** A pause plan moves to `unknown` when the runner starts, by design. On its next start the Control API reads the result records and closes the plan with the verified outcome, and it records any resume it did not start itself.

### 4.4 Ownership, isolation and least privilege

- The runner's custom role allows read, stop and start on the member resources only, and is assigned at those resources, not at a resource group or subscription.
- The Control API identity gets one new grant: start a run of its own installation's runner, and read resource state for the inventory. Both are opt-in, like the cost reader role.
- A request cannot name another installation's resource, because no request carries a resource id. The inventory lists only resources that carry this installation's ownership mark. Unit 3 adds that mark on Google Cloud, where it is missing, so the inventory there is exact.
- A platform hub has no route to pause a customer installation. Each installation's own Control API and runner do it. Spoke agents get neither tool.
- Cloud power is added to the security floor as a restricted action class: never `auto_run`, always a human approval, allowed per installation only through its policy overlay.

## 5. Work breakdown

Phase A delivers pause and resume for Azure installations, end to end, and is built first. Phase B adds Google Cloud and starts after phase A is demonstrated on Tenant A. Unit numbers match the issue titles.

One issue and one draft pull request per unit. Units 2 and 3 change IAM, and units 4 and 5 touch `kit/**`, `plans*` and `scopes*`, so the owner merges them (`docs/maintainers/policy.md`).

| # | Unit | Owner (persona / runner / human) | Depends on | Definition of done (machine-checkable where possible) | Spoke check (spoke, test message, expected result) | Estimate |
|---|---|---|---|---|---|---|
| 1 (A, `#2238`) | Support matrix as data (`schemas/`), Azure rows verified with a provider documentation link per row; read-only `GET /api/fleet/cloud-power` and MCP tool `cloud_power_inventory` for the hub admin, the hub agent and the assistant, with the Azure adapter; runbook page. On another provider the route answers "not supported yet". | coding agent | none | Tests cover the Azure adapter from fixtures, an unsupported resource with its reason, a resource without this installation's mark being left out, and a spoke token refused. `make lint test` green. | none: installation-level, no spoke sees it | 1.5 days |
| 2 (A, `#2239`) | Azure Terraform module `hibernation` (plan unit A17): runner, identity, custom role, pause set, optional weekly schedule, daily keep-paused check, result records. Off by default. | coding agent; owner merges (IAM) | 1 | `terraform validate` and module tests green. On Tenant A: a manual pause run and resume run each leave a result record whose read-back states match. Label `test:tenant-a`. | none | 2 days |
| 4 (A, `#2241`) | Kit actions `cloud-power-pause` and `cloud-power-resume`, server executor that starts the runner, reconciliation from result records, audit fields, partial-failure outcome, security-floor entry. A plan on an installation without a runner is refused with that reason. | coding agent; owner merges | 2 | Tests: approval required, stale hash refused, repeat start returns the first run, partial failure reported per resource, `unknown` plan closed from a result record, action refused when the overlay does not allow it. | none | 2 days |
| 5 (A, `#2242`) | Request path for both roles: MCP tool `cloud_power_request` (records the plan), scopes, and the hub-agent rule from D2 | coding agent; owner merges | 4 | Tests: the assistant and the hub agent can each record a plan and neither can approve; a spoke token is refused; a request carrying a foreign target is refused. | none | 1 day |
| 6 (A, `#2243`) | Demonstrations and hand-over on Tenant A, in its Azure tenant: pause, resume, an unsupported resource and a denied cross-installation request; move Tenant A from its hand-built schedule to the module; update the Azure runbooks and the cost standard | hub admin seat with the Tenant A hub admin assistant | 1, 2, 4, 5 | The four results posted on `#2209`, citing the adopted release. The reporter's `## Verification` reply. | none | 1 day |
| 3 (B, `#2240`) | Google Cloud inventory: the `axle-installation` label on owned resources, the opt-in read grant, the Google Cloud inventory adapter and verified matrix rows | coding agent; owner merges (IAM) | 6 | `terraform validate` green. Inventory tests show labelled resources, the Autopilot cluster as unsupported, and Cloud SQL and the workstation as "supported, runner not installed". | none | 1.5 days |
| 7 (B, not filed) | Google Cloud power runner module with the same contract (Workflow, service account, custom role) and a live pause and resume | coding agent; owner merges (IAM) | 3, and a Google Cloud test installation | Module tests green. A run on the test installation leaves a matching result record. | none | 2 days |

## 6. Verification and acceptance

| `#2209` criterion | Proven by |
|---|---|
| Inventory with operations, impact, continuing charges, unsupported cases | Unit 1 tests; `cloud_power_inventory` output on Tenant A (unit 6). Google Cloud in unit 3. |
| Preview, audited request, operator approval, ownership and isolation, least privilege | Units 4 and 5 tests; role definitions in units 2 and 3 reviewed by the owner |
| Reversible operations only, data and configuration preserved | Role definitions carry no delete permission (unit 2, later unit 7); resume run in unit 6 |
| Record of requester, approval, target, operation, verified result; safe retries; partial failure and recovery | Unit 4 tests; the plan audit rows and result records from unit 6 |
| Demonstrated on both providers | Azure: unit 6 on Tenant A, which completes phase A. Google Cloud: units 3 and 7 in phase B. The owner sequenced it this way on 2026-12-14 (D3). |

tenant-a is the testbed for every Azure check (ADR-017). Checks run inside its awake window.

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development (LLM spend, runner minutes, human hours) | phase A about 7 coding-agent days, phase B about 3, 1 owner day for IAM review and merges | Section 5 | 1.5 x |
| Run cost (monthly: compute, storage, egress, third-party) | under 5 USD per installation | A consumption workflow that runs a few times a week, and small result records | |
| Cost avoided or removed | Azure: about 65 percent of compute while paused (estimate). A weekend-only pause on Tenant A saves about 140 USD per month (estimate from its budget, not reconciled against billing). | `docs/plan/azure-enterprise-deployment-plan.md`; Tenant A hub admin notes | |

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| A paused installation cannot be resumed because the Control API is down | Certain by design / high | Resume lives in the runner: schedule or direct operator start. Unit 6 proves it. |
| Cold start leaves gateways Pending after resume | Likely on two-worker clusters / medium | `#1707` (priority classes). Until it lands, the runbook keeps the manual fix. |
| Provider restarts a stopped database | Certain on Azure after seven days / low | Daily keep-paused check. |
| The runner's role is wider than needed | Low / high | Assigned per resource; owner reviews units 2 and 3; no delete permission. |
| A pause hits an installation people are using | Low / high | Human approval of a preview that states the impact; action off by default; cooldown from policy. |
| Rollback of the feature | — | Remove the two actions from the overlay's allow list; set the Terraform option off, which removes the runner and its role. |

Open questions for a human: none.

Decisions (Casey, 2026-12-14):

- **D1. Execution outside the cluster.** Decided: the runner in section 4.1. The Control API gets no stop or start rights.
- **D2. Hub agent.** Decided: a hub-agent persona may record, never approve, plans for these two actions only.
- **D3. Demonstration target and order.** Decided: Azure first, demonstrated on Tenant A in its Azure tenant. Google Cloud second, as phase B, after phase A is demonstrated. Nothing on a Google Cloud root is paused in phase A.
- **Build lane.** Decided: the owner's internal development lane (`MAINTAINER.md`, Issue to draft pull request, step 4). The hub admin seat dispatches hub coding runners per unit; the owner merges.

## 9. Sources

- `brightwire-ai/axle#2209` — the requirement and acceptance criteria
- `brightwire-ai/axle#1481` — central Azure cost standard; demo hibernation overlay
- `brightwire-ai/axle#1707` — gateways Pending after a cold start
- `brightwire-ai/axle:services/control-api/src/plans.js` — plan recording, approval, execution, audit
- `brightwire-ai/axle:services/control-api/src/requests.js` — request kinds and scope
- `brightwire-ai/axle:kit/hub-admin-assistant/policy-defaults.yaml`, `security-floor.yaml` — default-off actions, protected effects
- `brightwire-ai/axle:services/control-api/src/cloud/identity.js`, `cloudcost.js` — cloud identity; the cost report as the analog
- `brightwire-ai/axle:terraform/azure/modules/identities/main.tf`, `terraform/gcp/modules/identities/main.tf` — current role assignments
- `brightwire-ai/axle:terraform/azure/envs/_template/main.tf`, `terraform/gcp/envs/example-env/main.tf` — owned resources, tags and labels
- `brightwire-ai/axle:docs/plan/azure-enterprise-deployment-plan.md` — unit A17
- `brightwire-ai/axle:docs/runbooks/azure-cost-standard.md`, `azure-foundation.md` — manual hibernation today
- `brightwire-ai/axle:docs/maintainers/policy.md`, `MAINTAINER.md` — who accepts, dispatches and merges
- `ADR-017` — Tenant A is the feature testbed

## Implementation status

- 2026-12-14 — plan drafted (P0 research phase), PR `brightwire-ai/axle#2226`
- 2026-12-14 — owner decided D1 to D3; plan locked
- 2026-12-14 — owner set the order: Azure first (phase A), Google Cloud second (phase B); build started in the internal lane
