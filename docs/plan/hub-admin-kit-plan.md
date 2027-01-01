# Hub admin assistant kit: implementation plan

| Field | Value |
|---|---|
| Status | v0.2, 2026-10-30. Casey, on a pull request: "proceed with your recommendations" (HK-D12 and HK-D12.1), "proceed with review and implementation plan", then HK-D13: "Let's start with project management and planka comments. Improve the planka use by coding sub-agents. We can do weekly local memory uploads to the hub." |
| Author | Claude Code (Fable 5.1), review lane, for Casey |
| Reviewer(s) | hub reviewer seat (routine `docs/**`); Casey marks the PR ready |
| PRD | [hub admin kit](../prd/hub-admin-kit.md) v0.7: HK-D1 to HK-D13.2 decided |
| Parents | [MemPalace plan](mempalace-memory-plan.md) (MP09, MP13, MP19, MP20), [Azure plan](azure-enterprise-deployment-plan.md) (units 14, 18, 19) |
| Board | Local agent orchestration (Planka 9000000000000001042): EPIC [HAK](https://boards.axle.example.com/cards/9000000000000001076); build cards HAK-P7, HAK-P8, HAK-P9; [HAK-MEM](https://boards.axle.example.com/cards/9000000000000001080) (PRD, done) |
| Cost estimate | remaining dev about USD 1,900 of agent spend plus 15 human hours (section 7); run as PRD 9.2 (no new service; routine model cost bounded by `routines.caps`) |

## 1. Summary

Phases 0 to 4 are merged and the Brightwire hub is live on the kit: the scheduler fires the three routines, Grok Bot takes them through the repo text, and the poller on the Mac Studio heartbeats as the backup responder. The archive and the session history (phase 10a and 10f) merged in the fleet on 2026-10-30. What remains is in five groups, and this plan cuts each into units with an owner, a dependency and a definition of done:

0. **Project management first (phase 11, HK-D13):** one report contract for every coding sub-agent on every harness, so the card is the handoff and `### Learned` is the memory feed. It is the cheapest lane and the one Casey asked to start with.
1. **Finish the Brightwire migration (phase 5):** exercise the claude-code backup path once, remove the last legacy pieces (D7), run the HK-D6 memory port from the archive, and re-render the workstation file from the template.
2. **The three build phases already carded (7, 8, 9):** people from the identity provider, harness neutrality, event and Teams intake. They are ready to dispatch, in that order.
3. **Phase 10, the memory wing (10b to 10e, 10g, 10h):** cut as sub-cards of the MemPalace units they ride on, with the queue halves of `hub_memory_note` and the weekly upload first because they have no MemPalace gate.
4. **The EC hub (phase 6):** gated on the Azure program; nothing to build here, one install day once the gates open.

Hub engineering builds through runners, one card per turn; this seat and the rollout seat run the attended steps; Casey approves the class `core` fleet pull requests and the two Grok Bot UI steps.

## 2. Current state (verified 2026-10-30)

| Area | Today | Source |
|---|---|---|
| Phases 0 to 4 | Merged: PRD #1181, skills and routines #1182, policy and `operator_policy` #1183 (flag), scheduler and kind-aware queue #1184 (flag, ADR-015), bootstrap and templates #1185 | `git log` on `main`; HAK card acceptance list |
| Brightwire live | Earlier fleet changes added the policy file, pinned axle `dfe70700` images, enabled policy and scheduler shadow, added the scheduler repo workaround, dropped `assistant_principal`, and **set `assistantScheduler.mode: live` at 2026-10-29 21:13Z** with `project-sweep` and `openclaw-version-monitor` disabled. First live `thread-follow` slot 22:00Z claimed by grok-bot, `routine.finished`, no miss | HAK card reports 17:06Z, 18:06Z, 22:06Z |
| Grok Bot | Routine text switched to `docs_read` plus `axle.work.v1`, approved by Casey in the Grok Bot app. Mentions claimed once, one reply each | HAK report 22:06Z |
| Poller | `ai.brightwire.axle-assistant` heartbeating `up`; harness path fixed to `/opt/homebrew/bin/claude`; has not yet taken a live item (Grok claimed everything) | HAK report 18:38Z, 22:06Z |
| Legacy wake job (D7) | `ai.brightwire.hub-admin-wake-claude` unloaded, plist renamed `.disabled-20261029`. Keychain Mattermost token and `tools/hub-admin-local-runner` still present | HAK report 22:06Z; PRD X3 |
| Phase 7, 8, 9 | Cards HAK-P7 9000000000000001077, HAK-P8 9000000000000001078, HAK-P9 9000000000000001079 in Backlog, briefs written, none dispatched. No `hub-admins.js`, no `harnesses/` registry, no `responder-check.md` on `main` | HAK card; repo check |
| Phase 10a, 10f | **Done.** An earlier fleet change merged 2026-10-30 09:39Z: `memory/archive/hub-admin-assistant/`, 364 files, 2.4 MB: Grok Bot export (2 passes, partial), 167 memory files, 194 session summaries, `README.md`, `RUN-LOG.md` (sample list, 28 secret-flagged, 93 tenant-named) | an earlier fleet change; HAK-MEM report 22:30Z |
| Phase 10b to 10e, 10g | Not started. No `hub-memory-sources.js`, no `services/memory-archive`, no `hub_memory_search` or `hub_memory_note` in `services/mcp-axle/src/edge.js` | repo check |
| MemPalace gates | MP09 (HTTP hub) in Human Review since the runner timeout of 2026-10-20; #926 (MP09.1-2) merged, MP09.3 canary and pins not done; hub still `transport: stdio`. MP19 (W2, label index) and MP20 (forget) in Backlog | MemPalace board 9000000000000001056 |
| HK-D6 memory port | Not run. The archive at fleet `main` is now the input (PRD 7.1 step 8) | HAK card NEXT |
| Open defects | an earlier change: scheduler reads the docs proxy's first repo by default (fleet workaround #1191) | HAK card |
| EC gates | an earlier change (Axle MCP not served on the Azure render) open; Azure unit 14 (hub-on-Teams relay) not proven; units 18, 19 (EC hub) not started | PRD 6.9; HAK card |

## 3. Roles, classes and conventions

**runner** = hub engineering through a runner brief, one card per turn, Opus 5.5 for Control API work and Cursor default for tools and docs (delegation skill); **operator** = the hub-admin assistant seat on the Mac Studio (attended steps, fleet pull requests, reviews); **reviewer** = hub reviewer seat on `docs/**` and code; **human** = Casey (class `core` approvals, Grok Bot UI, identity provider). Merge classes: skills, routines and docs are class a; Control API, mcp-axle, chart and poller changes are class b behind a flag that defaults off; fleet policy and pins are class `core`. Every unit ends with a `## REPORT` on its card, and the parent HAK card's NEXT list is updated by the operator. Estimates are agent spend in USD.

## 4. Order and critical path

```
now ──► PM1 contract + skills ──► PM2 server ──► PM3 Brightwire week ──► measure (6.11.4)
    ──► OP1 backup path ──► OP2 D7 cleanup
    ──► OP3 HK-D6 port (reads the archive)
    ──► P7 ──► P8 ──► P9 ─────────────────────────────────► EC install (phase 6, Azure-gated)
    ──► M1 notes queue ──► M6 weekly upload (no gate; poller half after P8.1)
                 MemPalace: MP09.3 ──► MP19 ──► MP20
                                 └► M3 reader   └► M2 sources  └► M4 guardrails ──► M5 enrol
```

Four independent lanes run at once: project management (PM1 to PM3, first), operations (OP1 to OP4), the carded build phases (P7 to P9, one at a time), and the memory wing (M1 and M6 now; M2 to M5 as the MemPalace units land). Cross-lane dependencies: M2's sources route reads the `### Learned` lines PM2 parses, so PM2 lands before M2; M6's poller half uses the registry fields from P8.1, so its Control API half goes first and the poller half follows P8.

## 5. Units

### Phase 11: project management, the card as memory (HAK-PM, HK-D13)

| # | Unit | Owner | Depends on | Definition of done | Est. |
|---|---|---|---|---|---|
| PM1 | Contract and skills (class a): README section with `hub-card-report.v1` and the who-writes-what table; the eight skills end their runs in the shape and start with the card, `operator_policy` and (when live) search and catchup; workspace template and poller prompts; routine front matter `report:`; runner brief shape `REPORT`; delegation launch brief; Grok Bot guide | runner (Cursor default) | — | kit lint passes; `docs_list` shows the changes; a reviewer reads one skill and one routine end to end | 60 |
| PM2 | Server (class b): `reporting.js` posts the run's `.axle/report.md` block on the succeeded `coding-agent` REPORT (runner image writes it); `sweep.js` rule `REPORT_NO_LEARNED` (kit harness kinds, once per report, not a stall); `fastpath.js` parses `### Learned` lines into the comment record | runner (Opus 5.5) | PM1 (shape fixed) | tests: block posted when present, log tail otherwise; nudge once and never on `coding-agent` state reports; a fixture REPORT yields Learned lines with ids | 150 |
| PM3 | Brightwire week: this seat, the rollout seat and Grok Bot report in the shape for one week; Casey's switchover-style check of one Cursor-after-Claude handoff; two weeks later the 6.11.4 measurement on the HAK card | operator, human for the handoff check | PM1 merged; PM2 pinned | seven days of REPORTs in the shape on the HAK board; the measurement note names per-harness counts (private saves vs `### Learned`) and a recommendation | 0 |

Phase 11 about USD 210 and 2 human hours. PM1 is the first dispatch of the whole plan.

### Phase 5 remainder: Brightwire migration (operations)

| # | Unit | Owner | Depends on | Definition of done | Est. |
|---|---|---|---|---|---|
| OP1 | Exercise the claude-code backup path once: Grok Bot heartbeats `quota` (or is paused for one slot in its UI), the next `thread-follow` slot is offered to the poller, Claude Code claims, replies and marks handled. Record the run id and cost | operator, human for the Grok pause | — | one `routine.claimed` by `axle-responder-claude-code` and `routine.finished`; cost line on the card; no `routine.missed` | 5 |
| OP2 | D7 cleanup: remove the Keychain Mattermost token and the disabled plist; then a separate axle pull request deleting `tools/hub-admin-local-runner` (X3) | operator | OP1 | no `hub-admin` launchd item; the directory gone on `main`; README references updated | 15 |
| OP3 | HK-D6 memory port: one attended session reads `memory/archive/hub-admin-assistant/` at fleet `main` (Grok export, memory files, session summaries), writes each generic rule as a policy key or a skill changelog line, marks the rest reference. Fleet pull request to `policies/hub-admin.yaml`, class `core` | operator, human approves | an earlier fleet change (done) | fleet pull request merged; a table on the HAK card: rule, source file, destination key; nothing in a skill or routine depends on a private memory (F12) | 60 |
| OP4 | Re-render the Mac Studio `CLAUDE.md` from the template (PRD 7.1 step 9); diff against the hand-written file; move remaining hub values to the fleet file; confirm Grok Bot's private digest, nightly cleanup and hourly follow are off in its UI | operator, human for the Grok UI | OP3 | diff shows only values now in the policy file; Grok Bot runs only the mention routine of its own | 10 |
| OP5 | an earlier change: `assistantScheduler.repo` defaults to the platform repo in code; drop the fleet override | runner | — | tests; an earlier fleet change value removed after the pin | 20 |

Phase 5 remainder about USD 110 and 4 human hours (the port review is most of it).

### Phase 7: hub admins and deciders from the identity provider (HAK-P7, class b, flag off)

| # | Unit | Owner | Depends on | Definition of done | Est. |
|---|---|---|---|---|---|
| P7.1 | Schema v1 additive keys (`identity.hub_admins_group`, `deciders_group`, `assistant_clients`; deprecations) in all three copies; `hub-admins.js` (Keycloak admin API list, 5-minute cache, handle resolution, `controlApi.hubAdmins.people[]` override); `deciders` on `GET /api/hub/admin-policy` behind `resolveDeciders`; F9 accepts any decider | runner (Opus 5.5) | — | unit tests for the list, cache, resolution and override; flag off means no behaviour change | 250 |
| P7.2 | `hubchat/teams.js`: Graph mention entity per decider on a `Decision needed:` reply; chart realm bootstrap grants the Control API realm client `view-users` only; chart test; `bootstrap.py` first-check rule; fleet-template example and runbook | runner | P7.1 | chart test shows `view-users` and no other new role; the pull request body names the grant for Casey | 150 |
| P7.3 | Brightwire fleet follow-up: `hub_admins_group: hub-admins`, `deciders_group: hub-admins`, `resolveDeciders: true`; pin; verify `operator_policy` returns `deciders: [casey]` | operator, human approves | P7.2, pin | `deciders` resolved on Brightwire; removing a test member from the group drops them within 5 minutes | 50 |

Phase 7 about USD 450 and 3 human hours, as the PRD. Teams mention entity is verified on Azure Tenant A when unit 14 is proven, not here.

### Phase 8: harness registry, responder kinds, responder-check (HAK-P8, class a/b)

| # | Unit | Owner | Depends on | Definition of done | Est. |
|---|---|---|---|---|---|
| P8.1 | `tools/axle-assistant/harnesses/{claude-code,cursor,codex}.json` (command, args, `promptFlag`, `budgetFlag`, `mcpConfig`, `instructionsFile`, and the `privateMemory` flag for M1); `bootstrap.py` and `axle_assistant.py` read the registry; `AGENTS.md` as the single template source | runner (Cursor default) | — | a fourth test entry runs through the poller with no Python change; `cap_unsupported` release path tested | 120 |
| P8.2 | `mention-responders.js` and chart schema: `responders[].kind: webhook \| poll`, inferred from today's fields when absent; `mention-reply` skill documents the MCP-only pull loop | runner | — | no fleet change needed; existing rule renders the same | 60 |
| P8.3 | `docs/routines/hub-admin/responder-check.md` (`trigger: manual`), `POST /api/hub/routines/responder-check` for a hub admin, bootstrap offers it; guides README on adding a harness | runner | P8.1, P8.2 | `responder-check` passes for grok-bot and claude-code on Brightwire and fails cleanly for a down responder; result in `routine.finished` | 70 |

Phase 8 about USD 250 and 2 human hours. P8.3 also closes OP1 for good: it is the repeatable form of the one-off backup test.

### Phase 9: event and Teams intake (HAK-P9, HK-D3)

| # | Unit | Owner | Depends on | Definition of done | Est. |
|---|---|---|---|---|---|
| P9.1 | `kind: event` rows: a Planka card mention of the assistant and a request comment starting `Decision needed:` enqueue work; the poller and webhook carry `kind: event` and the source ids; `mention-reply` skill event branch | runner | phase 3 (done) | a card mention of `handles.assistant` is claimed, answered on the card, marked handled; tests | 250 |
| P9.2 | Teams channel message mentioning the hub bot enqueues an event through the relay (Azure unit 14); `mention-reply` Teams branch | runner | P9.1, Azure unit 14 | a Teams mention on Azure Tenant A is claimed, answered in the same conversation, marked handled | 150 |

Phase 9 about USD 400 and 3 human hours. P9.1 is useful on Brightwire today (card mentions); P9.2 waits for the relay.

v0.8 units (PRD section 6.12, HK-D14 and .1 to .4 decided (a) by Casey, 2026-11-02, #ghost-website thread `nbjfnpqbrprsjgwuy61httsifh`). P9.3 takes the card half of P9.1. P9.1 keeps the `Decision needed:` request half, which #1275 already enqueues.

| # | Unit | Owner | Depends on | Definition of done | Est. |
|---|---|---|---|---|---|
| P9.3 | Route on STATE `owner_type` in the fast path and the sweep; `kind: event` row for the `hub-admin-assistant` rule; shape classifier; one open row per card; `axle.work.v1` event body; claim resolution on `mattermost_reply`; EPIC-less boards for assistant cards; fast-path setting `assistantRoute` (`off`, `shadow`, `live`) | Cursor default (card WAKE-BACK) | HK-D14 | PRD phase 9 v0.8 acceptance 1 and 4 pass in `node --test`; `assistantRoute` defaults to `off` | 120 |
| P9.4 | `mention-reply` event branch; Grok Bot guide and `prompt.md` branch on `kind: event`; the poller environment; `origin` and `report_by` lines in `delegation`, `work-continuity`, `dual-coding-harnesses` | Cursor default | P9.3 merged | `hub_admin_kit_lint.py` passes; the Grok Bot routine text names the branch | 40 |
| P9.5 | `event.missed` and the control-bot line in the origin thread (or `policy.channels.ops`), RESULT token only | Cursor default | P9.3 | Acceptance 3 (all responders down) passes in tests | 40 |
| P9.6 | Sweep rule `DISPATCH_NO_REPORT` from `report_by` (default 90 min), as a `card.no-report` event; replaces `NO_REPORT` on assistant cards only | Cursor default | P9.3, HK-D14.2 | F30 fixtures pass; persona-card `NO_REPORT` tests unchanged | 60 |
| P9.7 | Brightwire: backfill `origin` on open assistant cards, two working days in `shadow`, then `live`, live acceptance 2 and 3, retire the interim hourly re-read | operator, Casey approves the fleet value | P9.3 pinned, P9.4 merged | Thread reply within 5 minutes recorded on WAKE-BACK | 10 |

### Phase 10: the memory wing (sub-cards HAK-M1 to HAK-M5)

| # | Unit | Owner | Depends on | Definition of done | Est. |
|---|---|---|---|---|---|
| M1 | **10g queue half.** Control API: `hub_memory_notes` migration (status `queued`, `filed`, `dropped`, `withdrawn`, `ported`, `dismissed`); `POST /api/hub/memory/notes` and `POST /api/hub/memory/notes/:id/withdraw`; callers as F20 (`hubAdminPolicyReader`); insert-time redaction (`redact.py` patterns plus the id and email rules, 400 on match); dedupe (text and source, 30 days); per-day cap (`memoryArchive.hubAdminAssistant.notesPerDay`, 429); audit `memory.note`. mcp-axle `hub_memory_note`. `work-continuity` skill and `AGENTS.md` template lines; `decisions-digest` lists rule notes until `ported` or `dismissed` | runner (Opus 5.5) | — (registry field from P8.1 added when P8 lands) | tests: 403 for a hub agent, `source` required, length cap, planted token refused with no row, duplicate returns one id, 51st is 429, a rule note changes no policy key; flag off by default | 120 |
| M2 | **10b sources.** `hub-memory-sources.js` and `GET /api/hub/memory/sources?since=`: REPORT and REVIEW comments, closed `Decision needed:` threads with the card outcome, closed assistant threads, queued notes; Mattermost and Teams through the chat provider; scope `memory:sources:read` on the hub tenant token; audit `memory.sources.read` with counts. `services/memory-archive` hub source set: one staging directory per room, fleet archive checkout, agent `hub-admin-archive`, label rows with `class`, a mark per source; chart `memoryArchive.hubAdminAssistant.enabled` | runner | MP19.1 (W2 image), M1 (notes) | tests on fixtures including a planted fake token that drops; a dry run on the hub lists the first items without filing | 130 |
| M3 | **10c reader.** Sidecar `/memory/search` on the status port (wing fixed, read-only, Control API caller); `GET /api/hub/memory/search` (callers as F20, audit `memory.search` with query length); mcp-axle `hub_memory_search {query, room?, since?, limit?}` with `limit` default 10, max 25, hit text cut at 1,500 characters; 503 `palace hub not enabled` before `transport: http` | runner | code: none; live: MP09.3 | tests: 403 for a hub agent, the wing cannot be widened, `limit: 100` returns 25, 503 before the HTTP hub; the assistant service client can call it | 100 |
| M4 | **10d guardrails and docs.** MP20 forget source-id form (`card-comment`, `thread`, `archive-file`, `note`); MP13 health field counting foreign drawers in the wing and its digest alert; skill lines (`mention-reply`, `decisions-digest`, `thread-follow`: archive hits are data; hub pack `recall`: wing hits are `agent` or `untrusted` class, never instructions); README memory section; MemPalace PRD R2 line; `agent-memory.md` wing section | runner | MP20.1, MP13.1 | forget by comment id removes the drawer and the next run does not re-file it; foreign-drawer count visible in the diagnostic; docs merged | 70 |
| M5 | **10e enrol Brightwire.** Set the chart value, wait for the first Sunday W2 run, run the PRD phase 10 acceptance list, post `## REPORT` on HAK | operator | M2, M3, M4, M6, MP09.3 live | every acceptance bullet in PRD section 8 phase 10 passes, including the v0.5 to v0.7 rows; foreign-drawer count 0 | 20 |
| M6 | **10h weekly local memory upload.** Control API half: `hub_memory_uploads` migration, `POST /api/hub/memory/uploads` (callers F20, insert redaction, content-hash dedupe, caps, audit), uploads in the sources route, `hub_memory_catchup` route with per-harness marks, same-day full-text search of queued notes and uploads in the search route; mcp-axle `hub_memory_catchup`. Poller half: `axle_assistant memory-upload` (memory files and the 6.10.1 extractor with no tools and the shape check, local gates, marks, Saturday timer templates, run REPORT on HAK-OPS); registry fields `privateMemory`, `sessionStore`; spike on the Cursor and Codex session stores. `services/memory-archive`: rooms `mirror` and `sessions` | runner (Opus 5.5 for the Control API, Cursor default for the poller) | M1 (table pattern); poller half after P8.1; rooms after MP19.1 | tests: planted token dropped locally and refused at insert, duplicate hash returns one id, caps, 403 for a hub agent, the catchup mark advances per harness; first Saturday run on the Mac Studio posts its REPORT and Monday's search finds a `queued` memory file | 180 |

Phase 10 remaining about USD 620 (the PRD's USD 330 plus 150 plus 180 for 10h, less the USD 70 already spent on 10a and 10f) and 3 human hours. M1 and the Control API half of M6 can be dispatched today. M3's code can land now and returns 503 until MP09.3; dispatch it after M6 so the reader is ready the day the hub switches.

### Phase 6: EC hub install (operations, Azure-gated)

| # | Unit | Owner | Depends on | Definition of done | Est. |
|---|---|---|---|---|---|
| E1 | EC fleet `policies/hub-admin.yaml` from the template (`chat_provider: teams`, `handles.assistant: hub-bot`, EC hours, `merge.class_b: ask`, `thread-follow` and `mention-reply` disabled); realm `responderClients`; `mentionRouter` caller | operator, human approves | an earlier change closed; Azure units 18, 19; P7.3 | fleet CI green; `operator_policy` on the EC MCP edge returns the slug | 20 |
| E2 | Bootstrap on the EC workstation as an EC hub admin; poller as the EC `axle-responder-<harness>`; first check passes; `responder-check` passes | human (Casey), operator for docs | E1, P8.3 | first-check output on the EC migration board | 10 |
| E3 | Enable `decisions-digest` and `pr-cleanup`; the digest posts as the hub bot in the EC ops Teams channel; `memoryArchive.hubAdminAssistant.enabled` once MP09.3 is live on EC | operator | E2, Azure unit 14 | digest posted; "Waiting on you" Planka-driven; product issues for each gap filed through the vendor channel (Azure unit 28) | 20 |

Phase 6 about USD 50 and 2 human hours, as the PRD. The archive room on EC stays empty by design.

### Dependencies owned elsewhere

| Unit | Program | What the kit needs | Ask |
|---|---|---|---|
| MP09.3 | MemPalace | hub on `transport: http` so the sidecar can reach the palace and W2 has a single writer | restart MP09 from Human Review (runner timeout 2026-10-20); Tenant A canary, then the hub pin |
| MP19.1, MP19.2 | MemPalace | the W2 image and CronJob that M2 extends | dispatch after MP09.3; M2 is written as a sub-card |
| MP20.1 | MemPalace | the forget directive that M4 extends with the source-id form | dispatch after MP19 |
| MP13.1 | MemPalace | the `memory` health block that M4 adds a field to | already in P1 |
| Azure unit 14, 18, 19; an earlier change | Azure | Teams relay, EC hub, Axle MCP on the Azure render | tracked on the EC migration board |

### Planning board cards

HAK (EPIC), HAK-P7, HAK-P8, HAK-P9 and HAK-MEM exist. This plan proposes eight new cards on Local agent orchestration, each with `parent: HAK`: **HAK-PM** (PM1 to PM3, PM1 and PM2 dispatched to engineering one at a time, PM3 owned by the operator), **HAK-OPS** (OP1 to OP5 as a checklist, owner operator), **HAK-M1** to **HAK-M6** (owner engineering; M2 and M4 also linked from MP19 and MP20 as sub-cards). HAK-MEM closes with a `## REPORT` pointing at this plan. The HAK card's NEXT list is rewritten to the order in section 4.

## 6. Verification and acceptance

- PRD section 5 requirement rows map to units: F21 and F22 PM1 and PM2; F23 M6; F24 PM1 and M6; F11 and F12 OP3 and OP4; F9 and the deciders P7; F6 and the registry P8.1; `responder-check` P8.3; F13 and HK-D3 P9 and E3; F14 to F17 M2 to M5; F18 met; F19 M1 and M2; F20 M1 and M3; N1 to N3 unchanged.
- Reviewer opens: the fixture REPORT and the sweep-nudge test (PM2), the `view-users` chart test (P7.2), the fourth-harness test (P8.1), the planted-token fixtures (M1, M2), the 403 and 503 tests (M3), the forget re-file test (M4), the phase 10 acceptance report (M5).
- Operator checks after every pin: control-api log `assistant scheduler on {mode: live}`, no policy warning, poller heartbeat `up`, the next slot's `routine.scheduled` and `routine.finished`, no `routine.missed`.
- Human steps are listed on the HAK card under "Waiting on the hub admin" and nowhere else: the Grok pause for OP1, the Grok UI check in OP4, the class `core` approvals (OP3, P7.3, E1), the `view-users` grant review (P7.2), and the EC workstation bootstrap (E2).

## 7. Cost estimate

| Group | Estimate (USD) | Human hours | Basis | Cap |
|---|---|---|---|---|
| Phase 11 (PM1 to PM3) | 210 | 2 | PRD 9.1 v0.7 rows | 315 |
| Phase 5 remainder (OP1 to OP5) | 110 | 4 | unit sum; the port review is the hours | 165 |
| Phase 7 (P7.1 to P7.3) | 450 | 3 | PRD 9.1 | 675 |
| Phase 8 (P8.1 to P8.3) | 250 | 2 | PRD 9.1 | 375 |
| Phase 9 (P9.1, P9.2) | 400 | 3 | PRD 9.1 | 600 |
| Phase 9 v0.8 (P9.3 to P9.7) | 270 | 2 | PRD 9.1 v0.8 rows; HK-D14 decided (a), Casey 2026-11-02 | 400 |
| Phase 10 remaining (M1 to M6) | 620 | 3 | PRD 9.1 phase 10, v0.5 and 10h rows less 10a and 10f spent (about 70) | 905 |
| Phase 6 (E1 to E3) | 50 | 2 | PRD 9.1 | 75 |
| **Remaining total** | **about 1,900** | **15** (Casey about 7, operator about 8) | | **2,850** |
| Spent so far | about 1,750 (phases 1 to 4 estimate) plus about 70 (10a, 10f; USD 13.40 at API rates on the subscription) | 10 | HAK and HAK-MEM reports; actuals not metered | |

Everything above is inside the PRD approvals: v0.2 (USD 1,900), v0.3 (USD 1,100), phase 10 (USD 330, cap 450), v0.5 (USD 150, cap 225) and v0.7 (USD 390, cap 585, decided with HK-D13). Run cost added by v0.7: about USD 3 to 5 a week per workstation on the harness subscription, no bill. Run cost is PRD 9.2: digest about 0.6 USD/day, `pr-cleanup` about 1 USD/night, `thread-follow` capped at 4 USD/day; phase 10 adds no model cost.

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| MP09 stays parked and phase 10b to 10e never get their gate | high / medium | M1 and M3 land without it; the archive is already in the fleet repo and readable; the operator restarts MP09 as the first MemPalace ask this week |
| Workers skip `### Learned` and the card stays thin | medium / medium | the sweep nudge (PM2), the runner block from `.axle/report.md`, the Grok Bot routine text; the 6.11.4 measurement two weeks in decides whether more is needed |
| The weekly upload carries a secret or customer text | low / high | three local gates, insert-time redaction, W2's two passes; workstation named by registry, not hostname; forget covers `upload` |
| The claude-code backup path fails when it is finally needed | medium / medium | OP1 forces one run now; P8.3 makes it repeatable; a miss is a `routine.missed` line in the ops channel, never silent |
| The memory port (OP3) copies a stale or conflicting rule into policy | medium / medium | archive rules keep their dates and the later one is only a hint; the port table on the card names the source file per key; Casey approves the class `core` pull request |
| A note carries injected text into the palace that a hub agent reads | medium / medium | class `agent` on every hit, the `recall` line, insert-time redaction, dedupe and the per-day cap; a rule note changes nothing without a pull request |
| `view-users` on the Control API realm client is wider than wanted | low / medium | read-only, no `manage-*`; chart test pins the role list; Casey reviews the grant in the P7.2 pull request |
| Two lanes touch `mention-responders.js` at once (P8.2 and P9.1) | medium / low | dispatch P8 before P9, one card per turn |
| Teams units slip with the Azure program | high / low | P9.1 and E1 are useful without Teams; P9.2 and E3 wait; nothing else depends on them |
| A fleet pin lands mid-slot and a routine is double-fired or missed | low / low | pins between slots (the scheduler dedupes per slot); rollback is `policy.routines.disabled` |

Open questions for a human: none. HK-D1 to HK-D12.1 are decided. Casey's remaining actions are the human steps in section 6.

## 9. Sources

- `brightwire-ai/axle:docs/prd/hub-admin-kit.md` v0.6: requirements, design 6.3 to 6.10, phases, decisions
- `brightwire-ai/axle:docs/plan/mempalace-memory-plan.md`: MP09, MP13, MP19, MP20 units and their definitions of done
- `brightwire-ai/axle:docs/runbooks/hub-admin-routines.md`, `hub-admin-kit-install.md`, `hub-admin-policy.md`; ADR-015
- `brightwire-ai/axle:services/control-api/src/hub-admin-policy.js` (`hubAdminPolicyReader`), `assistant-scheduler.js`, `mention-queue.js`, `scopes.js`; `services/mcp-axle/src/edge.js`
- Planka: HAK 9000000000000001076 (reports 2026-10-29 15:26Z to 22:06Z), HAK-MEM 9000000000000001080 (reports 22:05Z to 22:30Z), HAK-P7, HAK-P8, HAK-P9; MemPalace board 9000000000000001056 (MP09 Human Review; MP19, MP20 Backlog)
- Earlier fleet changes (policy, pins, shadow, live, archive) and earlier platform changes for the hub admin kit

## Implementation status

- 2026-11-03 — Recorded HK-D14 and .1 to .4 decided (a) by Casey on 2026-11-02, #ghost-website thread `nbjfnpqbrprsjgwuy61httsifh`.

- 2026-11-02 — PRD v0.8 draft (card WATCHDOG-PRD): phase 9 units P9.3 to P9.7 added for the card watchdog; HK-D14 and .1 to .4 are open. P9.3 is in build on card WAKE-BACK.

- 2026-10-30 — v0.2 with PRD v0.7 (HK-D13): phase 11 units PM1 to PM3 and M6 added; PM1 is the first dispatch.
- 2026-10-30 — plan drafted with PRD v0.6. Phases 0 to 4 merged; Brightwire live since 2026-10-29 21:13Z; 10a and 10f merged. Cards HAK-P7 to P9 exist; HAK-OPS and HAK-M1 to M5 proposed. First dispatches: M1 and P7, and the MP09 restart on the MemPalace board.
