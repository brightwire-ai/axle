# Axle Platform PRD

| Field | Value |
|---|---|
| Product | Axle: hub-and-spoke platform for governed agent teams |
| Status | DRAFT v0.1 for Casey review |
| Date | 2026-09-19 |
| Author | Claude (Fable 5.1) with Casey Brightwire, from the 2026-09-19 platform audit |
| Supersedes | harness-platform (catalog and adoption checklists), the operating model implied by infra-config and the gcp-admin hub workspace |
| Companion | `/home/casey/docs/hub-audit-2026-09-19.md` (audit), Axle Implementation Plan (to follow) |

---

## 1. Purpose

Axle is the platform Brightwire uses to deploy a **hub** that governs many **spokes**, where each spoke is a customizable team of AI agents wired into one organization's data and tools. The hub keeps central control of security, guardrails, skills, cost, and integrations. The spoke gives its owners freedom to shape their agent team without being able to weaken the platform.

Axle ships in three forms:

| Form | Who runs the hub | Who owns spokes | Notes |
|---|---|---|---|
| **Brightwire Cloud** | Brightwire, in a Brightwire GCP project | Small businesses, families, Brightwire internal | Lite and standard spoke profiles; Brightwire is hub admin |
| **Axle Enterprise** | The customer's IT department, in the customer's cloud tenant | One spoke per department | Brightwire acts as managed service provider and publishes releases the customer adopts |
| **Axle Open Source** | Anyone | Anyone | The framework layers only, published from fresh repositories |

The same code, charts, and operating model serve all three. Profiles and the fleet repository differ; the platform does not.

## 2. Problem statement

The 2026-09-19 audit of the current platform (GKE cluster `brightwire-prod`, hub VM `gcp-admin`) found that the product architecture is sound but the operating model enforces nothing:

- Hub agents enforce standards through cluster-admin `kubectl`, an unrestricted shell, and passwordless sudo, under a near-owner cloud identity. Every heal or roll performed this way is unaudited drift, and prompt injection through chat equals root across all customers.
- Spoke agents own their configuration, skills, and plugins on a writable volume and hold a Kubernetes role that can read their secrets and patch their own deployment. Every "guardrail" is a toggle the agent can flip.
- Five independent write paths reach into tenant namespaces. Argo CD reconciles about three objects per spoke. The skill pin has four disagreeing values in git and a fifth in the cluster.
- Integration credentials with org-wide write scope were copied into a tenant namespace next to the agent. One of eleven MCP servers sits behind the governed gateway; the audit sink is empty.
- Two tenant service accounts hold project-wide secret access. Root SSH is open to the internet. A live customer API key has sat in a private repository for three months.
- The real automation lives in 2,147 scripts and 300 planning documents on a VM, not in tested, versioned packages. A second operator cannot run the hub from the docs.

Root cause: the agents are the control plane. The fix is to build a control plane that agents operate through, and to make the correct path the only path.

## 3. Goals

1. **Enforcement by platform, not by agent.** Every standard the hub imposes is enforced by deterministic, tested software: GitOps reconciliation, admission control, identity, network policy, the LLM proxy, the governed integration gateway, and the gateway policy engine. No standard depends on an agent remembering to apply it.
2. **Least privilege for every actor.** Spoke agents hold no infrastructure permissions. Hub agents hold scoped API tokens and a pull-request identity. Break-glass is a human identity, time-boxed and audited.
3. **One declarative source of truth per hub installation**, reconciled continuously, with drift automatically reverted and every hub-originated change attributable to a tenant, an actor, and a pull request.
4. **Tenant isolation that survives a compromised agent.** A spoke agent under adversarial control can harm only its own tenant's data, within the tool policy its tenant approved.
5. **Customer freedom within the boundary.** Spoke owners can create and shape agents, connect integrations, choose channels, and manage their content through a self-service surface without operator involvement.
6. **Packaged extensibility.** New MCP servers, guardrails, agent packs, cost modules, and profiles are packages with fixed contracts, versioned and released through a catalog.
7. **Installable and upgradable by a third party.** An enterprise IT team can stand up Axle from documentation and Terraform, and adopt Brightwire releases by pull request in their own canary order.
8. **Operable by a second SRE from the docs.** Scheduling, state, and secrets have one home each.
9. **Open-sourceable framework layers** with no tenant, customer, or credential material in history.

## 4. Non-goals (v1)

- Multi-cloud parity. GCP (GKE Autopilot) is the only supported target in v1. The design must not preclude AKS, and the Azure harness cluster remains a reference, but no Azure Terraform ships in v1.
- Cluster-per-tenant or project-per-tenant as the default. These are optional isolation tiers, not the baseline.
- Replacing OpenClaw as the agent runtime.
- Hub-to-hub federation. Hubs never mutate each other's control planes. Release publication is the only inter-hub relationship.
- Migrating live customer data. This PRD defines the target; the implementation plan defines migration.
- A new chat product. Mattermost and Microsoft Teams remain the channels.

## 5. Actors and roles

