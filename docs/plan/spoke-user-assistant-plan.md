# Spoke-user assistant: implementation plan

| Field | Value |
|---|---|
| Status | accepted 2026-10-21 by Casey on the plan PR. SUA-D1 through SUA-D12 accepted as written |
| Author | Cursor, for Casey's review, 2026-10-21 |
| Reviewer(s) | Reviewer seat on `docs/**`. Casey marks the pull request ready |
| PRD | [spoke-user-assistant-prd.md](../prd/spoke-user-assistant-prd.md) |
| Date | 2026-10-21 |
| Cost estimate | dev: USD 450 agent spend, cap USD 675, about 4 hub-admin hours · run: USD 0 / month of new platform cost (section 7) |

## 1. Summary

A spoke user's local assistant signs in to Axle MCP as that user and receives only that user's tools. The user drafts on their own model subscription, opens a draft pull request on the spoke content repo through the tenant runner policy, and hands off with "finish and ship". The handoff is a Control API request and a Planka card. The spoke agent, on the spoke's budget, checks the work, fixes small issues, and merges a green pull request or escalates yellow to a hub agent and red, including workflow files, to the hub admin. Channel posts use a labeled `via assistant` identity. The grant lives in chart values, fleet values, the Keycloak group, and a skill in this repository.

This plan does not restate the [hub-admin permissions plan](hub-admin-permissions-plan.md), the [fleet operations guide](../operations/fleet-operations-guide.md), or the [Axle MCP architecture](../architecture/axle-mcp.md). It does not implement them.

## 2. Current state (verified)

Read 2026-10-21 on `main` `f41a5ce`, on `your-org-fleet` `policies/merge-classes.yaml` at `main`, and on the open pull requests cited below.

