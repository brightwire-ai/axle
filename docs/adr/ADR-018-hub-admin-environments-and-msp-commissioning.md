# ADR-018: Hub admin assistant environments, Brightwire ops bots, and MSP commissioning hand-off

- **Status:** Accepted 2026-12-26.
  - **Supersedes from [hub-admin-assistant-kit-prd.md](../prd/hub-admin-assistant-kit-prd.md):** non-goal **X2** (rejecting per-deployment VMs in favor of macOS users alone).
  - **Restates and extends:** **AK-D2** (separating attended operator credentials from unattended read-only runtime credentials) and **AK-D8** (retiring the legacy Grok Bot hub-admin webhook lane; no Grok Bot accounts on customer deployments).
  - **Companions:** [ADR-001](ADR-001-planes-and-identities.md), [ADR-003](ADR-003-hub-spoke-contract.md), [ADR-015](ADR-015-hub-admin-routines-on-the-server.md), [MSP access](../runbooks/msp-access.md), Hub admin assistant VM, [Hub escalation lifecycle PRD](../prd/hub-escalation-lifecycle-prd.md).
- **Repository note:** The hub admin VM tooling (`tools/hub-admin-vm/`) and its runbook (`docs/runbooks/hub-admin-vm.md`) referenced in this ADR are not part of this repository.

## Context

Three documents currently pull the hub admin assistant operating model in different directions:

1. **Grok Bot scope:** [`MAINTAINER.md`](../../MAINTAINER.md) restricts the cloud Grok Bot (`Axle Maintainer`) strictly to product-repository triage on `brightwire-ai/axle` with zero deployment credentials, and [`hub-admin-assistant-kit-prd.md`](../prd/hub-admin-assistant-kit-prd.md) (**AK-D8**, **X2**) marks the legacy Brightwire Grok Bot hub-admin webhook for retirement rather than replicating Grok Bot onto customer hubs. Yet there is a recurring operational need for a centralized Brightwire delivery/operations team of bots (for example a Head of Operations and coordination sub-bots) to track customer commissioning and onboarding without violating tenant isolation.
2. **Workstation isolation (macOS users vs. Tart VMs):** `hub-admin-assistant-kit-prd.md` (**X2**) originally rejected per-customer VMs in favor of paired macOS users, whereas the hub admin VM tooling and runbook (not part of this repository) shipped one headless Ubuntu Tart VM per customer hub and proved cleaner cross-customer isolation in practice.
3. **Live privilege gap inside the VM kit:** Today's Tart VM kit provisions standing **Azure Contributor**, **Key Vault Secrets Officer**, **AKS RBAC Cluster Admin**, and fleet-repo write tokens inside the same guest account that runs CLI harnesses in auto/unrestricted mode (`approval_policy = "never"`, `danger-full-access`, `approvalMode: "unrestricted"`, `Shell(*)`). That combines untrusted ticket/log/issue reads with cluster-admin and secret-officer credentials—violating both **AK-D2** and the Rule of Two ([Hub escalation lifecycle PRD](../prd/hub-escalation-lifecycle-prd.md) §6.3, **F8**, **N1**).
4. **Commissioning vs. long-term ownership:** Without an explicit lifecycle boundary, a Brightwire operator's commissioning VM can linger indefinitely with standing customer credentials, conflicting with [`msp-access.md`](../runbooks/msp-access.md) ("what never leaves the tenant" and time-boxed guest seats).

## Decision

### 1. Brightwire Ops / Grok Bot boundary: coordination only, zero customer credentials, no cross-VM orchestration

A centralized Brightwire Operations team of bots (e.g., a Grok Bot Head of Operations and supporting coordination bots, or internal Brightwire hub coordination seats) **may**:

