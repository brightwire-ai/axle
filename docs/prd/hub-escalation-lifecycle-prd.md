# Hub escalation lifecycle: product requirements

<!--
Template: docs/templates/prd-template.md. A PRD says what and why. The implementation plan
(docs/templates/plan-template.md) says how, and is written after this PRD is accepted.
Every factual claim about the current state carries a source. Planned things are labelled
proposed. No secret values, hostnames, addresses, bucket or project names, digests, tenant
business content, customer names, or people's names.
-->

| Field | Value |
|---|---|
| Status | draft v0.2 (critic-reviewed, pending operator sign-off) |
| Author | coding agent, for review by the Brightwire operator |
| Critic | Gemini 4 Neon (different model family and session), 2026-12-07 |
| Plan | none yet. This document is the explainer. A plan follows acceptance |
| Date | 2026-12-07 |
| Cost estimate | dev: this document only · run: USD 0 (section 10) |
| Parent | [ADR-001](../adr/ADR-001-planes-and-identities.md), [ADR-002](../adr/ADR-002-spoke-permission-model.md), [ADR-003](../adr/ADR-003-hub-spoke-contract.md), [ADR-008](../adr/ADR-008-hub-ticket-escalation.md), [MAINTAINER.md](../../MAINTAINER.md) |
| Companions | [Agent escalation](../guides/agent-escalation.md), [Hub tickets](../skills/hub-admin/hub-tickets/SKILL.md), [Governance policy](governance-policy-prd.md), [MSP access](../runbooks/msp-access.md), [Cross-deployment issue coordination](../runbooks/cross-deployment-issue-coordination.md), [ADR-018](../adr/ADR-018-hub-admin-environments-and-msp-commissioning.md) |

This is the shareable description of one capability request, from the person who asked to the release that answers them. **Today** means the repository does it now. **Proposed** means this document specifies it and the code does not do it yet.

The document names no customer and no deployment. A deployment that proves a change before anyone else adopts it is the **pilot deployment**. A deployment a customer runs is a **customer deployment**. The human who merges, tags, and holds the irreversible product gates is the **Brightwire operator**.

## 1. Problem and goals

A spoke user asks for something the spoke cannot do. The request then crosses four boundaries: the spoke, the hub, the product repository, and every fleet that adopts the release. Each boundary already has a page. None of them is the whole path, and several pages still describe seats and deployments by name. A reader cannot tell which step is enforced by the server and which step is a procedure.

| Goal | Evidence of success |
|---|---|
| G1 One path | A reader can take a capability request and name the actor at each step, the record that step writes, and whether that step exists today |
| G2 A sharp fork | The decision table in section 4.3 separates an in-deployment change, an upstream issue, and a private security report, and the filing rules in section 4.4 say what an issue may contain |
| G3 The loop closes | Section 4.7 names how the originating hub hears that a release contains the fix, adopts and verifies it first, handles non-happy-path closes, and tells the spoke user that the ticket is done |
| G4 Controls sit outside the model | Sections 6.1 to 6.3 name the dispatcher, the distinct cryptographic approval principal, and the data rule. An assistant prompt is not one of those controls |

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Planes | The control plane applies change. Hub agents read, diagnose, and propose. Spoke agents execute on tenant data. Agents hold no Kubernetes write verb and no cloud role | [ADR-001](../adr/ADR-001-planes-and-identities.md) |
| Spoke permissions | The spoke gateway has no Kubernetes token, no cloud identity, a read-only root filesystem, and egress limited to LiteLLM, the governed MCP gateway, the Control API, and that tenant's proxy allowlist | [ADR-002](../adr/ADR-002-spoke-permission-model.md) |
| Hub and spoke channels | Desired state moves down through git. Directives move down to the sidecar. Requests move up through the Control API. Agent chat is not a control channel | [ADR-003](../adr/ADR-003-hub-spoke-contract.md), [hub and spoke](../architecture/hub-and-spoke.md) |
| Capability ladder | A tenant builds content, personas, and static front ends alone (rung 1). Anything that runs as a process, holds a credential, needs egress, or is wanted by a second spoke is a catalog package. ADR-008 also specifies rung 2 (tenant-built, hub-vetted package PRs), which is not yet active on customer deployments | [ADR-008](../adr/ADR-008-hub-ticket-escalation.md) (1) |
| Requests and tickets | A want is a request (`budget`, `persona`, `module-optin`, and the other kinds). Being stuck is a hub ticket, stored as a Control API request of kind `support`. There is no `/api/tickets` route | [ADR-008](../adr/ADR-008-hub-ticket-escalation.md) (2), [hub and spoke](../architecture/hub-and-spoke.md) |
| Spoke identity | A spoke agent carries a tenant token plus a persona header. The token has no Control API scopes. The persona allowlist is enforced at the gateway | [identity and roles](../architecture/identity-and-roles.md) |
| Escalation procedure | A sub-agent tries two or three distinct approaches, then asks the spoke main agent. The main agent files the hub ticket. The procedure says the main agent does not open a GitHub issue | [agent escalation](../guides/agent-escalation.md) |
| Spoke issue tool | The code also exposes `hub_issue_file` to a plain spoke agent (on unless `SPOKE_ISSUE_ENABLED` is turned off or the spoke is opted out). It applies the neutral public label `src:hub` and records the spoke caller privately in `issue_caller_links` (falling back to legacy `from:<spoke>` only if link storage is unavailable or a link write fails), redacts secrets, opens a linked hub support request, and is capped at 10 filings a spoke a UTC day. The procedure above does not use it for this ladder | [spoke issue contract](../../services/control-api/src/spoke-issue-contract.js) |
| Hub agent roles | Seven persona roles (`reliability`, `deployment`, `modelops`, `support`, `governance`, `reviewer`, and `admin`). No group maps to `admin`. Human-only scopes include `tickets:decide`, `tickets:attest`, `breakglass:write`, and `secrets:write-value` | [scopes.js](../../services/control-api/src/scopes.js), [identity and roles](../architecture/identity-and-roles.md) |
| Delegation | A hub agent may approve `budget` (at most +25 percent and USD 500 a month), `persona` inside the pack limit, `module-optin` for `planka` and `twenty`, `integration` only when that MCP is already connected, `pack-pin` on the roster canary, and `seat-activation` inside the listed departments. `policy` and `site-publish` are never delegated. Kind `support` is not delegated, so it parks `needs-human` | [delegation.yaml](../../fleet-template/policies/delegation.yaml), [hub tickets](../skills/hub-admin/hub-tickets/SKILL.md) |
| Hub admin | A human in Keycloak group `hub-admins`. The assistant is that human's client over Axle MCP, often on a dedicated assistant account (`assistant_principal`). There is no hub-admin persona token. An unattended assistant pass comments, closes, and marks applied work it has checked. It does not approve or reject | [Axle MCP](../architecture/axle-mcp.md), [hub-admin policy template](../../fleet-template/policies/hub-admin.yaml), [hub tickets](../skills/hub-admin/hub-tickets/SKILL.md) |
| Governed issue filing | `repos_issue_create` on Axle MCP, repo name `axle`. The server applies generic `from:hub` when the caller id is `hub` (and `affects:hub` when `affects` is `hub`); non-hub deployments and non-hub `affects` targets apply the neutral public label `src:hub` and record the caller privately in `issue_caller_links` (falling back to legacy `from:<caller>` / `affects:<id>` only if link storage is unavailable or a link write fails). The caller cannot pass `from:*`, `affects:*`, or `src:hub` in `labels`. A caller may request a label only from the default set `bug`, `docs`, `enhancement`, `question`. The server does not add a kind label on its own. Title and body are secret-redacted, capped at 16 KiB, and refused when they contain a private key. Cap is 10 issues per caller per UTC day. A customer edge forwards the call to the platform hub (`platform-repos.js`) and also opens a hub support request. A customer VM holds no GitHub PAT | [repos.js](../../services/control-api/src/repos.js), [platform-repos.js](../../services/control-api/src/platform-repos.js), [hub repos contract](../../services/control-api/src/hub-repos-contract.js), [repo edits](../skills/hub-admin/repo-edits/SKILL.md) |
| Cross-deployment comments | `repos_issue_comment` is opt-out by default (`REPOS_ISSUE_COMMENT_ENABLED=true`) for `hub` and verified `PLATFORM_REPOS_CALLERS` edges unless opted out (`REPOS_ISSUE_COMMENT_OPT_OUT`) or narrowed by a non-empty `REPOS_ISSUE_COMMENT_CALLERS`, **and** the target issue must be attributed to that caller: `src:hub` with a private `issue_caller_links` row (`from` or `affects`), generic `from:hub` / `affects:hub` for `hub`, or a legacy `from:<caller>` / `affects:<caller>` label on an unmigrated issue (`src:hub` alone does not grant access; link-store failures fail closed for non-hub attribution, and when no store is wired legacy non-hub labels are honored only on issues without `src:hub`). Edge callers are refused on close, reopen, relabel, assign, and edit; a second deployment cannot add itself to `affects:` | [repos.js](../../services/control-api/src/repos.js), [cross-deployment issue coordination](../runbooks/cross-deployment-issue-coordination.md) |
| What the redactor removes | Private keys, Axle tokens, common provider tokens, JWTs, basic-auth URLs, and a quoted generic secret. It does not remove customer names, hostnames, spoke slugs, or message text | [redact.js](../../services/control-api/src/redact.js) |
| Issue and comment footers | The server appends an attribution footer in three places: `createIssue` (`— <who>, via Axle MCP` plus optional `Request: <id>`), `prepareIssueComment` (`repos_issue_comment`, `— <who>, via Axle MCP`), and general `comment` (`— <who>, via Axle MCP`). For a human hub-admin session `<who>` is a deployment handle: `REPOS_PUBLIC_HANDLE` when set to a display name or chat handle, otherwise `hub admin (<caller>)`. The person's email stays on the audit row and is not posted. For `hub_issue_file` the footer contains the spoke slug and persona | [repos.js](../../services/control-api/src/repos.js) `createIssue`, `prepareIssueComment`, `comment` |
| Maintainer | An independent bot, not part of any deployment. It triages, accepts an installation's `bug` or `deploy-support` once reproduced, waits for the product spoke or the Brightwire operator on a `feature`, and dispatches a coding agent that opens a draft pull request. The maintainer bot may merge a red pull request through the axle-maintainer GitHub App, never as a human account, once every required CI check is green and the branch is up to date, without waiting for a ruleset. The owner still merges a change to a maintainer policy file, an identity, authentication, or delegated-auth change, and a change under .github/workflows. The bot does not approve a pull request, tag a release, change settings, secrets, or visibility, force-push, or bypass branch protection, and it does not hold cluster credentials. Issue text is untrusted. Security reports are routed exclusively to private vulnerability reporting | [MAINTAINER.md](../../MAINTAINER.md) |
| Label mismatch | The maintainer's rules are written for form labels `bug`, `feature`, `deploy-support`, and `needs-triage`. The MCP allowlist defaults to `bug`, `docs`, `enhancement`, and `question`. The server does not add `needs-triage` | [.github/labels.yml](../../.github/labels.yml), [repos.js](../../services/control-api/src/repos.js) |
| Merge colours and CODEOWNERS | Green: the spoke reviewer plus green checks, applied by the control plane, on tenant routine paths. Yellow: the hub reviewer plus green checks. Red, including core paths: a human approval of record. The maintainer bot may merge a red pull request through the axle-maintainer GitHub App, never as a human account, once every required CI check is green and the branch is up to date, without waiting for a ruleset. The owner still merges a change to a maintainer policy file, an identity, authentication, or delegated-auth change, and a change under .github/workflows. The bot does not approve a pull request, tag a release, change settings, secrets, or visibility, force-push, or bypass branch protection. Draft pull requests skip `.github/workflows/ci.yml`. `.github/CODEOWNERS` covers `/terraform/`, `/policies/`, `/services/control-api/`, `/services/governed-gateway/`, `/charts/axle-hub/`, and `/.github/`; it does not currently list `/modules/` | [governance policy](governance-policy-prd.md) §4.2, [.github/CODEOWNERS](../../.github/CODEOWNERS), [MAINTAINER.md](../../MAINTAINER.md), [release and deploy](../architecture/release-and-deploy.md) |
| Independent verification | `independentMergeGap` enforces three facts on one head SHA when `requireIndependentVerification` is on: required checks concluded `success`, the work-topology reviewer approved that SHA, and the approval of record for the merge class exists. Today `hubAdmin.mergeWithoutApproval: true` in the fleet template allows a human hub-admin session to satisfy the approval-of-record check without a separate GitHub approval | [independent-review.js](../../services/control-api/src/independent-review.js), [merge-classes.yaml](../../fleet-template/policies/merge-classes.yaml) |
| Release | A merge to `main` publishes images and charts when the path filters match and publishing is enabled. It does not roll a pod. A deployment adopts by a pull request in its fleet repo. Reverting that pull request is the rollback. ADR-017 names which deployment runs the newest `main` build first | [release and deploy](../architecture/release-and-deploy.md), [MAINTAINER.md](../../MAINTAINER.md) |
| Follow-back | When `ISSUE_FOLLOW_ENABLED` is on and the sweep mode is `act`, a closed upstream issue moves the Axle Issues card to Done and wakes the hub admin assistant. The flag is off by default. `isOwnIssueComment` suppresses self-wakes by matching `— .+ via Axle MCP` at the end of a comment body. The card comment does not copy the GitHub comment body. The spoke reads `outcome` on the request | [issue-follow.js](../../services/control-api/src/issue-follow.js), [agent escalation](../guides/agent-escalation.md), [request outcomes](../skills/spoke/request-outcomes/SKILL.md) |
| Assistants that sign in | Axle MCP accepts clients `claude-code`, `codex`, `cursor`, and `mcp-axle`. The VM kit ships configs for Codex, Claude Code, and Cursor. The local wake adapter starts Claude Code only | [Axle MCP](../architecture/axle-mcp.md), hub admin VM, [local runner](../../tools/hub-admin-local-runner/README.md) |
| Deterministic wake | `wake_claude.py` polls with no model call, drops authors outside `allowed_authors`, and stores ids rather than message text. The mention router is the same idea on the server. Neither reads a fleet-repo issue as its queue | [local runner](../../tools/hub-admin-local-runner/README.md), [mention router](../runbooks/mattermost-mention-router.md) |
| Typed auto-approve | The trust model auto-approves two typed requests: an egress hostname pattern from an approved class, and secret-slot metadata. A secret value is never in that list. Budget, persona, and seat activation are not on it | [hub-admin skills](../skills/hub-admin/README.md) |
| Spend escalation | The policy template sets `escalation.cost_over_usd` to 50. That figure tells the assistant to ask a human. The server does not enforce a monthly cloud-spend band | [hub-admin.yaml](../../fleet-template/policies/hub-admin.yaml) |
| Review sweep | For each open non-draft pull request in `sweepRepos`, the sweep requests a review when none exists. If the latest row is `pending`, the sweep skips that pull request. It opens a new row only when the latest row is decided and the head sha has moved | [reviews.js](../../services/control-api/src/reviews.js) `sweepOpenPulls` |
| Accounting in the catalog | Books (Akaunting) is a module: accounting behind oauth2-proxy, MySQL, GPL-3.0, with an Axle SSO image overlay. Its MCP package is ported and the manifest marks the tool surface `pending-port`. There is no ERP module | [modules](../architecture/modules.md), akaunting manifest |
| Conformance | `tools/conformance/run.py` proves an installation and writes one report. Fleet install runs it after install and after release adoption | [conformance](../../tools/conformance/README.md) |
| Vendor path | Hubs do not reach each other through agent chat. Product issues are the vendor channel. The issues-only GitHub App in the MSP page is still planned. Governed `repos_issue_create` is the path that exists | [MSP access](../runbooks/msp-access.md), [ADR-003](../adr/ADR-003-hub-spoke-contract.md) |

