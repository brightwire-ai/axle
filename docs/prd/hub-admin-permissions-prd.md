# Hub admin permissions: product requirements

| Field | Value |
|---|---|
| Status | accepted 2026-10-21 by Casey on `brightwire-ai/axle#934`. HP-D4 amended the same day. HP-D1 through HP-D3 and HP-D5 through HP-D8 accepted as written |
| Author | Cursor, for Casey's review, 2026-10-21 |
| Critic | Reviewer seat on `docs/**` (a different session). Casey marks the pull request ready |
| Plan | [hub-admin-permissions-plan.md](../plan/hub-admin-permissions-plan.md) |
| Date | 2026-10-21 |
| Cost estimate | This document: no build. The follow-on in the plan: about USD 120 of agent spend, cap USD 180, and about 2 hub-admin hours. Run: USD 0 / month (section 9) |
| Parents | [Human role ladder](human-role-ladder-prd.md); [Operator MCP decisions](operator-mcp-decisions-prd.md) N3a; [Hub gateway consolidation](hub-consolidation-prd.md) v0.2 (`brightwire-ai/axle#925`); ADR-011 |

A hub admin, and a hub agent working for that admin, can open a draft pull request that edits any file in the fleet, including a content repo's GitHub Actions workflow. The grant lives on the server. A new tenant deployment receives it from the chart. A harness allow-list on one workstation is a copy of the published list, and it does not define the grant.

## 1. Problem and goals

On 2026-10-21 the hub agent and the Hub Admin Assistant could not edit `your-org-content/.github/workflows/publish.yml`. Four blocks stacked. The assistant's Claude Code session on one Mac Studio refused `mcp__axle__repos_*` and `runners_create` until `~/.claude/settings.json` `autoMode.allow` was patched on that machine. The content repo was absent from `RUNNER_ALLOWED_REPOS` and `RUNNER_REPO_POLICIES`, and a runner's scoped GitHub token cannot write `.github/workflows` (a fleet change for that repo is in progress on agent `bc-76bd00dc`; this session could not read that agent). The Control API's site provisioner skips a workflow that already publishes the site, and it leaves a hand-edited site step unchanged. A hub-agent token is never slug-bound, so `POST /api/tenants/:slug/runners` answers 403.

Casey wants hub admins and hub agents to edit any file across the fleet, and wants that ability on every new tenant deployment. The Mac Studio file is a stopgap.

| Goal | Evidence of success |
|---|---|
| G1 Draft edit of any file | A hub-admin session and a hub-agent token that holds `runners:create` each open a draft pull request whose diff includes `.github/workflows/publish.yml` on an allowlisted content repo. The pull request is not merged by the Control API |
| G2 Same grant on a new tenant | A content repo registered by site provision picks up the chart's hub policy shape (workflow paths, draft, named principals) with no edit to a personal `settings.json` and no Brightwire-only stanza copied by hand |
| G3 Role is the grant | Keycloak group `hub-admins` on the hub realm is what advertises repo and runner tools. Spoke admin, spoke user, hub agent, and spoke agent do not receive that human catalog. Agents stay service identities |
| G4 One entry point | A Mattermost `@` mention can wake any accepted harness through the mention router. The harness then uses the same server tools. Enabling the router stays its own rollout |
| G5 Workstation follows | The hub-admin skill publishes the client permission list. After one clean draft pull request from a client that has only that list, the Mac Studio stopgap is removed |

## 2. Current state (verified)

Read 2026-10-21 on `main` `6938b0d`. Detail and file-level citations are in the plan, section 2. This table is the product picture.

