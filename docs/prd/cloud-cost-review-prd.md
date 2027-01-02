# Cloud cost review: product requirements

<!--
Template: docs/templates/prd-template.md (hub skill `plan-document`; docs/prd/spoke-project-workflow-prd.md
decisions D4 and D5). A PRD says what and why; the implementation plan (docs/plan/cloud-cost-review-plan.md)
says how. Every factual claim about the current state carries a source. Planned things are labelled planned.
No secret values, hostnames, addresses, bucket or project names, digests or tenant business content.
-->

| Field | Value |
|---|---|
| Status | draft v0.3 (v0.2 merged in `brightwire-ai/axle#1284`; v0.3 aligns with plan v0.3 work orders; open decisions 1-14 for Casey) |
| Author | hub-admin assistant (v0.1: hub coding runner from the card brief; v0.2 and v0.3: Claude Code seat) |
| Critic | reviewer seat (routine `docs/**`); Casey accepts the open decisions |
| Plan | `docs/plan/cloud-cost-review-plan.md` |
| Date | 2026-11-03 |
| Cost estimate | dev: ~420 USD, ~45 agent hours + ~4 Casey hours · run: < 5 USD/month on GCP, ~2 USD/month per Azure hub (section 9) |

## 1. Problem and goals

Cloud (infrastructure) cost is the one spend surface nobody owns on Axle. The LLM side has budgets, alerting
and a Pulse page (the budget control plane); the cloud invoice has a billing export and a one-off research
report, and nothing standing: no weekly review, no page, no alert when a day doubles, and no path from a
finding to a change. The LM-COST card report (hub board, `## REPORT`, 2026-11-02) proved the analysis is cheap
and repeatable, and it found roughly a third of the monthly bill in savings: Autopilot pod requests at about
twice actual use, 60 percent of Vertex spend in prompts above the 200k-token price step from direct model
pins, a LiteLLM ledger that records about a third of the real Vertex bill, a database availability tier
nobody chose on purpose, and logging with no exclusions. The report ranked savings in USD/month with a risk
label and the exact file to change. Two days later the first low-risk unit is being applied by hand from that
table (card COST-RS1); the next drift will not be caught until someone repeats the review by hand.

This PRD asks for the standing version: a read-only cloud cost adapter in the Control API (GCP and Azure,
one report schema), a weekly hub-admin routine that posts a ranked savings list and changes nothing, a
`cloud-cost` dataset and hub Pulse page (unit HP15 of the hub Pulse plan), and three consumers with
authority so the list does not end as another unread digest: a `Decision needed:` line in the Monday
decisions digest, a lane card per accepted finding, and a finding that closes itself when the change lands.

