# Fleet Operations Guide (hub personas)

**Stage: 1 — Shadow** (ADR-006; the stage line changes by PR with a dated `docs/status/` note).
Audience: the hub personas (Carlos `main`, Sonya `sonya-support`, Mateo `mateo-reliability`,
Diego `diego-deployment`, Miguel `miguel-model-ops`, Gabriela `governance`) and anyone who reviews
their PRs. Every procedure here is written for the surface a persona actually has: the Control API
through the `control_api_request` tool (hub pack 0.1.2; per-persona token, see section 4), coding
runners (PRs), hub chat, memory. Nothing here needs a shell, `kubectl`, cloud credentials or a
GitHub token; where a step needs one, the step names the human or the coordinator seat that runs it.
Items that do not exist yet are marked **[not yet built]** and collected in appendix A.

Read this file at run time, not from memory: `GET /api/docs?repo=<platform repo>&path=docs/operations/fleet-operations-guide.md`
(the repo names are in your `MEMORY.md`: `{AXLE_REPO}`, `{FLEET_REPO}`, `{PACKS_REPO}`). When this
guide and a runbook disagree, the runbook is the detail and this guide is stale: propose the fix
(section 13).

## 1. Operating model in one screen

Three planes (ADR-001): a deterministic **control plane** (Argo CD, Control API, runtime sidecars,
governed MCP gateway, LiteLLM, Keycloak, admission and network policy) applies everything; **hub
agents** observe, diagnose, propose, and approve within bounds; **spoke agents** work over tenant data
in `spoke-<slug>`. Three channels between hub and spoke (ADR-003): desired state down through git
(Argo reconciles with selfHeal and prune), runtime directives down through the Control API to the
sidecar, requests up through the Control API. Three seats (ADR-006): humans approve and break glass,
the coordinator seat (Claude Code) does architecture, code and break-glass and finishes the migration
with Casey, hub agents take routine fleet management in stages (Stage 1 shadow -> Stage 2 routine
changes by PR -> Stage 3 proposed code changes), each stage gated by a two-week soak in which Casey
reviews every agent PR.

Hard limits at every stage: no IAM, no Terraform apply, no weakening of admission/network policy,
delegation bounds, tool allowlists, branch protection or the runner allowlist; no `kubectl`/`exec`;
no merging; no secret values or tenant content in hub memory or chat.

## 2. Who does what

| Seat / persona | Owns | Levers |
|---|---|---|
| Casey (humans, `hub-admins`) | approvals outside delegation, cutovers, DNS (the hub-admin assistant makes DNS changes on Casey's behalf, `docs/skills/hub-admin/dns-changes/SKILL.md`; hub agents ask it on a card or thread), Terraform apply, IAM, secrets, break-glass, stage gates, merges | GitHub, gcloud, Keycloak, `~/bin/axle-merge`; Terraform apply is `docs/skills/hub-admin/terraform-apply/SKILL.md` on the hub admin's machine |
| Operator seat (the hub admin's attended assistant; Claude Code today; formerly "coordinator seat", ADR-006 (1) amended 2026-09-24) | architecture; code in `axle` and `agent-packs`; what policy keeps human (IAM, Terraform apply, secrets, core-path merges, cutover); break-glass under ADR-006 (5); chart and image publication only as listed debt (cards CB01, CP01) | the hub admin's personal identity and its own worktrees; `make push-dev` and Cloud Build until CB01/CP01 retire them; hub token only under a break-glass record |
| Carlos `main` (admin) | the only seat bound to hub chat (chief of staff, ADR-009 1); front door for humans; delegated approvals; briefs runners; routes work to the backplane seats | all scopes; `control_api_request`; `message` in hub chat; `sessions_send`, `sessions_spawn` |
| Sonya `sonya-support` (support) | request queue drain, known fixes, identity-tier runbooks | `requests:read/approve/create`, `directives:diagnostic`, `runners:create` |
| Mateo `mateo-reliability` (reliability) | telemetry, drift, incidents, restart and diagnostic directives, nightly rollup | `telemetry:read`, `directives:restart/diagnostic`, `audit:read`, `runners:create` |
| Diego `diego-deployment` (deployment) | spoke onboarding PRs, pin promotion, module commissioning, hibernation (Stage 2); executes `seat-activation` requests (skill `seat-activation`) | `tenants:read`, `telemetry:read`, `runners:create`, `directives:diagnostic` |
| Miguel `miguel-model-ops` (modelops) | model catalogue, cost review, LiteLLM policy PRs | `cost:read`, `policy:propose`, `runners:create` |
| Elena `engineering` (backplane) | the daily hub wiki upkeep cron (`hub-wiki-upkeep`, section 13); platform and pack changes through coding runners | `control_api_request`, `runners:create`, `digest:read` |
| Gabriela `reviewer` (governance / reviewer; was `governance` before hub pack 0.2.0) | audit stream review, posture, policy PRs; reviews runner PRs (`reviewer` model lane, posted by GitHub App `axle-reviewer`); her approval of a routine wiki PR in the docs repo triggers the Control API's auto-merge (section 13) | `audit:read`, `reviews:post`, `policy:propose`, `runners:create` |
| Coding runner | one Job per brief in namespace `runners`; clone, deterministic edits, push `runner/<id8>`, open the PR as `your-org-agent[bot]` | repo-scoped GitHub App token, minted per claim |
| Control API | records, audits and applies: requests -> fleet PRs or overlay directives; directives -> sidecar; runners; reviews; digest | hub token (admin), per-persona `axh_` tokens, per-tenant `axt_` tokens |

Handoffs between personas are packets (WHY / GOAL / CONTEXT / CONSTRAINTS / VERIFY / EXPECT_BY /
RETURN) over `sessions_send`; specialists report to Carlos, Carlos talks to humans
(`hub-delegation-router`, `hub-fleet-comms`).

### 2.1 The gateway template (ADR-009; gateway templates PRD)

Accepted 2026-10-09 12:06 PM CT, not yet applied: [Hub gateway consolidation](../prd/hub-consolidation-prd.md) and its [plan](../plan/hub-consolidation-plan.md). The hub admin accepted HC-D1 through HC-D10 that day, and HC-D11 through HC-D23 on 2026-10-20. v0.2 does not apply the cut: as of that date `main`, `diego-deployment`, and `mateo-reliability` still take card turns, and the archive has not run. The roster below stays the live one until the fleet pin lands. Archive of the removed seats still waits for the 48-hour spend readout.

Every gateway, hub and spoke, has the same shape (hub pack >= 0.3.0, spoke-base >= 0.4.0):

- **One fronted seat.** `main` is the only persona bound to a chat account. Every other seat is backplane, reached
  by `sessions_send`, `sessions_spawn`, crons and the Control API. Since 2026-09-29 the hub has one Mattermost bot
  (`@carlos-admin`); a spoke has the triad `main`, `engineering`, `reviewer` plus department seats.
- **Four delegation tiers** (skill `delegation-tiers`): do it yourself; persistent seat (`sessions_send`);
  harnessed ephemeral (`sessions_spawn` with `agentId`); bare worker (`sessions_spawn` without `agentId`, leaf
  model). Code changes always go to coding runners (section 5; `llm` tasks on since an earlier fleet change).
- **Seat activation is a request, never a runtime act.** The spoke's PRD (`prd-draft`) carries a *Seat plan*. After
  approval the spoke's `engineering` seat (the Control API seat) files `seat-activation {department, personas, card}`.
  Hub agents may approve it within `policies/delegation.yaml` (`seat-activation`: department allowlist,
  `maxPersonasPerRequest` 5, only the targets the policy names, none while the canary is a customer spoke (ADR-016); any other spoke goes `needs-human`). Diego executes: pack PR
  (`composes` the department), build, `pack-pin`, then one roster PR (`agentToAgent`, `maxPersonas`), and closes the
  request with both PR links (`POST /api/requests/:id/applied`), which records `pack.activated`. Canary run GT18: 71
  minutes request to verified seats (`docs/status` and the PRD implementation status).
- **Specialist channel opt-in.** One channel may be routed to a backplane seat by a peer binding under the same bot;
  the seat signs its replies (`— <name>`, IDENTITY.md). Mattermost reports peer kind `channel` for public channels,
  `group` for private channels and group DMs, `direct` for DMs. Verified on hub-chat 2026-09-30.
  A runtime specialist takes the same opt-in through the control API, not a hand edit: main asks only when the user
  does, the spoke admin (or a hub admin without a `spoke-admins` group) approves on Pulse, and the sidecar writes the
  peer route and restarts between turns (`docs/plan/runtime-specialists-plan.md`, Bound channel; Casey 2026-11-01).
  The seat does not get the writer's delegated Microsoft Graph identity.

## 3. Repositories and what lives where

Law (ADR-005): **core knows no tenants, fleet knows no code, tenant knows no infrastructure.**

| Repo | Holds | You change it by |
|---|---|---|
| platform monorepo (`axle`) | `charts/` (axle-platform, axle-argocd-bootstrap, axle-hub, axle-spoke), `services/` (control-api, sidecar, runner, governed-gateway, gateway-image, mcp/<server>, module-tools, rag-api, rag-indexer, pulse), `modules/<name>/` (chart, module.yaml, data-contract.yaml, migrations, verify), `plugins/`, `schemas/`, `terraform/`, `tools/migrate/`, `tests/drills/`, `docs/` (prd, adr, runbooks, operations, status, plan) | docs and status: runner PR (any stage). Code: coordinator seat (Stage 3: proposal PRs). Core paths need a human approver. |
| fleet (`<org>-fleet`) | `bootstrap/` (app-of-apps and values for argocd, external-secrets, keycloak, llm-proxy, hub-chat, hub-agents), `hub/values.yaml` (axle-hub: Control API, runners, reviewer, MCP servers and tenants, tenant realms, mail relay), `hub/agents-values.yaml` (the hub gateway: pack pin and placeholders, persona accounts, tokens), `versions.yaml` (stable pins for charts, packs, modules), `roster.yaml` (`canary`: the spoke where candidates land first, `tenant-a` since ADR-007, `fleet-canary` from the ADR-012 switch; `order`; `soakMinutes`), `policies/` (`delegation.yaml`, `model-allowlist.yaml`, `tool-policies/`), `spokes/<slug>/{values,modules,egress-allowlist,pulse-values,microsoft-365,google-workspace}.yaml` (`microsoft-365.yaml` is the ADR-013 baseline version, capability flags, and the secret name `int--m365-grant--<slug>--CONFIG`; tenant id, application id, host, and sites are that secret's value, not this file. `google-workspace.yaml` is the ADR-014 baseline version, capability flags, and the secret name `int--workspace-grant--<slug>--CONFIG`; domain, customer id, client ids, and Drive targets are that secret's value, not this file), `docs/migration/` (per-tenant inventory, provision, data-import, cutover, test reports) | runner PR; routine paths `docs/**`, `spokes/*/values.yaml`, `spokes/*/modules.yaml`, `versions.yaml` may be approved by the reviewer; `hub/**`, `policies/**`, `bootstrap/**` need a human. CI `no-silent-deletions` demands `[remove:<key>]` in the PR text when an entry disappears. |
| packs (this repository, `packs/`) | `packs/spoke-base/` (every spoke), `packs/hub/` (this team: `pack.yaml`, `skills/`, `plugins/`, `defaults/personas/<id>/{SOUL,AGENTS,IDENTITY,MEMORY}.md`, `fixtures/`), `packs/hub-customer/`, `packs/departments/`, `packs/schemas/`, `packs/keys/cosign.pub`, `packs/tools/`. Tenant packs are installation-owned and are not in this public tree. | runner PR; a skill needs owner, description, verification fixture, no hostnames, no infra CLIs (`packs/tools/lint-skill.sh`); after merge the coordinator seat builds and signs the pack (Cloud Build) and the digest goes into the fleet (`pack.image`) by PR. Runbook: `docs/runbooks/pack-authoring.md`. |
| tenant content (`<slug>-content`) | brand, kiosk bundles, dataset producers, tenant skills, published `documents/` | the tenant, through its own spoke (`docs/runbooks/pulse-tenant-content.md`). A hub admin, a hub agent, or the hub token may also open a **draft** on that repo when fleet `hub/values.yaml` copies chart `runners.hubPolicyDefaults` onto `runners.allowedRepos` and `runners.repoPolicies` (section 5). The tenant path list is unchanged |
| docs (`axle-docs`) | `wiki/**`: the product wiki (functional, customer-facing, one page per capability; style guide `wiki/README.md`); later the docs site build | card-dispatched coding runner PR from `wiki-upkeep` (`owns` within `wiki/**` only, enforced by `RUNNER_REPO_POLICIES`) or a human PR; `wiki/**` is a routine path for the reviewer and the Control API auto-merges an approved wiki PR after CI (section 13); the publish workflow syncs `wiki/**` to the Brightwire documents store |

Where a fact lives: roster and cutover order `roster.yaml`; live chart/pack/module versions
`versions.yaml` (global) and `spokes/<slug>/values.yaml` `chartVersion` / `modules.yaml` `version`
(canary); a tenant's budget `spokes/<slug>/values.yaml` `budgets.*`; delegated bounds
`policies/delegation.yaml`; the MCP servers a tenant may call `hub/values.yaml`
`governedGateway.tenants.<slug>` and `mcp.servers.<server>.tenants`; the hub team itself
`hub/agents-values.yaml`; migration state `docs/migration/*` (fleet).

## 4. Control API surface by role

Base URL inside the hub: `$AXLE_CONTROL_API_URL` (`http://control-api.platform.svc.cluster.local:8080`).
Tool: `control_api_request {method: GET|POST, path: "/api/...", body?}` (hub pack 0.1.2, plugin
`control-api`); the plugin picks **your** token from `AXLE_CONTROL_API_TOKEN_<PERSONA>` by the agent
id of the session and never shows it. Every mutation is audited under tenant `hub` as
`hub-agent:<persona>`. Contract: `services/control-api/openapi.yaml`; prose:
`services/control-api/README.md`.

| Route | Purpose | Scope (role) |
|---|---|---|
| `GET /api/tenants`, `GET /api/tenants/{slug}` | roster read model (profile, pack version, budgets, namespace) | `tenants:read` (all but reviewer) |
| `GET /api/tenants/{slug}/telemetry?history=20` | health, drift, operator-layer hashes, pack version, backup freshness | `telemetry:read` |
| `GET /api/tenants/{slug}/expected-hashes` | what the hub expects the spoke's operator layer to hash to | `telemetry:read` |
| `GET /api/tenants/{slug}/directives[?status=]`, `GET .../directives/{id}`, `GET /api/directive-types` | directive history and result | `telemetry:read` |
| `GET /api/diagnostics/namespaces`, `GET /api/diagnostics/namespaces/{ns}/pods`, `GET .../events`, `GET .../pods/{pod}/logs?container=&tailLines=&sinceSeconds=&previous=` | Read the allowed tenant/platform namespaces, pod state and restarts, events, and capped, redacted logs. A log read is audited; do not copy log bodies into chat or memory. | `diagnostics:read` (Mateo, Diego, Miguel, Sonya, Carlos); older `directives:diagnostic` tokens also work |
| `GET /api/diagnostics/argocd/applications[/{name}]?name=` | Application sync, health, operation result and affected resources | `diagnostics:read` or older `directives:diagnostic` |
| `POST /api/diagnostics/argocd/applications/{name}/refresh {reason,ticket?}` | Audited hard refresh of one stale Application comparison; refuses a running sync or pending refresh and never calls Argo sync | `directives:diagnostic` (Mateo, Diego, Sonya, Carlos) |
| `GET /api/tenants/{slug}/pods`, `GET .../events`, `GET .../pods/{pod}/logs` | The same diagnostics for one spoke, resolved from its roster namespace | Its tenant token, or a hub persona with `diagnostics:read` / older `directives:diagnostic` |
| `GET /api/llm-proxy/health`, `GET .../models`, `GET .../keys`, `GET .../allowlist` | Proxy readiness, catalog, redacted key metadata and model drift against fleet `main` | `llmproxy:read` (operating roles; older `cost:read` or `directives:diagnostic`) |
| `POST /api/llm-proxy/reconcile {dryRun?,aliases?}`, `POST /api/llm-proxy/probe {model,maxTokens?}` | Apply the fleet model tier to managed keys (`tenant-*`, `hub-agents`; excludes `reviewer`) and test one catalog model | `llmproxy:reconcile` (Miguel, Carlos); older `policy:propose` |
| `POST /api/tenants/{slug}/verify-turns {persona, surface, channel, message, onBehalfOf, expectTool?, timeoutSeconds?}` | One verification turn on that spoke seat's existing Mattermost or Teams channel session. Hub-agent kind only (Carlos `main` and board-owner seats). No new scope, no admin role, no Mattermost post, no conversation row. A raw `POST /api/tenants/{slug}/directives` of type `verify-turn` is refused, including the hub token. Read the result with `GET .../directives/{id}` (`telemetry:read`) or `directive.done` on the spoke audit (`audit:read`). Pass only when the expected tool was present and called on `toolPolicySource: channel-session` and the message tool was not called. Recipe: `docs/skills/hub-agent/spoke-verification/SKILL.md` | hub-agent kind. The existing persona token. No new scope |
| `POST /api/tenants/{slug}/directives {type, reason, ticket, params?}` | `restart` (idle-gated by the sidecar) needs `directives:restart` (Mateo, Carlos); `run-diagnostic`, `reload-config` need `directives:diagnostic` (Mateo, Sonya, Diego, Carlos); `rotate-tokens`, `pause`, `resume`, `apply-overlay-patch`, `run-turn` are hub-token only. `verify-turn` is not in this scope map. `run-turn` (plan C21) is the bounded agent turn the project sweep issues itself in `act` mode: `params {agent, cardId, boardId, rule, message, timeoutSeconds, tools[], model, correlationId}`, validated against the caps (`RUN_TURN_MAX_TIMEOUT_SECONDS` <= 3600, default 600; `RUN_TURN_TOOLS_ALLOW`, board tools only, never a destructive one; `RUN_TURN_MODELS`, default `litellm/budget`); the sidecar runs `openclaw agent --agent <id> --session-key agent:<id>:card:<cardId> --timeout <s> --model <lane> --message-file <tmp> --json`, kills the process group at the deadline plus a grace period, and reports exit code, duration and the JSON envelope (never the prompt). The gateway has no USD cap per run: the bound is timeout + tool allowlist + budget lane + spend read-back by `bw_correlation_id` (`sweep:<slug>:<cardId>:<ms>`, stamped in the message; the LiteLLM read-back is card C23). Two turns per card; the third finding moves the card to Human Review with `stalled` instead | see left |
| `GET /api/tenants/{slug}/audit[?event=&limit=]` | the tenant's append-only stream (and `hub` for this team's own actions) | `audit:read` (Mateo, Gabriela, Carlos) |
| `POST /api/tenants/{slug}/audit {event, subject?, data?}` | annotate a stream (append-only; event name dotted lower-case) | `requests:create` |
| `GET /api/requests?status=open|needs-human|approved|applied|rejected|closed`, `GET /api/requests/{id}`, `GET /api/tenants/{slug}/requests` | the request queue. Every row includes `outcome`. Spoke agents read that sentence before treating a ticket as refused (`docs/skills/spoke/request-outcomes/SKILL.md`). `rejected` is `Refused by Hub Admin.` `closed` is `Closed by Hub Admin, not refused`. `GET /api/requests/{id}` includes `comments`; the lists do not | `requests:read` |
| `POST /api/requests/{id}/comments {body}`, `GET /api/requests/{id}/comments` | Append-only markdown note, 1–4000 characters, secrets redacted, author from the token. Does not change status, decision, `payloadHash`, or `updatedAt`, so a preview already taken still matches approve, reject, close, and applied. Axle MCP: `requests_comment` and `requests_comments` | Write: hub token, human hub admin, or any hub agent. Read: those, plus the owning spoke's tenant token or spoke admin. Spoke users are not principals |
| `POST /api/tenants/{slug}/requests {kind, summary, payload}` | file a request on a tenant's behalf (`budget`, `persona`, `module-optin`, `policy`, `channel`, `integration`, `skill-promotion`, `support`) | `requests:create` |
| `POST /api/requests/{id}/approve {note}` | approve within `policies/delegation.yaml`; outside the bounds the API answers 409 and moves the request to `needs-human`. A human hub admin may also approve from Axle MCP (`requests_preview`, then `requests_approve` with the preview hash and `updatedAt`, `channel: mcp`). A changed request is 409. `site-publish` is refused on that channel and is never agent-approved: the site-promote path is now two steps — `{action:"start"}` on `POST /api/tenants/{slug}/site-promote` opens or reuses the exact-SHA promotion pull request and returns its url and number with no check wait, and `{action:"continue", sha?, pr?}` runs the merge gate once: a green gate merges that sha and files exactly one needs-human `site-publish` on channel `promote` (never approved, never applied), while red, pending, draft or a missing non-author approval leaves the pull request open with the gate reason; a body-less call still composes start plus the inline gate wait (up to `PROMOTE_WAIT_SECONDS`, default 600), and a sha-only body stays the preview-sha path (no merge, no site-publish). `coreApproval` is still enforced | `requests:approve` (Carlos, Sonya). The MCP tools are a human hub-admin session only, never a hub agent or a spoke agent |
| `POST /api/requests/{id}/cancel {reason}` | cancel a pending `site-publish` — the one the site-promote `continue` step filed — (`open`, `needs-human`, or `approved` with no release tag). Status becomes `cancelled`. Already published is 409 and production is not changed. A second cancel is a no-op. Axle MCP tool `requests_cancel` is a human hub-admin session only (never a hub agent or spoke agent; it never approves). Not `requests:approve` | `requests:cancel` on every hub-agent role (reliability, deployment, modelops, support, governance, reviewer). Re-mint those hub-agent persona tokens. The hub token and a human hub admin (Keycloak `hub-admins`) pass without that scope. A human spoke admin of that tenant passes from the tenant realm. Spoke agents are 403 |
| `POST /api/requests/{id}/reject`, `.../needs-human`, `.../applied` | reject is the hub token or a human hub admin (`requests:approve`). Axle MCP `requests_reject` is that hub-admin session only and uses the same preview hash as approve. needs-human stays off the MCP edge. Axle MCP `requests_applied` is the same hub-admin session, `channel: mcp`, only for kinds with no automated application path (`support`), and is the only open -> applied path | `requests:approve` for reject. needs-human is a hub agent with `requests:triage` or the hub token. applied is the hub token (and the seat-activation executor), or the hub-realm hub admin on `channel: mcp` for manual kinds; never a hub agent or a spoke |
| `POST /api/requests/{id}/close {closeReason, note?, trackingRef?}` | Close a ticket without refusing it. Status becomes `closed`. A person uses `closeReason` `superseded`, `tracked_elsewhere`, `duplicate`, `no_longer_needed`, `completed_elsewhere`, or `other`. `note` and `trackingRef` (URL or card/PR id) are optional for that person. A hub agent closes kind `support` only, with a required note, without `other`, and with a GitHub pull request URL or a request id when the reason is `tracked_elsewhere` or `completed_elsewhere`. From `open`, `needs-human`, or `approved`, and once from `rejected` (audit `request.closed`, `correction: true`, actor `hub-agent:<persona>` when an agent closed it). `applied` and `cancelled` are 409. Axle MCP `requests_close` compare-and-sets the preview hash and `updatedAt`. `site-publish` (filed by the site-promote `continue` step, never by an agent approval) and every non-support kind stay human. Closing does not revert an in-flight application | The hub token or a human hub admin (`requests:approve`). A hub agent of any role may close support (the kind is the grant; no new scope). A spoke agent and a spoke user are 403 |
| `POST /api/runners` (`{"cardId": "123456"}` or `{"card": "https://boards.example.com/cards/123456"}`) | dispatch a coding runner or `runner: subagent` card from Planka; body carries `card` and/or `cardId` only (1–32 decimal digits as a string, or an HTTPS Planka card URL; any other key is 400; section 5) | `runners:create` (all but reviewer) |
| `GET /api/runners[?status=&slug=&limit=]`, `GET /api/runners/{id}` | follow your runner; `pr.url` appears on success | `runners:read` |
| `GET /api/reviews[?status=]`, `GET /api/reviews/{id}` | the reviewer's records (`verdict`, `postedAs`, `routine`) | `reviews:post` or `runners:read` |
| `GET /api/reviews/{id}/diff`, `POST /api/reviews/{id}/decision {event, body}` | manual review by Gabriela (approve only on routine paths) | `reviews:post` |
| `GET /api/digest?since=&until=` | section 13 (the daily read behind wiki upkeep and guide proposals) | `digest:read` (or `telemetry:read`) |
| `POST /api/digest/post {since?, until?, note?}` | ad-hoc only: post the rendered digest to hub chat when a human asks; not part of the daily flow since 2026-09-21 | `digest:post` (or `requests:create`) |
| `GET /api/docs?repo=&path=&ref=` | read a `.md`/`.yaml`/`.json5` file from the platform, fleet or packs repo (this guide, a runbook, `roster.yaml`, `policies/delegation.yaml`), or from the docs repo restricted to `wiki/**` (`DOCS_EXTRA_REPOS`, read-only) | `tenants:read` |
| `GET /api/docs/list?repo=&path=&ref=` | list a directory of an allowlisted repo (names, sizes, shas of `.md`/`.yaml`/`.json` files): how `wiki-upkeep` finds the current wiki pages (`path=wiki`) | `tenants:read` |
| `GET /api/repos` | the repositories you may read for planning work (`REPOS_ALLOWLIST` in `hub/values.yaml` `controlApi.repos`: the platform, fleet, packs and docs repos, the site platform, the website and Ghost themes, Pulse and its docs, the admin docs, infra-config); pack tool `repo_list` | `repos:read` (every role; `tenants:read` accepted) |
| `GET /api/repos/{repo}/tree?path=&ref=` | directory listing of one of them, every file type; `{repo}` is the repository name; tool `repo_tree` | `repos:read` |
| `GET /api/repos/{repo}/file?path=&ref=` | one text file, <= 256 KiB, secret-shaped strings replaced by `[redacted:<rule>]` (count in `redactions`); binary files are refused; tool `repo_read` | `repos:read` |
| `GET /api/repos/{repo}/search?q=` | GitHub code search inside that repository (up to 20 hits with matching fragments); tool `repo_search` | `repos:read` |
| `GET /api/repos/{repo}/pulls?state=open` | its pull requests, titles and bodies (what is already in flight before you plan); tool `repo_pulls` | `repos:read` |
| `GET /api/tenants/{slug}/projects[?history=n]` | the deterministic project sweep's read model per tenant (plan C20, PRD 5.6): latest `planka_board_summary` snapshot per active project board, findings (`rule`, `card`, `action`), `windowSpendUsd`; the `projects` dataset producer reads it with the tenant identity | `tenants:read` (or the tenant's own token) |
| `GET /api/tenants/{slug}/spend?since=&until=&persona=&correlation=` | the tenant's window spend from LiteLLM spend logs (plan C23, D7): `windowSpendUsd`, `requests`, `tokens`, `byPersona` (from the `end_user` `agent:<id>` tag, an `agent:`/`persona:` request tag or the `openclaw/<agentId>` model alias; `unattributed` otherwise), `byCorrelation` (bounded turns, `bw_correlation_id`), `byModel`, `byKey` (`tenant-<slug>`, `tenant-<slug>-chat`); `since`/`until` are ISO or durations (`24h`, `7d`; default 24 h, max `LITELLM_SPEND_MAX_WINDOW_DAYS` = 31); no per-project tagging. Spoke personas read their own through the sidecar proxy (`/control-api/api/tenants/<slug>/spend`); audited `spend.read`; 503 until `controlApi.spend.enabled` | `cost:read` (Miguel, Gabriela) or the tenant's own token |
| `POST /api/tenants/{slug}/sweep {mode?}` | run one sweep now for a tenant (canary verification, drills); `mode` overrides `report` / `comment` / `act` for that run; audited `sweep.run` | `directives:diagnostic` (Mateo, Sonya, Diego, Carlos) or the hub token |
| `POST /api/tenants/{slug}/fastpath {mode?}` | run the fast path now (plan C22): the 5-minute no-model check that wakes the mentioned or owning persona on a new mention, `## REPORT` / `## REVIEW` or human comment; returns events, wakes (`target`, `directiveId`, `suppressed`) and counts; audited `fastpath.run` | `directives:diagnostic` (Mateo, Sonya, Diego, Carlos) or the hub token |
| `POST /api/tenants/{slug}/hooks/planka` | Planka webhook receiver (no bearer: the per-tenant shared secret as `Authorization: Bearer`, `X-Axle-Webhook-Secret` or `?secret=`); replay-safe (`duplicate`, `stale`), pokes the fast path for the card; audited `hook.planka.received`. Not configured in the Planka module yet (`docs/runbooks/project-fast-path.md`) | shared secret |
| `GET /api/scopes` | the closed scope set and role table | any |