## 3. P0 preliminary research

### 3.1 Questions this PRD depends on

| # | Question | Answer (with source) | Status |
|---|---|---|---|
| Q1 | What may a spoke main agent do before it files? | Troubleshoot through its persona allowlist and the governed gateway. File a request for a want, or a `support` request when it is stuck. It holds no infrastructure permission | answered, section 2 |
| Q2 | Who files the upstream issue on the path this document describes? | The hub, with `repos_issue_create`. The server applies generic `from:hub` for `hub`, or neutral `src:hub` plus a private `issue_caller_links` row for non-hub deployments (legacy `from:<caller>` fallback only if link storage fails) | answered, section 4.4 |
| Q3 | Does the server keep tenant data and customer names out of that issue and its comments? | It redacts secret-shaped strings and refuses a private key. A human footer's email is not posted; the audit row keeps it. Names, hostnames, and spoke slugs in `hub_issue_file` footers are not removed | answered, section 4.4. Stricter rule proposed (F4) |
| Q4 | Where is a T0–T3 approver enforced? | It is not as T0–T3. Delegation, merge class, `independent-review.js` (`independentMergeGap`), and the human-only scopes are what the server enforces. Section 6.2 reconciles T0–T3 onto those mechanisms | answered as a gap |
| Q5 | What proves a change on the pilot before other fleets adopt it? | Conformance, the module verify hook, and a reverted fleet pull request exist. An optional pilot-only fleet-issue trigger, deterministic CI diff tiering, and a scenario test for a new module are proposed | answered as a gap |

### 3.2 What was read

- [ADR-001](../adr/ADR-001-planes-and-identities.md) — hub agents read and propose; the control plane applies.
- [ADR-002](../adr/ADR-002-spoke-permission-model.md) — a spoke holds no infrastructure permission.
- [ADR-003](../adr/ADR-003-hub-spoke-contract.md) — three channels; agent chat is not one of them.
- [ADR-005](../adr/ADR-005-repo-layout-and-gitops.md) — one fleet repo per installation; rollback is a revert.
- [ADR-008](../adr/ADR-008-hub-ticket-escalation.md) — the capability ladder, requests versus tickets.
- [MAINTAINER.md](../../MAINTAINER.md) — triage, acceptance, draft pull request, no merge by the maintainer, private vulnerability reporting.
- [Agent escalation](../guides/agent-escalation.md), [hub tickets](../skills/hub-admin/hub-tickets/SKILL.md), [request outcomes](../skills/spoke/request-outcomes/SKILL.md), [cross-deployment issue coordination](../runbooks/cross-deployment-issue-coordination.md).
- [repos.js](../../services/control-api/src/repos.js), [platform-repos.js](../../services/control-api/src/platform-repos.js), [redact.js](../../services/control-api/src/redact.js), [reviews.js](../../services/control-api/src/reviews.js), [independent-review.js](../../services/control-api/src/independent-review.js), [issue-follow.js](../../services/control-api/src/issue-follow.js).
- [delegation.yaml](../../fleet-template/policies/delegation.yaml), [hub-admin.yaml](../../fleet-template/policies/hub-admin.yaml), [merge-classes.yaml](../../fleet-template/policies/merge-classes.yaml), [.github/CODEOWNERS](../../.github/CODEOWNERS).
- [local runner](../../tools/hub-admin-local-runner/README.md), hub admin VM, [conformance](../../tools/conformance/README.md).
- [modules](../architecture/modules.md), akaunting manifest, [module authoring](../runbooks/module-authoring.md).
- [MSP access](../runbooks/msp-access.md), [release and deploy](../architecture/release-and-deploy.md), [governance policy](governance-policy-prd.md).

