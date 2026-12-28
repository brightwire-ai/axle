# Hub admin permissions: implementation plan

| Field | Value |
|---|---|
| Status | accepted 2026-10-21 by Casey on `brightwire-ai/axle#934`. HP-D4 amended the same day. HP-D1 through HP-D3 and HP-D5 through HP-D8 accepted as written |
| Author | Cursor, for Casey's review, 2026-10-21 |
| Reviewer(s) | Reviewer seat on `docs/**`. Casey marks the pull request ready |
| PRD | [hub-admin-permissions-prd.md](../prd/hub-admin-permissions-prd.md) |
| Date | 2026-10-21 |
| Cost estimate | dev: USD 120 agent spend, cap USD 180, about 2 hub-admin hours · run: USD 0 / month (section 7) |

## 1. Summary

Hub admins and hub agents can open a draft pull request on any file in an allowlisted repo, including `.github/workflows/**` and a tenant content repo. The grant is a runner policy shape in the axle-hub chart, copied onto each content repo when it is registered, and a Keycloak role that advertises the matching Axle MCP tools. A new tenant deployment gets that shape. Harnesses copy the tool list the hub-admin skill publishes. The Mac Studio `autoMode.allow` additions come off after one clean draft.

Pull requests stay draft, review stays on, and nothing in this design auto-merges a workflow file or approves a production site publish. The Mattermost mention router stays the harness-agnostic wake and stays off until its own runbook. This plan does not restate [hub consolidation](hub-consolidation-plan.md) (`brightwire-ai/axle#925`), the [fleet operations guide](../operations/fleet-operations-guide.md), or the [Axle MCP architecture](../architecture/axle-mcp.md).

## 2. Current state (verified)

Read 2026-10-21 on `main` `6938b0d`.

