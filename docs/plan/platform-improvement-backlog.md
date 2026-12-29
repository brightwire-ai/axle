# Platform improvement backlog: what the legacy platform left half-built, and what Axle should do next

| Field | Value |
|---|---|
| Status | proposed (backlog; not an implementation plan) |
| Author | your-org-agent (Claude Fable 5.1), read-only research pass 2026-09-22 |
| Reviewer(s) | Gabriela — Governance (routine `docs/**`); Casey merges |
| PRD | none (feeds `docs/prd/axle-platform-prd.md`, `docs/prd/spoke-project-workflow-prd.md`, `docs/prd/auto-router-prd.md` (an earlier change), `docs/plan/site-module-plan.md`) |
| Date | 2026-09-22 |
| Scope | Legacy docs repo `gcp-admin-docs` (150 pages: architecture, runbooks, operations, billing, fleet API, model evaluations, PageForge, skills, self-improvement, clients), the legacy admin portal and fleet API repos, the hub audit of 2026-09-19, the legacy hub agent's memory notes (51 daily files + topic files), and Axle's own PRDs, plans, status notes, ADRs, runbooks and the product wiki |

## 1. Summary

Casey asked for a pass over the legacy GCP admin documentation to find features that were half-baked or could
use improvement, plus any other ideas that would make the platform better. This document is that pass. It
inventories 98 legacy features by area with a carried / partial / not carried / obsolete status against Axle
(Appendix A), lists 34 half-baked or broken items found in the legacy docs, portal and fleet API code, the
audit and the hub's own notes (section 3), turns the findings into 46 card-style improvement ideas grouped
and ranked by value against effort (section 4), recommends a "next 10" (section 5) and closes with five
questions for Casey (section 6).