| Area | Today | Source |
|---|---|---|
| Verifier | One `mfaRequired` flag covers every human. A tenant-realm token in `spoke-admins` becomes role `spoke-admin` with `SPOKE_ADMIN_SCOPES`. Everyone else with no hub-admin group is forbidden, including `spoke-users` | `services/control-api/src/oidc.js` |
| Human scopes | `HUMAN_ROLES` is `hub-admin` only. `CORE_APPROVAL_ROLES` is `hub-admin` only. The comment says a customer staff token must not become a Control API human principal | `services/control-api/src/scopes.js` |
| Binding | `requireHumanBinding` lets a tenant-bound human act only on that slug. `requireTenantScope` admits the hub token and the matching tenant token. A human is 403 on the tenant runner route | `services/control-api/src/auth.js`; `services/control-api/src/app.js` |
| Actor | `human:<email> via <client>` | `services/control-api/src/auth.js` `actorOf` |
| Edge | `isHubAdminSession` requires role `hub-admin`, kind human, binding `hub`. Hub Planka, Hub Mattermost, hub runners, and request decisions use that session. `runners_create` posts to `/api/hub/runners` and rejects a `slug` argument | `services/mcp-axle/src/edge.js`; `services/mcp-axle/test/edge.test.js` |
| Sign-in | Hub realm dynamic client registration only. Clients the hub runner edge already accepts include `claude-code`, `codex`, `cursor`, and `mcp-axle` | `docs/architecture/identity-and-roles.md`; `docs/prd/hub-admin-permissions-prd.md` |
| Tenant runner policy | `validateTenantRunnerInput` forces `principalKind: 'tenant'` and `review: true`. `policyFor` returns null when the kind is absent, and `enforceRepoPolicy` then accepts the task. Default principals are `hub`, `hub-agent`, and `tenant`. `human` is a known kind and is not in that default | `services/control-api/src/runners.js` `POLICY_PRINCIPALS`, `policyFor`, `validateTenantRunnerInput` |
| Chart | `runners.tenantPaths` is `wiki/**`. `tenantOps` is `write`. `tenantContentRepos` is empty in the chart. `reviewer.tenantAutoMerge.paths` is `wiki/**`, `datasets/**`, `dashboards/**`, `content/**` | `charts/axle-hub/values.yaml` |
| Classes | `policies/merge-classes.yaml` version 1. Unlisted paths default to `b`. `.github/**` is core on axle, fleet, packs, and axle-docs. Tenant content repos are not rows in that file; their green paths are the tenant auto-merge list | `your-org-fleet:policies/merge-classes.yaml`; `docs/plan/merge-classes-plan.md` §3.5 |
| Hub-admin catalog | Accepted in the earlier hub-admin permissions docs PR. The open hub-admin catalog PR advertises hub repo writes, hub runners, and `repos_pull_merge` to a hub-admin human, and refuses class `b` and `core` for a hub agent. Spoke admin, spoke user, and tenant stay without that tool. Not merged. This plan does not depend on merging it | `docs/prd/hub-admin-permissions-prd.md` HP-D4; open hub-admin catalog PR |
| Requests | Kinds include `site-publish` and `support`. There is no handoff kind. Create on a tenant route uses `requireTenantOrScope` with `requests:create`. Spoke agents hold no scopes; they call as the tenant token | `services/control-api/src/requests.js`; `services/control-api/src/app.js` |
| Docs skills | Loaded with `docs_list` / `docs_read`. A tenant-bound human receives 403 on that hub route. Spoke skills that exist today are `docs/skills/spoke/request-outcomes/SKILL.md` | `docs/skills/hub-admin/README.md` |
| Authorship | Hub Mattermost MCP writes use `HUB_MATTERMOST_ASSISTANT_TOKEN` and fail closed when it is missing. Teams hub notices already include the words `via the assistant` | `docs/runbooks/axle-mcp-hub-mattermost.md`; `docs/runbooks/spoke-hub-agent.md` |
| Spend | Tenant key alias `tenant-<slug>`. Tags `kc:`, `mm:`, and `msteams:` attribute to nobody. No per-user budget | `services/control-api/src/spend.js`; `docs/runbooks/tenant-spend.md` |
| Fleet reads | Option (c), a Control API proxy, is proposed for hub callers. The 2026-10-08 hub Planka policy stays pinned to tenant `hub` | open fleet hub read plan PR |
| Prior draft | Five phases, USD 450, open questions on the CI/CD gate. Baseline `eb52405` (2026-10-06). Superseded for decisions by the PRD, SUA-D12 | prior spoke-user assistant draft PR |

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| Q1 | Is the spoke user a principal? | Otherwise there is no session to gate | Refused today. Phase 1 adds the group next to the existing `spoke-admins` branch, with an empty scope list | answered |
| Q2 | Does the tenant runner route already accept a human? | The draft has to be that person's | No. `requireTenantScope` does not. Phase 2 admits a human bound to that slug | answered |
| Q3 | What happens if the policy omits `human`? | A missed kind is unrestricted | `policyFor` returns null and `enforceRepoPolicy` returns the task unchanged | answered |
| Q4 | Does the open hub-admin catalog PR define the spoke catalog? | The request pointed at the open role catalog | It defines the hub-admin human catalog and the class gate. Spoke user and spoke admin are unchanged by that diff | answered |
| Q5 | Which request kind should carry the handoff? | So finish-and-ship is not a new side channel | A new kind. `support` and `hub_conversation` are the wrong actors | answered |
| Q6 | Where does a labeled post already exist? | So phase 4 copies a pattern | Hub Mattermost assistant account, and the Teams hub-notice line | answered |
| Q7 | Does one `mfaRequired` cover tenant realms? | A customer IdP must not inherit the hub OTP rule by accident | The flag is on the verifier, not per realm. Phase 1 keeps hub MFA on hub-admin and treats a tenant-realm human as already authenticated by that realm | answered |

### 3.2 What was read

