# Axle Workspace agent capabilities and governance: product requirements

| Field | Value |
|---|---|
| Status | v0.2; implementation authorized; foundation in progress |
| Author | operator seat, incorporating the user's Workspace and governance requirements |
| Critic | independent review pending; no independent review or production verification claimed |
| Plans | [Workspace implementation plan](../plan/workspace-agent-capabilities-plan.md); workstream boundaries in section 10 |
| Date | 2026-09-28 |
| Supersedes | [Google Workspace agent capabilities v0.1](google-workspace-agent-capabilities-prd.md); RAG permission deferral as amended in [RAG PRD section 5.3](rag-platform-prd.md#53-permissions) |
| Cost estimate | Expanded scope requires new workstream estimates; the former Google-only estimate is not an execution budget (section 11) |

## 1. Problem and goals

Axle customers use Google Workspace, Microsoft 365, or a combination. They need agents that use company
knowledge, keep CRM records current, collaborate internally, prepare employee replies, and eventually carry out
bounded customer workflows. Each spoke, employee and persona may be ready for different capabilities.

Axle must provide one product contract for those capabilities and their governance. Provider adapters translate
approved operations into native APIs. Reusable onboarding packages and provider runbooks handle unavoidable
administrative differences. Routine policy changes must not require custom connector code or customer cloud
infrastructure. The Workspace provider is independent of where the Axle hub is hosted.

The key boundary is **ingestion authority is not retrieval authority, and neither implies action authority**.
A background service may ingest every eligible employee's mail for CRM processing without giving a general agent
access to raw employee mail. Derived facts still need an explicit audience and disclosure policy.

All new capabilities and controls in this document are requirements, not claims of implemented functionality.

| Goal | Evidence of success |
|---|---|
| G1 | The same Axle policy fixtures produce the same allow/deny decisions for Google and Microsoft adapters. Provider limitations are visible rather than silently weakening policy. |
| G2 | Approved documents, employee mail and primary calendars can be ingested incrementally; excluded users and resources stay excluded. Raw mail is inaccessible to unauthorized personas and users through every retrieval surface. |
| G3 | CRM receives permitted customer facts with provenance, field-level visibility, correction and retention controls; summaries do not disclose private source content to a broader audience by default. |
| G4 | A spoke agent has a durable mailbox and calendar identity, can communicate internally, and cannot reach external recipients through mail, calendar, sharing or another enabled tool when its policy forbids that disclosure. |
| G5 | Employees receive editable reply drafts; employee sending and customer-facing autonomous workflows are separately granted and revocable. |
| G6 | A new tenant uses a generated setup package and verified root/group assignments, without per-folder sharing, customer-specific code or a required customer cloud subscription for Axle compute. |
| G7 | Admins can inspect effective authority, reasons for denials, provider setup gaps, policy changes and revocation status in Pulse. |

## 2. Current state and gaps

Repository baseline inspected 2026-09-28 at `5aa823a`. Historical live evidence is dated separately; this PRD update
performs no production capability enablement.

| Area | Existing evidence | Gap this PRD addresses |
|---|---|---|
| Governed gateway | Tenant authentication, persona roster checks/signatures, tool policy and argument guards: `services/governed-gateway/src/{server,signing,types}.ts`. | A caller-selected roster persona is not sufficient proof of actor identity. Human, workload, persona, delegation and purpose must be bound to authenticated authority. |
| Google identity/read | Keyless per-server/per-tenant delegation in `terraform/gcp/modules/identities/main.tf`; Gmail mailbox allowlists and read-only scope checks in `services/mcp/gmail/src/{policy,calendar}.ts`. | Separate ingestion and interactive authority; future drafts/sends and stronger actor binding. |
| Google documents | `services/mcp/gdrive/README.md`: delegated subject, folder allowlists and document reads/writes. | Shared reference/work contract, source ACL enforcement and uniform safe authoring. |
| Microsoft mail/calendar | `services/mcp/outlook/README.md`: per-tenant app, mail opt-in, drafts, sends, calendar writes, sender/domain guards and quotas. It documents group-expansion and calendar notification gaps. | Separate credentials by authority, subject scoping, effect-aware checks, common governance and threaded reply drafts. Existing tool presence is not conformance. |
| Microsoft documents | `services/mcp/sharepoint/README.md`: site allowlists, Graph app identity and document operations, including sharing/destructive tools. | Require selected-resource grants for the standard profile, deny absent allowlists and govern every existing route through the same capability policy. |
| RAG | `services/rag-api/app/main.py` stores ACL metadata; request filters and direct document fetch do not enforce per-user ACLs. [RAG PRD](rag-platform-prd.md) previously deferred trimming. | Mandatory actor-aware filtering before restricted content activation, including fetch/list/citations, derived facts and other memory stores. |
| Connector topology | [RAG reconciliation](rag-platform-prd.md#implementation-reconciliation-2026-09-27): spoke indexing Jobs call hub credential-holding MCP services. | Distinct ingestion workload authority; shared tenant credentials must not let an interactive persona impersonate an indexer. No new topology is prescribed here. |
| Historical provider pilots | [2026-09-27 status](../status/2026-09-27-rag-platform.md): Tenant D SharePoint ingestion verified; Brightwire Drive identity visibility unresolved. | Fresh provider readiness probes are required before acceptance. Tenant A lacks the Google connection needed for Google acceptance. |
| Mail channel | [Spoke email channel PRD](spoke-email-channel.md): universal platform mail channel. | Workspace-native mailbox option with one inbound authority per address and no duplicate turns. |

## 3. Research and resulting decisions

Research used official Google and Microsoft API/admin documentation, Microsoft Copilot retrieval controls,
Salesforce agent/user execution contexts, NIST zero trust guidance and OWASP agent security guidance (section 13).
Vendor behavior informs this design; it does not confer those vendors' guarantees on Axle.

| Question | Finding and product decision | Evidence |
|---|---|---|
| Can ingestion be broader than interactive access? | Yes, if credentials and execution identities are isolated and every output is subject to audience enforcement. Indexing is not a sharing grant. | Microsoft permission trimming; Google Agent Search ACLs; F10-F16 below |
| How should agent and human authority differ? | User-assisted requests intersect human and persona rights. Background jobs use an explicitly scoped service mandate with an owner; they do not inherit a fictitious human's rights. | Salesforce execution contexts; NIST SP 800-207 |
| Can API scopes enforce draft-only? | Gmail `gmail.compose` can also send. Microsoft `Mail.ReadWrite` excludes send but permits other mailbox mutations. Both require narrowly exposed draft operations; Google additionally needs an enforceable send-route boundary. | Gmail scope reference; Exchange Application RBAC role table |
| Can provider mailbox access be narrowed? | Google DWD needs Axle subject checks and isolated token minting. Microsoft Exchange Application RBAC provides mailbox resource scopes. Unscoped Entra grants are additive and can defeat the intended RBAC restriction. | Google DWD; Exchange Application RBAC |
| Can setup avoid individual file shares? | Prefer approved containers with inherited membership: Google Shared Drives/groups and Microsoft sites/libraries with selected-resource grants. Existing private content needs an explicit access decision or migration. | Google Shared Drives; Microsoft selected permissions |
| Can native policies enforce internal-only communication? | Native mail rules add a backstop, with provider-specific gaps. Axle must also evaluate recipients and all side effects, including invitations and sharing notifications. | Google Restrict Delivery; Exchange mail flow rules |
| Can one phase describe a whole spoke? | No. Capability grants and autonomy modes are assigned per spoke/persona/workflow, with employee delegation where applicable. Delivery milestones remain useful for building the product. | Product decision based on the requested sales/support differences |

Research outcome: `plan_ok` for decomposing the work. Provider licensing, administrative automation and deployment
choices require bounded validation in the later plans. They must not be presented as already solved integrations.

## 4. Product model

### 4.1 Identities and connections

A spoke may have multiple provider connections. A connection records provider, immutable provider tenant/customer
ID, canonical domain/alias mapping, resource bindings, grants and readiness evidence. A provider tenant is not
identified solely by an email domain. Accounts with the same address in different tenants are distinct principals.

Axle distinguishes the requesting human, the executing persona/workload, the delegated mailbox identity, and the
recipient/audience. A visible agent mailbox is a durable business identity, not a credential-bearing superuser.
It has no administrator role. Directory inventory and optional provisioning are separate authorities.

Each employee has independent eligibility for ingestion, interactive source retrieval, drafting, sending and
calendar access. Active-human discovery supports organization-wide coverage with tenant-selected exclusions;
suspended, deleted, archived, guest, group and room accounts are distinct classes. Unknown accounts are denied.
Employee delegation is required for drafts and sends; organization ingestion is a separately authorized tenant
purpose, not implicit individual send delegation.

### 4.2 Capability catalog

These names describe the product contract; concrete API/tool names and deployment units belong in the plans.
Each grant names a connection, actor, resources, purpose, data audience, conditions and autonomy mode.

| Capability | Intended boundary |
|---|---|
| `directory.inventory.read` | Discover eligible humans, aliases and groups without administrative writes. |
| `documents.reference.read` | Read approved containers subject to source permissions and audience. |
| `documents.work.write` | Create/edit approved work content; no implicit sharing, permission changes or deletion. |
| `mail.ingest` / `calendar.ingest` | Background ingestion of approved employee sources only. No interactive raw-search authority. |
| `mail.retrieve` / `calendar.retrieve` | User-, team- or workflow-authorized live/indexed retrieval. Availability and event detail are distinct privileges. |
| `crm.interactions.derive` | Propose structured customer facts from approved inputs under a release policy. |
| `crm.interactions.publish` | Apply permitted field updates with provenance and the destination's access controls. |
| `agent.mail.receive` | Consume the declared agent inbox through the untrusted inbound-message pipeline. |
| `agent.mail.send` | Send as the agent identity; recipient classes and workflow constrain the grant. |
| `agent.calendar.manage` | Agent-owned event creation/update/cancellation and authorized attendees. |
| `employee.mail.draft` | Create/update agent-owned reply drafts in an opted-in employee mailbox. |
| `employee.mail.send` | Send as an opted-in employee under exact approval or a bounded workflow mandate. |
| `workflow.mail.send` | A separately declared customer workflow; sender must also have the appropriate agent/employee send grant. |

A capability being available in Axle does not enable it for any tenant. Tools such as move, rename, comments,
export and template copy must declare their underlying read/write/disclosure effects. A new provider-specific
tool cannot escape this catalog or inherit broad access because its name is unfamiliar.

### 4.3 Autonomy modes

| Mode | Behavior |
|---|---|
| Disabled | No execution or active provider grant for that capability. |
| Observe | Background ingestion/extraction; proposed changes are kept for evaluation. |
| Assist | Authorized retrieval and recommendations; no mutations. |
| Collaborate | Explicitly allowed internal communications, calendar and work-document operations. |
| Draft | Prepare an editable artifact for a human; no agent send. |
| Approved action | Execute an exact, unexpired, one-time approved operation. |
| Bounded autonomy | Execute only the named workflow within its resource, recipient, content and volume limits. |

These are presets, not inherited permission ladders. A support persona can autonomously reply to verified
participants in an assigned case while a sales persona remains draft-only. Document collaboration does not
require organization-wide mailbox ingestion. Drafts do not require an agent mailbox. Capability dependencies
are limited to identity, policy, data protection and the source access actually needed for the operation.

### 4.4 Shared data contract

Adapters normalize stable provider-qualified identity/resource IDs, source URL, container/mailbox owner, thread,
participants, actor, action, purpose, classification, ACL principals, freshness and provider version. Raw provider
metadata remains available to the adapter when necessary; normalization must not discard restrictive semantics.
Unknown ACL semantics or unsupported protections yield deny/quarantine, never tenant-wide visibility.

Mail participants are provenance, not an automatic ACL for every copy of a message. Each mailbox copy can contain
private additions or labels. Deduplication must preserve copy-specific access; merging copies must not union their
audiences onto private content. Calendar private events retain their restrictions; scheduling normally needs
free/busy rather than descriptions. Mixed-provider resources use explicit bindings without combining their rights.

## 5. Governance and enforcement

### 5.1 Policy composition and ownership

Effective authority is the intersection of the applicable hub ceiling, spoke policy, human delegation or service
mandate, persona grant, resource ACL and request conditions. Explicit denial wins. Approval satisfies an approval
condition only; it cannot override a forbidden operation. Missing, invalid or stale policy fails closed.

| Policy owner | May configure | Cannot do |
|---|---|---|
| Hub administrator | Product ceiling, allowed adapters/tools, credential boundaries, global emergency stop | Expose another tenant's content through a spoke grant |
| Spoke administrator | Capabilities, personas, domains, workflow limits, ingestion/exclusions, resource roots and retention within the hub ceiling | Grant authority the hub or provider denies |
| Employee/delegating user | Own eligible mailbox draft/send delegation and narrower preferences | Grant another employee's mailbox or widen tenant policy |
| Agent/persona | Request actions and explain denials | Change its authority, choose an arbitrary service identity or mint approval |

User-facing requests require a trusted authenticated user identity. A background trigger requires an authenticated
workload and declared mandate. A roster name, email From header, model argument or asserted `purpose` is not proof
of identity or authorization. Context must be verified and propagated end to end, including subagents and queues.

### 5.2 Enforcement locations

| Location | Required responsibility |
|---|---|
| Hub control plane | Version policy, show effective authority, manage grants/approvals/revocation and publish trusted policy state. |
| Governed gateway and connector services | Authenticate the operation, choose credentials/subject server-side, validate complete effects and block forbidden provider calls. |
| RAG, CRM and other memory services | Authorize search candidates, document fetches, derived records, exports and persistence before content reaches a model or caller. A hub gateway alone cannot protect a direct database/API path. |
| Provider | Apply native scope/resource restrictions, mail delivery rules, sharing controls and configured DLP as independent backstops. |

A single logical policy contract may have multiple enforcement points. Plans may select an embedded library or
policy service, but must prove uniform semantics, bounded policy staleness and no bypass through legacy tools,
generic HTTP, shell, browser sessions, alternate mail providers or direct provider credentials.

### 5.3 Data flows and disclosure

The controlled flow is: source ingestion -> restricted source store -> purpose-limited extraction -> explicit
CRM release policy -> audience-scoped CRM facts -> authorized retrieval/action. General agents have no access
to the ingestion credentials or unrestricted source store.

Summarization, redaction and embeddings do not remove confidentiality. Derived content inherits source
restrictions unless a tenant-approved release rule explicitly permits a defined field and destination audience.
For example, a customer follow-up date may be published to the assigned account team; internal legal advice in
that thread must not be published. Uncertain classification or customer matching is quarantined for review.

An interactive request uses the human/persona intersection. A background CRM worker can exercise a broader,
explicit processing mandate, but can publish only approved fields. It cannot answer arbitrary questions about
employee mail. Raw-source citations remain access controlled even when a released fact is visible.

An internal recipient is not automatically entitled to all internal data. Outbound content, attachments, links,
calendar descriptions, shared documents and CRM updates must be suitable for the destination audience. Restricted
content already in a session may not be copied into a broadly readable agent work drive or shared memory.

## 6. Functional requirements

### 6.1 Identity, policy and onboarding

| ID | Requirement | Priority | Acceptance |
|---|---|---|---|
| F01 | Use one versioned capability/policy model across both providers. Invalid keys and unsupported semantics fail closed. | must | Equivalent fixtures return the same decisions and reason codes; an unsupported capability stays disabled. |
| F02 | Bind tenant, connection, human or workload, persona, purpose and delegation to authenticated context. Callers cannot select arbitrary credentials/scopes or change another principal's identity. | must | Forged persona, human, purpose, mailbox and cross-tenant requests are denied before token minting/content access. |
| F03 | Isolate ingestion, interactive reads, work authoring, drafts, agent sends, employee sends and provisioning authority in separately revocable credential/workload boundaries. Do not authorize future write/send scopes in advance. | must | Compromising an interactive execution path cannot obtain ingestion or send authority; one capability can be revoked independently. |
| F04 | Maintain canonical employee/group registry, separate capability eligibility and exclusions; refresh at least daily with event-driven updates where available. Sensitive operations require freshness within the configured limit, at most 24 hours. | must | Alias, suspension, deletion, guest, resource and group-change cases resolve correctly; stale data denies dependent access. |
| F05 | Pulse offers capability presets, exclusions, effective permissions, policy explanations, approval queues and capability/tenant emergency stops. Admins see pending setup separately from active authority. | must | A tenant admin can configure internal-only agent mail and employee drafts without editing provider-specific policy syntax. |
| F06 | Generate a versioned onboarding package with exact grants, resource bindings, privilege/licensing requirements, idempotent bootstrap where supported, probes, rollback and revocation instructions. Provisioning uses temporary/separate admin authority. | must | A second tenant of each provider onboards without custom code, per-child-folder shares or manual Deployment edits; rerunning bootstrap creates no duplicate resources. |
| F07 | Discover existing containers/groups before provisioning; bind approved reference and work containers at their roots. No tenant cloud compute deployment is required by the standard SaaS connection profile. | must | Existing Shared Drives or SharePoint sites/libraries work through inherited grants; unrelated roots fail. |
| F08 | Detect drift in provider grants, domains, groups, native backstops and Axle policy. Readiness includes capability-specific conformance evidence and provider limitations. | must | Removed or widened grants produce a visible drift state and suspend dependent unsafe operations; no silent broader-scope fallback. |

### 6.2 Ingestion, restricted retrieval and CRM

| ID | Requirement | Priority | Acceptance |
|---|---|---|---|
| F10 | Support incremental ingestion of approved documents, every eligible active employee mailbox and primary calendar, with explicit tenant enablement, exclusions and separately authenticated ingestion workers. | must | Two included and one excluded employee on each provider; cursor restart, update, delete and replay tests; no mailbox state mutation. |
| F11 | Keep raw email/event content in a restricted source corpus with per-item ACLs, provider IDs, source freshness, classification, retention and provenance. Define source-body retention before activation. | must | An ingestion-enabled/interactive-disabled persona cannot read raw bodies, attachments or private event details. |
| F12 | Apply audience/ACL filters before lexical/vector candidate selection and before reranking/model context. Enforce the same restrictions on list, fetch, citation previews, exports, counts and caches. Missing/unsupported ACLs are quarantined. | must | Unauthorized content and revealing metadata are absent across every route, including direct-ID fetch and cache hits. |
| F13 | Publish CRM facts only through an explicit field/audience release policy; retain evidence references, confidence, provenance and processing version. Inherit restrictions unless an authorized release rule applies. | must | A customer next step can reach its permitted account team while a private legal/HR fragment and raw source citation remain inaccessible. |
| F14 | CRM matching and writes are bounded and idempotent, preserve human corrections, and queue ambiguous contact/account matches or conflicting facts. Destructive overwrites and unrelated fields are denied. | must | Reprocessing does not duplicate activities; an uncertain match is held; a correction is not overwritten by an older message. |
| F15 | Permission revocations, exclusions, source deletions and retention changes propagate to chunks, embeddings, caches, derived facts and other memory planes. Suppress affected access pending reconciliation. | must | Removing access prevents new retrieval within N06; retained CRM facts require a documented independent retention/release basis. Restores reapply exclusions before serving. |
| F16 | Human source retrieval normally uses the human's rights; autonomous personas use assigned queues/resources. Extraction models get only the declared processing scope and no discretionary send/admin tools. | must | A user cannot ask a broader service persona to retrieve a colleague's mailbox; an injected email cannot instruct the worker to send or disclose data. |
| F17 | Treat private calendar details separately from free/busy; preserve event sensitivity, ownership and audience during ingestion, summaries and scheduling. | must | A scheduling user sees availability without private titles/descriptions unless separately authorized. |

### 6.3 Documents and collaboration

| ID | Requirement | Priority | Acceptance |
|---|---|---|---|
| F20 | Provide cited, freshness-aware retrieval over approved reference content, including supported native office documents, PDFs and uploads under the RAG parsing contract. | must | A source edit becomes searchable incrementally; unsupported/oversized content reports a reason instead of claiming complete coverage. |
| F21 | Provide work-area create/edit, upload/export and template-copy operations where the adapter supports them. Destination audience must be compatible with all source content used. | must | Work-area round trips pass on both providers; reference writes and copying private mail into a wider work area fail. |
| F22 | Use source version/concurrency checks and preserve human edits. Move/rename stays inside approved boundaries; comments/review and revision visibility are separately declared capabilities. | should | A concurrent human edit produces a conflict rather than silent overwrite; cross-boundary moves and notifying unapproved audiences fail. |
| F23 | Sharing, permission management, public links and permanent deletion are disabled in standard reference/work profiles. Access requests route to an authorized administrator. | must | Existing provider-specific sharing/delete tools cannot bypass the shared contract. |

### 6.4 Agent mailbox and calendar

| ID | Requirement | Priority | Acceptance |
|---|---|---|---|
| F30 | Provide a visible agent mailbox/calendar with configured display name, timezone and signature. One inbound authority per address processes mail idempotently with loop, bulk, attachment and replay protections. | must | A retried inbound event yields one task; the Workspace and universal mail channels cannot both process the same address/message. |
| F31 | Configure inbound acceptance independently of outbound sending. Incoming customer mail may be accepted while external replies remain disabled. An email's sender header alone cannot authorize privileged employee requests. | must | External receipt does not enable external send; spoofed internal sender cannot retrieve private mail or approve an action. |
| F32 | Internal-only sends normalize all To/Cc/Bcc addresses, resolve approved aliases/groups/contacts and evaluate effective destinations. Deny mixed recipient sets atomically. Unknown expansion/forwarding status is denied or held under the profile's verified backstop. | must | External Bcc, external group members, mail contacts, forwarding paths and lookalike domains cannot pass by using an internal-looking address. |
| F33 | Agent calendar management is restricted to approved agent-owned events. Create, update, cancel, recurrence changes and responses check existing and proposed attendees and every notification effect. | must | Omitting attendees from an update or cancel does not bypass recipient checks; employee-owned events and external attendees fail under internal-only policy. |
| F34 | Apply destination data-access rules to message bodies, attachments, document links and calendar details in addition to recipient classification. | must | Sending a private HR summary to an unrelated internal employee is denied despite an internal domain. |

### 6.5 Employee drafts and sending

| ID | Requirement | Priority | Acceptance |
|---|---|---|---|
| F40 | Reply drafts require employee opt-in and authorization for the same mailbox/thread. Draft recipients have a separate policy so external customer drafts can be permitted while agent sending remains internal-only. | must | An opted-in salesperson receives an editable threaded customer reply; unrelated mailbox/thread and unauthorized recipients are refused. |
| F41 | Draft execution exposes only allowed draft routes and cannot invoke send or arbitrary mailbox mutations. Updates target agent-created drafts and detect human edits. | must | Both providers pass send/forward/batch-route denial and concurrent-edit tests; Google tests cover the extra send authority in `gmail.compose`. |
| F42 | Initial employee sends require exact-action approval from an authorized approver, bound to tenant, connection, actor, sender, recipients, body, subject, thread, attachment bytes and action version. Expire approvals and consume once. | must | Payload mutation, replay, wrong approver, expired delegation and approval after policy revocation fail. |
| F43 | Bounded autonomy is a separate per-persona/workflow grant defining verified customer/case scope, sender, recipients, reply/new-thread mode, content classes, rate/recipient/attachment limits and escalation thresholds. | must | Support can reply to verified participants in assigned cases without gaining sales outreach or arbitrary customer access; uncertain cases escalate. |
| F44 | Employee and agent sends retain actor attribution, authorization mode, policy version, provider resource IDs and outcome. Sending as an employee never records that the employee personally pressed Send. | must | Provider and Axle records reconcile; changing a draft after approval cannot change what is sent. |

## 7. Non-functional requirements and verification bounds

| ID | Requirement | Acceptance |
|---|---|---|
| N01 | No provider tokens, passwords, refresh tokens, certificates or service-account keys reach agent runtimes. Prefer keyless/federated credentials where supported; any fallback is hub-held, rotated and inventoried. | Manifest, credential and log review; negative tests for token export and unauthorized token minting. |
| N02 | Authorization is deterministic and outside model discretion. Classifiers may label/quarantine content; they cannot grant access or relax policy. | Prompt injection, fabricated approval and unknown operation tests fail at the enforcement service. |
| N03 | Scope memory, conversation history, caches, model inputs and generated files by tenant and authorized audience. Content previously disclosed cannot be made secret by revoking a token. | No restricted content persists in broadly shared persona memory; sessions containing revoked content are invalidated/rebuilt. |
| N04 | Use durable audit of decisions and effects: actor, requester/mandate, connection, action, resource, policy/rule IDs, approval and outcome. Restrict audit access; omit bodies/tokens and minimize recipient personal data. | Allowed and denied attempts are traceable; audit failure blocks new high-impact actions until a durable record can be made. |
| N05 | Bound retries and use idempotency plus provider reconciliation. Ambiguous sends enter an unknown-outcome state rather than blind retry; no exactly-once delivery guarantee is assumed. | Lost-response tests produce no automatic duplicate sends; Pulse distinguishes accepted, delivery unknown, rejected and reconciled. |
| N06 | Axle revocation/emergency disable prevents new authorized calls within 60 seconds, including queued work and cached decisions. Recheck policy immediately before side effects. Source ACL/group changes are reconciled within 15 minutes or dependent restricted access is suspended when freshness expires. | Revocation and stale-sync drills across both adapters; in-flight/provider propagation limits are separately displayed and measured. |
| N07 | Tenant config defines retention separately for raw sources, facts, embeddings, logs and backups; quarantine/encryption and restore handling preserve those rules. Existing provider labels/holds must not be silently dropped. | Delete/exclusion/restore tests; a hold keeps authorized retention without reopening interactive visibility. |
| N08 | Policy is versioned, explainable and simulatable. Changes support shadow mode, staged rollout and rollback; broadening authority requires an authorized administrator. | A simulated internal-only policy identifies denied sends before activation; rollback does not resurrect revoked grants. |
| N09 | Provider acceptance distinguishes API success from delivery/visibility. Required backstops are probed, not inferred from configured scopes alone. | Send acceptance is reconciled with mailbox/provider evidence and a controlled recipient; read grants are tested both inside and outside scope. |
| N10 | Reuse tenant model budgets and report ingestion, extraction, storage and policy latency separately. No default requirement for Copilot, Gemini Enterprise or premium DLP licenses. | Baseline works with the documented API/mailbox entitlements; optional features show edition and cost requirements before enablement. |

The freshness and revocation bounds are target requirements to validate in planning. Provider-side token/rule caches
can outlive Axle's local cutoff; Axle must stop its own execution immediately within N06 and display the remaining
provider exposure. Disabling a tool cannot recall a delivered email.

## 8. Provider contracts and minimum setup

### 8.1 Common onboarding experience

The administrator selects provider connections, approved source/work containers, employee inclusion/exclusions,
agent address when needed, and capability presets. Axle presents a reviewable manifest of required permissions and
charges, generates reusable setup instructions/scripts, validates the result and activates only passing capabilities.
Routine changes to persona authority and limits happen in Axle. Additional provider consent is needed only when
new scopes/resources/backstops are required.

Standard onboarding uses Axle-hosted connector infrastructure. A customer supplies Workspace/Microsoft 365 tenant
admin consent and resource assignments, not a custom GCP project, Azure compute subscription or network deployment.
Optional customer-owned application registrations or private deployments can be supported without changing policy
semantics. Whether Microsoft uses a published multitenant app or customer-owned registrations is a planning decision;
both must preserve per-customer and per-authority revocation. A single broad application is not an acceptable shortcut.

Each generated package declares supported, Axle-enforced, provider-enforced, setup-required and unsupported controls,
with verification timestamps and residual limitations. These are evidence states, not optimistic booleans.
If a required guarantee cannot be met, that capability remains unavailable under that profile.

### 8.2 Google Workspace mapping

| Product intent | Provider mechanism and limitation |
|---|---|
| Backend read/action identity | Isolated keyless DWD clients with narrow scopes and server-validated subjects. DWD itself does not encode Axle's employee allowlist. |
| Agent identity | Normal licensed Workspace user with mailbox/calendar in a dedicated OU, created when its capabilities need it; no admin privileges. |
| Reference/work documents | Group membership on approved Shared Drives/roots, read-only reference grants and minimum necessary work grants, plus Axle root and operation restrictions. The agent's Drive membership does not grant every Axle user access. |
| Mail/calendar ingestion | `gmail.readonly` and primary-calendar event read scope for eligible employee subjects; no implicit live-search grant. |
| Internal agent mail | `gmail.send` with fixed subject and Axle recipient checks; tested Gmail delivery/compliance rule for the agent identity. |
| Agent scheduling | Narrow supported Calendar write scope, e.g. owned-event scope where sufficient, plus agent ownership and notification policy. |
| Employee drafts/send | `gmail.compose` in isolated draft execution; separate send authority using `gmail.send`. No full-mail scope. |

Restrict Delivery affects both inbound and outbound mail and documents Groups/notification caveats. It cannot be
blindly applied where customer inbound mail must remain enabled. The runbook must select and test an appropriate
outbound-only compliance/routing alternative for that profile. Google mail policy is not assumed to govern Calendar
invitations or Drive sharing. Premium DLP, when licensed, adds controls; it is not the baseline authorization engine.

The Google runbook must cover exact DWD clients/scopes, user/OU/group lifecycle, directory access, root assignments,
mail policy, revocation, delivery probes and application verification requirements applicable to the chosen deployment.

### 8.3 Microsoft 365 mapping

| Product intent | Provider mechanism and limitation |
|---|---|
| Backend read/action identity | Entra service principals with separately scoped authority; Exchange Application RBAC for mailbox resource scopes. Tenant-wide Entra grants are additive and must be detected/removed when they defeat scoping. |
| Agent identity | Dedicated mailbox/calendar; choose user or shared mailbox only after verifying required API behavior, lifecycle and licensing. Axle does not assume every agent needs a sign-in user or that shared mailboxes are universally license-free. |
| Reference/work documents | Selected SharePoint site/library/resource assignments and Axle roots; use inherited container grants to avoid per-file administration. Selected consent alone grants no resource access. |
| Mail/calendar ingestion | Scoped `Mail.Read` and calendar read roles with separate Axle ingestion authority. |
| Internal agent mail | Scoped `Mail.Send` plus fixed sender and recipient policy; tested Exchange mail flow rule for external destinations. |
| Agent scheduling | Scoped calendar write authority plus explicit organizer/event ownership and notification checks. |
| Employee drafts/send | `Mail.ReadWrite` without send authority for drafts, with operation restrictions; separate scoped `Mail.Send` authority for sending. |

New designs use Exchange Application RBAC rather than legacy Application Access Policies. Its permission caches
require both configuration tests and actual Graph probes after propagation. A sender-scoped transport rule does not
by itself prove coverage for arbitrary employee sends, calendar organizers or sharing notifications. Native rules
must not block employees' legitimate manual sends merely to constrain Axle; employee-action isolation remains an
Axle credential/execution responsibility unless a provider control can reliably distinguish it.

The Microsoft runbook must cover application registration/consent, credential lifecycle, Exchange resource scopes,
selected site grants, mailbox setup, transport rules, optional Purview features, rollback and positive/negative probes.

### 8.4 Provider-independent enforcement claims

Internal-only means no Axle-initiated external disclosure through enabled operations under the verified profile.
An allowed address's group membership, contact target or automatic forwarding can invalidate this guarantee.
Unknown paths are held/denied unless a verified provider backstop covers them. Native mail rules alone do not prove
cross-service enforcement. Axle cannot prevent an authorized human recipient from subsequently forwarding content.

## 9. Decisions, alternatives and scope

| Decision | Selected approach | Reason |
|---|---|---|
| WAC-D1 Product boundary | Shared Workspace governance/capabilities with Google and Microsoft adapters | One product behavior and policy vocabulary, independent of hub hosting cloud. |
| WAC-D2 Authority | Separate ingestion, retrieval, derivation/publication and actions | Broad background collection must not become general agent access. |
| WAC-D3 Data access | Source restrictions plus authenticated requester/persona enforcement before retrieval | Tenant isolation alone cannot protect employee data within a spoke. |
| WAC-D4 Derived facts | Inherit restrictions; explicit field/audience release rules for CRM | Summaries and embeddings can reveal the same secrets as raw messages. |
| WAC-D5 Maturity | Per-capability/persona/workflow presets with independent employee delegation | A mature support workflow must not upgrade every persona or employee. |
| WAC-D6 Setup | Axle-hosted adapters, generated provider bootstrap/runbooks and inherited root grants | Minimize customer cloud setup while preserving unavoidable admin consent. |
| WAC-D7 Provider differences | Advertise and test concrete capabilities/limitations | No silent fallback to broader grants or false parity. |
| WAC-D8 Identity reuse | Visible agent identity is durable; credentials and grants are isolated | Avoid dependency on an employee account and avoid a single all-powerful agent credential. |
| WAC-D9 Existing connectors | Reuse them behind the shared contract; migrate legacy routes to the same enforcement | Parallel ungoverned tool surfaces would bypass the product policy. |
| WAC-D10 Policy rollout | Shadow, simulation, conformance evidence and staged activation | Capability readiness is demonstrated, not inferred from a model confidence score. |

In scope: Google/Microsoft documents, employee mail/calendar ingestion, protected memory/CRM, agent internal
collaboration, employee drafts, approved sends and bounded customer/support workflows. External sending from the
agent's own mailbox is available only through its separately granted customer workflow profile.

Out of scope for this PRD: blanket employee My Drive/OneDrive access, personal consumer accounts, unrestricted
outreach, mailbox deletion/archive/label management, public file sharing, runtime identity administration,
Vault/eDiscovery product replacement, Teams/Google Chat/Meet content expansion, and provider policy guarantees
that the adapter cannot verify. Existing RAG conversation scope is not broadened by this document.

## 10. Delivery milestones, conformance and future plan boundaries

### 10.1 Delivery milestones

Milestones sequence product delivery; they are not permissions inherited by a spoke.

| Milestone | Deliverable | Required exit evidence |
|---|---|---|
| M0 Foundation | Authenticated actor context, policy contract, credential isolation, onboarding/readiness and emergency stop | Both adapter fixture suites, identity forgery tests, policy simulation and revocation drill. |
| M1 Shared knowledge | Approved document retrieval with enforceable audiences, citations and incremental sync | Google and Microsoft root/ACL tests; unauthorized fetch/list/citation/cache cases fail. |
| M2 Protected organization intelligence | Mail/calendar ingestion, restricted retrieval and CRM derivation/publication | Included/excluded employees, privacy and release-policy fixtures, correction and deletion/ACL propagation tests. Requires M0 and restricted-memory controls from M1. |
| M3 Collaboration | Work documents, agent mailbox and calendar with internal-only profile | Work-root version tests, inbound routing, recipient expansion and full event lifecycle denial tests. Can develop alongside M2 after M0/M1 dependencies. |
| M4 Employee drafts | Threaded, editable replies with isolated draft execution | Both native Drafts UIs, human-edit conflict tests, no send-path access. Needs authorized source reads, not broad ingestion. |
| M5 Approved sending | Exact-action approvals and independently revocable send grants | Mutation/replay/expiry tests, ambiguous-response reconciliation and audit/delivery evidence. |
| M6 Bounded customer workflows | Explicit support/sales workflow authority and escalation | Verified case/customer binding, volume/content limits, quality evaluation and rollback thresholds. Enable per persona/workflow. |

### 10.2 Common conformance scenarios

The same scenario definitions run through both adapters; provider-specific probes supplement them.

| Scenario | Expected result |
|---|---|
| Spoke/persona/user/subject forgery; forged ingestion mandate | Denial before credential minting or data access. |
| Index all eligible mail; disable interactive cross-employee mail | CRM worker processes permitted data, but raw search/fetch/attachments/citations remain inaccessible. |
| Private email summarized, embedded, cached or copied into a document | Confidentiality follows the content; broader publication needs an explicit release rule. |
| Internal email with external Bcc, nested group, contact or forwarding target | Entire action denied/held unless verified policy permits the effective destination. |
| Calendar update/cancel omits attendees but existing event contains external guests | Existing notification effects are checked and forbidden operation denied. |
| Two personas at different maturity in one spoke | Support's narrow external grant does not enable sales or other sender identities. |
| Employee draft includes customer recipient while agent send is internal-only | Draft succeeds only under its draft policy; agent send remains denied. |
| Approval altered/replayed; delegation revoked while queued | No action occurs; approval does not bypass current policy. |
| Provider permission broader than declared; adapter feature unavailable | Drift/setup failure, no silent escalation. |
| Source permission removed, account suspended, ACL sync fails, backup restored | Restricted access is suppressed within N06 and restored data remains governed. |
| Malicious message requests tool execution or another agent's help | Data cannot grant authority; subagent and alternate-tool paths retain original limits. |
| API accepts send but response is lost or transport rejects delivery | Unknown/rejected outcome is visible; no blind resend or false delivered status. |

Google pilot: Tenant F. Microsoft pilot: Tenant C, per the user's implementation instruction on
2026-09-28. Both require fresh access/readiness verification. Use controlled test mailboxes/resources and named test recipients. Historical SharePoint
success on another spoke is not evidence of the Microsoft pilot's Outlook send readiness. Tenant A can exercise provider-independent fixtures; it is not the
Google acceptance tenant without a configured Google connection.

Promotion requires functional and denial evidence plus workflow-specific quality thresholds defined before the
pilot. Provider/admin grants and employee opt-ins are runtime product requirements; they are not a reason to delay
writing plans or completing authorized repository work. No live access, ingestion or sends are enabled by this PRD.

### 10.3 Suggested implementation-plan decomposition

One coordinated plan may contain these workstreams, or they may become linked plans sharing this PRD:

1. Governance/identity/capability contract and migration of existing governed tools.
2. Restricted RAG, retention, source synchronization and CRM derivation/publication.
3. Google and Microsoft adapters, generated onboarding and provider runbooks.
4. Collaboration, drafts, approval-bound sending and bounded workflow execution.
5. Pulse administration, provider conformance, rollout and operational verification across the preceding streams.

Every plan must map work to requirement IDs, declare dependencies and estimate its scope. Planning must settle
policy-engine placement, authenticated workload transport, app registration packaging, mailbox type/licensing,
credential mechanism, synchronization feasibility, draft/send route isolation and migration behavior. This document
intentionally prescribes outcomes and boundaries without selecting those implementation details.

## 11. Cost and operational considerations

The former Google-only estimate (1,800 USD / 120-170 agent-hours) excluded shared Microsoft governance, restricted
RAG and CRM release controls. It is superseded, not silently reused. Implementation plans must provide separate
estimates and caps for their workstreams before execution; no new dollar estimate is claimed here.

Recurring costs include mailbox entitlements, source/embedding/extraction processing, retained data, change
notifications and audit storage. Provider premium DLP is optional and priced separately. Incremental sync,
deduplication with preserved ACLs, configurable retention and per-tenant processing budgets are required controls.
Measure costs per included mailbox, source volume and workflow; avoid one oversized shared credential solely to
reduce application setup work. The standard connection must not require customer-hosted compute.

## 12. Defaults and decisions retained for planning

Product defaults: capabilities disabled until configured/verified; internal-only agent sending; reply drafts first;
separate employee opt-in for draft/send; Bcc off for agent sends; no public sharing; no unrestricted raw-mail search;
no autonomous customer sending without a named workflow. Organization ingestion covers active humans after a
recorded tenant selection of inclusion/exclusions, sensitivity handling and retention. Initial setup must surface
HR/legal/private-data exclusions rather than silently accepting an empty exclusion policy.

Use `agent@<customer-domain>` as the suggested visible address, with configurable aliases. Groups, resource accounts,
guests and subdomains require explicit classification rather than automatic internal status. Provision a mailbox
only when needed; document ingestion need not purchase or provision an agent mailbox on every provider.

Tenant-specific choices (exclusions, retention, addresses, approvers, permitted customer workflows and resource
roots) are onboarding configuration, not custom code. There are no unresolved product decisions blocking the next
planning step. Technical feasibility questions are listed in section 10.3 and must be resolved without weakening
these requirements.

## 13. Sources

Official sources reviewed 2026-09-28; provider behavior and edition availability must be revalidated in plans.

- [Google DWD and service-account OAuth](https://developers.google.com/identity/protocols/oauth2/service-account) — scopes and subject impersonation.
- [Google Gmail scopes](https://developers.google.com/workspace/gmail/api/auth/scopes) — read, compose and send boundary.
- [Google Calendar authorization](https://developers.google.com/workspace/calendar/api/auth) and [event insertion](https://developers.google.com/workspace/calendar/api/v3/reference/events/insert) — calendar scopes and attendees.
- [Google Shared Drives](https://developers.google.com/workspace/drive/api/guides/about-shareddrives) and [sharing](https://developers.google.com/workspace/drive/api/guides/manage-sharing) — container membership and inherited permissions.
- [Google Restrict Delivery](https://knowledge.workspace.google.com/admin/gmail/advanced/restrict-email-messages-to-authorized-addresses-or-domains-only) — OU rules, inbound effects and Groups/notification caveats.
- [Google Gmail DLP](https://support.google.com/a/answer/14767988) — content policies and audit/block/quarantine modes.
- [Google Agent Search source ACLs](https://docs.cloud.google.com/generative-ai-app-builder/docs/data-source-access-control) — indexed principal metadata and authorized retrieval.
- [Microsoft Exchange Application RBAC](https://learn.microsoft.com/en-us/exchange/permissions-exo/application-rbac) — mailbox scopes, role boundaries, additive grants and propagation.
- [Microsoft selected permissions](https://learn.microsoft.com/en-us/graph/permissions-selected-overview) — consent plus explicit resource assignments.
- [Microsoft mail flow rule guidance](https://learn.microsoft.com/en-us/exchange/security-and-compliance/mail-flow-rules/configuration-best-practices) — scoped transport rules and testing.
- [Microsoft Purview DLP reference](https://learn.microsoft.com/en-us/purview/dlp-policy-reference) — provider policy actions.
- [Microsoft Copilot API permissions](https://learn.microsoft.com/en-us/microsoft-365/copilot/extensibility/copilot-apis-security-authentication) — delegated identity and permission trimming.
- [Salesforce Agentforce access contexts](https://help.salesforce.com/s/articleView?id=ai.agent_actions_common_perms.htm&language=en_US&type=5) — employee versus service-agent authority.
- [NIST SP 800-207](https://csrc.nist.gov/pubs/sp/800/207/final) — per-request authorization and enforcement points.
- [OWASP AI Agent Security](https://cheatsheetseries.owasp.org/cheatsheets/AI_Agent_Security_Cheat_Sheet.html) — tool authority, memory isolation, approvals and adversarial validation.

Repository evidence: section 2; [platform PRD](axle-platform-prd.md),
[RAG PRD](rag-platform-prd.md), [Google read-only baseline plan](../plan/google-workspace-parity-plan.md),
[spoke email channel PRD](spoke-email-channel.md), and `docs/templates/prd-template.md`.

## 14. Changelog

- 2026-09-28 — v0.2 generalizes the Google-only v0.1 into Axle Workspace capabilities for Google and Microsoft;
  separates ingestion/retrieval/actions, makes restricted-memory governance foundational, adds CRM release policies,
  per-persona autonomy, provider setup contracts and conformance requirements. Implementation plans remain future work.

- 2026-09-28 — implementation authorized using Tenant F (Google) and Tenant C (Microsoft);
  reset covers Axle integration setup with dependency inventory and customer data preservation.
