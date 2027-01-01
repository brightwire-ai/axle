# ADR-010: The IT operator is a human principal at the Control API, reached through one MCP edge, brokered into every spoke

- **Status:** Accepted 2026-09-25. Amendment proposed 2026-09-27; the amendment is not accepted.

## Proposed amendment — 2026-09-27 operator MCP planning revision

The original decision below was accepted in #318. This amendment is proposed for normal human
review with [PRD v0.2](../prd/it-operator-prd.md) and the
[implementation plan](../plan/it-operator-plan.md); it does not claim deployed behavior or approval
of the technical design. The user's launch scope is settled; the authentication proof remains a gate.
On acceptance, the following replaces conflicting provisions in the historical decision.

1. **Launch identity and reach.** Attended hub IT administrators use their personal identity and
   existing entitlements across all spokes and services. Ordinary operators do not acquire separately
   restricted hub-admin/core approval rights. Department users and tenant-only operators are deferred;
   their future spoke/service boundaries need a separate contract. Hub agent restrictions remain.
2. **Verified MCP edge.** The public edge validates tokens for its own resource. The proposed backend
   path uses restricted, short-lived, user-preserving Keycloak token exchange to a separate Control API
   audience. The API remains private and enforces authorization independently. The edge may hold a
   narrowly authorized confidential exchange credential, never a generic admin credential. OP00b must
   prove this on the installed identity provider; no bearer pass-through fallback is authorized.
3. **Human decisions.** Sign-in alone is not a human decision. Protected mutations require an
   Axle-controlled browser confirmation bound to the same identity, exact operation and target,
   content/head hash, policy/version, expiry and one-use decision. Existing A/B/C merge classes,
   separation of duties and required checks apply; there is no new PR class. Typed model assertions
   and bot-authored comments cannot impersonate a human approval. Client-native confirmation is an
   alternative only after proof of equivalent server enforcement.
4. **Session and identity lifecycle.** Claude Code, Codex, and Cursor are launch-tested clients; public
   standards-based documentation allows other clients. A client is not a role. Interactive use is a product restriction,
   not a claim that OAuth proves continuous presence. Short sessions, revocation and per-action
   confirmation enforce the relevant boundaries. Registry identity is `(issuer, subject)` with full
   client provenance; email is a display field. Cross-spoke linking must verify identity, enforce
   ongoing membership/MFA and remove existing access on offboarding. Email-only auto-linking and a
   first-login group check alone are insufficient. Native-service role coverage is a release gate.
5. **Reliable decisions and evidence.** The queue includes escalated tickets and human-required
   requests. Atomic state/version checks, idempotency, durable jobs/outbox and reconciliation prevent
   duplicate decisions or lost work. Ticket closure needs kind-specific verification or an explicitly
   authorized, visibly unverified manual exception. Board/chat projections retain truthful authorship
   and link the verified decision; failures cannot cause duplicate persona resumes. Fallback routing
   uses a configured operator, not a hard-coded person.
6. **External work and emergency access.** Terraform, scripts and cloud commands run in the human's
   own authorized environment; MCP is not a general command runner. Recording an authorized emergency
   window is distinct from approving elevation or granting IAM. Read/propose/execute/approve/attest
   permissions are defined per operation in PRD 5.1 and enforced in the API, not inferred from login.

Consequences: extend merged #390 and #432 rather than rebuild them. OP03b owns policy hardening;
OP05 owns RS31 registry integration; OP11a/b own confirmation and reliable mutation; OP06 owns the
queue/attestation additions over the ticket lifecycle; HP02 consumes this shared principal. The plan
records dependencies, negative tests, release evidence and bounded research. Until these gates pass,
merged bootstrap/principal code is not evidence that the operator MCP product is ready.

## Historical accepted decision — 2026-09-25

