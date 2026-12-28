# Spoke-user assistant: product requirements

| Field | Value |
|---|---|
| Status | accepted 2026-10-21 by Casey on `brightwire-ai/axle#936`. SUA-D1 through SUA-D12 accepted as written |
| Author | Cursor, for Casey's review, 2026-10-21 |
| Critic | Reviewer seat on `docs/**` (a different session). Casey marks the pull request ready |
| Plan | [spoke-user-assistant-plan.md](../plan/spoke-user-assistant-plan.md) |
| Date | 2026-10-21 |
| Cost estimate | This document and the client skill: no build. The follow-on in the plan: about USD 450 of agent spend, cap USD 675, and about 4 hours of hub-admin and spoke-admin time. Run: USD 0 / month of new platform cost (section 9) |
| Parents | [Human role ladder](human-role-ladder-prd.md); [Hub admin permissions](hub-admin-permissions-prd.md) (accepted `brightwire-ai/axle#934`); [Governance policy](governance-policy-prd.md) §4.2; hub-to-spoke communication (`brightwire-ai/axle#693`, open); spoke-wide Planka reads (`brightwire-ai/axle#908`, open) |
| Prior draft | `docs/prd/spoke-user-assistant-mcp-prd.md` on `brightwire-ai/axle#690` (open, not merged). SUA-D12 |

A spoke user's local assistant (Claude Code, or any other harness) does spoke work as that user. The Control API is the authority. A spoke user can request a production publish and cannot approve it. The same ceiling holds for merges, other spokes, and the hub catalog.

## 1. Problem and goals

People on a spoke already keep a local coding assistant. They want to build on their own model subscription, open a draft on the spoke content repo, and hand the result to the spoke agent to finish and ship. The spoke agent then runs on the spoke's budgeted model, checks the work, fixes small issues, and merges or escalates by the colour classes already in force.

Two failures this PRD prevents. A local allow-list or a skill file becomes a second permission system, which is the failure the hub-admin permissions PRD closed for hub admins. The assistant borrows the spoke agent's token, or a deploy credential on the laptop, and acts above the signed-in user.

| Goal | Evidence of success |
|---|---|
| G1 The assistant is the user | A spoke-user sign-in can file a `site-publish` request and is refused on approve, cancel, and rollback. The audit actor is `human:<email> via <client>` |
| G2 Same grant on a new tenant | A content repo registered for a new spoke receives the chart's spoke runner shape. No workstation file is part of provisioning |
| G3 Draft, then finish and ship | From a local assistant the user opens a draft pull request on that spoke's content repo through the tenant runner policy. A handoff request and a Planka card carry "finish and ship". The spoke agent merges a green pull request or escalates yellow and red |
| G4 The thread holds the result | The request `outcome`, the card, and a labeled post in the thread the user named all show the same result |
| G5 One spoke per token | A tool call bound to spoke A is refused for spoke B, including when the same person belongs to both realms |
| G6 The client list is a copy | The spoke skill publishes the tool ids. A missing local entry makes the harness ask. A present entry cannot make the server allow a call the role refuses |

## 2. Current state (verified)

Read 2026-10-21 on `main` `f41a5ce`. Detail and file-level citations are in the plan, section 2.

