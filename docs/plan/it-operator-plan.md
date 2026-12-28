# IT operator MCP: implementation plan

| Field | Value |
|---|---|
| Status | v0.3 finalized. OP10 contract is checked in. Production gates remain open. ADR-010's amendment is still proposed |
| Author | Codex, revising the 2026-09-25 plan on 2026-09-27; Cursor finalized v0.3 and executed OP10 on 2026-09-28 |
| Reviewer(s) | Cursor review 2026-09-28 against `HUMAN_ROUTES` and `HUMAN_ROLES`. Human merge of the ADR is still required |
| PRD | [IT operator MCP v0.3](../prd/it-operator-prd.md); ADR-010 |
| Date | 2026-09-28 |
| Cost estimate | Remaining agent work USD 650, cap USD 975; operator time 6–12 h; provisional incremental run cost USD 10–30/month |
| Tracking | Existing operator EPIC; preserve OP00–OP09/OPH1 identities and split remaining work below. This planning PR does not claim board cards were created or updated |

## 1. Summary

Publish an authenticated MCP interface for attended hub IT administrators using Claude Code, Codex,
or another conforming client. Keep all-spoke/service reach, existing human permissions and merge
classes; centralize authorization, confirmation and evidence at Axle. Reuse merged OP03/OP01 work,
replace unsafe token-forwarding assumptions, and deliver read access before protected mutations.
Cloud execution stays in the administrator's existing authorized environment. Department-user and
tenant-only operator products remain deferred.

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Baseline | Original planning and ADR merged | an earlier change |
| Principal | OP03 code merged; no claim of live operator enablement | an earlier change; src/{oidc,auth,scopes,app}.js under services/control-api |
| Bootstrap/probe | OP01 reusable group/public-client support merged; OP00 local Codex 0.157.1 probe complete; production sign-in and Claude Code proof outstanding | an earlier change |
| Edge/tickets | No services/mcp-axle or operator queue/attest handlers in main inspected at 931ffe5 | services tree; services/control-api/src/app.js |
| Safeguards | coreApproval not enforced by request approval; human reject absent; non-atomic approve/apply; JWKS staleness unbounded | services/control-api/src/{requests,app,oidc}.js |
| Authority | Existing A/B/C policy; cloud IAM external; breakglass service records only | merge-classes-plan.md; ADR-006; services/control-api/src/breakglass.js |

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| Q1 | Which users? | Permission contract | Hub IT administrators across all spokes/services; interactive only (PRD section 1) | answered |
| Q2 | Reuse principal/bootstrap? | Avoid duplicate HP02 | #390 and #432 merged; extend rather than rebuild | answered |
| Q3 | New merge class? | Preserve policy | None; existing classes and human gates (merge-classes-plan.md) | answered |
| Q4 | Continuous broker access/removal? | All-spoke release | Existing IdP machinery is a base, not proof of lifecycle correctness | OP02 |
| Q5 | Client OAuth compatibility? | Public endpoint | Local Codex 0.157.1 probe observed RFC 9728, DCR native registration, S256 PKCE, OIDC scopes, MCP resource and random loopback callback. Production choice: pre-registered clients, anonymous DCR disabled (#432). Claude Code and real tokens/refresh remain | OP00b/OP01b |
| Q6 | MFA broker claims? | Prevent silent downgrade | Require valid MFA or step-up; no fallback to no MFA | OP02 |
| Q7 | Downstream token exchange? | Separate resource audiences | Preferred design in section 4.1; installed Keycloak support/configuration needs proof | OP00b |
| Q8 | Verifiable confirmation? | Cross-client human decisions | Axle-controlled browser interaction, exact proposal and one-use confirmation; client-only alternative must prove equivalent enforcement | OP11a |

### 3.2 What was read

PRD section 11 lists the inspected repository and official sources. This revision incorporates
main's #432 rather than treating the previous audit snapshot as current. No live deployment was
modified or validated during this planning revision.

### 3.3 Findings that change the plan

- Presence-only bearer forwarding is replaced by validation at the edge and restricted downstream exchange.
- Login is identity, not approval; human decisions must be attached to exact operations.
- OP03 needs policy/lifetime follow-up. Preserve its tests and fail-closed default.
- OP04 read-only acceptance no longer depends on a queue that OP06 has not built.
- OP06 is split into queue, verifier framework, and concrete verifiers; mutation reliability and confirmation have separate cards.
- OP02 all-spoke access is a product release gate, even though tenant-only callers are deferred.
- Public documentation and service coverage are required, not an optional Claude-only skill.

### 3.4 Exit

Planning revision ready for review. OP00's historical local Codex result stays complete; OP00b has a
maximum of two experiment rounds and USD 50. If installed Keycloak cannot perform the restricted
exchange, record the failed evidence and bring back a concrete architecture amendment. Do not
silently restore pass-through, issue a generic admin token, or claim the full release is ready.

## 4. Target design

### 4.1 Authentication and delegation boundary

```mermaid
sequenceDiagram
  participant C as Operator assistant
  participant I as Keycloak
  participant M as Axle MCP
  participant A as Control API
  participant H as Operator browser
  C->>M: Discover/connect
  M-->>C: Protected resource metadata
  C->>I: Personal sign-in, PKCE and MFA
  I-->>C: Access token for MCP resource
  C->>M: Read or prepare operation
  M->>M: Validate issuer, audience, lifetime, user and client
  M->>I: Restricted user-preserving token exchange
  I-->>M: Short-lived Control API audience token
  M->>A: Typed call with delegated identity
  A->>A: Recheck role, target, policy and revocation
  A-->>C: Preview and confirmation URL if human decision required
  H->>M: Authenticate, review exact action, confirm or reject
  M->>A: Persist verified decision through constrained confirmation path
  C->>M: Submit operation using decision reference
  M->>A: Verify one-use decision, atomically accept operation
  A-->>C: Durable operation ID and status
```

Use the canonical deployment MCP HTTPS URI as the resource identifier; OP00b records how that maps
to Keycloak audiences. The short name mcp-axle is not a substitute for testing resource/audience
binding. Downstream tokens have a separate Control API audience, original issuer/subject/client
provenance and the edge's delegated actor. The backend accepts them only from the approved exchange
policy and approved edge identity, with no scope/role/tenant expansion. Client headers such as
X-Axle-Client are display hints, never trusted authority or canonical audit identity.

The edge's confidential exchange identity has only the exchange grant and is not an Axle human,
hub token or cloud operator. Credential management/rotation is explicit; no human refresh token
or cloud credential is stored there. Exchange tokens live no longer than the input token or two
minutes. NetworkPolicy permits only required DNS, IdP/JWKS/exchange, backend and telemetry paths.
Validate and reauthorize each call; no transport session grants authority. Protocol/SDK versions
and any backward compatibility are pinned in the OP00b report, rather than assumed from “HTTP”.

Migration: #432's public-client/bootstrap machinery is reused. The current mcp-axle audience and
#390 direct-JWT configuration are not declared production-ready for the new boundary. OP01b/OP03b
supply explicit audience/client mappings and tests; production configuration must not accept an
MCP-client token as an exchanged backend token. No permanent dual-audience bypass.

### 4.2 Shared permissions and action confirmation

OP10 produces a checked-in machine-readable human-operation matrix and schemas, consumed by route
checks, tools/list/capabilities and contract tests. PRD 5.1 governs role, target and decision authority.
Use existing fleet merge classes; highest touched class wins. If a PR mixes core and other files,
the entire decision is core. Core authority, requester/approver separation, green required checks
and exact head are enforced again at execution. Unknown/unmapped operations fail closed.

No confirmation for ordinary authorized reads or preparing a proposal. A protected operation has
an immutable preview containing target, action, full effect summary, payload hash, object revision
or PR head, policy version, expiry and risk. Browser confirmation authenticates the same person
with MFA, checks current authority, CSRF/origin protection, and shows the exact preview. Opaque URLs
confer no authority. Approval is never encoded solely as a model-supplied boolean or replayable
bearer “approval token”. Only the authenticated confirmation path can create the decision record;
assistant-callable APIs can prepare, inspect, submit or cancel but cannot manufacture confirmation.

One confirmation satisfies the existing human gate for that exact operation; do not add another
mandatory human review loop. Changed content/policy/role, expiry or revocation invalidates it. A
confirmation window is five minutes; a PR awaiting CI must be rechecked at merge and reconfirmed if
the decision expired. Rejection is recorded under the same authority checks. Native client dialogs
may improve UX but cannot replace the browser baseline without equivalent proof across clients.

For external cloud work, the assistant stages the concrete command/plan and the human authorizes
execution in their operator environment under existing policy. Axle records truthful provenance:
an external authorization/attestation is not falsely labelled an Axle-verified browser decision.
The MCP server neither executes that command nor receives the cloud credential.

### 4.3 Proposed tool contract

Names here are proposed contracts, not assertions that tools exist. One typed backend operation per
call; composite previews may use bounded read composition. No arbitrary route/URL forwarding.

| Tool/group | Input and result contract | Authority/effect |
|---|---|---|
| operator_identity, operator_capabilities | Identity, assigned roles, platform reach, services/tools available, policy version, documented gaps | Authenticated read |
| operator_queue | Filters + opaque cursor; items include tenant, type, state, owner, evidence refs, next action and next cursor | Binding-filtered read |
| ticket_read, ticket_events, ticket_comment, ticket_assign | Ticket ID, cursor/version as needed; typed comments, visibility and ownership | Read or low-risk recorded collaboration; optimistic version check |
| request_read, request_preview, pr_read | Request/PR ID; exact payload/head, effects, checks and merge class | Read; never approval |
| request_approve, request_reject, ticket_decide, pr_decide | Resource ID + expected version/head + idempotency key; return confirmation_required with preview/ref, or submit with validated decision ref | Existing human decision authority; never a generic merge bypass |
| ticket_attest | Ticket/version, kind, expected resource, evidence refs, note, idempotency key | Attestation, verification and closure policy |
| diagnostics_read, service_read | Enumerated service/resource/operation, bounded filters/cursor; redacted typed result | Existing administrator read permissions |
| breakglass_record, breakglass_revoke | Ticket, authorized window reference, scope/duration, expected version, key | Record own existing authorization; does not grant IAM |
| operation_status | Durable ID; accepted/awaiting_confirmation/applying/succeeded/failed/partial, evidence and safe next action | Read; exposes retry/cancellation capability honestly |

Every schema defines input/output JSON Schema, risk annotation, limits, error code, retryability,
correlation ID and target. Lists page at 50 by default, max 200. Tool output max 64 KiB with explicit
truncation and continuation; evidence links require authorized retrieval and never arbitrary URL
fetching. Tool discovery is stable and permission-aware; dispatch still rechecks authority. Publish
errors for unauthenticated, forbidden, confirmation_required, version_conflict, rate_limited,
verification_pending and dependency_unavailable without leaking private identity or content.

### 4.4 Reliability, audit and lifecycle

For mutations, bind idempotency to issuer/subject, tenant, operation and canonical request hash;
retain result for at least seven days. A reused key with different input conflicts. Atomically
claim state/version and persist decision consumption, accepted operation and audit/outbox event.
External effects use their own idempotency/reference checks and reconciliation after a crash. Never
promise exactly-once third-party execution; prevent duplicate effects where supported and surface
uncertain/partial completion for reconciliation instead of blind retry.

Store structured issuer/subject, original client ID (including URLs), edge actor, display email,
target tenant/service, scope/role, operation/resource/version, policy version, decision ID, outcome
and correlation ID. Audit denies as well as successes. Card/chat projections are retryable outbox
consumers; a bot projection says who decided and links to evidence, never pretends the bot was the
human author. Do not require a personal Planka credential on the hub to forge human authorship.

Proposed release targets: operator role removal effective in five minutes, emergency local deny
within one minute, MCP access token lifetime at most five minutes, idle operator session fifteen
minutes and maximum eight hours with fresh sign-in; no offline_access for v1. Refresh must not
extend the operator session, retain revoked membership or bypass the deny state. Backend operations
already accepted may finish and remain auditable; “interactive” does not mean cancelling a cloud
operation halfway through. No server can infer continuous physical presence from OAuth: protect
designated human decisions explicitly and state this limitation in documentation.

JWKS refresh: normal cache ten minutes, bounded last-good use at most fifteen minutes from last
successful fetch, then fail closed; emergency key deny overrides cached keys immediately. OP12
must test outage, rotation and compromised-key removal. Retention follows existing audit policy;
if none exists, select and approve a deployment retention value before release (no silent default
of logging full payloads forever).

### 4.5 Spoke/service access and external work

OP02 produces an inventory of all enabled services, required native roles, SSO/membership setup,
MCP coverage, secure alternatives and offboarding behavior. All hub-admin operators reach all
spokes; department and tenant-only callers stay disabled. Link accounts by verified identity,
not unverified email equality; require membership on subsequent login/refresh, not only initial
broker login. Explicitly terminate or bound existing native sessions on removal. Preserve MFA
through broker or require step-up; failure blocks rollout, not the MFA check.

The same operator environment used today remains the place for Terraform, cloud scripts and
personal GitHub tooling. Existing emergency rules apply to hand-applied changes. Hub agents keep
their hard limits; supplying an MCP URL does not give them the human client's session or approval.

### 4.6 Attestation and verifiers

A ticket specifies expected resource, desired state and evidence constraints before attestation.
States are submitted -> pending -> verified/failed/unverifiable; later divergence becomes drift.
Verifier version, observation time and evidence digest are stored. Only verified or explicitly
exception-authorized manual outcomes close a ticket. Failed/unverifiable is not success.

| Kind | Required proof | Constraint |
|---|---|---|
| merge | Repository, PR, approved head, actual merged commit and policy/check result | Different head fails |
| terraform-apply | Approved plan hash, workspace, applied revision and state generation/output digest | Minimized evidence; no raw secret-bearing state in model output |
| secret-seed | Expected secret identifier, new version metadata, consuming service check | No secret value read |
| iam-grant | Exact principal, role, resource and policy version/condition | No broader grant accepted |
| dns-change | Expected record/value, authoritative observation and TTL window | Propagation pending distinct from failure |
| build-publish | Source revision, signed provenance, expected catalog/release digest | Existence of unrelated build insufficient |
| manual | Named exception authority, reason, evidence and explicit unverified label | Separate auditable exception; never masquerades as verifier success |

Implement merge and terraform-apply first. Other verifiers block only enabling their corresponding
automatic closure, not the read pilot. Hourly re-verification of pending claims and a bounded
24-hour post-closure drift check are separate jobs. Drift emits a new event, reopens with a new
resolution generation and notifies; it does not undo already-executed external work or repeat the
previous persona resume. Each verifier has timeout, backoff and evidence permissions reviewed.

### 4.7 Assistant seats

Claude Code, Codex, and Cursor are three clients of one human principal. None of them is a role,
and none may edit the checkout another seat is driving.

| Seat | Owns now | Checkout | Leave alone |
|---|---|---|---|
| Codex | Brightwire CRM gateway clients and the Brightwire certificate / DNS cutover | `your-org-fleet` spoke values; `~/site-work/brightwire-cutover` | This operator-MCP branch |
| Cursor | This PRD, this plan, and OP10 | `axle-operator-mcp-plan` on `codex/operator-mcp-planning` | Spoke values and the certificate scripts |
| Claude Code | Resumes after its usage window, on the next unblocked card | A fresh Axle worktree, not the two above | Whichever checkout is already dirty |

Cloud commands, Terraform, and DNS stay in the administrator's own environment. The MCP server
does not become a shell for any of the three. When the edge exists, all three use the same OAuth
client rules and the same tool list. Until then, the seat table is the interface.

## 5. Work breakdown

Original IDs remain historical parents; child IDs make pending scope and dependencies explicit.
These are planning units, not claims of newly created external board cards. Dollar amounts are
remaining-work allowances, not measured spend; independent review draws from the contingency.

| # | Unit | Owner | Depends on | Definition of done | Estimate USD |
|---|---|---|---|---|---|
| OP00 | Local Codex OAuth probe | operator | — | Historical #432 evidence preserved; not relabelled production proof | done |
| OP01 | Reusable group/public-client bootstrap | coder | OP00 | Merged #432; live configuration tracked separately | code merged |
| OP03 | Human principal base (HP02) | coder | — | Merged #390; follow-up below, no duplicate HP02 implementation | code merged |
| OP00b | Both-client auth/exchange probe | coder + operator | OP00 | Pin SDK/protocol/client/Keycloak versions; real tokens, discovery/resource/audiences, PKCE, exchange provenance, refresh/logout and denied cases; sanitized report; clean temporary clients | 50 |
| OP10 | Human permission and tool contract | coder + policy reviewer | — | PRD 5.1 matrix in `services/control-api/operator-contract.json`; contract tests match `HUMAN_ROUTES` and `HUMAN_ROLES`; planned tools name their gap; #390 coreApproval and reject gaps recorded, not silently closed | 0 |
| OP01b | Production client configuration | coder + operator | OP00b, OP10, OP01 | Separate clients/audiences, claim/MFA mappings, restricted exchange grant, refresh/session bounds; fleet PR; real sign-ins from both clients | 25 |
| OP03b | Principal/policy hardening | coder | OP00b, OP10, OP03 | Issuer+subject registry key, full client ID, backend-only audience/provenance checks, authority/deny checks, reject route; generation of allow/deny inventory; no policy bypass | 50 |
| OP04 | MCP read edge | coder | OP01b, OP03b | Service/chart/network policy; validated exchange; identity/capability/diagnostic/read tools from both clients; no mutation advertised; does not depend on queue | 40 |
| OP05 | Registry and notification outbox (RS31) | coder | OP03b | Identities/mappings, designated fallback operator from config, atomic event/outbox; deduplicated mention/DM; no fake human authorship; unknown assignee visible | 35 |
| OP06a | Queue and collaboration | coder | OP03b, OP05, TK10 | Binding/assignment filters and cursors, claim/reassign/comments, visibility rules; source reconciliation; ticket/version conflicts | 30 |
| OP11a | Human confirmation | coder | OP01b, OP03b, OP05 | Axle browser confirmation + backend decision record; same identity, MFA, CSRF, exact change/hash/head/policy/expiry; one-use enforcement; existing A/B/C authority retained | 60 |
| OP11b | Mutation reliability | coder | OP03b, OP11a | Atomic decision/version consumption, seven-day idempotency, durable jobs/outbox and third-party reconciliation; concurrent approve/reject and crash/retry proofs | 50 |
| OP04b | MCP decision tools | coder | OP04, OP06a, OP11a, OP11b | Request/PR preview and approve/reject/decision tools; protected head and required checks revalidated by merger; no auto-merge class changes | 25 |
| OP06b | Attestation framework and first verifiers | coder | OP06a, OP11b, TK13 | Typed state machine, merge + terraform-apply fixtures, restricted evidence reads, durable close/projection/resume with TK13; manual exception follows existing authority | 40 |
| OP06c | Additional verifier adapters | coder | OP06b | secret-seed/IAM/DNS/build proofs and least-privilege policies; drift/reopen tests; unsupported kinds remain pending, never auto-success | 40 |
| OP02 | All-spoke access and offboarding | coder + operator | OP01b, OP03b, OP05 | Verified linking, ongoing groups/MFA, native service-role inventory, pilot then fleet, second user, existing-session removal within bound; Q4/Q6 evidence | 45 |
| OP07 | Public docs and optional kit | docs + operator | OP04b, OP06b | Public installation/auth/tools/errors/policy/coverage docs, Claude Code, Codex, and Cursor examples, second-operator onboarding; optional local chat helper separately tested; no private fleet data | 30 |
| OP08 | Close the escalation loop | coder + operator | OP04b, OP06b, TK13, TK27, TK31 | Real spoke escalation -> operator action -> evidence -> card/origin/resume; weekly reconciliation; external work and cloud creds remain personal | 15 |
| OP09 | Trust-model wiki and measures | docs | OP07, OP08 | F16 page, operator instructions, attested-closure count/share, links to existing merge policy; prompts supplementary | 10 |
| OP12 | Operational and release proof | coder + operator | OP04 for early read pilot; OP02, OP04b, OP06c, OP07, OP08, OP09 for general release | Revocation, key/IdP outage, leakage, rate/load/restart tests, audit retention configured, live service inventory and cost measurements; dated release status | 35 |
| OPH1 | Operator participation | operator | phase-specific | Core/class-B decisions under existing policy; real login/confirmation, external-work and offboarding drills; no secrets recorded in cards | 6–12 h |

HP04 consumes OP06a, not an independent queue implementation. RS31 is owned by OP05; update reviewer
integration rather than duplicating identities. Ticket lifecycle/projection remains owned by TK10/
TK13/TK27; OP06 adds attestations and invokes those paths. Do not couple all-spoke UI brokering to
an early read-edge pilot, but require it for full product release.

## 6. Verification and acceptance

| Gate | Required evidence |
|---|---|
| Contract | Matrix maps every tool to route, role, target, safeguard and audit event; no new merge class; independent review recorded |
| Authentication | Claude Code and Codex real sign-in, refresh, expiry, logout, wrong issuer/audience/client and token-exchange narrowing; client version list |
| Read pilot | Identity/capabilities, docs/diagnostics on two spokes and a platform service; redaction, pagination, deny audit; writes disabled |
| Protected writes | Spoofed approval, changed PR head/payload/policy, self-approval where prohibited, removed role, expiry and replay rejected; required checks still enforced |
| Reliability | Parallel approvals and rejection races; disconnect after commit; crash before/after downstream effect; projection outage; recovered state and no blind duplicate execution |
| Completion | Real external-work evidence, verified ticket closure, card/origin projection and one resume per resolution generation; drift creates a new generation |
| Spoke access | Every enabled service inventoried; second operator across spokes; native-session and MCP revocation deadlines; failed MFA broker blocks access |
| Publication | Public docs contain only deployment-neutral examples; clean-install tests on both clients; protocol test client exercises third-party compatibility; explicit supported/untested distinction |
| Operations | Initial load target 10 simultaneous operators at 1 read/second each for 15 minutes, p95 read under 2 seconds excluding external log queries; 30-second synchronous ceiling then operation ID; initial per-user 60 read/10 mutation requests per minute with 429 + Retry-After; verify limits under representative workloads and revise before release if evidence requires |

Phase order: contract/probe -> authenticated reads -> registry/queue + confirmation/reliable decisions
-> real attestation/handoff pilot -> all-spoke/service and operational/publication release. CI commands
are added with the implementation packages: node service tests, chart render/schema tests and MCP
contract integration tests. No assertion that these new tests exist in this planning PR.

Planning validation: git diff --check; relative links and requirement/card references; dependency
DAG and estimate totals; search for obsolete forwarding/no-human-principal claims; existing docs CI.
An independent reviewer checks the final docs and existing human gate before any ADR merge.

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Remaining implementation agent spend | USD 620 card allowances + USD 30 review contingency = USD 650 | Section 5 bottom-up planning allowances; already merged work excluded | USD 975; report/re-estimate rather than silently overrun |
| Operator time | 6–12 hours | OPH1 real sign-ins, policy reviews, external action and removal drills | Schedule at phase gates |
| Run cost | Provisional USD 10–30/month incremental | Reuse IdP/database/ingress; edge compute and operation/audit storage; excludes baseline fleet and third-party assistant subscriptions | Measure and record OP12 before general release |

The old USD 200/3 h estimate did not include this revision's confirmation, exchange and reliability
work. These are planning estimates, not an implementation-spend authorization or measured costs.
OP10's USD 40 allowance is consumed by the checked-in contract; remaining card allowance is USD 580
plus the USD 30 review contingency (USD 610), still under the USD 975 cap.

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| R1 Token/identity confusion | medium / high | Separate audiences, issuer+subject, exchange provenance, server-side policy; disable edge/operator acceptance on failure |
| R2 False attestation | medium / high | Kind-specific desired state/evidence, least-privilege verifiers, explicit manual exception; fail closed; reopen with new generation on drift |
| R3 Client/Keycloak mismatch | medium / high | OP00b real-client proof before deploy; no generic token/header workaround that bypasses policy |
| R4 Brokered privilege outlives operator | medium / high | Continuous authorization, verified linking, native-session removal and deadlines; block broker rollout if service cannot comply |
| R5 MFA missing through broker | medium / high | Step-up or deny; never relax MFA |
| R6 Assistant approves without person | medium / high | Browser confirmation path, exact version, single-use decision, no assistant route to manufacture consent |
| R7 Duplicate or uncertain execution | medium / high | Atomic claim + outbox, idempotency and reconciliation; operator-visible partial state |
| R8 Misleading author/audit | medium / medium | Verified decision reference, truthful service projection, immutable identity and full client ID |
| R9 Hub/IdP unavailable during incident | medium / high | Existing personal operator and ADR-006 emergency procedure remain available; record outage evidence and reconcile afterwards, never fabricate earlier confirmation |
| R10 Confirmation service widens exposure | medium / high | Narrow browser routes on authenticated edge, CSRF/origin/session checks, no Control API ingress, independent review |

Rollback disables mutation tools first and stops accepting new decisions. Accepted jobs are drained
or explicitly reconciled, not forgotten. Disable operator edge or exchange grant to cut access;
preserve audit and evidence. Revocation must not rely only on deleting a broker configuration.

Open human questions: none needed to start planning research. Token-exchange infeasibility, a native
service unable to meet removal/MFA requirements, or a required change to existing approval policy
returns as a concrete decision with evidence; it is not permission to relax the rule by default.

## 9. Sources

- [PRD](../prd/it-operator-prd.md), especially section 11 for official standards/client sources and user decisions.
- an earlier change — original plan, principal base, client bootstrap and historical Codex probe.
- services/control-api/src/{oidc,auth,scopes,app,requests,breakglass}.js — implementation at main 931ffe5.
- [Merge classes](merge-classes-plan.md), [reviewer-seat plan](reviewer-seat-plan.md), [tickets plan](spoke-to-hub-resolution-plan.md), [Hub Pulse plan](hub-pulse-plan.md) — policy and ownership.
- [ADR-006](../adr/ADR-006-operating-model.md), [ADR-010](../adr/ADR-010-it-operator-principal.md) — operator environment and MCP boundary.

## Implementation status

- 2026-09-25 — plan drafted (P0 research phase: Q5, Q6 open on OP00 and OP02), this PR; companion PRD `docs/prd/it-operator-prd.md` v0.1; `ADR-010` proposed in the same PR.
- 2026-09-25 — OP09 added (hub wiki "Who may do what", kit stage-and-ask fixture, `closed_by` column) after Casey's review of the trust asymmetry.
- 2026-09-26 — OP03 built (PR pending review): `src/oidc.js` human principal, `operator`/`hub-admin` human roles in `scopes.js` (human-only `tickets:decide`, `tickets:attest`, `breakglass:write`), `HUMAN_ROUTES` in `app.js`, `openapi.yaml` `operator` scheme, hub chart `controlApi.operator` (off by default until OP01).
- 2026-09-27 — OP00 completed for the current Codex seat (0.157.1): RFC 9728 discovery, DCR and S256 PKCE observed; pre-registered public `codex` client selected. OP03 was already merged as an earlier change.

- 2026-09-27 — v0.2 planning revision: #432 OP01 reusable bootstrap is merged; OP01b live proof, OP03b hardening and new release gates are pending. Existing historical entries above are preserved; their earlier pending descriptions are not current status. No server deployment or board changes performed by this revision.
- 2026-09-28 — v0.3: seat map for Claude Code, Codex, and Cursor. OP10 executed: `operator-contract.json` plus `test/operator_contract.test.js`.
- 2026-09-28 — OP03b merged in #444: `coreApproval` is enforced on approve and reject; `POST /api/requests/:id/reject` is a human route. Browser confirmation remains OP11a.
- 2026-09-28 — OP04 read edge is code in `services/mcp-axle`. It lists read tools and the two local identity tools, and it refuses to forward the caller's token to the Control API. Not deployed. Still open: OP00b live token-exchange proof, OP01b production clients, and every card after the read edge.
- 2026-09-28 — OP01b client shape: realm bootstrap can mark a confidential client `serviceAccount` + `tokenExchange`, and `mcp-axle` performs RFC 8693 exchange to a separate `control-api` audience. Live Keycloak enablement and a real sign-in are still the OP00b proof. Not deployed.
- 2026-10-08 — OP04b request half: Axle MCP advertises `requests_preview`, `requests_approve`, and `requests_reject` only to a verified human hub-admin bound to hub. The decision is compare-and-set on the preview's payload hash and `updatedAt` (409 when the revision changed). The Control API records `channel: mcp` and `decidedBy hub-admin:<email>`. The browser confirmation remains the Pulse path. `site-publish` is refused on this channel. `policy` and any other core/Class C row still enforce `coreApproval` on the server, including a needs-human row. `pr_decide` stays planned. Not deployed. Hold for Casey's review: this widens hub-admin MCP permissions.
- 2026-10-09 — Request close: terminal status `closed` with required `closeReason` (`superseded`, `tracked_elsewhere`, `duplicate`, `no_longer_needed`, `completed_elsewhere`, `other`) and optional `note` and `trackingRef`. Axle MCP `requests_close` is the same hub-admin session as reject (compare-and-set on the preview). Spoke reads include `outcome`. A `rejected` row can be closed once (`request.closed`, `correction: true`). Not a production relabel.
