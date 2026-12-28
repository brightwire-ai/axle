# Generic canary spoke: implementation plan

| Field | Value |
|---|---|
| Status | **superseded 2026-11-04 by ADR-016** (canary = `tenant-c`); was locked 2026-10-21: Casey accepted CN-D1 to CN-D7 as recommended ("proceed with recommended next steps") |
| Author | Hub admin seat (Claude Code), 2026-10-21 |
| Reviewer(s) | reviewer persona (routine `docs/**`); Casey marks ready |
| PRD | none: platform operations change; ADR-012 supersedes ADR-007 decisions 1, 2, 4 and 5 |
| Date | 2026-10-21 |
| Cost estimate | dev: ~150-250 USD LLM, ~25 runner hours, ~3 Casey hours · run: canary ~85-95 USD/month always-on (today ~160) (section 7) |

## 1. Summary

The fleet canary role (ADR-007) moves off the `tenant-a` spoke onto a new, generic tenant provisioned from
scratch on the managed-service cluster. The Tenant A brand, its Microsoft tenant and its new Azure subscription
are reserved for the standing Azure Tenant A deployment (Azure canary, demo and EC-rehearsal target). The new
canary runs every module and both channels that managed-service tenants use, on right-sized requests, so it covers
more release paths than today for less money. `tenant-a` on GKE is hibernated with its data intact until the Azure
program's rehearsal (card U17b) has copied it, then decommissioned with the same steps as the 2026-10-07 `canary`
decommission.

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Canary role | `roster.yaml` `canary: tenant-a`, first in `order`, `soakMinutes: 60` | `your-org/fleet-repo:roster.yaml` |
| ADR | "There is no separate canary tenant"; the demo spoke is the canary; a separate canary was a rejected alternative | `ADR-007` decisions 1-5, alternatives |
| Pods (2026-10-21) | 15 pods, 3.53 vCPU / 12.0 GiB requested; use ~0.2 vCPU / 2.8 GiB | `kubectl get pods,top -n spoke-tenant-a` |
| Biggest requests | gateway pod 1.16 vCPU / 6.7 GiB (gateway container 1 vCPU / 6 GiB, uses ~0.9 GiB); `site-build-dev` + `site-build-prod` 1 vCPU / 2 GiB idle; 3 `site-preview-*` Deployments 23 days old | same |
| Modules | planka, mattermost, open-webui, rag-api, site | `your-org-fleet:spokes/tenant-a/modules.yaml` |
| Modules other spokes run that the canary does not | twenty (brightwire, tenant-c, tenant-d), akaunting (brightwire, tenant-c, tenant-d, tenant-f), docs (same four), documenso (brightwire) | `your-org-fleet:spokes/*/modules.yaml` |
| Channel | Teams only (pack `supported: [msteams]`); the Mattermost module runs with no channel binding. Mattermost is the channel on brightwire, tenant-b, tenant-e, tenant-f | `agent-packs:tenants/tenant-a/pack.yaml`; `your-org-fleet:spokes/*/values.yaml` |
| Gateway size elsewhere | tenant-c runs the same gateway at 500m / 2 GiB | `kubectl get deploy gateway -n spoke-tenant-c` |
| LLM spend | ~34 USD per 30 days on the tenant key; budget 500 | Axle MCP `fleet_spend` |
| Tenant in core | `services/control-api/src/lessons.js` hard-codes `CANARY_PIN = { pack: 'tenants/tenant-a', pinPath: 'spokes/tenant-a/values.yaml' }` | `brightwire-ai/axle:services/control-api/src/lessons.js:40` |
| Hibernation | No chart or Control API park state. Levers: `gateway.replicas: 0` and module `enabled: false` (data kept) | `docs/operations/fleet-operations-guide.md` sections 7-8; `platform-improvement-backlog.md` C6 |
| Azure program | Rehearsal U17b runs the EC runbook against a copy of GKE `tenant-a`; "nothing here deletes it"; depends on U17 and A12 (~14 weeks) | `your-org-fleet` a pull request `docs/migration/tenant-a-azure-rehearsal.md`; board "Tenant D Azure enterprise deployment" |

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| Q1 | Can the slug `canary` be reused? | Simplest name | Technically yes, but four leftovers attach to it: the `tenant-canary` KMS key name (KMS names are never deleted; `prevent_destroy`), the retention-locked `canary` audit bucket (until ~2027-10), the Control API row that reactivates with its old audit/spend history (`tenants.js` 102-112), and LiteLLM spend tagged `tenant:canary`. `canary` is also the reserved pack-pin target meaning "the roster canary" (`requests.js`, `fleet.js`) | answered: use a new slug (CN-D1) |
| Q2 | Rename in place or provision fresh? | Rename touches namespace, buckets, Secret Manager prefix, realm, Terraform, hostnames, keys, Planka, pack, content repo | A rename is a re-provision, and it would destroy the copy the Azure rehearsal needs | answered: fresh (CN-D1) |
| Q3 | Does `provision-spoke.sh` work for a tenant with no legacy inventory? | It is the documented path | No: it dies without `inventory.json` and derives modules from the inventory. Use `--reference tenant-a` plus a stub inventory listing the module set, then reset the keys guide section 7 lists | answered |
| Q4 | When can `tenant-a` go? | Cost while two spokes run | Only after U17b (copy + rollback drill) is Done. Hibernated, it costs storage only | answered: hibernate, then retire (CN-D5) |
| Q5 | Does a GKE canary still need Teams? | Tenant A's Teams bot moves to Azure | Yes: tenant-c (and EC until its cutover) run Teams on GKE images. A second bot registration in the same Microsoft tenant is one Casey step | answered (CN-D4) |