- `brightwire-ai/axle:docs/templates/prd-template.md` and `docs/templates/plan-template.md` — required sections.
- `brightwire-ai/axle:docs/prd/hub-admin-permissions-prd.md` and `docs/plan/hub-admin-permissions-plan.md` — decision format, chart versus fleet, `policyFor`, client skill. Accepted in an earlier axle PR.
- `brightwire-ai/axle:docs/prd/human-role-ladder-prd.md` — spoke user, spoke admin, agents.
- `brightwire-ai/axle:docs/architecture/identity-and-roles.md` and `docs/architecture/axle-mcp.md` — groups, service identities, edge.
- `brightwire-ai/axle:docs/runbooks/site-publish-roles.md` and `docs/runbooks/site-module.md` — request, approve, dev versus production.
- `brightwire-ai/axle:docs/prd/governance-policy-prd.md` §4.2 and `docs/plan/merge-classes-plan.md` §3 — colours and classes.
- `your-org-fleet:policies/merge-classes.yaml` — live globs on 2026-10-21.
- open hub-admin catalog PR — Read the pull request body and the file list.
- open hub-to-spoke PRD PR — Inheritance, agents are not admins.
- open spoke-wide Planka read plan PR — Hub callers only.
- prior spoke-user assistant draft and plan PR.
- `brightwire-ai/axle:docs/runbooks/axle-mcp-hub-mattermost.md` and `docs/runbooks/spoke-hub-agent.md` — authorship.
- `brightwire-ai/axle:docs/runbooks/axle-mcp-oauth.md` — hub-realm registration.
- `brightwire-ai/axle:docs/skills/hub-admin/README.md` and `docs/skills/hub-admin/premium-model-use/SKILL.md` — how a skill ships, and the premium handoff habit.
- `brightwire-ai/axle:docs/skills/spoke/request-outcomes/SKILL.md` — how a spoke agent reads a request.
- `brightwire-ai/axle:docs/prd/budget-control-plane.md` and `docs/runbooks/tenant-spend.md` — tenant key, human tags.
- `brightwire-ai/axle:services/control-api/src/oidc.js`, `scopes.js`, `auth.js`, `app.js`, `runners.js`, `requests.js`, `spend.js`, `repomerge.js` — the blocks in section 2.
- `brightwire-ai/axle:services/mcp-axle/src/edge.js` — hub-admin session.
- `brightwire-ai/axle:charts/axle-hub/values.yaml` — tenant paths and auto-merge paths.
- Request of 2026-10-21 — local subscription, finish and ship, colours, labeled posts, multi-spoke, server-side grant. Casey's 2026-10-04 posting decision is taken from that request.

### 3.3 Findings that change the plan

- Section 4.2 gives spoke users an empty scope list and a dedicated catalog. It does not add them to `HUMAN_ROLES` or `CORE_APPROVAL_ROLES`.
- Section 4.3 names both `tenant` and `human` on the tenant path policy so a human brief stays path-bound.
- Section 4.5 uses a new request kind and a card. It does not reuse `hub_conversation`.
- Section 4.1 keeps the hub `mfaRequired` flag off the tenant-realm branch.
- Section 5 does not wait on the open hub-admin catalog PR or the open spoke-wide Planka read plan PR.

### 3.4 Exit

`plan_ok`. Casey accepted SUA-D1 through SUA-D12 on 2026-10-21 as written. The code cards are unblocked and are not this pull request.

## 4. Target design

```mermaid
flowchart LR
  person["Spoke user in Keycloak"] --> mcp["Axle MCP spoke catalog"]
  mcp --> runners["POST /api/tenants/:slug/runners"]
  mcp --> handoff["Request spoke-handoff plus Planka card"]
  runners --> draft["Draft pull request on the content repo"]
  handoff --> agent["Spoke agent on the tenant model budget"]
  agent --> green["Green: spoke reviewer and control plane"]
  agent --> yellow["Yellow: hub agent"]
  agent --> red["Red and workflows: hub admin"]
  handoff --> thread["Labeled post via assistant"]
```

The local model is outside this picture. It never receives a spoke credential. The spoke agent never receives the user's harness token.

### 4.1 Sign-in

The realm bootstrap already creates `spoke-users` and `spoke-admins` on each tenant realm. Phase 1 opens dynamic client registration for the Axle MCP public client on tenant realms, the same way the hub realm already does, and adds the tenant issuer to the edge's exchange list and the verifier's realm map. The exchanged token keeps `sub` and the audience `control-api`. The edge does not forward the caller's token.

A tenant-realm access token whose groups include `spoke-users` becomes `kind: human`, `role: spoke-user`, `binding: tenant:<slug>`, `scopes: []`, `coreApproval: false`. `spoke-admins` stays `spoke-admin` and keeps `SPOKE_ADMIN_SCOPES` only. A service-account username is still not a person. A token in neither group is refused.

Hub `mfaRequired` continues to apply to hub-admin. A tenant-realm human is not refused for lacking the hub OTP `amr`. When the fleet enables MFA on that realm, the realm enforces it before the token is issued.

### 4.2 Role catalog

Advertised tools, after the phase that adds them. Until that phase the names exist only in the skill, and the server does not advertise them.