| Area | Today | Source |
|---|---|---|
| Incident | Hub agent and Hub Admin Assistant could not edit `your-org-content/.github/workflows/publish.yml`. Local Claude Code `autoMode.allow` was patched on one Mac Studio. Fleet policy work is agent `bc-76bd00dc`. Mention-router work is agent `bc-73347de6`. This session could not read either agent | Request of 2026-10-21 |
| Allowlist and policy | `runners.allowedRepos` is `[]` and `runners.repoPolicies` is `{}` in the chart. A brief whose repo is missing from the allowlist is 403. A policy entry binds only the kinds it names; any other kind is unrestricted, not refused. `human` is fail-closed only on `POST /api/hub/runners` | `charts/axle-hub/values.yaml` `runners`; `services/control-api/src/runners.js` `policyFor`, `validateRunnerInput`; `services/control-api/src/hub-runners.js` `validateCreate` |
| Tenant route | `POST /api/tenants/:slug/runners` calls `requireTenantScope`. Hub token and the matching tenant token pass. A hub-agent token has no slug and is 403. The route comment says hub personas never | `services/control-api/src/auth.js` `requireTenantScope`; `services/control-api/src/app.js` |
| Human scopes | `HUMAN_ROLES` is `hub-admin` only. It has `repos:read` and does not have `runners:create` or `repos:write`. Hub-agent `ROLES` are separate. `reviewer` has `repos:write` and no `runners:create`. Spoke admin's only scope is `secrets:write-value` | `services/control-api/src/scopes.js` |
| MCP catalog | Human hub admin, binding `hub`, sees `repos_comment` and not the other repo writes. `runners_*` follow `MCP_AXLE_RUNNERS_*` flags, and the Control API still requires a hub-admin on an accepted client. Clients are `claude-code`, `codex`, `cursor`, `mcp-axle`. Exchange remints `azp` to the edge client | `services/control-api/src/hub-repos-contract.js`; `services/control-api/src/hub-runners.js`; `services/control-api/src/hub-planka-contract.js` `HUB_PLANKA_CLIENTS`; `services/mcp-axle/src/exchange.js`; `docs/architecture/axle-mcp.md` |
| Runner token | `claim` requests `contents: write`, `pull_requests: write`, `metadata: read`. Site provision commits `.github/workflows/publish.yml` with the App token because the scoped token cannot write workflow files | `services/control-api/src/runners.js` `claim`; `services/control-api/src/siteprovision.js`; `docs/runbooks/site-module.md` |
| Hand-edited workflows | `ci()` skips when `workflowPublishesSite`. `upgradePublishedWorkflow` leaves a hand-edited site step unchanged. Brightwire's publish workflow is that case | `services/control-api/src/siteprovision.js`; `docs/templates/content-repo/README.md` |
| Gates | Tenant auto-merge paths omit `.github/**`. Merge-classes plan marks `.github/**` core on platform, fleet, packs, and docs. Unlisted paths default to class b. Site publish is a human role | `charts/axle-hub/values.yaml` `reviewer.tenantAutoMerge`; `docs/plan/merge-classes-plan.md` §3; `services/control-api/src/automerge.js` `TENANT_ROUTINE_PATHS` |
| Router | `mentionRouter.enabled` is false. Rules, HMAC, and the subscriber guide exist | `charts/axle-hub/values.yaml` `mentionRouter`; ADR-011; `docs/runbooks/mattermost-mention-router.md`; `docs/guides/mattermost-mention-events.md` |
| Skills | Loaded with `docs_list` / `docs_read` from `docs/skills/hub-admin/`. No `skills_*` tool. Customer tenants inherit the tree with the platform checkout | `docs/skills/hub-admin/README.md` |
| Hub-base | Accepted pack for a new hub. Control-plane knobs stay in fleet `hub/values.yaml`. The pack was not created by `#925` | `docs/plan/hub-consolidation-plan.md` §4.7; `brightwire-ai/axle#925` |
| Guide | Section 3 says the hub never edits a tenant content repo. Section 5 describes the allowlist and the planning-PR class | `docs/operations/fleet-operations-guide.md` |

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| Q1 | Is the Mac file the grant? | A copy must not become a second control plane | The server decides. The incident file is a stopgap | answered |
| Q2 | Why is a hub-agent token 403 on the tenant runner route? | The incident lists it as a block | `requireTenantScope` allows hub and the matching tenant token. Hub-agent tokens are never slug-bound | answered |
| Q3 | Can chart defaults name `your-org-content`? | New deployments must not fork | No. ADR-005: core knows no tenants. Names live in fleet values. The chart holds the shape | answered |
| Q4 | Does a policy that names `human` also bind hub agents? | A missed kind is unrestricted | `policyFor` returns null when the kind is absent, and `enforceRepoPolicy` then accepts the task. The default entry has to name each kind it constrains | answered |
| Q5 | Who writes workflow files today? | Runners fail even after a path glob is added | The App token, in site provision. The scoped claim omits `workflows` | answered |
| Q6 | Does the provisioner skip block a deliberate edit? | Two different behaviors were stacked in the incident | The skip is automatic rewrite. A runner pull request is a different path, and it never reaches GitHub today because of Q2, the allowlist, and Q5 | answered |
| Q7 | Is the mention router required before file edits work? | The request names it as the entry point | It is the wake for a harness that is not already in a session. The tool grant works with the router off. Chart default is off | answered |
| Q8 | Where does a harness read the permission list? | So the next tenant does not invent one | `docs_read` of a hub-admin skill, same as the other hub-admin skills | answered |

### 3.2 What was read

