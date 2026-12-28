# Human role ladder: product requirements

| Field | Value |
|---|---|
| Status | draft (P0 research) |
| Author | Cursor, from the 2026-09-30 role clarification against main `cf09609` |
| Critic | Not yet reviewed. Review requires a different model family and session |
| Plan | None yet. This PRD names the rungs. An implementation plan comes after it is accepted |
| Date | 2026-09-30 |
| Cost estimate | No build allowance. Docs review only. Run cost USD 0 (section 9) |
| Parent | [IT operator MCP PRD](it-operator-prd.md) v0.3; [Operator MCP decision surface](operator-mcp-decisions-prd.md); ADR-006; ADR-010 |
| Companions | `services/control-api/src/scopes.js`; `docs/prd/axle-platform-prd.md`; [Governance policy](governance-policy-prd.md) |

## 1. Problem and goals

People are using four different pictures of authority at once. "Super admin" is being used for the top of the human ladder. Spoke user and spoke admin are being used for tenant work that the operator contract deferred. IT operator and hub admin already exist and are being folded into one rung.

This PRD names the platform roles, what each one inherits, and where a person's data grant is narrower than an agent's. It does not assign identities to roles, and it does not change the Control API.

| Goal | Evidence of success |
|---|---|
| G1 One ladder | A reader can see each human rung beside the agent that does that place's work |
| G2 No super-admin person | The words "super admin" do not name a human role, a group, or an assistant identity |
| G3 Agents are workers on the chart | Spoke agent and hub agent appear in the analysis table, and neither is a rung a person inherits |

## 2. Current state (verified)

Read on main `cf09609` on 2026-09-30.

| Area | Today | Source |
|---|---|---|
| Human Control API roles | `operator` and `hub-admin`. Same scopes. `hub-admin` adds `coreApproval`. No group maps to `admin` | `brightwire-ai/axle:services/control-api/src/scopes.js` |
| Deferred humans | Department users and tenant-only operators have no role. A later contract has to define them | `brightwire-ai/axle:docs/prd/it-operator-prd.md`; `brightwire-ai/axle:docs/adr/ADR-010-it-operator-principal.md` |
| Assistant identity | The assistant uses the signed-in person's entitlement. It does not receive a super-admin identity or a role of its own. Launch clients are callers | `brightwire-ai/axle:docs/prd/it-operator-prd.md`; `brightwire-ai/axle:services/control-api/operator-contract.json` |
| Spoke admin in the product | The platform PRD uses "spoke admin" for in-tenant approvals: destructive changes, money, and identity. That name is not a Control API human role | `brightwire-ai/axle:docs/prd/axle-platform-prd.md` |
| Tenant publisher | A named tenant end user may approve or reject that tenant's website release. The decision is stored as `tenant-user:<identity>` after that person's confirmation | `brightwire-ai/axle:docs/prd/axle-platform-prd.md`; `brightwire-ai/axle:services/control-api/src/requests.js` |
| Hub agents | Personas hold one of `admin`, `reliability`, `deployment`, `modelops`, `support`, `governance`, or `reviewer`. They cannot hold ticket decision, attestation, or breakglass | `brightwire-ai/axle:services/control-api/src/scopes.js` |
| Hub token | Break-glass machine credential. It is the only minting identity. It bypasses persona scopes | `brightwire-ai/axle:services/control-api/src/scopes.js`; ADR-006 |
| Decision-surface PRD | Records `operator` and `hub-admin` only, and leaves spoke rungs deferred | `brightwire-ai/axle:docs/prd/operator-mcp-decisions-prd.md`; `brightwire-ai/axle#565` |

## 3. P0 preliminary research

### 3.1 Questions this PRD depends on