| Area | Today | Source |
|---|---|---|
| People | Hub admin is group `hub-admins` on realm `hub`. Spoke admin and spoke user are groups on the tenant realm. Agents are not these groups | `docs/architecture/identity-and-roles.md`; `docs/prd/human-role-ladder-prd.md` |
| Hub admin file edits | `runners_create` on `POST /api/hub/runners`. Draft, review on, principal `human`, and only a repo whose policy names `human`. `runners:create` is not a human scope | `docs/runbooks/axle-mcp-hub-runners.md`; `docs/prd/operator-mcp-decisions-prd.md` N3a |
| Hub admin repo tools | A signed-in hub admin may `repos_comment`. Other repo writes are withheld for hub agents | `docs/architecture/axle-mcp.md` |
| Hub agent file edits | `POST /api/runners` with `runners:create`. A repo with no matching policy is unrestricted once it is allowlisted. The tenant runner route refuses a hub-agent token | `docs/operations/fleet-operations-guide.md` §4–§5; `services/control-api/src/app.js` |
| Workflow files | The runner token is minted with contents, pull requests, and metadata. Site provision commits workflow files with the App token because that scoped token cannot write them. A workflow that already publishes the site is skipped; a hand-edited site step is left unchanged | `services/control-api/src/siteprovision.js`; `docs/runbooks/site-module.md`; `docs/templates/content-repo/README.md` |
| Production gates | `.github/**` is class core on the platform, fleet, packs, and docs repos. Tenant auto-merge paths are `wiki/**`, `datasets/**`, `dashboards/**`, `content/**`. Site publish stays a human decision | `docs/plan/merge-classes-plan.md` §3; `charts/axle-hub/values.yaml` `reviewer.tenantAutoMerge`; `docs/prd/human-role-ladder-prd.md` |
| Mention router | Built, chart default off. Public-channel `@` mentions route to a hub persona or a signed harness webhook | ADR-011; `docs/runbooks/mattermost-mention-router.md` |
| Skills | Hub-admin skills ship in `docs/skills/hub-admin/` and load through `docs_read`. They are not workstation files and not pack skills | `docs/skills/hub-admin/README.md` |
| New hubs | `hub-base` is the accepted reusable pack. Runner policy is a chart and fleet value, not a pack file | `brightwire-ai/axle#925`; `docs/plan/hub-consolidation-plan.md` §4.7 |

The Mac Studio `autoMode.allow` patch is the 2026-10-21 incident report. It is not in this repository.

## 3. P0 preliminary research

### 3.1 Questions this PRD depends on

| # | Question | Answer (with source) | Status |
|---|---|---|---|
| Q1 | Can a local allow-list be the authority? | No. Identity, the tool catalog, and repo policy are server-side. A harness list is a copy | `docs/architecture/axle-mcp.md`; `docs/architecture/identity-and-roles.md` |
| Q2 | Does hub admin already inherit hub-agent runner scope? | The product ladder says yes. The code keeps `runners:create` off the human role and uses `POST /api/hub/runners` instead | `docs/prd/human-role-ladder-prd.md` F10; `docs/prd/operator-mcp-decisions-prd.md` N3a |
| Q3 | Why did the tenant route refuse the hub agent? | `requireTenantScope` allows the hub token and the matching tenant token. A hub-agent token has no slug | `services/control-api/src/auth.js`; `services/control-api/src/app.js` |
| Q4 | Where must a new deployment read the default? | Chart values, applied when a content repo is registered. The hub-base pack does not hold runner policy | `charts/axle-hub/values.yaml` `runners`; `docs/plan/hub-consolidation-plan.md` §4.7 HC-D18 |
| Q5 | Does the mention router replace the tool grant? | No. It is the wake. The woken harness still calls Axle MCP as the signed-in person | ADR-011; `docs/guides/mattermost-mention-events.md` |

### 3.2 What was read

The plan, section 3.2, is the file list. This PRD adds no source the plan does not cite.

### 3.3 Exit

`plan_ok`. Casey accepted HP-D1 through HP-D8 on 2026-10-21, with HP-D4 amended in section 6. Nothing in that acceptance is applied to a cluster.

## 4. Users and scenarios

A hub admin asks the assistant, from Claude Code or any other accepted harness, to change a content repo's publish workflow. The assistant reads the hub-admin skill with `docs_read`, briefs `runners_create`, and receives a draft pull request. Review stays on. Nobody merges it from the tool. The same request to a hub agent uses that agent's token and `POST /api/runners`, and lands on the same kind of draft.

A new tenant is provisioned. Its content repo is allowlisted and receives the chart's hub policy shape, including workflow paths. No one copies a `settings.json` from the Brightwire Mac Studio.

A spoke admin approves that spoke's production website publish, as today. A spoke user can request that publish and cannot approve it. A spoke agent keeps the tenant runner route and that tenant's path list. None of the three sees the hub-admin runner catalog.

An allowlisted person mentions the assistant in a public hub channel. When the mention router is enabled, the router wakes the harness. The harness replies with the server tools. Until that flag is on, the same person uses the assistant directly and the tools are the same.

