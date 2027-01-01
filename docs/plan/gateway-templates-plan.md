# Gateway templates: implementation plan

| Field | Value |
|---|---|
| Status | draft (revised after P0; prd APPROVE on an earlier change) |
| Author | Carlos — Hub Admin (`main`), from approved PRD v0.1 + ADR-009 |
| Reviewer(s) | Governance / reviewer seat (plan mode); Casey marks ready and merges when ADR path is present |
| PRD | `docs/prd/gateway-templates-prd.md` v0.1  |
| ADR | `docs/adr/ADR-009-gateway-agent-shape.md` (Proposed; accepted at P2) |
| Date | 2026-09-25 |
| Cost estimate | dev: **525 USD** LLM (GT01–GT21 row sum) + ~6 runner hours + ~2 Casey hours · run: 0 USD/month added · **cap 788** (1.5×; section 7) |
| Board | https://boards.axle.example.com/boards/9000000000000001031 |
| EPIC | https://boards.axle.example.com/cards/9000000000000001032 |
| HR01 | https://boards.axle.example.com/cards/9000000000000001033 |

## 1. Summary

Every Axle gateway keeps one human-facing chief of staff (`main`) and backplane specialists; four delegation tiers with one rubric; context budgets enforced by pack validator and chart render; specialist seats activated by ticket from planning, never at runtime; hub rebuilt from hub pack 0.3.0 as the hub template; spoke-base 0.4.0 as the spoke template. This plan turns PRD section 8 phases P1–P5 into executable cards with exclusive OWNS, checkable acceptance, and cost rows. Nothing here widens persona shell, secrets, or merge rights. Hub rebuild and `hub/**` values stay Casey-gated on HR01 (O1–O4 + go-ahead).

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Design | ADR-009 Proposed + PRD v0.1 on branch `docs/gateway-templates`; Gabriela prd-mode APPROVE 2026-09-25 | axle#315; governance run 4c5cbb43… |
| Hub roster vs fleet | Pack source has seven seats incl. engineering/reviewer; live fleet hub pack pin and multi-bot bindings lag the design | agent-packs hub pack; your-org-fleet hub agents-values |
| Skills/tools render | Chart loads all pack skills for every persona; pack tools.allow/deny not rendered into OpenClaw agents.list | axle charts axle-spoke configmaps; sidecar overlay contract |
| Sub-agents | Profile maxConcurrent only; OpenClaw defaults depth 1, inherit caller model, cleanup keep | axle-spoke values; OpenClaw subagents docs |
| Directives | restart, reload-config, run-diagnostic, apply-overlay-patch, run-turn; no archive-personas | control-api directives.js |
| Spoke floor | spoke-base triad main/engineering/reviewer; department packs add seats | agent-packs spoke-base; reviewer-seat PRD D4 |
| Marketing exemplar | One fronted CMO + backplane specialists over sessions_send; freeze banners and missing skill refs remain | agent-packs tenants/departments marketing paths in PRD §2 |

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| Q1 | Is the PRD approved for plan drafting? | Gate before plan | Gabriela prd-mode APPROVE; blocking none; non-blocking merge-class note (ADR path → human merge) | answered |
| Q2 | Can compose-config write per-agent skills and tools? | P1 F3/F4 | Overlay admits skills; tools need contract admit; both platform-owned on boot like ENVIRONMENT.md (PRD Q3) | answered |
| Q3 | What does adding a persona require? | F11 seat activation | Pack recompose + fleet pin + restart; not runtime mint (PRD Q4, ADR-009 (3)) | answered |
| Q4 | How is hub memory archived? | F8/F9 | Sidecar backup then move aside under archive/; not indexed by default; new directive needed (PRD Q5, F8) | answered |
| Q5 | Merge classes for seat activation vs hub rebuild? | Approvers | Pack recompose + pin-and-rollout; hub/** human-review (PRD Q6, F9) | answered |
| Q6 | Leaf model for bare workers? | F5 | Alias litellm/leaf; target is Casey O3 on HR01; P1 can ship alias wiring with placeholder resolution in fleet | answered; O3 blocked-human for concrete catalog entry |
| Q7 | O1 Sonya bot timing, O2 archive index, O4 direct specialist channels? | P2 values | Casey HR01; plan assumes PRD recommendations (remove now; archive not indexed; none) until overridden | blocked-human (P2 only) |

### 3.2 What was read

- brightwire-ai/axle:docs/prd/gateway-templates-prd.md @docs/gateway-templates — G1–G7, F1–F13, N1–N5, X1–X5, §8 phases, O1–O4
- brightwire-ai/axle:docs/adr/ADR-009-gateway-agent-shape.md @docs/gateway-templates — five decisions
- brightwire-ai/axle:docs/templates/plan-template.md — shape
- brightwire-ai/axle:docs/plan/hub-agent-capabilities-plan.md — measured card cost basis
- brightwire-ai/axle:docs/prd/reviewer-seat-prd.md — triad / surface doctrine (via PRD parent)
- EPIC + HR01 card STATE on Gateway templates board
- Gabriela prd REVIEW packet (criteria table, non-blocking residuals)

### 3.3 Findings that change the plan

- **Merge class:** same PR as ADR-009 is human merge; do not treat #315 as class-A auto-merge (Gabriela residual 1) — section 8.
- **P1 splits repos:** agent-packs schema/skill vs axle chart/sidecar/control-api — three concurrent lanes max under fan-out 5; core paths (sidecar, control-api directives) need Casey merge (section 5 GT01–GT06).
- **Cards-from-plan gate:** work cards only after plan-mode APPROVE sets plan_lock_at — P4 of this board, not parallel with draft plan.
- **Hub touch ban:** no fleet hub/** or archive-personas until HR01 O1–O4 + go-ahead (hand-off constraint).

### 3.4 Exit

plan_ok — write the plan from PRD §8 with P1 enforcement first; P2+ wait on HR01 and P1 green.

## 4. Target design

### 4.1 Shape (ADR-009)

1. One fronted seat per gateway (`main`); others backplane; optional specialist channel via peer binding under one bot.
2. Four tiers: self / persistent specialist / harnessed ephemeral / bare worker (leaf model); code always to runners; requester owns outcome; results on cards.
3. Harnesses are pack artifacts; seat-activation request → pack + fleet PRs + between-turns restart.
4. Context budgets: validator fail + chart render skills/tools + profile subagent limits.
5. Hub rebuilt from hub pack 0.3.0; spoke floor spoke-base 0.4.0 + department packs.

### 4.2 Enforcement surface (P1)

| Layer | Mechanism |
|---|---|
| Pack schema | personas[].skills, delegation.spawnTargets, bootstrap budget fields |
| validate-pack.py | fail over main 8K / others 16K / total cap |
| compose-config | write entries.<id>.skills and tools.allow/deny every boot |
| overlay contract | skills patchable via Control API only; tools base-owned (reject patch widen) |
| chart values | subagents maxSpawnDepth 3, maxChildrenPerAgent 20, maxConcurrent by profile, model litellm/leaf, archiveAfterMinutes 30, cleanup delete default |
| control-api + sidecar | archive-personas directive; hub-token scope directives:archive |
| skill | delegation-tiers in spoke-base; hub-delegation-router cites it |

### 4.3 Topology

`owner+contributors+merge` (EPIC): parallel disjoint OWNS lanes + merge/closeout owned by main. Fan-out ≤5. Human edges only: over-estimate, hub/** / bot deactivation / archive go-ahead, customer-facing none in P1.

## 5. Work breakdown

Phases match PRD §8. Card ids GT**. Acceptance criteria are checklist-ready.

### Phase P1 — Enforcement exists and is tested

| # | Unit | Owner | Depends on | Definition of done | OWNS | Tier | Est. USD | Hours |
|---|---|---|---|---|---|---|---|---|
| GT01 | Pack schema: personas[].skills, sharedSkills default rule, delegation.spawnTargets | coder (agent-packs) | — | schema validates fixtures; validate-pack documents fields; no tenant names | agent-packs:schemas/pack.schema.json; schema tests | budget | 25 | 1 |
| GT02 | validate-pack bootstrap budgets (main 8K, others 16K, total under bootstrapTotalMaxChars) | coder (agent-packs) | GT01 | CI fails fixture over budget; passes fixture under; docs one-liner | agent-packs validate-pack + fixtures | budget | 30 | 1.5 |
| GT03 | spoke-base `delegation-tiers` skill + eval fixture (six rules); hub-delegation-router cites tiers | coder (agent-packs) | — | skill in spoke-base shared load path; eval yaml one case per rule green in pack check | agent-packs:spoke-base/skills/delegation-tiers/**; hub-delegation-router SKILL.md reference section only | budget | 35 | 2 |
| GT04 | axle compose-config renders per-persona skills + tools from pack; ENVIRONMENT-like every boot | coder (axle) | GT01 | chart/unit test: rendered agents.list entry has skills allowlist and tools allow/deny from pack; persona cannot see foreign skill | axle charts axle-spoke templates deployment-gateway / compose-config paths; tests | budget | 45 | 2 |
| GT05 | overlay contract: admit tools for seed; reject tools widen on apply-overlay-patch; skills patch only via Control API | coder (axle) | GT04 | sidecar overlay tests green; chart test_persona_tools.sh or equivalent | axle services/sidecar/src/overlay.js + tests | budget | 25 | 1 |
| GT06 | Profile sub-agent values F5 (depth, children, concurrent, leaf model alias, timeout, archive, cleanup) + values.schema | coder (axle) | — | values schema; canary depth-3 works depth-4 refused (test or documented prove script); defaults match PRD F5 | axle charts axle-spoke values.yaml values.schema.json configmaps.yaml tests | budget | 30 | 1.5 |
| GT07 | archive-personas directive (backup, move aside, restart); scope directives:archive on hub token only | coder (axle) | — | directive kind registered; unit tests; no persona token holds archive scope; audit fields documented | axle services/control-api directives + scopes; sidecar handler; tests | budget | 50 | 2.5 |
| GT08 | P1 merge card: green CI cross-repo; status note listing SHAs; no hub apply | persona main | GT01–GT07 | docs/status note with pack+axle PR links; EPIC STATUS P1 complete; HR01 unchanged | axle docs/status/** only | budget | 10 | 0.5 |

### Phase P2 — Hub runs from the template (Casey-gated)

| # | Unit | Owner | Depends on | Definition of done | OWNS | Tier | Est. USD | Hours |
|---|---|---|---|---|---|---|---|---|
| GT09 | Hub pack 0.3.0 roster F1 (seven seats, one fronted, wiki cron on engineering) | coder (agent-packs) | GT01–GT03, GT08 | validate-pack green; pack.yaml one fronted; cron agentId engineering | agent-packs:hub/** | budget | 40 | 2 |
| GT10 | Hub fleet values template F2 (one MM account, agentToAgent seven ids without retired governance, maxPersonas 7, subagent limits, secrets.extra drop specialist bots) | diego-deployment + human | GT09, HR01 O1–O4 | PR opened; Casey merges hub/**; Argo hub-agents Healthy; openclaw bindings one route | your-org-fleet hub agents-values / related hub agent files only | budget | 20 | 1 |
| GT11 | Casey ops: deactivate five specialist bots; comment go-ahead on HR01 | human casey | GT10 merged | bots deactivated; HR01 comment go-ahead | chat admin + HR01 | — | 0 LLM | 0.5 |
| GT12 | archive-personas on hub + verify F9 (Carlos from seed, sessions_send each seat, one bot, wiki cron engineering) | diego-deployment + main | GT07, GT10, GT11 | audit lists archive path; status note docs/status/<date>-hub-rebuild.md; ADR-009 accepted line | directive + docs/status/** | budget | 15 | 1 |

### Phase P3 — Spoke template + first department

| # | Unit | Owner | Depends on | Definition of done | OWNS | Tier | Est. USD | Hours |
|---|---|---|---|---|---|---|---|---|
| GT13 | spoke-base 0.4.0 F10 (F3–F7, spawnTargets, specialist-channel opt-in docs) | coder (agent-packs) | GT01–GT06 | pack version 0.4.0; canary tenant pack composes; validate-pack green | agent-packs:spoke-base/** | budget | 35 | 2 |
| GT14 | Canary pin + soak; scratch channel peer route to reviewer answers signed | diego-deployment | GT13 | pin-and-rollout PR; soak window per ADR-007; prove note | fleet spokes canary values; docs/status | budget | 15 | 1 |
| GT15 | Marketing department repair F13 (banners, skills align, pin bump) | coder (agent-packs) + diego | GT13 | tenant pack composed; dispatch→REPORT without HOLD in prove | agent-packs tenants + departments marketing paths; fleet pin | budget | 25 | 1.5 |

### Phase P4 — Seat activation E2E

| # | Unit | Owner | Depends on | Definition of done | OWNS | Tier | Est. USD | Hours |
|---|---|---|---|---|---|---|---|---|
| GT16 | Request kind seat-activation in Control API + delegation.yaml bounds | coder (axle) + human on policy | GT08 | kind validates; policy PR Casey-merged; audit events named | control-api requests; fleet policies/delegation.yaml | budget | 40 | 2 |
| GT17 | prd-draft Seat plan section + diego procedure skill | coder (agent-packs) | GT16 | prd-draft emits seat plan; diego skill steps pack+fleet+restart | packs skills prd-draft + diego procedure | budget | 25 | 1.5 |
| GT18 | Canary E2E synthetic marketing seat plan → two PRs + restart <1h | diego-deployment | GT14, GT17 | audit request.decided + pack.activated; prove on card | prove docs/status; no product code | budget | 15 | 1 |

### Phase P5 — Nightly harness review + docs close

| # | Unit | Owner | Depends on | Definition of done | OWNS | Tier | Est. USD | Hours |
|---|---|---|---|---|---|---|---|---|
| GT19 | Nightly harness review cron on miguel-model-ops F12 | miguel-model-ops + coder packs | GT09 | cron isolated light; card posts nightly; first two reviewed by Casey | hub pack crons + skill | budget | 20 | 1 |
| GT20 | FOG section 2 + pack-authoring new hub/spoke + agent-memory archive note; ADR-009 Accepted | coder docs | GT12, GT19 | guide/runbooks PRs merged; ADR status Accepted | docs/operations FOG §2; docs/runbooks pack-authoring + agent-memory; ADR-009 | budget | 20 | 1 |
| GT21 | Closeout + retro cards | main | GT20 | EPIC DoD ticked; residual cards filed; board archive rules | EPIC text; retro card | budget | 5 | 0.5 |

### Planning board cards (this board)

| # | Unit | Owner | Notes |
|---|---|---|---|
| P3 | Plan document (this file) | main | plan-mode review before lock |
| P4 | cards-from-plan | main | only after plan_lock_at |

## 6. Verification and acceptance

- P1: pack CI + axle chart/sidecar/control-api tests green; status note lists PR URLs; no hub archive executed.
- P2: after Casey go-ahead — one binding, seven seats reachable by sessions_send, archive audit row, Carlos answers from seed MEMORY.
- P3: canary on spoke-base 0.4.0; signed specialist route prove; marketing REPORT without HOLD.
- P4: seat-activation E2E within one hour of request (merge class allowing).
- P5: two nightly cards; FOG §2 updated; ADR-009 Accepted.
- Reviewer opens: this plan, PR diffs, EPIC checklist, HR01 decisions.

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | **525 USD** LLM (sum of §5 Est. USD) + ~6 runner hours + ~2 Casey hours | PRD §9 basis; **arithmetic sum GT01–GT21 = 525** (P1 250 + P2 75 + P3 75 + P4 80 + P5 45); re-baselined 2026-09-25 after plan-mode review | **788** (1.5×) |
| Run cost monthly | 0 added; bootstrap tokens per hub turn expected −⅓ after F6 | idle seats free; leaf model cheaper fan-out; five fewer bot connections | n/a |
| Cost avoided | session store growth (backlog C8); multi-bot thread confusion | platform-improvement-backlog C8 | — |

Per-card development rows are in section 5 (estimate_usd column). **Sum of GT01–GT21 estimate_usd = 525** (not 350). EPIC should stamp estimate_usd 525 / cap_usd 788 at plan_lock.

## 8. Risks, rollback and open questions

| Risk | L / I | Mitigation or rollback |
|---|---|---|
| Pack lists widen tools/skills vs doctrine | M / M | render deny; chart diff tests; N2 |
| Lost notes at hub rebuild | M / H | backup first; Casey gate; archive readable; Planka is SoR |
| Fan-out cost on primary model | M / M | leaf default; maxConcurrent; F12; key budget |
| Announce loss on restart | M / M | results on cards; N3 between-turns only |
| Treating #315 as auto-merge | L / H | human merge (ADR path); Gabriela residual |
| cards-from-plan before plan lock | L / M | refuse until plan_lock_at |

Rollback: revert pack/chart/fleet PRs; restore archive trees per runbook addition in GT20.

Open questions (Casey, HR01 only):

- **O1** Sonya bot remove now vs after ticket wake — rec: now
- **O2** archive not indexed vs second legacy tree — rec: archive not indexed
- **O3** leaf alias catalog target — rec: cheapest non-reasoning (hub: Gemini 2.5 Flash)
- **O4** any hub specialist direct channel — rec: none

## 9. Sources

- brightwire-ai/axle#315 — ADR-009 + gateway templates PRD v0.1
- brightwire-ai/axle:docs/prd/gateway-templates-prd.md @docs/gateway-templates
- brightwire-ai/axle:docs/adr/ADR-009-gateway-agent-shape.md @docs/gateway-templates
- brightwire-ai/axle:docs/templates/plan-template.md
- brightwire-ai/axle:docs/plan/hub-agent-capabilities-plan.md — cost basis
- brightwire-ai/axle:docs/prd/reviewer-seat-prd.md — triad parent
- ADR-006 / ADR-007 — operating model; canary
- Gabriela prd REVIEW approve 2026-09-25 (governance)

## Implementation status

- 2026-09-25 — plan drafted after the PRD was approved; draft runner pull request opened.
- 2026-09-25 — Gabriela plan-mode APPROVE; cost re-baseline header/§7 to **525 / cap 788** (row sum was 525, not ≈350); plan_lock_at after EPIC stamp; #317 close-without-merge; P1 cards after lock; hub/P2 blocked on HR01.
- 2026-09-29 — P1 complete (GT01–GT08); GT02/GT04/GT05 rewritten from the runner PRs; status note `docs/status/2026-09-29-gateway-templates-p1.md`.
- 2026-09-30 — P2 complete: hub on pack 0.3.0, one chat seat, archived (`archive/personas/gt12-2026-09-30`) and reseeded; archive moved into compose-config at boot (#547); ADR-009 Accepted (#552).
- 2026-09-30 — P3 complete: spoke-base 0.4.0 (GT13); tenant-a canary on the triad, soak, signed peer-route reply on hub-chat (GT14); Brightwire marketing repair delivered (GT15, `pack.seedRosterWorkspaces`).
- 2026-09-30 — P4 complete: `seat-activation` kind and bounds (GT16), Seat plan + Diego's skill (GT17), canary E2E in 71 min with follow-ups (GT18; PRD section 13).