- `brightwire-ai/axle:docs/templates/plan-template.md` and `docs/templates/prd-template.md` — required sections.
- `brightwire-ai/axle:docs/prd/hub-consolidation-prd.md` and `docs/plan/hub-consolidation-plan.md` — hub-base, HC-D12, HC-D18, fleet file shape. `brightwire-ai/axle#925` merged 2026-10-20.
- `brightwire-ai/axle:docs/operations/fleet-operations-guide.md` §§1–6 — hard limits, repos, routes, runner briefs, review.
- `brightwire-ai/axle:docs/architecture/axle-mcp.md` and `docs/architecture/identity-and-roles.md` — edge, groups, service identities.
- `brightwire-ai/axle:docs/prd/human-role-ladder-prd.md` — five names; agents are workers.
- `brightwire-ai/axle:docs/prd/operator-mcp-decisions-prd.md` N3a — hub runners follow-on.
- `brightwire-ai/axle:docs/runbooks/axle-mcp-hub-runners.md` — flags, fail-closed `human`, enable order.
- `brightwire-ai/axle:docs/runbooks/site-module.md` and `docs/templates/content-repo/README.md` — App commit, hand-edited Brightwire workflow.
- `brightwire-ai/axle:docs/adr/ADR-011-mattermost-mention-router.md`, `docs/runbooks/mattermost-mention-router.md`, `docs/guides/mattermost-mention-events.md` — wake, still off.
- `brightwire-ai/axle:docs/skills/hub-admin/README.md` — how a skill ships.
- `brightwire-ai/axle:docs/plan/merge-classes-plan.md` §3 — `.github/**` is core on the repos that list it.
- `brightwire-ai/axle:docs/adr/ADR-005-repo-layout-and-gitops.md` — layering law.
- `brightwire-ai/axle:services/control-api/src/auth.js`, `app.js`, `runners.js`, `hub-runners.js`, `hub-repos-contract.js`, `scopes.js`, `siteprovision.js`, `automerge.js` — the blocks in section 2.
- `brightwire-ai/axle:services/mcp-axle/src/edge.js`, `exchange.js` — catalog and group mapping.
- `brightwire-ai/axle:charts/axle-hub/values.yaml` — `runners`, `reviewer.tenantAutoMerge`, `mentionRouter`.
- `brightwire-ai/axle:services/control-api/operator-contract.json` — `repos.*` and `docs.*` ids.

### 3.3 Findings that change the plan

- Section 4.1 puts the shape in the chart and the names in fleet values. The hub-base pack is the persona tree from `#925`, not a second policy file.
- Section 4.2 leaves `requireTenantScope` in place. The hub routes are how hub admin and hub agent reach a content repo.
- Section 4.5 separates the provisioner skip from deliberate edits. Both stay.
- Section 4.3 does not enable the router and does not wait on it.
- Section 5 updates the fleet operations guide only in the pull request that changes the behavior, so this document does not leave the guide describing a refusal the code no longer makes.

### 3.4 Exit

`plan_ok`. Casey accepted HP-D1 through HP-D8 on 2026-10-21, with HP-D4 amended. The code cards are unblocked and are not this pull request.

## 4. Target design

```mermaid
flowchart LR
  person["Hub admin in Keycloak"] --> mcp["Axle MCP catalog"]
  agent["Hub-agent token with runners:create"] --> hubRoute["POST /api/runners"]
  mcp --> humanRoute["POST /api/hub/runners"]
  humanRoute --> policy["Chart policy shape, fleet repo names"]
  hubRoute --> policy
  policy --> job["Runner job, draft PR"]
  mention["Mention router, still off"] --> mcp
```

Spoke admin, spoke user, and spoke agents are absent from this picture. They keep the grants in the role ladder and in `docs/architecture/identity-and-roles.md`.

### 4.1 Policy shape in the chart, names in the fleet

`charts/axle-hub/values.yaml` gains a documented `runners.hubPolicyDefaults` object. It is the shape, with no `owner/repo` keys:

| Field | Value |
|---|---|
| `paths` | `**` and `.github/workflows/**`. The second glob is what the tests assert, so a later edit cannot drop workflow files while leaving a broad glob that a reader might narrow |
| `ops` | `write`, `replace`, `append-line`. `fetch` stays opt-in, as it is today |
| `principals` | `human`, `hub-agent`, and `hub` (HP-D8, accepted 2026-10-21) |
| `draft` | `true` |
| `requireSources` | `true` |
| `readyPaths` | absent |

Empty `allowedRepos` and empty `repoPolicies` remain the chart defaults so a render with no fleet file does not allowlist a real repository. ADR-005 still holds.

Fleet `hub/values.yaml` for a hub that pins `hub-base` (consolidation plan §4.7) lists each repo and fills the entry from `hubPolicyDefaults`. Site provision (`siteprovision.js`, the step that adds `runners.tenantContentRepos.<slug>`) also adds that content repo to `runners.allowedRepos` and writes a `runners.repoPolicies` entry from the same shape. A new tenant then has a hub path and a spoke path:

| Caller | Route | Policy |
|---|---|---|
| Hub admin | `POST /api/hub/runners` | The hub entry. Principal `human`. Draft and review forced, as today |
| Hub agent with `runners:create` | `POST /api/runners` | The same hub entry. Principal `hub-agent`. Draft from the policy. Review forced when any op path is under `.github/workflows/**` |
| Spoke agent | `POST /api/tenants/:slug/runners` | That slug's `RUNNER_TENANT_REPOS` paths. Unchanged. Workflow globs are not added there |
| Hub token | `POST /api/runners` | The same entry. HP-D8 names `hub`, so break-glass briefs on these repos are draft and path-bound |

`POST /api/hub/runners` continues to refuse a missing `human` principal, a non-hub binding, a non-admin role, and `review: false`.

The in-progress fleet overlay (agent `bc-76bd00dc`) is reconciled to this shape before it is copied for a second tenant. This plan does not describe that diff.

### 4.2 Catalog from the Keycloak role

Group `hub-admins` on the hub realm already maps to role `hub-admin`, binding `hub` (`services/mcp-axle/src/exchange.js`). That principal is the catalog key.

Advertised to that session on every accepted Axle MCP harness (`claude-code`, `codex`, `cursor`, and `mcp-axle`, including a dynamic client reminted to `mcp-axle`):

- The existing reads, including `repos_*` reads and `docs_read` / `docs_list`.
- `repos_comment` (already advertised).
- The repo writes already defined for hub agents in `hub-repos-contract.js`: open, state, draft, ready, reviewers, review, labels, update-branch, branch-create.
- `runners_create`, `runners_get`, `runners_list` when the existing runner flags are on.
- `repos_pull_merge` (HP-D4, amended 2026-10-21). Today `HUMAN_TOOLS` is only `repos_comment`, and `parseHubAgentAudit` refuses a human on repository writes. The implementation admits this session.

The caller is the hub-admin human. That is Casey, or the Hub Admin Assistant signed in as that person. The harness is not a second identity. A client id is not a permission, and a Mac hostname is not a client.

`repos_pull_merge` stays one tool and one policy file: `policies/merge-classes.yaml`, read by `classOf` / `assertCanMerge` (`services/control-api/src/repomerge.js`). Casey's colours on 2026-10-21 map onto the classes already in that file:

| Colour Casey named | What the file calls it | Who may merge |
|---|---|---|
| Green | Tenant routine paths. The spoke reviewer is the approval of record, and tenant auto-merge is the applier (`TENANT_ROUTINE_PATHS`, governance PRD `pr.merge.green`) | Spoke agents, on the tenant route they already have. They are not offered this hub tool |
| Yellow | Class `a`. `repomerge.js` already calls class `a` yellow: a hub-reviewer or reserved-human approval, and green checks | Hub agents keep `repos_pull_merge` for this class. The hub-admin human may call it too |
| Red, including core | Class `b` and `core`. `.github/**` is core on the repos the merge-classes plan lists | The hub-admin human principal only. A hub-agent caller stays refused, which is what `assertCanMerge` does today when `callerKind` is `hub-agent` |

A red or core merge from a spoke admin, a spoke user, or a tenant principal is refused. Those principals do not see the tool. Auto-merge (`REVIEW_AUTO_MERGE`, `reviewer.tenantAutoMerge`) does not gain a path. A draft pull request stays unmergeable, as `Repos.merge` already requires an open non-draft with green checks.

The hub token is not added to this catalog. Its existing non-MCP path in `assertCanMerge` (`callerKind` `hub`, plus a reserved-human GitHub approval on class `b` or `core`) stays break-glass.

A hub-agent token keeps its own catalog, including `repos_pull_merge` for yellow. It does not receive the human-only decision tools. A tenant token, a spoke-admin binding, and a spoke-user binding do not receive the human catalog. `isHubAdminSession` already excludes hub-agent and tenant kinds. No group maps an agent at `hub-admin`.

Flags stay default off in the chart (`hubRunners.enabled`, `hubRunners.allowWrites`), as the runners runbook describes. Turning them on for a deployment is a fleet value, the same as today.

### 4.3 Mention router is the wake

ADR-011 is the decision. The runbook is the enablement. The subscriber guide is what a harness implements. Agent `bc-73347de6` is that work in progress. This plan adds no rule, no secret, and no `enabled: true`.

