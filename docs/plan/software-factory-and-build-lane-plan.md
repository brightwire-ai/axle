# Software Factory and spoke build lane: implementation plan

| Field | Value |
|---|---|
| Status | locked |
| Author | hub-admin assistant (the hub admin's Claude Code session) |
| Reviewer(s) | a second model family (SF PRD decision 25), then the reviewer persona (routine `docs/**`) |
| PRD | `docs/prd/software-factory-module-prd.md` (SF, v0.5) and `docs/prd/spoke-build-lane-prd.md` (lane, v0.3) |
| Date | 2026-12-06 |
| Cost estimate | dev: about USD 612 and 141 hours after the answers of 2026-12-07 (USD 673 and 147 hours when locked), plus a 7-day soak for each key · run: no new monthly cost on this hub's subscription path; metered on Azure (section 7) |
| Units file | `docs/plan/software-factory-and-build-lane-units.json`: every unit with its full definition of done, owns and dependencies |

## 1. Summary

This plan turns the two accepted PRDs into units of work for this hub, the spokes that run a gateway on it and, as a follow-on, the Azure installations. The Software Factory (SF) track makes the hub's coding path measurable and safer one default-off key at a time: evidence per run, a blind eval gate, playbooks, signals, contracts, a ready queue and remediation. Each key is proven on a hub route and on a tenant route before its chart default moves (decision 27). The build lane track lets a spoke user ask in chat for a dashboard, a site change or an automation and get a reviewed, merged change from the hub's coding runner. It starts with the operator's own tenant (D3) and a Quick track on a standing Builds board (D6). Wave 0 is already carded on the hub wave 0 board (R01 to R14, R20, R21, R30 to R32): the governed merge gate repair, the usage record and three proof runs. It is not repeated here; units below depend on it by id. A unit that waits on an open PRD question is planned now and cut only after the answer is recorded (HS02).

(2026-12-07) HS02 is done: the owner accepted every recommended pick of the second batch. The answers keep the units built on those picks, defer contracts (phase 5), move the ready frontier to the work-topology plan and drop the gateway emitter. The owner also answered GATE yes, which adds wave 0 card R15 (3.1, 3.4, 4.4).

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Decisions | D1 to D8 accepted on 2026-12-04 ("yes to all. proceed"); recorded as SF PRD decisions 22 to 27 and lane PRD questions 3, 5, 7, 9, 11 and 17 to 20 | decisions PR |
| Merge gate | The governed merge route refuses runner pull requests for the faults R01 to R06 repair. Those six are merged on GitHub by a person; from the pin in R07 on, runner pull requests merge through the governed route only | hub card SSF-F1-GATE (Done 2026-12-06); D4 |
| Required checks on axle main | Four contexts, strict, enforce_admins on. The three new contexts wait on the preconditions recorded on hub card SSF-F1-CONTEXTS (R12, R14) | `gh api` read 2026-12-06 |
| Coding model path | Hub runs use the `coding` alias on the hub gateway's subscription sign-ins; usage reads as requests and tokens, cost unknown (D2) | F14, F19 |
| SF code | None: no `softwareFactory` key, no `SF_*` variable | F2 |
| Hub agents' pack | Hub pack 0.3.88 is pinned. agent-packs main has 0.3.91 with `to-tickets` vendored, but the seat lists do not load it | F22, F23 |
| Spoke dispatch skill | spoke-base on main teaches a runner body the tenant route refuses. The card-only dispatch packs PR (spoke-base 0.4.103, coder-dispatch 1.6.0) fixes it and waits on the fixture-removal label | 2.2 |
| Tenant coding route | Card reference only. Forced draft drafts tenant runner pull requests, and auto-merge skips drafts | 2.2 |
| Hub gateway | Down from 2026-12-04 22:10Z to 2026-12-06 00:57Z because its state volume was full. The volume is now 30Gi, and the hub tenant's rate limit on the governed gateway is 300 a minute | earlier fleet PRs |

### 2.1 Software Factory facts

Verified at axle 0d2fcf65, fleet 832854fc and packs e994f1f1; "gh api" means a read on 2026-12-05.

| F | Fact | Source |
|-|-|-|
| F1 | PRD v0.4 accepted 2026-12-04 (decisions PR); 10.1 questions open except 19a | PRD 10 |
| F2 | No softwareFactory or sfSignals key, no `SF_*` variable; hub and spoke schemas reject unknown keys | both schemas; CA config.js |
| F3 | A flag is on only for the string true; the Deployment renders `RUNNER_*` flags | CA config.js:785 |
| F4 | No concurrency key or hub-wide cap; leases per slug, card, branch | CA admission.js |
| F5 | VERIFY: ok, ran, failures; skips prose; stops at first failure; npm only; 600 s | RN verify-commands.mjs |
| F6 | A VERIFY failure throws with spend fields; postProgress exists | RN runner.mjs:884 |
| F7-F9 | The result validator ignores unknown keys; complete() ends hub, tenant and preview-push runs; a run id needs auditRecord and an llm task | CA runners.js:2975, 3876 |
| F10 | metrics() reads 500 rows at most; counts have no date range | CA runners.js, audit.js |
| F11 | audit_events refuses UPDATE, DELETE; schema.sql runs each start | CA schema.sql, server.js:148 |
| F12 | ?run= returns the run record, on hub and tenant routes | CA app.js:2261 |
| F13 | classifyRunnerFailure: seven regex classes; null spend prints unknown | CA reporting.js:135 |
| F14 | A subscription run's body printed USD 0.00 | tracked platform issue |
| F15 | markReady: only `docs/prd/**` and `docs/plan/**`, no workflows | CA runners.js:4011 |
| F16 | The axle path policy lacks `tools/runner-eval/**`; fleet and packs allow `**` | fleet values; checker |
| F17 | A card that owns a hub topology file is refused at dispatch unless it is already on Human Review (HR) | CA runners.js:2265 |
| F18 | Statuses can be posted, check runs cannot; the F1 rule counts only success | CA github.js:774 |
| F19 | Hub: SSF keys on except egressAllowlist; independent verification on; alias coding | fleet values |
| F20 | Max tier needs budget_usd 8 or more; timeout cap 3600 s | CA card-dispatch.js |
| F21 | runner-eval: six tasks; cheap suite USD 3.50, 2100 s; a CI job | ci.yml:310 |
| F22 | pack.yaml 0.3.91 lists to-tickets; the agents.local.json5 seat lists omit it and replace | packs hub/ |
| F23 | The hub agents run pack 0.3.88 | fleet agents-values.yaml:83 |
| F24 | Merge classes: the highest wins; unlisted is b | fleet merge-classes.yaml |
| F25 | Hub-admin merges a, b and core when green | fleet hub-admin.yaml |
| F26 | axle and fleet main are strict; packs main is unprotected | gh api |
| F27 | an earlier change changed the four pin files | gh api |
| F28 | runners:read: admin and six roles; no mcp-axle report tool | CA scopes.js |
| F29 | The sweep repeats unless the last comment is that rule's; lessons are captured | CA sweep.js |
| F30 | The reviewer prompt is SYSTEM_PROMPT | CA reviews.js:247 |
| F31 | Work-topology unit 1 merged; 13 is the cap; 14 is not built | its plan |
| F32 | pstack unit 6: no AGENTS.md edit | pstack plan |
| F33 | The distiller cron is a weekly dry run | packs pack.yaml:849 |
| F34 | Phases 1-7: USD 350, cap 525; about 3 runs per PR; seat spend about 4 times runner (inference) | PRD 9 |
| F35 | Runner pull requests are not linted before they open: the runner runs only the VERIFY grammar (`cd DIR && npm ci && npm test`), and its image has node, git and gh but no biome. R01's pull request failed `lint` on two biome format errors | RN Dockerfile:11, verify-commands.mjs:123; R01 runner PR |

### 2.2 Lane and Azure facts

Verified at axle 0d2fcf65:

- Tenant runner route: card reference only, else 400; BRIEF, SCOPE `repo:`, VERIFY, positive `budget_usd` (`cap/src/card-dispatch.js`).
- Forced draft drafts tenant runner PRs; auto-merge skips drafts; the ready route needs `readyPaths`, absent on tenant entries; `commitChecks`, `markPullRequestReady` exist (`runners.js`, `reviews.js`, `github.js`).
- Tenant entry schema: `additionalProperties: false`, four keys; the chart passes entries as JSON (`chart/values.schema.json`, `deployment.yaml`).
- `sourcePaths` is read on the first entry; a list replaces `site/**` and `.github/CODEOWNERS` (`source.js`).
- Runner flags default false; `runners.llm` off, model `coder` (`chart/values.yaml`).
- `coding` uses the gateway's two-family subscription chain; coding-turn events carry the tenant slug `?run=` reads; the report has no date range or tokens; Pulse render admits only the hub token or a hub admin (`coding-turn.js`, `app.js`, `runner-metrics.js`).
- The sweep skips boards with no EPIC, done or non-standard; the project template has seven lists, labels, an EPIC (`sweep.js`, planka `server.ts`).
- The sidecar puts subscription models first on LiteLLM-only planning seats, not on direct pins; the seed is recopied at each boot where the spoke sets `refreshPersonaPolicy` (OP does; the chart default is false), subject to `seatModelOverrides` (`modelchain.js`, spoke chart values).
- `checkfix.js` and work-topology unit 14 are not built; the content template has `check-site.sh`, `CODEOWNERS`.
- Template changes reach an installation only by re-render; outside template-owned files it rewrites generated blocks only (`adopt-release.yml`, `new-fleet.py`).
- No Control API access to a customer hub (`docs/runbooks/msp-access.md`); Azure calls only Azure deployments (PAZ G2).

Verified at fleet 832854fc (hub values, policies, roster, spokes):

- On: forceDraft, policyFailClosed, childScope, briefIsData, spendCeiling, packageMirrorOnly, auditRecord; egressAllowlist off since 2026-12-03; LLM runners on, model `coding`.
- OP's entry: wiki, site, documents. Auto-merge: wiki, site, fleet-wide. Routine paths include dashboards. OP's publish gate approves; the canary's is open.
- The axle runner policy omits `cap/templates/**`, `docs/templates/content-repo/**`, `tools/site/**`, `docs/adr/**`; content repos allow `**`.
- `hub/values.yaml`, `policies/**` core; spoke values b; pack-pin delegation empty; canary first, soak 240 minutes.
- Pack pins (main): canary 0.2.74 (0.2.77), OP 0.1.111 (0.1.112), third running spoke 0.2.95 (0.2.113). No running Pulse image has the kiosk sandbox header change; only OP has dashboards v2.

Verified at packs e994f1f1: spoke-base 0.4.102 on main; coder-dispatch 1.5.0 teaches an inline body; human-gate 1.2.0 takes no chat decision; OP's pack has no engineering seat, no per-seat lists, and seeds every seat, reviewer included, with the coder's two families.

Read 2026-12-05:

- Card-only dispatch packs PR (2026-12-06, after L002): ready for review and mergeable, no label yet; touches `.github/workflows/ci.yml`. The earlier Azure issue was closed by its follow-up platform fix (in main); the egress fix PR/issue remains open.
- OP's content repo 9a47aae9: v2 columns checked for declared datasets only; publish never deletes dashboards; its 2026-12-04 tenant-route pull request is a draft, checks green.
- Azure sandbox fleet: runners on; LLM runners, flag keys, runner create and bound policy absent; string entry; README-only content repo; coder and reviewer on one deployment; runner section outside the generated block.
- Customer Azure fleet: runners and LLM runners on, one bound application repo, recent runner pull requests, chart older than the flags, adopt-release failed 2026-12-04. Both Azure fleet mains unprotected.

## 3. P0 preliminary research

P0 ran in the hub-admin session from 2026-12-03 to 2026-12-06: the review of both PRDs, the "next steps fleet-wide" research of 2026-12-04, the wave 0 dispatch dry runs, and two drafting passes that read the code at the commits named in 2.1 and 2.2. It stayed inside the premium-model rule: planning and research only, no build.

### 3.1 Questions the plan depends on

Lane question n is question n of the lane PRD's section 10 (its section 10.1 records decisions 17 to 20), not the research rows Q1 to Q8 of its section 3. On 2026-12-07 the owner accepted every recommended pick of the second batch and answered GATE yes (HS02; SF decisions 28 to 47; lane PRD v0.3, section 10). INST stays open.

| # | Question | Why it matters (units that wait) | Answer (with source) | Status |
|---|---|---|---|---|
| D1 to D8 | Go; model path; first tenant; merges; draft exit; acceptance and the Builds board; one joint plan; scope of fleet-wide | Everything below | Decided 2026-12-04: SF PRD 10.2 (22 to 27); lane PRD 10 (3, 5, 7, 9, 11) and 10.1 (17 to 20) | answered |
| SF 19a | Phase R before every other phase | Phase R | Yes (SF decision 23) | answered |
| Lane 2a | Ship the kiosk sandbox header now | L019 | Merged 2026-12-03 (kiosk sandbox header PR) | answered in practice |
| SF 19b | Phase 1 as the run ledger, hub and tenant routes | S121, S123, S126, S128; L217, L305, L401; HA07 | Yes: phase 1 is the run ledger (SF decision 40) | answered 2026-12-07 |
| SF 19c | Mutable state in existing Control API tables (N4) | S602 | Yes (SF decision 41) | answered 2026-12-07 |
| SF 20 | Where playbook text lives; phase 3 before the eval gate | Phase 3 (S301 to S305) | The recommended pick: the brief and the repository's instruction file, the reviewer rubric only in the pack, phase 3 before phase 2 (SF decision 42) | answered 2026-12-07 |
| SF 21a, 21b | Sweep comment dedupe now; runner heartbeat now | S601; S602, S603, S608 | Yes, both now (SF decisions 43 and 44) | answered 2026-12-07 |
| SF 21c | The operator's own tenant first for SF opt-ins | S305, S406 | Yes (SF decision 45) | answered 2026-12-07 |
| SF 21d | Soaks read over a date range | S117 and the default step of each sequence | Yes (SF decision 46) | answered 2026-12-07 |
| SF 14a to 14c | Eval gate on `tools/runner-eval`; a noise-floor bar; caps from measured figures | Phase 2 (HS04, S202 to S209), S304 | Yes to all three (SF decisions 28 to 30) | answered 2026-12-07 |
| SF 15a to 15d | Edges in card-state.v1; frontier to work-topology; defer `## CONTRACT`; drop the merge slot | Phases 5 and 6 (S501 to S503, S605 to S608) | Yes to all four (SF decisions 31 to 34): S501 to S503 deferred, S606 dropped, no merge-slot unit | answered 2026-12-07 |
| SF 16 | Drop the gateway emitter | Phase 4 (S401, S403 to S406) | Yes, drop the emitter (SF decision 35): S403, S405 and S406 dropped | answered 2026-12-07 |
| SF 17 | A lesson, not a card, for a repeated failure | Phase 7 (HS06, S701, S703) | Yes (SF decision 36) | answered 2026-12-07 |
| SF 18a to 18c | Skip-list scope; Pulse UI checks; a soak test | None in this plan | Yes; no; not now (SF decisions 37 to 39) | answered 2026-12-07 |
| Lane 1, 2b, 8, 10, 14 | What a custom web application means now; keep or retire the kiosk surface; audience per dataset; monitoring of published sites; tenant-declared dataset producers | Lane phases 5 and 6 and the apps module, named only | Static-first; decide after the first ten dashboard builds; yes, after phase 3; an availability check in phase 6; yes, in phase 6 (lane PRD 10) | answered 2026-12-07 |
| Lane 4a to 4d | Typed content on the reviewer seat's approve; who approves executable paths; ADR-006 rows; the CODEOWNERS template | L206, L212, L221, HL05 | Yes, from phase 2; the tenant approver for `kiosk/**` and kiosk panels, with `.astro` on auto-merge until F8 ships; yes, in phase 4; yes, when F8 ships | answered 2026-12-07 |
| Lane 6 | A tenant token renders its own dashboards and previews | L301, L302 | Yes, in phase 3, through an audited read-only identity limited to the build's preview and dashboard paths | answered 2026-12-07 |
| Lane 12 | Site publish gate per tenant | L402 | Yes, in phase 4, for each tenant with a verified publisher | answered 2026-12-07 |
| Lane 13 | Per-tenant auto-merge before `dashboards/**` | L204, L206, L223 | (a) A per-tenant setting first, in phase 2 | answered 2026-12-07 |
| Lane 15 | Seat usage attributed to a build | L220 | (a) A daily seat report in phase 2; (b) only if metered seat tokens exceed runner tokens on build days | answered 2026-12-07 |
| Lane 16 | Which customer tenant joins second, and when | L224, L225 | After phase 1, one of the two customer tenants whose runner entry has a dashboards path; the tenant is named, with the owner's yes, when phase 1 ends (L224) | answered 2026-12-07 |
| INST | Which installation of the two-installation customer is authoritative | HA10, HA11, HA12 | | open since 2026-12-04 |
| HOLD | The owner's hold on that customer's Azure cutover | HA11, HA12 | Agents not configured there, no window (owner, 2026-12-04) | holding |
| GATE | Should "runner-authored" also cover a pull request whose commits the fleet App pushed, when a person opened it? Today only the author counts | The governed merge rule after R07 | Yes (SF decision 47): wave 0 card R15, after R11 | answered 2026-12-07 |

### 3.2 What was read

Everything in section 9, at the commits named in 2.1 and 2.2. Also read: the hub fleet status and the hub audit stream (runner events from 2026-11-23 to 2026-12-06), the live hub values that the wave 0 dry runs checked owns against, and the fleet repositories of the two Azure installations (read 2026-12-05).

### 3.3 Findings that change the plan

- **Merge gate first (D4).** Until the pin in R07, runner pull requests merge only by a person on GitHub. Every runner unit below depends on R07 directly or through its chain (5.1, 5.2).
- **An optional check can block a governed merge after R02 (F18, F19).** So SF's report-only statuses always post success with the outcome in their text. The PRD's GitHub Actions evidence validator (PRD 3) becomes the `sf/evidence` commit status in S107, which also avoids a new workflow secret (N1) (5.1).
- **Shared configuration.** S104 parses all seven SF keys at once and adds one counter table, so phases 2 and 4 do not both edit `config.js`. S013 waits for R14, so two pins never overlap one soak (5.1).
- **Runner path policy gaps.** `tools/runner-eval/**` (S202, S304), the content template paths (L209, L212, L221), `docs/adr/**` (HL05) and `docs/architecture/**` (HS07) are outside the axle runner policy. HS04 and HL04 widen the policy and can share one fleet pull request; HL05 and HS07 are docs changes a person writes (5.1, 5.2, 5.4).
- **The tenant route takes a card reference only.** spoke-base on main still teaches the old body, so wave 0's R31 and lane phase 0 need the card-only dispatch packs PR merged and pinned on OP (HL02, L008, L010). L002, bringing it up to main, was done on 2026-12-06 (5.2).
- **Tenant runner pull requests stay draft.** Forced draft drafts them, auto-merge skips drafts, and the ready route needs `readyPaths`, which tenant entries lack. A routine tenant pull request leaves draft only after L012, L016 and L017 (D5), or when a person marks it ready. This includes R31's (5.2).
- **The card cut needs SF phase 0.** The hub seats run hub pack 0.3.88 and their seat lists do not load `to-tickets` (F22, F23). So S190, HS01 and S002 come before the cut (decision 25), after R32 (5).
- **Dropped as already done.** Lane question 5 is decided ((a) now, (c) in phase 3), so L303 waits on nothing. The separate Azure fix was dropped: an earlier platform PR already fixed that issue (5.2, 5.3).
- **Runner pull requests are not linted before they open.** R01's pull request failed `lint` on two biome format errors: the runner runs only npm commands, and the runner image has no biome (F35). HS08 and S015 close the gap in phase R; until then a person formats a runner pull request that fails `lint`, and the reviewer re-checks the final commit (5.1).
- **Cost.** The SF PRD planned about USD 350 for phases 1 to 7; with phases 0 and R the SF track is USD 420 (F34) (7).

### 3.4 Exit

plan_ok. Every unit that depends on an open question names it under Waits and is cut only after HS02 records the answer. The first cut waits on none, except the units marked 19b and 21d: SF phases 0 and R, SF phase 1 through S114, and lane phase 0. Where HS02 records an answer that no unit here covers, the plan is revised by a docs pull request before that phase is cut. For example, if 15a or 15d is declined, SF decisions 9 and 10 stand, and phase 6 needs `## DEPS` and per-repository merge-slot units that this plan does not have.

(2026-12-07) HS02 recorded every answer at its recommended pick, which the units here already cover, so no unit waits on the second batch and none is added for it. The units that applied only if a question was declined are dropped or deferred, each with its reason in its definition of done: S403, S405 and S406 (16), S606 (15b), and S501 to S503 (15c). S608 takes S606's dependency, S114. The GATE answer adds wave 0 card R15 after R11; R13 and R14 wait for it, and S123 and L012 take it as a dependency because they edit `reviews.js` after it (4.4). Still waiting: S117 on the Azure track's rule for chart defaults, L224 on the owner's yes on the second tenant, and the INST and HOLD units.

## 4. Target design

Abbreviations in this section are those of 5.1: `CA/` is `services/control-api/`, `RN/` is `services/runner/`, `HC/` is `charts/axle-hub/`, HR marks a hub topology file, whose card must already be on Human Review to dispatch, and HAA is the hub-admin assistant.

### 4.1 What changes

- **SF, on the hub.** Each feature sits behind a default-off key. The proposed keys are `softwareFactory.enabled`, `evidenceLog`, `evalGate`, `signals`, `contracts` and `readyQueue` or a reclaim key, plus `remediation` and `runners.maxActiveCoding`. Every run's evidence lands in the append-only audit stream (F11). Report-only commit statuses never block a merge. A key is switched on only after a hub-route proof and a tenant-route proof (decision 27), and its chart default moves only after a clean 7-day soak.
- **The lane, on the spokes.**
  1. A user asks in chat.
  2. The builder seat writes a build card with intake fields and acceptance lines on the standing Builds board, and dispatches it on the tenant route with the card reference only.
  3. The runner opens a pull request on the tenant content repository.
  4. The reviewer seat, on another model family, decides. A routine pull request leaves draft once green (D5, L012) and auto-merges by a per-tenant rule (L204, question 13).
  5. The requester accepts by chat reply, recorded as unverified (D6, L004), and later bound to the commit (L303).
  6. The run ledger reports cost per accepted build (L217, L305).
- **Azure.** The same controls go to the Azure sandbox installation first, then to the customer installation. Each control goes there only after its soak on this hub.

```mermaid
flowchart LR
  W0["Wave 0: R01-R15, R20, R21, R30-R32"] --> SF0["SF 0: to-tickets on the hub seats"]
  W0 --> SFR["SF R: phase R remainder"]
  SFR --> SF1["SF 1: evidence, run ledger"]
  SF1 --> SF2["SF 2: eval gate"]
  SF1 --> SF3["SF 3: playbooks"]
  SF1 --> SF4["SF 4: signals"]
  SF3 --> SF5["SF 5: contracts"]
  SF1 --> SF6["SF 6: dedupe, heartbeat, frontier"]
  SF6 --> SF7["SF 7: remediation"]
  W0 --> L0["Lane 0: setup and proof"]
  L0 --> L1["Lane 1: first slice"]
  L1 --> L2["Lane 2: defaults, second tenant"]
  L1 --> L3["Lane 3: see it and accept it"]
  L2 --> L4["Lane 4: site and automations"]
  L3 --> L4
  SF1 --> AZ["Azure: sandbox, then customer"]
  L2 --> AZ
```

### 4.2 Enablement sequence for SF keys

Each SF key takes these steps (decision 27, PRD 8), each its own pull request or run:

1. Code with the key off, through the governed route; a test shows off changes nothing.
2. Chart key: HC values (false), schema, Control API Deployment, chart test. Core.
3. Pin, key off: fleet pin files on HR (F17); CI asserts the images; a hub run as before.
4. Enable: fleet `hub/values.yaml` key true, rollback named; the sync starts the soak.
5. Proofs: a hub route (main dispatches a card) and a tenant route of the operator's own tenant (as R31), each reading the phase counter. A failure the key caused gets the rollback first.
6. Soak 7 days on the phase counters of the hub and the three running spokes; by date range once S121 and 21d allow. A rollback restarts it.
7. Chart default true, later keys false; after 21d and the Azure track's chart-default rule.

| Key | Code, key off | Chart key to soak | Soak counters | Default |
|-|-|-|-|-|
| `runners.maxActiveCoding` | S012 | S012, S013 | capRefused | none (hub value) |
| `enabled`, `evidenceLog` | S101, S103, S104, S107; ledger S121, S123 | S108, S110-S112, HS03, S114; S128 | evidenceRecorded, evidenceMissing | S117 |
| `evalGate` | S202, S205, S207, S208 | S209 | evalRuns, evalRegressionFlagged, evalBudgetStopped | S209 |
| playbook switch (20) | S301-S304 | S305 | failing test first on S304 tasks | S305 |
| `signals` | S401; S403, S405, S406 if kept | S404 | signalsAccepted, signalsDropped | S404 |
| `contracts` | S501, S502 | S503 | contractChecked, contractRefused | S503 |
| `readyQueue` or reclaim key | S602, S603, S606 | S608 | readyServed, cycleRefused, claimReclaimed | S608 |
| `remediation` | S701 | S703 | the counter 17 names | S703 |

The `sf eval` checks (S207, S208) are not keys: report-only for at least 14 days (N3), until a person makes them required (PRD 3).

### 4.3 Lane rollout shape

1. **Pack release.** A merged packs PR publishes signed packs and regenerates those extending spoke-base, which has no fleet pin of its own.
2. **Canary spoke** first: a person decides the pin in the window (Monday to Thursday, 08:00 to 11:00 Central), named watcher, no agent turn; 240-minute soak; verify-turn. Gateway, sidecar and chart changes also wait a business morning; Pulse images land here first (CS 1, 4).
3. **Pin per running spoke** in roster order: OP (L010), then the third running spoke on the owner's yes (L088). Paused spokes catch up when resumed.
4. **Opt-in per tenant** in fleet hub values (core; the assistant is human of record, D4): OP first (L016, L017, L223), then the Q16 tenant (L224, L225).

Hub changes are hub-wide, outside the canary rule; each flag gets a hub-route and a tenant-route proof (PSF decision 27).

The first canary window after this plan is Monday 2026-12-07.

### 4.4 Shared files and the cut rule

Two cards must not own the same path (to-tickets). As wave 0 chains R04 to R11 on `reviews.js`, each list is in dependency order. Cut rule: where phases may run alongside, the unit cut second takes the first as a dependency. Fleet pins go one at a time, never during a hub agent turn. The cut checks this: before a card is posted, its owns are compared with every open card's owns, and on an overlap the new card takes the open card in depends_on. Units of one track that share a file already carry the edge in the units file; across tracks and across phases that run alongside, the cut adds it.

- `CA/src/runners.js`: R20, R21, S012, S107, S121, S123, S602. `CA/src/reviews.js`: R04 to R11, R15, S123, S303.
- `CA/src/repos.js`, `github.js` and `independent-review.js`: the wave 0 cards that own them, through R11, then R15 (added 2026-12-07).
- `CA/src/runner-audit.js`: R20, S103, S123. `run-evidence.js`: S103, S123. `reporting.js`: R21, S010. `runner-metrics.js` +test: S010, S104.
- `CA/src/config.js`: S012, S104, S602. `server.js`: S104, S401. `CA/openapi.yaml`: S107, S205. `app.js`: S121, S205; S403 by cut rule.
- `CA/src/sf-counters.js`: S104; then S205, S401, S501, S602, S606 and S701 by cut rule.
- `CA/src/sweep.js` +test: S601, S701. `RN/src/llm.mjs` +test: S011, S301. `RN/src/runner.mjs`: S015, S101, S603.
- `docs/runbooks/axle-mcp-hub-runners.md`: R13, S109. `docs/plan/agent-runner-work-topology-plan.md`: S126, S605.
- HC chart files: S012, S108; then S117 and the chart steps of the six sequences by cut rule.
- Fleet pin files and `hub/values.yaml`: wave 0 pins R07 and R14, then S013, S110, S111; then HS04, S128 and the sequences by cut rule.
- Lane units on the same files, in the same order rule: `reviews.js`, `runners.js` and `server.js` take R11, R15 and R21, then L012, then L202 to L207. `values.schema.json` takes L011, then L204. `app.js` and `openapi.yaml` take L207, L217, L303 and L305. `card-dispatch.js` is owned by L304 and S501: whichever is cut second depends on the first. `runner-metrics.js` takes L305 after S010 and S104. Fleet `hub/values.yaml` takes L016, L017, HL04, L222 to L224, L307, L402 and L408 between the SF pins, and each chart pin goes before any new key. The `services/control-api/src/**` owns of L203, L217, L219, L220, L303 and L401 name their files when the card is cut.

## 5. Work breakdown

Ids: S and HS for SF, L and HL for the lane, AZ and HA for Azure. R ids are the wave 0 cards on the board. An id that starts with H is a person step. Each unit becomes one card in the dispatch format (BRIEF with a Source line, SCOPE, VERIFY, BUDGET) when it is cut. P4 (`to-tickets`) cuts the cards from the units file once SF phase 0 has put that skill on the hub seats. Cut first: SF phases 0 and R, SF phase 1 through S114, and lane phase 0.

Spoke check. A unit that changes a pack, a spoke pin or a route a spoke calls carries its spoke check in its definition of done: a verify-turn on the canary, then on OP, in L008, L010, L088, L222, L307 and L408, and on the sandbox in HA03 and HA09. A Control API or chart unit is hub-wide. Its spoke check is the tenant-route proof of its key (4.2, step 5); until its key is on, it is "none: hub-wide, key off".

### 5.1 Software Factory module (hub)

This section plans the SF module on this hub from the SF PRD v0.5 (`docs/prd/software-factory-module-prd.md`, accepted 2026-12-04, recorded in the decisions PR) and decisions 22 to 47. Wave 0 cards (R01-R15, R20, R21, R30-R32) are not repeated. No SF code exists yet; everything below is planned. The units file has each unit's full definition of done.

Legend: `CA/` is `services/control-api/`, `RN/` `services/runner/`, `HC/` `charts/axle-hub/`; owns without a prefix are in axle; packs is agent-packs. Owner: R runner, HP hub persona, P person, HAA hub-admin assistant, owner the platform owner. Owns are in the runner path policy unless marked; HR marks hub topology files (Human Review). A dash means none. A sequence unit (S209, S305, S404, S503, S608, S703) is cut into its 4.2 steps when its phase starts. Waits lists PRD 10.1 questions. Source gives F facts (2.1), PRD sections and decisions.

Rules:

- Cut a unit that waits on a question after HS02 records the answer; a dropped unit's dependents take its dependencies.
- Phase 0 waits for R32 as well as R07: SF question 19a (decision 23) says no other SF phase starts before the hub usage read-back. Every code unit of phases 1 to 7 depends on phase R through its chain, except S601, which decision 43 (question 21a) ships now as its own small fix.
- Keys default false; rollback is false; written records stay (F11).
- Report-only SF statuses post success with the outcome in the text, never failure or pending: after R02 a failing optional check blocks a governed merge (F18, F19).
- A person marks code pull requests ready (F15). The HAA is human of record for core and path-policy merges only if it did not write the change and the reviewer approved the head (decision 24, F25).
- Class is the highest class of the files (F24). All owns are inside the axle runner path policy of the live hub values except S202 and S304; HS04 changes the policy first.

#### SF phases

| Phase | Goal | Flags | Entry gate | Exit gate |
|-|-|-|-|-|
| 0 | Seats that cut cards can load `to-tickets` | none | R07 and R32 | S002 |
| R | Phase R items outside wave 0 (PRD 8.1) | `runners.maxActiveCoding` (proposed) | R07; R14 before the pin | S013 proofs; S014 figure |
| 1 | Evidence log and run ledger (19b) | `softwareFactory.enabled`, `softwareFactory.evidenceLog` | R32 (19a); S013 | S114; S128; S117 when the Azure track's rule allows |
| 2 | Blind eval gate on `tools/runner-eval` (14a) | `softwareFactory.evalGate` | S114; HS04 | S209; report-only ends on 14b's rule |
| 3 | Playbooks in the brief and `AGENTS.md`; rubric (20) | the playbook switch (20) | S114 (20: phase 3 before phase 2) | S305 |
| 4 | Signals the hub holds (16) | `softwareFactory.signals`; no gateway key (16 drops the emitter) | S114; alongside 2 and 3 (PRD 8) | S404 |
| 5 | `## CONTRACT`, deferred for hub work (15c) | `softwareFactory.contracts`, not enabled | not cut | not cut |
| 6 | Sweep dedupe, heartbeat (21a, 21b); frontier to work-topology (15b) | the reclaim switch (21b) | S601: R07. S602: S123 | S608 |
| 7 | Lessons for failed runs the sweep misses (17) | `softwareFactory.remediation` | S114, S601, HS06 | S703 |

#### SF phase 0 units

| Id | Unit | Owner | Depends on | Done when | Owns; policy | Class | Flag | Waits | USD / h | Source |
|-|-|-|-|-|-|-|-|-|-|-|
| S190 | `to-tickets` on main and engineering | R | R07, R32 | `to-tickets` in both seat lists; pack above 0.3.91; governed merge | packs: hub/defaults/agents.local.json5, hub/pack.yaml | b | - | - | 3 / 0.5 | F22 |
| HS01 | Build the hub pack release | P (HAA) | S190 | Catalog lists pack `hub` at the S190 version | - | n/a | - | - | 0 / 0.25 | F22; F23 |
| S002 | Pin the hub agents to it | R; HAA merges, no turn active | HS01 | New pack Healthy in fleet status; main names `to-tickets` in chat | fleet: hub/agents-values.yaml (not topology) | b | - | - | 3 / 0.5 | F23 |

#### SF phase R remainder units

| Id | Unit | Owner | Depends on | Done when | Owns; policy | Class | Flag | Waits | USD / h | Source |
|-|-|-|-|-|-|-|-|-|-|-|
| S010 | Fixed failure reasons | R | R07, R21 | Each recorded cause maps to one listed reason and to blocked or failed | CA reporting.js, runner-metrics.js +tests | b | - | - | 5 / 0.5 | PRD 8.1; F13 |
| S011 | Spend unknown on subscription runs | R | R07 | Coding-alias runs print `Spend: unknown`; metered runs keep USD | RN llm.mjs +test | a | - | - | 5 / 0.5 | F14 |
| S012 | Cap on concurrent coding runs | R | R07, R21 | Unset: no change. At N: run N+1 gets 429 and an audit event, no Job | CA config.js, runners.js, test; HC values, schema, Deployment, test | core | `maxActiveCoding` (proposed) | - | 5 / 1 | PRD 8.1; F4; F31 |
| S013 | Pin phase R, set the cap | R; HAA merges | S010, S011, S012, R14, S015 | CI green; spend unknown; listed reasons; hub and tenant runs pass under the cap | fleet pin files; HR | core | cap value | - | 3 / 1 | F27; R14 |
| S014 | One metered control run | HP (main); HAA reads spend | R32 | A run on a named metered tier succeeds; USD above 0; figures beside R32 | - | n/a | - | - | 8 / 0.5 | decision 23; F20 |
| HS08 | Runner image carries the pinned biome | P (HAA writes; reviewer approves) | R07 | The tools stage fetches the biome release `ci/lint-tools.sh` pins, checks its sha256 as it does for gh, and `biome --version` in the built image prints that version | `RN/Dockerfile` (outside the runner policy) | a | - | - | 0 / 0.5 | F35 |
| S015 | Runner formats its changed files before it pushes | R | HS08 | When the repository has a biome configuration, the runner runs `biome check --write` with it on the changed files biome handles (not deleted ones) before VERIFY, so the checks and the final head see the formatted tree, and fails the run on any biome error left. Tests: a wrongly wrapped call is reformatted; a lint error fails the run; a repository with no configuration and a docs-only change are untouched; formatting runs before VERIFY. The guarantee is the final head; checkpoint commits may stay unformatted. With no biome in the image, as today | RN runner.mjs, new format-changed.mjs +test | a | - | - | 5 / 0.5 | F35 |

#### SF phase 1 units

| Id | Unit | Owner | Depends on | Done when | Owns; policy | Class | Flag | Waits | USD / h | Source |
|-|-|-|-|-|-|-|-|-|-|-|
| S101 | Runner: outcome per VERIFY line | R | R07, R32, S015 | Outcome per line; at most 50 lines, 4 KiB, no text; sent with every result | RN verify-commands.mjs +test, new verify-evidence.mjs +test, runner.mjs | a | - | - | 5 / 0.5 | F5; F6 |
| S103 | Evidence module, record fold | R | R07, R20, R32 | Validator never throws; `assembleRunRecord` folds `verify`; no token, key or brief | CA new run-evidence.js +test, runner-audit.js +test | b | - | - | 5 / 0.5 | N2 |
| S104 | Parse SF keys; counter table | R | R07, R32, S010, S012 | Seven keys false unless `true`; phases also need `enabled`; counters at 0 | CA config.js, server.js, new sf-counters.js, runner-metrics.js +tests | b | `enabled`, `evidenceLog` | - | 5 / 0.5 | PRD 3, 8; F3 |
| S107 | Record evidence; `sf/evidence` | R | S103, S104, S012, R21, R08 | On: an evidence or missing event per run, `sf/evidence` as success. Off: as today | CA runners.js, openapi.yaml, new sf-evidence-status.js, two new tests | b | both | - | 5 / 0.5 | F7-F9; F18 |
| S108 | Chart: the two phase 1 keys | R | S104, S012 | Keys default false; schema and Deployment carry them; chart test green | HC values, schema, CA Deployment, new test_software_factory.sh | core | both | - | 5 / 0.5 | F2 |
| S109 | Runbook for phase 1 | R | S107, S108, R13 | A row per key with rollback; names field, events, counters, status, `?run=` | docs/runbooks/axle-mcp-hub-runners.md | a | docs | - | 3 / 0.25 | R13; PRD 8 |
| S110 | Pin phase 1, keys off | R; HAA merges | S101, S103, S104, S107, S108, S013 | CI green; images carry S101-S108; no SF key; counters 0; a hub run as before | fleet pin files; HR | core | off | - | 3 / 0.5 | F27 |
| S111 | Enable phase 1 on the hub | R; HAA merges | S110, S109 | Both keys true, rollback named; CI asserts them; sync starts the soak | fleet hub/values.yaml, CI test; HR | core | on | - | 3 / 0.5 | PRD 8 |
| S112 | Hub-route proof | HP (main) | S111 | `?run=` shows outcomes and head sha; `evidenceRecorded` +1; `sf/evidence` on head | - | n/a | on | - | 5 / 0.5 | decision 27 |
| HS03 | Tenant-route proof, own tenant | P (HAA, as R31) | S111, R31 | Tenant `?run=` shows outcomes; `evidenceRecorded` at least 1; no failure from the keys | - | n/a | on | - | 5 / 0.5 | decision 27; R31 |
| S114 | Seven-day soak | HP (daily read) | S112, HS03 | `evidenceRecorded` above 0; each miss explained; no result failed on `verify`; no reset | - | n/a | on | - | 0 / 1 | PRD 8 |
| S117 | Phase 1 chart defaults to true | R | S114, S128 | Both defaults true, later keys false, chart test asserts it | HC values.yaml, test_software_factory.sh | b | default on | Azure rule | 5 / 0.5 | 21d |
| S121 | Date range on counts and reports | R | S107, HS02 | `from` and `to` on counts and both reports; without them, as today | CA audit.js +test, app.js, runners.js, new test | b | - | - | 5 / 0.5 | F10 |
| S123 | Run ledger fields | R | S121, R11, R15 | Elapsed time; USD only if metered (unknown never 0); preview pushes; check results at ready | CA run-evidence.js, runner-audit.js, runners.js, reviews.js, new test | b | `evidenceLog` | - | 5 / 0.5 | PRD 8.1 |
| S126 | Ledger as work-topology unit 14 store | R | HS02, R07 | Unit 14 names the ledger as its store, or says why not | docs/plan/agent-runner-work-topology-plan.md | a | - | - | 3 / 0.25 | F31 |
| S128 | Pin the ledger, repeat both proofs | R; HAA merges; proofs as S112, HS03 | S121, S123, S114 | Both proofs read the ledger fields; a date-range query works; skipped if it rides S110 | fleet pin files; HR | core | on | - | 13 / 1.5 | PRD 8.1; decision 27 |

#### SF phase 2 units

| Id | Unit | Owner | Depends on | Done when | Owns; policy | Class | Flag | Waits | USD / h | Source |
|-|-|-|-|-|-|-|-|-|-|-|
| HS04 | Policy: add `tools/runner-eval/**` | P (core change) | HS02, S111 | The axle policy lists it; owns check passes for S202, S304 | fleet hub/values.yaml; HR | core | - | - | 0 / 0.5 | F16 |
| S202 | runner-eval: paired blind compare | R | HS04 | Random labels, N repeats; identical arms pass; a degraded arm is flagged | tools/runner-eval/ code, test, README; outside until HS04 | a | - | - | 5 / 0.5 | F5; F21 |
| S203 | A/A noise floor | HP (engineering) | S202, R32 | Status note: pass rate, tokens, requests per arm; false-flag rate; 18 runs | docs/status/sf-eval-noise-floor.md | a | - | - | 21 / 1 | F21 |
| HS05 | Set threshold and caps | P (owner) | S203 | Threshold and both caps recorded in units the path can measure | - | n/a | - | - | 0 / 0.5 | 14b, 14c |
| S205 | Eval record and counters | R | S114, S202, S121 | Append-only eval record; three counters; off changes nothing; no token or brief | CA new sf-eval.js +test, app.js, openapi.yaml, sf-counters.js | b | `evalGate` | - | 5 / 0.5 | PRD 8 |
| S207 | axle: report-only `sf eval` check | R | S205, HS05 | One result naming the eval run; never failure while report-only; person marks ready | new .github/workflows/sf-eval.yml | core | report-only | - | 5 / 0.5 | PRD 3, N1; F15 |
| S208 | packs: the same check | R | S207 | One result naming the eval run; never failure while report-only | packs: new .github/workflows/sf-eval.yml | core | report-only | - | 5 / 0.5 | PRD 3 |
| S209 | Enable `evalGate` | R, HP, P | S205, S207, S208, HS05 | Section 4.2; report-only ends on 14b's rule, not before 14 days (N3) | HC chart files; fleet pin files; HR | core | `evalGate` | - | 26 / 3 | PRD 8; decision 27 |

#### SF phase 3 units

| Id | Unit | Owner | Depends on | Done when | Owns; policy | Class | Flag | Waits | USD / h | Source |
|-|-|-|-|-|-|-|-|-|-|-|
| S301 | Playbook block in the brief | R | S114 | Bounded block when the switch is on; size limit holds; tests pass | RN llm.mjs +test | a | switch (20) | - | 5 / 0.5 | PRD 3 |
| S302 | `AGENTS.md` playbooks | R | S114 | Four playbooks beside Bug fix and Refactor | AGENTS.md | b | - | - | 3 / 0.25 | F32 |
| S303 | Reviewer rubric | R | S114, R11, S123 | `SYSTEM_PROMPT` names three checks; a test asserts it | CA reviews.js +test | b | - | - | 5 / 0.5 | F30 |
| S304 | Five failing-test-first tasks | R | S301, HS04 | Each run's first commit adds a test that fails on the base | `tools/runner-eval/tasks/**`; outside until HS04 | a | - | - | 30 / 1 | PRD 8 |
| S305 | Enable phase 3 | R, HP, P | S301, S302, S303, S304 | Section 4.2; both proofs write a failing test first; pack text to the canary first | HC chart files; fleet pin files; HR | core | switch (20) | - | 26 / 3 | PRD 8.1 |

#### SF phase 4 units

| Id | Unit | Owner | Depends on | Done when | Owns; policy | Class | Flag | Waits | USD / h | Source |
|-|-|-|-|-|-|-|-|-|-|-|
| S401 | Signal record from hub state | R | S114 | Repeats fold into one counted event; other fields dropped and counted | CA new sf-signals.js +test, server.js, sf-counters.js | b | `signals` | - | 10 / 1 | PRD 8.1 |
| S403 | Spoke signal intake (if 16 keeps the emitter) | R | S401, S121 | Dropped 2026-12-07 (SF decision 35, question 16). Allowlisted fields only; message text dropped and counted; 10 repeats, one counted event | CA app.js, sf-signals.js, new test | b | `signals` | - | 5 / 0.5 | PRD 3 |
| S405 | Gateway emitter (if kept) | R | S403 | Dropped 2026-12-07 (SF decision 35, question 16). Off: gateway unchanged. On: fingerprints and counts only; no new secret | `services/gateway-image/patches/**` (a new patch; the cut names it) and its test | b | `sfSignals` | - | 5 / 0.5 | PRD 3 |
| S406 | Spoke chart value (if kept) | R | S405 | Dropped 2026-12-07 (SF decision 35, question 16). Schema accepts the key, default false; rendered; chart test | `charts/axle-spoke/**` | a | `sfSignals` | - | 5 / 0.5 | F2 |
| S404 | Enable `signals` | R, HP, P | S401 | Section 4.2; each proof reads a counted signal; a kept emitter adds S406 | HC chart files; fleet pin files; HR | core | `signals` | - | 26 / 3 | PRD 8; decision 27 |

#### SF phase 5 units

| Id | Unit | Owner | Depends on | Done when | Owns; policy | Class | Flag | Waits | USD / h | Source |
|-|-|-|-|-|-|-|-|-|-|-|
| S501 | `## CONTRACT` section | R | S305 | Deferred 2026-12-07 (SF decision 33, question 15c). Two headings refused; a fenced one is text; a small card needs none | CA card-dispatch.js +test, sf-counters.js | b | `contracts` | - | 5 / 0.5 | PRD 8 |
| S502 | A child contract only narrows | R | S501 | Deferred 2026-12-07 (SF decision 33, question 15c). A widening child is refused; a narrowing child is accepted | CA new contract-scope.js +test | b | `contracts` | - | 5 / 0.5 | PRD R5 |
| S503 | Enable `contracts` | R, HP, P | S501, S502 | Deferred 2026-12-07 (SF decision 33, question 15c). Section 4.2 | HC chart files; fleet pin files; HR | core | `contracts` | - | 26 / 3 | PRD 8; decision 27 |

#### SF phase 6 units

| Id | Unit | Owner | Depends on | Done when | Owns; policy | Class | Flag | Waits | USD / h | Source |
|-|-|-|-|-|-|-|-|-|-|-|
| S601 | Sweep comment dedupe | R | R07 | One comment per rule per unchanged card across sweeps; a fixture shows it | CA sweep.js +test | b | - | - | 5 / 0.5 | F29 |
| S602 | Heartbeat column and reclaim | R | S123 | Column added idempotently; stale row reclaimed, fresh row kept; counted | CA schema.sql, runners.js, config.js, sf-counters.js, new test | b | reclaim switch | - | 5 / 0.5 | F11 |
| S603 | Runner heartbeat | R | S602, S101 | Heartbeat at a fixed interval, stops at exit; fake-clock test | RN runner.mjs, new heartbeat.mjs +test | a | - | - | 5 / 0.5 | F6 |
| S605 | Frontier work to the work-topology plan | R | HS02, S126, R07 | That plan names its units for frontier, overlap and lease | docs/plan/agent-runner-work-topology-plan.md | a | - | - | 3 / 0.25 | F31 |
| S606 | Ready frontier, only if 15b keeps it | R | S114 | Dropped 2026-12-07 (SF decision 32, question 15b). Frontier matches a fixture graph; a cycle is refused | CA new ready-frontier.js +test, sf-counters.js | b | `readyQueue` | - | 10 / 1 | PRD 8 |
| S608 | Enable the phase 6 keys | R, HP, P | S603, S114 | Section 4.2 per key left after 15b, 21b; reclaim proof frees a stopped lease | HC chart files; fleet pin files; HR | core | phase 6 keys | - | 26 / 3 | PRD 8; decision 27 |

#### SF phase 7 units

| Id | Unit | Owner | Depends on | Done when | Owns; policy | Class | Flag | Waits | USD / h | Source |
|-|-|-|-|-|-|-|-|-|-|-|
| HS06 | Distiller leaves dry run | P (owner) | - | The cron is no longer a dry run; one of its proposals merged | - | n/a | - | - | 0 / 0.5 | F33 |
| S701 | Lessons for missed failed runs | R | S114, HS06, S601 | One lesson per missed failure; repeats touch it; no card or run | CA sweep.js +test, sf-counters.js | b | `remediation` | - | 5 / 0.5 | F29 |
| S703 | Enable `remediation` | R, HP, P | S701 | Section 4.2 | HC chart files; fleet pin files; HR | core | `remediation` | - | 26 / 3 | PRD 8; decision 27 |

#### SF units across phases

| Id | Unit | Owner | Depends on | Done when | Owns; policy | Class | Flag | Waits | USD / h | Source |
|-|-|-|-|-|-|-|-|-|-|-|
| HS02 | Answer the second question batch (both PRDs) | P (owner; HAA records) | - | Done 2026-12-07: every question answered at its recommended pick (SF decisions 28 to 46; lane PRD 10); GATE yes (SF decision 47) | docs/prd/software-factory-module-prd.md, docs/prd/spoke-build-lane-prd.md | a | - | - | 0 / 1 | SF PRD 10.1, 10.2; lane PRD 10 |
| HS07 | Bring `docs/architecture/secure-software-factory.md` in line with R13 | P (HAA writes; reviewer approves) | R13 | Its passages on the F1 flag match the wording R13 puts in `docs/runbooks/hub-agents.md`; a routine docs merge | docs/architecture/secure-software-factory.md; outside the runner policy | a | - | - | 0 / 0.5 | SSF-F1-GATE record |

Optional, not carded: R22. The runner's proxy would return real usage to the coder, and the pull request body would gain a usage line (`services/runner`, class a). Cut it only if R20 and R21 leave the usage record without figures the runner itself could report.

### 5.2 Spoke build lane

Conventions for 5.2 and 5.3:

- Names: axle `brightwire-ai/axle`, packs `your-org/packs-repo`, fleet `your-org/fleet-repo`. OP is the operator's own tenant, CANARY the canary spoke, SBX the Azure sandbox tenant, SLUG another spoke, LANE the lane skill. "Assistant" is the hub-admin assistant.
- Paths: `cap/` is `services/control-api/`, `chart/` is `charts/axle-hub/`, `sb/` is `spoke-base/`. "regen" is `*/pack.yaml`, `departments/*/pack.yaml`, `tenants/*/pack.yaml`. A bare file name shares the folder of the path before it.
- Sources in axle `docs/prd/`: PL `spoke-build-lane-prd.md` v0.2 ("8 ph0 (d)": section 8, phase 0, item d; Qn: question n), PSF `software-factory-module-prd.md`, PSSF `secure-software-factory-prd.md`, PRQ `openclaw-runner-quality-prd.md`, PAZ `azure-enterprise-deployment-prd.md`. CS is `docs/operations/canary-spoke.md`; WT5, WT7 are units of `docs/plan/agent-runner-work-topology-plan.md`.
- Owns check: owns checker on fleet `runners.repoPolicies` (hub-agent); tenant-route units on OP's `tenantContentRepos` entry (`ownsOutsidePolicy`). "in": nothing outside.
- Merge class: `classOf` (`cap/src/mergeclasses.js`) on fleet `policies/merge-classes.yaml`; "green": tenant routine path; "a (pack)": the spoke-pack-pin lift.
- Estimate (USD, hours): a runner unit is one PR with a USD 5 card cap, dollars unknown on the subscription path (D2); PL 9 plans about USD 26 all in and 1 hour of review each.
- Waits on: open questions. INST: which installation of the two-installation customer is authoritative. HOLD: the owner's hold on its Azure cutover.

Chat request to merged change via the hub's coding runner. First tenant: OP (D3). Coding turns use the hub's subscription sign-ins: requests and tokens, cost unknown (D2). Acceptance is a chat reply; Quick builds use a standing Builds board (D6).

| Phase | Goal | Entry gate | Exit gate |
|---|---|---|---|
| 0 Setup and proof | Cards run on OP's tenant route; dashboards path, D5, reviewer family, kiosk header, Builds board | R07 (merge gate first, D4) | L027: predicates (a) to (i) |
| 1 First slice | Three Quick builds, a full-loop comparison, a planted failure | L027 | L108: Quick cheaper, or cause and fix named |
| 2 Lane defaults and pack content | Independent approve, per-tenant auto-merge, template checks, shared skill, ledger fields, second tenant | L108; Q4a, Q4b, Q13, Q15, Q16 and SF 19b answered 2026-12-07 | L226 |
| 3 See it and accept it | Tenant render, PR preview, acceptance record, card check | L108, beside phase 2; Q6 | L307 |
| 4 Site and automations | Site builds in the ledger, publish gate per tenant, automation rules | L226 and L307; Q4c and Q12 (PL 3.3) | L408 |

Named only: phase 5, app bundles (Q2b); phase 6, operate and evaluate (Q10, Q14, SF 14a); an apps module (Q1); a per-dataset audience after phase 3 (Q8). Those questions were answered on 2026-12-07 (lane PRD section 10). The phases stay named only, and a docs pull request revises this plan before any of them is cut.

#### Lane phase 0 units

| Id | Unit | Owner | Depends on | Definition of done | Owns and policy check result | Merge class | Waits on | Estimate (USD, hours) | Source |
|---|---|---|---|---|---|---|---|---|---|
| HL01 | Builder seat, Builds board project, EPIC human, reviewer pin method | person (operator) | - | Card names each; the pin method is a direct third-family pin or the sidecar exemption (L028) | n/a | n/a | - | 0; 0.5 | PL 8 ph0 (e)(h), Q9 |
| HL02 | Label the card-only dispatch packs PR fixture-removal-approved and merge it | person (owner: label, re-run the checks, merge) | L002, R07 | Label added and the evaluator guard green; squash-merged by the owner after R07 (D4), because the assistant wrote every commit | n/a | core | - | 0; 0.5 | card-only dispatch packs PR; PL 10.1 #18 |
| L002 | Bring the card-only dispatch packs PR up to main and renumber it | assistant | - | Done 2026-12-06: main merged in (3b7cb22), packs regenerated (53c08e1); spoke-base 0.4.103 and coder-dispatch 1.6.0 keep the 1.5.0 gates; contract test 79 of 79 and all 18 packs green | sb/**, regen, .github/workflows/ci.yml, tests/**: in | core | - | 0; 1 | card-only dispatch and coder-dispatch 1.5.0 packs PRs; PL 8 ph0 (c) |
| L004 | human-gate excepts a Quick build's acceptance (D6) | runner | HL02 | A chat reply accepts a Quick build, recorded unverified, gating no merge; case chat-feedback still passes | sb/skills/human-gate/**, sb/fixtures/human-gate.eval.yaml, regen: in | b | - | 5; 1 | PL Q5; human-gate 1.2.0 |
| L005 | OP pack: builder seat and reviewer seed chain | runner | HL01, HL02 | Builder seat named; the reviewer seed no longer starts with the coder's families; validate green | tenants/OP/pack.yaml, tenants/OP/defaults/agents.local.json5: in | b | - | 5; 1 | PL 8 ph0 (e) |
| L028 | Sidecar keeps the reviewer's pack chain (if HL01 picks it) | runner | HL01, R07 | Reviewer chain kept as packed; planning seats still reordered; tests | services/sidecar/src/modelchain.js, services/sidecar/test/modelchain.test.js: in | a | - | 5; 1 | axle modelchain.js |
| L006 | OP pack: draft lane skill | runner | L005 | Intake fields, acceptance lines, stop rule, card record (PL F9, PL F12); a fixture yields an PL F2 card | tenants/OP/skills/LANE/**, tenants/OP/fixtures/LANE.eval.yaml, tenants/OP/pack.yaml: in | b | - | 5; 1 | PL 8 ph0 (i) |
| L008 | Canary pin: regenerated pack (and L028 sidecar if built) | hub persona + person | HL02, L004 | Pack lines only; window, watcher, no agent turn; verify-turn; 240 min soak (sidecar: plus next morning) | fleet spokes/CANARY/values.yaml: in | a (pack); b (sidecar) | - | 1; 1 + soak | CS 4; fleet roster |
| L010 | OP pin; reviewer live chain | hub persona + person | L008 | verify-turn passes; repeats if L005, L006 or L028 land later; the reviewer's live chain starts outside the coder's families (e) | fleet spokes/OP/values.yaml: in | a (pack); b (sidecar) | - | 1; 1 | PL 8 ph0 (e) |
| L088 | Third running spoke: pack and Pulse pins | hub persona + person | L010, L019 | No agent turn; verify-turn passes; pack 18 versions behind, diff read first | fleet spokes/SLUG/values.yaml, pulse-values.yaml: in | a (pack); b (Pulse) | owner's yes | 1; 1 | fleet roster, delegation |
| L011 | Hub chart schema admits sourcePaths and the D5 key | runner | R07 | Tenant entry takes both; other keys refused; test_spoke_wiki.sh renders them | chart/values.schema.json, chart/tests/test_spoke_wiki.sh: in | b | - | 5; 1 | PL 8 ph0 (d) |
| L012 | D5: mark a routine tenant PR ready once green | runner | R07, R11, R15, R21 | Key on, routine paths, green: marked ready once, audit event; else stays draft; tests | cap/src/reviews.js, runners.js, server.js, cap/test/tenant_routine_ready.test.js: in | b | - | 5; 1 | PL Q11 |
| L016 | Pin chart and image; dashboards/** and sourcePaths for OP | hub persona; assistant merges | L011, L012, R14 | Synced; OP's entry adds dashboards/**; sourcePaths: site/**, .github/CODEOWNERS, dashboards/** (replaces the default) | fleet versions.yaml, hub/values.yaml, bootstrap/values/*.yaml: in | core | - | 1; 1 | PL 8 ph0 (d) |
| L017 | D5 key on for OP; proof (f) | hub persona; assistant merges | L016 | Key on OP only; a routine OP PR leaves draft once green and the reviewer seat decides | fleet hub/values.yaml: in | core | - | 1; 1 | PL Q11, 8 ph0 (f) |
| L018 | Standing Builds board on OP | spoke persona | HL01 | Template board: seven lists, labels, EPIC with the human, refused label; next sweep reads it unskipped (h) | n/a | n/a | - | 1; 0.5 | PL 8 ph0 (h); sweep.js |
| L019 | Pulse image with kiosk sandbox header: canary, then OP | hub persona + person | - | Canary in window, 240 min soak, then OP; kiosk responses carry the sandbox header (g) | fleet spokes/CANARY/pulse-values.yaml, spokes/OP/pulse-values.yaml: in | b | - | 1; 1 + soak | kiosk sandbox header PR; CS 1 |
| L027 | Phase 0 proofs and exit | hub persona + person | R31, R32, L006, L010, L016, L017, L018, L019 | EPIC records (a) R31 run, PR; (b) its tokens, requests via ?run=; (c) skill-cut card gets 201; (d) dashboard card runs, source route reads it; (e)-(i) linked | dashboards/**: out today, in after L016 | green | - | 1 per proof; 2 | PL 8 ph0 |

#### Lane phase 1 units

| Id | Unit | Owner | Depends on | Definition of done | Owns and policy check result | Merge class | Waits on | Estimate (USD, hours) | Source |
|---|---|---|---|---|---|---|---|---|---|
| HL03 | Name the requester, three requests, the comparison and who merges | person (operator) | L027 | Card lists them; a named person merges dashboard PRs (no auto-merge before Q13) | n/a | n/a | - | 0; 0.5 | PL 8 ph1 |
| L102 | Three Quick builds on OP | spoke persona (builder) | HL03 | Each PR only its document; 2 of 3 accepted first run, all within two rounds; runs, rounds, time, tokens, requests on cards; person merges counted | dashboards/**: in after L016 | green | - | 5 per card; 3 | PL 8 ph1, 9 |
| L105 | One request through the full project loop | spoke persona | HL03 | Card records runs, rounds, time, tokens, requests and hand-read seat metered usage | dashboards/**: in after L016 | green | - | 15; 2 | PL 8 ph1 |
| L106 | Planted missing column; first refused request labelled | spoke persona (builder) | HL03 | Content CI fails, nothing merges; builder stops on the read-out check; refused label used once | dashboards/**: in after L016 | green | - | 5; 1 | PL 8 ph1 |
| L108 | Phase 1 measurement and gate | hub persona + person | L102, L105, L106 | Per-build table on the EPIC; if Quick is not cheaper than the full loop, phase 2 waits for cause and fix | n/a | n/a | - | 0; 2 | PL 8 ph1 |

#### Lane phase 2 units

| Id | Unit | Owner | Depends on | Definition of done | Owns and policy check result | Merge class | Waits on | Estimate (USD, hours) | Source |
|---|---|---|---|---|---|---|---|---|---|
| HL04 | Widen the axle runner policy for the content template paths | person (hub persona writes; assistant merges) | L108 | Adds cap/templates/content-repo/**, docs/templates/content-repo/**, tools/site/**; L209, L212, L221 check clean | fleet hub/values.yaml: in | core | - | 0; 0.5 | owns check |
| L202 | PL F8: refuse the dispatcher's approve | runner | L108 | That approve gets 403; other approves unchanged; tests | cap/src/reviews.js, cap/test/tenant_review_independence.test.js: in | b | - | 5; 1 | PL F8 |
| L203 | PL F8: only the reviewer seat approves; same family becomes a comment | hub persona (note), then runner | L202, L010 | Card note names the seat and family source; tests for both rules | cap/src/**, cap/test/**: in | b | - | 5; 1.5 | PL F8 |
| L204 | Per-tenant auto-merge setting | runner | L108, L011, L207 | Entry may set its own paths, else fleet-wide; schema key; tests | cap/src/automerge.js, reviews.js, cap/test/automerge.test.js, chart/values.schema.json, chart/tests/test_spoke_wiki.sh: in | b | - | 5; 1 | PL Q13 |
| L206 | Auto-merge only v2 dashboards with no embed | runner | L204, L203 | v2 without embed merges on the reviewer's approve; v1, kiosk, embed do not; tests | cap/src/automerge.js, reviews.js, cap/test/automerge.test.js: in | b | - | 5; 1 | PL 7, Q4a |
| L207 | Tenant route returns a PR's check results | runner | L108, L203 | Own PR's checks readable; another tenant's refused; openapi; tests | cap/src/app.js, reviews.js, cap/openapi.yaml, cap/test/tenant_review_checks.test.js: in | b | - | 5; 1 | PL 8 ph2 |
| L209 | Content template: column check and publish removal | runner | HL04 | v1, v2 and column checks; publish deletes only what it published; tests | cap/templates/content-repo/**, docs/templates/content-repo/README.md, tools/site/**: out until HL04 | b | - | 5; 1 | PL 8 ph2 |
| L212 | Content template: text-is-data check (PL F17) | runner | L209 | A diff adding an outside URL is named and does not auto-merge | cap/templates/content-repo/**: out until HL04 | b | - | 5; 1 | PL F17 |
| L210 | OP's content repo applies the template | runner (hub route); person merges | L209, L212, L221 | A deleted document's published copy goes, others stay; the PL F17 check runs | .github/workflows/** and checks: in | b | - | 5; 1 | content publish.yml |
| L213 | Lane skill in spoke-base per build seat, starters, rules file, N3 lint | runner | L108, L006 | Build seats only; lint fails other seats or over 300 characters; other seats unchanged | sb/skills/LANE/**, sb/fixtures/LANE.eval.yaml, regen, tools/lint-skill.sh: in | b | - | 5; 1.5 | PL 8 ph2, N3 |
| L214 | Build card template and Builds board recipe | runner | L213 | board-conventions names the card fields and the board recipe; fixture cases | sb/skills/board-conventions/**, sb/fixtures/board-conventions.eval.yaml, regen: in | b | - | 5; 1 | PL 8 ph2 |
| L217 | Lane fields on the run ledger; cost per build by range | runner | S123, L108 | Rows carry card, target, track, coder runs, change rounds, elapsed time and outcome, with ids that tie child runs and the review to the build (PL F12); cost per build over S121's range; tokens and requests where dollars are unknown, never zero; tests | cap/src/**, cap/test/**, cap/openapi.yaml: in | b | - | 5; 1 | PL 8 ph2 |
| L219 | Machine-enforced loop on tenant routes (PL F11) | runner | L207 | The PL F11 test passes on a tenant route | cap/src/**, cap/test/**: in | b | work-topology units 5 and 7 Done | 5; 1 | PL F11 |
| L220 | Seat spend and tokens per day | runner | L217 | Q15 is (a): daily seat figures by date range; tests | cap/src/**, cap/test/**: in | b | - | 5; 1 | PL Q15 |
| L221 | CODEOWNERS template drops the hub person for site pages | runner | HL04, L203, L212 | Only those lines change | cap/templates/content-repo/CODEOWNERS: out until HL04 | b | - | 5; 0.5 | PL Q4d |
| L222 | Phase 2 rollout | hub persona + person; assistant (hub pins) | L202, L203, L204, L207, L213, L214 | Hub image and chart pinned; spoke-base via canary, OP, third spoke (owner's yes); verify-turn each | fleet versions.yaml, hub/values.yaml, spokes/SLUG/values.yaml: in | core; a | - | 2; 3 + soak | CS 4 |
| L223 | Phase 2 opt-in for OP | hub persona; assistant merges | L222, L206, L210 | The pinned hub Control API image contains L206 (if L222 predates L206, a routine hub pin of the fleet pin files, F27, lands first); OP's auto-merge adds v2 dashboards; a v2 build merges with no person | fleet hub/values.yaml: in | core | - | 1; 1 | PL Q13 |
| L224 | Second tenant: one fleet PR | hub persona; assistant merges | L223 | Entry, sourcePaths, D5 key, auto-merge and dashboardsV2; nothing else | fleet hub/values.yaml, spokes/SLUG/values.yaml: in | core | owner's yes on the tenant (Q16); INST if that customer | 1; 1 | PL Q16 |
| L225 | Second tenant's content repo applies the template | runner (hub route); person merges | L224, L209, L212, L221 | One PR; checks green | content repo ** and .github/workflows/**: in | b | - | 5; 1 | PL 8 ph2 |
| L226 | Phase 2 exit proofs | hub persona + person | L223, L225, L217, L219, L220 | Both tenants: no person merge, hub ticket or fleet change; bad column quoted via L207; other seats unchanged; cost per build by range | n/a | n/a | - | 2; 2 | PL 8 ph2 |

#### Lane phase 3 units

| Id | Unit | Owner | Depends on | Definition of done | Owns and policy check result | Merge class | Waits on | Estimate (USD, hours) | Source |
|---|---|---|---|---|---|---|---|---|---|
| L301 | Design and cards: tenant-scoped render and dashboard PR preview | hub persona | L108 | Note: read-only identity limited to the build's paths, audit, preview job; cards carry PL F7's test | docs/plan/**: in | a | - | 5; 1 | PL Q6, PL F7 |
| L302 | Tenant-scoped render and dashboard PR preview: the implementation cards L301 cuts | runner | L301 | The PL F7 acceptance test passes: a fixture dashboard renders through a tenant token, a pull request preview renders before merge, another tenant's token is refused | named by L301 when it cuts the cards; each checked against the runner path policy | b | - | 10; 2 | PL Q6, PL F7 |
| L303 | Acceptance record bound to the commit | runner | L108, L207 | Accept by the requester or the tenant approver is stored with the commit; an accept from another signed-in user is refused; a later commit that changes content voids the acceptance (PL F9); tests | cap/src/**, cap/test/**, cap/openapi.yaml: in | b | - | 5; 1 | PL Q5 (c), PL F9 |
| L309 | Pulse acceptance view | runner | L303 | Accept control shown to the requester and approver only; posts to L303; tests | services/pulse/**: in | b | - | 5; 1 | PL Q5 (c) |
| L304 | Refuse an incomplete build card | runner | L213 | A missing intake field or acceptance lines is refused, naming the field; tests | cap/src/card-dispatch.js, cap/test/card_dispatch.test.js: in | b | - | 5; 1 | PL 8 ph3 |
| L305 | Cost per accepted build by date range | runner | L217, L303 | The report joins ledger and acceptance record; tests | cap/src/runner-metrics.js, app.js, cap/test/**: in | b | - | 5; 1 | PL 8 ph3 |
| L307 | Phase 3 rollout and exit | hub persona + person | L302, L303, L309, L304, L305 | Pins, Pulse on the canary first; PL F7 and PL F9 tests pass; another user's accept is refused | fleet versions.yaml, hub/values.yaml, spokes/SLUG/values.yaml, pulse-values.yaml: in | core; b | - | 2; 2 + soak | PL 8 ph3 |

#### Lane phase 4 units

| Id | Unit | Owner | Depends on | Definition of done | Owns and policy check result | Merge class | Waits on | Estimate (USD, hours) | Source |
|---|---|---|---|---|---|---|---|---|---|
| L401 | Site builds in the ledger | runner | L217, L305 | Site runs land in the ledger; cost per accepted change reads back; tests | cap/src/**, cap/test/**: in | b | - | 5; 1 | PL 8 ph4 |
| L402 | Approving publish gate per lane tenant | hub persona; assistant merges | L226 | On for each tenant with a verified publisher; others record site builds as attested | fleet hub/values.yaml: in | core | - | 1; 1 | PL Q12 |
| L403 | Automation rules in the cron skill | runner | L226 | Side-effect class, approver, dry run, cap and expiry required; fixture cases | sb/skills/cron-job-authoring/**, its fixture, regen: in | b | - | 5; 1 | PL 8 ph4 |
| L404 | Design and cards: refuse a send job with no approver | hub persona | L403 | Note names the refusing component and its test; cards cut | docs/plan/**: in | a | - | 5; 1 | PL 8 ph4 |
| L405 | Refuse a send job with no approver: the implementation cards L404 cuts | runner | L404 | The component L404 names refuses a send or delete automation that has no approver, and its test proves it | named by L404 when it cuts the cards | b | - | 5; 1 | PL 8 ph4 |
| HL05 | ADR-006 rows and the .astro line | person (assistant writes) | L226 | One docs PR with the accepted changes only | docs/adr/ADR-006*.md: out, so no runner unit | b | - | 0; 1 | PL Q4b, Q4c |
| L408 | Phase 4 rollout and exit | hub persona + person | L401, L402, L403, L405, HL05 | Pins through the canary; a site build shows cost per accepted change; a send job with no approver is refused | fleet hub/values.yaml, spokes/SLUG/values.yaml: in | core; a | - | 2; 2 + soak | PL 8 ph4 |

### 5.3 Azure follow-on

Why separate:

- **Model path.** Only Azure deployments (PAZ G2), via the default alias `coder`: each run has a dollar cost, and this hub's subscription-path proofs do not carry over (PL 8).
- **Hubs.** Each has its own fleet repo, adopt-release, roster (its spoke is its canary, soak 60 minutes) and merge classes (`hub/**` b there, core here).
- **Supply.** Packs arrive only by a distribute step, template `ci/` only by a re-render.
- **Reach.** This hub has no Control API access to a customer hub, and the sandbox is a separate hub too: Azure steps are person steps there, except AZ01 and AZ02 here.

**Order.** The Azure sandbox installation, then the customer Azure installation (owner, 2026-12-04); a control goes on there only after its soak here.

**Clock.** A chart default moves after a week of clean runs (PSSF 8, PSF 8); an installation without the key takes it at its next adoption. This hub writes all eight runner flags; the sandbox none (HA02 first); the customer's chart predates them (HA11).

**Blocked.** HA11 and HA12 wait on HA10 (INST) and the owner's hold of 2026-12-04 (agents not configured, no window). No unit changes that installation's agent configuration; HA12 also needs the owner's ask. HA06 waits on the egress fix; HA07 on S114.

| Id | Unit | Owner | Depends on | Definition of done | Owns and policy check result | Merge class | Waits on | Estimate (USD, hours) | Source |
|---|---|---|---|---|---|---|---|---|---|
| HA01 | Owner decisions for the Azure track | person (owner) | - | Recorded: (1) no default flips while a running installation lacks the key; (2) a metered proof per route accepts a control; sandbox (3) runner scope, (4) hub pack, (5) merge gate, (6) lane timing | n/a | n/a | - | 0; 1 | PSSF 8; PSF 8, Q21d |
| HA02 | Sandbox: explicit flags, runner write path, content repo | person (sandbox) | HA01 | One PR outside the generated block: flags false, LLM runners on, create on, a bound policy, object entry; content repo seeded; App grants | n/a | sandbox b | - | 0; 2 | sandbox hub values; blocks.py |
| AZ01 | Template guard: runner flags set explicitly | runner | HA01, R07 | pins_consistent.py fails when runners are on and a flag is unset; tests | fleet-template/ci/pins_consistent.py, fleet-template/ci/tests/test_pins_consistent.py: in | b | - | 5; 1 | fleet-template ci |
| HA03 | Sandbox adopts the wave 0 release | person (sandbox) | HA02, AZ01, R14, R21 | Packs distributed; adoption merged; ci/ re-rendered; 60 min soak | n/a | sandbox b; tools/** core | - | 0; 2 + soak | distribute.sh, adopt-release.yml |
| HA04 | Sandbox metered proofs | person (sandbox) | HA03 | Hub and tenant route runs open PRs; usage matches the bill within a set tolerance | sandbox content repo only | n/a | - | 2; 2 | PRQ 6.2; PAZ G2 |
| HA05 | Sandbox controls without egress | person (sandbox) | HA04 | One PR per flag (six), each soaked here first, both proofs; forceDraft only with D5 adopted and keyed | n/a | sandbox b | - | 6; 6 | PSF decision 27 |
| HA06 | Sandbox egress allowlist and mirror only | person (sandbox) | HA05 | Both on after the egress fix ships and the allowlist soaks here; both proofs | n/a | sandbox b | egress fix merged | 2; 2 | egress fix |
| HA07 | SF phase 1 on the sandbox | person (sandbox) | HA05, S114 | New keys written false at adoption, then on with both proofs | n/a | sandbox b | - | 2; 2 | PSF 8.1 |
| HA08 | Sandbox reviewer on a second family | person (sandbox) | HA01 | Reviewer alias on another family's Azure deployment; coder unchanged; one call works | n/a | sandbox b | - | 1; 2 | sandbox llm/models.yaml; PAZ G2 |
| AZ02 | Sandbox tenant pack: builder seat and reviewer pin | runner | HA08, L005 | Names the builder; reviewer pinned to HA08's alias; validate green | tenants/SBX/pack.yaml, tenants/SBX/defaults/agents.local.json5: in | b | - | 5; 1 | PL 8 ph0 (e) |
| HA09 | Sandbox lane opt-in and one Quick build | person (sandbox) | L226, AZ02, HA05 | Lane packs pinned (60 min soak); dashboards, sourcePaths, D5 key, dashboardsV2; Builds board; one build, dollar cost known | n/a | sandbox b; spoke a | HA01 (6) | 5; 3 | PL 8 ph1 |
| HA10 | Authoritative installation of the two-installation customer | person (owner) | - | Answer recorded with its effect on this hub's spoke | n/a | n/a | INST | 0; 0.5 | PL 10.1 #20 |
| HA11 | BLOCKED: customer installation platform adoption | person (its admin) | HA10, HA05 | After the hold: adoption repaired; flags false in the PR that brings them; bound policy; grants; no agent configuration change | n/a | customer b | INST, HOLD | 0; 3 | customer fleet |
| HA12 | BLOCKED: customer controls, reviewer family, proofs, lane | person (its admin) | HA11, HA09 | As on the sandbox; agent configuration only on the owner's ask | n/a | customer b | INST, HOLD | 8; 8 | owner hold 2026-12-04 |

## 6. Verification and acceptance

- **Each card.** Before a card is posted, it passes the dispatch dry run: the card-state.v1 schema, the dispatcher's gap check, and owns inside the runner path policy of the live hub values. A runner card's VERIFY lines run its service's tests (for example `cd services/control-api && npm ci && npm test`). Its pull request merges through the governed route with the reviewer's approval on the final commit.
- **Each SF key.** The proofs of 4.2 step 5: a hub-route run and a tenant-route run (OP), each read through `?run=` and the phase counters. Then the 7-day soak on those counters for the hub and the three running spokes, with the rollback named in the enabling pull request.
- **Each lane phase.** Its exit unit: L027 (predicates (a) to (i) of lane PRD phase 0), L108 (the per-build table), L226, L307 and L408.
- **Azure.** HA04 (metered proofs that match the bill) and HA09 (one Quick build with a known dollar cost).
- **What a reviewer opens.** The EPIC card (links and STATUS), each card's `## REPORT`, the `?run=` records, the audit counters, and the pull requests named in the reports.
- **The plan is done** when every unit is Done or dropped with its reason on its card, and the PRDs' acceptance lines for the phases built are met.

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development, SF | USD 420 and about 48 hours. By phase 0, R, 1 to 7: 6, 31, 75, 67, 69, 51, 36, 54, 31. (2026-12-07) USD 359 and about 41.5 hours once the answers drop or defer S403, S405, S406, S501 to S503 and S606: phases 4, 5 and 6 fall to 36, 0 and 44 | USD 5 a runner card, 26 an enablement sequence, 3 a pin; SF PRD 9 planned USD 350 for phases 1 to 7 (F34) | 1.5 x |
| Development, lane | USD 217 and about 64 hours | One pull request per runner unit at a USD 5 card cap; lane PRD 9 | 1.5 x |
| Development, Azure | USD 36 and about 36 hours | Metered proofs and person steps | 1.5 x |
| Run cost (monthly) | No new compute or storage. Coding turns stay on the subscription sign-ins: requests and tokens, dollars unknown (D2). S014 gives one metered figure per run. Azure runs are metered (HA04) | D2; S014 | |
| Cost avoided or removed | A run that fails late costs a full run. Phase R and the evidence record stop failures earlier, and the run ledger makes cost per accepted build visible | SF PRD 8.1; lane PRD 9 | |

These are BUDGET caps per card, not a spend forecast: on the subscription path a run's dollar cost reads unknown.

### 7.1 Measured runs

One row per measured run; elapsed is from claim to completion. On the subscription path, requests and tokens come from the run record (`GET /api/runners/report?run=`) and the USD reads unknown (decision 23). On the metered path the run record has no usage, because only the subscription path's coding-turn proxy writes `runner.coding-turn` events: requests, tokens and USD come from the hub spend report for the run's key, which gives no split of tokens in and out and no failed count.

| Unit | Date | Run (runner) | The card's change | Model path | Requests (failed) | Tokens in | Tokens out | Elapsed | USD |
|---|---|---|---|---|---|---|---|---|---|
| R32 | 2026-12-10 | `e1c8e9a3` (`0f9c838b`) | S190: `to-tickets` on two seat lists (earlier packs PR) | subscription sign-ins: `xai/grok-4.7`, then `openai/gpt-5.6-sol` | 30 (0) | 1,258,110 | 49,168 | 729 s | unknown |
| S014 | 2026-12-10 | `1cf87210` (`20b4b0c7`) | S014: the measured-runs table (measured-runs PR) | metered: `reviewer` = `openai/gpt-5.6-luna` | 3 (not reported) | 78,040 in and out together | not reported | 35 s | 0.018405 |

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| The hub gateway's state volume fills again and stops every hub agent, as it did from 2026-12-04 to 2026-12-06 | medium / high | The volume is 30Gi since an earlier fleet PR (a PVC cannot shrink). Hub card HD01 adds disk and restart alerts, a growth table and a retention proposal. When the hub agents go silent, check the state volume first |
| The hub tenant's bucket on the governed gateway runs out. Hub-admin sessions, Pulse and the eight hub personas share it | medium / medium: Planka writes get 429 | Raised to 300 a minute by an earlier fleet PR. Pace bulk Planka writes. The audit record has no client field, so the busiest caller cannot be named yet |
| A wave 0 change breaks the gate mid-chain | low / high | R01 alone first, then R02 and R20. Dependent cards never run in parallel. R07 proves one governed merge before the chain goes on |
| An optional check blocks governed merges | medium / high | Report-only statuses post success with the outcome in the text (F18, F19). Required contexts change only through SSF-F1-CONTEXTS, after R14 |
| A key misbehaves on a tenant route | low / medium | Every key defaults false, and the rollback is false. Written records stay (F11). A rollback restarts the soak |
| Two cards edit the same file | high / low | The order in 4.4: the unit cut second depends on the first |
| The subscription path stops completing runs | medium / high | Phase R (S010 to S013) and the control run S014. A card can name a metered tier (F20) |
| A pin lands during an agent turn | medium / medium | No pin during a hub agent turn; the canary window and a named watcher; one pin at a time |
| The third running spoke is many pack versions behind | medium / medium | L088 reads the pack diff first and waits on the owner's yes |
| R31 and lane phase 0 stall on the card-only dispatch packs PR | high until labelled / medium | L002 is done. HL02: the owner adds the label, re-runs the checks and merges |
| The customer Azure installation stays blocked | certain for now / low here | HA11 and HA12 wait on INST and HOLD. No agent configuration change there unless the owner asks |

Open questions for a human: INST. The second batch and GATE were answered on 2026-12-07 (HS02; SF decisions 28 to 47; lane PRD section 10).

## 9. Sources

- `brightwire-ai/axle:docs/prd/software-factory-module-prd.md`: SF PRD v0.5; decisions 22 to 27 (10.2) and 28 to 47 (10.3); questions (10.1); phases and cost (8, 9)
- `brightwire-ai/axle:docs/prd/spoke-build-lane-prd.md`: lane PRD v0.3; phases (8); questions and their answers (10) and decisions (10.1)
- `brightwire-ai/axle:docs/prd/secure-software-factory-prd.md`: the SSF flags and the soak rule (8)
- `brightwire-ai/axle:docs/prd/openclaw-runner-quality-prd.md`: the model path amendment (6.2)
- `brightwire-ai/axle:docs/prd/azure-enterprise-deployment-prd.md`: Azure deployments only (G2)
- `brightwire-ai/axle:docs/plan/agent-runner-work-topology-plan.md`: units 1, 5, 7, 13 and 14
- `brightwire-ai/axle:docs/operations/canary-spoke.md`: canary window and soak
- `brightwire-ai/axle:services/control-api/src/` at 0d2fcf65: `card-dispatch.js`, `runners.js`, `reviews.js`, `sweep.js`, `audit.js`, `reporting.js`, `config.js`, `admission.js`, `github.js`, `scopes.js`, `app.js`, `source.js`, `mergeclasses.js`, `coding-turn.js`, `runner-metrics.js`, `schema.sql` (F3 to F30; 2.2)
- `brightwire-ai/axle:services/runner/src/` at 0d2fcf65: `verify-commands.mjs`, `runner.mjs`, `llm.mjs` (F5, F6)
- `brightwire-ai/axle:services/sidecar/src/modelchain.js`: seat model chains (2.2)
- `brightwire-ai/axle:charts/axle-hub/values.yaml`, `values.schema.json`; `charts/axle-spoke/values.schema.json` (F2; 2.2)
- `brightwire-ai/axle:tools/runner-eval`: the frozen task set (F21)
- `your-org/fleet-repo:hub/values.yaml`, `hub/agents-values.yaml`, `policies/merge-classes.yaml`, `roster.yaml` at 832854fc (F16, F19, F23, F24; 2.2)
- `your-org/packs-repo:hub/pack.yaml`, `hub/defaults/agents.local.json5`, `spoke-base/skills/coder-dispatch/SKILL.md` at e994f1f1 (F22, F33; 2.2)
- Decisions PR: the 2026-12-04 decisions recorded in both PRDs
- Kiosk sandbox header PR
- Egress fix (open)
- Subscription run cost issue: a subscription run's body printed USD 0.00 (F14)
- Azure fix PR: fixed the earlier Azure issue
- Card-only dispatch packs PR: card-only dispatch for spokes (L002, HL02)
- Coder-dispatch packs PR: coder-dispatch 1.5.0
- Fleet pin-files PR: the four pin files (F27)
- Earlier fleet PRs: hub state volume 30Gi; hub tenant rate limit 300 a minute
- `ADR-006`, `ADR-008`, `ADR-016`: merge approvals, what a spoke builds alone, the roster canary
- Hub wave 0 board: the EPIC and the wave 0 cards

## Implementation status

- 2026-12-04 — D1 to D8 accepted ("yes to all. proceed"), recorded in the decisions PR (merged 2026-12-06)
- 2026-12-06 — wave 0 carded (R01 to R14, R20, R21, R30 to R32); R01 dispatched to a runner
- 2026-12-06 — L002 done: the card-only dispatch packs PR brought up to main (spoke-base 0.4.103, coder-dispatch 1.6.0)
- 2026-12-06 — plan drafted (P0 done), initial plan PR
- 2026-12-06 — reviewed on a second model family (OpenAI Codex, read-only, against axle 0d2fcf65, fleet 832854fc and agent-packs e994f1f): 16 findings, then a second pass on the fixes with three more; all are changed in the plan (phase 0 now waits for R32). A third pass on the new units HS08 and S015 gave four more, also changed (S015 runs only where the repository configures biome, before VERIFY, and promises the final head). F14 and F26 were confirmed by API reads. Status locked on merge after the reviewer persona's approval
- 2026-12-06 — R01's runner succeeded; its pull request failed `lint` on biome format, so HS08 and S015 were added to phase R
- 2026-12-07 — HS02 done: the owner accepted every recommended pick of the second batch and answered GATE yes ("proceed with your recommendations"), recorded in SF PRD v0.5 (decisions 28 to 47) and lane PRD v0.3. Dropped or deferred by the answers: S403, S405, S406, S501 to S503 and S606. Wave 0 gains R15: a pull request with runner commits is runner work on every merge route
- 2026-12-10 — all active `brightwire-ai/axle` Software Factory code, chart, and runbook units across Phases 1, 2, 3, 4, 6, and 7 (`S101`, `S103`, `S104`, `S107`, `S108`, `S109`, `S121`, `S123`, `S126`, `S202`, `S205`, `S207`, `S301`, `S302`, `S303`, `S304`, `S401`, `S601`, `S602`, `S603`, `S605`, `S701`) are implemented behind default-off flags (`softwareFactory.*`, `runners.heartbeatLeaseSeconds`) and ready for review/merge; external fleet pins and soaks (the internal fleet repository), `agent-packs` releases (`S190`/`HS01`/`S208`/`HS06`), live proof and A-A runs (`S014`/`S112`/`HS03`/`S114`/`S203`/`HS05`), and chart-default promotion (`S117`) remain pending outside `axle`
