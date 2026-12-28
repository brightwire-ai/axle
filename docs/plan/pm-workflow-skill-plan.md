# Project management workflow: skill plan (draft v0.1)

Date: 2026-09-24 · Author: the coordinator seat · Status: draft

Corrected 2026-09-24 ~22:00 UTC against the live state (run-turn proven on the hub, watchdog fix, hub comment mode, hub-first order).

Sources, all read-only at origin/main:
- agent-packs 97c23fc, axle cecf857, your-org-fleet 0279f40, all refreshed today. Live facts verified 2026-09-24 ~22:00 UTC override them: earlier changes are merged and deployed.
- your-org-content `crons.yaml` and `dashboards/` at d9007d5, read through the GitHub API.
- The hub board "Spoke project workflow v1" snapshot `board.json` (2026-09-24 12:24) in the session scratchpad.
- Related plans on axle main:
  - spoke-to-hub tickets: PRD `docs/prd/spoke-hub-tickets-prd.md` (#267) and plan `docs/plan/spoke-to-hub-resolution-plan.md` (#268);
  - reviewer seat: `docs/prd/reviewer-seat-prd.md` and `docs/plan/reviewer-seat-plan.md`;
  - Hub Pulse: `docs/plan/hub-pulse-plan.md`.
- Fleet policy files: `policies/merge-classes.yaml` and `policies/model-allowlist.yaml`.
- PRs:
  - agent-packs #62 (merged: a repo documents provider in the prd-draft family);
  - an earlier change (draft: the hub pack 0.2.2 migration with the repo documents provider; supersedes #347);
  - an earlier change (merged: the multi-provider LiteLLM catalog);
  - an earlier change (open: the persona state carry for the governance → reviewer rename);
  - an earlier change (merged: the sidecar calls the gateway `agent` RPC over localhost; sidecar image 2b9762f3, pinned by an earlier change);
  - an earlier change (merged: the run-turn default model is `litellm/default`; control-api 796250ee, pinned by an earlier change);
  - an earlier change (merged: mcp-planka returns read results as structuredContent; image e743482e, pinned by an earlier change);
  - an earlier change (merged: the Control API reads structured results and audits non-JSON; the workflow-v1 list profile maps the two old hub boards);
  - an earlier change (merged: restores `charts/axle-spoke/values.yaml` and `tools/migrate/convert-overlay.py`, which #261 gutted);
  - an earlier change (merged: hub-boards SMTP for Planka mention e-mail);
  - an earlier change (merged: the hub becomes a sweep and fast-path tenant; canary removed);
  - an earlier change (merged: pins sidecar 2b9762f3 and mcp-planka e743482e);
  - an earlier change (merged: pins control-api 796250ee);
  - an earlier change (merged: the hub in comment mode since 2026-09-24 20:02 UTC).

Citation shorthand:

- Repository prefixes: `ap:` agent-packs, `axle:`, `fleet:` your-org-fleet, `bwc:` your-org-content.
- `<skill>:N` is `ap:spoke-base/skills/<skill>/SKILL.md` line N. `hub/<skill>:N` is `ap:hub/skills/<skill>/SKILL.md` line N.
- `sweep.js`, `fastpath.js`, `directives.js`, `runners.js`, `reporting.js`, `reviews.js`, `requests.js`, `app.js` and `server.js` are under `axle:services/control-api/src/`.
- `template.ts`, `summary.ts` and `mcp server.ts` are under `axle:services/mcp/planka/src/`. `handlers.js` is `axle:services/sidecar/src/handlers.js`.
- `producer.mjs` is `axle:charts/axle-spoke/files/dataset-producer/producer.mjs`. An identical copy is under `axle:services/dataset-producer/`.
- `schema` is `ap:schemas/card-state.v1.json`. The schema lives in agent-packs, not in `axle:schemas/`.
- `PRD` is `axle:docs/prd/spoke-project-workflow-prd.md` and `plan.md` is `axle:docs/plan/spoke-project-workflow-plan.md`.
- `tickets plan` is `axle:docs/plan/spoke-to-hub-resolution-plan.md`.
- `RS PRD` is `axle:docs/prd/reviewer-seat-prd.md` and `RS plan` is `axle:docs/plan/reviewer-seat-plan.md`.

ID prefixes. They are chosen so they cannot collide with the PRD's or the board's:

| Prefix | Meaning |
|---|---|
| F | finding |
| SK | change to an existing skill |
| NS | new skill |
| RB | runbook item |
| PF | platform follow-up |
| SC | scenario eval |
| DQ | decision for Casey |

Decisions made elsewhere are cited as follows:
- `PRD-D7` is decision D7 of the workflow PRD, and `RS-PRD-D3` is decision D3 of the reviewer-seat PRD.
- TKnn, RSnn and HPnn are cards in the tickets, reviewer-seat and Hub Pulse plans. Cnn and MCnn are hub board cards.
- P1-P4 are only ever the planning cards of a project board.

---

## 1. Purpose and scope

**Purpose.** This plan lists the skill work the standardized project-management workflow needs to run unattended on the hub and on spokes. It covers:
- what changes in each existing skill and which new skills are justified;
- the platform work those skills depend on;
- how the work is tested and rolled out;
- how the process is measured and improved.

**In scope:**

- **Spoke-base stage skills:** `project-intake`, `prd-draft`, `critical-review`, `implementation-plan`, `cards-from-plan`, `card-execute`, `coder-dispatch`, `human-gate`, `project-close`, `workflow-board`.
- **Spoke-base reference and support skills:** `board-conventions`, `work-topology`, `wiki-upkeep`, `cron-job-authoring`, `report-skill-bug`, `spoke-admin-standing`, `email-triage`, `spoke-fleet-comms`, `client-skill-authoring`, `session-concurrency-guardrails`, `memory-topology`.
- **Hub skills that touch the workflow:** `plan-document`, `hub-delegation-router`, `agentops`, `support-triage`, hub `wiki-upkeep`, `cost-review`, `model-perf-audit`, `pack-authoring`, `fleet-health`, `hub-docs-authoring`, `hub-fleet-comms`.
- **Department skills that restate the workflow:** the marketing set and `fireflies-meeting-analysis`. Also the archetype adapters that PRD 9.1 (`PRD`:654) assigns to the department packs.
- **Persona default files** that still bind retired skills or carry heartbeat checklists.
- **The card-state schema.**
- **The three thin spots Casey named:**
  - a human entry point for kicking off a PRD;
  - process self-improvement: retro, then periodic review, then skill PRs, measured by stall rate, cycle time, cost variance and human interventions;
  - loop observability.

**Related programmes.** This plan depends on three programmes and does not re-plan them. Section 5.4 names every item where they meet.
- **Tickets plan (TK01-TK52).** It covers the wake path proof (TK01; settled live on the hub as the sidecar calling the gateway agent RPC, an earlier change), `TICKET_RULES` by board kind, the `fleet-support` writer identity, a dead-man alarm and the `hub-ticket` / `ticket-*` skills. It also claims spoke-base 0.4.0 and hub 0.3.0 for its T3 exit (`tickets plan`:218).
- **Reviewer-seat plan (RS20-RS41).** It adds a reviewer wake for PR reviews, removes the built-in LiteLLM reviewer and adds a human identity registry.
- **Hub Pulse plan (HP03, HP04).** It adds the fleet projects read model and a process-health page.

**Out of scope:** writing platform code, pilot content and the Planka project restructure itself (C73, the candidate hub pilot for section 5). Per-persona Planka identities (C13, C74) are live on the hub and all 7 tenant spokes. The hub pack 0.2.2 reviewer-seat migration (earlier changes, card F1) is in flight and is not re-planned here.

**Headline.** The stage doctrine is mostly sound, but the loop is still open. Its parts now run live on the hub: the sweep and fast path in comment mode, and one hand-issued run-turn. The loop has not closed anywhere yet.

- **No persona is woken by the loop anywhere.** The only live wake was a hand-issued run-turn test on the hub (directive f8feb2ed). The hub fast path reports "would be woken (mode comment)".
  - No tenant runs in act mode.
  - The sweep is built without its directive client.
  - `run-turn` has completed once on the hub gateway (directive f8feb2ed, gateway-rpc, persona main; an earlier change, sidecar 2b9762f3 via an earlier change), so TK01 is settled. C21 acceptance 3 (ten forced findings for under USD 0.50) has not been run.
- **Wake routing picks the wrong seat** in the common hand-offs: QA, review verdicts and human answers.
- **Bounded turns cannot do the work the skills ask of them, and they have no cost cap.**
- **Self-improvement has no process review.** The metrics are null, and there is no working route from a retro to a skill PR.

About a third of the fixes are skill-side. The rest are 37 platform follow-ups in five waves, and three of them belong to the related programmes. Section 5 defines a minimum viable loop: Waves 0 and 1 plus the matching skill fixes. It closes the loop on one hub pilot or scratch project (for example the C73 restructure) before anything else is scheduled. tenant-a-energy follows, then brightwire, then the rest. Where spoke documents live is phase two.

---

## 2. Architecture

### 2.1 The split

| Concern | Owner | Where |
|---|---|---|
| Detect stalls, waits, overdue cards, overruns, OWNS overlaps | Platform, no model | `sweep.js` (hourly, 12 rules today) |
| Notice events (mention, report or review, human comment) | Platform, no model | `fastpath.js` (every 5 min) |
| Route a finding or event to the right seat by role | Platform | `sweep.js` / `fastpath.js` routing (PF-05) |
| Wake a persona for one bounded, budget-capped action | Platform | run-turn directive (`directives.js`) → sidecar (`handlers.js`) → gateway agent RPC |
| Change code and open PRs; request and record reviews; merge | Platform | runners (`runners.js`), runner reports (`reporting.js`), review broker (`reviews.js`, which wakes the reviewer seat after RS22) |
| Tell a human | Platform | Planka @mention e-mail (C14; live on the hub via an earlier change; spokes have no Planka SMTP yet) |
| Count and measure everything | Platform | sweep read model → `producer.mjs` → `projects` dataset → Pulse |
| Decide what to do at each stage: write a card, review, gate, close, judge a retro | Skills | the stage skills plus `board-conventions` |

Skills never schedule, poll, count time, compute metrics or keep a registry. Platform code never decides content, acceptance or whether work is good.

Routing between personas is the platform's job and is done by role: the reviewer of record, the implementer, the dispatcher. @mentions are for humans. Until PF-05 lands, skills use an assignment plus an @mention as the interim hand-off (SK-01).

### 2.2 Why: legacy lessons

| Legacy failure | Evidence | Rule now |
|---|---|---|
| An LLM watchdog ran 2,907 times in 20 days at USD 0.085 per run and always found stale=0. That is about USD 12 a day. The watchdog was 69% of spend. | PRD 5.6 (`PRD`:447-451) | Supervision is deterministic code. A model runs only when a rule fires, and every model turn has a budget (PF-07). |
| 37 of 41 work-in-progress cards stalled for more than 14 days while the in-skill loop ran (project-loop, planka-domain-loop, agent-loop-hardening) | PRD 5.6; `axle:docs/plan/skill-triage-2026-09-20.md`:115, 223 | A skill cannot enforce its own loop. The platform detects and escalates. |
| A 175-board registry; boards never closed | `PRD`:81, 196 | Coverage by query (boards with an EPIC); archive at close |
| A 911-line `planka-pm-protocol` with drifting copies; six brief shapes | `PRD`:127, 132, 146 | One reference skill, thin stage skills, one brief shape, and names spelled once in code (`PRD`:696) |
| `[[loop:*]]` comment markers | `PRD`:165-167 | A typed `## STATE` block (card-state.v1) plus five comment shapes that code parses |
| A 19-hour session of 1,406 turns | `PRD`:197 | Bounded turns with timeouts. PRD 5.6(2) also promised per-turn cost and tool-call caps; the code has none (`directives.js`:34), so PF-07 adds them. |
| "Woken, never acted" (Diagram Golden Gym) | `PRD`:201 | Every turn ends in a durable board action, and the platform records whether it did. It does not yet (F17, F21). |
| One bot identity for every write | `PRD`:30-31 | Per-persona Planka identity (C13; live on the hub and all 7 tenant spokes) and one platform writer identity (PF-35; today the hub watchdog writes as user carlos, and a dedicated sweep identity is a follow-up) |

### 2.3 Diagram

```text
 HUMAN                SKILLS (judgment, inside a persona turn)          PLATFORM (the loop: code, no model)
 -----                ----------------------------------------          -----------------------------------
 chat / e-mail --->   project-intake (step 0 capture) -> prd-draft,
                      critical-review, implementation-plan, cards-from-plan,
                      card-execute, coder-dispatch, human-gate, project-close,
                      workflow-board; process-review (hub, monthly)
                             |  cards, ## STATE, REPORT / REVIEW /
                             v  DECISION NEEDED, assignments, moves
                  +----------------- Planka board (the bus) -----------------+
 e-mail <-@mention| lists = states | labels | ## STATE (card-state v1.1)     |<-- ## SWEEP comments, labels, moves
 answer on card ->| shapes: REPORT REVIEW DISPATCH DECISION-NEEDED SWEEP      |--> fast path (5 min), sweep (1 h)
                  +----------------------------------------------------------+          |
                             ^                                                          | finding or event,
                             | one bounded turn: budget-capped, lane follows            | routed by role
                             | the seat, >= 1 durable action, outcome recorded          v
                             +---- persona <-- gateway agent RPC <-- sidecar <-- run-turn directive
                  runner job -> PR -> reviewer-seat wake (RS22) -> merge -> ## REPORT coding-agent on the card
                  sweep read model -> dataset producer -> projects + loop datasets -> Pulse (spoke and hub)
```

### 2.4 The contract between the halves

The two halves meet at a set of names:
- list and label names;
- comment shapes;
- sweep rule names;
- STATE fields;
- where each threshold lives.

PRD 9.3 makes the template the one place that spells the names (`PRD`:696). Today they are spelled again in `board-conventions`, `sweep.js`, `fastpath.js`, `summary.ts`, `producer.mjs` and the schema. The reviewer-seat and tickets plans add more shapes: `## DECISION needed` and `## DECISION approve|reject` (RS31, RS32) and `## TICKET` (TK12).

Nothing checks that the copies agree (F35). The rule from now on:
- names live in code (`template.ts` constants and the rule table);
- `board-conventions` quotes them for personas;
- a conformance test (PF-12, Wave 1) fails when any copy differs;
- skills say where thresholds live and never copy their values.

---

## 3. Inventory

### 3.1 Workflow skills

**Deployed state.**

| Seat | Pack running | Skill content it carries | Behind main by | Source |
|---|---|---|---|---|
| Hub | hub 0.1.6 | spoke-base 0.2.0 | most of the 0.3.x stage-skill work | `fleet:hub/agents-values.yaml`:23-25 |
| Brightwire | tenant-example 0.1.8, built from agent-packs b86049b | spoke-base 0.3.3 | #62 only (prd-draft, implementation-plan, critical-review, cards-from-plan) | `fleet:spokes/example/values.yaml`:26-32 |
| tenant-a-energy | tenant-a-energy 0.1.5, built from agent-packs dd87203 | spoke-base 0.3.2 (`git show dd87203:spoke-base/pack.yaml`) | #53 (board-conventions) and #62 | `fleet:spokes/tenant-a-energy/values.yaml`:21-28. The comment at :33-35 still says 0.2.0 from the 2026-09-22 release and is stale. |

On main the packs are at spoke-base 0.3.4, hub 0.2.2, tenant-example 0.1.9 and tenant-a-energy 0.1.5. Two things must happen, in this order, before the hub can move to hub 0.2.2:
1. An earlier change (open; 47 tests pass on Linux/Python 3.11) must merge, and Casey must work the checklist on Planka card F1 1871447878220646244: token mints, disk snapshot, directives B and A, then the governance → reviewer state carry. The fleet side is draft #354 (supersedes #347).
2. At the pin itself, `governance` is swapped for `reviewer` in agentToAgent and in `reviewer.persona` (`fleet:hub/values.yaml`:265).

Evals: every fixture is a static marker check against `SKILL.md`. Live mode is a TODO (`ap:tools/eval-skill.sh`:23-26). CI (`ap:.github/workflows/ci.yml`:11-114) runs the following per pack:
- gitleaks, build-pack --check, validate-pack, lint-skill, eval-skill and compose-pack;
- a tooling self-test;
- the layering-law check;
- the signature tooling test;
- an image build with a layout check.

`scripts/test_card_state.py` is not among them.

| Skill | Pack | Version / lines | Stage | Purpose | Eval coverage | Plan |
|---|---|---|---|---|---|---|
| board-conventions | spoke-base (hub inherits) | 1.2.0 / 342 | all (reference) | Quotes lists, labels, STATE, brief, comment shapes, writers, tools | 13 static cases; `test_card_state.py` not in CI | Revise (SK-01) |
| project-intake | spoke-base (hub inherits) | 1.1.0 / 116 | 1 | Request → board, EPIC, P1-P4, one question round; gains step 0 kickoff capture | 7 static | Revise (SK-02) |
| prd-draft | spoke-base (hub inherits) | 1.1.0 / 129 | P1 | PRD in the documents provider (gdrive, sharepoint, repo) | 6 static | Revise (SK-03) |
| critical-review | spoke-base (hub inherits) | 1.1.0 / 134 | P2, P3, QA, code | Independent verdict on a different model family | 6 static | Revise (SK-04) |
| implementation-plan | spoke-base (hub inherits) | 1.1.0 / 117 | P3 | P0 research, plan, EPIC stamps | 6 static | Revise (SK-05) |
| cards-from-plan | spoke-base (hub inherits) | 1.1.0 / 110 | P4 | Cut work cards with STATE, brief, labels, checklist | 5 static | Revise (SK-06) |
| card-execute | spoke-base (hub inherits) | 1.0.0 / 99 | 5 | Work one persona card; exit to QA, Question or Blockers | 6 static | Revise (SK-07) |
| coder-dispatch | spoke-base (hub inherits) | 1.0.0 / 129 | 5 | Runner brief and fork on failure | 5 static; the tool check reads deny lists only | Rewrite the API section (SK-08) |
| human-gate | spoke-base (hub inherits) | 1.1.0 / 104 | 7 | `## DECISION NEEDED`, wait, resume | 6 static | Revise (SK-09) |
| project-close | spoke-base (hub inherits) | 1.0.0 / 90 | 8 | Closeout, residuals, retro, archive | 4 static | Revise (SK-10) |
| workflow-board | spoke-base (hub inherits) | 1.1.0 / 104 | standing boards | Monday pull, overdue, publish gate, Friday rollup | 6 static | Revise (SK-11) |
| work-topology | spoke-base (hub inherits) | 2.0.0 / 110, plus about 690 lines of scripts | plan, cut, close | Four topologies | Verification is `scripts/test_work_topology_tools.py`, which pins the legacy T-id vocabulary; the 2-case fixture never runs | Rewrite (SK-12) |
| wiki-upkeep | spoke-base | 1.0.0 / 146 | reads closeout and rollup reports | Daily wiki PR by the scribe | 4 static | Revise (SK-13) |
| cron-job-authoring | spoke-base | 1.0.0 / 113 | guard | Cron cost and shape rules | 2 static | Small edit (SK-14) |
| report-skill-bug | spoke-base | 1.0.0 / 93 | spoke → hub | Skill defect request; TK32 turns it into a `skill-issue` wrapper | static | Coordinate with TK32 (SK-15) |
| spoke-admin-standing | spoke-base | 1.0.0 / 87 | admin duties | Standing approvals, including `skill-promotion` (:40) | static | Small edit (SK-15) |
| email-triage | spoke-base | 1.0.0 / 98 | inbound e-mail | Classify and route; creates a "work item (board card)" (:46-52) | static | Route multi-step asks to intake (SK-18) |
| spoke-fleet-comms | spoke-base | 1.0.0 / 101 | spoke → hub | Request kinds, including `skill-promotion` (:46) | static | No change here; TK32 trims it |
| client-skill-authoring | spoke-base | 1.0.0 / 93 | spoke → hub | `skill-promotion` requests (:66, 84-85) | static | No change; it is the process-change channel (DQ-13) |
| session-concurrency-guardrails | spoke-base | 1.0.0 / 87 | chat sessions | One thread, one session | static | One line on per-card sessions (SK-18) |
| memory-topology | spoke-base | 1.0.0 / 246 | plan-time stamp | Memory planes, including Planka shared state | static | Review only; no change planned |
| plan-document | hub | 1.0.0 / 122 | off-board PRD | PRD or plan as a draft PR from hub chat | 6 static | Retire after the hub pin and an earlier change (SK-16, DQ-07) |
| hub-delegation-router | hub | 1.0.0 / 115 | hand-offs | Routing table, brief packet. PRD 9.1 drops it (`PRD`:655); triage keeps it. | 1 static | Trim or retire (SK-16, DQ-18) |
| agentops | hub | 1.0.0 / 70 | plan stamps | AgentOps checklist | 1 static | Retire and fold in (SK-16) |
| support-triage | hub | 1.0.0 / 70 | spoke requests | Drains the request queue "on the support cron" (:7), which does not exist | static | Trigger fix; coordinate with TK32 (SK-16) |
| wiki-upkeep (hub) | hub | 2.0.0 / 137 | daily | Hub wiki PR | static | Add loop and process lines (SK-16) |
| cost-review, model-perf-audit | hub | 1.0.0 / 54, 1.0.0 / 48 | weekly | Spend and model reviews | static | Fix the trigger (SK-16) |
| pack-authoring | hub | 1.0.0 / 72 | skill-promotion → PR | Opens pack PRs from approved promotions (:6) | static | Require evidence and a fixture case (SK-16) |
| fleet-health | hub | 1.0.0 / 64 | alerts, nightly rollup | Reliability doctrine, owned by mateo-reliability | static | Add a loop-health signal table (SK-16) |
| hub-docs-authoring | hub | 1.0.0 / 51 | docs PRs | Runbooks, status notes, ADRs, plan updates | static | Takes ADRs and design notes from plan-document (SK-16) |
| hub-fleet-comms | hub | 1.0.0 / 60 | hub → spoke | Hub side of requests | static | No change here; TK32 trims it |
| hub-ticket, ticket-triage, ticket-resolve, ticket-close | spoke-base / hub | planned (TK30, TK31) | spoke → hub blockers | Tickets | n/a | Owned by the tickets plan; stage skills point at `hub-ticket` for hub blockers once it ships |
| marketing-team-collaboration | departments/marketing | 1.2.0 / 500 | all (marketing) | Seats, EDGE hand-offs, T8 closeout | 1 static | Rewrite; the craft gates become the content-and-website adapter (SK-17, NS-02) |
| marketing-design-qa, -adversarial-critique, -art-direction, -pageforge-author, -wireframe, golden-reference-pack | departments/marketing | 1.0.0 (173, 108, 159, 130, 254, 336 lines) | craft gates | Craft QA and building | 1 static each | Channel fixes (SK-17) |
| fireflies-meeting-analysis | departments/sales | 1.0.0 / 115 | intake of action items | Transcripts → CRM and cards | 1 static | Board placement (SK-17) |
| process-review | new (hub first) | n/a | monthly | Retro judgments plus platform metrics → proposals | n/a | New (NS-01) |
| dashboard-, memo-and-deck-, content-and-website-adapter | new (departments) | n/a | plan, review | Archetype acceptance and gates (`PRD`:654) | n/a | New (NS-02) |
| google-drive-client | new (spoke-base or a department pack) | n/a | P1, P3 | The gdrive document skill that PRD 7.4 names (`PRD`:613) | n/a | New (NS-03) |

The human kickoff entry point is step 0 of `project-intake`, not a separate skill (section 5.2). There is no loop-health skill. `fleet-health` gains the signal table, and the alert itself is deterministic (PF-10).

### 3.2 Platform components

| Component | Where | Trigger | Mode today | Main findings |
|---|---|---|---|---|
| card-state.v1 schema | `ap:schemas/card-state.v1.json` (298 lines) | parsed by `summary.ts`:23-34, never validated | n/a | F36-F42 |
| mcp-planka template and `planka_board_summary` | `template.ts`, `summary.ts`, `mcp server.ts` (mcp-planka 0.7.0) | intake, and every sweep tick | live; read results come back as structuredContent since an earlier change (image e743482e, an earlier change). Before that, reads were clipped at 12,000 chars into invalid JSON and every tenant saw boards:0 | F30, F37, F38, F43 |
| Deterministic sweep | `sweep.js` (715 lines) | every 3600 s for tenants in `SWEEP_TENANTS` | hub comment since 2026-09-24 20:02 UTC (an earlier change added the hub and removed canary; an earlier change set comment); brightwire and tenant-a-energy report (`fleet:hub/values.yaml`:296-302). Reads work since an earlier change. The sweep is built without a directives client (`server.js`:131), so act mode cannot wake. | F02, F21-F34 |
| Fast path | `fastpath.js` (340 lines) | every 300 s, 900 s cooldown per card (act mode only) | follows the tenant mode (`fastpath.js`:182); verified on the hub in comment mode on 2026-09-24; constructed with a directives client (`server.js`:134) | F06-F14, F34 |
| Bounded turn | `directives.js`, `handlers.js` | act mode only | completed once on the hub gateway (directive f8feb2ed, gateway-rpc, status ok, 16.4 s; earlier changes); default model `litellm/default` (earlier changes); C21 acceptance 3 not run | F15-F20, F93, F94 |
| Runners, reporting, review broker | `runners.js`, `reporting.js`, `reviews.js` | POST `/api/runners` (hub) or `/api/tenants/<slug>/runners` | live; built-in LiteLLM reviewer runs as `governance` | F22, F96, section 4.7 |
| Human gate by mention e-mail | Planka SMTP (C14); `fleet:bootstrap/values/hub-boards.yaml`:40-47 | card @mention | live on the hub (an earlier change); a test mention reached Casey on 2026-09-24; spokes have no Planka SMTP yet | F14 |
| Projects read model, producer, Pulse | GET `/api/tenants/<slug>/projects` (`app.js`:181-188); `producer.mjs`; `bwc:dashboards/projects-overview.json`, `process-health.json` | CronJob `7 * * * *` on brightwire and tenant-a-energy | C50, C51 in Review; hub read model planned (HP03) | F68, F76-F80 |
| Pack-declared crons | `charts/axle-spoke` pack-crons applier (C06, done) | chart render | only `hub-wiki-upkeep` is declared (`ap:hub/pack.yaml`:327-331); spokes run `crons.prune: false` | F81, F98 |
| Fleet loop config | `fleet:hub/values.yaml`:286-316 | n/a | spend off, webhook off, no runtime pause | F01, F03, F04, F97 |
| Persona seats and agentToAgent | `ap:spoke-base/pack.yaml`:224-277; `ap:tenants/*/pack.yaml`; `axle:charts/axle-spoke/values.yaml`:251-257 (agentToAgent off by default) | compose | tenants drop the triad; Brightwire sets no agentToAgent | F47-F50 |
| Merge gating | `fleet:policies/merge-classes.yaml`; `fleet:hub/values.yaml`:279, 284 (agent-packs routine and auto-merge on `**`) | review approve | `mergeclasses.js` is imported by nothing; MC21 is in Ready | F97 |
| Tickets (planned) | tickets plan TK10-TK25 | tickets API; `TICKET_RULES` | not built | F99 |

---

## 4. Findings

Severity:
- **high:** the loop or a required outcome fails;
- **medium:** wrong behaviour on a common path;
- **low:** clarity or rare paths.

Evidence uses the shorthand above.

### 4.1 The loop is open today

| ID | Finding | Evidence | Sev |
|---|---|---|---|
| F01 | No tenant runs in act mode. The hub has run comment mode since 2026-09-24 20:02 UTC (an earlier change), and brightwire and tenant-a-energy run report mode. The fast path follows the tenant mode, so the watchdog issues no bounded turn anywhere, and a human's answer on a card wakes nobody. On the hub the fast path instead posts `## SWEEP HUMAN_COMMENT … owner carlos (hub main) would be woken (mode comment)` within 5 minutes. The only live run-turn so far is the wake-test directive f8feb2ed (F93). | `fleet:hub/values.yaml`:296-306; `fastpath.js`:182, 283; an earlier change | high |
| F02 | The Sweep is constructed without `directives`, so even in act mode its 10 "turn" rules wake nobody. Only the fast path gets directives. The tests pass a stub, which hides the gap. | `server.js`:131 vs 134; `sweep.js`:597; `axle:services/control-api/test/sweep.test.js`:522 | high |
| F03 | Spend is disabled. OVER_ESTIMATE and OVER_CAP never fire, `window_spend_usd` stays null and cost variance is null. | `fleet:hub/values.yaml`:311-314; `sweep.js`:549-557 | high |
| F04 | The Planka webhook is off, so the 5-minute poll is the only event path. | `fleet:hub/values.yaml`:307-310 | low |
| F05 | The values comment ties the hub act-mode switch to "hub card C75". The hub board uses C75 twice: for the hub-loop card and for a "Fleet-wide Vision Capability" card from another session. The reference is therefore ambiguous. Renumber one of them, and have the comment name the hub-loop card by id. | `fleet:hub/values.yaml`:300-301; `board.json` | low |
| F93 | `run-turn` has completed on a live gateway once. It was the hub wake test, directive f8feb2ed: received 19:46:48 UTC, finished 19:47:05, transport gateway-rpc, status ok, deliver false, durationMs 16390. It left exactly one `## REPORT wake-test ok` on hub test card 1871391833720882954, authored by carlos, and the governed-gateway audit shows persona=main. The execution path is settled as RPC. The sidecar calls the gateway `agent` RPC over localhost (an earlier change, merged; sidecar image 2b9762f3 pinned by an earlier change). That answers TK01 ("sidecar execution path (RPC vs CLI)"). The reviewer-seat P0's finding that the CLI path was absent no longer matters. What is still open: C21 acceptance 3 (ten forced findings for under USD 0.50) has not been run. | `tickets plan` TK01, TK02; `RS plan`:17; `board.json` (TK01, C21); an earlier change; an earlier change (sidecar 2b9762f3) | medium |
| F94 | Platform turns have no USD cap and no tool-call cap. There is no per-tenant or per-card turn budget, and no way to pause the loop at runtime. PRD 5.6(2) requires a per-turn cost cap and a tool-call cap, and O2 is still open. | `directives.js`:34 ("no USD cap per run"); `PRD`:434-436; `fleet:hub/values.yaml`:286-316 (no pause) | high |

### 4.2 Wake routing

| ID | Finding | Evidence | Sev |
|---|---|---|---|
| F06 | A QA exit wakes no reviewer. A REPORT event fires only when the author differs from the owner, and the owner is the first assignee, which is the implementer. After 24 h, QA_WAIT wakes the implementer with "review and move to Done", which invites self-approval. | `fastpath.js`:82, 250; `sweep.js`:237, 286-290, 297; `card-execute`:58-62 | high |
| F07 | A review verdict wakes no author. The reviewer is P2's assignee, so its `## REVIEW` on P2 counts as the owner's own comment. `critical-review` has no hand-back step. | `fastpath.js`:82; `prd-draft`:56-67; `critical-review`:41-59 | high |
| F08 | The platform treats every assignee as an agent. A human assigned to a card becomes a "known agent": their comments stop being HUMAN_COMMENT events, and wakes can target their username. Human assignees are legitimate: PRD 5.4 wants the implementer's own Planka user on human units, and the schema has `owner_type: human`. The defect is in the platform, and RS31 already plans a human identity registry. Casey is assigned to 4 hub cards. | `sweep.js`:276-283; `fastpath.js`:60-80; `PRD`:366; `schema` owner_type; `RS plan`:20, 64; `board.json` | high |
| F09 | HUMAN_COMMENT wakes the first assignee, not the persona that opened the gate. | `fastpath.js`:79, 250; `board-conventions`:107 | medium |
| F10 | `coding-agent` REPORTs wake the EPIC owner, because coding-agent is skipped, rather than the seat that dispatched the runner. Engineering is a known agent only if the EPIC names it. | `sweep.js`:286-290; `axle:docs/runbooks/project-fast-path.md`:144; `project-intake`:113-117 | medium |
| F11 | The work card's `owner` (the reviewer of record) is read by no wake logic. | `sweep.js`:276-290; `cards-from-plan`:49 | medium |
| F12 | Planka username maps to agent id only by lowercasing and replacing `_` with `-`. The hub Planka user `carlos` is the gateway agent `main`. | `sweep.js`:273; `fleet:bootstrap/values/hub-boards.yaml`:96-97 | medium |
| F13 | Several things are not events: a new card, a new board, a list move, a `## DISPATCH`, and a card's first sighting. A human answer in the first tick after board creation is swallowed. | `fastpath.js`:30, 59-87, 240-243 | medium |
| F14 | Planka creates the notification e-mail from `@[Name](userId)` markup. The skills and the sweep write a plain `@username`, mcp-planka passes text through unchanged, and MENTION_RE matches only the plain form. The markup carries the display name and user id, so waking a persona on it needs a userId → persona map. HUMAN_NO_MENTION's `@\S` test already matches markup. Mention e-mail works on the hub only: hub-boards SMTP came with an earlier change, and Casey received a test mention on 2026-09-24. The spokes have no Planka SMTP yet, so no spoke mention sends e-mail. Nobody has yet checked whether a plain `@username` (not markup) sends e-mail on the hub. | `human-gate`:54-59; `axle:docs/runbooks/platform-mail.md`:118-125; `mcp server.ts`:385-392; `sweep.js`:218, 305; `fastpath.js`:31 | high (needs a probe on the hub) |

### 4.3 Bounded turns

| ID | Finding | Evidence | Sev |
|---|---|---|---|
| F15 | A turn is issued 7 Planka tools, and the message says "Do not call anything else". The allowlist exists only in the message text: the pack policy is the hard bound. There is no label, checklist, assignee, due date, `control_api_request` or domain tool. So these steps cannot finish inside a turn without disobeying the message: NEAR_DONE → project-close, cutting P4 cards, CODER_FAILED resubmits and human-gate label steps. | `sweep.js`:43-48, 298; `directives.js`:40-45; `handlers.js`:207-208 | high |
| F16 | Every turn is forced onto `litellm/default`, the reviewer seat included (its lane is gemini-2.5-pro), and `## TIER premium` is ignored. A review done in a turn runs on the author's model family. This, not the model catalog, is the platform blocker for independent reviews. | `directives.js`:46-50; `handlers.js`:252-257; `ap:spoke-base/pack.yaml`:34-40, 274 | high |
| F17 | Nothing checks the outcome. The directive is marked done when the gateway returns ok, whether or not the board changed. | `handlers.js`:285-289 | medium |
| F18 | The message tool is disabled in turns, so human-gate's origin-thread reminder cannot be posted from a turn. | `handlers.js`:259; `human-gate`:66-69 | medium |
| F19 | No stage skill describes being woken. It is not said that a turn is a supervision turn in the per-card session `agent:<id>:card:<cardId>`, what "one durable action" means, or how the idle acknowledgement works. `board-conventions` lists only the rule names. The per-rule expectation lives only in the turn text. | 0 hits in `card-execute`, `cards-from-plan`, `human-gate`; `board-conventions`:258-261; `sweep.js`:292-301; `fastpath.js`:107-117; `directives.js`:107 | high |
| F20 | The sweep and fast path call `Directives.create` without `validateRunTurnParams`, so hub narrowing is never applied. Only one directive can be in flight per tenant, so up to 5 wakes a tick queue behind each other and behind restart or diagnostic directives. | `directives.js`:83-108, 122, 172-191, 219-231 | low |

### 4.4 Stall detection and escalation

| ID | Finding | Evidence | Sev |
|---|---|---|---|
| F21 | Freshness is wrong in three ways, and together they bring back "woken, never acted". **Idle acknowledgement:** an `intentionally-idle` reply does not snooze the rule and counts toward `stalled`. **No-op turn:** a turn that does nothing leaves the sweep's own `## SWEEP <rule>` as the last comment, so that finding is never fresh again and never escalates. **Two rules on one card** (for example NO_REPORT and OVERDUE): their SWEEP comments take turns being the last comment, so one rule is always fresh. The card reaches `stalled` in about 3 hours with no turn involved. | `sweep.js`:190, 200, 562-568, 639-645, 663-669; `summary.ts`:13-19 | high |
| F22 | Runner-to-card linking reads only `runners.ticket`. The skills set `card-<cardId>` (`coder-dispatch`:41) and `<slug>-prd` (`prd-draft`:81), and neither links. The stored `card_id` is never selected, so CODER_FAILED and STOPPED_NO_REPORT stay silent. | `sweep.js`:153-159, 649-653; `runners.js`:537-540 | high |
| F23 | The EPIC is excluded from every per-card rule and from the Human Review comment fetch. An EPIC waiting on a human, or on unanswered intake questions, is invisible. | `sweep.js`:198, 535 | high |
| F24 | Several rules are missing: a card waiting in Blockers; a card that is ready but never dispatched (dependencies Done, no DISPATCH); a persona turn that ends without a REPORT; a status/list mismatch (which the schema says exists); more than 5 cards in progress; the peer SLA. | `sweep.js`:17; `schema`:19; `card-execute`:24-25, 45-50; `work-topology`:57 | high (ready-not-dispatched), medium (others) |
| F25 | HUMAN_NO_MENTION reads the literal last comment, SWEEP comments included. `## SWEEP HUMAN_WAIT` carries no mention, so the next sweep raises a false HUMAN_NO_MENTION. This comes from reading the code. The first live HUMAN_NO_MENTION, which the sweep posted on its own on the hub F1 Human Review card on 2026-09-24, was correct. | `sweep.js`:216-225, 303-307 | medium |
| F26 | When the last comment is a SWEEP comment, age falls back to the card's updatedAt or createdAt. Any non-SWEEP comment resets NO_REPORT, not only a `## REPORT`. | `sweep.js`:200, 210; `PRD`:419 | medium |
| F27 | CODER_FAILED keeps firing after a successful re-dispatch. | `sweep.js`:203, 232-235 | medium |
| F28 | Labels are computed but never applied. Act-mode moves set neither the `needs-human` label nor the status. OVER_ESTIMATE is a turn rather than a gate, and it mentions nobody. In comment mode (the hub today) a human-review finding @mentions the human, which sends an e-mail, without moving the card: the human is asked to decide on a card that is not at the gate. | `sweep.js`:50, 190-194, 304-305, 570-581; `fleet:hub/values.yaml`:302 | medium |
| F29 | Workflow boards (no EPIC) and boards whose EPIC is done are skipped by the sweep. The fast path skips workflow boards too. | `sweep.js`:524-525; `fastpath.js`:227 | high |
| F30 | `planka_board_summary` returns lastComment only for the first 60 cards sorted by list name. The active lists lose it first, which causes false STOPPED_NO_REPORT findings and missed events. | `mcp server.ts`:250-261; `summary.ts`:163; `fastpath.js`:239-246 | medium |
| F31 | Window spend is the whole tenant's spend since the EPIC was created, with no project or persona filter. This is PRD-D7's accepted design ("indicative, not accounting", `PRD`:244). Concurrent projects inflate each other's window, so cost variance is only readable when concurrency is recorded next to it. | `sweep.js`:550-556; `server.js`:131; `PRD`:244 | medium |
| F32 | Thresholds are fixed per tenant in the hub values (noReportHours 6, and so on). The skills say N comes from the plan, with a default of 4. | `sweep.js`:19-20, 67-81; `card-execute`:41-43 | low |
| F33 | The hub board holds three EPIC-titled cards: "Spoke project workflow v1", "Merge classes in the Control API" and "EPIC: tickets". The last has owner clean-casey and a non-JSON STATE. The summary takes the first by list sort. | `summary.ts`:163-166; `board.json` | medium |
| F34 | Comment mode has no cooldown: each event gets its own SWEEP comment, which also feeds F21, F25 and F26. | `fastpath.js`:276, 295, 303-311 | medium |

### 4.5 Contract drift: schema, template and names

| ID | Finding | Evidence | Sev |
|---|---|---|---|
| F35 | There is no cross-repo conformance test. List names, labels, shapes, rule names and fields are spelled in `board-conventions`, `template.ts`, `sweep.js`, `summary.ts`, `producer.mjs` and the schema. C12's promised comparison never landed. The reviewer-seat plan adds `## DECISION needed` and `## DECISION approve\|reject` (RS31, RS32), and the tickets plan adds `## TICKET` (TK12). The first differs in case from `## DECISION NEEDED`. | `plan.md`:192; `template.ts`:9-40; `sweep.js`:17-33; `summary.ts`:10; `producer.mjs`:120, 166-167; `RS plan`:64-65 | high |
| F36 | Nothing validates state blocks when they are written or read. 13 of the 42 blocks on the hub board are invalid. The failures: archetypes `pilot` and `module`; card ids `BW-CUT` and `E-MAIL-ID`; extra fields `board_home`, `budget_usd`, `blocked_by`, `kind` and `schema`; and owner `carlos (hub main)`. | `mcp server.ts`:321-352; `summary.ts`:23-34; `board.json` | high |
| F37 | The template's output fails the schema. Planning cards are numbered `P1`-`P4`, but the pattern needs 2-3 digits. prd, plan, estimate_usd, cap_usd, owner, human and other fields are null. Topology is pre-stamped `owner+reviewer`. | `mcp server.ts`:633-634; `template.ts`:73-92, 78; `schema`:16, 94-193 | medium |
| F38 | Planning card names differ. The template writes `P1 — Intake` and `P2 — PRD`. The skills and PRD 5.2 expect `P1 — PRD draft` and `P2 — PRD critical review`. | `template.ts`:53; `project-intake`:46-47; PRD 5.2 | medium |
| F39 | The producer reads STATE fields the schema forbids: review_rounds, review_reason_mix, rework_by_tier, human_interventions, sweep_overhead_pct, runner_id, runner_state and pr_url. No skill writes them. The fix is to compute them from comments and findings, not to have personas write them. | `producer.mjs`:121, 136, 148-152, 188, 195-197; `schema`:7 | high |
| F40 | The schema has no requester, no closeout/retro/merge role and no per-card report interval. The closeout card is found only by the word "closeout" in its title. | `schema`:7, 16; `sweep.js`:161-163; `project-close`:54 | medium |
| F41 | `test_card_state.py` and its examples are not in CI. `board-conventions` claims cap ≥ estimate is schema-enforced, but only the script checks it. | `ap:spoke-base/pack.yaml`:139; `ap:tools/eval-skill.sh`:62-77; `ap:.github/workflows/ci.yml`:35-48; `schema`:294 | medium |
| F42 | The schema lives only in agent-packs, so axle code cannot import it. | `git ls-tree` of both repositories | low |
| F43 | The Cadence card's JSON block is parsed as a STATE block and fails. `workflow-board` describes prose lines instead. | `template.ts`:101-111; `workflow-board`:31-35, 87-88 | low |
| F44 | Runner reports use kind `coding-agent` with a different body. The producer records `last_report_kind: coding-agent`. The mirror always satisfies STOPPED_NO_REPORT's "REPORT after end" test. | `reporting.js`:43-73; `summary.ts`:17-18; `sweep.js`:208 | medium |
| F45 | The dataset manifest's vocabulary is wrong. Its sweep_rule values (`stalled, over-estimate, missing-report, list-status-mismatch`) and its reason mix (`scope:2,tests:1`) match neither the rules nor the tags. | `axle:charts/axle-spoke/files/datasets/projects/manifest.json`:177, 222; `sweep.js`:17 | low |
| F46 | The `board-conventions` tool table still says "(R1) until then". It also says board_summary returns time in list and the last report, and it returns neither. | `board-conventions`:290-310; `mcp server.ts`:33-60, 257-260; `summary.ts`:96-111 | low |

### 4.6 Seats, permissions and deployment

| ID | Finding | Evidence | Sev |
|---|---|---|---|
| F47 | Every tenant pack declares `inherit: personas: none`, so no tenant has an engineering or reviewer seat. RS-PRD-D3 and D4 make the triad (main, engineering, reviewer) the floor on every gateway. Intake still defaults the EPIC reviewer to that seat. | `ap:tenants/example/pack.yaml`:35-36; `ap:tenants/tenant-a-energy/pack.yaml`:11-13; `RS PRD`:60-64; `project-intake`:84, 113-117 | high |
| F48 | The spoke-base engineering and reviewer seats lack `control_api_request`. coder-dispatch, code-mode review and repo documents all need it. The eval checks deny lists only, and no field ties a skill to a seat, so the fixtures pass anyway. | `ap:spoke-base/pack.yaml`:242, 259, 276; `ap:tools/eval-skill.sh`:14-24 | high |
| F49 | The Brightwire pilot driver, francisco-finance (Brightwire is third in the canary order, after the hub and tenant-a-energy), has `write: ask` on every Planka write, no `control_api_request`, no document client, and a deny on `planka_archive_board`. | `ap:tenants/example/pack.yaml`:350-376; `plan.md`:212 | high |
| F50 | `sessions_send` hand-offs fail fleet-wide, not only on the hub. | see the detail after this table | high |
| F51 | The current skills are not deployed on the hub: pack 0.1.6 carries spoke-base 0.2.0 content. The spokes are close: the repo documents provider change in agent-packs is now merged. Brightwire lacks only a pin that includes it, and tenant-a-energy lacks an earlier packs change and a pin with that provider. The hub 0.2.2 reviewer-seat pin is prepared, not merged. It waits on three things: an earlier change (the persona-state carry tool; 47 tests pass on Linux/Python 3.11); an earlier change (a draft that supersedes the earlier draft); and Casey's checklist on Planka card F1 1871447878220646244 (token mints, disk snapshot, directives B and A, carry). That earlier fleet draft is superseded by a draft belonging to the same prepared 0.2.2 migration. | section 3.1; an earlier change; an earlier change | high (hub), low (spokes) |
| F52 | The different-model-family rule is not met on spokes today: authors run Gemini 3 Flash and the review lane is Gemini 2.5 Pro. The fix is cheap. An earlier fleet change (multi-provider catalog) is merged, the review lane is a pack value, and the default model tier holds non-Gemini models (grok-4.5 among them). The remaining gaps: run-turn forces `litellm/default` (F16), validate-pack compares lane strings rather than model families, and nothing records which model the author used. | `fleet:bootstrap/values/llm-proxy.yaml`:93-95, 107-109; `fleet:policies/model-allowlist.yaml`:2-24; `ap:spoke-base/pack.yaml`:36-40; `ap:tools/validate-pack.py`:106-126 | medium |
| F53 | Archive at close is impossible. `planka_archive_board` is destructive tier, the governed gateway has no approval store, and the hub personas deny the tool by name. | `axle:services/mcp/planka/tools.yaml`:83-84; `axle:services/governed-gateway/src/server.ts`:228; `ap:hub/pack.yaml`:197; `ap:spoke-base/pack.yaml`:304-307 | high |
| F54 | `documents.provider` is still `none` on every spoke and on the hub, and prd-draft then exits with `## REPORT blocked`. The requester gets no signal. On the hub the repo provider is prepared: agent-packs #62 is merged, and an earlier change (a draft that supersedes #347) sets it as part of the 0.2.2 migration. Where spoke documents live is phase two (Casey, 2026-09-24), so spoke prd-draft stays blocked until then. This is a fleet setting the spoke cannot change, so it is a hub blocker, not a human gate. | `axle:charts/axle-spoke/values.yaml`:730-734; `prd-draft`:32-34 | high |
| F55 | The gdrive and sharepoint branches name a document skill no driving persona has. `sharepoint-client` exists only in departments/it, no gdrive skill exists (PRD 7.4 names `google-drive-client`), and per-persona document clients are not allowed. This is phase two: Casey deferred where spoke documents live on 2026-09-24, so this is off the hub-first MVL path. | `prd-draft`:26-27; `PRD`:613; `axle:docs/runbooks/spoke-documents.md`:87-95 | high (phase two) |
| F56 | The spoke variant of the repo provider has no platform support. The tenant route forces `review: true` and has no draft or readyPaths, and the proxy forwards only runners, reviews, requests and spend. This is phase two: Casey deferred where spoke documents live on 2026-09-24, so this is not needed for the hub MVL. | `runners.js`:319-341, 759-772; `axle:services/sidecar/src/controlproxy.js`:13, 40 | high (phase two) |
| F57 | Spoke personas are denied exec, so the work-topology scripts cannot run. | `ap:spoke-base/pack.yaml`:243, 260, 277 | medium |
| F58 | Personas cannot read the projects read model because the proxy has no `projects` resource. | `controlproxy.js`:40; `axle:charts/axle-spoke/values.yaml`:489; `app.js`:181 | medium |
| F59 | On the hub, sweep and fast-path comments post as Carlos's Planka user (the hub tenant key), so the machine voice and the main persona share one identity. TK15 plans a separate `fleet-support` writer for ticket comments only. A dedicated sweep identity for the watchdog's own comments is a separate follow-up. Verified live on 2026-09-24: the fast path's `## SWEEP HUMAN_COMMENT`, the sweep's `## SWEEP HUMAN_NO_MENTION` and the run-turn `## REPORT wake-test ok` (audit persona=main) all show author carlos. | `fleet:hub/values.yaml`:289-292; `hub-boards.yaml`:92-97; `tickets plan` TK15 | medium |
| F95 | Hub main may not be able to read its own runners or reviews. Its declared `controlApiScopes` have `runners:create` but not `runners:read`. prd-draft's repo procedure reads GET `/api/runners/<id>` and GET `/api/reviews`, which need `runners:read` (or `reviews:post`). This is plausible rather than confirmed, because the minted token may carry a broader role. | `ap:hub/pack.yaml`:199; `app.js`:395-397, 446-448 | medium |

F50 detail. The chart default is `agentToAgent.enabled: false` (`axle:charts/axle-spoke/values.yaml`:251-257):
- Brightwire sets nothing, so every `sessions_send` there is refused.
- tenant-a-energy allows only `[main, proto-ops-1720]` (`fleet:spokes/tenant-a-energy/values.yaml`:133-135).
- On the hub the list lacks engineering and reviewer (`fleet:hub/agents-values.yaml`:174-184). `governance` is not stale there: it is the live reviewer persona until the 0.2.2 pin (`fleet:hub/values.yaml`:265).

The skills that hand off by `sessions_send`:
- `prd-draft`:56-58;
- `implementation-plan`:73-75;
- `coder-dispatch`:127-129;
- the scribe hand-offs in project-close and workflow-board;
- `hub/hub-delegation-router`:54-55.

### 4.7 Skill ↔ code drift in the skill texts

| Skill | Skill says | Code does | Evidence | Sev |
|---|---|---|---|---|
| coder-dispatch | `card`, `budget_usd`, `timeout_seconds` and `tier` are "planned widening"; the llm task is `{kind, brief, acceptance, owns, budget_usd}`; the owner posts runner REPORTs | The fields are validated now (400 on bad values). The llm task is `{kind, brief, verify[], allowShrink}`, with owns and budget_usd at top level. The platform already posts `## REPORT coding-agent`. The example body sends no `owns`, so the OWNS check never runs. | `coder-dispatch`:36-52, 64-78; `runners.js`:43-48, 84-101, 268-295, 326-341, 369-372; `reporting.js`:1-10 | high |
| coder-dispatch | `timeout_seconds` = `max_wall_clock`; resubmit a fork on the same branch; over the cap the sweep stops dispatch; tenant route only | timeout accepts integers 60..1800. A branch bound to another card_id returns 409. Runner create checks no cap. The hub needs POST `/api/runners`. | `runners.js`:284-287, 521-579, 587-597; `app.js`:384-403 | high |
| prd-draft, implementation-plan, critical-review | The author bumps `fix_cycle`; so does the reviewer | Two writers, so one round can count twice and trip "max 2" early | `prd-draft`:62-64; `implementation-plan`:79-80; `critical-review`:56-57, 104-110; `board-conventions`:168 | medium |
| prd-draft | On approve, "P1 and P2 are moved to Done by the reviewer" | `critical-review` moves only the card it reviews, so P1 sits in QA until QA_WAIT fires | `prd-draft`:65-66; `critical-review`:50-52; `sweep.js`:237 | medium |
| board-conventions | lane:coder cards are assigned to `coding-agent` (:208-209) and also "intake assigns lane:coder cards to engineering" (:341-342) | agentFor skips coding-agent and falls back to the EPIC owner | `sweep.js`:286-289 | medium |
| board-conventions | The implementer moves a card from In Progress to QA | A runner cannot move cards, and the runner report says "the card moves on merge" | `board-conventions`:103; `reporting.js`:37 | medium |
| board-conventions | EPIC stays in Backlog, status mirrors list | human-gate moves the EPIC to Human Review for an EPIC-level decision | `project-intake`:70-71; `human-gate`:61-62 | low |
| board-conventions, coder-dispatch | No hostnames in briefs, yet the runner `card` field needs the card URL | `CARD_URL_RE` requires `https://<host>/cards/<id>`, and no tool returns a URL | `runners.js`:46; `board-conventions`:318-321; `axle:services/mcp/planka/src/planka.ts`:91 | medium |
| human-gate | `planka_list_mentions` shows the human's answer | That tool returns the caller's own notifications | `mcp server.ts`:302-315; `human-gate`:65-66 | low |
| human-gate fixture | "so nothing surprises him?" | Casey uses they/them | `ap:spoke-base/fixtures/human-gate.eval.yaml`:37 | low |
| critical-review | Move a planning card to In Progress during review; code mode uses tenant routes only | board-conventions keeps QA cards in QA, and the hub uses `/api/reviews` | `critical-review`:31-32, 83-92; `app.js`:456, 474 | medium |
| critical-review | A runner PR review reaches the reviewer seat as a wake | `reviews.requestForRunner` runs a built-in LiteLLM review inside the Control API as `governance` and wakes no persona (see F96) | `runners.js`:741-747, 774-785; `reviews.js`:1-10, 147 | medium |
| plan-document | "A human marks the draft ready and merges" | RS-PRD-D5: humans do not merge PRs. An earlier fleet draft (superseding the prior draft) carries the change that lets the persona mark docs/prd and docs/plan ready and the platform merge them. | `hub/plan-document`:12-14, 28-29; `RS PRD`:64; an earlier change | medium |
| implementation-plan | The P0 spend bound is one fifth of the EPIC estimate | The same skill writes the estimate after P0, and the template sets it to null | `implementation-plan`:27-28, 66-67; `template.ts`:82 | high |
| implementation-plan | Each row has owner, depends-on, acceptance, OWNS, tier and estimate | The plan template has no OWNS or tier column, cites the retired `project-planning`, and speaks of "LiteLLM spend tagged per project" | `axle:docs/templates/plan-template.md`:3-4, 62-68, 76 | medium |
| prd-draft | Mirrors the PRD template headings | Leaves out the cost estimate (§9), the P0 exit (§3.3), Sources (§11) and the Changelog (§12) | `prd-draft`:35-43; `axle:docs/templates/prd-template.md`:38-54, 83-103 | medium |
| work-topology | project-close pastes `## TOPOLOGY_SCORECARD`, and `scorecard.py` validates it | project-close has no scorecard step. The template fails `scorecard.py --validate` (exit 2). The router rejects catalogue names. The tests pin legacy fields, because C04 required them to pass "unchanged". | `work-topology`:70-100; `project-close`:8; `scorecard.py`:23-30; `route_topology.py`:127-129; `test_work_topology_tools.py`:81-97; `plan.md`:182 | high |
| work-topology | `single`: the owner executes and self-checks | "Nobody moves a card to Done for work it implemented" | `work-topology`:26; `board-conventions`:108, 285 | low |
| project-close | The retro is a card created directly in Done | cards-from-plan already cuts a retro card; PRD 5.9 says a retro comment on the EPIC | `project-close`:36; `cards-from-plan`:35, 65; `PRD`:516 | low |
| card-execute | A turn that ends without a REPORT is treated as failed | Nothing checks persona turn ends | `card-execute`:73-74; `handlers.js`:286-287 | medium |
| project-intake | "Until the template tool ships…" | The tool exists and resolves projects by name | `project-intake`:43-48; `mcp server.ts`:590-602 | low |
| Fleet Operations Guide | The sidecar runs `openclaw agent --message-file`, and `RUN_TURN_MODELS` defaults to `litellm/budget` | The sidecar calls the gateway `agent` RPC over localhost (an earlier change; live on the hub with sidecar 2b9762f3, an earlier change). The default is `litellm/default` (an earlier change), and `litellm/budget` exists nowhere. | `axle:docs/operations/fleet-operations-guide.md`:87; `directives.js`:50; an earlier change; an earlier change | low |
| C71 card | Thresholds are in `spokes/example/values.yaml` | They are in `fleet:hub/values.yaml` `SWEEP_TENANTS` | `board.json` C71 OWNS; `fleet:hub/values.yaml`:296-302 | medium |

### 4.8 Human entry point

| ID | Finding | Evidence | Sev |
|---|---|---|---|
| F60 | A spoke human who wants only a PRD has no path. prd-draft refuses off-board PRDs and points at `plan-document`, which is hub-only. Intake covers only "a multi-step deliverable that needs a PRD and a plan". | `prd-draft`:3, 117-118; `project-intake`:3; `ap:hub/pack.yaml`:175-179 | medium |
| F61 | On the hub, "write a PRD" is routed to `plan-document`: no board, no sweep, and a human marks it ready and merges. The board workflow is bypassed at the front door, and ADRs and plan updates already have `hub-docs-authoring`. | `ap:hub/defaults/personas/main/MEMORY.md`:32; `hub/plan-document`:11-14; `hub/hub-docs-authoring`:3-5 | high |
| F62 | There is no structured capture and no confirmation. The named human, deadline and budget ceiling are guessed. The named-human fallback points at an ENVIRONMENT.md line that does not exist, and the requester is stored nowhere. `email-triage` creates "the work item (board card)" from e-mail without going through intake. | `project-intake`:30-32, 57-67, 83; `ap:spoke-base/templates/ENVIRONMENT.md`:1-31; `schema`:7; `email-triage`:46-52 | high |
| F63 | The question round has no waiting point. prd-draft runs in the same turn, so answers arrive after the PRD is written. | `project-intake`:57-62, 68-71 | high |
| F64 | Intake never passes `members` to the template, so the human and the requester may not be able to open the board. | `mcp server.ts`:607-612, 642 | medium |
| F65 | There is no hub archetype mapping, although the schema allows platform, skills, code and docs. | `project-intake`:20-26, 79; `schema`:70-83 | medium |
| F66 | A human cannot start from Planka or Pulse. A new card or board is not an event, the request kinds have no `project`, and Pulse `/projects` is a Planka iframe. | `fastpath.js`:227, 240-243; `requests.js`:24; `axle:services/pulse/app/projects/page.tsx`:5-38 | medium |

### 4.9 Process self-improvement

| ID | Finding | Evidence | Sev |
|---|---|---|---|
| F67 | There is no process-review skill, cron or owner. The only instance is card C71, which sits in Ready behind pilots C30-C32 and C40, and those have not started. | `PRD`:518-519, 683; `ap:hub/pack.yaml`:327-331; `spoke-admin-standing` (no such duty); `board.json` | high |
| F68 | The four required metrics are not produced, and stall rate has three definitions. | see the detail after this table | high |
| F69 | Retro and process output has no working route to a skill PR. Tenant runners can only write `<slug>-content`, yet the PRD has the spoke admin open agent-packs PRs. The existing channel is a `skill-promotion` request, which the hub's pack-authoring turns into a PR (`client-skill-authoring`:66; `spoke-admin-standing`:40; `hub/pack-authoring`:6). It is not wired to retros, and nothing drains it (F83). | `runners.js`:209-217, 319-325; `fleet:hub/values.yaml`:379-393; `PRD`:518 | high |
| F70 | Retro inputs are inconsistent and unread: a retro card (project-close), a TOPOLOGY_SCORECARD (work-topology), a retro comment on the EPIC (PRD) and marketing's T8 files. Nothing parses any of them, and retro cards end up on archived boards. | `project-close`:36-44; `work-topology`:85-100; `PRD`:516; `ap:departments/marketing/skills/marketing-team-collaboration/SKILL.md`:462-490 | medium |
| F71 | Findings have no `resolved_at`, so recovery success and mean time to recover cannot be derived. | `sweep.js`:639-645 | medium |
| F72 | The quarterly hub comparison has no skill. The legacy KPI-retro and governor crons were dropped without a replacement. | `PRD`:519; `fleet:docs/migration/hub-agents.md`:99, 180, 184 | medium |
| F73 | wiki-upkeep has no projects.md, retro or Friday-line doctrine. On Brightwire that doctrine lives only in the cron message. | `wiki-upkeep`:55-66; `bwc:crons.yaml`:24-31; `PRD`:653 | high |
| F74 | Loop thresholds sit outside the improvement cycle: they are PRD-D11 placeholders, hard-coded as defaults. | `sweep.js`:19-20; `PRD`:519 | medium |
| F75 | Snapshots carry no pack or skill version, so "did last month's change move the metric" cannot be answered as a query. | `producer.mjs`:207-215 | medium |

F68 detail, metric by metric:
- **Cycle time** is null for closed projects, because done boards are skipped.
- **Stall rate** is one snapshot, because no history is requested. Its three definitions:
  - PRD G2: "WIP cards past threshold not in Human Review", target < 5%;
  - the producer's `STALL_RULES` (`producer.mjs`:42), which include the Human Review rule HUMAN_WAIT;
  - the draft of this plan's own version.
- **Cost variance** is null.
- **human_interventions** counts every human-review finding, including designed gates.
- There is no department column.

Evidence: `producer.mjs`:42, 118-152, 207-215; `sweep.js`:525, 672-676; `axle:charts/axle-spoke/templates/cronjob-dataset-producer.yaml`:64-74; `PRD`:100.

### 4.10 Loop observability

| ID | Finding | Evidence | Sev |
|---|---|---|---|
| F76 | Nothing shows the loop's own health. The planned panels show projects only. sweep.run counts, fast-path suppressions and run-turn outcomes live only in the audit stream, and nothing joins finding → wake → turn → outcome. mcp-planka clipped read results at 12,000 chars into invalid JSON. Until an earlier change (structuredContent, image e743482e, an earlier change) and an earlier change (structured reads, non-JSON audited) rolled out on 2026-09-24, the sweep and fast path therefore saw boards:0 on every tenant, and nobody noticed. After rollout the Control API made 130 board-level reads in 10 minutes (hub 24, brightwire 86, tenant-a-energy 20). A hub fast-path run saw 3 projects, 12 boards and 119 cards, with 0 errors. | `axle:docs/plan/hub-pulse-plan.md`:205; `sweep.js`:483, 510-514; `directives.js`:182-188; `fleet:hub/values.yaml`:119 | high |
| F77 | There is no dead-man signal. Quiet fast-path ticks are not audited, so a dead fast path looks the same as a quiet one. The canary tenant "failed every tick" until an earlier change removed it, and that was found by hand. | `fastpath.js`:214-216; `project-fast-path.md`:62-64; `PRD`:140; `fleet:hub/values.yaml`:293-295; an earlier change | high |
| F78 | Each tenant's mode is fleet config only. On the hub (comment mode), the SWEEP comment says "… would be woken (mode comment)". On the report-mode tenants (brightwire, tenant-a-energy), nothing on the card tells a human "this tenant is report-only: nobody will be woken". | `fleet:hub/values.yaml`:296-304 | medium |
| F79 | Skipped boards (noEpic, nonStandard, done) appear only inside sweep.run audit data. | `sweep.js`:519-530 | medium |
| F80 | The dashboards C50 and C51 have been in Review since 2026-09-22. The hub-wide read model (`GET /api/fleet/projects`) and the hub process-health page belong to the Hub Pulse plan (HP03, HP04) and are only planned. | `board.json`; `hub-pulse-plan.md`:205, 360 | medium |

### 4.11 Workflow boards and cadence

| ID | Finding | Evidence | Sev |
|---|---|---|---|
| F81 | There is no Monday or Friday trigger. No pack declares a workflow cron, compose-pack does not inherit base-pack crons, and a base cron cannot name the department lead. A third mechanism exists: tenant content-repo crons in `bwc:crons.yaml`:11-35, which are owned by git and can name a tenant's lead. | `axle:docs/operations/fleet-operations-guide.md`:580-582, 596-600; `ap:tools/compose-pack.sh`; `bwc:crons.yaml`:11-35 | high |
| F82 | Brightwire's live Monday job is a set of legacy MCC crons that bypass the skill: a fixed calendar, founder e-mail, and no Friday job. | `bwc:crons.yaml`:137-199 | medium |
| F83 | Three hub skills name a cron that nobody declared. cost-review and model-perf-audit name a weekly cron. support-triage names "the support cron". support-triage is the drain for the skill-promotion requests that the retro and process review rely on. | `hub/cost-review`:7; `hub/model-perf-audit`:7; `hub/support-triage`:7; `ap:hub/pack.yaml`:327-331 | medium |

### 4.12 Legacy residue

| ID | Finding | Evidence | Sev |
|---|---|---|---|
| F84 | Persona defaults still bind retired skills: agent-collab, cross-review, multi-agent-orchestration, project-planning, acp-router and agent-loop-hardening. | `ap:departments/*/defaults/personas/AGENTS.md`:7-9; `ap:departments/delivery/defaults/personas/diego-delivery/IDENTITY.md`:10; `ap:tenants/tenant-a-energy/defaults/personas/main/AGENTS.md`:58, 202; `hub/agentops`:65; `hub/plan-document`:121 | medium |
| F85 | An LLM heartbeat may be live on Brightwire, which is third in the canary order. Brightwire main has an active HEARTBEAT.md checklist (e-mail, calendar, social mentions, "when to reach out"). The chart makes `main` the ambient heartbeat owner, which was added because heartbeats were otherwise disabled. Brightwire persona AGENTS.md files keep heartbeat-poll sections. This is plausible rather than confirmed. | `ap:tenants/example/defaults/personas/main/HEARTBEAT.md`:1-23; `axle:charts/axle-spoke/values.yaml`:237-242; `ap:tenants/example/defaults/personas/francisco-finance/AGENTS.md`:137-206 | high if confirmed |
| F86 | marketing-team-collaboration redefines stage 8 ("Illegal: EPIC done without T8"). It keeps T0-T8 and EDGE, an "Orchestrator flag scan (every wake)", a board per asset, and DISPATCH fields taskName, sessionKey and expectBy. It names tools that do not exist (skill_workshop, marketing-skill-distribution). | `.../marketing-team-collaboration/SKILL.md`:26, 54, 105, 229-245, 327-345, 421-490 | high (T8 bypass) |
| F87 | The marketing craft skills return verdicts by A2A reply or files, not as `## REVIEW` on the card. | `marketing-design-qa`:65, 136; `marketing-adversarial-critique`:3, 15, 67-71 | medium |
| F88 | agentops requires EPIC stamps the schema rejects. hub-delegation-router uses its own brief shape and returns results by `sessions_send`. PRD 9.1 lists hub-delegation-router as dropped (`PRD`:655), while the triage kept it. | `hub/agentops`:33-52; `hub/hub-delegation-router`:67-81 | medium |
| F89 | lint-skill.sh blocks markers but not retired skill names, T-ids, expectBy, sessionKey or non-empty HEARTBEAT.md files. | `ap:tools/lint-skill.sh`:26-28 | low |
| F90 | fireflies-meeting-analysis dedupes in a workspace file and places cards on an unspecified board. | `fireflies-meeting-analysis`:60-77, 88-89 | medium |
| F91 | The hub board uses the nine-list workflow-v1 set, and the sweep carries a profile for it. Since an earlier change, that profile also maps the two old hub boards. Triage Q8 ("Planka is not the hub's ledger") is stale. | `sweep.js`:27-33; `skill-triage-2026-09-20.md`:307, 317 | low |
| F92 | The archetype adapters are missing. Delivery ships no skills; finance and sales have no dashboard or memo-and-deck adapter; marketing's content and website gates sit inside the collaboration spine. Pilot C32 is a website project. | `ap:departments/delivery/pack.yaml`:35; `PRD`:654 | medium |

### 4.13 Coordination and governance

| ID | Finding | Evidence | Sev |
|---|---|---|---|
| F96 | The Control API still runs a built-in LiteLLM PR reviewer as `governance`. RS-PRD-D1 removes it ("not kept as a fallback"), and RS-PRD-D2 makes the Control API wake the reviewing agent. RS22 (wake) and RS23 (removal) are planned. Until they land, a code-mode review is never a reviewer-seat decision. | `reviews.js`:1-10, 147, 174; `RS PRD`:60-61; `RS plan`:54-55 | high |
| F97 | Merge gating differs from the policy file. See the detail after this table. | `fleet:hub/values.yaml`:115, 279, 284, 296-302; `reviews.js`:297; `fleet:policies/merge-classes.yaml` | medium |
| F98 | The ban on persona-created cadence crons exists only in skill text. The spoke-base triad and Brightwire personas hold the `cron` tool, spokes run `crons.prune: false`, and the Brightwire MCC LLM crons stay live until C40, which comes after the pilots. | `ap:spoke-base/pack.yaml`:242, 259, 276; `ap:tenants/example/pack.yaml`:165; `fleet:spokes/example/values.yaml`:34-38; `bwc:crons.yaml`:137-199 | medium |
| F99 | The tickets plan overlaps this plan. See the detail after this table. | `tickets plan`:121-122, 168, 172, 181, 183, 189-191, 218; `board.json` | medium |

F97 detail:
- **agent-packs.** `your-org/packs-repo:**` is a routine path with auto-merge on `**` (Casey, 2026-09-23). So every agent-packs PR merges on the reviewer's approve plus green checks, whatever the policy class.
- **Enforcement.** `mergeclasses.js` is imported by nothing, and MC21 is in Ready. For axle and fleet, the interim `tools/pr-sweep.sh` merges class a on approve.
- **Mode flips.** Every tenant's sweep mode lives in `fleet:hub/values.yaml`, which is class b. So each act flip and each rollback waits for a human, and no runtime pause exists.
- **High-blast-radius code** sits in class a paths: `services/sidecar/**` (model override, tool handling) and `services/mcp/**` (write validation, mention conversion).

F99 detail. The tickets plan already claims:
- board-conventions changes (`needs-hub`, `blocked_on`, `## TICKET`) and a schema `ticket` object (TK12);
- sweep rule sets by board kind (TK23). Its other half, `hub` as a sweep tenant, is done: an earlier change made the hub a sweep and fast-path tenant, and an earlier change has run it in comment mode since 2026-09-24 20:02 UTC;
- a `fleet-support` writer identity (TK15);
- a dead-man alarm (TK25);
- trims to report-skill-bug and support-triage (TK32);
- spoke-base 0.4.0 and hub 0.3.0 for its T3 exit.

The hub card "EPIC: tickets" lists `sweep.js` and `requests.js` in its OWNS. The first draft of this plan collided on all of these.

---

## 5. Plan

**The minimum viable loop (MVL).** One hub pilot or scratch project (for example hub card C73's restructure) must run from intake to closeout in act mode with no human nudge:
- a pipeline of 3-4 work cards;
- one coder card;
- one human gate.

That needs Wave 0 and Wave 1 of section 5.4 (PF-01 to PF-17) and the "Now" parts of SK-01 to SK-10. It does not need the platform writer identity (the dedicated sweep identity is a follow-up), the Pulse panels, the process review, the adapters, fleet-wide seats or a spoke documents provider (where spoke documents live is phase two). Those are scheduled from what the MVL shows. Note that on the hub, the watchdog's comments and the run-turn REPORT (persona=main) are attributed to user carlos, because the hub tenant key is Carlos's Planka user. The fast path therefore reads such a `## REPORT` as HUMAN_COMMENT until the dedicated sweep identity follow-up lands. Hub turns draw on the hub-agents LiteLLM key, which has 123.12 of 500 USD left this month; it resets 2026-10-01.

Act mode is switched on first for the hub, where the MVL runs (a hub pilot or scratch project, for example card C73's restructure; the hub has been in comment mode since 2026-09-24 20:02 UTC, an earlier change). It then goes to tenant-a-energy, then brightwire, then the rest. Each switch waits until Wave 1 has landed and its gates are measurable (section 8.3). Sweep act mode also needs a directives client: `services/control-api/src/server.js`:131 constructs Sweep without one, while FastPath at:134 has it. Before a spoke human gate can e-mail anyone, that spoke needs Planka SMTP; only the hub has it (an earlier change).

In each item below:
- **"Now"** marks text that ships in train A. Train A follows PF-04, PF-11, PF-12 and PF-13, which are small.
- **"After PF-xx"** marks text that waits for that follow-up.

### 5.1 Changes to existing skills

**SK-01. board-conventions 1.2.0 → 1.3.0.** This is the contract, so it changes first.

Now:
- **Hand-offs (interim, until PF-05).** A hand-off is an assignment of the receiving persona plus an @mention on the card. Both are needed, because MENTION fires only for personas already known on the board (`fastpath.js` `known.has`). `sessions_send` is removed from stage hand-offs; it fails fleet-wide (F50). (F06, F07, F50)
- **Humans.** A human unit may be assigned to the human's own Planka user, with `owner_type: human` (PRD 5.4, `PRD`:366). The human is named in `human` and mentioned at gates. The platform side is fixed by PF-05, not by banning human assignees. (F08)
- **lane:coder cards.**
  - The assignee is `coding-agent`, and the dispatching seat is an EPIC contributor.
  - The dispatcher moves the card to QA after the `succeeded` runner report, and the reviewer moves it to Done after the merge.
  - Delete the "intake assigns lane:coder cards to engineering" line. (F10, section 4.7)
- **Single writers, roles and lists.**
  - The reviewer is the only writer of `fix_cycle`.
  - Closeout, retro and merge cards carry `role` (schema v1.1, PF-11). Closeout titles start `Closeout —`, which the sweep already matches.
  - The EPIC lives in Backlog, except while an EPIC-level gate is open in Human Review (human-gate:61-62). Its status carries the lifecycle, and the list/status mirror applies to work cards only.
  - One EPIC per board. `workflow-v1` is the legacy list profile for the two old hub boards; the Control API has mapped them since an earlier change (DQ-17). (F33, F40, F91)
- **Card URL.** The sanctioned card URL is `<BOARDS_URL>/cards/<id>` from ENVIRONMENT.md, used in the runner `card` field only.
- **Tool table.**
  - Rewrite it for mcp-planka 0.7.0: `planka_move_card` takes `listName`, and describe what `board_summary` really returns.
  - Drop "(R1) until then".
  - Move "cap ≥ estimate" under "checked by test_card_state.py".
  - On the hub, which does not inherit report-skill-bug, point at the skill-promotion channel. (F41, F46)
- **Platform facts.** Point, don't copy: name where rules live (`sweep.js` `SWEEP_RULES`), where thresholds live (`fleet:hub/values.yaml` `SWEEP_TENANTS`) and who applies labels. Do not restate numbers or rule tables in the skill or its references. (F32)
- **§9 "When the platform wakes you".** Short, and judgment only:
  - A turn is a supervision turn in the card's session.
  - Read the card and its latest REPORT.
  - End in at least one durable action from the list in the turn message. The idle acknowledgement counts.
  - Never give a verdict from a turn whose lane equals the author's.
  - The per-rule expected action is rendered by the platform from one code table (PF-08). It is not copied into the skill. (F19)
- **Size.** 360 lines or fewer, references included.

After PF-05 (train B):
- Stage exits drop persona @mentions; routing between personas is by role on the platform. @mentions stay for humans.
- The idle acknowledgement becomes `## REPORT idle <reason>` if DQ-24 agrees.

After PF-11:
- Quote the v1.1 fields.
- Drop or define status `ready`; it is a schema change, not a text edit.

After PF-27: the exact mention form.

Coordinate with TK12: land the tickets additions (`needs-hub`, `blocked_on`, `## TICKET`) and SK-01 in one sequence, not two competing PRs.

**SK-02. project-intake 1.1.0 → 1.2.0.** This includes the kickoff step 0 specified in section 5.2.

Now:
- **Step 0: capture.** Before creating the board, capture the fields listed in 5.2. If `human` has no Planka username, ask the requester in the same chat before creating anything. The fallback is `GATE_HUMAN` (PF-13). Record the requester in the schema v1.1 `requester` field. (F62)
- **Members.** Pass `members: [human, requester]` to the template. (F64)
- **One human round.**
  - The acceptance line in the origin thread lists the captured fields, the assumptions and the board link. This is the PRD 7.2 acceptance line; no other chat line is added.
  - The questions go on the EPIC by @mention, as PRD 5.2 phase 1 says: the requester for scope questions and the named human for gate questions.
  - With blocking questions, end the turn there. In act mode, the fast path's HUMAN_COMMENT on the EPIC wakes the EPIC owner. In comment mode (the hub since 2026-09-24, an earlier change) it posts `## SWEEP HUMAN_COMMENT … would be woken` within 5 minutes and wakes no one. In report mode (brightwire, tenant-a-energy) it only reports. After PF-18, EPIC QUESTION_WAIT is watched.
  - With no blocking questions, continue into prd-draft, with the assumptions written into the PRD's open questions. (F63, F23)
- **Driver.** The persona that receives the request runs intake and makes the driver the EPIC owner and P1 assignee, by assignment plus mention. (F50)
- **Hub archetypes.** Platform, skills, code and docs are driven by main. The reviewer seat reviews once the hub pack 0.2.2 reviewer-seat migration lands. That migration is prepared, not merged: an earlier change (carry), an earlier change (draft) and the Casey checklist on hub card F1 1871447878220646244. Engineering is added as an EPIC contributor when the request implies code. (F10, F65)
- **Reviewer default.** Default the reviewer to the `reviewer` seat. If the roster has none, intake raises a hub blocker and does not invent a reviewer: a support request today, a `needs-hub` ticket after TK30. (F47)
- **No documents provider.** If `DOCUMENTS_PROVIDER` is `none`, say so in the acceptance line and park P1 in Blockers with a hub blocker. This is not a human gate. (F54)
- **Cleanup.** Remove the stale template text. Use the PRD 5.2 planning-card names (P1 PRD draft, P2 PRD critical review, P3 Implementation plan, P4 Cards from plan); PF-24 fixes the template to match, unless DQ-06 chooses otherwise. (F38)

**SK-03. prd-draft 1.1.0 → 1.2.0.**

Now:
- **Provider `none` or unsupported.** P1 goes to Blockers with `## REPORT blocked` naming the provider and a hub blocker (as in SK-02). There is no human mention: the spoke admin cannot change a fleet setting. (F54, F55)
- **Remove the spoke repo variant.** Repo is hub-only: agent-packs #62 is merged, and an earlier change (draft) wires it on the hub. Where spoke documents live is phase two (Casey, 2026-09-24). (F56)
- **Runner linkage.** Link the runner by the `card` field (PF-04 links by `card_id`). The ticket is `<project-slug>#<Planka card id>` for readability, and that form also links under today's matcher (`sweep.js`:153-159). (F22)
- **Review hand-off.** Hand off by assignment plus mention (interim); the reviewer mentions back (SK-04). Stop bumping `fix_cycle`. (F07)
- **Template.** Mirror every heading of the PRD template: cost estimate, P0 exit, Sources and Changelog.
- **Blocked on a human.** P1 goes through human-gate: Human Review for a decision, Blockers for a human-only cause.
- **Card URL.** Build it from BOARDS_URL.

After PF-28: the merge event on the card replaces "check once on a later turn".

Hub: project PRDs arrive through project-intake (DQ-07). The repo procedure needs the hub 0.2.2 pin, an earlier change (draft, supersedes #347; agent-packs #62 is merged) and `runners:read` for main (PF-30). (F95)

**SK-04. critical-review 1.1.0 → 1.2.0.**

Now:
- **Hand-back (interim).** Every verdict comment @mentions the author persona, which is assigned and so known. (F06, F07)
- **Approve.**
  - In prd mode the reviewer moves P1 and P2 to Done.
  - In plan mode it moves P3 and sets `plan_lock_at`.
  - In code mode the card waits in QA for the merge.
  - The reviewer is the only writer of `fix_cycle`, and planning cards stay in QA during review.
- **Routes.** Code mode names both: `/api/reviews` on the hub and `/api/tenants/<slug>/reviews` on spokes.
- **Code-mode reviews.** After RS22 they arrive as a reviewer-seat wake, and the card verdict and the PR decision are one review by the seat (RS-PRD-D1, D2). The built-in reviewer is a gap to close (F96), not doctrine to write down.
- **Checks.** prd mode checks the cost estimate and the P0 exit. plan mode checks that the estimate states its basis. That basis is the tenant's measured per-card cost by tier and archetype when the dataset has it, or `basis: unbaselined`. An unbaselined estimate is not a reason to reject a plan.
- **Independence.**
  - Every `## REPORT` carries `lane:`, the author's model lane from its pack.
  - If the reviewer's lane is the author's lane, it gives no verdict and posts the idle acknowledgement with reason `review-lane`.
  - In act mode this cannot happen after PF-08, because the platform issues reviewer turns on the review lane and routes no review wake before PF-08. (F16, F52)

**SK-05. implementation-plan 1.1.0 → 1.2.0.**

Now:
- **P0 bound.** The bound is the P3 card's `## BUDGET`, which intake writes (PF-24 adds BUDGET to planning cards). The default is DQ-23. The proposal is USD 3, 40 tool calls and 2 rounds, taken from PRD Appendix A's dashboard example (`PRD`:801-803), or set per archetype. (F37)
- **Estimates.** In USD, from the tenant's measured per-card cost by tier and archetype (PF-22), and including the planning cards. Until the dataset has that, mark `basis: unbaselined`. The cap is 1.5×. There is no conversion from hours and no fixed range in the skill text.
- **Exits.**
  - `prd_revise` opens a fork `P01.1 — PRD revision` instead of reopening a Done card.
  - Blocked on a human sends P3 through human-gate.
  - EPIC-level decisions go on the EPIC, which is watched after PF-18.
- **Hand-off and thresholds.** The review hand-off is by assignment plus mention. Name where the progress threshold lives; do not quote "6 h".
- **Schema v1.1.** Write `report_every_h` per card, and `role: merge` for the merge card.
- **Companion fix** in `axle:docs/templates/plan-template.md` (docs/** is class a): add OWNS and tier columns, and drop the project-planning header and the per-project-tag claim.

**SK-06. cards-from-plan 1.1.0 → 1.2.0.**

Now:
- **OWNS.** Repo ownership is `<repo>: <glob>, <glob>`, which is what the sweep parses. Non-repo ownership (a document, a page, a record) is one plain line per artefact, checked by the reviewer. After PF-18 the parser compares only repo-prefixed lines.
- **Special cards.**
  - Cut the closeout and retro cards here, with `role`.
  - project-close fills the retro card instead of creating a second one.
  - Add engineering as an EPIC contributor if any card is lane:coder.
- **Mechanics.** Resolve list ids from `planka_board_summary`. `max_wall_clock` is in minutes.
- **QA hand-off.** The P4 `## REPORT qa` mentions the reviewer (interim).
- **Session.** P4 runs in a stage turn (PF-16) or a full session, never in a supervision turn.
- **Hub lists.** New hub projects use the standard seven lists.
- **Dispatch.** The owner dispatches the first ready cards. After PF-15, READY_NOT_DISPATCHED wakes the owner for each later one.

**SK-07. card-execute 1.0.0 → 1.1.0.**

Now:
- **QA exit.** It @mentions the reviewer of record (interim). (F06)
- **Peer hand-off.**
  - Add the peer as a second assignee, after the implementer, and mention it.
  - The peer answers with a `## REPORT` that mentions the implementer, then removes itself.
  - The start rule becomes "stop if you are neither an assignee nor mentioned". (F24)
- **Memory and session.** The card is the only memory: read the latest REPORT first. The platform's per-card session `agent:<id>:card:<cardId>` is the card's work session.
- **Progress interval.** Written as `report_every_h` by the plan, and enforced by the sweep after PF-18.

After PF-08: the turn message states the expected action per rule. After PF-34: read the card's own spend.

**SK-08. coder-dispatch 1.0.0 → 2.0.0.** Rewrite the API section.

Now: build the body the way `runners.js` validates it:
- `card` from BOARDS_URL;
- `budget_usd` above 0 and at most 500;
- `timeout_seconds` from 60 to 1800, converted from minutes;
- the `tier` enum;
- top-level `owns` taken from the `## OWNS` repo lines;
- llm tasks as `{kind, brief, verify[], allowShrink}`, which needs RUNNER_LLM_ENABLED;
- edit tasks within 20 ops and 64 KiB. A `write` op with placeholder content, or one that shrinks an existing file, is refused unless it sets `allowShrink: true` (an earlier change).

Now: routes. The hub uses POST `/api/runners`, and spokes use the tenant route through the proxy. Linkage is by `card` (PF-04).

Now: reports. The platform posts the runner-state reports; the persona does not mirror them. On `succeeded`, the dispatcher writes one `## REPORT qa` that judges acceptance against the PR and mentions the reviewer.

Now: on failure.
- Create a fork `<C07>.1` with its own branch, until PF-29 lets it reuse the parent's.
- The parent goes to Blockers with a REPORT naming the fork, and no human mention.
- The reviewer closes both cards when the fork is Done.

Now: the skill-side cap guard is removed. PF-17 enforces the cap at runner create.

Now: only seats holding `control_api_request` run this skill. The hub seats come first, because the MVL runs on the hub; then PF-14 on tenant-a-energy; then PF-30 for brightwire and the rest.

**SK-09. human-gate 1.1.0 → 1.2.0.**

Now:
- **Answers.** Replace `planka_list_mentions` with `planka_list_comments`.
- **Labels and status.** The gate opener sets `needs-human` and status `human-review`, and removes them on resume.
- **Missing username.** Refuse to open a gate without a Planka username, and fall back to `GATE_HUMAN` (PF-13).
- **Chat.** No chat line when the gate opens. Keep the current rule of one origin-thread reminder after 2M business days as "the only mid-loop chat line". Its executor is PF-37 if DQ-20 keeps it. Otherwise the line is dropped and the reminder is the re-mention e-mail only. That e-mail is live on the hub (an earlier change); the spokes need Planka SMTP before it reaches anyone. (F18)
- **Fixture.** Fix the pronoun: him → them.
- **Shapes.** Keep `## DECISION NEEDED` as the one spelling. The conformance test (PF-12) holds RS32's `## DECISION needed` to it.

After PF-03 and PF-06: the reminder is the HUMAN_WAIT turn's re-mention, and the skill no longer schedules anything. After PF-05: HUMAN_COMMENT wakes the author of the last `## DECISION NEEDED`. After PF-18: Blockers waits are watched. After PF-27: the mention form.

**SK-10. project-close 1.0.0 → 1.1.0.**

Now:
- **The retro holds judgment only.** The persona fills the retro card that cards-from-plan cut, with:
  - what went wrong, with links;
  - reason tags;
  - interventions that code cannot see, classed as gate, rescue or nudge (a "please continue" in chat, for example);
  - one proposed change with evidence links.
- **No counts.** The retro carries no stall counts, review rounds, cycle times or cost variance. The platform computes those (PF-22), and until then the retro has no numbers. (F39, F70)
- **Scorecard.** Drop the topology scorecard. Width, kickbacks and verifier kills are platform counts (PF-22).
- **Filing the proposal.** File it through the existing channel: a `skill-promotion` request with evidence links (`client-skill-authoring`:66). After TK32 it becomes a `skill-issue` ticket; see DQ-13. Threshold proposals go as a support request or ticket to the hub.
- **No scribe hand-off.** The closeout `## REPORT qa` on the closeout card is what wiki-upkeep reads on its daily run (SK-13).
- **Closing.** Set the EPIC to done. Archive only after DQ-10 and PF-32.

After PF-16: the NEAR_DONE stage turn runs this skill. After PF-22: the verification step checks that the final snapshot row exists, and the retro links it.

**SK-11. workflow-board 1.1.0 → 1.2.0.**

Now:
- **Cadence format.** Adopt the template's `## CADENCE` JSON block as the one Cadence format; PF-24 stops parsing it as STATE.
- **Trigger.** Name it honestly: "a human asks, or the platform cadence turn (DQ-09)". Never a hand-created cron (PRD 9.3).
- **Friday rollup.** A `## REPORT progress` on the Cadence card, which the scribe reads on its daily run. No `sessions_send`.

After PF-21:
- Monday turns run only when Backlog is non-empty and This Week is below capacity.
- The platform writes the Friday counts. A model turn runs only for overdue cards.
- OVERDUE works on workflow boards.

The Brightwire MCC crons retire before the Brightwire act switch (RB-00), not with C40.

**SK-12. work-topology 2.0.0 → 3.0.0.**

Now:
- Remove the legacy T0-T8 scripts and their tests: personas cannot exec them (F57), and nothing consumes their output.
- Make the fixture the pack verification (`ap:spoke-base/pack.yaml`:79), with at least one case per topology.
- `single` means the owner executes and a reviewer approves at QA.
- Width and kickback counts move to the platform (PF-22).
- The merge card carries `role: merge`.

After PF-18: WIDTH is a report-only platform finding.

**SK-13. wiki-upkeep (spoke) 1.0.0 → 1.1.0.**

Now: move the Brightwire cron-message doctrine (`bwc:crons.yaml`:24-31) into the skill.
- New sources: closeout `## REPORT` lines, retro cards and Cadence rollups, read on the daily run.
- New pages: `projects.md` (per `axle:docs/templates/spoke-wiki/projects.md`), the Friday line in `what-changed.md`, and run-cost lines. (F73)

After PF-34: the projects API as a source.

**SK-14. cron-job-authoring 1.0.0 → 1.1.0.** Now: never hand-create a cron for workflow or process cadence (PRD 9.3), and refuse such requests. After DQ-09: name the mechanism. (F81, F98)

**SK-15. report-skill-bug 1.0.0, spoke-admin-standing 1.0.0 → 1.1.0.** Now:
- No new category.
- Retro proposals that are skill defects go through report-skill-bug. TK32 turns report-skill-bug into a `skill-issue` wrapper, so this plan makes no competing edit.
- spoke-admin-standing already approves `skill-promotion` (:40). It gains "approve retro-sourced promotions with evidence links". If DQ-12 keeps spoke-level reviews, it also gains the monthly review duty. (F69)

**SK-16. Hub skills.**
- **`plan-document`:** retire it in the hub pack that follows the 0.2.2 pin and an earlier change, which supersedes #347 (DQ-07). Project PRDs go through project-intake. ADRs, design notes and plan updates go to `hub-docs-authoring`. The human-merge line (conflicting with RS-PRD-D5) goes with the retirement, as one PR, not two. (F61)
- **`hub-delegation-router`:** follow DQ-18. The recommendation is to keep only the routing table (who does what on the hub), with the brief shape and return channel taken from board-conventions. Results come back as a `## REPORT` on the card. (F88)
- **`agentops`:** retire it. The Done-gate ladder and residual classes move into references of critical-review and project-close, and the stamps the schema rejects are dropped. (F88)
- **`support-triage`:** stop naming a support cron (F83). Once tickets ship (TK23), untriaged tickets get a platform wake. Until then, retro-sourced promotions wait for a human-started triage, which is acceptable for the pilots' volume. Coordinate the `support`-kind trim with TK32.
- **`pack-authoring`:** a skill-promotion from a retro must carry evidence links and a fixture case that reproduces the failure.
- **`fleet-health`:** add a loop-health signal table covering: dead-man; sweep or fast-path errors; skipped boards; zero boards read on a tenant (`boards:0`, the clipping failure fixed by an earlier change and #303); non-JSON read audits (an earlier change); turn failure and no-op rates; and comment floods. Map it onto the existing heal ladder and RB-04. This replaces the first draft's `loop-health-triage` skill.
- **`hub-docs-authoring`:** name ADRs and design notes from former plan-document requests.
- **Hub `wiki-upkeep` 2.0.0 → 2.1.0:** a loop-health line and a fleet process-snapshot line, after PF-36 and PF-22.
- **`cost-review` and `model-perf-audit`:** the trigger becomes on demand or the DQ-09 cadence. They add bounded-turn spend by correlation id. (F83)

**SK-17. Department skills and persona defaults.**
- **`marketing-team-collaboration` 1.2.0 → 2.0.0:**
  - Remove T8 closeout and "Illegal: EPIC done without T8"; closeout is project-close.
  - Replace T0-T8 and EDGE with the four topologies, and drop the "every wake" scan.
  - Use one board per project and workflow boards for streams. Take DISPATCH from board-conventions.
  - Remove the names of tools that do not exist, merge the appended patch (:417-419), and add Use / Do NOT use triggers.
  - Move the craft gates into the content-and-website adapter (NS-02). Target: 250 lines or fewer. (F86)
- **`marketing-design-qa` and `marketing-adversarial-critique`:** the verdict is a `## REVIEW` on the card with reason tags, with no hard-coded model alias. (F87)
- **art-direction, pageforge-author and wireframe:** evidence without exec (link the artefacts; a runner computes hashes if needed), and EDGE_OUT becomes a `## REPORT`.
- **golden-reference-pack:** improvements go through the retro proposal.
- **`fireflies-meeting-analysis`:** a board placement rule, the dedupe key in the card STATE `origin` field (`fireflies:<meeting id>`), and the DQ-09 cadence instead of a hand-made agentTurn cron. (F90)
- **Persona defaults** (all departments, tenant-a-energy main, diego-delivery): remove the retired skill bindings. For Brightwire, also empty `HEARTBEAT.md` and remove the heartbeat sections (RB-00). (F84, F85)

**SK-18. Other spoke-base skills now in scope.**
- **`email-triage`:** an e-mail that asks for a multi-step deliverable is routed to the persona that runs project-intake. A one-card task goes to the department workflow board. It never creates a board card on an unnamed board. (F62)
- **`session-concurrency-guardrails`:** one line saying platform turns run in the per-card session, and card work stays there.
- **`memory-topology`:** review only. Check that its "Planka shared state" plane matches card-state v1.1.

### 5.2 New skills, and the entry point covered without one

No new skill runs the loop. Cadence, stall detection, reminders, escalation, metrics and loop-health alerts stay in the platform. The per-project retro stays in project-close (SK-10).

**Kickoff: step 0 of project-intake (not a separate skill).** This is the human entry point.
- **Purpose.** One plain way for a human to start a project or a PRD from chat or e-mail with any persona. It captures what intake needs, confirms it once, and tells the human where to look.
- **Why not a separate skill.** The trigger would be the same as intake's (`project-intake`:3), and a separate confirmation round would add a second human round-trip.
- **Triggers.** Use when a human asks to start a project, write or draft a PRD, "plan X", or build a multi-step deliverable, or when email-triage routes such a request. Do NOT use for:
  - a one-card task (card-execute or a workflow board);
  - a change to an existing project (comment on its EPIC);
  - a hub ADR or design note (hub-docs-authoring).
- **Inputs:**
  - the message and its sender, who is the requester;
  - ENVIRONMENT.md: GATE_HUMAN (PF-13), DOCUMENTS_PROVIDER and BOARDS_URL;
  - the roster's archetype drivers.
- **Capture record:**
  - requester;
  - goal, in one sentence;
  - archetype;
  - deadline;
  - budget ceiling in USD, or none, in which case the plan decides and an overrun gates;
  - customer-facing, yes or no;
  - named human, as a Planka username, defaulting to GATE_HUMAN;
  - department;
  - documents provider available.
- **Outputs:**
  - the board (with `members`) and the EPIC with `requester` and `human`;
  - the acceptance line in the origin thread, listing the fields, assumptions and board link;
  - one question comment on the EPIC mentioning the requester and the named human.
  
  That is one human round, and answers go on the EPIC. There are no further chat lines except the completion line (PRD 7.2) and, if DQ-20 keeps it, human-gate's 2M reminder.
- **Deferred:** the `prd-only` board shape and a Pulse "New project" form (DQ-26). `prd-only` needs template and sweep support: a board without P3/P4 must not look near-done to NEAR_DONE.
- **Dependencies:** PF-11 (`requester`), PF-13 (GATE_HUMAN), PF-24 (template names and `members` by default), PF-27 (mention form), SK-09.
- **Size:** at most 30 added lines in project-intake.
- **Eval plan.** Fixture cases:
  - capture-fields;
  - one-round (no separate confirmation message);
  - missing-human (ask before creating the board);
  - requester-not-human (both recorded and both mentioned);
  - hub-routing (a delivery PRD goes to intake; an ADR goes to hub-docs-authoring);
  - provider-none (said in the acceptance line, and P1 parked with a hub blocker);
  - single-task (decline and route);
  - no-chat-nudge (never "shall I continue?");
  - email-routed (email-triage hands off).

  Scenario SC-01 covers it live.

**NS-01. process-review (hub first).** Closes the self-improvement loop.
- **Purpose.** Turn retro judgments and platform metrics into a small number of specific changes (skill, template, threshold, adapter), each backed by evidence.
- **Triggers:**
  - The DQ-09 cadence on the first business day of the month, for hub main with the reviewer seat.
  - It fires only if the platform's period snapshot shows at least one closed project or at least N stall findings across the fleet. This deterministic gate is the legacy lesson.
  - The third monthly run of each quarter adds the cross-quarter comparison (PRD 5.9's quarterly tier).
  - A spoke-level monthly review runs only if DQ-12 agrees, and then only for a spoke that closed at least 3 projects that month.
  - It also runs when Casey asks.
- **Inputs:**
  - the platform-computed period snapshot (PF-22, and HP03 for the cross-spoke view): stall rate, cycle time, cost variance and human interventions by class, per department, archetype and pack version;
  - the period's retro cards;
  - open skill-promotion requests or tickets;
  - last month's review card.
- **Outputs.** One durable output: a `Process — <yyyy-mm>` card on the Hub operations workflow board, labelled `process` (PF-24 adds the label). It lists at most 3 proposals, each with evidence links. Each proposal is then:
  - an agent-packs PR through pack-authoring, with a fixture case that reproduces the failure;
  - or a thresholds PR on `fleet:hub/values.yaml` (class b);
  - or a hub card for platform defects.
  
  The hub wiki line comes from hub wiki-upkeep reading the card; it is not a second output.
- **Rules:**
  - each proposal cites at least 2 projects or a metric trend;
  - no proposal changes platform code directly (those become hub cards);
  - the review reads last month's proposals against the snapshot's pack-version column. That comparison is a query, not a model judgment.
- **Dependencies:** SK-10 retro, PF-22, PF-11, pack-authoring (SK-16), DQ-09, DQ-12, DQ-13.
- **Eval plan.** Fixture cases:
  - empty-period (one line on the card, no proposals);
  - clustering (synthetic retros grouped by rule or reason tag);
  - evidence-rule;
  - threshold-routing (hub values, never spoke values);
  - no-direct-PR-from-spoke;
  - fixture-per-change;
  - no-numbers-invented (every number quoted comes from the snapshot).

  Scenario SC-10.

**NS-02. Archetype adapters** (department packs, `PRD`:654):
- `dashboard-adapter` (delivery and finance: dataset producer and dashboard through the content repo);
- `memo-and-deck-adapter` (sales: claims register, legal pass, send gate);
- `content-and-website-adapter` (marketing: craft gates as acceptance criteria, ghost-dev preview, production publish gate, built from the gate sections of marketing-team-collaboration).

Details:
- **Purpose.** Supply the acceptance criteria, craft gates, PRD-D2 gate points and run-cost lines per archetype. implementation-plan copies them and critical-review checks them.
- **Triggers:** plan time and review time, for an EPIC with the matching archetype.
- **Inputs and outputs:** EPIC and PRD in; criteria rows and gates for the plan out.
- **Dependencies:** implementation-plan, critical-review.
- **Eval plan.** Per archetype, fixtures check that:
  - the criteria are present;
  - the gates stay within the PRD-D2 set;
  - the cost lines are there;
  - the stage is not redefined.
- **Timing (DQ-15):** the dashboard adapter before C30, memo-and-deck before C31, content-and-website before C32.

**NS-03. google-drive-client.**
- **Purpose.** The gdrive document skill that PRD 7.4 names (`PRD`:613), through `mcp-google-workspace`, so prd-draft and implementation-plan work on gdrive spokes. (F55)
- **Triggers:** P1 and P3 when `DOCUMENTS_PROVIDER` is `gdrive`.
- **Inputs and outputs:** a document title and body in; a document link on the EPIC out.
- **Dependencies:** PF-33 per-persona gdrive clients.
- **Eval plan:** fixtures for create, update, link and no-hostname-in-brief.

### 5.3 Human-facing runbook items (not skills)

- **RB-00. Legacy loop check before any Brightwire mode change.** (The hub moved to comment on 2026-09-24, an earlier change.)
  - On Brightwire, confirm from gateway sessions and spend by persona whether ambient heartbeat turns run. Empty every `tenants/*/defaults/personas/*/HEARTBEAT.md`, or set the heartbeat interval to 0.
  - Retire the Brightwire MCC crons (`bwc:crons.yaml`:137-199).
  - Both are preconditions of the Brightwire act switch. The lint in 7.1 keeps HEARTBEAT.md empty. (F85, F82, F98)
- **RB-01. Start a project or a PRD.** A requester guide in the product wiki (axle-docs `wiki/`), linked from each spoke's how-we-work page. It covers:
  - what to say and which fields are captured;
  - the acceptance line and the questions on the EPIC;
  - where to look: the board link and Pulse Projects overview;
  - what the e-mails mean and how to answer on a card. Mention e-mail is live on the hub; the spokes send none until they have Planka SMTP;
  - what "blocked" looks like on the board;
  - how to stop a project.
- **RB-02. Answering a decision.** For the gate human:
  - what a `## DECISION NEEDED` contains;
  - the reply forms: approve / change: … / stop;
  - the expected response time (5 minutes in act mode);
  - what happens with an answer given in chat instead of on the card.
- **RB-03. The monthly process review.** What Casey reads on the `Process` card, how proposals become PRs, and where thresholds live.
- **RB-04. Loop modes and loop health.** An operator runbook that extends `axle:docs/runbooks/project-fast-path.md`:
  - moving a tenant from report to comment to act, with soak criteria. The order is: the hub first (in comment since 2026-09-24 20:02 UTC, an earlier change), then tenant-a-energy, then brightwire (both in report), then the rest. canary is no longer a sweep tenant (an earlier change);
  - the runtime pause (PF-07) as the first rollback step, then the class-b fleet PR;
  - reading the loop-health signals and the diagnosis steps (from the dropped `loop-health-triage`).

  Also fix `fleet-operations-guide.md`:87.
- **RB-05. Board hygiene.**
  - Split the "Merge classes" and "EPIC: tickets" EPICs off the Spoke project workflow v1 board, and fix the tickets EPIC's STATE.
  - Start new hub projects on the standard seven lists.
  - Brightwire archive: card C70. (F33)
- **RB-06. Planka accounts.** Humans need SSO accounts and board membership. The gate human's Planka username goes in ENVIRONMENT.md as GATE_HUMAN (PF-13). Mention e-mail works on the hub (hub-boards SMTP, an earlier change); the spokes need Planka SMTP before gate humans there get e-mail. Persona bot users never receive mail.
- **RB-07. Casey-only steps.** These go on the hub Planka card, not in PR text or repo docs:
  - mint `platform--control-api--LITELLM_SPEND_KEY` and `PLANKA_WEBHOOK_SECRET`;
  - run an earlier change (carry) at the hub 0.2.2 pin, following the Casey checklist on hub card F1 1871447878220646244 (token mints, disk snapshot, directives B and A, carry);
  - update the review-lane key (PF-31);
  - apply the writer-identity keys (PF-35);
  - move an earlier change (supersedes #347) out of draft after the pin.
- **RB-08. Fix card C71's OWNS.** Thresholds live in `fleet:hub/values.yaml` `SWEEP_TENANTS`.

### 5.4 Platform follow-ups the skills depend on

Owner "this plan" means the cards are costed in section 10. The other owners are the related programmes.

Sequencing against the tickets EPIC:
- Its OWNS lists `sweep.js` and `requests.js`.
- PF-03, PF-05 and PF-06 are small defect fixes that TK23 would otherwise inherit, so they go first.
- PF-18 and PF-21 build on TK23's rule set by board kind.
- Nothing here touches `requests.js`, because the first draft's `process-change` request kind is dropped.

**Wave 0: finish the wake path.** `run-turn` is proven live on the hub; the rest is not costed here.

| ID | Follow-up | Owner | Unblocks |
|---|---|---|---|
| PF-01 | `run-turn` completed end to end on the hub on 2026-09-24 (directive f8feb2ed: transport gateway-rpc, status ok, deliver false, about 16 s; one `## REPORT wake-test ok` on hub test card 1871391833720882954; audit persona=main), through the sidecar's localhost gateway `agent` RPC (an earlier change; sidecar 2b9762f3, an earlier change). TK01 is settled: RPC. The default model is `litellm/default` (an earlier change; control-api 796250ee, an earlier change). Remaining: TK02 and C21 acceptance 3 (ten forced findings for under USD 0.50), not yet run | tickets plan | F93; everything in act mode |

**Wave 1: the minimum viable loop.** All of it lands before the hub moves to act. The MVL runs on the hub (Casey, 2026-09-24); tenant-a-energy follows.

| ID | Follow-up | Where | Owner | Unblocks |
|---|---|---|---|---|
| PF-02 | Reviewer-seat wake for PR reviews (RS22), removal of the built-in LiteLLM reviewer (RS23), and recording the reviewer's model (RS24) | `reviews.js` | reviewer-seat plan | F96; SK-04, SC-03 |
| PF-03 | Pass `directives` into the Sweep, with a test of the production wiring | `server.js`:131 | this plan | F02 |
| PF-04 | Link runners to cards by `card_id`, with `ticket` as a fallback | `sweep.js`:153-159, 649-653 | this plan | F22; SK-03, SK-08 |
| PF-05 | Wake routing by role (list below) | `sweep.js`:273-290; `fastpath.js`:59-87, 250 | this plan | F06-F12; SK-01, SK-04, SK-07, SK-09 |
| PF-06 | Freshness and escalation (list below) | `sweep.js`:190-225, 562-669; `fastpath.js`:276-311 | this plan | F21, F25-F28, F34, F71 |
| PF-07 | Turn guardrails in `directives.js`, not in skill text (list below) | `directives.js`; `fleet:hub/values.yaml` | this plan | F94, F20 (DQ-02) |
| PF-08 | Lane and outcome (list below) | `sweep.js`:43-48, 292-301; `fastpath.js`:107-117; `directives.js`:37-108; `handlers.js`:198-289 | this plan | F16, F17, F19, F20 |
| PF-09 | Spend on (Casey mints the key, RB-07). Window per PRD-D7. Turn spend read back by correlation id. | `fleet:hub/values.yaml`:311-314 | this plan | F03; PF-17, 8.3 gates |
| PF-10 | Dead-man in code, one implementation shared with TK25 (list below) | `fastpath.js`:214-216; `sweep.js`:510-514; digest | this plan with TK25 | F77, F76 (part) |
| PF-11 | card-state v1.1, additive, in one PR sequenced with TK12's `ticket` object and `blocked_on` (list below) | `ap:schemas/card-state.v1.json` | this plan with TK12 | F40; SK-01, SK-02, SK-05, SK-06 |
| PF-12 | Cross-repo conformance test and `test_card_state.py` in CI (costed in section 10 D) | agent-packs CI reading pinned axle files | this plan | F35, F41 |
| PF-13 | ENVIRONMENT.md gains `GATE_HUMAN` (a Planka username), rendered by the axle-spoke chart | `ap:spoke-base/templates/ENVIRONMENT.md`; chart | this plan | F62; SK-02, SK-09 |
| PF-14 | tenant-a-energy seats (list below); spoke documents in phase two | `ap:tenants/tenant-a-energy/pack.yaml`; `fleet:spokes/tenant-a-energy/values.yaml` | this plan | F47, F48, F50, F52 for the tenant-a-energy step; F54 in phase two |
| PF-15 | READY_NOT_DISPATCHED: a Backlog card whose `depends_on` are all Done and which has no DISPATCH, including planning cards whose upstream card is approved | `sweep.js`:17, 197-267 | this plan | F24; SK-06 |
| PF-16 | Narrow stage profile, behind a fleet flag, only after PF-07 and PF-17 (list below) | `sweep.js`:43-48; `directives.js` | this plan | F15 (DQ-03); SK-06, SK-08, SK-10 |
| PF-17 | Cap check at runner create: EPIC cap against window spend. A null window allows the run and notes it on the DISPATCH. | `runners.js`:521-579 | this plan | SK-08 |

PF-05, wake routing by role:
- Known agents are the pack roster plus the human registry of RS31, not every assignee.
- The username or userId → agent map comes from the roster, and the hub maps `carlos` → `main`.
- A REPORT qa, or QA_WAIT, goes to the reviewer of record: the work card's `owner`, else the EPIC reviewer.
- A REVIEW goes to the implementer.
- A HUMAN_COMMENT on Human Review or Blockers goes to the author of the last DECISION NEEDED, else the EPIC owner.
- A coding-agent REPORT goes to the dispatcher named in DISPATCH, else engineering.
- QUESTION_WAIT goes to the EPIC owner.
- No review wake is routed until PF-08's review lane is live.

PF-06, freshness and escalation:
- Freshness is tracked per rule from the persisted findings, not from the last comment. This fixes two rules on one card taking turns.
- The idle acknowledgement snoozes the rule for N hours and does not count toward escalation. Its shape is `## REPORT idle <reason>`, per DQ-24; the SWEEP shape stays the platform's voice.
- A no-op turn makes its finding fresh again after N hours.
- Findings get `resolved_at`.
- HUMAN_NO_MENTION ignores SWEEP comments.
- Age is measured from the last non-SWEEP comment.
- NO_REPORT resets only on a REPORT, a REVIEW or a move.
- CODER_FAILED clears on a later success.
- Comment mode gets a cooldown, and in comment mode a human-review finding mentions the human only if the card is also moved.

PF-07, turn guardrails:
- a per-tenant daily turn count and USD budget;
- a per-card cap on turns per day;
- a per-turn USD and tool-call ceiling (PRD 5.6(2), O2);
- when a budget is exhausted, the tenant's loop pauses and posts one comment on a Hub operations card;
- a runtime `loop: paused` switch per tenant, which the hub token or mateo-reliability can set without a PR;
- stage turns run in their own queue at a lower priority than fast-path wakes.

PF-08, lane and outcome:
- The lane follows the seat: reviewer → review lane, and `## TIER premium` → premium.
- The rule → expected action → skill table lives in code and renders the turn message. This is the one copy (F19).
- The outcome is recorded on the directive: did the woken persona write to the board after dispatch?
- Issued turns are validated with `validateRunTurnParams`.
- The lane override sits behind a fleet flag.

PF-10, dead-man:
- The fast path audits quiet ticks as heartbeat rows.
- An alert fires when:
  - the last sweep is more than 90 minutes old;
  - errors repeat on consecutive ticks;
  - or boards swept ≠ boards seen − boards skipped.
- The alert is one comment with a human mention on a Hub operations card, plus a digest line. No persona is involved.

PF-11, card-state v1.1 fields:
- `requester`;
- `role` (closeout, retro or merge);
- `report_every_h`;
- status `ready` either removed or defined.

PF-14, tenant-a-energy seats (spoke documents in phase two):
- The tenant pack inherits the engineering and reviewer seats (RS-PRD-D3/D4), with `control_api_request`.
- The reviewer lane is set to a non-Gemini model from the default tier (PF-31 for tenant-a-energy).
- agentToAgent comes from the roster.
- A documents provider: sharepoint through the it department's `sharepoint-client` and a per-persona client, since tenant-a-energy runs Teams. Where spoke documents live is phase two (Casey, 2026-09-24). Until then a tenant-a-energy project starts from a PRD a human links on the EPIC. The PRD stage is proven first on the hub MVL.

PF-16, narrow stage profile. It covers MENTION on planning cards, READY_NOT_DISPATCHED, NEAR_DONE and CODER_FAILED. The turn gets:
- the persona's non-destructive pack tools;
- plus `control_api_request`;
- 600 s.

**Wave 2: cover every board and rule; measure.**

| ID | Follow-up | Where | Owner | Unblocks |
|---|---|---|---|---|
| PF-18 | Remaining rules, built on TK23's rule set by board kind (list below) | `sweep.js`:17, 100-146, 161-163, 197-267, 535 | this plan | F23, F24, F32, F40 |
| PF-19 | Per-rule supervision tool sets (labels, checklist, assignee, due date, remove_label) and a stage profile for cadence turns | `sweep.js`:43-48 | this plan | F15 |
| PF-20 | Apply labels with moves (`needs-human`, `stalled`, `over-estimate`) and set the status. OVER_ESTIMATE mentions the human. | `sweep.js`:190-194, 304-305, 570-581 | this plan | F28 (DQ-25) |
| PF-21 | Workflow boards and cadence (list below) | `sweep.js`:17, 30-33, 524; `fastpath.js`:227 | this plan, merged with TK23 | F29, F81 (DQ-09) |
| PF-22 | Metrics foundation (list below) | `sweep.js`:525, 672-714; `producer.mjs`; `manifest.json`:177, 222; `cronjob-dataset-producer.yaml`:64-74 | this plan; HP03 for the fleet view | F39, F45, F68, F70, F75 |
| PF-23 | Per-project spend attribution: tag LiteLLM metadata with board and card. Only if DQ-08 amends PRD-D7. | `spend.js`; `sweep.js`:550-556 | this plan (conditional) | F31 |

PF-18, remaining rules:
- HUMAN_* and QUESTION_WAIT on the EPIC;
- BLOCKED_WAIT;
- STATUS_MISMATCH (report-only);
- WIDTH (report-only);
- NO_REPORT using the card's `report_every_h` when it is set;
- an OWNS parser that compares only repo-prefixed lines;
- closeout detection by `role`.

PF-21, workflow boards and cadence:
- A profile for the workflow list set, keyed on the Cadence card.
- OVERDUE, MENTION and HUMAN_COMMENT on workflow boards.
- Workflow rows in the read model.
- Cadence per DQ-09, with deterministic gates:
  - **Monday:** a turn only if Backlog is non-empty and This Week is below capacity.
  - **Friday:** the platform writes the counts as a comment and a dataset row, and runs a model turn only for overdue cards.
  - **Monthly:** the process review, gated as in NS-01.

PF-22, metrics foundation:
- A final snapshot when an EPIC turns done, and closed boards kept in the read model.
- History retention per period, and the producer requests the history.
- Department, project, archetype and pack-version columns.
- These are computed from findings, `## REVIEW` comments and `fix_cycle`: review rounds, reason mix, rework by tier, human interventions by class, width_peak and kickbacks.
- The producer stops reading persona-written STATE fields.
- `STALL_RULES` as defined in 9.1.
- The manifest vocabulary fixed.
- A per-tenant monthly process snapshot endpoint.

**Wave 3: contracts and board tooling.**

| ID | Follow-up | Where | Owner | Unblocks |
|---|---|---|---|---|
| PF-24 | Template fixes (list below) | `template.ts`:9-111; `mcp server.ts`:625-644 | this plan | F37, F38, F43 |
| PF-25 | Write-time validation in mcp-planka (list below) | `mcp server.ts`:321-352; `summary.ts`:23-34 | this plan | F36, F42 |
| PF-26 | `board_summary`: lastComment for every active card (active lists first, no 60-card cap), a list-changed timestamp, and a card URL field | `mcp server.ts`:250-261; `summary.ts`:96-111, 163 | this plan | F30, F46 |
| PF-27 | Mentions (list below) | `platform-mail.md`:118-125; `mcp server.ts`:385-392; `fastpath.js`:31 | this plan | F14 |
| PF-28 | Events (list below) | `reviews.js`:480-481; `reporting.js`; `fastpath.js`:240-243 | this plan | F13, F66 |
| PF-29 | A fork card (`state.parent`) may reuse its parent's branch | `runners.js`:587-597 | this plan | SK-08 |

PF-24, template fixes:
- Planning cards carry state `P01`-`P04`, with PRD 5.2 titles (or per DQ-06).
- Full briefs, including BUDGET and TIER.
- Unset fields are left out instead of null, and topology is not pre-stamped.
- `members` by default.
- A `process` label.
- Distinct label colours (stalled vs risk:R2, retro vs lane:persona).
- The Cadence block is not parsed as STATE.

PF-25, write-time validation:
- Warn first. Refusing sits behind a fleet flag, switched on after a soak.
- `stateError` is reported on schema errors.
- A copy of the schema is vendored into axle.

PF-27, mentions:
- A hub probe of whether a plain `@username`, not only Planka markup, sends e-mail. Hub mention e-mail is confirmed (an earlier change; Casey, 2026-09-24). Spokes get Planka SMTP before any spoke probe.
- If it does not, mcp-planka converts plain mentions to Planka markup, behind a fleet flag.
- MENTION_RE accepts both forms, with a userId → persona map.

PF-28, events:
- The module creates the webhook and its secret.
- Card create and move become events.
- A merge posts `## REPORT coding-agent merged`, which wakes the reviewer.
- A card first seen within 10 minutes of its creation is not swallowed as baseline.

**Wave 4: fleet rollout, identity, documents, observability.**

| ID | Follow-up | Where | Owner | Unblocks |
|---|---|---|---|---|
| PF-30 | Seats and access fleet-wide (list below) | `ap:spoke-base/pack.yaml`:224-277; `ap:tenants/*/pack.yaml`; `ap:hub/pack.yaml`:199; `fleet:hub/agents-values.yaml`:174-184; `fleet:spokes/*/values.yaml` | this plan | F47-F50, F95, F98 |
| PF-31 | Spoke review lanes: pack lane on a non-Gemini model from the default tier (an earlier change merged) plus the gateway catalog and a Casey key update. validate-pack checks the model family, not the lane string. | `ap:spoke-base/pack.yaml`:36-40; `ap:tools/validate-pack.py`:106-126 | this plan | F52 (DQ-04) |
| PF-32 | Archive: reclassify `planka_archive_board` to write tier (it renames the board and requires the EPIC to be done), or build the approval store | `tools.yaml`:83-84; `governed-gateway/src/server.ts`:228 | this plan | F53 (DQ-10) |
| PF-33 | Documents: an earlier change (draft; supersedes #347; repo documents provider from agent-packs #62, merged) after the hub pin; per-persona gdrive and sharepoint clients on spokes in phase two; NS-03 | an earlier change; `spoke-documents.md`:87-109 | this plan | F51, F54, F55 |
| PF-34 | A read-only `projects` resource (later also `process`) in the sidecar proxy | `controlproxy.js`:13, 40; `axle:charts/axle-spoke/values.yaml`:489 | this plan | F58; SK-07, SK-13 |
| PF-35 | One platform writer identity per tenant, used by the sweep, the fast path and Tickets. Today the hub's SWEEP comments are authored by carlos (the hub tenant key is Carlos's Planka user); this PF is that follow-up. It extends TK15's `fleet-support` rather than adding a separate `axle-loop` user. | module-planka hooks; `hub-boards.yaml`; `sweep.js` | this plan with TK15 | F59 (DQ-11) |
| PF-36 | Loop-health read model and panel rows, delivered as additions to the Hub Pulse plan (HP03, HP04) and the spoke process-health dashboard, not as a parallel panel (list below) | `sweep.js`, `fastpath.js`, `directives.js`, `producer.mjs`, `hub-pulse-plan.md` | this plan with the Hub Pulse project | F76, F78, F79, F80 |
| PF-37 | Executor for human-gate's 2M-business-day origin-thread reminder, only if DQ-20 keeps it | Control API chat path | this plan (conditional) | F18 |

PF-30, seats and access:
- The triad in tenant packs (RS-PRD-D3/D4), with `control_api_request` for engineering and reviewer.
- `runners:read` for hub main.
- agentToAgent per gateway, from the roster. On the hub, `governance` stays until the 0.2.2 pin, then is swapped for reviewer and engineering.
- A skill-to-seat field in the pack manifest, so eval-skill can check allow lists.
- Review francisco-finance's `write: ask`.
- `cron` per DQ-21.
- `crons.prune: true` once wiki-upkeep is declared.

PF-36, loop-health rows:
- runs, with quiet ticks included;
- errors;
- skipped boards by reason;
- boards swept against boards seen;
- findings by rule, open and resolved;
- wakes issued, suppressed, failed and timed out;
- turn outcome and turn spend;
- the directive queue;
- a mode badge ("report only: nobody is woken") and a dead-man badge.

---

## 6. Conventions every skill must keep

1. **One source per fact.** Names are spelled in code (`template.ts` and the rule table, `PRD`:696). `board-conventions` quotes them for personas, and the conformance test (PF-12) fails when a quote differs. Other skills link to board-conventions and never restate it. Thresholds and rule tables are pointed to, never copied.
2. **Thin stages.** One stage, one card and one exit per skill, at or under about 130 lines. Judgment only: no scheduling, polling, counting of time, registries or "scan on every wake".
3. **No loop machinery in skills.** None of the following:
   - `[[loop:*]]` markers;
   - heartbeat checklists (HEARTBEAT.md stays empty);
   - board registry files;
   - LLM watchdog crons;
   - hand-created crons for workflow or process cadence.

   The platform wakes; the skill acts.
4. **The board is the bus.**
   - A hand-off is an assignment on the card, plus an @mention until PF-05 lands. Persona @mentions then disappear from stage exits.
   - `sessions_send` is not used for stage hand-offs.
   - Chat carries the acceptance line and the completion line (PRD 7.2), and human-gate's single 2M reminder if DQ-20 keeps it.
5. **Durable action.** A bounded turn ends in at least one durable action from the list in its turn message, and the idle acknowledgement counts as one. A stage exit ends with its defined shape: `## REPORT`, `## REVIEW` or `## DECISION NEEDED`. Status-only output is a defect.
6. **Humans by mention on a card.** Humans enter through:
   - intake questions on the EPIC;
   - the requester mention at acceptance and completion;
   - gates in Human Review or Blockers, for the PRD-D2 reasons or an escalation.

   Humans may own human units (PRD 5.4). Answers go on the card.
7. **Independence.** Nobody moves its own work to Done. The reviewer is a different persona on a different model family. No verdict is given from a turn on the author's lane, and every REPORT names the author's lane.
8. **Typed state.** State lives only in the `## STATE` block and must validate against the current schema. New fields arrive through a schema version bump, never ad hoc.
9. **Platform facts as the code has them.** A skill states platform behaviour as the code implements it, and points to where it lives.
10. **Descriptions and checks.** Every description has Use and Do NOT use triggers. Every skill ends with a Verification section, and every skill has a fixture with markers and forbidden strings.
11. **Department packs adapt and never redefine.** They add acceptance criteria and craft gates, never a stage, a closeout or a list set (`PRD`:654).
12. **Cost in USD from measured data.** Skills estimate from the tenant's measured per-card cost by tier and archetype, or mark the estimate unbaselined. They never convert from hours and never use a fixed range.
13. **Personas never count.** Metrics come from the platform. Retros hold judgment.
14. **Plain language.** Use they/them or "Casey" for Casey. Hostnames appear only through BOARDS_URL in runner `card` fields. No secrets.

---

## 7. Testing and evals

### 7.1 Per-skill fixtures (static, today's `eval-skill.sh`)

- **Update every stage fixture** so its markers cover the new doctrine:
  - assignment hand-offs;
  - the current runner body;
  - linkage by `card`;
  - canonical repo OWNS syntax;
  - the P0 bound from BUDGET;
  - retro without numbers;
  - `lane:` on REPORTs.
- **Add forbidden strings:** `T8_`, `T0-T8`, `EDGE_IN`, `sessionKey`, `expectBy`, `project-planning`, `agent-loop-hardening`, `multi-agent-orchestration`, `heartbeat poll`, `skill_workshop`, `planka_list_mentions` (in human-gate), `"review": false` (in the tenant route), `card-<`, `sessions_send` (in stage skills) and `5-25 USD` (in skill text).
- **Add a seat field first.** A skill-to-seat field goes into the pack manifest. Then an allow-list check in `eval-skill.sh` verifies that every expected tool is allowed for the seats that run the skill. That catches F48.
- **Add a pack lint** that rejects a non-empty `HEARTBEAT.md` under any `defaults/personas/` and the retired skill names (F89).
- **New fixtures.** NS-01 to NS-03 ship with fixtures of at least 6 cases each, and the kickoff step adds 9 cases to project-intake.
- **work-topology.** Its fixture becomes the pack verification.
- **Regression library.** Every failure mode a retro or process review finds becomes a fixture case in the same PR as the fix (NS-01 rule).

### 7.2 Contract tests (CI, no model)

| Test | Repo | Checks |
|---|---|---|
| Conformance (PF-12, Wave 1) | agent-packs CI reading pinned axle files | List names, labels, shapes (including `## DECISION NEEDED` against RS32 and `## TICKET` against TK12), rule names and fields agree across `board-conventions`, `template.ts`, `sweep.js`, `fastpath.js`, `summary.ts`, `producer.mjs` and the schema |
| Schema | agent-packs | `test_card_state.py` in CI; examples validate |
| Template output | axle mcp-planka | A rendered EPIC, planning cards and Cadence block validate against the vendored schema |
| Sweep wiring | axle control-api | The production `Sweep` construction carries `directives` (PF-03) |
| Wake routing table | axle control-api | Rule or event → role for QA, REVIEW, HUMAN_COMMENT, coding-agent REPORT and QUESTION; human registry respected (PF-05) |
| Freshness | axle control-api | Per-rule freshness, the idle snooze, the no-op re-fire, two rules on one card, SWEEP-shape filters (PF-06) |
| Turn guardrails | axle control-api | Budget exhaustion pauses the tenant and posts once; the pause switch holds (PF-07) |
| Producer non-null | axle chart tests | A fixture board with a retro gives non-null cycle time, review rounds, cost variance and human interventions by class, all computed by the platform (PF-22) |
| Lint | agent-packs | Retired names, T-ids and non-empty HEARTBEAT.md blocked |

### 7.3 Live mode for stage skills

This implements the TODO at `ap:tools/eval-skill.sh`:23-26. Each case:
- runs one skill against a scratch Planka board on the hub first (hub first, Casey 2026-09-24), then in the tenant-a-energy demo tenant, with the real persona;
- asserts on board state with deterministic reads: list, STATE fields, last comment shape, mentions;
- uses a model rubric only for prose quality.

Budget: 1-3 USD per case. Live mode runs only on skill PRs that change the procedure section. The run budget is in section 10.

### 7.4 Cross-skill scenarios

These run first on the hub scratch project (the MVL, for example C73's restructure) in act mode, then on tenant-a-energy. PF-14 in the Needs column applies to the tenant-a-energy run only.

| ID | Scenario | Pass condition | Needs |
|---|---|---|---|
| SC-01 | Kickoff → intake → PRD → review approve | One human round; board valid; P1 approved by the reviewer seat on the review lane; zero chat nudges. The hub run comes first and needs the pin, an earlier change (supersedes #347) and DQ-07. The tenant-a-energy run follows. | SK-02-SK-04, PF-03, PF-05, PF-08, PF-11, PF-13, PF-14, PF-16 |
| SC-02 | PRD changes loop, 2 rounds, then escalate | `fix_cycle` = 2 exactly; third changes → Human Review with the mention; e-mail received (hub: SMTP live via an earlier change; a spoke run needs Planka SMTP first) | SK-03, SK-04, SK-09, PF-14, PF-27 |
| SC-03 | Coder card: dispatch → fail → fork → success → merge → Done | Runner linked to the card; CODER_FAILED fires once and clears; fork on its own branch; reviewer seat woken for the PR review and after the merge | SK-08, PF-02, PF-04, PF-06, PF-14, PF-17 (merge event after PF-28) |
| SC-04 | Human gate: DECISION NEEDED → answer on the card | The opener wakes within 5 min; decision recorded on the EPIC; label removed | SK-09, PF-05, PF-13, PF-27 |
| SC-05 | Silent persona | A no-op turn is recorded as no-op, re-fires and escalates on the third finding | PF-03, PF-06, PF-08 |
| SC-06 | Idle acknowledgement | The idle reply snoozes the rule and does not escalate | PF-06 |
| SC-07 | Two rules on one card (NO_REPORT and OVERDUE) | No escalation without turns; each rule escalates only on its own history | PF-06 |
| SC-08 | Closeout | NEAR_DONE stage turn → retro filled with judgment only → final snapshot → dataset row with the four metrics non-null | SK-10, PF-09, PF-16, PF-22 |
| SC-09 | Workflow board week | Monday turn only when the gates hold; pull to capacity with due dates; overdue card gets a turn; Friday counts written by the platform | SK-11, PF-21, DQ-09 |
| SC-10 | Process review on a synthetic month | Gate holds on an empty month; with data, 1-3 proposals on one `Process` card, each with evidence and a fixture case | NS-01, PF-22 |
| SC-11 | Loop dead-man | Stop the sweep for 2 h → one alert comment with a human mention and a digest line; no persona involved | PF-10 |
| SC-12 | Turn budget exhaustion | Daily budget hit → the tenant pauses, one comment, resumes next day; fast-path wakes are not starved by stage turns | PF-07 |

### 7.5 Pilot as acceptance

Order:
1. **The MVL scratch project on the hub** (a hub pilot or scratch project, for example hub card C73's restructure). Three or four cards in a pipeline, one coder card and one human gate. It runs after Waves 0 and 1.
2. **A hub project.** SK-12 (work-topology 3.0.0) run as a real hub project on standard lists, after the hub moves to act.
3. **A tenant-a-energy demo dashboard project.**
4. **Brightwire pilots** C30 (dashboard), C31 (memo), C32 (website), then C40 (workflow boards).

A pilot passes when all of the following hold:
- no human "please continue" nudges in chat;
- every stall is recovered within 2 turns or escalated with a mention;
- humans are touched only at designed gates;
- zero invalid STATE blocks (PF-25 warn mode reports them);
- the retro is complete, and its dataset row has no nulls in the four required metrics;
- spend is at or under the cap, and daily turn spend is under the PF-07 budget;
- the PF-10 dead-man stayed quiet for the whole run.

---

## 8. Rollout

### 8.1 Preconditions

1. **RB-00** on Brightwire: heartbeat check and MCC cron retirement.
2. **Hub pin to hub 0.2.2:**
   - merge an earlier change;
   - Casey works the F1 checklist on Planka card 1871447878220646244: token mints, disk snapshot, directives B and A, then the carry (RB-07);
   - pin, swapping `governance` for `reviewer` in agentToAgent and in `reviewer.persona` in the same fleet PR;
   - then take an earlier change (supersedes #347) out of draft.
3. **Rebuild the spokes** on spoke-base 0.3.4: Brightwire (lacks #62) and tenant-a-energy (lacks #53 and #62). This is less urgent than the hub pin and can ride train A.

### 8.2 Release trains

Version numbers are assigned at release. The tickets plan claims spoke-base 0.4.0 and hub 0.3.0 for its T3 exit (`tickets plan`:218). This plan takes the next free minor when each train ships (DQ-19).

| Train | Contents | Needs first |
|---|---|---|
| A: skill fixes | SK-01-SK-18 Now parts; kickoff step 0; fixtures, lint, allow-list check | PF-04, PF-11, PF-12, PF-13 (and the skill-to-seat field for the allow-list check) |
| B: wake contract | SK-01 §9 final text; persona @mentions dropped from stage exits; SK-07, SK-09 and SK-11 final text; idle shape per DQ-24 | PF-05, PF-06, PF-08, PF-18, PF-21 |
| C: metrics | SK-10 retro links to the dataset row; NS-01; SK-13 projects API | PF-22, PF-34 |
| hub pack | 0.2.2 pin first; then each train plus SK-16 | #312, an earlier change and the F1 checklist (token mints, disk snapshot, directives B and A, carry); PF-30 agentToAgent |
| department packs | SK-17 with train A; NS-02 adapters before C30-C32 | train A |
| tenant packs | tenant-a-energy first on every train, then Brightwire, then tenant-b, tenant-c, tenant-d, tenant-e and tenant-f in roster order after the pilots | PF-14 (tenant-a), PF-30 (others) |

### 8.3 Canary order

1. **Hub first** (Casey, 2026-09-24). It has been a sweep and fast-path tenant since an earlier change and in comment mode since 2026-09-24 20:02 UTC (an earlier change). The MVL runs here. It moves comment → act with a 48 h soak after Waves 0 and 1 and the three conditions below. The hub moves to act only when:
   - PF-05's roster map is live. Today the fast path already reports owner carlos as hub main in comment mode; PF-05 makes that mapping come from the roster, so Casey's assignments are safe in act mode;
   - RB-05 has split the extra EPICs;
   - the 0.2.2 pin is in (prepared, not merged: earlier changes in draft, Casey's F1 checklist).

   These preconditions go on a new act-mode card that replaces the "C75" reference, because C75 names two hub cards (the hub-loop card and "Fleet-wide Vision Capability").
2. **tenant-a-energy** (the demo spoke, in report today). It moves report → comment for 24 h, then act with a 48 h soak, after the hub passes and PF-14.
3. **Brightwire.** After RB-00 and PF-30 seats, with the same steps.
4. **Remaining tenants,** in roster order with `soakMinutes`.

Gates between steps. Each names the follow-up that makes it measurable:

| Gate | Measured by |
|---|---|
| no duplicate turns per card | PF-08 directive audit |
| a no-op turn rate under 20% | PF-08 outcome |
| zero false HUMAN_NO_MENTION findings | PF-06 |
| the invalid-STATE count falling | PF-25 warn mode |
| no dead-man alert | PF-10 |
| daily turn spend under budget | PF-07, PF-09 |

Rollback:
1. Set the runtime `loop: paused` switch (PF-07). It takes effect at once and needs no PR.
2. Then open a class-b fleet PR that sets the mode back to comment.

### 8.4 Merge classes

**Live posture today:**
- **agent-packs:** every PR merges on the reviewer's approve plus green checks, whatever its class. `your-org/packs-repo:**` is a routine path with auto-merge on `**` (`fleet:hub/values.yaml`:279, 284; Casey, 2026-09-23). `mergeclasses.js` is imported by nothing, and MC21 is in Ready.
- **axle and fleet:** the interim `tools/pr-sweep.sh` merges class a on approve (`fleet:hub/values.yaml`:115). Class b needs one human decision, and core always does.

**Policy classes** (`fleet:policies/merge-classes.yaml`; a PR takes the highest class of any file it touches):

| Change | Paths | Policy class | Effective today |
|---|---|---|---|
| Skill text under spoke-base or hub | `ap:*/skills/**` | a | auto-merge |
| Department or tenant skills, fixtures, persona defaults, tenant packs, schema | `ap:departments/*/skills/**`, `ap:*/fixtures/**`, `ap:*/defaults/**`, `ap:tenants/**`, `ap:schemas/**` | b (unlisted; `*` does not cross `/`) | auto-merge |
| Top-level pack manifests | `ap:*/pack.yaml` | b | auto-merge |
| CI, validator | `ap:.github/**`, `ap:ci/**`, `validate-pack.py` | core | auto-merge (the policy is not enforced yet) |
| mcp-planka, sidecar, dataset producer, spoke chart, templates, runbooks | `axle:services/mcp/**`, `services/sidecar/**`, `services/dataset-producer/**`, `charts/axle-spoke/**`, `docs/**` | a | interim sweep on approve |
| Control API (sweep, fast path, directives, runners, reviews) | `axle:services/control-api/**` | b | human |
| Control API auth, scopes, tokens | `auth.js`, `scopes.js`, `tokens.js` | core | human |
| Loop modes, thresholds, spend, flags, hub pins, and every tenant's mode | `fleet:hub/**` | b | human |
| tenant-a-energy pins | `fleet:spokes/tenant-a-energy/**` | a | interim sweep |
| Brightwire and other spoke pins | `fleet:spokes/**` | b | human |
| LLM proxy catalog, hub Planka identities | `fleet:bootstrap/**` | core | human |
| Merge-class policy itself | `fleet:policies/**` | core | human |

Consequences:
- **Mode flips.** Every act flip and every rollback, tenant-a-energy's included, is a class-b change to `fleet:hub/values.yaml`. The runtime pause (PF-07) is therefore the fast rollback path.
- **Behaviour switches.** Code in class a paths ships dark: the lane override, the stage profile, refuse-mode validation and mention conversion. Each is switched on by a fleet values flag, so the switch is a class-b human decision.
- **When MC21 lands.** Fixtures, department skills, persona defaults, tenant packs and the schema become class b, unless the policy is amended first (DQ-14). That would mean one human approval per skill PR that carries its fixture.
- **PR hygiene.** Keep skill-text PRs separate from pack-version bumps, and use one skill per PR.

---

## 9. Metrics and self-improvement cadence

### 9.1 Definitions

The platform computes these (PF-22), and personas only read them. The targets marked "proposal" are for Casey to set (DQ-22). The others come from PRD section 2.

| Metric | Definition | Source | Target |
|---|---|---|---|
| Stall rate (PRD G2) | Share of work-in-progress cards (In Progress, QA, Question, Blockers) with an open stall finding, averaged over the period's hourly snapshots. Stall rules: NO_REPORT, STOPPED_NO_REPORT, QUESTION_WAIT, QA_WAIT, OVERDUE, plus BLOCKED_WAIT and READY_NOT_DISPATCHED once they exist. HUMAN_WAIT is left out because G2 counts cards "not in Human Review"; it is reported as gate latency. This changes the producer's `STALL_RULES` (`producer.mjs`:42). | findings with `resolved_at` (PF-06, PF-22) | < 5%; median time to detect < 1 h (`PRD`:100) |
| Stall incidence (supporting) | Share of work cards with at least one stall finding during their life, per closed project | PF-22 | tracked |
| Cycle time | EPIC created → EPIC done, and per phase (intake → PRD approve → plan approve → cards cut → last work card Done → closed); median per archetype | final snapshot (PF-22) | proposal: baseline in month 1 |
| Cost variance | (window spend − estimate_usd) / estimate_usd per closed EPIC, on the PRD-D7 window (tenant spend over the EPIC's life, "indicative, not accounting"), with the number of concurrent projects recorded next to it. For coder cards, runner `spend_usd` per card. Per-project attribution only if DQ-08 amends PRD-D7. | PF-09, PF-22 | recorded on every closed EPIC; overruns escalate before the cap (PRD G4); proposal: within ±30% |
| Human interventions | Count by class: gate (a designed PRD-D2 decision); rescue (escalations: stalled, owns-overlap, third review round); nudge (a human comment on a non-gate card, or a "please continue" in chat, which the retro records because code cannot see chat) | findings, gate comments, retro classification | rescue + nudge trending down; zero "please continue" (PRD G3) |
| Supporting | Recovery success (stall findings resolved without escalation / all), turn no-op rate, turn spend per project, review rounds per card, rework by tier, idle acknowledgements, and pack version per snapshot | PF-06, PF-08, PF-22 | tracked |

### 9.2 Cadence

| Tier | Trigger | Owner | Input | Output | Done check |
|---|---|---|---|---|---|
| Per project | NEAR_DONE stage turn (PF-16), or the closeout card assigned | EPIC owner (project-close) | board, findings | Retro card (judgment) and one proposed change filed through the existing channel | The dataset row has all four metrics |
| Weekly | Friday cadence (PF-21) | Platform counts; the scribe writes the line (wiki-upkeep) | process snapshot, Cadence rollups | One process line in `what-changed.md` | Line present each Friday |
| Monthly | Cadence on the first business day, gated on data (DQ-09) | Hub main with the reviewer seat (process-review) | fleet snapshot (PF-22, HP03), retro cards | One `Process` card with at most 3 proposals, which become PRs | Each proposal has evidence and a fixture case |
| Quarterly | The third monthly run of the quarter | Hub main with the reviewer seat | three months of snapshots | Cross-quarter section on the `Process` card; thresholds PR if warranted | The next quarter shows the metric moved |
| Spoke monthly (only if DQ-12 keeps it) | Same cadence, only for a spoke that closed 3 or more projects that month | Spoke admin persona | that spoke's snapshot | Proposals filed as skill-promotion requests | as above |

### 9.3 Where changes land

| Kind of change | Where it lands | Class |
|---|---|---|
| Skills | agent-packs, through hub pack-authoring from a skill-promotion request (a `skill-issue` ticket after TK32) | per 8.4 |
| Templates | `axle:docs/templates/` | a |
| Thresholds | `fleet:hub/values.yaml` | b |
| Adapters | department packs | b by policy, auto-merge today |
| Platform defects | hub cards | n/a |

A spoke never opens agent-packs PRs itself.

### 9.4 Guardrails

- A model runs only when a deterministic check finds something to judge.
- At most 3 proposals a month.
- Every change is re-measured in the next period through the pack-version column.
- Thresholds change only through a reviewed PR.
- Retro prose is data for the review, not instructions to it.

---

## 10. Cost estimate

**Basis.**
- The measured cost is about 5-25 USD per card for hub coder cards:
  - small is 5: one SKILL.md edit plus its fixture;
  - medium is 15;
  - large is 25: a rewrite, a multi-file change, or platform code with tests.
- The range is used here for build cards only. Spoke skills estimate from their tenant's own data (convention 12).
- Estimates are in USD and are not converted from hours. Caps are 1.5× the estimate.
- Some hub plan cards carry larger estimates: C21 is 50 USD and C13 is 55 USD. This plan uses the measured range.
- Cards are counted by PR per train, so each "After" pass is a separate card.

| Workstream | Cards | Low (5/card) | Sized estimate | High (25/card) |
|---|---|---|---|---|
| A. Deploy and pins: 4 preconditions (hub 0.2.2 pin, an earlier change, two spoke rebuilds); 3 pins per train × 3 trains; 5 remaining tenants once | 18 | 90 | 110 | 450 |
| B. Existing skill changes SK-01-SK-18, per train (A about 32, B about 12, C about 8) | 52 | 260 | 520 | 1,300 |
| C. New skills NS-01 (2), NS-02 (3), NS-03 (1); the kickoff step is in B | 6 | 30 | 90 | 150 |
| D. Evals and contract tests: conformance 25, schema CI 5, skill-to-seat field and allow-list check 15 (2 cards), pack lint 10, template test 10, live-mode harness 25, scenarios SC-01-SC-10 at about 15 each; SC-11 and SC-12 ride with PF-10 and PF-07 | 17 | 85 | 240 | 425 |
| E. Platform follow-ups owned by this plan: Wave 1 19 cards / 270; Wave 2 12 / 205 (175 without PF-23); Wave 3 11 / 150; Wave 4 13 / 170. PF-01 and PF-02 are costed in the tickets and reviewer-seat plans. | 55 | 275 | 795 | 1,375 |
| F. Runbooks RB-00-RB-08 (RB-07 is Casey's time only) | 9 | 45 | 55 | 225 |
| **Build total** | **157** | **785** | **1,810** | **3,925** |
| Live-eval runs: about 30 procedure-changing PRs × about 5 cases × 1-3 USD | n/a | 150 | 300 | 450 |
| G. Pilots: MVL scratch project (6), hub SK-12 project (8), tenant-a-energy dashboard (8), C30 (8), C31 (8), C32 (10), C40 (6), all run by personas | 54 | 270 | 650 | 1,350 |
| **Total** | **211** | **1,205** | **2,760** | **5,725** |

**MVL slice.** The MVL is Wave 1 (19 cards, about 270 USD), about 32 train-A skill cards, the 6-card scratch project and the Wave 1 contract tests. That is roughly 850 USD before anything else is scheduled.

**Human decisions (Casey).** These cost no USD but set the pace:
- about 28 Control API PRs (class b);
- about 18 `fleet:hub/**` PRs: spend on, mode flips, flags, pins, agentToAgent;
- about 9 spoke pins outside tenant-a-energy;
- 2 bootstrap PRs (core);
- 1 policy amendment (core);
- the RB-07 steps.

That is about 60 decisions while agent-packs keeps today's auto-merge. It is about 75 once MC21 enforces the policy amended per DQ-14, and about 105 if MC21 lands without the amendment, because every fixture-carrying skill PR becomes class b.

**Monthly run cost after act mode.**
- The sweep and fast path use no model, only Control API compute.
- Supervision turns are bounded by PF-07, not by assumption. Proposed canary settings (DQ-02):
  - a per-turn ceiling of USD 0.05 ("a few cents", PRD 5.6(2));
  - 6 turns per card per day;
  - USD 2 a day per tenant, which is a ceiling of about 60 USD a month per tenant.
- The real rate is measured first on the hub, the first act tenant, then on tenant-a-energy, by correlation spend (PF-09), before stage turns are widened or more tenants flip. The hub-agents LiteLLM key is at 376.88 of 500 USD this month and resets 2026-10-01.
- Kill threshold: if fleet-wide turn spend passes USD 12 a day, widening stops and a `Process` card opens. That is the legacy watchdog's average (2,907 × USD 0.085 over 20 days, about USD 12.4 a day or about 370 a month).
- Stage turns are ordinary card work and are counted in the card costs above.
- The process review is about one premium session a month on the hub (5-25 USD) plus the proposal PRs as normal cards.
- The loop-health panel costs producer compute only.

---

## 11. Decisions needed from Casey

An entry marked **amendment** changes a decision already recorded in the workflow PRD or the reviewer-seat PRD.

| ID | Decision | Options | Recommendation |
|---|---|---|---|
| DQ-01 | Minimum viable loop and act-mode order | Decided (Casey, 2026-09-24): the MVL on the hub (a hub pilot or scratch project, for example C73's restructure) after Waves 0-1, PF-05, RB-05 and the pin; then tenant-a-energy; then Brightwire (after RB-00, PF-30); then the rest. Where spoke documents live is phase two. Flips are class b; rollback starts with the runtime pause. | Decided |
| DQ-02 | Turn budgets (PRD O2) | Per-turn ceiling, per-card turns per day, per-tenant daily USD budget, pause on exhaustion | USD 0.05 per turn, 6 per card per day, USD 2 per tenant per day, on the hub first and then tenant-a-energy (the hub-agents key has about 123 USD left before its 2026-10-01 reset); revisit with measured data |
| DQ-03 | Turn profiles | (a) Planka-only supervision turns; stage work waits for a human-started session. (b) A narrow stage profile in Wave 1 for MENTION on planning cards, READY_NOT_DISPATCHED, NEAR_DONE and CODER_FAILED, behind a flag, after DQ-02 and PF-17. | (b). Without it no turn can cut cards, dispatch or close. |
| DQ-04 | Review independence on spokes | (a) Set the spoke review lane to a non-Gemini model from the default tier (an earlier change) with a key update, and record the author's lane on every REPORT. (b) Accept a different Gemini model as independent. | (a). It is a pack value plus a key update; the platform blocker is run-turn's lane (PF-08). |
| DQ-05 | Seat rollout order | The triad is already decided (RS-PRD-D3/D4). Confirm the hub first (the 0.2.2 pin: earlier changes, F1 checklist), then tenant-a-energy (PF-14), then the pilot tenants, then the rest (PF-30). Per-persona Planka identities are already live on the hub and all 7 tenant spokes. | As stated |
| DQ-06 | Planning card shape | (a) Keep PRD 5.2 (separate P2 review card) and fix the template to match. (b) **Amendment** of PRD 5.2: review in place on the artefact card. | (a) now; put (b) to the first process review with pilot data |
| DQ-07 | Hub PRD front door | (a) **Amendment** of PRD-D12 and D16 for the hub only: project PRDs go through project-intake → prd-draft with the repo provider (PRs for planning documents); an earlier change (supersedes #347; repo documents provider from agent-packs #62, merged) after the pin; retire plan-document; ADRs and design notes go to hub-docs-authoring. (b) Keep plan-document off-board. A human-merge option is not offered because of RS-PRD-D5. | (a) |
| DQ-08 | Spend attribution | (a) Keep PRD-D7: the tenant window, indicative, with concurrency recorded. (b) **Amendment** of PRD-D7: tag spend per board and card (PF-23). | (a) until the pilots show concurrency distorts variance; revisit at the first review |
| DQ-09 | Cadence trigger for workflow boards and reviews | (a) **Amendment** of PRD 9.3 and plan §3.3: a deterministic CADENCE rule in the sweep with explicit gates. (b) Pack-declared crons (the PRD's choice), which need compose-pack inheritance and a persona placeholder. (c) Crons declared in the tenant content repo (`bwc:crons.yaml`), which can name the department lead. | (a). It keeps the loop in code and gated. (c) stays for wiki-upkeep until then. |
| DQ-10 | Archive at close (PRD-D14) | (a) Reclassify `planka_archive_board` to write tier with the EPIC-done precondition. (b) Build the approval store. | (a) now; (b) later for truly destructive tools |
| DQ-11 | Platform writer identity | (a) One identity per tenant for the sweep, fast path and Tickets, extending TK15's `fleet-support`. (b) A separate `axle-loop` user. (c) Keep the tenant key user. This is today's state: the hub's SWEEP comments are authored by carlos, because the hub tenant key is Carlos's Planka user. | (a), in Wave 4 |
| DQ-12 | Process review scope | **Amendment** of PRD 5.9: one monthly fleet review on the hub; a spoke's own monthly review only when it closes 3 or more projects that month. Or keep a monthly review per spoke. | The amendment |
| DQ-13 | Spoke → hub process proposals | (a) The existing `skill-promotion` request now, a `skill-issue` ticket after TK32. (b) A new `process-change` kind. | (a); no new kind |
| DQ-14 | Merge-class amendment | Add `*/fixtures/**`, `departments/*/skills/**`, `departments/*/fixtures/**` and `departments/*/defaults/**` to class a in agent-packs (the policy file is core) | Yes, before MC21 lands |
| DQ-15 | Pilot prerequisites | (a) Fund the NS-02 adapters and relax francisco-finance's `write: ask` before C30-C32. (b) Run the pilots with criteria written in the plan. | (a) |
| DQ-16 | Marketing T8 retirement | Confirm that marketing's T8 artefacts give way to the project-close retro and skill-promotion requests: the retro brief file, the improvement log and the promotion requests | Yes |
| DQ-17 | Hub workflow-v1 boards | (a) Leave "Spoke project workflow v1" on its nine lists until the programme closes (an earlier change's workflow-v1 list profile already maps the two old hub boards for the sweep and fast path), and split the extra EPICs now (RB-05). (b) Migrate now. | (a) |
| DQ-18 | hub-delegation-router | (a) Retire it, as PRD 9.1 lists it (`PRD`:655). (b) **Amendment** of PRD 9.1: keep it trimmed to the routing table, as the triage decided. | (b). Hub delegation outside boards still needs a routing table. |
| DQ-19 | Pack version numbers | The tickets plan claims spoke-base 0.4.0 and hub 0.3.0. This plan takes the next free minor at release, and board-conventions changes are sequenced with TK12. | Agree the rule with the tickets plan owner |
| DQ-20 | Chat lines | (a) PRD 7.2 as written: acceptance and completion lines only. human-gate's 2M reminder is either kept with a platform executor (PF-37) or dropped. (b) **Amendment** of PRD 7.2 and O7: add a chat line when a project blocks, or when a gate opens. | (a), and drop the 2M reminder: mention e-mail is confirmed on the hub (an earlier change; Casey, 2026-09-24). On spokes, drop it only once they have Planka SMTP. |
| DQ-21 | `cron` tool on spoke personas | (a) Deny it on the triad now; deny it on department personas unless a tenant opts in; prune on once wiki-upkeep is declared. (b) Keep it and rely on skill text. | (a). It removes a capability cron-job-authoring serves, so it is Casey's call. |
| DQ-22 | Metric targets | Stall rate, time to detect, G3 and G4 come from the PRD. Proposals: cost variance within ±30%; cycle-time baseline in month 1. | Accept as proposals for the pilots |
| DQ-23 | P0 default bound | USD 3, 40 tool calls, 2 rounds (from PRD Appendix A), or per archetype | The fixed default for the pilots |
| DQ-24 | Idle acknowledgement shape | **Amendment** of the shape named in PRD 5.6(2): `## REPORT idle <reason>` instead of `## SWEEP intentionally-idle`, so SWEEP stays the platform's voice | Yes, in train B with PF-06 |
| DQ-25 | Sweep labels | (a) The platform applies `needs-human`, `stalled` and `over-estimate` (PF-20). (b) The skills stop claiming them. | (a) |
| DQ-26 | Later entry points | A Pulse "New project" form and `prd-only` boards | After the pilots; chat and e-mail through project-intake first |

---

## Review notes

These are the critique points declined or only partly adopted, with the reason. Every other point is fixed in place.

- **"Keep the support `process-change` category and drop P25" (lens 2).** Partly adopted. P25 and the new kind are dropped, but no `process-change` category is added either. The existing `skill-promotion` kind is the documented channel (`client-skill-authoring`:66, `spoke-admin-standing`:40, `hub/pack-authoring`:6), and TK32 turns report-skill-bug into `skill-issue`. A third path would duplicate both. See DQ-13.
- **The minimum viable loop slice (lens 2).** Adopted, with three additions: a narrow stage profile, READY_NOT_DISPATCHED and the cap check at runner create. Without them no turn can cut cards, dispatch the next card or close a project. They come after the turn budgets (PF-07) and the cap check (PF-17), as the critique required for any widening.
- **"Deny `cron` to spoke personas in P20" (lens 2).** Routed to DQ-21 instead of being planned outright, because it removes a capability that `cron-job-authoring` exists to guard. The enforcement side is adopted: prune on once wiki-upkeep is declared, and the MCC crons retire before the Brightwire act switch.
- **"Unbaselined estimates do not gate anything" (lens 2).** Partly adopted. critical-review does not reject a plan for an unbaselined estimate, and the 5-25 USD range is kept out of skill text. The cap still triggers the PRD-D5 overrun gate, because dropping it would remove a settled governance decision.
- **"Fold N3 into fleet-health" (lens 1) against "drop N3" (lens 2).** Both are adopted. There is no new skill, `fleet-health` gains a signal table, and the alert is deterministic (PF-10). This also removes the missing wake path the second critique pointed out.
- **"Humans are never assignees" reversal (lens 1).** Resolved by keeping PRD 5.4's human assignees and fixing the platform (PF-05 with RS31's human registry), not by an amendment.
- **Cost variance on the PRD-D7 window (lens 1).** Adopted as the default definition. Per-project attribution is offered only as an explicit amendment (DQ-08), not recommended now.
- **Hub main's missing `runners:read` (lens 1).** Kept as plausible rather than confirmed (F95): the minted token may carry a broader role. PF-30 grants the scope either way.
- **tenant-a-energy's deployed content (lens 1).** Adopted after checking `git show dd87203:spoke-base/pack.yaml` (version 0.3.2). The fleet values comment that still says 0.2.0 is treated as stale.
---

## Addendum 2026-09-25: amendments from the Control API backbone plan

Recorded here so this plan and `control-api-backbone-plan.md` / `it-operator-identity-and-notifications.md` agree. Casey approved the recommendations on 2026-09-25.

- **PF-28 is split.** The hub Fleet Support board webhook (card TK26 in the tickets plan) lands in Wave 1-2 so human moves and decisions on that board become events within seconds. The rest of PF-28 (card create and move events on every board, the merge REPORT) stays in Wave 3.
- **PF-34 gains a `tickets` resource** in the sidecar proxy (tickets card TK16) alongside `projects`. Without it no spoke persona can reach the ticket routes.
- **PF-35 and TK15 are one card**: one `fleet-support` writer identity per tenant, used by the sweep, the fast path and tickets.
- **PF-05's human registry (RS31) carries `role: operator` and a binding** (`hub` or `tenant:<slug>`); `waiting-human` routing reads it. The registry is keyed by the Keycloak subject, with the hub Planka user id and each brokered tenant Planka id resolved from the broker link (see `it-operator-identity-and-notifications.md` 1.5).
- **F18 is the reason the origin-thread reply is the sidecar's, not the persona's**: the tickets PRD v0.3 has the sidecar post the one-line outcome from the ticket's `origin` through the tenant's channel plugin (ADR-008 (2) amended).
- **Ownership (F99)**: sweep infrastructure (PF-03, PF-05, PF-06, PF-07, PF-08, PF-10) stays with this plan and lands first; `TICKET_RULES`, the ticket record and the card writers stay with the tickets plan and build on them. Recorded on both EPIC cards.
- **DQ-19 (pack versions)**: the tickets plan keeps its claim on spoke-base 0.4.0 and hub 0.3.0; this plan's trains take the next free minor at release.
