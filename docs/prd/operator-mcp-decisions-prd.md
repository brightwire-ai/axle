# MCP decision surface: product requirements

| Field | Value |
|---|---|
| Status | draft v0.2 (role names aligned to the role ladder) |
| Author | Cursor. v0.1 on 2026-09-30 against main `3ddacf6`. v0.2 on 2026-10-01 against main `84e089d` |
| Critic | Not yet reviewed. Review requires a different model family and session |
| Plan | [IT operator implementation plan](../plan/it-operator-plan.md). This PRD sequences the remaining decision cards. A plan revision is a separate change |
| Date | 2026-10-01 |
| Cost estimate | Development USD 185 planning allowance, cap USD 278. Human review 2–4 hours. Run cost stays inside the parent provisional (section 9) |
| Parent | [IT operator MCP PRD](it-operator-prd.md) v0.3. [Human role ladder](human-role-ladder-prd.md). ADR-006, ADR-010 |
| Companions | `services/control-api/operator-contract.json` (policy version `2026-09-28`); [Governance policy](governance-policy-prd.md) |

The role ladder names the people and the agents. This document says which of those names may prepare and decide each MCP operation, and in what order decision tools may appear. It does not replace `docs/prd/it-operator-prd.md` or `docs/prd/human-role-ladder-prd.md`.

## 1. Problem and goals

The read edge can already show fleet state to a signed-in hub person. Approve, reject, and breakglass exist on the Control API, and a browser page can mark a confirmation accepted. The edge still must not offer those decisions. The page is not the only way to accept, it does not show the full bound preview, and breakglass does not consume a confirmation. An assistant that can call the accept route can manufacture consent.

The product name for that hub person is hub admin. Spoke user and spoke admin are the spoke people. The word operator is the current code role for a hub token that lacks core approval. It is not a product role.

| Goal | Evidence of success |
|---|---|
| G1 Decisions stay with the person | A protected call without a browser-accepted, one-use confirmation fails. A bearer call to the accept route from the assistant fails |
| G2 Hub admin includes core approval | A hub admin may decide a core or Class C change. A spoke user and a spoke admin may not. Class A is unchanged |
| G3 The edge advertises only typed rows | After this increment, the tool list is the contract rows named in section 8. There is no shell and no arbitrary route |
| G4 Breakglass records a window only | A recorded or revoked window names the signed-in hub admin and does not grant cloud IAM |

## 2. Current state (verified)

Role names below are the product names from the role ladder. The code names are in the table.

| Area | Today | Source |
|---|---|---|
| Product roles | Spoke user, spoke agent, spoke admin, hub agent, and hub admin. Hub admin is the only hub person and includes core approval. Spoke user and spoke admin are planned | `brightwire-ai/axle:docs/prd/human-role-ladder-prd.md`; `brightwire-ai/axle#572` |
| Permission contract | Version 0.3, policy version `2026-09-28`. Code roles are `operator` (`coreApproval` false) and `hub-admin` (`coreApproval` true). Launch clients `claude-code`, `codex`, and `cursor` are callers and are forbidden from being roles | `brightwire-ai/axle:services/control-api/operator-contract.json`; `brightwire-ai/axle:services/control-api/src/operator-contract.js` |
| Human scopes | Both code roles share one scope list: the read lanes plus `requests:approve`, `tickets:decide`, `tickets:attest`, and `breakglass:write`. `hub-admin` adds core approval, not more scopes. No group maps to `admin` | `brightwire-ai/axle:services/control-api/src/scopes.js` |
| Group mapping | Keycloak group `operators` maps to code role `operator`. Group `hub-admins` maps to `hub-admin`. The hub realm is platform reach. A tenant realm is one spoke | `brightwire-ai/axle:services/control-api/src/config.js` |
| Core decisions | A human token with `coreApproval` false cannot approve or reject a core or Class C change, or a change whose class is unknown. `hub-admin` passes through to the existing checks | `brightwire-ai/axle:services/control-api/src/requests.js` |
| Edge catalog | The edge advertises edge reads plus implemented GETs. Mutation tools are not advertised. Planned rows are reported as withheld gaps. Implemented POST routes are absent from both lists | `brightwire-ai/axle:services/mcp-axle/src/edge.js` |
| Confirmation record | One-use, five minutes, bound to subject, action, payload hash, and resource. Accept sets `confirmed`. Consume rejects a row that was not accepted. The store is an in-memory map on the router | `brightwire-ai/axle:services/control-api/src/confirmations.js`; `brightwire-ai/axle:services/control-api/src/app.js` |
| Confirmation page | `GET /confirm` renders action, resource, and expiry, then POSTs accept with a bearer token. Merged as #454, #458, and #461. The contract gap text still says the browser page is OP11a | `brightwire-ai/axle:services/control-api/src/app.js`; `brightwire-ai/axle:services/control-api/operator-contract.json`; `brightwire-ai/axle#458` |
| Approve and reject | Human callers must present a confirmation id. The accept route is itself a human route, so a caller who already holds the person's token can accept without the page | `brightwire-ai/axle:services/control-api/src/app.js` |
| Breakglass | Record and revoke are human routes. The identity must be the caller's own. The handlers do not consume a confirmation. The API records a window and does not write IAM | `brightwire-ai/axle:services/control-api/src/app.js` |
| Data grants | A spoke user and the spoke agent do not share a corpus. Per-user filtering is not enforced. Retrieval stores ACL metadata and does not apply it on fetch | `brightwire-ai/axle:docs/prd/human-role-ladder-prd.md`; `brightwire-ai/axle:docs/prd/rag-platform-prd.md`; `brightwire-ai/axle:docs/prd/workspace-agent-capabilities-prd.md` |
| In-flight read | an earlier change proposes a site-render tool. It is not a decision row and this PRD does not adopt it | `brightwire-ai/axle#564` |

