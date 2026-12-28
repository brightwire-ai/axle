# Hub Pulse plan: one Pulse image, a `hub` profile, hub-only modules behind the Control API

| Field | Value |
|---|---|
| Status | draft (revised after P0) — cost re-baseline; execution scope **P0+P1 (HP00–HP06)** only; P2/P3 phases deferred |
| Date | 2026-09-24 |
| Author | hub-agent:main (Carlos); original research your-org-agent 2026-09-22 |
| Reviewer(s) | reviewer seat (plan mode); human marks draft ready and merges |
| Brief | Casey 2026-09-22: "look at the legacy system ... a dedicated Pulse app for hubs that had a slightly different admin build out. I don't want to maintain two separate Pulse apps if we can help it. But hub administration and the human users may need a different set of pages, maybe different modules ... admin modules like Keycloak, GitHub, Argo, LiteLLM ... It also needs to track spoke costs and budgets." |
| Parent | `docs/prd/axle-platform-prd.md` 12 (Control API), 17-18 (budgets, telemetry: "Hub-wide dashboards in Pulse hub", line 418), 22 and 22.1 (Pulse layers); `docs/adr/ADR-003-hub-spoke-contract.md`; `docs/adr/ADR-006-operating-model.md` (approval matrix, hard limits); `docs/prd/pulse-dashboards-redesign.md` (v2 documents, `html-kiosk` quality bar); `docs/prd/spoke-project-workflow-prd.md` G1, R4 ("Casey can answer 'what is waiting on me' from Pulse alone"), 4.9, 6.1; `docs/prd/pulse-integrations-page.md` (spoke Integrations page; X4 scopes hub Pulse out, this plan scopes it in) |
| Patterns reused | `bootstrap/hub-boards.yaml` + `bootstrap/values/hub-boards.yaml` in the fleet (card H01: the tenant module chart deployed for the hub with hub-shaped values, realm `hub`, `platform--hub-boards--*` names); `hub/agents-values.yaml` (`axle-spoke` in `hub.enabled` mode); `charts/axle-spoke/templates/pulse.yaml` and `cronjob-dataset-producer.yaml` (C50); `docs/runbooks/pulse-tenant-content.md` (content repo -> CI -> bucket); Control API scopes and audit (`services/control-api/README.md`) |
| Sources read | Legacy project `example-project-a` (read-only: `gcloud run services describe pulse-hub`, `gcloud dns record-sets list`, `kubectl get deploy/cm/clusterrole -A`, `kubectl exec ... cat/find` on `client-example` and `client-tenant-b` Pulse pods, `gcloud storage ls gs://brightwire-hub-dashboards`); `services/pulse` (README, `lib/{config,modules,nav,auth}.ts`, `middleware.ts`, `Dockerfile`, `cloudbuild.yaml`, tests); `charts/axle-spoke` (`values.yaml` 480-490, 681-785; `templates/pulse.yaml`, `_helpers.tpl`); `charts/axle-hub` (`values.yaml` 162-360, 655-775; `templates/control-api/*`, `templates/keycloak/*`); `charts/axle-argocd-bootstrap`; `services/control-api` (`openapi.yaml` 57 paths, `src/{auth,scopes,audit,spend,k8s}.js`); `services/dataset-producer`; `terraform/gcp/modules/{storage,identities,edge}`, `envs/example-cloud/main.tf`; fleet `hub/values.yaml`, `hub/agents-values.yaml`, `bootstrap/*.yaml`, `spokes/*/pulse-values.yaml`, `policies/`; `docs/status/2026-09-20-hub-bootstrap.md`, `2026-09-21-overnight-run.md`, `2026-09-21-phase6-hub-agents.md`, `2026-09-21-product-wiki.md`, `2026-09-22-site-module.md`; `docs/plan/skill-triage-2026-09-20.md`; `docs/operations/fleet-operations-guide.md`; `docs/runbooks/{hub-agents,agent-memory,tenant-spend,pulse-tenant-content,argocd-bootstrap}.md`; `axle-docs` `wiki/README.md` |
| Cost estimate | **re-baselined 2026-10-06** (legacy parity amendment below): EPIC **estimate_usd 550**, **cap_usd 825** (1.5×) = 288 spent + 265 remaining (P1 + parity additions + the budget-plane cards routed to this EPIC) · supersedes 145 / 217.5 (2026-09-24) and ~5,300 USD (v0.1) · run: ~12–15 USD/month (section 7) |

## Operator integration amendment — 2026-09-27 (planning review)

The [operator plan v0.2](it-operator-plan.md) owns the shared human principal, operation permissions,
registry, confirmation, queue and audit. #390 already merged the principal baseline. HP02 is now
consumer integration and negative authorization tests, not a second JWT implementation. OP03b/OP05/
OP11a/b own the remaining shared work. Historical state descriptions below are dated observations.

Pulse must preserve user identity with tokens valid for the receiving resource and consume the same
server-enforced operation matrix and decision records. It may not widen operator access to token
minting, directives or other routes just because older HP02 text listed them. Hub operators may
access authorized spoke routes; tenant-only human callers remain deferred. HP04 consumes OP06a's
queue and shared confirmation rather than forwarding an arbitrary Pulse-audience token to the API.
The Pulse-specific adapter/authentication design needs integration evidence before its writes ship.

Historical HP02 principal estimates below are superseded: shared remaining work is budgeted only in
the operator plan. Re-estimate Pulse consumer integration and its total before opening HP02 work;
the old USD 145 total is not a revised commitment. This amendment does not expand Pulse phases.

## Legacy parity amendment — 2026-10-06 (Casey: "make sure the plan has most of the legacy functionality")

**Why now.** The approved legacy shutdown (2026-10-06) set Cloud Run `pulse-hub` to internal ingress, so
`gcp-admin.example.com` no longer serves the legacy hub console. Until HP04 is live there is no hub web
surface at all (LM06/LM07 were gated on HP04).

**What was reviewed.** The deployed legacy image `pulse-hub:9978af0`, not only `brightwire-ai/pulse` main.
9978af0 has two commits that are not on main: the `hub-ops` kiosk (14 views) and the `hub-model-eval` kiosk
(10 views). We read every hub-mode route, admin tab, API family and kiosk dataset in that build.

**Verdict.** P0+P1 plus the deferred phases already cover most of what humans used: fleet and GitOps, spend
and model usage, the support queue, the three core dashboards, and a gateway restart (as a directive). The
items in section 1.4 stay dropped on purpose:
- Billing API, Stripe price, prepaid top-up and spend friction (replaced by budget-control-plane phase 3).
- Secret values and Secret Manager writes.
- Model-matrix and router apply (these are fleet PRs).
- Coding seats.
- The `feed` module.
- The VM runtime adapter.
- Skill scout, the Tenant A showcase, "my costs", and the MCP-obs tab (it only ever showed fixture data).

Eight gaps remain. They are closed as follows:

| # | Legacy capability (9978af0) | Gap in this plan | Change |
|---|---|---|---|
| G1 | Admin › Secrets (list/reveal/edit, project-wide) | Section 9 forbids any Secrets panel; board card PULSE-SECRETS (2026-10-06) already asks for a metadata view | **Allowed, metadata only**: names, labels, version count, create/update times, last-rotated, via the existing `GET /api/secrets` / `GET /api/tenants/{slug}/secrets` (`secrets:read-meta`). Never values, never writes. Hub-admin only, every view audited. Card PULSE-SECRETS, P1, after HP02/HP03 |
| G2 | "Hub Service Dependencies" strip + Admin › Runtime (hub component health) | `fleet-health` only had Argo sync per hub Application | HP03 `GET /api/fleet/status` adds one row per hub component (control-api, llm-proxy `GET /api/llm-proxy/health`, Keycloak, Planka, Mattermost, rag-api, egress proxies) with Argo health + probe result; HP04 Fleet shows a hub strip above the tenant table |
| G3 | Support Governance (IT tickets, metrics) | Spoke→hub tickets (ADR-008) are `support`-kind requests, but the Queue spec only promised `needs-human` items, so ticket triage and the legacy ticket metrics were not specified | HP04 Queue gets a **Tickets** filter over `GET /api/requests?kind=support` (status, age, tenant, category; no ticket body) and a metrics strip (open, oldest, opened/closed in 7 d) |
| G4 | Admin › Users (Keycloak console) and Admin › Model Gateway (LiteLLM UI) | Identity (P2/P3) and LiteLLM (P2) pages are deferred, so P1 would regress | HP01 adds link-outs **Keycloak admin (hub realm)** and **LiteLLM admin** beside Threads/Boards/Argo/Docs, hub-admins only. Native pages stay P2/P3 |
| G5 | `ops/dataset-freshness` view | Deferred to HP14 | Moved into HP05 as a section of `ops/fleet-health` (manifest `refresh.lastUpdated` per dataset) |
| G6 | `hub-model-eval` kiosk (Auto router evaluation, live Auto traffic, tier mix, routing cost check) | Section 6 archived it: "router data no longer exists". That premise is stale: LiteLLM Auto Router v2 is live and auto-router plan AR12 ships a `model-routing` dataset + hub **Model Routing** v2 document | No new card here. AR12 owns it; HP05 must land the hub datasets bucket and `hub-content` lanes AR12 writes to. `models/model-cost-story` (HP14) folds into AR12's document |
| G7 | `cloud-cost-overview` / GCP + Azure cloud cost views | Only "billing export later (PRD 18)" | New deferred unit **HP15 Cloud cost dataset** (GCP billing export → `cloud-cost` dataset → section in `finance/cost-command`), P2, depends on LM12 moving the billing export to axle. Azure is hibernated (2026-10-06): GCP only |
| G8 | Admin › Pod Health / Events (read) | Section 9 drops the panels | Kept out of P1. P2 note: a read-only tenant drill-down may call the existing Control API `GET /api/diagnostics/namespaces/{ns}/{pods,events}`. Pulse never holds a kube client |

**Overlap recorded.** Budget-plane card BP05 ("Hub `/spend` P1 read") extends HP04's Spend page (ladder
state, pace, principals) rather than building a second page. Sequence: HP04 first, then BP05.

