# Azure enterprise deployment: implementation plan

| Field | Value |
|---|---|
| Status | draft v0.6 (decisions D1-D21 taken; D3 revised 2026-10-22; unit 28 vendor support channel; one board per installation) |
| Author | Claude Code admin seat (hub-admin, as Casey) |
| Reviewer(s) | reviewer (Gabriela); Casey marks the PR ready |
| PRD | `docs/prd/azure-enterprise-deployment-prd.md` |
| Date | 2026-10-20 |
| Cost estimate | dev: 8-12 engineering weeks · run: about 1,260 USD/month platform per customer (production), 760 lean, before model tokens (section 7) |

## 1. Summary

This is one of many Azure enterprise deployments to come, so the deliverable is a product: a versioned Terraform root module, a versioned fleet-repo template, an installer workflow, a conformance suite and an install runbook, released with the charts. Brightwire's demo company, Tenant A, gets the first standing install in its own Azure subscription (D3): it is the Azure canary, the proof that the product installs out of the box, the demo environment, and the dress rehearsal of the customer migration (a copy of the GKE Tenant A spoke is migrated with the customer's own runbook before the customer's turn). The GKE Tenant A spoke is replaced by a generic managed-service canary in a separate program.

Axle gains a cloud provider abstraction so the same charts, services and modules run on GKE (today) and on AKS. The
port is built on the Tenant A Azure deployment, then a hub and one spoke are installed in the
customer's Azure subscription from a fleet-repo template, with LiteLLM serving only Azure OpenAI and Foundry
deployments in that subscription and Keycloak brokering the customer's Entra tenant. The existing `tenant-d`
spoke is migrated with the tenant-migration tooling (export from GKE, import on AKS) and cut over by swapping the
Teams bot endpoint and DNS; the Brightwire-side spoke stays paused for 14 days, then is deleted. Brightwire keeps a
managed-service seat (release PRs, an opt-in outbound installation status) and nothing else.

## 2. Current state (verified)

See the PRD section 2. The facts that shape the work breakdown:

| Area | Today | Source |
|---|---|---|
| No provider abstraction | Secret Manager, GCS, Workload Identity/STS, Cloud SQL, GKE Gateway, Certificate Manager, Cloud Build events are called directly | subagent inventory over `axle` and `your-org-fleet`, 2026-10-20 (PRD 3.1 Q1) |
| Charts partly parameterised | registry, `gsaEmail`, bucket names, storage class, Gateway class, GKE CRD `apiVersion`, DB host are values; the ESO provider block, the identity token flow, the certmap annotation and the GCS endpoints are not | `axle:charts/axle-spoke/values.yaml`, `charts/axle-hub/values.yaml`, `charts/axle-platform/values.yaml` |
| Admission portable | ValidatingAdmissionPolicies (digest pin, no SA token, RBAC, ExternalSecret prefix, limits, host access) are native and provider-neutral | `axle:charts/axle-platform/templates/admission/` |
| Migration tooling | export side uses gcloud/kubectl against GKE; import side is a digest-pinned Job next to the gateway, module restore hooks read `gs://` objects | `axle:tools/migrate/`, `axle:docs/runbooks/tenant-migration.md` |
| Hub channel | hub pack requires Mattermost; Control API relay is Mattermost-only; Teams notices exist for spokes (`tenants_announce`, hub-notice directive) | `agent-packs:hub/pack.yaml`, memory `spoke-hub-agent-2026-10-19-ha10` |
| Customer Entra | Graph app (12 app roles), Teams bot, Twenty Microsoft sign-in app and the realm broker app already exist in the customer's tenant | `your-org-fleet:spokes/tenant-d/{values,modules,teams-app}.yaml`, Planka board "Tenant D Microsoft SSO" |

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| Q1 | Which couplings, in what order? | Sizes the port and orders the lanes | Ten families, hardest first (PRD 3.1 Q1); secrets and identity first because every other unit needs a credential; storage next (largest); edge and DB can run in parallel | answered |
| Q2 | Can LiteLLM use workload identity for Azure OpenAI and Foundry? | Decides whether model keys live in Key Vault | `azure/`: yes by source (`DefaultAzureCredential` chain); `azure_ai/`: unverified | answered; smoke test unit 2 |
| Q3 | Does Key Vault enforce a tenant boundary like IAM `startsWith`? | Shapes the secrets model | No; vault-per-tenant (PRD D6) | answered |
| Q4 | Which Foundry deployment type keeps data in the US? | Model config | Data Zone Standard (US); Global may process anywhere | answered (Microsoft deployment-types page) |
| Q5 | What does the spoke move? | Migration inventory | State PVC (workspace, memory, MemPalace, overlay), Planka/Twenty/Open WebUI/RAG/Books databases, docs/dashboards/datasets buckets (website source included), Keycloak realm users, `int--*` integration secrets, LiteLLM keys (re-minted), crons (re-authored), Teams bot endpoint | answered (`your-org-fleet:docs/migration/tenant-d-data-import.md`, cutover doc) |
| Q6 | Where is the port built and rehearsed? | Canary and rehearsal before the customer | Casey 2026-10-22: Brightwire has no Azure tenant of its own; the Tenant A demo company's Microsoft tenant has a pay-as-you-go Azure subscription paid by Brightwire; Axle is installed there and stays as the Azure canary, demo and rehearsal environment (D3) | answered (Casey) |