### 3.2 What was read

- `ADR-007`; `docs/plan/canary-consolidation-plan.md` (phases, gotchas, reverse checklist); `docs/runbooks/tenant-migration.md`; `tools/migrate/provision-spoke.sh`; `docs/operations/fleet-operations-guide.md` sections 3-9; `terraform/gcp/modules/{kms,storage,identities,edge}`.
- `your-org-fleet:roster.yaml`, `bootstrap/values/axle-argocd-bootstrap.yaml`, `hub/values.yaml` (43 `tenant-a` hits), `policies/merge-classes.yaml`, `ci/tests/test_tool_grant_class.py`, `.github/workflows/ci.yml` (`structure`, `no-silent-deletions`), `spokes/*/modules.yaml`, an earlier fleet change (canary decommission diff).
- `agent-packs:tenants/tenant-a/*`, packs CI tenant regex, hub skills that say "canary".
- `tenant-a-content` and archived `canary-content` trees; `your-org-content` (3 textual Tenant A mentions, no screenshot paths).
- Live: pods, requests and usage in `spoke-tenant-a` and `spoke-example`; `tenants_get`; `fleet_spend`; Azure program board.

### 3.3 Findings that change the plan

- The canary does not soak four modules other tenants run (twenty, akaunting, docs, documenso) or the Mattermost channel four tenants use. The new canary closes that gap (section 4, unit 6).
- Half the canary's compute is two over-sized requests that every spoke shares: the 6 GiB gateway request and the always-on site build pods. Right-sizing them on the canary first, then fleet-wide, saves more than hibernation (section 7, unit 11).
- Stale `site-preview-*` Deployments are not garbage-collected (unit 11).
- `lessons.js` hard-codes the canary tenant in core: a layering-law defect that must become a roster read (unit 9).
- Nobody may delete `tenant-a` before U17b. Its fate is hibernation, not decommission, in this program's first phase (unit 10).

### 3.4 Exit

plan_ok. CN-D1 to CN-D7 accepted 2026-10-21.

## 4. Target design

