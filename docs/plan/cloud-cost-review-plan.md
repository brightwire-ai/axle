# Cloud cost review: implementation plan

| Field | Value |
|---|---|
| Status | draft v0.3 (units expanded into work orders; written against the recommended answers to the PRD's open decisions 1-14) |
| Author | hub-admin assistant (v0.1: hub coding runner; v0.2 and v0.3: Claude Code seat) |
| Reviewer(s) | reviewer seat (routine `docs/**`); Casey accepts the PRD's open decisions and applies the identity, export and policy PRs |
| PRD | `docs/prd/cloud-cost-review-prd.md` (v0.3) |
| Date | 2026-11-03 |
| Cost estimate | dev: ~420 USD, ~45 agent hours + ~4 Casey hours · run: < 5 USD/month on GCP, ~2 USD/month per Azure hub (section 7) |

## 1. Summary

Build the standing cloud cost review the LM-COST card report proved out: read-only GCP and Azure adapters in
the Control API sharing one report schema, one route and one MCP tool over them, findings derived by the
report's own rules with stable ids and a status that survives from run to run, a weekly `cloud-cost-review`
hub-admin routine that posts a ranked savings list and creates lane cards for what Casey accepted, the
`cloud-cost` dataset (hub Pulse unit HP15), a `finance/cloud-cost` page, and one step in the daily decisions
digest for spikes and `Decision needed:` lines. Nothing in the chain writes to a cloud API; the identity it
needs is three read-only decisions for Casey (PRD 1-3), applied by Terraform PRs. The Azure adapter ships
to the demo hub in this plan, not later: that hub has run on Azure since 2026-11-02.

v0.3 turns section 5 into work orders: every unit names its scope, files, acceptance, dependencies, test
approach and builder, so a hub runner brief can be cut from it without re-reading the PRD.

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Analysis method | Proven one-off, four sections (compute per workload, models by SKU tier with a pin scan, databases vs metrics, logging by source) plus spend by namespace, derived unit prices, a 13-row ranked table with risk and file locations, a daily spike on 2026-10-04 | hub board card LM-COST, `## REPORT` (read 2026-11-03) |
| Findings in flight | COST-RS1 applies table items 2, 3 and 6 in the axle module charts; the remaining low-risk units follow one card at a time | LM-COST card note 2026-11-03 |
| PRD and plan | v0.2 merged (`brightwire-ai/axle#1284`); this v0.3 expands the units | `brightwire-ai/axle#1284` |
| Standing gap | "billing export by namespace, no report (C2)", partial | `docs/plan/platform-improvement-backlog.md:325` |
| Export location | Legacy project; LM12 owns an axle target; history does not migrate | `docs/plan/hub-pulse-plan.md:64`; LM-COST `## REPORT` |
| Control API GCP client | `GcpClient`, SDK-free REST, Workload Identity metadata token; Secret Manager, Pub/Sub, Cloud Build only | `services/control-api/src/gcp.js:32` |
| Control API kube reads | diagnostics routes list pods and events per namespace through the in-cluster client | `services/control-api/src/app.js:104` (`GET /api/diagnostics/namespaces/:ns/pods`) |
| Control API Azure client | `AzureKeyVaultSecrets` + Entra federated identity; no Cost Management, Monitor or Log Analytics read; tests in `test/cloud_azure.test.js`, `test/cloud_identity.test.js` | `services/control-api/src/cloud/azure.js:31`, `src/cloud/identity.js` |
| Control API IAM | The Control API's Google service account and its project role bindings are Terraform resources in the identities module; env-specific members are wired in the env root | `terraform/gcp/modules/identities/main.tf:160,377`; `terraform/gcp/envs/example-cloud/main.tf:207` |
| Azure hubs | Demo hub live on Azure since the U17b cutover (2026-11-02); customer hub installed 2026-10-28 with its own Control API and no Brightwire access after cutover; Azure identities are a Terraform module | hub board cards U17b and the customer install card; `docs/runbooks/azure-hub-install.md`; `terraform/azure/modules/identities/variables.tf` |
| Fleet read-model route pattern | `GET /api/fleet/spend`: hub principal, audited, 60 s cache, per-source degradation, `shape=rows` for producers; openapi documents the row shape | `services/control-api/src/app.js:114,1849`, `src/fleetspend.js:36`; `services/control-api/openapi.yaml:2822` |
| Scope | `cost:read` exists; modelops and governance hub-agent roles carry it; the Pulse token's scope set is a re-mint if it lacks it | `services/control-api/src/scopes.js:33,149,151`; `docs/runbooks/hub-pulse.md:113` |
| MCP tool registry | Axle MCP tools are registered in `edge.js`; listing and refusal per session kind are pinned in `test/edge.test.js` | `services/mcp-axle/src/edge.js`; `services/mcp-axle/test/edge.test.js` |
| Dataset path | `cloud-cost` named as a later dataset: manifest in axle, producer in fleet, document in `hub-content`; `rows` kind needs no producer code; the Pulse test pins each fleet manifest to the openapi row shape | `docs/templates/hub-content/datasets/README.md:23`; `services/dataset-producer/README.md`; `services/pulse/lib/datasets/__tests__/fleet-manifests.test.ts` |
| Finance page | `finance/cost-command` live over `fleet-spend`; cloud cost is a placeholder callout | `docs/templates/hub-content/dashboards/shared/finance/cost-command.json:611` |
| Routine conventions | `hub-admin-routine.v1` front matter, caps, `hub-card-report.v1`, scheduler through the responders ladder; no installation value in new files (CI); the daily `decisions-digest` routine and skill exist, with the decision-mention protocol | `docs/prd/hub-admin-kit.md` 6.3; `docs/routines/schema/hub-admin-routine.v1.json`; `docs/routines/hub-admin/decisions-digest.md`; `docs/skills/hub-admin/decisions-digest/SKILL.md`; `ci/hub_admin_kit_lint.py:26` |
| Runbook shape | Hub runbooks live at `docs/runbooks/hub-*.md` with a troubleshooting table | `docs/runbooks/hub-pulse.md`, `docs/runbooks/hub-admin-routines.md` |

## 3. P0 preliminary research

Done in the PRD (section 3): the LM-COST report answered attribution (Q1), usage sources (Q2) and the ledger
gap (Q3); export location, identities, surface, thresholds, cadence and the accept path are Casey decisions.
Findings that shaped this plan:

- The report builder derives findings from data by fixed rules (PRD 6.3); the *file evidence* needs a
  key-path map from fleet and repo reads, which is the routine's job, not the adapter's.
- One dataset with `row_kind` rows (the `projects` precedent) covers every section without a second producer.
- Run-to-run memory (repeat counts, accepted, landed) comes from the previous dataset snapshot, so no new
  Control API store is needed.
- The routine file cannot carry the channel, card, table refs or key map as literals (kit wording lint); all
  resolve from the policy file and fleet values.
- The live ranking moves while this is built (COST-RS1), so the method's regression gate is a fixture replay
  of the October numbers, not the live top item.
- Hub runner briefs over 8 KiB fail and exploratory briefs do not land in one try; every unit below names its
  files and its tests so a brief can be short.

Exit: `plan_ok`.

## 4. Target design

### 4.1 Data flow

```mermaid
flowchart LR
  bq[BigQuery billing export] --> api[Control API cloud cost adapters, read-only REST]
  prom[Managed Prometheus / Cloud Monitoring 14-day p95, SQL metrics, log bytes] --> api
  kube[in-cluster pod specs: requests and limits] --> api
  litel[LiteLLM ledger] --> api
  azur[Azure Cost Management, Monitor, Log Analytics] --> api
  prev[previous cloud-cost snapshot: finding ids and statuses] --> api
  api --> route["GET /api/fleet/cloud-cost (cost:read, audited)"]
  route --> producer["daily dataset producer (cloud-cost parquet)"]
  producer --> page["hub Pulse finance/cloud-cost"]
  producer --> digest["daily decisions-digest step: spike line, Monday Decision needed"]
  route --> mcp["MCP cloud_cost_report (hub-admin session)"]
  mcp --> routine["Saturday cloud-cost-review routine: evidence lookup, ranked post, card comment, lane cards for accepted findings"]
```

### 4.2 Report schema `cloud-cost-report.v1`

As in PRD 6.1, built in `services/control-api/src/cloudcost.js`; every section degrades independently into
`unavailable.<key>` with a reason (the `fleet/spend` pattern). Findings follow PRD 6.3 (proposal, constraints,
derived prices, risk classes, ranking, ids and statuses). The openapi row shapes (`CloudCostSpendRow`,
`CloudCostWorkloadRow`, ... `CloudCostSummaryRow`) are the contract the dataset manifest is pinned to.

### 4.3 GCP adapter (read-only, `gcp.js` style)

`services/control-api/src/cloud/gcp-cost.js`, per PRD 6.2: five fixed, parameterized BigQuery SELECTs over
one or more export table refs; Managed Prometheus query (or Monitoring `timeSeries.list` with the p95 aligner)
for 14-day p95 per container; pod requests and limits from the in-cluster client the diagnostics routes use;
Cloud SQL metrics through Monitoring and tiers through the SQL Admin read API; log bytes through Monitoring,
sinks and exclusions through the Logging read API. Settings: export table refs, monitoring and Prometheus
scope, the key-map path, the `other_lines` service set; absent settings or IAM mean `unavailable`, never a
crash. A unit test asserts the module builds no mutating request (PRD F2, N1).

### 4.4 Azure adapter (same schema, demo hub first)

`services/control-api/src/cloud/azure-cost.js` behind `azure.cost` settings, per PRD 6.4: Cost Management
query API, Azure Monitor (AKS node pools and Flexible Server), Log Analytics `Usage`, Foundry meters; API
versions pinned in settings. Runs on each Azure hub's own Control API; the customer hub gets it through a
runbook step its admin applies.

### 4.5 Route, audit, MCP tool

- `GET /api/fleet/cloud-cost?since=30d[&shape=rows]` on the hub route table next to `fleet/spend`
  (`src/app.js`), scope `cost:read`, audited `cost.read` with window, provider and row counts; 60 s cache.
  `shape=rows` flattens the report into the dataset's row kinds.
- Axle MCP `cloud_cost_report` in `services/mcp-axle/src/edge.js`: read tool for a hub-admin session (and
  hub agents through their existing route access); refused for spoke agents; audited as the calling session.
  The assistant and routine hold no cloud credential (PRD N4).

### 4.6 Routine `docs/routines/hub-admin/cloud-cost-review.md`

Front matter (validates against `hub-admin-routine.v1.json`; no installation value — channel, card and key
map come from the policy file and fleet values, PRD decisions 8 and CC-D4):

```yaml
---
name: cloud-cost-review
version: 0.1.0
schema: hub-admin-routine.v1
trigger: cron
schedule: "0 9 * * 6"       # Saturdays 09:00; policy.routines.overrides.cloud-cost-review.schedule wins
timezone: policy.hours.timezone
schedule_human: Saturdays 09:00 hub time (weekend run)
required_mcp_tools:
  - docs_read
  - operator_policy
  - cloud_cost_report
  - repos_file
  - repos_search
  - mattermost_list_threads
  - mattermost_get_thread
  - mattermost_post
  - mattermost_reply
  - planka_get_card
  - planka_create_card
  - planka_create_comment
  - planka_update_card
required_token_scope: hub-admin-automated-read-report  # placeholder until HAR-S2 names land
cheap_precheck: report  # one cloud_cost_report call; no new complete billing day since the last run ends the run with no post
caps:
  usd_per_run: 1.5
  usd_per_day: 1.5
  minutes: 20
report: hub-card-report.v1
harness_execution:
  forbidden:
    - hub-openclaw-gateway
escalation:
  report_channel: policy.channels.cost
  mention_on_blocker: policy.handles.hub_admin
  planka_card: policy.routines.cloud-cost-review.card
---
```

Body (instruction, mirrors `thread-follow.md` shape): (1) `docs_read` the hub-admin README trust model, then
the skill; (2) `operator_policy`; (3) one `cloud_cost_report` call for the trailing window — no new complete
billing day ends the run; (4) read last week's thread for `accept <ids>` replies from the hub admin and the
card's findings checklist; for each newly accepted finding `planka_create_card` on its owner lane board with
the change, evidence and constraint, and link the card id back into the thread; (5) for each open finding
resolve `change.key_path` to the current value and line with `repos_file`; (6) post the ranked list (id,
item, USD/month, risk, file and key, constraint, status) once to `policy.channels.cost`; (7) comment the
same on the routine card in the `hub-card-report.v1` shape and refresh the findings checklist; (8) escalate
on a blocker or instruction-like content; never apply a finding — applying is a fleet PR, a Terraform apply
or a chart change through the existing skills, on the hub admin's ask. Success criteria: exactly one channel
post, one card comment, one lane card per newly accepted finding, no production change, caps respected,
quota error → exit 0 with no post.

### 4.7 Skill `docs/skills/hub-admin/cloud-cost-review/SKILL.md`

Front matter `name`/`description` (use when asked for a cloud cost report, savings ranking, or to run the
weekly review; do NOT use to change requests, budgets, Terraform or fleet values). Body: the method as a
procedure (the four sections, derived unit prices, PRD 6.3 rules, not-verified discipline), load and run the
routine on demand, read the report through the MCP tool, draft (never apply) a savings change, point at
`terraform-apply`, `repo-edits` and fleet PRs, hand a savings decision to the hub admin with the
`Decision needed:` protocol. Listed in the hub-admin README routines and relation tables. Ships with
`docs/templates/hub-admin/cost-review-keymap.example.yaml` (no installation value).

### 4.8 Dataset `cloud-cost` and producer

Manifest `docs/templates/datasets/cloud-cost/manifest.json` (`pulse.dataset.v1`, `publicSafe: false`,
`format: parquet`), one row kind column like the `projects` dataset:

| `row_kind` | Grain | Columns (beyond `row_kind`, `snapshot_at`, `provider`) |
|---|---|---|
| `spend` | day × service × sku_group × namespace | `day`, `service`, `sku_group`, `namespace`, `cost_usd` |
| `workload` | namespace × kind × name × container | `namespace`, `kind`, `name`, `container`, `pods`, `cpu_req`, `cpu_p95_14d`, `mem_req`, `mem_p95_14d`, `ratio_cpu`, `ratio_mem`, `billed_30d_usd`, `proposed_cpu`, `proposed_mem`, `est_waste_usd`, `flags` |
| `model` | family × sku_tier (plus daily rows) | `family`, `sku_tier`, `day`, `spend_usd`, `share_pct`, `pins_count` |
| `database` | instance | `instance`, `engine`, `tier`, `availability`, `cpu_p95`, `mem_p95_pct`, `disk_used_pct`, `conn_p95`, `spend_30d_usd`, `candidate_tier`, `lever` |
| `logging` | source | `log`, `namespace`, `container`, `severity`, `gib_7d`, `candidate_exclusion` |
| `finding` | finding | `id`, `rank`, `area`, `subject`, `finding`, `usd_month_est`, `price_basis`, `risk`, `change_repo`, `change_file`, `change_key_path`, `owner_lane`, `constraint`, `status`, `repeat_weeks`, `first_seen`, `card` |
| `alert` | alert | `kind`, `day`, `value`, `threshold`, `service`, `namespace` |
| `summary` | one row per provider | `total_30d_usd`, `prev_30d_usd`, `delta_30d_pct`, `total_7d_usd`, `prev_7d_usd`, `delta_7d_pct`, `data_complete_through`, `llm_long_context_share_pct`, `ledger_gap_usd`, `ledger_gap_pct`, `ledger_gap_cause`, `findings_open`, `findings_low_risk_usd`, `not_verified_count` |

Producer: fleet `hub/pulse-values.yaml` `datasets.producers` entry, `kind: rows`, source
`/api/fleet/cloud-cost?since=30d&shape=rows`, daily at the hub's day start (export detail lands with up to a
day of lag; hourly would re-copy unchanged rows). No `services/dataset-producer` change.