| Actor | Who | Identity | May |
|---|---|---|---|
| **Platform operator** | Brightwire platform team | Human accounts in the `axle` and `agent-packs` repos; release signing key | Publish releases, packs, and policies. Never touch a customer hub directly except as MSP via that hub's fleet repo |
| **Hub admin** | Brightwire (Cloud) or enterprise IT (Enterprise) | Human accounts; `hub-admins` group in Keycloak; merge rights on the fleet repo | Approve fleet PRs, set policies and budgets, provision spokes, hold break-glass |
| **Operator seat** | The hub admin's own workstation and attended coding assistant (Claude Code or equivalent); Brightwire's on Cloud, the customer's IT's on Enterprise. Not an Axle component: Axle ships its interfaces, its runbooks and an optional controlled-workstation Terraform module, never a harness, gateway, persona or token for it (ADR-006 (1), amended 2026-09-24) | The hub admin's personal identity only (MFA, OS Login/IAP, short-lived credentials, 9.5); no identity of its own; break-glass recorded through the Control API (ADR-006 (5)) | Only while a human is typing: what policy keeps human (IAM, `terraform apply`, secrets, core-path merges, cutover, deletion, DNS, money) and what the control plane does not automate yet, the latter listed as debt with a card. Every hand change is made declarative by PR within one working day; Argo reverts the rest |
| **Spoke admin** | Small business owner, family admin, or department lead | Keycloak realm admin for their tenant; CODEOWNER of their fleet directory | Manage their agents, integrations, channels, users, and content within policy |
| **End user** | Employees, family members, customers of the tenant | Keycloak user in the tenant realm | Chat with agents, use Pulse and tenant apps |
| **Tenant publisher** | A tenant end user named in the tenant's publishers list (`controlApi.sitePublish.<slug>.publishers`; the tenant human who requested the site is the first, several per tenant). Added 2026-09-29, ADR-006 (4) | Their own tenant identity, proven per approval: the Teams chat identity the Control API reads through the tenant bot (`msteamsAadObjectId`) or a fresh step-up Keycloak ID token in Pulse (#481). No hub account, never an operator | Approve or reject a production release of the tenant website (`site-publish`) and its rollback, within the daily limit and unless the tenant is frozen. Nothing else: the list, the limit and the freeze are hub-admin values |
| **Hub agents** | Carlos and specialists | Per-agent scoped Control API tokens; one GitHub App for PRs; read-only kubectl | Observe, diagnose, propose PRs, approve requests within delegated bounds, talk to humans |
| **Spoke agents** | Tenant persona team | Tenant LLM virtual key; tenant MCP token; no cloud or Kubernetes identity | Work on tenant data through governed tools; author, preview and release the tenant website end to end with the tenant publisher's approval and no hub ticket (ADR-006 (4), 2026-09-29; requirements S1-S9 in the Pulse Website review PRD); request changes through the Control API |
| **Coding runners** | Ephemeral jobs spawned for hub or spoke coding tasks | Repo-scoped GitHub token; no cluster access | Build, test, open PRs; die when done |
| **Break-glass operator** | A named human | Personal cloud identity via IAP or OS Login, time-boxed elevation | Anything, fully audited, with a ticket |
| **Control plane components** | Argo CD, Control API, sidecars, governed gateway, LiteLLM, ESO | One least-privilege service account each | Exactly their function |

## 6. Design principles

1. **Agents do not enforce; the platform enforces.** Agents observe, judge, propose, and approve within bounds.
2. **Make the correct path the only path.** If a change can be made outside git and the Control API, it eventually will be. Remove the path rather than documenting a rule against it.
3. **Core knows no tenants. Fleet knows no code. Tenant knows no infrastructure.** The layering law for repositories and packages.
4. **Locked base, open overlay.** Operator-owned configuration is immutable to the runtime it governs. Tenant-owned configuration is freely editable by the tenant and nothing else.
5. **Credentials live where enforcement lives.** Integration secrets sit in hub-side servers behind a policy gateway, never beside an LLM.
6. **Every mutation is attributable.** Tenant, actor, PR or directive id, timestamp, before and after. Per-tenant append-only stream.
7. **Fail closed.** Missing credentials, missing policy, unknown tenant, unsigned pack: the operation does not proceed.
8. **Publish globally, apply locally.** Releases are global. Adoption is per hub, by PR, in canary order. Inherited from harness-platform and kept.
9. **Break-glass is first-class and never the default.** It is a human identity, it expires, and it leaves a trail that the next daily drift report will surface.
10. **Profiles over forks.** One chart, one image, many values. No per-tenant copies of code.

## 7. Architecture overview

```
                         ┌────────────────────────── GIT ──────────────────────────┐
                         │  axle (framework + services)   agent-packs   <org>-fleet  │
                         │  release catalog (signed)      (signed)       (per hub)   │
                         └───────────────┬─────────────────────────────┬─────────────┘
                                         │ releases / pin bumps (PR)   │ desired state
                                         ▼                             ▼
┌──────────────── HUB (one Kubernetes cluster per hub installation) ────────────────────┐
│                                                                                       │
│  CONTROL PLANE (deterministic)                                                        │
│  ┌──────────────┐ ┌───────────────┐ ┌────────────────┐ ┌──────────┐ ┌──────────────┐  │
│  │ Argo CD      │ │ Control API   │ │ Governed MCP   │ │ LiteLLM  │ │ Keycloak     │  │
│  │ ApplicationSet│ │ (spokes,packs,│ │ gateway + MCP  │ │ per-tenant│ │ realm/tenant │  │
│  │ selfHeal/prune│ │ policies,     │ │ servers (tenant│ │ keys,    │ │              │  │
│  │              │ │ directives,   │ │ creds server-  │ │ budgets, │ │ ESO / Secret │  │
│  │              │ │ requests,audit│ │ side, audit)   │ │ allowlist│ │ Manager      │  │
│  └──────┬───────┘ └───────┬───────┘ └────────┬───────┘ └────┬─────┘ └──────────────┘  │
│         │ reconcile       │ directives/telemetry  │ tool calls  │ LLM calls             │
│  HUB AGENTS (judgment)    │                       │             │                       │
│  ┌────────────────────────┴──────────────┐        │             │                       │
│  │ hub gateway: Carlos + specialists      │◀── humans via Mattermost / Teams            │
│  │ tools: Control API (scoped), GitHub PR,│        │             │                       │
│  │ read-only kubectl, no exec, no secrets │        │             │                       │
│  └──────────────┬─────────────────────────┘        │             │                       │
│                 │ spawn                            │             │                       │
│  ┌──────────────▼──────────┐                       │             │                       │
│  │ coding runners (Jobs)   │ → PRs                 │             │                       │
│  └─────────────────────────┘                       │             │                       │
│                                                     │             │                       │
│  SPOKES (execution)  namespace per tenant           │             │                       │
│  ┌──────────────────────────────────────────────────┴─────────────┴────────────────────┐ │
│  │ spoke-<slug>:  [ runtime sidecar ] [ agent gateway (RO operator layer, RW overlay) ]│ │
│  │                 [ tenant apps: chat, Pulse, docs, RAG, CRM, books, ... per profile ]│ │
│  │  egress: LiteLLM, MCP gateway, Control API, per-tenant proxy allowlist. Nothing else│ │
│  └─────────────────────────────────────────────────────────────────────────────────────┘ │
│  Edge: Gateway API (shared L7) → per-tenant hosts. Hub admin surfaces behind SSO gate.   │
└───────────────────────────────────────────────────────────────────────────────────────┘
```

### 7.1 Planes