## 3. P0 preliminary research

### 3.1 Questions this PRD depends on

| # | Question | Answer (with source) | Status |
|---|---|---|---|
| Q1 | Are launch clients roles? | No. The contract lists them as callers and rejects a client name that collides with a role | answered |
| Q2 | What are the product role names? | Spoke user, spoke agent, spoke admin, hub agent, and hub admin. Hub admin is the only hub person | answered |
| Q3 | Where is a person's role stored? | In a Keycloak group. Pulse shows and edits that membership. Pulse does not keep a second role list. A file or mail grant is a separate group, not a role | answered |
| Q4 | May approve, reject, and breakglass be advertised now? | No. A page exists, and the accept route is still a bearer call. Breakglass does not consume a confirmation. The store is in memory | answered |
| Q5 | Which rows are in this increment, and in what order? | Section 8. Preview and durable operation status come before any advertised decision. Queue and ticket reads come before ticket and PR decisions. Attest is last | answered |

### 3.2 What was read

- `brightwire-ai/axle:docs/prd/human-role-ladder-prd.md` — five product names, inheritance, and data grants.
- `brightwire-ai/axle#572` — role ladder merged.
- `brightwire-ai/axle:services/control-api/operator-contract.json` — code roles, forbidden scopes, and every operation's confirmation flag.
- `brightwire-ai/axle:services/control-api/src/operator-contract.js` — clients cannot be roles; planned rows must name a gap.
- `brightwire-ai/axle:services/control-api/src/scopes.js` — shared human scopes and `CORE_APPROVAL_ROLES`.
- `brightwire-ai/axle:services/control-api/src/config.js` — Keycloak group to code role.
- `brightwire-ai/axle:services/control-api/src/app.js` — human routes, confirmation page, approve, reject, breakglass.
- `brightwire-ai/axle:services/control-api/src/confirmations.js` — one-use record and in-memory store.
- `brightwire-ai/axle:services/control-api/src/requests.js` — core and unknown-class refusal when `coreApproval` is false.
- `brightwire-ai/axle:services/mcp-axle/src/edge.js` — advertised reads and withheld planned rows.
- `brightwire-ai/axle:docs/prd/it-operator-prd.md` — parent scope, F3, F8, F18, N3.
- `brightwire-ai/axle:docs/plan/it-operator-plan.md` — OP11a, OP11b, OP04b, OP06a, OP06b allowances and dependencies.
- `brightwire-ai/axle:docs/prd/rag-platform-prd.md` — R-D11, per-user enforcement still pending.
- `brightwire-ai/axle#439`, `#450`, `#453`, `#454`, `#458`, `#461` — parent docs, read edge, confirmation record, gate, page, and IdP start.
- `brightwire-ai/axle#564` — open site-render tool, left out of this PRD.