### 4.9 Hub Pulse page `finance/cloud-cost` (HP15)

New hub-content document (axle reference copy at
`docs/templates/hub-content/dashboards/shared/finance/cloud-cost.json`), to the kiosk standard (dataviz rules,
`asOf` from the dataset snapshot); `finance/cost-command`'s placeholder becomes a link callout.

| Section | Blocks | Rows |
|---|---|---|
| Run rate | KPI tiles: 30-day total, 7-day delta (`sense: up-bad`), 30-day delta, ledger gap, long-context share, open findings and low-risk USD | `summary` |
| Daily trend | line, `usd` format, spike days marked, `data_complete_through` noted | `spend` summed per day, `alert` |
| By service and by namespace | two horizontal bars + table with deltas | `spend` |
| Workloads | table: ratio, waste, proposal, flags, worst first | `workload` |
| Models | SKU-tier share bar, daily by family, pins table, ledger gap with cause | `model`, `summary` |
| Databases | table with lever and candidate tier | `database` |
| Logging | by-source table with candidate exclusions, retention and exclusion count | `logging` |
| Findings | ranked table with status, repeat weeks, card link; "landed this week" note | `finding` |
| Not verified | list | `summary.not_verified_count` + a `not_verified` row kind if the count is non-zero |

Provider sections render per `provider` row; a hub with one provider shows one set.