| # | Question | Answer (with source) | Status |
|---|---|---|---|
| Q1 | Is super admin a human rung? | No. No human group maps to `admin`. The hub token and the hub-agent `admin` persona are machines | answered |
| Q2 | Do the spoke user and the spoke agent share permissions? | No. The agent may read the tenant corpus for its own jobs. A person's question uses that person's data grant. Per-user filtering is not enforced yet | answered |
| Q3 | Do spoke user and spoke admin exist as roles? | The names are the deferred tenant rungs. Only the website publisher grant exists today, and it is narrower than spoke admin | answered |
| Q4 | Does an assistant become a rung? | No. The assistant acts as the person who signed in. It does not switch into the spoke agent or a hub-agent persona mid-task | answered |
| Q5 | Is the lesser IT operator a product rung? | No. Every hub person is a hub admin, including core approval. The code still has `operator` until a follow-on removes it | answered |
| Q6 | Is "the hub agent" one role? | No. Seven personas each hold one machine role. Creating a tenant is `requireHub`, so it is the hub token, not any of those personas | answered |

### 3.2 What was read

- `brightwire-ai/axle:services/control-api/src/scopes.js` — human roles, hub-agent roles, hub token, human-only scopes.
- `brightwire-ai/axle:services/control-api/src/app.js` — `POST /api/tenants` requires the hub token.
- `brightwire-ai/axle:services/control-api/operator-contract.json` — launch clients are not roles.
- `brightwire-ai/axle:services/control-api/src/requests.js` — website approval stored as the tenant user who confirmed.
- `brightwire-ai/axle:docs/prd/it-operator-prd.md` — no assistant super-admin; tenant-only and department users deferred.
- `brightwire-ai/axle:docs/prd/operator-mcp-decisions-prd.md` — two hub roles; spoke column deferred.
- `brightwire-ai/axle:docs/prd/axle-platform-prd.md` — spoke admin approvals and the tenant publisher.
- `brightwire-ai/axle:docs/adr/ADR-010-it-operator-principal.md` — human principal; deferred tenant operators.
- ADR-006 — hub token is break-glass.
- `brightwire-ai/axle:docs/prd/rag-platform-prd.md` — R-D11, per-user ACL enforcement still pending.
- `brightwire-ai/axle:docs/prd/workspace-agent-capabilities-prd.md` — retrieval stores ACL metadata and does not enforce it on fetch.
- `brightwire-ai/axle#565` — decision-surface PRD merged.

### 3.3 Exit

`plan_ok`. The product list is five names. Spoke user and spoke agent differ by data grant. Hub admin is the only hub person. Assigning a person to a role is a later PRD.

## 4. Users and scenarios

A spoke user prepares a new page on the dev website and asks the spoke agent to carry it. That person cannot approve the production release.

A spoke admin for the same spoke can. She can approve in the product console, in the tenant chat, or through her assistant signed in as her. The approver stored for the release is that spoke admin.

A hub admin's assistant, signed in as that admin, migrates a website and fixes a failed pin in the same session. The session inherits the spoke tools and the hub agent's fleet and diagnostic acts. It does not become a hub agent, and it does not create a tenant. Cloud CLI commands run on that person's machine.

## 5. Requirements