- **Tenant.** New slug (recommended `fleet-canary`, display "Axle Canary"), profile standard, provisioned fresh. It is the
  `roster.yaml` `canary` and first in `order`. "Canary" stays the role name. The slug is what tenant lists, hostnames
  and keys carry.
- **Pack.** `tenant-fleet-canary` = `spoke-base` + `composes: [marketing]` (the website path), neutral persona names,
  channels `[mattermost, msteams]`. ADR-007 decision 5 stays: a spoke-base release soaks as a recomposed tenant pack.
- **Modules, always on:** gateway (+ browser, rag-mcp, sidecar), egress proxy, pulse, planka, mattermost, rag-api,
  site (dev + prod on the tenant's own subdomain, no custom domain).
- **Modules, soak on demand:** twenty, akaunting, docs, documenso, open-webui. Installed once with seed data, then
  `enabled: false` (data kept). A pin PR that changes one of them sets `enabled: true` on the canary in the same PR and
  back to false after the soak. This covers every managed-service release path without paying for idle CRM, Books and
  sign pods.
- **Requests.** Gateway container 500m / 2 GiB (the tenant-c shape that already runs in production); site build
  pods right-sized by a chart change, canary first.
- **Data.** Synthetic seed in a new `fleet-canary-content` repo: neutral brand, the generic schemas, the `weather-demo`
  dashboard and dataset scaffolding, site and wiki skeletons from `tenant-a-content`. No Tenant A, ERCOT or customer
  content. Demos, recordings and Learning Hub screenshots move to Azure Tenant A once it is standing. Until then the
  existing screenshots stay.
- **Channels.** Mattermost (spoke Threads, with the spoke Hub Agent) and Teams through a second bot registration
  ("Axle Canary") in the same Microsoft tenant as Tenant A's bot, in a test team.
- **`tenant-a` on GKE.** After the role switch: gateway `replicas: 0` and every module `enabled: false` except
  `site`, so the public website keeps serving until Azure Tenant A takes the domain. Last in `order` (fleet CI requires
  every spoke dir in the roster), sweep off. The U17b rehearsal flips `replicas` as its doc already says. After U17b is
  Done: backup, then decommission per an earlier fleet change, and the domain moves to Azure Tenant A (Casey).
- **Later.** Canary office-hours hibernation (gateway and modules to zero outside 13:00-01:00 UTC weekdays) once the
  gateway rollout queue can wake a sleeping canary for a soak. It needs that queue, not cron alone.

```mermaid
flowchart LR
  pin[candidate pin PR] --> fc[fleet-canary<br/>always-on core + on-demand module]
  fc -->|60 min soak green| roll[versions.yaml in roster order]
  roll --> bw[brightwire] --> rest[other spokes]
  ae[tenant-a GKE<br/>hibernated, site only] -. copy .-> az[Azure Tenant A rehearsal U17b]
  az -->|U17b Done| ret[retire tenant-a GKE]
```

## 5. Work breakdown

| # | Unit | Owner | Depends on | Definition of done | Spoke check | Estimate |
|---|---|---|---|---|---|---|
| 0 | Decisions CN-D1 to CN-D7 | Casey | none | Decision card in Done with answers | none: decision | 0.5 h |
| 1 | ADR-012 "the canary is a generic tenant" (supersedes ADR-007 1, 2, 4, 5); guide sections 3, 7, 9 and the canary plan closed out | hub admin seat | 0 | axle docs PR merged; ADR-007 status line points to ADR-012 | none: docs | 3 h |
| 2 | `fleet-canary-content` repo: neutral brand, schemas, weather-demo dashboard + dataset, site and wiki skeletons, publish workflow | engineering (runner) | 0 | repo exists; publish workflow green on an empty bucket target (dry run) | none until unit 6 | 4 h |
| 3 | Tenant pack `tenant-fleet-canary` (spoke-base + marketing, both channels), slug added to packs CI regex and README | engineering (runner) | 0 | pack built, signed, digest posted on the card | none until unit 6 | 4 h |
| 4 | Terraform: slug in `tenant_slugs` (KMS, buckets, GSA, WI, edge cert + DNS) | engineering opens the needs-apply PR; Casey applies | 0 | plan shows only `fleet-canary` additions; apply done | none: infra | 1 h + Casey |
| 5 | Secrets, LiteLLM keys (`tenant-fleet-canary`, `-chat`, budget 150), databases and roles; Teams bot registration + its three secrets | Casey (Control API `tokens:mint` where it covers) | 4 | `secrets_list` shows the provision summary's names; keys in `llmproxy_keys` | none: secrets | 1.5 h Casey |
| 6 | Fleet provisioning PR: `spokes/fleet-canary/*` (stub inventory, `--reference tenant-a`, guide section 7 resets), roster `order` (second for now), bootstrap tenant, hub lists (realm clients, `controlApi.tenants`, `governedGateway`, `mcp.servers.*.tenants`, `tenantContentRepos`, sweep `report`), merge class a | engineering (runner); Casey or reviewer approves `hub/**` + `bootstrap/**` | 2, 3, 4, 5 | Argo apps Synced/Healthy; `test-spoke.sh` green; on-demand modules installed, seeded, then disabled | `fleet-canary`, Mattermost and Teams: "What is on the Axle Canary board?" → lists the seed board | 6 h |
| 7 | Acceptance on both channels and every module (enable each on-demand module once) | engineering | 6 | spoke-acceptance-test report on the card | each module's own acceptance message | 3 h |
| 8 | Right-size canary requests (gateway 500m/2 GiB) | engineering | 6 | pod requests on the card ≤ section 7 target | gateway turn on Mattermost after restart | 1 h |
| 9 | Role switch: roster `canary: fleet-canary` first in `order`, `tenant-a` moved last; `test_tool_grant_class.py` CANARY path; `lessons.js` reads the canary from the roster (core fix + test); hub skills and Tenant A pack text that say "Tenant A is the canary"; first soaked release on the new canary | engineering; Casey gate G1 | 7, 1 | one candidate pin soaked 60 min on `fleet-canary` and promoted with the standard title | soak checklist (guide section 9) on `fleet-canary` | 4 h |
| 10 | Hibernate `tenant-a` GKE: modules off except `site`, gateway `replicas: 0`, sweep off, crons suspended; card linked from U17b | engineering; Casey gate G2 | 9 | pods: site only; data (PVCs, DBs, buckets) unchanged; website 200 | none: no agent; website 200 | 1 h |
| 11 | Fleet right-sizing: gateway request default, site-build requests (or build as a Job), stale `site-preview` GC; canary first, then roster order | engineering (separate card) | 9 | chart PR merged; per-spoke requests table before/after on the card | gateway turn per spoke after its pin | 6 h |
| 12 | Canary office-hours hibernation through the rollout queue (later) | engineering | 9, gateway rollout queue (GR) | a pin on a sleeping canary wakes it, soaks, sleeps again | soak on a woken canary | 8 h |
| 13 | Retire `tenant-a` GKE: backup, fleet PR `[remove:tenant-a]` (#801 pattern), Terraform, secrets, realm, keys, content repo moves to the Azure Tenant A fleet; domain to Azure | engineering + Casey gate G3 | U17b Done | Terraform state has no `tenant-a`; namespace gone; domain resolves to Azure | none: decommission | 4 h + Casey |

## 6. Verification and acceptance

- Unit 7 report: each module's acceptance on `fleet-canary`, both channels.
- Unit 9: one release promoted with `pins: <chart> <old> -> <new> (canary soaked <n>h)` where the soak ran on `fleet-canary`.
- Requests table (unit 8): `kubectl get pods -n spoke-fleet-canary` requests summed ≤ 2.6 vCPU / 7 GiB with on-demand modules off.
- `tenant-a` (unit 10): site pods only, PVC and DB list unchanged, website returns 200, U17b card links unit 10.

## 7. Cost estimate

Autopilot list, us-central1: ~32.5 USD per vCPU-month, ~3.6 USD per GiB-month (requests).

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | ~150-250 USD LLM, ~25 runner hours, ~3 Casey hours | units 1-11 | 375 USD |
| Run: new canary, always-on core | ~85-95 USD/month after unit 11 (~2.5 vCPU / 6.5 GiB); ~120 before it | measured requests of the same modules on `spoke-example` and `spoke-tenant-a` | |
| Run: on-demand module soak | ~1-2 USD per module-day enabled | twenty + worker + redis 0.45 vCPU / 1.6 GiB, akaunting 0.15 / 0.3, docs 0.13 / 0.15, documenso 0.25 / 1 | |
| Run: `tenant-a` hibernated | ~5-45 USD/month until unit 13 (site pods; the high end if site build pods cannot scale down before unit 11) | storage + site | |
| Cost removed | ~160 USD/month today → ~90-135 during the overlap → ~90 after unit 13; unit 11 also saves ~30 USD/month per 6 GiB-gateway spoke (4 spokes) | | |
| Later (unit 12) | canary ~40 USD/month at 12 h × 5 days awake | | |

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| A 2 GiB gateway hides an OOM that the 6 GiB spokes would not see, or the reverse | medium / medium | tenant-c already runs 2 GiB; unit 11 moves the fleet to the same shape, so the canary matches again |
| On-demand modules are forgotten off during their pin's soak | medium / medium | the pin PR template and `no-silent-deletions` keep module entries; reviewer checks `enabled: true` in the same PR |
| Hibernating `tenant-a` breaks the U17b export | low / high | data is untouched; U17b wakes it with the replicas flip its doc already has |
| Public tenant-a.com goes down during hibernation | low / medium | `site` stays enabled; website check in unit 10 |
| Role switch mid-release | low / medium | unit 9 starts with no candidate pins open on `tenant-a` (`git log` of `spokes/tenant-a/`) |

Open questions for a human: none. Gates G1 (switch), G2 (hibernate) and G3 (retire) each need Casey's word on the board.

## 9. Sources

- `ADR-007`: demo spoke is the canary.
- `brightwire-ai/axle:docs/plan/canary-consolidation-plan.md`: phases, reverse checklist.
- `brightwire-ai/axle:tools/migrate/provision-spoke.sh`: inventory requirement, reference spoke, writes.
- `brightwire-ai/axle:services/control-api/src/lessons.js`: hard-coded canary pin.
- `brightwire-ai/axle:services/control-api/src/tenants.js`: decommissioned rows reactivate on re-add.
- `brightwire-ai/axle:terraform/gcp/modules/kms/main.tf`, `modules/storage/main.tf`: KMS `prevent_destroy`, audit retention.
- `your-org/fleet-repo:roster.yaml`, `spokes/*/modules.yaml`, `hub/values.yaml`, `.github/workflows/ci.yml`.
- `your-org/fleet-repo#801`: canary decommission.
- `your-org/fleet-repo#1092`: Azure Tenant A rehearsal doc (unit 17b lives on the "Tenant A Azure deployment" board).
- `brightwire-ai/axle#929`: Azure enterprise deployment PRD and plan.
- `your-org/packs-repo:tenants/tenant-a/pack.yaml`.

## Implementation status

- 2026-10-21 — plan drafted after P0 research; decisions on the Planka decision card.
- 2026-10-21 — decisions accepted; ADR-012 written, ADR-007 status, fleet operations guide sections 6-9 and the canary consolidation plan updated (unit 1); units 2-4 briefed to hub engineering.
- 2026-11-04 — **superseded** by ADR-016 (Casey: Tenant C is the canary). Units 2-12 are not built; their artifacts are retired as proposed in `docs/operations/canary-spoke.md` section 6. Unit 13 (retire GKE `tenant-a`) proceeds under an earlier fleet change.