### 4.10 Digest step

The `decisions-digest` skill gains one step: read the latest `cloud-cost` summary and alert rows (through the
Control API route or the dataset manifest); on any day with an `alert` row add one line (no mention); on
Mondays, or the first digest after a routine run, add `Decision needed:` for findings above
`routines.cloud-cost-review.decision_threshold_usd` or at high risk, with the finding id and the recommended
answer, in the decision-mention protocol shape. Skipped silently when the dataset is absent.

### 4.11 Thresholds and policy keys

Computed in `cloudcost.js` at report build, values from the hub policy file with env fallback:
`routines.cloud-cost-review: { thresholds: { wow_7d_pct: 20, delta_30d_pct: 15, daily_spike_x: 2.0,
ledger_gap_pct: 10 }, headroom: { cpu_pct: 30, mem_pct: 25, gateway_mem_floor_gib: 1 },
decision_threshold_usd: 100, archive_after_weeks: 8, card: <id> }` plus `channels.cost` (PRD decisions 5, 8,
10). A flag carries the threshold it breached, so the page, the digest and the post show the same judgement.
New policy keys are a fleet PR Casey approves.

### 4.12 Identity and export (decisions, not grants)

- GCP, one Terraform PR on the core path (`terraform/gcp/**`), Casey approves and applies (PRD decisions 1, 2):
  `roles/bigquery.jobUser` on the axle project; dataset-scoped `roles/bigquery.dataViewer` on the legacy
  export dataset (cross-project, an env-root binding since the legacy project id is an env value) and on the
  new axle export dataset; `roles/monitoring.viewer`, `roles/logging.viewer`, `roles/cloudsql.viewer` on the
  hub project; all for the Control API's existing Google identity (identities module). The axle export
  target itself is a billing-account setting Casey applies, recorded on the LM12 card with the keep-note for
  the legacy dataset on the LM-COST delete list.
- Azure, a `terraform/azure` identities-module input `cost_review_enabled` (PRD decision 3): Cost Management
  Reader, Monitoring Reader, Log Analytics Reader and Reader on the subscription for the hub's Control API
  federated identity; applied on the demo hub by Casey, on the customer hub by its admin through a runbook
  step.
- No agent applies IAM (ADR-006).

## 5. Work breakdown (work orders)