| Tool | Spoke user | Spoke admin of that spoke | Spoke agent | Hub agent | Hub-admin human |
|---|---|---|---|---|---|
| Spoke skill `docs_read` / `docs_list` under `docs/skills/spoke/**` | yes | yes | yes, as today through the gateway | yes, as today | yes, as today |
| Hub-admin skill tree and hub decision tools | no | no | no | no | yes, unchanged |
| `site-publish` request | yes | yes | yes, as today | no on the spoke catalog | yes, as today |
| Approve, cancel, rollback that spoke's publish | no | yes | no | no | yes, as today |
| `spoke_runner_create` | yes | yes | the existing tenant route | no | hub route, unchanged |
| `spoke_handoff` | yes | yes | reads the request | reads an escalation | reads an escalation |
| `repos_pull_merge` | no | no | no. Green is the reviewer plus auto-merge | yellow / class `a` only | red and core, HP-D4, when the hub-admin catalog PR has merged |
| Fleet-wide Planka (open spoke-wide Planka read plan) | no | no | no | proposed, not this plan | proposed, not this plan |
| Mattermost or Teams write | labeled account only | labeled account only | the agent's own channel identity | the hub paths | the hub assistant account |

`spoke_runner_create` takes no `slug`. The binding supplies it. `runners_create` stays the hub-admin tool and continues to reject a slug.

Spoke-admin approve stays the Pulse and site-publish path. It is not `requests_approve`, which requires `coreApproval`.

### 4.3 Runner shape

`charts/axle-hub/values.yaml` gains `runners.spokePolicyDefaults`, with no `owner/repo` keys:

| Field | Value |
|---|---|
| `paths` | `wiki/**`, `datasets/**`, `dashboards/**`, `content/**`, `site/**` |
| `ops` | `write`, `replace`. `fetch` stays opt-in |
| `principals` | `tenant` and `human` |
| `draft` | `true` |
| `readyPaths` | absent |
| excluded | `.github/**` and any workflow glob. A chart test fails if one appears |

Empty `tenantContentRepos` stays the chart default. Fleet `spokes/<slug>/` names the repo. Site provision copies the shape onto that repo the same way hub policy defaults are copied for hub principals. A new spoke then has:

| Caller | Route | Policy |
|---|---|---|
| Spoke user or spoke admin | `POST /api/tenants/:slug/runners` | The spoke shape. Principal kind `human`. Draft and review forced. Binding must be `tenant:<slug>` |
| Spoke agent | the same route | The same paths. Principal kind `tenant`. Unchanged review |
| Hub admin or hub agent | hub routes | The hub shape from the hub-admin permissions plan. Workflow globs stay there, not here |

`validateTenantRunnerInput` passes `human` only for that human principal. The synthetic repo policy includes both principals. A brief with `review: false` is stored as review on.

Green auto-merge paths do not gain `site/**` in the chart default (SUA-D9). A spoke opts in with a fleet value. Until then a `site/**` pull request is not auto-merged. The spoke admin of that spoke is the approval of record for merging it to `main`, because that merge updates the dev site. The control plane applies the merge after that approval. Production is still `site-publish`.

### 4.4 Finish and ship

`REQUEST_KINDS` gains `spoke-handoff`. The person files it through `spoke_handoff`. Payload holds the pull-request URL, the spoke slug from the binding, an optional thread reference, and a short instruction. The body is capped the way other request summaries are capped. The local transcript is not a field.

The Control API creates a card on that spoke's Planka board with the tenant's existing server credential, audited as the person. It does not put a personal Planka key or the tenant API key on the MCP response. The spoke agent learns the work from `tenants_requests` and from the card, which is how spoke agents already read outcomes.

The spoke agent may push small fixes onto the same draft, inside the same path list. It then:

| Colour | What the agent does |
|---|---|
| Green | Waits for the spoke reviewer persona and green checks. Tenant auto-merge applies. The agent does not call `repos_pull_merge` |
| Yellow | Files the escalation for a hub agent. Class `a` in `policies/merge-classes.yaml` |
| Red, including `.github/**` and core | Files the escalation for the hub admin. The spoke agent does not merge it |

The result is written to the request `outcome` and to the card. Phase 4 posts that result to the named thread.

### 4.5 Labeled posts

Each spoke that enables the assistant gets one assistant account, Mattermost or Teams, provisioned with the spoke. The chart holds the flag and the secret name. Fleet values turn it on. The write fails closed when the secret is absent, and it does not fall back to a user token, a persona token, or the Hub Admin Assistant token.