| Plane | Components | Nature | Changes via |
|---|---|---|---|
| Control | Argo CD, Control API, spoke runtime sidecar, governed MCP gateway and MCP servers, LiteLLM, Keycloak, External Secrets Operator, admission policies, network policy baseline, edge | Deterministic code from the `axle` monorepo | Releases pinned in the fleet repo |
| Hub agents | One OpenClaw gateway hosting the hub agent team | Judgment | Its own pack, pinned in the fleet repo |
| Spokes | One namespace per tenant: runtime sidecar, agent gateway, tenant apps per profile | Execution over tenant data | Fleet repo directory (operator side) and self-service API (tenant side) |
| Break-glass | Human session via IAP | Manual | Ticket, time-box, audit |

### 7.2 What is kept from the current platform

Namespace per tenant on one Autopilot cluster. Dataplane V2 network policy baseline with default deny. Per-tenant Keycloak realm, Google service account, buckets, and database users. Shared MCP servers with server-side tenant credential selection keyed by bearer token. Layered agent config with `$include` overlays. The persona team model with one chat bot per persona. Fleet API as the seed of the Control API. The restart arbiter sidecar as the seed of the runtime sidecar. LiteLLM as the single LLM path. Planka as durable coordination for multi-step agent work, if retained by the hub admin.

### 7.3 What is removed

Agent `kubectl`, `exec`, and sudo. Writable operator layers. In-process coding subagents on the production hub. Direct provider API keys in spokes. Six scheduling mechanisms. Root-applied patches to the runtime's `node_modules`. Per-client forks of application code. Any write path into a tenant namespace other than Argo and the Control API.

## 8. Tenancy and isolation requirements

| ID | Requirement | Enforced by |
|---|---|---|
| T1 | Each tenant is exactly one namespace `spoke-<slug>` with labels `axle.dev/tenant=<slug>`, `axle.dev/profile=<profile>`, `axle.dev/managed-by=argo` | Argo ApplicationSet from the fleet repo; admission policy rejects unlabeled tenant namespaces |
| T2 | Default-deny ingress and egress in every tenant namespace. Egress allowed only to: LiteLLM, governed MCP gateway, Control API, the tenant's own Cloud SQL databases via proxy, DNS, and the tenant's egress proxy allowlist | Cluster-wide baseline NetworkPolicy generated per namespace by the chart, not hand-authored per tenant |
| T3 | No tenant pod may reach another tenant namespace, the `platform` namespace except the listed services, the Kubernetes API, or the node network | Network policy; `automountServiceAccountToken: false` on all tenant workloads |
| T4 | Each tenant has one Google service account with grants only on its own Cloud SQL databases, buckets, and secrets. No project-level roles except `cloudsql.client` | Terraform module per tenant; weekly audit checks project IAM and bucket IAM |
| T5 | Secret Manager access is per-namespace: one SecretStore per tenant namespace authenticating by Workload Identity to that tenant's service account, which can read only `tenant--<slug>--*` | ESO SecretStore per namespace; IAM conditions on secret name prefix; admission policy rejects ExternalSecrets referencing another prefix |
| T6 | Tenant data stores: one Postgres database and role per tenant per application, one bucket per tenant per purpose. Cloud SQL connections only via proxy with IAM authentication or per-tenant credentials, TLS required | Chart; Cloud SQL `sslMode: ENCRYPTED_ONLY`; `REVOKE CONNECT ON DATABASE FROM PUBLIC` at provisioning |
| T7 | Shared services identify the tenant only from an authenticated token issued by the Control API, never from a caller-supplied field | Governed gateway and MCP server code; contract tests |
| T8 | Tenants may share nodes. Regulated profile places tenant pods on a dedicated node pool with gVisor | Profile values; Autopilot workload separation |
| T9 | Optional isolation tiers: dedicated MCP server replicas per tenant; dedicated cluster; dedicated project. Same charts, different fleet values | Profile and fleet repo |
| T10 | A weekly isolation audit checks: Kubernetes RBAC, network policy presence and content, ESO prefixes, GCP project IAM, secret IAM, bucket IAM, firewall rules, inline credentials in pod specs, public endpoints. Any finding blocks the next release promotion until acknowledged | Control API audit job; result published to the hub |

## 9. Identity and permission model

### 9.1 Spoke agent

| Surface | Permission |
|---|---|
| Kubernetes | None. No service account token mounted. No Role or RoleBinding |
| Cloud IAM | None directly. The tenant service account is used by the sidecar and tenant apps, not by the agent process |
| Filesystem | Read-only: `openclaw.json` base, hub skills, plugins, policy rules, pack manifest (from ConfigMaps or image). Read-write: tenant overlay files (`agents.local.json5`, `accounts.local.json5`, `bindings.local.json5`, `mcp.local.json5`), workspace, memory, tenant skills directory |
| Shell | `tools.exec` disabled by default. Profiles may enable a sandboxed exec: allowlisted binaries, no network except the egress proxy, no secrets mounted, or execution delegated to an ephemeral sidecar. Regulated profile: gVisor runtime |
| Network | LiteLLM, governed MCP gateway, Control API self-service endpoints, tenant egress proxy allowlist. Nothing else |
| Secrets | Tenant LiteLLM virtual key and tenant MCP token, rotated by the sidecar. No provider keys, no integration credentials, no database passwords |
| LLM | Only through LiteLLM. Per-tenant model allowlist, budget, and rate limits. Model list and routing are part of the tenant policy, visible to the spoke admin |
| Tools | Policy engine loaded from read-only config, non-toggleable. Per-persona tool allow and deny from the pack manifest. Risk-tiered actions require approval flows (Section 14) |
| Channels | Only the accounts defined in the tenant overlay. Outbound identity guard enforced at the gateway and mirrored by channel-side bot permissions |
| Self-service | Through the Control API: create or modify personas, request an integration, change channels, request budget, promote a skill. Requests that stay within tenant policy apply automatically; others route to the hub admin |

### 9.2 Hub agent

| Surface | Permission |
|---|---|
| Control API | Per-agent scoped token. Reliability: read telemetry, create tickets, issue restart and diagnostic directives within rate limits. Deployment: read fleet state, open pin-bump PRs, promote canaries. Model Ops: read cost, open LiteLLM policy PRs. Support: read and triage requests, approve requests within delegated bounds. Governance: read audit streams, open policy PRs |
| GitHub | One GitHub App installed on the fleet repo and `agent-packs`, with contents write on branches and PR creation. No merge. Branch protection requires CI plus a reviewer |
| Kubernetes | Read-only: get, list, watch, logs on tenant and platform namespaces. No create, patch, delete, exec, or secrets get |
| Cloud IAM | None beyond what the hub gateway workload identity needs for its own storage and logging |
| Shell | `tools.exec` disabled. Coding delegated to runners |
| LLM | Through LiteLLM with the hub budget |
| Secrets | None mounted except its own tokens |