| Area | Today | Source |
|---|---|---|
| People | Hub admin is group `hub-admins` on realm `hub`. Spoke admin and spoke user are groups `spoke-admins` and `spoke-users` on realm `client-<slug>`. Agents are not these groups | `docs/architecture/identity-and-roles.md`; `docs/prd/human-role-ladder-prd.md` |
| What a spoke user may do | Request a production website publish from Pulse. Cannot approve it and cannot cancel it | `docs/runbooks/site-publish-roles.md` |
| Who becomes a principal | The verifier accepts a hub-admin group, or a tenant-realm token in `spoke-admins`. Any other human, including `spoke-users`, is refused: "human principal is in no hub-admin group". Spoke admin's only Control API scope is `secrets:write-value` for that tenant. Spoke admin is absent from `HUMAN_ROLES` and `CORE_APPROVAL_ROLES` | `services/control-api/src/oidc.js`; `services/control-api/src/scopes.js` |
| Axle MCP sign-in | Dynamic client registration is on for the hub realm only. Tenant realms stay closed. The edge exchanges against one issuer | `docs/architecture/identity-and-roles.md`; `docs/runbooks/axle-mcp-oauth.md` |
| MCP catalog | Decision tools and the hub runner, Planka, and Mattermost writes are a human hub-admin session bound to `hub`. A tenant binding is refused on those routes. `docs_read` of this tree is refused for a tenant-bound human | `services/mcp-axle/src/edge.js`; `docs/skills/hub-admin/README.md` |
| Tenant runners | `POST /api/tenants/:slug/runners` admits a tenant token for that slug, or the hub token. The route comment says hub personas never. The brief is enforced as principal kind `tenant` against `RUNNER_TENANT_REPOS`. Chart defaults are `tenantPaths: ["wiki/**"]` and `tenantOps: [write]`. Review is forced on | `services/control-api/src/app.js`; `services/control-api/src/runners.js`; `charts/axle-hub/values.yaml` `runners` |
| Hub file edits | Accepted separately. A hub-admin human session may open a draft on allowlisted repos, including workflow files, and may call `repos_pull_merge` on red and core. Implementation is open `brightwire-ai/axle#935`. That pull request does not add a spoke-user catalog | `docs/prd/hub-admin-permissions-prd.md` HP-D4; `brightwire-ai/axle#935` |
| Merge colours | Green: the spoke reviewer persona plus green checks, applied by the control plane, on tenant routine paths. Yellow (class `a`): the hub reviewer, and a hub agent may call `repos_pull_merge`. Red and core, including `.github/**`: the hub-admin human. Unlisted paths default to class `b`. `site/**` is not in `reviewer.tenantAutoMerge.paths` | `docs/prd/governance-policy-prd.md` §4.2; `your-org-fleet:policies/merge-classes.yaml`; `charts/axle-hub/values.yaml` `reviewer.tenantAutoMerge` |
| Dev site | A merge to `main` publishes the dev source. Production is a `site-publish` request. A spoke user may request it. A spoke admin of that spoke, or a hub admin, approves it | `docs/runbooks/site-module.md`; `docs/runbooks/site-publish-roles.md` |
| Handoff today | Spoke agents file Control API requests and read `outcome`. `hub_conversation` is a hub-admin brief. There is no `spoke-handoff` kind | `docs/skills/spoke/request-outcomes/SKILL.md`; `services/control-api/src/requests.js` `REQUEST_KINDS` |
| Channel authorship | Hub Mattermost writes from Axle MCP use the Hub Admin Assistant account and do not fall back to the caller's personal token. A Teams spoke posts hub-notice text that already says `via the assistant` | `docs/runbooks/axle-mcp-hub-mattermost.md`; `docs/runbooks/spoke-hub-agent.md` |
| Fleet-wide reads | Proposed for hub agents and the hub-admin assistant only, starting with Planka, one named tenant per call, audited. Not merged | `brightwire-ai/axle#908` |
| Budget | Spoke model spend is the tenant LiteLLM key. Human tags (`mm:`, `kc:`, `msteams:`) attribute to nobody. There is no per-user budget | `docs/prd/budget-control-plane.md`; `docs/runbooks/tenant-spend.md`; `services/control-api/src/spend.js` |
| Prior product draft | Spoke-user assistant PRD v0.2 and a plan, open since 2026-10-07. It predates the hub-admin permissions acceptance and the colour-gated merge | `brightwire-ai/axle#690` |

## 3. P0 preliminary research

### 3.1 Questions this PRD depends on