### 3.3 Exit

`plan_ok`. The product names come from the role ladder. This amendment uses those names in the matrix. Removing the code role `operator` is a follow-on, not this document.

## 4. Users and scenarios

Cursor, Claude Code, and Codex are launch clients. The sign-in selects one person and one role. The assistant keeps that role for the whole session.

A hub admin asks the assistant to preview a request. The assistant reads it. The hub admin accepts the bound preview in the browser. The assistant submits the decision with that confirmation. The stored decider is the hub admin, including when the change is core or Class C.

A spoke user asks about a file. The answer uses that person's data grant. The spoke agent can read the tenant corpus for its own job, and that broader read is not given to the spoke user. A spoke admin inherits the spoke user's acts and the spoke agent's tools for that one spoke, including the website release. A spoke admin does not open a fleet change.

A hub admin records an emergency window for their own identity. The same confirmation page accepts it. The record does not grant IAM.

## 5. Requirements

Parent requirements F8, F18, and N3 still apply. The role names below replace the parent PRD's pair of hub people.

| # | Requirement | Priority | Acceptance |
|---|---|---|---|
| F1 | Product names on this surface are spoke user, spoke admin, and hub admin for people, and spoke agent and hub agent for workers. Launch clients remain callers | must | A token whose role is a client name is rejected. The matrix in section 5.1 uses these names |
| F2 | Membership is a Keycloak group. Hub admin is the `hub-admins` group in the hub realm. Spoke admin and spoke user are groups in that tenant realm, when those roles are built. Pulse shows and edits the group. Pulse does not store a second role | must | Changing the group changes the next sign-in's role. A role saved only in Pulse is ignored |
| F3 | Hub admin is the only hub person and includes core approval. The code role `operator` is not a product name. It remains until a follow-on removes it | must | This document does not describe a hub person who is refused on Class C |
| F4 | The confirmation page is the only accept path for a protected decision. The assistant cannot create or accept a confirmation | must | A model call to create or accept fails. Replay, a different person, a changed payload, and expiry fail |
| F5 | The page shows the person, target, action, payload hash, resource revision or PR head, policy version, and expiry, and it is single-use | must | A page missing any of those fields cannot unlock approve, reject, breakglass, PR decide, ticket decide, or attest |
| F6 | Hub admin may prepare and decide approve, reject, pull-request decisions, and ticket decisions, including core and Class C. Spoke user and spoke admin may not decide those platform acts. Customer approval and separation of duties stay in force | must | A spoke-user or spoke-admin token is refused on `requests.approve`. A hub-admin token is accepted after confirmation |
| F7 | Breakglass record and revoke require F4 and F5, name the signed-in hub admin only, and do not grant IAM | must | A body identity other than the caller is refused. No IAM client is invoked |
| F8 | `pr.decide` and `tickets.decide` use F6. Class A stays on the existing reviewer path | must | A Class A pull request cannot be merged by these tools. A mixed core diff is decided as core |
| F9 | Ticket comment and assign are the signed-in person's own collaboration. They do not use the confirmation page and they do not approve | must | A comment or assignment leaves the request and the pull request undecided |
| F10 | Attest records the signed-in hub admin's own completed external work and uses the confirmation page. A manual exception is labelled unverified | must | A different person's work cannot be attested as the caller's. An unverified close is not stored as a verifier success |
| F11 | Queue, ticket read, request preview, and operation status are reads. They have no confirmation page | must | These tools do not change request, ticket, or pull-request state |
| F12 | Decision tools stay off the edge until F4, F5, and a durable operation status exist. Comment and assign may ship with the queue, before decision tools | must | The edge catalog gains approve, reject, and breakglass only after those gates. A process restart does not drop an unused confirmation |
| F13 | A spoke user's question uses that person's data grant. The spoke agent's own job may read the tenant corpus. Spoke admin inherits that corpus for one spoke. Hub admin inherits it for every spoke when doing that spoke's work | must | The same restricted document is returned to a granted spoke user and refused to another spoke user |
| N1 | Confirmation rows and accepted decisions survive process restart for the confirmation lifetime and the idempotency window the parent plan already sets (seven days for mutation results) | must | Kill and restart during an unconsumed confirmation and during an in-flight decision; one winner, no second effect |
| N2 | Audit of a protected call includes the person, client, product role, operation, target, confirmation reference, and outcome, including denials | must | One decision can be reconstructed from the audit id. Tokens and secret values are absent |
| N3 | Forbidden scopes stay forbidden on this edge: `tokens:mint`, `secrets:provision`, `runners:create`, `runners:read`, `directives:restart`, `directives:diagnostic`, `directives:archive`, `identity:write`, `llmproxy:reconcile`, `releases:build` | must | Contract tests still reject any operation that uses these scopes. Hub admin inherits those acts from the hub agent in the role ladder. Exposing them here is a follow-on, not this matrix. `runners:create` and `runners:read` stay off the generic operator routes (`HUMAN_ROUTES`) and off the human role; N3a is the one approved follow-on for them. Amended 2026-10-08 (Casey, hub Pulse PULSE-SECRETS / plan amendment G1): `secrets:read-meta` moved to the hub-admin role for a metadata-only secrets list (`GET /api/secrets`, names and metadata, never values); `secrets:provision` stays forbidden |
| N3a | Approved follow-on (Casey, 2026-10-07): hub admins land code through Axle MCP instead of local git. A dedicated hub-pinned route, `POST /api/hub/runners`, serves `runners_create`, `runners_get` and `runners_list`. It is default off (`HUB_RUNNERS_ENABLED` / `HUB_RUNNERS_ALLOW_WRITES` on the Control API, `MCP_AXLE_RUNNERS_ENABLED` / `MCP_AXLE_RUNNERS_ALLOW_WRITES` on the edge). It admits a human hub admin with binding `hub` on an Axle MCP client only. A brief is refused unless the repository's `RUNNER_REPO_POLICIES` entry names principal `human`, and every op must be inside that entry's paths and ops (fail closed). The output is a draft pull request with review on; `review: false` is refused and nothing merges. The runner's requester and audit actor are `human:<email> via <client>` | must | `services/control-api/test/hub_runners.test.js`: a spoke-bound or wrong-client caller, a repo without a `human` policy, an op outside the policy, and `review: false` are refused before a Job exists; the happy path records the human as requester and actor. `operator_contract.test.js` is unchanged: no contract operation uses a forbidden scope. Runbook: [Hub runners on Axle MCP](../runbooks/axle-mcp-hub-runners.md) |
| X1 | Out of scope: deleting the code role `operator` in this change | | F3 |
| X2 | Out of scope: a super-admin person or an assistant role | | F1 |
| X3 | Out of scope: a shell, kubectl, gcloud, direct git, or an arbitrary Control API route as an MCP tool | | Parent N3 |
| X4 | Out of scope: token minting and creating a tenant. Those remain the hub token | | Role ladder |
| X5 | Out of scope: additional attestation kinds beyond the first merge verifier, and public onboarding docs | | Parent OP06c, OP07 |
| X6 | Out of scope: advertising `confirmations.create` and `confirmations.accept` as model tools | | F4 |