### 3.2 What was read

PRD section 3.2, plus `axle:tools/migrate/*.sh` (export/import contract), `your-org-fleet:docs/migration/{cutover,inventory,data-import}-tenant-d.md` (what moved last time and how), `axle:docs/runbooks/argocd-bootstrap.md` (bootstrap order reused for Azure).

### 3.3 Findings that change the plan

- The port is the critical path; the customer deployment cannot start before units 3-6 land. Section 5 orders lanes accordingly.
- Key Vault naming forces a mapping layer; the ExternalSecret prefix admission policy and `mint-tenant-secrets.sh` change with it (unit 3).
- `azure_ai/` keyless auth is unverified; unit 2 smoke-tests it in the first week so unit 12 can choose key or identity.
- Embeddings change forces re-indexing and an eval gate (unit 12b) before the customer's RAG is cut over.
- The hub on Teams needs pack, Control API and comms-skill work (unit 14); it is tested on Azure Tenant A before the customer hub.

### 3.4 Exit

plan_ok. Decisions D1-D21 taken by Casey on 2026-10-21 (PRD section 6).

## 4. Target design

```mermaid
flowchart LR
  subgraph Customer Azure subscription
    subgraph AKS cluster
      argocd[Argo CD]
      platform[platform: Keycloak, Control API, LiteLLM, governed gateway, MCP servers, mail]
      hub[hub: gateway (main, engineering, reviewer, reliability), Planka, Pulse hub, mcp-axle]
      spoke[spoke-<slug>: gateway + sidecar, Pulse, modules (boards, CRM, books, docs, RAG, site)]
      runners[runners]
    end
    kv[Key Vaults: platform, admin, tenant-<slug>]
    pg[(Postgres Flexible Server)]
    mysql[(MySQL Flexible Server)]
    blob[(Storage account: tenant + hub containers)]
    acr[(ACR: mirrored releases + customer images)]
    foundry[Azure OpenAI + Foundry deployments]
    dns[Azure DNS zone + AGC edge + cert-manager]
  end
  entra[Customer Entra tenant: users, Graph app, Teams bot, broker app]
  gh[Customer GitHub org: fleet repo, app repos]
  bw[Brightwire: signed releases on the distribution registry; MSP GitHub App; opt-in installation status from the customer hub]
  argocd --> gh
  acr --> bw
  platform --> kv
  platform --> pg
  platform --> foundry
  spoke --> blob
  spoke --> entra
  hub --> entra
  dns --> platform
```