- Triage upstream product issues on `brightwire-ai/axle` (`Axle Maintainer`, GitHub Triage role only, per [`MAINTAINER.md`](../../MAINTAINER.md)).
- Coordinate commissioning milestones, readiness checklists, runbook preparation, and release tracking across customer deployments using **zero customer credentials**—reading only governed GitHub issues (`from:<edge>`, `affects:<edge>`) and opt-in outbound conformance summaries (`installation-status.v1`, [`msp-access.md`](../runbooks/msp-access.md) §2).
- Produce structured commissioning briefs, checklists, and fleet-template pull-request specifications for the human Brightwire operator or the customer's IT hub admin to execute.

A centralized Brightwire cloud bot (Grok Bot or any cross-customer bot) **must not**:

- Hold credentials, tokens, certificates, kubeconfigs, or Axle MCP sessions for any customer deployment.
- Directly orchestrate, SSH into, send webhooks into, or execute shell commands across per-customer commissioning VMs on an operator workstation. Allowing one cloud bot to drive multiple customer VMs collapses cross-customer isolation and creates a multi-tenant blast radius.
- Serve as a customer hub admin assistant. Customer deployments do not run Grok Bot hub-admin accounts, and Brightwire's legacy Grok Bot hub-admin webhook remains scheduled for retirement per `hub-admin-assistant-kit-prd.md` **AK-D8**.

### 2. Dedicated Tart VMs on the Brightwire operator workstation are for commissioning, onboarding, and time-boxed MSP support

- **Supersedes X2:** One headless Tart VM per customer deployment (provisioned via the external hub admin VM tooling, not part of this repository) is the standard workstation isolation unit for Brightwire-led commissioning, onboarding, and time-boxed MSP support.
- **Hard cross-hub wall:** Nothing from Brightwire's own hub or from another customer hub (MCP endpoints, `customer.env`, credentials, SSH keys, kubeconfigs, or repos) ever enters a customer VM. Every VM clones the unauthenticated sealed base image (`axle-admin-base`).
- **Temporary custody, not permanent ownership:** A Brightwire-hosted customer VM exists only during commissioning/onboarding or an explicitly time-boxed MSP support window authorized by the customer under [`msp-access.md`](../runbooks/msp-access.md) §3. Long-term day-two ownership belongs to the customer's own IT hub admin in the customer's own environment.

### 3. Apply the AK-D2 / Rule-of-Two privilege split inside every customer VM

Every hub admin assistant environment—whether a Brightwire commissioning VM or a customer IT admin's long-term workstation/VM—must enforce two separate OS accounts (or two separate VMs):

| Account / Mode | Standing credentials allowed | Harness mode allowed | Forbidden here |
|---|---|---|---|
| **Unattended / assistant runtime account** (`T0`–`T2` drafts) | Cloud **Reader**, AKS **read-only** RBAC, read-only Axle MCP / scoped fleet-repo PR-branch write (no `.github/workflows/**` writes) | Auto-mode / unattended wakes (`codex`, `claude`, `cursor-agent` against structured/allowlisted queues) | Azure Contributor/Owner, Key Vault Secrets Officer/User, AKS Cluster Admin, human OAuth cache, T3 mutations |
| **Attended operator / break-glass account** (`T3` commissioning & emergencies) | Time-boxed or PIM-activated cloud Contributor, Key Vault Secrets Officer, AKS Cluster Admin, interactive Entra/MCP OAuth | Interactive terminal sessions driven by a human operator at the keyboard with explicit confirmation | Unattended pollers, webhooks, auto-approved shell (`approval_policy = "never"`, `approvalMode: "unrestricted"`), reading raw untrusted tickets |

Until the VM provisioning tooling (not part of this repository) implements this two-account split in code, any VM provisioned with the current elevated service principal setup is **attended-commissioning only**: it must not run unattended pollers, chat webhooks, or automated untrusted-ticket ingestion.

### 4. Commissioning-to-customer hand-off lifecycle

Every customer deployment follows three phases with explicit exit gates:

| Phase | Owner | Environment | Credentials | Exit gate |
|---|---|---|---|---|
| **A. Commissioning & onboarding** | Brightwire operator (human execution), tracked by Brightwire Ops coordination (zero customer creds) | Dedicated isolated Tart VM on Brightwire operator workstation | Customer-approved time-boxed Entra guest seat (`msp-access.md` §3) + commissioning Azure SP certificate (1-year max, shorter preferred) | Installation passes `tools/conformance/run.py`, spokes verified, customer IT hub admin trained |
| **B. Migration & hand-off** | Customer IT hub admin (with Brightwire operator shadowing) | Customer's own workstation / VM running their own assistant kit (`codex`, `claude`, `cursor-agent`) and their own LLM subscription | Customer's own Entra `hub-admins` identity, customer-owned fleet GitHub credentials, customer-owned cloud access | Customer IT hub admin independently verifies Axle MCP (per [hub-admin-assistant-commissioning.md](../runbooks/hub-admin-assistant-commissioning.md)), opens and merges one fleet PR (`adopt-release` or config change), and runs conformance green |
| **C. Decommissioning Brightwire access** | Customer IT hub admin + Brightwire operator | Brightwire commissioning VM archived/destroyed | Customer removes Brightwire guest from `hub_admin_members` (`msp-access.md` §3), deletes/revokes commissioning Azure SP and fleet GitHub token; Brightwire destroys local VM image and credential artifacts | Revocation verified (old SP/guest token rejected) and logged on the onboarding record |

After Phase C, Brightwire has zero standing access to the customer installation. Ongoing product support flows through governed GitHub issues (`repos_issue_create`, [Hub escalation lifecycle PRD](../prd/hub-escalation-lifecycle-prd.md)). Any later hands-on MSP intervention opens a fresh, time-boxed guest seat (`msp-access.md` §3) and closes it when the window ends.

## Consequences

- **Clear answer on Brightwire Ops bots:** Brightwire can run a centralized Ops coordination team (Head of Operations + specialist bots) to track customer commissioning, runbooks, and release health across the fleet without ever touching customer credentials or bridging into customer VMs.
- **Stronger tenant isolation without breaking real workflows:** Dedicated Tart VMs remain the supported workstation boundary on macOS, while eliminating the single-account unrestricted-admin blast radius inside each VM.
- **Clean enterprise hand-off:** Enterprise IT teams receive a self-contained, vendor-independent hub admin assistant environment with verifiable revocation of Brightwire's commissioning access.
- **Follow-up engineering work:**
  1. Update the hub admin VM provisioning tooling (not part of this repository) to separate the read-only unattended runtime user from the attended T3 operator user inside the guest VM.
  2. Add a VM teardown / hand-off verification script in that tooling that checks revocation of the commissioning SP and cleanly destroys the commissioning VM after Phase C.
  3. Update `docs/prd/hub-admin-assistant-kit-prd.md` **X2** reference when that PRD next revises.

## Alternatives rejected

- **Centralized cloud Grok Bot directly orchestrating per-customer Tart VMs on the Mac Studio.** Creates a remote-execution bridge from one multi-tenant cloud bot account into every customer's isolated VM. A single prompt injection or cloud-account compromise could pivot across every active commissioning customer.
- **Permanent Brightwire-hosted VMs as the long-term customer hub admin.** Violates `msp-access.md` ("what never leaves the tenant"), leaves standing customer admin credentials on Brightwire hardware indefinitely, and prevents enterprise IT teams from owning their own deployment.
- **Keeping standing Contributor + Key Vault Secrets Officer + AKS Cluster Admin inside an auto-mode VM.** Directly violates AK-D2 and the Rule of Two: one prompt-injected log, email, or ticket read in auto mode exposes full cluster and Key Vault control.
- **Replicating Grok Bot accounts onto every customer hub.** Rejected in `hub-admin-assistant-kit-prd.md` (G3, X2, AK-D8): enterprises cannot be handed vendor-tied bot accounts, and schedules/skills belong in the versioned platform repository and server scheduler (`ADR-015`).
