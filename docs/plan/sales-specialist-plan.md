# Sales specialist: implementation plan

| Field | Value |
|---|---|
| Status | Draft v0.2, 2026-11-09; docs only; supersedes open draft #1356 (v0.1) after review; implementation blocked on repository review of this plan and the PRD draft |
| Source draft | Draft #1356, head `1c0d2e6`, v0.1 2026-11-05; this revision leaves #1356 untouched and a human may close it once this draft is reviewed |
| Owner | Platform engineering; spoke main owns its sales workflow |
| PRD | Sales specialist PRD, `docs/prd/sales-specialist-prd.md`, separate draft branch `agent/sales-specialist-prd-20261105` |
| Parent card | [SALES-SPECIALIST](https://boards.axle.example.com/cards/1901720573390620343) |
| Precedents | Accounting plan #1300, [accounting plan (merged)](accounting-specialist-plan.md), [accounting PRD](../prd/accounting-specialist-prd.md), [website PRD](../prd/website-module-and-website-specialist-prd.md) |
| Canary | Tenant C first, per Casey's Nov 5 #twenty-crm instruction |
| Decisions | D1–D5 Casey-approved; see section 1 |
| Estimate | about 56 runner/engineering hours across U1–U7, 2–4 attended Casey hours; about $340 planned model spend, aggregate cap $515; canary incremental run target under $10/month per spoke, to measure; planning only |

## 1. PRD review and decisions

Source review at axle `df14096d`, agent-packs `b991f8d`, fleet `f576ea40` found real CRM CRUD support but no runtime CRM entitlement/projection. The shared contract is in PRD section 8; it does not authorize edits to accounting or website here. No independent critic or runtime verification is claimed by this drafting job. Repository review and Casey's decisions are gates, not implied by publishing these drafts.

| Finding | Consequence |
|---|---|
| CRM tools do not follow from a skill name or module presence | U2 must extend entitlement, API validation and both projectors; verify actual tools after reconcile. |
| Compact template binding carries neither module grants nor jobs | U1 documents requirements, U2 wires them through actual creation; do not put imaginary API fields in template metadata and assume they work. |
| Accounting U1 #355 omitted required module data, sync/jobs and write/delete doctrine | U1/U5 compare the full sales PRD against composed artifacts. Optional jobs are explicitly disabled and tested, not silently omitted or called implemented by text alone. No reliance on accounting readiness. |
| Current queries cap results and clip JSON; no cursor | U3 supports completeness or blocks exhaustive alarms; U4 does not claim complete scans without it (see the U3 completeness contract). |
| Note/task parent creation can succeed while its link fails; REST retries writes | U3 removes blind create retries or adds proven idempotency; partial and unknown outcomes require read reconciliation. |
| CRM tier/mode grants are coarse; gateway approval-required is a 403 without approval store | Default reads/drafts. U2 offers four named write tools only through existing admin-approved capability proposal. Item approval remains a procedure unless a separate enforcement design is requested; no bypass of 403. |
| Website current automatic provisioning differs from accounting offer/yes | D1 decided: offer once, create on explicit yes. No changes to other specialists. |
| Tenant C is Teams/SharePoint/Outlook with old pack-only main instructions | U1 covers that tenant override, U4 uses main relay until destination approval; do not copy Santiago's Mattermost/Gmail defaults. |

Casey decisions — approved and recorded on the parent card; this revision records the approved values and does not reopen them:

| Decision | Casey-approved value |
|---|---|
| D1 creation consent | Main offers once and creates the sales seat only on an explicit yes. |
| D2 write scope | Read/draft default; the four named write tools are offered only through admin-approved capability proposal and used with per-item approval; no standing write rules; no delete tool; no mailbox send. |
| D3 business context and reminders | Casey owns the Tenant C business context initially; internal reminders stay off. Reminder activation is a separate later Casey decision and re-opens the destination/cadence question. |
| D4 mailbox ingestion | Deferred; not in the baseline and not silently inherited from Gmail skills. |
| D5 Brightwire coexistence | Santiago retained as Brightwire sales owner initially; any cutover is a later explicit Casey approval. |

Remaining Casey involvement is attended, not undecided: repository review of this plan and the PRD draft, canary acceptance and release scope after the U6 observation, any U7 rollout approval, any later reminder activation (D3), and any Brightwire cutover (D5). No auto-scheduling or handover while a gate is unresolved. If a unit discovers D2 requires hard server-verified item/rule approval beyond the existing procedure, revise this plan with that platform unit before writes; current generic CRUD cannot prove that boundary.

## 2. Summary

R1 delivers generic content and the missing platform paths, then verifies the exact composed pack and real client. R2 proves a read/draft seat on Tenant C with Casey-owned context and reminders off, including approved synthetic fixtures only where authorized. R3 admits one further spoke at a time after canary evidence; Brightwire keeps Santiago (D5) unless a later cutover is expressly approved. No unit, runtime change or rollout is started by this job.

## 3. Current state and research

Read an earlier merged change, open plan #1300 head `3fb3c531`, both precedent cards, #355 head `cda8b6a` template/skill plus Nov 5 failed-canary STATUS, sales #5/#87/#92, open content #80 `c33c54e3`, current sales skills and Brightwire/Tenant C pack definitions. Primary implementation paths: `services/mcp/crm/{tools.yaml,src/server.ts,src/twenty.ts,src/writemode.ts}`, Control API/sidecar specialists, template catalogs/binding, governed policy/HTTP response, fleet Tenant C modules/policy. All evidence is code/docs metadata; no live customer records, credentials or health probes.

## 4. P0 and exit gates

Before dispatch refresh main/pins; D1–D5 are approved (section 1) and are not re-asked. Identify overlapping accounting/website work and reuse landed shared facilities without expanding their scope. Verify Tenant C runtime slot/entitlement, module/server enablement, active pack/template catalog, actor mode, policy/write mode and available backplane seats. Name an operator-owned synthetic fixture and cleanup path. Stop with NEEDS CASEY on ambiguity, missing authority, credential needs or a policy gap. Credential values remain human-entered through existing integration surfaces.

Plan exit requires PRD review plus an agreed canary acceptance scope. Docs class a does not classify later services/policy changes; classify each unit from the current merge-class rules at dispatch. Follow the then-current harness/review policy; this plan launches no agent or runner.

## 5. Target design

Main offers once and creates one seat from the canonical sales template only on an explicit yes (D1). Proposed `dataAccess: crm` grants four named read tools only when both Twenty module and governed CRM are enabled. It is a new field value, not currently accepted. Both projectors and governed persona clients agree; entitlement/revocation and drift do not rely on template labels. Four write tools (`crm_create_record`, `crm_update_record`, `crm_create_note`, `crm_create_task`) are separately approved through existing extraTools checks, used with per-item approval, and continue to obey tier/mode; no standing write rules (D2). No `crm/*`, delete tool or mailbox send.

Core business context stays in authorized spoke documents and curated seat workspace state; Casey owns the Tenant C context map initially (D3) and main supplies only facts it may share, not filesystem access to its private memory. Generic skills remain tenant-neutral. Mutations have an approval reference and real readback; uncertain result/link creation remains partial/unknown until reconciled. Optional alarms use CRM tasks as source of truth, a proven complete scan, consented internal route and durable dedupe; no cron tools or standing user identity. The alarm job is delivered disabled and reminders stay off (D3) until Casey separately activates them. Customization, grants and state survive reconcile; revocation wins over old configuration.

## 6. Work breakdown

### 6.0 Topology and exclusive ownership

Named topology: Tenant C spoke main (Teams/SharePoint/Outlook) offers once and creates exactly one sales seat on explicit yes (D1). The seat is a sales-persona governed client to the Twenty CRM MCP service through the spoke governed gateway, with the four default read tools and no write/delete/send by default (D2). Repositories in play: `brightwire-ai/axle` (services, plan, evidence), `your-org/packs-repo` (templates, skills, fixtures, and the Tenant C main instruction and routing files), `your-org-fleet` (pins/policies/roster), `your-org/content-repo` (Brightwire spoke jobs in `crons.yaml`, including open alarm #80 for Santiago), `your-org/content-repo` (Tenant C spoke content; no `crons.yaml` on main). Execution: one runner per unit card; a repository reviewer per merge class; Casey for attended canary review, release scope, rollout approval and any D3/D5 change; a dispatch-named operator owns synthetic fixtures and their cleanup.

Each unit's OWNS paths below are exclusive: no path is owned by two units, and a unit never edits another unit's OWNS paths. A gap found during acceptance is routed back to the owning unit's card, not patched in place by the accepting unit. Routine units run on the default runner harness; U2 names a stronger harness for hard authorization work, with reason, following the accounting plan precedent. No harness is launched by this plan.

### U1 — Template content and module doctrine

| Field | Contract |
|---|---|
| Repo | your-org/packs-repo. your-org/content-repo was read on main (2026-11-11) and has no Tenant C main instruction or routing file, so U1 does not edit it. |
| OWNS | `your-org/packs-repo:spoke-base/skills/runtime-specialists/templates/sales/**`; `your-org/packs-repo:spoke-base/skills/crm-module/**` (this is where the follow-up scan/draft recipe lives, PRD §6.4, T13, T5) and `your-org/packs-repo:spoke-base/fixtures/crm-module.eval.yaml`; `your-org/packs-repo:spoke-base/skills/runtime-specialists/SKILL.md`; `your-org/packs-repo:spoke-base/skills/twenty-crm/**` (neutral Twenty doctrine move; that directory is not on main; the source file is `your-org/packs-repo:departments/sales/skills/twenty-crm/SKILL.md`); `your-org/packs-repo:departments/sales/skills/twenty-crm/SKILL.md` and `your-org/packs-repo:departments/sales/fixtures/twenty-crm.eval.yaml` (compatible department entry kept); `your-org/packs-repo:tenants/tenant-c/defaults/personas/main/AGENTS.md`; `your-org/packs-repo:tenants/tenant-c/defaults/agents.local.json5` (main `skills` and `subagents.allowAgents` only); `your-org/packs-repo:tenants/tenant-c/pack.yaml` (main `skills`, `delegation.spawnTargets`, and the AGENTS.md `files:` hash only; `crons:` stays `[]`). No `crm-follow-up` path. No other unit's paths. |
| Scope | Add the sales template files; new crm-module skill, its eval fixture, and the follow-up scan/draft recipe inside crm-module. Runtime-specialists creation/gap/verify/drift guidance in `spoke-base/skills/runtime-specialists/SKILL.md`. Move neutral Twenty doctrine to `spoke-base/skills/twenty-crm/**` while retaining the department `twenty-crm` skill and `departments/sales/fixtures/twenty-crm.eval.yaml`. Register files/hashes, build affected composed packs. Update Tenant C main's stale pack-only creation sentence and delegation table in `tenants/tenant-c/defaults/personas/main/AGENTS.md`, the main skill and allowAgents lists in `defaults/agents.local.json5`, and the matching main `skills` and `delegation.spawnTargets` in `pack.yaml`. No persona activation. No `spoke-base/skills/crm-follow-up/**`. |
| Must include | All PRD T1–T13, F1–F7 instructional contracts, six workflows, context/source map and workspace review/state layouts, exact four-read/four-write/one-excluded-delete map, L0–L3, receipts/unknown results, actor privacy and delegated restrictions. The follow-up scan/draft recipe, including the disabled optional alarm specification and consent/cost/dedupe procedure, is part of crm-module; do not claim a default cron (D3: reminders off). No mailbox/ingest dependency in baseline (D4). |
| Depends | Reviewed PRD and D1/D2 (approved). Content can be developed first but cannot be called usable or rolled out until U2–U5. |
| Verify | Pack validation/build/hash/lint/evals; actual loader accepts shipped path and skills; bootstrap size; no stale placeholders. Fixtures cover schema-first, all six workflows, stale approval, missing context, refused send/delete, delegated bypass denial and customization retention. Confirm Santiago retains existing skills/grants and the sales department still composes. |
| Class | b for manifests, subject to effective path classification at dispatch |
| Harness | Default runner |
| Estimate | 10 h / $60, cap $90 |
| Rollback owner | Owning runner: revert the template/skill/content commits and rebuild affected packs; nothing is deployed before U2–U5, so no runtime rollback. |

### U2 — CRM entitlement, lifecycle and both projectors

| Field | Contract |
|---|---|
| Repo | brightwire-ai/axle |
| OWNS | `services/control-api/src/specialists.js` and its tests, `services/sidecar/src/specialists.js` and its tests, and the entitlement-side manifest/chart copies for the four default read tools. Does not edit `services/mcp/crm/**` (U3). |
| Scope | Add validated CRM dataAccess entitlement from explicit Twenty module + enabled governed CRM, defaults/read-only projection, main offer/create/update path and duplicate-role checks. Extend actual Control API and sidecar projectors, persona-tagged governed loopback client generation, filters/restart/revocation cleanup and drift/audit reporting. Handle supported ls/edit workspace needs explicitly without copying website browser/publish capabilities. Keep template binding separate from authorization. |
| Write path | Four named write extraTools require existing admin proposal approval; pending grants do not project. Per-item approval procedure per D2; no standing write rules. Preserve revocation after rebuild/restart and explicit policy denies. No auto mode increase or persona destructive override. If effective gateway/read mode denies writes, state the limit. No local file treated as transactional item authorization. |
| Depends | U1 contract; D1/D2 (approved). Rebase against accounting module-entitlement changes if landed; do not duplicate or silently depend on an unmerged PR. |
| Verify | API + both projectors + sidecar client fixtures: module off/server off/missing CRM/no credentials/read-only/pending/approved/revoked; actual tool names and headers; entitlement narrowing after module removal, two reconciles and restart; exact 4 default reads and 4 opt-in writes, no delete/send wildcard. Real create/load validation checks compact catalog limitations. Existing website/accounting/doc clients unaffected. |
| Class | b services; any core authorization paths require their higher effective class and review |
| Harness | Claude Code Opus — hard: entitlement and projector authorization across two services |
| Estimate | 14 h / $80, cap $120 |
| Rollback owner | Owning runner: revert the merge; projectors drop the CRM entitlement on the next reconcile. No sales seat exists before U6, so no seat-level rollback is needed. |

### U3 — CRM completeness, partial outcomes and mutation evidence

| Field | Contract |
|---|---|
| Repo | brightwire-ai/axle; agent-packs only for separately reviewed final tool guidance if contract changes |
| OWNS | `services/mcp/crm/**` including `tools.yaml`, `src/server.ts`, `src/twenty.ts`, `src/writemode.ts` and tests, plus the mirrored manifest/chart contracts for CRM tool schema. Does not edit projector paths (U2). |
| Completeness contract | U3 delivers exactly one of: (a) pagination/cursor support with explicit hasMore/truncation metadata so a full due-task scan finishes under the promised record depth, verified by a >100-task multi-page scan with no skipped or duplicated ids; or (b) a tested explicit truncation signal proving a full scan cannot finish. Under (a), due-task scans are complete and U4/U5 may accept exhaustive-alarm behavior. Under (b), exhaustive alarms are unsupported: U4's optional job stays disabled and U5's acceptance records bounded reads only. Bounded interactive reads are never accepted as full-scan completeness, and a partial scan is never reported as an empty result set. This contract reconciles the finding ("support completeness or block exhaustive alarms") with U3/U4/U5 acceptance: the acceptance criterion is the delivered path, not an assumed complete scan. |
| Scope | Implement the completeness contract above. Respect record depth as promised or expose the limit. Handle parent/link outcomes explicitly, with ids and separately verifiable relation status. Remove blind retry of non-idempotent creates or implement proven server idempotency; reconcile unknown outcomes before retry. Provide receipt/request correlation through the real governed model-client path or accurately state its limit. |
| Depends | U1 workflow contract, D2 (approved); can be built after U2 baseline. No delete/restore/merge tools requested. |
| Verify | More than 100 tasks and large bodies; under path (a), complete multi-page scan without skipped/duplicated ids, clipping signals, max-page failure/timeout, query depth; under path (b), the truncation signal is surfaced to the caller and the alarm path is recorded unsupported. Inject 429/5xx after create commit, lost response, link failure and duplicate note key across 24 hours. Actual client reports success/partial/unknown and rereads before retry; joined local approval evidence + gateway metadata without central business payload logs. |
| Class | b service/manifest; refresh classification at dispatch |
| Harness | Default runner |
| Estimate | 12 h / $70, cap $105 |
| Rollback owner | Owning runner: revert the merge and roll the CRM manifest/chart contract copies back together in one reviewed PR. |

### U4 — Follow-up procedure and optional alarm integration

| Field | Contract |
|---|---|
| Repo | your-org/packs-repo for the eval fixture; your-org/content-repo for the disabled opt-in job declaration. Not your-org/content-repo (that `crons.yaml` is Santiago's, D5). |
| OWNS | `your-org/packs-repo:spoke-base/fixtures/sales-follow-up-job.eval.yaml` and `your-org/content-repo:crons.yaml` (not on main; create it). No `spoke-base/skills/crm-follow-up/**`. No other unit's paths. |
| Scope | The follow-up scan/draft recipe stays in U1's crm-module (PRD §6.4, T13, T5). This unit delivers the eval fixture and the disabled opt-in job declaration only. The declaration file is `your-org/content-repo:crons.yaml` (`apiVersion: axle.dev/v1`, `kind: SpokeCrons`, the path `tools/migrate/crons-import.sh` reads: `crons.yaml` at the root of `brightwire-ai/<slug>-content`), one weekday follow-up job with `enabled: false` until a later D3 destination and cadence consent. Do not import it and do not add it to `tenants/tenant-c/pack.yaml` `crons:` (U1; that list stays `[]`). Fleet `spokes/tenant-c/values.yaml` prunes `axle.tenant-c.*` jobs that are not in the pack `crons:` list and the pack-crons applier enables every job in that list, so a live job waits for the later activation. No cron management tool, no mailbox send (D4), and drafting a reminder does not complete the task. Tenant C main relay or an approved internal Teams destination; do not copy Santiago's Mattermost channels or alarm #80. |
| Depends | U1–U3 and a later D3 activation for enablement; the disabled declaration may land without activation. If U3 delivered path (b), the job is recorded unsupported and enablement is blocked, not silently degraded. |
| Verify | Due/overdue/today/timezone/DST, no tasks, partial scan not reported as empty, repeated run/restart/version change, revoke consent, missing destination, no actor on cron, main relay approval and cost guard. No parallel owner or duplicate alarm/import. No existing content jobs changed. Complete-scan acceptance applies only under U3 path (a). |
| Class | Per effective content/pack paths; classify before separate implementation PRs |
| Harness | Default runner |
| Estimate | 4 h / $25, cap $40 |
| Rollback owner | Owning runner: the job is disabled by default; revoke any consented job declaration in the content repo and confirm no scheduler resumed. |

### U5 — Full contract acceptance and release candidate

| Field | Contract |
|---|---|
| Repo | brightwire-ai/axle (evidence) |
| OWNS | `docs/evidence/sales-specialist/release-candidate/**` (matrix and evidence). Gaps found in other repositories are routed back to the owning unit's card; U5 does not edit another unit's OWNS paths. |
| Scope | Assemble release candidate; compare final composed artifact and effective API/session tools to every T/F contract. Use existing test harnesses plus meaningful end-to-end fixtures. Produce a requirement-to-file/test/evidence matrix; omitted capabilities are blockers or explicit approved deferrals. |
| Depends | U1–U3; U4 fixture and disabled-job checks always, enabled-job tests only after a later D3 activation |
| Verify | F1–F7; missing module/skill/client fails release; template catalog version/digest and custom context retained across updates. Real model client can perform approved synthetic note/task creation plus link readback and update, no delete/send. Evidence of no mutation under read/draft/pending/denied modes, no delegation workaround, no persistent actor identity. Scan-completeness acceptance matches the delivered U3 path: (a) complete-scan evidence or (b) an explicit unsupported-alarm record. Operator owns fixture cleanup. |
| Class | Highest affected path; no service acceptance inferred from static fixture text |
| Harness | Default runner |
| Estimate | 8 h / $50, cap $75 |
| Rollback owner | Owning runner: evidence is docs-only; any code gap routes to the owning unit's rollback owner. |

### U6 — Tenant C canary pin, onboarding and observation

| Field | Contract |
|---|---|
| Repo | your-org-fleet (pins/entitlement), approved spoke content for optional config; acceptance report in axle docs |
| OWNS | your-org-fleet pin/entitlement files for the Tenant C canary and `docs/evidence/sales-specialist/tenant-c-canary/**` in axle. No other unit's paths. |
| Scope | Only after U5 and approvals: prepare immutable pack/service pins, verify slot/roster and API reachability, onboard the Casey-owned context source map (D3), main creates/updates one sales seat under D1 (offer once, create on yes), read/draft default, reminders off. Do not change accounting/website seats or re-enable parked finance. No policy weakening. |
| Depends | U5 + approved D1/D2 + Casey-owned D3 context map; optional alarm enablement separately waits a later D3 change and U4 |
| Verify | PRD F8, including its cold-start SPECIALISTS.md routing acceptance verbatim: after seat creation and again after a cold start (sidecar restart plus a fresh main session with no cached state), the composed `SPECIALISTS.md` and `main/SPECIALISTS.md` show exactly one sales block with the intended delegate-when/reads/lane/send-or-spawn guidance; a cold-start main session actually routes a CRM question to the seat through that block; the seat's answer stays inside its boundaries; and retire/reconcile removes the block with no stale or duplicate entry. Also the rest of F8: a live Tenant C dry-run demonstrates CRM reads, document access, effective-main routing/delegation and proposals. Installed digests/catalog, actual CRM schema and bounded read, permitted docs, and absent write/send/delete by default. Approved synthetic actions only if separately authorized; approved synthetic fixture cleanup is operator-owned, never a new sales delete grant; no real-customer mutations as a smoke test. Observe five business days before rollout; track false match, omissions, denials, latency/cost and unknown writes. |
| Rollback | Freeze new work, drain, revoke extraTools/job declarations in authoritative registry/content/fleet, reconcile twice/restart, retain context/review/dedupe/memory and verify no resurrected client/job. Never delete customer records to roll back a seat. |
| Rollback owner | Dispatch-named operator executes the rollback above; Casey approves any step that touches customer-visible state. |
| Class | Fleet/content effective rules; no deploy/creation authorized by this docs PR |
| Harness | Default runner; Casey attends creation and the observation closeout |
| Estimate | 6 h / $40, cap $60 |
| Closeout | Operator-owned canary acceptance report in the OWNS evidence path; feeds the section 9 retro before any U7 approval. |

### U7 — Opt-in rollout and Santiago handover gate

| Field | Contract |
|---|---|
| Repo | your-org-fleet/agent-packs/individual spoke content, only as actually needed |
| OWNS | your-org-fleet rollout/registry entries for the approved spoke, the spoke-local content/pack files it actually needs, and Brightwire carry files only under a later D5 cutover approval. No other unit's paths. |
| Scope | One further approved CRM spoke at a time with refreshed entitlement/policy/context and the same acceptance. Brightwire retains Santiago as sales owner initially (D5). Under a later D5 yes, inventory Santiago's broader SOW/proposal/mail duties and jobs (#80 may still be unmerged), agree retained ownership, carry spoke-local memory plus active approvals/cursors/dedupe state, drain old writer before switching. No cross-spoke state copy. |
| Depends | U6 clean observation/report, explicit rollout approval; Brightwire cutover additionally D5 and attended carry design |
| Verify | One writer/alarm/ingestion owner, preserved pending reviews and indexed memories, no new Gmail/send rights, no global department retirement. Restore old registry/job ownership and pins safely under rollback with two reconciles; ensure only one scheduler resumes. |
| Rollback owner | Owning runner with the fleet admin: restore old registry/job ownership and pins, two reconciles, exactly one scheduler resumes; Casey approves any Brightwire-visible rollback step. |
| Class | Reclassify actual scope; policy widening/carry gates require the designated human review |
| Harness | Default runner; Casey executes any attended Brightwire carry |
| Estimate | 2 h / $15, cap $25 |

### 6.1 Build order and stop conditions

1. Repository review of this v0.2 plan and the PRD draft; D1–D5 are Casey-approved (section 1) and are not re-asked. This revision supersedes draft #1356 after review; #1356 is left untouched and may be closed by a human.
2. U1 content first. Its merge/release alone is not a functional sales specialist.
3. U2 entitlement/projection, then U3 completeness/outcome support; update U1 doctrine only for actual final tool contracts.
4. U4 eval fixture and disabled opt-in job declaration after completeness support; the scan/draft recipe is U1's crm-module. Activation is a separate later D3 decision, with an explicit unsupported-alarm record if U3 delivered path (b).
5. U5 full artifact/real-client acceptance; final gap matrix is the release gate.
6. U6 Tenant C only, then five business days of observation; stop/escalate on ambiguity or unsafe outcome. Retro per section 9 before any rollout approval.
7. U7 sequential opt-in rollout after canary review; Brightwire handover remains separately gated on D5.

No child cards, runners or units are created/dispatched by this planning job. Existing upstream changes are dependencies to recheck, not blanket permission to merge them.

## 7. Definition of done, closeout and retro

Each unit's owning runner closes its card with: final head, exact files/contract scope, validations actually run, unresolved gaps, approvals needed, spend against the section 8 estimate/cap, and rollback evidence. U1 must report missing runtime capabilities until U2/U3/U5 pass. A successful read-only canary is not approval for standing rules, destructive tools or customer sends.

Closeout ownership: unit cards close with their owning runner's report; the U6 canary acceptance report is owned by the dispatch-named operator in the U6 OWNS evidence path; release closeout (parent completion) is owned by platform engineering and requires Casey's agreed release scope, the Tenant C acceptance report and the rollout decision. This job's completion means only the two docs draft PRs and a final status/report.

Retro: platform engineering runs a retro with Casey after the five-business-day canary observation — false matches, omissions, denials, latency/cost, unknown writes, and (while off) confirmation that no reminder behavior occurred. It is recorded on the parent card before any U7 rollout approval. A Santiago handover retro happens only if a D5 cutover is later approved. Rollback evidence from any executed rollback is reviewed in the same retro.

## 8. Cost estimate and run-cost basis

| Kind | Estimate | Basis / cap |
|---|---|---|
| Development (U1–U7) | about $340 model spend, 56 runner/engineering hours, 2–4 attended Casey hours | per-unit estimates ($60/$80/$70/$25/$50/$40/$15) sum to $340; per-unit caps ($90/$120/$105/$40/$75/$60/$25) sum to the aggregate cap $515. 1.5× of $340 is $510; the extra $5 is per-unit rounding (U4 $40 vs $37.50, U7 $25 vs $22.50). The $340 estimate sits inside the PRD §9 model-spend range of $250–500. The cap is a warn/audit trigger, not a halt. Variance is reported and scope replanned. |
| Canary observation | five business days on Tenant C | elapsed observation; its model spend counts inside U6's estimate/cap |
| Incremental run | target under $10/month per sales spoke, to measure | basis: one seat doing bounded on-demand reads plus item-approved writes only; reminders off (D3) so the baseline has no scheduled model spend; excludes existing spoke, Twenty CRM and gateway infrastructure; measured during the U6 observation |
| Reminder activation | not estimated | any later D3 activation re-opens U4 enablement with its own spend estimate and cap |

Spend caps remain warn/audit, never a reason to halt or move a card to human review. Failure of an authorization or data-integrity check does stop that rollout independently of spend.

## 9. Rollback ownership

| Unit | Rollback owner | Action |
|---|---|---|
| U1 | Owning runner | Revert template/skill/content commits, rebuild affected packs; nothing deployed before U2–U5 |
| U2 | Owning runner | Revert merge; next reconcile drops the CRM entitlement; no seat exists before U6 |
| U3 | Owning runner | Revert merge and mirrored manifest/chart contract copies together in one reviewed PR |
| U4 | Owning runner | Default disabled; revoke any consented job declaration and confirm no scheduler resumed |
| U5 | Owning runner | Docs-only evidence; code gaps route to the owning unit's rollback owner |
| U6 | Dispatch-named operator, Casey approval for customer-visible steps | Execute the U6 rollback contract: freeze, drain, revoke declarations, two reconciles/restart, retain state, never delete customer records |
| U7 | Owning runner with fleet admin, Casey approval for Brightwire-visible steps | Restore old registry/job ownership and pins, two reconciles, exactly one scheduler resumes |

All rollbacks land as reviewed PRs in the owning repository and respect merge classes; no rollback deletes customer data or another specialist's configuration.

## 10. Sources

The PRD source list pins primary code and precedents. Additional planning evidence: [CRM code](https://github.com/brightwire-ai/axle/tree/df14096d/services/mcp/crm), [specialist API](https://github.com/brightwire-ai/axle/blob/df14096d/services/control-api/src/specialists.js), [sidecar](https://github.com/brightwire-ai/axle/blob/df14096d/services/sidecar/src/specialists.js), [sales pack](https://github.com/your-org/packs-repo/tree/b991f8d/departments/sales), [Tenant C policy](https://github.com/your-org/fleet-repo/blob/f576ea40/policies/tool-policies/tenant-c.yaml), [merge classes](https://github.com/your-org/fleet-repo/blob/f576ea40/policies/merge-classes.yaml), sales alarm #80. The Nov 5 accounting canary STATUS records why #355 was stopped; neither that PR nor an accounting canary is assumed complete. This v0.2 revises draft #1356 head `1c0d2e6`; the D1–D5 approved values come from the parent card record.
