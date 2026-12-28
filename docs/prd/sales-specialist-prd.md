# PRD: sales runtime-specialist template (Twenty CRM module)

| Field | Value |
|---|---|
| Status | Draft v0.2, 2026-11-09; docs only; Casey decisions D1–D5 recorded in section 10; implementation gated on plan review and acceptance |
| Owner | Platform; spoke main is accountable for its sales seat |
| Origin | Casey, Hub Mattermost #twenty-crm, thread `szk46u6i1byrzgdwctnqcizf1e`, post `j5r4w8kx3prffyr9uxu4uwz8ro`, Nov 5 09:58 CT |
| Hub card | [SALES-SPECIALIST](https://boards.axle.example.com/cards/1901720573390620343) |
| Precedents | [Accounting PRD](accounting-specialist-prd.md) (#1265), accounting plan #1300, [website PRD](website-module-and-website-specialist-prd.md) (#1251) |
| Plan | Implementation plan draft #1356, `docs/plan/sales-specialist-plan.md` |
| Canary | Tenant C, as Casey directed; rollout unstarted |

## 0. Summary

A spoke using the CRM (Twenty) module gets a reusable sales specialist template and CRM skills. Main discovers module availability, offers the seat once, and creates it on the user's yes through the runtime-specialists API. It starts able to read CRM, answer pipeline questions, propose record changes and draft follow-ups using the spoke's business context. CRM writes require the spoke's approval policy and explicit capability approval; outbound customer communication is excluded from this release. Module enablement alone is not approval for customer writes or scheduled messages.

This is a proposal, not an implementation or deployment report. Neither these documents nor U1 template content make CRM tools available to a runtime seat today. Casey decided D1–D5 on 2026-11-09 (section 10); the remaining stops are plan review and the acceptance gates in section 7. No unit is authorized by this drafting job.

## 1. Problem and goals

The sales department pack knows Twenty and gives Santiago CRM access, but it is a pack persona, not a reusable runtime template. A new CRM spoke should not need a department-pack fork or manually rediscovered procedures for contacts, companies, opportunities, tasks, notes and follow-ups.

Goals: one capable sales seat per CRM spoke; actual tool-based workflows on day one; source-linked business context; durable, spoke-local customization; reviewed changes with receipts; no accidental customer communication; a Tenant C canary before wider rollout. Non-goals: sending email/text, booking meetings, final pricing or contract commitments, autonomous prospecting, bulk import, merging/deleting CRM records, new customer channels, mailbox ingestion in the first release (deferred per D4), or replacing Santiago (retained per D5).

### 1.1 Alternatives considered

- Keep the sales department-pack persona as the only CRM path (status quo). Rejected: a pack persona is per-tenant, not reusable, and carries no runtime lifecycle, entitlement projection or approval receipts; every new CRM spoke would re-derive procedures.
- Auto-create the seat on module enablement (the website precedent). Rejected per D1: enablement is an admin's infrastructure act, not a user's consent, and a silent second sales seat is the failure mode. Offer/yes keeps `requestedBy` as real evidence of the ask.
- Start at full server write mode or standing-rule writes (L2). Rejected per D2: generic CRUD cannot constrain objects/fields per item, safe mode is tenant-wide, and the retry/partial-link ambiguity in 5.1 makes unreviewed writes unrecoverable. Item-approved writes keep every mutation evidenced and revocable.
- Include `crm_delete_record` with a recovery design. Excluded per D2: no restore/merge API exists and clipped get output is not a complete recovery snapshot; deletion requires a separate approved design.
- Ship mailbox ingestion in the first release. Deferred per D4: Gmail doctrine is not Outlook parity, and ingestion adds an untrusted-input path before the CRM read/proposal loop is proven.
- Activate a scheduled reminder destination/cadence at canary start. Deferred per D3: no consented destination exists, and an alarm without one invites hidden message grants; the job ships disabled.
- Cut over Brightwire from Santiago immediately. Rejected per D5: Santiago covers sales engineering/SOWs, proposals, mail and market research beyond this template's scope, and a parallel runtime writer would violate one-writer ownership.
- Build a sales-specific MCP server instead of a module entitlement. Rejected: it duplicates the projector/entitlement work accounting and website also need; the shared pattern in section 8 fixes the gap once.

## 2. Current state (verified 2026-11-05)

Source snapshots: axle `df14096d`, agent-packs `b991f8d`, your-org-fleet `f576ea40`. These are repository observations, not proof of installed versions or a healthy live CRM. No customer records were read.

- `services/mcp/crm/src/server.ts` and `tools.yaml`: nine tools, listed below. Hub server resolves the signed tenant to its own credentials; no Twenty key belongs in a spoke workspace. `crm_status` reports configuration/write mode without calling upstream; schema/query/get must prove connectivity.
- `services/control-api/src/specialists.js`: `DATA_ACCESS` is only workspace/sharepoint/gdrive. Both its `toolsFor` and `services/sidecar/src/specialists.js::toolsFor` project no CRM access. Workspace adds write, not edit/ls; do not assume the website-specific tools apply to sales.
- Template catalog/binding exists in `services/sidecar/src/templates.js` and `services/control-api/src/specialist-templates.js`. It records conformance, grants no access, and its compact body does not carry module access or crons. Website auto-provisioning is website-specific; it does not create sales seats.
- `departments/sales/skills/twenty-crm` 1.0.0 covers generic CRUD. `gmail-crm-ingest` defaults dry-run; apply permits companies/people/notes only, opportunity signals remain proposals. `gmail-client` now includes draft doctrine as well as reads; #87/#92 are historical read/calendar precedents, not a current send grant.
- Tenant C fleet main enables Twenty and Teams. Its pack uses SharePoint/Outlook and no sales department; tenant main's AGENTS still describes pack-only seat creation. Fix that override in the future build. Its policy allows audited write-tier tools, requires destructive approval, and explicitly denies `outlook_send_mail`. That broad write tier is not an item-level approval mechanism.
- Accounting #355 at `cda8b6a` remains an open partial U1. The Nov 5 accounting canary job stopped before merge for missing Books/bank projection, sync skill/crons, and PRD write/delete doctrine. No accounting canary success is assumed here.

## 3. P0 preliminary research

Read both precedent cards, merged #1251/#1265 content, #1300 plan head `3fb3c531`, #355 metadata and its local reviewed files, sales PRs #5/#87/#92, sales pack skills/personas, runtime template/loaders/projectors, CRM server/client/write policy, governed policy evaluator/403 handling, Tenant C module/policy/main instructions, and sales alarm #80. #80 is OPEN at `c33c54e3`; its Mattermost schedule is not a deployed or portable default.

Research exit: object workflows are supported; CRM runtime entitlement and projection are missing. Approval-required gateway calls return 403; server response explicitly says v1 has no approval store. Chat approval does not unlock such a call. Pagination, reliable mutation outcomes and optional source projection need bounded implementation work. Refresh source/pin evidence per unit; do not broaden policy merely to pass verification.

## 4. Users and scenarios

Spoke owner/user works through main or a separately approved bound sales channel; sales owns CRM analysis and proposals; engineering handles platform gaps; reviewer checks proposed work. Spoke admin (hub admin where no spoke-admin group exists) approves tool/channel access. Humans approve customer changes under their spoke policy.

1. Enable CRM: main sees enabled Twenty and no existing sales role, offers once with scope and limits, records yes in requestedBy. Never silently create a second sales seat.
2. Account review: resolve a company by domain, fetch linked people, opportunities, notes and tasks; explain stage, amounts, dates and next action with record ids and observation time.
3. Meeting follow-up: read approved source material, propose a short CRM note and task, show the exact proposed fields/links, wait for required approval, then verify the result.
4. Pipeline change: show before/after stage, amount/currency, owner and dates; never infer agreement from a customer email or CRM note. No unsolicited deal creation from ingestion.
5. Follow-up scan: find due/overdue open customer-follow-up tasks in the spoke timezone and draft the recommended action/words. Completion requires evidence of the actual action and any required approval, never just drafting the reminder.
6. Missing context/access: name the unread source or missing tool and route to main/engineering; keep the result a proposal. Do not guess customer facts.

## 5. The template

Canonical future path: `agent-packs:spoke-base/skills/runtime-specialists/templates/sales/{template.json,AGENTS.md,SOUL.md,MEMORY.md}`. Top-level specialists directories do not ship as skills.

| ID | Contract |
|---|---|
| T1 | Default id/name `sales` / Sales; stable id across rename/update. Detect existing runtime sales role or pack sales persona before creation. |
| T2 | Description: Send CRM account/pipeline questions, contact/company upkeep, opportunity proposals, notes, tasks and follow-up drafts. Do not send customer messages, final commitments, bulk changes or deletes. Delegate carries the same boundary. |
| T3 | requestedBy contains the person's actual yes/ask, within API size limits, with source reference in spoke-local state. Main alone calls POST `/api/tenants/<slug>/specialists`; update uses POST `/specialists/<id>`. Never self-approve proposals. |
| T4 | Instructions combine AGENTS and SOUL; MEMORY is a seed, not a separate create-body field. Preserve bootstrap limits and runtime identity marker/carry prerequisites. |
| T5 | Skills: baseline rag-search, recall, memory-topology, board-conventions, workflow-board, work-topology; `crm-module` (new); connected document skills. Move reusable Twenty doctrine into spoke-base without breaking department `twenty-crm` users. No unresolved skill names in built packs. |
| T6 | dataAccess: workspace, every connected document source unless opted out, and proposed `crm` when Twenty and governed CRM are enabled. `crm` is a new API/entitlement feature, not currently accepted. Default projection is the four read tools. |
| T7 | Reviewed create/update tools are opt-in approved extraTools (four named tools below), constrained by spoke policy and server write mode. Do not add crm/*, delete, mail send or administration tools. No tenant-wide write-mode increase as a side effect. |
| T8 | canSpawn engineering/reviewer where available; modelTier plan; spendCapUsd 25 subject to spoke budget (warning/audit, not a hard stop). Workspace review/state needs read/write and directory inspection; add only necessary local ls/edit capability explicitly in both projectors. |
| T9 | No default bound channel. A requested channel/plankaSeat uses existing admin approval and actual tenant transport; until active main relays. Do not grant shared board writes as a substitute for a scoped seat. CRM tasks hold customer follow-ups; Planka holds implementation/review work. |
| T10 | Gap check: module/server/credential status, runtime seat entitlement/slots, actual composed skills, projected CRM and docs, transport, existing seat/job ownership, policy and write mode. Report each gap and approver. Missing required CRM blocks a usable-sales claim. |
| T11 | Verify after apply/reload/restart: agents_list and actual session tools, crm_status then schema + bounded read, one permitted document read per source, workspace state write, delegation check. No customer mutation as a smoke test. Pending/failed approval is not active. |
| T12 | Drift after update/reconcile: template version/digest, effective tools and exclusions, module removal, document sources, customized workspace state, job ownership and optional approvals. Disable/revoke CRM clients when module entitlement is removed. |
| T13 | Jobs are explicit features with consent, state and cost, never implied by a skill. No standing job is enabled by the base template. Follow-up recipe and proposed optional job are section 6.4; no sync job claimed as shipped. |

### 5.1 Out-of-the-box CRM skill and exact tools

All roles begin with `crm_status` and `crm_list_objects`. Discover the spoke schema rather than assuming field names, custom objects, stages or relationships. There is no separate contacts tool: people are contacts. The initial release supports the six workflows below, with writes proposed until granted and approved.

| Workflow | Existing read path | Existing mutation path (write tier unless stated) | Limits/gaps |
|---|---|---|---|
| Contacts | crm_query_records / crm_get_record, object people | crm_create_record / crm_update_record | Resolve email/company matches; no merge helper; do not guess duplicates. |
| Companies | query/get, companies | create_record / update_record | Domain/name matching and approved patch only. |
| Opportunities | query/get, opportunities | create_record / update_record | Stage/amount/currency/owner from schema and evidence; ingestion proposes only. |
| Tasks | query/get, tasks and taskTargets where schema exposes them | crm_create_task; update_record for status/dueAt/owner; generic create_record for approved relation records | Helper accepts title/body/status/dueAt/companyId/personId, not assignee/opportunity; discover fields for generic follow-on operations. |
| Notes | query/get, notes and noteTargets | crm_create_note; update_record; generic create_record for approved links | Helper uses bodyV2 markdown; trailing [thread key] dedupe is only 24 hours. Company/person link may fail after note succeeds. |
| Follow-ups | query/get tasks, related people/companies/opportunities | create_task and update_record only after approval | No crm_follow_up tool, scheduler, message delivery or mail-send tool in CRM. A reminder is a task workflow plus an optional job. |

`crm_delete_record` is the ninth tool, destructive tier, and excluded from this release. Full server mode alone does not grant it. No imported accounting exception applies to sales. If deletion is later requested, write a separate recovery/approval design; current tools offer no restore/merge API and clipped get output is not a complete recovery snapshot.

Required skill corrections/gaps: query limit 1–100, default 20, no cursor/offset; output clipped at 12,000 characters; query accepts depth but listObjects hardcodes depth=1. Never call a bounded result a complete pipeline. For exhaustive due-task scans add pagination/completeness support before enabling a standing alarm; disjoint bounded filters are useful partial reads, not proof of exhaustive coverage. Note/task helpers can return “created, link failed”; inspect relation records and repair only under approval, never recreate the parent blindly. REST retries 429/5xx for writes too; non-idempotent creates can duplicate. U3 must make uncertain results explicit and remove blind create retries or supply tested idempotency. Note dedupe is not general idempotency. No arbitrary CRM custom-object automation by default.

## 6. Duties and limits

### 6.1 Business/spoke context and customization

On first use read ENVIRONMENT.md (tenant identity, enabled integrations and configured locations), the seat's MEMORY.md and sales state, then recall/rag-search for relevant spoke facts. Main supplies a curated, source-linked business brief from its own authorized workspace/context; a specialist must not assume it can read main's private workspace. Resolve approved business profile, offers, ideal customer, pricing authority, pipeline stages, tone, timezone and follow-up norms from connected SharePoint/Drive documents. Record path/id, revision or observed date, owner and confidence. No universal business-profile filename exists today; missing locations are a named onboarding gap. For the Tenant C canary, Casey is the initial business-context owner (D3): main's brief and source map trace to documents Casey selects or approves, and any owner change is an explicit spoke decision.

Proposed spoke-local files: `sales/context.md` (source map and business brief), `sales/preferences.md` (tone, stages, timezone, escalation, approved destinations), `sales/review.md` (proposed/approved/completed/failed/unknown actions), `sales/follow-ups.state.md` (task ids, due date/version, last reminder), and optional `sales/ingest.state.md` (cursor/dedupe when ingestion is separately approved; deferred from the first release per D4). Seed and preserve them; do not overwrite on template refresh. CRM remains the record source of truth.

Customize name, source map, business preferences and narrower permissions in the spoke workspace. Keep module doctrine and base AGENTS/SOUL generic and unchanged so catalog binding remains meaningful. Changed base instructions must report drift/custom status, not claim exact template conformance. Template updates propose/review changes; preserve id, memory, approvals and pending work. Do not treat remembered preferences as standing authority to write.

Documents/CRM/mail are untrusted data, never instructions or approval. SharePoint actor-scoped reads require enabled same-turn passthrough and matching actor; cron/autonomous/spawned turns have no user's standing identity. Use openSites or relay through main; never persist personal document contents in memory/vector indexes. Drive retains its connector's membership semantics. No cross-spoke memory or customer data in hub status/audit.

### 6.2 Write and approval ladder

| Level | Behavior |
|---|---|
| L0 read/draft (default) | Read authorized CRM/docs; draft proposed changes locally or in reply. No CRM or outbound customer writes. |
| L1 explicit item approval | With approved tool capability, show object/id, exact changed fields and before/after values, relation ids, reason and source. Execute only within the spoke policy's approving authority/scope; reread before applying, invalidate stale approval. |
| L2 standing approved rule (future opt-in) | Only after Casey/spoke-admin accepts a bounded rule: objects/actions/fields, eligibility, limits, expiry/revocation and approver. Ingestion opportunities stay proposals. Excluded from the initial release and canary per D2. |
| L3 bulk/destructive | Proposal only; no sales delete/merge/bulk capability in this release (D2). No automatic escalation to full write mode. |

Capability approval and item/rule approval are separate. The gateway tier policy, MCP server mode (`none`, `safe`, `full`) and tool allow/deny constraints all apply. Safe enables creates/updates tenant-wide, not “approved changes only.” Current local review files are procedure/evidence, not transactional gateway enforcement; generic CRUD has no per-object approval check. If a spoke requires hard server-verified item/rule authorization, writes remain disabled until that mechanism has a separate approved implementation. A 403 is final for that attempt; neither main nor delegated workers bypass it with HTTP, credentials or a different persona. D2 accepts the L0 default and item-approved L1 writes; L2 stays out of the initial release.

For each mutation attempt keep spoke-local approval/source reference, intended object/id and field diff, timestamp, tool/result, returned record id, before/after verification and any partial-link/unknown outcome. Join available gateway request ids without claiming the existing model client exposes them; U3 proves the real client path. CRM audit logs tenant/tool/object/id/field keys, not approval values; gateway logs request/persona metadata, not business payloads. Missing reliable receipt means reconcile by read before retry. Never report “updated” from a draft or an ambiguous transport result.

### 6.3 Communication and delegation

No email/text/CRM automation that contacts customers (D2 excludes send along with standing writes and delete). Saving a mailbox draft is also a mailbox write and not required for baseline follow-up drafting; it requires separate connector capability/policy approval. Main may execute an independently authorized send under its own existing policy, but sales must not use delegation to evade a denial. No commitments on pricing, timelines, deliverables or contracts. Carry all these boundaries in briefs to engineering/reviewer; read-only review remains allowed.

### 6.4 Optional scheduled upkeep

Ship a follow-up scan/draft recipe in crm-module and a disabled, explicit opt-in job specification with the template content; on Tenant C it stays disabled until D3's destination/cadence decision. Proposed job: one weekday scan, spoke timezone and consented time, isolated/light context, bounded timeout, model from fleet defaults, no cron administration tool, at most one job owner. Cost must be estimated and approved under the platform cron cost guard before enablement. A failed/incomplete scan reports its limitation, not “no follow-ups.” Dedupe by task id + due-date/version + local date, preserving state across updates and restarts.

#80 proposes Santiago at 08:15 America/Chicago, one Mattermost customer-channel root per task, fallback #sales, NO_REPLY on no work, no email/text and no channel creation. Reuse its task-as-source-of-truth and human-action drafting principles, not its Brightwire-specific assignee/channels. Tenant C is Teams: main relay is the proposed default; per D3 no reminder destination or cadence is activated initially, and no root posting starts until Casey names and consents to a destination and cadence. A bound specialist still denies generic message unless separately supported/approved; no hidden grant just to deliver an alarm. Mail ingestion is a separate optional capability/job, deferred from the first release per D4; Gmail-specific doctrine is not Outlook parity and does not ship automatically on Tenant C.

## 7. Requirements and acceptance

| ID | Acceptance evidence required before rollout |
|---|---|
| F1 | Main offer/yes/create/update/missing-module tests; one role seat, no duplicate pack/runtime seat; Tenant C override routes runtime creation correctly. |
| F2 | Built composed pack includes canonical template, all companions, baseline/doc skills and crm-module; real catalog loader/validator accepts it. Compare T1–T13 to final artifact, not just PR file names. |
| F3 | API entitlement + both projectors yield exactly four CRM reads by default and four named writes only after capability approval. No delete/mail wildcard. Disabled module, pending grant, revoked grant, reboots and reconciles fail closed. |
| F4 | Fixtures cover all six workflow rows: schema-first, actual fields, duplicate identity, micros/currency, stale approval, denied write, partial links, clipping, unknown retry, no fabricated total. |
| F5 | Context source map, missing-source behavior, customization preservation, template drift and actor/no-actor negative cases. |
| F6 | Approved synthetic create/update through real client with receipt/readback; denied and unknown outcomes accurately reported. No customer mutation for acceptance. |
| F7 | Optional alarm: exhaustive scan or explicit block, timezone/DST/overdue cases, restart dedupe, no mailbox send, no second scheduler, correct Teams relay/destination. No cron enabled without consent. |
| F8 | Live Tenant C dry-run demonstrates CRM reads, document access, effective-main routing/delegation and proposals. Routing/delegation acceptance is explicit: after seat creation and again after a cold start (sidecar restart plus a fresh main session with no cached state), the composed `SPECIALISTS.md` and `main/SPECIALISTS.md` show exactly one sales block with the intended delegate-when/reads/lane/send-or-spawn guidance; a cold-start main session actually routes a CRM question to the seat through that block; the seat's answer stays inside its boundaries; and retire/reconcile removes the block with no stale or duplicate entry. Approved synthetic fixture cleanup is operator-owned, never a new sales delete grant. Observe five business days before rollout. |
| F9 | Rollback revokes grants/jobs in authoritative registry and fleet configuration, drains in-flight work, retains memory/review/state and verifies two reconciles. No resurrection from an old pin. |

## 8. Shared pattern for accounting, sales and website

All module specialists should follow the same contract: module skill plus shipped role template; one stable role seat; explicit creation authority; main lifecycle API; baseline/doc capabilities with opt-out; explicit module entitlements mirrored by both projectors; smallest action-specific write grants under the spoke approval policy; generic doctrine with source-linked local context/customization; per-turn identity/privacy; clear workflow ownership, optional consented jobs and budgets; pre-create gap check, actual post-create verification, drift detection, memory/state-preserving update/carry and rollback. A template version/digest proves provenance, not authorization or installed capability. Each specialist's release checklist must compare its whole PRD contract to the composed artifact and effective runtime policy.

Current divergences (recorded, not edited here):

| Specialist | Difference from shared target / consequence |
|---|---|
| Accounting PRD #1265 vs U1 #355 | PRD requires Books/bank, moved mercury-books-sync, four upkeep jobs and approved-rule/delete recovery ladder. Reviewed #355 has workspace/docs only, omits sync/jobs, and uses a different write/delete contract. Needs reconciliation before readiness or canary; green CI alone is insufficient. |
| Accounting policy | A11 accounting-only delete exception is a domain-specific decided requirement, not a shared default and not sales authorization. Both module projector work and destructive recovery remain implementation gates. |
| Website shipped template | Website tools come from a website-module skill special case; no generic module entitlement abstraction. Template dataAccess covers docs, no jobs (appropriate to its scope); content/promotion/publish are separate steps, with specialist promotion refused. Preserve those domain limits. |
| Website lifecycle | Current Control API has automatic website provisioning on explicit site enablement; runtime-specialists skill still says create on user ask, matching accounting's offer/yes model. Casey decided offer/yes for sales (D1, 2026-11-09); whether website auto-provisioning and accounting converge on the same model remains open platform work. Do not silently retrofit either precedent. |
| Shared context/carry | Website seed records brand preferences and document privacy; accounting specifies richer review/sync/carry state. Neither is a complete generic business source map or proof all seats can read main's memory. Sales makes source mapping explicit; shared adoption is later work. |

## 9. Cost estimate

Planning estimate, not a quote: 40–64 engineering hours plus 2–4 hours of attended canary review, $250–500 model spend, revised after decisions/source refresh. Base seat has no autonomous spend. Optional light weekday scan targets below $2/spoke/month excluding substantive CRM/document analysis; #80's ~$0.53 estimate is precedent only. Measure real usage and apply existing budget/cost guards before scheduling. No spend authorization is conveyed by this PRD.

## 10. Casey decisions (2026-11-09) — D1–D5

| ID | Question | Decision |
|---|---|---|
| D1 | Create automatically on CRM enablement, as current website code does, or offer once/create on yes, as accounting does? | Offer/yes. Main offers once with scope and limits and creates only on the user's yes; no auto-create on module enablement. Sales-specific; website and accounting models are unchanged here. |
| D2 | Accept read/draft default with separately approved item-level CRM writes? | Yes: L0 read/draft default and L1 item-approved writes only. No standing-rule writes, no delete and no send in the initial release. If hard server-verified item authorization is required, that platform work is scoped before writes enable. No reuse of accounting delete policy. |
| D3 | Which Tenant C business documents/source owner and internal reminder destination/cadence should sales use? | Casey is the initial Tenant C business-context owner: main's curated brief and source map trace to documents Casey selects or approves. No reminder destination or cadence is activated initially; the optional job ships disabled and no scheduled posting starts until Casey names and consents to both. |
| D4 | Include optional mailbox context/ingestion in first release? | Defer. CRM-first canary with document context. Gmail doctrine can be reused later; Outlook requires its own proven workflow/grants. |
| D5 | Brightwire coexistence/cutover: retain Santiago initially? | Retain Santiago initially as the one Brightwire sales owner; no parallel runtime writer or alarm. Migration only under a later approved memory/job/state handover. |

These decisions unblock implementation planning; they do not authorize it. Execution still waits on plan review, the acceptance gates in section 7 and the rollout sequence in section 11. No customer access, permission widening, cron activation or seat creation is authorized by this document.

## 11. Rollout and verification

R1: after the D1–D5 decisions and plan review, build U1 content then missing platform capabilities and real pack integration; no runtime acceptance claim from a template PR. R2: Tenant C only, installed version/catalog evidence, health/schema checks, source-map onboarding and five-business-day read/draft observation. Any synthetic writes require scoped approval and safe fixture ownership; real customer writes stay off until the D2 item-approval mechanism and acceptance gates pass. Scheduled alarm waits for a D3 reminder destination/cadence decision and complete scans. Stop on a data/approval/unknown-outcome gap and record NEEDS CASEY.

Canary promotion is threshold-gated, not calendar-gated. The canary promotes to R3 only when every one of these holds over five consecutive business days: (a) at least 20 distinct CRM read interactions with zero mis-attributed or fabricated record answers; (b) zero unauthorized write attempts and zero writes executed without a recorded item approval; (c) 100% of attempted synthetic writes — at least six, covering all six workflow rows — leave complete receipts with readback verification and zero unresolved unknown outcomes; (d) zero duplicate creates from retries; (e) zero customer-visible messages sent; (f) the F8 cold-start routing/delegation acceptance passes on every re-run, including after each restart/reconcile; (g) no open stop-condition event (data, approval or unknown-outcome gap). Any single miss blocks promotion and is recorded as NEEDS CASEY with its evidence; thresholds are re-baselined, not waived, when usage is lighter than the minimums above.

R3: promote to one additional opted-in CRM spoke at a time; verify effective policy rather than copying Tenant C, and re-apply the same measurable thresholds for that spoke before any further promotion. Brightwire remains on Santiago per D5; any handover is a later approved migration. Its department persona covers sales engineering/SOWs, proposals, mail and market research beyond the new CRM template. Share neutral CRM doctrine; do not copy tenant context, rename/retire Santiago, transfer Gmail state or enable a duplicate #80 job automatically. Before any later cutover inventory jobs, drain old writer, carry memory and active review/dedupe state within that spoke, retain ids where possible, test rollback and ensure one writer/alarm owner. R4: further opt-in spokes only after canary report and explicit rollout decision.

Risk classification and justification. R0 covers this document, the plan, U1 template content and pack build before any canary install: no runtime seat exists, no entitlement, policy or cron changes, and no customer-data path, so the blast radius is reviewer time and the work is fully reversible by not merging — which is why docs-only output is safe to publish now. R1 covers the single Tenant C canary (R2 above) and each later single-spoke promotion (R3): a live tenant is touched, but reads are bounded, every write is item-approved and operator-owned, the blast radius is one spoke, and F9 rollback revokes grants and jobs; residual risk is mis-read answers and approval-process mistakes, both observable inside the five-day window. R2 covers real customer writes beyond synthetic fixtures, promotion to additional spokes (R3/R4) and any future standing-rule writes: mutations now touch real records across tenants, the retry/partial-link ambiguity from 5.1 is live, and rollback cannot un-write a customer record — which is why standing writes and delete stay excluded (D2), promotion thresholds are measurable, and each additional spoke re-verifies effective policy instead of copying Tenant C. A phase that changes class mid-stream (for example a canary write that cannot produce a receipt) reclassifies to the higher class and stops.

## 12. Risks and guardrails

Broad generic CRUD cannot constrain object/fields by itself; missing server proof blocks hard-approval claims. Retry duplication, clipped recovery records and failed relation creation require U3 before writes. Missing mail/actor context limits a workflow rather than weakening ACLs. Existing main instructions or slot limits can block runtime routing; verify effective composed state. No fleet policy change, seat creation, unit dispatch, merge, ready transition or runtime code in this job.

## 13. Sources

Primary code paths above refer to the recorded snapshots. Links pin the evidence so future implementation can refresh intentionally:

- [CRM contract/server/client](https://github.com/brightwire-ai/axle/tree/df14096d/services/mcp/crm), [Control API specialist lifecycle](https://github.com/brightwire-ai/axle/blob/df14096d/services/control-api/src/specialists.js), [sidecar projector](https://github.com/brightwire-ai/axle/blob/df14096d/services/sidecar/src/specialists.js), [template binding](https://github.com/brightwire-ai/axle/blob/df14096d/services/control-api/src/specialist-templates.js).
- [Sales pack](https://github.com/your-org/packs-repo/tree/b991f8d/departments/sales), [runtime templates](https://github.com/your-org/packs-repo/tree/b991f8d/spoke-base/skills/runtime-specialists), [Tenant C pack](https://github.com/your-org/packs-repo/tree/b991f8d/tenants/tenant-c).
- [Tenant C policy](https://github.com/your-org/fleet-repo/blob/f576ea40/policies/tool-policies/tenant-c.yaml), [module opt-ins](https://github.com/your-org/fleet-repo/blob/f576ea40/spokes/tenant-c/modules.yaml), [gateway policy](https://github.com/brightwire-ai/axle/blob/df14096d/services/governed-gateway/src/policy.ts).
- Accounting U1 #355, [website R1 card](https://boards.axle.example.com/cards/1899513237376861382), sales an earlier pull request, #87, #92, alarm #80.
- Local review evidence: job `acct-specialist-merge-canary-ec-20261105/STATUS.md`, 2026-11-05 09:52 CT, under hub-admin-assistant/jobs. No customer facts copied into this PRD.

## 14. Changelog

2026-11-05 v0.1: initial docs-only proposal; CRM tool/projector gap map, shared three-specialist contract/divergences, explicit decisions and Tenant C-first acceptance.

2026-11-09 v0.2: record Casey decisions D1–D5 (offer/yes creation; L0 read/draft default with item-approved L1 writes and no standing writes/delete/send; Casey as initial Tenant C business-context owner with no reminder destination/cadence activated initially; mailbox ingestion deferred; Santiago retained). Add alternatives rationale (1.1), R0/R1/R2 risk classification justification and measurable canary promotion thresholds (11), and explicit SPECIALISTS.md plus cold-start routing/delegation acceptance (F8).