| # | Question | Answer (with source) | Status |
|---|---|---|---|
| Q1 | Can a local allow-list be the authority? | No. Identity, the tool catalog, and repo policy are server-side. A harness list is a copy. The hub-admin permissions PRD already accepted this for hub admins | `docs/prd/hub-admin-permissions-prd.md` HP-D6; `docs/architecture/axle-mcp.md` |
| Q2 | Does a spoke user have an Axle MCP session today? | No. The verifier refuses `spoke-users`. Dynamic client registration is hub-realm only | `services/control-api/src/oidc.js`; `docs/architecture/identity-and-roles.md` |
| Q3 | Can the assistant approve a publish by being helpful? | No. Approval reads the Keycloak group on the caller's token. `spoke-users` may request. `spoke-admins` of that realm may approve. Agents may request and cannot approve | `docs/runbooks/site-publish-roles.md` |
| Q4 | Where must a new deployment read the spoke path list? | Chart values hold the shape. Fleet values name the content repo. The hub-base pack does not hold runner policy | `charts/axle-hub/values.yaml` `runners`; `docs/prd/hub-admin-permissions-prd.md` HP-D1 |
| Q5 | Who merges a content-repo pull request? | Green stays the spoke reviewer persona and the control plane. Yellow stays a hub agent. Red and workflow files stay the hub-admin human. The spoke user's assistant is not a merger | `docs/prd/governance-policy-prd.md` §4.2; HP-D4; `services/control-api/src/repomerge.js` |
| Q6 | How should a post be authored? | Casey, 2026-10-04: a labeled identity on the user's behalf (`via assistant`), not true impersonation. The hub Mattermost edge and the Teams hub-notice line already follow that shape | Request of 2026-10-21; `docs/runbooks/axle-mcp-hub-mattermost.md`; `docs/runbooks/spoke-hub-agent.md` |
| Q7 | Does fleet-wide Planka read extend to a spoke user? | No. `brightwire-ai/axle#908` admits a hub-agent token with `planka:read`, or a hub-admin bound to `hub`. A spoke user reads that spoke only, once a spoke read exists | `brightwire-ai/axle#908` |

### 3.2 What was read

The plan, section 3.2, is the file list. This PRD adds no source the plan does not cite.

### 3.3 Exit

`plan_ok`. Casey accepted SUA-D1 through SUA-D12 on 2026-10-21 as written. Nothing in that acceptance is applied to a cluster.

## 4. Users and scenarios

A spoke user builds a change on their own laptop, on a model subscription they pay for. The local assistant reads the spoke skill, opens a draft pull request on that spoke's content repo through Axle MCP, and stops. The user says "finish and ship". The assistant files a Control API request and a Planka card on that spoke. The spoke agent, on the spoke's model budget, runs checks, fixes small issues, and merges when the colour is green. A yellow pull request is handed to a hub agent. A red pull request, including anything under `.github/**`, is handed to the hub admin. The result is written on the request, on the card, and into the Mattermost or Teams thread the user named, posted as `<name> (via assistant)`.

The same user asks for a page on the dev site. The draft may include `site/**`. Merging that pull request to `main` updates the dev site, so it waits for the spoke admin of that spoke until the spoke has opted `site/**` into the green list. Production still needs a `site-publish` request. The spoke user can file it. The spoke admin approves it. The stored approver is the spoke admin.

A designer iterates on layout and copy in the local session. Sketches and unused drafts stay on the laptop. The spoke receives the draft pull request or the card the user asked to file, and nothing else from the workspace.

A person who belongs to two spokes uses one assistant process and two sign-ins. Each tool call carries one token. A call that names the other spoke is refused.

A spoke admin's assistant is that spoke admin. It can approve that spoke's production publish and a dev-site merge. It cannot approve another spoke, and it cannot merge yellow or red.

A hub admin's assistant stays the hub-admin catalog from the hub-admin permissions PRD. This PRD does not widen it and does not shrink it.

## 5. Requirements