### 9.3 Coding runner

Kubernetes Job in a `runners` namespace with a repo-scoped GitHub installation token, network egress to GitHub, package registries, and LiteLLM only. No cluster API access. Spawned and monitored by the Control API on behalf of a hub or spoke agent. Output is a PR. Runner image and allowed repositories are part of the hub policy.

Read-only operational checks use a separate Job image and service account. A `check` request names
one CI-built catalog entry and supplies only schema-validated tenant parameters; it cannot carry a
script path, shell command, repository revision or image override. Its Kubernetes RBAC is restricted
to that check's required reads and excludes Secrets, `exec`, mutations and the Control API's Argo
refresh Role. It receives no GitHub or LiteLLM credential. A short-lived token scoped to one Job
posts capped, redacted, structured findings to the Control API, which audits the requester, image
digest, tenant, check name and result. This is a design boundary; checks require a separate
implementation and fleet enablement.

### 9.4 Control plane components

Each component runs as its own Kubernetes service account bound to its own Google service account with only the grants its function requires. Table to be completed in the implementation plan. The Control API's Kubernetes rights are limited to: patch the `axle.dev/directive` annotation on spoke sidecar ConfigMaps, create Jobs in `runners`, and read namespaces and pods for discovery plus `pods/log`, events and Argo CD Applications for the hub's diagnostics lane. A separate Role in the Argo CD namespace permits patching Applications solely for the audited, named hard-refresh annotation; the Control API cannot issue a sync operation or edit an Application spec. It returns capped, redacted summaries to scoped personas and audits log reads. It does not patch Secrets or Deployments; Argo does.

### 9.5 Humans

Hub admins authenticate through Keycloak with MFA enforced. Cloud access is via OS Login and IAP only; no public SSH; no project SSH keys. Break-glass elevation is a time-boxed IAM grant on a personal identity, requested through the Control API, which records the ticket and expiry and emits an audit event on grant and revoke.

## 10. Spoke runtime specification

### 10.1 Pod composition

| Container | Role |
|---|---|
| `init-compose-config` | Renders `openclaw.json` from the operator base (ConfigMap) and verifies the tenant overlay files exist, seeding them from the pack defaults on first boot only |
| `init-verify-pack` | Verifies the pack manifest signature and hashes of skills, plugins, and policy rules mounted read-only. Fails the pod on mismatch |
| `gateway` | OpenClaw runtime, uid 1000, read-only root filesystem, no capabilities |
| `sidecar` | Axle runtime sidecar (Section 10.4) |

### 10.2 Mounts

| Path | Source | Mode |
|---|---|---|
| `/axle/base/openclaw.json` | ConfigMap from fleet repo values | read-only |
| `/axle/skills/` | Pack image or ConfigMap | read-only |
| `/axle/plugins/` | Pack image | read-only |
| `/axle/policy/` | Policy rules from fleet repo | read-only |
| `/axle/pack.sig` | Signed manifest | read-only |
| `/home/node/.openclaw/overlay/` | Tenant overlay files | read-write PVC |
| `/home/node/.openclaw/workspace/`, `memory/`, `sessions/` | Tenant state | read-write PVC |
| `/home/node/.openclaw/tenant-skills/` | Tenant-authored skills | read-write PVC |
| Tokens | Projected volume written by the sidecar | read-only, short-lived |

### 10.3 Profiles

| Profile | Apps | Agent capabilities | Isolation |
|---|---|---|---|
| `lite` | Chat, Pulse, docs, RAG | No exec; MCP allowlist small; single persona plus up to 3 | Shared nodes |
| `standard` | lite plus CRM, books, filemanager, sites | Sandboxed exec optional; full MCP catalog subject to policy; unlimited personas within budget | Shared nodes |
| `regulated` | standard | gVisor runtime; dedicated MCP replicas; dedicated node pool; stricter egress; enhanced audit retention | Dedicated node pool; optional dedicated cluster or project |

Profiles are chart values chosen in the fleet repo. A profile defines which modules a spoke is eligible for; the spoke opts into modules individually (Section 14.2). Modules not opted in are not deployed, rather than deployed at zero replicas.

### 10.4 Runtime sidecar

The sidecar is the only in-namespace component that talks to the Control API on behalf of the platform.

- Accepts typed directives: `restart` (idle-gated, drain-safe, generalizing the current restart arbiter), `reload-config`, `run-diagnostic`, `rotate-tokens`, `pause`, `resume`. Rejects anything not in its manifest.
- Exports telemetry: health, session counts, restart reasons, LLM spend from LiteLLM headers, drift status (hash of mounted operator layer versus expected), pack version.
- Verifies the operator layer hash on a schedule and reports drift. It does not fix drift; Argo does.
- Mints and rotates the tenant's short-lived LiteLLM and MCP tokens from the Control API.
- Runs backups of tenant state to the tenant's backup bucket on schedule and reports freshness.
- Holds the tenant's Google identity. The gateway container does not.

### 10.5 Configuration composition

`openclaw.json` (read-only base) declares `$include` for each overlay file. The base owns: gateway mode and auth, channels enabled and their policies, plugin list and settings, policy engine, model catalog and defaults, browser and ACP settings, session and compaction policy, skill load paths. The overlay owns: `agents.list`, channel accounts, bindings, tenant MCP client entries, per-persona model choice within the allowlist. The runtime must reject an overlay that attempts to set a base-owned key; the sidecar reports the attempt as a policy event.

## 11. Hub runtime specification

- One OpenClaw gateway Deployment in namespace `hub`, same pod composition as a spoke, with the hub pack. Mattermost or Teams for human contact. Read-only kubectl via a dedicated service account.
- Hub agents are personas in one gateway so that in-process delegation works. Each persona has a per-agent tool policy and its own Control API token scope.
- No `tools.exec`. Coding and scripted work go to coding runners through the Control API.
- Scheduled agent work uses OpenClaw crons only for tasks that require an agent turn. Everything deterministic is a Kubernetes CronJob in the `axle` charts. There are exactly two schedulers.
- Chat, edge, and the admin surfaces run in the cluster. The hub has no VM dependency. A small operator workstation for break-glass is provisioned by Terraform with OS Login and IAP only.
- Runtime patches to OpenClaw are applied at image build in the `axle` monorepo, tested, and pinned by digest. The running gateway is never modified in place.

