# Canary consolidation plan: Tenant A becomes the demo and canary spoke

| Field | Value |
|---|---|
| Status | EXECUTED: all four phases done (Phase 4 decommission 2026-10-07/08). Superseded by ADR-012 and `docs/plan/generic-canary-spoke-plan.md` (2026-10-21), which moves the canary role off `tenant-a` to a generic tenant. Kept as history and as the decommission checklist |
| Date | 2026-09-22 |
| Author | your-org-agent (Claude Fable 5.1), read-only research pass |
| Decision | Casey, 2026-09-22: "Tenant A is a Brightwire-owned demo tenant and was the legacy canary/demo spoke; the two canaries are redundant; consolidate under tenant-a. Update documentation, memory, wiki — whatever — to explain that the Tenant A spoke is the demo environment where we canary new features and debug before fleet rollout." |
| Parent | `docs/adr/ADR-004-package-types.md` ("Tenant A is the Brightwire Cloud canary"); `docs/adr/ADR-006-operating-model.md` (2), (4); `docs/operations/fleet-operations-guide.md` 7, 8, 9; `docs/plan/reviewer-seat-plan.md` P1 (RS12-RS15); `docs/plan/site-module-plan.md` 5.2 step 5 |
| New ADR | `docs/adr/ADR-007-demo-spoke-is-the-canary.md` (opened with this plan) |
| Sources read | fleet `main` 225c14e: `roster.yaml`, `hub/values.yaml`, `hub/agents-values.yaml`, `bootstrap/values/axle-argocd-bootstrap.yaml`, `spokes/canary/*`, `spokes/tenant-a/*`, `README.md`, `.github/workflows/ci.yml`, `ci/no_silent_deletions.py`, `ci/tests/test_no_silent_deletions.py`, `docs/migration/{README,casey-actions,inventory-tenant-a}.md`; fleet PRs #263 (open, CI red), #264 (merged 2026-09-22), #255 (open); axle `main` a6fc4a9: `charts/axle-argocd-bootstrap/templates/applicationset-spokes.yaml`, `charts/axle-spoke/templates/service.yaml`, `schemas/spoke-values.schema.json`, `ci/push-dev.sh`, `tools/migrate/{README.md,provision-spoke.sh,test-spoke.sh}`, the runbooks and status notes named inline; `axle-docs` `wiki/*`; `tenant-a-content` `wiki/*`; read-only cloud reads on 2026-09-22 (`gcloud storage du`, `gcloud secrets list`, `gcloud iam service-accounts list`, `gcloud certificate-manager certificates list`, `gcloud dns record-sets list`, `kubectl get` in `spoke-canary`, `spoke-tenant-a`, `argocd`) |
| Cost estimate | dev: 85 to 425 USD (17 cards at measured 5 to 25 USD per card, `docs/prd/reviewer-seat-prd.md` cost section; cap 1.5 x), ~1 h of Casey gates · run: about 130 to 160 USD/month removed (section 6) |

## 0. Summary and decision

Brightwire Cloud runs eight spokes today: seven tenants and a `canary` spoke that was born on Axle on
2026-09-20 as the Phase 5 test bed (`spokes/canary/values.yaml` header, `LEGACY_PLATFORM: none (the canary
was born on Axle)`). Every chart, image and pack candidate lands there first and soaks for
`roster.yaml` `soakMinutes: 60` before it is promoted to `versions.yaml` (guide section 9). Tenant A is
a Brightwire-owned demo tenant with no customers and no revenue (`tenant-a-content/wiki/index.md`), the
Brightwire Cloud canary by ADR-004, and "demo data; canary role continues" in the migration order
(fleet `docs/migration/README.md` section 2). Two spokes therefore hold the same role, at the cost of one
tenant's pods, buckets, secrets, certificate, realm and content repository.

**Decision (Casey, 2026-09-22):** consolidate under `tenant-a`. The Tenant A spoke is the demo
environment where new features are canaried and debugged before fleet rollout; there is no separate
canary tenant.

**Plan in four phases, each behind a Casey gate.** Phase 1 switches the canary *role* to `tenant-a`
(roster key, pin pattern, sweep and runner lists, provisioning template, documentation) while the `canary`
tenant keeps running as an ordinary spoke. Phase 2 soaks one real canary-first release on `tenant-a`
with the load-balancer backend health in the soak check (the 2026-09-22 lesson). Phase 3 removes the
`canary` tenant from every hub list (`hub/values.yaml`) and archives its workflow-board copy. Phase 4
decommissions the tenant with a backup first: module uninstall with retention, bucket snapshot into the
Tenant A backups bucket, the fleet PR that removes `spokes/canary/`, the bootstrap tenant and the roster
entry together, then Terraform `tenant_slugs`, 35 secrets, the realm, the LiteLLM keys and the content
repository.

**Two findings that shape the phases.** (1) Fleet CI's `fleet structure` job requires every `spokes/*/`
directory to be in `roster.yaml` and in the bootstrap `tenants` list (`.github/workflows/ci.yml` lines
115-125), and the spokes ApplicationSet is a git *files* generator over `spokes/*/values.yaml`
(`applicationset-spokes.yaml` lines 24-29): the bootstrap tenant entry, the roster entry and the spoke
directory can only leave in **one** PR, after the backup, so the bootstrap removal belongs to Phase 4,
not Phase 3. The same two facts rule out a `spokes/_template/` directory. (2) An open fleet change does the roster
switch, the bootstrap removal and one of six hub-list removals in one step, and is red on both
`fleet structure` and `no-silent-deletions`; it cannot go green without deleting `spokes/canary/` (section
4). Recommendation: close it in favour of the phase PRs.

## 1. Current state (verified 2026-09-22)

### 1.1 The two spokes side by side

