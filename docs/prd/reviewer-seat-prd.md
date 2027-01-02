# Reviewer Seat PRD: the review harness lives in OpenClaw

| Field | Value |
|---|---|
| Product | Axle: standard agent seats and the PR/plan review workflow |
| Status | v0.3, 2026-09-22: P0 research done (findings in `docs/plan/reviewer-seat-plan.md` section 1), P1 in progress on the canary |
| Date | 2026-09-22 |
| Author | Claude (Fable 5.1) with Casey Brightwire |
| Amends | ADR-006 (merge authority, review roles), `docs/prd/spoke-project-workflow-prd.md` C5 and 5.8, Axle Platform PRD 9.2 (Governance), hub pack `governance` persona |
| Companion | `docs/operations/fleet-operations-guide.md` sections 1, 6; `docs/runbooks/hub-agents.md`; `agent-packs` spoke-base and hub packs |

---

## 1. Purpose and problem

Casey found that the hub agents treat "Gabriela" as the colleague who approves their PRs, while the
OpenClaw agent Gabriela — Governance is charted to never approve anything. Both are right, because
two different things carry the name:

1. **Gabriela the OpenClaw agent** (`governance`, hub gateway): a real seat with a Control API token,
   a Mattermost account, seeded SOUL/AGENTS/IDENTITY, skills and memory. Her SOUL says "no approving
   requests of any kind".
2. **"Gabriela" the Control API reviewer**: `services/control-api/src/reviews.js` fetches the PR diff,
   sends it with a hard-coded system prompt to the LiteLLM alias `reviewer` (Gemini 2.5 Pro), parses
   a JSON verdict, posts it as GitHub App `axle-reviewer[bot]`, and stamps the audit actor
   `hub-agent:governance` with display name `Gabriela — Governance`. Both strings are env vars
   (`REVIEWER_PERSONA`, `REVIEWER_DISPLAY`, fleet `hub/values.yaml` `controlApi.reviewer`). No
   gateway turn runs; no SOUL, skill or memory is involved.

The label is what misleads Carlos. Underneath it, the platform has a harness that lives outside
OpenClaw (a prompt and a model call inside a service), which contradicts the platform rule that
personas and harnesses are gateway concerns managed through packs.

Three related gaps make the fix bigger than a rename:

- **Agent-to-agent is switched off on every gateway.** `charts/axle-spoke/templates/configmaps.yaml`
  hard-codes `tools.agentToAgent.enabled: false` and `sessions.visibility: self` with no values knob.
  The hub gateway runs the same chart. The hub pack grants Carlos `sessions_send`, and the
  `agent-collab` skill teaches it, but the gateway refuses peer sends. Carlos cannot hand a review
  to Gabriela today.
- **spoke-base ships one seat.** The only persona is `default` ("Assistant", role admin, write
  allowed), so a new spoke has no reviewer and no implementer identity. The spoke project workflow
  already requires a critic on a different model family who never implements (`critical-review`),
  and the fleet designates the tenant reviewer ad hoc per tenant (`spokes/example/values.yaml`
  `reviewer: pedro-product`; canary uses `main` as both scribe and reviewer, a known defect).
- **The hub pack contradicts itself.** `pack.yaml` gives Gabriela `role: reviewer`; her SOUL forbids
  approving; the Fleet Operations Guide lists a `reviews:post` scope her token does not carry.

What already works and is kept: tenant PR reviews on spokes are decided by an OpenClaw persona
through `POST /api/tenants/{slug}/reviews/{id}/decision` with the `critical-review` skill; the Control
API records every review, proxies the diff, posts through the reviewer GitHub App, and auto-merges
approved routine paths (`wiki/**` on the docs repo; tenant routine content paths). The `run-turn`
directive exists in the Control API and the sidecar (bounded `openclaw agent` turn with timeout,
model and tool allowlist).

## 2. Decisions (Casey, 2026-09-22)

