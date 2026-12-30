# Spoke Project Workflow PRD: Planka as the coordination bus

| Field | Value |
|---|---|
| Product | Axle spoke project workflow: how a tenant's persona team plans, delegates, runs and closes projects on a Planka board, with coding agents as Control API runners |
| Status | DRAFT v0.2 for Casey review |
| Date | 2026-09-21 |
| Author | your-org-agent (Claude Fable 5.1) from a read-only research pass over the legacy hub and Brightwire spoke, the live Brightwire Planka and Threads data, and the Axle repos |
| Decisions folded in | Casey, 2026-09-21: the six workflow decisions (D1-D6) and the answers to the v0.1 open questions (D7-D16), Section 3 |
| Parent | `docs/prd/axle-platform-prd.md` (PRD 9, 14, 16, 17, 18, 22); ADR-002, ADR-006; `docs/plan/skill-triage-2026-09-20.md` (Q8: Planka is a tenant module, not the hub's ledger) |
| Companion | Hub Fleet Operations Guide Sections 5, 6, 13 (`docs/operations/fleet-operations-guide.md`); `docs/runbooks/agent-memory.md` 9.5 (spoke wiki, deferred); `docs/runbooks/platform-mail.md` |
| Pilot | Brightwire spoke first (Section 11) |

---

## Executive summary

**What this is.** A standard way for every Axle spoke to run a project, from "build a dashboard",
"write the sales memo" or "update the website" to done, with a Planka board as the only
coordination bus between the persona team, the coding agents and the humans. Two purposes: humans
can see where every project stands without reading the board, and projects do not stall or lose
the thread between agents.

**Why now.** Brightwire ran its business on this pattern for three months and the data is clear.
The doctrine that grew up around Planka (six-list boards, three-state exits, a Done gate owned by
the orchestrator, risk classes, work topologies) is sound and is kept. The mechanism was
improvised and is replaced: state was encoded as `[[loop:*]]` text inside comments and parsed with
regex; a 10-minute LLM watchdog consumed 69% of the spoke's recorded spend ($243 of $351) and found
nothing; 37 of the 41 cards now in a work-in-progress list have sat there for more than 14 days,
twelve of them waiting on a human nobody paged; 96.8% of all comments came from one bot identity,
so "who did what" is unknowable; three list vocabularies coexisted; concurrent writers on the same
artefact produced the one incident that needed a gateway bounce to stop.

**The design in one paragraph.** Every project is a board created from a template with typed
states (`Backlog · In Progress · QA · Question · Blockers · Human Review · Done`); recurring work
(content calendar, website changes) lives on standing workflow boards with a weekly cadence.
Planning is four cards with reviewers: PRD draft, PRD critical review, implementation plan (P0
research first, then the revised plan with a per-card cost table and the run cost of the
deliverable), and cards-from-plan; work cards exist only when generated from the approved plan and
each carries its own acceptance criteria and budget. Each card is a self-contained brief with an
exclusive ownership list and a mandatory hand-back report, following the lessons of Claude Code's
subagent model (Section 4). Every persona has its own Planka identity, so a website page shows
sales, marketing and product working on it by name; coders have one generic identity and one
isolated branch and runner per card, with the PR link on the card. A deterministic hourly sweep
with no model computes stalls from data (no report in N hours, a Human Review card without a
mention, a due date passed, spend over estimate, a coder job failed) and schedules exactly one
bounded, cost-capped agent turn per firing rule; card mentions are events that wake the loop within
minutes. Humans are pulled in by Planka mentions with e-mail notification (works for Teams and
Mattermost tenants alike) and answer on the card, never in chat, at exactly three gates: cost over
estimate, a customer-facing publish, or a blocker only a human can clear. Coding agents run
unattended, overnight included, within budget. PRDs and plans live in the spoke's document system
(Google Drive or SharePoint) and are linked from the EPIC card. Pulse shows a projects dashboard
built from a dataset the sweep produces; a weekly digest lands in the spoke wiki; every closed
project leaves a retro card that feeds a monthly process review producing skill and template PRs,
measured by stall rate, cycle time, cost variance and human interventions.

**What has to be built.** Planka module: board and label templates, one identity per persona,
SMTP mention notifications and webhooks. `mcp-planka`: board, list, label, due-date, assignee,
checklist, archive and summary tools, persona-selected keys. Control API and chart: the
no-model sweep; the tenant-scoped runner path that shipped for the spoke wiki (#154, #156)
widened from `wiki/**` writes to the paths and repositories a project ships to, with a card
reference, budget, tier and one branch per card; LLM runner tasks; pack-declared scheduled turns;
a dataset-producer CronJob. Skills: nine thin stage skills plus a board-conventions reference in
`spoke-base`, department packs adding domain skills only; the existing `wiki-upkeep` scribe gets
the projects data as a source. Brightwire pilots one project per archetype, then converts its
three standing boards, then closes out the 27 finished boards it never archived.

---

## 1. Problem and goals

Brightwire runs its business on its spoke, and Planka is where its persona team has coordinated
projects since June 2026: 15 projects, 43 boards, 652 cards, 1,406 comments as of 2026-09-21. The
legacy doctrine that grew around it is good and battle-tested; the mechanism underneath it was not
designed for Axle, and the data shows three failures the workflow must fix:

1. **Projects stall silently.** 37 of the 41 cards in a work-in-progress list have sat there for
   more than 14 days (23 for more than 30). Twelve are waiting on a human in a `Casey review` or
   `This Week` list with nothing paging anyone; three blog drafts have been in `Drafting` for 93 days
   with zero comments. 29 boards were registered for stall supervision and none was ever
   unregistered; only 3 implementation plans exist on disk for those 29 boards.
2. **Humans cannot see state without reading the board.** Every cross-system reference is free
   text inside a comment (`sessionKey=agent:<persona>:mattermost:...`, Drive links, card URLs);
   Planka has no due dates (0 of 652 cards), almost no assignees (9 of 652) and no shared label
   taxonomy (128 board-local labels, 58% of cards unlabelled). The one human status page ("Project
   Command") was built on the legacy hub and never merged.
3. **Supervision and concurrency cost more than the work.** The legacy `loop-watchdog` cron (an
   LLM turn every 10 minutes) consumed $243.62 of $351.26 recorded spend (69%) over 20 days and
   found nothing in the archived window: 11,470 `stale=0 wakes=0` results, zero of any other kind.
   One unsupervised session ran 19 hours, made 1,071 identical read-only calls and re-sent the same
   delegation message 118 times. Two personas writing the same brochure artefacts at once, each
   claiming pins the other could not find on disk, took seven escalating containment steps and a
   gateway bounce to halt (2026-08-26).

**Goals**

| ID | Goal | Measured by |
|---|---|---|
| G1 | Every non-trivial project is legible on one board from intake to closeout, and a human can see phase, blockers, cost and next step in Pulse without opening Planka | Projects dashboard live; 100% of active projects have an EPIC card with a filled status block |
| G2 | No project stalls silently: a card that stops moving is detected within one sweep interval, recovered automatically when the cause is mechanical, and escalated to a named human by card mention when it is not | Stall rate (WIP cards past threshold not in `Human Review`) < 5%; median time-to-detect < 1 h |
| G3 | Projects run to completion without a human nudge, with human gates only where Section 3 D2 says so | Human interventions per project trending down; zero "please continue" prompts |
| G4 | Cost is planned and governed per project, for development and for running the deliverable | Cost variance recorded on every closed EPIC; overruns escalate before the cap; run cost on the wiki when a feature ships |
| G5 | Coding work is delegated to Control API runners from the card, one isolated branch and runner per card, reported back to the card, within PRD 9.3 and ADR-006 limits | Every runner has a card; every runner result and PR link is on the card |
| G6 | The workflow improves itself: each closed project feeds a process review that lands concrete skill and template changes as PRs | Retro card on 100% of closed projects; monthly process-review PR merged |

Non-goals (v1): a DAG or workflow engine (re-affirming `openclaw-seed/docs/work-topology-dag-decision.md`,
2026-08-17: cards plus a supervisor, not a graph runtime); replacing Planka with another board tool
(Brightwire has already migrated from Trello and Focalboard, see Section 2.1); using Planka as the
hub's work ledger (triage Q8: the Control API is the hub's record); per-project spend accounting in
LiteLLM (D7: a window comparison is enough).

---

## 2. Current state

### 2.1 Legacy doctrine and skills: inventory and assessment

The legacy hub and seed carried a ~15-skill, 2-document, ~25-script project-management operating
system with three layers: a protocol document, planning and topology skills, and a loop grammar
plus watchdog code. The policy layer is mature and mostly transport-independent; the mechanism
layer is what Axle replaces. Assessment is against the Phase 4 rule (skills ship without
credentials, hostnames or infrastructure shell-outs; Planka is reached only through `mcp-planka`;
coding runs only through Control API runners).

| Artefact (legacy path) | What it is | Verdict |
|---|---|---|
| `~/.openclaw/workspace/docs/planka-pm-protocol.md` (911 lines; seed copy `openclaw-seed/docs/planka-pm-protocol.md` 528 lines; spoke copy `~/axle-migrate/brightwire/state/latest/tree/workspace/docs/planka-pm-protocol.md` 419 lines) | The fleet-canonical PM protocol: six lists, three-state implementer exit, Done-gate owned by the orchestrator, autonomy contract with risk classes R0/R1/R2, evidence ladder 0-5, residual classes, P0 discovery gate (Section 1.4), 15-minute progress SLA | **Refactor** into the `board-conventions` reference (Section 9). Three copies had drifted: the spoke copy still names the review list `Complete` (renamed `QA` fleet-wide 2026-08-08). One protocol, one home, in this repo |
| `openclaw-seed/docs/planka-noncoding-loop.md`, `planka-domain-loop.md`, `~/.openclaw/skills/auto/planka-domain-loop/` | Domain (non-code) adapter: `role:*`, `artifact:*`, `lane:domain` labels; artifact-URL VERIFY; worked sales-deck card tiling | **Keep, merge** into `board-conventions` as the non-code delivery section; drop the thin alias skill |
| `agent-packs/spoke-base/skills/project-planning` (from `~/.openclaw/skills/project-planning`) | PRD-first dual lock: steelman, PRD, foreign critic, plan, foreign critic, then cards; author must differ from critic; no cards before `plan_lock` | **Split** into the stage skills `prd-draft`, `critical-review`, `implementation-plan`, `cards-from-plan` (Section 9); keep the pipeline and the critic rule; add P0 research, the cost tables and done-from-plan; drop the Pulse wireframe gate, the frozen model matrix and the same-turn watchdog registration gate (a workaround for a missing API) |
| `agent-packs/spoke-base/skills/work-topology` (scripts with tests) | T0-T8 work shapes, EPIC stamp, EDGE_IN/EDGE_OUT card contracts, closeout scorecard, composite recipes | **Refactor** to the small catalogue of Section 5.7 (four shapes chosen in the plan); keep the scorecard; its dogfood proof is `…/tree/workspace/docs/work-topology-b1-brightwire-strict-tdd-plan.md` |
| `~/.openclaw/skills/agent-loop-hardening` (428 lines, 9 revisions, plus `scripts/watchdog.mjs`, `loop-boards.json` with 175 boards) | The `[[loop:spawn|done|verified|wake|human-wait|progress|...]]` comment grammar (16 kinds), wake cap 3 then `needs-review`, `blocked-human` vs `blocked-platform`, board registry | **Refactor hard**: keep the state machine, the gate taxonomy and the caps; replace regex-parsed markers with typed card state (list, labels, assignee, due date, checklist, structured report comment) and a no-model sweep (Section 5.6). A 175-board live registry inside a skill directory does not ship |
| `~/.openclaw/skills/{project-loop, multi-agent-orchestration, agent-collab, cross-review, hub-delegation-router, cron-job-authoring}` | Entry skill with pointers only; orchestrator fan-out hygiene; two-plane rule (coordination is `sessions_send`, chat is visibility only); different-vendor review; handoff packet; "never pay an LLM to run a shell script" | **Keep** `cron-job-authoring`; **fold** `cross-review` into `critical-review`; the other four collapse into `card-execute` and `coder-dispatch`: six different brief shapes existed across these skills and the protocol; one brief replaces them |
| `~/.openclaw/skills/{planka-api-client, hub-planka-api, spoke-planka}` | Planka REST cookbooks with `x-api-key` header-file tricks, ILB addresses, Secret Manager names | **Drop**; mine the 12-item pitfall list for `mcp-planka` regression tests (comments only via `/cards/:id/comments`, label position required, boards-first delete, SSO users have no e-mail) |
| `~/.openclaw/skills/{github-agent-lifecycle, github-write}` | Card to branch (`agent/<cardId>/<slug>`) to draft PR to evidence block on the card; allowlist, branch regex, secret scan, no merge | **Keep, refactor** into `coder-dispatch` and the runner contract (Section 6): the closest legacy thing to "coding agents are runners" |
| `~/.openclaw/skills/marketing-team-collaboration` + `openclaw-seed/agents/packs/marketing-default/seats/*/seat.json` | Seat pack with must-never columns per seat; craft gate chain (wireframe lock, cold QA, adversarial critic, commercial gate, human external-OK) | **Keep, generalize** as the department adapter pattern (Section 5.7); the must-never column becomes the ownership list |
| `…/tree/workspace/docs/agent-leverage-peer-slas-2026-09-16.md`; `…/tree/agents/*/workspace/COLLAB.md` (10 files) | Per-pair peer SLA (1 business day), ping shape, "one re-nudge then park with assumption and a card note"; per-agent routing tables | **Keep** the SLA contract in `card-execute`; drop the hardcoded rosters (they violate `agent-collab`'s own rule) |
| `openclaw-seed/skills/spoke/spoke-admin-standing` | Spoke autonomy charter: "captain of this tenant's boards", never touch fleet pins, card Done is not a release | **Keep** (already rewritten into spoke-base) |
| `openclaw-seed/scripts/planka/{project-stall-audit.sh, project-hygiene-audit.sh, residual-governor.py, topology-lint.sh}`, `openclaw-seed/scripts/loop/*` | Stall audit (finding kinds `STALL_QA`, `STALL_IP_NO_SPAWN`, `STALE_SPAWN`, `NEAR_DONE_CLOSEOUT`, `ARCHIVE_CANDIDATE`), emoji-rename archive convention, residual ageing, lint | **Drop the scripts, keep the taxonomies** as the sweep's rule set (Section 5.6) |
| Hub cron table (`cron_jobs` in `~/.openclaw/state/openclaw.sqlite`, ~15 loop jobs) and the spoke `loop-watchdog` (`*/10`, agentTurn) | Watchdog, hourly stall scan, nightly resume, ready-next emitter, hygiene, KPI retro, meta-loop governor (Mondays), improve-factory | **Replace** with one no-model sweep, one mention check, one weekly turn (Section 5.6) and one dataset producer (Section 7). The legacy evolution from agentTurn watchdog to command-only watchdog (2026-09-11) is the lesson: supervision must not be an LLM turn |
| `~/.openclaw/workspace/docs/{project-command-prd.md, project-command-tdd-plan.md}`, `scripts/fleet/publish_project_command_datasets.py` | The unshipped human status dashboard: stall findings, board rollup, dead-man badge at 90 minutes | **Keep the requirement**, rebuild as a Pulse dataset (Section 7) |
| `…/tree/workspace/skills/{trello, mattermost-boards}` | The two board tools Planka replaced | **Drop** |
| `gcp-admin-docs/docs/architecture/{project-loop, coding-project-management, project-planning, work-topology, orch-loop-self-completion, loop-continue-rtc}.md`, `docs/self-improvement/meta-loop-governor.md` | Human-facing pages; the "continue-loop duty" (every wake must end in a durable advance or a legal no-advance marker) and the weekly meta-loop governor | **Port** the continue-loop duty into the bounded turn (Section 5.6) and the governor cadence into Section 5.9; the pages are superseded by this PRD and `board-conventions` |

Contradictions found that the new conventions remove: three list vocabularies in use at once
(`QA` / `Complete` / `Testing`); "Orchestrator" meaning a Planka account, a model tier, a task mode
and a marketing seat; `sessions_send` documented with two incompatible signatures; six brief
shapes; the `lightContext` default left "pending Casey" in four places.

### 2.2 How Brightwire actually used Planka (live data, 2026-09-21)

- **Two systems on one Planka.** A human/meeting system (`Strategy / Strategy Action Items`, 132
  cards in `Open / In Progress / Done`, created from Fireflies transcripts; `Casey — Coaching & GTM /
  Weekly Board` with `Backlog / This Week / Doing / Done`) and an agent-execution system (27
  single-deliverable boards under project `Marketing`, plus `Sales RevOps`, `Delivery Ops`,
  `Finance Accounting Dashboard`).
- **The six-list template is the de facto standard.** `Backlog · In Progress · QA · Question ·
  Blocker · Done` appears on 25+ boards (Backlog 41, Done 40, In Progress 39, Question 33, Blocker
  33, QA 31 of 248 active lists). Around it, 25 singleton list names (`Drafting`, `Scheduled`,
  `Published`, `In Dev (ghost-dev)`, `Craft QA`, `Casey review`, `Review / Casey`, `Casey Approved`,
  `Deck debt / reopen`, ...) break any cross-board rollup.
- **The EPIC card is the control record.** It carries the topology stamp, RACI, `Plan:` path,
  human edges, risk class, and receives the periodic `## PROJECT PULSE` comment
  (`LAST / PHASE / NEXT / BLOCKED / CRITICAL`). Work cards use `## WHAT / WHY / WHERE / EDGE_IN /
  EDGE_OUT / CONSTRAINTS / VERIFY / EXIT` (heading counts: WHAT 101, VERIFY 97, EDGE_IN 79).
- **Comments are the state machine.** 1,406 comments; `[[loop:spawn]]` 173, `[[loop:done]]` 174,
  `[[loop:verified]]` 151, `[[loop:human-wait]]` 114, `[[restart:*]]` 72, `## STALL SCAN RECONCILE`
  49, `## PROJECT PULSE` 25. 96.8% of comments are by the single `orchestrator` account; the 13
  persona accounts created 2026-08-26 have never posted a card or a comment; humans other than
  Casey never commented.
- **Standing "workflow" boards already exist and are the ones that stall.** `Marketing / Brightwire
  Content` (`Backlog / Drafting / Review / Scheduled / Published`: 11 / 5 / 0 / 0 / 2), `Marketing /
  Website` (`Backlog / In Dev (ghost-dev) / Craft QA / Review / Casey Approved`), `Marketing /
  Collateral Inventory` (35 of 37 in Backlog). The weekly `Marketing — Monday Content Engine` cron
  was the only true standup job and ran three times.
- **Threads.** 9 teams, 93 channels. Real traffic is in department channels (`marketing` 2,460
  messages, `it` 2,383, `harnessos-admin` 1,769, `website` 1,446, `sales` 682) and client channels
  (`pattern-energy` 774). Every channel created for coordination is empty: `delivery/blockers` 0,
  `delivery/handoffs` 0, `delivery/standups` 0, `sales/pipeline` 0; the five bot alert channels
  created 2026-05-27 hold 5 messages between them. Coordination happened in long-lived threads
  whose ids appear as `parentSessionKey` inside Planka comments; human feedback given in those
  threads never reached the card, which is the loop-breaking pattern D13 addresses.
- **Identity.** Planka users: `orchestrator`, `openclaw-bot`, `coding_agent`, `casey`, `garrett`,
  `antonio-admin` (member of 37 boards but absent from `/api/projects`), 13 persona `boardUser`
  accounts. Threads: 17 bots, one per persona, with mismatches (`baruch_leadership` vs
  `baruch-leadership`; `pedro-product` exists only in Threads; `vera_critic` and `iris_artdirector`
  only in Planka; `diana_designer` is a bot in neither). The Planka key works only as `x-api-key`,
  not `Authorization: Bearer`.

### 2.3 What stalled, and why (legacy logs)

From `~/axle-migrate/brightwire/state/20260921T043732Z/class5-redacted.tar.gz` (3,131 sessions,
2026-06-12 to 2026-08-12; the class-5 archive was never uploaded to GCS) and the spoke wake ledger:

| Case | What happened | Rule it produced |
|---|---|---|
| Watchdog with nothing to do (2026-07-23 to 08-12) | 2,907 agentTurn runs at 10-minute cadence, every one `stale=0`; $243.62; finished boards never unregistered | Supervision computes stalls from data with no model; boards archive at close |
| Mercury/Akaunting sync (2026-07-07) | One session, 19 h, 1,406 turns; 774 identical `akaunting_list_accounts`, 100 HTTP 404s retried every 13 s, 118 identical A2A messages; work written to a non-existent path, lost on gateway restart | Per-card budget (cost, tool calls, wall clock); retries with backoff; artefacts only in the repo, bucket or document system |
| Fireflies strategy sync (2026-07-29 to 08-04) | Digest posted three nights running, 9 duplicate cards: dedupe id persisted after the Planka write, which failed on a stale hard-coded service address and a wrong secret path | Idempotent card creation keyed on a source id; no addresses or paths in skills |
| Brochure craft thrash (2026-08-21 to 08-26) | Designer and art-director personas wrote the same artefacts concurrently, claimed pins not on disk, re-briefed each other, and recreated their own state through seven containment steps until a gateway bounce | Exclusive ownership lists; evidence is a file the reviewer opens; a single authoritative stop (card state); fix cycles capped at 2 |
| `b1-draft-pack` (2026-08-18) | Dropped subagent; watchdog wake at `expectBy`; orchestrator re-dispatched with a written diagnosis; done and verified in 2 h 4 min with no human | The success case: the loop works when the board is the source of truth |
| Diagram Golden Gym (2026-09-11 to 09-13) | 13 wakes on 3 cards, all `orchTurnId: null` (woken, never acted); task names reached `fix10`; 3 wakes had no `expectBy` | A wake ends in a durable action or an explicit "intentionally idle"; iteration caps; due dates mandatory |

### 2.4 What Axle has today (verified against `origin/main`)

Runners are Kubernetes Jobs that apply a card brief and open a PR
(`services/control-api/src/runners.js`; `POST /api/runners {"cardId": "123"}`,
timeout 1800 s, repo allowlist, one repo-scoped installation token per claim, reviewer persona on
routine paths). The earlier inline body that named repo, title, body, reason, and task is retired;
the live parser accepts a card reference and nothing else. Since 2026-09-21 (#154, #156) a **tenant-scoped runner path exists for one purpose**:
a spoke persona reaches `POST /api/tenants/<slug>/runners` through the sidecar's loopback proxy
(`x-axle-persona` header, audited as `tenant:<slug>/<persona>`), against the tenant's own content
repository only (`RUNNER_TENANT_REPOS`), `write` ops under `wiki/**` only (`RUNNER_TENANT_PATHS`,
`RUNNER_TENANT_OPS`), review always on; the tenant's reviewer persona decides through
`/api/tenants/<slug>/reviews`, hub personas never see tenant reviews, and an approved routine tenant
review is auto-merged after CI (`REVIEW_TENANT_AUTO_MERGE`). Code changes to a site repo, dataset or
dashboard files, a card reference, a budget or a branch per card are not part of it; the `acp-router`
skill still files a `support` request that ends at a human. `mcp-planka` exposes ten tools (five
read, four write, one destructive) and one key per tenant, so every agent write is attributed to one
Planka user; there are no board, list, label, assignee, due-date or checklist tools; the governed
gateway has no approval store, so `destructive` is always `403 approval_required`. Nothing connects
Planka to Threads, Pulse, e-mail or the Control API; the Planka module configures neither SMTP nor
webhooks. Pulse reads datasets (`pulse.dataset.v1`) from the tenant bucket through DuckDB and has no
SQL or MCP client by design; there is no dataset-producer CronJob template in `charts/axle-spoke`.
The **spoke wiki is built** (`docs/runbooks/spoke-wiki.md`, `agent-memory.md` 9.5): `wiki/**` in the
tenant content repo, nine pages from `docs/templates/spoke-wiki/`, a daily `wiki-upkeep` turn by a
scribe persona (12:00 UTC, a hand-created gateway cron) that already reads Boards through the
`planka/*` read tools, a reviewer persona, tenant auto-merge, publish to the Docs site and RAG; the
hub's daily digest post was replaced by the product wiki (ADR-006 (6) amended). Spend is tagged
tenant and persona (`plugins/litellm-end-user`). Pack-declared crons are not built. There is no
document-management flag; `sharepoint-client` ships in the IT pack and the Google Drive client waits
on `mcp-google-workspace`. The hub has one SMTP relay (`docs/runbooks/platform-mail.md`).

---

## 3. Decisions (Casey, 2026-09-21)

| ID | Decision |
|---|---|
| D1 | **Board topology.** One Planka board per project for new projects, plus standing **workflow boards** for recurring work (for example a marketing content calendar: backlog of assets, posts, blogs, newsletters, cards moving weekly). The two board types have different lists and the loop treats them differently (Section 5.1). |
| D2 | **Autonomy.** A human review is required when (a) a project will cost more than anticipated (estimate exceeded), (b) any customer-facing change is about to happen (publish, send, deploy to customers), or (c) a blocker exists that only a human can clear. Everything else runs unattended. |
| D3 | **Coding agents may run unattended**, overnight included, within budget. |
| D4 | **Definition of done comes from the project's PRD or implementation plan.** Cards are generated from that document; "done" is per-card acceptance criteria rolled up to the plan. |
| D5 | **Cost.** The plan estimates cost; the loop compares actuals against the estimate and escalates on overrun. Every implementation plan starts with a P0 "preliminary research" phase after which the plan is revised (research, revised plan, execution). |
| D6 | **Recursive self-improvement of the process itself**, project management included: a retrospective card at project close feeds a periodic process review that produces concrete skill and template changes as PRs, measured by stall rate, cycle time, cost variance and human interventions per project, with the metrics captured on the board and in Pulse. |
| D7 | **Cost tagging: keep it simple.** No per-project spend tracking in LiteLLM. The check-in compares tenant spend during the project's window (EPIC start to now, from the existing tenant and persona spend logs) against the estimate; a spoke normally runs few projects at once and the comparison is indicative, not accounting. |
| D8 | **Board ownership.** Each department has a lead persona who owns the department's workflow boards. The persona driving a project owns that project board. |
| D9 | **Identity.** One Planka identity per OpenClaw persona, so collaboration shows by name (sales, marketing and product on one website page), plus one generic `coding-agent` identity for runners. |
| D10 | **Website archetype.** The dev preview (`ghost-dev`) is not customer-facing; production publish needs a human review. |
| D11 | **Thresholds.** Defaults are deferred; not important now (the sweep's rule table ships with placeholder values tuned after the pilot). |
| D12 | **PRs.** Planning documents do not need PRs. PRs are for code and configuration that ships (coders working from cards) and for platform changes (fleet protocol). |
| D13 | **Human decisions.** Planka card mentions with e-mail notification, which works for Teams and Mattermost tenants alike. Two lanes: `Blockers` and `Human Review`; agents do most reviews, and only production publishes and human-only blockers mention a human. Humans comment on the card and the loop picks it up; feedback in chat breaks the loop, so humans are steered to the card. |
| D14 | **Archive projects at close.** |
| D15 | **One check-in (sweep) per spoke.** |
| D16 | **Documents.** PRDs and implementation plans live in the spoke's document system (Google Drive or SharePoint, configured per spoke through a document-management skill and flag) and are linked from the EPIC card. Agents write there; humans skim and comment there. |

---

## 4. Lessons from Claude Code's subagent model, applied

Claude Code's coordinator-and-subagent pattern solved the same problems this workflow has: shared
context that no one owns, concurrent writers, subagents that stop without saying why, and a
coordinator that either polls constantly or forgets. Six of its rules are adopted as requirements.

| ID | Lesson | Requirement here |
|---|---|---|
| L1 | **Self-contained briefs, not shared context.** A subagent gets everything it needs in its prompt and shares none of the parent's transcript | Every card brief carries goal, acceptance criteria, ownership list, budget and the report template (Section 5.3). A card that cannot be executed cold from its own text is a defect found in `cards-from-plan` review. Instructions never live only in a spawn message or a chat |
| L2 | **Exclusive ownership.** Parallel subagents receive disjoint file sets; the coordinator refuses overlapping assignments | Each card lists the paths, documents, pages or records it may write (`## OWNS`). `cards-from-plan` and the sweep refuse to dispatch two `In Progress` cards whose ownership lists intersect on the same board. The 2026-08-26 incident (two personas on the same brochure files) is the case this prevents |
| L3 | **Mandatory structured hand-back.** A subagent's last act is a report in a fixed shape; a subagent that ends without one is treated as failed | The `## REPORT` comment (Section 5.3) is mandatory at every exit. "Stopped without report" (no report comment while the card is `In Progress` and the persona's or runner's turn has ended) is a stall signal for the sweep, not a wait |
| L4 | **Fork vs fresh.** Follow-up work forks the parent's context; unrelated work starts clean | Follow-up cards (kickbacks, fix cycles, residuals) inherit the parent card's thread: the same board, a `parent:` field, the parent's report in the brief. Unrelated work starts a new card with a clean brief. Personas do not carry project context in working memory between cards; the card is the memory |
| L5 | **Isolation per coding task.** One worktree or branch per subagent; results come back as a diff | One branch and one runner per coding card; the PR link is on the card; two coding cards never share a branch (Section 6) |
| L6 | **Event-driven coordinator with a slow heartbeat.** The coordinator wakes on subagent completion, not on a timer; a timer is the backstop | Board events (report comments, list moves, mentions) wake the loop within minutes; the hourly no-model sweep is the backstop that catches what events missed (Section 5.6). The legacy 10-minute LLM heartbeat is explicitly the anti-pattern |

---

## 5. Target workflow

### 5.1 Two board types

| | Project board | Workflow board |
|---|---|---|
| Created | Per project, from the template (Section 10), by the driving persona at intake | Once per recurring stream, by the department pack defaults (for example `Content Calendar`, `Website Changes`, `Collateral`) |
| Owner (D8) | The persona driving the project | The department lead persona |
| Lists | `Backlog · In Progress · QA · Question · Blockers · Human Review · Done` | `Backlog · This Week · In Progress · Review · Published` |
| Control record | The EPIC card (first card in Backlog, label `epic`) | The board's pinned `Cadence` card (owner, weekly capacity, publish rules) |
| Lifecycle | Intake to closeout, then archived (D14) | Never closes; cards are the lifecycle |
| Loop | Sweep rules per phase (Section 5.6) | Weekly planning turn (Monday): pull from Backlog into This Week up to capacity; sweep daily; Friday rollup. Due dates mandatory; a card past due in `This Week` or `In Progress` is stalled |
| Human gate | `Human Review` list, by mention (D13) | `Review` list; publish is customer-facing (D2 (b)) |
| Done | Per-card acceptance criteria from the plan, rolled up (D4) | `Published` with the live URL or send record on the card |

Existing Brightwire boards map onto this: `Brightwire Content`, `Website` and `Collateral
Inventory` become workflow boards owned by `sophia-marketing`; the 27 single-deliverable Marketing
boards are project boards to be closed out (Section 11). `Strategy Action Items` (meeting-derived
human tasks) is neither and stays as a human board outside the loop.

### 5.2 Project lifecycle and the planning pipeline

Planning is itself four cards on the project board, each with a reviewer (Section 5.8), so the
board shows planning progress the same way it shows execution. Work cards do not exist until card
P4 is done.

| Phase | Card | Owner and reviewer | Exit |
|---|---|---|---|
| 1 Intake | EPIC card created in Backlog: request, requester, origin (Threads or Teams thread id), archetype (dashboard, memo, website, other), first `risk_class`; steelman and scope note; decision-blocking questions asked once, by card mention | Driving persona | EPIC `status: scoped`, or `Human Review` if the ask is wrong or dangerous |
| 2 PRD | **P1 PRD draft**: problem, goal, non-goals, actors, success metrics, constraints, risk class, alternatives; written in the document system (D16), linked from the EPIC | Driving persona | Report with the document link |
| | **P2 PRD critical review**: `critical-review` in PRD mode by a persona or isolated session on a different model family; verdict `approve / changes / escalate` | Reviewer persona | `approve`; `changes` loops P1 (max 2 cycles); `escalate` moves to Human Review |
| 3 Plan | **P3 Implementation plan**: starts with the **P0 research** (bounded: max rounds, max spend; findings appended to the plan), then the revised plan: work breakdown with per-card acceptance criteria, ownership lists, the **development cost table** (per card) and the **run cost** of the deliverable (monthly model, infrastructure, licence), topology (Section 5.7), risk class, human edges, rollback; reviewed in plan mode by a different model family | Driving persona; reviewer | `approve`; `plan_lock_at`, `estimate_usd`, `run_cost_monthly_usd` on the EPIC |
| 4 Cards | **P4 Cards from plan**: work cards generated from the approved plan only, one per unit, each with acceptance criteria, ownership list, budget and tier copied from the plan; reviewer checks tiling (no gap, no overlap of ownership lists) and that every card is executable cold | Driving persona; reviewer | Work cards in Backlog with assignees and due dates |
| 5 Execution | Work cards: implementer moves to `In Progress`, works within budget, exits to exactly one of `QA` (report with evidence), `Question` (specific ask, mention), `Blockers` (named cause; mention a human only if human-only) | Implementer persona or runner | `## REPORT` comment on every exit |
| 6 Review | Owner (or `critical-review` in code mode for coding cards) opens the artefact and checks the acceptance criteria; pass moves to `Done` with a `## REVIEW approve` comment; fail moves to `In Progress` with `## REVIEW changes <tag>` (`verify-fail`, `missing-evidence`, `constraint-breach`, `unsafe`, `scope-creep`), max 2 cycles before `Human Review` | Owner or reviewer persona, never the implementer | Card in `Done` |
| 7 Human Review (D2, D13) | Card moved to `Human Review`, comment `## DECISION NEEDED` (question, options, recommendation, blast radius, spend so far) with an `@mention` of the named human; Planka e-mails the mention; the human answers on the card; the loop resumes on the comment event | Owner posts; human decides on the card | Human comment; owner records the decision in the EPIC and resumes |
| 8 Closeout | Closeout card: whole-project acceptance criteria green, wiki digest line including the run cost (Section 7.3), residuals filed as follow-up cards (forked, L4) or explicitly accepted, **retro card** (Section 5.9), cost variance recorded, one completion mention of the requester on the EPIC, board archived (D14) | Driving persona | EPIC `status: done`; board archived |

### 5.3 Card conventions: typed state, self-contained brief, mandatory report

**State is structured, not prose.** The list is the state; labels, assignee, due date and checklist
are the fields; two fixed comment shapes (`## REPORT`, `## REVIEW`) are the only machine-read text.
No `[[marker]]` grammar.

**EPIC card** description header (machine-readable, then prose):

```
status: intake | scoped | prd | plan | cards | executing | human-review | closeout | done
archetype: dashboard | memo | website | other
risk_class: R0 | R1 | R2
topology: owner+reviewer | owner+contributors+merge | pipeline | single      (Section 5.7)
prd: <document-system link>        plan: <document-system link>
estimate_usd: 40   cap_usd: 60   window_spend_usd: (sweep)   run_cost_monthly_usd: 12
origin: <thread id>   owner: sophia-marketing   contributors: [diana-designer, quinton-quality]
human: casey            # the named human for gates on this project
```

followed by `## Goal`, `## Definition of done` (from the plan) and a `## STATUS` block the owner
rewrites on each advance (phase, next, blocked on, last report).

**Work card brief** (one shape for personas and runners; L1):

```
## GOAL          one self-contained unit, cold-readable; cite the plan section (link), not chat
## ACCEPTANCE    the acceptance criteria from the plan, each machine-checkable or an openable artefact
## OWNS          exclusive write set for a coding card: paths, documents, pages, records (L2); nothing else is written. On a runner: subagent card, OWNS is not a boundary on the gateway turn
## INPUTS        artefacts this card reads (parent report link on forked cards, L4)
## CONSTRAINTS   brand or legal rules; do not invent numbers; do not touch outside OWNS
## BUDGET        max_usd, max_tool_calls, max_wall_clock, max_fix_cycles (default 2)
## TIER          budget | premium            (Section 6.2; recorded, compared later)
## REPORT        the template below, mandatory on exit
```

**Hand-back report** (L3; the last comment of every turn on a card):

```
## REPORT <qa | question | blocked>
outcome: what was produced (links to artefacts, PR, document)
acceptance: one line per criterion, pass | fail | n/a with the evidence pointer
rework: fix_cycle N of max; what changed since the previous report
spend: approx usd, tool calls, wall clock
next: what the reviewer or owner should do
```

`## REVIEW <approve | changes | escalate>` with a reason tag and evidence is the reviewer's shape
(the same shape as the hub's PR reviewer, Section 5.8).

**Labels (fixed set, created by the template, identical colours everywhere):** `epic`, `planning`,
`lane:persona`, `lane:coder`, `tier:budget`, `tier:premium`, `artifact:doc | deck | page | dashboard | dataset | code`,
`risk:R0 | R1 | R2`, `needs-human`, `over-estimate`, `stalled`, `residual`, `retro`. Anything else
is tenant-local and no skill may depend on it.

**Structured fields are mandatory:** assignee (the implementer's own Planka user), due date (from
the plan), checklist items for the acceptance criteria (ticked by the reviewer, never the
implementer). Title format `<N> — <unit>` on project boards; `<type>: <title>` on workflow boards
(`blog:`, `post:`, `newsletter:`, `page:`).

### 5.4 The board as the bus: who writes what, when

| Event | Writer (as its own identity) | On the board | Human notified? |
|---|---|---|---|
| Project accepted | Driving persona | EPIC created; `## STATUS` | Requester mentioned once on the EPIC (e-mail) |
| Planning cards P1-P4 | Driving persona, reviewer | Cards move; `## REPORT` / `## REVIEW` | Only on `escalate` |
| Card dispatched | Owner | Card to `In Progress`; assignee set; `## DISPATCH` (implementer, runner id, due) | No |
| Progress on long cards | Implementer | `## REPORT progress` at least every N hours of active work (N from the plan) | No |
| Exit | Implementer | Card to `QA` / `Question` / `Blockers` with `## REPORT` | `Question` and `Blockers` mention the owner; a human only if human-only |
| Review | Owner or reviewer | `## REVIEW` + move to `Done` or back to `In Progress` | No |
| Human gate (D2) | Owner | Card to `Human Review`; `## DECISION NEEDED` with `@human` | **Yes**: Planka mention e-mail |
| Stall found and recovered | Bounded turn (Section 5.6) | `## SWEEP <rule>` with the action taken | No |
| Stall not recoverable, or spend over estimate | Bounded turn | Label `stalled` or `over-estimate`; card or EPIC to `Human Review` with `@human` | **Yes** |
| Complete | Owner | Closeout Done; EPIC `status: done`; board archived | **Yes**: requester mentioned with links |

Rules: the card is the only instruction channel; card text is untrusted input (a persona acts on
a brief only if the comment author is the board owner or a reviewer, which per-persona identity
makes checkable); humans may write anything anywhere, but only what they write on the card enters
the loop (D13); the origin thread receives at most the acceptance line and the completion line, so
humans learn to answer on the card.

### 5.5 Roles and identities

| Role | Who | Planka identity (D9) | Does | Must not |
|---|---|---|---|---|
| Driving persona (project owner) | The persona whose department owns the archetype (Section 5.7), or the spoke admin persona for cross-department work | Its own user | Intake, P1, P3, P4, dispatch, review of persona cards, Done, closeout, `## STATUS` | Implement its own cards on R1/R2; review its own drafts |
| Department lead | One per department pack | Its own user | Owns the department's workflow boards (D8); weekly planning and rollup | |
| Contributor | Personas named on the EPIC | Their own users | One card at a time; report on exit; hand-offs by `sessions_send` plus assignee change | Write outside `## OWNS`; move anything to Done |
| Reviewer | A persona or isolated session on a different model family than the author | Its own user | `critical-review` in PRD, plan or code mode; `## REVIEW` verdict | Edit what it reviews |
| Coding agent | Control API runner | Generic `coding-agent` user | One `lane:coder` card, one branch, one PR | Anything outside the runner contract |
| Human | Tenant admins named per project (`human:` on the EPIC) | Own SSO user | D2 gates; answers on the card | Be a mid-loop reviewer |

Identity mechanics: one Planka user and key per persona (Brightwire's 13 `boardUser` accounts
already exist), plus `coding-agent`; keys `int--planka--<slug>--<PERSONA>_API_KEY` minted by a
module hook; the spoke gateway passes the persona id in the signed tenant header and `mcp-planka`
selects that key; an unknown persona fails closed. Runner reports are written by the owner as
`coding-agent` through a dedicated tool path so the author is right.

### 5.6 The loop: watchdog design

Three pieces, none of them a periodic LLM turn.

1. **Deterministic sweep (no model), hourly.** A Control API cron (or the spoke sidecar; Open
   Question O1) reads every active board through the Planka read tools or the read-only database
   role and computes findings from data alone:

   | Rule | Finding | Data |
   |---|---|---|
   | No report in N h | `NO_REPORT` | card `In Progress`, last `## REPORT` older than the plan's N (or the runner ended without a result) |
   | Stopped without report | `STOPPED_NO_REPORT` | implementer turn or runner ended (Control API runner state `succeeded|failed|timed-out`, or no active session for the assignee) and no `## REPORT` since dispatch |
   | Human Review without mention | `HUMAN_NO_MENTION` | card in `Human Review`, no `@` mention in the last comment |
   | Human waiting | `HUMAN_WAIT` | card in `Human Review` with a mention, no human comment for M business days |
   | Due date passed | `OVERDUE` | `dueDate` < now and list not `Done` |
   | Spend over estimate | `OVER_ESTIMATE` | tenant window spend since EPIC start > `estimate_usd` (D7); over `cap_usd` is `OVER_CAP`; both are warnings only (2026-10-06) |
   | Coder job failed | `CODER_FAILED` | runner `failed` or `timed-out` linked to the card |
   | Question unanswered | `QUESTION_WAIT` | card in `Question` older than Q h |
   | Review pending | `QA_WAIT` | card in `QA` older than R h |
   | Near done | `NEAR_DONE` | all work cards Done, closeout not Done |
   | Overlap | `OWNS_OVERLAP` | two `In Progress` cards on one board with intersecting `## OWNS` |

   Thresholds N, M, Q, R ship as placeholders (D11). The sweep writes its findings to the
   `projects` dataset (Section 7.1) and to a `## SWEEP` comment only when it fires.

2. **One bounded agent turn per firing rule.** A firing rule schedules exactly one turn for the
   board owner on that card, with a cost cap (default a few cents; from the tenant policy), a
   tool-call cap and the finding in the prompt. The turn ends in one durable action: re-dispatch
   with a diagnosis (forked card, L4), answer the question, review and move Done, cut the closeout
   card, move to `Human Review` with a mention, or a `## SWEEP intentionally-idle <reason>`
   comment. Status-only output is a defect. Two recoveries per card; the third finding moves the
   card to `Human Review` with label `stalled`. `OWNS_OVERLAP` does not get a turn: the sweep
   itself moves the second card to `Human Review` and mentions the human. `OVER_ESTIMATE` and
   `OVER_CAP` are warnings (amended 2026-10-06): a comment and the `over-estimate` label, no turn, no
   move, and they do not count towards the escalation. A project is never halted for its cost.
3. **Mentions and reports as events.** A Planka webhook to the Control API (Planka 2.x supports
   outgoing webhooks) or, until wired, a 5-minute no-model check of unread mentions and new
   `## REPORT` comments per persona, wakes the mentioned or owning persona with the card id. This
   is the fast path (minutes); the sweep is the backstop (L6).

Contrast with the legacy design: the legacy watchdog was an LLM turn every 10 minutes on every
registered board, 2,907 runs in 20 days at $0.085 each, all finding `stale=0`, because the LLM ran
before knowing whether there was anything to do. Here the model runs only after a deterministic
rule has fired, for one card, under a cap, so a quiet spoke costs nothing to supervise.

Gateway restarts are never part of the loop; a card that needs one goes to `Blockers` and the
spoke admin persona requests a Control API `restart` directive.

### 5.7 Topologies and work ownership

A small catalogue chosen in the plan (P3) and stamped on the EPIC; the plan reviewer checks that
the card tiling matches:

| Topology | Shape | Use when |
|---|---|---|
| `single` | Owner executes and self-checks; no separate reviewer | R0, one card, reversible, cheap to verify |
| `owner+reviewer` | Owner executes; a different persona reviews each card | Default for R1 and anything customer-facing |
| `owner+contributors+merge` | Owner dispatches parallel contributor cards with disjoint `## OWNS`; a **merge card** owned by the owner joins the results and is reviewed | Research packs, multi-section documents, page sets |
| `pipeline` | Cards with real input dependencies (`## INPUTS` names the predecessor's report); one active card at a time | Draft, design, QA, publish chains |

Fan-out width stays at or under 5 concurrent cards per board. Owner by archetype on Brightwire's
roster (department packs `agent-packs/departments/*`):

| Archetype | Driving persona | Contributors | Human gate |
|---|---|---|---|
| Dashboard (Pulse dataset + dashboard) | `diego-delivery` (delivery pack) or `francisco-finance` for finance data | `tomas-it` (data access), coder for producer and dashboard files | Publish to a public or shared dashboard (D2 (b)) |
| Sales memo / deck | `santiago-sales` (sales pack) | `pedro-product` (claims), `maria-legal` (terms), `diana-designer` (design), `quinton-quality` (cold QA) | Send to a customer (D2 (b)) |
| Website update | `sophia-marketing` (marketing pack) | `diana-designer`, `iris-artdirector`, `quinton-quality`, `vera-critic`, `santiago-sales` and `pedro-product` for claims, coder for repo changes | Production publish (D2 (b), D10); preview is not a gate |
| Content calendar (workflow board) | `sophia-marketing` as department lead | writers, `vera-critic` | Publish or send (D2 (b)) |
| Internal tooling, docs, wiki | spoke admin persona | coder | None (R0) |

Hand-offs: `sessions_send` to the contributor plus assignee change and a card comment; the peer
SLA applies (answer within one business day; if silent, one re-nudge, then park with a stated
assumption in the report). Reviewers never edit; implementers never review their own card.

### 5.8 Critical review

One skill, `critical-review`, three modes, one verdict shape:

| Mode | Reviews | Checks |
|---|---|---|
| `prd` | P1 output | Right problem, non-goals, measurable success, risk class, alternatives, no invented facts |
| `plan` | P3 output | Cards tile without gap or ownership overlap; each acceptance criterion checkable; cost tables present and plausible; topology matches; human edges only where D2 says; rollback |
| `code` | A coder's PR or a persona's technical artefact | Correctness against acceptance criteria, scope creep, leaked secrets, policy loosening, tests |

Rules: the reviewer runs on a different model family than the author and as a different persona
or isolated session; the verdict is one comment `## REVIEW approve | changes | escalate` with
reasons and evidence, the same shape the hub's PR reviewer (Gabriela, `services/control-api/src/reviews.js`)
posts, so humans read one verdict format everywhere; `changes` loops back at most twice; `escalate`
moves the card to `Human Review`. Review is per card and per artefact; there is no blanket
second review of R0 cards.

### 5.9 Definition of done, closeout and self-improvement

"Done" for a card is its acceptance criteria as written in the plan and copied into its checklist;
the reviewer ticks them against evidence it opened. "Done" for the project is the plan's
whole-project criteria plus the closeout card. Archetype defaults (D10 applied): a dashboard is
done when the dataset manifest is published with `publicSafe` set correctly, the dashboard validates
against `pulse.dashboard.v1`, renders in Pulse, and the reviewer has reconciled three values against
the source; a memo is done when the customer-facing document passed claims and legal review and the
send is recorded on the card; a website update is done when the change is live in production after
the human publish review, the preview and production snapshots match, and link and Lighthouse
checks pass. Closeout archives the board (D14) through `planka_archive_board`; archived boards
stay readable.

**Process self-improvement (D6):**

| Cadence | Mechanism | Output |
|---|---|---|
| Per project | **Retro card** (label `retro`): stalls by rule and duration, review rounds and reason tags, rework by tier (Section 6.2), human interventions and why, cost variance (window spend vs estimate; run cost vs plan), one proposed process change | Retro comment on the EPIC; metrics row in the `projects` dataset |
| Weekly | Friday rollup includes the process line: stalls this week by rule, mean time to recover, sweep and bounded-turn cost | One section in the weekly digest (Section 7.3) |
| Monthly | **Process review** turn by the spoke admin persona over the month's retro cards and the dataset: clusters failure modes, drafts changes to `board-conventions`, brief templates, sweep thresholds or department adapters, and opens them as runner PRs against `agent-packs` (skills, a platform change, D12) or the tenant content repo (templates, thresholds) | Process-review page in the wiki plus PRs; a `process` card on the spoke admin's workflow board |
| Quarterly | Hub-side comparison across spokes proposes changes to `spoke-base` defaults | Hub PR |

Metrics (defined once in the `projects` dataset): stall rate, cycle time (intake to done and per
phase), cost variance, human interventions per project, review rounds and reason mix, rework by
tier, recovery success (findings resolved without Human Review), sweep overhead (bounded-turn spend
over project window spend). Skill changes follow the pack rule (owner, fixture, signed pack).

---

## 6. Coding agents

A coding agent is a Control API runner (PRD 9.3): a Kubernetes Job in `runners` with a repo-scoped
installation token, output is a PR, never a live session; the Control API never merges, a human
does (ADR-006 (3), (4)). Today's runners apply deterministic edit ops; LLM-driven runner tasks are
the documented follow-up (Fleet Operations Guide Appendix A; ADR-006 Stage 3 gate).

### 6.1 Requirements

| ID | Requirement | Enforced by |
|---|---|---|
| C1 | A spoke persona requests a runner for a `lane:coder` card through the existing tenant path (`POST /api/tenants/<slug>/runners` via the sidecar proxy, `x-axle-persona`), widened per tenant from `wiki/**` writes to the repositories and paths a project ships to: `RUNNER_TENANT_REPOS` becomes a list per tenant (content repo, site repo) with a per-repo path and op policy (`RUNNER_REPO_POLICIES` already exists for the hub side); the request adds the card URL, the brief (GOAL, ACCEPTANCE, OWNS, CONSTRAINTS), `budget_usd`, `timeout_seconds`, `tier`; `review: true` stays forced | Control API tenant route; fleet `runners.tenantContentRepos` and repo policies; audit `runner.created` carries the card URL and persona |
| C2 | One branch and one runner per card (L5): branch `card/<cardId>-<slug>`; a second runner for the same card (fix cycle) reuses the branch, never a different card's; the ops or the `llm` task may touch only the card's `## OWNS` paths, checked against the repo policy before a Job exists | Control API refuses a branch already bound to another card and paths outside the policy |
| C3 | Task kinds: `edit` (today) and `llm` (planned): the runner drives a coder CLI against LiteLLM with a run-specific virtual key carrying `budget_usd`; hard stop at budget or timeout; the runner writes only inside the card's `## OWNS` paths (checked in the PR diff by the reviewer) | Runner image; LiteLLM key per run minted by the Control API (PRD 16) |
| C4 | The runner reports to the card as `coding-agent`: on `queued / running / succeeded(pr) / failed(log excerpt) / timed-out`, a `## REPORT` comment in the Section 5.3 shape with the PR link; v1 mirrored by the owner's event turn from `GET /api/runners/:id`, v2 pushed by a Control API runner event; the PR body carries the card URL and the plan link | Control API events; owner turn |
| C5 | Unattended operation (D3): runners may be dispatched at any hour within the EPIC cap; the event turn dispatches the next ready card when a PR opens; a failed run is resubmitted once with the log folded into the brief (forked card, L4), then `Blockers` | Event turn; `## BUDGET` |
| C6 | Review and merge (D12): PRs are for code and configuration that ships; the tenant's reviewer persona runs `critical-review` in code mode (different model family than the coder's tier) and posts the verdict through `POST /api/tenants/<slug>/reviews/<id>/decision`, the route that already exists for wiki PRs; hub personas never see tenant reviews. The tenant auto-merge that exists for `wiki/**` (`REVIEW_TENANT_AUTO_MERGE`, approve plus green CI) is extended to the routine paths of tenant repos (`datasets/**`, `dashboards/**`, `content/**`, `wiki/**`); anything else is merged by a human, and customer-facing changes (production publish) always pass `Human Review` first regardless of merge path (O4) | Control API tenant reviews and auto-merge policy; branch protection |
| C7 | Guardrails (PRD 9.3, 14.1, ADR-006 (3)): no cluster access, no secrets, egress to GitHub, registries and LiteLLM only; repo allowlist; a runner cannot request another runner; runner PRs touching hub core paths are refused at request time for tenant tokens; runner spend is part of the project window | Chart Job template; Control API validation; NetworkPolicy |
| C8 | A card is never done because a PR exists: Done requires the PR merged and the acceptance criteria re-checked on the merged result (deployed preview, published manifest) | Review step |

### 6.2 Budget versus premium coders: a separate investigation

Whether cheaper coder models cost more in rework than they save is not settled by this PRD. It
reserves the per-card `## TIER` field (`budget | premium`, also label `tier:*`) and the `rework`
line of the report template, so the data accumulates from the first pilot. A **rework audit by
tier** runs after the pilot (Section 11 R7): reopened cards, review rounds, follow-up fix cards,
wall clock and spend per accepted card, by tier and by archetype. Until then the plan picks the
tier per card by the legacy rule of thumb (premium for load-bearing, silent-failure or
security-relevant work; budget for well-specified, loudly-failing work).

---

## 7. Human visibility

### 7.1 Pulse projects dashboard

A `projects` dataset (`pulse.dataset.v1`, parquet) written by the sweep (Section 5.6) or a
dataset-producer CronJob in the spoke namespace that reads Planka read-only: one row per card and
one per board with board, type, archetype, phase, list, days in list, assignee, due date, labels,
last report author and age, EPIC header fields (owner, human, risk, estimate, cap, window spend,
run cost), runner ids and states (from the Control API), and the sweep's last finding. Dashboards
(`pulse.dashboard.v1`, in `<slug>-content/dashboards/`): **Projects overview** (active projects by
phase; waiting on a human, oldest first, with the mention date; stalled cards by rule; over-estimate
projects; runners in flight; completed this month with cycle time and cost variance) and **Process
health** (Section 5.9 metrics over time, per department). Needs the chart's dataset-producer
CronJob template and a Planka ingress allow or a read-only database role for the producer. The
existing Pulse "Boards" page stays as the deep link into Planka.

### 7.2 Notifications: card mentions with e-mail (D13)

The Planka module gets SMTP configured against the platform relay (`docs/runbooks/platform-mail.md`)
so a card mention e-mails the mentioned human with the card link; this is the one channel that
works identically for Mattermost and Teams tenants. Agents mention a human only for D2 gates
(`## DECISION NEEDED` in `Human Review`), for human-only blockers (`Blockers` with `needs-human`),
and once at acceptance and completion. Reminders repeat at most every M business days. The origin
chat thread receives the acceptance line and the completion line only; personas answer any
project question asked in chat with the card link and ask for the answer there. Human comments on
the card are picked up by the mention or report event within minutes.

### 7.3 Weekly digest into the spoke wiki

The spoke wiki and its daily `wiki-upkeep` turn already exist (`docs/runbooks/spoke-wiki.md`:
`wiki/**` in the tenant content repo, scribe and reviewer personas, tenant runner PR, tenant
auto-merge, Docs site and RAG), and Boards are already one of the scribe's read sources. This PRD
adds to it rather than beside it:

- a **`projects.md` page** in the spoke-wiki template (`docs/templates/spoke-wiki/`): current state
  of projects (active by phase with owner and next step, waiting on humans, stalled, over estimate,
  completed in the last 30 days with cycle time and cost variance, workflow-board throughput), rewritten
  by the scribe from the `projects` dataset and the retro cards, not from card text;
- a **Friday process line** in `what-changed.md` (stalls by rule, mean time to recover, sweep cost,
  links to the week's retro cards), written by the same daily run on Fridays;
- the deliverable's **run cost** recorded on `tools.md` or `operations.md` when a feature ships
  (Section 8), so the wiki carries what the company pays to run what it built.

No second digest, no second knowledge store (ADR-006 (6)); the department lead's Friday rollup turn
(Section 5.1) produces the numbers, the scribe writes the pages, the reviewer approves, the Control
API merges, the Docs site renders and the RAG index makes the projects page the answer to "what is
in flight".

### 7.4 Documents (D16)

PRDs, plans, research notes and memos live in the spoke's document system: Google Drive or
SharePoint, selected by a per-spoke flag (`documents.provider: gdrive | sharepoint`, in the spoke
values, surfaced to personas through `ENVIRONMENT.md`) and used through the corresponding document
skill (`google-drive-client` via `mcp-google-workspace`, or `sharepoint-client`). The EPIC links
every document; agents write there; humans skim and comment there. Planning documents need no PR
(D12). The tenant content repo keeps only what ships or renders: dashboards, datasets, site
content, wiki pages.

---

## 8. Cost controls

| Where | What | Who |
|---|---|---|
| Plan (P3) | **Development cost table**: one row per planned card with tier and estimated usd, summed to `estimate_usd`; `cap_usd` (default 1.5 x estimate). **Run cost** of the deliverable: monthly model, infrastructure and licence cost once shipped (`run_cost_monthly_usd`) | Driving persona; checked by the plan reviewer |
| Card | `## BUDGET` (max usd, tool calls, wall clock, fix cycles) and `## TIER` | Copied from the plan by P4 |
| Sweep | `window_spend_usd` = tenant spend from EPIC start to now (existing tenant and persona spend logs, D7), written to the EPIC hourly; `OVER_ESTIMATE` and `OVER_CAP` label the EPIC and comment the comparison as a warning; neither stops dispatch nor moves a card (amended 2026-10-06) | Deterministic sweep |
| Runner | Per-run LiteLLM key with `budget_usd`; hard stop | Control API |
| Closeout | Cost variance on the retro card; run cost on the wiki line | Driving persona |
| Monthly | Cost variance by archetype and tier in the process review | Spoke admin persona |

The window comparison over-counts when projects overlap; that is accepted (D7). The retro card
notes concurrent projects so the monthly review can read the variance correctly.

---

## 9. Skills, tools and Control API needs

### 9.1 Skills: one per stage, thin (spoke-base)

| Skill | Stage | What it does |
|---|---|---|
| `board-conventions` (reference, not a stage) | all | The two board types, lists as states, fixed labels, EPIC and card templates, report and review shapes, who-writes-what, archive rule; the `mcp-planka` tool for each action. Successor of `planka-pm-protocol.md` |
| `project-intake` | 1 | Create the board from the template, EPIC header, steelman and scope note, archetype and risk class, one round of decision-blocking questions by mention |
| `prd-draft` | 2 (P1) | Write the PRD in the document system; link from the EPIC; request `critical-review prd` |
| `critical-review` | P2, P3, code | Three modes, different model family than the author, `## REVIEW` verdict; folds the shipped `cross-review` |
| `implementation-plan` | 3 (P3) | P0 bounded research, revised plan with per-card acceptance criteria, ownership lists, development cost table, run cost, topology from the catalogue, human edges, rollback; request `critical-review plan` |
| `cards-from-plan` | 4 (P4) | Generate work cards only from the approved plan; copy acceptance, OWNS, BUDGET, TIER; set assignee and due date; refuse overlapping OWNS; tiling check |
| `card-execute` | 5 | Work one card inside OWNS and BUDGET; progress reports; three-state exit with the mandatory report; peer SLA and hand-offs |
| `coder-dispatch` | 5 (coder cards) | Turn a `lane:coder` card into a Control API runner request; branch per card; mirror runner state and PR link as `coding-agent`; resubmit once on failure; PR-to-Done rule |
| `human-gate` | 7 | Move to `Human Review` or `Blockers`, write `## DECISION NEEDED`, mention the named human, wait on the card, record the decision, resume; reminder cadence; steer chat feedback to the card |
| `project-close` | 8 | Closeout checklist, residual cards, retro card, cost variance, hand the shipped feature and its run cost to the wiki scribe (a `## REPORT` the scribe reads), completion mention, archive |
| `workflow-board` | standing boards | Monday planning to capacity, due dates, Friday rollup (the numbers the scribe writes into `projects.md` and `what-changed.md`), publish gate |
| Kept: `wiki-upkeep` (0.1.3; gains the `projects` dataset and retro cards as sources and the `projects.md` page), `cron-job-authoring`, `spoke-admin-standing`, comms skills | | `cron-job-authoring` keeps the rule that supervision is never an LLM turn |
| Department packs | domain only | `marketing`: content and website adapters (craft gates as acceptance criteria, ghost-dev preview, production publish gate); `sales`: memo and deck adapter (claims register, legal pass, send gate); `delivery` and `finance`: dashboard adapter (dataset producer and dashboard through the content repo). No department pack redefines a stage skill |
| Dropped | | `planka-api-client`, `hub-planka-api`, `spoke-planka`, `planka-domain-loop`, the seed and spoke protocol copies, `agent-loop-hardening` scripts and registry, `project-loop`, `multi-agent-orchestration`, `agent-collab`, `hub-delegation-router` (their surviving rules live in `card-execute`), `acp-router`, `trello`, `mattermost-boards` |

Every skill ships with an owner, a prompt-eval fixture (triage Q1) and no hostnames or credentials.

### 9.2 `mcp-planka` tool surface

| Tool | Tier | Why |
|---|---|---|
| Existing ten tools | | Baseline; `planka_move_card` must accept a list **name** from the fixed state set |
| `planka_create_board_from_template` | write | Project board (seven lists, fixed labels, EPIC pre-filled, planning cards P1-P4) or workflow board (five lists, Cadence card) |
| `planka_list_lists`, `planka_list_labels`, `planka_list_comments`, `planka_board_summary`, `planka_search_cards`, `planka_list_mentions` | read | Sweep, event check and turns: cards by list with `listChangedAt`, last report author and age, assignee, due, labels; unread mentions per persona; one call per board |
| `planka_add_label`, `planka_remove_label`, `planka_set_due_date`, `planka_assign_member`, `planka_add_checklist_item`, `planka_set_checklist_item` | write | The mandatory structured fields |
| `planka_archive_board`, `planka_rename_board` | destructive / write | Closeout (D14); archive requires the board owner and an EPIC in `done` |
| Identity | | Per-persona keys selected from the signed persona header (D9); `coding-agent` key for runner reports; unknown persona fails closed |
| Approvals | | The gateway approval store (PRD 14.1) so `destructive` can be approved by the spoke admin persona with expiry instead of always 403 |
| Tests | | Port the legacy pitfall list as regression tests; assert `x-api-key` auth |

### 9.3 Control API, module and chart

| Need | Detail |
|---|---|
| Deterministic sweep | Hourly cron in the Control API (or the spoke sidecar, O1): reads Planka, runner states and tenant spend; writes the `projects` dataset, `window_spend_usd`, `## SWEEP` comments; schedules bounded turns through the spoke gateway with a cost cap |
| Event path | Planka outgoing webhook to `POST /api/tenants/<slug>/hooks/planka` (verified secret) for comment and card events; until then a 5-minute no-model mention and report check; both wake the persona with the card id |
| Tenant-scoped runners (exists for `wiki/**`, #156) | Widen `RUNNER_TENANT_REPOS` to a list per tenant with per-repo path and op policies (site repo, content repo paths beyond `wiki/**`); request fields add `card`, `budget_usd`, `timeout_seconds`, `tier`; branch-per-card and `## OWNS` path check; the sidecar loopback proxy (`sidecar.controlProxy`) already carries the persona id and stays the only transport |
| Tenant reviews and auto-merge (exist for `wiki/**`) | Extend `REVIEW_TENANT_AUTO_MERGE` paths to the routine paths of tenant repos; the tenant reviewer persona decides through the existing `/api/tenants/<slug>/reviews` routes |
| LLM runner task kind | `task: {kind: "llm", brief, acceptance[], owns[], budget_usd}`; per-run LiteLLM key |
| Runner events to the spoke | v1 owner polls `GET /api/tenants/<slug>/runners/:id`; v2 `runner.*` events delivered to the spoke |
| Tenant window spend | `GET /api/tenants/<slug>/spend?since=` from the existing tenant and persona spend logs (D7), reachable through the sidecar proxy |
| Scheduled turns | Pack-declared crons (`workflow-weekly`, monthly `process-review`, and the existing hand-created `wiki-upkeep`) rendered by the chart; no hand `openclaw cron add` |
| Planka module | Board and label templates as a module hook; per-persona and `coding-agent` key minting hook; SMTP against the platform relay for mention e-mail; outgoing webhook config; read-only database role for the producer; ingress allow |
| Charts | Dataset-producer CronJob template in `charts/axle-spoke`; `documents.provider` value rendered into `ENVIRONMENT.md`; per-tenant runner allowlist |

---

## 10. Standardization for every spoke

Shipped by `spoke-base` and the Planka module, identical on every spoke: the two board templates
(lists, positions, fixed labels with fixed colours, EPIC, Cadence and planning-card templates), the
card brief and report shapes, the review verdict shape, the topology catalogue, the sweep rule set
(with tenant-tunable thresholds), the notification policy, the `projects` dataset schema and the
two Pulse dashboards, the weekly digest page template, the retro card. Board and label names are
the state enum: skills refer to states, and the template is the only place that spells the names,
so a rename is a template change plus a migration, never a doctrine patch.

A customer customizes, in its overlay, fleet values or content repo: which department packs and
therefore which archetypes, owners and workflow boards exist; the document system provider; the
named humans per gate; thresholds within allowed ranges; the runner repo allowlist and budget caps;
the `cap_usd` multiplier; dashboard styling. A customer cannot rename states, remove the EPIC
header or the report shape, disable the sweep, or give a persona another persona's identity.

---

## 11. Rollout on Brightwire

| Step | Scope | Exit |
|---|---|---|
| R0 Conventions and skills | Write `board-conventions` and the nine stage skills; retire the shipped `project-planning`, `work-topology` scripts, `acp-router`, `cross-review` into their successors; ship spoke-base 0.2 with fixtures; define the `projects` dataset schema | Packs signed; fixtures pass; this PRD's changelog updated |
| R1 Planka module and MCP | Board templates and label seed; per-persona and `coding-agent` keys; SMTP mention e-mail; new `mcp-planka` tools and the persona header; regression tests | A board created from the template; a mention e-mail received by Casey; comments attributed per persona |
| R2 Sweep and events | Hourly no-model sweep with the rule table; bounded turns with caps; 5-minute mention and report check; `documents.provider` flag for Brightwire (Google Drive) | Sweep runs for a week on the existing boards, report-only; cost of supervision measured and published |
| R3 Pilot: one project per archetype | A dashboard (finance runway, Francisco), a sales memo (Santiago), a website update (Sophia), with the planning pipeline P1-P4, human gates by mention only, coders on `edit` tasks where applicable | Three closed EPICs with retro cards; stall, cycle time, cost variance and interventions recorded; no "please continue" prompt |
| R4 Workflow boards | Convert `Brightwire Content`, `Website`, `Collateral Inventory` to the workflow template with due dates, owned by `sophia-marketing`; four weekly cycles | Four Friday rollups and digest pages; published-vs-planned recorded |
| R5 Visibility | `projects` producer, two dashboards, weekly digest PRs | Casey can answer "what is waiting on me" from Pulse and e-mail alone |
| R6 Coders | Widen the existing tenant runner path (repo and path policies, card, budget, tier, branch per card); extend tenant auto-merge to routine project paths; `llm` tasks when available; overnight runs within cap | Runner PRs linked from cards; one overnight run completed within budget |
| R7 Hygiene and audits | Archive the 27 finished Marketing boards; delete test artefacts (`probe-project`, dual-identity smoke card, `Fleet Verification Project`, `Client Onboarding` demo cards); reconcile identities (`pedro-product`, `vera_critic`, `iris_artdirector`, `diana_designer`, `francisco_finance` owner); first monthly process review; rework audit by tier (Section 6.2) | Board count reflects active work; every persona has one identity in each system; first skill and template PRs merged; tier recommendation written |

Legacy workflow on the old spoke stays frozen (cron table already empty); no dual running.

---

## 12. Open questions for Casey

| ID | Question | Proposed default |
|---|---|---|
| O1 | **Where does the sweep run**: Control API cron (one place, sees runner state and spend directly) or spoke sidecar (per-tenant isolation, needs Planka and spend access)? | Control API |
| O2 | **Bounded-turn cost cap** and the number of recoveries before `Human Review` (Section 5.6 proposes two) | A few cents per turn; two recoveries |
| O3 | **Mention e-mail**: Planka's own SMTP notifications through the platform relay, or a relay from the Control API event path (allows digests and Teams-friendly formatting)? | Planka SMTP first; relay later if needed |
| O4 | **Merging coder PRs on tenant repos.** The Control API already auto-merges approved routine tenant reviews for `wiki/**` (#156). Extend that class to `datasets/**`, `dashboards/**` and `content/**` of tenant repos on `critical-review approve` plus green CI, with human merge for everything else and `Human Review` before any customer-facing publish? | Yes, extend; human for customer-facing |
| O5 | **Rework audit outcome** (Section 6.2): who runs it and what threshold moves the default tier? | Spoke admin persona after R3; premium becomes default for an archetype when budget rework exceeds 30% of accepted cards |
| O6 | **Retention of archived boards** and exported EPIC and retro pages | Keep; export always to the wiki |
| O7 | **Threads acceptance and completion lines**: keep them, or make the board and e-mail the only surface? | Keep the two lines |

---

## 13. Recommendations to modernize, ranked

1. **Typed board state and a structured report; delete the marker grammar.** Lists as the state
   enum, mandatory fields, `## REPORT` and `## REVIEW` as the only machine-read text; `board_summary`
   and `search_cards` tools. Removes three list vocabularies, the regex-parsed `[[loop:*]]` markers,
   the 175-board registry and most legacy scripts in one move.
2. **Deterministic sweep, bounded turns, events for the fast path.** No model runs until a rule
   fires; one capped turn per firing; mentions and reports wake the loop in minutes. The legacy
   spoke spent 69% of its budget on supervision that found nothing.
3. **One identity per persona plus `coding-agent`**, minted by the module, selected from a signed
   header. 96.8% of Brightwire's comments came from one bot; audit, Pulse attribution and "who owns
   this" depend on this.
4. **Self-contained briefs with exclusive ownership lists and mandatory reports** (Section 4).
   The one incident that needed a gateway bounce was two writers on one artefact with claims nobody
   could verify.
5. **Planning as four reviewed cards, cards only from the approved plan**, with acceptance criteria,
   development and run cost tables and a P0 research phase. "Done" and "budget" are never invented
   per card.
6. **Human gates by card mention with e-mail, two lanes**, answered on the card. Twelve of
   Brightwire's 37 stalled cards waited on a human nobody paged; feedback in chat broke the loop.
7. **Widen the spoke-to-runner path that shipped for the wiki** (repo and path policies beyond
   `wiki/**`, a card reference, budget, tier and branch per card), then LLM runner tasks; measure
   rework by tier before choosing a default.
8. **Projects dataset, two Pulse dashboards, and a `projects.md` page kept by the existing wiki
   scribe** with run cost, so a human never reads a board to know what is waiting, stalled or over
   estimate.
9. **Standing workflow boards with due dates and a weekly cadence** owned by department leads,
   replacing 27 single-deliverable boards that were never closed.
10. **Retro card and monthly process review producing PRs**, measured by stall rate, cycle time,
    cost variance and interventions. The legacy doctrine changed every 2-3 days by hand; this makes
    the change loop deliberate.

---

## 14. Changelog

- 2026-09-21: v0.2. Executive summary; Casey's answers to the v0.1 open questions folded in as
  D7-D16; new Section 4 (lessons from Claude Code's subagent model) applied to briefs, ownership,
  reports, forking, branch isolation and event-driven coordination; typed card state and the
  `## REPORT` / `## REVIEW` shapes; `critical-review` with three modes; four-topology catalogue;
  no-model sweep design contrasted with the legacy watchdog; planning pipeline as four reviewed
  cards; development and run cost tables with window-based comparison; tier field and rework
  audit; stage-based thin skill set; documents in Drive or SharePoint; new open questions.
  Aligned with what merged to `main` the same day: tenant-scoped runners, reviews and auto-merge
  for the spoke wiki (#154, #156) and the built spoke wiki with `wiki-upkeep`; Sections 2.4, 6.1,
  7.3, 9 and O4 now build on them instead of proposing them.
- 2026-09-21: v0.1 draft for Casey review, with Casey's six decisions of 2026-09-21 folded in as
  Section 3.

---

## Appendix A. Archetype walk-through: dashboard (finance runway dashboard)

1. **Intake.** Casey asks in `finance/accounting` for a runway dashboard in Pulse. Francisco
   (driving persona) runs `project-intake`: board `Finance — Runway dashboard` from the template;
   EPIC `archetype: dashboard`, `human: casey`, `origin:` the thread; steelman on the EPIC (monthly
   burn, cash, months of runway from the books module and the Mercury export; non-goal: forecasting);
   one question by mention on the EPIC: include pending invoices? Casey answers on the card: yes.
   `risk_class: R1` (financial data shown internally; not customer-facing). One acceptance line in
   the thread with the board link.
2. **P1 PRD draft** in Google Drive (`documents.provider: gdrive`), linked from the EPIC; report.
   **P2 critical review (prd mode)** by an isolated session on a different model family:
   `## REVIEW approve` with one note (define "runway" with pending invoices).
3. **P3 Implementation plan.** P0 research card (bounded, `max_usd 3`): the books module tool
   surface, the legacy `akaunting-finance-snapshot` dataset, the Pulse dataset schema; findings
   appended. Revised plan: dataset `finance-runway` (columns, daily refresh, `publicSafe: false`),
   producer config in the content repo, dashboard JSON with four tiles and a trend; per-card
   acceptance criteria and `## OWNS`; development cost table (four cards, `estimate_usd: 25`,
   `cap_usd: 38`); run cost `run_cost_monthly_usd: 2` (one daily producer run, no model); topology
   `owner+reviewer`. **Critical review (plan mode)**: `changes` (the reconciliation card has no
   independent reviewer); plan revised (Tomás reviews); `approve`; `plan_lock_at` set.
4. **P4 Cards from plan.** `1 — Dataset manifest and producer config` (`lane:coder`, `tier:budget`,
   OWNS `datasets/finance-runway/**`), `2 — Dashboard definition` (`lane:coder`, OWNS
   `dashboards/finance-runway.json`), `3 — Reconcile against source` (`lane:persona`, assignee Tomás),
   `4 — Closeout`. Assignees and due dates set; no OWNS overlap.
5. **Execution.** Francisco runs `coder-dispatch` for card 1: runner requested with the card URL and
   `budget_usd 6`; branch `card/<id>-runway-dataset`; `## DISPATCH`. The runner opens the PR;
   `coding-agent` posts `## REPORT qa` with the PR link and the validation output. `critical-review`
   (code mode, reviewer persona) approves (routine path `datasets/**`); Casey merges. Francisco
   checks the published manifest, ticks the checklist, `## REVIEW approve`, Done. Card 2 runs
   overnight (D3). Card 3: Tomás finds pending invoices double-counted: `## REVIEW changes verify-fail`
   on card 1; a forked fix card inherits card 1's report (L4); second runner run on the same branch;
   pass.
6. **Sweep.** Hourly sweep writes `window_spend_usd: 21`; under estimate; no firing.
7. **Closeout.** Dashboard renders in Pulse (shared, not public); wiki digest line with run cost
   $2/month; retro card: one review round (`verify-fail`), zero human interventions beyond intake,
   cycle time 2 days, variance 0.84, tier budget with one rework; proposed change: "dashboard
   acceptance includes a reconciliation row for every derived total." Completion mention of Casey
   on the EPIC; one completion line in the thread; board archived.

## Appendix B. Archetype walk-through: sales memo (customer-facing)

1. **Intake.** Santiago is asked in `sales/parliament-energy` for a memo answering the customer's
   governance questions. Board `Sales — Parliament governance memo`, EPIC `archetype: memo`,
   `risk_class: R1`, `human: casey`. Steelman: evidence, not positioning; two pages; cite the claims
   register.
2. **P1-P2.** PRD in Drive; review approves.
3. **P3.** P0 research: channel history through Threads, the claims register in `product/claims`,
   prior memos in Drive; two questions have no approved claim, so the plan adds a claims card for
   Pedro. Plan: `1 — Claims: approve or ban two statements` (Pedro, OWNS the claims register entries),
   `2 — Draft memo` (Santiago, OWNS the memo document), `3 — Legal pass` (María, comments only),
   `4 — Design pass` (Diana, OWNS the rendered PDF), `5 — Cold QA` (Quinton: no placeholder text,
   every number cited, two pages), `6 — Send` (Human Review), `7 — Closeout`. `estimate_usd: 12`,
   `cap_usd: 18`; run cost none; topology `pipeline`. Plan review approves.
4. **P4.** Cards generated; each assignee's own Planka identity, so the board shows Pedro, María,
   Diana and Quinton by name on one memo.
5. **Execution.** Cards 1-5 move through `In Progress` to `QA` with `## REPORT` and Drive links;
   Santiago reviews each. Quinton's QA fails once (uncited number): `## REVIEW changes missing-evidence`;
   fixed in one cycle. María is silent for a day: the sweep fires `NO_REPORT`; the bounded turn
   re-nudges her once per the peer SLA and records it; she reports the next morning.
6. **Human gate.** Card 6 to `Human Review`: `## DECISION NEEDED: send memo v3 to the customer;
   Drive link; claims and legal passed; window spend $9` with `@casey`; Planka e-mails Casey. Casey
   comments "send" on the card; the mention event wakes Santiago, who records the decision, sends
   through the mail tool as himself, records the send on the card, Done.
7. **Closeout.** Retro: one review round, one peer nudge, one human intervention (the gate), variance
   0.9. Completion mention; board archived.

## Appendix C. Archetype walk-through: website update (How we work section)

1. **Intake.** Casey in `marketing/website`: update the How we work page with the new engagement
   model. Sophia creates `Website — How we work v2`, EPIC `archetype: website`, `risk_class: R1`,
   `human: casey`, `human_edges: [production publish]` (D10: the ghost-dev preview is not a gate).
2. **P1-P2.** Short PRD in Drive; review approves.
3. **P3.** P0 research: the section's source in the site repo and the approved engagement-model
   copy from the memo above. Plan: `1 — Copy draft` (Sophia, OWNS the copy document), `2 — Claims
   check` (Pedro, comments), `3 — Diagram update` (Diana, OWNS `assets/how-we-work/*.svg`),
   `4 — Implement on ghost-dev` (`lane:coder`, `tier:premium`, OWNS `content/how-we-work/**`;
   acceptance: preview renders, link check, Lighthouse >= 90, snapshots at 1440 and 390),
   `5 — Cold QA on preview` (Quinton, max 2 fix cycles), `6 — Critic pass` (Vera), `7 — Production
   publish` (Human Review), `8 — Closeout`. `estimate_usd: 30`, `cap_usd: 45`; run cost none;
   topology `owner+contributors+merge` for cards 1-3 (disjoint OWNS, Sophia's merge into the brief for
   card 4) then `pipeline`. Plan review approves.
4. **Execution.** Cards 1-3 in parallel; Sophia's merge card produces the brief for card 4. Runner
   opens the PR overnight (D3) on `card/<id>-hww`; `critical-review` (code mode) posts `approve`;
   Casey merges in the morning; preview deploys; `coding-agent` reports with the check output.
   Quinton's QA: diagram missing on mobile, `## REVIEW changes verify-fail`; forked fix card, second
   runner run on the same branch; pass. Vera: two nits, `approve`.
5. **Sweep.** After the second runner run `window_spend_usd: 33` > estimate: `OVER_ESTIMATE`,
   label `over-estimate`, `## SWEEP` comment with the comparison and `@casey`; under cap, so dispatch
   continues. Casey comments "fine, proceed" on the EPIC.
6. **Human gate.** Card 7 to `Human Review`: preview link, snapshots, QA and critic verdicts, spend;
   `@casey`; e-mail. Casey approves on the card; Sophia requests the production publish (site module
   action, `write` tier), verifies production matches the preview snapshot, Done.
7. **Closeout.** Retro: one review round, variance 1.13 (the mobile fix), one human intervention
   plus one cost acknowledgement, premium tier with one rework; proposed change: "website acceptance
   includes a mobile render check before QA." Weekly digest lists the page; board archived.

## Appendix D. Sources inventoried

Legacy skills and docs: `/home/casey/.openclaw/skills/{project-loop,project-planning,work-topology,
multi-agent-orchestration,agent-loop-hardening,agent-collab,cross-review,hub-delegation-router,
planka-api-client,hub-planka-api,spoke-planka,marketing-team-collaboration,cron-job-authoring,
github-agent-lifecycle,github-write,mattermost-comms,hub-fleet-comms,auto/planka-domain-loop}`;
`/home/casey/openclaw-seed/docs/{planka-pm-protocol,planka-noncoding-loop,planka-domain-loop,
work-topology-dag-decision,spoke-main-agent-contract}.md`; `/home/casey/openclaw-seed/scripts/{loop,planka}/`;
`/home/casey/.openclaw/workspace/docs/{planka-pm-protocol,project-command-prd,planka-github-card-contract}.md`;
`/home/casey/gcp-admin-docs/docs/architecture/{project-loop,coding-project-management,project-planning,
work-topology,orch-loop-self-completion,loop-continue-rtc}.md`, `docs/self-improvement/meta-loop-governor.md`,
`docs/runbooks/{planka-deployment,claude-code-seats}.md`; `/home/casey/fleet-api/coding-seats-broker.js`
(the "coding seat" broker: LiteLLM keys for human Claude Code use, unrelated to Planka).
Brightwire spoke export: `/home/casey/axle-migrate/brightwire/state/latest/tree/workspace/{AGENTS.md,
docs/planka-pm-protocol.md,docs/agent-leverage-peer-slas-2026-09-16.md,docs/work-topology-b1-brightwire-strict-tdd-plan.md,
docs/planka-persona-bots-phase-b.md,docs/planka-mention-bus-phase-c.md,scripts/loop/loop-boards.json}`,
`…/tree/agents/*/workspace/COLLAB.md`; logs `/home/casey/axle-migrate/brightwire/state/20260921T043732Z/class5-redacted.tar.gz`
(sampled read-only, extracted copy removed). Live data: Brightwire Planka REST (read-only, `x-api-key`)
and `mmctl --local` in the Brightwire Threads pod, 2026-09-21. Axle: `services/control-api/src/{runners,reviews}.js`,
`services/runner/README.md`, `services/mcp/planka/{README.md,tools.yaml}`, `modules/{planka,mattermost}/module.yaml`,
`services/pulse/README.md`, `docs/adr/ADR-006-operating-model.md`, `docs/operations/fleet-operations-guide.md`,
`docs/plan/skill-triage-2026-09-20.md`, `docs/runbooks/{agent-memory,platform-mail,spoke-wiki}.md`,
`docs/templates/spoke-wiki/`, `docs/status/2026-09-21-product-wiki.md`, `services/control-api/README.md`
(tenant-scoped runners and reviews), `agent-packs/spoke-base/{pack.yaml,skills/*}`,
`agent-packs/departments/*/pack.yaml`.
