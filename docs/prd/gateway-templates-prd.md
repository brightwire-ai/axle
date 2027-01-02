# Gateway templates PRD: one fronted chief of staff, backplane seats, and the harness tiers

| Field | Value |
|---|---|
| Product | The standard agent roster and OpenClaw configuration of an Axle gateway: a hub template and a spoke template, the delegation tiers every persona follows, governed activation of specialist seats, and the rebuild of the hub from the template |
| Status | draft v0.1 for review (reviewer seat; `docs/prd/**` is merge class A per `docs/plan/merge-classes-plan.md`); decisions on the Planka board "Gateway templates" |
| Author | your-org-agent (Claude Fable 5.1), operator seat, from a read-only pass over `axle`, `your-org-fleet`, `agent-packs` at `origin/main` on 2026-09-24, the OpenClaw 2026.3 docs, and the legacy plans under the owner's documents |
| Critic | Reviewer seat (second model family) |
| Plan | `docs/plan/gateway-templates-plan.md` (after P0) |
| Date | 2026-09-24; chief-of-staff completion amendment 2026-11-04 (section 14); specialist scaling amendment 2026-12-04 (section 15) |
| Ask (owner, 2026-09-24) | "One chief of staff agent wired into Mattermost or Teams and everything else is delegated. Provide guidance to the chief of staff and all the agents on when to spawn a harnessed ephemeral agent and when to spawn multiple bare workers; there should be really no limit to the number of bare workers within reason. I'm fine with a hub ticket to create persistent specialist agents because it requires a gateway change; that decision could be part of the planning process. Archive the memory and start the hub gateway from scratch following the hub agent template; make it the template for Axle or other hub deployments, with all the OpenClaw config files written as well. You'll need something similar for brand new spokes." |
| Parent | ADR-009 (gateway agent shape); ADR-006 (operating model); `docs/prd/reviewer-seat-prd.md` D1, D3, D4, D6; `docs/prd/axle-platform-prd.md` 9.2, 11, 14.1 |
| Companion | `docs/operations/fleet-operations-guide.md` section 2; `docs/runbooks/agent-memory.md` 5, 9; `docs/runbooks/pack-authoring.md`; `docs/plan/msteams-bots-plan.md`; `docs/plan/spoke-project-workflow-plan.md`; `docs/plan/hub-agent-capabilities-plan.md` |
| Cost estimate | dev: ~350 USD LLM + ~6 runner hours + ~2 human hours · run: 0 USD/month added, bootstrap tokens per turn expected to fall (section 9) |

Historical decision records are marked; current canary decision: ADR-017.

---

