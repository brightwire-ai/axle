# Accounting specialist: implementation plan

| Field | Value |
|---|---|
| Status | draft v0.5 (revised after Astra); planning only |
| Author | Codex, Mac Studio session, ACCT-SPECIALIST `1899496869650760766` |
| Reviewer(s) | repository reviewer; Casey for core policy decisions and attended carry |
| PRD | Accounting PRD v0.5, branch docs/accounting-specialist-prd, v0.5 head recorded |
| Date | 2026-11-03 |
| Cost estimate | development about $470 LLM, 72 runner/engineering hours plus 4 Casey hours; incremental run under $15/spoke/month, to measure |

## 1. PRD review (critic)

Review posted on #1265 with event COMMENT; no approval. The PRD was rebased onto current axle main and corrected to v0.5. The review baseline is axle `49368a6e`, agent-packs `9e8b735` (spoke-base 0.4.76), your-org-fleet `ffe8d6e0`, and parent #1251 at `22e6663c`. Final verification advanced axle main to `5171af03` solely by merging parent PRD #1251; both drafts are rebased onto that main. The finding evidence is unchanged. These are repository observations, not a claim that their artifacts are deployed.

| Finding | Severity / disposition | Implementation consequence |
|---|---|---|
| Top-level specialists/accounting and separate SOUL/MEMORY create fields would not ship/work | factual error fixed in v0.4 | U1 follows #332 skill-local template and existing API fields |
| Old skill versions, roster switch status and D12 decision were stale | fixed | runtime-specialists remains 1.1.0, website-module 1.4.2; #332/#333 and #1254/#1267 remain open; website plan #1276 is merged |
| fleet-canary is a target, not the current active roster canary | high, rollout gate | ADR-012 role switch not complete; roster says tenant-a, GKE gateway replicas 0. U8/U9 wait; keep A8 order |
| A4 scoped board writes have no enforcement implementation | high, planned | U4 resolves every indirect object id server-side; granting write tool names alone is insufficient |
| A11 needs config, chart schema/render and HTTP plumbing | high, planned | U6 covers integration and precedence; U7 is core fleet policy, activated only with capable artifacts |
| A7 opt-out cannot be represented by removing tools from an automatically rebuilt allow list | medium, clarified | U3 adds persistent explicit delete exclusion; both projectors enforce it |
| F12 identity marker is still absent in both renderIdentity copies | confirmed | U5 uses the real renderer and a real source carry fixture; no-source success alone proves little |
| A9 required a clean apply-rules week before retiring a seat while also forbidding apply-rules before retirement | fixed | dry-run comparison week, hand-over, then apply-rules acceptance week (U10) |
| Raw gateway audit has persona/requestId but no local rule id or tool arguments | evidence gap clarified | join review/state evidence with audit metadata; local pre-delete save is instruction/evidence, not a transactional gateway guarantee |
| Sign merged while this PRD waited; hub MemPalace reader #1266 merged during this review | scoped | preserve new wiring/grants in rebases; add no accounting Sign access. Hub report/history search does not replace per-spoke carry |

Astra re-verification (2026-11-03): all M1–M8 and m1–m2 remain valid on the refreshed snapshots and are fixed as requirements/acceptance in PRD v0.5 and this plan. RS31 remains acknowledged and unresolved, not counted as a fixed finding. An earlier platform change changes model fallback, not delegated accounting restrictions; an earlier fleet change reverts an earlier staged hub HTTP transport configuration. Preserve the actual current configuration, while retaining the available hub HTTP memory reader.

| Astra finding | v0.5 unit / acceptance |
|---|---|
| M1 effective Tenant F policy | U7 includes workspace-pilot-readonly, five sets and actual tenant/canary render matrix |
| M2 receipts and evidence | U3 supplies real client receipts; U1/U2 persist attempt schema; U6 tests joined audit, errors/retries/unmatched calls |
| M3 complete recovery reads | U3 supplies full read/export per delete class; U9 rich contact recreation or explicit refusal/failed recovery gate |
| M4 indexed collisions | U5 reviewed collision/skip reconciliation and searchable same-date facts |
| M5 active sync state | U2/U5/U10/U11 reconcile config, held/approved/skipped and dedupe state, preserving both seats |
| M6 registry rollback | U5/U10/U11 authoritative cron/registry rollback, drain and two reconciles |
| M7 account mutations | U1/U2/U3 manifest ladder coverage and exact-item balance/currency evidence |
| M8 delegated boundaries | U1 receiving/sending instructions and separate negative/positive delegation evals |
| m1 canonical template | U1 canonical shipped path, T1–T17, real loader/build assertion |
| m2 weekly hygiene | U1 scheduled held-items-weekly owns all four checks and board findings |

**Open for Casey:** none for planning. A2/A3/A5/A6/A7/A10 use the PRD defaults: financial tools included under the ladder; dry-run initially; offer once/create on yes; connected documents with safe fallback; admin delete opt-out; sibling PRD file. Existing A1/A4/A8/A9/A11 decisions stand. A future change to A8 order would need Casey; provisioning the already-decided canary is an external dependency.

## 2. Summary