## 5. Requirements

| # | Requirement | Priority | Acceptance |
|---|---|---|---|
| F1 | A hub admin can brief a draft pull request on any path in an allowlisted repo, including `.github/workflows/**` and a tenant content repo | must | G1. `review: false` is refused on that brief. The Control API does not merge it |
| F2 | A hub agent whose role already includes `runners:create` can brief the same draft on the hub runner route | must | G1. The reviewer role, which has no `runners:create`, stays unable to brief |
| F3 | The default policy shape ships in `charts/axle-hub` values and is applied when a new content repo is registered. A new hub's fleet `hub/values.yaml` is filled from that shape. The hub-base pack does not contain repo names or runner policy | must | G2. A chart render with empty fleet overlays still documents the shape. A second tenant does not need a hand-written copy of the first tenant's stanza |
| F4 | Axle MCP advertises runner tools, the repo writes, and `repos_pull_merge` to a human hub-admin session on every client the token exchange already accepts. The merge uses `policies/merge-classes.yaml`: green stays the spoke agent's existing tenant path, yellow stays a hub-agent merge, and red or core (including `.github/**`) is allowed only for that hub-admin human principal | must | G3. The hub-admin catalog includes `repos_pull_merge`. Spoke admin, spoke user, and tenant principals do not. A hub-agent caller is refused on class `b` and `core` |
| F5 | The mention router remains the harness-agnostic wake. This increment does not enable it and does not add a second wake path | must | G4. `mentionRouter.enabled` stays false in the chart. The skill links the runbook and the subscriber guide |
| F6 | A hub-admin skill, loaded by `docs_read`, states the edit workflow and publishes the recommended client permission list for harnesses such as Claude Code | must | G5. The list names Axle MCP tool ids. It says the server is the authority |
| F7 | After F1 is true from a client that has only the published list, the Mac Studio `autoMode.allow` additions are removed | must | G5. A deployment checklist has no step that copies that file |
| N1 | Pull request only. No push to the default branch. Workflow paths are outside `readyPaths`, `reviewer.autoMerge`, and `reviewer.tenantAutoMerge.paths`. An explicit `repos_pull_merge` by the hub-admin human is the red-class merge in HP-D4, not a new auto-merge path | must | A workflow-file pull request stays open after a reviewer approval until that hub-admin call. Tenant routine auto-merge still merges a wiki-only pull request. A hub agent still cannot merge `.github/**` |
| N2 | Production gates stay: merge class of `.github/**` where the fleet policy already marks it core, and site-publish still requires the human who can approve that spoke | must | A workflow edit does not publish the site. A spoke user still cannot approve |
| N3 | The scoped runner token gains GitHub `workflows: write` only for a brief whose paths include `.github/workflows/**`. Other briefs keep contents, pull requests, and metadata | must | A wiki-only claim's requested permissions omit `workflows` |
| N4 | Agents never receive role `hub-admin`. The hub token stays break-glass. Creating a tenant and minting tokens stay on that token | must | A hub-agent token is refused on the human catalog. `POST /api/tenants` stays `requireHub` |
| N5 | Audit records the person or the hub-agent persona, the repo, and the paths. Op contents and tokens stay out of the audit | must | `runner.created` and `hub.runners.call` match the existing redaction |
| X1 | Out of scope: enabling `mentionRouter`, creating Mattermost webhooks, or changing ADR-011 | | F5. Agent `bc-73347de6` |
| X2 | Out of scope: rewriting Brightwire's hand-edited `publish.yml` onto the managed site template | | HP-D5. A later content pull request |
| X3 | Out of scope: granting spoke admin, spoke user, or spoke agents fleet-wide file edits | | F4 |
| X4 | Out of scope: installing `~/.claude/settings.json` from the chart | | F6 |
| X5 | Out of scope: merging this design's implementation, pinning a chart, or changing a live cluster | | This PRD is the review |

## 6. Decisions and alternatives

Locked by the request, and not reopened here: server-side authority, pull-request only, no auto-merge, production gates unchanged, the mention router as the wake, a published client list, and the same grant on every new tenant.

