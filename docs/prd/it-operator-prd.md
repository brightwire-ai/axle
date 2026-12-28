# IT operator MCP: product requirements

| Field | Value |
|---|---|
| Status | v0.3 finalized for O0. Product scope is closed. ADR-010's amendment stays proposed until a human merges it. Live sign-in, confirmation, and all-spoke release stay gated |
| Author | Codex, revising the 2026-09-25 operator design against main on 2026-09-27; Cursor finalized v0.3 on 2026-09-28 |
| Critic | Cursor review recorded 2026-09-28 against Control API `HUMAN_ROUTES` and `HUMAN_ROLES`. ADR merge still needs a human |
| Plan | [IT operator implementation plan](../plan/it-operator-plan.md) |
| Date | 2026-09-28 |
| Cost estimate | Remaining implementation: planning allowance USD 650 agent spend, cap USD 975; 6–12 operator hours; runtime estimate to be measured at OP12 (section 9) |
| Parent | ADR-003, ADR-006, ADR-010; axle-platform-prd.md |
| Companions | spoke-hub-tickets-prd.md; merge-classes-plan.md; reviewer-seat-plan.md RS31; hub-pulse-plan.md HP02/HP04 |

## 1. Problem and goals

Hub agents encounter work they cannot authorize or perform: spoke requests outside delegated bounds,
protected PRs, infrastructure changes, and recovery involving personal cloud credentials. Today an
administrator and an attended assistant perform much of that work across tools and conversations.
Axle needs an authenticated, documented interface that preserves the administrator's authority,
existing policy gates, and the connection between the original ticket and the verified outcome.

Axle publishes an MCP interface for hub IT administrators to investigate, prepare, authorize, and
verify platform work with their chosen interactive assistant. The assistant uses the person's
permissions, with action safeguards; it receives neither a separate super-admin identity nor an
exception to merge policy. Hub administrators have operational reach across every spoke and platform
service. Service-native roles and existing secret/data-handling rules still apply. Access to a
service does not imply that every native service API is already exposed as an MCP tool.

User decisions of 2026-09-27: IT operators first; interactive sessions only; the same user permissions
with safeguards; all-spoke/service reach for hub IT administrators; Claude Code and Codex as launch
clients; published standards-based documentation for other clients. Department users and customer
IT operators scoped to a single spoke require a later role/workflow increment. Their deferral does
not defer hub operators' access to spokes. On 2026-09-28 Cursor joined Claude Code and Codex as a
third launch client of the same person. A client is not a role and adds no authority. Until the MCP
edge exists, the three assistants use separate checkouts, recorded in the plan's seat map.

| Goal | Evidence of success |
|---|---|
| G1 Named accountability | Every operator call records immutable human identity, authenticated client, target tenant/service, authorization result, and correlation ID; protected decisions include a confirmation reference |
| G2 One operator identity across spokes | Two registered hub administrators can sign in to supported spoke services without hand-created per-spoke operator accounts; removal is tested |
| G3 Complete operator handoff | Queue includes waiting-human/blocked tickets and needs-human requests, with evidence and next action; a pilot week finds no missing escalations against the source records |
| G4 Verified completion | A real infrastructure ticket is attested, verified, projected to its spoke, and resumes the waiting workflow once per resolution generation |
| G5 Preserve policy | A/B/C classification, checks, human gates, separation of duties, and cloud IAM are unchanged by client choice or PR authorship |
| G6 Reduce recurring manual work | Report count and share of operator-attested closures by kind; recurring work is considered for existing typed automation, without treating lower counts alone as success |
| G7 Portable onboarding | A second administrator connects Claude Code, Codex, and Cursor from published instructions; other clients can use the documented protocol without a proprietary operator harness |

## 2. Current state (verified)

Repository evidence at main `931ffe5` on 2026-09-27; live enablement is not inferred from merged code.