| # | Requirement | Priority | Acceptance |
|---|---|---|---|
| F1 | The product list is spoke user, spoke agent, spoke admin, hub agent, and hub admin | must | Section 5.4 is the list. A super-admin person or a hub user fails review |
| F2 | Super admin is not a human role, not a group, and not an assistant identity | must | No document in this increment maps a person to `admin` or to the hub token |
| F3 | Hub admin is the only hub person and includes core approval. `operator` remains in code and is not a product rung | must | This document does not add a person who can do hub work and is refused on Class C |
| F4 | Spoke user and spoke admin are the names of the deferred tenant rungs. They are not Control API roles until a follow-on PRD | must | `HUMAN_ROLES` stays `operator` and `hub-admin` in this increment |
| F5 | Spoke user reach is one spoke: hand work to that spoke's agents, and read and update that spoke's project board. A spoke user cannot publish, delete, spend, or change identity | must | A spoke-user fixture is refused on those four acts |
| F6 | Spoke admin reach is that same spoke, plus the in-tenant approvals the platform PRD already names: destructive changes, money, and identity. The website publisher grant is one of those approvals, not a separate rung | must | A spoke admin can approve that spoke's website release. A spoke user cannot |
| F7 | An assistant is not a rung. It acts as the signed-in person. The audit stores that person and the client. A protected approval still requires that person's confirmation | must | The same person in the console and through a launch client produces the same allow or deny. The stored approver is that person |
| F8 | The product list is spoke user, spoke agent, spoke admin, hub agent, and hub admin. The assistant is the signed-in person for the whole session | must | A spoke-user sign-in cannot approve a release. A hub-admin sign-in can perform spoke and hub-agent acts without a second login |
| F9 | A spoke user and the spoke agent do not share a data grant. The agent may read the tenant corpus for its own jobs. A person's question uses that person's grant | must | The same HR document is returned to an HR-group user and refused to a spoke user outside that grant, while the agent's own job can still read it |
| F10 | Spoke admin inherits the spoke user's acts and the spoke agent's tools and corpus, for that spoke only. Hub admin inherits the hub agent and every spoke role | must | A hub admin can migrate one spoke's site and restart a failed release from one session. A spoke admin cannot open a fleet change |
| X1 | Out of scope: assigning Keycloak groups or tenant membership to rungs | | Follow-on PRD |
| X2 | Out of scope: implementing spoke-user or spoke-admin tokens, routes, or MCP tools | | F4 |
| X3 | Out of scope: deleting the `operator` role from the Control API in this change | | F3 |
| X4 | Out of scope: a shell on the MCP server, and local commands moving off the person's machine | | Parent N3 |

### 5.1 Human rungs

| Rung | Reach | Control API role today | May decide |
|---|---|---|---|
| Spoke user | One spoke | Not built. Planned | Hand work to that spoke's agents. Read and update that spoke's board. Cannot publish, delete, spend, or change identity |
| Spoke admin | That same spoke | Not built. Planned. Website publisher grant exists for named tenant users | Everything a spoke user may do, plus destructive, money, and identity approvals inside the spoke, including the website release |
| IT operator | Every spoke, for platform operations | `operator` | Known non-core requests. Core, Class C, and unknown class refused |
| Hub admin | Every spoke | `hub-admin` | Everything an IT operator may decide, plus core and Class C, and an emergency window for their own identity |

### 5.2 Workers, not rungs

| Worker | What it is | Authority |
|---|---|---|
| Spoke agent | A tenant persona | That tenant's governed tools and pack skills. A production website release waits for the spoke admin |
| Hub agent | A hub persona with one machine role | That role's scopes. It cannot decide a ticket, attest, or write breakglass |
| Hub token | Break-glass machine credential | Bypasses persona scopes. Only minting identity. Creates a tenant (`POST /api/tenants` is `requireHub`). Not a login |

### 5.3 Analysis ladder

People and agents are on one chart so the missing names show up. A row marked "person" is a rung. A row marked "agent" is a worker.

| Place | Name | Kind | What it does | What it hands back |
|---|---|---|---|---|
| Spoke | Spoke user | Person. Planned | Prepares tenant work. Reads and updates that spoke's board. Hands work to the spoke agent | Publish, delete, spend, identity |
| Spoke | Spoke agent | Agent. One tenant persona | Tenant tools and pack skills. Drafts and previews the website. Posts and comments inside that spoke as the persona | Production release, which waits for the spoke admin |
| Spoke | Spoke admin | Person. Planned. Website publisher grant exists | Approves destructive, money, and identity acts in that spoke, including the website release. Her assistant does this as her | Other spokes, and platform decisions |
| Hub | IT operator | Person. `operator` | Prepares platform work on every spoke. Decides known non-core changes. Talks to hub agents as that operator. Cloud CLI runs on that operator's machine | Core, Class C, and unknown class |
| Hub | Hub agent | Agent. Seven personas, one role each | `deployment` and `support` open runner changes and can hold diagnostic or release scopes. `reviewer` comments on pull requests. `admin` holds the wide machine scope except minting and the human-only acts. None of them is a login | Ticket decisions, attestation, breakglass, and `POST /api/tenants` |
| Hub | Hub admin | Person. `hub-admin` | Everything the IT operator may do, plus core and Class C decisions, and an emergency window for their own identity. The assistant stays the hub admin for the whole task | The hub token's acts, including minting and creating a tenant |
| — | Hub token | Machine credential | Break-glass. Minting. Creating a tenant | It is not a person and not an assistant |