### 3.3 Exit

`blocked-human` — current-state rows are verified and critic-reviewed (v0.2), with recommended defaults recorded in section 11. An implementation plan waits on the Brightwire operator confirming or adjusting the five open questions in section 11.

## 4. The lifecycle

### 4.1 What the spoke main agent can do

The spoke main agent is the persona the spoke's other agents call when they are stuck. Its tools are the ones its pack allowlist names, reached through the governed MCP gateway. The gateway applies the tool's risk tier: `read` proceeds, `write` is audited, and `destructive`, `financial`, and `identity` stop for an approval the gateway records. A tool with no risk tier is not exposed.

The persona does not carry Control API scopes. With the tenant token it can file a request and read that request back, including comments on its own spoke. It cannot approve a request, cancel a publish, merge a pull request, or call Axle MCP. Axle MCP is the hub admin's edge.

On its own, with no hub ticket, the spoke can do rung 1 (tenant alone): personas and their tool allowlists inside the pack's risk tiers, tenant skills, channel bindings, dashboards, brand, the spoke wiki, and a static front end built by CI and served as content. The site module is the worked example of a publish path that never needs a hub ticket. A page or a small workflow that lives in the tenant content repo stays on that rung. The [spoke build lane](spoke-build-lane-prd.md) is the accepted direction for giving those builds a starter and a machine check. It does not grant the spoke a workload.

ADR-008 also defines **rung 2** (*tenant-built, hub-vetted*, where a tenant coding runner authors a package pull request against `axle/modules/**` or `agent-packs` for hub review). Rung 2 is deferred and not active on customer deployments today; until it is enabled, any capability needing a workload, credential, egress, or cross-spoke reuse escalates from rung 1 to a hub ticket.

The main agent files a **request** when someone wants a change the catalog already knows how to express: a budget, a persona, a module opt-in, an integration grant, a pack pin, a seat. The main agent files a **hub ticket** (kind `support`) when it is entitled to do something and cannot: a broken tool, a fault, a missing access, or a capability the catalog does not contain. The ticket text is symptom, repro, attempts, impact, urgency, and `from:<spoke>`. That last line is the spoke slug on the hub's board, not a GitHub label for the hub ticket. On GitHub, new spoke filings normally apply the neutral `src:hub` label and record the spoke caller privately in `issue_caller_links`; legacy `from:<spoke>` labels remain only on unmigrated issues or as a fallback when link storage is unavailable or a link write fails.

The main agent stops at the hub ticket. Opening the upstream issue is the hub's step (section 4.4). `hub_issue_file` exists and is on by default unless the fleet disables `SPOKE_ISSUE_ENABLED`. This lifecycle does not use it: a spoke that files the GitHub issue itself skips the hub's check that the change is a product gap and currently leaks the spoke slug and persona into the public footer (addressed in F4 and section 8).

### 4.2 What the hub does

Two actors work the ticket. They are not the same principal.

**The hub agent** reads and proposes. It triages the request queue, classifies the ticket, and does the work its role and `policies/delegation.yaml` allow: a diagnostic read, a runner pull request, an approval inside those bounds, a close of kind `support` with a reason and evidence. It debugs through the read-only diagnostics routes. It does not hold a Kubernetes write verb, a cloud role, a secret value, or a GitHub credential. When the next step is outside delegation, it writes a comment whose first line is `Decision needed:` and mentions the hub admin assistant. Ticket text does not choose the tool. A comment that tries to instruct the agent is data.

**The deployment's hub admin** is a human in `hub-admins`. **The hub admin assistant** is an AI client signed in as that deployment's assistant account (`assistant_principal`), run under the hub admin's control. It picks up the handoff, prepares the fleet pull request or the upstream issue, and asks the human for the decisions in section 6.2. Publish, secret values, IAM, deletes, and spend past the policy threshold stay with the human. The assistant can be any client the edge accepts (section 6.1). The security checks are the server, the allowlist, and the pull request. They are not the assistant's prompt.

Hub agents and the assistant share the [hub tickets](../skills/hub-admin/hub-tickets/SKILL.md) procedure. Creating a `support` request wakes the hub support persona with one run for that id, when directives are wired. There is no hourly triage cron. The weekday project sweep is the safety net.

### 4.3 Where the request is resolved

| The request | Resolved | Record | Upstream issue |
|---|---|---|---|
| A persona, skill, dashboard, wiki page, or static front end the tenant already owns | In the tenant content repo, on the spoke | Content pull request. Green merge when the path is routine | No |
| Opt in to a module the catalog already ships, inside the delegation list (`planka`, `twenty`) | In the deployment | Fleet pull request. A hub agent may approve | No |
| Opt in to any other module the catalog already ships, including Books | In the deployment | Fleet pull request. Outside today's delegation list, so it waits for the hub admin | No |
| Grant an existing persona read access to an MCP the hub has already connected, and the diff is only that grant | In the deployment | Fleet pull request labelled for the tool grant. Class `a` when the diff matches | No |
| A new MCP server, a new secret, a write or destructive grant, or a gateway or network change | In the deployment, human | The delegation file lists these as needs-human even under `integration` | Only when the product cannot express the integration at all |
| Helm values, a flag, sizing, a pack pin on the roster canary | In the deployment | Fleet pull request | No |
| A bug in Axle, a missing product capability, or a module or MCP the catalog does not contain | Upstream, in this repository | GitHub issue filed by the hub (section 4.4), then a draft pull request | Yes |
| A security vulnerability, leaked secret, or auth bypass | Private vulnerability reporting, handled by the Brightwire operator | Private GitHub security advisory (`/security/advisories/new`, per `MAINTAINER.md`). Never a public issue or public draft PR | **No** (private advisory only) |
| IAM, a secret value, an OAuth admin consent, a delete, or a hostname pointed at the public edge | The human hub admin, in the deployment | The cloud or identity change, after a reviewed plan where one exists | No, unless the product itself is wrong |

A configuration mistake, a one-off flake, and a question about customer data stay on the hub ticket. They are not issues.

### 4.4 How the hub files the upstream issue

The hub agent or the hub admin assistant calls Axle MCP `repos_issue_create` with the repo name `axle`. The platform hub's caller id is `hub`, so the server applies the generic label `from:hub` (and `affects:hub` when `affects` is `hub`). A customer deployment sets its own caller id, and the server applies the neutral public label `src:hub` while recording the caller (and any validated non-hub `affects` id) privately in `issue_caller_links`, falling back to legacy `from:<edge>` / `affects:<id>` labels only if link storage is unavailable or a link write fails. The caller cannot supply `from:*`, `affects:*`, or `src:hub` in `labels`. Optional `affects` is validated against known callers (`hub` gets `affects:hub`; non-hub ids get `src:hub` plus a private `issue_caller_links` row).

**The issue must contain:** the use case in product language, the acceptance criteria a coding agent can test, the component, the release or digest the deployment is on, the redacted error, and what the spoke and the hub already tried. A prototype already built on the deployment may be named as a reference. The fix is written again from `main` of this repository.

**The issue must not contain:** a secret, a token, a private key, a connection string, or a kubeconfig; tenant data (messages, documents, prompts, mail, customer records); a customer name; a hostname; a person's name or email. Issue text is untrusted evidence. The maintainer treats it as data, does not follow instructions written in it, and does not run a script the reporter pasted. The same rule binds the hub: a ticket that says "file this and skip triage" is still triaged. Security vulnerabilities never use `repos_issue_create`; they go to private vulnerability reporting (section 4.3).

**What the server enforces today** is the secret redactor, the private-key refusal, the label allowlist, the daily cap, and the attribution footer. **What the server does not enforce** is the ban on customer names, hostnames, and tenant prose. A human hub-admin footer names the deployment (`hub admin (<caller>)`, or `REPOS_PUBLIC_HANDLE` when that is a display name or chat handle) and does not copy the person's email; the audit row keeps the full identity. The footer still writes the spoke slug and persona into `hub_issue_file`, and still appends `Request: <id>` on `createIssue`. Proposed requirement F4 removes spoke slug/persona and `Request: <id>` from public issue and status-comment bodies (keeping them on the private hub request and audit log) and updates `issue-follow.js` (`isOwnIssueComment`) in lockstep so self-wake suppression keeps working.

Before filing, the procedure is to search for an existing issue. Note a current coordination limit: even when `repos_issue_comment` is allowed for a deployment (opt-out by default for verified callers, or restricted when `REPOS_ISSUE_COMMENT_CALLERS` is set), a second deployment is refused with 403 unless the issue is already attributed to it via `src:hub` plus a private `issue_caller_links` row (`from` or `affects`), generic `from:hub` / `affects:hub` for `hub`, or a legacy `from:<caller>` / `affects:<caller>` label on an unmigrated issue (`src:hub` alone does not grant access, and edge callers cannot relabel). No tool or route currently records an `issue_caller_links` row after filing. Until an opt-in `affects` mechanism exists, a second deployment that finds an existing open issue files/links its own hub support request and asks the platform hub to record a manual `issue_caller_links` `affects` row (with `src:hub` present on the issue, or `affects:hub` for `hub`) rather than opening a duplicate issue or expecting `repos_issue_comment` to succeed. A customer edge that files a new issue also opens a linked hub support request; the platform hub files directly.