| Aspect | `canary` | `tenant-a` | Source |
|---|---|---|---|
| Origin | born on Axle 2026-09-20 (Phase 5 spoke; first spoke reconciled) | migrated from the legacy platform 2026-09-21 in parallel with legacy; legacy canary/demo spoke | `spokes/canary/values.yaml` placeholders; `docs/status/2026-09-20-hub-bootstrap.md`; `spokes/tenant-a/values.yaml` header; fleet `docs/migration/README.md` section 2; ADR-004 |
| Pack | `spoke-base` 0.3.0 pinned directly (no tenant pack) | `tenant-tenant-a` 0.1.2, composed on spoke-base 0.2.0, two legacy personas (`main` = Antonio-Admin, `proto-ops-1720`) | `spokes/*/values.yaml` `pack` |
| Chart pin | `chartVersion: "0.0.0-dev.20260922172341"` (runs ahead; reviewer-seat RS12/RS13) | follows `versions.yaml` (no override) | `spokes/*/values.yaml` |
| Modules (Argo Applications, all Synced/Healthy) | planka, twenty, open-webui, mattermost, rag-api, docs, akaunting, site (8) | planka, mattermost, open-webui, rag-api, site (5; `spoke-tenant-a-site` OutOfSync/Healthy at read time) | `kubectl -n argocd get applications`, `spokes/*/modules.yaml` |
| Running pods / requests | 14 pods; 2.85 vCPU and 11.1 GiB requested; 6 PVCs, 39 GiB | 8 deployments (gateway, mattermost, open-webui, planka, pulse, rag-api, site-dev, site-prod) | `kubectl get pods,pvc -n spoke-*` |
| Channel | Threads (bot `axle-agent`) | Microsoft Teams (`channels.msteams.enabled: true`, `TENANT_MSTEAMS_*` in `secrets.extra` and `gateway.extraEnv`); Threads module installed, gateway channel off | `spokes/*/values.yaml` `gateway.channels` |
| Website | `www.canary.axle.example.com` live release `site-v20260922-2cefdf8c` (indexable, verify 14/14) | `https://www.tenant-a.com` live on the Axle edge since 2026-09-22 15:45 UTC: the platform's first custom domain | `docs/status/2026-09-22-site-module.md`; fleet `docs/migration/casey-actions.md` S5 |
| Spoke wiki | `canary-content/wiki` (scribe `main`, reviewer `reviewer` since #264) | `tenant-a-content/wiki` (scribe Antonio-Admin, reviewer Proto Ops), live | `spokes/*/values.yaml` `wiki`; `docs/runbooks/spoke-wiki.md` section 8 |
| Budget | 180 USD/month, hard stop, `maxPersonas: 5` | same ("the canary budget") | `spokes/*/values.yaml` `budgets` |
| Hub lists (`hub/values.yaml`) | Control API tenant, governed-gateway tenant (10 servers), all 10 `mcp.servers.*.tenants`, sweep `report`, fast path, `runners.tenantContentRepos` list form with widened paths, tenant realm `client-canary` with 9 clients, hub-realm `pulse` client redirect | Control API tenant, governed-gateway tenant (planka, serpapi, cloudflare), 3 `mcp.servers` lists (planka, serpapi, cloudflare), `runners.tenantContentRepos` string form, tenant realm | `hub/values.yaml` (line references in 1.2) |
| Integration credentials | `int--{outlook,planka,serpapi}--canary--*` real; the other servers hold placeholders | `int--{cloudflare,crm,mattermost,planka,serpapi}--tenant-a--*` | `gcloud secrets list` |
| Role in docs | "canary" is the name of the spoke *and* the name of the role in 100+ files | "demo tenant" | grep over axle, fleet, axle-docs |

### 1.2 Where the `canary` tenant is referenced

**Fleet (`your-org-fleet` main 225c14e).** `hub/values.yaml` carries 45 lines with `canary`:

| Section | Lines | What | Watched by `no-silent-deletions` |
|---|---|---|---|
| `controlApi.tenants` | 103-107 | read-model seed (`packVersion: 0.1.0`, stale) | yes (`controlApi.tenants.canary`) |
| `controlApi.sweep.tenants` | 219-223 | `canary: {enabled: true, mode: report}`; comment "comment and act follow after the canary soak" | no |
| `controlApi.fastPath` | 225 | comment "report mode on the canary" | no |
| `runners.tenantContentRepos.canary` | 262-267 | list form: `your-org/content-repo` with `wiki/**, site/**, datasets/**, dashboards/**, content/**` (plan C60) | no |
| `keycloak.realmBootstrap.hubRealm.clients[pulse]` | 330-335 | redirect and web origin `https://canary.axle.example.com` | no |
| `keycloak.realmBootstrap.tenantRealms[canary]` | 368-423 | realm `client-canary`: pulse, planka, twenty-crm, open-webui, mattermost, docs, site, akaunting clients | yes (`keycloak.realmBootstrap.tenantRealms.canary`) |
| `governedGateway.tenants.canary` | 678-691 | policy set default, 10 servers | yes |
| `governedGateway.tenants.hub` comment | 763 | "canary Planka until the hub Planka exists" (the hub Planka exists since H01; an earlier fleet change corrects the URL) | no |
| `mcp` header comment | 771 | "canary holds placeholders" | no |
| `mcp.servers.<s>.tenants` | 781, 802, 819, 833, 851, 868, 888, 903, 912, 920 | planka, outlook, serpapi, cloudflare, crm, ms-teams, sharepoint, mercury, fireflies, aws | yes (`mcp.servers.<s>.tenants.canary`) |

Other fleet files: `roster.yaml` (`canary: canary`, first in `order`); `bootstrap/values/axle-argocd-bootstrap.yaml`
`tenants[0]` ("Phase 5 canary spoke"); `spokes/canary/{values,modules,pulse-values,egress-allowlist}.yaml`;
`hub/agents-values.yaml` line 59 (hub MEMORY seed table: "every chart and pack pin lands here first") and
lines 81, 86 (image comments); `README.md` lines 11 and 27; `ci/tests/test_no_silent_deletions.py`
(fixtures use `canary` as a slug); `docs/migration/*` (history; unchanged).

**Axle (`axle` main a6fc4a9).** Role text (keep the word, retarget the tenant): `docs/operations/fleet-operations-guide.md`
section 7 (provision "from the canary template (`spokes/canary/values.yaml`)"), section 8 ("copy the shape
from `spokes/canary/modules.yaml`", "canary first"), section 9 (promotion table with `spokes/canary/*` in
every row); `docs/adr/ADR-006-operating-model.md` (2) Stage 2 and (4) approvals table (`spokes/canary/*`
-> `versions.yaml`); `docs/runbooks/pack-authoring.md` 7 (adoption: `spokes/canary/values.yaml`);
`docs/runbooks/chart-publishing.md` (per-spoke overrides are "the canary channel"); `docs/runbooks/spoke-wiki.md`
5 and 8; `docs/runbooks/site-module.md` 2.3 (`canary-content/site/` as the template); `docs/runbooks/mcp-server-porting.md`
3 and 4 (verify from the canary gateway pod); `docs/runbooks/spoke-documents.md` 8; `docs/runbooks/project-fast-path.md`
5; `docs/runbooks/tenant-spend.md` 4; `docs/runbooks/pulse-tenant-content.md` (reference deployment);
`tools/migrate/README.md` "Dry run against the canary"; `tools/migrate/provision-spoke.sh` (default
reference = `roster.yaml` `canary`, line 45); `tools/migrate/export-state.sh` line 11. Code: `schemas/spoke-values.schema.json`
(`chartVersion`, `images` descriptions say "canary channel"); `applicationset-spokes.yaml` line 52 comment;
`charts/axle-spoke/templates/service.yaml` lines 93-103 (the 2026-09-22 outage record); `services/control-api/src/{app,sweep}.js`
comments. Tests: `charts/axle-hub/tests` (6 occurrences), `charts/axle-spoke/tests` (9), `services/control-api/test`
(350), `services/mcp/*/src/test/tenants.test.ts` (71) use `canary` as a fixture slug. `ci/push-dev.sh` names no
tenant: it edits `versions.yaml` and the bootstrap pins only; the per-spoke `chartVersion` override is set by
hand (`docs/runbooks/chart-publishing.md`).

**Cloud (project `example-project-b`, read 2026-09-22 19:40 UTC).**

| Resource | State | Source |
|---|---|---|
| GSA `tenant-canary@example-project-b.iam.gserviceaccount.com` | exists (Terraform `tenant_slugs`) | `gcloud iam service-accounts list` |
| Buckets `example-project-b-canary-*` | audit 151 KB, backups 1.4 MB, dashboards 21 KB, datasets 88 KB, docs 12.1 MB (website sources, releases, wiki), filemanager 0 B | `gcloud storage du -s` |
| Secret Manager | 35 entries: 29 `tenant--canary--*`, 5 `int--{outlook,planka,serpapi}--canary--*`, 1 `platform--keycloak--CANARY_ADMIN_TEMP_PASSWORD` | `gcloud secrets list` (names only) |
| Terraform | `tenant_slugs` includes `canary` in Casey's real tfvars (the committed `terraform.example.tfvars` holds examples only); the per-tenant module creates GSA, WI bindings, six buckets with KMS, Secret Manager IAM, the certificate and the DNS records | `terraform/gcp/envs/example-cloud/{variables,main}.tf`; `docs/status/2026-09-21-overnight-run.md` 04:40 |
| Certificate `axle-edge-tenant-canary`; DNS `canary.axle.example.com` A, `*.canary.axle.example.com` A, `_acme-challenge.canary` CNAME | exist | `gcloud certificate-manager certificates list`, `gcloud dns record-sets list` |
| Keycloak realm `client-canary` | declared in `tenantRealms`; converged by the PostSync Job (never deleted by it) | `hub/values.yaml` 368-423 |
| Repository `your-org/content-repo` | private, not archived, last push 2026-09-22 12:02 UTC | `gh repo view` |
| Namespace `spoke-canary` | gateway 1/1 on gateway `d08683ff`/sidecar `a6b8617e`, 7 module Deployments, 6 CronJobs, 6 PVCs | `kubectl -n spoke-canary get deploy,cronjob,pvc` |
| Workflow board | canary Planka board `Spoke project workflow v1` renamed `[MOVED 2026-09-22]` after migration to the hub Planka | fleet `docs/migration/casey-actions.md` Done |
| LiteLLM | virtual keys alias `tenant-canary` (secret `tenant--canary--LLM_PROXY_KEY`) and `tenant-canary-chat` (`tenant--canary--OPENWEBUI_LLM_KEY`) | `spokes/canary/modules.yaml` open-webui comment; secrets list |

### 1.3 Open PRs and items touching the canary

| Item | State | What it does | Source |
|---|---|---|---|
| an earlier fleet change "ops(fleet): promote tenant-a to canary spoke" (runner `8bad1c31`, Carlos on Casey's directive) | open; `fleet structure` and `no-silent-deletions` red, 5 checks green | `roster.yaml` `canary: tenant-a`, tenant-a first and canary dropped from `order`; canary dropped from bootstrap `tenants`; `controlApi.tenants[canary]` replaced by a `# canary decommissioned` comment; the other five hub lists, the realm, the spoke directory and the pin pattern untouched | `gh pr diff 263`, `gh pr checks 263` |
| an earlier fleet change "canary: reviewer seat P1 (RS13)" | **merged** 2026-09-22 | `spokes/canary/values.yaml`: chart `0.0.0-dev.20260922172341`, spoke-base 0.3.0, `gateway.agents.agentToAgent` allow `[main, engineering, reviewer]`, `sessionsVisibility: all`, `wiki.reviewer: reviewer` | `gh pr view 264` |
| agent-packs #39 (spoke-base 0.3.0 + hub 0.2.0) | merged 2026-09-22 18:35 UTC | prerequisite of #264; casey-actions item 20 is therefore done | `gh pr view 39` |
| casey-actions items 20-22 | 20 done by the merge; 21 open (agent-packs branch protection); 22 open: RS14, two `persona` requests on tenant `canary` | fleet `docs/migration/casey-actions.md` |
| an earlier fleet change "fix(hub): correct planka url for hub tenant" | open | removes the hub's last dependency on the canary Planka (`int--planka--hub--URL`) | `gh pr view 255`; `hub/values.yaml` 763 |
| Hub board "Website module migration" | Carlos stands by for "consolidate as-is" / "phase it" on #263 | `docs/status/2026-09-21-overnight-run.md` 2026-09-22 20:00 entry |

## 2. Target state

- **`tenant-a` is the demo spoke and the fleet canary.** Canary-first releases (chart `chartVersion`,
  module `version`, `images.*`, `pack.*` candidates) land in `spokes/tenant-a/*` first, soak for
  `roster.yaml` `soakMinutes` with green telemetry **and** a healthy edge backend, then move to
  `versions.yaml` in roster order. Debugging of platform behaviour happens there. The public demo website
  `https://www.tenant-a.com` is an **accepted soak risk**: a bad release may make the demo site
  unavailable for the soak window; the release runbook mitigates (section 3.2) and the rollback is the
  revert PR.
- **No separate canary tenant.** `roster.yaml` `canary: tenant-a`; `spokes/canary/` gone; no `canary`
  entry in any hub list; the cloud resources of the `canary` tenant removed after a backup; the word
  "canary" remains the name of the *role* in documentation, code comments and test fixtures.
- **The provisioning template is the roster's canary.** `provision-spoke.sh` already takes the reference
  spoke from `roster.yaml` `canary` (line 45), so the template becomes `spokes/tenant-a/` without code
  change; the guide lists the tenant-specific keys to reset (section 3.1). A generic template directory
  outside the fleet is an optional later card (section 8, Q4).
- **Documentation says so in one place each:** ADR-007 (decision), the Fleet Operations Guide (procedures),
  the product wiki (functional statement), the Tenant A spoke wiki (the tenant's own understanding of its role).

## 3. Phased plan

Nothing in this plan is executed by the planning session; every phase is a set of PRs and, where noted,
a human step, behind a Casey gate. Estimates are cards at the measured 5 to 25 USD per card.

### 3.1 Phase 1: switch the canary role (no tenant removed) — gate G1 "go phase 1"

| # | Change | Repo / file | Path class | Notes |
|---|---|---|---|---|
| 1.1 | `canary: tenant-a`; `order`: `tenant-a` first, `canary` **kept** and moved last (it stays an ordinary spoke until Phase 4; CI requires every `spokes/*/` in the roster) | fleet `roster.yaml` | routine | reorder is not a removal for `no-silent-deletions` |
| 1.2 | Descriptions only: tenant-a "Brightwire demo tenant; fleet canary (ADR-007)", canary "legacy canary spoke; removed in consolidation Phase 4" | fleet `bootstrap/values/axle-argocd-bootstrap.yaml` | `bootstrap/**` (human) | can ride with 3.x if preferred |
| 1.3 | Canary-first pin pattern moves: header comment, `chartVersion` override slot, `images.*` candidate comments in `spokes/tenant-a/values.yaml`; `spokes/tenant-a/modules.yaml` entry `version` is the module candidate slot | fleet `spokes/tenant-a/*` | routine | no pin value changes in Phase 1; the first candidate is Phase 2 |
| 1.4 | `controlApi.sweep.tenants.tenant-a: {enabled: true, mode: report}` (`int--planka--tenant-a--API_KEY` exists); fast-path comment; `runners.tenantContentRepos.tenant-a` to the **list form** with the C60 paths (`wiki/**, site/**, datasets/**, dashboards/**, content/**`); canary entries untouched | fleet `hub/values.yaml` | `hub/**` (human) | additions only; the dataset producer needs the sweep tenant |
| 1.5 | `datasets.producers: [projects]` with the Autopilot-equal resources block, as on the canary | fleet `spokes/tenant-a/pulse-values.yaml` | routine | `projects` dashboards come with the content repo |
| 1.6 | Hub MEMORY seed table: tenant-a row "demo tenant and fleet canary (ADR-007): pins land here first"; canary row "legacy canary spoke, consolidation in progress" | fleet `hub/agents-values.yaml` | `hub/**` | hub personas read this at boot |
| 1.7 | `README.md` roster line and a "Canary role" paragraph; `docs/migration/casey-actions.md` consolidation item with gates G1-G4 and the retarget note on items 20-22 | fleet docs | docs | **opened with this plan** |
| 1.8 | Guide sections 7, 8, 9: "canary" = the roster's canary spoke (`tenant-a`), template = `spokes/tenant-a/` with the reset list (`tenant.*`, `pack.*`, `budgets.*`, `secrets.extra`, `gateway.extraEnv`, `gateway.channels`, `gateway.baseConfigOverrides`, `wiki.*`, `sidecar.backupBucket`; keep `network`, `edge`, `secrets.cluster`, `sidecar.identity`); soak check gains the LB backend health line and the "policy before config" rule | axle `docs/operations/fleet-operations-guide.md` | docs | **opened with this plan** |
| 1.9 | ADR-007 "The demo spoke is the canary" + one-line amendment in ADR-006 | axle `docs/adr/` | docs | **opened with this plan**; recommendation: a new ADR, because ADR-004 already states the principle and ADR-006 only references the path |
| 1.10 | Runbook wording: `pack-authoring.md` 7, `chart-publishing.md`, `spoke-wiki.md` 5, `site-module.md` 2.3 (template = `tenant-a-content/site/`), `mcp-server-porting.md` 3-4, `tools/migrate/README.md` dry run, `provision-spoke.sh` comment | axle | docs | **opened with this plan**; `ci/push-dev.sh` needs no change (names no tenant) |
| 1.11 | Product wiki: `hub-and-spokes.md`, `modules.md`, `migration-and-onboarding.md`, `personas-and-packs.md`, `overview.md` (functional paragraph), `whats-new.md` | `axle-docs/wiki` | reviewer path | **opened with this plan**; hostnames never appear (validator) |
| 1.12 | Spoke wiki: `index.md` role statement, `people.md` decision log, `what-changed.md` | `tenant-a-content/wiki` | tenant content | **merged with this plan** (dev-only tenant content) |
| 1.13 | Test fixtures keep `canary` as a slug (fleet `ci/tests`, axle chart tests, control-api tests, MCP tenant tests) | none | none | the word is a role; renaming 400+ fixture lines buys nothing |

Acceptance G1 -> Phase 2: fleet CI green on 1.1-1.6; `GET /api/tenants/tenant-a/projects` answers 200
after the first hourly sweep (`sweep.run` in the tenant-a audit); `provision-spoke.sh <slug>` dry run
picks `tenant-a` as reference; guide, ADR-007 and wiki pages merged; `roster.yaml` `canary` reads
`tenant-a`.

### 3.2 Phase 2: one canary-first release soaked on tenant-a — gate G2 "go phase 2"

Candidate: the reviewer-seat P1 train already soaking on the `canary` tenant, retargeted:
`chartVersion: "0.0.0-dev.20260922172341"` (agentToAgent and sessionsVisibility knobs, `gemini-2.5-pro` in
the catalog), `tenant-tenant-a` **0.2.0 recomposed on spoke-base 0.3.0** (agent-packs PR; the triad
templates arrive through the tenant pack, not by pinning spoke-base directly), `gateway.agents.agentToAgent`
allow `[main, proto-ops-1720, engineering, reviewer]`, `sessionsVisibility: all`. If a sidecar or gateway
release arrives first, that one is the Phase 2 candidate instead; the point is one full cycle.

Soak check (60 minutes, `roster.yaml` `soakMinutes`), written into the release PR body:

| Check | How | Why |
|---|---|---|
| Argo | `spoke-tenant-a` and every `spoke-tenant-a-*` Synced/Healthy | guide 9 |
| Telemetry | `GET /api/tenants/tenant-a/telemetry?history=20` `ok`, no drift | guide 9 |
| **Edge backend health** | apex `https://tenant-a.axle.example.com/` 200; `https://www.tenant-a.com/` 200 and `robots.txt` with the Sitemap line; Teams webhook `/api/messages` 401 (`tools/migrate/teams-verify.sh tenant-a`) | 2026-09-22 outage: apex 503 for 17 minutes while Argo stayed Healthy (`charts/axle-spoke/templates/service.yaml` 93-103; status log 16:14-16:32) |
| Test suite | `test-spoke.sh tenant-a --fleet-doc` -> `docs/migration/test-tenant-a-<ts>.md`, PASS/SKIP only | guide 7 |
| Verify hooks | `verify-pack` log (pack digest, file and skill counts), module PostSync verify Jobs | `docs/runbooks/pack-authoring.md` 7 |
| Personas | `health.agents` lists the roster; wiki-upkeep cron still opens its PR | reviewer-seat plan RS15 gate |

Rule added to the release runbook (lesson of 2026-09-22): a policy or CRD that a config change depends on
(HealthCheckPolicy, NetworkPolicy, admission) ships in its own fleet step **before** the config change, and
its effect is verified from outside before the dependent PR merges. On the demo spoke this is what keeps
the public website up during a soak.

Acceptance G2 -> Phase 3: the candidate promoted to `versions.yaml` in roster order with the tenant-a
evidence in the promotion PR body (`pins: <chart> <old> -> <new> (canary soaked <n>h)`); the `canary` tenant
received the release last, as an ordinary spoke, with no override left in `spokes/canary/`.

### 3.3 Phase 3: remove the canary tenant from the hub lists — gate G3 "go phase 3"

Prerequisites: an earlier fleet change merged (hub Planka URL no longer the canary Planka); RS14/RS15 verified on
tenant-a (or explicitly abandoned on the canary, section 4); no open runner brief or review on
`canary-content`.

One `hub/**` PR (human reviewer) titled `hub: remove the canary tenant (consolidation Phase 3)` whose body
carries every token the `no-silent-deletions` job demands (`README.md` CI paragraph; `ci/no_silent_deletions.py`):

| `hub/values.yaml` section (lines on 225c14e) | Edit | Token |
|---|---|---|
| `controlApi.tenants` 103-107 | delete the `canary` item | `[remove:controlApi.tenants.canary]` |
| `controlApi.sweep.tenants` 222 | delete `canary`; comments 219, 223, 225 reworded to "the canary spoke (tenant-a)" | none (unwatched) |
| `runners.tenantContentRepos.canary` 262-267 | delete the list entry and the C60 comment (tenant-a carries the list form since 1.4) | none |
| `keycloak.realmBootstrap.hubRealm.clients[pulse]` 333-335 | replace the canary redirect and origin by the tenant-a Pulse hostname (or drop: "per-tenant Pulse hostnames are added by the Control API") | none |
| `keycloak.realmBootstrap.tenantRealms[canary]` 368-423 | delete the realm entry (the realm object itself is removed in Phase 4) | `[remove:keycloak.realmBootstrap.tenantRealms.canary]` |
| `governedGateway.tenants.canary` 678-691 | delete; comment 763 reworded | `[remove:governedGateway.tenants.canary]` |
| `mcp.servers.<s>.tenants` 781, 802, 819, 833, 851, 868, 888, 903, 912, 920 | delete `canary` from all ten; header comment 771 | ten tokens `[remove:mcp.servers.<s>.tenants.canary]` for planka, outlook, serpapi, cloudflare, crm, ms-teams, sharepoint, mercury, fireflies, aws |

Effects: the Control API forgets the tenant (its audit and requests rows stay in the database); the governed
gateway refuses the canary token; the MCP servers drop the canary credential files (`int--*--canary--*`
placeholders become orphans, removed in Phase 4); the ExternalSecrets in `spoke-canary` keep syncing until
the namespace goes (they read Secret Manager directly). The tenant's gateway keeps running but can no longer
call tools: **the canary spoke is inert after Phase 3**, which is the intended state for the backup window.

Also in Phase 3: archive the canary Planka board `Spoke project workflow v1 [MOVED 2026-09-22]` (Planka
board archive by the `axle-admin` user; the hub board is the live copy); `hub/agents-values.yaml` canary row
removed from the MEMORY seed table; a status note entry.

Acceptance G3 -> Phase 4: `GET /api/tenants` no longer lists `canary`; governed-gateway audit shows no
`tenant: canary` rows after the sync; hub personas' `ENVIRONMENT.md` renders without the canary; tenant-a
telemetry unchanged.

### 3.4 Phase 4: decommission with a backup first — gate G4 "go phase 4" (Casey approves each deletion)

Order matters; each row is one PR or one recorded human step.

| # | Step | Who | Detail |
|---|---|---|---|
| 4.1 | Final state backup | coordinator seat (break-glass record) | sidecar `POST /backup/run` on the canary gateway (the release-4 drill path, status log 19:05) -> `example-project-b-canary-backups/state-<ts>.tar.gz` + manifest; last `export-state.sh canary --source axle` snapshot |
| 4.2 | Module uninstall with retention | fleet PR (routine) | every entry in `spokes/canary/modules.yaml`: `state: uninstall`, `retainDataUntil: 2026-12-22` (90 days, the backup lifecycle); the uninstall path takes the final pre-uninstall database backup into the canary backups bucket (guide 8: "Uninstall") for planka, twenty, mattermost, open-webui, rag-api, akaunting (MySQL), docs and site (bucket-only) |
| 4.3 | Bucket snapshot into the Tenant A backups bucket | coordinator seat | `gcloud storage rsync -r gs://example-project-b-canary-<b> gs://example-project-b-tenant-a-backups/legacy-canary/<ts>/<b>/` for **backups** (state archives, module dumps from 4.2: the persona memory of the canary), **docs** (12.1 MB: `website/src/release/site-v20260922-2cefdf8c/` is the museum copy of the canary website, `documents/wiki/`), **audit** (151 KB: the tenant audit trail must outlive the tenant), **datasets** and **dashboards** (small; complete the picture). Skip **filemanager** (empty). Record object counts in the status note |
| 4.4 | Remove the spoke from the fleet, in **one** PR | fleet PR (`bootstrap/**`, human) | delete `spokes/canary/` (four files), the bootstrap `tenants[canary]` entry and `roster.yaml` `order` item `canary`, title/body with `[remove:order.canary]` and `[remove:modules.*]` for the eight module entries (deleted file = removal). The ApplicationSet prunes `spoke-canary` and the module Applications; PVCs are retained (no cascade to tenant volumes); the AppProject goes with the bootstrap entry. Then `kubectl delete pvc -n spoke-canary --all` and the namespace, recorded as break-glass |
| 4.5 | Terraform | Casey (needs-apply) | `tenant_slugs` without `canary` in the real tfvars: destroys GSA `tenant-canary@`, WI bindings, the six buckets and their KMS key, Secret Manager IAM, certificate `axle-edge-tenant-canary`, the three DNS records. Check the plan for bucket `force_destroy`; the buckets must be empty or the apply fails (run 4.3 first, then empty them). If `tenant_planka_personas` or `site_custom_domains` name `canary`, drop those keys in the same plan |
| 4.6 | Secrets | Casey or coordinator (break-glass) | 35 entries: **disable** all versions first (`gcloud secrets versions disable`), destroy after 30 days. Never printed |
| 4.7 | LiteLLM | coordinator | delete virtual keys alias `tenant-canary` and `tenant-canary-chat` through the proxy admin API; spend rows stay for reporting (`tenant:canary` tag) |
| 4.8 | Keycloak | Casey or coordinator (break-glass) | delete realm `client-canary` in the admin console (the realm-bootstrap Job converges, it never deletes); `platform--keycloak--CANARY_ADMIN_TEMP_PASSWORD` goes with 4.6 |
| 4.9 | Repository | Casey (org admin) | archive `your-org/content-repo` (read-only) after `site-module.md` 2.3 and `pulse-tenant-content.md` point at `tenant-a-content` (done in 1.10) and the last open PR is closed |
| 4.10 | Docs | coordinator | fleet `docs/migration/README.md` section 2 note; status note; guide appendix; `hub/values.yaml` comments 219-225, 763, 771 already reworded in Phase 3 |

Acceptance G4 -> done: `kubectl get ns spoke-canary` NotFound; `gcloud storage ls gs://example-project-b-canary-*`
fails for all six; Secret Manager lists 0 entries with `canary`; `gcloud certificate-manager certificates list`
and `gcloud dns record-sets list` show no `canary`; `terraform plan` clean; `tenant-a-backups/legacy-canary/<ts>/`
holds the five snapshots with object counts matching the source; `canary-content` archived; tenant-a
telemetry `ok`; `test-spoke.sh tenant-a` green.

### 3.5 Phase table

| Phase | Scope | Gate (Casey) | Acceptance | Cards / estimate |
|---|---|---|---|---|
| **1 Switch the role** | roster key and order; pin pattern in `spokes/tenant-a`; sweep, fast path, runner repos, dataset producer; hub seed table; guide, ADR-007, runbooks, fleet README, casey-actions, product wiki, spoke wiki | G1 "go phase 1" (docs PRs may merge earlier) | section 3.1 | 6 fleet/axle cards + 3 docs cards (done): 45-225 USD |
| **2 One canary-first release on tenant-a** | reviewer-seat train retargeted (or the next release), 60-minute soak with the edge backend check, promotion in roster order | G2 "go phase 2" | section 3.2 | 2 cards: 10-50 USD |
| **3 Remove the canary from the hub lists** | one `hub/**` PR with 13 removal tokens; board archive; seed table | G3 "go phase 3" after #255 merged and RS14/RS15 settled | section 3.3 | 2 cards: 10-50 USD |
| **4 Decommission with a backup first** | state backup, module uninstall with retention, bucket snapshot, one fleet PR (spoke dir + bootstrap + roster), Terraform, secrets, LiteLLM, realm, repo archive, docs | G4 "go phase 4", then Casey approves each deletion | section 3.4 | 4 cards + Casey's Terraform/secrets/realm/archive steps: 20-100 USD, ~45 min of Casey |
| Total | | four gates | | 17 cards, 85-425 USD (cap 1.5 x: 640 USD); ~1 h Casey |

## 4. How an earlier fleet change and RS14 map onto the phases

**Combined roster/bootstrap fleet PR (open, red).** It combines Phase 1.1 (roster) with Phase 4.4 (bootstrap tenant removal) and
one sixth of Phase 3 (Control API tenant), while leaving `spokes/canary/` in place. It is red for two
structural reasons: `fleet structure` requires the `canary` directory to be in the roster and the bootstrap
tenants (`ci.yml` 115-125), and `no-silent-deletions` needs `[remove:controlApi.tenants.canary]` and
`[remove:order.canary]` in the PR text. Making it green means deleting `spokes/canary/` in the same PR,
which is Phase 4 without a backup and with the governed gateway, MCP servers and realm still naming a tenant
that no longer exists. **Recommendation: close it with a comment pointing at this plan and open the
Phase 1 PR fresh** (roster `canary: tenant-a`, tenant-a first, canary last in `order`; bootstrap
descriptions only). The alternative, reducing it to Phase 1 by force-pushing Carlos's branch, saves nothing
and loses the audit trail of what the runner proposed; Carlos should receive the decision ("phase it") on the
Website board where he is waiting (status log 2026-09-22 20:00).

**RS13 canary fleet PR (merged).** RS13 landed on the `canary` tenant: chart `0.0.0-dev.20260922172341`, spoke-base
0.3.0, agent-to-agent knobs. Nothing to undo: it soaks there until Phase 2 promotes the chart and Phase 4
removes the tenant. Its **retarget** is the Phase 2 candidate (section 3.2): the same knobs in
`spokes/tenant-a/values.yaml`, with the allow list carrying tenant-a's own persona ids, and the triad
templates arriving through `tenant-tenant-a` 0.2.0 recomposed on spoke-base 0.3.0 (agent-packs), not by
pinning spoke-base directly (tenant-a composes a tenant pack; the canary did not).

**RS14 / casey-actions item 22.** Two paths; recommendation in bold.

| Path | What | For | Against |
|---|---|---|---|
| **(a) Finish RS14/RS15 on the canary now, then repeat on tenant-a in Phase 2** | item 22 as written (two `persona` requests on tenant `canary`, Carlos approves), RS15 verification; Phase 2 repeats the two requests on tenant-a | #264 is already live; a 60-minute soak of spoke-base 0.3.0 with three seats on a spoke with no public website is the cheapest place to find a defect; Phase 2 then has a known-good baseline | two small `persona` requests run twice |
| (b) Skip the canary, do RS14 only on tenant-a | item 22 rewritten for tenant `tenant-a` | one run | RS14 then waits for the tenant-pack recompose (agent-packs PR + Cloud Build) and the first reviewer-seat soak happens next to the public demo site |

Item 20 (merge agent-packs #39) is done (merged 2026-09-22 18:35 UTC); item 21 (agent-packs branch protection)
is unrelated to the consolidation and stays. The casey-actions PR opened with this plan records the retarget
note under items 20-22 and adds the four gates as one new item.

## 5. Risks

| Risk | Mitigation |
|---|---|
| The public demo website (`www.tenant-a.com`, first custom domain) is visible during soaks; a bad chart or policy change takes it down for up to the soak window | Accepted by the decision. Edge backend health in the soak check (3.2); "policy before config" as its own fleet step; rollback is the revert PR; the `site-prod` Deployment is a separate module Application, so a spoke-chart candidate does not rebuild the site. If a soak must not touch the site, pin the `site` module entry's `version` to stable for that release |
| Pack-versus-spoke-base soak difference: the canary pinned `spoke-base` directly, tenant-a composes `tenant-tenant-a`; a spoke-base change now needs a tenant-pack recompose before it can soak, and a defect in the composition layer is found on the demo tenant | Each spoke-base release is followed by `tenant-tenant-a` x.y.z (Cloud Build, signed) as the canary artefact; that is also what the six customer packs will do, so the soak becomes more representative, not less. `verify-pack` stays on |
| Test fixtures keep `canary` as a slug (fleet `ci/tests`, axle chart and control-api tests); a reader infers the tenant still exists | Leave them: the word is the role. ADR-007 says so in one line |
| Runner content-repo mapping: `runners.tenantContentRepos.tenant-a` already exists in the **string** form; the canary's **list** form (C60 widened paths) must replace it, or wiki and site runner briefs on tenant-a keep the narrower default paths | Phase 1.4 edits the tenant-a entry to the list form in the same PR that adds the sweep tenant |
| Tenant A's Teams channel and `TENANT_MSTEAMS_*` secrets are in the template now; a new spoke provisioned from it inherits Teams unless reset | Guide section 7 reset list (Phase 1.8); `provision-spoke.sh` already rewrites `tenant`, `budgets`, channels and `secrets.extra` from the inventory (header lines 8-20) |
| Bootstrap tenant removal before the directory removal deletes the AppProject under a live Application (what #263 would do) | Phase 4.4 removes the three together, after the backup |
| MCP server porting loses its smoke tenant: the canary was in all ten `mcp.servers.*.tenants` lists with placeholder credentials; tenant-a is in three | Add tenant-a to a server's list **when porting that server**, with real or placeholder `int--<server>--tenant-a--*` entries (runbook `mcp-server-porting.md` 3 step 9), not wholesale in Phase 3 |
| Terraform destroy of non-empty buckets fails, or `force_destroy` deletes data before the snapshot is verified | 4.3 before 4.5; verify object counts; empty the buckets by hand after the count matches |
| Something still reads the canary Planka (`int--planka--hub--URL`) or the canary Pulse redirect on the hub realm | #255 first; hub-realm `pulse` client edited in Phase 3 |
| Canary-only knowledge in the canary personas' memory (facts filed in MemPalace "wing canary") | 4.1 and 4.3 keep the state archive; nothing in it is tenant business content |
| The reviewer-seat train (#264) is mid-soak on the canary while Phase 1 demotes the tenant to "ordinary spoke" | Phase 1 changes no pin on the canary; the override stays until Phase 2 promotes it |

## 6. Cost

**Development** (measured card costs, `docs/prd/reviewer-seat-prd.md` cost section: 5 to 25 USD per card):
17 cards, 85 to 425 USD, cap 1.5 x = 640 USD; three of them (this plan's documentation PRs) are already
spent. Casey: four one-word gates plus the Phase 4 Terraform apply, secret disable, realm delete and repo
archive, about one hour in total.

**Run cost removed** (GKE Autopilot list prices us-central1, general-purpose: 0.0445 USD per vCPU-hour,
0.0049225 USD per GiB-hour; verify against the billing export before quoting):

| Item | Measured 2026-09-22 | Estimate |
|---|---|---|
| `spoke-canary` pods | 14 running pods, 2.85 vCPU and 11.1 GiB requested; Autopilot bills at least 0.25 vCPU per pod (3.5 vCPU) | ~115 USD/month CPU + ~40 USD/month memory = **~150 USD/month** |
| PVCs | 6 volumes, 39 GiB `standard-rwo` | ~4 USD/month |
| Buckets | 13.7 MB across six buckets | < 1 USD/month |
| Cloud SQL databases (`planka_canary`, `twenty_canary`, mattermost, open-webui, `canary_rag`; `akaunting_canary` on MySQL) | shared instances `axle-pg`, `axle-mysql` | 0 (instances stay); a few GB of storage |
| Certificate, DNS records, GSA, secrets | 35 secret versions | ~2 USD/month (Secret Manager active versions) |
| LLM spend on the canary key (`max_budget` 180 USD / 30 d) | soak traffic, sweeps, reviewer turns | **moved**, not removed: the same soak load runs on the tenant-a key |
| **Net** | | **about 130 to 160 USD/month removed**, on the order of the site plan's per-Ghost-pod figures (`docs/plan/site-module-plan.md` 6.1) |

## 7. Acceptance checks per phase

Collected from sections 3.1-3.4 for the status note that closes each phase:

| Phase | Checks |
|---|---|
| 1 | fleet CI green; `roster.yaml` `canary: tenant-a`; `provision-spoke.sh` dry run names tenant-a as reference; `GET /api/tenants/tenant-a/projects` 200 after the first sweep; `runners.tenantContentRepos.tenant-a` list form; guide, ADR-007, runbooks, README, casey-actions, product wiki, spoke wiki merged; the `canary` tenant unchanged and Synced/Healthy |
| 2 | one promotion PR with tenant-a evidence (Argo, telemetry, apex and `www.tenant-a.com` 200, Teams 401, `test-spoke.sh` report, verify-pack) merged in roster order; no override left in `spokes/canary/` |
| 3 | `hub/**` PR merged with 13 tokens; `GET /api/tenants` without `canary`; governed-gateway audit silent for `canary`; board archived; tenant-a telemetry unchanged |
| 4 | namespace, Applications, PVCs gone; six buckets, 35 secrets, GSA, certificate, DNS, realm, LiteLLM keys gone; Terraform plan clean; `tenant-a-backups/legacy-canary/<ts>/` complete with counts; `canary-content` archived; tenant-a green |

## 8. Open questions for Casey

1. **`www.canary.axle.example.com` as a museum piece?** Keeping the release online needs the whole tenant
   (certificate, DNS, namespace, docs bucket), which contradicts the decision. **Recommendation: drop it;
   the museum copy is the built release tree `website/src/release/site-v20260922-2cefdf8c/` snapshotted into
   the Tenant A backups bucket in 4.3** (and the `canary-content` repository stays readable, archived).
2. **Who approves Phase 4?** ADR-006 (4) puts "cutover, decommission, data deletion, DNS" with Casey as
   approver and applier. **Recommendation: Casey says "go phase 4" once; the coordinator seat runs 4.1-4.4
   and 4.7 with break-glass records; Casey runs 4.5 (Terraform), 4.6 (secret disable), 4.8 (realm) and 4.9
   (archive) from the one-line commands in casey-actions**, or delegates 4.6 and 4.8 to the coordinator by
   name.
3. **RS14 path (a) or (b)** (section 4). Recommendation: (a).
4. **Provisioning template**: the roster's canary (`spokes/tenant-a/`, zero code, reset list in the guide)
   as recommended, or an additional generic template under axle `docs/templates/spoke/` (like
   `docs/templates/spoke-wiki`) that `provision-spoke.sh --reference` could point at (one later card)?
5. **Retention for the canary data**: 90 days (`retainDataUntil: 2026-12-22`, matching the backup bucket
   lifecycle) or shorter, given that nothing in it is customer data?
6. **MCP smoke tenant**: add tenant-a to the seven server lists where the canary held placeholders only
   when a server is ported (recommended), or wholesale in Phase 3?
7. **Timing of Phase 1 relative to the Brightwire cutover** (Track A, handed to the hub agents 2026-09-22
   19:00 UTC): Phase 1 touches `roster.yaml` and `hub/values.yaml`; recommend landing it before the cutover
   day or the day after, not on it.

## 9. Documentation updates opened with this plan

| Repo | Change | State |
|---|---|---|
| axle | this plan; `docs/adr/ADR-007-demo-spoke-is-the-canary.md`; ADR-006 amendment line; `docs/operations/fleet-operations-guide.md` 7, 8, 9; runbooks `pack-authoring.md`, `chart-publishing.md`, `spoke-wiki.md`, `site-module.md`, `mcp-server-porting.md`; `tools/migrate/README.md`, `tools/migrate/provision-spoke.sh` comment | PR, CI, not merged (coordinator lands) |
| your-org-fleet | `README.md`; `docs/migration/casey-actions.md` (new consolidation item, retarget note on 20-22) | PR, CI, not merged |
| axle-docs | `wiki/hub-and-spokes.md`, `modules.md`, `migration-and-onboarding.md`, `personas-and-packs.md`, `overview.md`, `whats-new.md` | PR for the reviewer path |
| tenant-a-content | `wiki/index.md`, `people.md`, `what-changed.md` | merged (tenant content, dev only) |

No fleet value, Terraform file, cluster object, DNS record or secret was changed by the planning session.