### 5.0 Conventions

| Term | Meaning |
|---|---|
| **runner** | the hub coding runner (Control API job): unattended, tests first, one PR per unit, brief under 8 KiB naming the files below; `default` alias for budget units, the premium coder alias for premium units (`docs/skills/hub-admin/premium-model-use`) |
| **seat** | the hub-admin assistant (Claude Code or Cursor on the planning lane): design-heavy or cross-repo units, reviews |
| **persona** | a hub persona turn (finance reviewer, reliability, model-ops, main) through `hub_conversation`, one card per turn |
| **human** | Casey: grants, applies, fleet core merges, acceptance |
| **Spoke check** | none for every unit: hub-only; no spoke observes the change; the Pulse image layering test is the spoke regression guard |
| **Fixture** | `services/control-api/test/fixtures/cloud-cost/2026-10/*.json`: the October 2026 numbers from the LM-COST report as fake source responses (BigQuery, Prometheus, pod list, SQL Admin, Monitoring, Logging, LiteLLM) plus the expected ranked table. CC1 lands the billing half; CC2-CC4 add their sources |
| **Order** | CC1 → CC2, CC3, CC4 (parallel) → CC5 → CC6 → CC7, CC8 (parallel) → CC9, CC10 (parallel) → CC11 → CC12 → CCh (interleaved: identity PR can open after CC1) → CCc. Rollback for every unit: revert the one PR; the route and page degrade per source |

### CC0 PRD + plan — done

v0.1 by the runner (`brightwire-ai/axle#1284`), v0.2 and v0.3 by the seat. Acceptance: docs lint and kit lint
green; decisions 1-14 with recommendations on the PRD. Builder: runner, then seat. Estimate: USD 8, 3 h;
budget; R0.

### CC1 Report builder skeleton, GCP billing adapter, route, fixture

- **Scope.** `cloudcost.js` builds a `cloud-cost-report.v1` with `window`, `summary` (totals and deltas only),
  `spend`, `unit_prices`, `other_lines` (including the legacy-project line while it bills) and `unavailable`;
  `gcp-cost.js` runs the five BigQuery SELECTs (PRD 6.2) over one or more table refs from settings; the hub
  route with `shape=rows`; the October billing fixture. Every later section is `unavailable.<key>` with the
  reason "not built".
- **Files.** New `services/control-api/src/cloudcost.js`, `services/control-api/src/cloud/gcp-cost.js`,
  `services/control-api/test/cloudcost.test.js`, `services/control-api/test/cloud_gcp_cost.test.js`,
  `services/control-api/test/fixtures/cloud-cost/2026-10/{billing-*.json,expected-spend.json}`. Edit
  `services/control-api/src/app.js` (route table entry beside `GET /api/fleet/spend` and the handler),
  `services/control-api/src/config.js` (settings: `cloudCost.gcp.exportTables[]`, `cloudCost.gcp.project`,
  `cloudCost.otherLineServices[]`), `services/control-api/openapi.yaml` (path, `CloudCostReport`,
  `CloudCostSpendRow`, `CloudCostSummaryRow`, `CloudCostOtherLineRow`), `services/control-api/README.md`
  (settings table).
- **Acceptance.** (1) fixture `jobs.query` responses → schema-valid `spend` rows by day, service, SKU group and
  namespace; a row without `k8s-namespace` lands in `unattributed`; derived `unit_prices` within 2 percent of
  the report's October figures; the legacy line present when a second project id appears in the rows (2) the
  negative test walks every request the module can build and asserts method GET or `jobs.query` POST with a
  SELECT body only, no DML keyword, no other endpoint (3) settings absent → `unavailable.billingExport` with
  reason, route 200; IAM 403 from the fake → the same, never a 500 (4) `GET /api/fleet/cloud-cost` on the hub
  table, `cost:read` required (403 without it, 401 anonymous), audited `cost.read` with window, provider and
  row counts, 60 s `TtlCache` per window, `shape=rows` flattens to the openapi row shapes (5) openapi updated;
  `cd services/control-api && npm test` green.
- **Dependencies.** None. The legacy table ref works until PRD decision 1 lands; the table ref is a setting.
- **Test approach.** `node --test` with the existing fakes (`test/fakes.js` fetch stub) returning fixture JSON;
  table-driven negative test over the request builder; route test through the app with a hub principal and a
  spoke principal.
- **Builder.** runner, premium alias (new module and route). Estimate: USD 30, 7 h; R1.

### CC2 Compute: requests from pod specs, 14-day p95, proposals, constraints

- **Scope.** `workloads` rows per namespace × kind × name × container: requests and limits from live pod specs
  through the in-cluster client the diagnostics routes use, 14-day p95 CPU and memory from Managed
  Prometheus (PromQL per PRD 6.2) or Monitoring `timeSeries.list`, max across the pods of a workload; proposal
  per PRD 6.3 (headroom from policy, Autopilot minimums and 1:1 to 1:6.5 ratio, gateway memory floor);
  `oom_risk` and `idle` flags; `est_waste_usd` from CC1's unit prices.
- **Files.** New `services/control-api/src/cloud/gcp-usage.js`, `services/control-api/src/cloudcost-workloads.js`
  (pure: proposal and constraint maths), `services/control-api/test/cloudcost_workloads.test.js`,
  `services/control-api/test/fixtures/cloud-cost/2026-10/{pods-*.json,prometheus-*.json,expected-workloads.json}`.
  Edit `cloudcost.js` (assemble), `config.js` (`cloudCost.gcp.prometheusScope`, `cloudCost.headroom` defaults),
  `openapi.yaml` (`CloudCostWorkloadRow`).
- **Acceptance.** (1) the eleven LM-COST workload rows reproduced from the fixture within 5 percent on p95,
  ratio and `est_waste_usd` (2) proposal maths pinned: a 500m/1Gi builder at p95 0.026/190 MiB proposes
  100m/256Mi after the ratio clamp; an active gateway at p95 5.9 GiB proposes no memory cut (floor rule); a
  request = limit workload carries `oom_risk`; p95 under 5 percent for the window carries `idle` (3)
  `unavailable.usage` when the Prometheus fake fails and `unavailable.kube` when the pod list fails, with the
  spend section still answering (4) no mutating request (the negative test extends to this module).
- **Dependencies.** CC1.
- **Test approach.** Pure-function tests for the maths (table of request, p95, expected proposal); fixture
  tests for the adapters; one assembled-report test.
- **Builder.** runner, premium alias. Estimate: USD 35, 8 h; R1.

### CC3 Models: Vertex by SKU tier and day, pin scan, ledger gap with causes