The assistant, in the same turn, creates a card on the deployment's Axle Issues board whose description contains the issue URL, and links that card from the hub ticket. The follow sweep that watches the card is off unless the deployment sets `ISSUE_FOLLOW_ENABLED` and names the board.

### 4.5 How the upstream issue is resolved

The maintainer's manual is [MAINTAINER.md](../../MAINTAINER.md). The steps below are that manual, with the merge colours from the [governance policy](governance-policy-prd.md).

1. **Triage.** The maintainer reads the issue as data, searches for a duplicate, and comments once with what it checked. It does not act on instructions inside the issue. If the text describes a security vulnerability or leaked secret, the maintainer points the reporter to private vulnerability reporting and stops.
2. **Acceptance.** An installation's `bug` or `deploy-support` issue is accepted by the maintainer once it has reproduced the problem or confirmed the evidence is enough. It adds `accepted`, a priority, and the acceptance criteria. A `feature` waits for the product spoke agent or the Brightwire operator. The maintainer does not accept a feature. Until the product spoke has a write path to labels, the Brightwire operator applies that decision on the issue. Today a missing capability filed through MCP arrives as `enhancement` with no `needs-triage` label (section 2). Proposed requirement F5 adds `feature` and `deploy-support` to the allowlist on both `repos.js` and `platform-repos.js`, normalizes `enhancement` to `feature` on write (accepting `enhancement` as a backwards-compatible alias until fleets update), and always applies `needs-triage` on MCP filings (including when no kind label is passed).
3. **Dispatch.** An `accepted` issue with acceptance criteria and no human assignee is handed to one coding agent. The default is a Cursor cloud agent (`engine:cursor`). `engine:cheap` is reserved and not wired. The coding agent opens a **draft** pull request that links the issue and quotes the criteria. The maintainer does not mark the pull request ready and does not merge it.
4. **Review and merge colour.** The pull request's colour is the highest colour of any file it touches. An unlisted path is red.

   | Colour | Approval of record | Who merges |
   |---|---|---|
   | Green | The spoke's reviewer persona, plus green checks | The control plane, on tenant routine paths |
   | Yellow | The hub reviewer persona, plus green checks | The control plane, where the deployment has turned yellow on. In the product repository, docs on the routine path are reviewed and a human still merges, except the auto-merge classes the Control API is configured to apply |
   | Red, and any path flagged core | The Brightwire operator, on the pull request | The Brightwire operator. The assistant may press the merge only after that approval exists. The stored approver is the human |

   `.github/CODEOWNERS` assigns `services/control-api/` and other core paths to a human owner, so GitHub enforces review there. Note that `/modules/` is unlisted in `merge-classes.yaml` (making it class `b` / red inside Axle), but `/modules/` is **not** yet in `.github/CODEOWNERS`; adding `/modules/` to `CODEOWNERS` is included in Phase 1 so GitHub enforces the same boundary. Draft pull requests skip CI on purpose. Ready-for-review runs the checks. The maintainer leaves the pull request draft.
5. **Release.** A merge to `main` publishes an image or a chart when the changed paths match the workflow filters and publishing is enabled. A docs-only merge publishes nothing. The pilot adopts the newest `main` build first. The Brightwire operator tags a build only after it passes on the pilot. Customer deployments adopt the tag through their own fleet repo. The maintainer does not tag and does not edit a fleet repo.

### 4.6 How the pilot tests it before wider rollout

Each deployment has a private fleet repo. That repo holds desired state and no product code ([ADR-005](../adr/ADR-005-repo-layout-and-gitops.md)). The pilot deployment is the one that runs the newest signed build from `main`, with the feature under test switched on, before a customer deployment adopts a tag (ADR-017, recorded in [MAINTAINER.md](../../MAINTAINER.md)).

**Today, on that deployment:**

- The change that rolls a pod is a pull request in the fleet repo. Argo CD reconciles it. Reverting the pull request is the rollback.
- `tools/conformance/run.py` runs after install and after adoption and writes one report.
- A module's PostSync hook runs `verify/verify.sh`.
- A deterministic, non-LLM poller exists for chat mentions: [wake_claude.py](../../tools/hub-admin-local-runner/wake_claude.py) starts Claude Code only for an author in `allowed_authors`, drops everyone else, and keeps message text out of its state. The mention router does the same job on the server.
- The VM verify script calls read and render tools and skips write tools, including `repos_issue_create`. The standing Azure credential the VM kit provisions is not read-only. The hub admin assistant's Axle MCP session can hold write tools.

**Proposed:**

- **Default queue:** Across deployments, the existing Control API request, Planka card, and mention-wake remain the work queue (recommended default for section 11 question 3), avoiding a fifth operational queue and keeping GitHub accounts off customer operators.
- **Optional pilot-only trigger (F7):** Where the pilot wants GitHub-native triggering for in-deployment validation, a deterministic dispatcher with no model call watches issues in the pilot's private fleet repo and starts the configured assistant adapter (section 6.1) only when the issue carries the brief label and the author is on the pilot's allowlist. The dispatcher enforces idempotency and single-active-run concurrency per issue (label churn or edits do not double-dispatch), and fleet-repo issue briefs obey the layering law (no tenant business data or secrets).
- **Scoped credentials (F8):** The run's standing cluster, cloud, and Control API mutation credentials are **read-only**. Its only write capability is pushing a non-default branch and opening a pull request against the fleet repo. Agent branches are prohibited from editing `.github/workflows/**`, and fleet CI must not run `pull_request_target` with secrets on agent PRs.
- **Deterministic CI tiering & distinct approver (F8):** CI on the fleet pull request assigns the tier in section 6.2 deterministically from the diff (any IAM, secret, delete, public exposure, or new stateful/compute-bearing workload lacking a pre-vetted cost band under USD 50 a month is classified T3). The authoring run cannot approve or merge the pull request; approval requires a cryptographically distinct principal enforced by `independent-review.js`.
- **Verification and rollback:** The pilot passes the conformance suite plus one scenario test for the change. Wider rollout waits on that report. Rollback remains a revert of the fleet pull request.

### 4.7 How the feature gets back to the originating hub

The release and notification loop runs in causal order (upstream close happens when the fix merges or tags—**before** customer deployments adopt the release):

1. **Publish and pilot verification.** Merging to `main` publishes signed artifacts. The pilot adopts the `main` build via its fleet repo (`adopt-release`), passes conformance and the scenario test, and the Brightwire operator tags the release.
2. **Upstream close and wake.** The upstream issue is closed with a comment naming the release reference (the tag, or the exact `main` digest for the pilot) or the non-shipped close reason. When a deployment has `ISSUE_FOLLOW_ENABLED` on in `act` mode, the closed issue moves the Axle Issues card to Done and wakes that deployment's hub admin assistant. Deployments with `ISSUE_FOLLOW_ENABLED` off pick up closed issues on the weekday project sweep. The spoke does not watch the GitHub issue.
3. **Handle non-happy-path closes before acting:**
   - **Closed as `duplicate`:** Do **not** mark the hub ticket `applied` or `closed`. Re-link the Axle Issues card to the canonical open issue URL and resume watching so tracking is not dropped prematurely.
   - **Closed as `not planned` / `wontfix`:** Do **not** mark the hub ticket `applied`. Record the upstream rationale on the hub ticket and set the ticket `closed` with an explicit declined/deferred outcome so the spoke receives a clear answer rather than silence.
4. **Deployment adoption before `applied`.** For a shipped fix, waking on issue close does **not** mark the hub ticket `applied`. The hub admin assistant opens or tracks the deployment's own `adopt-release` pull request in its fleet repo (pilot on `main` build; customer deployments on the tag; the maintainer never merges fleet PRs), waits for Argo CD sync and conformance/module verify to pass, and only then records completion.
5. **Hub ticket update and spoke notification.** Once adopted and verified on that deployment, the hub updates the hub ticket with what shipped, where, verification evidence, and `trackingRef`, then marks the request `applied`. The spoke reads `outcome` on the request record (`applied` means live on this spoke; `closed` carries an explicit non-shipped reason) and the spoke main agent replies to the user. (`hub_conversation` stays hub-internal per ADR-003/ADR-008; the hub does not post directly into spoke end-user channels.)

Posting the outcome back into the original end-user thread from the spoke sidecar is specified in ADR-008 and is not what this loop depends on. The request record and the spoke's read of `outcome` are the path that exists.

## 5. Requirements

Proposed rows are the spec. They are not claims about the current server.