The body starts with `<display name> (via assistant):` and then the result. The display name comes from the Keycloak token's name claim, or the email when the name is empty. The account's own name is the assistant, so the transcript shows both.

Impersonation, a personal token or a Teams identity that appears as the user with no label, is the option SUA-D7 rejects. The trade is in the PRD. This plan does not add a secret for it.

### 4.6 Skill

`docs/skills/spoke/client-setup/SKILL.md` ships in this pull request. It is a `docs_read` page. It is not an OpenClaw pack skill and not a file under a home directory. Customer tenants inherit it with the platform checkout.

Phase 1 allows a spoke-user and spoke-admin session to `docs_read` and `docs_list` under `docs/skills/spoke/**` only. The hub-admin tree stays 403 for those sessions. Until phase 1, a hub admin can read the page on the existing hub route, and a spoke user cannot.

### 4.7 Budget tag

Handoff turns that run on the spoke gateway keep the tenant key `tenant-<slug>`. They add the tag `handoff:<sub>`, where `sub` is the Keycloak subject. `spend.js` attributes that tag on the tenant rollup and continues to attribute `kc:`, `mm:`, and `msteams:` to nobody. The email stays on the audit actor string and off the spend tag.

Local harness spend is not metered. The skill says so.

### 4.8 Enterprise flag

`spokeAssistant.redactReads` is a chart boolean, default false. Fleet may set it true for a spoke. When true, spoke MCP reads return identifiers and titles and omit bodies. The skill states the default: a body the assistant reads is sent to the user's model vendor under the user's contract.

No route returns a deploy credential, a runner token, or a chat token to the client.

## 5. Work breakdown

| # | Unit | Owner | Depends on | Definition of done | Spoke check | Estimate |
|---|---|---|---|---|---|---|
| 0 | This PRD, this plan, and the client skill | Casey | this pull request | Done 2026-10-21. SUA-D1 through SUA-D12 accepted as written | none: docs | done in this pull request |
| 1 | Tenant-realm sign-in and spoke-user principal | Engineering runner | 0 accepted | A `spoke-users` token verifies. A `spoke-admins` token still has only `SPOKE_ADMIN_SCOPES`. A service account is refused. Hub MFA still applies to hub-admin and not to the tenant branch. Dynamic registration on the tenant realm is covered by the realm-bootstrap test | none: the proof is unit 2's canary sign-in. Identity code is class core | 1.5 days |
| 2 | Spoke catalog and the publish ceiling | Engineering runner | 1 | `toolCatalog` shows section 4.2 for a spoke user and a spoke admin. Approve is refused for the spoke user and allowed for that spoke's admin. Another spoke's admin is refused. Hub tools stay absent | canary: spoke user files `site-publish`; approve is refused; spoke admin approves a no-op or withdraws | 1 day |
| 3 | `runners.spokePolicyDefaults` and human tenant briefs | Engineering runner | 0 accepted | Chart tests render the shape with no repo name and no `.github/**`. A human bound to the slug can brief a draft. A human bound elsewhere is 403. An unbound kind is not unrestricted. A workflow path is 403. The spoke agent path still works | canary: one draft pull request on `wiki/**` from a spoke-user client. It stays a draft | 1.5 days |
| 4 | `spoke-handoff` and the card | Engineering runner | 2, 3 | Kind accepted. Card created on that spoke. Response contains no API key. Spoke agent reads `outcome`. A green fixture merges only through auto-merge. Yellow and red fixtures do not merge | canary: "finish and ship" on the unit 3 draft. The card and the request show the result | 2 days |
| 5 | Labeled Mattermost and Teams posts | Engineering runner | 4 | Body starts with the name and `via assistant`. Missing secret is 403 and posts nothing. No personal token is loaded. One flag disables the account for that spoke | canary: one post in a test channel. Author is the assistant account | 2 days |
| 6 | Spend tag and redact flag | Engineering runner | 4 | A handoff row with `handoff:<sub>` appears under the tenant. A `kc:` row still attributes to nobody. `redactReads: true` omits bodies | none: unit tests, then a fleet value on canary if the flag is tried | 0.5 day |
| 7 | Canary proof and the skill list check | Hub admin with the canary spoke admin | 2–5 | The published tool list matches `toolCatalog`. One full draft, handoff, and labeled post. No home-directory file was required | canary, as above | 2 hours |

### 5.1 Rollout order