| ID | Decision |
|---|---|
| D1 | **Every harness and persona lives in OpenClaw**, defined by a pack and run by a gateway. No service holds a prompt that acts as a persona. The Control API's built-in LiteLLM reviewer is removed, not kept as a fallback. |
| D2 | **The Control API is the broker, record and merger**, never the reviewer: it records reviews, wakes the reviewing agent, proxies the diff, posts the verdict under the reviewer GitHub identity, and merges when the rules below are met. |
| D3 | **The reviewer is a standard OpenClaw seat** (`reviewer`) shipped by spoke-base for every gateway, hub and spoke alike. It reviews PRs and plans according to the spoke project workflow (`critical-review` in code, plan and prd modes). Spokes may add many more personas; the reviewer is part of the floor. |
| D4 | **Standard triad on every gateway**: `main` (chief of staff, delegator, the human front door), `engineering` (owns the ticket-to-PR loop through coding runners; never reviews its own work), `reviewer` (never implements). Display names are tenant placeholders; ids are stable. |
| D5 | **Humans do not author PRs and do not merge PRs.** Humans work in chat, Threads and Planka. The human approval is a Planka card gate (`Human Review` list, `human-gate` skill); the Control API merges once the gate is satisfied. This amends ADR-006 (3) and (4). |
| D6 | **Hub reorganization is deferred.** Sonya becomes a backplane seat with a narrow charter later (tickets, fleet health); the engineering seat's detailed hub charter and any merging of specialist seats are a follow-up PRD. This PRD ships the generic reviewer workflow and the seat definitions only. |
| D7 | **Gabriela becomes the `reviewer` seat on the hub**, with the governance charter (audit posture, policy PRs) folded in: audit and review are one job, the second pair of eyes. The rename happens now, while the hub agents are one day old. |

## 3. Target design

### 3.1 Three planes, each with one job

| Plane | Job | Transport | Owner |
|---|---|---|---|
| Coordination inside one gateway | Delegation, hand-offs, replies between seats | OpenClaw `sessions_send` to `agent:<id>:main` (sync, reply as tool result); card dispatch for task sub-agents (`sessions_spawn` remains only for a channel-post spawn with no task brief) | Gateway config from the pack roster (3.6) |
| Events from outside the gateway | A runner PR exists, a tenant request arrived, a human decided on a card, a stall fired | Control API record plus one bounded `run-turn` directive to the owning seat through the sidecar | Control API (3.3) |
| State and visibility | Project state, verdicts, human gates, summaries for humans | Planka cards (`## REPORT`, `## REVIEW`, `## DECISION` comments, lists) and chat posts | `board-conventions`; never a wake transport |

The `agent-collab` and `critical-review` skills already state this. The change is that the
mechanisms finally match the doctrine.

### 3.2 The reviewer seat

| Aspect | Specification |
|---|---|
| Id, role, surface | `reviewer`, `role: reviewer`, `surface: backplane` (no chat account; reached by `sessions_send`, `run-turn` and crons) |
| Charter | Review PRs opened by coding runners (code mode), implementation plans (plan mode) and PRDs (prd mode) with `critical-review`; QA verification on R1/R2 cards; on the hub additionally the governance charter (audit stream, posture report, policy PRs by runner). Never implements, never edits what it reviews, never reviews an artefact it authored, never merges, never approves tenant `policy` requests. |
| Model | `model.primary` pinned to the pack's review lane, which the platform sets to the **second model family** (today the LiteLLM alias `reviewer`). The lane is enforced by the pack, not chosen per turn. |
| Tools | allow: `sessions_send`, `sessions_list`, `memory`, `cron`, `control-api/*` (reviews, runners read, repos read, audit on the hub), `planka/*` read plus `planka_create_comment`, `planka_move_card`, `planka_set_checklist_item`, `planka_update_card`; deny: `exec`, `process`, `browser`, `gateway`, `message`, `sessions_spawn`; tiers: read allow, write deny, destructive deny, financial deny, identity deny, exec deny |
| Control API scopes | spoke: tenant token routes for reviews and runners (existing); hub: `reviews:post`, `runners:read`, `repos:read`, `audit:read`, `policy:propose`, `runners:create` (policy PRs only), `fleet:read`, `cost:read` |
| Skills | `critical-review`, `board-conventions`, `human-gate`, `agent-collab`, `session-concurrency-guardrails`, `github-link-hygiene`; hub adds `agent-security-hardening`, `agentops` |
| Memory | Own workspace: review checklists per repository, recurring defect patterns, kickback history; no tenant content on the hub |
| Verdict shape | `## REVIEW approve | changes | escalate [reason tag]` (from `critical-review`), posted on the card and mirrored into the PR review body by the Control API |