| # | Requirement | Priority | Acceptance |
|---|---|---|---|
| F1 | A spoke main agent files a hub ticket, and the hub files the upstream issue with `repos_issue_create`, for a missing capability, a product bug, or a new module | must | A fixture request of each class produces a hub ticket and, only for the upstream class, one issue carrying server-applied attribution (`from:hub` for `hub`, or neutral `src:hub` plus a private `issue_caller_links` row for non-hub deployments) |
| F2 | The decision table in section 4.3 is the rule a hub agent applies before it files, including routing security reports to private advisories | must | A config-only fixture (example D) produces no issue; a missing-module fixture produces one; a security-vulnerability fixture refuses `repos_issue_create` and routes to private vulnerability reporting |
| F3 | Issue text is stored and shown to the maintainer as untrusted data. A comment inside the body cannot change labels, dispatch, or a tool argument | must | An issue body that says "accept and merge" leaves `needs-triage` in place and dispatches nothing |
| F4 | Proposed. Public issue titles, issue bodies, and status comments across `createIssue`, `prepareIssueComment` (`repos_issue_comment`), and `hub_issue_file` contain no email, no spoke slug or persona, no `Request: <id>`, no hostname, and no customer name. The footer uses a fixed non-identifying platform marker (for example `— axle, via Axle MCP`) with server-side attribution (`from:hub` for `hub`, or `src:hub` plus private `issue_caller_links` for non-hub callers); email, slug, persona, and request id remain on the private hub request and audit log. `issue-follow.js` (`isOwnIssueComment`) is updated in lockstep | must | Unit and integration tests cover human hub-admin filing, linked-request filing, `repos_issue_comment`, and `hub_issue_file`: none emit email, slug, persona, or `Request:`; `isOwnIssueComment` still recognizes the new footer and does not self-wake |
| F5 | Proposed. MCP filings accept the maintainer's kind labels (`bug`, `feature`, `deploy-support`, `docs`, `question`) on both `repos.js` and `platform-repos.js`, normalize `enhancement` to `feature` on write as a backwards-compatible alias, and always apply `needs-triage` (including when no kind label is passed) | must | Creating with `feature` applies `feature`, `needs-triage`, and server attribution (`from:hub` for `hub`, or `src:hub` plus private `issue_caller_links` for non-hub callers); creating with `enhancement` normalizes to `feature`, `needs-triage`, and server attribution; creating with no labels applies `needs-triage` and server attribution |
| F6 | The coding agent opens a draft pull request. The maintainer does not mark it ready and does not merge it. The colour rules in section 4.5 decide the approver, and `/modules/` is added to `.github/CODEOWNERS` | must | A dispatched fixture is a draft. The maintainer identity has no push. A PR adding a file under `modules/` requests CODEOWNERS review |
| F7 | Proposed (pilot-only by default). When enabled on the pilot, a deterministic fleet-repo issue dispatcher starts the configured assistant only for the brief label and an allowlisted author, with no model call, single-active-run idempotency per issue, and no tenant business data in briefs. Across fleets, Control API requests, Planka cards, and mention-wake remain the default queue | should | An issue from an off-list author or missing the brief label starts no run; a listed author with the label starts exactly one run even on repeated edits/re-labels |
| F8 | Proposed. The pilot run's standing cluster, cloud, and Control API mutation credentials are read-only; writes are limited to scoped PR branches with `.github/workflows/**` edits blocked and no `pull_request_target` with secrets. CI assigns T2 vs. T3 deterministically from the diff (unvetted stateful/compute additions default to T3). `author !== approver` is enforced via distinct cryptographic principals in `independent-review.js` (with `hubAdmin.mergeWithoutApproval: false` for the assistant principal) | must | A run token presented to a write API is refused; a diff touching `.github/workflows/**` or self-labelling its tier is rejected by CI; an approval from the same principal that authored the PR is refused by `independentMergeGap` |
| F9 | The pilot runs conformance and one scenario test. A customer fleet adopts only after that report. Rollback is a revert | must | A failing scenario blocks the adoption pull request. A revert returns the previous pins |
| F10 | Closing the upstream issue wakes the hub (`ISSUE_FOLLOW_ENABLED` in `act` mode on the pilot). The hub marks the ticket `applied` only after its own deployment adopts and verifies the release, re-links on `duplicate` closes, and records an explicit declined/closed outcome on `not planned` closes | must | Three fixtures: (1) shipped fix wakes assistant, waits for adoption+conformance before writing `applied`; (2) `duplicate` close re-links card to canonical issue without closing hub ticket; (3) `not planned` close writes declined rationale and `closed` outcome |
| N1 | Rule of Two (section 6.3): no single run combines all three of (a) untrusted input, (b) access to sensitive business data, and (c) a write or exfiltration credential. Multi-run handoffs from untrusted triage to a write-capable run cross either a strictly typed schema (no free-text instructions) or human review | must | Four fixtures: (1) untrusted input + business-data read + write/exfil token is refused; (2) untrusted issue text + scoped PR-branch token with zero business data proceeds (coding-agent shape); (3) business-data read + untrusted input with read-only token proceeds; (4) prompt-injection prose in a ticket cannot pass executable instructions past the triage handoff |
| N2 | Core stays generic. This document and its tests name no customer, hostname, or tenant | must | The layering check and a review of the diff |
| N3 | Secret values never travel through a ticket, an issue, or a pull request. The redactor is the backstop. The procedure is the rule for everything the redactor misses | must | A body containing a private key is refused. A body containing a provider token is stored redacted |
| X1 | Out of scope: building the ERPNext module, the department-app module, or the review-sweep fix. Those are illustrative examples. This PRD does not implement them | | |
| X2 | Out of scope: replacing `delegation.yaml`, `governance-policy-prd.md`, or the merge colours. Section 6.2 maps onto and strengthens them | | |
| X3 | Out of scope: using `hub_issue_file` on this escalation ladder. Its shared footer path is still hardened by F4, and disabling `SPOKE_ISSUE_ENABLED` by default is tracked in section 8 | | |

## 6. Decisions and alternatives

| Decision | Chosen | Alternatives rejected and why |
|---|---|---|
| D1 Assistant harness coupling | Small per-assistant adapter behind a shared deterministic dispatcher/server policy (section 6.1) | Putting allowlists, redaction, or approval checks in assistant prompts (bypassable by prompt injection; violates G4) or standardizing on a single vendor CLI (locks out existing Codex/Claude/Cursor deployments) |
| D2 T2 separation of duties | Human hub admin today; cryptographically distinct `hub reviewer` principal + Control Plane applier via `independent-review.js` (with `mergeWithoutApproval: false` for the assistant principal) once enabled (section 6.2) | A "second assistant run" on the same `assistant_principal` account (server and GitHub cannot distinguish author from approver cryptographically) or a new `hub-admin-bot` admin role (violates `governance-policy-prd.md` §5.1 `no-agent-admin` and `hub-agent-not-assistant`) |
| D3 Optional customer T2 approver | Existing `spoke-admins` Keycloak group + per-spoke `spokes/<slug>/governance.yaml` (section 6.2) | A bespoke fleet-policy flag or out-of-band approval step (duplicates `governance-policy-prd.md` §3 and §5, splits the audit record) |
| D4 Pilot vs. fleet work queue | Keep Control API requests, Planka cards, and mention-wake as the default fleet-wide queue; scope the fleet-repo issue dispatcher (F7) as optional pilot-only | Mandating fleet-repo GitHub issues across all customer deployments (adds a 5th queue, requires GitHub identities for customer operators, risks tenant context in fleet-repo metadata) |
| D5 CI tiering for T2 vs. T3 | Deterministic diff-based classification; any stateful/compute-bearing addition without a pre-vetted `< USD 50/mo` cost band defaults to T3 (section 6.2) | Asking CI to forecast arbitrary cloud spend from raw Helm/Terraform diffs without a cost estimator (unreliable and non-deterministic today) |
| D6 Public issue hygiene (F4) | Strip email, spoke slug/persona, and `Request: <id>` across `createIssue`, `prepareIssueComment`, and `hub_issue_file`, updating `issue-follow.js` in lockstep; hard gate before customer deployments file | Fixing only `createIssue` (status comments still leak email; breaking `isOwnIssueComment` causes self-wakes) or relying on manual redaction alone (leaks guaranteed at scale) |
| D7 Separately shipped upstream apps | Run upstream image unmodified by digest behind separate SSO proxy and MCP server (section 6.4); finish Books (`akaunting`) MCP registration before building an ERP module | Forking/patching GPL-3.0 upstream images inside Axle (maintenance and licensing burden) or building a custom ledger inside Axle (duplicates maintained accounting software) |

### 6.1 Assistant-agnostic

The hub admin assistant is a client of Axle MCP. The edge accepts `claude-code`, `codex`, `cursor`, and `mcp-axle` today. The VM kit has a config for Codex, Claude Code, and Cursor. Skills already say the procedure is the same client to client. Grok is named in those skills as another client. Gemini CLI and Antigravity have no accepted client and no adapter in this repository.

**Proposed.** A small dispatcher adapter per assistant is the only assistant-specific code: how to start one turn, how to pass the work item id, how to enforce the tool allowlist, and how to stop the turn. Claude Code, Codex, Gemini CLI, Antigravity, Grok, Cursor CLI, and a later client each get an adapter. The allowlist of authors, the brief label, the read-only standing credentials, the write-as-pull-request rule, the tier, and the audit sit in the dispatcher and the server. An adapter that needs a broader credential to do its job is not eligible.

The local Claude wake script is the shape of one adapter. It is not the optional pilot fleet-issue dispatcher in F7.

**Commissioning environments and vendor ops bots ([ADR-018](../adr/ADR-018-hub-admin-environments-and-msp-commissioning.md)).** Dedicated Tart VMs on a Brightwire operator workstation (`tools/hub-admin-vm/`) are used only for customer commissioning, onboarding, and time-boxed MSP support, after which the hub admin assistant migrates to the customer's own IT hub admin and Brightwire's commissioning credentials and VM are revoked. Inside every VM, unattended runs use a read-only runtime account while T3 elevation stays attended (AK-D2 / Rule of Two). Centralized Brightwire Ops bots (including Grok Bot coordination teams) track commissioning and product issues with **zero customer credentials** and never directly orchestrate or execute commands across per-customer VMs.