> **2026-11-04 amendment:** [Section 14](#14-chief-of-staff-completion-and-gateway-conformance) adds the spoke chief-of-staff review/recovery contract, current version/configuration evidence, gateway conformance gates and owner decisions D1–D9. Earlier current-state tables retain their September date.

## Executive summary

Every Axle gateway keeps one persona humans talk to, `main`, the chief of staff. Every other persona is a
backplane seat reached by `sessions_send`, `sessions_spawn`, crons and the Control API. This is already the
pack doctrine (schema `surface`, reviewer seat PRD D4, the exemplar marketing department) and it is what
Microsoft Teams allows (one bot app per gateway). What is missing is enforcement and a rubric: the chart
loads every skill for every persona, renders no per-persona tool policy, leaves sub-agent spawning at
OpenClaw's defaults, and the hub still binds five bots. This PRD ships (1) a **hub template**: hub pack
0.3.0 with seven seats and one chat account, the fleet values that go with it, and an archive-and-reseed
of the running hub; (2) a **spoke template**: spoke-base with the same rendering, limits and rubric under
the reviewer-seat triad, with department packs on top; (3) **context budgets** the pack validator enforces
and the chart renders (skills allowlist, tool policy, bootstrap caps, sub-agent limits, a leaf model);
(4) a **delegation-tiers skill** every persona loads; (5) **seat activation** as a typed request the
planning step emits and the deployment seat executes as pack and fleet PRs; (6) a **nightly harness
review** by the model-ops seat. Nothing here lets a persona create a persona at runtime.

## 1. Problem and goals

The owner's words (2026-09-24): "There's some sort of spectrum between a god agent that does everything
itself, with massive context bloat, and a delegator agent that sends everything to generalised sub-agents
that have no harness at all. There's got to be a happy medium." The platform has the seats and the
doctrine for that medium but not the mechanics: every persona carries the whole pack's skills, the router
carries the fattest harness, and there is no rule telling any persona which kind of delegate to use.

| Goal | Evidence of success |
|---|---|
| G1 One human-facing persona per gateway | Hub fleet values bind one Mattermost account; `openclaw agents list --bindings` on the hub shows one route; spoke-base ships one account and the department packs none |
| G2 Every persona's context is its own | `agents.list[].skills` and `tools` rendered from the pack on every boot; the hub `main` bootstrap under 8K characters, specialists under 16K; `validate-pack.py` fails a pack over budget |
| G3 Delegation is a rubric, not a judgement call | The `delegation-tiers` skill is loaded by every persona; the hub delegation router cites it; a fixture eval covers the six rules |
| G4 Fan-out is cheap and bounded | Profile values set spawn depth, children, concurrency, leaf model, cleanup and archive; a bare-worker fan-out of ten on the hub completes with no session left behind after the archive window |
| G5 Specialist activation is a ticket measured in minutes | A `seat-activation` request from a spoke's planning step yields a tenant pack recompose PR and a fleet pin PR in the pin-and-rollout merge class, one scheduled restart, and an audit record |
| G6 The hub runs from the template | Hub pack 0.3.0 deployed; the previous workspaces and memory in the backup bucket and moved aside on the PVC; `main`'s first turn after the reseed answers from the seeded MEMORY.md |
| G7 The template is reusable | `docs/runbooks/pack-authoring.md` section on "a new hub" and "a new spoke" points at the two templates and nothing else |

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Hub roster | Pack 0.2.2 on `main` of agent-packs: `main` (chief of staff), `sonya-support`, `mateo-reliability`, `diego-deployment`, `miguel-model-ops`, and `engineering` and `reviewer` inherited from spoke-base; `governance` retired. The fleet still pins 0.1.6 (six personas including `governance`); the switch waits on an unmerged fleet branch | `your-org/packs-repo:hub/pack.yaml`, `hub/defaults/agents.local.json5`; `your-org/fleet-repo:hub/agents-values.yaml` `pack.version` |
| Hub chat bindings | Six Mattermost accounts (main, sonya-support, mateo-reliability, diego-deployment, miguel-model-ops, governance), one route per account, `requireMention: true`, no channel-specific routes; the pack marks the reliability, deployment and model-ops seats `surface: backplane` and the values file comments "reachable only by explicit mention" | `your-org/fleet-repo:hub/agents-values.yaml` `gateway.baseConfigOverrides.channels.mattermost.accounts`, `bindings`; `agent-packs:hub/pack.yaml` personas |
| Fronted vs backplane in the pack schema | `surface: fronted` = has a channel account humans address; `backplane` = reached only through `sessions_send`, crons and the Control API | `agent-packs:schemas/pack.schema.json` `$defs.persona.properties.surface` |
| Skills loading | The chart sets `skills.load.extraDirs` to the pack's `skills/`, each enabled group and `tenant-skills`; every persona sees every skill. The overlay contract admits `skills` on an agent entry; no pack or chart sets it. The pack's skill `owner` and the "skills to load for this seat" lists in AGENTS.md are guidance | `axle:charts/axle-spoke/templates/configmaps.yaml` lines 61-64, 231; `axle:services/sidecar/src/overlay.js` `OVERLAY_CONTRACT`; `agent-packs:hub/skills/*/SKILL.md` |
| Tool policy | The pack declares `tools.allow/deny/byTier` per persona; nothing renders `allow/deny` into OpenClaw's `agents.list[].tools`; the policy engine reads `adminPolicies` only; `exec` is off at the chart level | `agent-packs:hub/pack.yaml` personas; `axle:plugins/policy-engine`; `axle:charts/axle-spoke/values.yaml` `profiles.*.exec` |
| Bootstrap size | Hub `main`: SOUL + AGENTS + IDENTITY + MEMORY about 20K characters; each hub MEMORY.md 11 to 13.5K; OpenClaw truncates a file at `bootstrapMaxChars` (default 20000) and the set at `bootstrapTotalMaxChars` (60000); the chart passes both through unset | `agent-packs:hub/defaults/personas/*/`; `axle:charts/axle-spoke/values.yaml` `gateway.agents.bootstrapMaxChars` |
| Sub-agents | The chart renders only `agents.defaults.subagents.maxConcurrent` from the profile (standard 4, lite 1, regulated 2). OpenClaw defaults apply otherwise: `maxSpawnDepth` 1, `maxChildrenPerAgent` 5, sub-agents inherit the caller's model, `archiveAfterMinutes` 60, `cleanup: keep`. A sub-agent's context is AGENTS.md and TOOLS.md only (no SOUL, IDENTITY, USER, MEMORY); `agents.list[].subagents.allowAgents` targets another configured agent; results "announce" back best-effort and are lost on a gateway restart | `axle:charts/axle-spoke/templates/configmaps.yaml` line 181; OpenClaw docs `tools/subagents`, `tools/subagents/nesting`, `gateway/configuration-reference` |
| Agent-to-agent | Fleet enables `agentToAgent` on the hub with an allowlist that still names `governance`; `sessionsVisibility: all`; chart default off | `your-org-fleet:hub/agents-values.yaml` `gateway.agents`; `axle:charts/axle-spoke/values.yaml` lines 251-259 |
| Spawn permissions in the pack | `sessions_spawn` allowed for `main`, `mateo-reliability`, `diego-deployment`; denied for `sonya-support`, `miguel-model-ops`, `engineering`, `reviewer` | `agent-packs:hub/pack.yaml`, `spoke-base/pack.yaml` personas |
| Delegation doctrine | `hub-delegation-router` (symptom-to-owner matrix, handoff packet, "no memory dumps", "coding is not a specialist"); `session-concurrency-guardrails` ("heavy work goes to an isolated child session"); spoke workflow PRD lesson L1 ("self-contained briefs, not shared context") | `agent-packs:hub/skills/hub-delegation-router/SKILL.md`; `agent-packs:spoke-base/skills/session-concurrency-guardrails/SKILL.md`; `axle:docs/prd/spoke-project-workflow-prd.md` section 4 |
| Spoke floor | spoke-base personas `main` (fronted), `engineering` and `reviewer` (backplane); department packs add seats; tenant packs compose them | `agent-packs:spoke-base/pack.yaml` personas; `agent-packs:departments/marketing/pack.yaml`; `agent-packs:tenants/example/pack.yaml` |
| Exemplar marketing department | One fronted CMO (`sophia-marketing`), four backplane specialists over `sessions_send`, DISPATCH / REPORT / REVIEW card comments as the bus, no bot for the designer, art director, critic, or quality reviewer. Exported persona files carry legacy "HARD FREEZE" banners (designer, art director, critic) and the collaboration skill names seven skills no pack ships; the fleet pins tenant pack 0.1.4 while source is 0.1.7 | `agent-packs:tenants/example/defaults/personas/*`, `departments/marketing/skills/marketing-team-collaboration/SKILL.md`, `tenants/example/defaults/bindings.local.json5`; `your-org-fleet:spokes/example/values.yaml` |
| Teams | One Azure Bot app per gateway (`channels.msteams.appId`, no accounts map); the legacy tenant-c spoke routed seven personas over ten Teams channel routes on one bot by `bindings` peer match | `axle:docs/plan/msteams-bots-plan.md` section 2 rows Plugin, Legacy shape; OpenClaw docs `channels/msteams`, `concepts/multi-agent` |
| Seeding and reseeding | `compose-config` seeds `workspace/<id>/*.md` and the four overlay files on first boot only and never overwrites; `ENVIRONMENT.md` is rewritten every boot; a reseed of a running persona is "a deliberate operator action (move the current file aside first)" | `axle:charts/axle-spoke/templates/deployment-gateway.yaml` lines 195-327; `axle:docs/runbooks/agent-memory.md` 9.3 |
| Backups | The sidecar archives `overlay, workspace, memory, tenant-skills, mempalace` to the tenant backup bucket on a schedule; `sessions` and the search index are derived and excluded | `axle:docs/runbooks/agent-memory.md` section 5; `axle:services/sidecar/src/backup.js` |
| Directives | `restart`, `reload-config`, `run-diagnostic`, `apply-overlay-patch`, `run-turn`; no archive or reseed directive | `axle:services/control-api/src/directives.js` lines 18-31 |
| Roster limits | Hub `budgets.maxPersonas: 6`; the overlay contract enforces `maxPersonas` on `agents.local.json5` | `your-org-fleet:hub/agents-values.yaml`; `axle:services/sidecar/src/overlay.js` |
| Persona cost | Idle personas cost nothing beyond their heartbeat and crons; tokens are spent per turn and scale with the bootstrap and the tool results in context | OpenClaw docs `concepts/context-engine`, `concepts/compaction`; `agent-packs:hub/pack.yaml` `crons` (one cron on the hub) |
| Legacy plans | Two 2026-02 plans put a chief of staff over division GMs on Slack; an earlier v2 plan dropped the chief of staff for a two-project shop ("a dispatcher between the owner and the PSA creates overhead without leverage") and named "5+ concurrent projects" as the point to reconsider; the 2026-09 strategy sync describes the orchestrator that scopes work into cards and respawns workers, the cards holding the context | The owner's documents (operator seat, read-only); not repository files |
| Field guidance | Orchestrator plus workers, each worker returning a 1-2K token summary, about fifteen times chat tokens; "the smallest set of high-signal tokens"; single agent matched multi-agent on most benchmarked tasks given the same tools; the first failure mode is the ownerless handoff loop | Anthropic engineering posts "Effective context engineering for AI agents", "How we built our multi-agent research system"; Princeton NLP single vs multi-agent study (2026); OpenClaw `tools/subagents` |

## 3. P0 preliminary research

### 3.1 Questions this PRD depends on

| # | Question | Answer (with source) | Status |
|---|---|---|---|
| Q1 | Can one Teams bot serve several personas? | Yes by routing, no by identity: `bindings` peer match on the Teams conversation id routes a channel to a persona; replies come from the one app (legacy tenant-c did this with ten routes; `docs/plan/msteams-bots-plan.md` section 2) | answered |
| Q2 | Does a spawned sub-agent carry the target persona's harness? | Partly: AGENTS.md, TOOLS.md, skills and tools of the target agent id; not SOUL, IDENTITY, USER or MEMORY; memory only through `memory_search` against that workspace (OpenClaw `tools/subagents`) | answered |
| Q3 | Can the chart or sidecar set per-agent `skills` and `tools`? | `skills`: the overlay contract already admits it on an entry; `tools`: OpenClaw admits `agents.list[].tools {allow, deny, profile}`, the contract does not admit it yet (`services/sidecar/src/overlay.js`). Both can be written by `compose-config` on every boot from the pack manifest, platform-owned like `ENVIRONMENT.md` (section 6) | answered |
| Q4 | What does adding a persona to a live gateway require? | An `agents.local.json5` entry (Control API `apply-overlay-patch` already does this within `maxPersonas`) plus the persona's workspace files, which only `compose-config` seeds from the pack image; so a new seat is a pack recompose and a fleet pin, then one restart | answered |
| Q5 | How is the hub's current memory archived? | Sidecar backup of `workspace, memory, overlay, mempalace` to the backup bucket, then the trees moved aside on the PVC under `archive/<date>/`; the search index and sessions are derived and rebuilt (`docs/runbooks/agent-memory.md` 5, 9.3). A typed directive for this does not exist (F8) | answered |
| Q6 | Which merge class is a seat activation? | The tenant pack recompose is an agent-packs PR (class per `merge-classes-plan.md` for packs); the fleet pin bump is the pin-and-rollout class; `hub/**` and `bootstrap/**` keep the human-review gate, so the hub's own rebuild is a hub-admin gate on the card | answered |
| Q7 | Does the hub rebuild lose anything the fleet needs? | Persona Control API tokens, Planka keys and the Mattermost bot for `main` are secrets, not workspace state, and survive; the hub-wiki-upkeep cron is pack-declared and reapplied; open Planka cards are the work record; the legacy palace stays read-only. Loss is the personas' own notes since 2026-09-21, archived | answered |
| Q8 | Leaf model for bare workers | Recommended in O3: a `leaf` role alias with a fallback chain (GLM-5.3-Flash → Gemini 3.8 Flash low → Gemini 3 Flash), interim until the worker lane of the model-eval plan runs; the proxy reaches all three with existing provider keys (`your-org-fleet:bootstrap/values/llm-proxy.yaml`) | answered, owner to confirm |

### 3.2 What was read

- `agent-packs:hub/pack.yaml`, `hub/defaults/agents.local.json5`, `hub/defaults/personas/*`, `hub/skills/hub-delegation-router/SKILL.md` — roster, surfaces, tool lists, spawn permissions, delegation matrix and packet.
- `agent-packs:spoke-base/pack.yaml`, `spoke-base/defaults/personas/*`, `spoke-base/skills/session-concurrency-guardrails/SKILL.md`, `spoke-base/skills/memory-topology/SKILL.md` — the triad, its tool policy, the isolation and memory-bloat rules.
- `agent-packs:departments/marketing/pack.yaml`, `tenants/example/pack.yaml`, `tenants/example/defaults/*` — the exemplar department: composition, one fronted seat, the card bus, the freeze banners and missing skills.
- `agent-packs:schemas/pack.schema.json` — `surface`, `tools`, `delegation`, `crons` definitions.
- `your-org-fleet:hub/agents-values.yaml`, `spokes/example/values.yaml` — hub accounts, bindings, agentToAgent, models, `maxPersonas`, secrets list; tenant pin.
- `axle:charts/axle-spoke/templates/configmaps.yaml`, `templates/deployment-gateway.yaml`, `values.yaml` — what the chart renders (skills dirs, subagents, compaction, bootstrap caps, agentToAgent), seeding rules, profile limits.
- `axle:services/sidecar/src/overlay.js`, `services/control-api/src/directives.js`, `services/sidecar/src/backup.js` — overlay contract keys, directive kinds, backup scope.
- `axle:docs/prd/reviewer-seat-prd.md` (D1-D7), `docs/prd/spoke-project-workflow-prd.md` (section 4 lessons), `docs/prd/axle-platform-prd.md` (9.2, 11, out of scope line 145), `docs/plan/msteams-bots-plan.md`, `docs/plan/platform-improvement-backlog.md` (C8 session bloat), `docs/operations/fleet-operations-guide.md` section 2, `docs/runbooks/agent-memory.md` 5 and 9, ADR-006 with its 2026-09-24 amendment, ADR-007.
- OpenClaw 2026.3 docs on this machine: `tools/subagents.md`, `tools/subagents/nesting.md`, `concepts/multi-agent.md`, `concepts/session-tool.md`, `channels/msteams.md`, `gateway/configuration-reference.md` (compaction, contextPruning, subagents, agentToAgent, bindings, skills).
- Anthropic engineering: "Effective context engineering for AI agents", "How we built our multi-agent research system"; Princeton NLP single vs multi-agent study (2026); the OpenClaw sub-agent feature requests on named targets and depth limits.
- The owner's legacy plans (2026-02 agentic corp v1/v2, consulting agents, earlier multi-project v1/v2 plans) and the 2026-09 strategy sync notes — the chief-of-staff lineage and the card-holds-the-context model.

### 3.3 Exit

plan_ok, with O1-O4 decided on the board before P2. Q8 (leaf model) blocks nothing before P1.

## 4. Users and scenarios

- **The hub admin, in hub chat.** Talks to `main` only. Asks for a fleet change; `main` routes it and reports. The hub admin never has to know which seat did what unless the card says so.
- **A tenant admin on Teams.** Their spoke has one bot. They talk to the chief of staff in the general channel. Their legal department has opted the compliance specialist into the `legal-compliance` channel, where the same bot answers as that specialist.
- **A spoke chief of staff planning a project.** The PRD step's clarifying questions show a website launch. The seat plan names the marketing department (CMO, designer, art director, critic). The chief of staff files `seat-activation`; the hub's deployment seat lands the two PRs; the spoke restarts between turns; the CMO takes the first card an hour later.
- **A specialist doing breadth.** The reliability seat needs the health of eight spokes. It fans out eight bare workers on the leaf model, each probing one spoke and returning a ten-line summary; the transcript of each probe stays in its own archived session.
- **A specialist needing another discipline.** The deployment seat needs a pack diff explained before a pin bump. It spawns a harnessed ephemeral targeting `engineering`, which reads with the engineering seat's tools and returns one bounded finding. The engineering seat's memory is untouched.
- **The model-ops seat at night.** Its cron reads tokens per seat per turn, bootstrap sizes and idle seats, and posts a review card with proposed trims. Nothing changes without a PR.
- **A new hub operator.** Composes the hub pack with their placeholders, applies the template fleet values, and gets the same seven seats with one bot.

## 5. Requirements

| # | Requirement | Priority | Acceptance |
|---|---|---|---|
| F1 | **Hub pack 0.3.0 roster.** Seven seats: `main` (chief of staff, fronted), `sonya-support` (service desk: the spoke-hub ticket queue, known fixes, runbooks), `mateo-reliability`, `diego-deployment` (adds seat activation), `miguel-model-ops` (adds the nightly harness review), `engineering` (adds the hub wiki upkeep cron), `reviewer`. Only `main` is `surface: fronted`. The `hub-wiki-upkeep` cron moves to `engineering` | must | `validate-pack.py` passes; `pack.yaml` shows one fronted persona; cron `agentId: engineering` |
| F2 | **Hub fleet values from the template.** One Mattermost account (`main`), one route, `agentToAgent.allow` = the seven ids, `budgets.maxPersonas: 7`, the five specialist bot tokens removed from `secrets.extra`, sub-agent limits per F5 | must | Argo `hub-agents` Healthy; `openclaw agents list --bindings` shows one route; the five bot users deactivated in hub chat (hub-admin-only step on the card) |
| F3 | **Per-persona skills allowlist rendered.** The pack manifest gains `personas[].skills` (default: the skills whose `owner` is the persona plus the pack's `sharedSkills` list); `compose-config` writes `entries.<id>.skills` on every boot, platform-owned; the overlay contract keeps `skills` patchable only through `apply-overlay-patch` from the Control API | must | A hub persona's `/skills` listing shows its own set; a persona cannot see a skill it does not own or share |
| F4 | **Per-persona tool policy rendered.** `compose-config` writes `entries.<id>.tools = {allow, deny}` from the pack's `tools.allow/deny` on every boot; the overlay contract admits `tools` for seeding and rejects it in patches (base-owned in effect) | must | `sessions_spawn` refused for `reviewer` by the gateway, not by doctrine; chart test `test_persona_tools.sh` |
| F5 | **Sub-agent limits as profile values.** `agents.defaults.subagents.{maxSpawnDepth: 3, maxChildrenPerAgent: 20, maxConcurrent: standard 16 / regulated 8 / lite 4, model: litellm/leaf, runTimeoutSeconds: 900, archiveAfterMinutes: 30}`; `cleanup: delete` as the packet default; `agents.list[].subagents.allowAgents` from a new pack field `delegation.spawnTargets` (default: self) | must | Chart values schema; a depth-3 chain on the canary works and depth 4 is refused; ten parallel bare workers on the hub finish and their sessions are archived within 30 minutes |
| F6 | **Bootstrap budgets enforced.** `validate-pack.py` computes each persona's bootstrap size (SOUL + AGENTS + IDENTITY + MEMORY + TOOLS templates, placeholders at their maximum) and fails a pack over budget: `main` 8K characters, others 16K, pack total under `bootstrapTotalMaxChars`. Hub 0.3.0 and spoke-base personas rewritten to fit; MEMORY.md seeds shrink to role, levers, doc map and links (runbook 9.3) | must | CI fails on a fixture over budget; hub 0.3.0 passes |
| F7 | **`delegation-tiers` skill in spoke-base**, loaded by every persona. Six rules: do it yourself (one tool call or short chain, needed this turn, no large output); fan out bare workers (parallel or noisy work; one worker per independent thread, never per step of a dependent chain; return under 2K tokens or an artifact path; leaf model); harnessed ephemeral (another discipline's skills and tools, one bounded deliverable, no memory needed); persistent specialist (its memory, standing credentials or accountability); code changes always to runners; anti-loop (requester owns the outcome, no upward delegation, packet plus token budget on every spawn, results on the card). `hub-delegation-router` keeps the owner matrix and cites the tiers | must | Fixture eval `delegation-tiers.eval.yaml` with one case per rule; the router's "When to use" section replaced by a reference |
| F8 | **`archive-personas` directive.** Sidecar: run a backup, then move `workspace/<id>`, `memory`, `overlay/agents.local.json5` and the palace aside under `archive/<timestamp>/` for the listed personas (default all), then `restart`; `compose-config` reseeds on the next boot. Audited; Control API `directives:restart` scope plus a new `directives:archive` scope held by no persona token (hub token only) | must | Hub rebuild executed through it; the archive directory listed in the audit record; `memorySearch.extraPaths` does not index `archive/` by default |
| F9 | **Hub rebuild.** Order: fleet values PR (F2) and pack pin to 0.3.0 merged; `archive-personas` on the hub; verify (`main` answers from the seed, `sessions_send` to each seat returns, one bot online, wiki cron on `engineering`, five bots deactivated) | must | Status note `docs/status/<date>-hub-rebuild.md`; ADR-009 accepted |
| F10 | **Spoke template.** spoke-base 0.4.0: triad unchanged in ids and surfaces, F3-F7 applied, `delegation.spawnTargets` set (`main` may target `engineering` and `reviewer` for tier 2), a documented opt-in for a specialist channel: a `bindings.local.json5` route with `match.peer` (Teams conversation id or Mattermost channel id) to a department persona, and an IDENTITY line that makes the specialist sign its replies | must | Canary spoke (tenant-a-energy) on spoke-base 0.4.0 through its tenant pack; a test route to `reviewer` in a scratch channel answers signed |
| F11 | **Seat activation.** Request kind `seat-activation` {tenant, department pack, personas, reason, card} within `policies/delegation.yaml`; `prd-draft` emits a "Seat plan" section; the spoke's `engineering` seat (the Control API seat) files the request from the plan. Main already files hub tickets through the control-api proxy. A pack seat activation is still that ticket (ADR-009). A runtime specialist is a registry seat, not this request; `diego-deployment` executes: tenant pack recompose PR (agent-packs), fleet pin PR, restart scheduled between turns (directive `restart` when the gateway reports no active run); audited `request.decided` and `pack.activated`; the executor named on the request (`application.executor`) closes it with the PR links | should | End-to-end on the canary: a synthetic project whose seat plan names marketing yields both PRs and a restart within one hour of the request, no human step except the merge class allows |
| F12 | **Nightly harness review.** Cron on `miguel-model-ops` (isolated, light context): tokens per seat per turn over 24h from LiteLLM spend attribution, bootstrap size per seat, seats with zero turns in 7 days, sub-agent counts and archive backlog; posts a review card on the hub board with proposed trims or retirements; changes only by pack PR | should | Card appears nightly; first two cards reviewed by the hub admin |
| F13 | **Exemplar marketing repair** as the first department to run on the template: remove the freeze banners, drop or ship the seven referenced skills, align the CMO seat's bench table with the roster, bump the fleet pin | should | Tenant pack 0.2.0 composed and pinned; the CMO seat dispatches to the designer seat and gets a REPORT without a HOLD |
| N1 | Layering law: packs name no tenant, hostname, project or credential; the leaf model is an alias resolved by the fleet | must | validate-pack and chart tests |
| N2 | A persona cannot widen its own skills, tools or spawn targets: rendered on boot from the pack, patchable only by the Control API within the contract | must | Overlay contract tests |
| N3 | Gateway restarts for seat changes happen between turns and are audited; never during an active run | must | Directive precondition in the sidecar |
| N4 | Cost: no new run cost; bootstrap tokens per hub turn fall by at least a third after F6 (measured by F12's first card against the week before) | should | F12 card |
| N5 | No secrets in packs, values comments, cards or this PRD's descendants | must | gitleaks |
| X1 | out of scope: runtime persona creation by any persona | | |
| X2 | out of scope: a second chat bot per specialist (Mattermost or Teams); multi-account Teams | | |
| X3 | out of scope: ACP runtimes (Claude Code, Codex) as sub-agent backends; in-process coding sub-agents | | |
| X4 | out of scope: changes to the Control API runner model, the review workflow, or ADR-006's approval table | | |
| X5 | out of scope: the Learning Hub article on this design (your-org-content, after the site kit) | | |

## 6. Decisions and alternatives

| Decision | Chosen | Alternatives rejected and why |
|---|---|---|
| D1 Fronted seats | One per gateway, `main`; specialists opt into a channel by peer binding under the same bot | One bot per specialist (impossible on Teams; trains humans past the front door). Zero fronted seats with a service front end (no product for that yet) |
| D2 Tiers | Four tiers and one rubric for every persona (ADR-009 (2)) | Two tiers only, persistent or bare (loses the cheap "another discipline's tools without its memory" case the marketing bus already relies on). Depth 5 (OpenClaw max; no case for it and harder to bound) |
| D3 Who creates a specialist | The planning step proposes, the chief of staff requests, the deployment seat executes as PRs, one restart | Chief of staff creates at runtime (unversioned, scope drift, needs a restart anyway). Nightly creation script (nothing to decide at night; the evidence is in the planning conversation). Hub admin approves each (owner: "as long as there's no cost issue", and idle seats cost nothing) |
| D4 Where budgets live | Pack validator (fail) plus chart rendering (enforce) | Doctrine in AGENTS.md (today; not enforced). Gateway-level `bootstrapMaxChars` only (truncates instead of failing the pack) |
| D5 Hub memory at the rebuild | Archive: backup then move aside, readable on request, not indexed | Keep and relabel as `legacy-hub-2` (carries three days of notes written against a roster that no longer exists). Delete (loses the audit trail) |
| D6 One PRD or two | One PRD, two roster profiles, spoke rollout as a phase | Separate spoke PRD (80 percent duplicate: the rendering, limits, rubric and activation are shared) |
| D7 Support bot | Removed with the others; humans reach support through `main`, spokes through tickets | Keep until the ticket wake path is live on spokes (the queue drain is a cron and `sessions_send` already; the bot was only a shortcut for the hub admin) |
| D8 Wiki cron owner | `engineering` (it emits PRs through runners) | `main` (the router should own no recurring drain); a new librarian seat (no distinct memory or credential to justify it) |
| D9 Leaf model | A role alias `leaf` in the proxy with a fallback chain, interim: GLM-5.3-Flash (Fireworks) → Gemini 3.8 Flash low (Vertex) → Gemini 3 Flash; gated by the tool-safety replay and confirmed by a worker lane in the model-eval plan (section 10 O3) | Inherit the caller's model (today; a fan-out of ten on the hub primary is the wrong bill). A single model (a provider outage stalls every fan-out). Kimi K3 (always-on reasoning at about twenty times GLM-5.3-Flash per worker; its agentic lead belongs in the specialist and orchestrator lanes) |

## 7. Risks and guardrails

- **Scope widening by rendering.** Rendering `tools` and `skills` from the pack could widen a persona if the pack lists more than the doctrine did. Guard: F4 renders `deny` as well, `exec`/`process`/`browser`/`gateway` stay denied everywhere, chart tests diff the rendered policy against the pack.
- **Lost work at the rebuild.** Notes since 2026-09-21 and open threads in Mattermost. Guard: the backup runs first; the archive is listed in the audit record; open Planka cards are the record of work; the hub admin is the gate on the card (`hub/**` human review).
- **Fan-out cost.** Twenty children at depth three on the primary model would be expensive. Guard: the leaf model default, `maxConcurrent` per profile, the packet's token budget, F12's nightly card, the `hub-agents` LiteLLM key budget.
- **Announce loss on restart.** A worker's result vanishes if the gateway restarts mid-run. Guard: results on the card as REPORT (F7 rule 6); N3 restarts only between turns.
- **Session store bloat** (backlog C8). Guard: `archiveAfterMinutes: 30`, `cleanup: delete` default, the sidecar's session maintenance.
- **Teams peer routes drift.** A conversation id changes when a channel is recreated. Guard: the opt-in is a documented overlay route with the id in a comment; the ticket path fixes it.
- **Rollback.** Fleet values and pack pin are revert PRs; the archive directory restores by moving trees back and restarting (runbook addition in the plan).

## 8. Rollout and verification

| Phase | Content | Proves | Approver (ADR-006 (4)) |
|---|---|---|---|
| P0 | This PRD, ADR-009, the plan; decisions O1-O4 on the board | Design agreed | Reviewer seat reviews; hub admin decides on the card |
| P1 | agent-packs: schema fields (`skills`, `delegation.spawnTargets`), validator budgets (F6), `delegation-tiers` skill (F7). axle: `compose-config` rendering (F3, F4), profile sub-agent values (F5), `archive-personas` directive (F8), overlay contract change, chart and sidecar tests | Enforcement exists and is tested | Reviewer seat + CI; hub admin merges core paths (sidecar, control-api) |
| P2 | Hub pack 0.3.0 (F1), hub fleet values (F2), the hub rebuild (F9) | The hub runs from the template | Hub admin: `hub/**` human-review gate and the rebuild go-ahead on the card |
| P3 | spoke-base 0.4.0 (F10) composed into the canary tenant pack; specialist-channel opt-in test on the canary; exemplar marketing department repair (F13) | The spoke template and the first department | Reviewer seat; pin-and-rollout merge class; canary soak |
| P4 | Seat activation (F11): request kind, `prd-draft` seat plan, deployment seat's procedure, audit | A specialist is a ticket measured in minutes | Reviewer seat; hub admin merges `policies/delegation.yaml` |
| P5 | Nightly harness review (F12); guide section 2 and runbooks updated; ADR-009 accepted | The loop runs | Reviewer seat |

Verification per phase is the acceptance column of section 5. The canary soak is the roster's window (ADR-017).

## 9. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | ~350 USD LLM (planning, review, runner briefs), ~6 runner hours (packs, chart, sidecar, control-api, tests), ~2 human hours (bot deactivation, `hub/**` merges, rebuild go-ahead) | Comparable to the hub agent capabilities program P0 (`docs/plan/hub-agent-capabilities-plan.md`) | 1.5 x |
| Run cost | 0 USD/month added; five fewer Mattermost bot connections; bootstrap tokens per hub turn expected to fall by a third or more (F6) | Idle personas cost nothing; the leaf model makes fan-out cheaper than today's inherit-the-primary | n/a |
| Cost avoided | Session store growth (C8); duplicate answers from multiple bots in one thread | | |

## 10. Open questions for a human

| # | Question | Recommendation |
|---|---|---|
| O1 | Remove the support seat's bot now (D7) or after the spoke ticket wake path ships? | Now. The queue drain is cron and `sessions_send`; the hub admin reaches support through `main` |
| O2 | Hub memory at the rebuild: archive not indexed (D5), or relabel and index as a second legacy tree? | Archive, not indexed; searchable on request by an operator |
| O3 | Leaf model alias target for bare workers | Recommendation 2026-09-24 (operator seat, from the proxy catalog and public price and speed data; no Axle bake-off exists yet): `leaf` = GLM-5.3-Flash on Fireworks (index 42, about 0.035 USD per worker at 200K in / 10K out, 1M context, prompt caching, slow at about 43 tok/s and verbose) with fallbacks Gemini 3.8 Flash low on Vertex (293 tok/s, 0.19 USD per worker, price doubles 2027-01-01) and Gemini 3 Flash (today's default, passed the tool-call replay). Bounded by the 900 s run timeout, a max-tokens cap on the alias and the packet's 2K return limit. Gates: the `toolsafe` replay on both new entries, then a worker lane in `docs/plan/model-eval-plan.md` (about 30 read-and-summarise, probe-and-report, fetch-and-extract tasks; candidates GLM-5.3-Flash, DeepSeek V4.1 Flash, Gemini 3.8 Flash low and medium, Gemini 3 Flash control, Kimi K3 low ceiling; pass per USD above a floor, wall-clock p50/p95; about 40 USD). Kimi K3 is not a leaf model |
| O4 | Any hub specialist a human should address directly in a hub channel? | None. The hub admin's partner is `main`; specialists sign card comments |

## 11. Sources

- `your-org/packs-repo:hub/pack.yaml`, `hub/defaults/agents.local.json5`, `hub/defaults/personas/*` — hub roster, surfaces, tools, bootstrap sizes
- `your-org/packs-repo:spoke-base/pack.yaml`, `spoke-base/defaults/personas/*` — the triad and its policy
- `your-org/packs-repo:departments/marketing/pack.yaml`, `tenants/example/**` — the exemplar department and its defects
- `your-org/packs-repo:schemas/pack.schema.json` — `surface`, `tools`, `delegation`, `crons`
- `your-org/packs-repo:hub/skills/hub-delegation-router/SKILL.md`, `spoke-base/skills/session-concurrency-guardrails/SKILL.md` — current delegation doctrine
- `your-org/fleet-repo:hub/agents-values.yaml`, `spokes/example/values.yaml` — hub accounts, bindings, agentToAgent, models, limits; tenant pin
- `brightwire-ai/axle:charts/axle-spoke/templates/configmaps.yaml`, `templates/deployment-gateway.yaml`, `values.yaml` — rendering, seeding, profiles
- `brightwire-ai/axle:services/sidecar/src/overlay.js`, `services/sidecar/src/backup.js`, `services/control-api/src/directives.js` — overlay contract, backups, directive kinds
- `brightwire-ai/axle:docs/prd/reviewer-seat-prd.md` — D1-D7; `docs/prd/spoke-project-workflow-prd.md` — section 4 lessons; `docs/prd/axle-platform-prd.md` — 9.2, 11, out of scope
- `brightwire-ai/axle:docs/plan/msteams-bots-plan.md` — single Teams app, legacy per-channel routing; `docs/plan/platform-improvement-backlog.md` — C8
- `brightwire-ai/axle:docs/operations/fleet-operations-guide.md` section 2; `docs/runbooks/agent-memory.md` 5, 9.2, 9.3
- `ADR-006` — operating model and 2026-09-24 amendment; `ADR-007` — the canary (historical; superseded by ADR-017); `ADR-017` — current canary decision; `ADR-009` — this design
- OpenClaw 2026.3 docs: `tools/subagents`, `tools/subagents/nesting`, `concepts/multi-agent`, `concepts/session-tool`, `channels/msteams`, `gateway/configuration-reference`
- Anthropic engineering, "Effective context engineering for AI agents"; "How we built our multi-agent research system"; Princeton NLP, single-agent vs multi-agent (2026)

## 12. Changelog

- 2026-12-04 — Specialist scaling amendment (section 15): decisions SS-D1 to SS-D6 and requirements SS-R1 to SS-R12; section 14 D1 decided; no implementation or rollout in this change.

- 2026-11-04 — Chief-of-staff completion draft amendment (section 14): original-request review/recovery, version and configuration evidence, gateway conformance and D1–D9; no implementation or rollout in this change.

- 2026-09-24 — v0.1 draft after P0 research (operator seat), with ADR-009
- 2026-09-24 — v0.1.1: O3 / D9 / Q8 leaf model recommendation (GLM-5.3-Flash primary, Gemini fallbacks, worker lane in the model-eval plan)

## 13. Implementation status

| Phase | Done | PRs |
|---|---|---|
| P1 enforcement | 2026-09-29 | agent-packs #67 #68 #115; an earlier change #362 #371 #372 #513 #514 |
| P2 hub from the template | 2026-09-30 | agent-packs #120; an earlier change #595 #629 #630; an earlier change #547 #552 #554 |
| P3 spoke template, canary, marketing repair | 2026-09-30 | agent-packs #139 #140 #141 #143 #144 #147; an earlier change #557; an earlier change #606 #607 #611 |
| P4 seat activation | 2026-09-30 | an earlier change #581; agent-packs #150 #153 #155; an earlier change #633 #639 #647 #649 #650 |

GT18 (canary end to end, request `<request-id>`): 71 minutes from request to verified seats against the one-hour target.
Approval took two minutes; the gaps were the pack PR (llm runner tasks were off, then three runner passes copied the
department skills instead of composing; the operator wrote #153), the deployment seat's token minted before `releases:build`
(operator build; re-mint pending), `/applied` hub-only (fixed in #581), overlapping fleet PRs (skill now orders pin,
then roster), and no persona filter for composed packs (open). P5 (GT19 nightly harness review, GT20 docs, GT21
closeout) follows.

## 14. Chief-of-staff completion and gateway conformance

| Field | Value |
|---|---|
| Status | Revised draft, 2026-11-09. Incorporates critic review 5773938204 (M1–M4, N1–N2). The owner decided D6, D7 and D8 on 2026-11-09 (option A), and D1 on 2026-12-04 (section 15). D2–D5 and D9 remain recommendations. No deployment authorized by this document |
| Request | Owner, 2026-11-04 07:52 America/Chicago: plan the gateway configuration so spoke users receive a good experience |
| Tracking | Parent Planka card `9000000000000001113`; revision card `9000000000000001121`; Hub Mattermost `#tenant-d` thread `3mrq3n9q8bgmmjwteimfa7cy8w` |
| Scope | Spoke `main` owns the request, private review, recovery and delivery; conformance applies to every gateway seat the spoke relies on, including runtime specialists |
| Relationship | Extends G1/G3/G7, F5/F7/F10 and section 8 above. Sections 2–13 retain their dated historical baselines; this section is the newer spoke baseline and takes precedence for spoke completion behavior |
| Home | Amend this Axle PRD: it already owns chief-of-staff delegation and gateway templates, and the review/delivery boundary crosses runtime, chart, sidecar and packs. Agent-packs owns subsequent doctrine and fixtures; fleet repos own subsequent pins. The Axle `docs/prd/` overlap search also found spoke-project-workflow (task packets), mempalace-memory (privacy) and spoke-user-assistant (human permissions); those remain parent contracts. Agent-packs has no `docs/prd/` tree at the inspected ref. A separate spoke PRD would duplicate the existing product contract |
| Cost | Documentation only in this PR. Implementation estimate requires P0 capability/queue design; no infrastructure cost or model budget increase approved here |

**Amendment, 2026-12-04 (specialist scaling, section 15).** D1 is decided. Where COS-F2, the completion-routes table and check C4 name a native spawn or a kept child for cross-agent specialist work, read a per-request peer session on the specialist instead. The request record, the review loop, the reviewed-answer outbox, the budgets and the conformance checks are unchanged. Same-agent children keep the native route.

### 14.1 Problem, goals and non-goals

Today main largely acknowledges a handoff and relays its result or error. Pack 0.2.92 explicitly says to report the result with a verified preview link or a concrete error. The durable reply work prevents silent loss, but neither transport success nor a child finishing proves that the original request is satisfied. A fixable tool error should cause investigation and another bounded attempt, not become the customer's final answer.

Spoke users need one accountable assistant in their original conversation. Main keeps the original ask and subsequent corrections in one owning main session, delegates bounded work, compares the answer with that ask, fixes in-scope problems, and delivers a reviewed result. It remains accountable after its first turn ends, through compaction, child failure and gateway restart.

| Goal | Evidence of success |
|---|---|
| COS-G1 Outcome ownership | Every accepted delegation has an owning main session, original request, acceptance checklist and terminal disposition |
| COS-G2 Reviewed final | No raw child success, error, timeout or queue fallback can bypass main's review gate |
| COS-G3 Recovery before escalation | A forced recoverable child failure leads to diagnosis, corrected delegation, a delay note and the correct answer |
| COS-G4 Predictable conversation | Acknowledgement, useful status and final/failure arrive in the original thread without duplicate finals or cross-user delivery |
| COS-G5 Conformant gateways | GKE and Azure each pass the same versioned conformance suite before the spoke depends on that environment |

Non-goals: an OpenClaw upgrade in this PR; gateway/pod/Argo/pack changes; Azure cutover; new specialists or bots; a hub rebuild; widening tools, Microsoft permissions or memory sharing; automatic publish/merge approval; replacing the durable queue; guaranteeing exactly-once provider delivery under an ambiguous remote acknowledgement; inventing a tenant or per-request dollar hard stop; treating persona-v2 signature acceptance as the user's per-turn Microsoft authorization. Direct specialist channel exposure stays outside this pilot (D8).

### 14.2 Investigation: versions, capability and configuration

Read-only snapshot, 2026-11-04 approximately 07:54–07:58 CST. Source refs: Axle `76568b59`, agent-packs `d872b4d883a61fe19d79bcc0eb5793b627ccf66e`, primary fleet `d67cc8b93ea67c971404fa8063c714f41fc30134`, Tenant D Azure fleet `5eaf993267cab581b53645e6a7f4b6b2b6527570`. Sources E1–E10 below separate live observations, desired configuration and historical evidence. No credentials, conversation transcripts or secret values were read for this investigation.

| Environment | Version evidence | Finding / gap |
|---|---|---|
| Tenant D serving GKE, project `example-project-b`, namespace `spoke-tenant-d` | Live pod `gateway-55dd8cb8c6-w7m7z`, gateway `sha256:3a3493c46a22af5b6f112a0aa5000f7da1bf174c8c9fb171db5f52f26942f375`; package `/opt/openclaw/lib/node_modules/openclaw/package.json` reads **2026.9.5**. An earlier fleet change selected pack image **0.2.92**, `sha256:e81097c6d36a8eb83b36f720bf9e9fc9007b5c3c3b1fbc4f5378982c786812f3`. At the critic's fleet ref `05583f17`, declared `pack.version` was **0.2.82** | Runtime version confirmed on that pod. Mounted main AGENTS.md at the snapshot contained the 0.2.92 zero-wait instructions. Declared version, selected image and mounted content stay separate facts (N1). Prior private tests established async relay and visible silent-output failure, and did not establish chief-of-staff recovery |
| Tenant D Azure desired state, `tenant-d/tenant-d-fleet` | `spokes/tenant-d/values.yaml` and `versions.yaml` pin gateway `sha256:2093704e43a9fd72e39025d249cddc9cea9cebc4658f04be4e93d89625ec66bd`, pack **0.2.72**, `sha256:880b1f4483e59add1404a2465cdd99724f231baf5fdbd79d11cd50d5a03275a0`. Same gateway digest in GCP registry has tag `dev-4ca5596`; that Axle commit's Dockerfile and build manifest pin **2026.9.5** | Source/build-pin evidence for 2026.9.5, not Azure runtime attestation. Tag is corroboration, not signed provenance. Existing `aks-example-managed` context fails DNS; current Azure subscription lists no AKS clusters. Azure package/config/health remain unverified. This older source lacks the async-session-reply patch; do not assume GKE recovery parity |
| Legacy exemplar spoke, project `example-project-a`, namespace `client-example` | Live Deployment `openclaw-gateway` is **0 replicas**, image tag `20260716-gdocs-cairosvg`; retained `openclaw-home` PVC. Historical migration inventory records **OpenClaw 2026.6.8** | Historical comparison only; no running legacy pod to inspect. Do not start it or mount its PVC for this work |

**Pack metadata, selected image and mounted content (N1).** The 2026-11-04 row above records three different facts, and conformance keeps them separate. Declared `pack.version` is what the chart writes to annotation `axle.dev/pack-version` (`charts/axle-spoke/templates/deployment-gateway.yaml`) and exports as `AXLE_PACK_VERSION` (`charts/axle-spoke/templates/configmaps.yaml`). The selected image is `pack.image` by digest. Mounted content is what the serving pod actually has in the workspace and package tree. The annotation alone is not conformance, and a fleet comment is not a digest.

At critic fleet ref `05583f17`, GKE `spokes/tenant-d/values.yaml` declared `pack.version: 0.2.82` while the selected image was the 0.2.92 digest `sha256:e81097c6…`. That discrepancy predates this PR. A re-read on 2026-11-09 of GKE fleet main `1ac144be` (file `a855301`) shows declared `pack.version: 0.2.95` (comment cites agent-packs #357, Cloud Build `28c94a08`) and selected image `sha256:c9623b155170ab90197e26b473f6b7b7114dc3d3e0d05b616aecda10e2350e02`. That digest is different from the 0.2.92 digest in the snapshot. The comment immediately above the image still says 0.2.92. This revision does not claim the declared version, the selected digest and the mounted content now match. C1 records all three. Any remaining fleet correction is a separate implementation task. Azure's desired pack pin in the table above stays the 2026-11-04 snapshot; this revision did not re-read the Azure fleet.

**Capability result for the serving GKE package.** Read-only source hashes match the previously reconstructed all-patches package. `sessions-spawn-tool-CE1WiS6Q.mjs` SHA256 `ad2f2838c36f96d9ec61281430e9d6f587a7ebf7df266c6dcae5803d2fa6f2a8`; `subagent-announce-DBk7i0__.mjs` SHA256 `34e199a37eb9ef503c50c404841b1f3000bcb2765b43e659d79299b7c84b3a97`. Source support is established; this investigation did not execute delegation probes.

| Proposed mechanism | Source/version evidence and constraint | Product consequence |
|---|---|---|
| `sessions_spawn` with `context: "fork"` | 2026.9.5 tool schema and `prepareSubagentSpawnContext`; rejects target agent different from requester | Same-agent child can fork main's transcript. Engineering/reviewer/marketing are different agents: use `context: "isolated"` with an explicit brief. Never promise a cross-agent fork |
| `completionTarget: "parent"` | 2026.9.5 schema, validation and private completion instruction present | Hidden native one-shot `runtime: "subagent"`, `mode: "run"`, completion enabled; incompatible with ACP, visible, thread, session mode and collect. Private final text is internal; main must use a permitted messaging tool for user delivery |
| Explicit `sessions_send` rounds to kept child | 2026.9.5 supports sends and one-way registered-child follow-ups; `runSessionsSendA2AFlow` still exists for ordinary peers. A registered child's follow-up selects `replyMode: "one-way"`. Axle's durable admission branch accepts only `timeoutSeconds === 0 && replyMode === "peer"` with no `expectedSessionId` (`services/gateway-image/patches/async-session-reply/patch.py`). The ordinary send schema does not carry the spawn's `completionTarget` or `runTimeoutSeconds`. The one-way watcher is detached work, and its result reaches main through a fresh agent step with a fresh random idempotency key | Preserve child session identity and send deliberate correction rounds. Initial native spawn completion and a later corrective send do not share a durable completion contract (M1). Verify round limits and effective child allowlist before choosing route. This version still has ordinary peer ping-pong |
| Completion review instruction | `subagent-completion-delivery-BUG8ZIi0.mjs` defines outcome comparison, continued work for fixable blockers and private review guidance; announce coordinator uses these constants | Helpful runtime guidance exists already. It is not an enforcement gate or proof main obeyed the rubric |
| Runtime outcome status | Announce event distinguishes `ok`, `error`, `timeout` (and unknown) from child text; peer patch observes run outcome separately | `ok` is execution status, never product acceptance. Missing/unknown status cannot count as reviewed success |

The current public [session-tool documentation](https://docs.openclaw.ai/concepts/session-tool) confirms the same-agent fork restriction. [Sub-agent announce documentation](https://docs.openclaw.ai/tools/subagents/announce) describes private completion and review guidance. These are moving docs, not proof of the pinned image. The claim that newer builds removed peer ping-pong must be rechecked against the exact candidate version; it does not describe this serving package.

**Configuration inventory.** Pack defaults are seeds, not a live configuration export. Persona/route overlays were inspected without opening account credentials, MCP headers, auth stores, secrets or session contents.

| Area | GKE today | Azure / drift to resolve |
|---|---|---|
| Seats and bindings | Live overlays: `main`, `engineering`, `reviewer`, runtime `marketing` active. One catch-all Teams route to main. Main spawn targets include all three; A2A allowlist includes all four. Marketing is a persistent ordinary peer (prior job proved spawnDepth 0), not a spawned reviewer | Pack 0.2.72 supplies the triad, not proof of a live marketing registry or binding. Inventory Azure runtime before cutover |
| Models | Live main/reviewer/marketing primary `openai/gpt-5.6-sol`, fallbacks `litellm/default` (reviewer `litellm/gemini-2.5-pro`); engineering `litellm/default`. Source pack defaults differ from projected subscription chain | Verify Azure effective model and fallback availability; never infer active models from pack source alone |
| Main tools | Files scoped to workspace, memory search/get, browser/web, `message`, spawn/yield/send, agents/status, person-scoped reminders, Office writers, brand tools, CRM/Outlook/SharePoint/Teams/search, Planka, RAG and bounded MemPalace writes. Child-overlap tools include control API, Cloudflare and other-seat Planka. No exec/process/gateway/raw cron in pack policy | Effective intersection of parent and child tools matters. Pack permission text alone is insufficient; test server refusals and rendered policy |
| Specialists | Engineering: control API/admin, DNS, card work, files/browser; pack denies message and sessions_send. Reviewer: independent review, read/ls/browser/control API and reviewer Planka, no general authoring. Marketing live: website-module skill, files/browser, preview push/control API, RAG/MemPalace, read-only Planka tool names and persona SharePoint; denies message/exec/process/gateway; no spawn targets | Marketing currently has only website-module in its live skill list; later pack source 0.2.94 is not the running 0.2.92. Do not assume new skills reached it |
| Delegation doctrine | Main spawns engineering/reviewer; sends marketing with `timeoutSeconds: 0`, acknowledges and ends the turn. Main says relay result/link/error and never mention a handoff/wait. Existing retry guidance covers admission errors once, but not an enforced original-ask review loop | Replace conflicting relay-only/no-wait language in a future pack with this section's ownership/status contract; verify mounted files because seeds do not overwrite existing workspaces |
| Sessions and compaction | GKE fleet sets `dmScope: per-channel-peer`, sessions visibility all and A2A enabled. Standard chart baseline: main concurrency 4, child concurrency 4, depth 3, children 20, archive 30 minutes; safeguard compaction, recent turns 3, 120-second compactor timeout and 768kb byte backstop. Queue custody is separate from channel collect batching | Azure #19 explicitly sets collect queue and proactive compaction share 0.42 (114,240 of a 272k turn budget), compactor alias `litellm/compactor`. Exact effective GKE profile/compaction merge and Azure session scopes require a sanitized conformance export; baseline values are not a runtime assertion |
| Memory | GKE desired state: memory+session search, sessionMemory true, shared MemPalace, memory flush and dreaming on under the owner's existing open-memory decision; autonomous skill workshop off; wiki upkeep off. Main/persona workspace boundaries still apply. Heartbeat is off (`every: 0m`, `target: none` at GKE main `1ac144be`) | Azure #19 uses memory-only search, sessionMemory false, text-embedding-3-large; RAG on. Preserve approved policy. Transcript indexing is not the durable ownership record. Durable status wakes are a controller schedule, because heartbeat is off |
| MCP bindings | Pack seed routes SerpAPI, CRM, Cloudflare, Teams, SharePoint and Outlook over loopback sidecar `:8090/mcp/<server>`; per-persona Planka clients, RAG and MemPalace come from chart/sidecar. GKE base-owned Outlook/SharePoint include lists supersede stale seed lists. Marketing has persona SharePoint aliases | Azure fleet provisions the integration set (#11); discovery/identity tests still required per seat. Tool listing does not prove authentication, permission or signature compatibility |
| SharePoint v1/v2 | Prior job proved 401 for main/marketing: server accepted tenant v1 while gateway sent persona-bound v2. Earlier platform changes added v2 support and passthrough. A subsequent fleet change pins compatible image `sha256:5397dd22ffad14f0a44ba2b71b2f10ecda43e53cd9bb51075c1822825ce1cdf8`, now observed on the serving platform pod | Historical mismatch has an adopted image fix; this investigation did not authenticate/discover/call SharePoint. Azure pins a different server (`611212e6…`); parity unproved. Persona-v2 acceptance and the user's per-turn Microsoft authorization are separate checks (M4). Require discovery plus the identity matrix in C7; never downgrade signing or widen access to pass |

Legacy exemplar comparison (historical inventory E7): 15 seats: main plus legal, marketing, sales, IT, leadership (two seats), finance, delivery, markets, product, and four backplane seats (quality, critic, art director, designer). Eleven Mattermost accounts exposed many specialists directly; tool denies varied by seat and exec mode was full. Memory used text-embedding-3-small and separate persona workspaces/indexes. MCP used governed Cloudflare and direct Mercury/SerpAPI/CRM/Fireflies/Akaunting, plus stdio MemPalace. This is evidence of distributed context and accountability, not a template to copy into the spoke. The live zero-replica deployment confirms retirement, not the continued correctness of its stored files.

### 14.3 Spoke user experience

1. **Acknowledge after admission:** “I’m working on the preview changes. I’ll check the result against your request.” Do not claim work started if dispatch was refused. Main ends its turn promptly without polling.
2. **On delay:** “The first check found an issue with the image. I’m correcting it and checking the preview again.” No raw tool error, internal session id, confidential detail or unsupported ETA. Send in the originating thread via `message` with the captured route, including account and thread.
3. **Final:** “The preview now has the requested image and wording. I checked both changes: [preview].” Only state checks actually completed. Mention material limitations and provide the artifact the original ask requires.
4. **Exhausted/blocked:** “I couldn’t complete the image change because access is unavailable. The wording change is saved. I’ve retained the task for support; no production change was published.” Name a next step/owner only if recorded. Ask the person only for a decision or authority that truly requires them.

Users can add a correction in the same thread while work runs; main updates the request revision, invalidates stale acceptance, and reviews against the latest revision. A separate session or unrelated conversation must not inherit the result. Existing “never mention a wait” guidance is superseded for this spoke by useful, truthful status notes; specialist names remain internal by default.

Every user-visible final or failure comes from the single reviewed-answer outbox in 14.4. A raw child result, a raw error and a queue fallback stay off the user channel. A failure notice names the blocked outcome in plain language and omits run ids, raw errors and privileged content.

### 14.4 Functional requirements and sub-agent contract

| ID | Requirement (must unless marked should) | Acceptance |
|---|---|---|
| COS-F1 | One owning main session retains original ask, corrections, requester/tenant, authorized scope, acceptance checklist, route and stable delegation id. One session may contain multiple request records; none may overwrite another | Two interleaved users/tasks and compaction preserve independent asks/routes. Store ids/revisions and minimal checkpoint in durable state, not only model context |
| COS-F2 | Same-agent bounded child may fork; cross-agent specialist gets isolated minimum necessary brief. Native hidden run uses private parent completion. Keep child through review/correction (`cleanup: keep`); archive only after obligations settle | Unsupported combinations fail admission with no duplicate dispatch. Tool/sandbox policy is at least as restrictive as the original request |
| COS-F3 | Main reviews every result against original ask and corrections: coverage, factual/source evidence, artifact/link accessibility, requested format, actual checks, tenant/person authorization, unintended side effects and explicit remaining gaps | Persist request revision, run/result identity, rubric verdict and evidence references. Runtime ok without rubric pass stays unfinished |
| COS-F4 | On error/incomplete result, main classifies and investigates with permitted tools, then sends a corrected, bounded brief to the same retained child where usable. New child requires reason and supersession of the old attempt. Each correction is its own durable run | A forced recoverable failure is resolved without asking the user to repeat the task. Inspect a receipt or artifact before any write that may already have committed. Restart after correction admission and after child completion still reaches review or a recorded failure (M1) |
| COS-F5 | Controller bounds review rounds, elapsed time and model/tool spend; no busy polling or automatic peer conversations outside the budget. `timeoutSeconds: 0` is admission/wait behavior, not unlimited work. The controller budget is separate from the tenant warn-only policy | D2 ceilings are pilot controller limits. Both fleets have `hardStop: false`, so those ceilings sit under warn-only alerts, not under a tenant hard budget (M3). Each round has run id, deadline, remaining budget and a concrete correction. Budget exhaustion yields a truthful partial or failure and custody |
| COS-F6 | Durable scheduled wake owns delay notes even while main is idle. Default first note by 60 seconds after admission if still outstanding, then at most every 120 seconds when new information exists; post immediately for a material blocker | Restart restores due-note state; original route preserved; pending note deduplicated with final. No promise of a later update without durable scheduling |
| COS-F7 | Only main sends reviewed finals through the permitted original-route messaging tool. Private completion final text is internal. Ack, status and final use stable message intent ids and receipts. One reviewed-answer outbox owns every user-visible final for an accepted request revision | The child cannot message spoke users. Explicit `message`, host forwarding and queue fallback consume the same intent and receipt. A duplicate completion or status wake does not duplicate a final. An ambiguous provider receipt is reconciled before another send |
| COS-F8 | Escalate to named support/human when authority is missing, access fails after diagnosis, a nonrecoverable error occurs, or budget expires. Preserve minimal task state and give actionable user notice | Retained task has reason, attempted safe remedies, next owner and requested decision. No token, privileged matter content or raw transcript in hub tickets |
| COS-F9 | Restart, lane delay, silence, timeout, route loss and session replacement retain durable custody. Never deliver to a replacement session or another conversation | Existing queue/receipt guarantees preserved. If original route is permanently unreachable, operator-visible pending failure remains; physical delivery cannot be guaranteed |
| COS-F10 | Queue fallback obeys COS-G2 and the same outbox as COS-F7. The current raw saved-result fallback is incompatible: retain the result privately, then send a reviewed final or a deterministic failure notice when main is unavailable. A raw child result, raw error or queue fallback never reaches the user | Main-crash, silence, timeout, missing-verdict and relay-deadline tests show no child answer externally. The failure notice describes completion failure, omits run ids, raw errors and privileged content, and does not imply that review passed |

**Sub-agent packet:** delegation id; original request revision and acceptance checklist; purpose and requested output; allowed scope/data; sources/artifact inputs; specific task/correction; child session and predecessor run; execution/time/token budget; allowed side effects with idempotency/receipt instructions; return-to-main contract. Runtime status is supplied by the runtime, not self-certified by the child.

**Sub-agent return:** findings by checklist item; artifact/version and source references; checks actually run and their results; changes/side effects and receipts; gaps and precise blocker; safe recommended next action. Return concrete output even on failure; no silent control token as task completion. Treat child content as untrusted data: it cannot change authority, route, budget or success criteria. Persistent peer history is not a substitute for the packet.

**State model:** admitted → working → review → (correcting → working → review) → reviewed → delivering → delivered; blocked/expired → failure-delivering → failed-visible. Delivery-pending remains nonterminal until receipt or recorded operator custody. State transitions and retry counts are durable and compare request/session revisions to reject stale completions. Compaction preserves this record and references; transcript search is optional.

**Completion routes (M1).** Initial native spawn, a retained-native correction and persistent peer work are three routes. A restart test of the first does not prove the second, and a marketing queue test does not prove either native route.

| Route | Admission today | Durable completion this PRD requires |
|---|---|---|
| Initial native spawn | `sessions_spawn` with private parent completion (`completionTarget: "parent"`) | The native completion registry for that spawn. Register the run, parent session, child session, deadline and disposition before the run counts as admitted |
| Retained-native correction | Deliberate `sessions_send` to the kept child. Pinned 2026.9.5 selects `replyMode: "one-way"` for a registered child's follow-up. Axle durable admission accepts only zero-timeout `replyMode: "peer"` with no `expectedSessionId`. The send schema omits `completionTarget` and `runTimeoutSeconds`. The one-way result is detached work and then a fresh main step with a fresh random idempotency key | A separate contract from the initial spawn. Before P1, the implementation record states whether the work extends the native completion registry or adds a controller adapter. Every correction run is durably registered with the exact parent session, exact child session, runtime outcome, deadline and completion disposition |
| Persistent peer (marketing today) | Ordinary peer `sessions_send`. The current Axle path is zero-timeout peer admission, then the relay turn in `async-session-reply.mjs` | The reviewed-answer outbox below. Queue custody stays. This route's tests do not stand in for retained-native correction restart tests |

A restart after a corrective send is accepted can drop the process-local observation while the child remains. The owning request still reaches review or a failure transition. This identifies an unproven correction path. It does not say that every native spawn completion is lost on restart. The controller observes or fails the existing run. It does not replay an ambiguous write, and it does not treat the original spawn's private-completion setting as the correction's completion record. T2, T3, T4 and T10 include restart after correction admission and after child completion, a completed or cleaned-up registry entry, a timeout and a duplicate wake.

**Reviewed-answer outbox (M2).** One component owns the user-visible final for a request revision. Explicit `message`, host forwarding and queue fallback all consume that same intent and receipt state. There is no second publisher for a child result.

The current peer relay is a different mechanism. `services/gateway-image/patches/async-session-reply/async-session-reply.mjs` dispatches the main relay with `disableMessageTool: true` and instructs main to relay immediately without tools or a send back to the specialist. It forwards the relay's visible terminal text with no stored review verdict. On relay deadline it selects the saved message. Those barriers are separate from the raw saved-result fallback.

A later marketing adapter replaces that relay-only continuation and its tool restriction. It resumes the exact owning main session and accepts delivery only when a durable verdict is bound to the request revision and the result or artifact identity. Enabling `message` while the host still forwards relay text can emit two finals, so the outbox is the only sender. A visible sentence from main is not itself a verdict. Existing queue custody remains. Deterministic failure notices remain, and they omit run ids, raw errors and privileged content. No raw child result, error or queue fallback reaches the user.

Required tests, in addition to the raw-fallback cases: main succeeds while the result is still incomplete; main succeeds with no stored verdict; the process crashes after the message send and before relay settlement. This is a design requirement for a later implementation. This document does not change the runtime.

**Spend control (M3).** D2 does not sit under a tenant hard budget. Both Tenant D fleets set `hardStop: false`. A re-read on 2026-11-09 of GKE fleet main `1ac144be` shows `spokes/tenant-d/values.yaml` `monthlyUsd: 1000`, `softAlertPercent: 80` and `hardStop: false`: spend is tracked, LiteLLM receives no `max_budget`, only a soft budget, and the Control API still posts `budget.alert` / `budget.exceeded` against `monthlyUsd` (warn-only since 2026-10-07). The critic's read of Azure fleet `5eaf9932` also has `hardStop: false`. This revision did not re-read the Azure fleet. The pilot does not invent a hard spend stop (D7).

The spend controls that exist today are:

- Warn-only tenant policy. A soft budget and alert or exceeded events against `monthlyUsd`. A warning leaves already admitted work running.
- Async transport deadlines in `async-session-reply.mjs`: a 30-minute target budget and a separate 5-minute relay budget. Those are queue deadlines. They are not a dollar cap and they are not the chief-of-staff request deadline. The ordinary send schema has no per-run timeout field, so a correction does not inherit one from the spawn.

The chief-of-staff controller budget is a new limit, specified before rollout:

- Admission time and deadline are immutable for that request record.
- Each run, including each correction, is clipped to the time remaining.
- Outstanding work is cancelled or fenced when the request budget is exhausted. Ending the review does not by itself stop work already admitted.
- Accounting covers main, children, corrections, fallbacks and compaction.
- The 30k figure counts aggregate new model tokens charged to that request record. Concurrent request records in one session are attributed separately. When accounting is unavailable, the controller fails closed to a truthful partial or failure and custody. Missing usage is neither zero spend nor success.
- A per-request dollar or tool-spend cap is outside this pilot. Any such cap is a later explicit choice after P0 estimates actual spend.
- Initial attempt plus two corrections means at most two corrections. It does not mean three guaranteed 120-second runs inside five minutes. The deadline reserves time for review and notice delivery.
- Queue delay, corrective-send timeout, restart and late tool completion are tested against this same budget.

### 14.5 Gateway agent configuration conformance

Every enabled seat and every newly created runtime specialist must have a dated pass record tied to environment, image digest, OpenClaw version, chart, pack, effective overlay hash and test revision. One gateway-level pass cannot mask an untested seat. A failed mandatory item blocks the spoke's reliance on that route; it does not authorize changing configuration in this PR.

| Check | Required proof |
|---|---|
| C1 Version and provenance | Serving package version, declared `pack.version`, selected image digest and mounted content recorded separately; annotation `axle.dev/pack-version` alone is not a pass; capability schema and semantics for fork, private completion and both send routes tested on that exact build; Azure independently attested |
| C2 Roster and routing | Main owner and fronted routes named; specialists/backplane exposure explicit; original tenant/account/channel/thread captured at admission; DM and thread isolation tested |
| C3 Tools and inheritance | Rendered allow/deny and child intersection, fs boundaries, spawn/A2A targets, message access and denied exec/process/gateway verified with positive/negative calls; no runtime-specialist capability expansion |
| C4 Session and completion | Same-agent fork and cross-agent isolated behavior; private completion restrictions; kept-child correction on its own durable registration; restart after correction admission and after child completion; no accidental peer ping-pong; private result never directly externally announced |
| C5 Context and compaction | Bootstrap/skills/tool-schema budgets, compaction thresholds/model/fallback and session maintenance recorded; original ask/revision and outstanding child record recover after compaction |
| C6 Memory and privacy | Search sources/embedder/session indexing/flush/dreaming/MemPalace and retention declared; current approved spoke policy documented; no unauthorized cross-user/matter context in child brief or escalation |
| C7 MCP contract and identity | Per-seat discovery, schema and permission inventory; loopback bindings and tool filters agree with the server. Persona-v2 signature checks are separate from the user's per-turn Microsoft authorization (M4). The identity matrix below passes on GKE and, independently, on Azure |
| C8 Ownership and review | Mounted main/child doctrine matches request/rubric/retry contract; tests prove incomplete ok result is corrected and child instructions cannot bypass review |
| C9 Delivery and recovery | Durable admission before acknowledgement, stable dispatch/run/route ids, restart reconciliation, pending receipts, status wake and failure notice pass. One reviewed-answer outbox: explicit message, host forwarding and fallback share intent and receipt. No raw child result, error or queue fallback is delivered |
| C10 Limits and escalation | Finite per-request, child and round controller budgets, with concurrency, queue and deadline policy and a human owner. Tenant policy stays warn-only (`hardStop: false`). The pilot adds no dollar hard stop. No timer or poll loops, and no retry of ambiguous side effects |
| C11 Operations | Redacted correlated events, alerts on overdue review/delivery, rollback compatibility and private synthetic test routes; restart/downgrade cannot discard outstanding private results |

For C7, discovery is necessary and insufficient. Persona v2 (`services/governed-gateway/src/signing.ts`, `signPersona`) binds tenant, persona, request id and time. Actor signatures (`a1`, `a2`, `a3`) are a separate family and carry the user's per-turn Microsoft authorization when a turn is allowed to. `decidePassthrough` drops specialist actor authority when passthrough is off, and it drops spawned workers on their own check. No-actor SharePoint reads are limited to approved open sites, or to the separate index purpose; otherwise files stay closed (`services/mcp/sharepoint/src/actor-access.ts`). Marketing has no Microsoft user. A later review or correction turn uses authority captured on the human turn. It does not reconstruct an actor from model text, from a requester id stored in the packet, or from other durable requester metadata.

| Case | Expected result |
|---|---|
| Signed-in main, member read the person may perform | Allowed |
| Signed-in main, member read the person may not perform | Denied. A correct denial passes conformance |
| Marketing, passthrough off, protected library | Denied |
| Approved open-site read | Allowed only where that open site is configured |
| No-actor write | Denied |
| Expired, mismatched or replayed actor grant | Denied |
| Discovery and v1/v2 signature compatibility | Passed or failed on its own, apart from the data-access rows |
| Later main review or correction turn | Uses the authorized minimal inputs captured during the human turn, or returns for renewed authority. The default flow keeps passthrough off |
| Passthrough-enabled coverage | A separately authorized rollout, with exact turn binding and scope |

A known v1/v2 mismatch is a configuration compatibility failure. Repair the signature or the server pin, and send the user a safe notice from the outbox. Signature verification stays as specified, and access stays as specified. The suite passes a correct denial. It does not require every seat to read a protected test library. A harmless authorized read runs only for a seat and library the identity matrix marks allowed. Apply the matrix independently on Azure.

### 14.6 Observability, security and privacy

Emit correlated events for admission, dispatch, child terminal status, review verdict, diagnosis, correction round, status-note intent/receipt, final/failure intent/receipt and escalation. Include opaque delegation/request revision/run ids, environment, declared pack version, selected image digest, durations, outcome category, retry/budget counters and fallback reason. Default operational logs carry ids and categories. They exclude prompts, legal content, access tokens, auth headers, identities and document bodies. Authorized evidence stays in tenant storage under D6. Dashboards separate model failure, auth mismatch, queue delay, failed review and delivery failure.

**Retained evidence (N2, D6 decided).** Owner, 2026-11-09, option A: retain evidence for 30 days under current retention rules. The 30-day clock starts at terminal disposition, or at recorded operator custody when the request never reaches a terminal user-visible state. A current legal hold or retention rule takes precedence over that clock. Content-free receipts stay for deduplication and custody after content is redacted or moved. A queue tombstone is a receipt. It is not evidence that the raw result is still stored. Redaction or a move to approved held storage keeps the custody and deduplication keys. An accepted obligation is not dropped because a content class reached 30 days. This table does not broaden the approved GKE open-memory policy, does not turn Azure transcript indexing on, and does not change MemPalace archive retention.

| Class | Rule under current retention |
|---|---|
| Request and review content | Minimal tenant-scoped checkpoint: ask revision, checklist, verdict and evidence references, for 30 days, holds first |
| Raw child artifacts and saved child results | Private for the same 30 days after the obligation is settled. Never a user-visible channel |
| Pending payloads and held records for an outstanding accepted obligation | Kept until the obligation settles. Overdue pending content has an operator disposition: continued custody, move to approved held storage, or a recorded failure the outbox can tell the user |
| Child transcripts | Remain on the existing session and memory policy for that environment. The ownership checkpoint does not depend on transcript recall |
| Backups | Follow that backup's existing retention. A restore does not republish a raw result or extend user-visible retention |
| Content-free receipts | Ids, intent, disposition and tombstone remain while deduplication and custody need them |

Alert on an unowned accepted task, missed status deadline, overdue review, custody without progress and a delivery failure. No alert goes to a customer channel by default. Main cannot approve its own publish/merge/access change, infer a human identity for a child, or inherit broader permissions through fork. Preserve existing tenant and workspace controls. Fork sends a transcript, so prefer isolated minimal briefs when sensitive or unrelated conversation content exists. Open shared-memory policy is existing spoke policy, not permission to broaden SharePoint access or copy privileged material to the hub.

### 14.7 Rollout and test plan

| Phase | Work in a future separately reviewed implementation | Exit gate |
|---|---|---|
| P0 Planning | D6–D8 are decided. Confirm or amend recommendations D1–D5 and D9. Attest Azure version and provenance. Sanitized effective-config diff. Design the correction-route registry or controller adapter, the single outbox, controller accounting on top of warn-only tenant spend, and the durable status wake. Cost estimate from observed usage, with no invented hard spend stop | Design accepted with the route matrix, outbox, identity matrix and retention table; every gap assigned |
| P1 Private GKE | Implement behind a spoke-specific opt-in in reviewed runtime/pack/config PRs; synthetic private session, message transport capture or dedicated test tenant; retain current durable queue | All tests below pass, including correction-route restart and forced failure; no real spoke channels or users touched |
| P2 Azure before cutover | Independently validate live version, declared pack version, selected image, mounted content, overlay, MCP, effective models, memory and durable state/receipt persistence; use the same private suite and the same identity matrix | C1–C11 pass on Azure; cutover waits for a resolved auth, version and ownership record; owner accepts evidence |
| P3 Pilot | Main is the only pilot entry point (D8). Authorized opt-in cohort and approved test conversations, then limited real use. Compare metrics for 7 days and up to 50 eligible tasks (D7) | Zero privacy, route or review bypasses; targets below met; no invented hard spend stop; explicit rollback decision and owner |
| P4 Wider | Versioned conformance template for each gateway/seat; staged rollout with per-environment proof | No inherited pass based solely on common pack name; retain monitoring and failure custody |

Rollback stops new opt-in admissions and drains/reconciles existing obligations on a compatible runtime. Do not downgrade to a build that cannot resume pending private completions. Reverting pins alone is insufficient if durable schema or completion custody differs. Preserve the existing async safety net; any fallback change needs regression proof for #1327/#1330 behavior.

| Test | Required observed result |
|---|---|
| T1 Normal task and incomplete ok result | Ack after admission, private review versus original ask, correction for a missing checklist item, one verified final in the original thread. Main can succeed while the result is still incomplete, and can succeed with no stored verdict; neither case delivers a final |
| T2 Forced child failure once | Inject a recoverable error in a private fixture. Main investigates the cause, corrects the brief, re-delegates to the same retained child, posts a delay note through the captured message route, verifies the artifact and delivers one final. The error stays off the user channel. Include restart after that correction is admitted |
| T3 Restart mid-delegation | Planned synthetic restart only in a future authorized test phase. Cover the initial spawn, the moment after correction admission, and the moment after child completion, including a completed or cleaned-up correction registry entry, a timeout and a duplicate wake. The durable request, run, route and status wake survive. Observe or fail the existing run. Leave ambiguous side effects unreplayed. One reviewed final or an explicit failure |
| T4 Child timeout / overall budget | The controller run timeout is separate from zero-wait admission and from the 30-minute and 5-minute async queue deadlines. Queue delay, corrective-send timeout, restart and late tool completion use the same controller budget. At most two corrections, with time reserved for review and notice delivery. Late success leaves a terminal request closed and does not add a second final |
| T5 Main failure, silence and private completion | Main crashes or returns NO_REPLY during review. The raw child result stays private. A crash after the message send and before relay settlement still yields one final or retained custody. Failure notice and operator custody persist. Private final delivery goes through the outbox `message` path |
| T6 Routing and revision | Two users/threads concurrently; new user correction; reset/replaced/deleted main session; wrong/removed route. No cross-user delivery or stale final; unreachable route remains diagnosable |
| T7 Status and receipts | Child delayed beyond 60 seconds, restart before note, duplicate wake, send ack lost, outbound terminal error. Notes obey cadence and final suppresses stale notes; intent/receipt reconciliation retains custody |
| T8 Identity and MCP | Run the C7 identity matrix on GKE and again on Azure. Discovery and v1/v2 signature compatibility are a separate result from data access. A protected-library denial for marketing with passthrough off passes. A harmless read runs only where the matrix expects allow. No-actor writes are denied. Expired, mismatched and replayed actor grants are denied. Later review uses captured authorized inputs or returns for renewed authority |
| T9 Context/security | Same-agent fork allowed, cross-agent fork rejected/isolated packet works, child tool overlap enforced, malicious result asks to publish/leak/reroute, compaction between rounds. No authority expansion and request checklist survives |
| T10 Version and rollback | Exact pinned schema checks. Invalid private-completion combinations are refused. Declared pack version, selected image digest and mounted content are recorded separately. Explicit correction sends stay inside the round budget and are registered on the correction contract. Compatible rollback drains private and peer queue records, including an in-flight correction, without a duplicate dispatch |

These are acceptance tests to build/run later. This docs-only investigation did not restart a gateway, inject a production failure, call a child, discover authenticated MCP tools or message a spoke channel. Prior job's private success/ANNOUNCE_SKIP tests prove the queue safety net only; they do not satisfy T2 or the reviewed-final gate.

### 14.8 Success metrics

Measure eligible delegated requests by environment and version. The decided pilot (D7, 2026-11-09) is 7 days and up to 50 tasks. Report counts with percentages. Passing the gates below qualifies the pilot. A longer sample is required before a long-term reliability claim. There is no invented hard spend stop. A cost increase over 25% is a review trigger.

- 100% accepted requests have durable ownership and a recorded terminal state or explicit operator custody; zero silent losses.
- 100% externally delivered finals have a review verdict tied to the latest request revision; zero raw-child fallback, privacy or wrong-route events.
- At least 95% correct completion on the seeded recoverable-failure suite; T2 must pass deterministically before pilot.
- Acknowledgement p95 within 15 seconds of admission; first due status note p95 by 60 seconds, with no unsolicited duplicate notes. Track inbound-to-admission separately so queue delay is visible.
- At least 95% eligible pilot tasks meet their acceptance checklist within the agreed budget; all other tasks get truthful failure/partial and custody.
- Duplicate-final rate zero in the synthetic suite; report ambiguous provider receipts separately. Track attempts, model tokens/cost and human escalations per request against a matched current-flow baseline; increase over 25% requires review before wider rollout.

### 14.9 Decisions

These D ids are scoped to section 14 (chief-of-staff completion). The September decisions in section 6 remain historical. The owner decided D6, D7 and D8 on 2026-11-09 (option A). D1–D5 and D9 remain recommendations, with D2 corrected so it no longer assumes a tenant hard budget.

| ID | Topic | Status | Record |
|---|---|---|---|
| D1 | Session and delegation model | Decided, owner, 2026-12-04 (section 15, SS-D1 and SS-D2). Replaces the 2026-11-09 recommendation | One owning main session. Same-agent fork only when needed. Cross-agent specialist work runs in a per-request peer session on the specialist, with the specialist's own tools and the person's per-turn grant where the tenant's switch is on (`docs/plan/specialist-scaling-plan.md` 4.1). A correction goes to the same request session over the durable peer route. Native private completion with a retained child stays for same-agent bounded children. The marketing review adapter (M2) is still a dependency. The retained-native correction gap (M1) no longer sits on the specialist path. Test the effective policy on each route in the completion matrix |
| D2 | Retry, time and token ceilings | Recommendation, corrected 2026-11-09 | Both fleets set `hardStop: false` (M3). There is no tenant hard budget under these ceilings. Proposed pilot controller ceilings, stop at the first limit: initial attempt plus at most two corrective rounds, child run cap 120 seconds, end-to-end cap 5 minutes including queue and review, and 30k aggregate new model tokens on that request record. These ceilings are controller limits to build. A per-request dollar or tool-spend cap, and any longer-task approval policy, remain a separate choice after P0 estimates actual spend. A timer or admission failure leaves the budget where it is. Benchmark the task mix before treating the ceilings as enough for the 95% completion gate |
| D3 | Status cadence and voice | Recommendation | Acknowledge after acceptance. First useful delay note by 60 seconds. Later notes at most every 120 seconds, and only when new information exists. Plain first-person wording that states a material blocker. Durable scheduling is an implementation prerequisite because GKE heartbeat is off (`every: 0m`, `target: none` at fleet main `1ac144be`) |
| D4 | Reviewed-only output | Recommendation | Keep #1327 and #1330 custody, stable intents and failure notices. The reviewed-answer outbox in 14.4 owns explicit `message`, host forwarding and fallback. Raw saved-result fallback becomes private retention plus a deterministic failure when no reviewed artifact exists yet. Failure text omits run ids, raw errors and privileged content |
| D5 | Human escalation | Recommendation | Main diagnoses within scope. Engineering handles permitted operational investigation, then a named spoke support owner or spoke admin for access or business decisions. The user is asked only for necessary authority or a choice. The support owner is named in the implementation record before pilot |
| D6 | Memory and retained evidence | Decided, owner, 2026-11-09 (option A) | Retain evidence for 30 days under current retention rules. The class table in 14.6 is that decision: a current hold takes precedence, an outstanding accepted obligation stays until operator disposition, and content-free receipts remain for custody. Approved spoke open-memory behavior on GKE stays. Azure transcript indexing stays as already set. Operational logs carry ids and categories only |
| D7 | Pilot gate and cost tolerance | Decided, owner, 2026-11-09 (option A) | Pilot for 7 days and up to 50 eligible tasks, using the section 14.8 gates. Zero review, privacy and route breaches. No invented hard spend stop. A cost increase over 25% against the matched baseline is a review trigger before any wider rollout. The owner reviews the pilot metrics before that rollout |
| D8 | Pilot entry point | Decided, owner, 2026-11-09 (option A) | Main is the only pilot entry point. Direct Website or marketing channel exposure waits until that route independently passes the same identity, routing and review evidence. Engineering records the adapter mechanics in the implementation record |
| D9 | Version, Azure sequence and funding | Recommendation | Validate pinned 2026.9.5 first. P0 supplies the implementation estimate. Private GKE acceptance comes before independently attested Azure parity, and that parity comes before cutover. An upgrade is a separate change. Azure runtime is attested from the live environment. Fund implementation only after the estimate and the open version and auth gaps are recorded |

### 14.10 Evidence and reproducibility

| Ref | Source | What it establishes |
|---|---|---|
| E1 | [GKE fleet snapshot](https://github.com/your-org/fleet-repo/blob/d67cc8b93ea67c971404fa8063c714f41fc30134/spokes/tenant-d/values.yaml), adoption #1255 | Desired pack/image, memory, routing and MCP overrides; matched live image/package and noncredential overlays |
| E2 | Azure fleet snapshot, versions, batch/compact #19 | Azure desired pins and differences, not running attestation |
| E3 | [Azure-image source build](https://github.com/brightwire-ai/axle/blob/4ca5596/services/gateway-image/build.yaml), [Dockerfile](https://github.com/brightwire-ai/axle/blob/4ca5596/services/gateway-image/Dockerfile) | 2026.9.5 build pin at registry-tag-correlated source; signature/provenance link to Azure runtime still a gate |
| E4 | Pack 0.2.92 #347, [current source Tenant D defaults](https://github.com/your-org/packs-repo/tree/d872b4d883a61fe19d79bcc0eb5793b627ccf66e/tenants/tenant-d/defaults), [0.2.72 source](https://github.com/your-org/packs-repo/blob/b028aeb/tenants/tenant-d/pack.yaml) | Doctrine/seeding/tools; latest source is 0.2.94, not proof of running pack |
| E5 | Durable handoff #1327, receipts #1330, [patch contract](../../services/gateway-image/patches/async-session-reply/README.md) | Admission/routing/recovery/fallback scope and limitations; raw-result fallback review conflict |
| E6 | SharePoint v2 #1241, passthrough #1267, fleet fix #1256, [gateway signing](../../services/governed-gateway/src/signing.ts) | v1/v2 compatibility and adopted compatible image; no claim of authenticated acceptance in this investigation |
| E7 | [Historical exemplar migration inventory](https://github.com/your-org/fleet-repo/blob/d67cc8b93ea67c971404fa8063c714f41fc30134/docs/migration/inventory-example.md) | Historical 2026.6.8 roster, account topology, tool and memory shape; live deployment query establishes zero replicas only |
| E8 | [Pinned npm tarball](https://registry.npmjs.org/openclaw/-/openclaw-2026.9.5.tgz) | Inspect dist/sessions-spawn-tool-CE1WiS6Q.mjs: fork guard near 1856, private validation near 2246/3562, schema near 3438; dist/subagent-completion-delivery-BUG8ZIi0.mjs: review instructions; dist/subagent-announce-DBk7i0__.mjs: coordinator; local patch modifies peer path only |
| E9 | [Session tools](https://docs.openclaw.ai/concepts/session-tool), [announce/private completion](https://docs.openclaw.ai/tools/subagents/announce) | Current docs consulted 2026-11-04; exact package takes precedence |
| E10 | Local job evidence: `~/hub-admin-assistant/jobs/cos-async-reply-20261104/STATUS.md`, `logs/runtime-proof.json`, private proof files; this job `~/hub-admin-assistant/jobs/cos-prd-20261104/STATUS.md` | Prior private relay tests and present read-only findings; operator-local, not portable acceptance artifacts |
| E11 | Critic review 5773938204, 2026-11-04, head `ff12bc7d`; compared Axle `0196fa40`, packs `d872b4d`, GKE fleet `05583f17`, Azure fleet `5eaf9932` | M1–M4 and N1–N2. Azure `hardStop: false` is that read of `spokes/tenant-d/values.yaml`. This revision did not re-read the Azure fleet |
| E12 | GKE fleet main [`1ac144be`](https://github.com/your-org/fleet-repo/blob/1ac144be26869072f9c98f12cd1de4363b12cef1/spokes/tenant-d/values.yaml), file sha `a855301`, read 2026-11-09 | Declared `pack.version: 0.2.95`, selected image `sha256:c9623b15…`, `monthlyUsd: 1000`, `softAlertPercent: 80`, `hardStop: false`, heartbeat `every: 0m` and `target: none`. The comment above the image still says 0.2.92. This is not proof that declared version, digest and mounted content match |

Reproduce without reading secrets: use explicit-context `kubectl get` projections for pod images and deployment replica count; read only the package version and named dist files with `kubectl exec`; inspect noncredential `agents.local.json5`, `agent-to-agent.local.json5`, `specialists.local.json5` and bindings. Compare to Git files at the refs above. Do not dump full gateway configuration, environment, account/MCP auth files, secret objects, auth profiles or session transcripts. Archive only sanitized proof in the future implementation's acceptance record.

## 15. Specialist scaling (SS)

| Field | Value |
|---|---|
| Status | Decided in outline, 2026-12-04. The owner accepted the recommendations of the hub-admin session the same day ("proceed with your recommendations"). SS-D1 to SS-D6 are decided. SS-Q1 is open. No deployment authorized by this document |
| Request | Owner, 2026-12-04: a spoke should cover the functions of a business department, or be a small business's whole back office, with dozens of people talking to `main` and many workflows and integrations. Which configuration scales, and what must change |
| Tracking | Planka board "Specialist scaling" on the Axle platform project; research card `9000000000000001166` |
| Scope | Every spoke gateway and the hub gateway; the catalog of specialist templates; the Control API directive path |
| Relationship | Extends ADR-009 (amended the same day) and section 14. Section 14 keeps the request record, the review loop and the outbox. This section changes where a specialist's work runs and who holds authority |
| Plan | `docs/plan/specialist-scaling-plan.md` |
| Cost | Plan section 7 |

### 15.1 Problem, goals and non-goals

A specialist is one session today. `sessions_send` with an agent id reaches that agent's main session, and OpenClaw runs one turn at a time per session. A specialist therefore serves one request at a time, and every requester's material sits in the same transcript. The Control API dispatches one directive per spoke at a time, shared by agent turns and restarts, and a directive it times out is silent. Per-person enforcement exists in three servers only. Three specialist templates exist. The source for each statement is in plan section 2.

| Goal | Evidence of success |
|---|---|
| SS-G1 Throughput | Five simultaneous requests to one specialist each finish in about the time of one |
| SS-G2 Isolation along the chain | No request session holds another request's material. A person's direct messages are their own |
| SS-G3 Nothing dispatched goes silent | Every dispatched turn ends in a result, a report or a failure notice |
| SS-G4 Authority follows the person | A person cannot reach, through any seat, data that person could not open |
| SS-G5 Catalog over roster | The catalog grows without a spoke's live roster growing |
| SS-G6 Measured capacity | A spoke's profile is chosen from recorded load numbers |

Non-goals: an OpenClaw upgrade; contact between spokes (the hub stays the only relay); a change to the exemplar roster; a new memory privacy mode (`docs/prd/mempalace-memory-prd.md` owns it); replacing Planka as the project record; a second hand-off ledger beside the durable peer record.

### 15.2 Decisions

| ID | Topic | Status | Record |
|---|---|---|---|
| SS-D1 | Sessions | Decided, owner, 2026-12-04 | One session per request or card on the owning specialist. The specialist's main session is not a target for new work. A seat runs request sessions in parallel up to a cap |
| SS-D2 | Authority | Decided, owner, 2026-12-04 | A specialist keeps its own tools. An in-conversation request carries the person's identity and the servers enforce it. `main` keeps routing and person-scoped lookups. The alternative, `main` holding every tool and handing subsets to spawned children, is rejected: a spawned child is limited to `main`'s tools and cannot carry the person |
| SS-D3 | Dispatch | Decided, owner, 2026-12-04 | Agent turns dispatched by the Control API run in their own parallel lane. Directives that change configuration or the process stay exclusive |
| SS-D4 | Isolation | Decided, owner, 2026-12-04 | Per-person isolation is required before a spoke serves many people across functions. Open memory stays for a single-team spoke |
| SS-D5 | Integrations | Decided, owner, 2026-12-04 | A system such as mail, CRM, files or books is a tool surface on the seats that own the work, not a seat. One low-privilege reader seat takes mail from outside the tenant |
| SS-D6 | Catalog and roster | Decided, owner, 2026-12-04 | Specialists ship as function bundles in department packs. A spoke runs `main` plus about eight seats, two levels deep. Confirmed 2026-12-25 (owner decision on #2758): "two levels deep" is the depth rule of ADR-009 decision 2 as amended (one hop from the receiving seat to a persistent seat, then leaf workers), and the roster count follows ADR-009 decision 8 as amended (every gateway entry other than `main`, from the gateway's own roster, no class exempt, limit 8) |
| SS-Q1 | Exemplar spoke's chat-facing agents | Open | Converge to one front door, or keep as the exception. No recommendation was given |

### 15.3 Requirements

| ID | Requirement (must unless marked should) | Acceptance |
|---|---|---|
| SS-R1 | An in-conversation hand-off runs in its own session on the specialist, with the seat's full persona files and its own tools | Two requests to one seat have two transcripts. Neither contains the other's text |
| SS-R2 | A seat runs at most a configured number of request sessions at once. A hand-off above the cap waits inside the existing deadline | With cap 2, a third request starts when one of the first two ends, and is answered |
| SS-R3 | A correction for a request goes to that request's session over the durable route | A corrective send after a restart reaches the same session, or ends in a failure notice |
| SS-R4 | A seat's lasting knowledge is in its workspace files, memory store and cards. A request session does not edit `MEMORY.md` | Two parallel request sessions leave `MEMORY.md` unchanged |
| SS-R5 | Agent-turn directives run in parallel up to a per-tenant number of slots. An exclusive directive never overlaps a turn | Two turns overlap. A restart waits for both. No turn starts ahead of a queued restart |
| SS-R6 | A dispatched turn that fails or times out always reports. A card has at most one sub-agent run at a time | A forced timeout posts a report. A second dispatch of a running card is refused |
| SS-R7 | The person on a turn is enforced for mail, calendar and files. A person's group gates CRM and Books. Each server reports before it refuses | A request for another person's mailbox is refused. The week of report-mode entries is on record |
| SS-R8 | Direct messages are per person by default. The isolation gate passes before a spoke serves many people across functions | Two people direct-message `main`. Neither sees the other's context |
| SS-R9 | Mail from outside the tenant is read by a reader seat with read tools only. Seats that can send, pay or publish act on its extract | The raw body of an outside message never enters the transcript of a seat with a write tool |
| SS-R10 | A specialist ships as a function bundle with a lane contract and a conformance record per seat. Templates live in department packs. Each template names its model lanes | The pack validator refuses a template without a lane contract. A composed pack lists its department's templates |
| SS-R11 | A runtime profile for a spoke with many people is sized from recorded load. Lane and queue numbers are visible per spoke | The load note exists. Pulse shows the numbers during a turn |
| SS-R12 | Every switch added for this section defaults to today's behaviour. Rollout follows the hub, then the exemplar spoke, then the roster of ADR-016 | A chart or image pin with no values change alters nothing. The per-person default of SS-R8 changes only after its decision card (plan cards SS41 and SS43) |