## 12. Control API

The Control API is the single runtime interface between actors and the platform. It is the successor of Fleet API.

### 12.1 Resources

| Resource | Purpose |
|---|---|
| `tenants` | Registry of spokes, profile, pack version, policy set, budgets, status. Source of truth is the fleet repo; the API is a read model plus request intake |
| `packs` | Catalog of installed and available pack versions with signatures and compatibility |
| `policies` | Tool policies, model allowlists, egress allowlists, budgets, approval rules per tenant |
| `directives` | Typed commands to a spoke sidecar; each records requester, reason, ticket, result |
| `requests` | Tenant-originated change requests: persona, integration, channel, budget, skill promotion, support. State machine: open, approved, applied, rejected, needs-human |
| `approvals` | Approval decisions on risk-tiered actions and requests, with delegated-bound evaluation |
| `runners` | Coding runner jobs and their PR outputs |
| `telemetry` | Health, cost, drift, and backup freshness per tenant |
| `audit` | Per-tenant append-only stream of every mutation and directive, exportable to the tenant |
| `releases` | Available upstream releases, compatibility check results, and adoption state |
| `breakglass` | Elevation requests, grants, expiries |

### 12.2 Authentication and authorization

Tokens are issued by the Control API and scoped by actor type, tenant, and action set. Hub agent tokens are per agent. Spoke tokens are per tenant and short-lived, rotated by the sidecar. Human access is via Keycloak with the `hub-admins` group. There is no dev-mode fallback; an unset token configuration fails closed.

### 12.3 Application of changes

Requests that are approved do not apply directly. The Control API opens a PR against the fleet repo (operator-side changes) or writes to the tenant overlay through the sidecar (tenant-side changes within policy). Argo reconciles the former. Nothing in the Control API writes Secrets or Deployments, except human-entered values for placeholders and tenant integration credentials (`int--`), through one audited, confirmed route (`POST /api/secrets/:name/value`, a person signed in to Pulse: a hub admin, or a spoke admin for its own tenant); never agents. The value is write-only: no route returns it and no log or audit record carries it (Casey, 2026-10-09; `docs/prd/pulse-integrations-page.md` D1). Secret Manager containers the Control API provisions itself (allowlisted names, generated or placeholder, section 9.2) are metadata writes, not values a person typed.

### 12.4 Audit

Every directive, request state change, approval, token issuance, break-glass grant, and PR opened is written to the tenant's audit stream and to a hub-wide stream. Streams are append-only object storage with retention set by profile, and are exportable by the tenant admin. The governed MCP gateway writes tool-call audit records to the same tenant stream.

## 13. GitOps model

### 13.1 Repositories

| Repo | Layer | Content | Visibility |
|---|---|---|---|
| `axle` | Framework and services | `charts/` (hub, spoke, platform), `services/` (control-api, governed-gateway, mcp-*, rag-api, sidecar, gateway-image), `plugins/`, `policies/` (admission, network baseline, policy engine rulesets), `terraform/gcp/`, `catalog/`, `docs/`, CI | Open source candidate |
| `agent-packs` | Agent packs | `hub/`, `spoke-base/`, `departments/<name>/`, signing tooling | Base packs may be open; department packs proprietary |
| `<org>-fleet` | Fleet instance | `hub/values.yaml`, `spokes/<slug>/` (kustomize overlay: values, profile, pack pin, policy refs, secret names), `versions.yaml`, `roster.yaml`, `policies/`, runbooks | Private, owned by the hub admin |
| `<slug>-content` | Tenant content | Docs sources, themes, tenant skills | Owned by the tenant |
| `axle-docs` | Documentation | Public platform docs | Open with `axle` |

The layering law is enforced by CI: `axle` CI fails on any file matching a tenant slug or a secret-shaped string; fleet CI fails on any code file; content repos have no Kubernetes manifests.

### 13.2 Reconciliation

Argo CD runs in the hub cluster. One ApplicationSet generates one Application per `spokes/<slug>/` directory and one for `hub/`. `selfHeal` and `prune` are on for every Application. Sync waves order namespace, identity, secrets, sidecar, gateway, apps. The AppProject restricts destinations to the tenant's namespace and sources to the fleet repo and the pinned `axle` chart repository.

### 13.3 Change flow

1. A change is proposed as a PR to the fleet repo by a human, a hub agent, or the Control API.
2. CI validates: schema, policy tests, secret scan, chart render, and an ephemeral spoke deploy for anything touching a spoke overlay.
3. A reviewer merges. Routine changes may be reviewed by a reviewer agent on a different model family. Changes touching identity, secrets, network policy, or the hub require a human hub admin.
4. Argo reconciles. Drift introduced by any other path is reverted within the sync interval and reported.

### 13.4 Release and adoption

`axle` and `agent-packs` publish signed semver releases with compatibility notes to the catalog. A fleet repo adopts by bumping `versions.yaml` in a PR. Rollout follows `roster.yaml` canary order with soak gates between waves. Rollback is a revert PR. The Control API `releases` resource surfaces available releases, runs the compatibility check, and can draft the bump PR; hub agents may do the same.

### 13.5 Break-glass

A human requests elevation through the Control API with a ticket and duration. The grant is a time-boxed IAM binding on their personal identity. Any change made during break-glass is drift and is reverted by Argo unless it is also landed as a PR before the window closes. The next drift report lists it either way.

## 14. Package types and contracts

Every extension is one of six package types. Each has a manifest, a schema, tests, and a place in the catalog.

| Type | Manifest declares | Contract |
|---|---|---|
| **MCP server** | Image digest, chart fragment, tenant credential schema (Secret Manager name pattern, required keys), tool list with risk tier per tool (`read`, `write`, `destructive`, `financial`, `identity`), default policy, rate limits, test suite | Registers with the governed gateway automatically. A tool without a risk tier cannot be exposed. Server-side tenant selection from token only |
| **Guardrail** | Policy engine rules, governed gateway rules, applicability (fleet-wide or profile), tests | Loaded from read-only config. Cannot be disabled by a tenant; may be tightened per tenant |
| **Agent pack** | Personas (SOUL, AGENTS, IDENTITY templates), skills, required MCP servers, per-persona tool allow and deny, model matrix, channel requirements, compatibility range | Signed. Verified by `init-verify-pack`. Department packs compose on `spoke-base` |
| **Cost module** | LiteLLM policies, exporters, Pulse views, budget alert rules | Per-tenant budgets and attribution with zero-gap reconciliation against the proxy |
| **Profile** | Chart values, node placement, exec mode, MCP allowlist, audit retention | Selectable per spoke in the fleet repo |
| **Module** | A tenant-scoped application (CRM, books, boards, CMS, documents, e-sign, file manager) with its chart, data contract, SSO wiring, agent tool surface, and lifecycle hooks. See Section 14.2 | Installed per spoke by opt-in in the fleet repo; deploys inside the spoke namespace; upgrades preserve tenant data by contract |