### 5.1 Operation matrix

Prepare means the signed-in person may assemble the call through a launch client. Decide means whose authority makes it effective. The browser column is the one-use page. Spoke user and spoke admin rows are planned. The edge does not accept them yet.

| Operation | Prepare | Decide | Browser page |
|---|---|---|---|
| `tenants.list`, `tenants.get`, `tenants.audit`, `tenants.requests`, `tenants.projects` | hub admin. Spoke admin for that spoke, planned | none | no |
| `tenants.site_review`, `tenants.site_review_inventory`, `tenants.site_review_history`, `tenants.site_review_compare` | hub admin. Spoke user and spoke admin for that spoke, planned, inside the user's data grant | none | no |
| `tenants.pods`, `tenants.podLogs`, `tenants.events` | hub admin | none | no |
| `breakglass.list`, `breakglass.get` | hub admin | none | no |
| `requests.list`, `requests.get`, `requests.preview` | hub admin. Spoke admin for that spoke's requests, planned | none | no |
| `releases.list`, `releases.get` | hub admin | none | no |
| `repos.list`, `repos.tree`, `repos.file`, `repos.search`, `repos.pulls` | hub admin | none | no |
| `docs.list`, `docs.read` | hub admin | none | no |
| `diagnostics.namespaces`, `diagnostics.pods`, `diagnostics.logs`, `diagnostics.events`, `diagnostics.argocd`, `diagnostics.argocdOne` | hub admin | none | no |
| `llmproxy.health`, `llmproxy.models`, `llmproxy.allowlist`, `llmproxy.keys` | hub admin | none | no |
| `operator.identity`, `operator.capabilities` | the signed-in person | none | no |
| `operator.queue`, `tickets.read`, `operations.status` | hub admin | none | no |
| `tickets.comment`, `tickets.assign` | hub admin | that same hub admin; annotation or claim only | no |
| `confirmations.create`, `confirmations.accept` | the browser session of the signed-in person | that same person | this is the page; both routes stay off the MCP catalog |
| `requests.approve`, `requests.reject` | hub admin | hub admin, including core and Class C | yes |
| `pr.decide`, `tickets.decide` | hub admin | hub admin | yes |
| `breakglass.record`, `breakglass.revoke` | hub admin | that same hub admin, own identity only | yes |
| `tickets.attest` | hub admin | that same hub admin, for their own completed work | yes |