When a rule of `type: webhook` is later enabled, the harness verifies the signature and calls Axle MCP as the hub admin. The tools it may call are section 4.2. The permission list it copies is section 4.4. A `type: persona` rule wakes a hub persona, which uses section 4.1's hub-agent row.

Private channels, direct messages, and group messages stay outside the router, as ADR-011 states.

### 4.4 Skill and the published list

New skill `docs/skills/hub-admin/repo-edits/SKILL.md`, indexed from `docs/skills/hub-admin/README.md`. It is a `docs_read` page. It is not an OpenClaw pack skill and not a file under a home directory. Customer tenants inherit it with the platform checkout, which the skills index already says.

The page states, in order:

1. Read this skill. Confirm the caller is a hub admin, or hand the brief to a hub agent that has `runners:create`.
2. `runners_create` for a person. `POST /api/runners` for a hub agent. Cite a source in the body.
3. Paths may include `.github/workflows/**`. The result is a draft pull request. Auto-merge does not take it. When checks are green and the pull request is no longer a draft, the hub-admin session may call `repos_pull_merge`. That file is red/core, so a hub agent cannot. Site publish is a different request.
4. The recommended client permission list: the tool ids in section 4.2. For Claude Code, each id is allowed as `mcp__axle__<tool_name>`. The page says a missing entry makes the harness ask or refuse, and a present entry cannot make the server allow a call the role refuses.
5. Links: runners runbook, fleet operations guide §§4–6, Axle MCP architecture, mention subscriber guide, mention-router runbook. No copied procedures.

Decision tools (`requests_approve` and the rest) stay out of the unattended list. They keep the preview-hash flow in the request-decisions skill.

### 4.5 Hand-edited workflows

Two behaviors, both kept:

| Behavior | What it does |
|---|---|
| Deliberate draft | A brief from section 4.1 may change `.github/workflows/publish.yml`, including Brightwire's hand-edited file |
| Provisioner | `workflowPublishesSite` still skips. `upgradePublishedWorkflow` still leaves a hand-edited site step unchanged. The managed bytes stay the site standard in `docs/templates/content-repo/README.md` and `services/control-api/src/siteprovision.js` |

Bringing Brightwire's file back under that standard is a content pull request of its own (HP-D5). It is not a gate for the permission work.

`Runners.claim` adds `workflows: write` to the scoped installation token only when the task paths include `.github/workflows/**` (PRD N3). Other claims stay `contents`, `pull_requests`, and `metadata`. Site provision already commits those files with the App token, which is why that path can write workflows while the scoped claim cannot.

### 4.6 Gates that stay

- `reviewer.autoMerge` and `reviewer.tenantAutoMerge.paths` do not gain `.github/**`.
- `readyPaths` does not include workflow globs, so a persona cannot mark that draft ready.
- Merge class for `.github/**` stays whatever `policies/merge-classes.yaml` already says. This plan does not edit that file. Who may call `repos_pull_merge` on class `b` and `core` is the hub-admin human principal (HP-D4). Hub agents stay refused on those classes.
- Site publish, cancel, and rollback stay on the human roles in `docs/architecture/identity-and-roles.md`.
- Hard limits in the fleet guide §1 stay: no IAM, no Terraform apply, no weakening of admission or branch protection, no secret values in chat. Adding a reviewed chart default is a human merge of a pull request. It is not a runtime widening of the allowlist.
- The hub token's other break-glass acts (mint, create tenant) stay `requireHub`.

The fleet guide §3 sentence that the hub never edits tenant content, and the §5 path limits, are amended in the implementation pull request that flips the behavior. Until that merge, the guide remains the operator text.

## 5. Work breakdown