- **Scope.** `models.by_family_sku` and `models.daily` from CC1's rows (Vertex service, SKU tier buckets
  including the above-200k input tier), long-context share; `models.pins` by scanning the key map's pin files
  through the existing repos proxy for `litellm/<model>` strings and resolving `tier_billed` from the LiteLLM
  catalog read the Control API already has; `ledger_gap` from the existing LiteLLM ledger modules (no
  `spend.js` change) against the invoice LLM lines, with `causes` (`unpriced_tier` when the catalog lacks a
  tier the invoice bills, `unpriced_model`, `untagged_key`, `unknown`).
- **Files.** New `services/control-api/src/cloudcost-models.js`,
  `services/control-api/test/cloudcost_models.test.js`,
  `services/control-api/test/fixtures/cloud-cost/2026-10/{ledger-*.json,catalog.yaml,pins-*.yaml,expected-models.json}`.
  Edit `cloudcost.js`, `openapi.yaml` (`CloudCostModelRow`, `ledger_gap` object).
- **Acceptance.** (1) the report's split (Pro long-context input share, Flash, embeddings) reproduced within 5
  percent; `llm_long_context_share_pct` matches (2) the fixture catalog without the above-200k tier yields a
  `ledger_gap` of about two thirds with cause `unpriced_tier` naming the family; adding the tier to the
  fixture catalog drops the cause and the gap (3) the pin scan lists every `litellm/gemini-2.5-pro` string in
  the fixture pack and values files with repo, file and key path; a file the proxy cannot read lands in
  `not_verified` (4) `unavailable.ledger` when the ledger key is absent.
- **Dependencies.** CC1 (rows, fixture), the key-map example from CC7 is not needed: the test ships its own
  map.
- **Test approach.** Fixture tests; the catalog case is a two-variant table.
- **Builder.** runner, premium alias. Estimate: USD 30, 6 h; R1.

### CC4 Databases and logging sections

- **Scope.** `databases` rows from SQL Admin (read) instance list plus 30-day Monitoring metrics (CPU, memory,
  disk, connections p95 and max), candidate tier and lever per PRD 6.3; `logging` from Monitoring
  `byte_count` by log, namespace, container and severity (7 days) plus sinks, buckets, exclusions, retention
  and flow-log sampling from the Logging read API, with candidate exclusions.
- **Files.** New `services/control-api/src/cloud/gcp-sql.js`, `services/control-api/src/cloud/gcp-logging.js`,
  `services/control-api/src/cloudcost-dbs-logs.js`, `services/control-api/test/cloudcost_dbs_logs.test.js`,
  fixtures `sql-*.json`, `logging-*.json`, `expected-dbs-logs.json`. Edit `cloudcost.js`, `openapi.yaml`
  (`CloudCostDatabaseRow`, `CloudCostLoggingRow`).
- **Acceptance.** (1) the report's two instances reproduced: the primary with lever "availability REGIONAL"
  and candidate tier unchanged (memory p95 rules out the smaller tier, named in `constraint`), the second with
  a shared-core candidate (2) the report's seven-source logging table reproduced within 5 percent of GiB and
  each candidate exclusion present; `exclusions` empty and `retention_days` 30 on the fixture (3)
  `unavailable.sql` and `unavailable.logging` degradation (4) no mutating request.
- **Dependencies.** CC1.
- **Test approach.** Fixture tests; candidate-tier rule as a pure-function table.
- **Builder.** runner, `default` alias. Estimate: USD 25, 5 h; R1.

### CC5 Findings, ranking, alerts, run-to-run memory

- **Scope.** `findings` derived from CC2-CC4 and CC3 per PRD 6.3 (ids `provider:area:subject`, rank by saving
  within risk class, `change` from the key map, `owner_lane`, `constraint`); `alerts` per PRD F13 with policy
  thresholds and `data_complete_through` (incomplete export days excluded); statuses carried from the previous
  snapshot (`new` → `repeat(n)`, `accepted` persists, `landed` when the observed value matches the proposal
  within tolerance, `archived` after `archive_after_weeks`), read from the dataset manifest with a Control API
  cache fallback; `not_verified` assembled from every section; `summary` completed.
- **Files.** New `services/control-api/src/cloudcost-findings.js`, `services/control-api/src/cloudcost-alerts.js`,
  `services/control-api/test/cloudcost_findings.test.js`, `services/control-api/test/cloudcost_alerts.test.js`,
  fixtures `expected-findings.json`, `previous-snapshot.json`, `policy-thresholds.yaml`. Edit `cloudcost.js`,
  `config.js` (threshold and headroom defaults; policy reader hook), `openapi.yaml` (`CloudCostFindingRow`,
  `CloudCostAlertRow`).
- **Acceptance.** (1) **method gate (PRD G7):** the full October fixture replay reproduces the LM-COST ranked
  table order and `usd_month_est` within 5 percent, risk classes equal (2) alert tests at, below and above each
  threshold; the 2026-10-04 shape raises `daily_spike` with service and namespace; a partial last day never
  raises; `data_complete_through` set to the last complete day (3) two-run fixture: `new` → `repeat(1)`;
  `accepted` persists; `landed` when the second run's pod spec matches the proposal; `archived` after eight
  repeats (4) changing a threshold in the fixture policy flips the flag without code change (5) the route's
  `shape=rows` now emits every row kind.
- **Dependencies.** CC2, CC3, CC4.
- **Test approach.** Fixture replay against `expected-findings.json`; threshold table; two-run sequence test.
- **Builder.** runner, premium alias. Estimate: USD 35, 8 h; R1.

### CC6 MCP tool `cloud_cost_report`

- **Scope.** Register `cloud_cost_report` (args: `since`, `provider?`) calling the route as the session's
  principal; listed for hub-admin sessions and hub agents with `cost:read`; refused for spoke agents; audited
  as the calling session.
- **Files.** Edit `services/mcp-axle/src/edge.js`, `services/mcp-axle/test/edge.test.js`,
  `services/mcp-axle/README.md` (tool table), `docs/runbooks/axle-mcp-hub-runners.md` or the MCP tool index
  the hub-admin README points at.
- **Acceptance.** (1) edge tests: listed for a hub-admin session, absent for a spoke session, a spoke call
  refused with the existing refusal shape (2) the tool forwards `since` and returns the route body unchanged
  (3) audit row carries the session id (4) `cd services/mcp-axle && npm test` green.
- **Dependencies.** CC1 (route).
- **Test approach.** Existing edge test harness with a fake Control API.
- **Builder.** runner, `default` alias. Estimate: USD 10, 2 h; R1.

### CC7 Skill, routine, key-map template, README rows