Contract ids `operator.identity`, `operator.capabilities`, and `operator.queue` keep those names in code. In this document they are the signed-in person's identity, capabilities, and queue.

`llmproxy.keys` remains metadata. The contract already says the route must not return key material.

Spoke agent and hub agent do not appear in this matrix. They are workers. A person does not sign in as either of them. Hub admin inherits the hub agent's acts in the role ladder. N3 keeps those acts off this edge until a follow-on adds typed rows. N3a is the first such follow-on: typed runner rows on a hub-pinned route, not the `runners:*` scopes on the operator routes.

## 6. Decisions and alternatives

| Decision | Chosen | Alternatives rejected and why |
|---|---|---|
| Names | Hub admin, spoke user, spoke admin, hub agent, spoke agent | Keeping operator as a product name. It names a code role, and it hides that the hub person includes core approval |
| Where the role lives | Keycloak group. Pulse is the screen that reads and edits the group | A role field that exists only in Pulse. The MCP sign-in would not see it |
| Data grants | A separate group on files and mail, applied to a spoke user's question | Treating HR access as another platform role |
| Accept path | Browser page only. Create and accept stay off the model catalog | Treating the existing bearer accept route as the human gate |
| When mutations appear | After the page meets F5, the store is durable, and operation status exists | Advertising approve and reject because the Control API routes already exist |
| Breakglass | Same page, own identity, no IAM | A breakglass tool that skips confirmation because the handler does today |
| External commands | Stay on the person's machine. Evidence returns through attest | A shell tool on the MCP server |
| Code role `operator` | Left in place until a follow-on | Renaming the token role in the same change as this document |

## 7. Risks and guardrails

| Risk | Guardrail |
|---|---|
| The assistant accepts its own preview | F4. Accept is not an MCP tool. Rollback is to keep decision tools unadvertised |
| A restarted process loses or replays a decision | N1. Until the store is durable, decision tools stay off the edge |
| A spoke user decides a platform change | F6. Spoke user and spoke admin are refused on approve, reject, and pull-request decisions |
| The code role `operator` is still issued and refused on core | F3. Product copy says hub admin. A follow-on removes `operator` so every hub sign-in carries core approval |
| Breakglass is mistaken for an IAM grant | F7. The tool records a window. Cloud elevation stays on the person's existing path |
| A shell or route pass-through appears as a convenience | X3 and N3. Unknown operations fail closed |
| Pulse and Keycloak disagree about a person's role | F2. Keycloak is the membership. Pulse writes the group |

Rollback disables decision tools first. Accepted work already in flight is reconciled and remains auditable. Read tools stay available.

## 8. Rollout and verification

Each phase is advertised only after the previous phase's acceptance holds. Reads already on the edge stay there. Spoke user and spoke admin are not part of these phases.