| # | Unit | Owner | Depends on | Definition of done | Spoke check | Estimate |
|---|---|---|---|---|---|---|
| 1 | Record HP-D1–HP-D8 | Casey | this pull request | Done 2026-10-21. HP-D4 amended. The others accepted as written. Recorded in the PRD section 6 and in section 8 | human: Casey — recorded on `brightwire-ai/axle#934` | 0.5 hour |
| 2 | `runners.hubPolicyDefaults` and provisioner copy | Engineering runner | 1 | Chart tests render the shape with no repo names. A site-provision fixture adds allowlist plus policy, with workflow paths, draft, `requireSources`, no `readyPaths`. Tenant path list unchanged. That same pull request amends fleet guide §3 and §5 | none: no spoke serves the chart default until a later pin | 1 day |
| 3 | Conditional `workflows` permission and forced review | Engineering runner | 2 | Claim fixture for a workflow path requests `workflows: write`. A wiki claim does not. A workflow brief with `review: false` is stored as review on. Existing non-workflow `review: false` behavior stays | none: unit tests | 0.5 day |
| 4 | Hub-admin catalog and merge gate | Engineering runner | 1 | `toolCatalog` and `operator_capabilities` show section 4.2 for a hub-admin human, including `repos_pull_merge`. Spoke admin, spoke user, and tenant do not see it. Hub agents keep `repos_pull_merge`. A red or core merge (class `b` or `core` in `policies/merge-classes.yaml`, including `.github/**`) is allowed only for the hub-admin human principal and refused for a hub-agent caller. Client list unchanged | none: the edge is hub-realm | 1 day |
| 5 | `repo-edits` skill and index row | Engineering runner | 4 | `docs_read` path listed in the skills index. List matches the catalog. Links resolve. No secret, no hostname | none: docs | 0.25 day |
| 6 | Reconcile fleet overlay | Human hub admin, with the fleet agent | 2, and agent `bc-76bd00dc` | Brightwire content repo's fleet entry matches the shape. A second tenant is not a copy of a one-off | human: hub admin — fleet `hub/**` is a human merge | 0.5 day |
| 7 | Proof, then remove the Mac stopgap | Casey | 3, 4, 5, 6 | One draft pull request edits a workflow file from a client whose allow-list is only the published list. Then the Mac Studio `autoMode.allow` additions are removed | human: Casey — the workstation is his | 1 hour |
| 8 | Router | Separate | ADR-011 runbook | This plan's cards do not set `mentionRouter.enabled` | none | 0 |

### 5.1 Rollout order

1. Casey accepted HP-D1 through HP-D8 on 2026-10-21, with HP-D4 amended. This docs pull request still changes no cluster.
2. Units 2–5. Chart and images pin only when a human promotes them. The chart default for the new flags stays off where those flags exist today.
3. Unit 6. The fleet overlay matches the shape. It is not the template the next tenant invents from.
4. Unit 7 on a non-production workflow file first, then Brightwire's content repo. The pull request stays a draft until checks are green. Merging a `.github/**` diff is the hub-admin human via `repos_pull_merge` (HP-D4), not auto-merge and not a hub agent.
5. Unit 8 whenever its runbook is followed. File edits do not wait for it.

Rollback of units 2–4 is reverting the platform pull request and the fleet entry. Queued runners finish. Drafts stay drafts. The Mac stopgap can be restored by Casey until unit 7 has succeeded; after unit 7 the published list is the copy to restore.

## 6. Verification and acceptance

A reviewer of the implementation opens:

1. Chart unit output: `hubPolicyDefaults` has workflow coverage, draft, `requireSources`, no `readyPaths`, and no tenant repo name.
2. `services/control-api/test/runners.test.js` and `hub_runners.test.js`: missing allowlist 403; `human` missing 403 on the hub route; hub-agent on the tenant route still 403; workflow path allowed for `human` and `hub-agent`; `review: false` stored as true for a workflow path; tenant auto-merge classification still marks `.github/workflows/publish.yml` as other.
3. Claim test: permissions include `workflows` only for that path.
4. `services/mcp-axle/test/edge.test.js`: a hub-admin human sees `repos_pull_merge`. Spoke admin, spoke user, and tenant do not. A hub agent still sees it. The live test that withholds merge from the human session is updated to this grant.
5. `services/control-api/test/repos_access.test.js` and `assertCanMerge` in `services/control-api/src/repomerge.js`: class `a` still merges for a hub agent when the reviewer or reserved human has approved and checks are green. Class `b` and `core`, including a pull request that touches `.github/**`, merge for a hub-admin human principal and return 403 for a hub-agent caller. Spoke admin, spoke user, and tenant callers are refused before a merge. Auto-merge paths are unchanged.
6. Skill index row and a `docs_read` of the skill on a running edge after pin. Before the pin, the file exists on `main`. The published list includes `repos_pull_merge` and says the class gate still refuses a red merge from anyone except the hub-admin human.
7. The proof pull request URL, its draft flag, and the audit actor (`human:<email> via <client>` or `hub-agent:<persona>`).
8. A note from Casey that the Mac Studio stopgap is gone.