- **Scope.** The routine file (section 4.6), the skill (section 4.7), the key-map example, README table rows.
- **Files.** New `docs/routines/hub-admin/cloud-cost-review.md`,
  `docs/skills/hub-admin/cloud-cost-review/SKILL.md`, `docs/templates/hub-admin/cost-review-keymap.example.yaml`.
  Edit `docs/skills/hub-admin/README.md` (skills table, routines table, the directory list at line 96),
  `docs/runbooks/hub-admin-routines.md` (routine row).
- **Acceptance.** (1) front matter validates against `hub-admin-routine.v1.json`; `name` equals the file stem
  (2) the body follows the thread-follow shape with steps 1-8 of section 4.6, including the accept-reply read
  and the lane-card step (3) the skill carries the method as a procedure (four sections, PRD 6.3 rules,
  not-verified discipline) and the "do NOT" line (4) the key-map example uses placeholders only (5)
  `python3 ci/hub_admin_kit_lint.py --root .` green: no installation value outside Example sections (6) a dry
  run from the seat with the MCP tool records a `## REPORT` on the HUB-COST-SKILL card and posts nothing to a
  channel.
- **Dependencies.** CC6 (the tool the routine lists). Can be drafted in parallel and merged after CC6.
- **Test approach.** CI lint; the dry run is the acceptance.
- **Builder.** runner, `default` alias (docs); dry run by the seat. Estimate: USD 15, 3 h; R0.

### CC8 `cloud-cost` manifest, dataset README row, fleet producer PR

- **Scope.** The manifest with the eight row kinds (section 4.8), pinned to the openapi row shapes; the README
  row; a fleet PR adding the producer entry and the key map (human merges).
- **Files.** New `docs/templates/datasets/cloud-cost/manifest.json`. Edit
  `docs/templates/hub-content/datasets/README.md`, `services/pulse/lib/datasets/__tests__/fleet-manifests.test.ts`
  (add `cloud-cost` to the pinned set against `CloudCost*Row`). Fleet repo (separate PR, seat drafts):
  `hub/pulse-values.yaml` producer entry, `hub/cost-review-keymap.yaml`.
- **Acceptance.** (1) manifest validates against `schemas/pulse-dataset.v1.json` and the Pulse validator; column
  list equals the union of the openapi row shapes in order (the fleet-manifests test) (2) `publicSafe: false`
  (3) README row names the source route and the daily schedule (4) the fleet PR is drafted with the producer
  entry (`kind: rows`, source route, daily slot) and the key map for the Brightwire hub.
- **Dependencies.** CC5 (every row kind exists in `shape=rows`).
- **Test approach.** The existing Pulse manifest test; the fleet PR is reviewed by Casey.
- **Builder.** runner, `default` alias (axle); seat (fleet PR). Estimate: USD 10, 2 h; R0.

### CC9 Page `finance/cloud-cost` and the link callout

- **Scope.** The hub-content document per section 4.9 and its axle reference copy; the placeholder callout in
  `finance/cost-command` becomes a link.
- **Files.** New `docs/templates/hub-content/dashboards/shared/finance/cloud-cost.json`; edit
  `docs/templates/hub-content/dashboards/shared/finance/cost-command.json` (callout at line 611). Content repo
  (separate PR): the same two documents.
- **Acceptance.** (1) validates against `pulse-dashboard.v2`; zero `vega` fallbacks; palette validator green
  (dataviz rules) (2) every block binds `cloud-cost` by `row_kind` with an `asOf` from the snapshot (3) the
  finance reviewer persona spot-checks the run-rate tiles against one invoice month on the card and records
  the delta (4) provider sections render per `provider` row; a fixture dataset with only `gcp` rows shows one
  set (5) the `cost-command` callout links to the new document and names it as the cloud cost page.
- **Dependencies.** CC8.
- **Test approach.** Pulse schema tests on the reference copy; a rendered screenshot through
  `tenants_pulse_render` attached to the PR; persona spot-check.
- **Builder.** runner, premium alias (document authoring to the kiosk standard); persona (finance reviewer)
  for the spot-check. Estimate: USD 30, 6 h; R1.

### CC10 Digest step

- **Scope.** One step in the `decisions-digest` skill (section 4.10) and, if the digest needs a new tool to
  read the summary, its routine `required_mcp_tools` entry.
- **Files.** Edit `docs/skills/hub-admin/decisions-digest/SKILL.md` (a step between 3 and 4),
  `docs/routines/hub-admin/decisions-digest.md` (add `cloud_cost_report` to `required_mcp_tools` when the
  summary is read through the tool rather than the dataset manifest).
- **Acceptance.** (1) a digest dry run on a fixture report with one `daily_spike` posts one spike line and no
  mention (2) a Monday dry run with one finding above the threshold posts the `Decision needed:` block in the
  decision-mention shape with the finding id (3) a quiet fixture posts neither line (4) a hub without the
  dataset or tool skips the step silently (5) `ci/hub_admin_kit_lint.py` green.
- **Dependencies.** CC8 (a summary to read); CC6 if read through the tool.
- **Test approach.** Kit lint; three dry runs by the seat recorded on the card.
- **Builder.** runner, `default` alias (docs); dry runs by the seat. Estimate: USD 12, 3 h; R0.

### CC11 Azure adapter (two slices)

- **Scope.** Slice A: Cost Management query (spend rows, other lines), Log Analytics `Usage` (logging rows),
  Retail Prices fallback. Slice B: Azure Monitor for AKS node pools (requests vs allocatable plus per-container
  p95 from Managed Prometheus or Container Insights) and Flexible Server metrics (database rows). Both behind
  `azure.cost` settings on the existing federated identity; API versions pinned in settings. Terraform:
  identities-module input `cost_review_enabled` adding the four Reader roles (plan only; apply is human).
- **Files.** New `services/control-api/src/cloud/azure-cost.js`, `services/control-api/src/cloud/azure-usage.js`,
  `services/control-api/test/cloud_azure_cost.test.js`, fixtures `azure-*.json`, `expected-azure.json`. Edit
  `cloudcost.js` (provider dispatch), `config.js` (`cloudCost.azure.*`), `openapi.yaml` (provider enum),
  `terraform/azure/modules/identities/{main,variables,outputs}.tf`, `terraform/azure/envs/_template`
  (variable passthrough), `docs/runbooks/azure-hub-install.md` (one optional step, output names checked by
  `ci/doc_lint.py`).