| Decision | Accepted 2026-10-21 | Alternatives rejected and why |
|---|---|---|
| HP-D1 Where the default lives | Accepted as written. Chart `runners` values hold the policy shape (paths including `.github/workflows/**`, ops, principals, `draft: true`, `requireSources: true`, no `readyPaths`). Fleet `hub/values.yaml` names repos. Site provision copies the shape onto each new content repo. The hub-base pack stays a persona pack | Putting repo names in the chart breaks ADR-005. Putting policy in the pack breaks HC-D18. A Brightwire-only fleet pull request does not arrive with the next tenant |
| HP-D2 Who is bound | Accepted as written. The shape names `human` and `hub-agent`, so both are held to the paths and to draft. Spoke agents stay on the tenant route and the tenant path list | Naming only `human` leaves hub-agent unbound, and an unbound kind is unrestricted rather than refused (`policyFor`) |
| HP-D3 Tenant route | Accepted as written. `requireTenantScope` stays. Hub agents use `POST /api/runners`. Hub admins use `POST /api/hub/runners` | Opening the tenant route to hub-agent tokens would give an unscoped token a spoke route that is defined as slug-bound |
| HP-D4 Human catalog | Amended. A hub-admin human session is advertised the existing repo reads, `repos_comment`, the other repo writes, `runners_*` when the runner flags are on, and `repos_pull_merge`. The caller is that person: Casey, or the Hub Admin Assistant on any harness already accepted by token exchange. The gate is `policies/merge-classes.yaml`, not a new file. Green stays the spoke agent's tenant path. Yellow (class `a`) stays a hub-agent merge, and the hub-admin session may call it too. Red and core (class `b` and `core`, including `.github/**`) are allowed only for the hub-admin human principal. Hub agents keep `repos_pull_merge` for yellow and stay refused on red and core | Withholding `repos_pull_merge` from the human session left red merges, including workflow files, with no hub-admin tool. A per-machine client id would repeat the Mac stopgap. Giving red merges to hub agents would drop the human of record |
| HP-D5 Hand-edited workflows | Accepted as written. A deliberate draft may edit them. Site provision still skips a workflow that already publishes the site, and still leaves a hand-edited site step unchanged | Auto-rewriting Brightwire's file would drop the preview-first step the content-repo checklist records. Refusing deliberate edits leaves the 2026-10-21 block in place |
| HP-D6 Client list | Accepted as written. The skill publishes the tool ids the hub-admin catalog contains, including `repos_pull_merge`. Claude Code's `mcp__axle__…` prefix is an example of how that harness spells them. The Mac additions come off after one clean proof | Treating `autoMode.allow` as the grant makes the next machine, and the next tenant, fail the same way |
| HP-D7 Router order | Accepted as written. Ship the grant while `mentionRouter.enabled` is false. The skill points at ADR-011 and the runbook. Enabling the router is not a card in the plan | Waiting on agent `bc-73347de6` blocks file edits on a flag that defaults off. Folding router enablement into this work mixes a secret-manager change into a permissions change |
| HP-D8 Hub token | Accepted as written. The shape also names `hub`, with the same paths and `draft: true`, so break-glass is not a wider path on that repo | Leaving `hub` off matches the planning-PR class and leaves the hub token unrestricted on every content repo that gains a policy |

HP-D8 tightens break-glass on runner briefs. HP-D4 does not put the hub token on the MCP merge catalog. The hub token's existing non-MCP merge path in `assertCanMerge` stays break-glass.

## 7. Risks and guardrails

A draft that touches `.github/workflows/**` can change CI. The guard is the existing one for core paths: draft, review on, no auto-merge, branch protection, CODEOWNERS. Merging that pull request is `repos_pull_merge` by the hub-admin human principal only (HP-D4). A hub agent is refused. The runner token's `workflows` permission is limited to briefs that touch those paths (N3).

Widening path globs to the whole repo lets a brief open a pull request on Terraform, auth, and secrets templates. Merge class and the human gate still decide the merge. The brief is not a merge.

`policyFor` treats a missing principal as unrestricted. The default entry has to name every kind it intends to constrain (HP-D2, HP-D8).

The fleet operations guide still says the hub never edits a tenant content repo. That sentence is updated in the implementation pull request that makes F1 true, so the guide does not keep instructing the old refusal. This PRD does not edit the guide.

Spoke production publish is untouched (N2).

## 8. Rollout and verification

Phases follow the plan, section 5.1. Canary is a draft pull request on a non-production workflow file, then the Brightwire content repo. No chart pin and no fleet merge is part of accepting this PRD.