### 3.3 PR review lifecycle

```
runner PR opened
  -> Control API: review.requested (record: repo, pr, files, routine, card, author persona)
  -> Control API: run-turn to the gateway that owns the runner (hub or tenant), agent=reviewer,
     rule=REVIEW_REQUESTED, correlation=review id, session agent:reviewer:review:<id8>,
     message = review id, PR url, card url, routine yes/no, the acceptance criteria from the card
  -> reviewer: GET /api/reviews/{id}/diff (or tenant route), critical-review code mode,
     opens the card evidence, POST /api/reviews/{id}/decision {event, body}
  -> Control API posts the review as axle-reviewer[bot] (approve / request_changes / comment)
     and records verdict, actor hub-agent:reviewer or tenant:<slug>:reviewer
  -> outcome by verdict and path class (3.4)
```

Rules that hold at every step:

- **The wake is one bounded turn.** Timeout, model lane and tool allowlist come from the directive
  (existing `run-turn` bounds); a review that does not finish in the turn is left `pending` and the
  hourly sweep re-issues at most twice, then escalates to `Human Review`.
- **No self-review.** The Control API refuses a decision whose actor equals the runner's requester
  persona (400), and refuses a hub persona on a tenant review (existing 403).
- **Independence of model family** is a pack property; the Control API records the model reported
  by the gateway in the review row for audit.
- **Kickbacks route to the author.** `changes` moves the card back to `In Progress`; the card owner
  (engineering seat or department persona) re-briefs the runner. Two kickbacks, then `escalate`.
- **Routine and non-routine are unchanged classes**: hub routine `docs/**`, `spokes/*/values.yaml`,
  `spokes/*/modules.yaml`, `versions.yaml`; tenant routine `wiki/**`, `datasets/**`, `dashboards/**`,
  `content/**`, `site/**` where enabled; core paths as ADR-006 (3).

### 3.4 Merge authority: the Planka gate replaces the human merge

| Path class | Reviewer verdict | Human gate | Merge |
|---|---|---|---|
| Routine | `approve` | none | Control API squash-merges after the head commit's checks pass; audit `review.merged` (exists for wiki and tenant routine paths; extended to hub routine paths) |
| Non-routine, non-core | `approve` | Card moves to `Human Review` with a `## DECISION needed` comment (human-gate): PR link, verdict, blast radius, cost so far, one Threads/Mattermost mention of the named human | A human answers on the card (`## DECISION approve` comment or list move by a human Planka identity). The Control API verifies the identity is human (not a persona identity), records `review.human-approved {identity, cardId, commentId}`, merges after checks, audit `review.merged` |
| Core paths (ADR-006 (3)) | any | Same card gate, and the reviewer verdict may not be `approve` (recorded as `comment`) | Same as above; the human's card decision is the approval of record |
| Any | `changes` | none | No merge; card back to `In Progress` |
| Any | `escalate` | `Human Review` | Human decides on the card: approve (merge as above), reject (Control API closes the PR, `review.rejected`), or comment |