- **Acceptance.** (1) a fixture report with `provider: azure` validates against the same schema; AKS workload
  rows carry `requested` vs `allocatable` and p95; Flexible Server rows carry HA mode (2) inert without
  `azure.cost` settings (negative test: no request built, every section `unavailable` with reason "disabled")
  (3) no mutating request (4) `terraform validate` and the Terraform CI contract green; `cost_review_enabled`
  defaults to `false` (5) doc lint green on the runbook step.
- **Dependencies.** CC5 (findings over Azure rows), PRD decision 3 for the apply (not for the code).
- **Test approach.** Fixture tests mirroring CC1-CC4 for Azure; Terraform plan in CI.
- **Builder.** runner, premium alias, two PRs. Estimate: USD 60, 12 h; R1.

### CC12 Runbook, backlog, status

- **Scope.** `docs/runbooks/hub-cloud-cost.md` in the hub-pulse runbook shape: settings, IAM decisions and the
  Terraform resources, export targets and the legacy keep-note, thresholds and policy keys, the routine and
  digest step, the customer-hub Azure step, troubleshooting table (every `unavailable.<key>` reason with its
  fix); backlog row 98 to done; a status note.
- **Files.** New `docs/runbooks/hub-cloud-cost.md`, `docs/status/cloud-cost-review.md`. Edit
  `docs/plan/platform-improvement-backlog.md:325`, `docs/runbooks/hub-pulse.md` (datasets table row),
  this plan's Implementation status.
- **Acceptance.** (1) every setting named in CC1-CC11 appears in the runbook settings table (2) the
  troubleshooting table has one row per `unavailable` key (3) doc lint green (4) backlog row links the PRs.
- **Dependencies.** CC7, CC9 (what it documents).
- **Test approach.** Doc lint; seat review.
- **Builder.** runner, `default` alias. Estimate: USD 8, 2 h; R0.

### CCh Human: identity, export target, policy, first run

- **Scope.** Everything an agent may not apply (ADR-006).
- **Steps.** (1) GCP Terraform PR (section 4.12; seat drafts after CC1, Casey approves and applies) (2) axle
  export target added on the billing account; keep-note for the legacy dataset on the LM-COST delete list; LM12
  card updated (3) policy-file PR in the fleet repo: `channels.cost`, `routines.cloud-cost-review.{card,
  thresholds, headroom, decision_threshold_usd, archive_after_weeks}`, caps and overrides (seat drafts, Casey
  merges) (4) `CONTROL_API_TOKEN_PULSE` re-minted with `cost:read` when missing, then the Pulse pod restarted
  (`docs/runbooks/hub-pulse.md:113`) (5) first live routine run accepted; channel post approved (6) demo-hub
  Azure apply (`cost_review_enabled = true`) after CC11.
- **Acceptance.** Each step recorded on the HUB-COST-SKILL card with the PR link or the apply output; the live
  route returns a report with no `unavailable` keys on the Brightwire hub.
- **Dependencies.** PRD decisions 1-3, 5-8; CC1 for step 1, CC5 for step 3, CC8 for step 4, CC7 for step 5,
  CC11 for step 6.
- **Builder.** human (Casey), with the seat drafting every PR. Estimate: USD 0, 4 h; R1.

### CCc Canary month and closeout

- **Scope.** Four Saturdays on the Brightwire hub.
- **Acceptance.** (1) run 1 compared with the LM-COST table by hand on the card; totals within 10 percent of
  the October invoice after the applied findings are accounted for (2) one low-risk finding accepted end to end:
  `accept <id>` reply → lane card → PR → `landed` on the next run (3) drift recorded weekly (4) the demo-hub
  Azure dataset renders on the same page (5) EPIC done; retro line in the plan.
- **Dependencies.** All.
- **Builder.** persona (main) runs, seat reviews. Estimate: USD 10, 2 h; R0.

### 5.1 Summary table

| # | Unit | Builder | Depends on | Estimate |
|---|---|---|---|---|
| CC0 | PRD + plan | runner, seat | — | USD 8, 3 h; done |
| CC1 | Report skeleton + GCP billing + route + fixture | runner, premium | — | USD 30, 7 h |
| CC2 | Compute section | runner, premium | CC1 | USD 35, 8 h |
| CC3 | Models section | runner, premium | CC1 | USD 30, 6 h |
| CC4 | Databases + logging sections | runner, default | CC1 | USD 25, 5 h |
| CC5 | Findings, alerts, memory | runner, premium | CC2, CC3, CC4 | USD 35, 8 h |
| CC6 | MCP tool | runner, default | CC1 | USD 10, 2 h |
| CC7 | Skill + routine + key-map template | runner, default; seat dry run | CC6 | USD 15, 3 h |
| CC8 | Manifest + README + fleet producer PR | runner, default; seat (fleet) | CC5 | USD 10, 2 h |
| CC9 | Page `finance/cloud-cost` | runner, premium; persona check | CC8 | USD 30, 6 h |
| CC10 | Digest step | runner, default; seat dry runs | CC8 (CC6) | USD 12, 3 h |
| CC11 | Azure adapter (two slices) | runner, premium | CC5 | USD 60, 12 h |
| CC12 | Runbook + backlog + status | runner, default | CC7, CC9 | USD 8, 2 h |
| CCh | Human: identity, export, policy, first run | human; seat drafts | decisions; CC1/5/7/8/11 | USD 0, 4 h |
| CCc | Canary month + closeout | persona; seat | all | USD 10, 2 h |

## 6. Verification and acceptance

- Unit/CI: `cd services/control-api && npm test`, `cd services/mcp-axle && npm test` (fixtures for BigQuery,
  Prometheus/Monitoring, pod specs, LiteLLM, SQL Admin, Logging, Cost Management, Azure Monitor, Log
  Analytics; degradation and negative tests); `python3 ci/doc_lint.py --root .` and
  `python3 ci/hub_admin_kit_lint.py --root .` green after CC7 and CC10; manifest and document validation in
  the Pulse tests (CC8) and the content-repo CI (CC9); Terraform CI contract (CC11).
- Method gate (G7): the October 2026 fixture replay reproduces the LM-COST ranked table within 5 percent at
  CC5 and stays green afterwards.
- Integration (hub, read-only): with the IAM decisions applied, `GET /api/fleet/cloud-cost?since=30d` returns
  a report whose `summary.total_30d_usd` is within 10 percent of one invoice month; the producer publishes
  parquet and the page renders every section with `asOf`.
