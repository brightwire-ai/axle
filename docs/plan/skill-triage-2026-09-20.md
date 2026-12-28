# Skill triage for Phase 4 packs (2026-09-20)

Status: approved 2026-09-21 (all eight decisions in Section 8, as recorded in Section 9); implemented in Phase 4, see Section 9 "Implementation status". Read-only analysis of the legacy OpenClaw skills against the Phase 4 pruning rule (implementation plan Section 6): a skill enters a pack only with an owner, a description, a test or verification script, and no embedded credentials or hostnames; skills that shell out to `gcloud`/`kubectl` or need infrastructure permissions cannot ship in spoke packs (PRD 9.1, ADR-002). Hub-pack candidates are held to PRD 9.2: the hub agent has read-only Kubernetes through tools, no shell, and acts through the Control API, GitHub PRs, and coding runners.

## 1. Scope and dedupe

| Source | Count | Notes |
|---|---:|---|
| `~/.openclaw/skills` (hub) | 111 | 109 are the seed `shared` (60) + `hub` (49) tiers (`fleet-health` sits in both); plus `auto/` (20 sub-skills, one stray file), `spoke-deploy-lifecycle`, `spoke-docs-public`, `spoke-docs-wiki`. `browser-automation` is a symlink into the OpenClaw install |
| `~/.openclaw/global-skills` | 109 | All 109 duplicate hub skill names; 16 differ in content (marked "global differs"). Not counted separately |
| `openclaw-seed/skills/{shared,spoke,hub}` | 60 / 27 / 49 | Canonical seed. `seed-config.json` tiers: base 13, standard 52, mempalace 1, full 2 = the plan's "65 spoke skills". The 27 `spoke/` skills are not on the hub |
| Brightwire spoke `workspace/skills` (tenant) | 28 | 19 are seeded copies; 9 tenant-authored (`1password`, `tenant-a-energy-demo`, `auto`, `local-model-client`, `report-builder`, `skills-sync`, `social-video-transcription`, `test-probe`, `website-infra`) |
| `agent-packs/spoke-base` (shipped) | 8 | Already signed and running on the canary; kept as-is |
| **Unique skills triaged** | **165** | 145 by directory name plus the 20 `auto/` sub-skills |

Method: read `SKILL.md` and `scripts/` for every unique skill; count lines (`.md .sh .py .js .ts .json .yaml`, excluding `node_modules`); detect test/verification scripts by filename; grep for credential-shaped strings, tenant hostnames, internal IPs, the legacy project id, and `kubectl`/`gcloud`/Fleet API/Planka/slug dependencies. Line counts are the canonical copy (hub for shared/hub tiers, seed for spoke tier, live pod for tenant skills).

## 2. Summary

| Decision | Count | Share |
|---|---:|---:|
| KEEP | 37 | 22% |
| REWRITE | 65 | 39% |
| DROP | 63 | 38% |
| **Total** | **165** | |

Fewer than half survive unchanged (37/165 = 22%), in line with the audit's expectation. By origin: hub tree 30/41/39 keep/rewrite/drop; `auto/` 1/6/13; seed `spoke` tier 6/14/7; tenant-authored 0/4/4.

### 2.1 Per target pack (KEEP + REWRITE)

| Target | KEEP | REWRITE | Total |
|---|---:|---:|---:|
| hub | 4 | 23 | 27 |
| spoke-base | 13 | 10 | 23 |
| department:marketing | 10 | 3 | 13 |
| department:IT | 4 | 2 | 6 |
| spoke-base (office) | 3 | 4 | 7 |
| department:sales | 3 | 2 | 5 |
| module tool surface (docs) | 0 | 3 | 3 |
| platform worker (hub-side) | 0 | 3 | 3 |
| module tool surface (files) | 0 | 2 | 2 |
| module tool surface (pageforge) | 0 | 2 | 2 |
| tenant-local (not packaged) | 0 | 2 | 2 |
| MCP server package | 0 | 1 | 1 |
| MCP tool | 0 | 1 | 1 |
| department:leadership | 0 | 1 | 1 |
| module tool surface (boards) | 0 | 1 | 1 |
| module tool surface (books) | 0 | 1 | 1 |
| module tool surface (e-sign) | 0 | 1 | 1 |
| module tool surface (site) | 0 | 1 | 1 |
| module verification (M10) | 0 | 1 | 1 |
| spoke-base (mempalace profile) | 0 | 1 | 1 |
| **Total** | **37** | **65** | **102** |

### 2.2 Cross-cutting findings

- **Owner:** only 1 of 165 skills carries an owner in frontmatter (`spoke-deploy-lifecycle`, `metadata.owner`). Every KEEP therefore still needs an owner line added at pack time; this is mechanical and is not counted as a rewrite.
- **Tests:** only 12 of 165 skills ship a test or verification script (`agent-loop-hardening`, `deployment-self-test`, `email-responder`, `email-triage`, `excel-docs`, `github-write`, `google-slides`, `marketing-diagram-svg`, `powerpoint-docs`, `spoke-daily-friction`, `word-docs`, `work-topology`). Seed-level tests in `openclaw-seed/tests` cover `google-docs`, `marketing-diagram-svg`, `work-topology`, `screenshots` and a few others indirectly. Every KEEP without a test needs a verification script before it enters a pack; for doctrine-only skills a frontmatter lint plus a prompt-eval fixture is the proposed minimum (see Q1).
- **Credential-shaped strings:** 15 skills matched the credential regex. Manual review found no live secret values: hits are Secret Manager *names* (`platform--...`, `admin--...`), test fixtures (`ghp_123456`, the AWS docs example key, a `BEGIN PRIVATE KEY` marker in a redaction test), or variable names (`token = subscription...`, `token = default_disclosure...`). Paths are listed in Section 7 so they can be re-checked; CI in agent-packs will reject them anyway.
- **Hostnames and project id:** 78 skills embed tenant hostnames, internal ILB IPs, the legacy GCP project id, or registry paths. For KEEP skills these are one-line example strips; for REWRITE skills they disappear with the rewrite. Deployment runbooks (`spoke-*`) carry the bulk and are dropped.
- **Infra shell-outs:** 58 skills reference `kubectl`, 44 reference `gcloud`, 16 the Fleet API. None of these can ship in a spoke pack; the ones kept for the hub are doctrine whose command lines become Control API or MCP calls.
- **Vendored code:** `mermaid` carries a 475 MB `node_modules`; nothing else is vendored. `email-responder` (12.5k lines), `fleet-health` (6.8k), `client-pageforge` (6.6k) and `agent-loop-hardening` (5k) are the large rewrites.

## 3. KEEP (37)

Meets the rule as-is or with trivial sanitization (strip an example hostname, add owner + verification script). Target `spoke-base (office)` means an optional office-documents group on the sandboxed-exec profile; see Q2.