- **Status:** Accepted 2026-09-25 (merged, #318; Casey's direction of 2026-09-24 and approval of the recommendations on 2026-09-25, coordinator seat session). Accepted when Casey merges this ADR. Lifts the deferral in ADR-008 (6) of "a dedicated IT or infrastructure persona": it is not a persona. Amended 2027-01-01: the retired `operators` group maps to nothing. `hub-admins` maps to `hub-admin` (`services/control-api/src/oidc.js`).
- **Context:** The Control API is the single runtime interface (ADR-003) and today knows four principals: the hub token (break-glass, every scope), hub-agent tokens with a role, tenant tokens stamped with a persona, and runners. Every action ADR-006 (3) and (4) mark "human" (Terraform, IAM, DNS, billing, secret seeding, core-path merges, `needs-human` requests) has no principal that names the person, no queue that lists it, and no record when it is done; humans appear only as data (`approver.identity`, break-glass `identity`) typed in with the hub token. The platform already has one identity provider for every human surface, with a hub realm and one realm per tenant, but no realm trusts another, so one person holds a separate account per spoke they help, created by hand. The hub agent capabilities decisions of 2026-09-24 gave the hub personas typed mutations and a read-only diagnostics lane and rejected script runners; ADR-008 (3) made the hub admin's reach an explicit operation list and (6) deferred "a dedicated IT or infrastructure persona". Claude Code and comparable clients can carry a person's identity to a remote MCP server through OAuth, per user, without a shared secret, and cannot sign in unattended. The spoke-to-hub tickets programme (PRD v0.3) already has `waiting-human` and `blocked` as the states where the hub cannot proceed alone.
- **Decision:**

  1. **A fifth principal, `human`, and the `operator` role.** A bearer access token from the platform identity provider, verified offline against the issuing realm, with issuer, audience, expiry, group and MFA checks, is a Control API principal. Its role comes from its group: `operators` maps to `operator`, `hub-admins` maps to `operator` plus core-class approval; no group maps to `admin`, and the hub token stays break-glass (ADR-006 (5)). `operator` is narrower than `admin`: every read lane, plus approving `needs-human` requests, deciding on cards, attesting tickets and writing break-glass records; never secrets provisioning, runners, token minting or directive writes. Its binding comes from the issuing realm: the hub realm binds the whole platform, a tenant realm binds one tenant and every route filters by it as tenant tokens are filtered today. The audit actor is `human:<email> via <client_id>`.

  2. **One human edge; the Control API keeps no ingress.** A remote MCP server (`mcp-axle`) on the hub ingress is the only human-facing entry: it publishes protected-resource metadata pointing at the identity provider, forwards the person's token, and exposes tools that map one-to-one to the operator role's routes and nothing else. It holds no token of its own. Pulse and any future console use the same principal. Humans stop port-forwarding to the Control API.

  3. **Claude Code is a client of the person, never an account.** The operator's laptop agent signs in as the operator, and the audit names both the person and the client. A bot account "acting as" a person, a shared operator account, and a long-lived operator token for unattended jobs are all refused: nothing runs unattended under a human identity, and anything that must run on a schedule is a hub persona with its own token.

  4. **One identity across the spokes, by brokering.** Every tenant realm trusts the hub realm as an identity provider, restricted to members of `operators`, with first-login auto-linking and mappers that assign the tenant's Planka admin role and Pulse admin group, declared in the realm bootstrap so every new spoke has it. The customer's own users, their login and their break-glass admin are untouched, and a customer-brought identity provider brokers into the same realm the same way. Hand-made per-realm operator accounts end. On a spoke's chat the operator is a team admin, not a system admin.

  5. **The operator queue is the tickets' `waiting-human` and `blocked` states plus `needs-human` requests, and human-only work closes by verified attestation.** A hub persona that cannot proceed marks the ticket `needs-human`; the Control API assigns it to the registered operator for the ticket's binding, else Casey, and mentions them on the hub card. The operator does the work in their own environment with their own credentials, then attests it with the item's evidence; the Control API verifies what it can read (state, secret version, IAM policy, resolver, releases catalog, merge state), records `attest` and `verify` events, and closes the ticket through the normal path, which writes the spoke's parked card and resumes the persona. `manual` is the only unverified kind and is shown as such everywhere. Approvals and decisions are comments on the hub card under the person's identity, posted through the Control API, so the card and the record agree; the Control API merges on a registered human's decision and operators need no code-host seat.

  6. **Humans are declared and registered, never discovered.** Hub-realm operators are declared in fleet values with MFA required; tenant-realm operators in the tenant's realm values. The human registry (reviewer-seat RS31) carries each person's subject, role, binding and per-realm board and chat identities; routing, mentions, chat direct messages and merge authority read it. "Not a persona" is no longer what "human" means.

  7. **Notification of record.** Hub board mention e-mail and a hub chat direct message, with the queue as the pull path. No per-spoke chat watching, no cross-instance bridge, no hub Teams channel; Teams visibility for a Teams spoke is guest access in that customer's tenant, a customer decision.

  8. **What the operator is not.** Not a persona; not a replacement for the hub admin persona's operation list (ADR-008 (3)), which stays the hub personas'; not a pass-through (no `kubectl`, shell or script runner behind an operator route, hub agent capabilities D3); not a wider role than the work needs (every operator write is an approval, a decision, an attestation or a break-glass record, so the blast radius through the Control API is the same whether a human or their agent holds the keyboard).

- **Consequences:** The coordinator seat's remaining manual hands (Terraform apply, secret seeding, chart publish, image build) become operator queue items with a verified record, or listed operations under ADR-008 (3) when they can be automated; the per-realm kcadm step leaves `casey-actions.md`; the 2026-09-23 "apply without a record" cannot recur. The Hub Pulse plan's HP02 is built once, here, and its queue page reads the operator queue. The tickets PRD gains `attest` and `operator/queue` routes and routes `waiting-human` through the registry. The realm bootstrap's identity-provider convergence gains a second provider kind. Work that follows: `docs/plan/it-operator-plan.md` OP00-OP08; ADR-008 (2) is amended in the same train so the origin-thread reply is the sidecar's (the `message` tool is disabled in bounded turns). The cost is a new service on the hub ingress and a principal implementation that must be exact, which is why its claim checks are the first tests written. Tenant-bound operators are enabled when the first customer IT person asks; the model is the same and only the realm differs.
- **Alternatives rejected:** An IT or infrastructure persona on the hub or a spoke (ADR-008 (6); a model in the enforcement path, and a persona cannot hold cloud or Terraform credentials without recreating the script-runner problem). A shared operator account or a bot acting as a person (no attribution). Long-lived operator tokens minted by the hub (a human credential in Secret Manager and in jobs). An identity-aware proxy as a new component in front of the Control API (the identity provider already exists; the MCP edge is the proxy). The Control API serving MCP and an ingress itself (adds OAuth handling to the platform's highest-value target). One shared realm for every tenant (breaks ADR-002 tenancy and customer-brought providers). Hand-made accounts per realm (today's state: three subjects for one person, a manual step per spoke). Per-operator code-host seats (a second identity and merges outside the audit). Chat as the mechanism (spokes without chat, seven instances to watch, no record). A generic operator route that runs commands (moves the risk instead of removing it, ADR-006 (3)).