- Loop gate: during the canary month one accepted finding travels reply → lane card → PR → `landed` with no
  human step other than the acceptance and the PR review, and `git diff` on every repo touched by the
  routine's own runs is empty (PRD G2).

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development (LLM spend, runner minutes, human hours) | ~420 USD / ~45 agent hours across CC0-CC12 + CCc, including a 20 percent retry allowance; ~4 Casey hours (CCh) | measured 5 to 25 USD per runner card, hub plan/code bands (`docs/plan/hub-pulse-plan.md` section 7); Pulse and Azure as two slices each | 1.5 x (~630 USD) |
| Run cost, GCP (monthly) | < 5 USD: one daily producer job, ~30 BigQuery passes over a month of resource-level rows, Monitoring and Prometheus reads in the free allotment, parquet growth; the weekly routine inside its cap | `docs/plan/hub-pulse-plan.md` 7.2 | 1.5 x |
| Run cost, Azure (monthly, per hub) | ~2 USD: free Cost Management API, Log Analytics within the free query allowance, one weekly routine turn | PRD 9 | 1.5 x |
| Cost avoided or removed | The savings the report ranks; the LM-COST pass ranked about 480 USD/month low-risk and about 1,000 USD/month with the trade-offs | LM-COST `## REPORT` | — |

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| Export target added late; legacy dataset deleted with the project | low / high | decision 1 records the order and the keep-note on the delete list; table refs are settings; the route degrades to `unavailable.billingExport` |
| Billing export labels change (namespace label key) | low / medium | label key is a setting; `unattributed` makes loss visible |
| Key map drifts from the charts | medium / low | unmapped workloads are counted under "location not mapped"; the routine reports the current value and line each week |
| BigQuery query cost grows with export size | low / low | fixed aggregations, day-partitioned window, daily cadence |
| Over-eager cuts cause OOM kills | low / high | memory floor, `oom_risk` tag, medium risk for request = limit, nothing applied automatically (PRD 6.3, 7) |
| Ledger gap flagged by a pricing mismatch, not leakage | medium / low | cause classes on the gap row; decision 9 fixes the catalog first |
| Findings ignored (legacy digest failure mode) | medium / medium | digest decision line, lane cards on accept, self-closing on land, eight-week archive count |
| The savings post is read as an instruction to change spend | low / high | observe-and-draft only (tier 0); trust model loaded first; applying is the hub admin's ask |
| Azure API version churn | medium / low | versions pinned in settings; fixture-tested; a stale provider section degrades to `unavailable` |
| Identity PR applied without the export decision | low / low | the route degrades per source; nothing else breaks |
| Live ranking moves during the build (COST-RS1 and successors) | certain / low | the method gate is the October fixture replay, not the live top item |
| Runner brief too long for a unit (8 KiB) | medium / low | every unit names its files and tests; a brief points at the unit heading and the fixture, not the PRD |

Open questions for a human: the PRD's numbered open decisions 1-14 (`docs/prd/cloud-cost-review-prd.md`
section 10), each with a recommendation. This plan is written against the recommended answers; a rejected
recommendation changes only the named unit (decision 4 → CC9; decision 7 → CC10; decision 11 → CC7 step 4;
decision 1 → CC1 settings only; decision 3 → CCh step 6).

## 9. Sources

- hub board card LM-COST, `## REPORT` and notes — method, ranked savings table, 2026-10-04 spike, COST-RS1 (read 2026-11-03)
- `brightwire-ai/axle#1284` — PRD and plan v0.1/v0.2
- `brightwire-ai/axle:docs/prd/cloud-cost-review-prd.md` — the PRD this plan implements
- `brightwire-ai/axle:docs/skills/hub-admin/README.md` — trust model, routines, card report contract, policy file
- `brightwire-ai/axle:docs/skills/hub-admin/decisions-digest/SKILL.md` — digest steps, decision-mention protocol
- `brightwire-ai/axle:docs/routines/hub-admin/{thread-follow,decisions-digest,openclaw-version-monitor}.md` — routine shape
- `brightwire-ai/axle:docs/routines/schema/hub-admin-routine.v1.json` — front-matter schema
- `brightwire-ai/axle:docs/prd/hub-admin-kit.md` — 6.3 routines and the scheduler; 6.11 card report
- `brightwire-ai/axle:docs/plan/hub-pulse-plan.md` — G7/HP15, G8, dataset/document conventions, cost bands
- `brightwire-ai/axle:docs/plan/platform-improvement-backlog.md:325` — row 98
- `brightwire-ai/axle:docs/templates/hub-content/dashboards/shared/finance/cost-command.json` — the page
- `brightwire-ai/axle:docs/templates/hub-content/datasets/README.md`, `docs/templates/datasets/{fleet-spend,projects}/manifest.json` — dataset contract, `row_kind`
- `brightwire-ai/axle:services/pulse/lib/datasets/__tests__/fleet-manifests.test.ts` — manifest pinning to openapi rows
- `brightwire-ai/axle:services/control-api/src/gcp.js`, `src/cloud/azure.js`, `src/cloud/identity.js` — adapter style
- `brightwire-ai/axle:services/control-api/src/app.js:104,114,1849`, `src/fleetspend.js:36`, `src/scopes.js:33` — route pattern, kube reads
- `brightwire-ai/axle:services/control-api/openapi.yaml:2822` — fleet spend contract
- `brightwire-ai/axle:services/control-api/test/{fakes.js,fleet_read.test.js,cloud_azure.test.js}` — test harness
- `brightwire-ai/axle:services/mcp-axle/src/edge.js`, `test/edge.test.js` — tool registry and tests
- `brightwire-ai/axle:services/dataset-producer/README.md` — producer kinds
- `brightwire-ai/axle:terraform/gcp/modules/identities/main.tf:160,377`, `terraform/gcp/envs/example-cloud/main.tf:207` — Control API identity and bindings
- `brightwire-ai/axle:terraform/azure/modules/identities/variables.tf` — Azure identities module
- `brightwire-ai/axle:docs/runbooks/hub-pulse.md:113` — token re-mint
- `brightwire-ai/axle:docs/runbooks/azure-hub-install.md` — the customer-hub step's home
- `brightwire-ai/axle:ci/hub_admin_kit_lint.py`, `ci/doc_lint.py` — lint rules
- `ADR-006` — operating model: core path for IAM, approval matrix

## Implementation status

- 2026-11-03 — plan v0.3: section 5 expanded into work orders (scope, files, acceptance, dependencies, test
  approach, builder per unit); order and conventions stated; sources extended to the test harnesses and
  Terraform modules the units touch.
- 2026-11-03 — plan v0.2: revised by the seat after review of the runner's v0.1 : Azure in
  scope now, compute per workload, models with pin scan and gap causes, databases and logging sections,
  findings with memory, digest step, fixture gate, 14 decisions; estimate re-baselined.
- 2026-11-02 — plan v0.1 drafted by the hub coding runner; open decisions 1-8 proposed.