| skill | source | lines | has test? | credentials/hostnames? | decision | target pack | rationale |
|---|---|---:|---|---|---|---|---|
| `agent-collab` | hub+global; seed-shared [std]; **shipped** | 344 | no | none | KEEP | spoke-base | Doctrine only; already shipped in spoke-base |
| `agent-security-hardening` | hub+global; seed-hub | 599 | no | hosts 2 | KEEP | hub | Injection/tenant-boundary doctrine; kubectl lines are attack examples; strip slugs. Also feeds the guardrail package |
| `agentops` | hub+global; seed-shared [std] | 79 | no | hosts 1 | KEEP | hub | Reliability checklist doctrine; strip one hostname |
| `auto/mcp-tool-description-testing` | hub (skills/auto) | 97 | no | internal-ip 1 | KEEP | hub | Doctrine for MCP tool-description eval loop; maps to MCP package test suites |
| `aws-route53` | hub+global; seed-shared | 93 | no | hosts 5 | KEEP | department:IT | MCP-first DNS doctrine (mcp-aws); strip tenant hostnames from examples |
| `brand-extraction` | hub+global; seed-shared [std] | 522 | no | none | KEEP | department:marketing | web_fetch to BRAND.md draft; no infra (wiki seeding wording to update) |
| `cloudflare-dns` | hub+global; seed-shared [std] | 91 | no | hosts 3 | KEEP | department:IT | MCP-first DNS doctrine (mcp-cloudflare); strip tenant hostnames from examples |
| `cron-job-authoring` | hub+global (global differs); seed-shared [std] | 280 | no | none | KEEP | spoke-base | Cost/model doctrine for gateway crons; one kubectl mention in a table to strip |
| `cross-review` | hub+global; seed-shared [std]; **shipped** | 65 | no | none | KEEP | spoke-base | Doctrine only; already shipped in spoke-base |
| `excel-docs` | hub+global; seed-shared [std] | 1409 | yes | none | KEEP | spoke-base (office) | Stdlib-only OOXML writer with test; needs sandboxed exec profile (python3) |
| `fireflies-meeting-analysis` | hub+global; seed-hub | 111 | no | none | KEEP | department:sales | Nightly recipe on mcp-fireflies + mcp-crm + boards MCP; strip slug examples |
| `github-link-hygiene` | hub+global; seed-shared [base/std/full] | 162 | no | none | KEEP | spoke-base | Pure doctrine on link verification; no infra, no hosts |
| `golden-reference-pack` | hub+global; seed-shared [std] | 474 | no | none | KEEP | department:marketing | Visual QA reference doctrine; no infra |
| `google-shopping` | seed-spoke [std] | 41 | no | none | KEEP | spoke-base | MCP usage doctrine (serpapi shopping); rides with serpapi-search |
| `hub-delegation-router` | hub+global; seed-hub | 150 | no | hosts 1 | KEEP | hub | Hub routing doctrine; strip one hostname and Carlos-specific names |
| `marketing-adversarial-critique` | hub+global; seed-shared [std] | 106 | no | none | KEEP | department:marketing | Craft doctrine (vera-critic role); no infra |
| `marketing-art-direction` | hub+global; seed-shared [std] | 157 | no | none | KEEP | department:marketing | Craft doctrine (iris-artdirector); no infra |
| `marketing-design-qa` | hub+global; seed-shared | 178 | no | none | KEEP | department:marketing | Craft doctrine (quinton/vera QA gate); no infra |
| `marketing-diagram-svg` | hub+global; seed-shared [std] | 1056 | yes | none | KEEP | department:marketing | Local SVG kit with selftest; kubectl appears only in a prohibition sentence |
| `marketing-pageforge-author` | hub+global; seed-shared [std] | 129 | no | none | KEEP | department:marketing | Craft doctrine; depends on PageForge tool surface but holds no infra |
| `marketing-team-collaboration` | hub+global; seed-shared [std] | 510 | no | none | KEEP | department:marketing | Collab spine; Planka refs become boards-module MCP calls (wording only) |
| `marketing-wireframe` | hub+global; seed-shared [std] | 253 | no | none | KEEP | department:marketing | Craft doctrine (diana-designer); no infra |
| `mattermost-comms` | hub+global; seed-shared [base]; **shipped** | 830 | no | hosts 1 | KEEP | spoke-base | Doctrine; shipped in spoke-base (one example hostname already stripped in the pack copy) |
| `memory-topology` | hub+global (global differs); seed-shared; **shipped** | 242 | no | none | KEEP | spoke-base | Doctrine; shipped in spoke-base |
| `mermaid` | hub+global; seed-shared [std] | 388 | no | none | KEEP | spoke-base | Fenced-mermaid doctrine keeps; delete the 475 MB vendored node_modules, render.sh only on exec profile |
| `ms-teams-client` | seed-spoke | 146 | no | none | KEEP | department:IT | MCP-only usage doctrine (mcp-ms-teams); replace in-cluster URL with governed gateway |
| `msteams-comms` | hub+global (global differs); seed-shared [base]; **shipped** | 705 | no | none | KEEP | spoke-base | Doctrine; shipped in spoke-base |
| `multi-agent-orchestration` | hub+global; seed-shared [std]; **shipped** | 329 | no | none | KEEP | spoke-base | Doctrine; shipped in spoke-base |
| `outlook-mcp-client` | seed-spoke | 161 | no | none | KEEP | department:sales | MCP-only usage doctrine (mcp-outlook calendar/send); replace in-cluster URL |
| `powerpoint-docs` | hub+global; seed-shared [std] | 2218 | yes | none | KEEP | spoke-base (office) | Stdlib-only OOXML writer with test; needs sandboxed exec profile |
| `product-marketing-foundation` | hub+global (global differs); seed-shared [std] | 182 | no | none | KEEP | department:marketing | Positioning SoT doctrine (pedro-product/sophia); no infra |
| `project-planning` | hub+global; seed-shared [std]; **shipped** | 475 | no | none | KEEP | spoke-base | Doctrine; shipped in spoke-base |
| `serpapi-search` | seed-spoke [std] | 49 | no | none | KEEP | spoke-base | MCP usage doctrine (serpapi web_search); needs mcp-serpapi in requiredMcpServers |
| `sharepoint-client` | seed-spoke | 272 | no | none | KEEP | department:IT | MCP-only usage doctrine (mcp-sharepoint); replace in-cluster URL with governed gateway |
| `twenty-crm` | seed-spoke [std] | 101 | no | hosts 1 | KEEP | department:sales | MCP-only usage doctrine for mcp-crm; strip one tenant hostname |
| `word-docs` | hub+global; seed-shared [std] | 2597 | yes | none | KEEP | spoke-base (office) | Stdlib-only OOXML writer with test; needs sandboxed exec profile |
| `work-topology` | hub+global; seed-shared [std]; **shipped** | 1273 | yes | none | KEEP | spoke-base | Doctrine plus pure-python scripts with a test; shipped in spoke-base |

## 4. REWRITE (65)

Valuable capability that today depends on `kubectl`/`gcloud`/Fleet API/mounted credentials/hard-coded slugs, or duplicates an MCP tool. Target names what it becomes: a pack skill, an MCP tool behind the governed gateway, a module tool surface (PRD 14.2 M8), a hub-side platform worker, or a merged skill.