1. Casey accepted SUA-D1 through SUA-D12 on 2026-10-21 as written. This pull request still changes no cluster.
2. Units 1–3. `oidc.js` and `scopes.js` are class core. A human merges those. Chart and image pins wait for a human promote.
3. Unit 4 on the canary content repo. The pull request stays a draft until the colour says it can merge.
4. Unit 5 after the canary spoke admin has seen a test post.
5. Unit 6 with the flag default false.
6. A second tenant only after the canary proof. It receives the chart shape. It does not receive a copy of a laptop file.

Rollback is reverting the platform pull request and the fleet flag. Open drafts remain drafts. Open handoffs remain requests.

## 6. Verification and acceptance

A reviewer of the implementation opens:

1. Verifier tests: `spoke-users` principal, `spoke-admins` unchanged, service account refused, hub-admin MFA unchanged, tenant-realm human not subject to hub OTP.
2. Catalog tests: section 4.2, including the absence of `repos_pull_merge`, hub decision tools, and any slug argument on `spoke_runner_create`.
3. Runner tests: missing allowlist 403, wrong binding 403, workflow path 403, `review: false` stored as true, `human` and `tenant` both path-bound, chart shape has no repo name.
4. Handoff tests: kind validated, card id returned, no secret in the body, green path still classified by `tenantAutoMerge`, `site/**` not green unless the fixture opts in.
5. Post tests: labeled prefix, fail closed, no user-token fallback.
6. Spend test: `handoff:<sub>` attributed, `kc:` still unattributed.
7. The canary pull request URL, its draft flag, the request id, the card id, and the audit actor.
8. A `docs_read` of the skill whose tool list matches the catalog.

Casey accepted SUA-D1 through SUA-D12 on 2026-10-21. This docs pull request still needs a reviewer on `docs/**`. It needs no spoke check.

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | USD 450, about 8 agent-days, about 4 hub-admin hours and 2 spoke-admin hours | Units 1–6. Unit 1 is class core. Units 4 and 5 are the largest | 1.5 x, USD 675 |
| Run cost | USD 0 / month of new platform cost | No new deployment. Handoff tokens are the existing tenant key. Local tokens are the user's subscription | USD 0 |
| Cost avoided | Spoke budget spent on a premium local model, and one-off laptop allow-lists | SUA-D2 and SUA-D4 | |

The open spoke-wide Planka read plan, if built, has its own estimate. It is not in this cap.

## 8. Risks, rollback and decisions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| A human brief is unrestricted because `human` was omitted | high / high if the entry is wrong | The shape names `tenant` and `human`. A test fails if either is missing |
| A spoke user merges, or approves a publish | medium / high | Those tools are absent. Approve tests refuse `spoke-users`. Revert the catalog |
| A workflow file is edited from the spoke shape | low / high | The shape excludes `.github/**`. The chart test fails closed. Hub workflow edits stay on the hub policy |
| `site/**` merged to `main` updates the dev site | medium / medium | SUA-D9. Spoke-admin approval until the spoke opts the path into green |
| A post appears as the user | low / high | SUA-D7. No user-token fallback. Revert the write path; drafts and requests remain |
| Cross-spoke call | medium / high | Slug comes from the binding. A second argument is rejected. Tests use two realms |
| Hub OTP blocks every customer | medium / high | Phase 1 splits the MFA check. Revert that branch and tenant sign-in stops, hub sign-in stays |
| Catalog and skill list drift | medium / low | Unit 7 compares them. The skill says the catalog wins |
| Customer text in a third-party model | high / medium, accepted by the user when they use a local model | Skill warning. Optional `redactReads` |

Decisions, accepted 2026-10-21 on the plan PR as written. Full text is the PRD, section 6.