| Phase | Contract rows | Proof |
|---|---|---|
| 1 | `confirmations.create`, `confirmations.accept` remain server-side. The page meets F4 and F5 and covers approve, reject, and both breakglass writes | Assistant accept fails. Browser accept of a matching preview succeeds once |
| 2 | `requests.preview` | Preview hash matches the hash the page binds. No state change |
| 3 | `operations.status` | A restarted process still returns the decision's state |
| 4 | `requests.approve`, `requests.reject` | Hub admin succeeds for a non-core change and for a Class C change, after confirmation. A spoke user is refused |
| 5 | `breakglass.record`, `breakglass.revoke` | Own identity only. No IAM side effect |
| 6 | `operator.queue`, `tickets.read` | Paged reads, no decision |
| 7 | `tickets.comment`, `tickets.assign` | Version conflict on a stale ticket. Underlying request stays undecided |
| 8 | `pr.decide`, `tickets.decide` | Class B and Class C fixtures. Class A is refused here |
| 9 | `tickets.attest` | Own-work merge fixture. A manual close is labelled unverified |

A human merges the implementation. This PRD does not authorize a deploy.

## 9. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | USD 185 | Parent plan allowances still unused for this slice: OP11b USD 50, OP04b USD 25, OP06a USD 30, OP06b USD 40 (USD 145). Plus USD 20, labelled a guess, for the remaining confirmation-page gap inside OP11a's USD 60 after #454, #458, and #461. This v0.2 amendment adds no allowance | USD 278 (1.5 × 185). Re-estimate rather than overrun silently |
| Human review | 2–4 hours | Confirmation drills for a hub admin, including a Class C change and breakglass | Schedule at phase 4 |
| Run cost | No new monthly line | Parent provisional USD 10–30/month already covers the edge plus audit and operation storage. This slice adds durable confirmation rows inside that allowance | Measure with the parent OP12 gate |
| Cost avoided | — | None claimed | — |

These are planning allowances, not measured spend and not an implementation authorization.

## 10. Open questions for a human

None. The role names and the Keycloak membership rule come from the role ladder and from the group mapping already in the Control API.

## 11. Sources

- `brightwire-ai/axle:docs/prd/human-role-ladder-prd.md` — product names, inheritance, and data grants.
- `brightwire-ai/axle#572` — role ladder merged.
- `brightwire-ai/axle:services/control-api/operator-contract.json` — code roles, forbidden scopes, operation confirmation flags.
- `brightwire-ai/axle:services/control-api/src/operator-contract.js` — clients are not roles.
- `brightwire-ai/axle:services/control-api/src/scopes.js` — shared scopes and core-approval roles.
- `brightwire-ai/axle:services/control-api/src/config.js` — Keycloak group mapping.
- `brightwire-ai/axle:services/control-api/src/app.js` — human routes, page, approve, reject, breakglass.
- `brightwire-ai/axle:services/control-api/src/confirmations.js` — one-use in-memory record.
- `brightwire-ai/axle:services/control-api/src/requests.js` — core and unknown-class refusal.
- `brightwire-ai/axle:services/mcp-axle/src/edge.js` — read catalog and withheld planned rows.
- `brightwire-ai/axle:docs/prd/it-operator-prd.md` — parent scope and F18.
- `brightwire-ai/axle:docs/prd/rag-platform-prd.md` — per-user enforcement still pending.
- `brightwire-ai/axle:docs/prd/workspace-agent-capabilities-prd.md` — ACL metadata is stored and not enforced on fetch.
- `brightwire-ai/axle:docs/plan/it-operator-plan.md` — card allowances and dependencies.
- `brightwire-ai/axle#439` — parent PRD and plan.
- `brightwire-ai/axle#450` — read-only edge.
- `brightwire-ai/axle#453`, `#454`, `#458`, `#461` — confirmation record, gate, page, and sign-in start.
- `brightwire-ai/axle#564` — open site-render proposal, not adopted here.
- ADR-006 — the person's own environment for cloud commands, and the emergency path.
- ADR-010 — human principal.

## 12. Changelog

- 2026-09-30 — v0.1 draft (P0 research). Records the operation matrix and the order for the decision surface.
- 2026-10-01 — v0.2. Uses the role-ladder names. Hub admin is the only hub person. Spoke user and spoke admin are planned callers. Membership is a Keycloak group edited from Pulse. The code role `operator` stays until a follow-on.