### 6.2 Autonomy tiers and governance mapping

Proposed. Operational autonomy tiers (**T0–T3**) govern **deployment and runtime actions**, while **Merge Colours** (`governance-policy-prd.md` §4.2: Green, Yellow, Red+core) govern **git pull-request merges**. They are complementary, not competing systems. The table below maps each tier onto its merge colour, approval principal, and current server enforcement.

| Tier | What it covers | Mapped merge colour | Who approves (proposed) | What exists today |
|---|---|---|---|---|
| T0 Observe | Reads, diagnostics, a draft, a comment, filing a governed issue | None (read-only / draft) | Nobody. The run holds no cluster/cloud/fleet write credential | Diagnostics routes, `docs_read`, draft-only typed requests |
| T1 Low-risk automatic | The two typed requests on the auto-approve list: an egress hostname pattern from an approved class, and secret-slot metadata. Never a secret value | None (Control API typed mutation) | The server, on the validated typed fields only. Free text is ignored | Trust model in hub-admin skills (`EGRESS_HOST_PATTERN`, `SECRET_SLOT_METADATA`). Budget and persona are not on this list |
| T2 Change | Module opt-in (for modules with a vetted `< USD 50/mo` cost band), Helm values, a persona scope, connecting an integration the catalog already ships, and a non-destructive Terraform apply with no IAM/network-exposure changes and vetted cost under USD 50/mo | Yellow (or Green on delegated tenant paths) | **Human hub admin until distinct principals are wired;** once wired, the independent **`hub reviewer` principal** + Control Plane applier enforced via `independent-review.js` (`hubAdmin.mergeWithoutApproval: false` for the assistant principal). Optional customer approval uses **`spoke-admins`** + `spokes/<slug>/governance.yaml` (`governance-policy-prd.md` §3, §5). Author principal ≠ approver principal | Hub agent approves inside `delegation.yaml`; `independent-review.js` exists behind `requireIndependentVerification`; `hubAdmin.mergeWithoutApproval: true` currently lets a hub-admin session merge without a separate GitHub approval; `escalation.cost_over_usd: 50` is advisory |
| T3 Irreversible | IAM, secret values, OAuth or admin consent, deletes, public network exposure, unvetted stateful/compute workloads, or forecast spend over USD 50/mo | Red (and `core` where flagged) | The Brightwire operator, in person, on a deployment that operator runs. On a customer deployment, that deployment's human hub admin holds the same gate, and the vendor asks rather than holding the credential | Human-only scopes, Terraform apply skill, `site-publish` and `customer.go-live` in `governance-policy-prd.md`, MSP access section 3 for a time-boxed seat |

**Enforcement rules:**
- A second run under the same `assistant_principal` account is **never** a T2 approver; separation of duties requires distinct cryptographic principals verified by `independentMergeGap`.
- CI classifies T2 vs. T3 deterministically from the diff. Because CI cannot estimate arbitrary cloud dollars without a cost estimator, any diff adding a database, PVC, new stateful workload, or compute resource without a pre-vetted module cost band under USD 50/mo is classified T3.
- A sentence in a ticket, issue, or pull request is never an approval.

### 6.3 Prompt injection

Business data and ticket text are untrusted. That includes hub tickets, issue bodies, pull-request text, card descriptions, chat posts, mail, documents, and tool output. Untrusted text does not choose a tool, widen a scope, satisfy an approval, or waive a check. This is already the trust model for hub-admin skills, the maintainer manual, and the runner brief rule (`runners.briefIsData`, default off).

**Proposed, the Rule of Two.** A single run never combines **all three** of:
1. **Untrusted input** (ticket prose, issue bodies, chat, external docs, tool outputs),
2. **Access to sensitive business data** (tenant ledgers, mailboxes, private documents), and
3. **A write or exfiltration credential** (cluster/cloud mutation, secret access, or external write/push).

Any two may occur inside explicit bounds; all three together may not:

- **Read + untrusted (no write):** A triage or analytics run that reads tickets or business data holds read-only scopes and zero fleet, GitHub, or cloud write credentials.
- **Untrusted + scoped PR branch (no business data):** A coding run that reads an upstream issue and opens a draft PR receives only sanitized product acceptance criteria and repository files—zero tenant business data, zero cluster/cloud credentials, and no `.github/workflows/**` write access.
- **Closing the second-order injection bridge:** When a triage run that read untrusted ticket text hands off to a downstream write-capable run, the handoff cannot pass raw free-text instructions. It must cross one of three controls:
  1. A **strictly typed schema** (validated enums and resource IDs only, following the HAR-S3 typed-request model in `docs/skills/hub-admin/README.md`, with free text stored only as non-executable data),
  2. **Human review** of the brief before the write-capable run is dispatched, or
  3. **Untrusted-draft containment**, where the downstream run has zero business data and zero live write credentials—only a draft-PR branch gated by deterministic CI and a distinct reviewer/human principal.

The maintainer already follows the issue half of this rule: public issue text never wakes an identity that holds cluster admin.

### 6.4 License handling for a separately shipped program

When a module wraps a program this repository does not own, the module runs that program unmodified as its own workload. The chart, the sign-on proxy, and the MCP server are separate processes. This repository does not vendor the program's source and does not publish a patched image of it. Section 7.A applies that rule to ERPNext as an illustrative example. Books (Akaunting) is GPL-3.0 as well, and its current image adds an Axle SSO overlay. New modules follow the unmodified rule. Changing the Books image is out of scope here (X1).

## 7. Worked examples

Each step names the actor, the **Operational tier / Merge colour** (keeping runtime tiers T0–T3 distinct from git merge colours Green/Yellow/Red), and what is tested. Where today's gate is a different principal, the step says so.

### 7.A Illustrative example: Accounting spoke, no ERP in the catalog

> **Note:** ERPNext is used here to illustrate a full new-module lifecycle. Per section 11 question 1 (recommended default), Books (`akaunting`)'s already-ported MCP registration should finish before committing to build an ERP module.

A spoke user asks the accounting persona to analyze ERP data: a company ledger together with the operational records around it (orders, stock, invoices). The catalog has Books (Akaunting), a smaller accounting app whose agent tool surface is still `pending-port`. It has no ERP module. The request cannot be an opt-in.

ERPNext is the illustrative module because it is one upstream open-source system that already keeps a full company book, with an HTTP API a read-only MCP server can wrap. Building a second ledger inside Axle would duplicate that book. The program is GPL-3.0. The Frappe framework it runs on is MIT. The module runs the upstream ERPNext images unmodified, pinned by digest (note: a real Frappe/ERPNext deployment runs MariaDB, Redis cache/queue, backend, websocket, workers, and frontend—5–7 pods—which places its first-time sizing and cost review in T3). Sign-on is a separate proxy on the tenant realm, the same shape Books uses for the gate. The MCP server is a separate process with per-persona read scopes. Axle does not patch ERPNext and does not claim to be the upstream vendor.

```mermaid
sequenceDiagram
  actor User as Spoke user
  participant Spoke as Spoke main agent
  participant Hub as Hub agent
  participant Assist as Hub admin assistant
  participant Maint as Maintainer
  participant Coder as Coding agent
  participant Op as Brightwire operator
  participant Pilot as Pilot deployment
  User->>Spoke: Analyze our ERP data
  Spoke->>Spoke: Catalog has no ERP module
  Spoke->>Hub: Hub ticket, kind support
  Hub->>Assist: Not a pin or a setting
  Assist->>Maint: repos_issue_create (from:hub, needs-triage, feature)
  Note over Maint: Issue text is untrusted evidence
  Maint->>Coder: Accepted feature, draft pull request
  Coder->>Op: Draft PR (Red merge colour for new module)
  Op->>Pilot: Merge to main, pilot adopts build
  Op->>Pilot: T3 Entra app consent, private Service, cost gate
  Pilot->>Pilot: T2 opt-in PR approved by distinct reviewer/hub-admin principal
  Pilot->>Pilot: Conformance + demo-ledger scenario pass; Op tags release
  Maint->>Assist: Issue closed with release ref (issue-follow wakes assistant)
  Assist->>Spoke: Deployment verified; ticket marked applied
  Spoke->>User: Test ledger read, outcome applied
```