| ID | Decision | Accepted |
|---|---|---|
| SUA-D1 | The assistant is the Keycloak person. Agents stay service identities | 2026-10-21, as written |
| SUA-D2 | Chart shape, fleet repo names, MCP catalog from the group, skill as a copy | 2026-10-21, as written |
| SUA-D3 | Never above that user. Request versus approve is the proof | 2026-10-21, as written |
| SUA-D4 | Local subscription until handoff. Spoke budget after | 2026-10-21, as written |
| SUA-D5 | Tenant runner draft as `human` and `tenant`. Colours unchanged. No spoke-user merge tool. No workflow glob | 2026-10-21, as written |
| SUA-D6 | `spoke-handoff` plus a Planka card. The thread holds the result | 2026-10-21, as written |
| SUA-D7 | Labeled `via assistant` account per spoke. Impersonation rejected. The posting choice was recorded on 2026-10-04 | 2026-10-21, as written |
| SUA-D8 | One token, one spoke. No fleet-wide Planka read | 2026-10-21, as written |
| SUA-D9 | Local workspace stays local. `site/**` merge needs the spoke admin until opted into green | 2026-10-21, as written |
| SUA-D10 | Audit actor `human:<email> via <client>`. Spend tag `handoff:<sub>` | 2026-10-21, as written |
| SUA-D11 | No laptop deploy credentials. Skill warning. `redactReads` default false. MFA follows the realm | 2026-10-21, as written |
| SUA-D12 | Supersedes the prior spoke-user assistant draft for product decisions. CI/CD app gate deferred | 2026-10-21, as written |

## 9. Sources

- `brightwire-ai/axle:docs/prd/spoke-user-assistant-prd.md` — what and why
- `brightwire-ai/axle:docs/prd/hub-admin-permissions-prd.md` — HP-D1–HP-D8
- `brightwire-ai/axle:docs/plan/hub-admin-permissions-plan.md` — shape, catalog, skill
- earlier axle PR — hub-admin permissions docs, merged 2026-10-21
- open axle PR — hub-admin catalog implementation
- open axle PR — hub-to-spoke communication PRD
- open axle PR — fleet hub read plan
- prior draft PR — superseded for decisions by SUA-D12
- `brightwire-ai/axle:docs/prd/human-role-ladder-prd.md` — ladder
- `brightwire-ai/axle:docs/prd/governance-policy-prd.md` — colours
- `brightwire-ai/axle:docs/plan/merge-classes-plan.md` — classes
- `your-org-fleet:policies/merge-classes.yaml` — live policy
- `brightwire-ai/axle:docs/architecture/identity-and-roles.md` — realms and groups
- `brightwire-ai/axle:docs/architecture/axle-mcp.md` — edge
- `brightwire-ai/axle:docs/runbooks/site-publish-roles.md` — publish roles
- `brightwire-ai/axle:docs/runbooks/site-module.md` — dev and production
- `brightwire-ai/axle:docs/runbooks/axle-mcp-hub-mattermost.md` — assistant account
- `brightwire-ai/axle:docs/runbooks/spoke-hub-agent.md` — Teams `via the assistant`
- `brightwire-ai/axle:docs/runbooks/axle-mcp-oauth.md` — registration
- `brightwire-ai/axle:docs/runbooks/tenant-spend.md` — attribution
- `brightwire-ai/axle:docs/prd/budget-control-plane.md` — budgets
- `brightwire-ai/axle:docs/skills/hub-admin/README.md` — skill loading
- `brightwire-ai/axle:docs/skills/hub-admin/premium-model-use/SKILL.md` — premium handoff
- `brightwire-ai/axle:docs/skills/spoke/request-outcomes/SKILL.md` — request outcomes
- `brightwire-ai/axle:docs/skills/spoke/client-setup/SKILL.md` — client list
- `brightwire-ai/axle:services/control-api/src/oidc.js` — verifier
- `brightwire-ai/axle:services/control-api/src/scopes.js` — human roles
- `brightwire-ai/axle:services/control-api/src/auth.js` — binding and actor
- `brightwire-ai/axle:services/control-api/src/app.js` — tenant runner route
- `brightwire-ai/axle:services/control-api/src/runners.js` — `policyFor`
- `brightwire-ai/axle:services/control-api/src/requests.js` — kinds
- `brightwire-ai/axle:services/control-api/src/spend.js` — tags
- `brightwire-ai/axle:services/control-api/src/repomerge.js` — class gate
- `brightwire-ai/axle:services/mcp-axle/src/edge.js` — catalog
- `brightwire-ai/axle:charts/axle-hub/values.yaml` — tenant paths, auto-merge
- Request of 2026-10-21 — the workflow and the 2026-10-04 posting decision
- Casey, 2026-10-21, on the plan PR — SUA-D1 through SUA-D12 accepted as written

## Implementation status

- 2026-10-21 — plan, PRD, and client skill drafted for review. No code, no chart pin, no fleet edit, no cluster change.
- 2026-10-21 — Casey accepted SUA-D1 through SUA-D12 as written. Docs only. No cluster change.
