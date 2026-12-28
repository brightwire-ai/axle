# Axle Workspace capabilities: implementation plan

| Field | Value |
|---|---|
| Status | execution authorized; foundation in progress; provider activation requires verified enrollment |
| Author | operator seat |
| Reviewer(s) | implementation reviewed against conformance fixtures; independent review not yet performed |
| PRD | [Workspace capabilities and governance](../prd/workspace-agent-capabilities-prd.md) |
| Date | 2026-09-28 |
| Pilots | Tenant F: Google Workspace; Tenant C: Microsoft 365, per user's latest instruction |
| Cost estimate | Provisional 220-320 agent-hours across all milestones; refine by unit before later execution; no provider spending authorized by this estimate |

## 1. Summary

Build the shared policy and identity contract first, then protected memory/CRM and provider action adapters.
Use the two selected pilots until each capability passes functional and denial tests; other spokes keep their
current capabilities during opt-in migration. Replace legacy Axle integration grants and configuration after a
recoverable inventory and dependency check. Customer documents, mail, human accounts and unrelated integrations
are not reset. Do not revoke a shared Teams application simply to replace its Outlook/SharePoint authority.

## 2. Baseline at planning (2026-09-28)

This table records the pre-migration findings. See Implementation status below and the
[fleet enrollment evidence](https://github.com/your-org/fleet-repo/blob/main/docs/workspace-pilot-enrollment.md)
for current identities, roots, deployment and verification results.

| Area | Today | Source |
|---|---|---|
| Gateway identity | Tenant JWT verifies tenant only; caller-selected roster persona is signed downstream. | `services/governed-gateway/src/{auth,jwt,policy,server,signing}.ts` |
| Token minting | Tenant/sidecar can obtain tenant JWTs; no trusted Workspace actor binding yet. | `services/control-api/src/{app,jwt}.js` |
| Policy loading | Invalid reload retains last good policy. This is unsuitable for mandatory Workspace revocation. | `services/governed-gateway/src/config.ts` |
| Tenant F pilot | Live `gmail_status` returns configured=false, referring to the DWD account field; Gmail secrets are empty. An earlier fleet change subsequently added a legacy delegated Drive connector, which is not evidence of the new enrollment contract. ExternalSecret synchronization alone did not prove readiness. | Read-only governed probe 2026-09-28; fleet `hub/values.yaml` |
| Tenant C pilot | Outlook mail reads/writes and calendar writes disabled by missing tenant policy. SharePoint reports configured=true, zero allowlist entries and writes=true. | Read-only governed probes 2026-09-28 |
| Shared Microsoft identity | Live token carries broad mail/send/calendar/file/site grants. Organization endpoint confirms Tenant C tenant and domains; historical Brightwire tenant label is stale. Outlook/SharePoint app ID matches Teams in migration inventory. Confirm dependencies before revocation. | fleet `docs/migration/casey-actions.md` section 9b; live Outlook identity probe |
| CRM | Tenant C has Twenty; Tenant F has no CRM module. Google CRM acceptance needs a separately configured destination, not a claim that it already exists. | fleet `hub/values.yaml`, `spokes/*/modules.yaml` |
| Restricted memory | ACL metadata is stored, but retrieval uses the shared tenant token. | `services/rag-api/app/{main,search}.py` |

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer | Status |
|---|---|---|---|---|
| Q1 | Which pilots? | Runtime scope | Tenant F Google and Tenant C Microsoft replace the earlier pair. | answered by user |
| Q2 | Does reset include customer data? | Avoid unrelated destruction | Reset Axle grants/configuration and dedicated test resources; preserve business data and shared app dependencies. | scope interpretation recorded |
| Q3 | Can a tenant token select a privileged persona? | Ingestion isolation | Current header is a roster selection, not proof. Workspace tokens need server-issued binding and cannot be minted by an ordinary tenant token. | answered from code |
| Q4 | Are current credentials sufficient for standardized enrollment? | Provider access | Isolated Google and Microsoft admin access is verified. Dedicated document readers are provisioned; legacy broad credentials are preserved only for inventoried dependencies. Employee ingestion still needs separate consent and broker enforcement. | document enrollment verified; see fleet evidence |
| Q5 | Can organization mail be activated now? | Private-data exposure | No; WS05-WS07 must enforce restricted retrieval and publication first. | answered from RAG code |

### 3.2 What was read

PRD section 13 contains official provider research. Repository and live evidence are listed above. Read the gateway
policy, token signer/verifier, chart rendering/schema, connector READMEs, RAG request/filter paths and fleet pilot
configuration. No source message bodies or customer documents were read during readiness probes.

### 3.3 Findings that change the plan

- Section 4 introduces authenticated actor tokens before per-persona capability grants.
- Section 5 starts provider onboarding with a non-destructive enrollment plan and explicit readiness evidence.
- Tenant C's unrestricted SharePoint allowlist is a migration containment task, not a standard default.
- Source, action and shared Teams dependencies must be inventoried before provider grant deletion.

### 3.4 Exit

`plan_ok` for WS00-WS03 foundation and enrollment tooling. Provider grant application and feature activation remain
conditional on real administrative access and conformance evidence. Independent code/tests can proceed in parallel
with resolving these external dependencies; do not mark the overall project complete on foundation delivery.

## 4. Target design

Use existing gateway and MCP services, with one reusable Workspace capability contract. First deliver strict
schema validation, a signed actor/connection/purpose/policy-version binding, an opt-in gateway gate, and a deterministic
enrollment planner. The existing tenant token cannot gain Workspace actor claims through request arguments.
Normal tool policy remains a ceiling; Workspace policy can only narrow it. The initial gate allows only explicitly
mapped metadata diagnostics until resource-aware adapters and ACL checks are implemented. No write capability may
be enabled merely by adding its name to a grant.

Hub policy owns allowed capabilities; tenant connections own provider identity, readiness and resource bindings;
actor grants own connections, purposes and capabilities. Validate every field and deny unknown versions/capabilities.
A token binds exactly one tenant, actor, connection, purpose and policy revision, lasts at most five minutes, and
is rechecked against the current policy on each request. Human-requester authentication and workload-issued token
exchange follow as distinct WS04 work, not an insecure body/header-based shortcut.

Enrollment input is provider-neutral JSON with immutable provider tenant/customer identity, domains, approved roots,
optional agent mailbox, requested capabilities and exclusion policy. Output contains exact provider grants, required
manual/API steps, probe checklist, unmet prerequisites and a deterministic fingerprint. It never claims readiness
from a generated file, provisions broad future scopes, or deletes resources by default. Reset requires a reviewed
resource inventory and exact IDs; retirement follows replacement verification and rollback capture.

Later adapters resolve canonical subjects and effects before provider calls. Restricted RAG authorizes every query
and direct fetch. CRM publication uses explicit field/audience rules. Per-provider native controls are verified
backstops, with Google compose/send and Microsoft additive grant differences retained.

### 4.1 WS04 identity exchange sequence

The current Pulse session has a tenant Keycloak subject and role, but its 14-day application session is not a
short-lived, independently verified requester credential for Control API. Control API's existing human verifier
accepts IT-operator realms and roles; its ordinary tenant token proves only the spoke. Keep that operator lane
separate from Workspace users. No request body, persona header, Pulse role string or tenant token may assert a
Workspace requester or ingestion workload.

1. Add a tenant-scoped registry with immutable `(provider issuer, subject)` or `(workload issuer, subject)` identity,
   connection and actor bindings, allowed purposes, eligibility state, revision and audit history. Canonicalize
   aliases through the provider directory registry; do not key an identity solely by email. Enrollment may create
   pending records, but only an administrator acting through a verified tenant-admin identity can activate them.
2. Add a dedicated short-lived user exchange. Pulse presents a server-held tenant Keycloak access token with a
   dedicated Control API audience; Control API independently verifies its issuer, signature, audience, expiry,
   subject, tenant binding and required authentication strength, then intersects the registry, current hub policy
   and requested actor/connection/purpose. Pulse must refresh an expired provider token; its long-lived session
   alone is insufficient. The browser never receives a provider credential or an ingestion token.
3. Add a distinct workload exchange using a projected Kubernetes service-account token with the exchange audience
   and TokenReview validation, bound to an exact tenant namespace, service account and workload role. Ingestion,
   interactive reads and later action workers have separate identities. A tenant sidecar token cannot call this
   exchange. Validate a denied namespace, service account, audience and cross-tenant request before minting.
4. Extend the signed Workspace context to bind the verified requester and executing actor separately while keeping
   the existing diagnostic v1 tokens isolated. Gateway admission checks the current policy revision, requester
   revocation state and actor grant on every managed call; cache failure or stale revocation state denies access.
   Tenant/capability emergency stops take effect before provider calls. Do not expand the diagnostic tool allowlist
   until WS05 resource and ACL checks are live.
5. Expose pending versus active connections, effective grants, policy explanation and revocation controls in
   Pulse. The backend returns the server-calculated intersection, not a client-supplied capability list. Exercise
   token expiry, alias change, disabled account, grant revocation, connection drift, stale policy and audit cases
   on both pilots before using this exchange for employee data.

## 5. Work breakdown

| # | Unit | Owner | Depends on | Definition of done | Estimate |
|---|---|---|---|---|---|
| WS00 | Plan, pilot inventory and PRD reconciliation | operator | none | Pilot pair recorded; metadata probes captured without secrets; reset scope and shared dependencies documented. | 4-6 h |
| WS01 | Versioned capability/connection policy and enrollment planner | operator | WS00 | Strict validation, reproducible manifest, narrow provider permission maps and negative fixtures for both providers; no credential/content output. | 12-18 h |
| WS02 | Gateway actor binding and mandatory gate | operator | WS01 | Forged persona/claims, stale revision, disabled connection, unknown operation and mixed batch cannot reach provider; legacy tenants retain baseline behavior. | 16-24 h |
| WS03 | Provider bootstrap/runbooks and pilot containment | operator + authorized provider admin | WS01 | Dependency inventory, exact grant plan, tested scope/resource probes and retirement rollback; no shared Teams outage or customer-content deletion. | 18-26 h |
| WS04 | Human/workload identity exchange and Pulse enrollment | operator | WS02 | Trusted requester/workload binding, registry lifecycle, effective policy/status UI; ordinary tenant token cannot impersonate ingestion. | 22-30 h |
| WS05 | Restricted RAG authorization | operator | WS02, WS04 | ACL prefilter on both search legs; fetch/list/citation/count/cache parity; deny missing ACL; session/memory isolation and revocation tests. | 24-34 h |
| WS06 | Incremental employee mail/calendar ingestion | operator | WS03-WS05 | Included/excluded source cases on both providers, cursors, deletion, retention, source freshness and isolated workload credentials. | 22-30 h |
| WS07 | CRM derivation and release policy | operator | WS05-WS06 | Field/audience release, matching ambiguity, provenance, corrections and idempotency; Google pilot destination explicitly provisioned or bound. | 22-30 h |
| WS08 | Safe document work and collaboration | operator | WS03-WS05 | Work/reference split, version conflict and audience preservation; sharing/destructive legacy tools cannot bypass. | 16-22 h |
| WS09 | Agent mailbox/calendar | operator | WS03-WS05 | Inbound dedupe, fixed sender, nested recipients/forwarding tests, notification-aware event lifecycle and native backstop probes. | 20-30 h |
| WS10 | Employee reply drafts | operator | WS04-WS05 | Opt-in/thread validation, editable native drafts, human-edit conflict and send-path isolation on both providers. | 16-24 h |
| WS11 | Exact approved sends | operator | WS09-WS10 | Durable parameter-bound approvals, immutable attachment bytes, replay/expiry denial, ambiguous-response reconciliation. | 18-26 h |
| WS12 | Bounded workflows and promotion | operator | WS07-WS11 | Named workflow evaluation, case/customer scope, escalation and kill-switch drill; per-capability promotion after pilot evidence. | 10-20 h |

Requirements traceability: WS01-WS04 implement F01-F08/N01-N02/N08; WS05-WS07 implement F10-F17/N03/N06-N07;
WS08 implements F20-F23; WS09 implements F30-F34; WS10-WS12 implement F40-F44. Audit, idempotency, cost and
provider evidence (N04-N05/N09-N10) are acceptance criteria for every applicable unit, not a final optional task.

## 6. Verification and acceptance

- Planner: `python3 -m unittest discover -s tools/workspace/tests -v`.
- Gateway: `npm ci`, `npm run build`, `npm test` in `services/governed-gateway`.
- Control API: `npm test` in `services/control-api`; token issuer tests include caller authorization.
- Charts: affected `charts/axle-hub/tests` suites, render fixture and schema checks before deployment.
- Reuse PRD section 10.2 as provider-independent acceptance scenarios. Live results record capability, actor,
  policy revision, provider grant/resource fingerprint and observed denial/success, never secret values or bodies.
- Deploy foundation opt-in first; other tenants remain outside the pilot profile. Perform capability-specific
  positive and negative tests on the selected pair before fleet promotion.
- Simulation/fixture passes are not provider readiness or production acceptance. Report each separately.

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | Provisional 220-320 agent-hours | Unit ranges above; refine at each unit; no fabricated dollar conversion | Re-estimate before exceeding 1.5x a unit estimate |
| Run cost | Measure on pilots before promotion | Mailbox licenses, retained source volume, extraction/embeddings, audits and change notifications | Per-tenant processing budget; provider license purchases separately surfaced |
| Cost avoided | No required customer compute or per-file sharing | Axle-hosted adapters and reusable inherited resource grants | n/a |

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| Shared Microsoft app retirement breaks Teams | established dependency / high | Create separate replacement identities; do not revoke shared app wholesale. |
| Tenant/persona headers used as identity proof | existing behavior / high | Workspace requires signed actor context and independent issuer authority. |
| Setup succeeds but scopes remain broad | material / high | Probe negative resources and compare native grants, not just token acquisition. |
| Restored content bypasses new ACLs | material / high | Suppress restricted corpus until revalidation; enforce on all routes. |
| Pilot interruption | medium / bounded | Record old bindings, disable only affected Workspace capability, preserve native content. |
| Provider admin access unavailable | unknown / activation blocked | Produce exact bootstrap package and continue code/test work; report actual access failure rather than claiming live verification. |

Resolved pilot inputs: authoritative provider tenant/customer IDs, both administrative CLI sessions,
document roots and Casey’s mailbox selectors in both tenants. Remaining inputs are immutable mailbox
ID binding, broader privacy selections/exclusions, future work roots and controlled action recipients,
and a Google CRM destination. Google mail/calendar DWD consent is separate from CLI authentication.
Runtime configuration and exact provider IDs live in fleet, never in reusable core.

## 9. Sources

- [Workspace PRD](../prd/workspace-agent-capabilities-prd.md), requirements and official provider research.
- `services/governed-gateway/src/{server,config,auth,jwt,policy}.ts`, `services/control-api/src/{app,jwt}.js`.
- `charts/axle-hub/templates/_helpers.tpl`, `charts/axle-hub/values.schema.json`.
- `services/mcp/{gmail,outlook,sharepoint,gdrive}/README.md`; `services/rag-api/app/{main,search}.py`.
- `your-org-fleet:hub/values.yaml`, pilot module values and `docs/migration/casey-actions.md`.

## Implementation status

- 2026-09-28 — execution authorized; pilot metadata inventory complete; no integration or customer data deleted.
- WS01 partial: deterministic Phase-1 enrollment planner, separate credential-role permission manifests,
  fingerprints and privacy-input validation implemented. Seventeen enrollment fixtures pass, including the
  Google and Microsoft provisioning guards; this is not the full future action capability catalog.
- WS02 diagnostic foundation implemented: hub-only bootstrap issuer, separate JWT audience, five-minute context,
  current grant/revision checks, strict chart schema and metadata-only gateway gate. Human/workload registry exchange
  remains WS04; no tenant-selected identity is accepted as proof. Gateway 66 tests and Control API 349 tests pass.
- WS04 registry foundation merged in core #495: tenant-scoped, immutable issuer/subject bindings with revision-guarded
  pending/active/disabled transitions and audit. The routes are hub-only and grant no data authority. Control API
  lint and 356 tests passed. An earlier fleet change deployed the signed image on 2026-09-29; the hub app reached Synced/Healthy,
  the live registry read returned 200 with zero bindings, and the Tenant C tenant token received 403 for both
  registry read and diagnostic Workspace-token minting. Pulse's tenant session, Control API's IT-operator
  OIDC verifier and the spoke token remain separate trust boundaries. Section 4.1's tenant-user/workload exchanges,
  requester revocation checks and Pulse enrollment are still design work, not activated capabilities.
- WS03 partial: Microsoft document-reader enrollment now provisions isolated Sites.Selected applications,
  read-only site assignments and Google-to-Entra federation. SharePoint supports keyless authentication with
  exclusive credential modes and rotation-isolated token caching (188 tests). Native pilot checks verified eight
  approved sites, excluded-root and write denials, and revocation/restoration; fleet records the exact evidence
  and runtime cutover status. Microsoft CLI/Exchange and isolated Google admin access are verified. Google document enrollment now
  reconciles Shared Drive reader membership, with a keyless/no-impersonation/read-only connector profile
  and rotation-isolated token caching (78 tests). Tenant F’s new Test Shared Drive and Casey’s accounts
  in both pilots are authorized test inputs; exact provider IDs, native probes and runtime cutover
  evidence live in fleet. This does not activate mail/calendar ingestion. The legacy Teams application is preserved.
- 2026-09-29 pilot crawl checkpoint: Tenant F's one-file Test Shared Drive crawl and cited retrieval were verified live.
  Tenant C's bounded eight-site SharePoint crawl listed 6,381 items with no partial/truncated listing and indexed
  rows from the exact eight enrolled sites; 13 local extraction failures on the older indexer require a confirming
  full run with the #497-#499 failure/skip taxonomy. The authoritative counts and cutover evidence live in fleet
  `docs/migration/tenant-c-data-import.md` and `docs/workspace-pilot-enrollment.md`.
- WS04 exchange/UI and WS05-WS12 remain unimplemented. In particular no new employee ingestion, ACL-aware retrieval,
  CRM publication, agent email, employee drafts, approved sending or autonomous workflow is claimed by this foundation.