| skill | source | lines | has test? | credentials/hostnames? | decision | target pack | rationale |
|---|---|---:|---|---|---|---|---|
| `acp-router` | seed-spoke [full] | 246 | no | none | REWRITE | spoke-base | Spoke has no exec; becomes a coding-runner request via Control API (harness choice stays as doctrine) |
| `agent-loop-hardening` | hub+global (global differs); seed-shared [base] | 5047 | yes | hosts 8 | REWRITE | spoke-base | Loop/Done-gate protocol keeps (has tests); Planka card ops via boards MCP, watchdog wake via sidecar; strip 8 hostnames |
| `tenant-a-energy-demo` | tenant | 1893 | no | hosts 29, internal-ip 10 | REWRITE | tenant-local (not packaged) | Tenant sales-demo notes; remove kubectl/openclaw-shared steps (demo spoke is fleet-managed) |
| `auto/bq-billing-cost-attribution` | hub (skills/auto) | 91 | no | none | REWRITE | hub | Cost attribution moves to the cost module (PRD 18); merge into one cost-review skill |
| `auto/cloud-waste-scan` | hub (skills/auto) | 110 | no | hosts 6 | REWRITE | hub | Report-only waste scan via cost module data; merge into cost-review |
| `auto/hub-pulse-visual-smoke` | hub (skills/auto) | 48 | no | hosts 3 | REWRITE | hub | Merge into pulse-screenshot-automation rewrite |
| `auto/plaid-read-only` | hub (skills/auto) | 159 | no | none | REWRITE | MCP server package | Tenant-specific finance read; becomes an mcp-plaid package with risk tiers (department:finance) |
| `auto/spoke-hibernation` | hub (skills/auto) | 538 | no | none | REWRITE | hub | Park/wake is a cost lever; becomes a fleet PR on profile/replicas opened by the hub agent |
| `auto/support-sso-password-reset` | hub (skills/auto) | 144 | no | hosts 6, project-id 1 | REWRITE | hub | Support runbook keeps; becomes Control API identity-tier action, no gcloud |
| `client-akaunting` | hub+global; seed-shared [std] | 294 | no | hosts 7 | REWRITE | module tool surface (books) | API password mounted in pod; mcp-akaunting already exists, skill becomes usage doctrine |
| `client-dashboard` | hub+global; seed-shared [std] | 795 | no | hosts 4 | REWRITE | department:leadership | Pulse publishing via Fleet API/hub pin; becomes Pulse content via Control API (PRD 22.1) |
| `client-pageforge` | hub+global; seed-shared [std] | 6587 | no | none | REWRITE | module tool surface (pageforge) | 6.6k lines, direct GCS bucket access, kubectl cp; becomes the PageForge module MCP tools (M8); absorbs report-builder |
| `client-skill-authoring` | hub+global; seed-shared [std] | 279 | no | none | REWRITE | spoke-base | Rewrite for the pack model: tenant skills dir is writable, promotion is a Control API request, managed skills are signed |
| `create-global-skill` | hub+global; seed-hub | 492 | no | none | REWRITE | hub | Becomes pack-authoring: PR to agent-packs, CI, signed release; no seed image roll |
| `deployment-self-test` | seed-spoke [base] | 724 | yes | internal-ip 1, hosts 1 | REWRITE | module verification (M10) | Becomes per-module verification suites run through MCP tools, result recorded in Control API; drop kubectl/Fleet API |
| `email-responder` | hub+global; seed-shared | 12493 | yes | hosts 297, gsa 6, project-id 2; cred-shaped 1 file(s) | REWRITE | hub | 12.5k lines, 297 hostname hits; hub mailbox handling via MCP mail server or drop (see Q) |
| `email-triage` | hub+global (global differs); seed-shared | 2226 | yes | hosts 4, project-id 1 | REWRITE | platform worker (hub-side) | Needs mail-write creds; runs as hub-side per-tenant ingest worker, agent gets a review MCP tool |
| `filemanager-client` | hub+global; seed-shared [std] | 148 | no | hosts 5 | REWRITE | module tool surface (files) | kubectl get secret for token; becomes file-manager module MCP tools |
| `fleet-health` | hub+global (global differs); seed-shared; seed-hub | 6784 | no | internal-ip 6, hosts 4, registry 2, gsa 1; cred-shaped 4 file(s) | REWRITE | hub | 6.8k lines of kubectl/argocd/Fleet API; Reliability agent reads Control API telemetry instead |
| `gcp-cost-security` | hub+global; seed-hub | 294 | no | registry 3, gsa 1 | REWRITE | hub | Hub agent has no cloud IAM; cost via cost module, IAM/RBAC via policy CI; merge into cost-review |
| `gcp-docs` | hub+global; seed-hub | 115 | no | hosts 2 | REWRITE | hub | Hub docs site edits become coding-runner PRs; strip hostnames |
| `ghost-cms` | hub+global; seed-shared | 791 | no | hosts 18 | REWRITE | module tool surface (site) | Admin API keys in pod, 18 hostnames; becomes CMS module tools (Ghost then site platform) |
| `github-agent-lifecycle` | hub+global (global differs); seed-hub | 165 | no | none | REWRITE | hub | Card-to-PR loop keeps; runner Job via Control API, evidence in Control API not Planka |
| `github-client` | hub+global; seed-shared [std] | 199 | no | none | REWRITE | department:IT | Mounted PAT violates ADR-002; becomes mcp-github read tools |
| `github-write` | hub+global; seed-hub | 1744 | yes | project-id 3; cred-shaped 1 file(s) | REWRITE | hub | PAT via gcloud + local git; becomes coding runner with GitHub App token via Control API (has test to port) |
| `gmail-client` | seed-spoke | 797 | no | project-id 2 | REWRITE | department:sales | DWD/WI mail access must be hub-side (PRD 15); becomes mcp-gmail read tools. **Done 2026-09-26:** `departments/sales` 0.1.4 `gmail-client` over the six read tools (agent-packs #87); send/draft/modify and `gcal.py` not ported (Google Workspace parity plan GW08, GW-D4) |
| `gmail-ingest` | seed-spoke | 1005 | no | hosts 7, gsa 1, project-id 1 | REWRITE | platform worker (hub-side) | Ingest with integration creds runs hub-side per tenant (PRD 15); not a spoke skill. Deferred to the RAG platform plan's connectors (Google Workspace parity GW-D8); `gmail-crm-ingest` covers the CRM half |
| `google-docs` | hub+global; seed-shared [std] | 3469 | no | hosts 3 | REWRITE | spoke-base (office) | SA key file in pod; keep write_doc.py content model, auth moves to mcp-google-workspace. **Done 2026-09-26:** the content model is `mcp-gdrive`'s markdown renderer (an earlier change) and the skill is `spoke-base` group `google-workspace` (agent-packs #86); no separate server (GW-D1) |
| `google-drive-client` | hub+global; seed-shared [std] | 720 | no | internal-ip 3, hosts 1 | REWRITE | spoke-base (office) | SA key / broker token in pod; becomes mcp-gdrive tools. **Done 2026-09-26:** skill `google-drive` in group `google-workspace` (agent-packs #86) |
| `google-sheets` | hub+global; seed-shared [std] | 266 | no | none | REWRITE | spoke-base (office) | Reuses Drive DWD token; becomes mcp-google-workspace sheets tools. **Done 2026-09-26:** `gdrive_sheet_*` tools in `mcp-gdrive` (an earlier change) and skill `google-sheets` in group `google-workspace` (agent-packs #86) |
| `google-slides` | hub+global; seed-shared [std] | 3496 | yes | hosts 1 | REWRITE | spoke-base (office) | SA key in pod; keep builder + verify_slide.py, auth via MCP. Google Workspace parity GW09, only on Casey's yes |
| `google-workspace` | seed-spoke | 435 | no | hosts 5 | REWRITE | department:IT | Admin DWD SA (identity tier); becomes mcp-google-admin with hub-side creds and approval flow |
| `hub-fleet-comms` | hub+global; seed-hub | 791 | no | internal-ip 2; cred-shaped 1 file(s) | REWRITE | hub | Hub-to-spoke messaging via Control API directive/message; drop kubectl exec fallback |
| `hub-pulse-dashboard-design` | hub+global; seed-hub | 968 | no | hosts 7 | REWRITE | hub | Pulse framework doctrine keeps; strip 7 hostnames and hub-VM paths |
| `incident-commander` | seed-spoke [std] | 141 | no | none | REWRITE | hub | Severity workflow keeps; tickets and comms via Control API |
| `k8s-fault-tree` | hub+global; seed-hub | 492 | no | registry 3 | REWRITE | hub | Diagnostic trees keep; kubectl commands become read-only k8s MCP calls |
| `model-perf-audit` | hub+global (global differs); seed-hub | 637 | no | none | REWRITE | hub | Model Ops audit via LiteLLM/Control API telemetry instead of kubectl log scrape |
| `module-deploy-commissioning` | hub+global; seed-hub | 204 | no | none | REWRITE | hub | G1-G6 gates survive as M10 commissioning; Control API record replaces Planka cards |
| `onlyoffice-spreadsheet` | hub+global; seed-shared [std] | 153 | no | hosts 1 | REWRITE | module tool surface (files) | kubectl exec into bridge pod; folds into file-manager module tools |
| `openclaw-diagnostics` | hub+global (global differs); seed-shared | 720 | no | none | REWRITE | hub | Gateway health checklist keeps; runs as sidecar probes + read-only logs MCP |
| `openclaw-gateway-update` | hub+global; seed-hub | 108 | no | none | REWRITE | hub | Canary-first upgrade doctrine becomes Deployment-agent pin-bump PRs (13.4) |
| `outlook-client` | seed-spoke | 441 | no | hosts 4 | REWRITE | department:sales | Graph app-only creds mounted in spoke; becomes mcp-outlook read tools (Entra mail-read app) |
| `outlook-ingest` | seed-spoke | 1501 | no | hosts 7 | REWRITE | platform worker (hub-side) | Same as gmail-ingest; hub-side worker |
| `planka-api-client` | hub+global; seed-shared [std] | 583 | no | hosts 6, internal-ip 1 | REWRITE | module tool surface (boards) | API keys via ESO/env; mcp-planka exists, skill becomes usage doctrine |
| `pulse-screenshot-automation` | hub+global; seed-shared [std] | 307 | no | hosts 12, internal-ip 2; cred-shaped 1 file(s) | REWRITE | hub | Keycloak password via gcloud SM; becomes hub verification via MCP screenshot tool |
| `rag-search` | hub+global; seed-shared [std] | 194 | no | none | REWRITE | spoke-base | RAG_TOKEN inline today; becomes mcp-rag tool via governed gateway |
| `recall` | hub+global; seed-shared [mempalace] | 1512 | no | none | REWRITE | spoke-base (mempalace profile) | Fusion doctrine keeps; RAG_TOKEN/MemPalace direct calls become MCP tools behind the gateway |
| `report-builder` | tenant | 123 | no | hosts 2 | REWRITE | module tool surface (pageforge) | Tenant-authored; merge into client-pageforge rewrite, strip tenant URLs |
| `report-skill-bug` | hub+global; seed-shared [base] | 124 | no | none | REWRITE | spoke-base | Fleet API /support POST becomes a Control API request (category skill-bug) |
| `screenshots` | seed-spoke | 79 | no | none | REWRITE | MCP tool | Playwright in-pod needs exec; becomes an MCP screenshot tool (merge pulse-screenshot-automation + hub-pulse-visual-smoke) |
| `session-concurrency-guardrails` | hub+global; seed-shared [base] | 105 | no | none | REWRITE | spoke-base | Keep the write-lock doctrine; move kubectl log/exec/restart ladder to sidecar diagnostics |
| `social-video-transcription` | tenant | 236 | no | none | REWRITE | department:marketing | OPENAI_API_KEY in pod; transcription via LiteLLM, download on exec profile; merge into youtube-transcript |
| `spoke-admin-provision` | seed-spoke [std] | 4062 | no | none | REWRITE | spoke-base | Persona self-service becomes a Control API create-persona request writing the overlay; merges client-agent-provision + openclaw-agent-provision |
| `spoke-admin-standing` | seed-spoke [base] | 109 | no | hosts 1 | REWRITE | spoke-base | Spoke-admin standing rules survive; restart/support/pin paths become Control API self-service |
| `spoke-daily-friction` | seed-spoke [base] | 2212 | yes | none | REWRITE | spoke-base | Nightly friction digest keeps (has test); submit via Control API feedback endpoint instead of Fleet API |
| `spoke-deploy-lifecycle` | hub | 119 | no | none | REWRITE | hub | Only skill with an owner; becomes spoke-onboarding doctrine: fleet PR, canary order, M10 commissioning record |
| `spoke-docs` | hub+global; seed-shared [std] | 111 | no | hosts 3 | REWRITE | module tool surface (docs) | Docs lane router; docs become tenant content repo + docs module with CI build |
| `spoke-docs-public` | hub+global | 283 | no | hosts 6, registry 2 | REWRITE | module tool surface (docs) | kubectl set image / gcloud builds; edits via git MCP or coding runner, deploy via Argo |
| `spoke-docs-wiki` | hub+global | 228 | no | hosts 3, registry 2 | REWRITE | module tool surface (docs) | Same as spoke-docs-public |
| `spoke-documenso` | seed-spoke [std] | 418 | no | hosts 9, internal-ip 1 | REWRITE | module tool surface (e-sign) | Token via gcloud SM, kubectl checks; becomes Documenso module MCP tools |
| `spoke-fleet-comms` | seed-spoke [base] | 386 | no | none | REWRITE | spoke-base | Fleet API token + /support flow becomes Control API requests; keep hub-message etiquette |
| `support-triage` | hub+global; seed-hub | 816 | no | internal-ip 4, hosts 2, project-id 1; cred-shaped 2 file(s) | REWRITE | hub | Support agent drains Control API requests; absorbs skill-feedback-triage |
| `website-infra` | tenant | 395 | no | hosts 29 | REWRITE | tenant-local (not packaged) | Tenant's own AWS site; 29 hostnames, AWS keys in pod; keep as tenant skill using mcp-aws |
| `youtube-management` | hub+global; seed-shared [std] | 632 | no | hosts 1 | REWRITE | department:marketing | Per-spoke OAuth refresh token in pod; becomes mcp-youtube with hub-side OAuth |
| `youtube-transcript` | hub+global; seed-shared [std] | 368 | no | none | REWRITE | department:marketing | yt-dlp/ffmpeg need exec profile; Drive upload via MCP; merge social-video-transcription |

## 5. DROP (63)

Obsolete, duplicate, hub-internal process grind, credentials/hostnames beyond repair, or superseded by the platform (sidecar + Argo, Control API, fleet PRs, module packages).

| skill | source | lines | has test? | credentials/hostnames? | decision | target pack | rationale |
|---|---|---:|---|---|---|---|---|
| `1password` | tenant | 41 | no | none | DROP | - | Self-declared retired stub |
| `auto/hub-admin-sso-gate` | hub (skills/auto) | 102 | no | hosts 1, internal-ip 1 | DROP | - | Caddy/oauth2-proxy on hub VM; layer removed |
| `auto/hub-docs-ro-brightwire` | hub (skills/auto) | 70 | no | none | DROP | - | Tenant-specific read-only clone hack with integration token |
| `auto/hub-secret-manager-admin-fix` | hub (skills/auto) | 33 | no | none | DROP | - | One-off Secret Manager fix; hub agent holds no SM rights |
| `auto/hub-serpapi` | hub (skills/auto) | 274 | no | cred-shaped 1 file(s) | DROP | - | Direct SerpApi client with admin key; duplicates mcp-serpapi |
| `auto/mattermost-allowlist-diagnostics` | hub (skills/auto) | 60 | no | none | DROP | - | kubectl diagnostic; fold one paragraph into mattermost-comms |
| `auto/planka-domain-loop` | hub (skills/auto) | 147 | no | none | DROP | - | Planka-as-hub-bus adapter; Control API records replace hub Planka process |
| `auto/pulse-spoke-image-roll` | hub (skills/auto) | 140 | no | registry 3, project-id 1, hosts 1 | DROP | - | Image roll via Cloud Build/kubectl; versions.yaml pin bump |
| `auto/skill-authoring-quality-pilot` | hub (skills/auto) | 30 | no | none | DROP | - | Replaced by agent-packs CI lint |
| `auto/skill-catalog-limits-note` | hub (skills/auto) | 17 | no | none | DROP | - | 15-line OpenClaw tip; fold into pack README |
| `auto/skill-seed-sot-reminder` | hub (skills/auto) | 15 | no | none | DROP | - | Seed SoT reminder obsolete under signed packs |
| `auto/spoke-birth-module-gate` | hub (skills/auto) | 93 | no | hosts 1 | DROP | - | Pre-handoff gate replaced by M10 verification suite |
| `auto/spoke-canary` | hub (skills/auto) | 156 | no | none | DROP | - | Canary/park doctrine folds into openclaw-gateway-update rewrite and profiles |
| `auto/spoke-config-safe-edit` | hub (skills/auto) | 102 | no | none | DROP | - | Edits the openclaw-config Secret; base config is immutable in Axle |
| `browser-automation` | hub+global (global differs); seed-shared [base] | 90 | no | none | DROP | - | Symlink to the OpenClaw built-in extension skill; ships with the runtime, not a pack |
| `client-agent-provision` | hub+global; seed-shared [std] | 472 | no | project-id 1 | DROP | - | Hub/operator-era kubectl provisioning; merged into spoke-admin-provision rewrite |
| `database-ops` | seed-spoke [std] | 200 | no | none | DROP | - | Spoke agents hold no DB credentials (ADR-002); module data via MCP |
| `docs-edit` | hub+global; seed-hub | 19 | no | none | DROP | - | Alias stub |
| `docs-site` | hub+global; seed-hub | 16 | no | none | DROP | - | Alias stub |
| `docusaurus-client` | hub+global; seed-shared [std] | 22 | no | hosts 1 | DROP | - | Alias stub |
| `docusaurus-edit` | hub+global; seed-hub | 17 | no | none | DROP | - | Alias stub |
| `fireflies` | seed-spoke | 172 | no | none | DROP | - | Uses retired op CLI; mcp-fireflies + fireflies-meeting-analysis supersede |
| `fleet-broadcast` | hub+global; seed-hub | 35 | no | none | DROP | - | Self-declared deprecated; hub-fleet-comms supersedes |
| `fleet-heartbeat` | seed-spoke [base] | 227 | no | internal-ip 1 | DROP | - | Replaced by the runtime sidecar heartbeat |
| `gateway-perf-heal` | hub+global; seed-hub | 391 | no | none | DROP | - | Self-heal loop; replaced by sidecar + Argo |
| `gateway-restart-safety` | hub+global; seed-shared | 221 | no | none | DROP | - | kubectl rollout restart doctrine; replaced by sidecar directives + Argo |
| `hub-diagnostics` | hub+global; seed-hub | 1324 | no | internal-ip 16, hosts 9 | DROP | - | Diagnoses hub VM/Docker/Caddy layer that Axle removes (PRD 7.3) |
| `hub-planka-api` | hub+global; seed-hub | 357 | no | hosts 6, internal-ip 5, project-id 3; cred-shaped 1 file(s) | DROP | - | Direct Planka REST with SM tokens; mcp-planka has parity |
| `hub-secret-manager` | hub+global; seed-hub | 173 | no | project-id 1 | DROP | - | gcloud SM hygiene; Control API/Terraform own secrets |
| `hub-to-hub-comms` | hub+global; seed-hub | 82 | no | internal-ip 1; cred-shaped 1 file(s) | DROP | - | Cross-cloud peer hub compare with gcloud/Fleet API; out of v1 scope (see Q) |
| `local-model-client` | tenant | 125 | no | none | DROP | - | Historical Mac Studio notes; retired path |
| `marketing-skill-distribution` | hub+global; seed-shared [std] | 89 | no | none | DROP | - | Mirrors skills into workspaces; signed packs supersede |
| `mattermost-boards` | seed-spoke | 252 | no | none | DROP | - | Focalboard via bot token; deprecated upstream, no module |
| `offline-seed` | hub+global; seed-hub | 83 | no | none | DROP | - | skill-seed init container pattern replaced by signed pack image |
| `onepassword-migration` | hub+global; seed-hub | 147 | no | project-id 4; cred-shaped 1 file(s) | DROP | - | One-time migration completed; embeds project id |
| `openclaw-agent-provision` | hub+global; seed-shared [std] | 709 | no | none | DROP | - | gcloud/kubectl agent birthing; merged into spoke-admin-provision rewrite |
| `pod-provisioning` | hub+global (global differs); seed-hub | 26 | no | none | DROP | - | Self-declared deprecated stub |
| `project-loop` | hub+global; seed-hub | 84 | no | none | DROP | - | Planka-bus head entry; same as planka-domain-loop |
| `rbac-auditor` | seed-spoke [std] | 87 | no | none | DROP | - | Needs kubectl; RBAC owned by Terraform + policy CI |
| `secrets-access` | seed-spoke [base] | 152 | no | none | DROP | - | gcloud secrets from a spoke; replaced by Control API and server-side credential injection |
| `skill-feedback-triage` | hub+global; seed-hub | 123 | no | internal-ip 2; cred-shaped 1 file(s) | DROP | - | Merged into support-triage rewrite |
| `skills-sync` | tenant | 125 | no | none | DROP | - | Pushes workspace skills to an external repo; pack model + Control API promotion supersede |
| `spoke-akaunting` | hub+global (global differs); seed-hub | 290 | no | hosts 9, project-id 7, registry 1 | DROP | - | Akaunting deploy runbook; books module package |
| `spoke-core` | hub+global; seed-hub | 294 | no | gsa 2, hosts 2, project-id 1 | DROP | - | Namespace/Cloud SQL/secrets provisioning; Terraform + spoke chart |
| `spoke-crm` | hub+global (global differs); seed-hub | 960 | no | hosts 21, registry 2, gsa 1, project-id 1; cred-shaped 1 file(s) | DROP | - | Twenty deploy runbook; becomes the CRM module package |
| `spoke-diagnostics` | hub+global (global differs); seed-hub | 1319 | no | internal-ip 1 | DROP | - | kubectl per-service checks; replaced by sidecar health + M10 verification suites |
| `spoke-docusaurus` | hub+global; seed-hub | 286 | no | hosts 10, registry 1 | DROP | - | Hub provisioning of docs sites; docs module chart |
| `spoke-drive` | hub+global; seed-hub | 326 | no | gsa 5, hosts 5 | DROP | - | SA key minting; integration onboarding is a fleet PR + Secret Manager (PRD 15) |
| `spoke-gateway-image` | hub+global; seed-hub | 199 | no | registry 2 | DROP | - | Image build/roll via kubectl apply; versions.yaml + Argo |
| `spoke-ghost` | hub+global; seed-hub | 386 | no | hosts 22, project-id 2 | DROP | - | Ghost deploy runbook; CMS module package |
| `spoke-keycloak` | hub+global; seed-hub | 307 | no | hosts 21, project-id 4; cred-shaped 1 file(s) | DROP | - | Realm/OIDC provisioning; Terraform + module SSO wiring |
| `spoke-mattermost` | hub+global; seed-hub | 402 | no | hosts 37, project-id 2 | DROP | - | mmctl/kubectl exec configuration; chart + Control API channel self-service |
| `spoke-openclaw` | hub+global (global differs); seed-hub | 806 | no | project-id 1, registry 1, hosts 1 | DROP | - | Writes openclaw.json/agents via kubectl; base config is read-only, overlays via Control API |
| `spoke-openwebui` | hub+global; seed-hub | 408 | no | hosts 12, registry 2; cred-shaped 1 file(s) | DROP | - | Deploy runbook with gcloud SM; module package |
| `spoke-pageforge` | hub+global; seed-hub | 295 | no | gsa 7, hosts 2, registry 1 | DROP | - | Bucket/SA provisioning; PageForge module package |
| `spoke-planka` | hub+global; seed-hub | 252 | no | hosts 12 | DROP | - | Planka deploy runbook; boards module package |
| `spoke-pulse` | hub+global; seed-hub | 466 | no | hosts 26, registry 1 | DROP | - | kubectl apply manifests; Pulse chart + Argo |
| `spoke-rag` | hub+global; seed-hub | 743 | no | registry 2, project-id 1; cred-shaped 1 file(s) | DROP | - | RAG deploy runbook; hub-side RAG package |
| `sso-proxy` | hub+global; seed-hub | 265 | no | hosts 8, project-id 2 | DROP | - | kubectl get secret + gcloud; module SSO wiring in chart |
| `test-probe` | tenant | 7 | no | none | DROP | - | Test fixture |
| `trello` | seed-spoke | 99 | no | none | DROP | - | Third-party board via API keys in env; no module, tiny; re-add as MCP package on demand |
| `vault` | hub+global; seed-hub | 124 | no | hosts 2 | DROP | - | Vaultwarden CLI; Vaultwarden retired per audit |
| `vpc-networking-audit` | hub+global; seed-hub | 286 | no | registry 2 | DROP | - | gcloud read audit; Terraform + policy CI own networking |

## 6. Department packs proposal

Department packs compose on `spoke-base` (PRD 14). Clusters below are inferred from skill names and content and mapped to the Brightwire personas; items marked (?) are uncertain. Only KEEP and REWRITE skills appear. Every department pack also inherits the `spoke-base (office)` group (`excel-docs`, `word-docs`, `powerpoint-docs`, `google-docs`, `google-drive-client`, `google-slides`, `google-sheets`) if Q2 is answered yes.

| Pack | Personas | Skills (KEEP) | Skills (REWRITE) | Required MCP servers |
|---|---|---|---|---|
| `departments/legal` | maria-legal | `word-docs`, `sharepoint-client` (?) | `spoke-documenso`, `filemanager-client`, `outlook-client` (mail read) (?) | e-sign module, files module, mcp-sharepoint, mcp-outlook |
| `departments/marketing` | sophia-marketing, diana-designer, iris-artdirector, vera-critic, pedro-product (?) | `marketing-adversarial-critique`, `marketing-art-direction`, `marketing-design-qa`, `marketing-pageforge-author`, `marketing-wireframe`, `marketing-team-collaboration`, `golden-reference-pack`, `product-marketing-foundation`, `brand-extraction`, `marketing-diagram-svg`, `mermaid` | `client-pageforge`+`report-builder`, `ghost-cms`, `youtube-transcript`+`social-video-transcription`, `youtube-management`, `screenshots`, `spoke-docs*` (public docs lane) | pageforge module, site module, docs module, mcp-youtube, screenshot tool |
| `departments/finance` | francisco-finance | `excel-docs` | `client-akaunting`, `onlyoffice-spreadsheet`, `google-sheets`, `auto/plaid-read-only` (?) | books module, files module, mcp-plaid (?) |
| `departments/sales` | santiago-sales, marcos-markets | `twenty-crm`, `outlook-mcp-client`, `fireflies-meeting-analysis`, `serpapi-search`, `google-shopping` | `gmail-client`, `outlook-client`, `email-triage` (hub-side worker, review tool) | mcp-crm, mcp-fireflies, mcp-outlook, mcp-gmail, mcp-serpapi |
| `departments/it` | tomas-it | `sharepoint-client`, `ms-teams-client`, `aws-route53`, `cloudflare-dns` | `github-client`, `google-workspace`, `website-infra` (tenant-local) (?), `acp-router` (coding-runner request) | mcp-sharepoint, mcp-ms-teams, mcp-aws, mcp-cloudflare, mcp-github, mcp-google-admin |
| `departments/leadership` | luciano-leadership, baruch-leadership, diego-delivery (?), quinton-quality (?) | `project-planning`, `work-topology`, `cross-review` (already base) | `client-dashboard` (Pulse), `recall`, `rag-search`, `planka-api-client` (boards), `agent-loop-hardening`, `incident-commander` (?) | boards module, mcp-rag, MemPalace via gateway |

Notes: `diego-delivery`, `pedro-product` and `quinton-quality` do not map cleanly to the six named packs; the proposal folds delivery/quality into `leadership` (boards, planning, review) and product into `marketing` (positioning SoT). A seventh `departments/delivery` pack is the alternative (Q5). `spoke-admin-provision`, `spoke-admin-standing`, `spoke-fleet-comms`, `report-skill-bug`, `spoke-daily-friction`, `client-skill-authoring`, `session-concurrency-guardrails` rewrite into `spoke-base` because every spoke's admin persona needs them regardless of department.

## 7. Flags to re-check (paths only)

Credential-shaped matches, all judged placeholders or fixtures on manual review:

- `/home/casey/.openclaw/skills/auto/hub-serpapi/index.js`
- `/home/casey/.openclaw/skills/email-responder/scripts/_build_mime.py`
- `/home/casey/.openclaw/skills/fleet-health/scripts/fleet-diagnostic-produce.sh`
- `/home/casey/.openclaw/skills/fleet-health/scripts/fleet-main-agent-contract-residual.sh`
- `/home/casey/.openclaw/skills/fleet-health/scripts/fleet-residual-ticket.sh`
- `/home/casey/.openclaw/skills/fleet-health/scripts/template-drift-nag.sh`
- `/home/casey/.openclaw/skills/github-write/tests/test-github-write.sh`
- `/home/casey/.openclaw/skills/hub-fleet-comms/scripts/collab-dialogue.sh`
- `/home/casey/.openclaw/skills/hub-planka-api/SKILL.md`
- `/home/casey/.openclaw/skills/hub-to-hub-comms/SKILL.md`
- `/home/casey/.openclaw/skills/onepassword-migration/SKILL.md`
- `/home/casey/.openclaw/skills/pulse-screenshot-automation/SKILL.md`
- `/home/casey/.openclaw/skills/skill-feedback-triage/SKILL.md`
- `/home/casey/.openclaw/skills/spoke-crm/SKILL.md`
- `/home/casey/.openclaw/skills/spoke-keycloak/SKILL.md`
- `/home/casey/.openclaw/skills/spoke-openwebui/SKILL.md`
- `/home/casey/.openclaw/skills/spoke-rag/SKILL.md`
- `/home/casey/.openclaw/skills/support-triage/SKILL.md`
- `/home/casey/.openclaw/skills/support-triage/scripts/bind-ticket-fastpath.sh`

The legacy project id appears verbatim in: `auto/pulse-spoke-image-roll`, `auto/support-sso-password-reset`, `client-agent-provision`, `email-responder`, `email-triage`, `github-write`, `gmail-client`, `gmail-ingest`, `hub-planka-api`, `hub-secret-manager`, `onepassword-migration`, `spoke-akaunting`, `spoke-core`, `spoke-crm`, `spoke-ghost`, `spoke-keycloak`, `spoke-mattermost`, `spoke-openclaw`, `spoke-rag`, `sso-proxy`, `support-triage`. None of them is a KEEP.

## 8. Decisions for Casey

**Q1. Verification bar for doctrine-only skills.** 30 of the 37 KEEP skills are prose with no script to test. Accept a frontmatter lint (owner, description, no hosts/creds, size cap) plus one prompt-eval fixture per skill as the "test or verification script", or require a behavioural eval before any doctrine skill enters a pack?

**Q2. Office documents in spoke-base.** `excel-docs`/`word-docs`/`powerpoint-docs` are clean stdlib scripts with tests but need python on a sandboxed exec profile, and the Google Docs/Slides/Sheets/Drive family needs an `mcp-google-workspace` server. Ship them as an optional `spoke-base (office)` group gated on profile, or make them department-pack-only?

**Q3. Web search in spoke-base.** `serpapi-search` and `google-shopping` are MCP doctrine but would make `mcp-serpapi` a required server for every spoke (today `requiredMcpServers: []`). Include in spoke-base, or move to sales/marketing packs?

**Q4. email-responder (12.5k lines).** It runs the hub governance mailbox with DWD impersonation on the hub VM. Rewrite it onto an MCP mail server for the hub Support agent, or drop it and let the Control API request queue replace email as an intake channel?

**Q5. Seventh pack for delivery/product/quality.** Fold diego-delivery, pedro-product and quinton-quality into leadership/marketing as proposed, or define `departments/delivery` (boards, loop hardening, commissioning, cross-review)?

**Q6. Tenant-local skills.** `website-infra` and `tenant-a-energy-demo` are Brightwire business knowledge that embeds AWS/hostname detail. Leave them in the tenant skills directory (unsigned, tenant-owned, credentials via MCP), or drop them and re-author under a department pack?

**Q7. hub-to-hub-comms and the Azure peer hub.** Dropped here as out of v1 scope (PRD 21 enterprise template covers a second hub later). Confirm, or keep a read-only status-compare doctrine in the hub pack?

**Q8. Planka as hub process bus.** `project-loop`, `planka-domain-loop`, `hub-planka-api` and the hub side of `agent-loop-hardening` assume Planka cards are the hub's work ledger; the PRD (M10) says the Control API is the record. Confirm the drop, and confirm Planka stays only as a tenant boards module with `planka-api-client` rewritten to MCP doctrine?

## 9. Implementation status (2026-09-21)

Decisions taken (Casey, 2026-09-21): **Q1** frontmatter lint + one prompt-eval fixture per
doctrine skill is the verification bar (behavioural evals later); **Q2** office documents are an
optional `spoke-base` group, on for `standard`/`regulated`, off in `lite`; **Q3** web search goes
to the sales and marketing packs; **Q4** `email-responder` dropped (Control API intake + mail
MCP tools); **Q5** a seventh `departments/delivery` pack for diego/pedro/quinton; **Q6**
`website-infra` and `tenant-a-energy-demo` stay tenant-local, unsigned; **Q7** `hub-to-hub-comms`
dropped; **Q8** Planka-as-hub-bus skills dropped, Planka remains a tenant module.

### Shipped

| Pack | Version, digest | Skills shipped | Personas |
|---|---|---|---|
| `spoke-base` | 0.1.0, `sha256:034c2917b9962a34625e1a51482dfb9c8852dab0b82ad528bf90985bc23b0049` (agent-packs #3, Cloud Build 9b08c8b7) | 21: KEEP 11 (`agent-collab`, `cross-review`, `mattermost-comms`, `memory-topology`, `msteams-comms`, `multi-agent-orchestration`, `project-planning`, `work-topology`, `cron-job-authoring`, `github-link-hygiene`, `mermaid`); REWRITE 7 (`acp-router`, `session-concurrency-guardrails`, `client-skill-authoring`, `report-skill-bug`, `spoke-fleet-comms`, `spoke-admin-standing`, `spoke-admin-provision`); office group 3 (`excel-docs`, `word-docs`, `powerpoint-docs`, with tests) | `default` (admin seat) |
| `hub` | 0.1.0, `sha256:c24ade66fc094c1906a42c521b1b43e8a3bcb16dd5f4359fd5f6376b0a583c92` (agent-packs #4, Cloud Build 7210746e); not deployed (Phase 6) | 20 own + 12 inherited: KEEP 4 (`agent-security-hardening`, `agentops`, `hub-delegation-router`, `mcp-tool-description-testing`); REWRITE 16 covering 19 legacy rows (`support-triage`+`skill-feedback-triage`, `support-sso-password-reset`, `hub-fleet-comms`, `fleet-health`, `k8s-fault-tree`, `openclaw-diagnostics`, `incident-commander`, `spoke-onboarding`←`spoke-deploy-lifecycle`, `openclaw-gateway-update`, `module-deploy-commissioning`, `spoke-hibernation`, `model-perf-audit`, `cost-review`←`bq-billing-cost-attribution`+`cloud-waste-scan`+`gcp-cost-security`, `pack-authoring`←`create-global-skill`, `github-agent-lifecycle`+`github-write`, `hub-docs-authoring`←`gcp-docs`) | Carlos `main`, Sonya, Mateo, Diego, Miguel, Gabriela (Governance, PRD 9.2) |
| `departments/marketing` | 0.1.0, `sha256:0d4dcc761cbb13f32a3726fa477c32a1c75b3550d029f903fc444850a9a69387` | 10 KEEP (`brand-extraction`, `golden-reference-pack`, `marketing-adversarial-critique`, `marketing-art-direction`, `marketing-design-qa`, `marketing-diagram-svg`, `marketing-pageforge-author`, `marketing-team-collaboration`, `marketing-wireframe`, `product-marketing-foundation`; `mermaid` is base) | sophia-marketing, diana-designer, iris-artdirector, vera-critic |
| `departments/it` | 0.1.0, `sha256:0e90c3895fcdcedd42f1a3a2525dd801cf976eb6f8421b5ea9d779a50848bbca` | 4 KEEP (`aws-route53`, `cloudflare-dns`, `ms-teams-client`, `sharepoint-client`) | tomas-it |
| `departments/sales` | 0.1.0, `sha256:0e9dca72b19234ad9b205b39cc7d58748c2aba3cc56ba75e16de1bcd973bf057` | 5 KEEP (`twenty-crm`, `outlook-mcp-client`, `fireflies-meeting-analysis`, `serpapi-search`, `google-shopping`) | santiago-sales, marcos-markets |
| `departments/delivery` | 0.1.0, `sha256:ad5c67b3123dee7f7bb43995d126156e7cba24714fa0cb84c1ee154bb9ba8ea3` | 0 own (planning, work-topology, cross-review from base) | diego-delivery, pedro-product, quinton-quality |
| `departments/legal` | 0.1.0, `sha256:2640eb51ed9fba59d77eae97dc5a01aa44a5aaa9193e50531920938862ff13c3` | 0 own (`word-docs` via office group) | maria-legal |
| `departments/finance` | 0.1.0, `sha256:b7d4ccac1e5ff1bb30eaff37c100b5bb571a4552379b50ee1f85f0b2563a467c` | 0 own (`excel-docs` via office group) | francisco-finance |
| `departments/leadership` | 0.1.0, `sha256:84cd13c1dcacb0115144daa3e5efcbcd17959ab986b149e511e5a420c17ec590` | 0 own | luciano-leadership, baruch-leadership |

All images live under `us-central1-docker.pkg.dev/<project>/axle-images/packs/…`, cosign-signed
with `axle/cosign`; every `pack.yaml` is signed into `pack.sig`. Department and hub packs
`extend: spoke-base` and are flattened by `tools/compose-pack.sh` before signing.

Format v1 hardening shipped with agent-packs #3: `schemas/pack.schema.json`,
`tools/validate-pack.py`, `tools/lint-skill.sh`, `tools/eval-skill.sh` (static fixtures; live
eval TODO), `tools/compose-pack.sh`, one `cloudbuild.yaml` for every pack, CI on every pack.
Chart support for profile-gated groups: an earlier change (`pack.groups`, `profiles.*.packGroups`).

### Still TODO (REWRITE rows not yet shipped), by target

| Target | Rows | Blocker / plan |
|---|---|---|
| `spoke-base` | `agent-loop-hardening` (5k lines; loop grammar keeps, card ops move to boards MCP, watchdog to sidecar), `spoke-daily-friction` (submit via Control API `support` request), `rag-search`, `recall` (mempalace profile) | rag-search/recall need `mcp-rag` and a MemPalace gateway tool; the two large rewrites need a design pass |
| `spoke-base (office)` | `google-docs`, `google-sheets`, `google-slides`, `google-drive-client` | need `mcp-google-workspace` (server package + hub-side credentials). 2026-09-26: shipped as group `google-workspace` over `mcp-gdrive` (no exec), not in `office`; `google-slides` waits for GW09 |
| `hub` | `hub-pulse-dashboard-design` (strip 7 hostnames), `pulse-screenshot-automation`+`hub-pulse-visual-smoke`+`screenshots` (MCP screenshot tool) | Pulse doctrine rewrite; screenshot MCP tool does not exist |
| `departments/marketing` | `youtube-transcript`+`social-video-transcription`, `youtube-management` (`mcp-youtube`), `client-pageforge`+`report-builder` (PageForge module tool surface), `ghost-cms` (site module), `spoke-docs*` (docs module) | module tool surfaces (PRD 14.2 M8) not built yet |
| `departments/it` | `github-client` (`mcp-github` read), `google-workspace` (`mcp-google-admin`, identity tier) | server packages |
| `departments/sales` | `gmail-client`, `outlook-client` (read tools), `email-triage` (hub-side worker + review tool) | `mcp-gmail`; hub-side ingest workers (PRD 15) |
| `departments/leadership` | `client-dashboard` (Pulse content via Control API) | Pulse content API doctrine |
| `departments/finance` | `client-akaunting` (books module doctrine), `onlyoffice-spreadsheet` (files module), `auto/plaid-read-only` (`mcp-plaid`) | module tool surfaces |
| `departments/legal` | `spoke-documenso` (e-sign module), `filemanager-client` (files module) | module tool surfaces |
| module verification | `deployment-self-test` → per-module verification suites | M10 (partly covered by `modules/*/verify`) |
| platform worker | `email-triage`, `gmail-ingest`, `outlook-ingest` | hub-side per-tenant ingest workers (PRD 15) |

### Deviations from the triage as written

- `serpapi-search` and `google-shopping` (KEEP → spoke-base in Section 3) shipped in
  `departments/sales` per Q3; `departments/marketing` declares `serpapi` in
  `requiredMcpServers` without carrying the two skills (a second copy would duplicate the
  doctrine; marketing personas get web search through the sales pack on a combined tenant pack).
- `pedro-product` and `quinton-quality` sit in `departments/delivery` (Q5) although their craft
  skills (`product-marketing-foundation`, `marketing-design-qa`) ship in `marketing`; the
  marketing bench references them by persona id.
- Hub `gcp-docs` became `hub-docs-authoring`, `create-global-skill` became `pack-authoring`,
  `spoke-deploy-lifecycle` became `spoke-onboarding`; `github-write` folded into
  `github-agent-lifecycle`; the three cost rows merged into `cost-review` (names changed to
  match what they now do).
- `mermaid` ships doctrine only: `scripts/render.sh` and the vendored `mermaid-cli` were
  dropped (no exec, no npm egress on spokes) instead of "render.sh only on exec profile".
- The Governance persona is named "Gabriela — Governance" (naming doctrine: first name + title).
- The `litellm-end-user` plugin `dist` still carries legacy internal-IP defaults (fail-open,
  overridden by the chart's `pluginConfig`); the source of truth is `axle/plugins`, so the
  cleanup is an axle change, not a pack edit.
- Multi-department composition (one tenant, several departments on one spoke) is not
  supported by `compose-pack.sh` yet (one level of `extends`); the Brightwire migration needs a
  tenant pack that unions the departments.