**Execution path.** Hub coder runners lost both HP01 fix cycles without a terminal report (HP01.1, HP01.2).
P1 code is therefore built and pushed from the coordinator seat (the HP00 path, #591). Cards keep their
reviewer of record, and hub runners resume once the liveness gap is fixed. HP01.2 closes with option 1
(manual merge of main into #594).

**Re-baseline (supersedes 145 / 217.5).** Spend through 2026-10-06 is 288 USD. That covers P1–P4 planning,
HP00, BP01, BP04 and two lost HP01 runner cycles. Remaining work:

| Scope | estimate_usd |
|---|---|
| P1 cards: HP01 10, HP02 20, HP03 27 (+G2), HP04 30 (+G3), HP05 25 (+G5), HP06 10, PULSE-SECRETS 20 (G1), HPc 8, HPr 5 | 155 |
| Budget-plane cards routed to this EPIC: BP02 20, BP03 15, BP05 20, BP06 25, BP07 10, BP08 10 | 100 |
| Small follow-ups on the board (HP-MS tiles, HP.BW.1 bucket wiring) | 10 |
| **Remaining** | **265** |

The EPIC goes to **estimate_usd 550** (288 + 265, rounded down) and **cap_usd 825** (1.5×). That gives a
1.5× margin on the remaining work. HP07–HP15 stay out of the EPIC sum until a later revision.

**Open question 12 resolved:** hostname `hub-pulse.axle.example.com` (Casey, 2026-10-07).

## 0. Summary and recommendation

**What the legacy hub Pulse was (verified 2026-09-22, read-only).** Not a GKE workload: a Cloud Run service
`pulse-hub` (image `.../brightwire-services/pulse-hub:9978af0`, revision `pulse-hub-00120-4vp`) reached as
`https://gcp-admin.example.com` through a reverse proxy on the `gcp-admin` VM (DNS `gcp-admin*.example.com`
-> `192.0.2.10`). It was **the same Next.js tree as the tenant Pulse built as a second image**, switched by
`PULSE_MODE=hub` and `PULSE_MODULES=fleet,feed`, branded "HarnessGOVERN", with pages Fleet Topology, GitOps
(Argo CD), Module Matrix, Tenant budgets / Fleet Spend, Claude Code budgets, Support Governance, Secrets, Pods,
SSO User Management, Cost / Observability. It talked to the Fleet API, the Kubernetes API with a cluster-wide
reader token (`ClusterRole pulse-cloud-run-reader` including `secrets`), Secret Manager directly (list/edit any
secret), Argo CD with a long-lived API token, LiteLLM, the Billing API, a read-only Postgres and the hub buckets
(section 1). That is precisely the "two apps, two builds, hub credentials inside the console" shape the
platform PRD retired (PRD 26 "Pulse currently patches Secrets directly; it must become a pure Control API
client"; 22.1 "Pulse performs no Kubernetes or Secret Manager writes").

**What exists on Axle today.** One spoke-only framework image `pulse-spoke` whose build fails if hub code
returns (`services/pulse/Dockerfile` assertion, `cloudbuild.yaml` step `layering`, unit test
`lib/__tests__/modules.test.ts:26` "there is no hub mode"), one chart template (`charts/axle-spoke/templates/pulse.yaml`),
per-spoke `pulse-values.yaml`, dashboards v1 + v2 documents behind `featureFlags.dashboardsV2`, the
`pulse.dataset.v1` contract with the C50 `dataset-producer` CronJob, and a Control API with 57 routes, bearer
tokens only (no OIDC principal), no Argo, Keycloak or generic LiteLLM proxy routes, and no public hostname.
The hub namespace runs `axle-spoke` in `hub.enabled` mode (gateway + sidecar, no Pulse), hub Planka at
`boards.axle.example.com` (H01) and Mattermost at `hub-threads.axle.example.com`. The hub realm already has a
Keycloak client `pulse` whose redirect URI is a placeholder (`https://canary.axle.example.com/*`,
fleet `hub/values.yaml:114-120`). Humans reach hub-wide state today by `kubectl port-forward svc/control-api`
(`docs/runbooks/hub-agents.md:74-81`); there is no hub web surface.

**Recommendation in five lines.**
1. **One image, one chart template, a profile** (`pulse.profile: hub|spoke`, section 2, option A). Hub-only
   modules are compiled into the same `pulse-spoke` image under `app/(hub)/` and `lib/hub/`, gated server-side
   by profile + Keycloak group `hub-admins` (middleware 404s the routes on a spoke), and never receive a
   credential a spoke does not also have: the only client library in the image stays the Control API client.
2. **Pulse never holds cluster or cloud credentials.** Every admin view is a read model served by the Control
   API with a hub-agent token scoped to reads (`tenants:read`, `telemetry:read`, `cost:read`, `requests:read`,
   `runners:read`, `audit:read`, `digest:read`, `repos:read`, plus new `fleet:read`), audited like every other
   call. Keycloak, Argo CD, LiteLLM and GitHub are reached only by the Control API, which already holds the
   GitHub Apps and LiteLLM keys and gains narrow read access to Argo `Applications` and a Keycloak
   realm-management service account (section 2.3).
3. **Human writes carry the human's identity.** The Control API gains a fifth principal, `human`: a Keycloak
   access token from the hub realm (group `hub-admins`, MFA enforced) verified against the realm JWKS; Pulse
   forwards the signed-in user's token on writes only. Approvals such as `site-publish` then record
   `approver: {kind: human, identity: <email>}` without anyone typing a hub token (closes the Control API
   follow-up named in `docs/plan/site-module-plan.md` 3.3). Writes stay a short allowlist (section 3, column
   "Write"), each with a confirmation step, consistent with ADR-003 channel 3 and the ADR-006 matrix.
4. **Deploy as the hub already deploys things**: `pulse.enabled: true` in a new fleet file `hub/pulse-values.yaml`
   appended to the `hub-agents` Application's `valueFiles` (the spoke pattern, `applicationset-spokes.yaml`
   values 111-115), hostname `pulse.axle.example.com` under the shared wildcard certificate, realm `hub`,
   client `pulse` (exists), a `hub-pulse@` Google identity for two new hub buckets (`dashboards`, `datasets`),
   a `hub-content` repo on the `<slug>-content` layout, and dataset producers for `fleet-spend` and
   `fleet-health` running in the hub namespace with the Pulse hub token (section 4).
5. **Pages in priority order** (section 3): P1 Fleet overview (tenants, versions/pins drift, Argo sync/health),
   Spend & budgets (window spend vs LiteLLM budget per tenant, persona attribution caveat, alerts), Review
   queue (requests needing a human, reviews, runners), Projects & process health across tenants (from the C50
   datasets), and hub dashboards as v2 documents; P2 LiteLLM, Identity, Integrations, Agents; P3 Argo detail,
   Docs/wiki, legacy hub dashboard migration.

What is not built: a second app or image (`pulse-hub`), a thin separate admin console, any Pulse-side
Kubernetes, Secret Manager, Argo or Keycloak client, the legacy Billing API / prepaid ledger / coding seats /
model-router apply / Secrets editor / Pods panels (section 8).

## 0.5 P0 research (board workflow revision, 2026-09-24)

### 0.5.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| Q1 | Is the ~5,300 USD development estimate still valid? | Rejected 2026-09-22; cards must use measured spend | No. Measured hub/spoke workflow cards land ~5–25 USD each; C60–C63 four cards ~22 USD total (`docs/plan/spoke-to-hub-resolution-plan.md`) | answered |
| Q2 | What scope locks for first execution wave? | Avoid cutting P2/P3 cards before P0/P1 prove | P0+P1 only: HP00–HP06 (+ closeout + retro). HP07–HP14 stay later-phase text | answered |
| Q3 | Are axle runner paths for Pulse open? | HP00 cannot ship without `services/pulse/**` | Live fleet `hub/values.yaml` `runners.repoPolicies` includes `services/pulse/**` and `schemas/pulse-config.json` (read 2026-09-24) | answered |
| Q4 | Who reviews the plan on the board? | card-state.v1 reviewer field | EPIC reviewer = `reviewer` | answered |

### 0.5.2 What was read

- brightwire-ai/axle:docs/plan/hub-pulse-plan.md — architecture and HP00–HP14 still authoritative except cost
- brightwire-ai/axle:docs/prd/axle-platform-prd.md — Pulse layers / Control API client rule
- your-org/fleet-repo:hub/values.yaml — live runner path policy includes Pulse globs
- brightwire-ai/axle#224 — original plan merge

### 0.5.3 Findings that change the plan

- Section 7 / header cost: replace ~5,300 USD with per-card measured table for the active wave only
- Section 5: keep HP00–HP06; add closeout and retro; mark HP07–HP14 deferred
- HP0h: human residual only (DNS, Terraform apply, fleet merge)
- Topology: owner+reviewer

### 0.5.4 Exit

`plan_revise` — write cost table and scope lock; architecture sections 0–4 and 6+ remain.

## 1. Legacy findings

### 1.1 What the hub Pulse was

| Item | Finding | Source (read-only, 2026-09-22) |
|---|---|---|
| Workload | Cloud Run `pulse-hub`, image `us-central1-docker.pkg.dev/example-project-a/brightwire-services/pulse-hub:9978af0` (tags `dashboards-restore`, `latest`, pushed 2026-09-14); serving revision `pulse-hub-00120-4vp`, tagged revisions `budget-banner-uat`, `dashboards-good`; 1 CPU / 512 Mi, maxScale 3, VPC connector `pulse-connector`, runtime SA `pulse-hub-run@`; IAM `allUsers` invoker (auth is app-level) | `gcloud run services describe pulse-hub --region us-central1 --format=json` |
| Hostname | `NEXTAUTH_URL=https://gcp-admin.example.com`; no Cloud Run domain mapping or serverless NEG; Cloud DNS `gcp-admin*.example.com` -> `192.0.2.10` = VM `gcp-admin` (reverse proxy; VM not entered, no documented read-only SSH path) | `gcloud dns record-sets list`, `gcloud compute instances list`, `gcloud beta run domain-mappings list` |
| No GKE hub Pulse | Every `deployment/pulse` in the cluster (seven `client-*` namespaces, including `client-example`) is `pulse-spoke` with `PULSE_MODE=spoke` | `kubectl get deploy,cm -A \| grep -i pulse`; `kubectl -n client-example get cm pulse-spoke-config -o json` |
| One tree, two images | Package `brightwire-pulse` 0.1.0 (Next 16.2.6, next-auth 5, `@kubernetes/client-node`, `@google-cloud/secret-manager`, `pg`, `@duckdb/node-api`); `getPulseMode()` = `hub` iff `PULSE_MODE==="hub"`; hub-only routes answered 501/404 in spoke pods; Artifact Registry holds both `pulse-hub` and `pulse-spoke` packages | compiled chunks read with `kubectl exec deploy/pulse -n client-example -- cat .next/server/**/*.js`; `gcloud artifacts packages list` |
| Hub nav and brand | Sidebar base `Wiki /docs, Projects /projects, Admin /admin`; in hub mode `/chat`, `/pageforge`, `/website` removed; brand hard-coded "HarnessGOVERN"; `/fleet`, `/feed`, `/dashboards/*` reachable directly and actually used (Cloud Run request logs 2026-09-17..21 show `/fleet`, `/feed`, `/dashboards/*`, `/admin`, `/api/fleet/topology`, `/api/fleet/modules`) | bundle strings; `gcloud logging read` on the service |
| Hub-only pages and API families | `/fleet`, `/fleet/support`, `/feed`, `/claude-code`, `/dashboards/support`; `/api/fleet/{topology,gitops,modules,hub,support-metrics,support-tickets}`, `/api/admin/{model-matrix,model-router,spoke-models,restart,channels,mcp-obs}`, `/api/billing/{platform-fee,prepaid,spend-friction,spend-guard}`, `/api/coding-seats/*`, `/api/diagnostics`, `/api/k8s`, `/api/model-usage`, secrets routes | `find .next/server/app -name page.js`; bundle route table |
| UI sections | "Fleet Topology", "GitOps (Argo CD)", "Hub Service Dependencies" (Fleet API, LiteLLM, Planka, RAG API, OpenClaw Gateway, Billing API, Cloud SQL, Ingress, Gateways), "Members", "Module Matrix", "Support Governance" / "Triage on Planka", "Claude Code Budgets", "Tenant budgets", "Fleet Spend", "Build Drift", "Fleet Verdict", "Secrets", "Pods", "Recent Events", "SSO User Management", "Cost / Observability" | bundle strings |
| Hub dashboards (bucket) | `gs://brightwire-hub-dashboards/dashboards/shared/`: `finance/{cloud-cost-overview,cost-command,my-costs,spike-desk,tenant-a-showcase}`, `models/{auto-router-evaluation,coding-evaluation,model-cost-story,model-selection-command,pm-orchestration-evaluation}`, `ops/{dataset-freshness,fleet-health,fleet-health-cost,project-command}`, `security/security-checks`, `skills/skill-scout`, plus `_archive/` and `_backups/` | `gcloud storage ls -r gs://brightwire-hub-dashboards` |

### 1.2 Data sources and credentials it held

| Source | How the hub Pulse reached it | Axle equivalent |
|---|---|---|
| Fleet API (`http://192.0.2.61:8080`, GKE `platform/fleet-api-internal`) | bearer `platform--hub--FLEET_API_TOKEN`; `/api/fleet/topology`, `/api/fleet/diagnostics`, `/api/hub/health`, `/api/pods/<slug>/diagnostics`, support tickets, model matrix / router | Control API (`openapi.yaml:7` "Successor of the legacy Fleet API"): `tenants`, `telemetry`, `requests`, `audit`, `spend`, `projects` |
| Kubernetes API | `GKE_CLUSTER_ENDPOINT` + `GKE_SA_TOKEN` (`platform--pulse-hub--GKE_SA_TOKEN`) bound to `ClusterRole pulse-cloud-run-reader`: get/list pods, services, events, namespaces, **secrets**, deployments, RBAC objects cluster-wide | none in Pulse; the Control API's KSA is pinned to directive ConfigMaps, namespaces/pods and runner Jobs (`charts/axle-hub/templates/control-api/rbac.yaml`) |
| Secret Manager | `SecretManagerServiceClient` in-process; hub could list and edit any secret | none in Pulse (`cloudbuild.yaml` `layering` forbids the dependency); the Control API writes only minted tokens (`src/tokens.js`, `SECRET_NAME_RE`) |
| Argo CD | `ARGOCD_API_URL=https://gcp-admin-argocd.example.com` + long-lived `platform--hub--ARGOCD_PULSE_API_TOKEN` | nothing programmatic today (no `argoproj` client in `services/`); humans use `kubectl -n argocd` (`docs/runbooks/argocd-bootstrap.md:31-43`) |
| LiteLLM | `LITELLM_URL` `/v1/models`; budgets via the Fleet API's `LLM_PROXY_ADMIN_URL` | Control API holds `LITELLM_ADMIN_KEY` (per-run key minting) and `LITELLM_SPEND_KEY` (`/spend/logs/ui`) |
| Billing API (`192.0.2.60:8081`), prepaid ledger, `PREPAID_ADMIN_TOKEN` | in-process | no successor; spend is LiteLLM logs + GCP billing export (PRD 18) |
| Postgres `PULSE_READONLY_DATABASE_URL`, buckets `brightwire-hub-{dashboards,datasets,docs}` | in-process `pg`, GCS | buckets only (DuckDB over parquet, `lib/datasets/resolve.ts`) |
| Keycloak hub realm | NextAuth, roles `pulse-admin` / `pulse-viewer` | same mechanism in `lib/auth.ts` (`rolesFromClaims`, groups claim) |

### 1.3 What was good, what to keep

- **The kiosk-style dashboards were the quality bar** (Casey 2026-09-21, quoted in `docs/prd/pulse-dashboards-redesign.md`
  metadata; the PRD's section 2 findings: a page not a grid, typographic hierarchy, KPI bands, purpose-built
  figures, brand-native surfaces, one scroll). The three bundles (`tenant-b-energy`, `finance-burn`, `sales-command`)
  were baked into every legacy `pulse-spoke` image at `/app/public/kiosk/` (verified in the `client-example`
  and `client-tenant-b` pods); they are tenant content and are already handled by the v2 documents plan. For the
  hub, the same standard applies to `ops/fleet-health`, `finance/cost-command`, `ops/project-command`: **hub
  dashboards are v2 documents over hub datasets**, not React pages, wherever the content is a read (section 6).
- **Fleet Topology / GitOps / Tenant budgets / Fleet Spend** answered the questions humans still ask: which
  tenants exist, what version each runs, is Argo green, who is over budget. Keep the questions; change the
  plumbing (Control API read models, section 3).
- **Support Governance on a Planka board** (`Triage on Planka`) is now the Control API `requests` queue and
  the hub boards (H01). Keep as the "Review queue" page.
- **"SSO User Management"** (Keycloak) and "Module Matrix" map to the Identity and Fleet overview pages.

### 1.4 What to drop

Billing API / prepaid ledger / platform fee (no successor; PRD 18 uses LiteLLM logs and the billing export);
coding seats broker; model-router "apply" and model-matrix apply (LiteLLM policy changes are fleet PRs by
Miguel, `fleet-operations-guide.md:44`); the Secrets editor and Pods / Recent Events panels (hard limit:
"No direct kubectl, exec, shell or secret reads", ADR-006 (3)); the VM adapter (`/api/hub/health` of the VM);
the `feed` module; the cluster-wide reader ServiceAccount and the Argo API token; the "HarnessGOVERN" brand
(hub Pulse uses the Brightwire brand kit from the hub content repo). The skill triage already decided the
skill side: `hub-pulse-dashboard-design` REWRITE (strip 7 hostnames), `auto/hub-pulse-visual-smoke` merged
into an MCP screenshot tool, `client-dashboard` REWRITE to "Pulse content via Control API"
(`docs/plan/skill-triage-2026-09-20.md:119,124,147`).

## 2. Architecture decision

### 2.1 Options

| Option | For | Against |
|---|---|---|
| **A. One image, one chart template, `pulse.profile: hub\|spoke`** (recommended) | One codebase, one Cloud Build, one digest pinned once per hub release (PRD 22.1 "one pin per hub, no per-spoke skew"); hub pages reuse the shell, auth, brand kit, dashboards v1/v2, datasets, admin panel and 232 tests as they are; the C50 producer CronJob and the spoke `pulse.yaml` template are reused unchanged in hub mode (the chart already has `hub.enabled` for the gateway); one runbook | Hub route code is present in spoke pods (gated, credential-less); PRD 22.1 sentence "no hub-only modules in spoke builds" and the `layering` guard need a wording change (2.2); the hub's shell is the tenant console's shell, so hub-specific IA is "modules and a menu", not a different product |
| B. Two apps (legacy shape: `pulse-hub` build of the same tree, or a separate repo) | Spoke image provably contains no hub code; independent release cadence | Exactly what Casey does not want to maintain; two Cloud Builds, two pins, two smoke tests, drift between the two (legacy brightwire ran `611b7db` while tenant-a ran `f0d1a4e`, `kubectl get deploy pulse -o yaml` in both namespaces); the legacy hub image carried k8s and Secret Manager clients because "it was the hub build" |
| C. Spoke Pulse everywhere + a thin separate admin console (new small app over the Control API) | Smallest blast radius on Pulse; console can be a plain server-rendered app | A second front-end with its own auth, brand, tables, charts and deploy; hub dashboards (fleet health, spend) would live in Pulse anyway, so humans get two hub sites; duplicates the admin panel Pulse already has (`app/admin/admin-panel.tsx`) |
| A2 (fallback inside A). One codebase, build-arg `PULSE_BUILD_PROFILE` producing two images | Satisfies the literal 22.1 sentence | Two pins and two smoke steps for no security gain (the gate is the credential, not the code); take only if Casey wants the literal rule kept (open question 1) |

**Decision: A.** Research did not surface a reason to depart from it. The two facts that decide it: the
legacy hub Pulse's risk came from the credentials it held (cluster-wide `secrets` read, Secret Manager, Argo
token), not from which routes were compiled; and on Axle every one of those credentials already sits behind
the Control API with scopes and audit, so a hub Pulse is a **client** like a persona, not an operator.

### 2.2 How hub-only modules are packaged

- **Code layout.** `services/pulse/app/(hub)/{fleet,spend,queue,projects,llm,identity,integrations,argo,agents}/page.tsx`,
  `app/api/hub/**` (server routes that call the Control API), `lib/hub/{control-api.ts,capabilities.ts}`,
  `components/hub/*`. Nothing under `lib/hub` may import a Google, Kubernetes, Argo or Keycloak client; the
  `layering` step keeps forbidding `@kubernetes/client-node` and `@google-cloud/secret-manager` and adds
  `argocd`, `@keycloak/*` and `pg`. The Dockerfile assertion `test ! -e app/fleet` becomes
  `test ! -e app/fleet && test ! -e lib/k8s-client.ts && test ! -e lib/secret-store.ts` (the real invariant).
  PRD 22.1 line 483 gets a one-line amendment: "no hub-only *credentials or content* in spoke builds; hub
  modules are compiled in, gated by profile and role, and hold no credential a spoke lacks".
- **Profile.** `schemas/pulse-config.json` `mode` changes from `const "spoke"` to `enum ["spoke","hub"]`; env
  `PULSE_MODE` (the legacy name, deliberately, so the migration docs read straight) rendered from the chart
  value `pulse.profile` (default `spoke`). `PULSE_PROFILE` is already the tenant tier (`lite|standard|regulated`)
  and is not reused. `lib/modules.ts` gains `isHubProfile()`; `FEATURE_ROUTE_PREFIXES` gains
  `hub -> ["/fleet","/spend","/queue","/projects/fleet","/llm","/identity","/integrations/hub","/argo","/agents","/api/hub"]`
  so `middleware.ts` `isGatedPath` returns **404 before auth** on a spoke, exactly as it does for disabled
  features today (`middleware.ts:42-44`). The unit test "there is no hub mode" becomes "hub routes are 404 in
  spoke mode".
- **Menu.** `lib/nav.ts` `PRIMARY_SERVICES` stays for spokes. In hub profile the primary menu is
  `Fleet · Spend · Queue · Projects · Dashboards · Admin` with `Threads` (`hub-threads.axle.example.com`), `Boards`
  (`boards.axle.example.com`), `Argo` (`argocd.axle.example.com`) and `Docs` as link-outs from
  `serviceUrls` (same mechanism, `*_URL` env). Hub module ids in `PULSE_MODULES` enumerate what is enabled
  (`fleet,spend,queue,projects,llm,identity,integrations,argo,agents`), so a hub can turn a module off by
  value, and a spoke listing a hub id is ignored because the profile gate wins.
- **Roles.** Hub realm group `hub-admins` (exists, MFA `mfaRequired: true`, fleet `hub/values.yaml:11-13`) maps to
  `pulse-admin` through the existing `PULSE_ADMIN_GROUP` env (`lib/config.ts`, default `pulse-admins`); a new
  group `hub-viewers` maps to `pulse-viewer` (read-only humans such as finance). Every hub server route calls
  `requireRole('admin'|'viewer')` (`app/api/admin/_guard.ts`) and, on writes, forwards the user's Keycloak
  access token (2.3).
- **Alternative rejected: hub module bundle loaded from the hub content repo.** Kiosk bundles are static HTML
  served through `/kiosk/<bundleId>@<sha>/` (`lib/kiosk.ts`); they cannot carry server routes or role checks,
  and the dashboards PRD already rules "the agent's deliverable is a declarative JSON spec, never markup".
  Hub *dashboards* do come from the hub content repo as v2 documents (section 4.4); hub *modules* are code.

### 2.3 How the security boundary holds

| Rule | Mechanism | Evidence today |
|---|---|---|
| Pulse holds no cluster or cloud credential | Only `CONTROL_API_TOKEN` (hub-agent token `axh_pulse_...` minted by `POST /api/tokens` with role `viewer`-shaped scopes) and its Google identity for its own two buckets; `automountServiceAccountToken: false` as on spokes | `charts/axle-spoke/templates/pulse.yaml:21-34,131-248`; `services/control-api/src/scopes.js:7-42` |
| Reads are scoped and audited | Token scopes `tenants:read telemetry:read cost:read requests:read runners:read audit:read digest:read repos:read fleet:read`; `resolveScopes` never widens; `spend.read`, `repo.read` audited | `src/scopes.js:59-71`; `src/audit.js` |
| Writes carry a human identity | Shared operator policy, `(issuer, subject)` identity and full client provenance; receiving-resource audience validation; protected actions consume server-confirmed decisions | OP03b/OP11a/b; HP02 consumer integration |
| Write allowlist | `POST /api/requests/{id}/approve|reject|needs-human` (human approver, incl. `site-publish`), `POST /api/tenants/{slug}/requests` (file `budget`, `support`, `integration`), `POST /api/tenants/{slug}/directives` types `run-diagnostic`/`reload-config`/`restart` (idle-gated), `POST /api/llm/keys/{alias}/budget` (P2, bounded by `policies/delegation.yaml` `budget` bounds), `POST /api/identity/users/{id}/temp-password` (P3). Everything else is a fleet PR opened by a runner from a Pulse form | ADR-006 (4) matrix; ADR-003 channel 3 "never as direct infrastructure mutation" |
| Confirmation | Every write is a two-step form: preview (what will happen, which audit event, which PR) then confirm; the response shows the audit id | Pattern from `pulse-integrations-page.md` F2/F8 |
| Admin systems are reached only by the Control API | Keycloak: new realm-management service-account client `control-api` with `view-users`, `view-clients`, `query-groups`, `manage-users` (P3, for temp passwords) in realm `hub` and tenant realms; Argo: KSA `control-api` gains `get/list/watch` on `applications.argoproj.io` in `argocd` (a narrow ClusterRole addition; core path, human-applied); LiteLLM: existing `LITELLM_ADMIN_KEY`/`LITELLM_SPEND_KEY`; GitHub: existing fleet and reviewer Apps | `charts/axle-hub/templates/control-api/rbac.yaml`; `values.yaml:694-698` ("the Control API owns client provisioning from Phase 3 item 8"); `fleet-operations-guide.md:521-523` Appendix A (`cost`, `policy`, `packs`, `releases` resources "scopes minted, routes absent") |
| No tenant content in hub surfaces | Cross-tenant pages show counts, states, spend and identifiers (slug, board id, card id), never card titles or comments; the `fleet-projects` dataset is metrics-only (open question 6) | `docs/runbooks/agent-memory.md` 9.1 "no tenant content in hub memory, no cross-tenant data in a shared surface" |
| Network | Pulse pod egress: Control API (`platform`), Google APIs, metadata server, Keycloak edge CIDR, as in `pulse.yaml:274-338`; Control API ingress from `hub` already allowed (`charts/axle-platform/values.yaml:202-209`); no egress to `argocd`, `llm-proxy`, Keycloak admin | existing templates |

## 3. Hub page and module set

Legend: **Read model** = Control API route (exists / add); **Write** = allowlisted human action, if any; **Who** =
Casey (hub admin), Brightwire finance/ops viewers, hub personas (Carlos et al. read the same models through
their tokens, so what Pulse shows is what the agents see).

| # | Page / module | What it shows | Read model | Write | Who | Priority |
|---|---|---|---|---|---|---|
| 1 | **Fleet overview** (`/fleet`) | One row per tenant: profile, pack version, chart pin vs `versions.yaml`, sidecar telemetry age, expected-hash drift, module list, Pulse/Boards/Chat hostnames, Argo app sync + health, last sync error; canary soak state (`roster.yaml`) | exists: `GET /api/tenants`, `GET /api/tenants/{slug}/telemetry`, `GET /api/docs?repo=fleet&path=versions.yaml`; **add** `GET /api/fleet/status` (joins the above with Argo `Applications` `spoke-*`, `hub*`, `axle-*` read through the KSA) | none (drift -> `run-diagnostic` directive with confirmation; pin changes are fleet PRs) | Casey, Mateo, Diego | **P1** |
| 2 | **Spend & budgets** (`/spend`) | Per tenant: window spend (24 h / 7 d / 30 d) vs `budgets.monthlyUsd` and the LiteLLM key `max_budget` / `budget_duration` / spend, soft-alert line (80 %), hard-stop flag, last `budget.alert`/`budget.exceeded` events, by model, by key (`tenant-<slug>` vs `tenant-<slug>-chat`), by persona **with the caveat that `end_user` is `agent:unknown` platform-wide so most rows are `unattributed`** (`docs/runbooks/tenant-spend.md` 1; memory `chat-agents-connection.md`); hub keys `hub-agents` (500 USD / 30 d) and `reviewer` (50 USD / 30 d) shown too; runner per-run keys aggregated | exists: `GET /api/tenants/{slug}/spend` (C23, 503 until `controlApi.spend.enabled`), `GET /api/tenants/{slug}/audit?event=budget.*`; **add** `GET /api/fleet/spend?since=` (one LiteLLM pass grouped by key alias, cached 60 s like the sweep) and `GET /api/llm/keys` (`/key/list` + `/key/info`: alias, `max_budget`, `spend`, `budget_duration`, `budget_reset_at`, models) ; budgets added to the `tenants` snapshot (`POST /api/tenants` from fleet `spokes/*/values.yaml budgets`) | P2: `POST /api/llm/keys/{alias}/budget` within `policies/delegation.yaml` `budget` bounds, audited `budget.changed`; larger changes file a `budget` request that becomes a fleet PR | Casey, Miguel, finance viewers | **P1** (read), P2 (write) |
| 3 | **Review queue** (`/queue`) | "What is waiting on me": requests in `needs-human` (incl. `site-publish` with dev URL, sha, card link), open reviews with verdicts and routine-path status, runners in flight / failed with PR links, break-glass windows open, oldest first | exists: `GET /api/requests`, `GET /api/reviews`, `GET /api/runners`, `GET /api/tenants/{slug}/breakglass`, `GET /api/repos/{repo}/pulls` | `POST /api/requests/{id}/approve|reject|needs-human` as `human` (HP02); `POST /api/tenants/{slug}/directives` (`run-diagnostic`, `reload-config`, `restart`) with confirmation | Casey | **P1** |
| 4 | **Projects & process health** (`/projects/fleet`) | Across tenants from the C50 `projects` dataset: active projects by phase, waiting-on-human count and age, stalled, over-estimate / over-cap, runners in flight, completed this month with cycle time and cost variance; the 4.9 metrics over time per tenant (stall rate, cycle time, cost variance, human interventions, kickback rate, verifier kill rate, check-in overhead, recovery success) | exists per tenant: `GET /api/tenants/{slug}/projects` (503 unless `SWEEP_TENANTS`); **add** `GET /api/fleet/projects` = the sweep read model's board summaries and counts for every swept tenant, **without card titles or comment text**; hub dataset `fleet-projects` produced hourly (kind `rows`) | none (deep links to the tenant board and to the tenant's own Pulse) | Casey, Carlos, Gabriela | **P1** |
| 5 | **Hub dashboards** (`/dashboards`, existing module) | v2 documents from `hub-content/dashboards/`: `ops/fleet-health`, `finance/cost-command`, `ops/project-command` rebuilt to the kiosk standard over `fleet-health`, `fleet-spend`, `fleet-projects` datasets | existing dashboards + datasets code paths; hub buckets | admins write shared documents (existing `PUT /api/dashboards/doc/...`) or PR to `hub-content` | everyone with a hub login | **P1** (module exists; content is section 6) |
| 6 | **LiteLLM** (`/llm`) | Models and aliases from `bootstrap/values/llm-proxy.yaml` (`model_list`, costs per token, `default` alias), `policies/model-allowlist.yaml` per tenant, virtual keys with budgets (page 2's key list), webhook health (last `budget.alert` received), spend by model | **add** `GET /api/llm/models` (`/model/info` with the admin key, redacted), `GET /api/llm/keys`; `GET /api/docs?repo=fleet&path=policies/model-allowlist.yaml` exists | P2 budget change as above; allowlist changes = fleet PR drafted by a runner from a Pulse form (`POST /api/runners`, repo fleet, `owns: policies/model-allowlist.yaml`) | Miguel, Casey | P2 |
| 7 | **Identity** (`/identity`) | Realms (`hub`, `client-<slug>`), clients per realm (`pulse`, `planka`, `twenty`, `open-webui`, `mattermost`, `docs`, `akaunting`, `argocd`), users with groups, required actions pending (`UPDATE_PASSWORD`, `CONFIGURE_TOTP`), MFA state; temp-password workflow status (which `tenant--<slug>--<USER>_TEMP_PASSWORD` exist, by name only) | **add** `GET /api/identity/realms`, `GET /api/identity/realms/{realm}/{clients,users,groups}` through a Keycloak realm-management service account held by the Control API (`view-*` roles) | P3: `POST /api/identity/realms/{realm}/users/{id}/temp-password` (`manage-users`; generates, stores under the `SECRET_NAME_RE` pattern, sets `temporary: true` + `UPDATE_PASSWORD`; never returns the value; the human reads it from Secret Manager) | Casey, Sonya | P2 (read), P3 (write) |
| 8 | **Integrations** (`/integrations/hub`) | Hub-level connectors: GitHub Apps (`your-org-agent`, `axle-reviewer`: installation, repos, permissions, token health via `GET /app`), Mattermost bot, Teams/Google **per tenant** as a fleet roll-up of the spoke Integrations page tiles (`pulse-integrations-page.md` F1 status model), Mailgun relay | exists: `GET /api/repos`; **add** `GET /api/integrations/github` (App metadata), `GET /api/fleet/integrations` (the spoke read model `GET /api/tenants/{slug}/integrations` from that PRD, fanned out) | none at hub level (the spoke page owns credential writes; hub shows status and files `integration` requests) | Casey, Sonya | P2 (after the spoke page's route family lands) |
| 9 | **Argo** (`/argo`) | Application list with sync/health/revision/last operation message, per project (`axle-hub`, `spoke-*`), hook Jobs stuck (the `keycloak-realm-bootstrap` finalizer case, `docs/status/2026-09-22-site-module.md:40-49`), link to `argocd.axle.example.com` | **add** `GET /api/fleet/argo/apps` (KSA read of `applications.argoproj.io`; the same source as page 1) | none (re-sync is `kubectl -n argocd` under break-glass, or a future `argo-resync` directive; not in this plan) | Casey, Mateo | P1 summary inside page 1; P3 as its own page |
| 10 | **Docs / wiki** (`/docs`) | Product wiki pages (`axle-docs` `wiki/**`), Fleet Operations Guide, runbooks, `casey-actions.md`, rendered read-only; the daily `wiki-upkeep` PR state | exists: `GET /api/docs/list`, `GET /api/docs`, `GET /api/repos/{repo}/pulls` | none | Casey, everyone | P3 (link-out to the Docs module first) |
| 11 | **Agents** (`/agents`) | Hub personas (Carlos, Sonya, Mateo, Diego, Miguel, Gabriela): token scopes, last activity from audit, spend on the `hub-agents` key by `end_user` where attributed, cron state (`hub-wiki-upkeep`), the digest text (`GET /api/digest`), open runner briefs per persona | exists: `GET /api/tokens`, `GET /api/tenants/hub/audit`, `GET /api/digest`, `GET /api/runners`; hub-key spend via page 2's fleet spend | `POST /api/digest/post` (ad-hoc, confirmation) | Casey | P2 |
| 12 | **Admin** (`/admin`, existing) | Hub's own read model, audit stream, requests; hub-agent token list and mint/revoke | exists: `GET /api/tokens`, `POST /api/tokens`, `DELETE /api/tokens/{id}` (hub only today -> `human` principal) | mint/revoke hub-agent tokens as `human` (audited `token.minted/revoked`) | Casey | P2 |

## 4. Deployment

### 4.1 Fleet Application and values

The hub already runs `axle-spoke` in `hub.enabled` mode as Application `hub-agents` (fleet
`bootstrap/hub-agents.yaml`, `valueFiles: [$fleet/hub/agents-values.yaml]`, namespace `hub`). The chart's
gateway Deployment is unconditional (`templates/deployment-gateway.yaml`, no `gateway.enabled`), so a second
`axle-spoke` Application would render a second gateway. Therefore:

- New fleet file **`hub/pulse-values.yaml`** appended to the `hub-agents` Application's `valueFiles`
  (`- $fleet/hub/pulse-values.yaml`), mirroring how `applicationset-spokes.yaml` appends `pulse-values.yaml`
  for every spoke (`charts/axle-argocd-bootstrap/values.yaml:111-115`):

```yaml
# hub/pulse-values.yaml: Pulse for the hub (docs/plan/hub-pulse-plan.md). Same framework image as the spokes;
# hub content: github.com/your-org/content-repo -> the hub buckets below.
images:
  pulse: us-central1-docker.pkg.dev/example-project-b/axle-images/pulse-spoke@sha256:<same digest as spokes>
platform:
  keycloak:
    url: https://auth.axle.example.com
    egressCidrs: [192.0.2.20/32]
pulse:
  enabled: true
  profile: hub                                   # new chart value -> env PULSE_MODE=hub
  hostname: pulse.axle.example.com             # single label under the apex: covered by *.axle.example.com
  config:
    realm: hub
    adminGroup: hub-admins                       # new chart value -> PULSE_ADMIN_GROUP
    viewerGroup: hub-viewers
    featureFlags: {dashboards: true, dashboardsV2: true, publicDashboards: false, pageforge: false}
    serviceUrls:
      chat: https://hub-threads.axle.example.com
      boards: https://boards.axle.example.com
      argocd: https://argocd.axle.example.com
    dashboardsBucket: example-project-b-hub-dashboards
    datasetsBucket: example-project-b-hub-datasets
  identity:
    enabled: true
    mode: metadata
    gsaEmail: hub-pulse@example-project-b.iam.gserviceaccount.com   # new: overrides tenant.gsaEmail (hub-gateway@) for the pulse KSA
modules: {fleet: {enabled: true}, spend: {enabled: true}, queue: {enabled: true}, projects: {enabled: true}}
datasets:
  producers:
    - {name: fleet-spend,  schedule: "17 * * * *", kind: rows, source: {controlApi: {path: /api/fleet/spend?since=30d&shape=rows}}, manifest: {...}}
    - {name: fleet-health, schedule: "22 * * * *", kind: rows, source: {controlApi: {path: /api/fleet/status?shape=rows}}, manifest: {...}}
    - {name: fleet-projects, schedule: "37 * * * *", kind: rows, source: {controlApi: {path: /api/fleet/projects?shape=rows}}, manifest: {...}}
```

- Secrets, hub mode: `axle-spoke.secretRef` renders `platform--hub-agents--PULSE_AUTH_SECRET`,
  `platform--hub-agents--PULSE_OIDC_CLIENT_SECRET`, `platform--hub-agents--CONTROL_API_TOKEN` is already the
  gateway's token; Pulse needs its own read-scoped token, so the template gains `pulse.secrets.controlApiToken`
  remote-key override (`PULSE_CONTROL_API_TOKEN`) minted by `POST /api/tokens {persona: "pulse", role: "viewer"}`
  (Casey, hub token, one-line command in `casey-actions.md`). The OIDC client secret is the realm bootstrap's
  `keycloak-client-pulse` Secret in `platform` (`charts/axle-hub/values.yaml:743-746`), copied to Secret Manager
  as for tenants (`docs/runbooks/pulse-tenant-content.md` step 2).
- Keycloak: fleet `hub/values.yaml:114-120` client `pulse` redirect URIs `https://pulse.axle.example.com/*`,
  web origin the same; new group `hub-viewers` in `hubRealm` (the bootstrap's `ensure_group`); the `groups`
  scope mapper already exists as a realm default (`realm-bootstrap-configmap.yaml` `ensure_groups_scope`).
- Hostname and certificate: `pulse.axle.example.com` is one label under the apex, so the shared
  `google_certificate_manager_certificate.edge` (`<apex>`, `*.<apex>`, `terraform/gcp/modules/edge/main.tf:50`)
  covers it; only a DNS A record to the edge address is needed (same as `chat.` and `boards.`). HTTPRoute and
  HealthCheckPolicy come from `pulse.yaml:342-405` unchanged (`hub` namespace already carries `axle.dev/edge`).
- NetworkPolicies: `pulse.yaml:274-338` renders ingress from the edge and egress to Control API, Google APIs,
  metadata server and Keycloak; the `dataset-producer` policy (`cronjob-dataset-producer.yaml:200-238`) likewise.
  No new peers. Control API ingress from `hub` exists (`charts/axle-platform/values.yaml:202-209`).

### 4.2 Chart changes (`charts/axle-spoke`, no new chart)

| Change | Where | Effort |
|---|---|---|
| `pulse.profile` (`spoke\|hub`, schema enum) -> `PULSE_MODE` in `ConfigMap/pulse-config` | `values.yaml`, `values.schema.json`, `templates/pulse.yaml:39-76`, `tests/` | 0.5 h |
| `pulse.config.adminGroup` / `viewerGroup` -> `PULSE_ADMIN_GROUP` / `PULSE_VIEWER_GROUP` | same | 0.5 h |
| `pulse.identity.gsaEmail` override of `tenant.gsaEmail` on `ServiceAccount/pulse` and the credential-file impersonation URL | `templates/pulse.yaml:21-34,100-101` | 0.5 h |
| `pulse.secrets.controlApiToken` remote-key override (hub uses a Pulse-specific token) | `templates/pulse.yaml:106-129` | 0.5 h |
| Hub-mode test: render with `hub.enabled: true, pulse.enabled: true` and assert namespace `hub`, secret names `platform--hub-agents--*`, `PULSE_MODE=hub`, no tenant label | `tests/test_render.sh` | 1 h |
| `schemas/spoke-values.schema.json` mirror | `schemas/` | 0.5 h |

**Extract a shared `module-pulse` chart?** Not now. Both consumers (spokes, hub) are the same chart in two
modes, which is the established hub pattern (`hub-agents`, and `hub-boards` reusing `module-planka` with
hub values). A library chart would cost ~3 agent-days (helpers, schema split, two test suites, chart
publishing in `docs/runbooks/chart-publishing.md`) and buys nothing until a third consumer appears. Recorded as
a later option.

### 4.3 Identity, buckets, Terraform (needs-apply, Casey)

| Item | Change | Basis |
|---|---|---|
| Hub buckets | `terraform/gcp/envs/example-cloud/main.tf:89` `hub_bucket_names` += `dashboards`, `datasets` -> `example-project-b-hub-dashboards`, `example-project-b-hub-datasets` (CMEK like the others) | `modules/storage/main.tf:29-46,154`; `docs` was added the same way for the wiki (needs-apply an earlier change) |
| Google identity | new GSA `hub-pulse@` (`modules/identities`): `objectAdmin` on `hub/dashboards` (shared/private dashboard writes), `objectViewer` on `hub/datasets`; WI binding `hub/pulse`; producers run as the same KSA and need `objectAdmin` on `hub/datasets` -> give the KSA `objectAdmin` on both (tenants do the same with `tenant-<slug>@`) | `pulse-tenant-content.md` 23-46; `cronjob-dataset-producer.yaml` `serviceAccountName: pulse` |
| Content publisher | `content_publisher_extra_repositories` += `hub-content`, `content_publisher_extra_buckets` += the two hub buckets (`main.tf:150-151`) | `modules/identities/main.tf:634-661` (WIF per repository) |
| Control API RBAC | ClusterRole addition `get/list/watch applications.argoproj.io` (namespace `argocd`) for KSA `control-api` | `charts/axle-hub/templates/control-api/rbac.yaml`; core path -> human-applied per ADR-006 (4) |
| Keycloak service account | realm-management client `control-api` with `view-users`, `view-clients`, `query-groups` (P2) and `manage-users` (P3) in `hub` and tenant realms, created by the realm bootstrap (`ensure_client` + service-account roles); secret to `platform--control-api--KEYCLOAK_CLIENT_SECRET` | `realm-bootstrap-configmap.yaml` `ensure_client` (line 129), `values.yaml:694-698` |
| DNS | A record `pulse.axle.example.com` -> edge address (`192.0.2.20`) | as `chat.`, `boards.` |

### 4.4 Hub content repo

**Recommendation: a new private repo `your-org/content-repo` on the `<slug>-content` layout** (`brand/`,
`dashboards/`, `datasets/`, `kiosk/` unused, `.github/workflows/publish.yml`), slug `hub`, publishing to the
two hub buckets through the same GitHub OIDC -> WIF -> `content-publisher@` path and the same CI (gitleaks,
schema validation against `axle` main). Why not `axle-docs`: its `wiki/**` style guide forbids code blocks,
API paths, hostnames and bucket names (`wiki/README.md` "Style guide") and its publish workflow syncs to the
**Brightwire tenant's** docs bucket `documents/product-wiki/`; a dashboards lane there would need a second
validator, a second publish target and a change to `RUNNER_REPO_POLICIES` / `REVIEW_ROUTINE_PATHS`. Why not
`your-org-content`: hub dashboards are platform content (fleet spend of every tenant), not Brightwire's
tenant content, and the tenant reviewer persona auto-merges `dashboards/**` there (ADR-006 footnote), which
must not cover cross-tenant documents. In `hub-content`, `dashboards/**` and `datasets/**` are routine paths
reviewed by Gabriela with **human merge** (hub repositories are unchanged by the tenant-routine amendment).
Hub personas author documents by runner PR exactly as tenants do (`pulse-dashboards-redesign.md` 4.5).

### 4.5 Hub datasets

| Dataset | Rows | Source route (Control API, hub token) | Cadence | `publicSafe` |
|---|---|---|---|---|
| `fleet-spend` | one per tenant x day x key alias x model: `spend_usd`, `requests`, `tokens`, `budget_usd`, `budget_duration`, `soft_alert_pct`, `hard_stop`, `snapshot_at` | `GET /api/fleet/spend?since=30d&shape=rows` (add) | hourly | false |
| `fleet-health` | one per tenant: pack/chart/sidecar versions vs pins, telemetry age, drift, Argo sync/health, module count, `snapshot_at`; one per hub Application | `GET /api/fleet/status?shape=rows` (add) | hourly | false |
| `fleet-projects` | one per tenant x board: counts by phase/list, waiting-on-human count and oldest age, stalled, over-cap, runners in flight, the 4.9 metrics; **no titles** | `GET /api/fleet/projects?shape=rows` (add) | hourly | false |

Producers use the shipped `kind: rows` path of `services/dataset-producer/producer.mjs` (select the manifest's
columns out of a JSON array), so no producer code changes; the routes return arrays when `shape=rows`.

## 5. TDD implementation plan

Owner types as in the workflow plan: **coder** = unattended Claude Code runner in its own worktree, tests
first, output a PR; **persona** = hub persona through its tools; **human** = Casey. Every card expands to
`## GOAL / ACCEPTANCE / OWNS / INPUTS / CONSTRAINTS / BUDGET / TIER / REPORT` with a `card-state.v1` block on
the hub board (`boards.axle.example.com`); `cards-from-plan` refuses intersecting OWNS. Estimates use the
house form `USD, hours; tier; risk`.

### 5.1 P0 research and prototype (one week)

| # | Unit (tests first) | Owner | OWNS | Definition of done (acceptance, ticked by the reviewer) | Est. |
|---|---|---|---|---|---|
| HP00 | **Profile flag + one read-only hub module on the hub** | coder | `services/pulse/lib/modules.ts`, `services/pulse/middleware.ts`, `services/pulse/app/(hub)/fleet/**`, `services/pulse/app/api/hub/fleet/**`, `services/pulse/lib/hub/**`, `schemas/pulse-config.json`, `services/pulse/Dockerfile`, `services/pulse/cloudbuild.yaml`, `charts/axle-spoke/templates/pulse.yaml`, `charts/axle-spoke/values*.yaml`, `charts/axle-spoke/tests/**` | (1) vitest first: `mode: hub` validates, `mode: spoke` 404s every `/fleet*` and `/api/hub/*` path in `isGatedPath`; `/api/hub/fleet` requires `viewer`; the `layering` step still fails on a `@kubernetes/client-node` or `@google-cloud/secret-manager` import (negative test) (2) `/fleet` renders tenants from `GET /api/tenants` + `GET /api/tenants/{slug}/telemetry` with a fixture Control API (no Argo yet) (3) Chart test renders `hub.enabled + pulse.enabled` into namespace `hub` with `PULSE_MODE=hub`, `PULSE_ADMIN_GROUP=hub-admins` (4) Deployed on the hub with `images.pulse` from this build (canary-first is not applicable: no spoke sets `profile: hub`; spokes are re-rendered with `PULSE_MODE=spoke` and their tests stay green) and Casey signs in at `https://pulse.axle.example.com/fleet` with the hub realm (5) P0 findings appended to this plan: Autopilot pod cost from the billing export, Control API p95 for the fleet page, decisions on open questions 1-3 | USD 120, 16 h; premium; risk R1 |
| HP0h | **Casey: P0 hand-offs** (one-line commands in `your-org-fleet/docs/migration/casey-actions.md`): mint `platform--hub-agents--PULSE_AUTH_SECRET`; copy `keycloak-client-pulse` to `platform--hub-agents--PULSE_OIDC_CLIENT_SECRET`; mint the `pulse` hub-agent token (`POST /api/tokens`); DNS A `pulse.axle.example.com`; Terraform `hub_bucket_names` + `hub-pulse@` apply; merge the fleet PRs (`hub/pulse-values.yaml`, `hub/values.yaml` redirect URIs, `bootstrap/hub-agents.yaml` valueFiles) | human | fleet `hub/**`, `bootstrap/**`, Terraform | (1) `/api/readyz` 200 on the hub Pulse (2) items ticked with dates in `casey-actions.md` | USD 0, 1.5 h; risk R1 |

Exit: Casey sees the fleet table on the hub Pulse behind the hub realm; spoke Pulse digests unchanged in
behaviour (same image, `PULSE_MODE=spoke`); P0 findings recorded; then P1 cards are cut.

### 5.2 P1 (the four pages, human writes, hub content)

| # | Unit (tests first) | Owner | OWNS | Definition of done | Est. |
|---|---|---|---|---|---|
| HP01 | **Hub nav, roles and module ids**: hub primary menu, `hub-viewers` -> `pulse-viewer`, `PULSE_MODULES` hub ids, landing cards | coder | `services/pulse/lib/nav.ts`, `services/pulse/app/page.tsx`, `services/pulse/components/sidebar.tsx`, nav tests | (1) `nav.test.ts` first: hub profile yields `Fleet · Spend · Queue · Projects · Dashboards · Admin` + link-outs, spoke profile unchanged (10 existing cases green) (2) a hub module id in a spoke's `PULSE_MODULES` renders nothing (3) screenshot of both shells attached to the PR | USD 40, 6 h; budget; risk R0 |
| HP02 | **Shared human-principal integration**; consume OP03b/OP05/OP11a/b, no duplicate verifier or independent route grants | coder | Pulse authentication adapter, shared Control API contract and integration tests | Correct audience/provenance; allowed and denied operations; exact-action confirmation; revocation and cross-spoke policy tests; fail closed until shared dependencies pass | Re-estimate consumer work; principal cost owned by operator plan |
| HP03 | **Control API fleet read models**: `GET /api/fleet/status` (tenants + telemetry + pins from `versions.yaml` via the fleet App + Argo `Applications` via KSA), `GET /api/fleet/spend` (grouped by key alias, cached), `GET /api/fleet/projects` (metrics-only), `GET /api/llm/keys`; `budgets` in the `tenants` snapshot; `shape=rows` variants; scope `fleet:read` (exists in `scopes.js`) | coder | `services/control-api/src/fleet.js` (new), `src/llm.js` (new), `src/tenants.js` (budgets field), `openapi.yaml`, `charts/axle-hub/templates/control-api/rbac.yaml` (Argo read, flagged needs-apply), tests | (1) Tests first with fixtures for the kube API (`applications.argoproj.io` list), LiteLLM `/spend/logs/ui` and `/key/list`, fleet `versions.yaml`: rows shaped exactly as the three manifests in HP05; no card title or comment text field can appear in `fleet/projects` (schema-level negative test) (2) Every route audited (`fleet.read`, `spend.read`, `llm.read`); 503 with reason when Argo RBAC or `LITELLM_SPEND_KEY` is absent (3) openapi validated in CI | USD 120, 16 h; premium; risk R1 |
| HP04 | **Pages Fleet, Spend, Queue, Projects** over HP03 and HP02; two-step confirmation component; attribution caveat banner on Spend | coder | `services/pulse/app/(hub)/{fleet,spend,queue,projects}/**`, `services/pulse/app/api/hub/**`, `services/pulse/components/hub/**`, `services/pulse/lib/hub/**`, tests | (1) Component tests first with fixture read models: every table has the columns in section 3; Queue sorts `needs-human` oldest first; Spend shows `unattributed` explicitly and the soft-alert/hard-stop markers (2) Approve/reject/needs-human consumes the shared human policy and exact-action confirmation through a proven receiving-resource authentication adapter; identity and decision provenance are tested (3) Casey answers "what is waiting on me" from `/queue` alone during the pilot week (recorded on the card; workflow PRD R4) (4) Lighthouse a11y >= 95 on the four pages | USD 160, 24 h; premium; risk R1 |
| HP05 | **`hub-content` repo, hub buckets wiring, three producers, three v2 documents** (`ops/fleet-health`, `finance/cost-command`, `ops/project-command`) to the kiosk standard (dataviz rules, KPI bands, `asOf`, table twins) | coder + persona (Miguel reviews `cost-command`) | `hub-content/**` (new repo), fleet `hub/pulse-values.yaml` `datasets.producers`, `docs/templates/datasets/fleet-*/manifest.json` | (1) Manifests validate against `pulse-dataset.v1` (test in `services/pulse/lib/datasets/__tests__`); documents validate against `pulse-dashboard.v2` in the repo CI (2) Producers publish parquet + manifest to `example-project-b-hub-datasets` hourly; `/api/datasets/fleet-spend/query` returns rows (3) The three documents render on `pulse.axle.example.com/dashboards` with zero `vega` fallbacks and pass the palette validator (4) `hub-content` branch protection: required check `validate`, human merge | USD 110, 14 h; premium; risk R1 |
| HP06 | **Runbook + wiki + PRD amendments**: `docs/runbooks/hub-pulse.md` (enable, secrets, token, troubleshooting), PRD 22.1 wording, `pulse-integrations-page.md` X4 note, product wiki page `pulse.md` "hub" section via `wiki-upkeep` | coder / Carlos | `docs/runbooks/hub-pulse.md`, `docs/prd/axle-platform-prd.md` 22.1 (one sentence), `docs/prd/pulse-integrations-page.md` X4 | (1) Runbook has the troubleshooting table shape of `pulse-tenant-content.md` (2) Wiki page updated in the same cycle (product-wiki requirement) | USD 30, 4 h; budget; risk R0 |

### 5.3 P2 (LiteLLM, Identity, Integrations, Agents, budget write)

| # | Unit (tests first) | Owner | OWNS | Definition of done | Est. |
|---|---|---|---|---|---|
| HP07 | **LiteLLM page** + `GET /api/llm/models`; allowlist-change form that drafts a fleet runner PR (`policies/model-allowlist.yaml`) | coder | `services/pulse/app/(hub)/llm/**`, `services/control-api/src/llm.js` (models), tests | (1) Model list matches `bootstrap/values/llm-proxy.yaml` fixture; keys show alias, budget, spend, reset (2) The form calls `POST /api/runners` with `owns: [policies/model-allowlist.yaml]` and a card link; no direct LiteLLM write | USD 70, 10 h; premium; risk R1 |
| HP08 | **Budget write**: `POST /api/llm/keys/{alias}/budget` as `human`, bounded by `policies/delegation.yaml` `budget` bounds, `/key/update` with the admin key, audited `budget.changed`, and the fleet PR updating `spokes/<slug>/values.yaml budgets.monthlyUsd` opened in the same call so git stays the source of truth | coder | `services/control-api/src/llm.js` (write), `src/requests.js` (reuse the fleet-PR path), tests | (1) Out-of-bounds -> 409 and a `budget` request in `needs-human`; in-bounds -> key updated (fixture) + PR opened + audit (2) Never logs the key; response carries the audit id and PR URL | USD 80, 10 h; premium; risk R2 |
| HP09 | **Identity read**: Keycloak realm-management service account in the Control API, `GET /api/identity/**`; Identity page (realms, clients, users, groups, pending required actions) | coder | `services/control-api/src/keycloak.js` (new), `charts/axle-hub/templates/keycloak/realm-bootstrap-configmap.yaml` (service-account client + roles), `services/pulse/app/(hub)/identity/**`, tests | (1) Bootstrap script test: client created idempotently with only `view-*`/`query-groups` roles (2) Read routes redact everything but username, email, groups, required actions, enabled, createdTimestamp (3) 503 with reason when the client secret is absent | USD 110, 14 h; premium; risk R1 |
| HP10 | **Integrations (hub) and Agents pages**: GitHub Apps status, per-tenant integration roll-up (depends on the spoke page's `GET /api/tenants/{slug}/integrations`), hub personas view with digest | coder | `services/pulse/app/(hub)/{integrations,agents}/**`, `services/control-api/src/integrations.js` (GitHub App metadata), tests | (1) GitHub tile shows App slug, installation repos, permissions from `GET /app` fixture; never a token (2) Agents page lists the six personas from `GET /api/tokens` with last audit event and `hub-agents` key spend (3) `POST /api/digest/post` behind confirmation | USD 90, 12 h; premium; risk R1 |

### 5.4 P3 (writes with higher risk, Argo detail, docs, migration)

| # | Unit (tests first) | Owner | OWNS | Definition of done | Est. |
|---|---|---|---|---|---|
| HP11 | **Temp-password workflow**: `POST /api/identity/realms/{realm}/users/{id}/temp-password` (`manage-users`), value stored under `tenant--<slug>--<USER>_TEMP_PASSWORD` / `platform--keycloak--<USER>_TEMP_PASSWORD`, `UPDATE_PASSWORD` set, audited; Identity page action with confirmation | coder | `src/keycloak.js` (write), `src/tokens.js` (secret write path reuse), tests | (1) Value never returned or logged (test greps the response and log fixture) (2) Only `human` principals; hub-agent tokens 403 (3) Secret name validated by `SECRET_NAME_RE` | USD 70, 8 h; premium; risk R2 |
| HP12 | **Argo page** (`/argo`) over `GET /api/fleet/argo/apps`; stuck-hook detector (hook Job with finalizer older than N minutes) | coder | `services/pulse/app/(hub)/argo/**`, `src/fleet.js` (detail fields) | (1) Fixture with a stuck `keycloak-realm-bootstrap` hook flags it (2) No write path | USD 40, 6 h; budget; risk R0 |
| HP13 | **Docs page** over `GET /api/docs/list` / `GET /api/docs` with `casey-actions.md` pinned | coder | `services/pulse/app/(hub)/docs/**` | (1) Renders markdown read-only, links resolve to GitHub (2) 200 KiB cap respected | USD 30, 4 h; budget; risk R0 |
| HP14 | **Legacy hub dashboard migration** (section 6): convert and re-author the six worth keeping as v2 documents in `hub-content` | persona (Miguel finance, Mateo ops) + coder for converter gaps | `hub-content/dashboards/**` | (1) Each document validates and renders with zero `vega` fallbacks (2) Values spot-checked against the Control API read models (3) The legacy `gs://brightwire-hub-dashboards` prefix is exported to the hub backups bucket and noted in the fleet migration docs | USD 90, 12 h; premium; risk R0 |

### 5.5 Closeout and retro (required units)

| # | Unit | Owner | OWNS | Definition of done | Est. |
|---|---|---|---|---|---|
| HPc | **Closeout** | persona (main) | EPIC text, wiki hand-off note only | Whole-project acceptance for P0+P1 green; residuals filed; EPIC `status: done` only after P1 exit | USD 8, 1 h; budget; R0 |
| HPr | **Retro** | persona (main) | retro card only | What worked / failed on cost table vs actuals; one pack or runbook lesson if any | USD 5, 0.5 h; budget; R0 |

### 5.6 Phase summary (execution lock)

| Phase | Scope | Exit criteria | Estimate (measured) |
|---|---|---|---|
| **P0 prototype** | HP00, HP0h | Fleet table live behind hub realm; spoke digests unchanged | HP00 ~25 USD + human 1.5 h |
| **P1 four pages + content** | HP01–HP06 | Queue + spend answers from Pulse; three hub v2 docs; human principal in use | ~112 USD agent + human TF/DNS/merge |
| **P2 / P3 (deferred)** | HP07–HP14 | Not in this board cut | re-estimate when opened |
| **Closeout + retro** | HPc, HPr | EPIC done; board archive eligible | ~13 USD |

**Active-wave sum (section 7):** estimate_usd **145**, cap_usd **217.5**. Superseded 2026-10-06 by the legacy
parity amendment: EPIC **550 / 825**.

## 6. Migration of the useful legacy hub dashboards to v2 documents

| Legacy (`gs://brightwire-hub-dashboards/dashboards/shared/`) | Keep? | Axle document | Dataset |
|---|---|---|---|
| `ops/fleet-health`, `ops/fleet-health-cost` | yes (merge) | `ops/fleet-health` (HP05) | `fleet-health`, `fleet-spend` |
| `finance/cost-command`, `finance/cloud-cost-overview`, `finance/spike-desk` | yes (merge into one) | `finance/cost-command` (HP05) | `fleet-spend`; GCP billing export by namespace label later (PRD 18) |
| `ops/project-command` | yes (the "one human status page" the workflow PRD says was never shipped, PRD line 31) | `ops/project-command` (HP05) | `fleet-projects` |
| `ops/dataset-freshness` | yes | `ops/dataset-freshness` (HP14) | manifests' `refresh.lastUpdated` across hub and tenant datasets via `GET /api/fleet/status` |
| `security/security-checks` | yes, re-scoped | `security/posture` (HP14): audit event counts (`breakglass.*`, `budget.*`, `review.merged`), tokens by age, MFA pending | `GET /api/tenants/*/audit`, `GET /api/tokens` -> `fleet-health` extension |
| `models/{auto-router-evaluation,coding-evaluation,model-cost-story,model-selection-command,pm-orchestration-evaluation}` | partly | one `models/model-cost-story` over spend by model (HP14); the evaluation dashboards depended on the model-router and coding-seat data that no longer exist -> archive | `fleet-spend` |
| `finance/my-costs`, `finance/tenant-a-showcase`, `skills/skill-scout`, `_archive/`, `_backups/` | no | archive with the bucket export | - |

Method: `services/pulse/scripts/convert-dashboard.ts <grid.json> <doc.json>` for the first pass (the converter
handled TENANT_B's 18-panel grid and Brightwire's 17-panel grid with zero `vega` fallbacks,
`pulse-dashboards-redesign.md` 4.7), then re-author to the kiosk standard (page header with eyebrow and
`asOf`, KPI bands, sections, footer with sources). Datasets are re-pointed from the legacy read-only Postgres
and Fleet API to the three hub datasets. The legacy objects are exported once (read-only `gcloud storage cp`)
to `gs://example-project-b-hub-backups/legacy/hub-dashboards/` before the legacy project is decommissioned.

## 7. Cost estimate (re-baselined 2026-09-24)

**Supersedes** the v0.1 line “~5,300 USD LLM + ~120 runner hours”. That figure was rejected on 2026-09-22. Basis: measured Axle card spend **~5–25 USD per card**; workflow cards **C60–C63 ~22 USD for four cards** (~5.5 USD average on small coder cards). Premium multi-file cards sit toward the top of the band. See also brightwire-ai/axle:docs/plan/spoke-to-hub-resolution-plan.md.

### 7.1 Development cost table — active wave only (P0+P1)

| Card | Unit | Owner type | Tier | Hours | estimate_usd | cap_usd (1.5×) |
|---|---|---|---|---|---|---|
| HP00 | Profile flag + prototype fleet module (+ runner path groundwork in OWNS) | coder | premium | 16 | 25 | 37.5 |
| HP0h | Human residual: DNS, Terraform apply, fleet merge | human | budget | 1.5 | 0 | 0 |
| HP01 | Hub nav, roles, module ids | coder | budget | 6 | 10 | 15 |
| HP02 | Pulse consumer integration (shared principal moved to operator plan) | coder | premium | TBD | TBD | TBD |
| HP03 | Control API fleet read models | coder | premium | 16 | 22 | 33 |
| HP04 | Pages Fleet, Spend, Queue, Projects | coder | premium | 24 | 25 | 37.5 |
| HP05 | hub-content + producers + three v2 docs | coder | premium | 14 | 20 | 30 |
| HP06 | Runbook + wiki + PRD one-liners | persona/coder | budget | 4 | 10 | 15 |
| HPc | Closeout | persona | budget | 1 | 8 | 12 |
| HPr | Retro | persona | budget | 0.5 | 5 | 7.5 |
| **Sum** | **P0+P1 wave** | | | | **145** | **217.5** |

EPIC fields after plan lock: `estimate_usd: 145`, `cap_usd: 217.5`, `run_cost_monthly_usd: 14` (mid of 12–15), `topology: owner+reviewer`.

Deferred HP07–HP14 keep their section 5 narrative but are **not** summed into the EPIC until a later plan revision.

### 7.2 Run cost (monthly, after ship)

| Kind | Estimate | Basis |
|---|---|---|
| Hub Pulse pod + three dataset producers | ~8–10 USD | same class as one spoke Pulse + CronJobs |
| Hub dashboards/datasets storage | ~2–3 USD | two hub buckets, parquet cadence |
| Extra Control API read load | ~1–2 USD | fleet status/spend cached reads |
| **Total added run** | **~12–15 USD/month** | unchanged order of magnitude from v0.1 |

### 7.3 Costs and risks

### 7.1 Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development (LLM spend, runner minutes, human hours) | ~5,300 USD LLM (P0 ~120; P1 ~550 across HP01-HP06 plus ~1,800 of runner/persona iteration, review rounds and drills; P2 ~350 + ~1,000; P3 ~230 + ~700; the per-card figures above are first-pass coder cost, the phase totals include the 2-3 review rounds and verification turns that comparable units consumed) · ~120 runner hours · ~10 Casey hours (secrets, DNS, Terraform apply, RBAC apply, merges, pilot week) | Comparable Axle units: Control API tenant tokens, Pulse admin panel, C50 producer, site module MVP landed at 300-600 USD each including review; this plan is ~11 such units | 1.5 x (~8,000 USD) |
| Run cost (monthly: compute, storage, egress, third-party) | ~12-15 USD: one Pulse pod at requests 100m / 512Mi (Autopilot bills the 0.25 vCPU / 0.5 GiB floor: ~10-12 USD; the site plan's "8-15 USD per small pod" band); three hourly producer Jobs of 1-2 minutes (~1 USD); two hub buckets (< 1 USD); no new load balancer or address (shared edge); Control API: the fleet spend pass reuses the sweep's cached LiteLLM fetch and the Argo list is a single kube API call per page load, no replica change | `docs/plan/site-module-plan.md` 6.1 derivation; `charts/axle-spoke/values.yaml:735-743` Pulse requests | 1.5 x |
| Cost avoided or removed | Legacy `pulse-hub` Cloud Run + `pulse-connector` VPC connector + `fleet-api` and `billing-api` pods + the `gcp-admin` VM's proxy role for this host: on the order of 40-60 USD/month, retired with the legacy project; ~1 h/week of Casey `kubectl port-forward` + curl to answer fleet questions | legacy `gcloud run services describe pulse-hub`; `docs/runbooks/hub-agents.md:74-81` | - |

### 7.2 Risks

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| Hub code in spoke pods is read as a layering regression | medium / low | Profile gate 404s before auth; the `layering` step keeps forbidding every privileged client; PRD 22.1 sentence amended in the same PR (HP00); A2 build-arg fallback documented if Casey prefers the literal rule |
| Human principal implemented loosely permits unauthorized actions | low / high | Shared OP03b issuer/audience/subject/group/MFA and revocation checks; OP11a exact-action decisions; hub all-spoke access tested; tenant-only callers denied pending a separate contract |
| Pulse forwards the service token on a write by mistake | low / high | Single `hubWrite()` helper that only accepts the session token; unit test asserts the `Authorization` source; the Control API refuses hub-agent tokens on approve routes as today (`requests:approve` is not in the Pulse token's scopes) |
| Cross-tenant leakage through `fleet-projects` (card titles) | medium / medium | Metrics-only schema enforced by a negative test in HP03; open question 6 |
| Argo read requires a ClusterRole change (core path) | certain / low | Needs-apply item for Casey; page 1 degrades to "Argo: not connected" (503 reason) until applied |
| LiteLLM `/key/list` and `/model/info` shapes change between proxy versions (1.102.0 today) | medium / low | Fixture-based tests per version; routes return `source.version`; the page shows "unavailable" per tile, never fails the page (v2 document rule reused) |
| Spend attribution stays `unattributed` (`agent:unknown`) | certain today / medium | Banner on the Spend page; the fix is in the `litellm-end-user` plugin, tracked separately; per-key and per-model views are exact |
| Hub Pulse rolls together with the hub gateway (same Application) | medium / low | Pulse values in their own file; a Pulse-only change is a `hub/pulse-values.yaml` PR and Argo diffs only the Pulse objects; if independent cadence proves necessary, add `gateway.enabled` to the chart and split into a `hub-pulse` Application (~1 day) |
| Stuck hub Application (the `keycloak-realm-bootstrap` finalizer, `docs/status/2026-09-22-site-module.md:40-49`) blocks the Keycloak redirect-URI change | high today / medium | The Pulse client already exists; only its redirect URI must change; if the hub sync is still held, Casey's finalizer patch (casey-actions item 1) precedes P0 |
| Temp-password write path handles a secret value | low / high | P3, `human` only, value never in a response or log, stored by the same code path as minted tokens (`src/tokens.js`), `SECRET_NAME_RE` |

## 8. Open questions for Casey

1. **Packaging**: one image with hub modules gated by profile (recommended, option A) or the A2 fallback (same
   codebase, second build target `pulse-hub`) to keep PRD 22.1's literal "no hub-only modules in spoke builds"?
2. **Human writes from a UI**: accept the `human` principal (Keycloak token from realm `hub`, `hub-admins`, MFA)
   for the allowlist in 2.3 (recommended), or keep every write on the hub token from the coordinator seat and
   make the hub Pulse strictly read-only?
3. **Which writes make the P1 allowlist**: request approve/reject/needs-human (incl. `site-publish`) and the three
   directive types (recommended); budget change (P2) and temp passwords (P3) later; anything else?
4. **Deployment shape**: `hub/pulse-values.yaml` appended to the `hub-agents` Application (recommended, zero chart
   restructuring) or a separate `hub-pulse` Application after adding `gateway.enabled` to `axle-spoke`?
5. **Hub content repo**: new `your-org/content-repo` on the `<slug>-content` layout (recommended) or a
   `dashboards/` lane in `axle-docs`?
6. **Cross-tenant projects view**: metrics and identifiers only (recommended, keeps "no tenant content in hub
   surfaces") or may the hub page show card titles for Brightwire-operated tenants?
7. **Does Carlos get a Pulse identity?** Personas read the same Control API models through their tokens, so the
   recommendation is no browser identity for Carlos; the Agents page shows his activity. Exception: a headless
   screenshot tool for `hub-pulse-visual-smoke` (skill triage) would need a `pulse-viewer` service login.
8. **Hub realm viewers**: create `hub-viewers` (finance/ops humans, read-only) now, or `hub-admins` only until a
   second human needs access?
9. **Argo access**: KSA read on `applications.argoproj.io` for the Control API (recommended, no token) or an Argo
   local account token in Secret Manager?
10. **Keycloak service account**: one realm-management client for the Control API across `hub` and tenant realms
    (recommended; the PRD already assigns client provisioning to the Control API) or read-only per realm?
11. **Legacy dashboards**: migrate the six named in section 6 and archive the rest, or migrate none until the hub
    datasets have a month of history?
12. **Hostname**: `pulse.axle.example.com` (recommended; single label, shared certificate) or `hub-pulse.axle...`
    to match the `<slug>-pulse` convention with slug `hub`?

## 9. What is not built

- No second app, no `pulse-hub` image, no separate admin console, no `PULSE_MODE`-style superset image that
  carries Kubernetes, Secret Manager, Argo or Keycloak clients.
- No Pulse-side Kubernetes or Secret Manager client; no Pods / Events panels and no secret values or secret
  writes (a metadata-only Secrets view through the Control API is allowed, amendment G1); no Billing API,
  prepaid ledger, coding seats, model-router or model-matrix apply; no `feed` module; no VM health adapter.
- No Argo re-sync, no fleet PR merge, no pin promotion and no IAM change from Pulse: those stay PRs, break-glass
  or the coordinator seat per ADR-006 (3)-(5).
- No public hub dashboards (`publicDashboards: false`); no PageForge on the hub.
- No shared `module-pulse` library chart (recorded option, section 4.2).
- Per-tenant Integrations credential writes stay on the spoke Integrations page (`pulse-integrations-page.md`);
  the hub page is a roll-up.