The product names are spoke user, spoke agent, spoke admin, hub agent, and hub admin. There is no hub user and no super-admin person. The code still has `operator` beside `hub-admin`. This document retires that lesser hub person from the product list: every hub person is a hub admin, including core approval. `operator` stays in the code until a follow-on removes it.

### 5.4 Capabilities and data grants

Inheriting a role means the higher role may perform that role's acts. It does not mean every person sees every record the agent can read.

The spoke agent, doing its own job, may read the tenant's mail and files. A spoke user sees only the grant on their identity. A question asked by that user, including one the agent answers, uses the user's grant. An HR group is a grant on some spoke users, not a new rung. A spoke admin inherits the agent's broader read for that spoke. A hub admin inherits that broader read for every spoke when they are doing the work themselves.

Per-user filtering is not enforced yet. Retrieval stores ACL metadata and does not apply it on fetch.

| Role | Tools it may use | Records it may see |
|---|---|---|
| Spoke user | That person's board, questions, and the spoke tools their grant includes | Files and mail their identity is allowed to see |
| Spoke agent | That tenant's pack tools and skills | The tenant corpus for its own jobs. The user's grant when it is answering that user |
| Spoke admin | The spoke user and the spoke agent, plus approvals | The tenant corpus for that spoke |
| Hub agent | That persona's scopes: runners, diagnostics, directives, releases, secret metadata | Platform records. Not a person's files |
| Hub admin | The hub agent, and every spoke's user, agent, and admin | Platform records, and a spoke's corpus when doing that spoke's work |

Creating a tenant and minting tokens stay with the hub token. A cloud CLI command stays on the person's machine.

### 5.5 Examples

A spoke user asks for a page on the dev site. Their assistant, signed in as that user, hands the draft to the spoke agent. The user cannot approve production. The spoke admin approves in the console, in tenant chat, or through her own assistant. The stored approver is the spoke admin.

A staff member asks about a sensitive HR document. The assistant is that spoke user. The document is outside their grant, so the answer is refused even though the spoke agent can read the file for its own work. A member of the HR group, still a spoke user, asks the same question and receives it. The spoke admin can read the file because they inherit the agent's corpus.

A hub admin is asked to migrate a website onto an existing spoke. One MCP sign-in is hub admin for the whole job. The assistant drafts and previews with the spoke's site tools, and the hub admin confirms the release. A failed route or release pin is handled in that same session with the hub agent's diagnostics and fleet change. The assistant does not switch roles. Creating the tenant, if the spoke does not exist yet, remains the hub token. Terraform runs on the hub admin's machine. DNS changes are made by the hub-admin assistant on the hub admin's behalf (skill `docs/skills/hub-admin/dns-changes/SKILL.md`); hub agents request them and never make them.

## 6. Decisions and alternatives

| Decision | Chosen | Alternatives rejected and why |
|---|---|---|
| Rung count | Four human rungs | Three rungs, dropping the IT operator. That would hide the core-approval split the Control API already enforces |
| Top of the ladder | Hub admin | A super-admin person. The hub token and the hub-agent `admin` persona already cover break-glass and broad machine scope, and no human group maps to them |
| Spoke names | Spoke user and spoke admin, marked planned | Leaving the deferred tenant contract unnamed, so "super admin" and "spoke admin" keep being used for different things |
| Hub person | One rung, hub admin, including core approval | Keeping a lesser IT operator. No hub person is expected to lack those privileges. `operator` remains in code until a follow-on |
| Data grant | Separate from tool inheritance. HR access is a grant on a spoke user, not a new rung | Giving every spoke user the agent's corpus, or adding an HR role to the platform ladder |
| Assistant | The sign-in selects the one role. Capability inheritance applies inside that role | An assistant that picks among spoke user, spoke admin, and hub admin in one session |
| This document | Names only | Implementing spoke tokens in the same change as the naming |