| Phase | Proves | Approves |
|---|---|---|
| This pull request | The decision list is readable | Casey |
| Chart shape and tests | A new content-repo entry includes workflow paths, draft, and the named principals, and is absent from tenant auto-merge | Reviewer on the class of that change. `charts/axle-hub/**` is class b in the merge-classes plan |
| Token and catalog | Conditional `workflows` permission; hub-admin catalog; negatives for the other roles | Same |
| Skill | `docs_read` returns the workflow and the list | Class a, reviewer |
| Fleet reconcile | The in-progress overlay matches the shape | Hub admin. Agent `bc-76bd00dc` |
| Proof, then Mac | One draft workflow pull request from the published list, then the stopgap is removed | Casey, on that machine |
| Router | Unchanged until its runbook | Separate |

## 9. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | USD 120 agent spend, about 3 agent-days, about 2 hub-admin hours | Plan section 7. Control API policy and token, MCP catalog tests, one skill, one fleet reconcile, one proof | 1.5 x (USD 180) |
| Run cost | USD 0 / month | No new service. Runner and CI minutes are the existing per-pull-request cost | USD 0 |
| Cost avoided | One-off workstation patches and repeated failed briefs | The 2026-10-21 session spent a turn on a local allow-list | |

## 10. Open questions for a human

None. HP-D1 through HP-D8 were accepted on 2026-10-21. HP-D4 was amended the same day (section 6). This pull request does not merge itself, and accepting the list does not change a cluster.

## 11. Sources

- `brightwire-ai/axle:docs/plan/hub-admin-permissions-plan.md` — how, file citations, rollout
- `brightwire-ai/axle:docs/architecture/identity-and-roles.md` — groups, service identities
- `brightwire-ai/axle:docs/architecture/axle-mcp.md` — tool families
- `brightwire-ai/axle:docs/prd/human-role-ladder-prd.md` — ladder, agents are not rungs
- `brightwire-ai/axle:docs/prd/operator-mcp-decisions-prd.md` — N3a hub runners
- `brightwire-ai/axle:docs/prd/hub-consolidation-prd.md` — hub-base, accepted with the plan in `brightwire-ai/axle#925`
- `brightwire-ai/axle:docs/plan/hub-consolidation-plan.md` — §4.7 fleet file shape, HC-D18
- `brightwire-ai/axle:docs/operations/fleet-operations-guide.md` — §§3–6
- `brightwire-ai/axle:docs/runbooks/axle-mcp-hub-runners.md` — human runner edge
- `brightwire-ai/axle:docs/runbooks/site-module.md` — App token writes workflows
- `brightwire-ai/axle:docs/templates/content-repo/README.md` — hand-edited Brightwire workflow
- `brightwire-ai/axle:docs/adr/ADR-011-mattermost-mention-router.md` — wake
- `brightwire-ai/axle:docs/skills/hub-admin/README.md` — `docs_read` skills
- `brightwire-ai/axle:services/control-api/src/auth.js` — `requireTenantScope`
- `brightwire-ai/axle:services/control-api/src/app.js` — tenant runner route
- `brightwire-ai/axle:services/control-api/src/siteprovision.js` — skip and App commit
- `brightwire-ai/axle:charts/axle-hub/values.yaml` — empty runner policy, auto-merge paths, mention router off
- Request of 2026-10-21 — the four blocks, agents `bc-76bd00dc` and `bc-73347de6`, the Mac stopgap. Those agents were not readable from this session
- Casey, 2026-10-21, on `brightwire-ai/axle#934` — HP-D1 through HP-D8 accepted; HP-D4 amended so a hub-admin human session gets `repos_pull_merge`
- `brightwire-ai/axle:services/control-api/src/repomerge.js` — class `a` merges for a hub agent; class `b` and `core` are refused for that caller
- `brightwire-ai/axle:docs/prd/governance-policy-prd.md` — green, yellow, and red names

## 12. Changelog

- 2026-10-21 — v0.1 draft for Casey's review. Docs only. No cluster change. `brightwire-ai/axle#934`
- 2026-10-21 — v0.2. Casey accepted HP-D1 through HP-D8. HP-D4 amended: a hub-admin human session also gets `repos_pull_merge`, red and core only for that principal. Docs only.