Provider abstraction (unit 3-6): a chart value `platform.cloud.provider: gcp | azure` plus per-provider blocks
(`platform.cloud.gcp.*` = today's keys, `platform.cloud.azure.{tenantId, keyVaults, storageAccount, workloadIdentity}`).
Services read `AXLE_CLOUD_PROVIDER` and load `lib/cloud/{gcp,azure}` implementations of four interfaces: `secrets`
(get, put version, list), `objects` (get, put, list, delete, signed URL, resumable put), `identity` (token for scope),
`events` (release build events). Python services (rag-api, rag-indexer) get the same four in a shared package. Module
hook scripts call the `module-tools` image, which gains `axle-objects` and `axle-secret` CLI wrappers over the same
interfaces, so `backup.sh`/`restore.sh` lose their `gcloud`/`gs://` lines.

Secrets naming on Azure: logical name `tenant--<slug>--TENANT_MSTEAMS_APP_ID` maps to vault `kv-<prefix>-t-<slug>` secret
`TENANT-MSTEAMS-APP-ID` (underscore to dash, case kept); `platform--<component>--NAME` maps to the platform vault with
secret `<component>--NAME` converted the same way. The mapping is a pure function in `lib/cloud/azure/names.js` with
tests; ESO `remoteRef.key` is rendered through the same function in the charts; the admission prefix policy checks the
logical prefix in an annotation the chart renders alongside.

Edge: `gatewayClassName: azure-alb-external`, no certmap; cert-manager `ClusterIssuer` (Let's Encrypt, DNS-01 against
the Azure DNS zone with workload identity) and one `Certificate` per hostname rendered by the charts when
`provider: azure`; GKE-only CRDs rendered only when `provider: gcp`.

LLM: fleet `llm/models.yaml` for the customer carries `azure/<deployment>` entries (`api_base` per Foundry resource,
`api_version`, keyless via `enable_azure_ad_token_refresh` or `api_key: os.environ/...` from Key Vault) and
`azure_ai/<model>` entries for Claude and Cohere rerank; role aliases from the model-matrix plan (`default`, `leaf`,
`planner`, `coder`, `reviewer`, `judge`, `compactor`, `embed`, `rerank`, `vision`, `transcribe`) map to Azure deployments so
packs do not change. rag-api gets `EMBED_DIMS` and a rerank provider switch.

Identity: Keycloak hub realm brokers Entra (hub admins = Entra group → `hub-admins`), tenant realm brokers Entra with
the dedicated app; `sso-only` on both realms. Casey's Claude Code reaches the customer hub through that hub's own
`mcp-axle` with the Entra-brokered sign-in.

Product shape for N customers (D19, D20): the `axle` repo ships `terraform/azure/` (modules + one `envs/_template`), a release workflow that tags `axle-fleet-template@<version>` from a template directory, and `tools/conformance/` (the `axle-conformance` CLI run by the installer and by the per-release ephemeral install test in the Tenant A subscription). A customer is: one subscription, one `envs/<customer>` directory holding only `terraform.tfvars` and `backend.hcl` (git-ignored in `axle`, or kept in the customer's own infra repo), one fleet repo created from the template, and the Entra objects Terraform `azuread` creates from that tfvars. Human steps per customer: create the subscription and grant the Terraform identity, delegate a DNS subdomain, admin-consent the app registrations, accept Marketplace offers, request model quota. Everything else is `terraform apply` and the `install` workflow.

Cross-installation coordination (unit 28): one installation is one hub (ADR-001, ADR-003); hubs never talk to each other through agent chat. The vendor relationship runs through GitHub (code, docs, issues) and an opt-in installation status the customer hub sends outbound (release and conformance results, no names; PRD D15 as amended 2026-10-24); Brightwire has no Control API access to a customer hub. Product issues from any customer hub are GitHub issues on `axle` or `agent-packs`, filed by the hub's chief of staff through a governed issues-only tool or by the human admin, redacted of tenant data; Brightwire's hub turns them into cards, fixes ship as releases, the MSP release PR carries the issue reference, the customer hub adopts and closes. Deeper support is a time-boxed hub-admin account the customer grants. Boards: one product board (lanes A and B) and one board per installation (Tenant A, then each customer), the latter being the customer-side view and the template for future customers.

Hub on Teams: hub pack `channels.supported: [mattermost, msteams]`, `required: []`; fleet `hub/agents-values.yaml` enables
`msteams` with a hub bot registration; Control API hub-conversation relay posts the spoke reply to the originating
Teams thread (reusing the HA08/HA10 notice path); `mattermost-comms` skill replaced by a `teams-comms` skill variant on
the hub; `hubMattermost`, hub chat and hub Open WebUI disabled in the fleet template.

## 5. Work breakdown

Lanes: **A** platform port (axle core), **B** Terraform and Azure Tenant A (Casey applies), **C** customer deployment and
migration (after A and B). Units in A are ordered by the coupling ranking; A1-A4 are the critical path.

| # | Unit | Owner | Depends on | Definition of done | Estimate |
|---|---|---|---|---|---|
| 1 | Decisions D1-D18 recorded on the Planka decision card; Foundry quota and Marketplace (Claude) requests filed; modified abuse monitoring application filed; Tenant A Azure subscription: budget alert and the Terraform identity | Casey + this seat | — | card shows every decision; requests have ticket ids | 4 h + lead time |
| 2 | Spike: LiteLLM on AKS reaching Azure OpenAI and a Claude Foundry deployment keylessly (workload identity) and by key; result recorded in the PRD Q3 | this seat (Azure Tenant A) | 1, B1 (AKS) | probe `ok: true` for one `azure/` and one `azure_ai/` alias; auth mode decided | 1 day |
| 3 (A1) | Secrets provider: `lib/cloud` interface + `gcp` (today's code moved) + `azure` (Key Vault SDK) in control-api; ESO store templates per provider; name mapping function + tests; admission prefix policy on the logical prefix; `mint-tenant-secrets.sh` and `secrets-copy.sh` per provider | this seat (design + control-api), runner (scripts) | 1 | dual-provider render test; control-api unit tests on both providers; provisioning a tenant on Azure Tenant A creates its vault and secrets | 5 days |
| 4 (A2) | Identity provider: SA annotations/pod labels per provider in hub, spoke, bootstrap and module charts; `identity.token(scope)` in sidecar, pulse, control-api; module hooks lose metadata-server calls; `sidecar.identity.azure.clientId` values | this seat (sidecar/pulse/control-api), runner (charts) | 3 | no Google annotation renders on azure; sidecar backup and Pulse bucket read obtain Azure tokens on Azure Tenant A | 4 days |
| 5 (A3) | Objects provider: Node + Python `objects` interface with GCS and Blob implementations; adopt in control-api, sidecar (resumable put), rag-indexer, pulse, mail-inbound, dataset-producer, site-builder, mcp-gdrive policy; `module-tools` CLI wrappers; module backup/restore/retention hooks rewritten on the wrappers (planka, twenty, open-webui, rag-api, akaunting, mattermost, documenso); `restore.fromObject` accepts `az://` and `gs://` | this seat (interface + sidecar + pulse), runners (one PR per service and per module) | 3, 4 | every listed service passes its tests on both providers; a module restore from Blob succeeds on Azure Tenant A; Tenant A canary green on GCP with the same chart | 12 days (parallel lanes) |
| 6 (A4) | Edge: AGC gateway class values, cert-manager issuer + per-hostname Certificates rendered on azure, GKE CRDs gated on gcp, HTTPRoute filters verified on AGC, site module custom-domain flow on cert-manager DNS-01 | runner + this seat review | 4 | Azure Tenant A hub, spoke, module and site hostnames serve valid certificates; custom domain rehearsed on a Brightwire-owned test domain | 5 days |
| 7 (A5) | Databases: Flexible Server values (host, CA, TLS verify) in bootstrap and modules; drop IAM-auth assumptions and port 3307; pgvector/pg_trgm/uuid-ossp enabled by Terraform; `sql-hardening` job on Azure; MySQL Flexible Server for Books | runner | B1 | every module's restore→migrate→verify passes on Azure Tenant A; Keycloak and LiteLLM on the Flexible Server | 3 days |
| 8 (A6) | Registry and release channel: distribution registry publish step in `publish-charts.yml` and `build-images.yml` (D4); `crane copy`/`cosign copy` import job into ACR by digest; Argo ACR credential (workload-identity refresher variant or ACR scope-map token); fleet template with ACR pins | this seat (workflows), runner (refresher chart) | 4 | a release adoption PR on Azure Tenant A fleet repo pulls only from ACR; signatures verify by public key | 3 days |
| 9 (A7) | Release events: Control API ingests GitHub Actions workflow-run events (webhook with secret, or polling by federated token) into the same `releases` catalog; Pub/Sub path kept for gcp | runner | 3 | `GET /api/releases` lists Azure Tenant A-built release | 3 days |
| 10 (A8) | Signing for customer builds: `azurekms://` cosign key for the customer's own images (Matterbook later); the pack verifier accepts a PEM list; docs | runner | B1 | cosign sign+verify round trip on Azure Tenant A | 2 days |
| 11 (A9) | Keycloak on Azure: keycloakx values template (proxy mode behind AGC, Flexible Server DB), Entra broker on the hub realm (`sso-only`), hub-admins from an Entra group claim | runner + Casey (Entra app) | 6, 7 | Casey signs in to Azure Tenant A Pulse/Argo/mcp-axle with an Entra account; no password form | 3 days |
| 12 (A10) | LLM catalog for Azure: `llm/models.yaml` template with `azure/` and `azure_ai/` entries and role aliases; Terraform-created Foundry resources and deployments (Data Zone Standard); `store=false`; rag-api `EMBED_DIMS` + rerank provider; probe gate for every alias | this seat (catalog + rag-api), Casey (deployments) | 2, B1 | probe gate green; spend report shows only Azure providers | 4 days |
| 12b | RAG re-index and eval on Azure embeddings + Cohere rerank against the customer corpus copy on Azure Tenant A; accept or tune | runner (eval) + this seat | 12 | MRR at or above .90 on the canary set; result in `docs/status` | 2 days |
| 13 (B1) | Terraform `terraform/azure/`: modules `subscription` (resource groups, budget, policy), `network` (VNet, subnets, NAT, private DNS, private endpoints), `aks` (standard, two zone-spread pools, workload identity, OIDC issuer), `identities` (managed identities + federated credentials for every KSA, GitHub OIDC), `keyvault` (per plane and per tenant), `storage` (account, containers, immutability on audit, CMK), `postgres`, `mysql`, `dns`, `registry` (ACR), `foundry` (resources + deployments + private endpoints), `observability` (Log Analytics, container insights); `envs/<template>` with no tenant names; state in Azure Storage; CI plan on PR | this seat (modules) + Casey (applies) | 1 | applied in the Tenant A subscription by Casey; `terraform plan` clean; layering gate passes | 8 days |
| 14 (A11) | Hub on Teams: hub pack channel change; hub bot registration pattern; Control API relay to Teams thread; `teams-comms` skill variant; fleet template disables hub Mattermost/chat/Open WebUI | runner (pack + skill), this seat (Control API) | 4 | a hub-conversation turn from mcp-axle on Azure Tenant A is answered in a Teams thread | 4 days |
| 15 (A12) | Migration tooling for cross-cloud: `export-state.sh`/`export-modules.sh` stage to local or `az://`; `import-state.sh`, `import-modules.sh` on AKS (Blob objects, AKS node affinity); Keycloak realm import; bucket copy `gs://` → `az://` by rsync with checksums; `test-spoke.sh` provider-neutral | runner | 5, 7 | full chain exercised on Azure Tenant A (unit 17b) with a copy of the customer spoke's export | 4 days |
| 16 (A13) | Docs: `docs/runbooks/azure-hub-install.md` (the `NEW_HUB.md` of plan Phase 8), fleet-repo template repository, MSP access runbook, mail provider setup (Exchange Online) | runner + this seat | 3-15 | second-operator install test in a scratch subscription from the docs alone (plan Phase 8) | 3 days |
| 17 (B2) | Tenant A on Azure, standing (D3), installed **as a customer admin would, from the runbook alone** (Casey as the Tenant A IT admin, this seat as the hub-admin assistant; every step that needs anything outside the runbook is filed as a product issue through unit 28 and fixed in axle, never worked around): Terraform env `tenant-a` applied in the Tenant A subscription (`small` profile, hibernation schedule on), `tenant-a-fleet` repo from the versioned template, `install` workflow, hub (D9 shape, Teams) + the `tenant-tenant-a` spoke pack; acceptance drills (implementation plan 7.3: pin rollback, directive audit, secret rotation, backup restore, break-glass); `destroy` + re-apply proven once; the deployment enters the release roster ahead of every customer and runs the conformance suite on each adoption | this seat + Casey | 3-16, 24-27 | drills recorded in `docs/status/<date>-azure-tenant-a.md`; conformance green; cost export within the `small` profile estimate | 5 days |
| 17b (B3) | Migration rehearsal: the customer runbook (fleet `docs/migration/tenant-d-azure-cutover.md`) executed against a copy of the GKE Tenant A spoke into Azure Tenant A: export state, databases, buckets, realm; import; RAG re-index; crons; parity checks; then the rehearsal cutover (Teams bot endpoint to Azure, Twenty sign-in app, `tenant-a.com` website DNS to the Azure edge) and one rollback; the GKE Tenant A spoke stays untouched except for the final cutover of the brand, which the generic-canary program coordinates | this seat + Casey | 17, 15 | rehearsal record in fleet `docs/migration/tenant-a-azure-rehearsal.md` with timings per step and every deviation from the customer runbook fixed in the runbook; rollback exercised; two to four weeks of releases adopted on Azure Tenant A first | 4 days + soak |
| 18 (C1) | Customer foundation: Entra apps (hub bot, broker app for the hub realm, GitHub OIDC), Terraform env for the customer applied by Casey, DNS delegation, Marketplace offers, quota | Casey + this seat | 13, 17, D10, D16 | hub namespace resources exist; DNS resolves; Foundry deployments respond to a probe | 3 days + lead time |
| 19 (C2) | Customer hub: fleet repo from the template in the customer's GitHub org; Argo bootstrap; Keycloak + Entra; Control API; LiteLLM on Foundry; hub pack (D9) on Teams; hub Planka + Pulse; mcp-axle; MSP GitHub App (no Control API token, D15 as amended) | this seat + Casey | 18 | hub Synced/Healthy; Casey signs in with the firm account; hub-conversation on Teams works | 4 days |
| 20 (C3) | Customer spoke: `provision-spoke.sh` output for Azure; tenant Key Vault seeded (integration secrets copied by Casey from Secret Manager); modules per D18; LiteLLM keys; Pulse; site module with the firm's domain staged; wiki | this seat + Casey | 19 | spoke Synced/Healthy empty with schema init | 3 days |
| 21 (C4) | Data import: export from GKE (state, databases, buckets, realm), import on AKS, re-index RAG on Azure embeddings, crons from `crons.yaml`, parity tests; Teams bot endpoint test from a second (staging) bot or the manifest's `validDomains` update prepared | this seat + Casey (legacy exports) | 20, 15 | `test-spoke.sh` equivalent green; data counts match; recall test passes | 4 days |
| 22 (C5) | Cutover per `your-org-fleet:docs/migration/tenant-d-azure-cutover.md`: final delta, Teams messaging endpoint swap, DNS for web hostnames and the public website, Brightwire-side spoke paused, 14-day watch | Casey executes, this seat watches | 21 | first week of real use recorded; no rollback | 1 day + 14 days |
| 23 (C6) | Decommission: Brightwire-side spoke deleted after the window, Secret Manager tenant prefix removed, buckets archived then deleted, Brightwire hub tenant record set to `migrated`; MSP access verified; Azure Tenant A stays as the Azure canary | Casey + this seat | 22 | fleet PR removing the spoke merged; Azure cost export shows only the customer's resources | 1 day |
| 24 (A14) | Customer-side Entra automation (D20): Terraform `azuread` module creating the app registrations (Graph agent app with its app roles, Teams bot app, hub bot app, realm broker apps, Twenty sign-in app, site-forms app), federated credentials for GitHub OIDC and workload identities, groups (`axle-hub-admins`), `azurerm_bot_service_azure_bot` + Teams channel; outputs feed the fleet template; the remaining human steps written as one checklist | this seat (design), runner | 13 | on Azure Tenant A every Entra object is in Terraform state; checklist has at most five human steps | 3 days |
| 25 (A15) | Conformance suite (F16): `tools/conformance/` CLI with checks for Argo health, admission policies (a `:latest` deploy rejected), secrets isolation (cross-vault read denied), identity tokens, object storage round trip per plane, edge certificates per hostname, Keycloak brokering (OIDC discovery + a test login where a test tenant exists), LiteLLM probe gate, hub-conversation on the configured channel, backup and restore of one module, spend report shape; one markdown report; GCP provider supported too so Brightwire's hub runs it | this seat (design), runner | 3-12, 14 | report green on Azure Tenant A; the same binary runs on the GCP hub | 4 days |
| 26 (A16) | Fleet-repo template as a versioned artefact + installer workflow (F18, F19): template directory in `axle` released as `axle-fleet-template@<version>` with the charts; `install` GitHub Actions workflow (Argo bootstrap from Terraform outputs, wait for hub, conformance, report); a per-release ephemeral install-from-scratch test (`workflow_dispatch` and on release tags that touch provider code) in a second resource group of the Tenant A subscription that applies the env, installs, runs the conformance suite and destroys everything (about 5-10 USD per run) | runner + this seat | 13, 24, 25 | a fresh repo from the template passes CI; the ephemeral install test green on two consecutive releases | 3 days |
| 28 (A18) | Vendor support channel: cross-installation coordination runs through GitHub, never through agent chat between hubs. A GitHub App with `issues: write` only on `axle` and `agent-packs`, installed per customer hub; issue templates (`customer-bug`, `customer-request`) carrying installation id, release version, component and a conformance excerpt, with tenant data forbidden and redacted by the tool; a governed `vendor_issue` tool (and `vendor_issue_status`) in the hub pack for main and reliability; on Brightwire's hub the support persona sweeps new customer issues into Planka cards and replies with the card reference; release notes carry fixed issue references so the customer hub closes them; human admins file the same way through their hub's mcp-axle | runner + this seat | 14 | from Azure Tenant A a redacted test issue becomes a card on the product board; a release note references it; the issue closes from the customer side; redaction test passes | 2 days |
| 27 (A17) | Cost guardrails (F21): Azure budget + alerts in the `subscription` module, cost export per resource group, two sizing profiles (`small`: NGINX Gateway Fabric + load balancer outbound, single-zone Postgres with PITR, two nodes in two zones, Standard ACR, Basic logs, Free tier; `standard`: the production column of 7.1), hibernation schedule as a Terraform option for customers' staging, a `destroy` target that leaves nothing billable, right-sized defaults (hub gateway request for a four-persona hub, build-job requests) | runner | 13 | budget alert fires in the Tenant A subscription; the hibernation schedule stops and starts Azure Tenant A; `small` profile renders and installs | 1.5 days |

Lane timing (overlapping): A1-A2 weeks 1-2, A3 weeks 2-4, A4-A10 weeks 3-5, B1 weeks 1-3, A14 week 3, A11-A13 and A15-A17 weeks 4-6, B2 week 6-7,
B3 (rehearsal) weeks 7-8 plus a two-to-four-week soak that overlaps C1-C3, C1-C4 weeks 9-11, C5 week 11-12 plus the window, C6 week 14. Eight to twelve weeks depending on how many runner lanes run
in parallel and how long Azure quota and Marketplace approvals take. The product units (24-27) add about two weeks of runner work inside the same window; they are what makes the second customer a one-week install.

## 6. Verification and acceptance

- Dual-provider render test in axle CI (`helm template` hub, spoke, platform, bootstrap and every module with `provider: gcp` and `provider: azure`), schema valid, no Google annotation or CRD on azure, no Azure label on gcp.
- Tenant A canary and the Brightwire fleet green on the chart versions that carry the port (G4).
- Azure Tenant A standing with the acceptance drills (unit 17), the rehearsal migration and its cutover plus rollback (unit 17b), the conformance suite (unit 25) green there and on the GCP hub, the per-release install-from-scratch test (unit 26) green on two releases, and the second-operator install (unit 16).
- Customer: `test-spoke.sh` equivalent, Teams round trip, mail-to-CRM nightly run, SharePoint read/write, boards, books, docs site, RAG recall, wiki upkeep cron, Pulse pages rendered through the Axle MCP, spend report with only Azure providers, `ContentLogging=false` on every Foundry resource.
- Cutover: checklist in the fleet doc; rollback rehearsal on Azure Tenant A (endpoint swap back).

## 7. Cost estimate

### 7.1 Run cost per customer (platform only, no model tokens)

Sizing basis: resource requests on the live GKE cluster on 2026-10-20 for the pieces a customer install carries (platform without the Google-only MCP servers, hub without Mattermost, one spoke without Open WebUI, Argo CD, ESO, cert-manager, the edge controller and AKS system pods): about 12 vCPU and 36 GiB requested, about 1.5 vCPU and 20 GiB actually used. Memory dominates (hub gateway 20 GiB request, spoke gateway 6 GiB), so memory-optimised E-series nodes fit better than D-series. Prices: Azure Retail Prices API, East US 2, Consumption (pay-as-you-go), USD, read 2026-10-20; 730 hours per month.

| Item | Sizing (production / lean) | Production USD/month | Lean USD/month | Unit price basis (East US 2, Oct 2026) |
|---|---|---:|---:|---|
| AKS control plane | Standard tier (uptime SLA) / Free tier | 73 | 0 | 0.10/h Standard; Free 0 |
| Worker nodes | 3 x E4as_v5 (4 vCPU, 32 GiB) zone-spread / 2 x E4as_v5 | 495 | 330 | 0.226/h; requests ~12 vCPU, ~36 GiB; actual ~1.5 vCPU, ~20 GiB |
| AKS system node pool | 2 x D2as_v5 (AKS requires a system pool; CoreDNS, metrics, CSI, cert-manager, edge controller) | 126 | 126 | 0.086/h; added 2026-10-22 after the Terraform module review |
| Node OS disks | 5 / 4 x Standard SSD E10 128 GiB (E4as_v5 and D2as_v5 have no local disk for ephemeral OS) | 48 | 38 | 9.60 per disk per month; Premium P10 would be 17.92 |
| Persistent volumes | 6 x Premium SSD P2/P3 (2-16 GiB): gateway state x2, boards x2, CRM, books | 12 | 12 | P2 1.20, P3 2.40 per month + mount |
| PostgreSQL Flexible Server (platform) | GP D2ds_v5 2 vCore, 128 GiB; zone-redundant HA / single | 275 | 145 | 0.178/h per 2 vCore; HA doubles compute; storage 0.115/GiB |
| MySQL Flexible Server (Books) | B1ms, 20 GiB | 15 | 15 | 0.017/h; 0.115/GiB |
| Application Gateway for Containers | Standard: AGC + frontend + 1 association + ~2 capacity units | 119 | 119 | 0.017 + 0.010 + 0.120 /h; CU 0.008/h; WAF SKU adds ~95 |
| NAT Gateway + public IPs | 1 gateway, ~100 GB processed, 2 standard IPs | 45 | 45 | 0.045/h + 0.045/GB; IP 0.005/h |
| Private endpoints | 9 (Postgres, MySQL, 3 vaults, storage, ACR, 2 Foundry) / 2 (Postgres, platform vault) | 68 | 16 | 0.01/h each + 0.01/GB |
| Key Vault | 3 vaults, ~100k operations | 3 | 3 | 0.03 per 10k operations |
| Container Registry | Premium (private endpoint) / Standard, 50 GB | 56 | 25 | 1.6666 or 0.6666 per day; 0.10/GB |
| Blob storage | ~150 GB hot LRS (docs, datasets, dashboards, backups, audit) + operations | 6 | 6 | 0.0184/GB; ops 0.004-0.05 per 10k |
| Azure DNS | 1 public zone + 5 private zones, ~2M queries | 4 | 4 | 0.50/zone; 0.50 per 1M queries |
| Log Analytics (container insights) | ~1 GB/day analytics + ~1 GB/day basic logs / ~1 GB/day basic. The shipped rule is 1-minute collection of every stream, and `standard` has no daily cap (see the 2026-11-12 note) | 84 | 38 | 2.30/GB analytics; 0.50/GB basic |
| Backup (AKS backup extension, snapshots) | PVC snapshots, 30-day | 5 | 3 | snapshot storage |
| Bandwidth | <100 GB egress free; ~150 GB | 3 | 3 | first 100 GB free |
| Azure Bot Service, Foundry resources, Entra | Teams standard channel; pay-per-token; licences owned by the customer | 0 | 0 | no idle cost |
| **Total** | | **1,435** | **927** | |

1-year reservations (VMs about -36 %, Postgres compute about -30 %): production about 1,130
WAF SKU: +95
Lean hibernated nights and weekends (AKS stop, Postgres stop; ~65% off compute): about 545
Second Postgres server for a Matter SoR (GP D2ds_v5, HA): +267

Notes:

- Two sizing profiles ship (unit 27). `standard` = the production column. `small` = NGINX Gateway Fabric behind a Standard Load Balancer with outbound rules instead of AGC + NAT (about -140), single-zone Postgres with point-in-time restore (about -130), two nodes in two zones after the hub gateway right-sizing (about -165), Standard ACR with a firewall and fewer private endpoints (about -70), Basic logs (about -45), Free tier (-73): about 860 USD/month at list, about 680 with one-year reservations, about 480 hibernated outside working hours. The customer's PRD chose HA and private endpoints everywhere; `small` is offered to it as an option.
- Production = what a customer should run: AKS Standard tier (uptime SLA), three zone-spread nodes, Postgres zone-redundant HA, private endpoints on every PaaS dependency, Premium ACR (needed for the ACR private endpoint). Lean = single zone, no HA, Free tier, Standard ACR with a firewall instead of a private endpoint; fit for staging or Azure Tenant A.
- The customer's own PRD table (950-1,700 USD/month) is consistent with this model; the lower band is the realistic one. The GCP baseline for the same pieces is about 850 USD/month (implementation plan 11.3); Azure costs about 50 % more at list because of HA Postgres (compute doubled), the AGC association fee and per-endpoint private link charges, and about the same with one-year reservations.
- 2026-10-22 correction: the first version of this table left out the AKS system node pool and the node OS disks (found while reviewing the Terraform modules, #940); every figure above includes them now (+ about 175 USD/month).
- 2026-11-12: the Log Analytics row is still the planning volume, and the profile defaults are unchanged, so the totals above stay. The shipped Container Insights rule collects every stream every minute, and `standard` sets no daily cap. A `standard` install on that rule (Tenant D) ingested about 2.6 GB/day, about 205 USD/month, 46% Perf and 30% ContainerInventory. `profile_overrides` can now set `container_insights_interval` (default `1m`; cost-sensitive `5m`), `container_insights_cost_preset = "reduced"` (drops `Microsoft-Perf` and `Microsoft-ContainerInventory`, keeps container logs and KubeEvents) and the existing `log_daily_quota_gb` (cost-sensitive `1`). Perf charts that read the Perf table are lost under `reduced`, and a positive daily cap stops ingestion for the rest of that day.
- Right-sizing is part of the port: with the hub gateway request lowered to 12 GiB for a four-persona hub and the build jobs at 512 MiB, two E4as_v5 nodes carry the requests; three are kept for zone spread.
- Not included: model tokens, a second Postgres server for a Matter SoR (+ about 270), WAF SKU (+ about 95), Microsoft 365 licences, Brightwire's engineering time.

### 7.2 Program cost

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | this seat 140-180 h; runners 70-90 runs, 500-900 USD LLM; Casey 30-40 h | PRD 9 | 1.5 x |
| Tenant A Azure deployment | about 480-860 USD/month standing (`small` profile; hibernated outside working hours), plus about 5-10 USD per release for the install-from-scratch test | 7.1 notes (`small` profile) | 1.5 x |
| Customer run cost | about 1,430 USD/month platform (1,130 reserved; about 860 on the `small` profile); 500-1,500 USD/month models | 7.1; spend report 2026-10-20 | |
| Cost avoided or removed | about 85 USD/month plus modules on GKE for the spoke; Brightwire's pass-through of the customer's LLM spend | plan 11.3 | |

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| Port larger than estimated (storage lane) | medium / high | interface first, services converted one PR each; GCP path untouched; stop-loss review after A3 |
| `azure_ai/` keyless auth not supported by LiteLLM | medium / low | key in Key Vault (unit 2 decides) |
| Claude declined by the customer (D5) | medium / medium | catalog without `azure_ai/claude-*`; drafting lane on GPT-6 family |
| Quota zero on new models | high / medium | requests filed in unit 1; Data Zone fallbacks in the catalog |
| RAG recall drops after re-embedding | low / medium | eval gate 12b; tune chunking or rerank before cutover |
| AGC filter or health-check gaps vs GKE Gateway | medium / medium | unit 6 verifies every HTTPRoute filter used; NGINX Gateway Fabric as the fallback class |
| Hub-on-Teams relay bugs | medium / medium | Azure Tenant A test (units 14, 17, 17b) before the customer hub; Planka + mcp-axle remain the coordination surface |
| Cutover regression | low / high | 14-day window, Brightwire-side spoke paused not deleted, DNS and endpoint reversal documented |
| Customer admin steps block (Entra consent, Marketplace, quota) | medium / medium | listed early (unit 1, 18) with lead time; Casey holds the account |
| Install drift between customers | medium / high | D19/D20: values-only customer differences, Terraform-managed Entra, versioned template, conformance suite as the definition of installed, per-release ephemeral install test in the Tenant A tenant |
| Two Tenant A deployments during the transition (GKE canary and Azure Tenant A) | medium / low | the rehearsal exports a copy and never cuts the GKE spoke over by itself; brand assets (Teams bot, sign-in apps, website DNS) move in the rehearsal cutover step, coordinated with the generic-canary program that retires the GKE spoke |

Open questions for a human: PRD section 10 (none decision-blocking; Tenant A subscription identities are set in unit 1).

## 9. Sources

- PRD section 11 (all of it applies here)
- `brightwire-ai/axle:tools/migrate/{export-state,import-state,export-modules,import-modules,provision-spoke,test-spoke}.sh` — migration contract
- `your-org/fleet-repo:docs/migration/{cutover,inventory,data-import}-tenant-d.md` — the previous migration of the same tenant
- `brightwire-ai/axle:docs/plan/model-matrix-plan.md` — role aliases reused for the Azure catalog
- `brightwire-ai/axle:docs/prd/tenant-mail-prd.md` — provider-per-spoke mail model (Exchange Online for an enterprise deployment)
- Azure Retail Prices API (`prices.azure.com/api/retail/prices`, `armRegionName eq 'eastus2' and priceType eq 'Consumption'`, read 2026-10-20) — unit prices in 7.1
- `kubectl get pods -A -o json` and `kubectl top pods` on the live cluster, 2026-10-20 — requests and actual use in 7.1
- memory notes `brightwire-azure-hibernate-2026-10-06`, `ec-enterprise-deployment-2026-10-20`, `spoke-hub-agent-2026-10-19-ha10` — the hibernated Brightwire subscription is not used (D3), Casey's decisions, Teams notice path

## Implementation status

- 2026-11-12 — Container Insights cost knobs on `terraform/azure` (`container_insights_interval`,
  `container_insights_cost_preset`, `container_insights_streams`; `log_daily_quota_gb` was already wired).
  Defaults keep the shipped rule. The 7.1 totals are unchanged.

- 2026-10-26 — unit 12 (A10) built (draft PR): Terraform `foundry` deploys a per-profile catalog (GPT-6 sol, GPT-5.6
  terra and luna, text-embedding-3-large, gpt-4o-transcribe; Cohere rerank and Claude opt-in) and outputs the role map;
  the generator renders every role alias on `azure/` / `azure_ai/` with fallbacks and an Azure-only `auto` router;
  install step `models.sh` is the probe gate; conformance probes embeddings and rerank. The U17 Tenant A install
  validates it live.

- 2026-10-24 — PRD D15 amended (card A18b): unit 28 (A18) also carries the outbound installation status; no MSP Control API token or role

- 2026-10-20 — plan drafted after P0 research (coupling inventory, Foundry fit), PR pending
- 2026-10-22 — v0.7: cost table corrected for the AKS system pool and OS disks (+ about 175 USD/month) after the Terraform module review (#940)
- 2026-10-22 — v0.6: unit 28 (vendor support channel), unit 17 installed as a customer admin from the runbook, cross-installation coordination paragraph, boards split per installation
- 2026-10-22 — v0.5: D3 revised (standing Tenant A deployment on Azure); unit 17 rewritten, unit 17b rehearsal added, 23-27 and timing adjusted
- 2026-10-21 — v0.4: decisions D1-D21 taken; PR marked ready for review
- 2026-10-21 — v0.3: D3 decided (Tenant A dry runs, destroyed after each run; no standing canary); units 17, 23-27 revised; `small` profile added to 7.1
- 2026-10-20 — v0.2: product shape for many customers (units 24-27, D19/D20), reference deployment instead of a temporary Tenant A dry run (unit 17), bottom-up run-cost model (7.1)