HP-D1 through HP-D8 are accepted (section 8). This docs pull request does not need a spoke check.

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | USD 120, about 3 agent-days, about 2 hub-admin hours | Units 2–5 are Control API and MCP tests plus one skill. Unit 6 is a fleet reconcile. Unit 7 is one proof brief | 1.5 x, USD 180 |
| Run cost | USD 0 / month | No new deployment. Runner minutes and CI are the existing per-pull-request cost | USD 0 |
| Cost avoided | Repeated failed briefs and per-machine allow-lists | One Mac patch does not travel to the next tenant | |

The mention router, if enabled later, has its own cost in ADR-011 (audit rows per post in a watched channel). It is not in this cap.

## 8. Risks, rollback and decisions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| A workflow pull request changes CI before anyone looks | medium / high | Draft, review on, no `readyPaths`, no auto-merge. Revert the pull request |
| A hub-admin session merges red or core, including `.github/**` | medium / high | HP-D4. `repos_pull_merge` on class `b` or `core` is allowed only for the hub-admin human principal. Hub agents, spoke admin, spoke user, and tenant are refused. Checks must be green and the pull request must not be a draft. Auto-merge paths stay as they are. Revert the catalog and `assertCanMerge` caller change |
| `workflows: write` on a runner token | medium / high | Requested only when the brief touches those paths (unit 3). Revert the claim change; the App token path for provision remains |
| An omitted principal is unrestricted | high / high if the entry is wrong | The shape names every constrained kind. A test fails if `hub-agent` or `human` is missing |
| Hub token becomes a quiet bypass on runner briefs | medium / high | HP-D8, accepted 2026-10-21. The shape names `hub` with the same paths and `draft: true`. The hub token is not on the MCP merge catalog |
| Guide §3 keeps saying the hub never edits content | medium / medium | Unit 2 amends the guide in the same pull request as the behavior |
| Catalog and skill list drift | medium / low | The skill says the catalog wins. Unit 5's check compares the two, including `repos_pull_merge` |
| Fleet overlay lands a narrower path list and becomes the copy-paste source | medium / medium | Unit 6 blocks treating that overlay as the template |
| Mac stopgap is removed before the server grant works | low / medium | Unit 7 order: proof, then delete |
| Router and this grant are coupled by accident | low / medium | HP-D7, accepted 2026-10-21. No card sets the flag |

Decisions, accepted 2026-10-21 on `brightwire-ai/axle#934`. No question in this list is still open.

| ID | Decision | Accepted |
|---|---|---|
| HP-D1 | The policy shape lives in axle-hub chart values and fleet `hub/values.yaml`. The hub-base pack stays a persona pack | 2026-10-21, as written |
| HP-D2 | The entry names `human` and `hub-agent`. Spoke agents stay on the tenant path list | 2026-10-21, as written |
| HP-D3 | `requireTenantScope` stays on `POST /api/tenants/:slug/runners` | 2026-10-21, as written |
| HP-D4 | A hub-admin human session, Casey or the Hub Admin Assistant on any accepted harness, gets `repos_pull_merge` plus the other repo and runner tools. Green stays spoke agents on the tenant path. Yellow (class `a`) stays hub agents, and the hub-admin session may call it. Red and core, including `.github/**`, are allowed only for the hub-admin human principal. Hub agents keep the tool for yellow | 2026-10-21, amended |
| HP-D5 | Deliberate workflow edits are allowed. The provisioner still skips automatic rewrites of a hand-edited site workflow | 2026-10-21, as written |
| HP-D6 | The published list is documentation a harness copies. The chart does not write `~/.claude/settings.json`. The Mac stopgap comes off after one clean proof | 2026-10-21, as written |
| HP-D7 | This work ships while the mention router stays off. Agent `bc-73347de6` is not a card here | 2026-10-21, as written |
| HP-D8 | The shape also names `hub`, with the same paths and `draft: true` | 2026-10-21, as written |