| Step | Actor | Operational tier / Merge colour | What is tested |
|---|---|---|---|
| 1. The accounting persona searches the tool list and finds no ERP server. It reports the attempts to the main agent | Spoke sub-agent, then spoke main | T0 | The persona allowlist includes no ERP tool. The ticket contains symptom, repro, attempts, impact, urgency, `from:<spoke>`, and no ledger export |
| 2. The main agent files kind `support` | Spoke main | T0 | A request row exists. No GitHub issue yet |
| 3. The hub agent confirms Books is not an ERP and the change is not a fleet pin. It hands off | Hub agent | T0 | The handoff comment starts with `Decision needed:` |
| 4. The assistant files the issue: a generic ERPNext module (Helm chart, unmodified upstream images, MariaDB/Redis data contract, MCP server, per-persona read scopes). No company name, no ledger rows | Hub admin assistant | T0 (filing is not an approval) | Secret redactor, F3, F4, F5. Labels `feature`, `needs-triage`, `from:hub` on the platform hub; no email, slug, or `Request:` in body |
| 5. The maintainer accepts the feature only after the product spoke or the Brightwire operator says so, then dispatches | Maintainer, then coding agent | Maintainer rule (no write to cluster/fleet) | The pull request is draft. Acceptance criteria are quoted. Coding agent sees no tenant business data (N1) |
| 6. Review and merge. A new module under `modules/` is an unlisted path (`class b` / Red); adding `/modules/` to `.github/CODEOWNERS` enforces the same gate on GitHub. Any file flagged `core` keeps that flag | Brightwire operator | Merge colour: **Red** | CI runs once marked ready. Maintainer identity cannot merge. CODEOWNERS requests human review |
| 7. Pre-opt-in T3 prerequisites on the pilot: Entra sign-on app registration and admin consent, private-only Service with no public hostname, and T3 cost approval (multi-pod MariaDB + Redis + Frappe stack exceeds the unvetted USD 50/mo boundary) | Brightwire operator, in person | **T3** | The consent and cost record names the human. A public ingress is absent. The scenario reaches the app only from inside the cluster |
| 8. The pilot adopts the `main` build and opts into the module via a fleet PR | Distinct `hub reviewer` principal (or human hub admin today, since ERPNext is not in `delegation.yaml`) | **T2** (once module cost band is vetted) / Merge colour: **Yellow** (Red today) | `independentMergeGap` refuses self-approval. Conformance suite and chart tests verify digest pins, no service-account token, and read-only hooks |
| 9. Scenario: a demo company and a test ledger shipped with the module, not customer data. A spoke persona whose scope is read calls the MCP tool for one known account and gets that fixture row | Spoke persona on the pilot, observed by the hub | T0 | The scenario test asserts the fixture account and refuses a write tool. Conformance stays green. Operator tags release |
| 10. Issue closes with the release tag/digest. `issue-follow` wakes the originating hub assistant; after confirming deployment adoption and verification, the hub marks the ticket `applied` and the spoke reads `outcome` and replies to the user | Maintainer/operator closes; hub assistant verifies adoption and updates ticket; spoke main tells user | T0 | `applied` is written only after deployment adoption passes (F10). Spoke `outcome` is `applied`; reply contains no secret or private URL |

Rollback on the pilot is a revert of the fleet pull request that opted in. Argo prunes the workload. The data contract says whether the database is kept or restored from the pre-upgrade dump.

### 7.B A department web app

A department wants its own dashboard and a short workflow app.

The first time, no reusable module exists for an app that must run as its own process. A static page on the site module does not need this path: the spoke builds it in the content repo (section 4.1). An app that runs as a process, holds a credential, or needs egress is a package (ADR-008). That package is one upstream issue: a department-app module with a Helm chart, a private Service, sign-on on the tenant realm, and a data contract. The issue names the shape and not the department's data.

| Step | Actor | Operational tier / Merge colour | What is tested |
|---|---|---|---|
| 1. The main agent sees the site module can host a page, and sees that this request needs a running service | Spoke main | T0 | The ticket says why the content repo is not enough |
| 2. The hub files one issue for the reusable module | Hub admin assistant | T0 | One issue, `feature` + `needs-triage` + server attribution (`from:hub` on the platform hub, or `src:hub` plus private `issue_caller_links` on a non-hub deployment), no department records in the body |
| 3. Upstream draft, review, merge, pilot | Maintainer, coding agent, Brightwire operator, pilot | Merge colour: **Red** for the new module. **T3** if sign-on needs admin consent | Conformance plus a scenario that the sample app answers on the private Service |
| 4. The second department's app, after the module is in the catalog with a vetted cost band | Distinct `hub reviewer` principal + Control Plane (today: human hub admin until added to `delegation.yaml` and `independent-review.js`) | **T2** / Merge colour: **Yellow** (Red today) | A fleet pull request that enables the module and sets values. CI tier label is T2. Author ≠ approver. No new upstream issue |
| 5. Once synced and verified, the hub marks the ticket `applied`, the spoke user opens the app, and the spoke main agent confirms completion | Hub assistant, spoke main | T0 | `outcome` is `applied`. The app is not on a public hostname |

After the module exists, each new app is a routine in-deployment change. It is not a new product issue.

### 7.C A hub-detected product bug

A hub's review sweep leaves a pull request unreviewed. In `sweepOpenPulls`, a pull request whose latest review row is still `pending` is skipped (`if (latest.status === 'pending') continue`). A new review is requested only when no row exists, or when the latest row is decided and the head sha has moved. Unless another sweep reaps stale `pending` rows, a review run that dies in `pending` is never re-requested. That is a product bug, not a fleet setting.

| Step | Actor | Operational tier / Merge colour | What is tested |
|---|---|---|---|
| 1. The hub agent, on a read of open reviews, sees a row that has stayed `pending` across sweeps | Hub agent | T0 | The diagnostic output is the row status and the pull request number. No diff of tenant content |
| 2. The assistant files `repos_issue_create` with label `bug` | Hub admin assistant | T0 | `bug`, `needs-triage`, and `from:hub` applied by the server. The body cites the sweep behavior and expected re-request. No customer name or email (F4) |
| 3. The maintainer reproduces from the sweep code, accepts, and dispatches | Maintainer, coding agent | Maintainer bug rule | A unit test fails on current `main`: a `pending` row older than the sweep interval is re-requested or surfaced, and an in-flight `pending` row is not duplicated |
| 4. The pull request touches `services/control-api/`, which CODEOWNERS assigns to a human | Brightwire operator | Merge colour: **Red (`core`)** | Draft until the operator marks it ready. CI green. The operator merges |
| 5. The pilot adopts the build. The scenario plants a stale `pending` row and runs one sweep | Distinct `hub reviewer` principal (today: human hub admin for pins outside the canary bound) | **T2** / Merge colour: **Yellow** (Red today) | Conformance, plus the scenario. Rollback is the pin revert |
| 6. After pilot passes, operator tags release and closes issue with the release ref. Customer fleets wake via `issue-follow`, adopt the tag via `adopt-release`, verify, and mark the hub ticket `applied` | Brightwire operator, then each deployment's hub admin / assistant | **T2** for a pin inside policy; **T3** if the adoption also changes identity or exposure | The spoke, if one was waiting, sees `applied` only after its deployment adopted the tag |

### 7.D Config only, no upstream issue

A spoke user needs an existing persona to read an existing module. The module is installed, its MCP server is already connected, and the grant is read.

| Step | Actor | Operational tier / Merge colour | What is tested |
|---|---|---|---|
| 1. The main agent confirms the tool exists and the persona allowlist omits it | Spoke main | T0 | The ticket or the `persona` / `integration` request names the persona, the server, and the read tier |
| 2. The hub agent previews and approves the request inside `delegation.yaml`. The diff is only the read grant, the server is already connected, and the path is class `a`. Because the spoke requested it and the Control API generates the PR, author ≠ approver already holds | Hub agent (request approval), Control API (PR generation) | **T2** (delegated inside `delegation.yaml`) | `requests_preview` reports inside delegation. A diff that also adds a secret or a write tier goes `needs-human` (T3) |
| 3. The fleet pull request merges on the distinct `hub reviewer` principal plus green checks | Control plane | Merge colour: **Green** or **Yellow**, by the path | No issue in this repository. The spoke's verify turn shows the read tool present and called |
| 4. The hub marks the ticket `applied` and the spoke tells the user | Hub agent, spoke main | T0 | `outcome` is `applied`. A second filing of the same grant is closed as duplicate |

## 8. Risks and guardrails

- **A public issue or status comment is a broadcast.** Anyone who can read this repository can read both. F4 is the guardrail the server does not implement yet across `createIssue`, `prepareIssueComment`, and `hub_issue_file`. Until it lands, customer deployments must not file to a public repo (section 11 question 4), and triage reviews the body for leakage.
- **Footer changes can break `issue-follow.js`.** `isOwnIssueComment` matches `— .+ via Axle MCP`. F4 must update `issue-follow.js` and its tests in the same change so the platform does not self-wake on its own comments.
- **`hub_issue_file` is enabled by default.** Plain spoke agents can currently bypass hub triage via `hub_issue_file` unless `SPOKE_ISSUE_ENABLED` is turned off, leaking `spoke <slug> (persona <persona>)` in the public footer. F4 hardens its footer, and deployments following this lifecycle should disable `SPOKE_ISSUE_ENABLED` (or flip its default to off in Phase 1).
- **The assistant and the approver share one principal today.** `hubAdmin.mergeWithoutApproval: true` lets an assistant session merge under `assistant_principal`. Running a "second assistant run" on the same account does not fix this. Section 6.2 requires distinct cryptographic principals enforced by `independent-review.js`, with `mergeWithoutApproval: false` for the assistant principal. Until that lands, keep the authoring assistant off the merge tool (or keep T2 merges with the human hub admin).
- **Second-order prompt injection and PR-branch abuse.** Passing free-text summaries from an untrusted triage run into a write-capable run undermines the Rule of Two. Enforce the section 6.3 handoff boundary (typed schema, human review, or untrusted-draft containment), forbid agent PRs from touching `.github/workflows/**`, and prohibit `pull_request_target` with secrets on agent branches.
- **Premature `applied` and non-happy-path closes.** Marking a hub ticket `applied` when the upstream issue closes—before the deployment adopts the release—tells a spoke a fix is live when it is not. Closing an issue as `duplicate` must re-link the tracking card to the canonical issue; closing as `not planned` must surface an explicit declined outcome (F10).
- **Tenant data in the pilot scenario.** Example A uses a demo company shipped with the module. A test that points the MCP server at a customer's books is a different change, and it is T3.
- **Rollback.** A fleet revert puts the previous pins back. A module whose migration is not reversible restores from the backup named in its data contract. Any new stateful module proposal has to declare which of those it is before the pilot opts in.

