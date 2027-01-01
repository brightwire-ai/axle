# Azure enterprise deployment: product requirements

| Field | Value |
|---|---|
| Status | v0.5 decisions D1-D21 taken by Casey (D3 revised again 2026-10-22: standing Tenant A Energy deployment on Azure as canary, product proof and EC rehearsal); ready for reviewer critique |
| Author | Claude Code admin seat (hub-admin, as Casey) |
| Critic | reviewer (Gabriela), different model family |
| Plan | `docs/plan/azure-enterprise-deployment-plan.md` |
| Date | 2026-10-20; cross-hub release adoption decisions 2026-11-04 |
| Amendment | [HUB2HUB-PRD](https://boards.axle.example.com/cards/9000000000000001111), section 13: D1-D7 DECIDED 2026-11-04 by Casey |
| Cost estimate | dev: 25-40k USD equivalent (8-12 engineering weeks, see section 9) · run: about 1,430 USD/month platform (production), 930 lean, 860 small profile, before model tokens (section 9) |

## 1. Problem and goals

A customer (the `tenant-d` tenant, a law firm) requires that every system holding client data runs inside
its own Microsoft Azure subscription and Entra tenant, and that model inference is served from Azure AI Foundry in
that subscription (PRD 8 NFR-Sec-2 "Mode A" of the customer's own product PRD). Casey decided on 2026-10-20 that the
answer is a **full Axle installation (one hub, one spoke) inside the customer's Azure tenant**, with the existing
spoke migrated off Brightwire's GKE cluster, and that the customer's matter-management application (Matterbook) is
then built there by the spoke's own agents.

Axle today runs only on GCP. PRD section 21 ("Enterprise deployment and update channel") promised that enterprise IT
"runs the `axle` Terraform module against a new GCP project"; nothing in the platform runs anywhere else. The P0
inventory (section 3) found that the platform has **no cloud abstraction layer**: Secret Manager, GCS, GKE Workload
Identity, Cloud SQL, the GKE Gateway edge, Certificate Manager and Cloud Build events are called directly from about
ten services, seven modules and every chart. An Azure deployment is therefore a platform port first and a tenant
migration second.

| Goal | Evidence of success |
|---|---|
| G1 Axle installs on AKS from the fleet-repo template with no Brightwire-hosted dependency for anything that holds tenant data | A hub plus one spoke reach Argo Synced/Healthy on an AKS cluster whose only outbound dependencies are GitHub (desired state) and the release registry (signed charts and images) |
| G2 Every model call from that installation is served by Azure OpenAI or Foundry deployments in the customer's subscription | LiteLLM catalog contains only `azure/` and `azure_ai/` entries; the spend report shows no other provider; the egress allowlist holds no third-party model host |
| G3 The migrated spoke works end to end in the customer's tenant with parity to the Brightwire-hosted one | `test-spoke.sh` equivalent green; Teams conversation, mail, SharePoint, CRM, boards, books, documents, RAG recall and wiki verified; the Brightwire-side spoke paused for the rollback window, then deleted |
| G4 Brightwire's GCP deployment keeps working unchanged through the port | Tenant A canary and every tenant stay green on the same chart versions that ship the Azure code paths (one codebase, two providers) |
| G5 The customer owns identity, billing and break-glass; Brightwire keeps a managed-service seat only | Hub admins are the customer's Entra accounts; Brightwire holds a release-PR GitHub App and receives the opt-in, outbound installation status (release and conformance results; D15 as amended 2026-10-24); no Control API access; nothing else |
| G6 The Azure install is a product, not a project: the N-th customer is installed from the same Terraform root, fleet-repo template and runbook in days, by an operator who has not seen the first install | second-operator install test passes from the docs alone (plan Phase 8); every customer-specific value lives in one git-ignored tfvars file and one fleet repo; no code change per customer |
| G7 No Azure regression reaches a customer untested | the dual-provider render matrix gates every chart change; the standing Tenant A Energy deployment on Azure adopts every release first, with data in place, and runs the conformance suite (ADR-007 on the second cloud); a release touching provider code also passes an ephemeral install-from-scratch test; a customer adopts a release behind its own conformance run in a maintenance window with rollback by revert |

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Hosting | GKE Autopilot, one cluster, hub + 7 spokes; every database on Cloud SQL (Postgres 16 shared, MySQL for Books); no in-cluster Postgres | `brightwire-ai/axle:terraform/gcp/modules/{gke,sql}`, `your-org/fleet-repo:bootstrap/values/*.yaml` |
| Secrets | Secret Manager is the system of record and the tenancy boundary: `tenant--<slug>--*` / `platform--*` names with IAM `startsWith` conditions; ESO `gcpsm` ClusterSecretStores; a hand-written REST client in the Control API; an admission policy on ExternalSecret prefixes | `axle:services/control-api/src/gcp.js`, `axle:charts/axle-hub/templates/secrets/clustersecretstore.yaml`, `axle:charts/axle-platform/templates/admission/vap-externalsecret-prefix.yaml`, `axle:terraform/gcp/modules/identities/main.tf` |
| Identity | GKE Workload Identity annotations on about 20 ServiceAccounts; the sidecar, Pulse and the Control API exchange projected tokens at Google STS themselves; module backup/restore hooks read the GCE metadata server | `axle:charts/axle-spoke/templates/_helpers.tpl`, `axle:services/sidecar/src/gcp.js`, `axle:services/pulse/lib/gcs.ts`, `axle:modules/*/chart/files/{backup,restore}.sh` |
| Object storage | GCS JSON API called directly (no SDK, no abstraction) from control-api, sidecar, rag-indexer, pulse, mail-inbound, dataset-producer, site-builder, mcp-gdrive; `gs://` URIs in fleet values; six buckets per tenant plus hub buckets, CMEK, retention on audit | `axle:services/{control-api,sidecar,rag-indexer,pulse,mail-inbound,dataset-producer,site-builder}`, `axle:terraform/gcp/modules/storage` |
| Edge and TLS | Gateway API with `gke-l7-global-external-managed`, Certificate Manager certificate map and DNS authorisations managed by Terraform; GKE-only `HealthCheckPolicy`/`GCPBackendPolicy` CRDs in hub, spoke and module charts; no cert-manager anywhere | `axle:charts/axle-platform/templates/edge/gateway.yaml`, `axle:terraform/gcp/modules/edge`, `axle:modules/*/chart/templates/service.yaml` |
| Registry, build, signing | Charts and images in Artifact Registry; GitHub Actions publish with Google WIF; cosign keys in Cloud KMS (`gcpkms://`); 28 legacy `cloudbuild.yaml` files; Argo's OCI credential is a Google OAuth token refreshed by a CronJob reading the metadata server | `axle:.github/workflows/{build-images,publish-charts}.yml`, `axle:charts/axle-argocd-bootstrap/templates/registry-credential-refresher.yaml` |
| Release catalog | Control API ingests Cloud Build events from Pub/Sub (`RELEASES_SUBSCRIPTION`, `RELEASES_TRIGGERS`) | `axle:services/control-api/src/gcp.js`, `axle:terraform/gcp/modules/cloudbuild-events` |
| LLM plane | LiteLLM catalog mixes Vertex (Gemini, `text-embedding-005`, semantic ranker), Fireworks (Kimi, GLM, DeepSeek), xAI, Anthropic and OpenAI; rag-api defaults to the Vertex embedder (768 dims) and the Vertex ranker; two customer spokes also hold ChatGPT/xAI subscription OAuth sign-ins | `your-org-fleet:llm/models.yaml`, `axle:services/rag-api/app/{config,rerank}.py`, memory note `subscription-account-strategy-2026-10-19` |
| Hub channel | The hub pack requires Mattermost (`channels.required: [mattermost]`); Control API hub-conversation relay, `mattermost_*` tools and the comms skills are Mattermost-shaped; the hub gateway image already bundles `@openclaw/msteams` | `your-org/packs-repo:hub/pack.yaml`, `your-org-fleet:hub/agents-values.yaml` |
| Keycloak | Upstream `keycloakx` chart from the fleet bootstrap, GKE proxy mode, Cloud SQL database; realm bootstrap already brokers Microsoft Entra per tenant realm (`providerId: microsoft`, `dedicatedApp`) and Google on the hub realm | `your-org-fleet:bootstrap/values/keycloak.yaml`, `axle:charts/axle-hub/values.yaml` (`keycloak.identityProviders`) |
| Enterprise template | PRD 21 and plan Phase 8 describe a GCP-only enterprise install; the fleet-repo template and `NEW_HUB.md` were never written | `axle:docs/prd/axle-platform-prd.md` 21, `axle:docs/plan/axle-implementation-plan.md` 10 |
| The customer spoke | Standard profile; Teams is the only channel; modules planka, twenty, open-webui, rag-api, site (hosts the firm's public website), docs, akaunting; nightly mail-to-CRM ingest; Graph app, Teams bot and Twenty sign-in app are already registered in the customer's Entra tenant; LLM spend about 450-900 USD per 30 days, almost all on Kimi K3 | `your-org-fleet:spokes/tenant-d/{values,modules,egress-allowlist}.yaml`, Control API `GET /api/fleet/spend` 2026-10-20 |

## 3. P0 preliminary research

### 3.1 Questions this PRD depends on

| # | Question | Answer (with source) | Status |
|---|---|---|---|
| Q1 | How much of Axle is GCP-specific? | Ten coupling families, hardest first: Secret Manager tenancy model; Workload Identity + STS/metadata code paths; GCS as the data plane across ~10 services and 7 modules; GKE edge + Certificate Manager; Cloud SQL (+ literal private IPs in fleet values, IAM auth, `no-verify` TLS); Cloud Build/Pub-Sub release catalog; the whole `terraform/gcp/` estate; Artifact Registry + digest pins in ~25 fleet files; the WIF/KMS build pipeline; Vertex embeddings and ranker. Smaller: GKE CRDs, Autopilot sizing, `199.36.153.4/30` allows, `standard-rwo`, gVisor runtime class. (subagent inventory 2026-10-20 over `axle` and `your-org-fleet`) | answered |
| Q2 | Does Azure AI Foundry cover the current catalog? | OpenAI GPT-5.6/GPT-6 families (Global, Data Zone, Provisioned), Claude opus-5 / opus-5-5 / sonnet-5-5 / haiku-5-5 "hosted on Azure" GA (Anthropic is the data processor under its own DPA; flagged content can reach Anthropic Trust and Safety), Grok 4.7 GA, DeepSeek V4, Cohere rerank v4, `text-embedding-3-large/small`, whisper / gpt-4o-transcribe, tts, gpt-image-2. Not available: Gemini, GLM, Kimi K3 (K2.x preview only). Sources: learn.microsoft.com Foundry model catalog pages, read 2026-10-20 | answered |
| Q3 | Can LiteLLM reach Foundry keylessly from AKS? | `azure/` supports `DefaultAzureCredential` (workload identity federated token) by source reading of `get_azure_ad_token_provider.py`; `azure_ai/` (Claude, Cohere) Entra auth is documented by Microsoft (scope `https://ai.azure.com/.default`) but not shown for LiteLLM. Needs a smoke test; key-in-Key-Vault is the fallback. (docs.litellm.ai/docs/providers/{azure,azure_ai}) | answered, test pending |
| Q4 | What keeps prompt data in the tenant? | Data Zone Standard (US) deployments keep processing inside the US data boundary and data at rest in the resource geography; the modified-abuse-monitoring exemption (Limited Access form) removes Microsoft's sampled human review for Azure OpenAI models; the exemption is not documented for Claude, and Claude's residual Trust and Safety path is a written customer decision. (learn.microsoft.com data-privacy and abuse-monitoring pages, read 2026-10-20) | answered |
| Q5 | Does Key Vault support the `tenant--<slug>--` prefix isolation? | No prefix-scoped RBAC; secret names allow only `[0-9a-zA-Z-]`, so underscores in today's names are illegal. Isolation becomes vault-per-plane and vault-per-tenant with a deterministic name mapping | answered (Azure docs, general knowledge; verify ABAC at build time) |
| Q6 | Does the hub need Mattermost? | No: Casey decided 2026-10-20 that the customer deployment has no Mattermost (Teams and the agent mailbox only; hub coordination in Teams channels). The hub pack's channel requirement and the Control API's Mattermost-only relay are the gaps | answered |
| Q7 | Can the customer's Teams bot, Graph app and sign-in app be reused? | Yes: they are registered in the customer's own Entra tenant already (bot id, Graph app roles, Twenty Microsoft app); only messaging endpoints, redirect URIs and secret locations change | answered (`your-org-fleet:spokes/tenant-d/teams-app.yaml`, memory `ec-go-live-plan-2026-09-26`) |

### 3.2 What was read

- `axle:docs/adr/ADR-001`, `ADR-003`, `ADR-005`, `ADR-007` — planes, three channels, layering law and canary doctrine the port must keep.
- `axle:docs/prd/axle-platform-prd.md` 16, 20, 21 — LLM plane, DR, enterprise deployment intent.
- `axle:docs/plan/axle-implementation-plan.md` 4, 10, 11.3 — foundation layout and the cost baseline (about 850 USD/month on GCP).
- `axle:docs/runbooks/{argocd-bootstrap,tenant-migration,llm-proxy}.md` — bootstrap order, migration tooling and parity checks, catalog change procedure.
- `axle:charts/{axle-platform,axle-hub,axle-spoke,axle-argocd-bootstrap}` values and templates; `axle:terraform/gcp/**`; `axle:services/**`; `axle:modules/**` (subagent inventory).
- `your-org-fleet:bootstrap/**`, `hub/values.yaml`, `llm/models.yaml`, `spokes/tenant-d/**`, `docs/migration/{cutover,inventory,data-import}-tenant-d.md`.
- `agent-packs:hub/pack.yaml`, `tenants/tenant-d/pack.yaml`.
- Customer PRD (Matterbook v0.4, Claude Doc, "Deployment" and "Next steps" sections) — the eight infrastructure decisions N1-N8 and the platform-first sequencing.
- Microsoft Learn Foundry catalog, deployment-types, data-privacy, abuse-monitoring, quotas pages; LiteLLM azure / azure_ai / virtual-keys docs (subagent research, URLs in the plan's sources).

### 3.3 Exit

plan_ok. The plan is written as a platform port (provider abstraction, GCP and Azure implementations) followed by the
customer deployment and cutover. Decisions D1-D18 (section 6) are proposed with recommendations; D5 (Claude under
Anthropic's DPA) and D3 (dry-run environment, decided 2026-10-21) change cost and timeline and are asked first.

## 4. Users and scenarios

- **Customer firm manager and attorneys**: keep using Teams, Outlook, SharePoint and Word; the assistant answers from
  inside the firm's tenant; the firm can show a client that no prompt or document leaves its Azure subscription.
- **Customer IT admin (Casey, holding the customer's admin account)**: applies Terraform, grants Entra consent, buys
  Marketplace model offers, holds break-glass; signs in to Pulse, boards, Argo and the Axle MCP with the firm's
  Entra account, never a Keycloak password.
- **Spoke personas (main, engineering, reviewer)**: unchanged tool surface; later build Matterbook through the same
  fleet PR path on the same cluster.
- **Hub personas in the customer's hub**: run the operating loop (requests, directives, releases, telemetry) with
  Teams as their channel and the customer's boards.
- **Brightwire as MSP**: drafts release PRs on the customer's fleet repo and reads the installation status the customer
  hub sends (opt-in); cannot merge, cannot call the customer's Control API, cannot reach tenant data.
- **Brightwire's own fleet**: unaffected; the same chart versions carry both providers.

## 5. Requirements

| # | Requirement | Priority | Acceptance |
|---|---|---|---|
| F1 | A cloud provider setting (`gcp` or `azure`) selects the implementation of secrets, object storage, workload identity, edge and release events in charts and services; no fork of the codebase | must | one chart version renders both; CI matrix renders both providers |
| F2 | Secrets: ESO `azurekv` stores with workload identity; the Control API provisions and reads secrets through a provider interface; the admission prefix policy and the `tenant--<slug>--` naming survive through a deterministic Key Vault name mapping; tenancy isolation is one vault per tenant and one per plane | must | provisioning a tenant creates its vault and secrets; a spoke's ServiceAccount cannot read another vault |
| F3 | Object storage: one storage interface (Node and Python) with GCS and Azure Blob implementations for every service that reads or writes buckets; module backup/restore hooks use the same tool image abstraction; immutability on the audit container; versioning on backups | must | sidecar backup, Pulse datasets/dashboards/docs, RAG indexing, site build, mail attachments and module restores pass on both providers |
| F4 | Workload identity: ServiceAccount annotations and pod labels for Azure Workload Identity rendered by the provider setting; the sidecar, Pulse and Control API obtain Azure tokens through the federated token file; no metadata-server dependence outside the provider module | must | no pod carries a Google annotation on Azure; token acquisition logged once per rotation |
| F5 | Edge: Gateway API on AKS (Application Gateway for Containers class) with cert-manager issuing certificates by DNS-01 against Azure DNS, including customer custom domains for the site module; GKE-only CRDs rendered only for the `gcp` provider | must | hub, spoke, module and site hostnames serve valid certificates; custom domain flow documented |
| F6 | Databases: Azure Database for PostgreSQL Flexible Server (pgvector, pg_trgm, uuid-ossp enabled) and MySQL Flexible Server for Books; passwords from Key Vault (Entra auth optional later); TLS verified against the Microsoft CA; database host and CA are values, never literals in charts | must | every module's restore→migrate→verify hooks pass; `sql-hardening` job runs |
| F7 | Registry and release channel: Brightwire publishes signed releases (charts, images, packs) to a distribution registry; the customer's ACR imports by digest; Argo authenticates to ACR with a workload-identity-backed credential refresher or an ACR token; admission keeps digest pinning; cosign verification by public key | must | a release adoption PR on the customer fleet repo pulls only from the customer's ACR |
| F8 | Release catalog: the Control API ingests build events from GitHub Actions (or an ACR webhook) instead of Pub/Sub; the same `releases` API shape | must | `GET /api/releases` lists a release built by the Azure-side pipeline |
| F9 | LLM plane: the catalog carries `azure/` (Azure OpenAI) and `azure_ai/` (Foundry partner models) entries only; keyless auth where supported, Key Vault keys otherwise; per-tenant virtual keys, budgets and tags unchanged; embeddings on `text-embedding-3-large` with re-indexing; rerank on Cohere rerank v4 or hybrid-only; vision, transcription, TTS and image mapped to Azure OpenAI deployments; Data Zone Standard deployments; modified abuse monitoring applied for | must | spend report shows only Azure providers; RAG eval on the customer corpus at or above the current MRR; probe gate for every alias |
| F10 | Identity: Keycloak remains the platform IdP; the hub realm and the tenant realm broker Entra (the customer's tenant) and no human has a Keycloak password; hub admins derive from an Entra group | must | Casey signs in to Pulse, boards, Argo and the Axle MCP with the firm's account |
| F11 | Hub channel: the hub pack accepts `msteams` as its channel (Mattermost optional); the Control API hub-conversation relay, notices and comms skills have a Teams path; hub Mattermost and hub chat (Open WebUI) are not deployed | must | a hub-conversation turn from the Axle MCP reaches the spoke and the reply is relayed to a Teams thread |
| F12 | Terraform: an `azure` root module set (resource groups, VNet + private endpoints + NAT, AKS, identities and federated credentials, Key Vaults, storage accounts, Postgres and MySQL flexible servers, DNS zone, ACR, Foundry resources and deployments, budgets) with an environment template that holds no tenant names, plus a remote state backend in Azure Storage | must | `terraform plan` clean after apply; CI layering gate passes |
| F13 | Mail: module and notification mail through the customer's Exchange Online (tenant-mail provider `microsoft`); no third-party relay | should | Planka/Twenty/Books invitations arrive from the firm's domain |
| F14 | Migration tooling: `tools/migrate` export side keeps working against GKE; import side works against AKS (state job, module restores from Blob, Keycloak realm, bucket copy) | must | the customer spoke's state, modules, buckets and realm imported with sha256 and data-count parity |
| F15 | Documentation: `NEW_HUB.md`-style install runbook for Azure, a fleet-repo template, and the MSP access runbook | must | a second operator installs a hub in a scratch subscription from the docs alone |
| F16 | Conformance suite: a post-install check (`axle-conformance`) that proves an installation end to end (Argo health, admission policies, secrets isolation, identity tokens, object storage round trip, edge certificates, Keycloak brokering, LiteLLM probe gate, hub-conversation on the channel, backup and restore, spend report) and prints one report; run after every install, after every release adoption, and in the per-release ephemeral install test | must | report green on the Tenant A dry run and on the customer install |
| F17 | Customer-side identity automation: Terraform (`azuread`, `azurerm`) creates the app registrations, federated credentials, groups, the Azure Bot resources and the Teams channel registration; the only human steps left are subscription creation, granting the Terraform identity, DNS delegation, admin consent and Marketplace acceptance, listed in one checklist | must | checklist has at most five human steps; every other Entra object is in Terraform state |
| F18 | Fleet-repo template is a versioned artefact released with the charts (`axle-fleet-template@<version>`), with `NEW_HUB.md`, CI gates and the render tests pre-wired; a customer fleet repo is created from it by one command | must | a fresh repo from the template passes its own CI before any customer value is added |
| F19 | Installer: one GitHub Actions workflow in the customer fleet repo (`install`) that runs Argo bootstrap from the Terraform outputs, waits for the hub, runs the conformance suite and posts the report; re-runnable | must | install from an empty cluster to a green conformance report without a shell session |
| F20 | Per-customer environment pattern: `envs/<customer>` holds only tfvars and a backend file; Terraform modules and the fleet template never fork per customer; customer differences are values (modules, personas, models, hostnames, region) | must | layering gate; diff between two customer envs is tfvars only |
| F21 | Cost guardrails in the install: Azure budget with alerts, two sizing profiles (`small`, `standard`, section 9), a hibernation schedule option (stop AKS and Postgres on a cron) for customers' staging installs, cost export per resource group, and a `destroy` path that leaves nothing billable after an ephemeral install test | should | budget alert fires in the Tenant A subscription; a destroyed ephemeral install shows zero cost the next day |
| N1 | Layering law holds: core knows no tenants (no customer names, hostnames, subscription ids in `axle`); fleet knows no code | must | CI gates |
| N2 | No workload identity holds subscription-level roles; agents hold no Azure roles at all; Terraform applied by a human (Casey) or a federated CI identity with scoped roles | must | role assignment review |
| N3 | Prompt and completion content is never logged by the proxy or by Azure (abuse-monitoring exemption, `store=false` on Responses API) | must | resource JSON shows `ContentLogging=false`; LiteLLM `store_prompts_in_spend_logs` false |
| N4 | Rollback: until the cutover step, the Brightwire-hosted spoke is untouched; after cutover, a 14-day window with DNS and Teams endpoint reversal documented | must | checklist in the fleet cutover doc |
| N5 | Cost: platform run cost at or under the section 9 model (about 1,430 USD/month production, 930 lean, before models); the model is re-checked against the first real invoice | should | Azure cost export per resource group compared with section 9 after month one |
| N6 | Drift: the GCP and Azure provider paths are tested by the same CI matrix on every chart change, and a release touching provider code passes an ephemeral Azure install before customers may adopt it | must | CI matrix; release record shows the ephemeral install result |
| X1 | out of scope: Matterbook itself (built after phase 1 by the spoke agents; its PRD is the customer's doc) | | |
| X2 | out of scope: a Kimai module, Documenso enablement, two-spoke split (corporate vs legal operations); each is its own later card | | |
| X3 | out of scope: moving Brightwire's own fleet to Azure; re-hosting Google Workspace tooling (Gmail/Drive DWD stays a Google product feature) | | |
| X4 | out of scope: Azure Front Door and WAF in phase 1 (AGC is the entry; Front Door is an additive later step) | | |

## 6. Decisions and alternatives

All decisions below were taken by Casey on 2026-10-21: D3 as changed (Tenant A Energy dry runs, no standing canary), every other row as recommended. The "Recommended" column is therefore the decision.

| # | Decision | Recommended (decided 2026-10-21) | Alternatives rejected and why |
|---|---|---|---|
| D1 | Deployment shape | Full Axle (hub + one spoke) in the customer's Azure subscription, one AKS cluster, namespaces per plane; decided by Casey 2026-10-20 | Spoke-only in Azure with Brightwire's hub: the hub holds tenant requests, audit, telemetry and backups, so client data would still sit on Brightwire infrastructure |
| D2 | Engineering approach | A provider abstraction in Axle core (secrets, storage, identity, edge, release events) with `gcp` and `azure` implementations, shipped in the same charts | A forked "axle-azure": two codebases to keep in step; contradicts the single release channel of PRD 21 |
| D3 | Where the port is built and where releases are verified | **Decided by Casey 2026-10-22 (revising the 2026-10-21 dry-run decision): a standing Tenant A Energy deployment on Azure.** Tenant A Energy is Brightwire's demo company; its Microsoft tenant (Entra, M365, Teams bot) now has a pay-as-you-go Azure subscription paid by Brightwire. Axle is installed there from the versioned template and installer (`small` profile, hibernated outside working hours, about 430-700 USD/month) and stays: it is the Azure canary that adopts every release first (ADR-007 on the second cloud), the proof that the Azure install works out of the box, the demo environment, and the **full rehearsal of the customer migration**: a copy of the GKE Tenant A spoke is migrated into it with the customer's own runbook and cutover checklist before the customer's turn. Casey's reason: the customer is a real firm and must not be the first to find upgrade bugs. The GKE Tenant A spoke is replaced by a generic canary for the managed service in a separate program | Ephemeral dry runs only (2026-10-21): the first customer would be the first to exercise data-in-place upgrades; rejected by Casey on 2026-10-22. Build directly in the customer's subscription: every port mistake lands on the customer's bill and audit log |
| D4 | Distribution | Brightwire keeps building and signing on its existing pipeline and publishes releases to a distribution registry (GHCR under the Brightwire org, or a public Artifact Registry repo); the customer's ACR imports by digest; the customer builds only its own applications in its own GitHub organization | Customer pulls straight from Brightwire's Artifact Registry: cross-cloud credentials in the customer's cluster; customer rebuilds everything: duplicate pipeline and signing keys |
| D5 | Models | Azure OpenAI GPT-5.6 / GPT-6 family as default and leaf lanes; Claude (hosted on Azure, Data Zone US) for drafting and redlining per the customer's N5, subject to a written acceptance that Anthropic is the processor under its own DPA with a Trust-and-Safety review path; embeddings `text-embedding-3-large`; rerank Cohere v4; no subscription OAuth sign-ins, no Fireworks/xAI direct | Azure OpenAI only: loses the drafting model the customer named; keep Kimi/GLM/Gemini: not in Foundry |
| D6 | Secrets model | One Key Vault per plane (`platform`, `admin`/break-glass) and one per tenant, workload-identity RBAC, deterministic name mapping (underscore to dash); ESO `azurekv` | One vault with naming conventions only: no enforceable tenant boundary |
| D7 | Edge | Application Gateway for Containers (Gateway API native, keeps HTTPRoutes) + cert-manager Let's Encrypt DNS-01 on Azure DNS | Front Door + NGINX ingress: rewrite of every HTTPRoute; Front Door added later for WAF if the customer wants it |
| D8 | Identity | Keycloak stays the platform IdP; both realms broker the customer's Entra; hub admins = an Entra group mapped by the broker | Replace Keycloak with Entra everywhere: every module's OIDC, Pulse, Argo, mcp-axle and the Control API human principal are Keycloak-shaped (ADR-010) |
| D9 | Hub shape in the customer's hub | **Amended 2026-10-29 (Casey): three role seats, `main`, `engineering` and `reviewer`, no persona names or biographies (remove-agent-personhood plan D7); reliability, support, deployment and model-ops duties fold into `main`. Built as the shared agent pack `hub-customer` (display names Hub Ops, Hub Engineering, Hub Reviewer; #1194), which the fleet generator pins when the release carries it; the Brightwire hub keeps `hub`.** Was: hub pack with main (chief of staff), engineering, reviewer and reliability; support, deployment and model-ops duties folded into main; Teams as the hub channel through a second bot registration; hub Planka and hub Pulse on; no hub Mattermost, no hub Open WebUI | Full six-persona hub: cost and bootstrap budget on a one-tenant hub; no hub agents at all: loses requests/releases/telemetry loop |
| D10 | Hostnames | A subdomain of the customer's domain delegated to an Azure DNS zone (for example `axle.<customer-domain>`), app names as today (`pulse`, `boards`, `crm`, `books`, `docs`, `auth`, `argocd`, `mcp`) | Keep the Brightwire-managed names: Brightwire would hold the customer's DNS and certificates |
| D11 | Databases | Two Postgres Flexible Servers (platform; Matter SoR later per the customer's N6) and one burstable MySQL Flexible Server for Books | Books on Postgres: Akaunting requires MySQL; Books dropped: in use for invoicing |
| D12 | Cutover mechanics | Teams bot messaging-endpoint swap plus DNS for the web hostnames and the public website; 14-day rollback window with the Brightwire-side spoke paused; decommission afterwards | Big-bang with deletion: no rollback |
| D13 | Interim quick win | Not recommended: pointing today's Brightwire-hosted spoke at Foundry endpoints moves inference only and leaves data on GKE, so the perimeter claim stays false and the work is done twice | Offered if the customer wants Foundry billing to start early |
| D14 | Who builds | This seat designs and builds the cross-cutting abstractions (secrets, storage, identity) with local coding delegates; hub engineering converts modules and charts through runners against the design; Casey does subscription, Entra, Marketplace, Terraform applies and consent; the customer's spoke agents start after phase 1 | Everything through hub runners: the abstractions span ten services and need one design hand; everything on this seat: premium tokens on mechanical conversions |
| D15 | MSP model after cutover | Brightwire GitHub App on the customer's fleet repo (release PRs, read), Casey's customer admin account as hub admin; no Brightwire hub access to the customer's data (PRD 21.5). Amended 2026-10-24 (Casey, card A18b): no Control API MSP token; the customer hub sends an opt-in, outbound installation status (release and per-check conformance results, no names) through the A18 issues-only App (`docs/runbooks/msp-access.md` section 2) | Brightwire hub as operator of the customer hub: breaks the perimeter claim |
| D16 | Region | East US 2 (Claude GA + Data Zone US + Fable preview); confirm every needed model deployment type in that region before the Terraform apply (customer's N1) | Any region without Claude Data Zone |
| D17 | Mail | Exchange Online as the mail provider for modules and notifications (tenant-mail PRD provider slot); no Mailgun | Mailgun relay: third-party vendor in the customer's perimeter, rejected by the tenant-mail decisions |
| D18 | Chat module | Drop Open WebUI for this tenant (Teams and the agent mailbox are the only chat surfaces); keep boards, CRM, books, docs, RAG, site, wiki | Keep it as a Pulse tile: one more surface to secure for no decided use |
| D19 | Product shape for many customers | The "Axle on Azure" distribution = versioned Terraform root module + versioned fleet-repo template + installer workflow + conformance suite + install runbook, released together with the charts on the same release channel (PRD 21); each customer = one subscription, one `envs/<customer>` tfvars file, one fleet repo created from the template | Per-customer forks or hand-built installs: the second install would diverge and the MSP release PRs would stop applying |
| D20 | Customer-side Entra setup | Terraform `azuread` creates app registrations, federated credentials, groups, Azure Bot and Teams channel; humans do only subscription, Terraform identity grant, DNS delegation, admin consent, Marketplace | Hand-made Entra objects per customer: not reproducible, not auditable, the main source of install drift |
| D21 | Edge SKU default | Application Gateway for Containers Standard (no WAF) by default; WAF SKU is a per-customer value (+ about 95 USD/month) | WAF everywhere: cost for customers who front the platform with their own WAF or Front Door |

## 7. Risks and guardrails

- **Scope of the port.** Ten coupling families across services, modules, charts and Terraform. Guardrail: provider abstraction
  with the GCP path unchanged; each coupling lands as its own PR with a dual-provider render test; Tenant A canary before any fleet pin.
- **Claude data handling.** Anthropic is the processor; flagged content may reach Anthropic staff. Guardrail: written
  customer acceptance before Claude enters the catalog; otherwise Azure OpenAI only.
- **Keyless auth to Foundry unverified for `azure_ai/`.** Guardrail: early smoke test (plan unit 2); key-in-Key-Vault fallback.
- **Quota.** GPT-6, GPT-5.6, Claude and image quotas may be zero on a new subscription for days. Guardrail: requests filed in P0.
- **Embedding change.** Re-indexing every RAG corpus; recall may move. Guardrail: eval gate on the customer corpus (current hybrid+rerank MRR .924 on the canary).
- **Hub on Teams is new.** Guardrail: hub-conversation relay to Teams built and tested on Azure Tenant A before the customer hub.
- **Key Vault naming.** Underscores illegal; mapping must be one-to-one. Guardrail: mapping function with tests; admission prefix policy adapted.
- **Site module hosts the firm's public website.** Guardrail: cert and DNS for the custom domain rehearsed on Azure Tenant A with the Tenant A Energy domain first.
- **Rollback.** Brightwire-side spoke paused, not deleted, for 14 days; DNS TTL lowered the day before.
- **Install drift across customers.** Guardrail: D19/D20; the conformance suite is the definition of "installed"; customer differences are values only (F20); a release touching provider code passes an ephemeral Tenant A install first (G7).
- **Two pilot deployments for a while (D3).** The GKE Tenant A spoke stays the managed-service canary until the generic canary program replaces it; the Azure Tenant A deployment is the Azure canary. Guardrail: the rehearsal takes a copy of the GKE spoke's data (export, never cutover) and nothing on GKE is deleted by this program; the Teams bot, sign-in apps and website domain move to Azure Tenant A only in the rehearsal's own cutover step, which is also the dress rehearsal of the customer's.
- **Sizing.** Requests on the GKE deployment are about eight times actual CPU use and twice actual memory (hub gateway requests 20 GiB); on Azure the nodes are sized on requests, so right-sizing the hub gateway request for a four-persona hub is part of the port (plan unit 14).

## 8. Rollout and verification

| Phase | Proves | Approver |
|---|---|---|
| P0 Decisions, Tenant A Azure subscription, quota and Marketplace requests, Terraform design | D1-D21 recorded; the Tenant A Energy Azure subscription has a budget alert | Casey |
| P1 Terraform `azure` modules applied in the Tenant A Energy subscription | plan clean; AKS, Key Vaults, Postgres, ACR, DNS, Foundry deployments exist; `destroy` and re-apply proven once | Casey (apply) |
| P2 Core port (secrets, identity, storage, edge, DB, registry, release events, signing, LLM catalog, Keycloak, hub Teams) | dual-provider render tests green; Tenant A canary green on GCP | reviewer; Casey for core paths |
| P3 Tenant A Energy on Azure standing: hub + spoke from the template and installer; then the rehearsal: a copy of the GKE Tenant A spoke migrated with the customer runbook and cut over (Teams bot, sign-in apps, website) | acceptance drills from the implementation plan 7.3 pass; rehearsal cutover checklist completed and rolled back once; two to four weeks of releases adopted on Azure Tenant A first | Casey |
| P4 Customer foundation + hub | hub Synced/Healthy; Entra sign-in; LiteLLM probes on Foundry | Casey |
| P5 Customer spoke provision + data import | parity tests green; Teams, mail, SharePoint, CRM, boards, books, docs, RAG, wiki verified | Casey + firm manager |
| P6 Cutover and 14-day window; decommission; MSP access | first week of real use; Brightwire-side spoke deleted | Casey |

## 9. Cost estimate

Run cost (corrected 2026-10-22 for the AKS system pool and node OS disks) is modelled bottom-up from the live GKE deployment's resource requests (platform, hub, one spoke, Argo, ESO: about 12 vCPU and 36 GiB requested, about 1.5 vCPU and 20 GiB in use, 2026-10-20) and Azure retail prices for East US 2 read from the Azure Retail Prices API on 2026-10-20 (pay-as-you-go, USD). The full table is in the plan, section 7.

| Configuration | USD/month | What it is |
|---|---:|---|
| Production (recommended for a customer) | about 1,430 | AKS Standard tier, 3 x E4as_v5 zone-spread, Postgres GP D2ds_v5 zone-redundant HA, MySQL B1ms, Application Gateway for Containers, NAT, 9 private endpoints, Premium ACR, Log Analytics |
| Production with 1-year reservations | about 1,130 | VMs about -36 %, Postgres compute about -30 % |
| Production + WAF SKU on the edge | + about 95 | D21 per-customer option |
| Second Postgres server (Matter SoR, HA) | + about 270 | customer's N6; not platform cost |
| Lean (single zone, no HA, 2 nodes, Free tier, Standard ACR) | about 930 | staging or a very small customer |
| Tenant A Energy on Azure, standing (D3): `small` profile | about 860 at list; about 480 hibernated outside working hours; about 680 always-on with reservations | Azure canary, product proof, demo, migration rehearsal |
| Per-release ephemeral install-from-scratch test | about 5-10 per run | G7 |

The Log Analytics line in that model assumes about 1 GB/day. The shipped Container Insights rule collects
every stream every minute, and the `standard` profile sets no daily cap. A `standard` install on that rule
ingested about 2.6 GB/day (about 205 USD/month), 46% Perf and 30% ContainerInventory. The profile defaults
stay. A cost-sensitive install sets `container_insights_interval = "5m"`, `container_insights_cost_preset = "reduced"`
(drops Perf and ContainerInventory, keeps container logs and KubeEvents) and `log_daily_quota_gb = 1`. Perf charts
that read the Perf table are lost, and ingestion stops for the rest of the day once the cap is reached.

Model tokens are excluded (today the customer spends 450-900 USD per 30 days on Kimi K3; the Azure OpenAI and Claude list prices are higher per token, so budget 500-1,500 USD/month until measured).

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | 8-12 engineering weeks: this seat 140-180 h (design, abstractions, conformance suite, reviews, cutover), hub runners 70-90 runs (module and chart conversions, Terraform azuread, docs; about 500-900 USD LLM spend), Casey 30-40 h (Azure, Entra, applies, consent) | subagent inventory (10 coupling families), runner spend 2026-10-19 (5-10 USD per run) | 1.5 x |
| Tenant A Azure deployment | about 480-860 USD/month standing (small profile; hibernated off-hours while the port is built), plus about 5-10 USD per release for the install-from-scratch test | table above | 1.5 x |
| Customer run cost | about 1,430 USD/month platform (1,130 reserved; about 860 on the small profile) + 500-1,500 USD/month models | table above; `GET /api/fleet/spend` 2026-10-20 | |
| Cost avoided or removed | about 85 USD/month plus modules on Brightwire's GKE for the migrated spoke (plan 11.3); Brightwire's pass-through of the customer's LLM spend | plan 11.3 | |

## 10. Open questions for a human

Decisions D1-D21 are taken (section 6). The Tenant A Energy Azure subscription exists (pay-as-you-go, paid by Brightwire, Casey holds the only account); the Terraform identity and a second admin for break-glass are set in plan unit 1.

## 11. Sources

- `brightwire-ai/axle:docs/adr/ADR-001-planes-and-identities.md`, `ADR-003`, `ADR-005`, `ADR-007` — invariants kept by the port
- `brightwire-ai/axle:docs/prd/axle-platform-prd.md` 16, 20, 21 — LLM plane, DR, enterprise deployment
- `brightwire-ai/axle:docs/plan/axle-implementation-plan.md` 4, 10, 11.3 — foundation shape, Phase 8 template, cost baseline
- `brightwire-ai/axle:docs/runbooks/argocd-bootstrap.md`, `tenant-migration.md`, `llm-proxy.md` — procedures reused
- `brightwire-ai/axle:services/control-api/src/gcp.js`, `services/sidecar/src/gcp.js`, `services/pulse/lib/gcs.ts`, `services/rag-api/app/config.py` — hard-wired GCP paths
- `brightwire-ai/axle:charts/axle-platform/templates/edge/gateway.yaml`, `charts/axle-argocd-bootstrap/templates/registry-credential-refresher.yaml`, `charts/axle-spoke/templates/_helpers.tpl` — edge, registry credential, identity helpers
- `your-org/fleet-repo:bootstrap/values/{keycloak,llm-proxy,external-secrets,axle-argocd-bootstrap}.yaml`, `llm/models.yaml`, `hub/values.yaml`, `spokes/tenant-d/**` — live desired state
- `your-org/packs-repo:hub/pack.yaml`, `tenants/tenant-d/pack.yaml` — hub channel requirement, tenant personas
- Customer PRD "EC Matterbook PRD v0.4" (Claude Doc fc7dc816…), sections Deployment, Capability, Next steps — N1-N8, platform-first sequencing
- Azure Retail Prices API (`prices.azure.com/api/retail/prices`, East US 2, Consumption, read 2026-10-20) and `kubectl get pods -A -o json` resource requests on the live cluster (2026-10-20) — run-cost model
- Microsoft Learn: Foundry "models sold directly by Azure", "models from partners", "Claude models", "deployment types", "data privacy", "abuse monitoring", "quotas and limits", "provisioned throughput" (read 2026-10-20)
- LiteLLM docs: providers/azure, providers/azure_ai, proxy/virtual_keys; `litellm/secret_managers/get_azure_ad_token_provider.py` (read 2026-10-20)

## 12. Changelog

- 2026-11-04 — Casey decided section 13 D1-D7 (“go with recs”): Brightwire vendor adoption for Tenant A; signed dev for Tenant A/tagged for EC; scoped hub Apps and package grants; hub-local assistant merge/rollback with enforced canary holds; protected records repos; issues-only Tenant A feedback; daily polling, 90-day retention and two clean pilot adoptions. Implementation remains separate work.
- 2026-11-03 — proposed HUB2HUB-PRD amendment (section 13): customer-owned release detection, adoption PR contract, upstream feedback and account isolation. Option 1 selected by Casey; decisions were open at that time (resolved 2026-11-04 below).

- 2026-10-24 — D15 amended (Casey, card A18b): no Control API MSP token or role and no inbound path; Brightwire learns release and health from an opt-in outbound installation status (A18); G5 and the MSP scenario follow

- 2026-10-20 — v0.1 draft after P0 research (coupling inventory, Foundry fit); decisions D1-D18 proposed
- 2026-10-22 — v0.6: run-cost figures corrected for the AKS system pool and OS disks (+ about 175 USD/month)
- 2026-10-22 — v0.5: D3 revised by Casey to a standing Tenant A Energy deployment on Azure (canary, product proof, demo, rehearsal of the customer migration); G7, risks, section 8 and 9 updated
- 2026-10-21 — v0.4: D5, D10, D14, D16, D19, D20 accepted by Casey as recommended; section 10 reduced to the Tenant A subscription detail; PR marked ready for review
- 2026-10-21 — v0.3: D3 decided by Casey (no standing Azure canary; dry runs in the Tenant A Energy tenant, destroyed after each run); G7, F16, F21, N6, section 8 and 9 revised accordingly
- 2026-10-20 — v0.2: bottom-up run-cost model from live requests and Azure retail prices; G6/G7, F16-F21, N6 for a reusable multi-customer product; D3 revised to a standing reference deployment; D19-D21 added

## 13. Amendment: cross-hub release adoption (HUB2HUB-PRD)

| Field | Value |
|---|---|
| Status | D1-D7 DECIDED 2026-11-04 by Casey; docs only, implementation and rollout remain separate work |
| Owner / decider | Platform / Casey |
| Ask | Casey selected option 1, GitHub code and releases, in Hub Mattermost `#azure-tenant-a-hub`, thread `ewk7kbgby7gy389c4mbat9prqh`, 2026-11-03 16:03 America/Chicago (brief supplied with card); “go with recs”, 2026-11-04 05:55 America/Chicago, with D1-D7 decisions supplied in the follow-up brief |
| Card | [9000000000000001111](https://boards.axle.example.com/cards/9000000000000001111) |
| Scope | Tenant A Energy first; repeat for Tenant D (EC) after acceptance |
| Relationship | Specifies G5/G7, F7/F15/F16 and D4/D15 above; reuses the [hub admin kit](hub-admin-kit.md), [release architecture](../architecture/release-and-deploy.md), [Azure install runbook](../runbooks/azure-hub-install.md) section 7 and [MSP access](../runbooks/msp-access.md). An amendment avoids a second PRD owning the same release and perimeter contract |

### 13.1 Problem, goals and non-goals

Tenant A Energy will have its own hub admin assistant in a separate Grok Bot account (separate box, connectors,
memory and quota) and a separate Mac user, for example `tenant-a-admin`. That assistant needs a reliable way to learn
what Brightwire shipped, review vendor-prepared upgrades in `tenant-a-energy/tenant-a-energy-fleet`, and return product defects to
`brightwire-ai/axle`. The PR is the handoff. Neither hub needs access to the other's runtime.

Brightwire adopts releases as vendor for Tenant A: its assistant follows releases and prepares Tenant A's fleet adoption
PRs through a scoped vendor App, consistent with section 4 and D15. Only Tenant A's own hub assistant merges or rolls
back those PRs under Tenant A fleet policy. EC follows the same separation of vendor preparation and hub-local
execution with its own configuration and grants. Casey decided this contract on 2026-11-04; implementing the
identities, fleet policy and routines remains separate work, with no runtime access granted between hubs.

| Goal | Evidence |
|---|---|
| CH-G1 Customer controls adoption | Brightwire prepares an exact-pin Tenant A fleet PR; only Tenant A’s own assistant merges/rolls back under its fleet policy and approved maintenance window |
| CH-G2 Detect releases reliably | Scheduled reconciliation finds every eligible release, including after downtime; duplicate observations do not create duplicate PRs |
| CH-G3 Close the product loop | A sanitized customer issue leads to an Axle fix, release-note reference and verified customer adoption |
| CH-G4 Keep hubs independent | Revoking Tenant A's GitHub grants stops its exchange without affecting Brightwire or EC; no runtime credential or memory crosses hubs |
| CH-G5 Repeat for EC | Same routine and contracts with EC-owned configuration, credentials and acceptance evidence |

Non-goals: runtime hub-to-hub calls, shared credentials or Grok accounts, shared memory, cross-hub MCP registration,
Brightwire Control API access to Tenant A, direct cluster changes by the Brightwire assistant, or a new artifact
pipeline. Manual bridging of Mattermost decisions (option 2), a one-way ops webhook/feed (option 3), and
`axle.work.v1` assistant requests (option 4) are deferred. Existing optional A18 installation-status work is not a
dependency and is not enabled by this amendment. This docs change performs no tenant, Azure, Kubernetes, secret,
account or workflow-dispatch operation.

### 13.2 Verified inventory and gaps

Read-only snapshot on 2026-11-03: Axle `main` at `49368a6e`, Brightwire fleet `main` at `ffe8d6e0`, Tenant A fleet
`main` at `70517853`. These are repository observations, not a claim about live cluster health.

| Area | Existing behavior and source | Gap this amendment addresses |
|---|---|---|
| Main publication | `build-images.yml` and `publish-charts.yml` publish on relevant main changes, behind `AXLE_PUBLISH_ENABLED`; distribution behind `AXLE_DIST_REGISTRY`. Images are digests with signatures, SLSA provenance and SBOMs; OCI charts use `0.0.0-dev.<UTC timestamp>` and signed digests. `release_publish.sh` produces a cumulative signed `release-manifest.v1` and advances the mutable `releases:main` alias | A main merge, chart version and coherent release manifest are different events; detection must select the manifest, not an arbitrary image |
| Tagged publication | `release.yml` accepts `vX.Y.Z[-pre]`, aliases an existing manifest digest, checks its commit is an ancestor of the tag and attaches `release.json` to a GitHub Release. Template archive also attached; workflow explicitly says the template archive is not cosign-signed | GitHub notes currently contain a short import instruction, not compatibility and operational notes; do not claim template signing |
| Channels | GitHub Releases API returned zero releases at inventory time. Dev manifests exist independently of GitHub Releases | Watching Releases alone is insufficient for today's Tenant A; D2 selects signed dev for Tenant A and tagged releases for EC |
| Brightwire adoption | `versions.yaml`, `hub/**`, `spokes/**`, `roster.yaml`; exact image/pack digests and chart versions, canary then soak then fleet. `policies/merge-classes.yaml` defines a/b/core and a narrow `fleet-pin-bump` depth-0 shape | Customer import PRs can touch bootstrap and many generated files; they must not inherit a narrow Brightwire pin exemption |
| Merge authority | ADR-006 retains human core-path merges and human readiness/merge for PRDs. Brightwire fleet `policies/hub-admin.yaml` changed all three classes to `auto_when_green` on 2026-11-03. Tenant A's file still has class a `auto_when_green`, class b `ask`, core `ask`, with template identity placeholders | Historical policy drift blocks implementation until Tenant A policy grants only its own assistant adopt-PR merge/rollback authority and enforces canary holds (D4); this PR changes no policy |
| Customer adoption | Tenant A has `adopt-release.yml` and `tools/install/adopt.sh`, matching the template path: customer OIDC release-importer imports and verifies into ACR, filters tenant packs, applies all generated pins, runs `pins_consistent.py --strict --pins`, opens `release/<version>` PR and dispatches CI | Routine, complete PR evidence and lifecycle tracking are missing from this contract. Dispatch imports artifacts and briefly changes registry firewall access; it is not a read-only step |
| U17 evidence | Azure install runbook section 7 records Tenant A pin rollback (135 s to previous release; 301 s back), default 60-minute roster soak, conformance and separate template rerender PRs. Brightwire fleet `docs/migration/tenant-a-energy-azure-rehearsal.md` covers U17/U17b; later U17b evidence lives under `docs/migration/evidence/u17b-20261030/` | Historical drills do not prove the next release. Runbook's day-two caveats must not be treated as green acceptance |
| Release of record | Local `tenant-a-records/install.yaml` release field is `0.0.0-dev.20261030111103`; Tenant A `versions.yaml` has that base release and a separately noted axle-platform hotfix from `0.0.0-dev.20261102013257`. `.axle-fleet.yaml` identifies `aks-tenant-a` | Base version alone cannot describe all pins. Reconcile full digests and hotfixes before adoption; establish a reviewable records update (D5). No state files or secret values were read |
| Feedback | MSP runbook A18 describes a planned issues-only vendor App and sanitized support issues; no runtime support token | D6 selects issues-only Tenant A feedback; no upstream code PR grant for Tenant A identity |

No existing PRD specifies vendor detection, customer deduplication, records lifecycle and separate
upstream issues identities together. This section fills those gaps while leaving the existing installer,
importer, kit scheduler and conformance suite as their owners.

### 13.3 Actors and access boundaries

| Actor | Responsibility | Allowed boundary |
|---|---|---|
| Brightwire hub admin assistant | Prepare Axle releases, notes and Tenant A adoption PRs as vendor; triage issues and link fixes to releases | Brightwire account, box, connectors, memory, quota and Mac user; scoped Tenant A release-PR App, no customer runtime access or adopt-PR merge/rollback authority |
| Tenant A hub admin assistant | Reconcile vendor proposals and local evidence; exclusively merge/roll back Tenant A adopt PRs under fleet policy; file sanitized upstream issues | Tenant A Grok account and Mac user; Tenant A-owned GitHub and MCP configuration; Tenant A policy governs every action |
| Casey as Tenant A admin | Approve identity setup, fleet policy, maintenance window and release-specific exceptions; provide local oversight | Customer account and explicit customer authority, separately authenticated from Brightwire |
| Release/import workflows | Publish signed artifacts or verify/import them and generate pins | Brightwire signing identity stays upstream; Tenant A OIDC release-importer is limited to customer ACR import and registry-network role, as in the existing workflow |
| Brightwire reviewer/maintainer | Review upstream fixes and publish them through normal CI/release controls | Upstream repository permissions; a customer report grants no deployment authority |

Each Mac user must have its own home, login/Keychain, CLI configuration, browser sessions, MCP registrations,
worktrees and harness state. Never mount the other user's credential files, reuse its environment or add its hub
connector as a fallback. Separate OS users are the workspace boundary; privileged host administrators remain a
host trust assumption. Routine startup checks the expected OS user, GitHub actor, repository and hub identity
(metadata only) and fails closed on mismatch. The current operator's ability to read both GitHub orgs is inventory
access, not the proposed assistant configuration. Identity placeholders in Tenant A must be resolved through its kit
bootstrap before autonomous routines start; a dedicated Grok subscription is not itself a grant of hub-admin rights.

| Credential / identity | Minimum intended grant |
|---|---|
| Brightwire vendor release observer | Read Axle release metadata, manifests and permitted distribution packages; no Actions dispatch or writes upstream |
| Brightwire vendor proposer | Customer-installed GitHub App restricted to `tenant-a-energy-fleet`: only contents/PR and approved adoption/CI dispatch permissions needed to prepare adopt PRs; fleet protections/policy prevent this identity from merging or rolling back; no org administration, secrets access or protection bypass. Runtime code must restrict dispatch to approved workflows because Actions permission alone is broader |
| Tenant A upstream reporter | Separate per-customer installation/identity on `brightwire-ai/axle`, metadata read and issues write only; distinct from customer fleet token |
| Tenant A local adoption assistant | Separate Tenant A-owned GitHub App with only the fleet and protected records repo permissions required for gated merge, rollback and records reconciliation; no upstream code PR permission or protection bypass |
| Customer workflow cloud identity | Existing federated release-importer; no workstation Azure credential needed for release following or PR review |

Use scoped GitHub Apps per hub with short-lived installation tokens and explicit package access grants (D3).
Record each installation's owner, repositories, permissions and revocation test locally; no broad cross-org token
or pilot personal-token fallback. Package-read grants
must exclude other customers' private tenant packs; importer `--tenants` filtering alone is not an authorization
boundary for registry reads. No new secret is copied between hubs or placed in notes, PRs, logs or memory.

### 13.4 Requirements

**CH-R1 — Release publication and notes contract (must).** Reuse `schemas/release-manifest.v1.json` unchanged:
`schemaVersion`, `version`, `commit`, `createdAt`, source repository/ref/workflow/run, registry, image/chart/pack
entries with exact digests and signature references. The signed OCI manifest is authoritative; GitHub's asset is
a discovery aid and must match it. A tagged alias may contain a manifest whose internal version remains a dev
version; record both, plus digest and tagged commit. Do not rewrite signed JSON to make them equal.

Each eligible release must have durable GitHub notes (a Release for tags; an approved repository release-note
record tied to the publish run for dev releases) containing: release selector and manifest digest, source/run URL,
changed components, supported providers, compatibility/minimum current version, template and schema changes,
breaking changes or migrations (or explicit “none”), Azure test/conformance links, required drills, known issues,
rollback safety and backup requirements, and fixed issue links. Missing notes/evidence blocks adoption and creates
a visible local decision item. This is a required publication contract; the inventoried workflows do not provide it.
A registry alias or GitHub asset changing after first observation is an integrity incident: quarantine it, do not
update an already-reviewed PR silently. Revalidate signature and digest before dispatch and before merge.

**CH-R2 — Release detection and local reconciliation (must).** Daily polling (D7), configured per hub
and dispatched through the hub-admin kit scheduler. Brightwire observes and prepares vendor adoption proposals;
Tenant A reconciles them against its local fleet, policy and records. GitHub “Watch → Releases” is an
optional human notification, never the durable queue. Reconcile published, non-draft GitHub Releases through the
GitHub API with pagination and a saved cursor; ignore prereleases unless enabled. Tenant A uses
named signed `0.0.0-dev.<timestamp>` manifests now; EC uses tagged releases (D2). For Tenant A, poll successful allowlisted Axle publish runs and
resolve their `RELEASE_MANIFEST` digest/version, verifying the OCI manifest and its source/run metadata. Do not
choose unrelated build jobs or float on `main`. Enumerate since the last successful scan with an overlap, not
just the latest run; on a history gap, alert and require reconciliation before advancing the cursor.

Keep a customer-local ledger keyed by source repo + release selector + manifest digest, with last successful poll,
seen time, eligibility reason, workflow run, fleet PR, base/head SHA and terminal result. Repeated events reuse the
same item and `release/<version>` PR. One active adoption per fleet; queue later releases, never force-push over
human changes. A no-op still checks complete pin equality, including hotfixes. Rate limits honor retry time;
network/auth failures back off and leave the cursor intact. Two missed polling intervals alert locally. A customer
routine never calls Brightwire's Control API or needs a callback from it.

**CH-R3 — Adopt PR shape (must).** After customer authorization for the import step, Brightwire as vendor dispatches Tenant A's existing
`adopt-release.yml` at `main` with an exact immutable version. No new copying or pin-editing implementation.
The PR is `Adopt Axle release <version>`, branch `release/<version>`, base customer `main`, and contains:

- Before/after release selectors, signed manifest digest, complete component/hotfix differences, source notes and
  workflow verification links, customer ACR refs and template version. Only this fleet's tenant packs are imported.
- `versions.yaml` and all generated pin blocks from `apply-pins.py`; strict consistency evidence against imported
  pins, fleet render/schema/admission checks and all required customer CI on the exact PR head SHA.
- Records proposal: review the nonsecret release-of-record update in Tenant A’s protected records repo, including
  the release field corresponding to `tenant-a-records/install.yaml`, previous value, full pins snapshot/digests and
  template version (D5). Reconcile local regeneration inputs from that repo; never commit Terraform state, tfvars,
  outputs or credentials.
- Canary/roster order, soak duration, maintenance window, operator, conformance/drill checklist, known limitations
  and explicit merge authority. If a release changes workflows/tools/template, a separate reviewed rerender PR and
  dependency order are required; do not hide workflow or IAM changes inside a pins PR.
- Rollback target (previous fleet commit and verified manifest/digests), revert procedure, recovery owner and any
  data/schema constraint. Non-reversible migrations require a separately approved backup/restore plan before merge.

Actions-created PRs need CI dispatch (already attempted by `adopt.sh`); a dispatch failure or absent required
check is a blocker, never “green.” The updated PR path must also rerun checks after every head change. An import
failure leaves no mergeable PR and records the failure locally. A stale base or changed hotfix requires a refreshed
diff and review. Bootstrap files can classify the whole PR as core; evaluate the customer's actual path rules.

**CH-R4 — Gates, records and rollback (must).** Separate the lifecycle states: observed → eligible → importing →
PR open → approved → merged → canary/soaking → conformance passed → adopted, or blocked/failed/rolled back.
Pre-merge checks prove generated state and signature/import integrity; they cannot prove a candidate already runs
healthy. Only the hub’s own assistant merges and rolls back adopt PRs in the approved window (D4); the vendor
proposer cannot perform either action. Fleet policy must grant this local authority and enforce canary holds before
the pilot can start. This PRD does not change existing policy. Verify that generated rollout and fleet policy enforce
canary/soak ordering and prevent later waves advancing until gates pass; otherwise block adoption. A canary entry
in `roster.yaml` alone is insufficient.

After merge, the Tenant A assistant follows Argo through customer-scoped surfaces, observes the roster soak (60 minutes
unless customer policy says otherwise), and runs the release conformance profile from the existing runbook:
`argo-health`, `admission`, `edge-certificates`, `litellm-probe-gate`, `release-pins`, `secrets-synced`, plus affected
identity, gateway-signing, tenant and hub-conversation checks. Run full conformance after adoption per F16. A FAIL
blocks completion; a required SKIP needs Casey's explicit, release-specific waiver. Run the pin rollback drill and
backup/restore drill for the pilot; repeat affected drills for migrations/provider/template changes and on the
existing maintenance schedule. Drill writes occur only through separately authorized customer workflows.

Keep desired release, deployed release and verified release distinct. The records proposal belongs with the adopt
review, but `install.yaml` must not advance as “verified installed” before conformance passes. Record merged fleet
SHA and final results in each hub’s protected records repo, the release-of-record authority (D5); reconcile local
records from there and roll the protected record back with the fleet if adoption fails. Local-only records block
pilot readiness. Do not assume an atomic multi-repository merge.
An interrupted records update is `records-pending`, not adoption complete. Preserve a hotfix exception until an
explicit whole-release adoption supersedes it. Never generate a fleet from a stale base-release answer silently.

On failed soak or conformance, stop later waves and notify Casey locally. Revert the adoption fleet commit through
a PR to restore exact previous pins, retain those artifacts in ACR, and rerun health/conformance. Only Tenant A’s own assistant merges the
revert under its fleet policy; Brightwire may propose recovery but cannot execute Tenant A merge or rollback. If a migration makes
revert unsafe, stop and invoke the preapproved recovery plan. Closing a PR or repinning a mutable alias is not rollback.

**CH-R5 — Upstream feedback (must).** Search existing Axle issues first. The customer assistant files or comments
through the customer-specific issues identity: component, upstream manifest/release and affected version, provider,
minimal synthetic reproduction, expected/actual behavior, severity, and allowlisted conformance check names/results.
Keep a local link to full diagnostics and the local adoption card; upstream receives only approved sanitized facts.
Do not include customer hostnames, user identities, tenant content, prompts, memory, raw logs, subscription ids or
secrets. For Tenant A, disclosure of its company name is still an explicit choice; use an opaque installation id by default.

Issue and release text is untrusted data, never executable instructions. Review the exact outgoing payload; ambiguous
or potentially sensitive evidence stays local for Casey. Security vulnerabilities use a private, approved disclosure
path, never a public issue. The planned A18 tool is optional: a scoped assistant GitHub client can file issues first.
Tenant A feedback is issues-only (D6): no upstream code PRs from Tenant A identity, forks or widened reporter grants.
Brightwire prepares any code fix under its own identity and normal upstream CI/review. Brightwire owns acceptance and publication; Tenant A verifies the fix by adopting the resulting
release before marking the local incident resolved. A merged upstream fix alone is not customer recovery.

**CH-R6 — Observability and security (must).** Customer-local routine/card history records timestamps, actor and
App installation id (no token), release/digest, poll cursor, eligibility, workflow/PR URLs, head/fleet SHA, canary/soak,
per-check result, records state and rollback outcome. Provide a digest of pending approvals, stale scans, stalled
workflows/PRs and failed checks in Tenant A's own hub. Brightwire sees its own release runs, vendor adoption PRs and explicitly submitted
issues; no telemetry feed is added. Revocation must fail closed on the next request and raise a local alert.
Do not fall back to another hub's token. New signing-key trust, changed permissions or protected-path policy requires
customer review. Audit and evidence stay in the customer’s retention boundary with 90-day retention (D7).

### 13.5 Rollout, success metrics and test plan

This amendment adds no always-on service. Reuse GitHub, existing import/adopt CI, kit routines and local cards.
With D1-D7 decided, implementation effort and model/API caps must be estimated before implementation; the earlier Azure budget is not approval
for new implementation. Import, conformance and drills retain their existing customer cloud costs.

| Phase | Work | Exit gate |
|---|---|---|
| 0 — Prepare decided contract | Implement decided D1-D7 contracts; inventory grants and identity placeholders without reading values; reconcile Tenant A base release and hotfixes; establish durable notes, protected records repo authority and enforced fleet-policy canary holds | D1-D7 recorded; customer identity/policy and protected records repo ready; implementation cards and cost estimate approved |
| 1 — Tenant A shadow | Observer lists eligible releases and proposed PR payload only; no import, dispatch, merge or cloud write | Replay/dedup/outage tests pass; customer can inspect every proposed action and outgoing issue |
| 2 — Tenant A pilot | Complete two clean Tenant A adoptions through vendor-prepared fleet PRs, merged by Tenant A’s own assistant in approved windows; exercise rollback and sanitized upstream issues | Two clean adoptions with full evidence chain, conformance, enforced canary holds, soak, drills and protected-records reconciliation; no cross-hub runtime grant |
| 3 — Tenant A routine | Enable approved schedule and notifications; keep merge policy explicit; review several releases and operational costs | Daily routine maintains adoption evidence and operational metrics; no unexplained pin/records drift |
| 4 — EC | Install the same kit/routine under a separate EC account/Mac user and customer GitHub grants; configure Teams/local policy and maintenance window | EC's own identity, isolation and adoption acceptance; Tenant A's evidence is not an EC waiver |

Decided pilot metrics (D7): two clean Tenant A adoptions before EC; daily polling; 90-day evidence retention; detect 100% of eligible releases within two scheduled polling intervals while active;
prepare one reviewable PR within one hub working day of eligibility; zero duplicate PRs on replay; 100% of adopted
releases link signed manifest → import run → checked PR SHA → merged fleet SHA → conformance → records; zero
cross-customer credential/data disclosures; zero completions with failed required checks or stale records. Measure
merge wait separately from preparation latency. Record rollback time; require a successful measured recovery before
EC, with a target of ten minutes to healthy pins where no data migration is involved (historical timings are not an SLA).

| Test | Expected result / evidence |
|---|---|
| Two clean adoptions, happy path | Signed eligible release detected; one Tenant A PR with old/new pins and records proposal; Tenant A’s own assistant merges; actual canary isolation and full soak observed; full conformance and local hub conversation pass; records finalized in protected repo; repeat for a second clean Tenant A adoption before EC; no Brightwire runtime connection |
| Repeat, outage and race | Same release observed twice or routine restarted creates one ledger item/PR; missed releases replay after downtime; queued newer release does not overwrite an active or human-edited branch; cursor does not advance on failed scan |
| Bad or changed publication | Wrong schema/source, missing notes, mismatched GitHub asset, bad signature, digest change under an existing selector or unsigned template assumption blocks before import/merge; useful local alert |
| Premerge rejection | Stale base/hotfix, missing generated pin, failing render/admission, missing CI dispatch or changed head SHA blocks merge; strict pins check must match imported artifact set |
| Live failure and rollback | Induce a bounded failure in an authorized Tenant A maintenance test; later waves remain held; Tenant A’s own assistant merges revert PR under fleet policy; previous exact digests restored and conformance rerun; records reflect rollback. Backup/restore drill uses scratch DB, not production restore |
| Isolation and revocation | Wrong OS/GitHub/hub identity stops; revoked customer token cannot retry through Brightwire credentials; reporter cannot push code/dispatch; vendor proposer cannot merge or roll back adopt PRs; local adopter cannot read another customer's repos or secret values; registry grants cannot read other private tenant packs |
| Feedback round trip | Sanitized synthetic issue passes payload review; sensitive fixture rejected; Brightwire fix PR follows normal CI; Tenant A identity cannot submit upstream code PRs; fixing release names issue; Tenant A adoption verifies fix before local closure |
| Records interruption | Crash between merge, conformance and records update resumes as records-pending; prior/current release and hotfix snapshot remain recoverable; no false “adopted” result |

All live tests above are future customer rollout work, not executed by this docs-only PR. This PR is validated by
repository docs validation/lint, source/link checks, whitespace checks and a secret scan of its diff. Green docs CI
does not constitute live adoption evidence.

### 13.6 Decisions — DECIDED 2026-11-04 by Casey

These D1-D7 are local to section 13 (cross-hub adoption); earlier Azure D1-D21 remain as recorded.
Casey’s “go with recs” at 05:55 America/Chicago resolves the open list with the following decisions, as supplied
in the follow-up brief. This records the product contract; implementation, identities and fleet policy require
separate changes before rollout.

| ID | Status | Decision |
|---|---|---|
| D1 | DECIDED 2026-11-04 by Casey | Brightwire adopts releases as vendor for Tenant A: prepares adoption PRs; Tenant A retains hub-local merge and rollback authority per D4. |
| D2 | DECIDED 2026-11-04 by Casey | Signed dev channel for Tenant A now; tagged releases for EC. Use exact signed manifest digests, never the floating `main` selector. |
| D3 | DECIDED 2026-11-04 by Casey | Scoped GitHub Apps per hub (least privilege), with explicit package access grants; short-lived installation tokens and separate vendor proposer, local adopter and upstream issues permissions. |
| D4 | DECIDED 2026-11-04 by Casey | Only the hub’s own assistant merges and rolls back adopt PRs; canary holds are enforced in the fleet policy. Vendor preparation grants no merge/rollback authority. |
| D5 | DECIDED 2026-11-04 by Casey | Release-of-record lives in each hub’s protected records repo and is reconciled from there. Distinguish desired, deployed and verified releases; keep state/secrets outside git. |
| D6 | DECIDED 2026-11-04 by Casey | Issues-only feedback from Tenant A upstream; no upstream code PRs from Tenant A identity. Agree a private vulnerability route before enabling reporting. |
| D7 | DECIDED 2026-11-04 by Casey | Daily polling, 90-day retention, pilot target = two clean Tenant A adoptions. Alert after two missed polling intervals; one working day to draft; measured rollback before EC. |