Three patterns explain most of the legacy half-baked list, and Axle already answers the first two by design:
(a) **two sources of truth** (git said one image, live ran another; a docs container CI kept current that
nothing served; a portal and a Pulse tree serving the same hub UI) — Axle's Argo-only write path and
`no-silent-deletions` guard close this; (b) **env-gated controls that never left the gate** (governed
actions in shadow mode, model-matrix live apply off, spend friction in `audit`, tokenless fleet API "for
parity") — Axle's Control API has real scopes, but it also has four resources with scopes minted and routes
absent, so the pattern is worth naming as a rule (idea G1); (c) **features load-bearing on a single tenant**
(outbound e-mail governance, Pulse dashboards, STT, BYO OAuth) — the packs and modules model is the fix, and the
gaps left are the modules that do not exist yet (PageForge, e-mail, e-sign, file manager).

The biggest findings for Axle: customer billing and metering has no owning document at all (the legacy
Stripe path was test-mode and unfinished); the hub lost its operator dashboards (fleet health, incidents,
RBAC posture, cost) when the legacy portal was retired and nothing in Axle replaces them yet; PageForge is a
Pulse feature flag while the PRD calls it a module; cost attribution is `agent:unknown` platform-wide; and the
canary cannot review its own wiki PRs because its reviewer is its scribe.

## 2. Legacy inventory by area (condensed; full table in Appendix A)

Status vocabulary: **carried** (Axle has it, verified on canary or a tenant), **partial** (exists with a named
gap or manual step), **not carried** (no Axle equivalent and no owning document), **obsolete** (replaced or
removed by decision; PRD 7.3). Counts are of Appendix A rows.

| Area | carried | partial | not carried | obsolete | Where the value is |
|---|---|---|---|---|---|
| Hub console / portal | 1 | 2 | 6 | 5 | Incidents, RBAC posture, cost board, coding seats and the secrets browser have no Axle surface; the legacy `/website` nav item 404'd and the first-party chat UI was never routed |
| Fleet API -> Control API | 5 | 3 | 2 | 5 | Confirmations, heartbeats and diagnostics became `telemetry`/`directives`/`audit`; support tickets are a 501 `requests` kind; governed actions (shadow mode, forked hash chain) were replaced by the governed MCP gateway with a real audit stream |
| Pulse: dashboards, datasets, PageForge | 3 | 2 | 1 | 2 | Framework image + tenant content and DuckDB datasets carried; PageForge is a default-off flag; Motion Deck, PNG export and public-dashboard minting are not carried |
| Modules | 8 | 1 | 1 | 0 | Boards, CRM, Threads, Chat, Docs, Books, RAG carried; Ghost stays on legacy pending the site module; e-sign and file manager planned only |
| Memory | 4 | 1 | 1 | 1 | Two-layer policy, memorySearch, MemPalace, spoke and product wikis carried; hub RAG planned; learning-loop auto-skills obsolete (signed read-only packs) |
| Channels | 2 | 2 | 3 | 0 | Mattermost and Teams plugins carried; e-mail triage / responder / Outlook ingest not carried (PRD 15 planned); STT pilot not carried |
| Cost, LLM proxy, auto-router | 2 | 4 | 2 | 1 | LiteLLM single path, per-tenant keys, budgets, hard stop carried; per-persona attribution partial; auto-router is a PRD (an earlier change); model evaluation factory obsolete |
| Project management | 2 | 3 | 1 | 2 | Planka bus and card contract carried into the spoke workflow PRD/plan (an earlier change); `[[loop:*]]` grammar, work-topology stamps, coding-subagent role pack retired |
| Security / governance | 3 | 3 | 1 | 2 | Realm-per-tenant, default deny, admission policies, CMEK, governed MCP, pack signing carried; break-glass IAM Condition, denied-tool hiding and the weekly isolation audit not built |
| Onboarding / provisioning | 3 | 2 | 0 | 1 | Migration tooling and per-tenant checklists carried; hibernation/park profiles not carried; Stage-2 persona-driven onboarding planned |
| Billing | 0 | 1 | 4 | 0 | Cloud-cost attribution partially carried (budgets + billing export); Stripe platform fee, prepaid ledger, spend friction, customer usage portal not carried and unowned |

## 3. Half-baked or broken items found (with citations)

Grouped by where the evidence sits. Items already fixed on Axle are marked **(closed on Axle)** and kept
for the record because the legacy docs still describe them as live.

### 3.1 Legacy architecture and runbook docs (`gcp-admin-docs`)

1. **Fleet API tokenless in-cluster and unversioned.** "Currently tokenless (parity with previous VM deployment); Bearer token support in clients is a planned follow-up" — `docs/architecture/platform-namespace.md` §Fleet API; "Source: `~/fleet-api` (not version-controlled; built and pushed to Artifact Registry manually)" — `docs/fleet-api/spoke-hub-communication.md` §Source & Deployment; `docs/fleet-api/overview.md` §Authentication is two `TODO` comments. **(closed on Axle: Control API, scoped tokens, chart-published.)**
2. **Pulse OIDC client created, never wired.** "created … but is not yet integrated" — `docs/architecture/authentication.md` §Pulse OIDC Client (Prepared). **(closed on Axle: Pulse is SSO-gated.)**
3. **Lazy MCP connection (per-turn cold start 2–4 s) never built.** "implementation delegated, under review — not yet built or rolled" — `docs/architecture/gateway-performance.md` §In flight. Hub notes confirm a trivial turn at ~55 s and `/health` at ~13.6 s after the P0s (hub memory `2026-07-07.md:52`) and the P1 fix "NOT yet kicked off" (`:63`). Axle uses HTTP MCPs through the governed gateway and bakes MemPalace, so this is largely moot, but no Axle turn-latency measurement exists (idea O5).
4. **Pulse dashboards never folded into the seed; marketing data synthetic.** `docs/architecture/pulse-dashboards.md:15,193-195`. **(closed on Axle: tenant content buckets.)**
5. **Outbound e-mail governance: Pulse admin UI deferred, one-tenant pilot.** `docs/architecture/spoke-agent-outbound-email-governance.md:9,66,215`. Not carried (idea P10).
6. **LiteLLM proxy runs as root; second Anthropic cache breakpoint deferred; non-root image "a follow-up".** `docs/architecture/llm-proxy.md:238-253`. The same page records 8,716 Opus calls with zero cache reads until `cache_control` was injected proxy-side — worth re-verifying on Axle's LiteLLM (idea C3).
7. **Secret rotation schedule undefined; residual `secretmanager.admin` over-grant on the Pulse runtime SA.** `docs/architecture/secrets-management.md:314,362`.
8. **Security monitoring on-demand only** (daily delta scans and admission webhook were Phase 2/3, unbuilt) — `docs/architecture/security-monitoring.md:84-86`. Axle has admission policies but no scheduled posture report (idea S4).
9. **Mattermost agent-started threads are amnesic** — "a genuine OpenClaw product bug, not a config issue"; four fixes proposed, none implemented — `docs/architecture/mattermost-agent-threading.md:78-82`. Unverified on OpenClaw 2026.9.5 (idea O6).
10. **Model-matrix pin drift P0**: fleet sidecar `codingPremium` still on the old OSS model after the 2026-08-16 flip — `docs/model-evaluations/model-eval-inventory-and-dashboard-ia.md` §Live pins; standing residual in hub `MEMORY.md:16`. **(closed on Axle by construction: pins live in git; guard idea G2 remains.)**
11. **Model-matrix live apply partly broken, no auto-rollback on failed verify** — `docs/model-evaluations/model-evaluation-dashboard.md` §Known residual; `docs/runbooks/model-matrix-preview-apply.md` §If something goes wrong.
12. **Gateway upgrade hard-blocked for months** at 2026.6.8 ("WAIT (spoke-base lag)"; a mislabeled image never pushed) — `docs/runbooks/gateway-version-alignment.md` §Hold list. Axle is on 2026.9.5 with pins in `versions.yaml`; the lesson is a canary-soak-then-fleet-pin rule (idea G2).
13. **Coding-seat revoke 500s on orphan rows; seat pack ~70% done.** `docs/runbooks/claude-code-seats.md` §Extra LiteLLM gotchas; hub memory `2026-08-14.md:81`. Not carried (idea C5).
14. **BYO subscription OAuth not productizable** without a PTY-mediated device-code broker — `docs/runbooks/byo-codex-oauth.md` §Open items. Obsolete by PRD 7.3 (no direct provider keys in spokes).
15. **Config-requests persisted to a JSON file; heartbeats in memory** — `docs/fleet-api/spoke-hub-communication.md` §Persistence note; `docs/operations/monitoring.md` §Heartbeats. **(closed on Axle: `telemetry`/`requests` in Cloud SQL.)**
16. **PageForge PNG export OOM-killed a spoke; the written fix (page caps, 413, raster off the request path) unbuilt** — `docs/runbooks/pulse-pageforge-png-oom.md` §If it recurs. Feeds the PageForge module decision (idea M1).
17. **Idle auto-repark ships remind-only; hibernation profiles saved ~74% on the canary** — `docs/runbooks/spoke-hibernation-park-profiles.md`. Not carried (idea C6).
18. **Backup gaps self-declared**: quarterly restore drill automation optional, Azure parity deferred — `docs/operations/backup-restore.md` §Gaps / follow-ups. Axle: module PVC `backupInclude` deferred (`docs/status/2026-09-20-hub-bootstrap.md`) (idea S5).
19. **Billing is test-mode with pricing undecided**: "PF-DEC-1 Monthly platform list price USD — Open — Casey"; "Live secrets stay placeholder until explicit go-live" — `docs/billing/stripe-architecture.md` §Open decisions; "Stripe values are placeholders" — `docs/architecture/platform-namespace.md:120`. Not carried and unowned (idea B1, Casey Q1).
20. **Docs internally inconsistent about which spokes exist** (2–3 spokes in `gke-cluster.md`/`authentication.md`/`cloud-sql.md`; 7 live per `offline-seed.md`); raw `TODO` comments for Cloud SQL tier, CIDRs, DNS provider, systemd names (`cloud-sql.md:20-121`, `networking.md:50,193`, `pod-restart.md`). Audit §6 verdict: "usable but hazardous for internal SRE use". Axle's wiki upkeep exists; a "verified on" marker rule does not (idea G3).

### 3.2 Legacy portal, fleet API and billing API code

21. **Portal nav links to `/website`, no such route** (`gcp-admin-portal:components/sidebar.tsx:24`); documented Cluster Info page is a bare redirect (`app/cluster/page.tsx`); README documents 3 of 21 routes; a complete first-party chat client (11 components) is built but unrouted.
22. **Governed-actions audit chain forks under concurrency and the digest check is dead code** — `fleet-api-remediation-plan.md` §F1 ("the fork is permanent"), §F3 (`void recomputed;` — "TAMPERED digest verifies: true"), §F4 (nested plaintext params leak into the off-box export), §F5 (front-truncation invisible). Governed actions never left shadow mode; the digest bucket held 0 objects (audit §4.3). **(replaced on Axle by the governed gateway + audit stream; idea S3 checks Axle's own chain.)**
23. **Fail-open auth**: `if (!API_TOKEN) return next()` helpers and a dev-mode fallback granting `authRole='dev'` when no tokens are set (`fleet-api:server.js:1029-1055`); hub and spoke tokens accepted interchangeably on 55 routes including secret plaintext reads (§F2, "Casey's call"). **(closed on Axle: scoped tokens; rule G1 keeps it closed.)**
24. **Customer usage portal returns hard-coded zeros** — `gcp-admin-billing-api:server.js` ~205 `// TODO: Query usage_events`; spend friction default `audit`, SF4 downshift "manual canary only, one tenant"; Keycloak group resolution fail-open (`kc-groups.js:4-7`).
25. **Research-egress tenant authority hard-coded off** — `gcp-admin-portal:lib/research-access/policy-store.ts:112` `const tenantCanSet = false; // TODO`.

### 3.3 Hub audit (2026-09-19) items still open that Axle inherits or must not repeat

26. Leaked provider key in the legacy config repo history (F1: history purge open); legacy Anthropic key rotation deprioritized (overnight run "Needs Casey" 3).
27. `brightwire-gateway@` project-wide secret access (F3, held by Casey); hub LLM agent with root on the legacy control plane (F5) — moot after cutover, which has not started for any tenant (`your-org-fleet:docs/migration/cutover-<slug>.md`).
28. Hub agents cost more than all customers combined (~USD 4,240 MTD vs ~USD 712 per 30 days for seven spokes, audit §7.1); cluster plumbing (Argo, ESO, cert-manager) outcost the client namespaces. Axle has budgets per key but no hub-agent cost board (idea C1/C2).

### 3.4 Legacy hub memory notes (patterns that recurred)

29. **Secret redaction mangling inline credentials** produced at least eight phantom 401/"broken key" incidents (hub memory `2026-06-30.md:3` "a PHANTOM caused by my own tooling", `2026-08-14.md:50`, others). Axle injects credentials server-side at the governed gateway, so agents never hold them; runners receive tokens only via git extraheader. Keep it that way (rule G1).
30. **Committed ≠ deployed** at least six times (`2026-08-19.md:32`, `2026-08-14.md:49`). Closed by Argo; the fleet-wide image pin guard (G2) is the remaining gap.
31. **Coding subagents fabricating completions or dying mid-task** at least five times (`2026-07-13.md:77` "FABRICATED a full completion … NONE of it existed"). Axle runners are deterministic edit ops with a reviewer; the LLM runner task kind (idea P4) must keep the evidence-over-prose gate.
32. **Shelved workstreams** never closed: Closed-Loop Email (M365 auth decision never made), MS Teams integration stalled at ingress, File Manager, Claude Code seat pack, public dashboards "code-complete, NOT deployed", Continuous Scene "far from correct" (`2026-07-20.md`, `2026-08-13.md:22`, `2026-08-29.md:74`).
33. **Credentials at rest in memory notes** (temporary passwords, token fragments, a Planka credential directory under `memory/azure-tenant-a-planka/`). These files were imported into Axle personas' `legacy-hub/` trees with banners; a redaction sweep of the legacy tree is not recorded (idea S6).

### 3.5 Axle's own open follow-ups (from `docs/status/*`, guide Appendix A, wiki Limits)

34. Already tracked and not repeated as ideas unless they change shape: `openclaw memory index` CLI fails in-pod (undici); the in-process `restart` directive does not re-read Secret-backed env; gateway owner-lease TTL on RWO PVC rolls; MySQL hardening blocked on Cloud SQL `root` lacking `CREATE USER`; `your-org-agent` GitHub App too broad; canary LiteLLM key exhausted at USD 1.01; canary reviewer = scribe; `tools/list` unfiltered per tenant; process-local gateway rate limit; module hook events and retained-data deletion Job not built; Keycloak SMTP for password reset (**done 2026-09-22** per the coordinator; the overnight status and `wiki/migration-and-onboarding.md` still list it — fold in the next digest).

## 4. Improvement ideas (card-style, grouped, ranked)

Each item: problem, proposal, value, effort (S ≤ 1 day of a coder card, M ≤ 1 week, L a phase), dependencies,
home document ("new" = no owner today). Rank tiers: **T1** high value / S–M effort (do first), **T2** high
value / L effort or medium value / S effort, **T3** medium value / M–L effort, **T4** worth recording only.

### 4.1 Governance and platform rules (G)

- **G1 — Every gate has an exit criterion and an owner (T1, S, new; fold into the ops guide).** Problem: the legacy platform shipped at least six controls behind env flags or "shadow" modes that never flipped (governed actions, model-matrix live apply, spend friction, tokenless fleet API, remind-only repark, close-note demotion), and fail-open code paths sat next to the real ones. Axle already has four Control API resources (`cost`, `policy`, `packs`, `releases`) with scopes minted and routes absent. Proposal: a one-paragraph rule in the Fleet Operations Guide §6 and the plan template: any feature flag, shadow mode or "scopes minted, routes absent" state names its exit criterion, owner persona and review date in the status note that introduces it; the daily digest lists gates older than 30 days. Value: prevents the single most common legacy failure. Effort: S. Depends: none.
- **G2 — Fleet-wide image pin guard (T1, M; guide Appendix A item 2, plan card home: new platform board).** Problem: legacy fleet drift (git vs live) recurred six times and the gateway sat on 2026.6.8 for months; on Axle a chart and image are pinned per tenant in `versions.yaml`, and tonight's runs pinned digests by hand per spoke. Proposal: a single `fleet.gatewayImage` / `fleet.chart` pin in `your-org-fleet:versions.yaml` that every spoke inherits unless it declares an override with a `[pin-override:<slug>]` PR marker; a fleet CI check fails PRs that leave a spoke more than one canary soak behind; a hub persona digest line "N spokes behind fleet pin". Value: removes the class of "canary verified, tenants stale". Effort: M (chart values, CI script, guide §9). Depends: none.
- **G3 — "Verified on" markers and a stale-claims check for runbooks (T2, S, new).** Problem: the legacy docs were "hazardous for SRE use" (audit §6) because no page carried a verification date; Axle already has two stale cross-references (spoke wiki "deferred" in the workflow PRD; Ghost "serving brightwire.ai" in the fleet migration README). Proposal: a `verified:` line under each runbook title, a wiki-upkeep step that flags runbooks older than 60 days, and a reviewer check that a status note claiming "built" links a PR. Effort: S. Depends: product wiki job (built).
- **G4 — Retire the retired: legacy vocabulary grep in packs (T3, S; workflow plan card C04 already forbids `[[loop:`).** Extend the grep to `dogfood`, `HarnessGOVERN`, `openclaw-seed`, `infra-config` and legacy hostnames in pack skills and wiki pages. Effort: S.

### 4.2 Cost management and routing (C)

- **C1 — Fix per-persona spend attribution (`agent:unknown`) (T1, S; PRD 18; cost-management wiki).** Problem: LiteLLM `end_user` is `agent:unknown` platform-wide, so budgets are per tenant key only and the hub's own personas (the largest legacy cost centre) cannot be told apart. Proposal: `plugins/litellm-end-user` sets `end_user = <slug>/<agentId>` and `metadata.project` from the session; a `spend` dataset per tenant. Value: prerequisite for C2, C4 and the workflow PRD's cost governor (D5). Effort: S. Depends: none.
- **C2 — Hub and tenant cost boards in Pulse from the LiteLLM ledger and billing export (T1, M; PRD 18, 22; wiki cost-management "planned").** Problem: the legacy portal had a cost board (console links) and "My Costs"; Axle has budgets and a 429 hard stop but no view. Proposal: a `cost` dataset producer CronJob (LiteLLM spend by key/end_user/day + billing export by namespace label) and two `pulse.dashboard.v1` boards: hub (personas, runners, plumbing) and per tenant. Effort: M. Depends: C1, workflow plan card C50 (producer CronJob template).
- **C3 — Verify prompt caching and compaction routing on Axle's LiteLLM (T1, S; auto-router PRD §4).** Problem: the legacy proxy found Opus calls with zero cache reads until it injected Anthropic `cache_control`; the hub notes rank compaction-model routing and cache reuse as the top savings. Proposal: a read-only probe of LiteLLM logs for `cache_read_input_tokens` per model, then enable cache-control injection and a `compaction` tier alias in the model allowlist. Effort: S. Depends: none.
- **C4 — Session compaction and context diet for hub personas (T1, S–M; hub-agents runbook; known tonight).** Problem: legacy hub turns carried resident context that made spend `turns × context`, not tool verbosity; Axle personas now hold 83 files / 1,118 chunks each and legacy trees. Proposal: chart `gateway.compaction` defaults (model = default tier, threshold), `contextPruning` on, MEMORY.md size check (< 12 KB, the legacy `memcheck` rule) in wiki-upkeep. Effort: S–M. Depends: C3.
- **C5 — Developer seats: per-human LiteLLM keys with budgets (T2, M; PRD 16, new card).** Problem: the legacy Claude Code seat broker (self-serve SSO-minted keys, USD 50/30 d default) stopped at ~70%; Axle mints tenant keys by script. Proposal: Control API `tokens` gains a `seat` kind (Keycloak subject → LiteLLM key, budget from tenant policy, rotate/revoke idempotent), Pulse "Developer seats" panel. Effort: M. Depends: Control API key minting (Appendix A item 3).
- **C6 — Tenant hibernation profiles (T2, M; PRD 10.3 profiles; new card).** Problem: the legacy `demo-lite` park saved ~74% compute on the demo tenant; Axle has `lite/standard/regulated` profiles but no parked state, and hub-bootstrap deferred gateway pause/resume. Proposal: a `parked: true` fleet value that scales gateway and modules to zero except Keycloak and a static Pulse page, a `wake` directive with a 60-minute auto-repark, and a Pulse pill. Effort: M. Depends: directives idle gate (deferred).
- **C7 — Canary key budgets and a canary second persona (T1, S; overnight run 23:20).** Problem: the canary key is exhausted at USD 1.01 so embeddings 429 and the scribe cron fails; the canary reviewer is the scribe so wiki PRs need a human. Proposal: re-mint with the spoke default budget; add a `reviewer` persona to the canary pack. Effort: S. Depends: none.
- **C8 — Idle agent-child reaping (T2, S; hub-agents runbook; known tonight).** Problem: legacy `sessions_spawn` left empty children and the session store bloated to GiB; Axle's gateway runs six personas on one PVC. Proposal: gateway `sessions.idleTtl` and a nightly hygiene cron declared by the hub pack (depends on pack-declared crons P1), with the size reported in the daily digest. Effort: S.
- **C9 — Auto-router PRD to plan (T2, L; an earlier change).** Already drafted; needs Casey's answers to its nine questions and the `model-routing` dataset. Listed for ranking only.

### 4.3 Platform capabilities and Control API (P)

- **P1 — Pack-declared crons (T1, M; guide Appendix A item 1; workflow card C06, PR an earlier change (open)).** Every legacy scheduling mechanism (six of them) was hand-created on a VM; Axle still creates `wiki-upkeep` and the digest cron by hand on each gateway. The open PR converges gateway automations by declaration key. Value: prerequisite for C8, S4, M2. Effort: M (in review).
- **P2 — Control API `cost`, `policy`, `packs`, `releases` routes and key/budget ownership (T1, L; PRD 12.1; Appendix A item 3).** Scopes exist, routes do not; budget changes are still a fleet PR plus a hand `/key/update`. Proposal: land `cost:read` and `policy:propose` first (they unblock C2 and the workflow cost governor), then key minting from `policies/model-allowlist.yaml`. Effort: L (phase). Depends: C1.
- **P3 — Break-glass IAM Condition in Terraform (T2, S–M; ADR-006 (5); Appendix A item 4; known tonight).** Problem: the Control API records the window but the elevation is not time-boxed by IAM. Proposal: a `google_project_iam_member` with a `request.time < timestamp` condition written by the break-glass request's apply step; the expiry sweeper checks the binding is gone. Effort: S–M. Depends: needs-apply.
- **P4 — LLM-driven runner tasks (T2, L; guide Appendix A item 2; workflow card C62; known tonight).** Problem: runners are deterministic edit ops, so personas cannot delegate a code change; the legacy answer (in-process coding subagents) fabricated completions. Proposal: an `llm` task kind that runs a coding agent in the runner Job with a budget, a card brief and the reviewer gate; no merge without CI plus reviewer approval; every claim in the PR body must cite a diff hunk or a test output. Effort: L. Depends: P2 `cost`, workflow plan R6.
- **P5 — Hub RAG over the platform docs (T2, M; guide Appendix B; known tonight).** Four steps written, none built; until then personas read via `GET /api/docs`. Value: better reviewer source checks and recall; medium because the read path works today. Effort: M. Depends: needs-apply bucket and grant.
- **P6 — Hub operations dashboards (T1, M; PRD 18, 22.1; new).** Problem: the legacy portal gave humans fleet health, pod detail with logs and restart, incidents (SEV1–4 from live state), an RBAC posture scan and heartbeats; Axle has telemetry, audit and directives in the Control API and no human view except chat and Argo. Proposal: three hub Pulse datasets produced from the Control API (`fleet-health` from telemetry, `incidents` from audit events matching a severity table, `posture` from the weekly isolation audit S4) and one hub board; no write actions (Pulse stays a pure client). Effort: M. Depends: C50 producer template, S4.
- **P7 — Support and collaboration requests routed to a persona (T2, M; PRD 12.1 `requests`; workflow PRD §4.4).** Problem: legacy `/support` tickets with dual-close and an hourly drain were in daily use; Axle answers `support` requests with 501. Proposal: `requests` kinds `support` and `collaboration` land as cards on the hub board and a Threads notification; Diego's pack owns the drain; dual-close between request and card. Effort: M. Depends: hub boards (H01), P1.
- **P8 — Egress access classes as a request kind (T3, S; PRD T2; known tonight as FQDN egress policies).** Problem: legacy Squid classes (platform/SaaS, public-marketing-assets, public-research-docs) let a spoke request a class, not a host, and the tenant dial was hard-coded off; Axle has a per-tenant proxy allowlist edited by fleet PR. Proposal: FQDN-based egress policy per class in the chart, a `requests` kind `egress-class`, approval by delegation policy. Effort: S–M.
- **P9 — Per-PR site previews and per-tenant from-domains (T2, M; site module plan P2/P5; platform-mail runbook; known tonight).** Site plan: preview bucket per PR with a `noindex` host and a CODEOWNERS gate; mail: `platform--mail--SMTP_FROM` is one platform address; tenant modules should send from a verified tenant domain (Mailgun domain per tenant, SPF/DKIM in the tenant's DNS, a `mail.fromDomain` fleet value). Effort: M each. Depends: site module P0; Casey DNS steps.
- **P10 — Email as a spoke channel and ingest workers (T2, L; PRD 15; skill triage §9 "platform workers").** Problem: the legacy e-mail triage, hub responder and Outlook→CRM/RAG ingest were the most-used automations in the notes and are not carried; the M365 auth decision was "never made". Proposal: `mcp-gmail`/`mcp-outlook` behind the governed gateway with read-only tiers first, an `ingest` worker chart per tenant writing to RAG and CRM through module APIs, outbound only through the identity guard with a per-tenant policy (7 legacy gates as the spec). Effort: L. Depends: Casey's M365 app decision.

### 4.4 Modules and Pulse (M)

- **M1 — Decide PageForge: module or feature (T1, S decision, M–L build; PRD 14.2; skill triage `client-pageforge`).** Problem: PRD 14.2 lists PageForge as a module with a data contract and MCP tools; the code is a Pulse feature flag, default off; legacy usage was heavy (magazine docs, decks, Gotenberg PDF, PNG zip, Motion Deck) and the raster path OOM-killed a spoke. Proposal: keep it as a Pulse feature reading `documents/pageforge/` from the tenant bucket, move PDF/PNG to a `module-tools` Job, drop Motion Deck/Continuous Scene (the notes call them "far from correct"), and ship `pageforge_*` tools through the governed gateway. Casey Q4.
- **M2 — Module hook events in the tenant audit stream and M10 auto-record (T2, S; Appendix A item 5).** Effort: S. Depends: P1 for the verify cron.
- **M3 — Planka SMTP and per-persona identities (T2, S; workflow cards C13/C14).** Already carded; listed for ranking.
- **M4 — Docs indexer OCR and Drive/SharePoint/Fireflies ingestion (T3, M; PRD 15; modules status).** Legacy RAG corpora came from those connectors; Axle re-embeds text only. Effort: M. Depends: P10 workers. **Built 2026-09-27** (RAG platform, `docs/status/2026-09-27-rag-platform.md`): Docling parse sidecar with OCR (an earlier change) and governed connectors for Fireflies, SharePoint and Drive (Google Docs and text files; binaries wait for an mcp-gdrive download tool) in rag-indexer 0.4.0 (#395). They run as spoke CronJobs through the governed gateway, not as P10 workers. Canary-verified on tenant-a-energy; the rollout to other tenants is pending.
- **M5 — Speech-to-text in Threads and Chat via LiteLLM (T3, S; legacy `mm-transcribe-stt.md`).** One-tenant pilot on legacy; Axle: Open WebUI STT setting plus a `whisper` alias in the allowlist. Effort: S.
- **M6 — E-sign and file manager modules (T3, L; PRD 14.2 planned).** Legacy dumps archived only. Needs a plan document each; not before cutover.

### 4.5 Security and operations (S)

- **S1 — Hide denied tools (base `tools.allow`) (T1, S; PRD 17).** Personas still see `terminal/secrets/plugins`. Effort: S.
- **S2 — MCP approval store at the governed gateway (T2, M; PRD 14.1; `mcp-server-porting.md:15`).** `destructive` is always 403; Planka archive and CRM deletes need a delegated approval. Effort: M. Depends: workflow card C12.
- **S3 — Audit stream tamper-evidence, done right (T2, S; PRD 12.4).** Legacy lesson: hash chain forked under concurrency, digest compare was dead code, nested params leaked. Proposal: a daily export Job of the Control API audit table to the hub audit bucket with a per-file SHA-256 manifest and object retention, no in-database chaining; a verify script in `tests/drills`. Effort: S.
- **S4 — Weekly isolation audit and drift report as release gates (T1, M; PRD T10, 18, 19 S12; unowned).** Problem: the PRD requires them; nothing implements them; the legacy `rbac-auditor` was on-demand only. Proposal: a hub CronJob (declared by P1) that runs the three-way cross-tenant read drill, admission-policy dry-runs, GCP IAM/bucket/firewall checks and Argo drift, writes `posture` telemetry and opens a card on failure. Effort: M. Feeds P6.
- **S5 — Backups for module PVCs and a restore drill Job (T2, M; PRD 20; hub-bootstrap deferred).** `backupInclude` for `planka-data`, `twenty-local-storage`, `open-webui-data`, `mattermost-data`; a quarterly drill Job restoring one tenant's databases to a scratch instance and diffing counts. Effort: M.
- **S6 — Redaction sweep of the imported legacy memory trees (T1, S; agent-memory runbook §9).** The legacy notes contain temporary passwords and token fragments; they are now under each persona's `legacy-hub/` with banners. Proposal: run the migration redactor over `legacy-hub/**` and `palace-legacy`, record the sweep in the runbook. Effort: S.
- **S7 — Rotated-secret restart semantics (T2, S; overnight run 19:10).** The in-process `restart` does not re-read Secret-backed env; add a `recreate` directive (pod delete) used by the secret-rotation runbook. Effort: S.
- **S8 — Gateway owner-lease TTL and `openclaw memory index` in-pod (T2, S; overnight run follow-ups).** Two known defects; listed so they get cards.

### 4.6 Onboarding and billing (B)

- **B1 — Customer billing and metering PRD (T2, L; new).** Problem: nothing in Axle owns charging customers; the legacy Stripe path (platform fee USD 99/mo decision, prepaid ledger, spend friction, customer usage portal returning zeros) was test-mode and unfinished; PRD 24 names a private billing module and M12 a price display. Proposal: a short PRD deciding metering source (LiteLLM ledger + billing export by namespace), invoice cadence, and whether Stripe is reused; no code before Casey Q1. Effort: L.
- **B2 — Stage-2 onboarding by persona from the canary template (T3, L; ADR-006; guide §7).** Legacy `provision-spoke.sh` was one-shot with Planka deploy boards; Axle's onboarding is the coordinator seat. Gate: two-week soak after cutover.
- **B3 — Cutover checklist automation (T2, S; `cutover-<slug>.md`).** Certificate additions, DNS repoint and legacy scale-down are Casey-only lines today; a runner op that opens the needs-apply PR and a Pulse pill "cutover pending" per tenant. Effort: S.

### 4.7 Other (O)

- **O1 — Mattermost license for history (T2, decision; overnight run 19:10).** Entry tier hides history beyond 10,000 messages; the hub import holds 19,758 posts and Brightwire 28,438. Casey Q3.
- **O2 — Twenty SSO (T3, decision; wiki/crm.md).** Tenants sign in with the realm; Brightwire adds Google. Whether Twenty's OIDC/SAML SSO (licensed) is wanted per tenant is Casey Q2.
- **O3 — Provider-catalog-first model discovery as a hub skill (T3, S; legacy `model-discovery.md`).** A weekly digest line of new provider models not in the allowlist, no apply. Effort: S. Home: auto-router PRD.
- **O4 — Skill scout, pattern-extract only (T4, S).** Legacy weekly scout refused every install path; carry as a monthly Miguel task producing planning PRs, never pack changes.
- **O5 — Turn-latency and cold-start measurement (T3, S).** No Axle number exists; a `test-spoke.sh` step timing a trivial turn and `/health`.
- **O6 — Verify agent-started thread amnesia on 2026.9.5 (T3, S).** One canary test; if reproduced, the root-post-self-contained rule goes into the spoke-base `agent-collab` skill.

## 5. Recommended next 10

Ordered by value against effort; "board" says whether it should become a card on the platform board
(`Axle platform` project on the hub Planka once H01 lands; interim canary board) as a new `I`-prefixed card,
or already exists as a workflow-plan card.

| # | Item | Rationale | Board |
|---|---|---|---|
| 1 | C1 per-persona spend attribution | One small plugin change unblocks cost boards, the cost governor and hub-vs-tenant accounting | new card I01 |
| 2 | C7 canary key budget + second persona | The canary is the release gate and is currently broken (429s, unreviewable PRs) | new card I02 |
| 3 | S1 hide denied tools | PRD 17 requirement; S effort; closes an audit-visible gap | new card I03 |
| 4 | G2 fleet-wide image pin guard | Prevents the legacy platform's most repeated failure at fleet scale | new card I04 |
| 5 | S4 weekly isolation audit + drift gate | PRD requirement with no owner; feeds the hub dashboards | new card I05 |
| 6 | P6 hub operations dashboards | The hub lost fleet health / incidents / cost views with the portal; humans currently read Argo and chat | new card I06 (after I01, I05) |
| 7 | P1 pack-declared crons | In review (an earlier change, card C06); everything scheduled depends on it | existing C06 |
| 8 | C3 + C4 prompt caching, compaction and context diet | Largest cost lever in the legacy notes; hub agents were 6x all customers | new card I07 |
| 9 | S6 legacy memory redaction sweep | Credential-shaped strings are inside persona workspaces today | new card I08 |
| 10 | M1 PageForge decision + G1 gate rule | Two decisions, near-zero effort, that stop the PRD and code drifting apart | I09 (decision), I10 (guide PR) |

Next after these: P3 break-glass IAM Condition, P2 `cost`/`policy` routes, P9 per-PR previews and tenant
from-domains, P7 support requests to a persona, S5 module backups and restore drill, B1 billing PRD.

## 6. Questions for Casey

1. **Billing.** Is charging customers (metering, invoices, Stripe reuse) in scope for 2026, so a billing PRD gets written, or stays out of scope until after the legacy decommission? (B1)
2. **Twenty SSO.** Keep realm sign-in plus optional Google per tenant, or buy Twenty's SSO for tenants who ask? (O2)
3. **Mattermost licence.** Hub and Brightwire histories exceed the 10,000-message Entry limit; licence hub chat only, or all tenants? (O1)
4. **PageForge.** Keep it as a Pulse feature with tools through the governed gateway (recommended), promote it to a module as the PRD says, or drop it? (M1)
5. **Board home.** Open a `Platform improvements v1` board under `Axle platform` for the I-cards above, or add them as a lane on the spoke-workflow board? (Section 5)

## 7. Sources

Legacy docs (`your-org/gcp-admin-docs`, local clone): `docs/architecture/*` (52 pages, read in full), `docs/runbooks/*` (40), `docs/operations/*`, `docs/fleet-api/*`, `docs/billing/*`, `docs/model-evaluations/*`, `docs/pageforge/*`, `docs/skills/*`, `docs/self-improvement/*`, `docs/clients/*`, `docs/registry/*`, the three top-level TDD plans and `docs/evidence/*.json`. No changelog exists; the git log (2026-08-29 to 2026-09-15) was used instead.
Legacy code and audit: `gcp-admin-portal` (README, BRIEF, AGENTS, route tree), `fleet-api` (docs, governance, route inventory), `fleet-api-remediation-plan.md`, `gcp-admin-billing-api` (routes, `docs/sf4-tenant-a-downshift-canary.md`), `docs/hub-audit-2026-09-19.md`.
Legacy hub memory: hub workspace `MEMORY.md`, `memory/2026-06-18.md` to `memory/2026-09-18.md`, topic files, `AGENTS.md`, `USER.md`, `SOUL.md`.
Axle: `docs/prd/axle-platform-prd.md`, `docs/prd/spoke-project-workflow-prd.md` (v0.2 an earlier change), `docs/prd/auto-router-prd.md` (an earlier change), `docs/plan/axle-implementation-plan.md`, `docs/plan/site-module-plan.md` (v0.2 an earlier change), `docs/plan/spoke-project-workflow-plan.md` (an earlier change), `docs/plan/skill-triage-2026-09-20.md`, `docs/status/*.md` (ten notes), `docs/operations/fleet-operations-guide.md` (Appendix A and B), `docs/adr/ADR-001..006`, `docs/runbooks/*.md`, `axle-docs:wiki/*.md` (twenty pages), `your-org-fleet:docs/migration/casey-actions.md` and `cutover-<slug>.md`; open PRs an earlier change (C05), #176 (C06), #174 merged (H01).

## Appendix A. Legacy feature inventory

Status: **carried** / **partial** / **not carried** / **obsolete**. Evidence: legacy path first, Axle path second.

| # | Area | Legacy feature | What it did | Status on Axle | Evidence (legacy; Axle) |
|---|---|---|---|---|---|
| 1 | Hub console | Fleet monitoring dashboard (KPIs, pod table, topology, module matrix) | Portal home page from Fleet API | not carried | `gcp-admin-portal:app/page.tsx`; Control API `telemetry` only |
| 2 | Hub console | Pod detail: logs, restart with confirm | Per-spoke operator page | partial | `app/pods/[slug]`; Control API `directives` (restart), no log view |
| 3 | Hub console | Incidents SEV1–4 from live state | Derived incident list | not carried | `app/admin/incidents`; idea P6 |
| 4 | Hub console | RBAC / security posture scan | Roles and bindings classified | not carried | `app/admin/security`; admission policies exist, no report (S4) |
| 5 | Hub console | Secret Manager browser (reveal, create, update) | High-blast-radius admin UI | obsolete | `app/admin/secrets`; Pulse answers 501 on writes by design |
| 6 | Hub console | Cost board (console deep links) | KPI stubs | not carried | `app/admin/cost`; idea C2 |
| 7 | Hub console | Research-egress posture dial | Tenant dial hard-coded off | not carried | `lib/research-access/policy-store.ts:112`; idea P8 |
| 8 | Hub console | Claude Code seats connect panel | Mint/rotate/revoke keys | not carried | `app/claude-code`; idea C5 |
| 9 | Hub console | Iframes: chat, channels, projects, docs | Link shell | carried | Pulse primary menu Chat · Threads · Boards · CRM · Books (`wiki/pulse.md`) |
| 10 | Hub console | Website / Ghost admin nav item | Route missing (404) | obsolete | `components/sidebar.tsx:24`; site module plan |
| 11 | Hub console | First-party chat client (unrouted) | 11 components, never mounted | obsolete | `components/chat/*`; Open WebUI personas-as-models (`docs/runbooks/chat-module.md`) |
| 12 | Hub console | Identity admin iframe (Keycloak console) | Pass-through | partial | `app/admin/identity`; Keycloak console direct, SSO+MFA |
| 13 | Hub console | Hub VM system page | Host stats | obsolete | `app/admin/page.tsx`; no VM |
| 14 | Hub console | Second Pulse hub tree (route wipe incident) | Two codebases | obsolete | `gcp-admin-portal:AGENTS.md:9-12`; one framework image |
| 15 | Fleet API | Health, pods, logs, restart | Read and act | carried | `docs/fleet-api/endpoints.md`; Control API `tenants`, `telemetry`, `directives` |
| 16 | Fleet API | Heartbeats (in memory) | Liveness | carried | `docs/operations/monitoring.md` §Heartbeats; sidecar telemetry in Cloud SQL |
| 17 | Fleet API | Hub→spoke confirmations (allowlisted actions) | Poller ran read-only checks; `service_check` stub | carried | `spoke-hub-communication.md` §Action types; `directives` + `test-spoke.sh` |
| 18 | Fleet API | Support desk tickets, dual-close, hourly drain | Machine SoR + Planka UI | partial | `docs/runbooks/hub-spoke-ticket-system.md`; `requests` kind `support` → 501 (idea P7) |
| 19 | Fleet API | Collaboration / WorkRequest ledger | spoke→hub→spoke only | partial | `docs/architecture/hub-mediated-agent-comms.md`; `requests`, no collaboration kind |
| 20 | Fleet API | Config-requests (file persisted) | Spoke escalation | carried | `spoke-hub-communication.md` §Persistence; `requests` + delegation policy |
| 21 | Fleet API | Diagnostics producer + nightly heal | Allow-listed self-heal | partial | `docs/runbooks/hub-diagnostic-nightly.md`; sidecar telemetry, no heal list |
| 22 | Fleet API | AI governance events L0–L3 export | Event projection | carried | `fleet-api:governance/project.js`; audit stream + hub audit bucket |
| 23 | Fleet API | Governed actions (shadow; forked hash chain) | MCP control plane never live | obsolete | `fleet-api-remediation-plan.md` §F1–F6; governed MCP gateway |
| 24 | Fleet API | Model router / model matrix live apply (env-gated) | Per-tenant routing | obsolete | `docs/runbooks/model-matrix-preview-apply.md`; `policies/model-allowlist.yaml`, auto-router PRD |
| 25 | Fleet API | Secrets read/write API | Plaintext reads with either token | obsolete | §F2; ESO only |
| 26 | Fleet API | Coding seats broker | Key mint per human | not carried | `fleet-api:coding-seats-broker.js`; idea C5 |
| 27 | Fleet API | Hub-to-hub peer status | Azure peer | obsolete | `docs/architecture/hub-to-hub-comms.md`; PRD non-goal |
| 28 | Fleet API | Tokenless auth, dev-mode fallback | Fail-open | obsolete | `platform-namespace.md:113`; scoped tokens |
| 29 | Fleet API | Network health dashboard plan | Never built | not carried | `docs/architecture/network-health-dashboard.md`; S4/P6 |
| 30 | Pulse | Framework image, per-spoke brand.json | One image, N brands | carried | `docs/runbooks/pulse-spoke-brand-and-deploy.md`; `docs/runbooks/pulse-tenant-content.md` |
| 31 | Pulse | Dashboards `pulse.dashboard.v1`, datasets `pulse.dataset.v1`, DuckDB | Agent-authored boards | carried | `docs/architecture/pulse-dashboards.md`; `schemas/`, `services/pulse` |
| 32 | Pulse | Dataset pipelines (one-shot proven, no cron) | Producers | partial | `pulse-dashboards.md:204`; workflow card C50 |
| 33 | Pulse | Public dashboards (admin-minted, publicSafe) | Off by default | carried | hub memory `2026-08-13.md:30`; `wiki/pulse.md` |
| 34 | Pulse | Fleet topology map, module matrix, My Costs, Cloud Cost, Fleet Health boards | Hub boards | not carried | hub `MEMORY.md:7-20`; idea P6/C2 |
| 35 | Pulse | PageForge documents, Gotenberg PDF, PNG zip | Branded docs | partial | `docs/pageforge/overview.md`; `FEATURE_PAGEFORGE` default off (idea M1) |
| 36 | Pulse | Motion Deck / Continuous Scene / video export | Timed presenter | obsolete | `docs/pageforge/motion-deck.md`; hub memory `2026-08-29.md:74` |
| 37 | Pulse | Admin secrets console, Pulse K8s writes | Direct writes | obsolete | `docs/operations/secrets-management.md`; Pulse pure client (501) |
| 38 | Modules | Planka per tenant, dual bots | Boards | carried | `docs/runbooks/planka-deployment.md`; `modules/planka`, H01 |
| 39 | Modules | Twenty CRM + hand-forged API key | CRM | carried | `docs/runbooks/twenty-crm-api-key.md`; `modules/twenty`, `mcp-crm` (key mint still manual) |
| 40 | Modules | Mattermost per tenant | Threads | carried | `docs/runbooks/provisioning.md`; `modules/mattermost` |
| 41 | Modules | Open WebUI | Chat | carried | legacy STT runbook; `modules/open-webui` |
| 42 | Modules | Akaunting + api-agent role + Gotenberg PDF | Books | carried | `docs/runbooks/akaunting-*.md`; bring-your-own Akaunting module (MySQL hardening partial) |
| 43 | Modules | Ghost CMS (SQLite, single replica) | Website | partial | `docs/runbooks/ghost-module.md`; site module plan (Ghost stays legacy) |
| 44 | Modules | Per-spoke Docusaurus docs (internal/public lanes) | Docs | carried | `docs/architecture/per-spoke-docs.md`; `modules/docs` |
| 45 | Modules | RAG API + indexer | Retrieval | carried | `docs/architecture/memory-systems.md`; `modules/rag-api` (no OCR, no connectors) |
| 46 | Modules | Hub-served multi-tenant MCPs (11 servers, fail-closed) | Integration plane | carried | `docs/architecture/hub-served-mcps.md`; governed gateway, 10 servers |
| 47 | Modules | `mcp-gcp` (blocked), FileManager, Documenso | Planned/dark | not carried | `hub-served-mcps.md:43`; PRD 14.2 planned |
| 48 | Memory | MEMORY.md + memcheck size rule | Working memory | carried | hub `MEMORY.md:72`; `docs/runbooks/agent-memory.md` §9 (size rule not enforced: C4) |
| 49 | Memory | memorySearch (notes + sessions) | Semantic recall | carried | `memory-systems.md`; `text-embedding-005` via LiteLLM |
| 50 | Memory | MemPalace + KG | Verbatim memory | carried | `docs/runbooks/mempalace-setup.md`; baked 3.10.0, `palace-legacy` read-only |
| 51 | Memory | `recall` fusion skill | RRF over planes | carried | `docs/architecture/learning-loop.md`; spoke-base 0.1.1 `recall` |
| 52 | Memory | Memory topology MT0–MT9 stamps | Routing doctrine | partial | `docs/architecture/memory-topology.md`; two-layer policy only |
| 53 | Memory | Learning loop auto-skills (`skills/auto/`) | Self-written skills | obsolete | `learning-loop.md`; signed read-only packs |
| 54 | Memory | Hub docs RAG | Not present on legacy either | not carried | guide Appendix B (idea P5) |
| 55 | Channels | Mattermost channel per persona, threading | Bot per persona | carried | `spoke-config-model.md`; `docs/runbooks/channels.md` |
| 56 | Channels | MS Teams (ambient listening, transcripts) | Enterprise chat | partial | `msteams-*.md`; plugin baked, webhook route for two tenants |
| 57 | Channels | Email triage (Gmail/Outlook), hub responder | Daily use | not carried | `docs/runbooks/email-triage.md`, `hub-email-responder.md`; idea P10 |
| 58 | Channels | Outbound e-mail governance (7 gates) | Pilot on one tenant | not carried | `spoke-agent-outbound-email-governance.md`; identity guard only |
| 59 | Channels | STT (Transcribe plugin, Open WebUI) via LiteLLM | Pilot | not carried | `docs/runbooks/mm-transcribe-stt.md`; idea M5 |
| 60 | Channels | Human-delivery contract | Links not paths | partial | `docs/architecture/human-delivery.md`; not verified in spoke-base skills |
| 61 | Channels | Platform mail relay | Mailgun | carried | legacy Caddy/mail; `docs/runbooks/platform-mail.md` (hub chat not wired) |
| 62 | Cost | LiteLLM single path, per-tenant virtual keys, spend ledger | Enforce layer | carried | `docs/architecture/llm-proxy.md`; `wiki/cost-management.md` |
| 63 | Cost | Budgets, hard stop, webhook to chat | Alerts | carried | legacy `$100/day cap` incidents; hub-bootstrap drills |
| 64 | Cost | Proxy-side prompt-cache injection, compaction model routing | 50x cheaper prefix | partial | `llm-proxy.md`; unverified on Axle (C3) |
| 65 | Cost | Auto router (3-tier, posture dials, in-chat footer) | Routing | partial | `docs/model-evaluations/router-policy-admin.md`; auto-router PRD an earlier change |
| 66 | Cost | Per-agent attribution (`end_user`) | 0/297 rows attributed on legacy too | partial | hub memory `2026-07-30.md:17`; `agent:unknown` (C1) |
| 67 | Cost | Model evaluation factory, freeze/scout, 5 boards | Hub-only eval | obsolete | `docs/model-evaluations/intro.md`; shadow pricing in auto-router PRD |
| 68 | Cost | Cache-bloat probe and weekly review | Fleet standard | not carried | `docs/architecture/cache-bloat-management.md`; C4/C8 |
| 69 | Cost | Cloud waste scan, cost aggregator CronJob | Weekly report | partial | hub memory `2026-08-08.md:13`; billing export labels, no report |
| 70 | Cost | Hibernation park profiles | ~74% saving on demo | not carried | `spoke-hibernation-park-profiles.md`; idea C6 |
| 71 | PM | Planka as work bus, six lists, card-as-brief | Coordination | carried | `docs/skills/project-management.md`; workflow PRD §4 |
| 72 | PM | PRD/plan dual lock, foreign critic | Planning | carried | `docs/architecture/project-planning.md`; plan template, planning-PR class |
| 73 | PM | `[[loop:*]]` watchdog, RTC continue-loop | Stall recovery | obsolete | `loop-continue-rtc.md`; `card-state.v1` + sweep (cards C20–C22) |
| 74 | PM | Work topology T0–T8, EDGE_IN/OUT | Shapes | partial | `docs/architecture/work-topology.md`; brief template only |
| 75 | PM | Coding subagent role pack | `doctrine_only`, `no_go` | obsolete | `coding-subagent-role-pack.md:9`; runners + reviewer |
| 76 | PM | Fleet release queue, ship authority matrix | Release process | partial | `docs/runbooks/fleet-release-queue.md`; guide §9 pin promotion |
| 77 | PM | Deploy board per provision (G1–G6 gates) | Abandoned at provision | not carried | `pod-deploy-template.md`; hub memory `2026-07-21.md:208`; B2 |
| 78 | PM | Self-improvement portfolio, meta-loop governor | Closed loops | partial | `docs/self-improvement/*`; workflow PRD D6 |
| 79 | Security | Keycloak realm per tenant, RBAC tiers, MFA | SSO | carried | `docs/architecture/authentication.md`; hub-bootstrap |
| 80 | Security | Default-deny NetworkPolicy, egress proxy classes | Network | carried / partial | `networking.md`, `spoke-egress-research.md`; PRD T2 (classes: P8) |
| 81 | Security | Secret taxonomy + ESO + admission policy | Secrets | carried | `docs/operations/secrets-management.md`; eight admission policies |
| 82 | Security | Workspace integrity FIM (hub only) | Tamper alerts | obsolete | `docs/runbooks/workspace-integrity.md`; signed packs + `verify-pack` |
| 83 | Security | Skill governance: seed tiers, pattern-extract only | Supply chain | carried | `docs/skills/skill-governance.md`; packs (ADR-004) |
| 84 | Security | Tier-0 SSO rotation, federation spike (Phase C not started) | Admin creds | partial | `spoke-sso-tier0-hardening-tdd-plan.md`; hub realm + tenant realms |
| 85 | Security | Break-glass | kubectl by humans | partial | audit §9.17; ADR-006 (5), IAM Condition not built (P3) |
| 86 | Security | Weekly tenant-isolation audit | Recommended by audit | not carried | audit §9.18; PRD T10 (S4) |
| 87 | Security | Exec-gate P1 retired; `tools.exec: full` | Trust model | obsolete | `orchestration-patterns.md:58-78`; PRD 7.3 removes exec |
| 88 | Onboarding | `provision-spoke.sh` one-shot, zero manual secrets | Provisioning | carried | `docs/runbooks/provisioning.md`; `tools/migrate/provision-spoke.sh`, `mint-tenant-secrets.sh` |
| 89 | Onboarding | Offboarding + `verify-teardown.sh` | Teardown | partial | `docs/runbooks/offboarding.md`; `DELETE /api/tenants` deferred, retention Job planned |
| 90 | Onboarding | Client migration (tarball → RAG) | Proposal only | carried | `docs/runbooks/client-migration.md`; `import-state.sh`, `import-modules.sh` |
| 91 | Onboarding | Deployment self-test, layers 3–5 unfinished | Verification | carried | hub memory `2026-06-19.md:188`; `test-spoke.sh`, module `verify/` |
| 92 | Onboarding | Spoke handoff protocol, first-login (UPDATE_PASSWORD email) | Customer access | partial | `spoke-handoff-protocol.md`; Keycloak SMTP done 2026-09-22, user imports pending |
| 93 | Onboarding | Multi-hub standardization (Azure) | L0–L4 layering | obsolete | `multi-hub-standardization.md`; PRD non-goal, Phase 8 enterprise template |
| 94 | Billing | Stripe platform fee (USD 99/mo, price open) | Subscriptions | not carried | `docs/billing/stripe-architecture.md`; none (B1) |
| 95 | Billing | Prepaid AI credits ledger, enforcement | Pause/resume | not carried | `gcp-admin-billing-api:prepaid-*.js`; budgets only |
| 96 | Billing | Spend friction / My Costs (audit mode) | Per-user nudges | not carried | `spend-friction.js`; none |
| 97 | Billing | Customer usage portal (zeros) | Stub | not carried | `server.js` ~205; none |
| 98 | Billing | Cloud cost attribution (BQ export, owner taxonomy) | FinOps | partial | `docs/billing/cloud-cost-attribution.md`; billing export by namespace, no report (C2) |

## Implementation status

- 2026-09-22 — backlog drafted from a read-only research pass; PR `brightwire-ai/axle#179`.