Hub-token only (a human or the coordinator seat with a human present): `POST /api/tenants`,
`PUT .../expected-hashes`, `POST /api/tokens` (mint a persona token), `POST /api/tenants/{slug}/tokens`,
`POST .../breakglass`, request `reject`/`needs-human`/`applied`. A persona that needs one of these
files a request or asks Carlos to ask a human; it never receives the hub token.

**Cross-deployment issue coordination (`repos_issue_*`).** Hub admin assistants on separate Axle
deployments (the platform hub and the customer hubs) coordinate on `brightwire-ai/axle` GitHub
issues; they do not chat with each other, and a customer edge never holds a Brightwire GitHub token
(runbook `docs/runbooks/cross-deployment-issue-coordination.md`). A customer edge's
platform-repository calls are signed with its own fleet App key and forwarded to the platform hub
(`PLATFORM_REPOS_URL`): `repos_issue_create`, the reads `repos_tree` / `repos_file` /
`repos_search` / `repos_issues` / `repos_issue`, and now also `docs_read` and
`docs_list` of a platform repository the hub has explicitly allowlisted. The MCP initialize
instructions do not use that forward. They load
`docs/skills/hub-admin/premium-model-use/SKILL.md` with `docs_read`, repo `platform`,
the `docs/skills` copy shipped with the hub. Any other path on repo `platform` is refused.
Issue comments are the status route, and the rule
is exact (`REPOS_ISSUE_COMMENT_CALLERS`): `repos_issue_comment` posts one
public-safe status comment — secret-redacted on both edges, at most 2000 characters including the
attribution footer, capped by `REPOS_ISSUE_COMMENT_DAILY_CAP` (default 5) per caller per UTC day,
separate from the 10-per-day filing cap — only on an issue labeled `from:<that caller>`, and only
while the platform hub's `REPOS_ISSUE_COMMENT_CALLERS` lists that deployment's caller id (empty,
the code default, refuses every caller, including callers that can already file). Every other
deployment is read-only and refused on comment; close, reopen, relabel, assign and edit are refused
on every edge, and closing an issue stays with a person or the product agent.

**Project-board sweep (spoke project workflow, plan C20).** The Control API runs a deterministic
hourly sweep per tenant named in `SWEEP_TENANTS` (hub values `controlApi.sweep.tenants`): it mints
its own tenant JWT, reads every active project board through the governed gateway
(`planka_list_projects`, `planka_list_boards`, `planka_board_summary`, comments of `Human Review`
cards, briefs of `In Progress` cards when two or more), and evaluates the PRD 5.6 rule table
(`NO_REPORT`, `STOPPED_NO_REPORT`, `HUMAN_NO_MENTION`, `HUMAN_WAIT`, `OVERDUE`, `OVER_ESTIMATE`,
`OVER_CAP`, `CODER_FAILED`, `QUESTION_WAIT`, `QA_WAIT`, `NEAR_DONE`, `OWNS_OVERLAP`) with
placeholder thresholds (`SWEEP_THRESHOLDS`, D11). **No model is ever called** (`counts.modelCalls`
is always 0). Modes per tenant: `report` (persist and audit only; the canary soak), `comment` (one
`## SWEEP <rule>` comment per fresh finding, `window_spend_usd` written into the EPIC state block),
`act` (also `OWNS_OVERLAP` and the third fresh finding on a card move the card to
`Human Review` with the human mentioned). `OVER_ESTIMATE` and `OVER_CAP` are cost warnings
(action `warn`) in every mode: a `## SWEEP` comment and the `over-estimate` label, never a turn, a
move or a step towards the third-finding escalation. Spend is tracked per project; it never halts one
(Casey, 2026-10-06). Findings whose `action` is `turn` are what the bounded
`run-turn` directive consumes (card C21). Window spend is the tenant's LiteLLM spend since the EPIC
was created (card C23, `GET /api/tenants/{slug}/spend`, clamped to `LITELLM_SPEND_MAX_WINDOW_DAYS`);
until `controlApi.spend.enabled` is on it is `null` and the two spend rules stay quiet. A `## SWEEP` comment is the
sweep's own voice: it never counts as activity on the card, and a rule re-found under its own
comment is not a fresh finding (no second comment, no escalation count). Findings and snapshots
live in `project_sweep` / `project_findings`; audit event `sweep.run` carries the counts.

What the sweep sees, and what it does not, is on the record: `counts.projects` and
`counts.boardsSeen` are what the tenant's Planka user sees (boards come from `planka_list_projects`'
`included.boards`, one call; older mcp-planka answers fall back to one `planka_list_boards` per
project), `counts.boards` the project boards swept, `counts.skipped` the rest (`noEpic`: workflow
boards and templates; `done`: EPIC `status: done`; `nonStandard`: a list set no rule knows, named in
`data.nonStandard`). The sweep and the fast path read each tool's MCP `structuredContent` (mcp-planka
0.7.0) and treat a read answer that is not a JSON object as an error (`data.error`, or
`data.boardErrors` for one board while the others are still swept): before 2026-09-24 a
`planka_list_projects` text clipped at 12,000 characters parsed as a string and every run audited
`boards: 0`. List profiles: `standard` (the board-conventions project board) and `workflow-v1` (the
hub's `Spoke project workflow v1` and `Website module migration` boards: Intake, P0 Research, Plan,
Ready, In Progress, Review, Human Review, Blockers, Done), on which `Review` takes the `QA` rules
(`QA_WAIT`), In Progress, Human Review, Blockers and Done keep theirs, and Intake to Ready are queue
states no rule reads. A board whose active lists contain neither set is skipped, never guessed at.

**Fast path (plan C22, PRD 5.6 (3)).** Beside the hourly rule sweep the Control API runs a
5-minute no-model check over the same tenants and modes (`controlApi.fastPath`, default on with
the sweep): it compares each card's last comment with a per-card cursor (`project_fastpath`),
fetches the comments of the cards that moved and classifies the new ones: `MENTION` (a comment
names a persona of the board: `@sophia_marketing`) wakes that persona; `REPORT` (a `## REPORT` or
`## REVIEW` by someone else) and `HUMAN_COMMENT` (a comment by anyone who is not a persona of the
board) wake the card's owner (first assignee, else the EPIC owner). One wake per card (strongest
rule wins), one bounded `run-turn` per wake in `act` mode (C21 caps, `rule` MENTION / REPORT /
HUMAN_COMMENT, `bw_correlation_id` `sweep:<slug>:<cardId>:<ms>`), never while a turn for the card is
in flight, never within the 15-minute cooldown, at most `maxPerRun` per tick; `comment` mode writes
the timestamped `## SWEEP <rule>` comment (event time, wake time, directive id) without a turn;
`report` mode only detects and audits (`fastpath.run`, only when events were found or a read failed). A card's first
sighting baselines its cursor: a fresh deployment wakes nobody for history. `## SWEEP` comments, a
persona's own comments and a persona mentioning a human (the mail hand-off, C14) wake nobody.
`POST /api/tenants/{slug}/hooks/planka` is the webhook receiver for the same pipeline (v2 stub;
the Planka module does not send webhooks yet). Runbook: `docs/runbooks/project-fast-path.md`.

Reading pattern: one call per fact, quote the record id (`request`, `directive`, `runner`, `review`)
in anything you write; never paste tokens (the API redacts `axh_`/`axt_`/`axr_`/`ghs_` in logs, you
must not put them in chat or memory).

## 5. Runner tasks: what a brief can do

A coding runner is a Kubernetes Job the Control API creates from a chart-owned template; it clones
the card's `SCOPE.repo`, runs the coder CLI against the LLM proxy (feature flag `RUNNER_LLM_ENABLED`),
commits as the deployment's configured runner author (`RUNNER_AUTHOR_NAME` / `RUNNER_AUTHOR_EMAIL`,
default `axle-runner[bot] <axle-runner@noreply.invalid>`), pushes `card/<cardId>-<slug>` (or an
existing `SCOPE` `branch:` / `pr:` head, or `site-preview/<slug>` on a preview push), and opens or
updates the pull request against `SCOPE.base` (`main`). You never see its token. A `runner: subagent`
card (`SCOPE` `agent: <seat>`) queues a `run-subagent` directive on the gateway and creates no Job.
Flow, states and limits: `services/control-api/README.md` "Runners"; skill `github-agent-lifecycle`.

**Card-only dispatch (`assertCardOnlyDispatch`).** `POST /api/runners` (hub token or hub-agent token
holding `runners:create`) accepts a Planka card reference and nothing else. `POST /api/tenants/<slug>/runners`
(tenant token through the sidecar proxy, or hub token; hub-agent tokens always get 403) accepts the
same card-only body, with one narrow cardless exception (`site_preview_push`, below). The hub-admin
MCP edge (`POST /api/hub/runners`, tool `runners_create`) also dispatches from a Planka card only
(strict HTTPS `card` URL, plus optional `pullRequest: false` and `branch: "site-preview/<slug>"` for
a card-backed preview push; `docs/runbooks/axle-mcp-hub-runners.md`).

```json
{"cardId": "123456"}
```

or:

```json
{"card": "https://boards.example.com/cards/123456"}
```

| Field | Rule (`assertCardOnlyDispatch`) |
|---|---|
| `cardId` | string of **1–32 ASCII decimal digits** (`^[0-9]{1,32}$`; surrounding whitespace is trimmed by the parser before matching). A JSON number is refused (`400 cardId must be a decimal string`) so snowflake ids are not rounded |
| `card` | HTTPS Planka card URL (`https://<host>/cards/<id>`, optionally with a path prefix, trailing slash, or query string, normalized to `https://<host>/cards/<id>`), or a bare 1–32 decimal-digit string |
| both `card` and `cardId` | accepted only when both resolve to the same decimal id (`400 card and cardId do not match`) |
| any other key | refused with `400 dispatch carries only a card; <key> is not accepted` (`repo`, `title`, `body`, `base`, `branch`, `reason`, `ticket`, `review`, `task`, `pull`, `pullRequest`, `budget_usd`, `timeout_seconds`, `tier`, `owns`). A body with neither `card` nor `cardId` is `400 dispatch requires a card` |

**Card description sections and reconciled limits.** The Control API reads `## BRIEF`, `## SCOPE`,
`## VERIFY`, and `## BUDGET` from the Planka card (`services/control-api/src/card-dispatch.js`,
`services/control-api/src/runners.js`). Every limit below is enforced before a Job is created:

| Card section | Rule and limits |
|---|---|
| `## BRIEF` | required; at least **20 characters** (`MIN_BRIEF = 20`); maximum **7,500 UTF-8 bytes** (`RUNNER_BRIEF_MAX_BYTES = 7500`, measured with `Buffer.byteLength` on the built brief — including the `## MODEL` suffix when `model_tier` is set, or the full `cardTaskText` + `## Previous run` block on recovery). A longer BRIEF is refused with HTTP 400 (`BRIEF is <n> bytes; the runner body holds 7500`) and is **never truncated**. The first non-empty line is the PR title (**3–120 characters**, `TITLE_MAX = 120`). A `/` next to an angle-bracket placeholder word (`/<word>` or `<word>/`) is 400; a docs-only card (`owns` all under `docs/`) asking for a live Google Drive/Docs action is 400; a repository policy with `requireSources: true` (and every hub `runners_create` draft) needs a cited source (`owner/repo#N`, `ADR-00N`, `docs/status/<note>.md`, or `owner/repo:path/file`) |
| `## SCOPE` | `repo:` (`owner/repo`, required for `runner: coding`; must be in `RUNNER_ALLOWED_REPOS` for hub/operator routes or the tenant's `RUNNER_TENANT_REPOS` for tenant routes, else 403); `agent:` (`^[a-z0-9][a-z0-9-]{0,40}$`, required for `runner: subagent`); `base:` (default `main`, 1–100 char ref matching `^[A-Za-z0-9._/-]{1,100}$`); `owns:` globs (and/or `## OWNS` bullets), optional **1–20 entries** (`MAX_OWNS = 20`), each **1–200 characters**, relative, normalized, no `..`, no `<` or `>` (400 otherwise; every glob must stay inside the binding repo/tenant policy — `owns` only narrows, never widens, else 403); optional `branch:` (1–100 char ref) and `pr:` (existing head, see below); optional `promote:` / `pullRequest:` booleans (tenant preview vs PR); optional `ticket:` / `ticket_id:` / `request_id:` (clipped to **120 characters**); optional build-lane fields (`target`, `track`, `build_id`, `parent_run_id`) |
| `## VERIFY` | optional; at most **20 lines** (`MAX_VERIFY = 20`), each **<= 500 characters**. A line whose first word is a command runs only as an optional leading `cd <relative dir> &&` followed by `npm ci`, `npm test`, `python[3] <script.py>`, `python[3] -m unittest [target]`, or `[python[3] -m] pytest [target]` (chained with `&&`, plain unquoted argv); any other command is 400. A prose line is accepted and not executed. (Runner result `verify` evidence on `POST /api/runners/:id/result` is separately capped at 50 lines and 4 KiB) |
| `## BUDGET` | `budget_usd` required, `> 0` and at most `RUNNER_MAX_BUDGET_USD` (default **500**; `>= 8` when `model_tier: max`); `timeout_seconds` optional integer **60** through `RUNNER_TIMEOUT_SECONDS` (hub chart ceiling **3600**; omitted on a coding card defaults to `min(3600, RUNNER_TIMEOUT_SECONDS)` or 1800 if unset; omitted on a sub-agent card stays unset); `tier` optional `budget` or `premium`; `model_tier` optional `plan`, `review`, `coding`, or `max` (must match card STATE `model_tier` if both set); `runner` optional `coding` (default) or `subagent`; `resume` optional boolean (`true` default continues the existing card branch, `false` opens a fresh branch) |
| card / branch | the PR body automatically gains `Card: <url>` (at most `CARD_BODY_SUFFIX_MAX = 182` bytes for the longest 174-byte `CARD_URL_RE` URL) unless already present; the default branch is `card/<cardId>-<slug>` and later dispatches of the same card reuse it unless `resume: false` or `SCOPE` names `branch:` / `pr:` (a branch bound to another card is 409) |
| other `##` headings | text inside the section above them (put `## ACCEPTANCE` after `## BUDGET` so reviewer prose stays out of `## VERIFY`); with `runners.briefIsData` off (default), the first `BRIEF`/`SCOPE`/`VERIFY`/`BUDGET` wins and fences do not hide headings; with `runners.briefIsData` on, a fence hides headings, `## OWNS` is one section, and a second unfenced `SCOPE`, `VERIFY`, `BUDGET` or `OWNS` heading is 400 |

**Reconciling the size caps (`7,500` bytes vs `8 KiB` vs `64 KiB`):**
- **7,500 UTF-8 bytes (`RUNNER_BRIEF_MAX_BYTES`)** is the hard cap on a card's rendered `BRIEF` sent to a coding runner.
- **8 KiB (`MAX_BODY = 8,192` UTF-8 bytes)** is the runner PR body limit enforced after `validateRunnerInput` appends `\n\nCard: <url>` (up to 182 bytes, so `7,500 + 182 = 7,682 <= 8,192`), and the limit on the optional commit-note `body` in `site_preview_push`.
- **64 KiB (`MAX_TASK_CONTENT = 65,536` UTF-8 bytes)** is the total text-content cap across `task.ops` (`1–20` ops) on deterministic `edit` tasks (the cardless `site_preview_push` exception below). Card-dispatched `llm` briefs are capped first at 7,500 UTF-8 bytes, never 8 KiB or 64 KiB.

Per-repo policy (`RUNNER_REPO_POLICIES`): the docs repo restricts changes to `wiki/**` only; any
card whose `owns` leaves `wiki/**` is 403 before a Job is created. For hub personas the platform
repo restricts changes to `docs/plan/**`, `docs/prd/**` and `docs/status/**` (the **planning-PR
class**, skill `plan-document`): the PR opens as a **draft**, the brief must cite its sources
(`owner/repo#N`, `ADR-00N`, `docs/status/<note>.md`, or a file you read as `owner/repo:path`; an
unsourced brief is 400), Gabriela reviews it on the routine `docs/**` path and a **human** marks it
ready and merges (never the Control API). The fleet and packs repos admit every path allowed by
their policy entries (the hard-limit list in section 1 still applies to you); the hub token is not
bound by a hub-agent-only policy. A content-repo entry that names `hub` does bind the hub token
(below). `ops` on a policy restricts deterministic `edit` tasks (such as `site_preview_push`).

A content repo (`<org>/<slug>-content`) listed in `runners.allowedRepos` with a `runners.repoPolicies`
entry copied from chart `runners.hubPolicyDefaults` admits `**` and `.github/workflows/**` (and `ops`
`write`, `replace`, `append-line`) for principals `human`, `hub-agent`, and `hub`. The entry sets
`draft: true` and `requireSources: true` and has no `readyPaths`. Naming `hub` binds the hub token to
the same paths and draft; a kind the entry omits stays unrestricted, not refused. `fetch` stays
opt-in. Spoke agents stay on that slug's `tenantPaths` (`wiki/**` and `site/**`); those paths do not
gain workflow globs. `POST /api/tenants/<slug>/runners` stays slug-bound: the hub token and that
tenant's token pass, and a hub-agent token is 403.

Review stays on for card-dispatched pull-request runs (and when an edit touches `.github/workflows/**`,
or an `llm` brief is bound by a policy that names a workflow glob). The claim mints `workflows: write`
only when that binding policy names a workflow glob (a catch-all `**` does not) and the task may edit
those files (a non-empty `owns` that names no workflow path narrows it out). The runner opens a draft
when the policy sets `draft: true`, on `runners_create`, or when `runners.forceDraft` is on. It does
not merge. When checks are green and the pull request is no longer a draft, `repos_pull_merge`
squash-merges it. That is not auto-merge. The class is recomputed from the current head. Green and
class `a` (yellow) need a hub-reviewer or reserved-human GitHub approval and green checks. When those
checks are already green and GitHub reports the head BEHIND, `repos_pull_merge` updates a green or
class `a` pull request once from the base and does not merge it; wait for the new head's checks.
Class `b` and `core` are not updated. To repair or update an open pull request whose checks went red,
a hub agent puts `pr: owner/repo#N` (or `branch: <head>`) under the card's `## SCOPE` and dispatches
the card on `POST /api/runners` (`{"cardId": "123456"}`); inline `POST /api/runners` bodies carrying
`pull` and an edit task are refused with 400. The card-backed run checks out the open pull request's
head, pushes normally without marking it draft, and keeps the pull request's paths bounded by `owns`
and the repo policy. Class `b` and `core`, including `.github/**`, tool allowlists, and policy files,
stay human-only. A persona cannot mark a workflow draft ready.

Rules: one concern per PR; read the current files first through `GET /api/docs` or `GET /api/repos`,
name the exact `SCOPE` `owns:` globs, and keep `## BRIEF` within 7,500 UTF-8 bytes; when the card
pins a pack, `pack.image` is the `@sha256:` digest from the pack release
(`docs/runbooks/pack-authoring.md` section 6), never a tag: a tag pinned before the image exists leaves Argo
in `ComparisonError` (later replaced with digests), and no digest means "pack release needed", not a
guessed reference; never write a secret value or a token. A tenant content repo is a draft under the
hub policy shape above, or that tenant's own token on the slug-bound route; never touch paths in the
hard-limit list (section 1) without a human named in the body as reviewer; when a runner ends
`failed`, read `result.log` on the record, fix the card, dispatch again once, then escalate.

**Tenant dispatch and preview delivery** (`POST /api/tenants/<slug>/runners`, tenant token through
the sidecar proxy, `x-axle-persona` names the persona, `x-axle-agent` / `x-axle-turn` admit the
session). The target repo must be one of the tenant's `RUNNER_TENANT_REPOS` entries
(`runners.tenantContentRepos` in `hub/values.yaml`, rendered by the fleet from
`spokes/<slug>/runners.yaml`, each entry naming `repo`, `paths`, and `ops`; the first entry is the
primary content repository and the default `repo`; a bare `owner/repo` string means `write` on
`wiki/**`). Card-only dispatches (`{"cardId": "123456"}` or
`{"card": "https://boards.example.com/cards/123456"}`) follow the same `assertCardOnlyDispatch` and
card-section limits above, with `review: true` on pull-request runs (section 6, spoke wiki rules
apply) and automatic preview delivery for ordinary website edits:

- **Card-backed preview delivery (tenant route):** When `SCOPE` does not set `pr:`, `SCOPE.repo` is
  the tenant's primary content repository (first `RUNNER_TENANT_REPOS` entry), and
  `.github/workflows/publish.yml` at `SCOPE.base` (default `main`) defines a `publish-preview:` job
  (cached 5 minutes; a GitHub read error stays on the pull-request path), ordinary `site/` edits —
  `owns` strictly under `site/`, or no `owns` outside `site/` and card text naming a `site/` path or
  `site-preview/<slug>`, or `SCOPE` setting `branch: site-preview/<slug>` or `pullRequest: false` —
  commit directly to `site-preview/<slug>` with `pullRequest: false` and `review: false` (no pull
  request). Promotions (`SCOPE` `promote: true`, `pullRequest: true`, or prose requesting promotion
  to `main`/`production`) and wiki/docs or mixed-`owns` cards stay pull requests (`pullRequest: true`,
  `review: true`). An explicit `SCOPE` `pullRequest: false` that cannot satisfy these preconditions
  (promotion, wrong repo, missing `publish-preview` job, `owns` leaving `site/`, or non-site card) is
  refused with HTTP 400 rather than silently opening a pull request.
- **Hub-admin preview delivery (`POST /api/hub/runners`, `runners_create`):** Still requires a Planka
  card URL (`card`), and takes `pullRequest: false` together with `branch: "site-preview/<slug>"`
  (where `SCOPE.repo` is that tenant's primary content repository) to push `site-preview/<slug>`
  without opening a pull request or requesting review (`docs/runbooks/axle-mcp-hub-runners.md`).

**The narrow cardless `site_preview_push` exception.** Accepted **only** on
`POST /api/tenants/<slug>/runners` (never on `POST /api/runners` or `POST /api/hub/runners`). This
is the sole cardless dispatch body the Control API accepts (`isSitePreviewPushBody` and
`assertSitePreviewPushBody` in `services/control-api/src/runners.js`). A body that also names `card`
or `cardId` is never treated as `site_preview_push` and is refused as `400 dispatch carries only a
card`. Requirements, all enforced before a runner exists:

- No `card`, no `cardId`, no `pull`, and `task.draft` must not be `true`.
- `pullRequest: false` (boolean) and `branch` exactly `"site-preview/<slug>"` matching `:slug`.
- `title` (3–120 chars), `reason` (3–500 chars), optional `base: "main"`, optional `repo` (must match
  the tenant's primary content repo if set), optional `body` (`<= 8 KiB`), optional `review: false`,
  optional `owns` (1–20 relative normalized globs `<= 200` chars, strictly under `site/`).
- `task`: `{kind: "edit", ops: [...]}` with **1–20 ops**, total text content **<= 64 KiB**
  (`MAX_TASK_CONTENT`), every op path relative, normalized, `<= 200` chars, and strictly under
  `site/`. Static pre-check (`services/control-api/src/site-push-check.js`): refuses files under
  `site/components/` (other than `.astro`/`.css`) or `site/pages/` that the site builder does not
  copy, and refuses unresolvable relative or `@kit/components/` imports with HTTP 400 before creating
  a runner. Does not read Planka or `publish.yml`, opens no PR, and requests no review (`review: false`).

Deterministic `edit` ops accepted inside `site_preview_push`:

| Op | Does | Notes |
|---|---|---|
| `{op: "write", path, content, allowShrink?}` | replaces or creates the file under `site/` | placeholder-only content is 400 unless `allowShrink: true` |
| `{op: "replace", path, find, replace, all?}` | replaces the first (or every, `all: true`) exact occurrence of `find` | absent `find` fails the runner |
| `{op: "append-line", path, line}` | appends `line` (with a newline) under `site/`, creating the file if absent | |
| `{op: "fetch", path, url \| sharepoint, sha256?}` | uploads binary media under `site/media/<file>` as a GitHub blob | opt-in per tenant entry (`ops` must list `fetch`; `sharepoint: {drive_id, item_id}` also needs `fetchSources: ["sharepoint"]`); 10 MiB/file, 30 MiB/brief |
| `{op: "delete", path}` | removes one existing file under `site/` | accepted **only** in `site_preview_push`; authorized by the tenant entry's `write` op; refused everywhere else |

Example `site_preview_push` body on `POST /api/tenants/example/runners`:

```json
{
  "pullRequest": false, "branch": "site-preview/example",
  "title": "site: update home hero copy", "reason": "preview site copy edit on dev branch",
  "task": {"kind": "edit", "ops": [{"op": "write", "path": "site/pages/index.mdx", "content": "---\ntitle: Home\n---\n\nWelcome to Example.\n"}]}
}
```

A card-first dispatch (`POST /api/runners`, `POST /api/hub/runners`) reads `branch:` and `pr:` from the card's SCOPE. On a hub or operator card, either field checks out that existing head in `SCOPE.repo` and the runner pushes it with a normal push instead of allocating `card/<cardId>-<slug>`. The head must already exist and must not be the default branch, a protected branch, a tag, or `site-preview/<slug>`. A fork head is refused. There is no force-push. `pr:` (a number, `owner/repo#N`, or a github.com pull URL) updates that pull request and does not open a second one. A tenant card with only `branch:` keeps the preview and card-branch rules. `pr:` on a tenant card pins that pull request the same way. See `docs/runbooks/axle-mcp-hub-runners.md`.

**Card reports.** Every state change of a runner whose brief names a card (`card`, or a `Card: <url>` line in
the body) is posted on that card as a `## REPORT coding-agent` comment (queued, running, succeeded with the
PR, failed with the error and a log tail, timed-out), by the Control API through the governed gateway with the
`coding-agent` persona (signed `X-Axle-Persona`), audited as `runner.reported` / `runner.report-failed`. A
failed post never fails the runner. The gateway policy must list `coding-agent` among the tenant's personas
and mcp-planka must hold its key; the owner persona's `## Runner` mirror at check-in (v1) stays as it is.

**`llm` task kind** (built from every `runner: coding` card, feature flag `RUNNER_LLM_ENABLED`, `budget_usd`
required). The runner image runs a coder CLI (chart-owned `runners.llm.coderCommand`) against the LLM proxy with
a virtual key the Control API mints at claim: `soft_budget` = `budget_usd` (warn-only by default; when
`runners.spendCeiling` / `RUNNER_SPEND_CEILING` is on, `max_budget` = `min(2 x budget_usd, RUNNER_MAX_BUDGET_USD)`
checkpoints in-scope work and ends the run), lifetime = the run's timeout plus a grace, tagged `runner:`,
`tenant:`, `card:`, `project:`. The key exists only in the claim response; the Job spec carries no secret; the
key is revoked on result or timeout and its spend recorded (`result.keySpendUsd`; audit `runner.llm-key-minted` /
`runner.llm-key-revoked`). The runner reverts and fails on any changed file outside the repo entry's paths
and the brief's `owns`, then commits, pushes and opens the PR with a report (brief, files, VERIFY checkboxes,
spend vs budget). Spend read-back by tag is card C23 (`GET /api/tenants/<slug>/spend`).

## 6. PR protocol, CI gates and the reviewer

1. The runner opens the PR. CI runs: platform repo — gitleaks over history, layering law (no tenant
   slugs, hostnames or legacy project ids outside `docs/`), docs present (PRD, plan, ADRs, this
   guide), chart tests (`charts/<c>/tests/run.sh`), service tests (`npm test`); fleet repo — layering
   (no code), kubeconform, gitleaks, yamllint, `no-silent-deletions` (`[remove:<key>]` required when
   an entry vanishes); packs repo — `build-pack.sh --check` (hashes), `lint-skill.sh`, `eval-skill.sh`
   fixtures, `validate-pack.py`.
2. The Control API records a review (`review.requested`) and wakes the reviewer seat (Gabriela,
   `reviewer`, second model family; posts as GitHub App `axle-reviewer[bot]` so the approval counts).
   The PR's **merge class** comes from `your-org-fleet/policies/merge-classes.yaml` (plan
   `docs/plan/merge-classes-plan.md`, section 3): the highest class of any file it touches, most specific
   glob wins, unlisted paths are `b`. Runbook: `docs/runbooks/hub-agents.md`.

   | Class | Examples | Reviewer may | Merge |
   |---|---|---|---|
   | **a** | `docs/**`, `tools/**`, `charts/axle-spoke/**`, spoke-side services, skills and persona prose, fleet `docs/**` (`policies/merge-classes.yaml`; the demo canary's `spokes/<canary>/**` class-a rule ended with ADR-016, and a customer canary is class b), docs-repo `wiki/**` | approve | Control API (interim: the coordinator's `tools/pr-sweep.sh`) after the approve and green checks; no human |
   | **b** | `charts/axle-hub/**`, `services/control-api/**`, `schemas/**`, `docs/adr/**`, fleet `spokes/<customer>/**`, `hub/**`, `versions.yaml`, `roster.yaml`, `*/pack.yaml` | approve | one human decision (`Human Review` card; interim: a human GitHub approval), then the same merge path |
   | **core** | `terraform/**`, `policies/**`, `bootstrap/**`, `charts/axle-platform/**`, control-api auth/scopes/tokens, admission and network policy, `.github/**`, `CODEOWNERS`, `validate-pack.py` | comment only | human approval of record, always |

   Review depth follows the class and the diff shape (plan section 4): pin bumps, status notes,
   `casey-actions.md` edits and lockfiles get a deterministic no-model verdict; Class A docs a light
   lane; code and anything b or core the full lane. Tenant content repos keep their own routine paths
   (table below).
3. Merging: the Control API squash-merges once the rules above are met and audits `review.merged`;
   humans decide on cards, they do not press the merge button (reviewer-seat PRD D5). Until the class
   rules ship in the Control API (cards MC20 to MC24) the coordinator seat's `tools/pr-sweep.sh` merges
   under the same policy file, hourly, and logs every merge. Nothing merges with a failing check, from a
   draft, with conflicts, or into any base but `main`: **stacked PRs are not merged by anyone**; merge
   the base first. Today's two Control API merges stay as they are: an approved wiki PR in the docs
   repo (`wiki/**`, `REVIEW_AUTO_MERGE`; section 13) and a tenant content PR on routine paths after the
   tenant's reviewer persona records `critical-review approve` (O4/O6, ADR-006 (4)).

   | Tenant content repo path | Reviewer approval | Merge |
   |---|---|---|
   | `wiki/**`, `datasets/**`, `dashboards/**`, `content/**` only (`REVIEW_TENANT_ROUTINE_PATHS`) | tenant reviewer persona (`POST /api/tenants/<slug>/reviews/<id>/decision`, `approve`) | Control API after green CI when `REVIEW_TENANT_AUTO_MERGE` covers the paths (`review.merged`) |
   | anything else, or a mix of routine and non-routine paths | the approval is **downgraded to a comment** naming the paths (`review.posted` with `downgraded: true`) | human decision; customer-facing promotion stays a human gate (D2) |
   | tenant `tenantAutoMerge.enabled: false` | approval counts on routine paths | human, always |
4. Argo reconciles fleet changes (spoke Applications and `spoke-<slug>-<module>` Applications,
   selfHeal + prune). Verify the effect through telemetry (`GET .../telemetry`), the module
   Application state a human reports, or the next digest.
5. Rollback is a revert PR (a runner card reverting the change, or a human `git revert`).

6. **PR conventions** (plan M5; they are what keeps the human decision count low):
   - **One PR per change, not one per spoke.** A fleet change that touches seven `spokes/<slug>/`
     directories is one PR with one table of what changed where; a runner brief names every path.
   - **Single class per PR.** Do not mix a code or config change with a docs-only change, or a
     `bootstrap/**` line with a spoke value: the PR takes the highest class and the cheap part waits
     for the expensive gate. Split before opening; the reviewer kicks back mixed PRs that could have
     been split.
   - **Status notes are batched per day** (`docs/status/<date>-<topic>.md`, appended during the day,
     one PR), not one PR per hour.
   - **Pins ride a daily release train**: one fleet PR lists every chart, pack and image pin promoted
     that day with its source PR; canary first still applies per pin; the revert is per train.
   - **A pin merges only into a quiet gateway**: a pack, chart or image pin restarts the tenant's gateway
     pod, and OpenClaw refuses every new enqueue (sub-agent spawn, browser, tool call) while it drains, so
     a turn in flight ends in "I hit a snag". Run `tools/gateway-quiet.sh <slug|hub> --wait` from the
     platform repo and merge on exit 0; prefer the tenant's off-hours for anything not urgent.
     This manual rule is to be replaced by the [gateway rollout queue](../prd/gateway-rollout-queue-prd.md)
     (draft): deployments are gated by tenant maintenance window and gateway idle, not by whoever merges.
   - **A runner PR is not Done** until it is merged (coder-dispatch); the card carries the PR link and
     the class the sweep reported.

## 7. Tenant lifecycle: provision -> migrate -> test -> cutover -> decommission

An installed customer hub runs a new spoke from skill `spoke-onboarding` in pack `hub-customer`.
Azure follows `docs/runbooks/azure-hub-install.md` section 6.2. A migration follows
`docs/runbooks/tenant-migration.md`, not the new-spoke row. The GCP provision row below is the
GCP branch of that skill.

Generic procedure and tooling: `docs/runbooks/tenant-migration.md`, `tools/migrate/README.md`; the
private per-tenant plan lives in the fleet `docs/migration/` (`inventory-<slug>.md`,
`provision-<slug>.md`, `<slug>-data-import.md`, `test-<slug>-<ts>.md`, `cutover-<slug>.md`).

| Step | Who | How (through the allowed surface) |
|---|---|---|
| **Provision (after the one-time migration; the hub agent merges class b and the pack pin)** | Diego | Copy a reference spoke with `--reference <slug>` (ADR-016: the roster canary is a customer spoke and is not the implicit template; `tools/migrate/provision-spoke.sh` falls back to `roster.yaml` `canary` when `--reference` is omitted, so always pass it). Write `spokes/<slug>/values.yaml` (`slug`, `tenant.displayName`, `tenant.hostname`, `tenant.gsaEmail`, `budgets.*`, `wiki.*`, `sidecar.backupBucket`; reset the template's `secrets.extra`, `gateway.extraEnv`, `gateway.channels`, and `gateway.baseConfigOverrides`; drop soak `chartVersion` / `images.*` / module `version` overrides; keep `network`, `edge`, `secrets.cluster`, `sidecar.identity`), `spokes/<slug>/modules.yaml`, `egress-allowlist.yaml`, and `pulse-values.yaml`. Append the slug to `roster.yaml` `order`. Add `spokes/<slug>/hub-registration.yaml` and the same document at `hub/spoke-registrations.yaml` `hubRegistration.documents.<slug>` (`policySet: default`, allowlisted servers only). Do not edit `hub/values.yaml`, `bootstrap/**`, or `policies/**` for this spoke. Add packs `tenants/<slug>/pack.yaml` (`extends: spoke-base`), let Cloud Build sign it, then pin only `pack.version` and `pack.image` (class `a`). The ApplicationSets pick up `spokes/<slug>/values.yaml`. Terraform plans the GSA and backup bucket from `order` when `roster_file` is set. Still a person: Terraform apply (stop on any destroy), secret values, the customer's IdP, and the SSO sign-in. Checklist: `docs/runbooks/spoke-onboarding-checklist.md`. One-time cutover and rollback: `docs/plan/spoke-onboard-class-b.md`. Until that migration is merged, the old core edits of `hub/values.yaml` and the bootstrap tenant list are still required. Commission when `GET /api/tenants/<slug>/telemetry` reports `health: ok` and no drift. |
| **Migrate** (legacy -> Axle) | coordinator seat with Casey | `inventory.sh`, `export-state.sh`, `convert-overlay.py`, `provision-spoke.sh`, `import-state.sh`, `import-modules.sh` (`tools/migrate`); the legacy side is read-only for tooling; database dumps and one-off Jobs are Casey's. Personas: read the fleet `docs/migration/<slug>-data-import.md` and `test-<slug>-*.md` when a tenant asks where they stand. |
| **Test** | coordinator seat | `test-spoke.sh <slug> --fleet-doc` -> `test-<slug>-<ts>.md`; every check PASS or SKIP with an accepted reason. Personas read the report through `GET /api/docs?repo=<fleet>&path=docs/migration/test-<slug>-<ts>.md`. |
| **Cutover** | Casey (one step per line in `cutover-<slug>.md`) | certificates for the legacy hostnames on the edge (needs-apply), HTTPRoutes and Keycloak redirect URIs (fleet PR), DNS TTL down, pause the legacy gateway, final state delta, DNS repoint, watch 60 minutes; rollback = DNS back and legacy gateway to 1 replica within the window. Personas never repoint DNS, pause a legacy workload or touch the legacy project. After cutover Mateo watches `telemetry` and `audit` for the tenant during the first hours and files anything odd as a `support` request with the evidence. |
| **Spoke wiki** (part of provisioning; on by default) | Diego (fleet values), the tenant (personas), the coordinator seat (content repo `wiki/`, cron) | `wiki.enabled: true`, `wiki.repo: <org>/<slug>-content`, `wiki.scribe` / `wiki.reviewer` (two personas the customer names) in `spokes/<slug>/values.yaml`. The content repo allowlist is `contentRepos` on `spokes/<slug>/hub-registration.yaml` (class `b`), not a `hub/values.yaml` edit. `wiki/` is seeded from `docs/templates/spoke-wiki` in the content repo. The daily `wiki-upkeep` cron runs on the spoke gateway (12:00 UTC). Runbook `docs/runbooks/spoke-wiki.md`. Hub personas never read a spoke wiki. |
| **Hibernate / wake** | Diego (Stage 2) | fleet PR: `gateway.replicas: 0` and module entries `enabled: false` (data retained, section 8); wake by reverting. Tenant consent first (`spoke-hibernation`). |
| **Decommission** | Casey | after the retention window: legacy namespace paused, databases exported once more, legacy project deleted with the plan (PRD 23). On Axle, `state: uninstall` with `retainDataUntil` per module (section 8), then the spoke directory removed with `[remove:...]` in the PR and the Terraform tenant removed (human). Deletion of retained data after the date is a platform Job **[not yet built]**. |

## 8. Module lifecycle: enable, disable, restore, pins

Modules today: `planka` (Boards), `twenty` (CRM), `open-webui` (Chat), `mattermost` (Threads),
`rag-api` (RAG memory), `docs`, `akaunting` (Books). Each is a separate Argo Application
`spoke-<slug>-<name>` created from an entry in `spokes/<slug>/modules.yaml`; chart version from the
entry's `version` else `versions.yaml` `modules.<name>`. Runbook: `docs/runbooks/module-authoring.md`
(sections 2, 6 and 7 are the ones you need); Chat specifics `docs/runbooks/chat-module.md`; mail
`docs/runbooks/platform-mail.md`.

| Action | Fleet edit (runner PR against `spokes/<slug>/modules.yaml`; routine path) | Result |
|---|---|---|
| Enable (install) | add the entry (`name`, `enabled: true`, `values`: `module.hostname`, `database.host`, `network.keycloak.cidrs`, `tools.image`, plus `mail.*` for Threads/CRM/Books, `agents.enabled` for Chat); copy the shape from the roster canary's `spokes/<canary>/modules.yaml` (or any spoke that runs the module) | backup (empty), migrate, rollout, PostSync verify; `Synced/Healthy` = commissioned. Database, role and module secrets are a **human** step first (runbook 5) |
| Disable | `enabled: false` on the entry | Deployments to 0, HTTPRoute removed; PVC, database, secrets retained |
| Re-enable | `enabled: true` | backup, migrate, rollout, verify; data present |
| Pin a candidate on one spoke | `version: "<chart version>"` on the entry (the roster canary first, ADR-012) | that spoke runs ahead of `versions.yaml` |
| Upgrade everyone | `versions.yaml` `modules.<name>` (and the mirror `moduleApplicationSet.versions.<name>` in `bootstrap/values/axle-argocd-bootstrap.yaml`, which is `bootstrap/**`: name a human) after the canary soak | backup -> migrate -> rollout -> verify per spoke; a failed verify leaves the Application `Failed`; **rollback is the revert PR** |
| Restore | `restore.fromObject: gs://<tenant backups bucket>/<slug>/modules/<name>/pre-upgrade-<ts>.sql.gz` under the entry's `values` for one sync, then a second PR unsetting it | wave -2 hook drops the schema and replays the dump; the object name comes from the module's backup hook (a human lists the bucket) |
| Uninstall | `state: uninstall` and `retainDataUntil: YYYY-MM-DD` | only PVC, tenant ExternalSecrets and the retention ConfigMap remain |

CRM on a Microsoft spoke (realm `identityProviders` with `providerId: microsoft`): the `twenty` entry also
carries `twenty.auth.microsoft` and `AUTH_MICROSOFT_APIS_CALLBACK_URL` in `twenty.extraEnv`, and the tenant's own
multi-tenant Entra app plus `tenant--<slug>--TWENTY_MICROSOFT_CLIENT_ID` / `_SECRET` exist first (human step;
`modules/twenty/README.md` "Sign-in methods", Microsoft spoke checklist). Fleet CI `twenty-auth` fails the PR when
the block sits under another module or is missing.

Also per module: an allowlisted MCP server and its Keycloak client go on
`spokes/<slug>/hub-registration.yaml` (class `b`). A business server, `tenantPolicy`, or a
custom policy set stays in `hub/values.yaml` (core, human). A `module-optin` request from a
tenant for `planka` or `twenty` is inside delegation (`policies/delegation.yaml`
`module-optin.modules`) and its approval opens the fleet PR itself. `twenty` is not on the
registration allowlist, so that opt-in is still core.

Drills a human can run for you: `tests/drills/module-upgrade-rollback.sh`,
`tests/drills/module-disable-retain.sh`.

## 9. Chart publishing and pin promotion (canary -> tenants)

**The canary is Tenant C, a customer spoke (ADR-016).** On the Brightwire hub the roster's canary is
`tenant-c` from the fleet PR "roster: tenant-c is the fleet canary" onwards. Before that it was
`tenant-a` (ADR-007), which moved to Azure on 2026-11-02. The generic `fleet-canary` of ADR-012 was never built.
Candidates land in `spokes/<roster canary>/*` first and soak there. Below, "canary" means `spokes/<roster canary>/`,
read from `roster.yaml` `canary`. Because the canary is a customer, the window, soak, promotion criteria, coverage
rule (paths the canary does not run soak on the first spoke in `order` that runs them) and rollback are in
[canary-spoke.md](canary-spoke.md). Those rules take precedence over the 60-minute wording below.

Publishing a version the fleet will run is the coordinator seat's job: `make push-dev CHARTS=<charts> FLEET_DIR=<fleet>` from
merged `main` publishes each chart once as `0.0.0-dev.<UTC timestamp>` and opens the fleet PR that
pins it (`versions.yaml`, bootstrap values, bootstrap Applications). A push to `main` that changes a chart
also publishes that dev version from `.github/workflows/publish-charts.yml` and does not open the pin PR;
the pin is still what makes a version live. Images are built and
cosign-signed by Cloud Build and pinned by digest. Runbook: `docs/runbooks/chart-publishing.md`.
Personas do not publish (**[not yet built]**: a runner task that runs `make push-dev`).

**Promotion path** (Diego, Stage 2; `openclaw-gateway-update`): a candidate lands on the canary
first, soaks for `roster.yaml` `soakMinutes` (240 on the customer canary; [canary-spoke.md](canary-spoke.md) section 4) with green telemetry **and a healthy edge backend**, then
moves to the stable channel in roster order. Soak check, all four: Argo `Synced/Healthy` for the spoke and
its module Applications; `GET /api/tenants/<canary>/telemetry?history=20` `ok` without drift; the tenant
apex and every public hostname of the spoke answer 200 from outside (on 2026-09-22 the canary apex answered
503 for 17 minutes while Argo stayed Healthy: the load balancer's backend health is not Argo health,
`charts/axle-spoke/templates/service.yaml`); `test-spoke.sh <canary> --fleet-doc` PASS/SKIP only. A policy or
CRD that a configuration change depends on (HealthCheckPolicy, NetworkPolicy, admission) ships as its own
fleet step **before** the dependent change and is verified from outside first. A soak that must not touch
a public website pins the `site` module entry's `version` to the stable value for that release (the canary's public site is a customer site).

| Level | Where the candidate pin lives (canary) | Where the stable pin lives |
|---|---|---|
| spoke chart | `spokes/<canary>/values.yaml` `chartVersion` | `versions.yaml` `axle.charts.axle-spoke` (+ `axle.chart`) |
| module chart | `spokes/<canary>/modules.yaml` entry `version` (and `enabled: true` for an on-demand module) | `versions.yaml` `modules.<name>` (+ bootstrap mirror, human) |
| gateway / sidecar / pulse image | `spokes/<canary>/values.yaml` `images.*` | each `spokes/<slug>/values.yaml` `images.*` (**[not yet built]**: a single fleet-wide image pin) |
| pack | `spokes/<slug>/values.yaml` `pack.image` (digest) and `pack.version`; on the canary this is the recomposed, signed tenant pack of the roster canary (it composes spoke-base; ADR-007 5, ADR-012 5); hub: `hub/agents-values.yaml` | `versions.yaml` `packs.<name>` records the version; the digest stays per spoke |
| hub charts (axle-hub, axle-platform, bootstrap) | none: the hub is its own canary | `versions.yaml` + `bootstrap/*.yaml` `targetRevision` (human) |

Procedure for a promotion PR: read the canary value and the current stable value through
`GET /api/docs`; confirm the canary telemetry has been `ok` without drift since the pin landed
(`GET /api/tenants/<canary>/telemetry?history=20`) and the apex and every public hostname answered 200 throughout; write one Planka card (`## BRIEF` starting with title `pins: <chart> <old> -> <new> (canary soaked <n>h)` and citing the canary evidence, `## SCOPE` naming the fleet repo and exact `owns:` files, `## VERIFY`, `## BUDGET`) and dispatch it via `POST /api/runners` (`{"cardId": "123456"}`). Never pin a range or a floating tag (Argo follows exact versions only);
never remove a per-spoke override that a human placed as a soak without asking; a rollback is the
same PR with the values swapped.

After any fleet pin merge, hard-refresh the root Application before waiting for the rollout: the root
app can sit on the older fleet commit for 25 minutes or more after the merge, so a pin can look merged
while nothing rolls. The hub admin (or the pin-watch skill, once updated) annotates it:
`kubectl -n argocd annotate application root argocd.argoproj.io/refresh=hard --overwrite`. A merge that
has not started rolling within 5 minutes of the merge is a stale comparison, not a failed pin: refresh
first, then read `GET /api/diagnostics/argocd/applications/root` for the operation state.

Packs: a change to `hub/skills/**` or a persona file is a packs PR (section 3); after merge the
coordinator seat builds `packs/<name>:<version>` with Cloud Build (signed `pack.sig`) and the new
digest is a fleet PR on `pack.image` — canary or hub first, tenants after the soak
(`docs/runbooks/pack-authoring.md`). **Digest only, never a tag:** `pack.image` is `…@sha256:<PACK_DIGEST>`
from the Cloud Build output; a tag is not a pin. An earlier fleet change pinned six tenant packs by tag before the images
existed and the Applications sat in `ComparisonError` for about 20 hours until follow-up changes pinned digests. A brief
without the digest says "pack release needed" instead of inventing an image reference.

## 10. Budgets, model tiers and delegation

- **Budgets** live in `spokes/<slug>/values.yaml` `budgets` (`monthlyUsd`, `softAlertPercent`,
  `hardStop`, `maxPersonas`) and mirror the tenant's LiteLLM virtual key. A tenant `budget` request
  is approved by Carlos or Sonya when it stays within `policies/delegation.yaml`
  (`budget.maxIncreasePercent` 25 against the current value, `budget.maxMonthlyUsd` 500; decreases
  always pass); the approval opens the fleet PR on `request/<slug>/<id>`. After the merge the
  Control API budget reconcile (`LLM_BUDGET_SYNC_MODE`, budget control plane PRD phase 1) carries
  it to LiteLLM: one team per spoke (`axle-tenant-<slug>`, cap = `monthlyUsd`, 30 d, soft budget at
  the first `ladder` rung or `softAlertPercent`) with the spoke's keys under it and no key cap of
  their own; the hub team `axle-hub` for `hub-agents` and `hub-<persona>` keys (cap
  `budgets.principals.agents.<persona>` or `agentDefaultUsd` in `hub/agents-values.yaml`).
  `GET /api/llm-proxy/budgets` (read scopes) is the dry-run plan; `POST
  /api/llm-proxy/budgets/reconcile` (`llmproxy:reconcile`) applies it when the mode is `manual`;
  `auto` runs it every 5 minutes. Nobody edits LiteLLM budgets by hand any more: a hand edit is
  drift the next run reverts. A key that has spend this month keeps its old cap until its reset
  (the new team counts from 0). While the mode is `off`, a human still updates the key after the
  merge, so say so in the decision note.
- **Model catalog and tiers** (LiteLLM `model_name`s, `bootstrap/values/llm-proxy.yaml`; allowlist
  `policies/model-allowlist.yaml`): `default` (the tenant-facing alias; Gemini 3 Flash on Vertex
  since the MALFORMED_FUNCTION_CALL finding, `docs/runbooks/agent-memory.md` 8), the Vertex Gemini
  family (`gemini-3-flash`, `gemini-2.5-flash`, `gemini-2.5-flash-lite`, `gemini-2.5-pro`: second
  family, the reviewer lane), `text-embedding-005` (memorySearch and rag-api; every key needs it),
  and since 2026-09-22 the legacy multi-provider catalog: xAI (`grok-4.5`, `grok-4.3`,
  `grok-build-0.1`; the hub personas run on `grok-4.5`), Anthropic (`claude-opus-5-*`,
  `claude-opus-4-8`, `claude-fable-5`), OpenAI (`gpt-5.5`, `gpt-5.6-*`, `gpt-6-astra-*`, image,
  transcription, speech, `text-embedding-3-small`), Fireworks (`deepseek-v4-pro`, `kimi-*`,
  `glm-5.2`, `gpt-oss-120b`) and the semantic auto-router aliases (`Auto`, `Auto-economy`,
  `Auto-performance`). Vertex is keyless (Workload Identity); the other providers' API keys are
  Secret Manager `platform--llm-proxy--<PROVIDER>_API_KEY`, synced by the axle-hub chart into the
  `llm-proxy-providers` Secret mounted only on the proxy. **Vertex is not the only approved
  provider**: PRD 16 says every model call goes through LiteLLM and no provider key exists outside
  the proxy; adding a model or a provider is a catalog change (fleet PR on
  `bootstrap/values/llm-proxy.yaml` plus the allowlist, and a new Secret Manager key when the
  provider is new). Model Ops follows `docs/runbooks/llm-proxy.md`: after the fleet PR and Argo sync,
  read `GET /api/llm-proxy/keys`, dry-run `POST /api/llm-proxy/reconcile`, apply if there is drift,
  then `POST /api/llm-proxy/probe` for the new model. The Control API reconciles the `default`
  tier onto all managed keys every 300 seconds when `controlApi.llmProxy.syncMode: auto`; `reviewer`
  and the Control API admin key are excluded. Changing the allowlist or a tier is a `policy`
  request -> human while `policies/**` is core.
- **Cost** (Miguel, `cost-review`, `model-perf-audit`): LiteLLM spend per key alias
  (`tenant-<slug>`, `tenant-<slug>-chat`, `hub-agents`, `reviewer`), `budget.alert` /
  `budget.exceeded` audit events from the LiteLLM webhook (every `event` / `event_group`, team events
  resolved to the spoke) and from the budget reconcile (spoke and hub team caps at the alert rung and
  at 100 %, once per period: LiteLLM 1.102.0 alerts on a team only once it is over), Pulse cost
  boards. `GET /api/llm-proxy/keys` shows each key's spend and budget without its token;
  `GET /api/tenants/{slug}/spend` gives the tenant window when spend reads are enabled.
  `cost:read` and `policy:propose` still have no standalone resource routes.
- **Delegation bounds** (`policies/delegation.yaml`): `agentApprovable: [budget, persona,
  module-optin]`; `persona.withinPackLimit`; `module-optin.modules: [planka, twenty]`. Never
  widened by a persona; a change is a fleet PR with a human reviewer. Requests outside the bounds
  go `needs-human` with your recommendation in the note.
- **Hub spend**: key `hub-agents` (500 USD / 30 d, `hub/agents-values.yaml` `budgets`); crons only
  for work that needs an agent turn, `lightContext`, budget lane (`cron-job-authoring`).

## 11. Incident basics: drift, backups, restart

Doctrine: `fleet-health`, `k8s-fault-tree`, `openclaw-diagnostics`, `incident-commander`. System of
record: the Control API (directive and request ids, audit events). Security stops freeze, not heal.

| Signal | Where you see it | What you do |
|---|---|---|
| `telemetry.drift: true` / `mismatched: [...]` | `GET /api/tenants/<slug>/telemetry` (sidecar compares operator-layer hashes with the boot baseline and `expected-hashes`) | Drift is reverted by Argo selfHeal on the next sync; if it persists, `run-diagnostic` directive, then a `support` request naming the mismatched layer. A hub `PUT expected-hashes` after a legitimate pin is a human step. |
| `health` not `ok`, gateway restarts | telemetry `health`, `body`; `GET /api/tenants/{slug}/pods` and `.../events` | Read pod state, restarts, last-state reason and recent events first; read capped, audited logs if needed, then issue `run-diagnostic` for the gateway's own view (health, PID, hashes, backup). `restart` only when the evidence calls for it (idle-gated). Cite the directive id. |
| Backup freshness stale | telemetry `backup` fields; `sidecar.backup.completed` audit events | Sidecar backups run on `sidecar.backupSchedule` to the tenant backups bucket (`overlay`, `workspace`, `memory`, `tenant-skills`, `mempalace`); a manual run is a human step (`docs/runbooks/agent-memory.md` 5). Restore of gateway state is the `import-state.sh` pattern (human). Module restore is section 8. |
| Hub gateway state volume filling | gateway or volume capacity alerts; namespace pods and events | Size the hub gateway state PVC from the sum of the per-agent database and session caps rather than a fixed starter default (for example, expand from 10 GiB to 30 GiB when aggregate caps exceed the starter volume). If the storage class supports expansion, expand the PVC in place; PVCs cannot shrink, so rollback means reverting the workload change while retaining the expanded volume, not requesting a smaller volume. |
| Module Application `Failed` / `Degraded` | `GET /api/diagnostics/argocd/applications?name=<application>` (sync, health, operation message); namespace pods and events | If the comparison is stale, request one audited hard refresh with a reason. If a resource is actually failed, name it in the PR to revert or restore; do not re-run hooks by hand. |
| Budget alert | `budget.alert` / `budget.exceeded` audit events, hub chat post | Sonya: tell the tenant through its request thread; a raise is a `budget` request (section 10). |
| Silent bot / channel exited | tenant `support` request; telemetry, namespace pods and events | Read the container state and recent redacted logs, then `run-diagnostic`; channel plugin trust and Mattermost findings: `docs/runbooks/channels.md`. |
| Persona over the limit, overlay refused | `sidecar.policy.overlay-refused` events | The pack limit is `budgets.maxPersonas`; reject or route the request with the limit named. |
| Hub itself unhealthy (Control API 5xx, no telemetry from any spoke) | your own calls fail | Escalate to a human at once (section 12); do not retry in a loop. |

## 12. What to escalate (to humans or the coordinator seat)

Always human: IAM, Terraform, secrets and key rotation, admission or network policy, delegation
bounds, branch protection, the runner allowlist, cutover and DNS, deleting data or a tenant, Keycloak
users and realms, anything touching the legacy project, anything with money outside the delegated
bounds, a security finding (freeze, record, escalate). Always coordinator seat (via Carlos -> Casey):
chart or image publication, a failing runner you cannot fix by re-briefing, a code change (Stage 1–2),
a runbook that is wrong about the platform. When hub work is red or blocked, the mention names both
Casey and the hub admin assistant — the hub pack and spoke-base skills carry that routing rule.
Path: a `support` request on tenant `hub`
(`POST /api/tenants/hub/requests {kind: support, summary, payload: {evidence, recommendation}}`) so it
is on the record, plus one line in hub chat to a human when it is urgent. Break-glass is never
yours to request for yourself; it is requested by a human on their own identity (ADR-006 (5)).

A spoke verification named on a PR or a card is not an escalation. Carlos or a board-owner seat runs `POST /api/tenants/{slug}/verify-turns` and reports it done only from that result. When no sanctioned tool can run the check, file `POST /api/tenants/hub/requests` with `kind: support` and a summary that names the missing capability (the tool, the seat, the surface, and the channel). Do not ask a person to mention the seat or to run the check.

Before escalation, collect the relevant Application, pod, event and redacted log summaries through
`GET /api/diagnostics/*`; for LiteLLM, include health, catalog, key drift and a probe result.
These reads and the typed reconcile route are part of routine hub administration. Escalate the
specific action that still needs a human, with the Control API record id and the proposed fix.

## 13. Wiki upkeep and keeping this guide current

Curated knowledge has two layers (ADR-006 (6), amended 2026-09-21). The **product wiki** in the docs
repo (`axle-docs`, `wiki/**`) says what the platform is and does, in functional, customer-facing
prose for humans (product, sales, blogs, learning hub, diagrams) and for the Brightwire spoke agents
through the Docs site and RAG: one page per capability with the sections What it is / Who it's for /
What it does / How to use it / Limits / Changed on, no code, no hostnames or secrets, technical detail
linked as platform-repo paths (style guide `wiki/README.md`). **This guide** and the runbooks remain
the agent-facing operations layer. Both are kept current from the same read: `GET /api/digest?since=&until=`
(default the last 24 h; max 14 days) returns merged PRs across the platform, fleet and packs repos
(title, repo, number, author, `mergedAt`, labels, `changedPaths` groups), Control API events in the
window (`token`, `runner`, `review`, `request`, `directive`, `breakglass`, `budget`) and
`practiceChanges` with `guideProposal.ops` for this guide. The daily chat post of the digest is no
longer part of the flow; `POST /api/digest/post` stays for ad-hoc use (a human asks, or a persona is
asked) and audits `digest.posted`.

Procedure (Carlos, skill `wiki-upkeep`, cron `hub-wiki-upkeep` at 13:00 UTC, agent turn):

1. **Read the change.** `control_api_request GET /api/digest` (default window). Note `pullRequests`,
   `practiceChanges`, `errors` and anything a human should hear about (`breakglass.*`, `token.*`).
   When `truncated` is true, `omitted` lists the pull requests whose files were not read; narrow
   `since` and read that slice again.
2. **Read the wiki.** `GET /api/docs/list?repo=<docs repo>&path=wiki` for the page list, then
   `GET /api/docs?repo=<docs repo>&path=wiki/<page>.md` for every page a change may touch (always
   `whats-new.md`; `README.md` for the style guide when in doubt).
3. **Decide.** Only **functional** change counts: a new or changed capability, module, policy or
   product behaviour (a new module, a changed default model tier, a new request kind, a changed
   approval bound, a new Pulse menu item). Ignore refactors, pin bumps, CI, tests, image rebuilds,
   status notes that report no new behaviour. Map each functional change to the pages it affects;
   a change that fits no page is a new page only when it is a capability of its own.
4. **Rewrite.** Rewrite each affected page **fully** in the style guide (not append-only): update
   the sections, keep "Changed on" newest first with a dated line naming the source
   (`- <date> — <what> (<repo>#<n> / ADR-nnn)`), mark unbuilt things "planned", and add a dated
   entry to `whats-new.md`. Never paste code, hostnames, bucket names, digests or secret names.
5. **One runner PR.** Write one Planka card against the docs repo and dispatch it via
   `POST /api/runners` (`{"cardId": "123456"}`):
   `## BRIEF` (within the 7,500 UTF-8-byte limit) starts with title
   `wiki: <YYYY-MM-DD> — <n> pages from <m> merged changes`, lists each page and its cited sources
   (`- wiki/<page>.md: <what changed> — sources: <repo>#<n>, ADR-nnn`; the reviewer requests changes
   if sources are missing), and gives the full rewrite instructions; `## SCOPE` names the docs repo
   with `owns:` limited to the changed `wiki/<page>.md` files (the repo policy refuses anything
   outside `wiki/**`) and `ticket: wiki-<YYYY-MM-DD>`; `## VERIFY` lists the checks; `## BUDGET` sets
   `budget_usd` and `runner: coding`. Review is always on. No wiki change: no card or runner, one
   line in `memory/<date>.md`.
6. **Review and merge.** Gabriela reviews (routine path `<docs repo>:wiki/**`) and checks each page
   against the cited sources, which the Control API fetches for her prompt (titles and changed files
   of the cited PRs). On `approve` the Control API waits for the head commit's checks. When the base
   branch has a merge queue, it enqueues the pull request and audits `review.queued`; the queue's
   merge group run is the up-to-date test, so a behind head is not updated first, and strict status
   checks stay on. When the repository has no merge queue, it squash-merges with the fleet App token
   and audits `review.merged` (`review.merge-skipped` with a reason when it refuses, including a
   failed merge group or a removal from the queue). A head that strict status checks left BEHIND,
   on a repository with no merge queue, is updated once from its base branch
   (audited `review.branch-updated`, green and class `a`; class `b` and `core` are not updated)
   and not merged until the new head's checks pass.
   This is the only merge the Control API ever makes; you never merge and never ask a human
   to merge a wiki PR that the reviewer did not approve.
7. **Publish.** The docs repo's `publish` workflow renders `index.md` and syncs `wiki/**` to the
   Brightwire documents store under `documents/product-wiki/`; the Docs module rebuilds within 15
   minutes and the rag indexer follows on its schedule. Customer spokes do not receive the wiki
   unless a human enables it for that tenant (`docs/runbooks/tenant-migration.md`).
8. **Record.** In `memory/<date>.md`: the window, pages changed, runner id, review id. Follow the
   runner once per later turn (`GET /api/runners/<id>`, `GET /api/reviews?status=approved`).

Keeping **this guide** current uses the same card-only dispatch: when `practiceChanges` is
non-empty, check whether the section already says what the change says (`GET /api/docs` on the
guide), drop the covered lines, and create a **second** Planka card against the platform repo
(`## BRIEF` within 7,500 UTF-8 bytes starting with title
`docs(operations): digest <date> — fold N practice changes into the guide` and listing the
remaining lines from `guideProposal.ops` to append under the change log at the end of this file,
`## SCOPE` owning `docs/operations/fleet-operations-guide.md`, `## VERIFY`, `## BUDGET`), then
dispatch it via `POST /api/runners` (`{"cardId": "123456"}`). Gabriela reviews (routine path
`docs/**`); a **human merges** (the auto-merge covers the docs repo's `wiki/**` only). Prose
changes inside a section are a further card-dispatched runner brief, or a `support` request to the
coordinator seat when the change is a code contract.

Note: the project-board sweep (section 4) is an in-process Control API schedule, not a cron and
not an agent turn; its output reaches the wiki through the `projects` dataset and the digest's
`sweep.run` events, never through a chat post.

The cron is **pack-declared** (`packs/hub/pack.yaml` `crons[]`, plan C06): `hub-wiki-upkeep`,
declaration key `axle.hub.wiki-upkeep`, agent `main`, `0 13 * * *` UTC, isolated session, light
context, 900 s, no delivery. The pack schema (`packs/schemas/pack.schema.json` `$defs/cron`) and
`packs/tools/validate-pack.py` (`--self-test` for the rules) only admit that shape: a 5-field cron or an
`every` interval, `session: isolated`, `lightContext: true`, a bounded `timeoutSeconds`, an agent that
is a persona of the pack. The chart renders ConfigMap `pack-crons` (`charts/axle-spoke`, values
`pack.crons.{enabled,prune,declarationPrefix}`) with the applier that converges the gateway's jobs to
the manifest by declaration key: add when missing, `openclaw cron edit` in place when the key exists
(the job created by hand on 2026-09-21 carries the same key, so it is updated, never duplicated),
remove a job under the `axle.` prefix that the pack no longer declares. The applier runs in the
gateway pod (card C06.1): the ConfigMap is mounted at `/axle/pack-crons` and a `postStart` hook on the
gateway container waits for the gateway to answer, then runs
`node /axle/pack-crons/apply-crons.mjs --pack /axle/pack.yaml --settings /axle/pack-crons/settings.json
--extra <state>/overlay/specialist-crons.json`; the run is appended to `/tmp/pack-crons.log` in the
container and echoed to the pod log (`pack-crons: N declared, A add, E edit, X enable, R remove`).
After that one-shot converge the hook starts `watch-specialist-crons.sh` (same ConfigMap) so a late
sidecar write of `specialist-crons.json`, or a later edit/retirement (including a valid empty list),
re-runs the same applier when the file's content hash changes. Missing or invalid extra files are
fail-closed in the watch (no apply, so no accidental prune). The watch mirrors only new status lines
and the current apply chunk (8 KiB cap) into the pod log; it never replays the accumulated
`/tmp/pack-crons.log` (that file is rotated at 64 KiB). The one-shot postStart converge may still
mirror its single initial run as before. The hook never fails the container. postStart returns immediately: the health wait, the one-shot
converge and the watch run in a background job, and the hook does not hang on the watch loop.
Kubelet does not start the next container until postStart returns, so a foreground wait held the
sidecar and the other helper containers. The job waits up to 180 s for the liveness path. If the
path is still down, it keeps retrying through the startup-probe window (300 s more, 480 s from
container start), converges when the path answers, then starts the same watch. If that window also passes, or a command fails, the log says so and the same command line
reruns the converge by hand. A declared job OpenClaw has disabled (an auto-disable after failures
included) is enabled again on that converge (`openclaw cron enable <id>`; `cron edit` does not change
the bit). A job the pack does not declare is left as it is, disabled or not. The hand-created hub job
carries the declared key, so the first run edits it in place.
`openclaw cron list` shows the job with its declaration key; `openclaw cron run <id>` triggers it for a test. For a
test on a busy day, ask for a shorter window in the message ("for the last 6 hours"): the skill passes
`since` to the digest.

Person-scoped reminders are a separate chart flag, `gateway.userCron` (default off). When a spoke turns it
on, the gateway loads `plugins/user-cron` and the fronted seat uses the `user_cron` tool. Those jobs have
no declaration key, so this applier does not add, edit, or prune them. A job is a one-shot (`at`) or a
5-field cron in the person's IANA timezone; the woken turn is an isolated agent turn that announces back
to that person's chat. The chart caps how many jobs one person may hold and how often a recurring job may
fire. The raw `cron` tool stays available on gateways that leave the flag off (hub seats that already
allow it). The pack still has to allow `user_cron` on the fronted seat, and a gateway image that contains
the staged plugin has to be pinned before the flag is turned on.

## 14. Runbook index

| Runbook | Use it when |
|---|---|
| `docs/runbooks/hub-agents.md` | runners, the reviewer identity (`axle-reviewer`), review rules |
| `docs/runbooks/agent-memory.md` | memory planes, memorySearch through LiteLLM, MemPalace, RAG, backups, the two-layer memory policy (9) and the legacy relabel convention |
| `docs/runbooks/chart-publishing.md` | `0.0.0-dev.<ts>` chart versions, what the fleet pin PR edits, Argo caching |
| `docs/runbooks/tenant-migration.md` | legacy -> Axle procedure, state classes, parity requirements, cutover checklist template |
| `docs/runbooks/module-authoring.md` | module package layout, composition, SSO, data provisioning, lifecycle (6), tool surface (7), adding a module |
| `docs/runbooks/channels.md` | Mattermost/Teams channel plugins, the bundled-origin trust rule, verification |
| `docs/runbooks/chat-module.md` | Open WebUI with persona connections (`openclaw/<agentId>`), Chat vs Threads, client-tools finding |
| `docs/runbooks/platform-mail.md` | the SMTP relay, secrets, from addresses, the four relay addresses in every egress rule, rotation |
| `docs/runbooks/keycloak-sso-session.md` | hub realm SSO idle/max (MCP login lasting a work day) and how to read them back from the Keycloak admin API |
| `docs/runbooks/hub-admin-mfa.md` | hub admin second factor: `postBrokerLogin: mfa` (passkey, authenticator app, recovery codes), adding a hub admin, changing your own factors, two-person reset after losing every factor |
| `docs/runbooks/axle-mcp-oauth.md` | MCP OAuth for `https://mcp.axle.example.com/mcp`: pre-registered clients, anonymous dynamic registration, redirect allowlist, stale-client cleanup, deploy |
| `docs/runbooks/pack-authoring.md` | how a skill, persona or plugin ships (lint, fixture, signed build, canary pin) |
| `docs/runbooks/mcp-server-porting.md` | governed-gateway MCP servers and per-tenant credentials |
| `docs/runbooks/argocd-bootstrap.md` | the app-of-apps, Applications, ApplicationSets and their values |
| `docs/runbooks/sql-hardening.md` | database ownership and revokes for module databases |
| `docs/runbooks/pulse-tenant-content.md` | tenant content repos, buckets, Pulse publishing |
| `docs/runbooks/hub/gateway-oom.md` | the gateway OOMKilled / container-restart alert: what the Control API watches, the chart values that turn it on, and what to do when it fires |
| `docs/runbooks/hub/agent-heartbeat.md` | the agent liveness alarm: state-database probe, failure count, dead-man's switch, Mattermost dedupe, and the forced-failure drill |
| [Backup and disaster recovery](../runbooks/backup-dr.md) | which asset is backed up, a point-in-time restore of one database, a last-resort full restore, and the restore drill |
| [Incident severity](../runbooks/incident-severity.md) | SEV-1 to SEV-4, response targets, and the post-incident review. Escalation stays section 12 |
| [Spoke onboarding checklist](../runbooks/spoke-onboarding-checklist.md) | the operator checklist for a new spoke, including the blocking SSO gate before handoff |
| [Gateway restart authority](../runbooks/gateway-restart-authority.md) | who may restart which gateway, and the idle rule |
| docs repo `wiki/README.md` (via `GET /api/docs?repo=<docs repo>&path=wiki/README.md`) | the product wiki: purpose, audience, page list, style guide the `wiki-upkeep` PRs must follow (this guide, section 13) |
| `docs/runbooks/spoke-wiki.md` | per-spoke wiki (every tenant's own `wiki/**`): template, spoke-base `wiki-upkeep` skill, tenant-scoped runner/review/merge, publishing, privacy, provisioning defaults |
| `docs/runbooks/tenant-spend.md` | tenant window spend (`GET /api/tenants/{slug}/spend`): attribution rules, the LiteLLM read key, the sidecar proxy path, what the sweep compares (D7) |
| `docs/runbooks/project-fast-path.md` | the 5-minute mention / report / human-comment check, its rules and bounds, the Planka webhook receiver and how to wire Planka to it, canary verification |
| `docs/runbooks/spoke-documents.md` | per-spoke project documents (PRD D16): `documents.provider` (`gdrive` \| `sharepoint` \| `none`) -> `ENVIRONMENT.md` and persona MCP clients; `mcp-gdrive` folder allowlist, keyless DWD or key identity, the needs-apply checklist (Drive folder, service account, Secret Manager names, fleet values, pack `tools.allow`) |
| `docs/runbooks/org-policy-admin-grant.md` | a human-only org policy exception (never a persona action) |
| `docs/runbooks/llm-proxy.md` | LiteLLM for Model Ops: reading the catalog, keys and health through the Control API, adding a model end to end, reconciling the allowlist onto the keys, probing, troubleshooting; what stays human (`docs/plan/llm-proxy-management-plan.md`) |
| `docs/runbooks/hub-spoke-conversation.md` | one hub-to-spoke agent turn (`hub_conversation`, `POST /api/conversations`) and the channel-tool check (`POST /api/tenants/{slug}/verify-turns`): path, the hub agent identity the spoke sees, limits, audit fields, the spoke verification the hub agent runs before Done |
| `docs/runbooks/cross-deployment-issue-coordination.md` | hub admin assistants on separate Axle deployments coordinating on `brightwire-ai/axle` GitHub issues: filing, status comments on an issue your deployment filed, the caller list, redaction and caps, and what every edge is refused on |
| `docs/adr/ADR-001..006` | planes and identities, spoke permissions, hub–spoke contract, package types, repo layout, this operating model |
| `docs/prd/axle-platform-prd.md` | sections 9 (identities), 11 (hub), 12 (Control API), 13 (GitOps), 14 (packages), 17 (guardrails), 20 (backups) |
| `docs/prd/governance-policy-prd.md` | who may do what: the governance policy template, enterprise and spoke overrides, and server enforcement |
| `services/control-api/README.md`, `openapi.yaml` | every route, scope, event and env |
| fleet `docs/migration/README.md`, `hub-agents.md`, `cutover-<slug>.md`, `test-<slug>-<ts>.md` | the private migration record and this team's cutover |

## Appendix A. Not yet built (as of 2026-09-21)

- Pack-declared OpenClaw crons: schema, validator, the chart's `pack-crons` applier ConfigMap (C06) and the gateway
  pod wiring (C06.1, section 13) are built; the canary/hub pin check (`openclaw cron list` shows the declared job
  once, with its key) is the remaining acceptance step after the pins land. `compose-pack.sh` does not yet inherit
  a base pack's `crons` into children.
- LLM-driven runner tasks; personas running `make push-dev` or Cloud Build; a fleet-wide image pin.
- Control API `cost`, `policy` and `packs` resources (scopes minted, routes absent); Control
  API ownership of LiteLLM key minting; Keycloak client provisioning;
  Planka API-key minting.
- Terraform-managed IAM Condition for break-glass elevation (the Control API records the window today).
- Module hook events in the tenant audit stream; retained-data deletion Job after `retainDataUntil`.
- The `k8s-read` MCP server the hub pack names (not deployed; not needed so far).
- Hub RAG over the docs (appendix B); until then `GET /api/docs` (documentation files of the fleet repos)
  and `GET /api/repos/*` (any text file of an allowlisted repository, redacted) are the read paths.
- Wiki publication from the docs repo by Workload Identity Federation (the `content-publisher`
  binding covers `<slug>-content` repos only; the docs repo and the hub docs bucket are needs-apply);
  the interim path is the `sync product wiki` job in the Brightwire content repo (needs a read-only
  deploy key as an Actions secret, a Casey item) or a hand sync by the coordinator seat.
- Product-wiki distribution to customer spokes (off; a per-tenant enable is a fleet value still to design).
- Pack-declared crons for spokes: spoke-base declares no `crons[]` yet because the per-spoke `wiki-upkeep`
  job needs the scribe persona from the fleet's `wiki.scribe` value (a placeholder in `crons[].agent` or a
  chart-side declaration is the open design); the cron is created once on each gateway
  (`docs/runbooks/spoke-wiki.md` 6) until then. The spoke wiki itself is built (that runbook); the hub's
  own wiki process is section 13.

- Spoke documents on Google Drive end to end: `mcp-gdrive` is built and tested (`services/mcp/gdrive`,
  plan C24) and the spoke chart renders `documents.provider`, but no image is built or pinned, no tenant
  secrets (`int--gdrive--<slug>--*`) or Drive folder exist, and the identities module has no `mcp-gdrive`
  GSA / signJwt grant yet: `docs/runbooks/spoke-documents.md` section 2 is the needs-apply list. The
  canary acceptance (a persona creates and reads back a document) waits on it.

## Appendix B. Plan: making this guide searchable by the hub (RAG)

Today the hub gateway's memory planes are memorySearch (its own notes), MemPalace and no RAG:
`gateway.memory.rag.enabled` is a spoke setting that points at `rag-api.spoke-<slug>.svc`, and the
`rag-api` module is created only for `spokes/*/modules.yaml` entries by the `spoke-modules`
ApplicationSet — the hub (`hub/agents-values.yaml`, `Application/hub-agents`) is not a spoke
directory, so no cheap flip exists. Plan, in order, none of it built:

1. A `hub/modules.yaml` read by a second module ApplicationSet (or the hub-agents Application
   gaining `rag-api` as a second source) with `database.host`, a `hub_rag` database and role
   (sql-hardening), `indexer.bucket: <project>-hub-docs`, `tools.image` — chart work in
   `charts/axle-argocd-bootstrap` and Terraform for the bucket and the `hub-gateway@` reader grant.
2. A publisher of the docs into that bucket (the product wiki already lands in the Brightwire
   documents store under `documents/product-wiki/` from the docs repo's publish workflow, so the hub
   corpus can start from that prefix once the bucket exists): a Cloud Build step or GitHub Action on `axle`,
   `<org>-fleet` and `agent-packs` `main` that syncs `docs/**`, `README.md`s and the fleet's
   `policies/`, `roster.yaml`, `versions.yaml` to `documents/<repo>/...` (the same shape the docs
   module and `rag-indexer` read for tenants).
3. `gateway.memory.rag.enabled: true` in `hub/agents-values.yaml` with `RAG_API_TOKEN` in
   `platform--hub-agents--RAG_API_TOKEN`; the personas then get `rag_search` /
   `rag_list_documents` over the corpus and the `recall` skill fuses it with memorySearch.
4. Until then, `GET /api/docs` (this guide, runbooks, fleet files) is the authoritative read path,
   and the daily digest keeps `MEMORY.md` pointers fresh.

## Change log (digest proposals)

This section stays last in the file so card-dispatched coding runners append new digest entries at the end without rewriting earlier sections. Lines below are appended by runner PRs from the daily digest (`- <date> <repo>#<n> (<kind>, <status>) <title> — path → fold into <section>`) and removed when the section has absorbed them.
- 2026-11-17 fleet change (policy, modified) the platform hub lists the caller ids whose deployments may comment on the platform-repo issues they filed — `hub/values.yaml` (`REPOS_ISSUE_COMMENT_CALLERS`) → the exact comment rule folded into Control API surface (section 4)
- 2026-11-17 packs change (hub-pack + skills, modified) red or blocked hub work mentions Casey and the hub admin assistant — `hub/pack.yaml`, `spoke-base/skills/**` → folded into What to escalate (section 12)
- 2026-11-17 fleet change (policy, modified) three archived HK-D6 rules ported into `policies/hub-admin.yaml` `conventions` — the hub admin's standing rules from the archive take effect as policy keys, read through `GET /api/hub/admin-policy`; no procedure text in this guide changes
- 2026-11-16 platform change (protocol, modified) Split site-promote into start and continue (plan unit 2) — `services/control-api/README.md` → folded into Control API surface (section 4): the site-publish request rows now name the start and continue steps
- 2026-11-16 platform change (protocol + runbook, modified) Forward customer-edge docs_read of the platform repo to the hub — `services/control-api/README.md`, `docs/runbooks/hub-admin-vm.md` → folded into Control API surface (section 4)
- 2026-11-16 platform change (runbook, added) Let a filing deployment comment on its own Axle issue — `docs/runbooks/cross-deployment-issue-coordination.md` → folded into Control API surface (section 4) and Runbook index (section 14)
- 2026-09-21 fleet change (hub-config, modified) hub: pin axle-hub 0.0.0-dev.20260921184043 and restore the legacy hub chat history — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-09-21 platform change (decision, added) ADR-006 operating model, Fleet Operations Guide, Control API daily digest + docs proxy — `docs/adr/ADR-006-operating-model.md` → fold into Operating model (section 1)
- 2026-09-21 platform change (guide, added) ADR-006 operating model, Fleet Operations Guide, Control API daily digest + docs proxy — `docs/operations/fleet-operations-guide.md` → fold into the guide itself
- 2026-09-21 platform change (protocol, modified) ADR-006 operating model, Fleet Operations Guide, Control API daily digest + docs proxy — `services/control-api/README.md` → fold into Control API surface (section 4)
- 2026-09-21 platform change (protocol, modified) ADR-006 operating model, Fleet Operations Guide, Control API daily digest + docs proxy — `services/control-api/openapi.yaml` → fold into Control API surface (section 4)
- 2026-09-21 platform change (protocol, modified) ADR-006 operating model, Fleet Operations Guide, Control API daily digest + docs proxy — `services/control-api/src/scopes.js` → fold into Control API surface (section 4)
- 2026-09-21 fleet change (hub-config, modified) hub: Control API digest/docs image; hub pack 0.1.2 (daily-digest, control-api tool) — `hub/agents-values.yaml` → fold into Who does what (section 2)
- 2026-09-21 fleet change (hub-config, modified) hub: Control API digest/docs image; hub pack 0.1.2 (daily-digest, control-api tool) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-09-21 packs change (hub-pack, modified) hub pack 0.1.2: daily-digest skill, control-api plugin tool, MEMORY seeds link the Fleet … — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-09-21 packs change (hub-skill, added) hub pack 0.1.2: daily-digest skill, control-api plugin tool, MEMORY seeds link the Fleet … — `hub/skills/daily-digest/SKILL.md` → fold into Who does what (section 2)
- 2026-09-21 platform change (module, modified) feat(twenty): optional separate ENCRYPTION_KEY entry (twenty.encryptionKeyKey) — `modules/twenty/data-contract.yaml` → fold into Module lifecycle (section 8)
- 2026-09-21 platform change (runbook, modified) feat(axle-spoke): ENVIRONMENT.md notice in every persona workspace; tools/migrate/relabel… — `docs/runbooks/agent-memory.md` → fold into Runbook index (section 14)
- 2026-09-21 platform change (runbook, modified) feat(axle-spoke): ENVIRONMENT.md notice in every persona workspace; tools/migrate/relabel… — `docs/runbooks/tenant-migration.md` → fold into Runbook index (section 14)
- 2026-09-21 platform change (runbook, modified) fix(twenty): container resources take only requests/limits from the profile; runbook foll… — `docs/runbooks/module-authoring.md` → fold into Runbook index (section 14)
- 2026-09-23 platform and fleet changes: merge classes (a / b / core by path, `policies/merge-classes.yaml`), review depth, PR conventions; section 6 items 2, 3 and 6 rewritten; the coordinator sweep `tools/pr-sweep.sh` merges under the policy until MC20 to MC24 land.
- 2026-09-25 fleet change (policy, modified) catalog: add glm-5.3-flash, gemini-3.8-flash, deepseek-v4.1-flash — `policies/model-allowlist.yaml` → fold into Budgets, model tiers and delegation (section 10)
- 2026-09-25 fleet change (hub-config, modified) fleet(hub): enable Google IdP on Brightwire + Tenant F realms — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-09-25 platform change (module/chart, modified) feat(axle-hub): realm-bootstrap Google IdP converge (ESO + ensure_idp) — charts/axle-hub → fold into Operating model / Control API (sections 1, 4)
- 2026-09-24 fleet change (hub-config, modified) fleet(hub): sweep and fast path in comment mode on the hub — `hub/values.yaml` → fold into Who does what / Control API (sections 2, 4)
- 2026-09-24 fleet change (hub-config, modified) hub: sweep and fast path over the hub boards (report); drop canary — `hub/values.yaml` → fold into Who does what / Control API (sections 2, 4)
- 2026-09-24 packs change (skill/hub-pack, modified) feat(spoke-base): documents provider repo in the planning skills — spoke-base skills + hub/pack.yaml → fold into Module and pack lifecycle (sections 8-9)
- 2026-09-24 platform change (runbook, modified) feat(axle-spoke): documents.provider repo (planning documents as repo PRs) — `docs/runbooks/spoke-documents.md` → fold into Runbook index (section 14)
- 2026-09-24 platform change (protocol, modified) feat(control-api): mark a planning draft PR ready under readyPaths — services/control-api → fold into Control API surface / Runner tasks (sections 4-5)
- 2026-09-24 platform change (protocol, modified) feat(control-api): hub diagnostics lane + LiteLLM management — services/control-api → fold into Control API surface (section 4)
- 2026-09-24 platform change (protocol, modified) runner: refuse destructive whole-file writes — services/runner → fold into Runner tasks (section 5)
- 2026-09-24 platform change (protocol, modified) control-api(runners): refuse placeholder write ops; pass allowShrink — services/control-api → fold into Runner tasks (section 5)
- 2026-09-24 platform change (protocol/guide, modified) control-api: sweep and fast path read structured results and fail loudly — services/control-api + docs/operations → fold into Control API surface (section 4)
- 2026-10-14 fleet change (hub-config, modified) hub: OpenClaw SQLite snapshot staging on the state PVC (GRQ-TMP root cause) — `hub/agents-values.yaml` → fold into Who does what (section 2)
- 2026-10-14 fleet change (hub-config, modified) hub: sidecar dev-6713980 - tool-cap monitor (MS10.2) — `hub/agents-values.yaml` → fold into Who does what (section 2)
- 2026-10-14 fleet change (hub-config, modified) hub: SQLite temp files on the state PVC (GRQ-TMP boot evictions) — `hub/agents-values.yaml` → fold into Who does what (section 2)
- 2026-10-14 fleet change (hub-config, modified) revert(fleet): runners.llm.model default -> claude-opus-5-high — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-14 fleet change (hub-config, modified) hub: pack 0.3.20 - no seat over 350 tools (MS10.2) — `hub/agents-values.yaml` → fold into Who does what (section 2)
- 2026-10-14 fleet change (hub-config, modified) Pin control-api and axle-hub for gateway restart alerts — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-14 packs change (hub-pack, modified) hub 0.3.20: refresh pack.yaml hash for agents.local.json5 — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-10-21 hub-admin permissions: a content repo may be drafted by `human`, `hub-agent`, and `hub` under `runners.hubPolicyDefaults`, including `.github/workflows/**`. The tenant route stays slug-bound. Merge of class `b` and `core` is `repos_pull_merge` for the hub-admin human, not auto-merge. Sections 3 and 5.
- 2026-10-15 platform change (guide, modified) guide: 2026-10-15 — 7 practice changes from the digest — `docs/operations/fleet-operations-guide.md` → fold into the guide itself
- 2026-10-15 platform change (guide, modified) MR04a — Create gateway-oom runbook — `docs/operations/fleet-operations-guide.md` → fold into the guide itself
- 2026-10-17 platform change (runbook, added) D4.3: stamp hub agent actor on spoke hub_conversation turns — `docs/runbooks/hub-agent-identity.md` → fold into Runbook index (section 14)
- 2026-10-17 platform change (runbook, added) D4.3: accept hub agent only on the spoke allowlist — `docs/runbooks/hub-agent-identity.md` → fold into Runbook index (section 14)
- 2026-10-17 platform change (runbook, added) D4.3: declare hub agent identity and backfill plan — `docs/runbooks/hub-agent-identity.md` → fold into Runbook index (section 14)
- 2026-10-17 packs change (skill, modified) Teach the website builder the SharePoint item fetch — `spoke-base/skills/website-module/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-10-17 platform change (hub-admin-skill, modified) docs(hub-admin): only @carlos-admin is a Mattermost seat; backplane personas via hub_conv… — `docs/skills/hub-admin/README.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-16 fleet change (hub-config, modified) hub: pin mcp-sharepoint to dev-e41ef3f — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-16 fleet change (hub-config, modified) EC SharePoint fetch: opt-in + pin control-api, hub chart, and EC sidecar  — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-16 fleet change (hub-config, modified) Allow full Akaunting access for spoke agents — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-16 fleet change (policy, modified) Allow full Akaunting access for spoke agents — `policies/tool-policies/brightwire.yaml` → fold into Budgets, model tiers and delegation (section 10)
- 2026-10-16 platform change (protocol, modified) feat(control-api): opt-in SharePoint source for runner fetch ops — `services/control-api/README.md` → fold into Control API surface (section 4)
- 2026-10-16 fleet change (hub-config, modified) Allow each spoke's own Drive and SharePoint file tools — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-16 fleet change (policy, modified) Allow each spoke's own Drive and SharePoint file tools — `policies/README.md` → fold into Budgets, model tiers and delegation (section 10)
- 2026-10-17 fleet change (hub-config, modified) hub: control-api dev-89a33a1 (lesson capture + review sweep) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-17 fleet change (hub-config, modified) hub: pack 0.3.21 (hub-support-triage drain cron, packs change) — `hub/agents-values.yaml` → fold into Who does what (section 2)
- 2026-10-17 packs change (hub-pack, modified) hub pack 0.3.21: hub-support-triage drain cron; support-triage rows cite lessons — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-10-17 packs change (hub-skill, modified) hub pack 0.3.21: hub-support-triage drain cron; support-triage rows cite lessons — `hub/skills/support-triage/SKILL.md` → fold into Who does what (section 2)
- 2026-10-17 fleet change (hub-config, modified) D4.3: pin axle c20b8cf (hub agent SharePoint narrowing) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-17 platform change (runbook, modified) Narrow hub-agent SharePoint downloads to the runner fetch — `docs/runbooks/hub-agent-identity.md` → fold into Runbook index (section 14)
- 2026-10-17 platform change (protocol, modified) Narrow hub-agent SharePoint downloads to the runner fetch — `services/control-api/README.md` → fold into Control API surface (section 4)
- 2026-10-17 fleet change (hub-config, modified) D4.3: commission hub agent identity for Tenant D — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-17 fleet change (hub-config, modified) D4.3: pin axle 82fbe38 (hub agent identity) images and charts — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-17 platform change (runbook, added) D4.3: per-spoke hub agent identity contract — `docs/runbooks/hub-agent-identity.md` → fold into Runbook index (section 14)
- 2026-10-19 fleet change (hub-config, modified) hub: pin control-api dev-02d1887 (an earlier change warn-only budget) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-19 packs change (hub-pack, modified) Fix: manifest-regen.yml permissions and distiller draft task field — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-10-19 packs change (hub-skill, modified) Fix: manifest-regen.yml permissions and distiller draft task field — `hub/skills/lesson-distiller/SKILL.md` → fold into Who does what (section 2)
- 2026-10-18 fleet change (hub-config, modified) hub: gateway dev-c931fa0 + chart 20261018220546 (automatic compaction), hub only — `hub/agents-values.yaml` → fold into Who does what (section 2)
- 2026-10-18 platform change (runbook, added) Compact channel sessions before the turn budget — `docs/runbooks/session-compaction.md` → fold into Runbook index (section 14)
- 2026-10-18 fleet change (hub-config, modified) hub: runner dev-17eb5df (coder stdout tail in runner errors) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-18 platform change (protocol, modified) feat(runner): failed runs carry the coder stdout tail in their error (P1a) — `services/runner/src/llm.mjs` → fold into Runner tasks (section 5)
- 2026-10-18 packs change (hub-pack, modified) fix(hub): update hub-support-triage cron message — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-10-18 fleet change (hub-config, modified) hub: runner path policy admits services/runner (P1a) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-18 packs change (skill, modified) F4 — skill edits for lesson capture (retro, skill-bug fields, corrections on D5 spokes) — `spoke-base/skills/project-close/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-10-18 fleet change (hub-config, modified) hub: control-api dev-fc86b1d (P1c kickback wake + P1e scope drift, an earlier change) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-18 fleet change (hub-config, modified) hub: agent pack 0.3.22 (lesson-distiller + weekly cron, F5) — `hub/agents-values.yaml` → fold into Who does what (section 2)
- 2026-10-18 packs change (skill, modified) critical-review: lesson PR checklist (fleet self-improvement F6) — `spoke-base/skills/critical-review/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-10-18 packs change (hub-pack, modified) F5 — hub skill lesson-distiller + weekly cron (dry run) — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-10-18 packs change (hub-skill, added) F5 — hub skill lesson-distiller + weekly cron (dry run) — `hub/skills/lesson-distiller/SKILL.md` → fold into Who does what (section 2)
- 2026-10-18 packs change (skill, modified) F2 — spoke tool lesson_file in spoke-base — `spoke-base/skills/report-skill-bug/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-10-18 fleet change (hub-config, modified) hub: control-api dev-5c82556 (runner head_sha fix) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-18 fleet change (hub-config, modified) D4.3: re-apply earlier identity pin (CI chart 20261017200608 + sidecar e111999a, hub agent identity) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-18 fleet change (hub-config, modified) hub: control-api dev-becf1d9 (wiki review mode fix) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-18 fleet change (hub-config, modified) hub: control-api dev-0268ba8 (support triage reject) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-18 fleet change (hub-config, modified) Revert earlier identity pin: CI gateway crash-loops on chart 20261017200608/sidecar e111999a — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-18 fleet change (hub-config, modified) D4.3: Tenant C to chart 20261017200608 + sidecar e111999a, commission hub agent identity — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-18 platform change (hub-admin-skill, modified) docs(hub-admin): interim rule before a spoke pin (idle check, quiet window, batch same-spoke pins) — `docs/skills/hub-admin/README.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-18 fleet change (hub-config, modified) hub: control-api dev-9f5de4d (lesson occurrence fix) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-18 fleet change (hub-config, modified) hub: runner coder gets 120 turns (fleet self-improvement P1a) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-20 platform change (runbook, modified) docs(agent-memory): dreaming is not a MemPalace writer (correct 9.1) — `docs/runbooks/agent-memory.md` → fold into Runbook index (section 14)
- 2026-10-20 fleet change (hub-config, modified) hub: gateway + sidecar + control-api dev-37ee299 (an earlier change card turns on subscription chain) — `hub/agents-values.yaml` + `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-20 platform change (runbook, modified) Copy pack seat models on spoke boot refresh — `docs/runbooks/pack-authoring.md` → fold into Runbook index (section 14)
- 2026-10-20 fleet change (hub-config, modified) hub: gateway dev-865ab45 (compaction fix) — `hub/agents-values.yaml` → fold into Who does what (section 2)
- 2026-10-20 packs change (hub-pack, modified; skill, added) P2h — corrections rule as the spoke-base skill lesson-capture — `hub/pack.yaml` → fold into Who does what (section 2); `spoke-base/skills/lesson-capture/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-10-19 fleet change (hub-config, modified) hub: control-api dev-ff13b10 (lessons settle, an earlier change) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-19 fleet change (hub-config, modified) hub: control-api dev-66a19cb (pack structural guard) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-19 fleet change (hub-config, modified) hub: HA10 announcements (control-api + mcp-axle dev-631254f) and hub pack 0.3.25 — `hub/agents-values.yaml` + `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-19 fleet change (hub-config, modified) hub: sub-agents on litellm/default (drop gemini-2.5-flash override) + spoke template chart pin — `hub/agents-values.yaml` → fold into Who does what (section 2)
- 2026-10-19 platform change (guide + runbook + hub-admin skill) hub-to-spoke conversation runbook and spoke acceptance check — `docs/operations/fleet-operations-guide.md`, `docs/runbooks/hub-spoke-conversation.md` → Runbook index (section 14); `docs/skills/hub-admin/spoke-acceptance/SKILL.md` → Hub-admin skills
- 2026-10-19 platform change (protocol + hub-admin skill) HA10: Axle channel announcements (Control API + Axle MCP) — `services/control-api/openapi.yaml`, `services/control-api/src/scopes.js` → Control API surface (section 4); `docs/skills/hub-admin/axle-announcements/SKILL.md` → Hub-admin skills
- 2026-10-19 packs change (hub-pack + hub-skill) hub 0.3.25: spoke-acceptance-test skill, spoke checks in plan and Done doctrine — `hub/pack.yaml`, `hub/skills/*` → fold into Who does what (section 2)
- 2026-10-19 fleet change (policy, modified) pack releases as a lifted diff shape on the yellow path (D3) — `policies/merge-classes.yaml` → fold into Budgets, model tiers and delegation (section 10)
- 2026-10-19 fleet change (hub-config, modified) hub: earlier chart and sidecar changes (step 2 of sequenced rollout) — `hub/agents-values.yaml` → fold into Who does what (section 2)
- 2026-10-19 platform change (runbook, modified) Pin OpenAI subscription models to the built-in harness — `docs/runbooks/session-compaction.md` → fold into Runbook index (section 14)
- 2026-10-19 fleet change (hub-config, modified) Hub Pulse render: sidecar egress and browser on the hub gateway — `hub/agents-values.yaml` → fold into Who does what (section 2)
- 2026-10-19 platform change (runbook, modified) Retry overflow compaction instead of asking for /compact — `docs/runbooks/session-compaction.md` → fold into Runbook index (section 14)
- 2026-10-19 packs change (hub-pack + hub-skill + skills) CI 0.2.21: subagent lifecycle, cron cost guard, finance spawn — `hub/pack.yaml`, `hub/skills/pack-authoring/SKILL.md` → fold into Who does what (section 2); `spoke-base/skills/{cron-job-authoring,delegation-tiers,spoke-admin-provision,subagent-lifecycle}/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-10-19 fleet change (hub-config, modified) hub: pin control-api + mcp-axle dev-c1a75ca (an earlier change hub-agent repos:write) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-19 platform change (protocol, modified) Hub agents: paged GitHub reads and audited writes — `services/control-api/README.md`, `services/control-api/openapi.yaml`, `services/control-api/src/scopes.js` → fold into Control API surface (section 4)
- 2026-10-20 fleet change (hub-config, modified) hub: control-api dev-48ff04c  — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-20 platform change (runbook, modified) fix(control-api): wake the hub chief of staff from Planka names — `docs/runbooks/project-fast-path.md` → fold into Runbook index (section 14)
- 2026-10-20 fleet change (hub-config, modified) hub: gateway + sidecar dev-392210a (earlier follow-up fix) — `hub/agents-values.yaml` → fold into Who does what (section 2)
- 2026-10-20 platform change (hub-admin-skill, modified) docs: hub-admin architecture pages — `docs/skills/hub-admin/README.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-20 platform change (hub-admin-skill, modified) docs: operator glossary for hub admins — `docs/skills/hub-admin/README.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-20 platform change (guide, modified) docs: hub consolidation v0.2 for hub admin review — `docs/operations/fleet-operations-guide.md` → fold into the guide itself
- 2026-10-20 fleet change (hub-config, modified) hub: pack 0.3.27 (support-triage verifies spoke fixes before close) — `hub/agents-values.yaml` → fold into Who does what (section 2)
- 2026-10-20 fleet change (hub-config, modified) hub: mcp-crm 0.3.2 (one note per thread per 24 h) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-20 fleet change (hub-config, modified) hub: pin mcp-axle dev-443e2a6  — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-20 fleet change (hub-config, modified) HA10 phase 2: hub control-api + brightwire sidecar dev-8cbc0e0 — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-20 platform change (runbook, modified) HA10 phase 2: Axle channel announcements on Mattermost spokes — `docs/runbooks/hub-spoke-conversation.md` → fold into Runbook index (section 14)
- 2026-10-20 platform change (hub-admin-skill, modified) HA10 phase 2: Axle channel announcements on Mattermost spokes — `docs/skills/hub-admin/axle-announcements/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-20 platform change (protocol, modified) HA10 phase 2: Axle channel announcements on Mattermost spokes — `services/control-api/openapi.yaml` → fold into Control API surface (section 4)
- 2026-10-20 fleet change (hub-config, modified) hub: enable mention router — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-20 packs change (hub-pack, modified) spoke-fleet-comms 1.2.0: payload.verify + how the hub reaches you; hub verifies before close — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-10-20 packs change (hub-skill, modified) spoke-fleet-comms 1.2.0 — `hub/skills/spoke-acceptance-test/SKILL.md` → fold into Who does what (section 2)
- 2026-10-20 packs change (skill, modified) spoke-fleet-comms 1.2.0 — `spoke-base/skills/spoke-fleet-comms/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-10-20 fleet change (hub-config, modified) hub: pin control-api dev-b79ec48  — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-20 platform change (protocol, modified) fix(control-api): hub-admin human may post repo comments via Axle MCP — `services/control-api/README.md` → fold into Control API surface (section 4)
- 2026-10-20 fleet change (hub-config, modified) hub: control-api dev-a4aeaa8 + axle-hub chart 20261020171354 (an earlier change router, still off) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-20 platform change (decision, added) Route Hub Mattermost mentions to a persona or a signed harness webhook — `docs/adr/ADR-011-mattermost-mention-router.md` → fold into Operating model (section 1)
- 2026-10-20 platform change (runbook, added) Route Hub Mattermost mentions to a persona or a signed harness webhook — `docs/runbooks/mattermost-mention-router.md` → fold into Runbook index (section 14)
- 2026-10-20 platform change (hub-admin-skill, modified) Route Hub Mattermost mentions to a persona or a signed harness webhook — `docs/skills/hub-admin/README.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-20 platform change (protocol, modified) Route Hub Mattermost mentions to a persona or a signed harness webhook — `services/control-api/README.md` → fold into Control API surface (section 4)
- 2026-10-23 platform change (runbook, modified) feat(objects): azure content-repo publish steps and content-publisher identity (plan unit A3, part 5/5) — `docs/runbooks/azure-foundation.md` → fold into Runbook index (section 14)
- 2026-10-23 platform change (runbook, modified) feat(objects): azure content-repo publish steps and content-publisher identity (plan unit A3, part 5/5) — `docs/runbooks/site-module.md` → fold into Runbook index (section 14)
- 2026-10-23 platform change (decision, modified) feat(releases): GitHub Actions intake, workflow dispatch and imported releases (plan unit A7) — `docs/adr/ADR-008-hub-ticket-escalation.md` → fold into Operating model (section 1)
- 2026-10-23 platform change (runbook, modified) feat(releases): GitHub Actions intake, workflow dispatch and imported releases (plan unit A7) — `docs/runbooks/azure-foundation.md` → fold into Runbook index (section 14)
- 2026-10-23 platform change (protocol, modified) feat(releases): GitHub Actions intake, workflow dispatch and imported releases (plan unit A7) — `services/control-api/openapi.yaml` → fold into Control API surface (section 4)
- 2026-10-23 platform change (protocol, modified) feat(releases): GitHub Actions intake, workflow dispatch and imported releases (plan unit A7) — `services/control-api/src/scopes.js` → fold into Control API surface (section 4)
- 2026-10-23 platform change (hub-admin-skill, modified) docs(hub-admin): work-continuity skill — `docs/skills/hub-admin/README.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-23 platform change (hub-admin-skill, modified) docs(hub-admin): work-continuity skill — `docs/skills/hub-admin/premium-model-use/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-23 platform change (hub-admin-skill, added) docs(hub-admin): work-continuity skill — `docs/skills/hub-admin/work-continuity/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-23 platform change (guide, modified) docs: pack pins are digest-only, never a tag (pack-authoring §6–7, FOG §5 + §9) — `docs/operations/fleet-operations-guide.md` → fold into the guide itself
- 2026-10-23 platform change (runbook, modified) docs: pack pins are digest-only, never a tag (pack-authoring §6–7, FOG §5 + §9) — `docs/runbooks/pack-authoring.md` → fold into Runbook index (section 14)
- 2026-10-22 fleet change (hub-config, modified) fix(hub): one in-thread reply for @carlos-admin — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-22 platform change (guide, modified) docs(guide): fold open digest drafts 2026-10-15..10-21 into one change — `docs/operations/fleet-operations-guide.md` → fold into the guide itself
- 2026-10-22 platform change (runbook, modified) docs(guide): fold open digest drafts 2026-10-15..10-21 into one change — `docs/runbooks/argocd-bootstrap.md` → fold into Runbook index (section 14)
- 2026-10-22 fleet change (policy, modified) llm: default takes reasoning_effort medium; drop the MR10 canary alias — `policies/model-allowlist.yaml` → fold into Budgets, model tiers and delegation (section 10)
- 2026-10-22 fleet change (policy, modified) llm: MR10 canary — default-medium (GLM-5.3 reasoning_effort medium) on Tenant A's coding seat — `policies/model-allowlist.yaml` → fold into Budgets, model tiers and delegation (section 10)
- 2026-10-22 platform change (runbook, modified) feat(release): distribution registry, signed charts, release manifest and customer import… — `docs/runbooks/azure-foundation.md` → fold into Runbook index (section 14)
- 2026-10-22 platform change (runbook, modified) feat(release): distribution registry, signed charts, release manifest and customer import… — `docs/runbooks/chart-publishing.md` → fold into Runbook index (section 14)
- 2026-10-22 platform change (module, modified) feat(release): distribution registry, signed charts, release manifest and customer import… — bring-your-own Akaunting module manifest → fold into Module lifecycle (section 8)
- 2026-10-22 platform change (module, modified) feat(release): distribution registry, signed charts, release manifest and customer import… — `modules/docs/module.yaml` → fold into Module lifecycle (section 8)
- 2026-10-22 platform change (module, modified) feat(release): distribution registry, signed charts, release manifest and customer import… — `modules/rag-api/module.yaml` → fold into Module lifecycle (section 8)
- 2026-10-22 platform change (module, modified) feat(release): distribution registry, signed charts, release manifest and customer import… — `modules/site/module.yaml` → fold into Module lifecycle (section 8)
- 2026-10-22 platform change (runbook, modified) feat(edge): gateway flavours for AKS with cert-manager certificates (plan unit A4) — `docs/runbooks/azure-foundation.md` → fold into Runbook index (section 14)
- 2026-10-22 platform change (runbook, modified) feat(edge): gateway flavours for AKS with cert-manager certificates (plan unit A4) — `docs/runbooks/site-module.md` → fold into Runbook index (section 14)
- 2026-10-22 platform change (decision, added) docs: accept the Google Workspace spoke baseline — `docs/adr/ADR-014-google-workspace-spoke-baseline.md` → fold into Operating model (section 1)
- 2026-10-22 platform change (guide, modified) docs: accept the Google Workspace spoke baseline — `docs/operations/fleet-operations-guide.md` → fold into the guide itself
- 2026-10-22 platform change (runbook, added) docs: accept the Google Workspace spoke baseline — `docs/runbooks/google-workspace-spoke-baseline.md` → fold into Runbook index (section 14)
- 2026-10-22 platform change (runbook, modified) docs: accept the Google Workspace spoke baseline — `docs/runbooks/spoke-documents.md` → fold into Runbook index (section 14)
- 2026-10-22 platform change (runbook, modified) docs: accept the Google Workspace spoke baseline — `docs/runbooks/workspace-enrollment.md` → fold into Runbook index (section 14)
- 2026-10-22 platform change (decision, modified) docs: keep Microsoft 365 tenant identifiers in Secret Manager — `docs/adr/ADR-013-microsoft-spoke-entra-baseline.md` → fold into Operating model (section 1)
- 2026-10-22 platform change (guide, modified) docs: keep Microsoft 365 tenant identifiers in Secret Manager — `docs/operations/fleet-operations-guide.md` → fold into the guide itself
- 2026-10-22 platform change (runbook, modified) docs: keep Microsoft 365 tenant identifiers in Secret Manager — `docs/runbooks/microsoft-365-entra-baseline.md` → fold into Runbook index (section 14)
- 2026-10-22 platform change (runbook, modified) docs: keep Microsoft 365 tenant identifiers in Secret Manager — `docs/runbooks/spoke-documents.md` → fold into Runbook index (section 14)
- 2026-10-22 platform change (runbook, modified) docs: keep Microsoft 365 tenant identifiers in Secret Manager — `docs/runbooks/workspace-enrollment.md` → fold into Runbook index (section 14)
- 2026-10-22 platform change (runbook, modified) feat(db): provider-neutral database values with TLS verification for Azure Flexible Serve… — `docs/runbooks/sql-hardening.md` → fold into Runbook index (section 14)
- 2026-10-22 platform change (runbook, modified) feat(terraform/azure): entra module for customer-side app registrations, bots and groups … — `docs/runbooks/azure-foundation.md` → fold into Runbook index (section 14)
- 2026-10-22 platform change (decision, added) Plan the Microsoft 365 Entra baseline for spokes — `docs/adr/ADR-013-microsoft-spoke-entra-baseline.md` → fold into Operating model (section 1)
- 2026-10-22 platform change (runbook, added) Plan the Microsoft 365 Entra baseline for spokes — `docs/runbooks/microsoft-365-entra-baseline.md` → fold into Runbook index (section 14)
- 2026-10-22 platform change (runbook, modified) Plan the Microsoft 365 Entra baseline for spokes — `docs/runbooks/spoke-documents.md` → fold into Runbook index (section 14)
- 2026-10-22 platform change (runbook, modified) Plan the Microsoft 365 Entra baseline for spokes — `docs/runbooks/workspace-enrollment.md` → fold into Runbook index (section 14)
- 2026-10-22 fleet change (hub-config, modified) hub: axle-responder-claude-code client and mention queue caller  — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-22 fleet change (hub-config, modified) hub: run-turn ceiling 840 s + axle-hub 0.0.0-dev.20261022152506 (MR10) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-22 fleet change (hub-config, modified) hub: pin axle c0f2512 (responder client credentials) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-22 platform change (runbook, modified) feat: Keycloak client credentials for mention responders — `docs/runbooks/mattermost-mention-router.md` → fold into Runbook index (section 14)
- 2026-10-22 platform change (hub-admin-skill, modified) Hub admin: server-side tools, no local allow lists — `docs/skills/hub-admin/README.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-22 platform change (protocol, modified) fix(gateway): drop the weekly billing clock and release a stored pin — `services/sidecar/README.md` → fold into Incident basics (section 11)
- 2026-10-22 fleet change (policy, modified) llm: Fireworks Nexus Auto behind auto; park the complexity router — `policies/model-allowlist.yaml` → fold into Budgets, model tiers and delegation (section 10)
- 2026-10-22 platform change (guide, modified) Let hub agents close support tickets and repair green or yellow PRs — `docs/operations/fleet-operations-guide.md` → fold into the guide itself
- 2026-10-22 platform change (runbook, modified) Let hub agents close support tickets and repair green or yellow PRs — `docs/runbooks/axle-mcp-hub-runners.md` → fold into Runbook index (section 14)
- 2026-10-22 platform change (runbook, modified) Let hub agents close support tickets and repair green or yellow PRs — `docs/runbooks/hub-pulse.md` → fold into Runbook index (section 14)
- 2026-10-22 platform change (hub-admin-skill, modified) Let hub agents close support tickets and repair green or yellow PRs — `docs/skills/hub-admin/README.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-22 platform change (hub-admin-skill, modified) Let hub agents close support tickets and repair green or yellow PRs — `docs/skills/hub-admin/repo-edits/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-22 platform change (hub-admin-skill, modified) Let hub agents close support tickets and repair green or yellow PRs — `docs/skills/hub-admin/request-decisions/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-22 fleet change (hub-config, modified) fix(hub): point coding runners at the LiteLLM default alias — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-22 fleet change (hub-config, modified) hub: pin runner image dev-568bf56 (an earlier change default alias) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-22 platform change (protocol, modified) Let hub agents close support tickets and repair green or yellow PRs — `services/control-api/README.md` → fold into Control API surface (section 4)
- 2026-10-22 platform change (protocol, modified) Let hub agents close support tickets and repair green or yellow PRs — `services/control-api/openapi.yaml` → fold into Control API surface (section 4)
- 2026-10-22 fleet change (hub-config, modified) hub: grok-bot then claude-code mention responders — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-22 fleet change (hub-config, modified) hub: pin axle 4162c38 (mention responder failover) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-23 platform change (runbook, modified) fix(site): unblock the dev edge when sso.enabled flips off — `docs/runbooks/site-module.md` → fold into Runbook index (section 14)
- 2026-10-23 platform change (runbook, modified) site: public dev website by default (C08) — `docs/runbooks/site-module.md` → fold into Runbook index (section 14)
- 2026-10-23 platform change (module, modified) site: public dev website by default (C08) — `modules/site/module.yaml` → fold into Module lifecycle (section 8)
- 2026-10-23 fleet change (hub-config, modified) fix(fleet): Add Akaunting runner policy for axle repo — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-23 platform change (runbook, modified) Dispatch coding runners and task sub-agents from the card only — `docs/runbooks/axle-mcp-hub-runners.md` → fold into Runbook index (section 14)
- 2026-10-23 platform change (protocol, modified) feat(runner): allow same-repo git fetch and existing test commands — `services/runner/README.md` → fold into Runner tasks (section 5)
- 2026-10-23 platform change (protocol, added) feat(runner): allow same-repo git fetch and existing test commands — `services/runner/src/coder-git-client.mjs` → fold into Runner tasks (section 5)
- 2026-10-23 platform change (protocol, added) feat(runner): allow same-repo git fetch and existing test commands — `services/runner/src/coder-git-server.mjs` → fold into Runner tasks (section 5)
- 2026-10-23 platform change (protocol, added) feat(runner): allow same-repo git fetch and existing test commands — `services/runner/src/coder-git.mjs` → fold into Runner tasks (section 5)
- 2026-10-23 platform change (protocol, added) feat(runner): allow same-repo git fetch and existing test commands — `services/runner/src/coder-policy-hook.mjs` → fold into Runner tasks (section 5)
- 2026-10-23 platform change (protocol, added) feat(runner): allow same-repo git fetch and existing test commands — `services/runner/src/coder-policy.mjs` → fold into Runner tasks (section 5)
- 2026-10-23 platform change (protocol, modified) feat(runner): allow same-repo git fetch and existing test commands — `services/runner/src/llm.mjs` → fold into Runner tasks (section 5)
- 2026-10-23 platform change (protocol, modified) feat(runner): allow same-repo git fetch and existing test commands — `services/runner/src/runner.mjs` → fold into Runner tasks (section 5)
- 2026-10-23 platform change (protocol, added) feat(runner): allow same-repo git fetch and existing test commands — `services/runner/test/coder-policy.test.mjs` → fold into Runner tasks (section 5)
- 2026-10-23 platform change (protocol, modified) feat(runner): allow same-repo git fetch and existing test commands — `services/runner/test/llm.test.mjs` → fold into Runner tasks (section 5)
- 2026-10-23 platform change (runbook, modified) feat(conformance): axle-conformance suite with install, release and weekly profiles (plan unit A15) — `docs/runbooks/azure-foundation.md` → fold into Runbook index (section 14)
- 2026-10-23 platform change (protocol, modified) feat(runner): install OpenClaw beside Claude Code — `services/runner/Dockerfile` → fold into Runner tasks (section 5)
- 2026-10-23 platform change (protocol, modified) feat(runner): install OpenClaw beside Claude Code — `services/runner/README.md` → fold into Runner tasks (section 5)
- 2026-10-23 platform change (protocol, modified) feat(runner): install OpenClaw beside Claude Code — `services/runner/cloudbuild.yaml` → fold into Runner tasks (section 5)
- 2026-10-23 platform change (protocol, modified) feat(runner): select the coding engine, default still claude — `services/runner/README.md` → fold into Runner tasks (section 5)
- 2026-10-23 platform change (protocol, modified) feat(runner): select the coding engine, default still claude — `services/runner/src/llm.mjs` → fold into Runner tasks (section 5)
- 2026-10-23 platform change (protocol, modified) feat(runner): select the coding engine, default still claude — `services/runner/src/runner.mjs` → fold into Runner tasks (section 5)
- 2026-10-23 platform change (protocol, modified) feat(runner): select the coding engine, default still claude — `services/runner/test/llm.test.mjs` → fold into Runner tasks (section 5)
- 2026-10-23 platform change (runbook, modified) feat(fleet-template): versioned fleet template, generator and pins guard (plan unit A16, part a) — `docs/runbooks/azure-foundation.md` → fold into Runbook index (section 14)
- 2026-10-23 packs change (hub-pack, modified) website-module 1.0.4: dev edits go to site-preview when publish-preview exists — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-10-23 packs change (skill, modified) website-module 1.0.4: dev edits go to site-preview when publish-preview exists — `spoke-base/skills/website-module/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-10-23 fleet change (hub-config, modified) hub: runners may edit services/mcp-axle src and tests in axle — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-23 platform change (runbook, modified) feat(migrate): provider-neutral spoke export, import and verification for Azure (plan unit A12) — `docs/runbooks/azure-foundation.md` → fold into Runbook index (section 14)
- 2026-10-23 platform change (decision, modified) feat(hub): Teams hub values, entra Graph roles and docs (plan unit A11, part b) — `docs/adr/ADR-011-mattermost-mention-router.md` → fold into Operating model (section 1)
- 2026-10-23 platform change (runbook, modified) feat(hub): Teams hub values, entra Graph roles and docs (plan unit A11, part b) — `docs/runbooks/azure-foundation.md` → fold into Runbook index (section 14)
- 2026-10-23 platform change (runbook, modified) feat(hub): Teams hub values, entra Graph roles and docs (plan unit A11, part b) — `docs/runbooks/spoke-teams-and-website.md` → fold into Runbook index (section 14)
- 2026-10-23 platform change (runbook, modified) feat(keycloak): Flexible Server, in-cluster TLS back-channel and Entra hub realm (plan unit A9) — `docs/runbooks/azure-foundation.md` → fold into Runbook index (section 14)
- 2026-10-23 platform change (protocol, modified) feat(hubchat): Teams transport, HubNotifier and hub_chat tools (plan unit A11, part a) — `services/control-api/openapi.yaml` → fold into Control API surface (section 4)
- 2026-10-23 packs change (hub-pack, modified) hub: Teams-capable channels and comms (plan unit A11, part c) — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-10-23 packs change (hub-skill, modified) hub: Teams-capable channels and comms (plan unit A11, part c) — `hub/skills/hub-fleet-comms/SKILL.md` → fold into Who does what (section 2)
- 2026-10-23 packs change (skill, modified) hub: Teams-capable channels and comms (plan unit A11, part c) — `spoke-base/skills/msteams-comms/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-10-23 platform change (runbook, modified) feat(site): direct preview pushes and a real dev-build clock — `docs/runbooks/site-module.md` → fold into Runbook index (section 14)
- 2026-10-23 platform change (protocol, modified) feat(site): direct preview pushes and a real dev-build clock — `services/control-api/README.md` → fold into Control API surface (section 4)
- 2026-10-23 platform change (protocol, modified) feat(site): direct preview pushes and a real dev-build clock — `services/runner/src/lib.mjs` → fold into Runner tasks (section 5)
- 2026-10-23 platform change (protocol, modified) feat(site): direct preview pushes and a real dev-build clock — `services/runner/src/runner.mjs` → fold into Runner tasks (section 5)
- 2026-10-23 platform change (protocol, modified) feat(site): direct preview pushes and a real dev-build clock — `services/runner/test/lib.test.mjs` → fold into Runner tasks (section 5)
- 2026-10-26 fleet change (hub-config, modified) Hub Ops alias window on the mention router — `hub/agents-values.yaml` → fold into Who does what (section 2)
- 2026-10-26 fleet change (hub-config, modified) Hub Ops alias window on the mention router — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-26 fleet change (hub-config, modified) pin(hub): control-api c5b34643 + axle-hub 0.0.0-dev.20261026100342 — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-26 platform change (runbook, modified) feat(hub): Hub Ops aliases for the personhood window — `docs/runbooks/axle-mcp-hub-mattermost.md` → fold into Runbook index (section 14)
- 2026-10-26 platform change (runbook, modified) feat(hub): Hub Ops aliases for the personhood window — `docs/runbooks/hub-agent-identity.md` → fold into Runbook index (section 14)
- 2026-10-26 platform change (runbook, modified) feat(hub): Hub Ops aliases for the personhood window — `docs/runbooks/hub-agents.md` → fold into Runbook index (section 14)
- 2026-10-26 platform change (runbook, modified) feat(hub): Hub Ops aliases for the personhood window — `docs/runbooks/mattermost-mention-router.md` → fold into Runbook index (section 14)
- 2026-10-26 platform change (runbook, modified) feat(hub): Hub Ops aliases for the personhood window — `docs/runbooks/project-fast-path.md` → fold into Runbook index (section 14)
- 2026-10-26 platform change (runbook, modified) feat(hub): Hub Ops aliases for the personhood window — `docs/runbooks/spoke-wiki.md` → fold into Runbook index (section 14)
- 2026-10-26 platform change (hub-admin-skill, modified) feat(hub): Hub Ops aliases for the personhood window — `docs/skills/hub-admin/README.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-26 platform change (hub-admin-skill, modified) feat(hub): Hub Ops aliases for the personhood window — `docs/skills/hub-admin/mattermost-desk/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-26 platform change (hub-admin-skill, modified) feat(hub): Hub Ops aliases for the personhood window — `docs/skills/hub-admin/planka-desk/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-26 platform change (hub-admin-skill, modified) feat(hub): Hub Ops aliases for the personhood window — `docs/skills/hub-admin/request-decisions/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-26 platform change (hub-admin-skill, modified) feat(hub): Hub Ops aliases for the personhood window — `docs/skills/hub-admin/spoke-acceptance/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-26 platform change (hub-admin-skill, modified) feat(hub): Hub Ops aliases for the personhood window — `docs/skills/hub-admin/terraform-apply/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-26 platform change (hub-admin-skill, modified) feat(hub): Hub Ops aliases for the personhood window — `docs/skills/hub-admin/work-continuity/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-25 packs change (hub-pack, modified) spoke-base 0.4.61: litellm-end-user Teams actor stamp from an earlier change — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-10-25 fleet change (hub-config, modified) Pin hub control-api to an earlier change (dev-95e4263) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-25 packs change (hub-pack, modified) spoke-base 0.4.60: litellm-end-user human tags from an earlier change — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-10-25 platform change (runbook, modified) feat(spend): attribute fleet LLM spend by agent, job, and human — `docs/runbooks/tenant-spend.md` → fold into Runbook index (section 14)
- 2026-10-25 platform change (protocol, modified) feat(spend): attribute fleet LLM spend by agent, job, and human — `services/control-api/openapi.yaml` → fold into Control API surface (section 4)
- 2026-10-25 fleet change (hub-config, modified) Pin hub control-api to an earlier change (dev-ae026ef) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-25 platform change (protocol, modified) fix(control-api): accept a decimal card id on runner dispatch — `services/control-api/openapi.yaml` → fold into Control API surface (section 4)
- 2026-10-25 fleet change (hub-config, modified) Pin hub governed-gateway and axle-hub chart for an earlier change roster fix — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-25 packs change (skill, modified) Copy EC SharePoint photos into the site on the Teams turn — `spoke-base/skills/website-module/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-10-25 fleet change (hub-config, modified) Pin hub control-api + EC sidecar to an earlier change (dev-e590e52) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-25 packs change (skill, modified) Route Tenant D website work to marketing — `spoke-base/skills/website-module/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-10-26 fleet change (hub-config, modified) Pin hub runner image to an earlier change (dev-ebc29c03) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-26 platform change (protocol, modified) fix(runner): give a one-hour Claude job 1800 turns — `services/runner/README.md` → fold into Runner tasks (section 5)
- 2026-10-26 platform change (protocol, modified) fix(runner): give a one-hour Claude job 1800 turns — `services/runner/src/coder-policy.mjs` → fold into Runner tasks (section 5)
- 2026-10-26 platform change (protocol, modified) fix(runner): give a one-hour Claude job 1800 turns — `services/runner/src/llm.mjs` → fold into Runner tasks (section 5)
- 2026-10-26 platform change (protocol, modified) fix(runner): give a one-hour Claude job 1800 turns — `services/runner/src/runner.mjs` → fold into Runner tasks (section 5)
- 2026-10-26 platform change (protocol, modified) fix(runner): give a one-hour Claude job 1800 turns — `services/runner/test/llm.test.mjs` → fold into Runner tasks (section 5)
- 2026-10-26 platform change (guide, modified) ci: continue behind-main update and merge_group triggers — `docs/operations/fleet-operations-guide.md` → the guide itself
- 2026-10-26 platform change (hub-admin-skill, modified) ci: continue behind-main update and merge_group triggers — `docs/skills/hub-admin/repo-edits/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-26 platform change (protocol, modified) ci: continue behind-main update and merge_group triggers — `services/control-api/README.md` → fold into Control API surface (section 4)
- 2026-10-26 platform change (protocol, modified) ci: continue behind-main update and merge_group triggers — `services/control-api/openapi.yaml` → fold into Control API surface (section 4)
- 2026-10-26 packs change (skill, modified) website-module 1.3.0: reference patterns, section kit, visual self-review — `spoke-base/skills/website-module/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-10-26 platform change (runbook, modified) docs(azure): Microsoft-side limits on a new subscription — `docs/runbooks/azure-hub-install.md` → fold into Runbook index (section 14)
- 2026-10-26 platform change (runbook, modified) docs(azure): Microsoft-side limits on a new subscription — `docs/runbooks/customer-admin-bootstrap.md` → fold into Runbook index (section 14)
- 2026-10-26 platform change (runbook, modified) AKS workload pool upgrades without a surge node (10-vCPU family quota) — `docs/runbooks/azure-foundation.md` → fold into Runbook index (section 14)
- 2026-10-26 platform change (runbook, modified) docs(azure): first model deployments may need the customer admin's own session (715-123420) — `docs/runbooks/azure-hub-install.md` → fold into Runbook index (section 14)
- 2026-10-26 platform change (runbook, modified) docs(azure): first model deployments may need the customer admin's own session (715-123420) — `docs/runbooks/customer-admin-bootstrap.md` → fold into Runbook index (section 14)
- 2026-10-26 fleet change (hub-config, modified) Casey-approved class-b: widen axle runner paths to unblock earlier rebase — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-26 platform change (runbook, modified) Foundry project axle: the Foundry portal opens the installation's account — `docs/runbooks/azure-foundation.md` → fold into Runbook index (section 14)
- 2026-10-26 platform change (runbook, modified) fix(azure): match GitHub's immutable OIDC subjects (github_subject_prefixes) — `docs/runbooks/azure-hub-install.md` → fold into Runbook index (section 14)
- 2026-10-26 platform change (runbook, modified) fix(fleet): private release registry credential, null outputs, tenant pack, new-fleet.sh mode — `docs/runbooks/azure-hub-install.md` → fold into Runbook index (section 14)
- 2026-10-26 platform change (runbook, modified) feat(install): create the fleet's two GitHub Apps with the manifest flow — `docs/runbooks/azure-hub-install.md` → fold into Runbook index (section 14)
- 2026-10-26 fleet change (hub-config, modified) Pin hub 0.3.42 and seven spoke packs — `hub/agents-values.yaml` → fold into Who does what (section 2)
- 2026-10-26 platform change (runbook, modified) A10 follow-up: day-one bootstrap catalog on default quota, Foundry quota preflight — `docs/runbooks/azure-hub-install.md` → fold into Runbook index (section 14)
- 2026-10-26 platform change (runbook, modified) A10 follow-up: day-one bootstrap catalog on default quota, Foundry quota preflight — `docs/runbooks/azure-foundation.md` → fold into Runbook index (section 14)
- 2026-10-26 packs change (hub-pack, modified) spoke-base 0.4.63: one hub-ticket path for every seat — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-10-26 packs change (hub-skill, modified) spoke-base 0.4.63: one hub-ticket path for every seat — `hub/skills/support-triage/SKILL.md` → fold into Who does what (section 2)
- 2026-10-26 packs change (skill, modified) spoke-base 0.4.63: one hub-ticket path for every seat — `spoke-base/skills/blocker-playbook/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-10-26 packs change (skill, added) spoke-base 0.4.63: one hub-ticket path for every seat — `spoke-base/skills/hub-ticket/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-10-26 packs change (skill, modified) spoke-base 0.4.63: one hub-ticket path for every seat — `spoke-base/skills/spoke-fleet-comms/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-10-26 platform change (runbook, modified) feat(customer): one-paste Cloud Shell bootstrap for the customer admin — `docs/runbooks/azure-hub-install.md` → fold into Runbook index (section 14)
- 2026-10-26 platform change (runbook, modified) feat(customer): one-paste Cloud Shell bootstrap for the customer admin — `docs/runbooks/customer-admin-bootstrap.md` → fold into Runbook index (section 14)
- 2026-10-26 platform change (runbook, modified) A10: model catalog on Azure Foundry, role aliases, probe gate — `docs/runbooks/azure-foundation.md` → fold into Runbook index (section 14)
- 2026-10-26 platform change (runbook, modified) A10: model catalog on Azure Foundry, role aliases, probe gate — `docs/runbooks/azure-hub-install.md` → fold into Runbook index (section 14)
- 2026-10-26 packs change (hub-pack, modified) Say what is live, and finish the three-hour triage drain — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-10-26 packs change (hub-skill, modified) Say what is live, and finish the three-hour triage drain — `hub/skills/hub-delegation-router/SKILL.md` → fold into Who does what (section 2)
- 2026-10-26 packs change (hub-skill, modified) Say what is live, and finish the three-hour triage drain — `hub/skills/hub-fleet-comms/SKILL.md` → fold into Who does what (section 2)
- 2026-10-26 packs change (hub-skill, modified) Say what is live, and finish the three-hour triage drain — `hub/skills/support-triage/SKILL.md` → fold into Who does what (section 2)
- 2026-10-26 packs change (skill, modified) Say what is live, and finish the three-hour triage drain — `spoke-base/skills/board-conventions/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-10-26 packs change (skill, modified) Say what is live, and finish the three-hour triage drain — `spoke-base/skills/coder-dispatch/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-10-26 packs change (skill, modified) Say what is live, and finish the three-hour triage drain — `spoke-base/skills/mattermost-comms/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-10-26 packs change (hub-pack, modified) spoke-base 0.4.62: blocker-playbook for spoke self-unblocking — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-10-26 packs change (hub-skill, modified) spoke-base 0.4.62: blocker-playbook for spoke self-unblocking — `hub/skills/support-triage/SKILL.md` → fold into Who does what (section 2)
- 2026-10-26 packs change (skill, added) spoke-base 0.4.62: blocker-playbook for spoke self-unblocking — `spoke-base/skills/blocker-playbook/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-10-26 packs change (skill, modified) spoke-base 0.4.62: blocker-playbook for spoke self-unblocking — `spoke-base/skills/spoke-fleet-comms/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-10-26 platform change (hub-admin-skill, modified) docs(hub-admin): dual Cursor and Claude coding harness skill — `docs/skills/hub-admin/README.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-26 platform change (hub-admin-skill, added) docs(hub-admin): dual Cursor and Claude coding harness skill — `docs/skills/hub-admin/dual-coding-harnesses/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-26 platform change (runbook, modified) fix(install): open the vault firewalls for the GitHub runner during an install run — `docs/runbooks/azure-hub-install.md` → fold into Runbook index (section 14)
- 2026-10-26 platform change (runbook, modified) fix(azure): system pool size override and a VM size check before the aks stage — `docs/runbooks/azure-hub-install.md` → fold into Runbook index (section 14)
- 2026-10-26 platform change (runbook, modified) docs(azure): customer bootstrap signs in as an app-only Terraform identity, never a device-code user — `docs/runbooks/azure-hub-install.md` → fold into Runbook index (section 14)
- 2026-10-26 platform change (runbook, added) docs(azure): customer bootstrap signs in as an app-only Terraform identity, never a device-code user — `docs/runbooks/customer-admin-bootstrap.md` → fold into Runbook index (section 14)
- 2026-10-26 platform change (runbook, modified) feat(release): distribute packs and Cloud Build images into the release manifest — `docs/runbooks/azure-foundation.md` → fold into Runbook index (section 14)
- 2026-10-26 platform change (runbook, modified) feat(release): distribute packs and Cloud Build images into the release manifest — `docs/runbooks/chart-publishing.md` → fold into Runbook index (section 14)
- 2026-10-27 platform change (protocol, modified) Resume spoke blockers through the support request loop — `services/control-api/openapi.yaml` → fold into Control API surface (section 4)
- 2026-10-27 platform change (runbook, modified) feat(secrets): MCP servers read only the vaults of the tenants they serve (plan unit A1c, part 1) — `docs/runbooks/azure-hub-install.md` → fold into Runbook index (section 14)
- 2026-10-27 platform change (runbook, modified) feat(secrets): MCP servers read only the vaults of the tenants they serve (plan unit A1c, part 1) — `docs/runbooks/azure-foundation.md` → fold into Runbook index (section 14)
- 2026-10-27 platform change (runbook, modified) feat(secrets): Planka key hooks write Key Vault on azure (plan unit A1c, part 2) — `docs/runbooks/azure-foundation.md` → fold into Runbook index (section 14)
- 2026-10-27 platform change (runbook, modified) fix(fleet-template): first-wave Applications converge on an empty cluster — `docs/runbooks/azure-hub-install.md` → fold into Runbook index (section 14)
- 2026-10-27 platform change (runbook, modified) fix(install): add the GitHub runner to the AKS API allowlist for the run — `docs/runbooks/azure-hub-install.md` → fold into Runbook index (section 14)
- 2026-10-27 platform change (runbook, modified) feat(azure): tenant pods reach storage and vaults through private endpoints (U17) — `docs/runbooks/azure-hub-install.md` → fold into Runbook index (section 14)
- 2026-10-27 platform change (runbook, modified) feat(azure): tenant pods reach storage and vaults through private endpoints (U17) — `docs/runbooks/azure-foundation.md` → fold into Runbook index (section 14)
- 2026-10-27 platform change (protocol, modified) fix(docs): hub-admin docs_read accepts a repository name — `services/control-api/openapi.yaml` → fold into Control API surface (section 4)
- 2026-10-27 platform change (protocol, modified) fix(docs): hub-admin docs_read accepts a repository name — `services/control-api/README.md` → fold into Control API surface (section 4)
- 2026-10-27 platform change (hub-admin-skill, modified) fix(docs): hub-admin docs_read accepts a repository name — `docs/skills/hub-admin/README.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-27 fleet change (hub-config, modified) pin(hub): control-api + mcp-axle dev-f4d65c8  — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-27 platform change (hub-admin-skill, modified) Add the opt-in max model tier and per-card model_tier — `docs/skills/hub-admin/work-continuity/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-27 platform change (hub-admin-skill, modified) Add the opt-in max model tier and per-card model_tier — `docs/skills/hub-admin/premium-model-use/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-27 platform change (hub-admin-skill, modified) Add the opt-in max model tier and per-card model_tier — `docs/skills/hub-admin/planka-desk/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-27 platform change (hub-admin-skill, modified) Add the opt-in max model tier and per-card model_tier — `docs/skills/hub-admin/dual-coding-harnesses/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-27 packs change (skill, modified) Add optional model_tier to card-state.v1 and the delegation skills. — `spoke-base/skills/delegation-tiers/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-10-27 packs change (skill, modified) Add optional model_tier to card-state.v1 and the delegation skills. — `spoke-base/skills/board-conventions/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-10-27 packs change (hub-pack, modified) Add optional model_tier to card-state.v1 and the delegation skills. — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-10-27 fleet change (policy, modified) Add the opt-in LiteLLM alias max and its fallbacks. — `policies/model-allowlist.yaml` → fold into Budgets, model tiers and delegation (section 10)
- 2026-10-27 fleet change (hub-config, modified) pin(hub,ec): max tier control-api/sidecar + charts  — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-27 fleet change (hub-config, modified) pin(hub,ec): max tier control-api/sidecar + charts  — `hub/agents-values.yaml` → fold into Who does what (section 2)
- 2026-10-27 packs change (skill, modified) fix(spoke-base): bare model_tier cost-class phrase for eval — `spoke-base/skills/delegation-tiers/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-10-27 platform change (runbook, modified) fix(fleet): render the platform MCP servers and every tenant's governed-gateway entry (U17) — `docs/runbooks/azure-hub-install.md` → fold into Runbook index (section 14)
- 2026-10-27 platform change (runbook, modified) fix(fleet): render the platform MCP servers and every tenant's governed-gateway entry (U17) — `docs/runbooks/azure-foundation.md` → fold into Runbook index (section 14)
- 2026-10-27 fleet change (hub-config, modified) pin(ec,hub): add opt-in max to gateway model catalogs — `hub/agents-values.yaml` → fold into Who does what (section 2)
- 2026-10-27 platform change (runbook, modified) fix(fleet): allowedRegistries lists the platform namespace's upstream images (U17) — `docs/runbooks/azure-foundation.md` → fold into Runbook index (section 14)
- 2026-10-27 platform change (runbook, modified) fix(install): mint the Control API's LiteLLM admin and spend keys (U17) — `docs/runbooks/tenant-spend.md` → fold into Runbook index (section 14)
- 2026-10-27 platform change (runbook, modified) fix(install): mint the Control API's LiteLLM admin and spend keys (U17) — `docs/runbooks/llm-proxy.md` → fold into Runbook index (section 14)
- 2026-10-27 platform change (runbook, modified) fix(install): the Control API's spend key is its LiteLLM admin key (U17) — `docs/runbooks/tenant-spend.md` → fold into Runbook index (section 14)
- 2026-10-29 platform change (hub-admin-skill, modified) feat(hub-admin): kit phase 1 — skills, routines, routine schema + lint — `docs/skills/hub-admin/README.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-29 platform change (hub-admin-skill, added) feat(hub-admin): kit phase 1 — skills, routines, routine schema + lint — `docs/skills/hub-admin/decisions-digest/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-29 platform change (hub-admin-skill, modified) feat(hub-admin): kit phase 1 — skills, routines, routine schema + lint — `docs/skills/hub-admin/delegation/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-29 platform change (hub-admin-skill, modified) feat(hub-admin): kit phase 1 — skills, routines, routine schema + lint — `docs/skills/hub-admin/dual-coding-harnesses/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-29 platform change (hub-admin-skill, added) feat(hub-admin): kit phase 1 — skills, routines, routine schema + lint — `docs/skills/hub-admin/mention-reply/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-29 platform change (hub-admin-skill, added) feat(hub-admin): kit phase 1 — skills, routines, routine schema + lint — `docs/skills/hub-admin/pr-cleanup/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-29 platform change (hub-admin-skill, modified) feat(hub-admin): kit phase 1 — skills, routines, routine schema + lint — `docs/skills/hub-admin/premium-model-use/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-29 platform change (hub-admin-skill, added) feat(hub-admin): kit phase 1 — skills, routines, routine schema + lint — `docs/skills/hub-admin/rollout-pins/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-29 platform change (hub-admin-skill, added) feat(hub-admin): kit phase 1 — skills, routines, routine schema + lint — `docs/skills/hub-admin/thread-follow/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-29 platform change (runbook, added) feat(control-api): hub admin policy + operator_policy (kit phase 2, flag off) — `docs/runbooks/hub-admin-policy.md` → fold into Runbook index (section 14)
- 2026-10-29 platform change (protocol, modified) feat(control-api): hub admin policy + operator_policy (kit phase 2, flag off) — `services/control-api/openapi.yaml` → fold into Control API surface (section 4)
- 2026-10-29 platform change (decision, added) feat(control-api): hub admin routine scheduler + kind-aware work queue (kit phase 3, flag off) — `docs/adr/ADR-015-hub-admin-routines-on-the-server.md` → fold into Operating model (section 1)
- 2026-10-29 platform change (runbook, added) feat(control-api): hub admin routine scheduler + kind-aware work queue (kit phase 3, flag off) — `docs/runbooks/hub-admin-routines.md` → fold into Runbook index (section 14)
- 2026-10-29 platform change (runbook, modified) feat(axle-assistant): kit phase 4 — bootstrap + workspace templates — `docs/runbooks/azure-hub-install.md` → fold into Runbook index (section 14)
- 2026-10-29 platform change (runbook, added) feat(axle-assistant): kit phase 4 — bootstrap + workspace templates — `docs/runbooks/hub-admin-kit-install.md` → fold into Runbook index (section 14)
- 2026-10-29 platform change (runbook, modified) feat(axle-assistant): kit phase 4 — bootstrap + workspace templates — `docs/runbooks/hub-admin-routines.md` → fold into Runbook index (section 14)
- 2026-10-29 fleet change (policy, added) policy(hub): hub-admin.yaml for the hub admin assistant kit (HK-D1..D7) — `policies/hub-admin.yaml` → fold into Budgets, model tiers and delegation (section 10)
- 2026-10-29 fleet change (hub-config, modified) pin(hub): control-api + mcp-axle + axle-hub for axle hub admin kit — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-29 fleet change (hub-config, modified) hub: hub admin policy on + routine scheduler in shadow (kit phase 5 step 2) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-29 fleet change (hub-config, modified) fix(hub): assistant scheduler reads routines from brightwire-ai/axle — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-29 fleet change (policy, modified) policy(hub): HK-D7 amended — drop assistant_principal (MCP sign-in stays casey@) — `policies/hub-admin.yaml` → fold into Budgets, model tiers and delegation (section 10)
- 2026-10-29 platform change (runbook, modified) fix(fleet): hub Pulse maps the hub realm's groups; Integrations tab on the hub and Teams spokes — `docs/runbooks/azure-hub-install.md` → fold into Runbook index (section 14)
- 2026-10-29 fleet change (hub-config, modified) hub: hub admin routines live — switchover (digest, pr-cleanup, thread-follow) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-29 fleet change (policy, modified) hub: hub admin routines live — switchover (digest, pr-cleanup, thread-follow) — `policies/hub-admin.yaml` → fold into Budgets, model tiers and delegation (section 10)
- 2026-10-29 platform change (runbook, modified) fix(platform): ngf edge response buffers for Auth.js sign-in callbacks — `docs/runbooks/azure-foundation.md` → fold into Runbook index (section 14)
- 2026-10-30 fleet change (hub-config, modified) Point platform mail egress at the Google Workspace SMTP relay — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-30 platform change (runbook, modified) docs(azure): customer hub gateway runs three role seats (D9 amended 2026-10-29) — `docs/runbooks/azure-hub-install.md` → fold into Runbook index (section 14)
- 2026-10-30 platform change (runbook, modified) docs(azure): customer hub gateway runs three role seats (D9 amended 2026-10-29) — `docs/runbooks/spoke-teams-and-website.md` → fold into Runbook index (section 14)
- 2026-10-30 platform change (runbook, modified) fix(fleet): a Teams hub gets its gateway channel, bot secret, binding and egress proxy; spokes run their own egress proxy — `docs/runbooks/azure-hub-install.md` → fold into Runbook index (section 14)
- 2026-10-30 platform change (runbook, modified) fix(fleet): a generated Azure hub serves the Axle MCP on mcp.<zone>; axle-mcp conformance check — `docs/runbooks/azure-hub-install.md` → fold into Runbook index (section 14)
- 2026-10-30 platform change (runbook, modified) docs(hub-admin): card report contract hub-card-report.v1 in skills, routines, templates (HAK-PM PM1) — `docs/runbooks/axle-mcp-hub-runners.md` → fold into Runbook index (section 14)
- 2026-10-30 platform change (hub-admin-skill, modified) docs(hub-admin): card report contract hub-card-report.v1 in skills, routines, templates (HAK-PM PM1) — `docs/skills/hub-admin/README.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-30 platform change (hub-admin-skill, modified) docs(hub-admin): card report contract hub-card-report.v1 in skills, routines, templates (HAK-PM PM1) — `docs/skills/hub-admin/decisions-digest/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-30 platform change (hub-admin-skill, modified) docs(hub-admin): card report contract hub-card-report.v1 in skills, routines, templates (HAK-PM PM1) — `docs/skills/hub-admin/delegation/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-30 platform change (hub-admin-skill, modified) docs(hub-admin): card report contract hub-card-report.v1 in skills, routines, templates (HAK-PM PM1) — `docs/skills/hub-admin/dual-coding-harnesses/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-30 platform change (hub-admin-skill, modified) docs(hub-admin): card report contract hub-card-report.v1 in skills, routines, templates (HAK-PM PM1) — `docs/skills/hub-admin/mention-reply/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-30 platform change (hub-admin-skill, modified) docs(hub-admin): card report contract hub-card-report.v1 in skills, routines, templates (HAK-PM PM1) — `docs/skills/hub-admin/pr-cleanup/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-30 platform change (hub-admin-skill, modified) docs(hub-admin): card report contract hub-card-report.v1 in skills, routines, templates (HAK-PM PM1) — `docs/skills/hub-admin/rollout-pins/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-30 platform change (hub-admin-skill, modified) docs(hub-admin): card report contract hub-card-report.v1 in skills, routines, templates (HAK-PM PM1) — `docs/skills/hub-admin/thread-follow/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-30 platform change (hub-admin-skill, modified) docs(hub-admin): card report contract hub-card-report.v1 in skills, routines, templates (HAK-PM PM1) — `docs/skills/hub-admin/work-continuity/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-30 platform change (hub-admin-skill, modified) feat(control-api,mcp-axle): hub_memory_note queue (hub admin kit phase 10g, flag off) — `docs/skills/hub-admin/decisions-digest/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-30 platform change (hub-admin-skill, modified) feat(control-api,mcp-axle): hub_memory_note queue (hub admin kit phase 10g, flag off) — `docs/skills/hub-admin/work-continuity/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-10-30 platform change (protocol, modified) feat(control-api,mcp-axle): hub_memory_note queue (hub admin kit phase 10g, flag off) — `services/control-api/openapi.yaml` → fold into Control API surface (section 4)
- 2026-10-30 platform change (protocol, modified) feat(sidecar,control-api,mcp-axle): hub_memory_search reader (hub admin kit phase 10c, flag off) — `services/control-api/openapi.yaml` → fold into Control API surface (section 4)
- 2026-10-30 platform change (runbook, modified) fix(fleet,conformance): Azure hubs sign and accept tenant MCP JWTs — `docs/runbooks/azure-hub-install.md` → fold into Runbook index (section 14)
- 2026-10-30 platform change (runbook, modified) feat(fleet): a generated hub pins the hub-customer pack (three role seats) when the release carries it — `docs/runbooks/azure-hub-install.md` → fold into Runbook index (section 14)
- 2026-10-30 platform change (runbook, modified) feat(fleet): a generated hub pins the hub-customer pack (three role seats) when the release carries it — `docs/runbooks/spoke-teams-and-website.md` → fold into Runbook index (section 14)
- 2026-10-30 platform change (runbook, modified) fix(fleet,axle-hub,conformance): Azure hubs sign tenant headers; every MCP server verifies them — `docs/runbooks/azure-hub-install.md` → fold into Runbook index (section 14)
- 2026-10-30 platform change (runbook, modified) feat(fleet): generated hub-customer hub renders its three seats, mints a Control API token per seat, fills pack placeholders (follow-up) — `docs/runbooks/azure-hub-install.md` → fold into Runbook index (section 14)
- 2026-10-30 fleet change (hub-config, modified) In `your-org/fleet-repo:hub/values.yaml`, the runner repo policy for `brightwire-ai/axle` lists `modules/akau… — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-30 fleet change (hub-config, modified) Pin the hub Control API to the signed image built from axle main 4c99136d (squash merge of earlier platform change). Bri… — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-10-30 platform change (runbook, modified) fix(fleet): refresh customer hub seat policy when the pack changes — `docs/runbooks/azure-hub-install.md` → fold into Runbook index (section 14)
- 2026-11-01 packs change (hub-pack, modified) feat(spoke-base): global website workflow — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-11-01 packs change (skill, modified) feat(spoke-base): global website workflow — `spoke-base/skills/board-conventions/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-11-01 packs change (skill, modified) feat(spoke-base): global website workflow — `spoke-base/skills/website-module/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-11-01 packs change (skill, modified) feat(spoke-base): global website workflow — `spoke-base/skills/workflow-board/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-11-01 packs change (hub-pack, modified) feat(spoke-base): global website workflow — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-11-01 packs change (skill, modified) feat(spoke-base): global website workflow — `spoke-base/skills/runtime-specialists/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-11-01 packs change (skill, modified) feat(spoke-base): global website workflow — `spoke-base/skills/website-module/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-11-02 fleet change (hub-config, modified) Pin publish-confirm fix: tenant-e pulse-spoke + hub control-api (dev-c3cbf45) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-02 packs change (hub-pack, modified) Implement text-based message receipts in the global MS Teams comms skill to replace invis… — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-11-02 packs change (skill, modified) Implement text-based message receipts in the global MS Teams comms skill to replace invis… — `spoke-base/skills/msteams-comms/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-11-02 platform change (runbook, added) feat(edge): Cloudflare DNS-01 for external TLS before cutover — `docs/runbooks/azure-external-site-tls.md` → fold into Runbook index (section 14)
- 2026-11-02 platform change (runbook, modified) feat(edge): Cloudflare DNS-01 for external TLS before cutover — `docs/runbooks/azure-foundation.md` → fold into Runbook index (section 14)
- 2026-11-02 platform change (runbook, modified) fix(fleet): keep cert-manager credential outside the hub project — `docs/runbooks/azure-external-site-tls.md` → fold into Runbook index (section 14)
- 2026-11-02 platform change (runbook, modified) docs(tls): correct the observed ACME CNAME self-check failure — `docs/runbooks/azure-external-site-tls.md` → fold into Runbook index (section 14)
- 2026-11-02 platform change (runbook, modified) fix(site): failed dev builds are visible in the manifest and site-review — `docs/runbooks/site-module.md` → fold into Runbook index (section 14)
- 2026-11-02 platform change (runbook, modified) fix(runners): site_preview_push refuses files and imports the site builder will not copy — `docs/runbooks/site-module.md` → fold into Runbook index (section 14)
- 2026-11-02 platform change (runbook, modified) fix: hub Boards routing, tenant admin mapping, and deployment acceptance — `docs/runbooks/tenant-migration.md` → fold into Runbook index (section 14)
- 2026-11-02 fleet change (policy, modified) fleet(llm): add image role alias pinned to gpt-image-2 — `policies/model-allowlist.yaml` → fold into Budgets, model tiers and delegation (section 10)
- 2026-11-02 fleet change (hub-config, modified) Add two path globs to the hub runner policy for brightwire-ai/axle so a hub coding runner… — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-02 fleet change (hub-config, modified) Casey (2026-11-02, 12:39 PM CT) asked to disable the Claude Code backup responder in the … — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-02 fleet change (hub-config, modified) Set the reserved human merge login for the hub Control API so a hub-admin human's GitHub … — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-02 platform change (runbook, modified) fix(mentions): catch up after a listener gap and keep long claims alive — `docs/runbooks/mattermost-mention-router.md` → fold into Runbook index (section 14)
- 2026-11-02 platform change (hub-admin-skill, modified) fix(mentions): catch up after a listener gap and keep long claims alive — `docs/skills/hub-admin/mention-reply/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-11-02 fleet change (hub-config, modified) hub: pin control-api + mcp-axle dev-92c0abd (an earlier change mention router) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-02 platform change (hub-admin-skill, modified) fix(requests): enqueue the assistant on a Decision needed handoff — `docs/skills/hub-admin/hub-support-triage/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-11-02 platform change (hub-admin-skill, modified) fix(requests): enqueue the assistant on a Decision needed handoff — `docs/skills/hub-admin/hub-tickets/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-11-02 platform change (runbook, modified) fix(fastpath): wake the hub-admin assistant when its card reports — `docs/runbooks/project-fast-path.md` → fold into Runbook index (section 14)
- 2026-11-02 platform change (hub-admin-skill, modified) fix(fastpath): wake the hub-admin assistant when its card reports — `docs/skills/hub-admin/mention-reply/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-11-02 platform change (hub-admin-skill, modified) fix(fastpath): wake the hub-admin assistant when its card reports — `docs/skills/hub-admin/thread-follow/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-11-02 fleet change (hub-config, modified) hub: pin control-api dev-6cc8ae1 (an earlier change WAKE-BACK assistant wake) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-02 packs change (hub-pack, modified) Since Nov 1 (main 100e5ce7) the agent-packs check "pack manifests, skills, composition" f… — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-11-02 packs change (skill, modified) Since Nov 1 (main 100e5ce7) the agent-packs check "pack manifests, skills, composition" f… — `spoke-base/skills/website-module/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-11-03 platform change (runbook, modified) site-publish: shorten release tags so GitHub OIDC subject fits GCP WIF limit — `docs/runbooks/site-module.md` → fold into Runbook index (section 14)
- 2026-11-03 platform change (protocol, modified) site-publish: shorten release tags so GitHub OIDC subject fits GCP WIF limit — `services/control-api/README.md` → fold into Control API surface (section 4)
- 2026-11-03 platform change (runbook, modified) Implement plan unit P2-1: Control API admits a tenant token on POST /api/tenants/<own slu… — `docs/runbooks/hub-render-service.md` → fold into Runbook index (section 14)
- 2026-11-03 platform change (protocol, modified) Implement plan unit P2-1: Control API admits a tenant token on POST /api/tenants/<own slu… — `services/control-api/openapi.yaml` → fold into Control API surface (section 4)
- 2026-11-03 fleet change (policy, modified) Casey decided on 2026-11-02 4:36 PM CT (#ghost-website thread nbjfnpqbrprsjgwuy61httsifh, post i5gt19hpifrzmknfq3mqn4nmb — `policies/hub-admin.yaml` → fold into Budgets, model tiers and delegation (section 10)
- 2026-11-03 platform change (module, modified) feat(sign): tenant-scoped Documenso MCP tools for spoke personas — `modules/documenso/module.yaml` → fold into Module lifecycle (section 8)
- 2026-11-03 fleet change (hub-config, modified) feat(sign): stage Brightwire Sign MCP wiring for all 15 personas — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-03 packs change (hub-pack, modified) fix(spoke-base): restore runtime-specialists eval marker (main red after earlier packs change) — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-11-03 packs change (skill, modified) fix(spoke-base): restore runtime-specialists eval marker (main red after earlier packs change) — `spoke-base/skills/runtime-specialists/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-11-03 packs change (hub-pack, modified) feat(sign): direct Sign tools and skill access for every Brightwire persona — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-11-03 packs change (skill, modified) feat(sign): direct Sign tools and skill access for every Brightwire persona — `spoke-base/skills/sign-module/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-11-03 platform change (runbook, modified) MP09.3: wire the MemPalace HTTP hub into the sidecar hub memory reader (hub_memory_search) — `docs/runbooks/agent-memory.md` → fold into Runbook index (section 14)
- 2026-11-03 fleet change (hub-config, modified) pin(hub): mcp-gmail and mcp-gdrive dev-a6497da (Gmail attachment to Drive) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-03 fleet change (hub-config, modified) policy: merge green class A, B, and core PRs per Casey — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-03 fleet change (policy, modified) policy: merge green class A, B, and core PRs per Casey — `policies/hub-admin.yaml` → fold into Budgets, model tiers and delegation (section 10)
- 2026-11-03 fleet change (hub-config, modified) chore(sign): pin released Sign images and charts for Brightwire — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-03 fleet change (hub-config, modified) pin: restore operator_policy with complete runtime schema — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-03 fleet change (hub-config, modified) hub: prepare MP09 HTTP memory (hold for Casey token) — `hub/agents-values.yaml` → fold into Who does what (section 2)
- 2026-11-03 fleet change (hub-config, modified) hub: prepare MP09 HTTP memory (hold for Casey token) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-03 fleet change (hub-config, modified) hub: restore safe configuration until MP09 token is provisioned — `hub/agents-values.yaml` → fold into Who does what (section 2)
- 2026-11-03 fleet change (hub-config, modified) hub: restore safe configuration until MP09 token is provisioned — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-03 fleet change (policy, modified) policy: enable hub admin merge without approval after green checks — `policies/merge-classes.yaml` → fold into Budgets, model tiers and delegation (section 10)
- 2026-11-03 packs change (hub-pack, modified) Casey (Nov 2, #support thread 3gty1pq96idhfbt9c6shffwdra) expects most hub tickets to be handled by the hub agent within — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-11-03 packs change (hub-skill, modified) Casey (Nov 2, #support thread 3gty1pq96idhfbt9c6shffwdra) expects most hub tickets to be handled by the hub agent within — `hub/skills/hub-operating-reference/SKILL.md` → fold into Who does what (section 2)
- 2026-11-03 packs change (hub-skill, modified) Casey (Nov 2, #support thread 3gty1pq96idhfbt9c6shffwdra) expects most hub tickets to be handled by the hub agent within — `hub/skills/support-triage/SKILL.md` → fold into Who does what (section 2)
- 2026-11-03 packs change (hub-pack, modified) fix: use server-side references for Gmail attachment copies — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-11-03 packs change (skill, modified) fix: use server-side references for Gmail attachment copies — `departments/sales/skills/gmail-client/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-11-03 packs change (hub-pack, modified) feat(hub): governed diagram and HTML render tools (FR-H1) — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-11-03 fleet change (hub-config, modified) hub: reland MP09 HTTP memory with approved platform token — `hub/agents-values.yaml` → fold into Who does what (section 2)
- 2026-11-03 fleet change (hub-config, modified) hub: reland MP09 HTTP memory with approved platform token — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-03 platform change (runbook, modified) feat(control-api): complete P9.3 staged assistant watchdog routing — `docs/runbooks/project-fast-path.md` → fold into Runbook index (section 14)
- 2026-11-03 packs change (hub-pack, modified) feat(spoke-base): diagram rendering through sidecar (FR-P2-3) — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-11-03 platform change (runbook, modified) feat(hub): create Mattermost channels and add hub members — `docs/runbooks/axle-mcp-hub-mattermost.md` → fold into Runbook index (section 14)
- 2026-11-03 platform change (hub-admin-skill, modified) feat(hub): create Mattermost channels and add hub members — `docs/skills/hub-admin/mattermost-desk/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-11-03 platform change (hub-admin-skill, modified) docs(assistant): finish P9.4 card event responder contract — `docs/skills/hub-admin/README.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-11-03 platform change (hub-admin-skill, modified) docs(assistant): finish P9.4 card event responder contract — `docs/skills/hub-admin/delegation/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-11-03 platform change (hub-admin-skill, modified) docs(assistant): finish P9.4 card event responder contract — `docs/skills/hub-admin/dual-coding-harnesses/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-11-03 platform change (hub-admin-skill, modified) docs(assistant): finish P9.4 card event responder contract — `docs/skills/hub-admin/mention-reply/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-11-03 platform change (hub-admin-skill, modified) docs(assistant): finish P9.4 card event responder contract — `docs/skills/hub-admin/work-continuity/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-11-03 fleet change (hub-config, modified) pin(hub): Mattermost channel creation and membership  — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-03 packs change (hub-pack, modified) Website specialist template and G13 promotion safeguards (R1) — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-11-03 packs change (skill, modified) Website specialist template and G13 promotion safeguards (R1) — `spoke-base/skills/runtime-specialists/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-11-03 packs change (skill, modified) Website specialist template and G13 promotion safeguards (R1) — `spoke-base/skills/website-module/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-11-03 packs change (hub-pack, modified) WEB-U4: split website content operations and restore skill headroom — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-11-03 packs change (skill, modified) WEB-U4: split website content operations and restore skill headroom — `spoke-base/skills/website-module/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-11-03 fleet change (hub-config, modified) pin: Gmail-to-Drive server-side attachment transfer — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-03 packs change (hub-pack, modified) spoke-base 0.4.75: specialist per-turn identity passthrough (axle P10, D12) — stacked on earlier packs change — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-11-03 packs change (skill, modified) spoke-base 0.4.75: specialist per-turn identity passthrough (axle P10, D12) — stacked on earlier packs change — `spoke-base/skills/runtime-specialists/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-11-03 packs change (skill, modified) spoke-base 0.4.75: specialist per-turn identity passthrough (axle P10, D12) — stacked on earlier packs change — `spoke-base/skills/website-module/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-11-03 fleet change (hub-config, modified) feat(hub): deploy governed image-gen MCP before marketing rollout — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-03 platform change (runbook, modified) feat(runners): site_preview_push can delete a file under site/ — `docs/runbooks/site-module.md` → fold into Runbook index (section 14)
- 2026-11-03 platform change (protocol, modified) feat(runners): site_preview_push can delete a file under site/ — `services/control-api/openapi.yaml` → fold into Control API surface (section 4)
- 2026-11-03 platform change (protocol, modified) feat(runners): site_preview_push can delete a file under site/ — `services/runner/src/lib.mjs` → fold into Runner tasks (section 5)
- 2026-11-03 platform change (protocol, modified) feat(runners): site_preview_push can delete a file under site/ — `services/runner/src/runner.mjs` → fold into Runner tasks (section 5)
- 2026-11-03 platform change (protocol, modified) feat(runners): site_preview_push can delete a file under site/ — `services/runner/test/lib.test.mjs` → fold into Runner tasks (section 5)
- 2026-11-03 platform change (runbook, modified) feat(site): one sanctioned promote path - PR from an exact preview sha, no card — `docs/runbooks/site-module.md` → fold into Runbook index (section 14)
- 2026-11-03 platform change (runbook, modified) feat(control-api): P9.5 RESULT-only missed event fallback — `docs/runbooks/project-fast-path.md` → fold into Runbook index (section 14)
- 2026-11-03 platform change (runbook, modified) feat(control-api): P9.6 DISPATCH_NO_REPORT deadline sweep — `docs/runbooks/project-fast-path.md` → fold into Runbook index (section 14)
- 2026-11-03 platform change (decision, modified) feat(specialists): optional peer-bound chat channel for runtime specialists (reverse D10) — `docs/adr/ADR-009-gateway-agent-shape.md` → fold into Operating model (section 1)
- 2026-11-03 platform change (guide, modified) feat(specialists): optional peer-bound chat channel for runtime specialists (reverse D10) — `docs/operations/fleet-operations-guide.md` → fold into the guide itself
- 2026-11-03 platform change (runbook, modified) feat(specialists): optional peer-bound chat channel for runtime specialists (reverse D10) — `docs/runbooks/channels.md` → fold into Runbook index (section 14)
- 2026-11-03 platform change (runbook, added) feat(specialists): persist trusted actor-read audit for Pulse and digest (WEB-U3) — `docs/runbooks/specialist-actor-audit.md` → fold into Runbook index (section 14)
- 2026-11-03 platform change (protocol, modified) feat(specialists): persist trusted actor-read audit for Pulse and digest (WEB-U3) — `services/control-api/README.md` → fold into Control API surface (section 4)
- 2026-11-03 platform change (protocol, modified) feat(specialists): persist trusted actor-read audit for Pulse and digest (WEB-U3) — `services/control-api/openapi.yaml` → fold into Control API surface (section 4)
- 2026-11-04 platform change (runbook, modified) docs(site): finish enable and document-access runbook steps (WEB-U9) — `docs/runbooks/site-module.md` → fold into Runbook index (section 14)
- 2026-11-04 platform change (hub-admin-skill, modified) docs(hub-admin): require cards before workstation coding jobs — `docs/skills/hub-admin/README.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-11-04 platform change (hub-admin-skill, modified) docs(hub-admin): require cards before workstation coding jobs — `docs/skills/hub-admin/delegation/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-11-04 platform change (hub-admin-skill, modified) docs(hub-admin): require cards before workstation coding jobs — `docs/skills/hub-admin/dual-coding-harnesses/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-11-04 platform change (hub-admin-skill, modified) docs(hub-admin): require cards before workstation coding jobs — `docs/skills/hub-admin/openclaw-version-monitor/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-11-04 platform change (hub-admin-skill, modified) docs(hub-admin): require cards before workstation coding jobs — `docs/skills/hub-admin/planka-desk/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-11-04 platform change (hub-admin-skill, modified) docs(hub-admin): require cards before workstation coding jobs — `docs/skills/hub-admin/repo-edits/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-11-04 platform change (hub-admin-skill, modified) docs(hub-admin): require cards before workstation coding jobs — `docs/skills/hub-admin/thread-follow/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-11-04 platform change (hub-admin-skill, modified) docs(hub-admin): require cards before workstation coding jobs — `docs/skills/hub-admin/work-continuity/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-11-04 platform change (runbook, added) WEB-U13: opt-in Planka identities for runtime specialists — `docs/runbooks/specialist-planka-seats.md` → fold into Runbook index (section 14)
- 2026-11-04 fleet change (hub-config, modified) chore(site): pin residual website fixes (WEB-U1) — `hub/agents-values.yaml` → fold into Who does what (section 2)
- 2026-11-04 fleet change (hub-config, modified) chore(site): pin residual website fixes (WEB-U1) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-04 platform change (protocol, modified) feat(render): revocable own-tenant module HTML credentials (P4-2) — `services/control-api/src/scopes.js` → fold into Control API surface (section 4)
- 2026-11-04 packs change (hub-pack, modified) feat(hub): run nightly PR and ticket sweep on hub main — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-11-04 fleet change (hub-config, modified) feat(hub): adopt nightly PR and ticket sweep cron — `hub/agents-values.yaml` → fold into Who does what (section 2)
- 2026-11-04 fleet change (hub-config, modified) chore(hub): pin P4-2 module render credential Control API — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-04 fleet change (hub-config, modified) chore(sign): deploy lossless transfer and Brightwire draft repair — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-04 packs change (hub-pack, modified) FR-P2-4: embed workspace diagram PNGs in Word documents — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-11-04 fleet change (hub-config, modified) FR-P2-4: adopt signed hub rendering pack 0.3.64 — `hub/agents-values.yaml` → fold into Who does what (section 2)
- 2026-11-04 fleet change (hub-config, modified) fix(brightwire): withdraw retired Vera fleet permissions — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-04 packs change (hub-pack, modified) fix(wiki-upkeep): budget complete pages and require docs validation — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-11-04 packs change (hub-skill, modified) fix(wiki-upkeep): budget complete pages and require docs validation — `hub/skills/wiki-upkeep/SKILL.md` → fold into Who does what (section 2)
- 2026-11-04 packs change (hub-pack, modified) feat(hub): main owns all sweeps; assistant wakes only for blockers — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-11-04 fleet change (hub-config, modified) feat(hub): deploy main-owned sweeps; assistant only for blockers — `hub/agents-values.yaml` → fold into Who does what (section 2)
- 2026-11-04 fleet change (hub-config, modified) feat(hub): deploy main-owned sweeps; assistant only for blockers — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-04 fleet change (policy, modified) feat(hub): deploy main-owned sweeps; assistant only for blockers — `policies/hub-admin.yaml` → fold into Budgets, model tiers and delegation (section 10)
- 2026-11-04 fleet change (hub-config, modified) feat(hub): enable trusted specialist audit transport before U10 — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-04 platform change (runbook, modified) feat(site): module enablement includes the Website specialist — `docs/runbooks/site-module.md` → fold into Runbook index (section 14)
- 2026-11-04 fleet change (hub-config, modified) fix(hub): deploy compatible SharePoint signatures before U10 — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-04 fleet change (hub-config, modified) feat(hub): deploy Website module provisioning and runtime resolver API — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-04 packs change (hub-pack, modified) feat(website): default to accessible animated SVG diagrams — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-11-04 packs change (skill, modified) feat(website): default to accessible animated SVG diagrams — `spoke-base/skills/website-module/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-11-04 fleet change (hub-config, modified) fix(hub): adopt Website seat and persona-cap compatibility — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-04 platform change (runbook, modified) feat(hub-chat): create Teams hub channels and add team members — `docs/runbooks/axle-mcp-hub-mattermost.md` → fold into Runbook index (section 14)
- 2026-11-04 platform change (runbook, added) feat(hub-chat): create Teams hub channels and add team members — `docs/runbooks/axle-mcp-hub-teams.md` → fold into Runbook index (section 14)
- 2026-11-04 platform change (hub-admin-skill, modified) feat(hub-chat): create Teams hub channels and add team members — `docs/skills/hub-admin/mattermost-desk/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-11-04 platform change (hub-admin-skill, added) feat(hub-chat): create Teams hub channels and add team members — `docs/skills/hub-admin/teams-desk/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-11-04 fleet change (hub-config, modified) chore(hub): pin signed Teams channel administration images — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-04 packs change (hub-pack, modified) Tell the Teams skill to read a Word attachment and allow the tool on Tenant D. — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-11-04 packs change (skill, modified) Tell the Teams skill to read a Word attachment and allow the tool on Tenant D. — `spoke-base/skills/msteams-comms/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-11-04 fleet change (hub-config, modified) hub: allow hub runners to edit services/mcp/ms-teams/** in axle (DR04) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-05 fleet change (hub-config, modified) hub: enable Brightwire diagram render canary (FR-P2-5) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-05 fleet change (hub-config, modified) fix: allow full Google SMTP relay netblocks for module mail egress — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-05 fleet change (hub-config, modified) tenant-a: mark migrated to Azure; stop fleet-health/heal-ladder targeting (GKE retire 1/3) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-05 fleet change (roster, modified) tenant-a: mark migrated to Azure; stop fleet-health/heal-ladder targeting (GKE retire 1/3) — `roster.yaml` → fold into Tenant lifecycle (section 7)
- 2026-11-05 packs change (skill, modified) spoke-base: global gmail-drafting skill — `departments/sales/skills/gmail-client/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-11-05 packs change (hub-pack, modified) spoke-base: global gmail-drafting skill — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-11-05 packs change (skill, added) spoke-base: global gmail-drafting skill — `spoke-base/skills/gmail-drafting/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-11-05 platform change (hub-admin-skill, modified) docs(hub-admin): tenant-lifecycle skill; membership check before RED in sweep, diagnostics, rollout — `docs/skills/hub-admin/README.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-11-05 platform change (hub-admin-skill, modified) docs(hub-admin): tenant-lifecycle skill; membership check before RED in sweep, diagnostics, rollout — `docs/skills/hub-admin/rollout-pins/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-11-05 platform change (hub-admin-skill, modified) docs(hub-admin): tenant-lifecycle skill; membership check before RED in sweep, diagnostics, rollout — `docs/skills/hub-admin/spoke-diagnostics/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-11-05 platform change (hub-admin-skill, added) docs(hub-admin): tenant-lifecycle skill; membership check before RED in sweep, diagnostics, rollout — `docs/skills/hub-admin/tenant-lifecycle/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-11-05 fleet change (hub-config, modified) Deploy Gmail HTML drafting and shared skill to Brightwire — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-05 packs change (hub-pack, modified) hub: fleet-health membership check before RED; migrated tenants belong to their new hub (hub 0.3.68) — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-11-05 packs change (hub-skill, modified) hub: fleet-health membership check before RED; migrated tenants belong to their new hub (hub 0.3.68) — `hub/skills/fleet-health/SKILL.md` → fold into Who does what (section 2)
- 2026-11-05 fleet change (policy, modified) roster: tenant-c is the fleet canary (ADR-016); canary not agent-delegated (GKE retire 2/3) — `policies/delegation.yaml` → fold into Budgets, model tiers and delegation (section 10)
- 2026-11-05 fleet change (roster, modified) roster: tenant-c is the fleet canary (ADR-016); canary not agent-delegated (GKE retire 2/3) — `roster.yaml` → fold into Tenant lifecycle (section 7)
- 2026-11-05 platform change (decision, modified) docs: Tenant C is the canary (ADR-016) + canary spoke runbook — `docs/adr/ADR-007-demo-spoke-is-the-canary.md` → fold into Operating model (section 1)
- 2026-11-05 platform change (decision, modified) docs: Tenant C is the canary (ADR-016) + canary spoke runbook — `docs/adr/ADR-012-generic-canary-tenant.md` → fold into Operating model (section 1)
- 2026-11-05 platform change (decision, added) docs: Tenant C is the canary (ADR-016) + canary spoke runbook — `docs/adr/ADR-016-tenant-c-is-the-canary.md` → fold into Operating model (section 1)
- 2026-11-05 platform change (guide, added) docs: Tenant C is the canary (ADR-016) + canary spoke runbook — `docs/operations/canary-spoke.md` → fold into the guide itself
- 2026-11-05 platform change (guide, modified) docs: Tenant C is the canary (ADR-016) + canary spoke runbook — `docs/operations/fleet-operations-guide.md` → fold into the guide itself
- 2026-11-05 fleet change (hub-config, modified) feat: independent 24/7 admin scan and green a/b hub-agent merge policy — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-05 fleet change (policy, modified) feat: independent 24/7 admin scan and green a/b hub-agent merge policy — `policies/hub-admin.yaml` → fold into Budgets, model tiers and delegation (section 10)
- 2026-11-05 fleet change (policy, modified) feat: independent 24/7 admin scan and green a/b hub-agent merge policy — `policies/merge-classes.yaml` → fold into Budgets, model tiers and delegation (section 10)
- 2026-11-05 packs change (hub-pack, modified) skills(hub): replace escalation wakes with durable card queue — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-11-05 packs change (hub-skill, modified) skills(hub): replace escalation wakes with durable card queue — `hub/skills/hub-escalation/SKILL.md` → fold into Who does what (section 2)
- 2026-11-05 packs change (hub-pack, modified) cron(hub): add weekly housekeeping alongside daily project jobs — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-11-05 platform change (decision, modified) fix(sweep): leave unblock lists read-only without assistant mentions — `docs/adr/ADR-015-hub-admin-routines-on-the-server.md` → fold into Operating model (section 1)
- 2026-11-05 platform change (protocol, modified) fix(sweep): leave unblock lists read-only without assistant mentions — `services/control-api/openapi.yaml` → fold into Control API surface (section 4)
- 2026-11-05 platform change (runbook, modified) docs(hub): add unblock pass and durable project-loop handoffs — `docs/runbooks/hub-admin-routines.md` → fold into Runbook index (section 14)
- 2026-11-05 platform change (runbook, modified) docs(hub): add unblock pass and durable project-loop handoffs — `docs/runbooks/project-fast-path.md` → fold into Runbook index (section 14)
- 2026-11-05 platform change (hub-admin-skill, modified) docs(hub): add unblock pass and durable project-loop handoffs — `docs/skills/hub-admin/mention-reply/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-11-05 fleet change (hub-config, modified) feat(hub): activate continuous loop with isolated admin intake — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-05 fleet change (policy, modified) feat(hub): activate continuous loop with isolated admin intake — `policies/merge-classes.yaml` → fold into Budgets, model tiers and delegation (section 10)
- 2026-11-05 fleet change (hub-config, modified) chore(hub): pin add-only loop and Monday housekeeping pack — `hub/agents-values.yaml` → fold into Who does what (section 2)
- 2026-11-06 fleet change (policy, modified) fleet(policies): move llm/models.yaml and policies/model-allowlist.yaml from merge class … — `policies/merge-classes.yaml` → fold into Budgets, model tiers and delegation (section 10)
- 2026-11-06 fleet change (hub-config, modified) hub: allow axle runners site-forms + MM01p evidence paths — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-06 platform change (hub-admin-skill, modified) v2 resend. Runner f619e4e3 failed on path policy because docs/skills/shared/** is outside… — `docs/skills/hub-admin/README.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-11-06 platform change (hub-admin-skill, modified) v2 resend. Runner f619e4e3 failed on path policy because docs/skills/shared/** is outside… — `docs/skills/hub-admin/mattermost-desk/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-11-06 platform change (hub-admin-skill, modified) v2 resend. Runner f619e4e3 failed on path policy because docs/skills/shared/** is outside… — `docs/skills/hub-admin/mention-reply/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-11-06 platform change (hub-admin-skill, added) v2 resend. Runner f619e4e3 failed on path policy because docs/skills/shared/** is outside… — `docs/skills/hub-admin/status-updates/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-11-06 packs change (hub-pack, modified) Lock the measured Brightwire signature page into sign-module 1.2.0. — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-11-06 packs change (skill, modified) Lock the measured Brightwire signature page into sign-module 1.2.0. — `spoke-base/skills/sign-module/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-11-06 platform change (runbook, modified) fix(hub): split mention and work webhooks, claim eyes, stop stale CODER_FAILED — `docs/runbooks/mattermost-mention-router.md` → fold into Runbook index (section 14)
- 2026-11-06 platform change (runbook, modified) Keep private Office scope bound to active sidecar turns through MCP — `docs/runbooks/hub-agent-identity.md` → fold into Runbook index (section 14)
- 2026-11-06 platform change (runbook, modified) fix(hub): give work webhooks their own Authorization header — `docs/runbooks/mattermost-mention-router.md` → fold into Runbook index (section 14)
- 2026-11-06 fleet change (hub-config, modified) Pin axle-hub, control-api, and mcp-planka for HUB-MM-FASTPATH — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-06 packs change (hub-pack, modified) Update the hub diagnostic skill so a green gateway probe and `channels.connected=true` cannot be reported as healthy whe… — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-11-06 packs change (hub-skill, modified) Update the hub diagnostic skill so a green gateway probe and `channels.connected=true` cannot be reported as healthy whe… — `hub/skills/hub-diagnostic/SKILL.md` → fold into Who does what (section 2)
- 2026-11-07 packs change (hub-pack, modified) The first rebase runner `446bf15f-dcdd-4980-831c-7698b46d8234` timed out with no result. … — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-11-07 packs change (skill, added) The first rebase runner `446bf15f-dcdd-4980-831c-7698b46d8234` timed out with no result. … — `spoke-base/skills/books-module/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-11-07 packs change (skill, modified) The first rebase runner `446bf15f-dcdd-4980-831c-7698b46d8234` timed out with no result. … — `spoke-base/skills/runtime-specialists/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-11-07 platform change (runbook, added) fix(terraform): GKE logging, flow-log sampling, and axle-mysql tier (COST-RS2) — `docs/runbooks/logging-default-exclusions.md` → fold into Runbook index (section 14)
- 2026-11-07 fleet change (hub-config, modified) Reconcile hub roster pack metadata with the signed running pack. — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-10 fleet change (policy, modified) Assistant runs merged Terraform plan/apply and documented gcloud runbooks — `policies/hub-admin.yaml` → fold into Budgets, model tiers and delegation (section 10)
- 2026-11-10 fleet change (hub-config, modified) hub: allow axle runner briefs on modules/pageforge/** (PageForge 2.0 spike) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-10 packs change (skill, modified) google-docs 2.1.0: in-place restyle and table header fill — `departments/marketing/skills/marketing-pageforge-author/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-11-10 packs change (hub-pack, modified) google-docs 2.1.0: in-place restyle and table header fill — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-11-10 packs change (hub-pack, modified) google-slides 1.1.0: Brightwire brand references for the gdrive slides tools — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-11-10 packs change (hub-pack, modified) google-docs 2.1.2: gdrive_doc_apply_brand takes docId — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-11-10 packs change (skill, modified) google-docs 2.2.0: insert a rendered diagram into a Doc — `spoke-base/skills/mermaid/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-11-10 packs change (hub-pack, modified) google-docs 2.2.0: insert a rendered diagram into a Doc — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-11-10 platform change (runbook, modified) fix(azure): first-try hub accepts the operator token — `docs/runbooks/azure-foundation.md` → fold into Runbook index (section 14)
- 2026-11-10 platform change (runbook, modified) fix(azure): first-try hub accepts the operator token — `docs/runbooks/azure-hub-install.md` → fold into Runbook index (section 14)
- 2026-11-10 platform change (runbook, modified) fix(azure): first-try hub accepts the operator token — `docs/runbooks/hub-admin-kit-install.md` → fold into Runbook index (section 14)
- 2026-11-10 platform change (hub-admin-skill, modified) Hand specialist files to Teams, SharePoint, and Office without opening the filesystem — `docs/skills/hub-admin/README.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-11-10 fleet change (hub-config, modified) hub gateway: move SQLite snapshot staging off the state PVC (2026-11-10 outage fix) — `hub/agents-values.yaml` → fold into Who does what (section 2)
- 2026-11-10 fleet change (hub-config, modified) Pin an earlier change artifact-outbox handoff fleet-wide (hub + every active spoke) — `hub/agents-values.yaml` → fold into Who does what (section 2)
- 2026-11-10 fleet change (hub-config, modified) Pin an earlier change artifact-outbox handoff fleet-wide (hub + every active spoke) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-10 platform change (guide, modified) Alarm when a hub agent cannot serve a turn — `docs/operations/fleet-operations-guide.md` → fold into the guide itself
- 2026-11-10 platform change (hub-admin-skill, modified) Alarm when a hub agent cannot serve a turn — `docs/skills/hub-admin/mention-reply/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-11-10 platform change (runbook, modified) Keep partial hub-runner work on timeout and path-scope misses — `docs/runbooks/axle-mcp-hub-runners.md` → fold into Runbook index (section 14)
- 2026-11-10 platform change (hub-admin-skill, modified) Keep partial hub-runner work on timeout and path-scope misses — `docs/skills/hub-admin/repo-edits/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-11-10 platform change (protocol, modified) Keep partial hub-runner work on timeout and path-scope misses — `services/runner/README.md` → fold into Runner tasks (section 5)
- 2026-11-10 platform change (protocol, modified) Keep partial hub-runner work on timeout and path-scope misses — `services/runner/src/llm.mjs` → fold into Runner tasks (section 5)
- 2026-11-10 platform change (protocol, modified) Keep partial hub-runner work on timeout and path-scope misses — `services/runner/src/runner.mjs` → fold into Runner tasks (section 5)
- 2026-11-10 platform change (protocol, modified) Keep partial hub-runner work on timeout and path-scope misses — `services/runner/test/llm.test.mjs` → fold into Runner tasks (section 5)
- 2026-11-10 platform change (protocol, modified) Coding runner parity benchmark, gap analysis, and lint allow-list — `services/runner/README.md` → fold into Runner tasks (section 5)
- 2026-11-10 platform change (protocol, modified) Coding runner parity benchmark, gap analysis, and lint allow-list — `services/runner/src/coder-policy.mjs` → fold into Runner tasks (section 5)
- 2026-11-10 platform change (protocol, modified) Coding runner parity benchmark, gap analysis, and lint allow-list — `services/runner/src/llm.mjs` → fold into Runner tasks (section 5)
- 2026-11-10 platform change (protocol, modified) Coding runner parity benchmark, gap analysis, and lint allow-list — `services/runner/test/coder-policy.test.mjs` → fold into Runner tasks (section 5)
- 2026-11-10 platform change (protocol, modified) Coding runner parity benchmark, gap analysis, and lint allow-list — `services/runner/test/llm.test.mjs` → fold into Runner tasks (section 5)
- 2026-11-10 fleet change (hub-config, modified) Pin gateway dev-307a6b4 fleet-wide: artifact-outbox work-area fix  — `hub/agents-values.yaml` → fold into Who does what (section 2)
- 2026-11-10 platform change (protocol, modified) fix(runner): accept the coding model alias — `services/runner/README.md` → fold into Runner tasks (section 5)
- 2026-11-10 platform change (protocol, modified) fix(runner): accept the coding model alias — `services/runner/src/llm.mjs` → fold into Runner tasks (section 5)
- 2026-11-10 platform change (protocol, modified) fix(runner): accept the coding model alias — `services/runner/test/llm.test.mjs` → fold into Runner tasks (section 5)
- 2026-11-10 fleet change (hub-config, modified) Pin gateway dev-a023f1a fleet-wide: artifact-outbox MCP tool-name fix  — `hub/agents-values.yaml` → fold into Who does what (section 2)
- 2026-11-10 fleet change (hub-config, modified) Add the coding alias and point hub runners at it — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-10 fleet change (hub-config, modified) Pin axle-hub 0.0.0-dev.20261110191255 and enable CA0 database read-only egress — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-10 platform change (protocol, modified) fix(runners): hub cancel, silence notes, and a pre-dispatch path check — `services/control-api/openapi.yaml` → fold into Control API surface (section 4)
- 2026-11-10 packs change (skill, modified) coder-dispatch 1.4.0: update an existing pull request from SCOPE — `spoke-base/skills/coder-dispatch/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-11-10 platform change (protocol, modified) control-api: pulse-link channel, rollback approve, and approveLinks — `services/control-api/openapi.yaml` → fold into Control API surface (section 4)
- 2026-11-10 platform change (protocol, added) Add the runner image to the signed build pipeline — `services/runner/build.yaml` → fold into Runner tasks (section 5)
- 2026-11-10 platform change (protocol, modified) Add the runner image to the signed build pipeline — `services/runner/cloudbuild.yaml` → fold into Runner tasks (section 5)
- 2026-11-10 fleet change (hub-config, modified) Pin gateway dev-b9d1dc4 fleet-wide: Mattermost proxy bypass  — `hub/agents-values.yaml` → fold into Who does what (section 2)
- 2026-11-11 fleet change (hub-config, modified) tenant-a: remove the GKE spoke (migrated to Azure); runbook (GKE retire 3/3) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-11 fleet change (policy, modified) tenant-a: remove the GKE spoke (migrated to Azure); runbook (GKE retire 3/3) — `policies/merge-classes.yaml` → fold into Budgets, model tiers and delegation (section 10)
- 2026-11-11 fleet change (roster, modified) tenant-a: remove the GKE spoke (migrated to Azure); runbook (GKE retire 3/3) — `roster.yaml` → fold into Tenant lifecycle (section 7)
- 2026-11-11 fleet change (hub-config, modified) pin(hub): control-api dev-dd900ee (fail-closed fast-path roster) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-11 platform change (protocol, modified) Fail closed before a pull request when a coding runner cannot run the card's checks. — `services/runner/src/llm.mjs` → fold into Runner tasks (section 5)
- 2026-11-11 platform change (protocol, modified) Fail closed before a pull request when a coding runner cannot run the card's checks. — `services/runner/src/runner.mjs` → fold into Runner tasks (section 5)
- 2026-11-11 platform change (protocol, added) Fail closed before a pull request when a coding runner cannot run the card's checks. — `services/runner/src/verify-commands.mjs` → fold into Runner tasks (section 5)
- 2026-11-11 platform change (protocol, modified) Fail closed before a pull request when a coding runner cannot run the card's checks. — `services/runner/test/llm.test.mjs` → fold into Runner tasks (section 5)
- 2026-11-11 platform change (protocol, added) Fail closed before a pull request when a coding runner cannot run the card's checks. — `services/runner/test/verify-commands.test.mjs` → fold into Runner tasks (section 5)
- 2026-11-11 platform change (runbook, modified) Document how a customer hub admin assistant reports a deployment defect — `docs/runbooks/azure-hub-install.md` → fold into Runbook index (section 14)
- 2026-11-11 platform change (runbook, modified) Document how a customer hub admin assistant reports a deployment defect — `docs/runbooks/hub-admin-kit-install.md` → fold into Runbook index (section 14)
- 2026-11-11 platform change (runbook, modified) Document how a customer hub admin assistant reports a deployment defect — `docs/runbooks/msp-access.md` → fold into Runbook index (section 14)
- 2026-11-11 packs change (hub-pack, modified) Casey, 2026-11-11, #models: he cannot open a Mattermost thread from a root id. Update mattermost-comms so a thread pointer is a clickable permalink. — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-11-11 packs change (skill, modified) Casey, 2026-11-11, #models: he cannot open a Mattermost thread from a root id. Update mattermost-comms so a thread pointer is a clickable permalink. — `spoke-base/skills/mattermost-comms/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-11-12 fleet change (hub-config, modified) Pin Mermaid-in-Docs go-live: mcp-gdrive dev-c7b65b52, brightwire pack 0.1.99, hub pack 0.3.80 — `hub/agents-values.yaml` → fold into Who does what (section 2)
- 2026-11-12 fleet change (hub-config, modified) Pin Mermaid-in-Docs go-live: mcp-gdrive dev-c7b65b52, brightwire pack 0.1.99, hub pack 0.3.80 — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-12 fleet change (hub-config, modified) hub: disable agent heartbeat for brightwire (stuck incident 900eaf95) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-12 platform change (runbook, added) docs: hub admin assistant VM runbook and kit — `docs/runbooks/hub-admin-vm.md` → fold into Runbook index (section 14)
- 2026-11-12 fleet change (hub-config, modified) hub: disable agent heartbeat for hub (stuck incident 7a2476c1) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-12 platform change (runbook, modified) docs: hub admin VM cursor-agent variant and Tenant A template — `docs/runbooks/hub-admin-vm.md` → fold into Runbook index (section 14)
- 2026-11-12 platform change (runbook, modified) docs: cursor-agent mcp.json needs auth.CLIENT_ID, not scopes-only — `docs/runbooks/axle-mcp-oauth.md` → fold into Runbook index (section 14)
- 2026-11-12 platform change (runbook, modified) docs: cursor-agent mcp.json needs auth.CLIENT_ID, not scopes-only — `docs/runbooks/hub-admin-vm.md` → fold into Runbook index (section 14)
- 2026-11-12 platform change (runbook, modified) Add Container Insights cost knobs to the Azure template — `docs/runbooks/azure-foundation.md` → fold into Runbook index (section 14)
- 2026-11-12 platform change (runbook, modified) Add Container Insights cost knobs to the Azure template — `docs/runbooks/azure-hub-install.md` → fold into Runbook index (section 14)
- 2026-11-13 packs change (hub-pack, modified) mattermost-comms 1.9.1: permalink hosts from pack config — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-11-13 packs change (skill, modified) mattermost-comms 1.9.1: permalink hosts from pack config — `spoke-base/skills/mattermost-comms/SKILL.md` → fold into Module and pack lifecycle (sections 8-9)
- 2026-11-13 platform change (runbook, modified) Let every Axle deployment read the repo and file issues — `docs/runbooks/hub-admin-vm.md` → fold into Runbook index (section 14)
- 2026-11-13 platform change (hub-admin-skill, modified) Let every Axle deployment read the repo and file issues — `docs/skills/hub-admin/repo-edits/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-11-13 platform change (protocol, modified) Let every Axle deployment read the repo and file issues — `services/control-api/README.md` → fold into Control API surface (section 4)
- 2026-11-13 platform change (protocol, modified) Let every Axle deployment read the repo and file issues — `services/control-api/openapi.yaml` → fold into Control API surface (section 4)
- 2026-11-13 fleet change (hub-config, modified) Pin hub to Axle release 0.0.0-dev.20261113004046 — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-13 platform change (runbook, modified) Document bare axle repo name and how test issues close — `docs/runbooks/hub-admin-vm.md` → fold into Runbook index (section 14)
- 2026-11-13 platform change (hub-admin-skill, modified) Document bare axle repo name and how test issues close — `docs/skills/hub-admin/repo-edits/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-11-13 platform change (protocol, modified) Document bare axle repo name and how test issues close — `services/control-api/README.md` → fold into Control API surface (section 4)
- 2026-11-13 platform change (protocol, modified) Document bare axle repo name and how test issues close — `services/control-api/openapi.yaml` → fold into Control API surface (section 4)
- 2026-11-13 platform change (runbook, modified) Per-hub pull-request cleanup, with the stale-draft pass — `docs/runbooks/hub-admin-policy.md` → fold into Runbook index (section 14)
- 2026-11-13 platform change (hub-admin-skill, modified) Per-hub pull-request cleanup, with the stale-draft pass — `docs/skills/hub-admin/README.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-11-13 platform change (hub-admin-skill, modified) Per-hub pull-request cleanup, with the stale-draft pass — `docs/skills/hub-admin/pr-cleanup/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-11-13 fleet change (policy, modified) Adopt the stale-draft rule on the existing 1:30 cleanup job — `policies/hub-admin.yaml` → fold into Budgets, model tiers and delegation (section 10)
- 2026-11-13 fleet change (hub-config, modified) Let Brightwire cards brief axle runners on docs and oss — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-13 fleet change (hub-config, modified) Allow the Tenant D fleet App to call the hub for platform repos — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-13 platform change (runbook, modified) Forward customer-edge platform repo calls to the Brightwire hub — `docs/runbooks/hub-admin-kit-install.md` → fold into Runbook index (section 14)
- 2026-11-13 platform change (runbook, modified) Forward customer-edge platform repo calls to the Brightwire hub — `docs/runbooks/hub-admin-vm.md` → fold into Runbook index (section 14)
- 2026-11-13 platform change (hub-admin-skill, modified) Forward customer-edge platform repo calls to the Brightwire hub — `docs/skills/hub-admin/repo-edits/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-11-13 platform change (protocol, modified) Forward customer-edge platform repo calls to the Brightwire hub — `services/control-api/README.md` → fold into Control API surface (section 4)
- 2026-11-13 platform change (protocol, modified) Forward customer-edge platform repo calls to the Brightwire hub — `services/control-api/openapi.yaml` → fold into Control API surface (section 4)
- 2026-11-13 fleet change (hub-config, modified) Turn on the Brightwire stale-draft sweeper — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-13 packs change (hub-pack, modified) cron(hub): remove daily project jobs after scheduled Monday soak — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-11-15 platform change (runbook, modified) Add a daily hub chat database backup (pg_dump to a 365-day retention GCS bucket) to the a… — `docs/runbooks/chat-module.md` → fold into Runbook index (section 14)
- 2026-11-15 fleet change (hub-config, modified) hub: allow axle runners services/memory-archive (hub chat archive CA2) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-17 fleet change (hub-config, modified) Authorize EM01 mail-inbound runner path with Casey decision audit trail — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-17 fleet change (hub-config, modified) pin(hub): mcp-akaunting 0.4.4 / an earlier change (stop invoice create storing 2x the line sum) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-17 platform change (runbook, added) docs: add accounting specialist opt-in runbook — `docs/runbooks/accounting-specialist.md` → fold into Runbook index (section 14)
- 2026-11-17 platform change (runbook, added) Add the central Azure small cost profile — `docs/runbooks/azure-cost-standard.md` → fold into Runbook index (section 14)
- 2026-11-17 platform change (runbook, modified) Add the central Azure small cost profile — `docs/runbooks/azure-foundation.md` → fold into Runbook index (section 14)
- 2026-11-17 platform change (runbook, modified) Add the central Azure small cost profile — `docs/runbooks/azure-hub-install.md` → fold into Runbook index (section 14)
- 2026-11-17 platform change (guide, modified) Amend the Fleet Operations Guide (docs/operations/fleet-operations-guide.md) from the Con… — `docs/operations/fleet-operations-guide.md` → fold into the guide itself
- 2026-11-17 platform change (runbook, modified) Schedule the hub-chat exporter and file its output into the hub MemPalace through the gat… — `docs/runbooks/agent-memory.md` → fold into Runbook index (section 14)
- 2026-11-17 platform change (guide, modified) guide: 2026-11-16 — append 2 practice-change lines to the Fleet Operations Guide change l… — `docs/operations/fleet-operations-guide.md` → fold into the guide itself
- 2026-11-17 platform change (protocol, modified) Class: b — human (Casey) merges. Re-run of dispatch 1 (original runner 1a2b8ef1 timed out… — `services/control-api/README.md` → fold into Control API surface (section 4)
- 2026-11-17 platform change (protocol, modified) Class: b — human (Casey) merges. Re-run of dispatch 1 (original runner 1a2b8ef1 timed out… — `services/control-api/openapi.yaml` → fold into Control API surface (section 4)
- 2026-11-17 platform change (guide, modified) guide: 2026-11-13 — 21 practice lines from the 2026-11-12..13 window (19 merged PRs); ope… — `docs/operations/fleet-operations-guide.md` → fold into the guide itself
- 2026-11-17 fleet change (hub-config, modified) hub: tenant-d actorPassthrough (P10) — HOLD until the tenant-c canary pas… — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-17 fleet change (hub-config, modified) hub: tenant-c actorPassthrough (P10 canary) — HOLD until pack 0.2.55 soaks — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-17 platform change (runbook, modified) Configure generated hubs so Axle MCP reads need no hand edits — `docs/runbooks/axle-mcp-hub-planka.md` → fold into Runbook index (section 14)
- 2026-11-17 platform change (runbook, modified) Configure generated hubs so Axle MCP reads need no hand edits — `docs/runbooks/azure-hub-install.md` → fold into Runbook index (section 14)
- 2026-11-17 platform change (runbook, modified) Configure generated hubs so Axle MCP reads need no hand edits — `docs/runbooks/hub-admin-vm.md` → fold into Runbook index (section 14)
- 2026-11-17 fleet change (hub-config, modified) pins(hub): pack 0.3.87 (hub project-loop: drop daily gateway crons, Monday housekeeping) — `hub/agents-values.yaml` → fold into Who does what (section 2)
- 2026-11-17 platform change (protocol, modified) Seed a customer install as a Planka board from one manifest — `services/control-api/openapi.yaml` → fold into Control API surface (section 4)
- 2026-11-18 platform change (guide, modified) fix(crons): converge specialist declarations after startup and edits — `docs/operations/fleet-operations-guide.md` → fold into the guide itself
- 2026-11-18 fleet change (hub-config, modified) ci: pin specialist seat-read API repair — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-18 platform change (runbook, modified) fix(specialists): preserve scoped reads and observe verification tools — `docs/runbooks/specialist-planka-seats.md` → fold into Runbook index (section 14)
- 2026-11-18 fleet change (hub-config, modified) ci: pin canonical cron conformance API — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-18 fleet change (hub-config, modified) ci: enable scoped Books-board identity prerequisites — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-18 platform change (runbook, added) feat(akaunting): add opt-in synthetic company bootstrap job — `docs/runbooks/akaunting-synthetic-bootstrap.md` → fold into Runbook index (section 14)
- 2026-11-18 platform change (guide, modified) guide: 2026-11-18 — 19 practice lines from the 2026-11-17..18 window — `docs/operations/fleet-operations-guide.md` → fold into the guide itself
- 2026-11-20 fleet change (hub-config, modified) Enable verified controller question delivery for the 24/7 driver — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-20 fleet change (policy, modified) Enable verified controller question delivery for the 24/7 driver — `policies/hub-admin.yaml` → fold into Budgets, model tiers and delegation (section 10)
- 2026-11-20 platform change (runbook, modified) Deliver and verify one outstanding driver question per card — `docs/runbooks/project-driver.md` → fold into Runbook index (section 14)
- 2026-11-20 platform change (runbook, modified) Apply explicit driver policy before ordinary follow-up limits — `docs/runbooks/project-driver.md` → fold into Runbook index (section 14)
- 2026-11-20 fleet change (policy, modified) Make the driver's 24/7 per-card authority explicit — `policies/hub-admin.yaml` → fold into Budgets, model tiers and delegation (section 10)
- 2026-11-20 fleet change (policy, modified) Record independent EC ownership in project-driver exclusion policy — `policies/hub-admin.yaml` → fold into Budgets, model tiers and delegation (section 10)
- 2026-11-20 fleet change (hub-config, modified) Pin project-driver stale-card outcome verification — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-20 platform change (runbook, modified) Require stale-card outcomes before project-driver completion — `docs/runbooks/project-driver.md` → fold into Runbook index (section 14)
- 2026-11-20 fleet change (hub-config, modified) Pin project-driver complete card accounting guard — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-20 platform change (runbook, modified) Require complete card accounting before project-driver completion — `docs/runbooks/project-driver.md` → fold into Runbook index (section 14)
- 2026-11-20 fleet change (hub-config, modified) Pin project driver provenance fix for real card advancement — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-20 platform change (runbook, modified) Fix live driver provenance refusals and incomplete card coverage — `docs/runbooks/project-driver.md` → fold into Runbook index (section 14)
- 2026-11-20 fleet change (hub-config, modified) Activate 24/7 project driver and pin hub 0.3.88 — `hub/agents-values.yaml` → fold into Who does what (section 2)
- 2026-11-20 fleet change (policy, modified) Activate 24/7 project driver and pin hub 0.3.88 — `policies/hub-admin.yaml` → fold into Budgets, model tiers and delegation (section 10)
- 2026-11-20 platform change (protocol, modified) Route coding-runner turns through the hub gateway subscription — `services/control-api/openapi.yaml` → fold into Control API surface (section 4)
- 2026-11-20 platform change (runbook, added) Drive hub projects every 15 minutes with cross-responder evidence — `docs/runbooks/project-driver.md` → fold into Runbook index (section 14)
- 2026-11-20 platform change (hub-admin-skill, modified) Drive hub projects every 15 minutes with cross-responder evidence — `docs/skills/hub-admin/mention-reply/SKILL.md` → fold into Hub-admin skills (docs/skills/hub-admin)
- 2026-11-20 packs change (hub-pack, modified) Prepare hub 0.3.88 for continuous project driver — `hub/pack.yaml` → fold into Who does what (section 2)
- 2026-11-20 packs change (hub-skill, modified) Prepare hub 0.3.88 for continuous project driver — `hub/skills/hub-operating-reference/SKILL.md` → fold into Who does what (section 2)
- 2026-11-19 fleet change (hub-config, modified) Pin hub mcp-gdrive to dev-e585bc1  — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-19 fleet change (hub-config, modified) Authorize CC7 hub-admin docs runner path (routines + templates) — `hub/values.yaml` → fold into Who does what (section 2)
- 2026-11-19 platform change (runbook, modified) Close hub threads with opt-in card follow-ups and a waiting digest — `docs/runbooks/mattermost-mention-router.md` → fold into Runbook index (section 14)