| # | Requirement | Priority | Acceptance |
|---|---|---|---|
| F1 | A spoke user, group `spoke-users` on realm `client-<slug>`, can sign in to Axle MCP as that person. The catalog is the spoke-user list in the plan, section 4.2 | must | G1. A token with no `spoke-users` and no `spoke-admins` group is refused |
| F2 | A spoke admin of that realm receives the spoke-user list plus that spoke's publish approve, cancel, and rollback, and the dev-site merge confirmation in SUA-D9 | must | G1. A spoke admin of another realm is refused |
| F3 | The spoke user can brief a draft pull request on the tenant runner path list. The slug comes from the token binding. `.github/**` is refused. `review: false` is refused | must | G3. The pull request is a draft. The Control API does not merge it |
| F4 | "Finish and ship" creates a Control API request and a Planka card on that spoke, assigned to the spoke agent. The assistant does not receive the spoke agent's token | must | G3, G4. The card and the request name the person |
| F5 | The spoke agent runs checks, may push small fixes on that draft, and then merges or escalates. Green uses the existing spoke reviewer and tenant auto-merge. Yellow is a hub-agent merge. Red and `.github/**` are a hub-admin human merge | must | G3. A spoke-user session cannot call `repos_pull_merge` |
| F6 | When the user names a Mattermost or Teams thread, the result is posted there by a labeled assistant identity. The body shows the person and the words `via assistant` | must | G4. A missing assistant credential posts nothing and returns an error |
| F7 | The chart holds the spoke policy shape. Fleet values name repos. A new tenant's content repo is registered with that shape. The client skill publishes the tool ids | must | G2, G6 |
| F8 | Each access token is bound to one spoke. The server uses that binding and ignores a slug in the arguments | must | G5 |
| N1 | Production publish, cancel, and rollback stay on the groups in the site-publish runbook. Agents still cannot approve | must | A spoke-user approve is refused. The audit approver is the human |
| N2 | Local model tokens are the user's subscription. They are not deducted from the spoke LiteLLM budget. Handoff turns after F4 use the spoke's existing tenant key and are tagged to the requester's Keycloak subject | must | A local session that never calls the handoff adds no tenant spend row. A handoff row is attributable |
| N3 | Audit uses `actorOf`: `human:<email> via <client>`. Prompt bodies, tokens, and secret values stay out of the audit | must | A runner create and a handoff each store that actor |
| N4 | The assistant does not upload the local workspace. Files enter the spoke as pull-request ops the user asked for, or as the text of a request or a post | must | A brief whose paths are outside the tenant policy is 403 before a job exists |
| N5 | Channel posts do not use the user's Mattermost or Teams credential. Impersonation stays available as a rejected option in SUA-D7 | must | The write token is the spoke assistant account. The user's personal token is not read |
| N6 | Spoke-user and spoke-admin sessions do not receive hub-admin skills, hub decision tools, fleet-wide Planka reads, or `repos_pull_merge` | must | Those tool names are absent from the spoke catalog. A direct call is 403 |
| X1 | Out of scope: changing HP-D1 through HP-D8, or merging `brightwire-ai/axle#935` | | The hub-admin catalog stays that PRD's |
| X2 | Out of scope: the fleet-wide spoke read proxy in `brightwire-ai/axle#908` | | SUA-D8 |
| X3 | Out of scope: a CI/CD deployment-protection check for an application repo. That question stays deferred from `brightwire-ai/axle#690` | | SUA-D12 |
| X4 | Out of scope: installing a harness allow-list from the chart, or writing a home-directory settings file | | F7 |
| X5 | Out of scope: a new per-user LiteLLM budget, a customer audit console, or a DLP product that inspects the local transcript | | N2. The chart flag in SUA-D11 is the enterprise control this increment specifies |
| X6 | Out of scope: merging this design's implementation, pinning a chart, or changing a live cluster | | This PRD is the review |

## 6. Decisions and alternatives

Locked by the request, and not reopened here: the assistant acts as the user; server-side authority; pull-request drafts; colour classes stay the ones already accepted; handoff through Control API requests and Planka; the thread holds the result; a skill ships the client list.