Consequences recorded in ADR-006 (amendment in this PRD's rollout):

- "Nothing merges itself" becomes "nothing merges without a recorded reviewer verdict, green
  checks and, off the routine paths, a recorded human decision on the card". Humans keep the
  decision; they stop clicking the merge button.
- Branch protection on fleet, platform, packs and docs repos: require one approving review
  (`axle-reviewer[bot]` counts) and the CI checks; the fleet App merges (it may merge its own PR;
  GitHub only forbids approving one's own PR). Core paths keep the CODEOWNERS or ruleset that
  requires the human-gate record: the Control API refuses to merge a core-path PR without a
  `review.human-approved` row.
- Rollback stays a revert PR, which takes the same path.

### 3.5 Plan and PRD review

Unchanged from the spoke project workflow PRD, made concrete: the `reviewer` seat is the default
critic for phase 4 (PRD, then plan) and the QA reviewer for phase 7 on every board unless the EPIC
names another persona. The wake is the existing fastpath (`MENTION`, `REPORT` on the card).
Plan approval sets `plan_lock_at`; PRD or plan documents that live in a repository (hub
`docs/plan/**`, `docs/prd/**`; tenant `docs/projects/<slug>/`) go through 3.3 and 3.4 as routine
docs paths, so a plan is merged by the Control API after the reviewer's approve.

### 3.6 Gateway agent-to-agent from the pack roster

`axle-spoke` gains a values knob rendered from the pack roster:

```yaml
agents:
  agentToAgent:
    enabled: true            # default true once the pack has more than one persona
    allow: [main, engineering, reviewer, ...]   # rendered from the pack personas by compose-config
  sessionsVisibility: all    # peers discover each other with sessions_list
```

Rules: the allowlist is the pack roster and nothing else (a tenant cannot add ids outside its
pack); the per-persona `tools.deny` still applies on the receiving side, so a compromised seat
cannot make the reviewer run tools it does not hold; single-persona gateways keep the current
defaults. Prompt-injection posture for peer messages follows `agent-security-hardening`.

### 3.7 Engineering seat (definition only; charter details are follow-up)

| Aspect | Specification |
|---|---|
| Id, role, surface | `engineering`, `role: specialist`, `surface: backplane` |
| Charter | Owns the ticket-to-PR loop: reads the repository through `repos:read`, writes the runner brief from the card (`coder-dispatch`), watches the runner, reads the reviewer's verdict, re-briefs on kickbacks, keeps engineering memory (repo conventions, runner failure patterns). Never reviews, never merges, no exec. On the hub: code and config changes in `axle`, `agent-packs`, hub charts. |
| Tools and scopes | `control-api/*` (`runners:create`, `runners:read`, `repos:read`, `reviews:read`), `planka/*` card read and comment, `sessions_send`, `memory`; deny exec, process, browser, gateway, message |
| Model | Plan lane for briefs; budget lane for status |

Specialists on the hub keep briefing runners for routine configuration in their own domain (pins,
policy files, docs); code changes are handed to `engineering` by `sessions_send` with a card.

### 3.8 Chief of staff

`main` keeps its id and the fronted surface. Title changes to Chief of Staff on the hub (display
name `Carlos — Chief of Staff`). It delegates by `sessions_send` with a card reference, holds the
architecture and workflow context, approves within delegation bounds, and never reviews its own
team's PRs or briefs runners for code.

### 3.9 Removal of the built-in reviewer

Removed from `services/control-api`: `autoReview`, `callLlm`, `SYSTEM_PROMPT`, `WIKI_PROMPT`,
config `reviews.auto`, `reviews.model`, `reviews.persona`, `reviews.display`, `reviews.llmProxyUrl`,
`reviews.llmKey`; env `REVIEWER_AUTO`, `REVIEWER_LLM_KEY`, `REVIEWER_MODEL`, `REVIEWER_PERSONA`,
`REVIEWER_DISPLAY`; chart values `controlApi.reviewer.{model,persona,displayName}` and the
`REVIEWER_LLM_KEY` ExternalSecret; the LiteLLM key alias `reviewer` as a Control API credential (the
alias stays as the review model lane for gateways). Kept: the review record, diff proxy, decision
route, reviewer GitHub App posting, auto-merge, tenant routes. The review body header becomes
`**Reviewer:** <display from the decision> (<gateway> persona <id>) · model <reported by the gateway>`.

## 4. Requirements

| ID | Requirement | Enforced by |
|---|---|---|
| R1 | No LLM call is made by the Control API on behalf of a persona; every review verdict originates from a gateway turn and arrives through the decision route | Code removal (3.9); test asserting no `llm-proxy` egress from the Control API for reviews; NetworkPolicy egress for the Control API excludes `llm-proxy` |
| R2 | Every `review.requested` triggers exactly one `run-turn` to the reviewer seat of the owning gateway within 60 s, with the review id as correlation; re-issued by the sweep at most twice | Control API `reviews.js` + `directives.js` rule `REVIEW_REQUESTED`; sweep rule `REVIEW_WAIT` |
| R3 | `run-turn` accepts a review correlation without a card (`params.reviewId`, `cardId` optional) and validates `params.agent` against the gateway's pack roster | `validateRunTurnParams`; sidecar handler; roster from `agents.local.json5` |
| R4 | The decision route refuses self-review (actor equals runner requester) and, on tenant reviews, any hub persona | `reviews.decide` |
| R5 | Merge happens only when: reviewer `approve` recorded, head checks green, and (routine path or `review.human-approved` present); core paths always need the human row | `automerge.js`, `reviews.js`; unit tests per class |
| R6 | A human decision is recognised only from a Planka identity that is not a persona identity; the identity, card and comment ids are recorded | Control API Planka webhook/receiver (exists for fastpath) + identity table of persona Planka users |
| R7 | The Control API can close a PR on `## DECISION reject` (`review.rejected`) | GitHub client `closePullRequest` |
| R8 | spoke-base ships personas `main`, `engineering`, `reviewer` with the tiers in 3.2 and 3.7; `default` is renamed to `main` semantics (the seeded `agents.entries.main` already exists) with placeholders for display names | `agent-packs/spoke-base/pack.yaml`, templates, `validate-pack.py` rule: a pack with runners enabled must carry a `role: reviewer` persona |
| R9 | The hub pack inherits `engineering` and `reviewer` from spoke-base and maps Gabriela onto `reviewer` (SOUL, AGENTS, IDENTITY, memory seeds); `governance` is removed; `main` title becomes Chief of Staff | `agent-packs/hub/pack.yaml` 0.2.0; `inherit.personas: [engineering, reviewer]` |
| R10 | The reviewer persona's `model.primary` is the review lane; `compose-pack.sh` refuses a reviewer whose lane equals the default lane's family | Pack tooling; fixture |
| R11 | `axle-spoke` renders `tools.agentToAgent` and `sessions.visibility` from values derived from the pack roster (3.6); default on for multi-persona packs | Chart template + test; compose-config writes the allowlist |
| R12 | Hub and tenant gateways expose the `openclaw` CLI to the sidecar for `run-turn` (shared binary or gateway RPC path) | Chart: shared volume or image change; P0 finding decides |
| R13 | ADR-006 amended: roles table (implementer, reviewer, chief of staff), merge authority (3.4), stage gates reworded from "human merges" to "human decides on the card" | Docs PR; CI docs-present check |
| R14 | Fleet Operations Guide sections 1, 6 and the hub-agents runbook describe the new flow; the product wiki page "hub agents and governance" updated in the same cycle | Runner PRs; wiki upkeep |
| R15 | Per-tenant `reviewer:` designation in fleet values is removed; the reviewer is the pack seat; canary and brightwire migrate | Fleet PRs; chart drops the key |
| R16 | Audit events: `review.requested`, `review.wake`, `review.posted`, `review.human-approved`, `review.rejected`, `review.merged`, `review.failed`; the daily digest lists reviews by seat | Control API; digest |

## 5. Non-goals

- Reorganizing the hub specialists (Sonya's charter, merging Diego/Miguel/Mateo seats): follow-up PRD.
- LLM-driven runner tasks (Stage 3 in ADR-006): unchanged.
- A general Planka approval system beyond the review gate: the `Human Review` list and `human-gate`
  skill as already specified in the spoke project workflow PRD.
- Cross-gateway `sessions_send`: hub to spoke stays a Control API broker (agent-collab B).

## 6. Rollout

Every implementation plan starts with a P0 research phase; the plan is updated with its findings
before cards are cut (spoke project workflow decisions, 2026-09-21).

### P0 Research (findings update this PRD and the plan)

| # | Question | Where to look |
|---|---|---|
| P0.1 | Does the sidecar container reach an `openclaw` binary, or does `run-turn` need the gateway RPC path? The sidecar handler rejects when `AXLE_OPENCLAW_BIN` is unreachable | `services/sidecar/src/handlers.js` `runTurn`, `charts/axle-spoke/templates` sidecar container, hub gateway pod spec |
| P0.2 | Exact OpenClaw 2026.9.x config keys for `tools.agentToAgent.allow` and `tools.sessions.visibility`, and whether a hybrid reload applies them without a restart | OpenClaw docs for the pinned version; `services/sidecar/src/overlay.js` reload notes |
| P0.3 | GitHub App permissions needed for the fleet App to merge and close PRs on all four hub repos and the tenant content repos; ruleset changes for "1 approving review + checks" with `axle-reviewer[bot]` counted | Org settings; `docs/runbooks/hub-agents.md` 1 |
| P0.4 | How the Control API distinguishes human Planka identities from persona identities today (fastpath `HUMAN_COMMENT` rule) and whether the hub Planka at `boards.axle.example.com` is available for hub review gates or canary Planka stays interim | `services/control-api/src/fastpath.js`, `docs/plan/hub-pulse-plan.md` H01 |
| P0.5 | Migration steps for renaming `governance` to `reviewer` on the live hub: Mattermost account removal (backplane), token rotation (`CONTROL_API_TOKEN_REVIEWER`), workspace and memory directory move, `agents.local.json5` overlay edit through `apply-overlay-patch` | `fleet hub/agents-values.yaml`, `services/sidecar/src/overlay.js` (roster rule), agent-memory runbook |
| P0.6 | Which live spokes have `reviewer:` in fleet values and which department persona is currently the board critic, so the seat cutover does not orphan open QA cards | fleet `spokes/*/values.yaml`, live boards |
| P0.7 | Review volume and cost baseline: reviews per day on hub and tenants over the last 7 days, LiteLLM `reviewer` key spend, to size the run cost | Control API `GET /api/reviews`, LiteLLM spend by alias |

### Phases

| Phase | Deliverable | Repos |
|---|---|---|
| P1 Seats and gateway | spoke-base 0.2.0 with the triad; hub pack 0.2.0 (Gabriela = `reviewer`, Chief of Staff title); chart knob for agent-to-agent from the roster (R8 to R11); canary first | agent-packs, axle (chart), fleet (pins) |
| P2 Wake and decide | `REVIEW_REQUESTED` run-turn, optional card, sweep re-issue; self-review refusal; review body from the decision; removal of the LiteLLM reviewer (R1 to R4, R9) | axle (control-api, sidecar), fleet (hub values) |
| P3 Merge by gate | Human-approved row from Planka, merge rules per class, close on reject, branch protection changes (R5 to R7) | axle, GitHub org settings (human step), fleet |
| P4 Hub cutover | Gabriela reviews the first runner PR end to end as an OpenClaw turn; `axle-reviewer[bot]` approval; Control API merge of a routine docs PR; one non-routine PR through the card gate | live hub |
| P5 Spokes | canary then brightwire: reviewer seat replaces `reviewer:` values; first wiki upkeep and site PRs reviewed by the seat (R15) | fleet, live spokes |
| P6 Doctrine | ADR-006 amendment, guide, runbook, wiki page, `agent-collab` and `hub-delegation-router` skill text (R13, R14) | axle, agent-packs, axle-docs |

### Definition of done

- A runner PR on the hub and on a spoke is reviewed by the `reviewer` seat as a gateway turn
  (`review.wake` then `review.posted` with `actor` a persona of that gateway), with no Control API LLM call.
- A routine PR merges without a human; a non-routine PR merges only after a human `## DECISION approve`
  on the card, recorded with the human's Planka identity; a core-path PR cannot merge without that row.
- Carlos delegates to Gabriela by `sessions_send` on the live hub and receives her reply as a tool result.
- The hub pack contains no `governance` id; the guide, runbook and wiki page describe the seat.
- Canary and brightwire have no `reviewer:` designation in fleet values and their boards show
  `## REVIEW` comments by the reviewer seat.

## 7. Cost estimate

Development, from measured card costs on the platform boards (5 to 25 USD per card, coder-hours
are not the unit):

| Phase | Cards (est.) | Dev cost USD (est.) |
|---|---|---|
| P0 | 3 | 30 to 60 |
| P1 | 6 | 60 to 150 |
| P2 | 6 | 60 to 150 |
| P3 | 5 | 50 to 125 |
| P4, P5 | 4 | 40 to 100 |
| P6 | 3 | 30 to 60 |
| Total | 27 | 270 to 645; cap 1.5 x estimate |

Monthly run cost of the deliverable, to be replaced by the P0.7 baseline:

| Item | Assumption | USD / month (est.) |
|---|---|---|
| Reviewer turns | 30 reviews/day fleet-wide, one bounded turn each on the review lane, 0.10 to 0.40 USD per turn | 90 to 360 |
| Sweep re-issues and human-gate turns | 10% of reviews | 10 to 40 |
| Removed | LiteLLM `reviewer` key held by the Control API (50 USD / 30 d budget today) | -50 |

## 8. Risks

| Risk | Mitigation |
|---|---|
| Peer sends let one compromised seat instruct another | Roster-only allowlist; receiving seat's tool denies still apply; `agent-security-hardening` on peer messages; audit `sessions_send` through the governed gateway |
| A gateway outage stalls all reviews (no fallback reviewer) | Reviews stay `pending` and visible; sweep re-issues; `Human Review` escalation after two misses; Casey accepted this trade for D1 |
| Reviewer and implementer end up on the same model family after a model catalogue change | Pack-time check (R10) and a nightly fleet-health signal comparing lanes |
| The human gate is mistaken for a mid-loop approval and stalls projects | Gate only on non-routine or core paths and D2 conditions; the card carries options and a recommendation; reminder cadence from `human-gate` |
| Renaming `governance` breaks live sessions and memory | P0.5 runbook, done with `apply-overlay-patch` and a parked-session note; hub is one day old |
| Merging by the fleet App on hub repos widens the App's power | Merge only from the Control API code path with the audit row; branch protection still requires the reviewer App's approval and green checks; core paths need the human row |

## 9. Open questions for Casey (resolved 2026-09-22: defaults accepted)

| # | Question | Decision |
|---|---|---|
| O1 | Should the reviewer seat on spokes also hold the plan-critic role by default, or may a department pack name another critic per archetype? | Default critic is `reviewer`; the EPIC may name another persona on a different model family |
| O2 | Is a non-routine but non-core PR gate acceptable at one named human per gateway (tenant admin), or per department lead? | One named human per gateway, configurable in the overlay |
| O3 | Do hub review gates use the hub Planka (`boards.axle.example.com`) once H01 lands, with canary Planka interim? | Yes; interim canary |

## 9a. P0 outcome (2026-09-22)

The seven P0 questions and two new ones (review model lane on spokes; spoke-base persona id vs
roster id) are answered in `docs/plan/reviewer-seat-plan.md` section 1. Three findings change the
design: the sidecar cannot run `run-turn` today (no CLI in its image; card RS20 adds it), human
Planka identities need a positive registry before a card comment can authorise a merge (R6, card
RS31), and `agent-packs` main is unprotected (Casey item). Requirement R12 is met by an init-container
copy of the gateway's CLI tree rather than an image change; R10 pins the review lane to
`litellm/gemini-2.5-pro`, which the tenant model allowlist already permits.

## 10. Sources

- `services/control-api/src/reviews.js`, `config.js`, `directives.js`, `fastpath.js`, `sweep.js`, `reporting.js`, `automerge.js` (main at 8caa4f3)
- `services/sidecar/src/handlers.js` (`runTurn`), `directives.js` (MANIFEST)
- `charts/axle-spoke/templates/configmaps.yaml` line 63 (agent-to-agent disabled)
- `agent-packs` main: `spoke-base/pack.yaml` (single `default` persona), `hub/pack.yaml` 0.1.6 (`governance`, `role: reviewer`), `spoke-base/skills/{critical-review,agent-collab,coder-dispatch,card-execute,board-conventions,human-gate}`
- fleet main: `hub/values.yaml` `controlApi.reviewer`, `hub/agents-values.yaml` (governance account and token), `spokes/example/values.yaml` `reviewer: pedro-product`
- `docs/adr/ADR-006-operating-model.md` (stages, hard limits, tenant-routine footnote), `docs/operations/fleet-operations-guide.md` 1 and 6, `docs/runbooks/hub-agents.md`
- `docs/prd/spoke-project-workflow-prd.md` (decisions D1 to D6, sections 4, 5, 8; O4/O6)
- `docs/status/2026-09-21-overnight-run.md` (reviewer identity finding, 15:00 and 15:40 entries; run-turn), `docs/status/2026-09-22-*.md`

## 11. Changelog

| Version | Date | Change |
|---|---|---|
| v0.1 | 2026-09-22 | First draft from the Gabriela review-role investigation and Casey's decisions D1 to D7 |
| v0.2 | 2026-09-22 | Casey accepted the defaults for O1 to O3; status set for hand-off to the hub team |
| v0.3 | 2026-09-22 | P0 findings recorded (plan section 1); R10 and R12 made concrete; P1 started |