### 14.1 Risk tiers and approvals

| Tier | Examples | Default handling |
|---|---|---|
| `read` | Read mail, search SharePoint, list CRM records | Allowed, audited |
| `write` | Create a document, update a CRM record, post a message | Allowed within persona policy, audited, rate-limited |
| `destructive` | Delete, bulk update, site creation | Requires an approval from the spoke admin or a policy-defined delegate, expires |
| `financial` | Send invoice, create payment, change plan | Requires spoke admin approval and hub policy allowance |
| `identity` | Change user roles, add a persona with new channel identity, grant consent | Requires spoke admin approval; some actions require hub admin |

Approvals are recorded in the Control API and enforced at the governed gateway, not in the agent.

### 14.2 Modules

A **module** is a tenant-scoped application that a spoke can opt into so its agents and users can do real business work inside the tenant boundary: CRM (Twenty), books (Akaunting), boards (Planka), CMS (Ghost today, the agent-first site platform being built to replace it), documents and decks (PageForge), e-signature (Documenso), file manager, and future additions. Modules are the product surface customers actually buy; agents are how they use it.

**What exists today [V]:** every spoke carries the full module set as Deployments, most scaled to zero; module data lives in per-tenant Cloud SQL databases (`twenty_<slug>`, `planka_<slug>`, `filemanager_<slug>`, `akaunting_<slug>`) and PVCs (Twenty 10 GB, Ghost 5 GB, Planka 2 GB, Akaunting 2 GB on Brightwire); agents reach modules through hub MCP servers (mcp-crm, mcp-akaunting, mcp-planka) and skills (`spoke-crm`, `spoke-akaunting`, `spoke-planka`, `spoke-ghost`, `spoke-pageforge`); module manifests are hand-authored per tenant under `infra-config/k8s/modules/` and `k8s/<slug>/`; images range from digest pins to `:latest` and `REPLACE_TAG`; the module-deploy-commissioning doctrine defines Done as infra green plus agent path wired plus agent verification suite green plus sign-off; Tenant A Energy is the canary where new modules are exercised first.

**Requirements**

| ID | Requirement |
|---|---|
| M1 | A module is a package in `axle/modules/<name>/` with: a Helm chart (or chart fragment) that deploys entirely inside the spoke namespace; a **data contract** listing every stateful resource it owns (databases, PVCs, buckets, Secret Manager entries) with backup and restore procedures; SSO wiring for the tenant Keycloak realm; an **agent tool surface** (MCP server package or skill pack reference with risk-tiered tools); health probes and a verification suite; lifecycle hooks for install, upgrade, backup, restore, disable, and uninstall; a compatibility range against the Axle release; and a profile eligibility list |
| M2 | Modules are **opt-in per spoke** in the fleet repo (`spokes/<slug>/modules.yaml`). A module not opted in is not deployed. There are no zero-replica placeholders |
| M3 | Module workloads run in the spoke namespace under the spoke's network policy, identity, and profile. A module may not reach another tenant, the hub, or the Kubernetes API. Module egress is limited to its declared dependencies (its own database, its own buckets, the egress proxy allowlist) |
| M4 | Module data is **tenant data**. It is created inside the tenant boundary (tenant database and role on the shared instance or a dedicated instance for regulated profile; tenant bucket; tenant PVC), backed up by the module's declared procedure into the tenant backup bucket, and included in the tenant's restore drill |
| M5 | **Upgrades preserve data by contract.** An upgrade runs: pre-upgrade backup (hook) → schema migration Job (from the module package, idempotent, versioned) → rollout → post-upgrade verification suite → automatic rollback to the previous chart version and restore from the pre-upgrade backup if verification fails. Modules whose upstream lacks a reversible migration must declare that and require a hub admin approval per upgrade |
| M6 | **Disable retains data; uninstall requires explicit intent.** Disabling a module scales it to zero and keeps all data. Uninstalling requires a fleet PR with an explicit `retain-data-until` date; data is deleted only after that date by a platform job, and a final backup is written first |
| M7 | Module images are digest-pinned in the module package and released through the catalog. A tenant may not run a forked module image; tenant-specific behavior is configuration or a tenant content repo, never a code fork (inherited from the operating model, made enforceable by admission policy) |
| M8 | The agent tool surface of a module ships with the module. Installing a module registers its MCP tools with the governed gateway for that tenant only, with the module's risk tiers. Uninstalling deregisters them. Agents never talk to module APIs directly; only through the governed gateway |
| M9 | **Canary and graduation.** New module versions are released to the catalog as `candidate`, installed on the designated canary spoke (Tenant A Energy for Brightwire Cloud; an enterprise chooses its own), soak for a declared period with the verification suite passing, then promote to `stable`. Fleet pin bumps for `stable` follow the roster canary order |
| M10 | Modules are commissioned, not just deployed. A module install is Done when the chart is healthy, SSO works, the agent tool surface is registered, the verification suite passes as run by the spoke's agent, and the result is recorded in the Control API. This carries the module-deploy-commissioning doctrine forward with the Control API as the record instead of Planka cards |
| M11 | Building a module is hub-side product work: source in `axle/modules/`, PRs, CI (chart lint, migration tests on a seeded database, verification suite in an ephemeral spoke), release. The hub agents may author module PRs through coding runners. They never install a candidate module by hand |
| M12 | The module catalog is visible to spoke admins in Pulse with eligibility by profile and price. Opting in is a tenant request that produces the fleet PR |

**Data classes per module** are declared in the data contract and drive backup, migration, and cost attribution:

| Module | Databases | Volumes | Buckets | Secrets |
|---|---|---|---|---|
| CRM (Twenty) | `twenty_<slug>` | local storage PVC | optional S3-compatible bucket | OAuth client, API key |
| Books (Akaunting) | `akaunting_<slug>` (MySQL) | data PVC | none | admin password, DB password |
| Boards (Planka) | `planka_<slug>` | data PVC | none | secret key, API keys |
| CMS (Ghost, then agent-first site platform) | `ghost_<slug>` (MySQL) or none | content PVC | assets bucket | mail, storage SA |
| PageForge | none | none | tenant docs bucket | none |
| E-sign (Documenso) | `documenso_<slug>` | none | tenant documents bucket | signing cert, SMTP |
| File manager | `filemanager_<slug>` | none | tenant filemanager bucket | Django key, DB password |

**Ghost replacement.** The agent-first site platform (Astro, MDX, Keystatic) currently piloted on Cloud Run becomes a module with a migration hook from Ghost content. Tenants opt in per spoke; Ghost is disabled, not uninstalled, until the tenant confirms, and its data is retained per M6.

## 15. Integration plane

- All MCP servers run hub-side behind the governed gateway. Spokes cannot reach an MCP server directly; network policy in the platform namespace admits only the gateway.
- The gateway authenticates the tenant token, resolves the tenant, applies the tenant's tool policy and risk-tier approvals, enforces rate limits, injects tenant credentials server-side, and writes the audit record.
- Tenant integration credentials live in Secret Manager under `int--<server>--<slug>--*` (server-first, so each MCP server's IAM grant is a single prefix condition; GCP IAM Conditions lack regex) and are mounted only into MCP servers. Never into a spoke namespace. Ingest and indexing workers that need integration credentials run hub-side per tenant, not in the spoke.
- Microsoft 365: one Entra application per capability bundle (mail read, mail send, SharePoint with Sites.Selected, Teams) rather than one fat application. Per-customer admin consent. Consent status is a tenant attribute the spoke admin can see.
- Google Workspace: per-tenant service account with domain-wide delegation scoped to the minimum, with an exclusion list configurable by the tenant admin.
- Every integration onboarding is a fleet PR plus a tenant request, never a direct edit of a Deployment.
- Egress from spokes for browsing or fetch goes through a per-tenant allowlist on the egress proxy, expressed in the tenant's fleet directory.

## 16. LLM plane

- LiteLLM is the only path to model providers for hub and spokes. No provider keys exist in any tenant namespace.
- Per-tenant virtual keys carry a model allowlist, budget, rate limits, and tags for attribution. Auto-routing tiers are defined per tenant and are visible to the spoke admin, including which providers and regions each tier may reach.
- Provider data-processing terms and regions are recorded in the catalog per model. Regulated profile restricts to an approved provider set.
- Prompt and response content is not logged by the proxy. Spend, latency, and model are logged with tenant and persona tags.
- Model catalog changes are guardrail packages reviewed by Model Ops and merged by a human.

## 17. Guardrails and policy engine

- The OpenClaw policy engine plugin is mandatory, loaded from read-only config, and evaluates every tool call against the persona's allow and deny list and the risk tier table before the call leaves the gateway.
- The governed gateway evaluates the same policy server-side. Client and server must agree; a disagreement is a policy event.
- Session concurrency, compaction, and context limits are base-owned settings sized per profile so that a single tenant cannot exhaust shared services.
- Outbound identity: a persona may post only as its own channel account. Enforced by the gateway plugin and by channel-side bot permissions.
- Budget guardrails: soft alert, hard stop, and a request path for increase, all per tenant and per persona.

## 18. Observability, cost, and audit

- Per-tenant telemetry from the sidecar and the proxy: health, restarts, sessions, spend by persona and model, drift status, backup freshness, integration call volumes by tier.
- Hub-wide dashboards in Pulse hub; tenant dashboards in Pulse spoke with only that tenant's data.
- Cost attribution reconciles gateway-reported spend against LiteLLM spend logs with a target gap of zero, and against GCP billing export by namespace label.
- Drift report daily: every object where live state differs from git, every break-glass window, every policy event. Zero drift is the steady state.
- SLOs per profile for gateway availability, directive latency, and time-to-detect drift.

## 19. Security requirements

| ID | Requirement |
|---|---|
| S1 | No secret value in any repository, ever. Pre-commit and CI secret scanning on all repos. Fresh repositories for anything published |
| S2 | All images pinned by digest. No `:latest`, no placeholder tags reach a cluster. Admission policy rejects them |
| S3 | Packs and releases signed; signatures verified at boot and at adoption |
| S4 | No public SSH or RDP. OS Login and IAP only. No project-wide SSH keys. Private GKE nodes; control plane endpoint restricted to authorized networks |
| S5 | No project-level roles on tenant service accounts beyond `cloudsql.client`. No `roles/editor` or `roles/owner` on any workload identity |
| S6 | No component reachable by tenants runs as an identity with cluster-wide write |
| S7 | Chat systems that carry instructions to agents enforce MFA, closed registration, and domain restriction |
| S8 | Backups encrypted with customer-managed keys per tenant, access restricted to the tenant's identity and the backup component, versioned with retention |
| S9 | Secret rotation: tenant runtime tokens short-lived; integration credentials rotated on a schedule; rotation is a directive, not a manual step |
| S10 | Session transcripts redact credential-shaped strings at capture |
| S11 | Every workload: read-only root filesystem, no capabilities, `automountServiceAccountToken: false` unless the component needs the API, resource limits set |
| S12 | The weekly isolation audit (T10) and the daily drift report are release gates |

## 20. Backup and disaster recovery

- Cloud SQL regional HA with PITR for the shared Postgres; PgBouncer in front; per-tenant databases and roles.
- Per-tenant state backups (overlay, workspace, memory, sessions) by the sidecar to the tenant's backup bucket with freshness reported to the Control API.
- Hub state (Control API database, audit streams, Argo state) backed up and restorable to a fresh cluster from the fleet repo plus backups. A restore drill is a release gate for major versions.
- RPO and RTO per profile, defined in the implementation plan.

## 21. Enterprise deployment and update channel

1. Enterprise IT runs the `axle` Terraform module against a new GCP project: cluster, foundation identities, Secret Manager, Cloud SQL, edge, operator workstation.
2. They create a fleet repo from the template and set `hub/values.yaml`.
3. Argo bootstraps from the fleet repo. The hub comes up with the hub pack. IT staff are `hub-admins`.
4. Each department is a `spokes/<slug>/` directory with a profile and a department pack. CODEOWNERS grant the department admin PR rights to that directory only.
5. Brightwire, as MSP, holds a GitHub App on the fleet repo that may open release PRs and read telemetry through a Control API token scoped to `releases` and `telemetry`. It cannot merge and cannot issue directives unless the customer grants that scope.
6. Releases are adopted by PR in the customer's canary order. Hub agents in the customer's hub may draft the PR and the compatibility summary.
7. Support engagements produce department packs and fleet PRs, never direct changes.

## 22. Customer self-service surface

Pulse (spoke) is the tenant admin's console. It calls the Control API's tenant-scoped endpoints and nothing else. It can:

- Create, edit, and retire personas within the tenant's persona limit and model allowlist.
- Connect an integration the profile permits, which triggers the consent flow and a tenant request.
- Manage channel accounts and bindings.
- View spend, budgets, audit stream, and drift status for the tenant.
- Request budget, profile, or policy changes that route to the hub admin.

It cannot change base-owned configuration, network policy, packs, or anything outside its namespace. The boundary is documented on the console itself.

### 22.1 Pulse: standardized framework, tenant content

Pulse today is already one codebase with per-tenant runtime configuration and dashboards stored as JSON objects in a per-tenant bucket. Axle formalizes that split and removes the exceptions found in the audit.

| Layer | Owner | Where it lives | Versioned by |
|---|---|---|---|
| Framework image (`pulse-spoke`) | Platform | `axle/services/pulse` | Release; one pin per hub in the fleet repo, no per-spoke skew |
| Tenant runtime config | Hub admin via fleet repo | `spokes/<slug>/pulse/` values: realm, feature flags, service URLs, module list | Fleet PR |
| Brand kit | Tenant | `<slug>-content/brand/` published to the tenant bucket by CI | Tenant content repo |
| Kiosk bundles and custom dashboard front-ends | Tenant, reviewed | `<slug>-content/kiosk/<bundleId>/` built and published to `gs://<tenant>-dashboards/kiosk/<bundleId>@<sha>/` by CI | Tenant content repo; never baked into the framework image |
| Dashboard definitions (`pulse.dashboard.v1`) | Tenant admins and agents at runtime | Tenant dashboards bucket, written through the Pulse UI or the Control API | Bucket versioning; optional export to the content repo |
| Dataset manifests and producers | Tenant, with producers as Kubernetes CronJobs in the spoke namespace | `<slug>-content/datasets/` for producer config; objects in the tenant datasets bucket | Content repo; producers no longer run as hub crons |
| PageForge documents and decks | Tenant | Tenant docs bucket | Bucket versioning |

Rules: the framework image contains no tenant material (no kiosk bundles, no slug lists, no hub-only credentials or content; hub-only pages ship in the same image behind `pulse.profile: hub` and 404 on spokes before auth, `docs/plan/hub-pulse-plan.md` option A, runbook `docs/runbooks/hub-pulse.md`). Pulse performs no Kubernetes or Secret Manager writes; model changes, secret management, integration enablement, and restarts go through the Control API. Pulse writes only to its own tenant's buckets. Dashboard and dataset schemas are published in `axle` so tenant content is portable across framework versions, and the framework validates content against the schema at load.

## 23. Migration from the current platform

Detailed in the implementation plan. Principles: Axle is built clean in a new GCP project; the existing project remains production until each tenant is cut over; tenants are re-provisioned from packs and their data (databases, buckets, tenant state) is migrated; the Week 1 findings from the audit are fixed in the current project immediately and independently of Axle.

## 24. Open source strategy

- Public: `axle` framework layers (charts, policies, Terraform, Control API, governed gateway, sidecar, generic MCP servers), `axle-docs`, `spoke-base` pack.
- Private: department packs, Brightwire fleet repo, billing module, Pulse unless decided otherwise.
- Publication only after: control primitives are enforced in a reference deployment, fresh repositories with clean history, license chosen, security review of the reference deployment passes.
- License: decision pending (Apache 2.0 for adoption versus a source-available license protecting the hosted business).

## 25. Success criteria

| Metric | Target |
|---|---|
| Write paths into a tenant namespace | Exactly two: Argo and the Control API via sidecar |
| Kubernetes write verbs held by any agent identity | Zero |
| Objects in a hub installation not reconciled by Argo | Zero, verified by the drift report |
| Time for Argo to revert a break-glass edit | Under the sync interval, demonstrated in a drill |
| Cross-tenant access from a compromised spoke agent in a red-team drill | None |
| Secret values in any repository history | Zero |
| New spoke provisioning | One PR, under one hour to healthy, no manual steps outside the PR and consent flows |
| Release adoption by an enterprise | One PR, canary order, rollback by revert |
| Cost attribution gap between gateway and proxy | Zero |
| Cluster plumbing cost as a share of total | Below the sum of tenant costs at ten spokes |
| Second-SRE test | An SRE who has never seen the hub provisions a spoke and adopts a release from the docs alone |
| Enterprise security review | Passes with the audit's Section 3 categories closed |
| Module upgrade with data preservation | Upgrade, verification failure, automatic rollback, and restore demonstrated on the canary spoke for every module before `stable` |

## 26. Risks and open questions

| Item | Note |
|---|---|
| OpenClaw support for non-toggleable plugins and read-only config | Verify in the implementation plan; may require a runtime change or an image-level lock |
| Autopilot constraints | 600s termination grace cap; gVisor availability; per-pod request floors driving plumbing cost |
| Migration of tenant state | Session transcripts contain credential-shaped strings today; redact during migration |
| Reviewer capacity | A single human reviewer is a bottleneck; the reviewer-agent design must be trusted before routine merges rely on it |
| Chat platform for enterprise | Teams-first enterprises may not want Mattermost; the hub pack must work with either |
| Pulse coupling | Pulse currently patches Secrets directly; it must become a pure Control API client |
| License and OSS timing | Decision by Casey |

## 27. Glossary

- **Hub:** the control plane plus hub agents for one installation.
- **Spoke:** one tenant's namespace, agents, and apps.
- **Fleet repo:** the per-installation git repository that is the source of truth for that hub.
- **Pack:** a signed, versioned bundle of personas, skills, and policies.
- **Profile:** a named set of chart values selecting apps, isolation, and capabilities.
- **Module:** a tenant-scoped application package (CRM, books, boards, CMS, documents, e-sign, files) that a spoke opts into, deployed inside the spoke namespace with a data contract and an agent tool surface.
- **Directive:** a typed runtime command from the Control API to a spoke sidecar.
- **Request:** a tenant-originated change proposal handled by the Control API.
- **Break-glass:** time-boxed human elevation with audit.