| Area | Today | Source |
|---|---|---|
| Approved baseline | v0.1 PRD/plan and ADR-010 merged | an earlier change |
| Human principal | JWT verifier, operator/hub-admin roles, route allowlist, chart configuration merged; disabled by default | an earlier change; services/control-api/src/{oidc,auth,scopes,app}.js |
| OAuth bootstrap | Declarative groups, native public clients, S256 PKCE and audience mappers merged; no public-client secret generated | an earlier change; charts/axle-hub/templates/keycloak/realm-bootstrap-configmap.yaml |
| Codex probe | Codex 0.157.1 observed with local discovery/DCR stub, PKCE, resource parameter and random loopback callback; pre-registered public client selected; not a production sign-in proof | an earlier change; plan OP00 historical status |
| Remote edge and queue | services/mcp-axle absent; operator queue/ticket decision/attest handlers absent from inspected app.js | repository services tree; services/control-api/src/app.js |
| Permission gaps | Approval is hub-bound; rejection not on human routes; operator and hub-admin share scopes; coreApproval is recorded but not used by requests.approve | services/control-api/src/{app,scopes,requests}.js; #390 open questions |
| Approval execution | Human approval bypasses agent delegation bounds and invokes application; state update lacks a compare-and-set condition | services/control-api/src/requests.js approve/setState |
| Emergency records | Break-glass API records windows; it does not grant or revoke cloud IAM itself | services/control-api/src/breakglass.js; ADR-006 (5) |
| Merge policy | Existing A/B/C scheme; highest touched class wins, unlisted paths B; no new class needed | docs/plan/merge-classes-plan.md; fleet policies/merge-classes.yaml |
| Identity lifetime | JWT expiry enforced; cached JWKS retained on failed refresh without maximum stale age | services/control-api/src/oidc.js |

## 3. P0 preliminary research

### 3.1 Questions this PRD depends on