| Decision | Accepted 2026-10-21 | Alternatives rejected and why |
|---|---|---|
| SUA-D1 Who the assistant is | The signed-in person. Group `spoke-users` or `spoke-admins` on realm `client-<slug>` selects the catalog. Agents stay scoped service identities and never sit in those groups. The harness is not an identity | A shared "spoke assistant" service account would hide the person. Giving the session the spoke agent's tenant token would let a prompt act as the agent |
| SUA-D2 Where the grant lives | Chart `runners` values hold the spoke path shape. Fleet values name the content repo. The Keycloak group selects the MCP catalog. `docs/skills/spoke/client-setup/SKILL.md` publishes the tool ids a harness may copy. A new tenant receives the shape when its content repo is registered | A `settings.json` on one laptop, or a pack skill that only some gateways mount, does not arrive with the next tenant. The hub-admin permissions PRD already rejected that shape (HP-D1, HP-D6) |
| SUA-D3 The ceiling | The assistant can do what that user can do. A spoke user can request a production publish and cannot approve, cancel, or roll it back. A spoke admin of that spoke can. A hub admin's wider catalog stays the hub-admin session, inherited by role, and is not copied onto the spoke-user token | One catalog for "the assistant" would collapse the ladder. Letting the model choose a role inside a session would make the ceiling a prompt |
| SUA-D4 Where the tokens are spent | Building and drafting run on the user's own model subscription. The spoke LiteLLM budget starts when the user hands off. The spoke agent then uses the spoke's budgeted model, including an open-source model the spoke already runs | Routing the local drafting loop through the spoke key would spend the spoke budget on the user's premium model, which is the cost this workflow exists to avoid |
| SUA-D5 Drafts and merges | The person briefs `POST /api/tenants/:slug/runners` as themselves. The policy names principal kinds `tenant` and `human`, with the same paths, `draft: true`, and review on. `.github/**` is not in the shape. The spoke user's assistant has no merge tool. Green merges stay the spoke reviewer persona plus the control plane. Yellow stays a hub agent. Red and workflow files stay the hub-admin human (HP-D4) | A personal `git push` that bypasses the path list is a customer GitHub grant Axle does not revoke; the skill tells the assistant to use the runner. Offering `repos_pull_merge` to the spoke user would put green, yellow, and red behind one tool the user must not hold. Omitting `human` from `principals` makes that kind unrestricted (`policyFor`) |
| SUA-D6 Handoff | A new request kind `spoke-handoff`, filed by the person, plus a Planka card on that spoke's board. The spoke agent reads the request and the card. The result is stored on the request `outcome` and on the card. If the user named a thread, SUA-D7 posts the same result there | Reusing `support` would mix coding handoffs with help tickets. `hub_conversation` is a hub-admin tool and would send the brief through the hub. Handing the agent token to the laptop would break SUA-D1 |
| SUA-D7 Channel posts | Apply Casey's decision of 2026-10-04. Posts go out as a labeled spoke assistant identity, body prefixed with the person's name and `via assistant`. One assistant account per spoke, created at provision, disabled with that spoke. Mattermost and Teams both use it. A missing account fails closed | True impersonation (the user's own Mattermost token or Teams identity) makes a prompt injection look like the person typed it, stores a personal chat credential on the hub, and disagrees with the decision of 2026-10-04. A shared hub-wide bot collapses spokes into one account a spoke admin cannot disable alone. Posting as the spoke agent makes the agent the author of the user's aside |
| SUA-D8 Spoke boundary | One access token, one spoke, from that realm's issuer. Arguments do not carry a slug. A person with two spokes holds two sessions in one assistant process. Planka, chat, runners, and requests for any other spoke are refused. The fleet-wide read in `brightwire-ai/axle#908` stays hub-agent and hub-admin | A multi-spoke token, or a tool that accepts a slug, is a cross-tenant bug with a helpful name. Giving spoke users the #908 proxy would hand them every other customer's board |
| SUA-D9 Local context and the dev site | The laptop workspace stays on the laptop. The spoke receives the pull-request ops, the request, the card, and the posts the user asked for. Drafts may include `site/**`. A merge of `site/**` to `main` updates the dev site, so the approval of record is the spoke admin of that spoke until fleet values add `site/**` to that spoke's green list. Production remains `site-publish` | Uploading the workspace "for context" copies customer files into a runner the policy did not name. Treating `site/**` as green by default would publish the dev site on the spoke reviewer's approve, and the chart's auto-merge list does not include `site/**` today |
| SUA-D10 Audit and budget tags | Audit actor stays `human:<email> via <client>`. Handoff model calls are tagged `handoff:<keycloak-sub>` on the existing tenant key. Spend rollup attributes that tag to the requester. Human chat tags (`kc:`, `mm:`, `msteams:`) stay unattributed, as they are today. The email is not a spend tag | Putting the email in `end_user` leaks a mailbox into the spend log and does not match the id shape `spend.js` keeps. Attributing every `kc:` tag would mix ordinary chat into the handoff bucket. A new per-user budget is a different product (X5) |
| SUA-D11 Enterprise | No deploy, migrate, or restart credential is returned to the assistant or stored in the harness. The skill states that spoke text the assistant reads enters the user's model vendor under the user's contract. Chart flag `spokeAssistant.redactReads` defaults false; a fleet value may set it true so MCP reads return identifiers and titles. MFA for a tenant-realm human follows that realm. The hub `mfaRequired` check stays the hub-admin rule | A laptop deploy key is the side door `brightwire-ai/axle#690` already rejected. Forcing hub OTP onto a customer IdP that has already authenticated the user blocks sign-in without adding a second factor the customer chose. Building a DLP scanner in this increment delays the permission work |
| SUA-D12 Prior draft and the deferred gate | This PRD supersedes `brightwire-ai/axle#690` for product decisions. That pull request stays open until Casey closes it. Its CI/CD production-environment check for a customer application repo is deferred, not rejected | Editing #690 in place would mix a 2026-10-07 baseline with the colour classes and HP-D4. Folding the CI/CD gate into the first release blocks content-repo drafts on a mechanism #690 left open |

## 7. Risks and guardrails

A spoke-user session that can brief a runner can open a pull request on every path the policy lists. The guard is the path list, draft, review on, and no merge tool. `.github/**` is outside the list, and a test fails if the chart shape adds it.

`policyFor` treats a missing principal as unrestricted. The tenant entry has to name `tenant` and `human` (SUA-D5). Naming only `tenant` and then calling the checker as `human` would accept the brief with no path check.

A merge of `site/**` to `main` updates the dev site for everyone who can sign in to that spoke. SUA-D9 keeps a spoke-admin approval on that merge until the spoke opts the path into green. Production stays a separate `site-publish`.

Labeled posts can still be wrong, rude, or prompted. They cannot appear as the user's own typed message. The account is per spoke so a spoke admin can disable it. The user's personal chat token is not a fallback.

Spoke text in a local model leaves Axle under the user's vendor contract. SUA-D11 says so in the skill and gives enterprise IT a fleet flag. The flag defaults off so a spoke that wants the assistant to draft from the wiki can do that.

Accepting this PRD changes no cluster, no realm, and no fleet file.

## 8. Rollout and verification

Phases follow the plan, section 5. The first live proof is the canary spoke. No chart pin and no fleet merge is part of accepting this PRD.

| Phase | Proves | Approves |
|---|---|---|
| This pull request | The decision list and the client skill are readable | Casey |
| 1. Sign-in and ceiling | A canary spoke user files `site-publish` and is refused on approve. A spoke admin of that spoke can approve. A user of another spoke is refused | Reviewer on the class of that change. `services/control-api/src/oidc.js` and `scopes.js` are class core in `policies/merge-classes.yaml` |
| 2. Draft pull request | A spoke-user brief opens a draft on the canary content repo inside the path list. A workflow path is 403. The skill's tool list matches the catalog | Same class as the runner change. The skill page is class `a` |
| 3. Finish and ship | A handoff request and a Planka card reach the canary spoke agent. A green draft merges through the existing auto-merge path. A yellow draft escalates. The result is on the request and the card | Reviewer, then a canary proof |
| 4. Labeled posts | A named thread receives `<name> (via assistant)` from the spoke assistant account. Impersonation is not configured. A spoke with no account fails closed | Spoke admin of the canary, then a fleet value |
| 5. Dev site and enterprise flag | A `site/**` draft waits for the spoke admin. Production still needs `site-publish`. `spokeAssistant.redactReads: true` returns titles only | Spoke admin for the dev-site merge. Fleet value for the flag |

Rollback of a later implementation is reverting that pull request. Drafts stay drafts. Queued handoffs stay requests a person can close. The labeled account is disabled with the spoke flag.

## 9. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | USD 450 agent spend, about 4 hub-admin hours and 2 spoke-admin hours on the canary | Plan section 7. Identity, catalog, tenant runner, handoff, two chat channels, one canary proof | 1.5 x (USD 675) |
| Run cost | USD 0 / month of new platform cost | No new service. Handoff turns use the spoke's existing LiteLLM key. Local drafting is the user's subscription | USD 0 |
| Cost avoided | Premium-model drafting charged to the spoke key, and per-laptop allow-lists that drift | SUA-D4 and SUA-D2 | |

## 10. Open questions for a human

None. SUA-D1 through SUA-D12 were accepted on 2026-10-21 as written. SUA-D7 includes Casey's posting decision of 2026-10-04. This pull request does not merge itself, and accepting the list does not change a cluster, does not merge `brightwire-ai/axle#690`, and does not merge an implementation.

## 11. Sources

- `brightwire-ai/axle:docs/plan/spoke-user-assistant-plan.md` — how, file citations, rollout
- `brightwire-ai/axle:docs/prd/hub-admin-permissions-prd.md` — HP-D1 through HP-D8, accepted `brightwire-ai/axle#934`
- `brightwire-ai/axle:docs/plan/hub-admin-permissions-plan.md` — chart shape, `policyFor`, client list
- `brightwire-ai/axle:docs/prd/human-role-ladder-prd.md` — five names; agents are not rungs
- `brightwire-ai/axle:docs/architecture/identity-and-roles.md` — groups, realms, dynamic client registration
- `brightwire-ai/axle:docs/runbooks/site-publish-roles.md` — request versus approve
- `brightwire-ai/axle:docs/prd/governance-policy-prd.md` — §4.2 colours
- `brightwire-ai/axle:docs/plan/merge-classes-plan.md` — class `a`, `b`, and core
- `your-org-fleet:policies/merge-classes.yaml` — live globs, read 2026-10-21
- `brightwire-ai/axle#935` — open. Hub-admin catalog and class-gated merge. No spoke-user catalog
- `brightwire-ai/axle#693` — open. Hub-to-spoke communication. Hub admins and hub agents inherit spoke reach. Agents have no admin role
- `brightwire-ai/axle#908` — open. Fleet-wide Planka reads for hub agents and the hub-admin assistant
- `brightwire-ai/axle#690` — open prior draft this PRD supersedes for product decisions (SUA-D12)
- `brightwire-ai/axle:docs/runbooks/axle-mcp-hub-mattermost.md` — labeled Hub Admin Assistant account
- `brightwire-ai/axle:docs/runbooks/spoke-hub-agent.md` — Teams note already says `via the assistant`
- `brightwire-ai/axle:docs/runbooks/site-module.md` — dev source on `main`, production via `site-publish`
- `brightwire-ai/axle:docs/skills/hub-admin/README.md` — `docs_read`, tenant-bound human is 403
- `brightwire-ai/axle:docs/skills/hub-admin/premium-model-use/SKILL.md` — premium session hands implementation off
- `brightwire-ai/axle:docs/prd/budget-control-plane.md` — tenant key, no per-user budget
- `brightwire-ai/axle:docs/runbooks/tenant-spend.md` — human tags attribute to nobody
- `brightwire-ai/axle:services/control-api/src/oidc.js` — who becomes a human principal
- `brightwire-ai/axle:services/control-api/src/scopes.js` — `HUMAN_ROLES`, `SPOKE_ADMIN_SCOPES`
- `brightwire-ai/axle:services/control-api/src/auth.js` — `requireTenantScope`, `actorOf`
- `brightwire-ai/axle:services/control-api/src/runners.js` — tenant briefs, `policyFor`
- `brightwire-ai/axle:services/control-api/src/app.js` — tenant runner route
- `brightwire-ai/axle:services/control-api/src/requests.js` — `REQUEST_KINDS`
- `brightwire-ai/axle:services/control-api/src/spend.js` — attribution
- `brightwire-ai/axle:charts/axle-hub/values.yaml` — `runners.tenantPaths`, `reviewer.tenantAutoMerge`
- Casey, 2026-10-04, as stated in the request of 2026-10-21 — labeled channel identity, not impersonation
- Request of 2026-10-21 — local subscription, finish and ship, colours, multi-spoke, dev site, server-side grant
- Casey, 2026-10-21, on `brightwire-ai/axle#936` — SUA-D1 through SUA-D12 accepted as written

## 12. Changelog

- 2026-10-21 — v0.1 draft for Casey's review. Docs and the client skill only. No cluster change. `brightwire-ai/axle#936`
- 2026-10-21 — v0.2. Casey accepted SUA-D1 through SUA-D12 as written. Docs only. No cluster change.