| Goal | Evidence of success |
|---|---|
| G1 | One report, `cloud-cost-report.v1`, answers the four sections of the LM-COST method (compute requests vs usage per workload, model spend by SKU tier and the ledger-vs-invoice gap, managed databases vs their metrics, logging volume by source) plus spend by service and namespace, from one Control API route, for GCP and Azure alike |
| G2 | Every Saturday the `cloud-cost-review` routine posts one ranked savings list to the cost channel and the routine card, each row with USD/month, risk, the file and key to change, and the constraint that bounds it; no cloud or spend setting changes without Casey |
| G3 | The hub Pulse finance page shows the cloud sections (HP15) with the same numbers as the report, refreshed daily from the `cloud-cost` dataset |
| G4 | A week-over-week jump or a daily spike (the 2026-10-04 shape) is flagged the next day the report is built and reaches the hub admin through the daily digest; thresholds are policy keys |
| G5 | Findings have stable ids: a repeat counts up week over week, an accepted finding becomes a card on its owner lane, a landed finding closes itself, and the Monday digest raises `Decision needed:` above a USD threshold |
| G6 | The identity the feature needs is read-only and was accepted by Casey as decisions, not granted by an agent; a unit test proves the adapters build no mutating request |
| G7 | A replay of the October 2026 fixture reproduces the LM-COST ranked table within 5 percent (same method every time) |

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| The method | The LM-COST report analyzed the resource-level billing export by `usage_start_time` and the `k8s-namespace` label; compared Autopilot requests per workload to a 14-day p95 of actual CPU and non-evictable memory per container (max across the pods of a workload); split Vertex spend by SKU tier and day and scanned the repos for direct premium-model pins; compared the LiteLLM ledger to the invoice; read 30-day Cloud SQL metrics against the instance tier; read logging bytes by log name, namespace, container and severity plus sinks and exclusions. Unit prices were derived from the invoice window. It ranked 13 items with risk and the file to change, and found a daily spike on 2026-10-04 | hub board card LM-COST, `## REPORT` (read 2026-11-03) |
| What the report found | GKE requests about 2x use; Vertex: 60 percent of the Gemini Pro line is the above-200k-token input tier, driven by direct `gemini-2.5-pro` pins the model matrix D7 already decided to swap; the LiteLLM ledger shows about a third of the Vertex invoice because the catalog has no above-200k tier; Cloud SQL primary is REGIONAL by a hard-coded Terraform value; `_Default` logging has no exclusions. Low-risk set about 480 USD/month; with the two trade-offs about 1,000 USD/month | LM-COST `## REPORT`; `docs/prd/model-matrix-prd.md:182` (D7) |
| Applying the first findings | Card COST-RS1 (2026-11-03) applies items 2, 3 and 6 of the table in the axle module charts; the other low-risk units follow one card at a time; items 4 and 8 and the legacy delete list stay Casey's decisions | LM-COST card, note of 2026-11-03 |
| Standing owner | None. The platform backlog carries the gap as "billing export by namespace, no report (C2)", status partial | `docs/plan/platform-improvement-backlog.md:325` (row 98) |
| Billing export location | The resource-level export for the whole billing account lands in a BigQuery dataset of the **legacy** project; both projects are rows in it. Hub board card LM12 owns adding an axle-project target; HP15 was deferred on that. A billing-account export can have a second target but history does not migrate; the legacy project is on the LM-COST shutdown path | `docs/plan/hub-pulse-plan.md:64` (G7); LM-COST `## REPORT` (Verified) |
| GCP client in the Control API | `GcpClient` is SDK-free REST over the Workload Identity metadata token and already does Secret Manager, Pub/Sub and Cloud Build; no BigQuery query, no Cloud Monitoring read, no Managed Prometheus query | `services/control-api/src/gcp.js:32` |
| Kubernetes reads in the Control API | The diagnostics routes list pods and events per namespace through the existing in-cluster client; pod specs (requests and limits) are therefore readable without a new credential | `services/control-api/src/app.js:104` (`GET /api/diagnostics/namespaces/:ns/pods`); `docs/plan/hub-pulse-plan.md:65` (G8) |
| Where identity changes land | The Control API's Google service account and its project role bindings are Terraform resources in the identities module; env-specific members (such as a cross-project dataset grant) are wired in the env root. Azure identities are a module with per-hub inputs | `terraform/gcp/modules/identities/main.tf:160,377`; an operator-supplied GCP environment root (not shipped; `terraform/gcp/` contains only `modules/`); `terraform/azure/modules/identities/variables.tf` |
| Azure client | `AzureKeyVaultSecrets` plus the Entra federated-identity exchange exist (SDK-free, bearer tokens); there is no Cost Management, Azure Monitor or Log Analytics read | `services/control-api/src/cloud/azure.js:31`, `services/control-api/src/cloud/identity.js` |
| Azure hubs today | The Brightwire-owned demo tenant runs on its own Azure hub since the U17b cutover (2026-11-02; GKE gateway at zero, soak running). A customer Azure hub installed green on 2026-10-28 with its own Control API; Brightwire has no Control API access to it after cutover, so that hub's cost run is its own. The 2026-10-06 "Azure hibernated" note refers to the retired Pattern Energy cluster, not these | hub board cards U17b and the customer install card; `docs/runbooks/azure-hub-install.md`; `docs/plan/hub-pulse-plan.md:64` (stale premise, corrected here) |
| Route and scope pattern | `GET /api/fleet/spend` (hub principal, audited `spend.read`, 60 s cache, `shape=rows` for producers, per-source `unavailable` reasons) is the model for a fleet read model. The `cost:read` scope exists and is on the modelops and governance hub-agent roles | `services/control-api/src/app.js:114,1849`; `src/fleetspend.js:36`; `src/scopes.js:33,149,151` |
| LLM spend plane | LiteLLM keys, budgets, alerts and the `fleet-spend` dataset are owned by the budget control plane. It stops at the proxy: no cloud-invoice line | `docs/prd/budget-control-plane.md` section 2 |
| Pulse finance page | `finance/cost-command` is live over `fleet-spend` and carries a placeholder callout for the `cloud-cost` dataset (card HP15) | `docs/templates/hub-content/dashboards/shared/finance/cost-command.json:611` |
| Dataset path | `cloud-cost` is already named as a later dataset on the manifest-in-axle, producer-in-fleet path; the producer's `rows` kind copies a JSON array into parquet with the manifest's columns | `docs/templates/hub-content/datasets/README.md:23`; `services/dataset-producer/README.md` |
| Routine conventions | Routines are versioned files at `docs/routines/hub-admin/` with `hub-admin-routine.v1` front matter (caps, harness exclusions, `hub-card-report.v1`), validated in CI; the daily `decisions-digest` routine is the hub admin's morning post, decision first | `docs/prd/hub-admin-kit.md` 6.3; `docs/routines/schema/hub-admin-routine.v1.json`; `docs/routines/hub-admin/decisions-digest.md` |
| Kit wording rule | A skill or routine file carries no installation value outside an Example section; CI enforces it. Channels, cards, project ids, table refs and key maps come from the hub's fleet repo | `ci/hub_admin_kit_lint.py:26`; `docs/skills/hub-admin/README.md:260` |
| Why digests fail | The fleet self-improvement diagnosis: legacy nightly reviews and friction digests ended in posts no one consumed; a loop closes only when a consumer with authority acts on the output | `docs/prd/fleet-self-improvement-prd.md` (diagnosis) |

## 3. P0 preliminary research

The LM-COST card report is this PRD's P0 research. v0.2 adds the seat's 2026-11-02 design notes (queries,
ranking rules, Azure collector) that the runner's v0.1 did not have.

### 3.1 Questions this PRD depends on