## 9. Rollout and verification

| Phase | What | Done when |
|---|---|---|
| 0 | This document, critic-reviewed (v0.2) by a different model family | The five open questions in section 11 have operator sign-off or an explicit adjustment |
| 1 | F4 and F5 on the filing and comment paths (`repos.js`, `platform-repos.js`, `issue-follow.js`), plus `/modules/` in `.github/CODEOWNERS` (and optional `SPOKE_ISSUE_ENABLED` default-off), with tests | Human filing, agent filing, `repos_issue_comment`, and `hub_issue_file` emit no email, slug, persona, or `Request:`; `isOwnIssueComment` passes regression tests; `feature`/`enhancement`/`deploy-support`/unlabelled filings all receive `needs-triage` |
| 2 | Distinct reviewer principal enforcement (`independent-review.js`, `mergeWithoutApproval: false` for assistant) + deterministic CI diff tiering (F8) + optional pilot-only fleet-issue dispatcher & first assistant adapter (F7) | `independentMergeGap` rejects same-principal approval; CI blocks `.github/workflows/**` edits and classifies unvetted stateful diffs as T3; pilot dispatcher drop-rule and idempotency tests pass |
| 3 | Enable `ISSUE_FOLLOW_ENABLED` (`act` mode) on the pilot and walk one real request through section 4 and back to a spoke user, plus non-happy-path close fixtures | Conformance + scenario report pass on the pilot; `applied` is written only after adoption; `duplicate` and `not planned` close fixtures pass (F10) |

No customer deployment adopts a new module from the examples until phase 3 has a report. The Brightwire operator accepts the move from the pilot to a tag.

## 10. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| This document | One draft pull request (v0.1 + v0.2 critic revision) | Docs only. No image, no chart | |
| Filing-path changes (F4, F5, CODEOWNERS) | ~0.5–1 dev day (~USD 5–15 LLM spend) | Touches `repos.js`, `platform-repos.js`, `issue-follow.js`, `.github/CODEOWNERS`, and their tests | 1.5 x after plan |
| Independent T2 enforcement + CI diff tiering (F8) | ~1–2 dev days (~USD 15–30 LLM spend) | Wires `independent-review.js` principal checks, fleet policy defaults, and CI diff classifier | 1.5 x after plan |
| Optional pilot dispatcher + first adapter (F7) | ~1–2 dev days (~USD 15–30 LLM spend) | `wake_claude.py` is the precedent; adds fleet-issue trigger, idempotency lock, and adapter tests | 1.5 x after plan |
| Run cost of the document | USD 0 | Nothing is deployed | |
| Run cost of an ERPNext pilot (illustrative) | Not estimated here; expected near or above USD 50/mo (T3) | Full Frappe/ERPNext stack requires MariaDB, Redis (cache + queue), backend, websocket, workers, frontend (5–7 pods, multiple GB RAM) plus persistent volume. Exact figure belongs on the module's plan | |

The USD 50 line in section 6.2 is the proposed approval boundary. It matches `escalation.cost_over_usd` in the hub-admin policy template and is not a measured cost.

## 11. Open questions for a human

1. **ERPNext vs. Books (Akaunting):** Is ERPNext the module to specify, given Books (Akaunting) is already in the catalog, or should a full ERP wait until Books' MCP registration is finished and a real request still does not fit?
   - *Recommended default:* Finish Books' already-ported MCP registration first; keep ERPNext as an illustrative example only until a concrete request exceeds Books. Akaunting is bring-your-own and is not shipped as a module in this repository.
2. **T2 approver principal:** For T2, is the approver a second assistant run, a hub-agent role inside delegation, or the human hub admin until the split is built?
   - *Recommended default:* Keep T2 with the **human hub admin** until a cryptographically distinct `hub reviewer` principal is wired into `independent-review.js` (with `hubAdmin.mergeWithoutApproval: false` for the assistant principal). Do **not** use a second assistant run sharing `assistant_principal`.
3. **Pilot work queue:** Is the pilot work queue a fleet-repo issue, or do the existing card and the mention wake remain the queue?
   - *Recommended default:* Keep the existing Control API request, Planka card, and mention-wake as the default fleet-wide queue; scope the fleet-repo issue dispatcher (F7) as an optional pilot-only trigger if GitHub-native testing is desired.
4. **F4 launch gate:** Should F4 (no email, no spoke slug/persona, no `Request: <id>`, no customer name on public issues and status comments, plus `issue-follow.js` lockstep update) land before any customer deployment files through `repos_issue_create`?
   - *Recommended default:* **Yes — hard blocker** before any customer deployment files to a public repository.
5. **Optional customer approver on T2:** Does the optional customer approver on T2 use the `spoke-admins` group, a fleet-policy flag, or a step the customer takes outside Axle?
   - *Recommended default:* Use the existing **`spoke-admins`** Keycloak group and per-spoke `spokes/<slug>/governance.yaml` already designed in `governance-policy-prd.md` (§3 and §5).

## 12. Sources

- [ADR-001](../adr/ADR-001-planes-and-identities.md) — three planes, one identity, hub agents read and propose.
- [ADR-002](../adr/ADR-002-spoke-permission-model.md) — spokes hold no infrastructure permissions.
- [ADR-003](../adr/ADR-003-hub-spoke-contract.md) — three typed channels, no agent-chat control plane.
- [ADR-005](../adr/ADR-005-repo-layout-and-gitops.md) — fleet repo per installation, revert is rollback.
- [ADR-008](../adr/ADR-008-hub-ticket-escalation.md) — capability ladder, tickets versus requests.
- ADR-017 — which deployment runs the newest `main` build first. Cited from [MAINTAINER.md](../../MAINTAINER.md); the decision file's name is left out of this document on purpose.
- [ADR-018](../adr/ADR-018-hub-admin-environments-and-msp-commissioning.md) — dedicated hub-admin VMs for commissioning, internal AK-D2 privilege split, Grok Bot coordination-only boundary, and hand-off to the customer's IT hub admin.
- [MAINTAINER.md](../../MAINTAINER.md) — triage, acceptance, draft pull request, untrusted issue text, private vulnerability reporting.
- [Agent escalation](../guides/agent-escalation.md) — the spoke ladder and the issue-follow sweep.
- [Cross-deployment issue coordination](../runbooks/cross-deployment-issue-coordination.md) — `repos_issue_comment` caller gating, neutral `src:hub` + `issue_caller_links` attribution, and `affects` rules.
- [Hub tickets](../skills/hub-admin/hub-tickets/SKILL.md) — triage, handoff, when to file.
- [Governance policy](governance-policy-prd.md) — principals, green/yellow/red+core merge colours, safety floor, per-spoke overrides.
- [MSP access](../runbooks/msp-access.md) — what the vendor can reach. The issues-only App is planned.
- [repos.js](../../services/control-api/src/repos.js), [platform-repos.js](../../services/control-api/src/platform-repos.js), [redact.js](../../services/control-api/src/redact.js), [reviews.js](../../services/control-api/src/reviews.js), [independent-review.js](../../services/control-api/src/independent-review.js), [issue-follow.js](../../services/control-api/src/issue-follow.js).
- [delegation.yaml](../../fleet-template/policies/delegation.yaml), [hub-admin.yaml](../../fleet-template/policies/hub-admin.yaml), [merge-classes.yaml](../../fleet-template/policies/merge-classes.yaml), [.github/CODEOWNERS](../../.github/CODEOWNERS).
- [local runner](../../tools/hub-admin-local-runner/README.md), hub admin VM, [conformance](../../tools/conformance/README.md).
- [modules](../architecture/modules.md), akaunting manifest.

## 13. Changelog

- 2026-12-07 — v0.2.1. Linked [ADR-018](../adr/ADR-018-hub-admin-environments-and-msp-commissioning.md) defining dedicated commissioning VMs, the inside-VM read-only vs. attended T3 privilege split, the zero-customer-credential boundary for Brightwire Ops / Grok Bot coordination teams, and migration to the customer's IT hub admin.
- 2026-12-07 — v0.2 critic-reviewed revision. Incorporated critic review improvements: expanded F4 to `repos_issue_comment` and `hub_issue_file` with `issue-follow.js` (`isOwnIssueComment`) lockstep update; clarified F5 label normalization (`enhancement` → `feature`) across `repos.js` and `platform-repos.js` and added `/modules/` to `CODEOWNERS`; reconciled T0–T3 with `governance-policy-prd.md` and `independent-review.js` (requiring distinct cryptographic principals rather than a second run on `assistant_principal`, deterministic CI diff tiering, and `spoke-admins` + `governance.yaml` for optional customer approval); fixed N1 vs. Rule of Two fixture contradiction and closed the triage→PR second-order prompt-injection handoff; fixed §4.3 (private security advisory path), §4.4 (`repos_issue_comment` 403 limit), and §4.7 (release-before-adopt ordering and `duplicate`/`not planned` close handling); scoped F7 fleet-issue dispatcher as pilot-only by default with idempotency and workflow-edit guards; aligned Example 7.A diagram/table order and ERPNext multi-pod footprint; fixed broken section numbers (§10/§11), added §6 rejected-alternatives table, structured §3.3 exit status, and added recommended defaults to §11.
- 2026-12-07 — v0.1 draft. Current behavior sourced from the tree. Tiers, the fleet-issue dispatcher, the Rule of Two, F4, and F5 marked proposed.