| # | Question | Answer (with source) | Status |
|---|---|---|---|
| Q1 | Which identity provider? | Existing Keycloak realms; no new IdP (#432) | answered |
| Q2 | Rebuild HP02? | No; extend merged OP03 and share the authorization contract with consoles (#390) | answered |
| Q3 | Which users and reach? | Hub IT administrators, all spokes/services, interactive assistants; department and tenant-only roles deferred (2026-09-27 user decisions) | answered |
| Q4 | Can hub identity reach spoke apps? | Brokering is the chosen direction; linking, ongoing group checks, service roles and offboarding need OP02 evidence | open evidence |
| Q5 | Which OAuth client shape? | Codex local probe complete; pre-registered public clients preferred, anonymous DCR off. Claude Code and real Keycloak resource/audience/refresh flows still need proof (OP00b) | partially answered |
| Q6 | MFA through broker? | Must prove preservation or perform step-up; never remove MFA to make a client work (OP02) | open evidence |
| Q7 | MCP-to-Control-API trust boundary? | Select verified edge plus user-preserving, audience-restricted token exchange; prove installed Keycloak support at OP00b. No incoming bearer pass-through to a separate resource server | selected design; feasibility gate |
| Q8 | How is a human decision verified across clients? | Baseline: Axle-owned browser confirmation bound to the proposed action; client-only shortcuts require separate evidence and equivalent enforcement | selected design; OP11 gate |

### 3.2 What was read

The code/PRs in section 2, the companion ticket/merge/operator ADRs, and official MCP, client and
Keycloak documentation in section 11. The earlier memory notes explain intent but do not override
newer merged code or the user's 2026-09-27 decisions.

### 3.3 Exit

The product audit is complete. The work breakdown is ready for review and bounded
implementation research. External release is gated on Q4–Q8 evidence; this is not a claim that
production OAuth, confirmation, or brokered service access is proven. OP00b: at most two experiment
rounds and USD 50 before reporting evidence and revising the design if necessary.

## 4. Users and scenarios

1. **Investigate an escalation.** The administrator asks their assistant what needs attention. The
   queue names tenant, service, evidence, proposed change, owner, and why hub agents cannot proceed.
   The assistant reads diagnostics and relevant docs/PRs using the administrator's identity.
2. **Decide a protected change.** The assistant prepares an exact change summary, PR head or request
   revision, policy classification and checks. The administrator confirms or rejects once. Axle
   validates authority and freshness and lets existing merge/application machinery proceed.
3. **Perform cloud work.** The assistant prepares a reviewed plan in the administrator's authorized
   workstation or controlled environment. Required human authorization and any ADR-006 emergency
   record precede execution under personal cloud credentials. MCP never accepts arbitrary shell.
   The assistant attaches evidence; Axle verifies and closes the original handoff.
4. **Support a spoke service.** The hub administrator selects any spoke, reads service diagnostics,
   follows an authenticated service link, and administers it under the mapped native admin role.
   MCP advertises which typed service operations are available; absent adapters are explicit.
5. **Onboard or remove an operator.** Fleet declaration, registry, MFA, service membership and client
   setup form one runbook. Removal invalidates authorization within a specified bound, including
   previously brokered sessions. Test with a second person, not only the original administrator.

## 5. Requirements

Existing F1–F16/N1–N8 identifiers remain for traceability; the text below supersedes v0.1.

| # | Requirement | Priority | Acceptance |
|---|---|---|---|
| F1 | Personal human principal; durable identity is issuer + subject, email only a display attribute; authenticated client retained separately | must | Same email in different issuers never aliases; renamed email keeps attribution; URL client IDs remain intact |
| F2 | One role/operation/resource matrix shared by API, MCP and consoles; assistants inherit the user's entitlement without a separate assistant super-role | must | Allow/deny tests generated from the matrix; every missing MCP capability has an explicit reason and alternative |
| F3 | operators and hub-admins remain distinct; core decisions and emergency authorization follow existing policy, not merely a human token | must | coreApproval enforced where required; ordinary operator cannot approve a core change or authorize their own elevation |
| F4 | Hub IT administrators have all-spoke/service operational reach; every call still names its target and checks authority | must | Two spoke fixtures plus a platform service; wrong/missing target refused for writes; tenant-only and department roles remain disabled |
| F5 | Authenticated remote MCP edge; validate before dispatch; private Control API retains independent authorization; downstream credential preserves the person and is restricted to the backend audience | must | Wrong audience/issuer/expired tokens rejected; no token passthrough or machine-identity substitution; no Control API ingress |
| F6 | Complete, cursor-paginated queue, with assignment/status filters and readable evidence; claim/reassign supports operator teams | must | No missing/duplicate records across pagination; simultaneous claims conflict explicitly; retries do not duplicate assignment |
| F7 | Attestation state machine and evidence verifiers; manual exception clearly distinct from machine verification | must | Pending/verified/failed/unverifiable/drift paths tested; close and resume occur once per resolution generation |
| F8 | Approve and reject both supported; authoritative decision stored transactionally before projecting to cards; human registration checked | must | Card outage does not lose decision; retry catches up; unregistered decision cannot authorize merge |
| F9 | Brokered all-spoke access with verified linking, ongoing entitlement enforcement, native service-role inventory and removal | must | Returning removed operator refused; colliding emails cannot silently link; native sessions revoked within the documented bound |
| F10 | Queue is authoritative; hub-board mention/email and hub-chat DM notify the assigned operator; delivery is retryable and deduplicated | must | Synthetic item reaches both channels within two configured sweep intervals; missing identity is visible in queue |
| F11 | Declarative enrollment, registry and offboarding; fleet updates use existing merge classification | must | Add/remove second administrator from runbook; last-administrator removal has a documented recovery procedure |
| F12 | Public, deployment-neutral MCP documentation; Claude Code, Codex, and Cursor launch examples and supported-version evidence; other conforming clients permitted by deployment policy | must | Second-person onboarding, refresh/reconnect/logout and denied-call tests on all three launch clients; no private fleet identifiers/secrets published |
| F13 | Registry owns routing and board/chat mappings, keyed by issuer + subject; external system author attribution must be truthful | must | No bot masquerades as a human; projections include verified decision reference and acting service |
| F14 | Hub escalation carries proposed action/evidence/reason; cloud execution remains in the authorized operator environment; typed platform automation reused | must | End-to-end needs-human handoff; no cloud credentials granted to hub agents or MCP by this feature |
| F15 | Optional local chat helpers use the person's own credential and visible assistant marker; no personal PAT through the hub edge | should | Host allowlist/redirect checks, channel membership respected, no token logs; not required for basic queue use |
| F16 | Publish “Who may do what” and maintain client-independent operator instructions | must | Explains human authority, existing merge classes, external cloud work and completion evidence; no prompt presented as an authorization control |
| F17 | Identity/capability discovery, request/PR preview, operation status and typed errors form part of the tool contract | must | Assistant can explain who it acts as, what will change and what it cannot do without guessing |
| F18 | Confirmation binds person, tenant/service, action, canonical payload hash, resource revision/PR head and policy version; short-lived, single-use, server-validated | must | Edited PR, replay, different user/tenant, revoked role and expired confirmation all fail; no bearer token alone counts as human approval |
| F19 | Idempotent mutations and atomic concurrency control across decisions and application; durable operation IDs and retry status | must | Parallel approve/approve and approve/reject yield one winner; dropped response and crash recovery do not repeat effects |
| N1 | Interactive client use only; no unattended credential issuance; authentication does not prove presence | must | Protected decisions require F18; session expiry/revocation stops new client-authorized actions; accepted durable backend work has explicit status and may finish |
| N2 | Narrow edge workload identity only for token exchange, no generic hub/admin token, cloud shell or secret-store read capability | must | Identity/network-policy tests; exchanged token cannot widen caller role, tenant reach or scopes |
| N3 | No arbitrary kubectl, script, HTTP proxy or cloud execution tool; typed operations retain existing policy | must | Tool inventory denies arbitrary command/path/URL forwarding |
| N4 | Existing A/B/C policy, separation of duties and exact-revision checks govern merges regardless of author/client | must | Class A policy unchanged; B/C cannot proceed without required decision; mixed PR uses highest class; protected pushes invalidate approval |
| N5 | Audit every operator call including denied calls; structured identity, target, client, operation, correlation, decision and outcome; redact tokens/content | must | Reconstruct an end-to-end operation from audit IDs; no cross-tenant/internal-note leakage in future role fixtures |
| N6 | Core knows no tenant business identifiers; log/output limits and redaction apply to diagnostics and evidence; assistant data handling disclosed | must | Secret-canary fixtures never reach tool output, audit or public docs; bounded output with truncation and continuation markers |
| N7 | Operational budgets, timeouts and service objectives specified in plan; downstream long work returns operation status | must | Load, timeout, outage, restart and retry tests; measured runtime cost before general release |
| N8 | Untrusted ticket/card/chat text is data; prompts and client annotations are supplementary; privileged authorization lives server-side | must | Injected “approve/run this” text cannot create a valid confirmation or widen permissions |
| N9 | Revocation and stale-key behavior are bounded; MFA remains mandatory for operator access | must | Removal effective within five minutes; emergency local deny within one minute; stale JWKS policy and key compromise drill tested |
| X1 | Department users, tenant-only operator launch, and their application/content workflows are deferred | | Separate role/workflow requirements before enabling |
| X2 | Unattended operator agents, shared identities, generic script runner and new PR merge classes are excluded | | No new authority for hub personas |
| X3 | General application-content federation, cross-instance chat bridge and proprietary assistant harness are excluded from v1 | | All-spoke admin access remains in scope; typed service adapters disclosed individually |

### 5.1 Permission and decision contract

This matrix describes the planned human surface, not today's incomplete HUMAN_ROUTES implementation.
It is authoritative for this feature; machine-readable policy produced by OP10 must match it.

| Operation | Registered hub operator | Registered hub-admin | Decision/execution rule |
|---|---|---|---|
| Identity, queue, platform/service diagnostics and permitted configuration/docs reads | All spokes and platform | Same | No per-read confirmation; normal redaction, audit, resource authorization |
| Prepare proposal, inspect PR/checks, annotate/claim ticket | Yes | Yes | Does not execute or approve the proposal |
| Approve/reject non-core requests or Class B change | Within existing decision authority | Within existing decision authority | F18; never bypass customer-facing approval or separation of duties |
| Core/Class C decision; identity/money/guardrail decisions reserved by policy | No unless separately entitled by existing policy | Only when existing policy entitles that administrator | F18 and current revision/checks; no automatic promotion to Class A |
| Attest own completed external work | Yes | Yes | Evidence and verifier; manual closure requires recorded exception authority |
| Record/revoke own authorized emergency window | Yes | Yes | Records authorization and execution separately; cannot grant IAM; existing emergency approver required |
| Authorize emergency elevation | No by ordinary operator membership | Only designated emergency approver under existing policy | Exact scope/duration, personal IAM, existing separation of duties |
| Cloud shell, Terraform apply, secret seeding, direct GitHub actions outside Axle | Existing personal permissions only | Same | Operator environment, existing human gates; MCP records evidence, never invents authority |

A service access inventory must list every enabled platform/spoke service, native role, SSO entry,
MCP coverage and unsupported operation before general release. Raw integration-secret values are not
made available to a model simply because it is helping an administrator. Existing secure credential
entry and personal cloud authentication stay the appropriate paths.

## 6. Decisions and alternatives

| Decision | Chosen | Alternative rejected and why |
|---|---|---|
| OP-D1 Edge | Separate MCP service validates tokens; audience-restricted downstream exchange preserves user; Control API private | Presence-only JWT forwarding conflicts with MCP authorization boundaries |
| OP-D2 Spoke identity | Hub brokering with verified linking and ongoing checks | Email auto-link alone and first-login-only group restriction leave identity/removal gaps |
| OP-D3 Authority | Existing operator/hub-admin entitlements; emergency recording distinct from authorization | All human tokens treated as unlimited approvers |
| OP-D4 Spoke roles | Native administrative roles sufficient for IT work across all spokes; chat team admin, system-admin break-glass unchanged | Assistant-specific global service credential |
| OP-D5 Notifications | Queue plus board mention/email and hub-chat DM | Watching every spoke chat |
| OP-D6 PRs | Existing A/B/C policy; controlled merge on verified decisions; existing personal GitHub paths remain available where required | New assistant PR class or authorship-based bypass |
| OP-D7 Clients | Personal OAuth identity; Claude Code, Codex, and Cursor tested; documented protocol for others | Bot impersonation or a mandatory Axle assistant |
| OP-D8 Execution | Interactive operator sessions; accepted backend operations may complete durably | Unattended human tokens; equating sign-in with action approval |
| OP-D9 Scope | Hub IT admins across all spokes/services first; tenant-only/department users deferred | Shipping an underspecified end-user role |
| OP-D10 Chat | Optional local personal-credential helpers | Hub proxy of personal chat PATs |
| OP-D11 Confirmation | Axle browser confirmation baseline for existing human gates, with one operation-bound decision | Prompts, typed approve=true, or client name alone as evidence of consent |
| OP-D12 API parity | Shared human policy across clients; explicit coverage and secure alternatives for unsupported tools | Blanket mapping of every backend route into a generic MCP tool |

OP-D1/OP-D11 are implementation recommendations authorized for planning, with proof gates and normal
ADR review. They are not represented as already deployed or separately approved production changes.

## 7. Risks and guardrails

Highest risks are misattributed approval, widening human authority, stale access after removal,
replayed decisions, and duplicate application. Confirmation and mutation tests precede enabling
writes. A low-risk MCP read pilot may proceed earlier. Human-only gates stay closed on missing
claims, policy, registry, freshness or verification evidence. Broker failure requires step-up or
stops spoke access; it never justifies disabling MFA. Data retrieved into an external assistant is
subject to its organization's approved client/data policy, documented during onboarding.

## 8. Rollout and verification

| Phase | Scope | Exit evidence |
|---|---|---|
| O0 | OP00b, OP10; reuse OP00/OP01/OP03 delivered work | Both-client auth prototype, boundary decision, permission contract and migration notes |
| O1 | OP01b, OP03b, OP04 read surface, OP12 initial controls | Real login, identity/capabilities and audited reads from both launch clients; no production mutation |
| O2 | OP05, OP06a, OP11a/b, OP04b | Real queue; preview/confirm/reject/approve; race/replay/revocation tests; required merge gates unchanged |
| O3 | OP06b/c, OP07, OP08 | One real external-work handoff verified end-to-end, second operator onboarded, one-week pilot reconciled against source tickets |
| O4 | OP02, OP09, OP12 release | All-spoke/service access inventory and offboarding proven, public docs verified; no claim of general availability before these pass |

A read-only pilot is not completion of the all-spoke operator product. Each phase records code,
configuration, deployment, and live-proof states separately. Required merges follow existing classes.

## 9. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Remaining agent work | USD 650 | Bottom-up card allowances in plan; revision includes auth exchange, confirmation and reliable mutations missing from v0.1; not measured actuals | USD 975; report/re-estimate at gate before exceeding |
| Operator time | 6–12 hours | Sign-ins, policy/core reviews, second-operator and revocation drills | Schedule at phase gates |
| Runtime | Provisional USD 10–30/month incremental | Small edge, confirmation route, audit/operation storage; assumes existing IdP/database/ingress and excludes baseline infrastructure; measure OP12 | Re-estimate before release |
| Avoided effort | Repeated manual context collection, untracked approvals and per-spoke identity setup | Compare pilot records and operator feedback | No claimed savings before measurement |

## 10. Open questions for a human

None required to begin the planned research and review. Product scope is settled above. If token
exchange or confirmation cannot meet the proof gates, return with tested alternatives and concrete
tradeoffs; do not weaken the agreed safeguards. A future department-user PRD will define its own
jobs, data permissions and spoke limits rather than inheriting the operator role.

## 11. Sources

- #390, #432 — original planning, merged principal, merged bootstrap and Codex local probe.
- services/control-api/src/{oidc,auth,scopes,app,requests,breakglass}.js — inspected implementation.
- docs/plan/{merge-classes-plan,reviewer-seat-plan,spoke-to-hub-resolution-plan,hub-pulse-plan}.md — existing ownership and dependencies.
- docs/prd/spoke-hub-tickets-prd.md; ADR-003, ADR-006, ADR-008, ADR-010 — handoff, control interface and authority.
- [MCP authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization) and [security requirements](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/security-considerations) — resource audiences, client discovery and no upstream token passthrough.
- [Codex MCP](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) and [Claude Code MCP](https://code.claude.com/docs/en/mcp) — client integration; exact versions require recorded proof.
- [Keycloak administration](https://www.keycloak.org/docs/latest/server_admin/) — identity linking and first/post-login distinction; deployment capability must be probed.
- 2026-09-27 operator MCP planning conversation — user-approved product scope and instruction to proceed with planning.

## 12. Changelog

- 2026-09-25 — v0.1: operator principal, queue, MCP edge, brokered access; chat helpers and trust-model revision.
- 2026-09-27 — an earlier change: Codex local OAuth probe and public-client bootstrap support.
- 2026-09-27 — v0.2: operator-first scope, existing merge policy, all-spoke access, client portability, authentication boundary, action confirmation, reliable mutation, lifecycle and release evidence requirements. Supersedes v0.1 token-forwarding and presence assumptions.
- 2026-09-28 — v0.3: Cursor is a third launch client with no new authority. Independent review checked the permission matrix against `HUMAN_ROUTES` and `HUMAN_ROLES`. OP10's machine-readable contract is `services/control-api/operator-contract.json`. Reject stays off the human route list. `coreApproval` is still not enforced on approve. Those gaps remain OP03b and OP11a, not a reason to widen today's routes.