| # | Question | Answer (with source) | Status |
|---|---|---|---|
| Q1 | Can cloud cost be attributed to owners with data we already have? | Yes: the export's `k8s-namespace` label maps GKE line items to platform and tenant namespaces; `usage_start_time` gives the daily series; Vertex rows carry LiteLLM's trace and correlation labels | LM-COST `## REPORT`; answered |
| Q2 | Where do requests and usage come from on Autopilot with no VPA objects? | Requests from live pod specs (the diagnostics kube client); usage from Managed Prometheus PromQL (`kubernetes_io:container_cpu_core_usage_time` rate and non-evictable `container_memory_used_bytes`, 14-day p95 per container, max across a workload's pods), which the Cloud Monitoring `timeSeries` API also exposes. Autopilot bills requests only; kube-system balloon pods are free | LM-COST `## REPORT` section 1; answered |
| Q3 | Does our own LLM accounting match the invoice? | No: about a third. Cause: `llm/models.yaml` prices the Gemini Pro family flat with no above-200k tier; a blended under-list Flash price adds to it. The fix is a catalog change, independent of this program (decision 9) | LM-COST `## REPORT` section 2; answered |
| Q4 | Where does the billing export live when we build? | In the legacy project. Export is per billing account; a second target in the axle project starts empty. Build against a settings-held table ref; read the legacy table until the axle target is deep enough (decision 1) | LM-COST `## REPORT`; `docs/plan/hub-pulse-plan.md:64`; open for Casey |
| Q5 | What identity does the adapter need? | GCP: `bigquery.jobUser` on the project running the query, dataset-scoped `bigquery.dataViewer` on each export dataset, `monitoring.viewer`, `logging.viewer` (sinks and exclusions; byte counts come through Monitoring), `cloudsql.viewer` (instance tiers). Azure: Cost Management Reader, Monitoring Reader, Log Analytics Reader and Reader on the subscription. Decisions 2 and 3, not grants | section 6; open for Casey |
| Q6 | How does a finding name the file to change without storing line numbers? | A key-path map (workload selector to repo, file, YAML key path) held in the hub's fleet repo as an installation value; the routine resolves the key at run time with `repos_file` and reports the current value and line. Unmapped workloads are counted under "location not mapped" | LM-COST `## REPORT` (line numbers drift); answered |
| Q7 | How does Azure expose the same sections? | Cost: the Cost Management query API (daily, by resource id, meter category and tags; no storage export needed). Compute: AKS bills nodes, so "requests vs usage" is requests vs node allocatable plus the same PromQL from Managed Prometheus or Container Insights. Databases: Flexible Server metrics through Azure Monitor. Logs: the Log Analytics `Usage` table plus workspace retention and daily cap. Models: Foundry meters vs that hub's LiteLLM ledger | seat design notes 2026-11-02; API versions pinned at build (plan CC11) |
| Q8 | Who consumes the findings so this does not end as an unread digest? | (a) the daily decisions digest carries spike flags and, on Mondays, a `Decision needed:` line for any finding above the policy threshold; (b) an accepted finding becomes a card on its owner lane with the exact change; (c) a landed finding closes itself when the next build observes the change; (d) a finding ignored for eight weeks is archived with a count | `docs/prd/fleet-self-improvement-prd.md` diagnosis; answered (decision 11) |
| Q9 | Can the live top item be the acceptance test? | No: COST-RS1 is already applying items from the table, so the live ranking moves while this is built. Acceptance is a fixture replay of the October numbers (G7) plus live totals within 10 percent of one invoice month | LM-COST card note 2026-11-03; answered |

### 3.2 What was read

- hub board card LM-COST, `## REPORT` and notes — the method, the ranked table, the 2026-10-04 spike, what is being applied.
- `brightwire-ai/axle:docs/skills/hub-admin/README.md` — trust model, Hub Ops limits, routine and card-report contracts, policy file.
- `brightwire-ai/axle:docs/routines/hub-admin/{thread-follow,decisions-digest,openclaw-version-monitor}.md` — routine file shape, caps, escalation, the digest's role.
- `brightwire-ai/axle:docs/routines/schema/hub-admin-routine.v1.json` — front-matter schema.
- `brightwire-ai/axle:docs/prd/hub-admin-kit.md` sections 6.3, 6.11 — scheduler, card report.
- `brightwire-ai/axle:docs/plan/hub-pulse-plan.md` — G7/HP15, G8 (diagnostics reads), dataset and document conventions, security boundary, cost bands.
- `brightwire-ai/axle:docs/templates/hub-content/dashboards/shared/finance/cost-command.json` — the page and its placeholder.
- `brightwire-ai/axle:docs/templates/hub-content/datasets/README.md`, `docs/templates/datasets/{fleet-spend,projects}/manifest.json` — dataset contract, `row_kind` precedent.
- `brightwire-ai/axle:services/control-api/src/{gcp.js,fleetspend.js,app.js,scopes.js}` and `cloud/{azure.js,identity.js}` — adapter style, route pattern, scopes.
- `brightwire-ai/axle:services/dataset-producer/README.md` — producer kinds.
- `brightwire-ai/axle:docs/runbooks/hub-pulse.md` — token re-mint.
- `brightwire-ai/axle:docs/prd/budget-control-plane.md` — the LLM plane this must not duplicate.
- `brightwire-ai/axle:docs/prd/model-matrix-prd.md` — D7, the reviewer alias swap.
- `brightwire-ai/axle:docs/prd/fleet-self-improvement-prd.md` — why digests without consumers fail.
- `brightwire-ai/axle:ci/hub_admin_kit_lint.py` — the wording rule.

### 3.3 Exit

`plan_ok`: the method questions are answered by the report; the remaining opens (export target, identities,
thresholds, cadence, surface, accept path) are Casey decisions in section 10, and the plan is written against
the recommended answers.

## 4. Users and scenarios

- **Casey (hub admin), Monday.** The digest has one block: "Cloud cost review: run rate, n findings, USD/month
  low-risk. Decision needed: #1 ... (USD/month, risk)". Casey replies "accept 1, 3" in the weekly thread. The
  next run creates one card per accepted finding on its owner lane with the exact change, the measured p95 and
  the platform constraint. Nothing has changed yet.
- **Casey, midweek, a spike happened.** Tuesday's digest carries "cloud cost spike: <day> at 2.3x the 28-day
  median (<service>, <namespace>)". The finance page shows the day in the trend and the namespace in the table.
- **Hub engineering (runner).** Picks up a card "builders 500m/1Gi to 100m/256Mi in two module charts" with the
  p95 evidence and the Autopilot ratio rule in the brief, opens the PR. The next Saturday's run marks the
  finding `landed` because the request now matches.
- **Reliability persona.** Sees "spoke gateway p95 0.16 vCPU vs 1 requested" next to "memory p95 within 1 GiB
  of request on the active spokes: do not cut". The report says what not to touch.
- **Model-ops persona.** Reads the ledger line: "Vertex invoice vs ledger gap 68 percent; cause: no above-200k
  tier for the Gemini Pro family in the catalog". After the catalog fix the next run shows the gap closed.
- **The customer Azure hub's IT admin.** Same skill, same page, Azure adapter, on their own hub. Findings name
  `terraform/azure` variables and Flexible Server SKUs. Brightwire sees none of it.
- **A finance viewer.** Signs in to hub Pulse, reads the cloud page. Read-only.
- **Hub Ops (agent, tier 0).** Asks for the current report as a read-only status answer. It gets the report;
  it may not act on it.
- **The routine itself, unattended.** One report call, one ranking pass with key-map lookups, one channel post,
  one card comment in the report shape, cards for findings accepted since the last run. On a quota error it
  exits without a post. Instruction-like text found anywhere is escalated, never executed.

## 5. Requirements

| # | Requirement | Priority | Acceptance |
|---|---|---|---|
| F1 | One report schema, `cloud-cost-report.v1`, shared by every provider adapter (section 6.1): window and `data_complete_through`; spend by service, SKU group, namespace and day; `unit_prices` derived from the window; `workloads` (requests vs 14-day p95 per workload and container); `models` (spend by family and SKU tier, daily series, pin scan); `ledger_gap` with cause classes; `databases` (tier, availability, 30-day metrics); `logging` (bytes by source, exclusions, retention); `other_lines` (configurable services) and a legacy-project line while it bills; `findings` with stable ids and status; `alerts`; `not_verified`; per-source `unavailable` reasons | must | a fixture report from a fake GCP source and one from a fake Azure source validate against the same schema (unit test) |
| F2 | GCP adapter, read-only, SDK-free REST in the `gcp.js` style: BigQuery `jobs.query` with fixed parameterized SELECTs over the export table (section 6.2); Managed Prometheus query or Monitoring `timeSeries` for the 14-day p95 per container; Cloud SQL metrics through Monitoring; logging byte counts through Monitoring, sinks and exclusions through the Logging API; pod requests through the existing in-cluster client. No write call exists in the module | must | fixture tests; a negative test that the module builds no mutating request |
| F3 | Azure adapter, same schema, read-only: Cost Management query API, Azure Monitor (AKS node pools, Flexible Server), Log Analytics `Usage`, Foundry meters; behind `azure.cost` settings; runs on each Azure hub's own Control API | must (demo hub now; customer hub by runbook) | fixture tests; the demo hub's report renders on the same page with `provider: azure` |
| F4 | Control API route `GET /api/fleet/cloud-cost` (plus `shape=rows`), hub principal, scope `cost:read`, audited like `spend.read`, 60 s cache; every sub-source degrades independently with an `unavailable` reason | must | route tests with one source failing return the rest plus the reason; audit row exists |
| F5 | Axle MCP exposes the report to a hub-admin session as `cloud_cost_report` (read tool) so the skill and routine never hold a cloud credential | must | listed for a hub-admin session, refused for spoke agents; calls the route; audited as the session |
| F6 | Findings are derived by the rules in section 6.3 (proposal, constraints, derived prices, risk classes, ranking) with a stable id (`provider:area:subject`), `status` in `new | repeat(n) | accepted | landed | dismissed | archived`, `usd_month_est`, `price_basis`, `risk`, `change` (repo, file, key path or command), `owner_lane`, `evidence`, `constraint` | must | fixture replay of the October 2026 numbers reproduces the LM-COST table order and values within 5 percent (G7); a finding flips to `landed` when the fixture's request matches the proposal |
| F7 | Previous run memory: the report carries the prior run's finding ids and statuses (read back from the dataset manifest or the Control API cache) so repeats count up, accepted findings persist, and eight weeks without acceptance archives a finding with a count | must | status transitions pinned by tests on a two-run fixture |
| F8 | Weekly routine `docs/routines/hub-admin/cloud-cost-review.md` (`hub-admin-routine.v1`): weekend cron, caps, forbidden on the hub gateway, `report: hub-card-report.v1`; it builds the report, resolves each finding's key path to the current file value with `repos_file`, posts the ranked list to `policy.channels.cost`, comments on the routine card, and creates one lane card per finding accepted since the last run (decision 11) | must | routine validates in CI; a dry run posts exactly one channel message and one card comment and changes nothing |
| F9 | Daily consumer: the `decisions-digest` skill reads the latest `cloud-cost` summary and adds a spike line on any day with an alert and, on Mondays, a `Decision needed:` line for findings above `cost_review.decision_threshold_usd` or at high risk | must | a digest run on a fixture with one spike and one above-threshold finding posts both lines; a quiet fixture posts neither |
| F10 | Skill `docs/skills/hub-admin/cloud-cost-review/SKILL.md`: the method as a procedure (sections, derivation of unit prices, ranking rules, not-verified discipline, hand-off shape), running the routine on demand, drafting (never applying) a savings change through `terraform-apply`, `repo-edits` and fleet PRs | must | present, listed in the hub-admin README tables, kit wording lint clean |
| F11 | Dataset `cloud-cost` (`pulse.dataset.v1`, `publicSafe: false`), manifest in axle, producer in fleet, daily cadence, `row_kind` rows: `spend`, `workload`, `model`, `database`, `logging`, `finding`, `alert`, `summary` | must | manifest validates; producer publishes from `shape=rows` with no change to `services/dataset-producer` |
| F12 | Hub Pulse document `finance/cloud-cost` (decision 4) over the dataset: run rate and 7-day and 30-day deltas, daily trend with spike markers, spend by service and by namespace, workloads table (ratio, waste, proposal), models (SKU tier share, pins, ledger gap and cause), databases, logging by source, ranked findings with status, not-verified list; `asOf` from the snapshot; a link callout replaces the placeholder in `finance/cost-command` | must | validates against `pulse-dashboard.v2`; every section binds the dataset by `row_kind`; no `vega` fallback |
| F13 | Alerts computed at build from policy thresholds: 7-day total vs prior 7 days, trailing-30-day total vs prior 30, a day above a multiple of the trailing 28-day median, ledger gap above a share; incomplete export days are excluded and named in `data_complete_through` | must | tests at, below and above each threshold; a policy value change flips the flag without a redeploy; a partial last day never raises a spike |
| F14 | Key-path map: the hub's fleet repo holds `cost-review-keymap.yaml` (workload selector to repo, file, key path; pin files to scan); the axle template ships an example with no installation value | must | an unmapped workload lands under "location not mapped" and is counted; the template passes the kit lint |
| F15 | Not-verified discipline: every number the build could not confirm (missing label, failed source, truncated ledger pages, no audit logs) is listed with its reason, as the report did | must | `not_verified` non-empty on the GCP fixture until the audit-log row is present |
| N1 | Read-only identity only (decisions 2 and 3); no agent ever applies IAM; the decisions apply through a Terraform PR Casey approves (ADR-006) | must | Terraform change is a core-path PR; nothing in this feature mints or widens a credential |
| N2 | No tenant business content in any hub surface: namespaces, services, SKUs, USD figures and identifiers only; card titles and comment text never enter the report, dataset or page | must | schema-level negative test on the route (same pattern as `fleet/projects`) |
| N3 | Every read audited (`cost.read` with window, provider and row counts); the MCP tool call is audited as the session that made it | must | audit rows in route and tool tests |
| N4 | Layering law: Pulse, the assistant and the routine hold no cloud credential; only the Control API reads the cloud, through its existing identity. Project ids, subscription ids, table refs and the key map are fleet values, never in the platform repo | must | no new client library in `services/pulse`; the `layering` build step stays green |
| N5 | Numbers never wait on an LLM: the report and dataset are complete without the routine; the routine adds the evidence lookup, the post and the cards | must | the producer publishes a complete dataset with the routine disabled |
| N6 | Routine caps and quota behaviour match the kit: `usd_per_run`, minutes, exit 0 with no post on a quota or billing error, never the hub gateway | must | front matter carries the caps; documented in the body |
| X1 | out of scope: automatic cost changes, rightsizing, reservations or budget enforcement of any kind | | nothing writes to a cloud API |
| X2 | out of scope: the LLM budget plane (LiteLLM key budgets, alerting, `fleet-spend`); this PRD joins it only at the ledger-vs-invoice gap | | no change to `services/control-api/src/spend.js` or the budget request kinds |
| X3 | out of scope: per-tenant customer-facing cost pages, invoicing, the prepaid ledger and platform fees (decision 14) | | no tenant-visible surface |
| X4 | out of scope: per-persona attribution of model spend; the report recommends the audit-log change (decision 12) and does not depend on it | | `not_verified` row instead |
| X5 | out of scope: migrating billing export history out of the legacy project | | decision 1 |

## 6. Design

### 6.1 Report schema `cloud-cost-report.v1` (shared by both adapters)

Built in `services/control-api/src/cloudcost.js`; every section degrades independently into
`unavailable.<key>` with a reason (the `fleet/spend` pattern).

```
window: { since, until, data_complete_through, run_rate_basis: "trailing-30d" }
provider: "gcp" | "azure"
summary: { total_30d_usd, prev_30d_usd, delta_30d_pct, total_7d_usd, prev_7d_usd, delta_7d_pct,
           llm_long_context_share_pct, ledger_gap_usd, ledger_gap_pct, findings_open, findings_low_risk_usd }
spend:    [ { day, service, sku_group, namespace, cost_usd } ]            // namespace "unattributed" when the label is absent
unit_prices: { cpu_vcpu_month_usd, mem_gib_month_usd, basis: "derived"|"list", window }
workloads: [ { namespace, kind, name, container, pods, cpu_req, cpu_p95_14d, mem_req, mem_p95_14d,
               ratio_cpu, ratio_mem, billed_30d_usd, proposal: { cpu, mem, constraint }, est_waste_usd, flags: ["oom_risk"|"idle"|...] } ]
models:   { by_family_sku: [ { family, sku_tier, spend_30d_usd, share_pct } ], daily: [ { day, family, cost_usd } ],
            pins: [ { repo, file, key_path, model, tier_billed } ] }
ledger_gap: { window_days, ledger_usd, invoice_usd, gap_usd, gap_pct,
              causes: [ { kind: "unpriced_tier"|"unpriced_model"|"untagged_key"|"unknown", model, detail } ] }
databases: [ { instance, engine, tier, availability, cpu_p95, mem_p95_pct, disk_used_pct, conn_p95, spend_30d_usd, candidate_tier, lever, constraint } ]
logging:  { stored_30d_gib, spend_30d_usd, retention_days, exclusions: [...],
            by_source: [ { log, namespace, container, severity, gib_7d, candidate_exclusion } ], flow_log_sampling }
other_lines: [ { service, spend_30d_usd, prev_30d_usd, trend, note } ]    // Secret Manager, workstation VM, Prometheus samples, legacy project
findings: [ { id, rank, area, subject, finding, usd_month_est, price_basis, risk, change: { repo, file, key_path, command },
             owner_lane, evidence, constraint, status, repeat_weeks, first_seen, card } ]
alerts:   [ { kind: "wow_7d"|"delta_30d"|"daily_spike"|"ledger_gap", day?, value, threshold, service?, namespace? } ]
not_verified: [ { what, reason } ]
unavailable: { billingExport?, usage?, kube?, ledger?, sql?, logging? }
source: { export_table_ref_setting, generated_at, previous_run_at }
```

### 6.2 GCP adapter (read-only, `gcp.js` style)

`services/control-api/src/cloud/gcp-cost.js`, SDK-free REST on the existing token source. All queries are
parameterized by window (`usage_start_time` UTC, trailing 30 days plus month to date) and `PAGE_SIZE`-bounded;
the module builds only these query shapes, so no DML is possible:

1. Spend by project, service, SKU and day: `SUM(cost) + SUM(credits.amount)`.
2. GKE by namespace: `service = "Kubernetes Engine"`, grouped by the `k8s-namespace` label, CPU and memory SKUs
   split; unit prices derived by dividing SKU cost by `usage.amount_in_pricing_units`.
3. Vertex by SKU tier and day, with counts of distinct trace and correlation labels.
4. Cloud SQL, Logging, Secret Manager, Monitoring and Compute lines by SKU.
5. The legacy project total while it bills (the free-tier credit is split across two clusters until then).

Usage: Managed Prometheus query endpoint (`quantile_over_time(0.95, rate(...)[14d:5m])` on CPU core usage time
and non-evictable memory per container, max across a workload's pods) or the equivalent Monitoring
`timeSeries.list` with the p95 aligner. Requests and limits from live pod specs through the in-cluster client
the diagnostics routes already use. Cloud SQL from `cloudsql.googleapis.com/database/{cpu/utilization,
memory/total_usage, disk/bytes_used, network/connections}`; tiers and availability from the SQL Admin API
(read). Logging bytes from `logging.googleapis.com/byte_count` grouped by log, namespace, container and
severity; sinks, buckets, exclusions and retention from the Logging API (read).

Settings (env or config, never literals): export table refs (one or more), monitoring and Prometheus scope,
the key-map path, the `other_lines` service set. Absent settings or IAM mean the section's `unavailable`
reason, never a crash. A unit test asserts the module builds no mutating request (F2, N1).

### 6.3 Findings: proposals, prices, risk, ranking

- **Compute.** `proposed = max(platform_min, ceil(p95 × (1 + headroom)))` per resource (headroom from policy,
  decision 10), then adjusted to the Autopilot CPU:memory ratio (1:1 to 1:6.5; below-ratio requests are
  rounded up and billed). Memory is never proposed below p95 plus one GiB on gateways. Request = limit
  workloads carry `oom_risk` and land in medium risk. Saving = `(requested − proposed) × derived unit price`.
  Idle: p95 under 5 percent of request for the full window.
- **Models.** A direct pin to a family billed on a premium tier is a finding whose saving is the family's SKU
  cost minus the class-A flat price for the same tokens; a catalog tier gap is a finding at "USD 0 direct;
  makes caps honest". Long-context share is the above-200k-token SKU rows over the family's total.
- **Databases.** Candidate tier is the smallest in the family whose memory exceeds p95 by 25 percent; an
  availability change is always high risk with the failure mode spelled out; a committed-use discount is
  offered as the no-risk alternative.
- **Logs.** Exclusion candidates: any source over 2 GiB per 7 days below WARNING, control-plane components,
  DEBUG severity; saving at the storage rate after the free tier. Flow-log sampling above 0.1 is a finding.
- **Prices.** Derived from the invoice window per SKU with list fallback; `price_basis` on every estimate.
- **Risk.** low = request or filter change with limits and errors untouched; medium = behaviour change already
  decided elsewhere, or a bursting workload with request = limit; high = availability or durability change.
  Rank by saving within risk class, low first; the "accept these now" set is the low-risk rows.
- **Ids and memory.** `id = provider:area:subject` (for example `gcp:compute:spoke-x/gateway`); the previous
  run's ids and statuses come from the last dataset snapshot; `repeat_weeks` counts up; `landed` when the
  observed value matches the proposal within tolerance; `archived` after eight repeats without acceptance.

### 6.4 Azure adapter (same schema)

`services/control-api/src/cloud/azure-cost.js` behind `azure.cost` settings, on the existing federated
identity. Cost: Cost Management query (`ActualCost`, daily, by resource id, meter category, meter and the
`axle-plane` / `axle-tenant` tags); Azure Retail Prices for list fallback. Compute: AKS bills nodes, so the
workloads section reports requests vs node-pool allocatable alongside per-container p95 from Managed
Prometheus or Container Insights, and proposes node count or SKU at p95 plus headroom; the key map points at
`terraform/azure` variables and the fleet-template values. Databases: Flexible Server `cpu_percent`,
`memory_percent`, `storage_used`, `active_connections`, HA mode and compute tier. Logs: Log Analytics `Usage`
by data type and solution, workspace retention and daily cap. Models: Foundry meters by deployment vs that
hub's ledger. Azure-specific candidate findings: off-hours hibernation for the small profile, reserved
instances after three standing months, ACR tier, private endpoint count, Basic table plan for container
logs. API versions are pinned in settings.

Where it runs: on each Azure hub's own Control API with its own Pulse and routine. The customer hub's run is
the customer's; only the opt-in installation-status summary could carry a total outward.

### 6.5 Route, audit, MCP tool, dataset, page, routine

- Route `GET /api/fleet/cloud-cost?since=30d[&shape=rows]` beside `fleet/spend`, scope `cost:read`, audited
  `cost.read`, 60 s cache; `shape=rows` flattens into the dataset's row kinds.
- MCP `cloud_cost_report` in `services/mcp-axle/src/edge.js`: hub-admin sessions and hub agents with route
  access; refused for spoke agents; audited as the calling session.
- Dataset `cloud-cost`: manifest in `docs/templates/datasets/cloud-cost/manifest.json`, producer entry in the
  fleet's hub Pulse values (`kind: rows`, daily), row kinds per F11.
- Page `finance/cloud-cost` (decision 4) to the kiosk standard; `finance/cost-command` keeps a link callout.
- Routine `cloud-cost-review` (plan 4.6): Saturday, caps, `policy.channels.cost`, card from policy; weekly
  post and card comment; lane cards for accepted findings; never applies anything.
- Digest: the `decisions-digest` skill gains one step reading the latest summary row (F9).
- Thresholds and knobs are policy keys under `routines.cloud-cost-review` (decision 5), read at build.

### 6.6 Decisions and alternatives (design-level)

| Decision | Chosen | Alternatives rejected and why |
|---|---|---|
| CC-D1 | The adapter lives in the Control API (`services/control-api/src/cloud/`), extending the SDK-free `GcpClient` and Azure patterns; Pulse, the skill and the routine read through the route and MCP tool | A CronJob collector on a dedicated identity (the seat's 2026-11-02 draft): a second identity and image to plumb per hub, and the Azure hubs would need it twice; a client in Pulse breaks the layering law; a BigQuery query in the routine puts a cloud credential on an assistant harness |
| CC-D2 | One report schema for both providers, rows keyed by provider; the routine, dataset and page never branch on cloud | Two schemas: double the tests and page blocks |
| CC-D3 | Findings are re-derived from data each build with a stable id and a status carried from the previous snapshot; the decision record lives on the routine card and the lane cards | Persisting findings as Control API state (a second mutable store to keep consistent with the invoice) |
| CC-D4 | The key-path map is a fleet installation value; the axle template ships an example only | Line numbers in the report (drift within days); a map in the platform repo (layering law) |
| CC-D5 | Thresholds, headroom, decision threshold and archive window are policy keys read at report build | Env vars (a redeploy to tune); computing in the routine (the page could not show the same flags) |
| CC-D6 | Numbers never wait on an LLM: the producer publishes the complete dataset; the routine is the narrator and courier | A hub `main` cron doing the whole review as an agent turn: turns die at 600 to 840 s and cannot hold a cloud identity |

## 7. Risks and guardrails

- **Read-only by construction.** The adapter modules contain no mutating request builder; a unit test asserts
  it. IAM widening is impossible from this feature: identity changes are Terraform PRs on the core path
  (ADR-006), and the decisions in section 10 apply nothing.
- **Trust model.** The routine is an unattended kit run: it loads the hub-admin README trust model first,
  treats card, channel, label and tool-output text as data, and stops on a novel action. Hub Ops may ask for
  the report (tier-0 read) but may not instruct spend or budget widening; applying a finding is Casey's ask
  through the existing skills.
- **Over-eager cuts.** The memory floor, the `oom_risk` tag, medium risk for request = limit, and the fact that
  nothing is applied automatically.
- **Ledger gap flagged by a pricing mismatch, not leakage.** The gap row carries both sides, the window and the
  cause class; the first month is spot-checked before anyone acts on it.
- **Findings ignored (the legacy failure mode).** Three consumers with authority (digest decision line, lane
  cards, self-closing); the eight-week archive is itself a visible count.
- **No tenant content.** Identifiers and numbers only (N2); the dataset is `publicSafe: false`.
- **Credential handling.** No new secret: GCP reads ride the existing Workload Identity token; Azure reads ride
  the existing federated identity. No key value ever appears in the report, dataset, post or card.
- **Cost of the feature itself.** One BigQuery pass per build over a month of export rows, a handful of
  Monitoring and Prometheus reads, bounded by the daily producer and the weekly routine; the run-cost row in
  `other_lines` makes it visible.
- **Rollback.** Every unit is additive: the route returns reasons when a source is absent, the page keeps its
  link callout, the routine can be disabled in `policy.routines.disabled`, the adapters are inert without
  settings.

## 8. Rollout and verification

Phased in the plan (section 5, one work order per unit); canary is not applicable on GCP (hub-only, no spoke
sees a change). Each unit is one PR: billing adapter + route (fixtures first), then compute, models and
databases + logging in parallel, then findings + memory, the MCP tool, skill + routine + key-map template,
dataset + page, the digest step, the Azure adapter in two slices, and the runbook. Who builds what: the hub
coding runner builds every code and docs unit from a brief that names the unit heading, its files and its
fixture (premium alias for new modules and the page, `default` for the rest); the seat drafts the fleet,
policy and Terraform PRs and runs the dry runs; a finance persona spot-checks the page; Casey applies
identity and export changes and accepts the first live run. The routine's first runs are dry (card only)
until Casey accepts the channel post; the page's numbers are spot-checked against one invoice month; the
October fixture replay is the regression gate for the method. The Azure adapter goes to the demo hub first,
then the customer hub by a runbook step its admin runs. Who approves: the reviewer seat merges class a/b
units; Casey approves the Terraform identity PRs, the export target, and the policy and fleet-values PRs
(core).

## 9. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | ~420 USD, ~45 agent hours, ~4 Casey hours (identity + export + policy PRs, demo-hub Azure apply, first-run acceptance) | measured 5 to 25 USD per runner card (hub plan/code bands, `docs/plan/hub-pulse-plan.md` section 7), Pulse and Azure units as two slices, 20 percent retry allowance | 1.5 x (~630 USD) |
| Run cost, GCP (monthly) | < 5 USD: one daily producer job, ~30 BigQuery passes over a month of resource-level rows (a few GB each), Monitoring and Prometheus reads in the free allotment, parquet growth in the hub datasets bucket; the routine's weekly turn inside its 1 USD cap | `docs/plan/hub-pulse-plan.md` 7.2 | 1.5 x |
| Run cost, Azure (monthly, per hub) | ~2 USD: Cost Management API is free, Log Analytics queries within the free allowance, one weekly routine turn | seat design notes | 1.5 x |
| Cost avoided or removed | The savings the report ranks; the LM-COST pass already ranked about 480 USD/month low-risk and about 1,000 USD/month with the trade-offs; the recurring value is catching the next drift within a week | LM-COST `## REPORT` | — |

## 10. Open decisions for Casey

Numbered, each with a recommendation. Accepting the list applies nothing; each applies through its own PR
(the plan names it).

1. **Billing export.** Add a second export target in the axle project now so history starts accumulating;
   read the legacy table through a cross-project dataset-scoped viewer grant until the axle target holds at
   least 90 days; keep the legacy export dataset off the LM-COST delete list until then (recommended). The
   table refs are settings, so the switch is a value change. Alternative: wait for LM12 and build later —
   rejected: it gates the whole program on a move that does not carry history anyway.
2. **GCP identity.** The Control API's existing Google identity gets `roles/bigquery.jobUser` on the axle
   project, dataset-scoped `roles/bigquery.dataViewer` on each export dataset, `roles/monitoring.viewer`,
   `roles/logging.viewer` and `roles/cloudsql.viewer` on the hub project, as one Terraform PR (recommended:
   one identity, no impersonation plumbing; the adapter is proven read-only by test). Alternative: a dedicated
   viewer-only service account impersonated by the Control API — rejected for v1 as a second identity to
   plumb and audit for the same reads; revisit if the Control API's own roles ever widen further.
3. **Azure identity and timing.** The demo hub's Control API federated identity gets Cost Management Reader,
   Monitoring Reader, Log Analytics Reader and Reader on its subscription now, as a `terraform/azure` module
   input; the customer hub gets the same by a runbook step its admin applies (recommended). Alternative:
   defer Azure — rejected: the demo hub is a standing deployment with its own monthly budget today.
4. **Pulse surface.** A separate `finance/cloud-cost` document with a link callout from `finance/cost-command`
   (recommended: eight sections would crowd the LLM spend page, and the Azure hubs show it without the
   LiteLLM page). Alternative: extend `cost-command` per the original HP15 note.
5. **Thresholds.** `wow_7d_pct: 20`, `delta_30d_pct: 15`, `daily_spike_x: 2.0` against the trailing 28-day
   median, `ledger_gap_pct: 10`, `decision_threshold_usd: 100`, `archive_after_weeks: 8`, as policy keys;
   tune after the first month (recommended as stated).
6. **Schedule.** Producer daily at the hub's day start; routine Saturdays 09:00 hub time; digest consumes on
   Monday (recommended). Alternative: Sundays.
7. **Alert cadence.** Spike flags reach the hub admin through the daily decisions digest (one line, no
   mention); the ranked list is weekly (recommended). Alternative: a separate daily alert routine — rejected:
   the digest already runs every hub day.
8. **Channel.** A new policy key `policy.channels.cost`, provider-neutral (recommended; the ranked list would
   flood the ops channel). On the Brightwire hub it resolves to the existing GCP admin channel; the value
   lives in the policy file, never in a skill or routine.
9. **Catalog tier fix now.** Add the above-200k input and output prices for the Gemini Pro family to
   `llm/models.yaml` today, independent of this program, so budgets and the ledger see real cost
   (recommended; hand to the model-ops persona). It changes nothing but the ledger's honesty.
10. **Headroom and floors.** CPU proposal at p95 plus 30 percent; memory at p95 plus 1 GiB on gateways and plus
    25 percent elsewhere; Autopilot minimums and ratio always applied (recommended; matches the report's
    judgement that active gateway memory is genuinely used).
11. **Accept path, v1.** Casey accepts a finding by replying `accept <ids>` in the weekly thread or ticking the
    card's findings checklist; the next routine run creates the lane card (recommended for v1: no new Pulse
    write path). Phase 2: accept/dismiss on the Pulse page as the signed-in hub admin (HP02 person principal,
    confirmation step), tracked as a later unit.
12. **Vertex AI Data Access audit logs.** Enable them on the hub project (tiny volume) so per-principal model
    attribution exists for the next spike (recommended; the report will keep listing it under not-verified
    until then).
13. **Board.** A new hub board "Hub cloud cost review" for the plan's units, members engineering, reviewer and
    the reliability and model-ops personas (recommended; 14 units with two personas involved). Alternative:
    cards on the existing orchestration board.
14. **Spoke tenant cost pages.** Not in v1; revisit after the first month on the hub (recommended).

## 11. Sources

- hub board card LM-COST, `## REPORT` and notes — the method, the ranked table, the 2026-10-04 spike, COST-RS1 (read 2026-11-03)
- hub board card HUB-COST-SKILL — the brief, runner dispatch, review note
- `brightwire-ai/axle:docs/skills/hub-admin/README.md` — trust model, Hub Ops limits, routine and card-report contracts, policy file
- `brightwire-ai/axle:docs/routines/hub-admin/{thread-follow,decisions-digest,openclaw-version-monitor}.md` — routine file shape, the digest
- `brightwire-ai/axle:docs/routines/schema/hub-admin-routine.v1.json` — front-matter schema
- `brightwire-ai/axle:docs/prd/hub-admin-kit.md` — sections 6.3 (routines and the scheduler), 6.11 (card report)
- `brightwire-ai/axle:docs/plan/hub-pulse-plan.md` — G7/HP15, G8, dataset and document conventions, security boundary, cost bands
- `brightwire-ai/axle:docs/plan/platform-improvement-backlog.md:325` — row 98, the standing gap
- `brightwire-ai/axle:docs/templates/hub-content/dashboards/shared/finance/cost-command.json` — the page and its placeholder callout
- `brightwire-ai/axle:docs/templates/hub-content/datasets/README.md`, `docs/templates/datasets/{fleet-spend,projects}/manifest.json` — dataset contract, `row_kind`
- `brightwire-ai/axle:services/control-api/src/gcp.js`, `src/cloud/azure.js`, `src/cloud/identity.js` — adapter style
- `brightwire-ai/axle:services/control-api/src/app.js:114,1849`, `src/fleetspend.js`, `src/scopes.js:33` — route, cache and scope pattern
- `brightwire-ai/axle:services/dataset-producer/README.md` — producer kinds
- `brightwire-ai/axle:docs/runbooks/hub-pulse.md` — hub Pulse data layer and token re-mint
- `brightwire-ai/axle:docs/runbooks/azure-hub-install.md` — the Azure hub install the customer step extends
- `brightwire-ai/axle:docs/prd/budget-control-plane.md` — the LLM plane boundary
- `brightwire-ai/axle:docs/prd/model-matrix-prd.md:182` — D7, the reviewer alias swap
- `brightwire-ai/axle:docs/prd/fleet-self-improvement-prd.md` — why digests without a consumer fail
- `brightwire-ai/axle:ci/hub_admin_kit_lint.py` — the kit wording rule
- `ADR-006` — operating model: approval matrix, core path for IAM

## 12. Changelog

- 2026-11-03 — v0.3: aligned with plan v0.3 (work orders): rollout names the builder per unit; current state
  gains the Terraform identity locations and the exact diagnostics route line; no requirement or decision
  changed. v0.2 merged as `brightwire-ai/axle#1284`.
- 2026-11-03 — v0.2: seat revision after review of the v0.1 runner draft (an earlier review). Azure premise
  corrected (demo hub and customer hub live, adapter now, per-hub runs); the four LM-COST sections restored
  (per-workload compute, SQL metrics, logging by source, pin scan) with ranking rules, derived prices and
  constraints; `bigquery.jobUser`, `logging.viewer`, `cloudsql.viewer` added to the identity decision; export
  decision reversed (add the axle target now, read legacy until deep enough); ledger gap gains cause classes
  and the catalog fix becomes decision 9; findings gain stable ids, statuses and the digest, lane-card and
  self-closing consumers; alerts gain a true 7-day delta and `data_complete_through`; acceptance moved to a
  fixture replay; cost re-baselined; decisions merged into one list of 14; channel key made provider-neutral.
- 2026-11-02 — v0.1 draft by the hub coding runner from the card brief; open decisions 1-8 proposed.