## 9. Sources

- `brightwire-ai/axle:docs/prd/hub-admin-permissions-prd.md` — what and why
- `brightwire-ai/axle:docs/prd/hub-consolidation-prd.md` — hub-base acceptance
- `brightwire-ai/axle:docs/plan/hub-consolidation-plan.md` — §4.7, HC-D18
- `brightwire-ai/axle#925` — docs: hub consolidation v0.2, merged 2026-10-20
- `brightwire-ai/axle:docs/operations/fleet-operations-guide.md` — §§1–6
- `brightwire-ai/axle:docs/architecture/axle-mcp.md` — tool families and clients
- `brightwire-ai/axle:docs/architecture/identity-and-roles.md` — groups and service identities
- `brightwire-ai/axle:docs/prd/human-role-ladder-prd.md` — ladder
- `brightwire-ai/axle:docs/prd/operator-mcp-decisions-prd.md` — N3a
- `brightwire-ai/axle:docs/runbooks/axle-mcp-hub-runners.md` — hub runner edge
- `brightwire-ai/axle:docs/runbooks/site-module.md` — scoped token cannot write workflows
- `brightwire-ai/axle:docs/runbooks/mattermost-mention-router.md` — enablement
- `brightwire-ai/axle:docs/guides/mattermost-mention-events.md` — harness contract
- `brightwire-ai/axle:docs/adr/ADR-011-mattermost-mention-router.md` — wake decision
- `brightwire-ai/axle:docs/adr/ADR-005-repo-layout-and-gitops.md` — core knows no tenants
- `brightwire-ai/axle:docs/skills/hub-admin/README.md` — skill loading
- `brightwire-ai/axle:docs/templates/content-repo/README.md` — hand-edited Brightwire workflow
- `brightwire-ai/axle:docs/plan/merge-classes-plan.md` — §3 core paths
- `brightwire-ai/axle:charts/axle-hub/values.yaml` — runners, auto-merge, mention router
- `brightwire-ai/axle:services/control-api/src/auth.js` — `requireTenantScope`
- `brightwire-ai/axle:services/control-api/src/app.js` — tenant runner route
- `brightwire-ai/axle:services/control-api/src/runners.js` — policy, allowlist, claim permissions
- `brightwire-ai/axle:services/control-api/src/hub-runners.js` — human fail-closed
- `brightwire-ai/axle:services/control-api/src/hub-repos-contract.js` — today the human catalog is `repos_comment`. HP-D4 adds `repos_pull_merge`
- `brightwire-ai/axle:services/control-api/src/repomerge.js` — class `a` is the hub-agent merge; class `b` and `core` are refused for hub agents
- `brightwire-ai/axle:docs/prd/governance-policy-prd.md` — green, yellow, and red names used on 2026-10-21
- `brightwire-ai/axle:services/control-api/test/repos_access.test.js` — explicit merge fixtures
- `brightwire-ai/axle:services/control-api/src/scopes.js` — human role versus agent roles
- `brightwire-ai/axle:services/control-api/src/siteprovision.js` — skip and App commit
- `brightwire-ai/axle:services/control-api/src/automerge.js` — routine paths
- `brightwire-ai/axle:services/mcp-axle/src/edge.js` — `isHubAdminSession`
- `brightwire-ai/axle:services/mcp-axle/src/exchange.js` — `hub-admins` to `hub-admin`
- `brightwire-ai/axle:services/control-api/operator-contract.json` — tool ids
- Request of 2026-10-21 — incident, Mac stopgap, agents `bc-76bd00dc` and `bc-73347de6` (not readable here)

## Implementation status

- 2026-10-21 — plan and PRD drafted for review. No code, no chart pin, no fleet edit, no cluster change. `brightwire-ai/axle#934`
- 2026-10-21 — Casey accepted HP-D1 through HP-D8. HP-D4 amended so a hub-admin human session gets `repos_pull_merge`, with red and core limited to that principal. Docs only.