## 7. Risks and guardrails

| Risk | Guardrail |
|---|---|
| Spoke admin gets built as a synonym for hub admin | F5 and F6. Spoke reach is one spoke |
| IT operator is deleted to make a three-rung story | F3. Core approval stays a separate rung |
| A person is given the hub token so they can "be" super admin | F2 and F8. The hub token stays a machine credential |
| The assistant is stored as the approver | F7. The stored person is the signed-in human |

Rollback of this PRD is reverting the document. It changes no runtime.

## 8. Rollout and verification

This increment is the document. No flag, no token, and no route changes.

| Check | Proof |
|---|---|
| Four rungs, no super-admin person | Section 5.1 matches `HUMAN_ROLES` for the two built rungs and marks the two spoke rungs planned |
| Website example | A spoke user cannot approve the release. A spoke admin can, and the stored approver is that person whether the confirmation is in the console or through their assistant |
| Data grant | Section 5.5: the same document is allowed for an HR-group user and refused for another spoke user. The agent's own job can still read it |
| Inheritance | Section 5.5: one hub-admin session drafts a site, confirms the release, and handles a failed pin |

A human merges this document. Acceptance here does not authorize spoke-role implementation.

## 9. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | USD 0 | Naming only. No token, route, or MCP work is in this PRD | USD 0 |
| Operator time | Under 1 hour | Read the ladder and accept or correct the rung count | — |
| Run cost | USD 0 | No new service | USD 0 |
| Cost avoided | — | None claimed | — |

## 10. Open questions for a human

None for the rung count. Which identity receives spoke user or spoke admin is the follow-on PRD, and it is out of scope here.

## 11. Sources

- `brightwire-ai/axle:services/control-api/src/scopes.js` — human roles, agent roles, hub token.
- `brightwire-ai/axle:services/control-api/src/app.js` — creating a tenant requires the hub token.
- `brightwire-ai/axle:services/control-api/operator-contract.json` — clients are not roles.
- `brightwire-ai/axle:services/control-api/src/requests.js` — website approval stored as the confirming tenant user.
- `brightwire-ai/axle:docs/prd/it-operator-prd.md` — no assistant super-admin; tenant rungs deferred.
- `brightwire-ai/axle:docs/prd/operator-mcp-decisions-prd.md` — operator and hub-admin only.
- `brightwire-ai/axle:docs/prd/axle-platform-prd.md` — spoke admin approvals and tenant publisher.
- `brightwire-ai/axle:docs/adr/ADR-010-it-operator-principal.md` — human principal.
- ADR-006 — hub token break-glass.
- `brightwire-ai/axle:docs/prd/rag-platform-prd.md` — R-D11, per-user ACL enforcement still pending.
- `brightwire-ai/axle:docs/prd/workspace-agent-capabilities-prd.md` — retrieval stores ACL metadata and does not enforce it on fetch.
- `brightwire-ai/axle#565` — decision-surface PRD.

## 12. Changelog

- 2026-09-30 — v0.1 draft (P0 research). Names four human rungs. Super admin is not a person. Spoke user and spoke admin are planned names, not roles yet.
- 2026-09-30 — v0.2 draft. Adds the spoke agent and the hub agent to the analysis ladder. Records that there is no hub user, and that the assistant does not change roles when an agent is blocked.
- 2026-10-01 — v0.3 draft. Spoke user and spoke agent do not share a data grant. Hub admin is the only hub person in the product list and inherits hub-agent and spoke acts. Examples cover a site release, an HR document, and a hub-admin site migration.
- 2026-10-06 — Publish and rollback approval is implemented in the Control API and Pulse ([site publish roles](../runbooks/site-publish-roles.md)). `spoke-admin` and `spoke-user` are still not Control API human roles and are not in `CORE_APPROVAL_ROLES`. The decision is the Keycloak group on the caller's token, bound to one spoke by the tenant realm.