Deliver one accounting runtime seat per Books spoke from a reusable template. Add capability projection, enforce the Books board boundary, enable accounting-only audited deletes and make runtime seats valid carry targets. Preserve one poster per spoke and carry each predecessor locally. R1 builds the shared capabilities, R2 proves them on synthetic fleet-canary, R3 hands over Brightwire, and R4 adopts the remaining Books spokes.

## 3. Current state (verified)

| Area | Current source evidence | Source |
|---|---|---|
| Runtime capability | DATA_ACCESS is workspace/sharepoint/gdrive; both toolsFor copies lack Books/bank; docs clients have persona headers; Planka tools are read only | axle:services/{control-api,sidecar}/src/specialists.js |
| Identity/carry | renderIdentity lacks backticked id; carry refuses absent marker/live old id/BOOTSTRAP; copy map preserves old data and archives finance files | axle:tools/migrate/lib/carry_persona_state.py; docs/runbooks/hub-agents.md |
| Policy | decideToolCall has no persona argument; server resolves persona before tool policy; audit records persona; policySet chart schema rejects unknown keys | axle:services/governed-gateway/src/{policy,server,config,types}.ts; charts/axle-hub/values.schema.json |
| Books/bank | Akaunting manifest 32 tools, including seven destructive; Mercury eight read tools; no bank movement tool granted | axle:services/mcp/{akaunting,mercury}/tools.yaml |
| Pack prerequisites | spoke-base 0.4.76; runtime-specialists 1.1.0, website-module 1.4.2; mercury-books-sync 2.0.0 still in departments/finance; #332/#333 draft/open | agent-packs:spoke-base/pack.yaml; corresponding SKILL.md files; GitHub PR state read 2026-11-03 |
| Fleet | five effective policy sets keep destructive require-approval; Tenant F uses workspace-pilot-readonly; specialistRoster.enabled true; roster canary tenant-a with GKE gateway replicas 0 | fleet:policies/tool-policies/*.yaml; hub/values.yaml; roster.yaml; spokes/tenant-a/values.yaml |
| New main work | Sign #1293/#338/an earlier fleet change merged; #1266 wires HTTP reader env into sidecar when configured, not proof of live hub switch | axle:services/mcp/sign; charts/axle-spoke/templates/deployment-gateway.yaml; docs/runbooks/agent-memory.md; agent-packs and fleet main commit histories |

## 4. P0 preliminary research

### 4.1 Questions the plan depends on

| Question | Answer | Status |
|---|---|---|
| Are old units already built on main? | Accounting dataAccess, marker and persona override still missing; template framework exists in open #332 | answered |
| Can template files ship at requested original path? | No. build-pack.sh SHIPPED_DIRS excludes specialists; use skills/runtime-specialists/templates/accounting | answered, PRD revised |
| Can shared Planka write tools enforce board scope? | Not by allow list. Trusted binding + downstream object resolution needed | answered, U4 |
| Are policy schema/template changes required? | Yes, policySet additionalProperties false; service evaluator alone cannot activate fleet shape | answered, U6 |
| Is there a usable decided canary? | Not established by current fleet main; wait on ADR-012 provision/role switch | external rollout gate |
| Were live card/comments read? | Axle MCP is unavailable. Supplied brief and historical v0.3 card reads used as data; cards/report written to requested fallback | explicit evidence limitation |

### 4.2 What was read

The source list in section 10 identifies the actual code/docs read. GitHub metadata checked current #1251/#1254/#1267 and agent-packs #332/#333, and parent PRD content read at its current head. Bounded P0: one initial snapshot plus one refresh when an earlier change merged, no code execution against live tenants, no private figures or credential reads. During implementation each unit refreshes its own base and verifies the cited contract before editing.

### 4.3 Findings that change the plan

U4 and U3's delete exclusion are necessary to implement decided A4/A7. U6 must include chart integration, raising full unit class to core. U8/U9 have a hard canary readiness dependency. U10 has two distinct observation weeks. No second implementation plan PR or stacked implementation changes are created by this planning task.

### 4.4 Exit

`prd_revise` completed by v0.5, then `plan_ok` for implementation planning. R2 remains gated on the existing canary work; document/actor/channel parity depends on open upstream PRs and their pins, never on a PR description alone.

## 5. Target design

Core remains tenant-neutral. Main discovers connected Books/bank/doc sources, offers once and creates on explicit yes with requestedBy. The template gets baseline skills plus books-module/sync, workspace/document access, books, and bank only where configured. Projectors create persona-specific governed clients and a scoped Books board binding; no secrets enter seat files. `booksDeletes` is a proposed field name for U3, not an existing API field: default true, false suppresses deletes after all grants and survives reconcile.

Proposed A11 shape: `personaOverrides.accounting.tiers.destructive: {decision: allow, audit: true, servers: [akaunting]}`. U6 validates the complete shape and carries it unchanged through Helm into the policy document. Order is tenant/server/manifest → explicit deny and exclusive allow constraints → matching validated persona/server/tier override → existing tier fallback → unchanged argument/workspace guards. Missing persona never matches. RS31 remains a known tenant-token caller-binding limitation: a signed downstream persona header proves what the gateway resolved, not an independently authenticated calling agent. Preserve the accepted risk and record it with the core policy change.

Scoped board writes fail closed on absent binding and indirect-object lookup errors. No board creation, membership administration or global destructive board action is granted to accounting. A record delete requires the full recreatable record + reason saved before invocation; if existing APIs cannot retrieve sufficient contents, the seat refuses the deletion. Tests must establish this for each record kind. Rule/item approval and pre-delete record references live in local review/state evidence and are joined to audit request ids; do not log arguments or financial rows into central audit.

Month-end runs use the configured documents folder or explicitly report workspace fallback. Actor-ACL jobs without a user stay within openSites; passthrough is per turn and does not give scheduled jobs a standing user identity. Canonical predecessor files and rules stay in that spoke; hub MemPalace can ingest redacted REPORT facts through its established path, never the accounting data.

## 6. Work breakdown

Every unit below becomes one child-card text linked to the parent. Routine work uses **Codex on the Mac Studio (default)**. Hard authorization work uses **Claude Code Opus 5.5**, with reason. No harness is launched by this plan. Merge classes come from current fleet policies/merge-classes.yaml; highest affected path wins, not a claim that this session will merge. Local cards retain the original brief's `seat:cursor` label for compatibility while their explicit Harness line governs execution; do not route a Cursor job from that label alone.

### U1 — Accounting template and creation workflow

| Field | Contract |
|---|---|
| Repo | your-org/packs-repo |
| Scope / done | spoke-base/skills/runtime-specialists/templates/accounting/template.json and runtime-specialists paragraph; books-module skill + eval fixture. Reuse #332 loader/baseline/verify/drift contract; combine SOUL in instructions, respect bootstrap budget; default four bounded no-deliver crons, explicit user yes, optional channel only on request. Route tenant main overrides too. No Sign grant. Canonical template covers T1–T17. held-items-weekly owns duplicate contacts, unused categories, overdue invoices and due bills; creates Books-board findings without silent mutation. Carry the 6.5 never-rules, Books-board binding and delete opt-out in outgoing briefs and engineering/reviewer receiving instructions; preserve baseline delegates and Sign no-persona-substitution rule. Implement PRD 6.3.1 mutation mapping and local evidence schema. |
| Depends on | Depends on #332 merged; final template integration follows U2–U4/U6. |
| Tests / evidence | Build/check composed packs, skill lint/eval; parse template through real create validator; baseline skills, missing-bank limit, missing Books refusal, pending channel response, no-credential echo, L4 pre-save/bulk stop, daily/weekly/month-end fixtures. Reconcile preserves review/state files. Built artifact and real loader resolve skills/runtime-specialists/templates/accounting/template.json; no top-level specialists path. Compare all manifest mutations to ladder (22 today); unsolicited opening balance refused, approved balance/currency change records exact values and approval despite write tier. Scheduled weekly fixture exercises all four hygiene checks. Separate delegated evals: bank login, Sign distribution through reviewer, opted-out delete and cross-board write refused; bounded CSV calculation and read-only close review succeed. |
| Merge class | b (pack manifests; skills alone a) |
| Harness | Codex on Mac Studio, default |
| Order | R1 / 5 |
| Spoke check | canary: “Create a bookkeeper” after explicit yes → accounting active, limits stated, four crons and Books board; no Sign client. |
| Estimate | 8 h / $40 |

### U2 — Share sync skill with legacy compatibility

| Field | Contract |
|---|---|
| Repo | your-org/packs-repo |
| Scope / done | Move mercury-books-sync 2.1.0 to spoke-base; remove persona owner, scope no update/delete to sync job, report to Books board + finance/books-review.md. Preserve department/tenant composition with one effective skill, keep old finance seat functioning until hand-over. Runtime cron mode reads reviewed config; legacy explicit job mode remains supported until retirement. Never let a stale apply-rules message override the new seat dry-run. Persist local attempt id, tool/operation/company/record, rule/version or item approval who/when, pre-call reference/time, receipt requestId/call id and observed tool outcome per PRD 6.3.1; retry is a new linked attempt. Reconcile uncertain outcomes against Books before retry. Define reviewed active-state hand-over: account map/payment method, held rows/approvals, skipped ids, watermark/lookback, posted ids/parity history; preserve overlapping successor results. |
| Depends on | Before U1 final pack build; coordinate #332 concurrent manifest bumps. |
| Tests / evidence | Skill evals: dedupe across retries/pages, approved/unapproved rows, parity stop, missing mapping, fake token refusal, dry-run with approved held item, mismatched cron/file mode, legacy report fallback, no-bank no-op, empty company. Compose Brightwire and Tenant C without duplicate skill. Two same-tool attempts, HTTP-success/tool-error, retry and uncertain outcome cannot count as clean posts; unmatched L3/L4 fails reconciliation. State fixture includes older-than-lookback held row, retained approval, skipped id, nontrivial mapping/payment method and posted row with overlapping successor dry-run state; no lost hold/skip/approval or duplicate import. |
| Merge class | b (manifest/composition; skill alone a) |
| Harness | Codex on Mac Studio, default |
| Order | R1 / 1 |
| Spoke check | canary: run books-daily dry-run on empty company → review/state result and board update, zero financial calls. |
| Estimate | 6 h / $30 |

### U3 — Books/bank dataAccess and per-seat clients

| Field | Contract |
|---|---|
| Repo | brightwire-ai/axle |
| Scope / done | services/control-api/src/specialists.js + tests and services/sidecar/src/specialists.js + tests. Add books/bank source validation and entitlement from installed Books and configured servers. Project explicit manifest-derived Akaunting/Mercury lists in both toolsFor copies, per-seat clients carrying validated tenant/persona, creation/update/reconcile/retire cleanup and restart result. Include edit/ls/view_image for books-module. Add a narrow validated delete opt-out (e.g. booksDeletes:false) persisted in spec; default true, applied by both projectors and not bypassed by extraTools. Add agent-visible gateway requestId/call identity through the actual specialist MCP client/tool result or a documented tested adapter; headers alone are insufficient. Add complete tenant-scoped read/export capability for each delete class before its successful-delete acceptance: contacts, invoices, bills, accounts, categories, transactions, payments, including recreation fields/relationships. Extend manifests/chart copies, projectors and filters for any new tools. Current summary reads establish no class as recovery-ready; retain default grants but refuse calls without full recovery snapshots. |
| Depends on | Before U1 final pack, U8 and U9; recovery-read and client-receipt work are R1 prerequisites, not optional follow-ups. Default deny disconnected source. |
| Tests / evidence | Node tests in both services: parity, all 32 Akaunting / 8 Mercury manifest tools (recount on implementation base), all seven deletes by default, opt-out survives update/reboot and blocks extraTools bypass, no Sign, tenant mismatch, no Books/no bank, credential absence, retirement removes only seat-owned clients, files survive. Through real client, correlate two same-tool writes, tool-level error and retry to separate attempt/request ids; inspect isError, not only HTTP. Full read/snapshot/recreate fixtures per class; rich contact preserves address/tax number/currency. Account before/after and missing-read refusal tested. Manifest count baseline is 32, may increase for recovery reads; enforce manifest parity rather than freeze the count. |
| Merge class | b (control-api, Akaunting MCP/client; core if chart templates required) |
| Harness | Codex on Mac Studio, default |
| Order | R1 / 2 |
| Spoke check | canary: verify Books accounts/report and missing bank limit; compare projected tools to manifests; another seat receives no accounting clients. |
| Estimate | 12 h / $60 |

### U4 — Enforce Books-board write boundary

| Field | Contract |
|---|---|
| Repo | brightwire-ai/axle |
| Scope / done | Add trusted per-seat Books board binding in registry/projection, persona-stamped shared tenant Planka client and server-enforced scope in services/mcp/planka; schema/chart plumbing as needed. Main/admin provisions exactly one Books board and records its immutable id. Allow only needed create/update/move/comment tools; resolve list/card/comment/task ids to owning board and validate both ends of moves before forwarding. Unknown/missing scope fails closed; no credential handled by seat. Coordinate website plan U13/D13 rather than rebuilding its whole per-user identity project. |
| Depends on | U3; before any U1 Books write grant and U9. |
| Tests / evidence | MCP + API/sidecar tests: own-board create/comment/update/move allowed; foreign card/list/comment/task, cross-board move, omitted/forged board id, batch, removed binding, another tenant and persona rejected; no downstream mutation on denial. Test shared client actually carries accounting persona. |
| Merge class | b minimum; core if hub MCP template integration required |
| Harness | Claude Code Opus 5.5 — hard: object-level authorization across indirect Planka ids and shared credentials |
| Order | R1 / 3 |
| Spoke check | canary: accounting posts synthetic finding on Books; same operation on another board fails; main retains its prior scope. |
| Estimate | 8 h / $60 |

### U5 — F12 identity marker, carry fixture and runbook

| Field | Contract |
|---|---|
| Repo | brightwire-ai/axle |
| Scope / done | Both renderIdentity copies emit stable backticked spec.id marker; keep platform name/theme/emoji and bootstrap validation. Add runtime fixture to tools/migrate/tests/test_carry_persona_state.py using real renderer output; update docs/runbooks/hub-agents.md successor-runtime note and evidence/rollback order. Never use --expect-identity to bypass wrong target. Extend the runtime-successor runbook and fixtures for collision/skip reconciliation: preserve originals, copy predecessor collisions into distinct indexed memory paths with provenance or reviewed merge, track every skipped/conflicting file and reason. Specify human-reviewed active-state hand-over (U2) separate from archived finance files. Registry-aware rollback disables authoritative successor cron (including explicit job mode), drains in-flight writes, retires or verifies dry-run in registry, preserves workspace, reconciles post-cutover rows before predecessor resumes; never mechanically remove unrelated engineering seats. |
| Depends on | Before U8/U9 and every retirement. |
| Tests / evidence | Both Node renderer tests + python3 -m unittest discover -s tools/migrate/tests -p test_carry_persona_state.py. Real source carry dry-run/apply/idempotent dry-run with runtime target; reject wrong id, BOOTSTRAP, old id in live/overlay roster; preserve memory/USER/legacy across reconcile and retirement/recreate; bootstrap boundary. Different same-date facts from predecessor/successor both searchable after reconciliation; originals preserved, repeat idempotent, second spoke isolated. A keep/adopt rerun alone is insufficient. Synthetic rollback before and after apply-rules run; two reconciles leave one enabled poster, no in-flight successor mutation, preserved workspace and no duplicate when predecessor resumes. |
| Merge class | b (control-api; tools/docs/sidecar alone a) |
| Harness | Codex on Mac Studio, default |
| Order | R1 / 2 |
| Spoke check | canary: synthetic retired source carries into rendered accounting seat; plan then idempotent result. A no-source exit 0 is only a smoke check. |
| Estimate | 7 h / $35 |

### U6 — A11 persona-scoped destructive policy end to end

| Field | Contract |
|---|---|
| Repo | brightwire-ai/axle |
| Scope / done | governed-gateway types.ts, config.ts, policy.ts, server.ts, audit tests; charts/axle-hub schema, defaults and governed-gateway template tests. Define personaOverrides.<id>.tiers.<tier> with mandatory nonempty servers scope and validated decision/audit. Pass resolved validated persona to decideToolCall. Apply override only after tenant/server/manifest/explicit-deny/allow-list gates; preserve argument guards, workspace restrictions and batch all-or-nothing policy. Mandatory audit with resolved persona and requestId; no arguments. Unknown/malformed override cannot silently become a broad allow. |
| Depends on | Before U7 activates policy; U3/U5 may develop independently. |
| Tests / evidence | npm ci, npm run build, npm test in governed-gateway. Positive accounting × seven Akaunting deletes; negatives main/other/null/unknown persona, other server destructive, unknown tool, tenant disabled, explicit deny and exclusive allow miss, malformed/empty server scope, reload, mixed batch; audit persona/requestId/no credentials or tool arguments. Helm schema/render tests prove scope survives ConfigMap. Document tenant-token persona-header limitation (RS31), and test workspace-bound identity cannot be overridden. Join audit tenant/persona/requestId to PRD 6.3.1 local attempt evidence without logging arguments. Include deliberately unmatched L3/L4, same-tool writes, tool error and retry via U3 real client; failed/unknown tool outcomes cannot pass write review. Policy tests establish supplied-persona behavior only; RS31 cryptographic caller binding remains unresolved. |
| Merge class | core (governed-gateway chart templates); service alone b |
| Harness | Claude Code Opus 5.5 — hard: policy precedence, fail-closed loading and authorization integration |
| Order | R1 / 4 |
| Spoke check | canary: accounting synthetic contact delete policy allowed with audit; actual invocation requires U3 full recovery capability; main and unrelated destructive calls remain approval-required. |
| Estimate | 8 h / $60 |

### U7 — Five effective fleet policy override blocks

| Field | Contract |
|---|---|
| Repo | your-org/fleet-repo |
| Scope / done | policies/tool-policies/{default,brightwire,tenant-c,workspace-pilot-readonly,tenant-d}.yaml: personaOverrides.accounting.tiers.destructive = allow + audit, servers:[akaunting]. Preserve shared destructive require-approval and all explicit denies/guards. Brightwire→brightwire; Tenant C→tenant-c; Tenant F→workspace-pilot-readonly; Tenant D→tenant-d. Keep default for planned canary/baseline and verify actual provisioned canary mapping. Preserve Tenant F exclusive tool allow list; never replace its policy wholesale. |
| Depends on | U6 schema/template/image and U1–U5 release artifacts; activation paired with template-capable pins, never before. |
| Tests / evidence | Parse/render all five with new chart and actual tenant-policy bindings; diff only intended persona/server/tier; policy golden matrix accounting/main/no persona/other server; test every Books tenant plus provisioned canary; explicit workspace-pilot-readonly regression; existing name denies/exclusive allow/other-server constraints unchanged. Reject applying to old chart/gateway. |
| Merge class | core (policies/**) |
| Harness | Codex on Mac Studio, default |
| Order | R1 / 6 |
| Spoke check | canary then Brightwire: confirm effective policy revision and positive/negative synthetic delete evidence before live corrections. |
| Estimate | 2 h / $10 |

### U8 — Release composition and ADR-012 ordered pins

| Field | Contract |
|---|---|
| Repo | your-org/fleet-repo |
| Scope / done | Pin signed recomposed tenant packs and already-published API/sidecar/governed-gateway/chart artifacts through reviewed fleet PRs; do not prescribe stale version numbers. Include hub consumers and per-spoke tool filters. Preserve #338 Sign grants and available #1266 reader wiring; an earlier fleet change staging was reverted by #1229, so do not reinstate a transport switch as incidental pin work. Track artifacts in rollout ledger with versions, checks and rollback references. This unit plans future publish/pins; this planning run does not release anything. |
| Depends on | U1–U7 code/artifacts; fleet-canary provisioning and roster role-switch prerequisite before any soak/customer pin. |
| Tests / evidence | Chart/values schema checks, rendered MCP client/persona/policy diff, signature/provenance checks and no unexpected server grant. Read roster soakMinutes at execution; compose tenant-fleet-canary, soak, then Brightwire, then later customers. Verify already-enabled specialistRoster reader is healthy, not merely enabled in YAML. |
| Merge class | b (pins/roster/hub); core if coupled policy changes from U7 |
| Harness | Codex on Mac Studio, default |
| Order | R1→R2 / 7 |
| Spoke check | fleet-canary: verify-turns plus one synthetic scheduled run; no customer pin until recorded soak passes. |
| Estimate | 3 h / $15 |

### U9 — R2 synthetic fleet-canary acceptance

| Field | Contract |
|---|---|
| Repo | brightwire-ai/axle (runbook/evidence; operational card) |
| Scope / done | After existing ADR-012 gate, opt in Books on fleet-canary with empty synthetic company and no bank token; create via main, verify, board scope, four crons, document path, deletion and carry smoke + real synthetic source. Optional bound channel follows #1254 gates only; not required for Books acceptance. |
| Depends on | U8 canary candidate pinned; U3 receipts/full recovery reads and U5 collision/state/rollback fixtures passed. No fallback to Brightwire or Azure Tenant A; safe refusal records a limit, not successful-delete acceptance. |
| Tests / evidence | F1–F4/F6/F7/F10/F12 and N2: prompt fake token (no string saved), missing-bank limit, rich contact (address/tax number/currency) fully read, saved, deleted and recreated; absent recovery capability refuses before call, records limit and does not pass F6 recovery or live-delete gate, main denial, foreign-board denial, no financial posts; real carry fixture; cron run/reconcile. Save redacted verify transcript and request ids. Run scheduled held-items-weekly hygiene fixture and direct/delegated boundary evals separately; verify U3 receipts through actual client. No-source carry is smoke only; actual source includes colliding daily facts and active-state fixture. All delete-class recovery fixtures pass before those classes are used live. |
| Merge class | a for docs evidence; operational module/pin changes b or core per paths |
| Harness | Codex on Mac Studio, default; Casey for existing approval/attended steps |
| Order | R2 / 8 |
| Spoke check | fleet-canary: “Verify the accounting seat” → each check pass/limit; no bank token requested in chat, no money movement. |
| Estimate | 2 h / $10 |

### U10 — R3 Brightwire hand-over with carry

| Field | Contract |
|---|---|
| Repo | your-org/packs-repo + your-org-fleet + axle runbook evidence |
| Scope / done | Create accounting dry-run; copy reviewed rules; compare held lists for one week beside francisco-finance. Then ticketed snapshot + SQLite backup, stop/drain predecessor posting, retire predecessor from pack/live/overlay roster, pin retirement, carry dry-run/apply/dry-run, reconcile rules/state as reviewed, verify old cron disabled, reconcile one poster, enable apply-rules. Observe first live posts with Casey, then one clean apply-rules week. Retire tenant and department references only where used; do not remove a global persona still needed by another composed pack. Keep successor dry-run until every carry conflict/skip has a disposition, both same-date facts are indexed, and both seats operational state is reconciled with Books (PRD 6.6). Stop/drain predecessor posting before retirement/carry. Preserve successor dry-run work. Complete registry-aware rollback rehearsal before enabling apply-rules. |
| Depends on | U9 soak; U8 Brightwire pin. F12 installed. Stop hand-over on any parity or carry conflict. |
| Tests / evidence | Week comparison and dedupe across cutover; carry hash/path summaries, source untouched; legacy recall question; no duplicate cron after reconcile; zero L3 posts without joined rule/item evidence; rollback test plan keeps one poster. Older held row, retained item approval, skipped id, mapping/payment method, watermark/lookback and posted-id/parity state remain correct across cutover. Demonstrate same-date memory retrieval and idempotence; rollback before/after synthetic posts survives two reconciles, one poster/no in-flight successor, no duplicate imports. |
| Merge class | b for pack/persona/fleet; docs alone a |
| Harness | Codex on Mac Studio, default; Casey executes ticketed carry and attends first live posts |
| Order | R3 / 9 |
| Spoke check | Brightwire: “What did your previous bookkeeper leave for you?” → names legacy-francisco-finance path and sourced facts locally, no other tenant data. |
| Estimate | 4 h / $20 + two observation weeks |

### U11 — R4 Tenant C retirement and carry

| Field | Contract |
|---|---|
| Repo | your-org/packs-repo + your-org-fleet + axle runbook evidence |
| Scope / done | Inspect parked finance roster/overlay/cron state from current sources; create accounting dry-run, compare if an old poster is active. Ticketed backups; stop/drain any old poster, remove old id if still present, pin/overlay reconcile, carry finance into accounting only, review approved rules and dedupe state, disable legacy cron before apply-rules on ask. Apply full 6.6 collision/skip and operational-state reconciliation, retaining successor dry-run work. Stop/drain old poster if present; require authoritative successor cron/registry rollback with preserved workspace before apply-rules. |
| Depends on | U10 acceptance; U8 CI pin; do not infer live roster from old comments. |
| Tests / evidence | Carry preconditions/idempotence, legacy-finance recall, no Brightwire files, rules preserved and one poster; scoped board and missing-bank/credential paths. Repeat U10 old-held/approval/skip/mapping/payment/dedupe and same-date collision tests with CI-only source. Before/after synthetic rollback survives two reconciles with one poster and no in-flight successor mutation. |
| Merge class | b for pack/persona/fleet; docs alone a |
| Harness | Codex on Mac Studio, default; Casey executes ticketed carry |
| Order | R4 / 10 |
| Spoke check | Tenant C: “Verify bookkeeping and predecessor memory” → local finance archive/rules only, dry-run until authorized switch. |
| Estimate | 3 h / $15 |

### U12 — R4 Tenant F and Tenant D adoption

| Field | Contract |
|---|---|
| Repo | your-org/fleet-repo + axle runbook evidence |
| Scope / done | After ordered pins, offer once on each enabled Books spoke and create on yes. No predecessor carry. Omit bank when disconnected and explain limits. Month-end folder Books/<year>/<month>/ on connected documents; actor-ACL SharePoint cron has no user grant: use configured openSites or workspace + main on a person turn. Full actor parity waits on #1267/#333, its audit visibility and tenant gate; do not claim unattended crons inherit a human identity. |
| Depends on | U11; U8 each pin, explicit user yes. EC optional channel must not precede actor safety prerequisites from website plan. |
| Tests / evidence | Per-spoke verify/transcript, board isolation, no-Mercury path, document write/read and month-end reviewer check, four cron runs, pending approval response, drift/restart. No carry artifacts from any other tenant. |
| Merge class | b for customer fleet changes; docs alone a |
| Harness | Codex on Mac Studio, default |
| Order | R4 / 11 |
| Spoke check | Each spoke: “Prepare a synthetic close checklist” → accessible folder or explicit workspace fallback; read sources named, no inferred figures. |
| Estimate | 3 h / $15 |

### 6.1 Execution order and stop conditions

1. Refresh all bases; reuse #332/#333 and #1254/#1267 rather than duplicating them. Resolve composition/manifest changes against spoke-base 0.4.76 or later; run regen-changed-packs against the refreshed base and build/check every affected composition.
2. Implement U2, U3 (including receipts and recovery reads), U5 (including indexed collisions/state and rollback); implement U4 and U6 with their complete tests; finalize U1. The API supports no generic new files or arbitrary extra capabilities beyond these explicit contracts.
3. U7 policy and U8 release pins form one coordinated activation window after U6 schema/chart/image and template-capable packs exist. If artifact publishing/pinning is incomplete, no override activation. Retain shared destructive approval for other seats.
4. Wait on ADR-012 provision/role-switch gate; pin candidate only to fleet-canary and perform U9 plus roster-defined soak. Hub changes that affect canary may precede its tests only in their reviewed coordinated window. Stop on failed synthetic delete isolation/recovery, receipt join, board scope, indexed carry/state/rollback or credential test. A safe capability refusal cannot satisfy a successful-recovery gate.
5. Brightwire U10 dry-run comparison week → attended hand-over → apply-rules acceptance week; then U11 Tenant C; U12 Tenant F and Tenant D on ask. No customer starts with a live poster until the predecessor is disabled and dedupe state is reviewed.
6. Optional #1254 channel on actor-ACL tenant waits for #1267/#333 safety fix and required audit visibility, as the website plan specifies. Unattended document fallback works without that channel. Do not block core bookkeeping on optional channel setup.

## 7. Verification and acceptance

For implementation: `npm test` in services/control-api and services/sidecar; `npm ci && npm run build && npm test` in services/governed-gateway and the changed MCP service. Run the carry unittest command in U5, changed chart schema/render suites (including governed gateway and specialist clients), pack build/check/composition and touched skill lint/evals. Add tests that prove the failure modes in each unit; test names and paths are chosen from the refreshed implementation base rather than inventing an existing command. Re-run full required repository CI before review. This docs-only planning change validates links, unit coverage, diff hygiene and published draft/review state; it does not claim future service tests or tenant verification passed.

Reviewer opens: Astra M1–M8/m1–m2/RS31 disposition, v0.5 and COMMENT review on #1265, this single draft plan, U1–U12 card fallback, and the future evidence ledger containing per-spoke verify transcripts, exact artifact versions, projected allow-list diff, board-scope positive/negative tests, four cron results, audit request ids joined to rule/delete records, carry path/hash summaries and the two Brightwire observation windows. Never put raw tenant finance data into GitHub/card evidence. Use sanctioned verify-turns with synthetic prompts; if a required check lacks a sanctioned capability, record a support request instead of inventing remote exec.

Acceptance mapping: F1/F2/F4/F7/F10 and M8 delegation → U1/U2/U9; F3 → U3; F5/F6 → U1/U2/U3/U6/U7/U9/U10 joined evidence; A4 → U4; F11 → U2/U5/U10/U11; F12 → U5/U9/U10/U11; N1–N5 → U8–U12 with stated one-time predecessor retirement pack/fleet exceptions. Ordinary future seat creation needs no per-spoke pack PR; rollout pins, module enables and predecessor retirement do.

## 8. Cost estimate

| Kind | Estimate | Basis / cap |
|---|---|---|
| Development | about $470 LLM and 72 runner/engineering hours, plus 4 Casey hours | v0.5 unit estimates total $370 / 66 h; reserve $100 and 6 h for integration; planning estimate only, cap $705 / 1.5×, report variance and replan scope |
| Observation | two Brightwire weeks, plus roster soak | elapsed time, not continuous runner time |
| Incremental run | under $15/month per Books spoke target; $60 for four | four bounded light-context crons; measure actual usage, excluding existing Books infrastructure and separately budgeted generic canary |
| Removed cost | predecessor cron/seat after accepted hand-over | no monetary saving assumed until measured; retains only one poster |

Spend cap remains warn/audit, never a reason to halt or move a card to human review. Failure of an authorization or data-integrity check does stop that rollout independently of spend.

## 9. Risks, rollback and open questions

| Risk | Mitigation / rollback |
|---|---|
| Broad delete allow or malformed scope | U6 negative matrix + chart round-trip; remove persona override first to restore require-approval, preserving review evidence |
| Shared client writes another board | U4 object resolution; revoke write scope/grant and retain file reporting until fixed |
| Duplicate poster during cutover/rollback | disable authoritative registry cron including explicit mode, drain/verify no in-flight writes, retire or retain verified dry-run; reconcile twice and preserve workspace; reconcile post-cutover Books/state before restoring exactly one predecessor job (PRD 6.6) |
| Carry target/roster/BOOTSTRAP guard fails | stop; keep dry-run; fix rendered marker or retirement; no override flag workaround, no source deletion |
| Reconcile erases permissions/files | projector parity and persistence tests; rollback pack/API/sidecar pins together; local memory files remain |
| Pre-delete backup incomplete | refuse operation; test read/recreation for every record kind; restore manually from saved record only on reviewed instruction |
| Credential or financial detail in shared evidence | fake strings only in tests; keep review data local, publish metadata and redacted results |
| No active decided canary | U8/U9 wait for existing ADR-012 gate; request Casey only if proposing a different order |
| Actor passthrough/roster reader not available at runtime | verify actual pinned behavior; report document limits/pending state; use connected-source fallback without forging identity |
| Persona header spoof under tenant bearer (RS31) | accepted known limitation recorded in policy review; tests enforce context-bound tokens where supported; do not describe downstream signature as caller binding |

**Open for Casey:** none for planning. A2/A3/A5/A6/A7/A10 defaults adopted; A1/A4/A8/A9/A11 unchanged. U7 remains a core policy review with Casey's recorded A11 direction; attended carry stays ticketed. Canary provisioning and upstream merges are dependency gates, not reopened small decisions.

## 10. Sources

Paths below are read at axle `49368a6e`, agent-packs `9e8b735`, fleet `ffe8d6e0`, unless an explicit PR head is given.

- brightwire-ai/axle:docs/prd/accounting-specialist-prd.md on #1265, v0.5 (prior Astra baseline v0.4 `738a47a6`); local prior v0.3; original jobs/acct-specialist-impl-plan/brief.md and user's amended brief.
- The website-module and website-specialist PRD at `22e6663c`; docs/plan/website-module-and-website-specialist-plan.md; docs/plan/runtime-specialists-plan.md; docs/templates/plan-template.md.
- brightwire-ai/axle:services/control-api/src/specialists.js; services/sidecar/src/specialists.js — validation, toolsFor, document clients, renderIdentity and reconcile.
- brightwire-ai/axle:services/governed-gateway/src/{policy,server,config,types,guards}.ts — persona resolution, tier evaluation, audit and existing guards.
- brightwire-ai/axle:charts/axle-hub/values.schema.json — strict policySet schema; charts/axle-hub/templates/governed-gateway (implementation integration target).
- brightwire-ai/axle:services/mcp/{akaunting,mercury}/tools.yaml; services/mcp/planka/src/server.ts and tenant-header.ts (implementation scope target).
- brightwire-ai/axle:tools/migrate/lib/carry_persona_state.py; docs/runbooks/hub-agents.md — copy map and safeguards; tools/migrate/tests/test_carry_persona_state.py (fixture target).
- brightwire-ai/axle:docs/adr/ADR-012-generic-canary-tenant.md — role-switch gate and tenant-pack soak; docs/prd/hub-admin-kit.md and docs/skills/hub-admin/README.md — memory scope and report contract.
- Earlier hub HTTP memory reader change; charts/axle-spoke/templates/deployment-gateway.yaml; services/sidecar/src/config.js; docs/runbooks/agent-memory.md — new hub HTTP memory reader wiring.
- your-org/packs-repo:spoke-base/pack.yaml; spoke-base/skills/runtime-specialists/SKILL.md; departments/finance/skills/mercury-books-sync/SKILL.md; tools/build-pack.sh and tools/regen-changed-packs.sh.
- Related open runtime-specialist template and passthrough PRs in the packs and platform repos — open dependencies, not live features.
- your-org/fleet-repo:policies/tool-policies/default.yaml, brightwire.yaml, tenant-c.yaml, workspace-pilot-readonly.yaml, tenant-d.yaml; policies/merge-classes.yaml; hub/values.yaml; roster.yaml; spokes/tenant-a/values.yaml.
- Sign main changes: earlier platform, packs, and fleet changes — checked as adjacent work; no accounting grant assumed.

## Implementation status

- 2026-11-03 — P0 review completed; PRD v0.4 previously pushed and COMMENT review posted. This draft plan specifies future work only. No implementation unit executed, no ready/merge/tag/deploy action taken. Planka fallback prepared because Axle MCP is unavailable.

- 2026-11-03 — v0.5: rebased on axle 49368a6e; verified Astra findings against packs 9e8b7357 / fleet ffe8d6e0. Fixed all eight majors and two minors in requirements, units, dependencies and acceptance. Expanded R1 receipts/recovery reads and carry reconciliation/rollback scope; updated estimates and prepared 12 matching card texts. RS31 retained unresolved. Planning only; neither implementation nor rollout performed.
