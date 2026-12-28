# Pulse admin "Integrations" page: product requirements

| Field | Value |
|---|---|
| Status | draft v0.1 (P0 research done for the current state; product decisions in section 6 are proposals for Casey) |
| Author | your-org-agent (Claude Fable 5.1, coordinator seat) |
| Critic | Gabriela (reviewer persona, different model family); Casey approves |
| Plan | `docs/plan/pulse-integrations-page-plan.md` (written after the P0 research of section 3 closes Q1-Q6) |
| Date | 2026-09-22 |
| Cost estimate | dev: ~2,400 USD LLM + ~40 runner hours + ~6 human hours · run: ~0-15 USD/month (section 9) |

## 1. Problem and goals

A spoke admin who wants their agents to reach Microsoft 365, Google Workspace, Mailgun, Cloudflare or AWS today
opens a ticket with the hub, and a human runs `gcloud secrets create` on the operator seat, edits three fleet
files, and tells the customer's IT admin which Entra permissions to consent to by e-mail. The legacy platform
had a working "Plugins" tab in Pulse (Google one-click OAuth, Microsoft paste-credentials) that wrote Secret
Manager directly from the browser session; Axle forbids that (PRD 22.1) and its Pulse shows the action as
"coming via the Control API". Casey: "connect a Google account or a Microsoft account in a few clicks."

| Goal | Evidence of success |
|---|---|
| G1 A spoke admin connects Microsoft 365 or Google Workspace for the tenant's agents in under ten minutes without a hub operator | Time from "Connect" click to a green status tile, measured in the Control API audit stream; no `casey-actions.md` item for the tenant |
| G2 No credential ever transits the browser, Pulse, or a spoke namespace | Pulse code has no Secret Manager client; the Control API is the only writer of `int--*` secrets; audit event per write |
| G3 The admin can see, per integration, whether it is configured, consented, healthy, and when the secret expires | Status tiles with those four facts, refreshed from the Control API |
| G4 The same page serves the three tenants in flight (tenant-c, tenant-d, tenant-a-energy) and every future spoke | Enabled by a per-spoke feature flag in `pulse-values.yaml`; no per-tenant code |
| G5 The Teams bot rollout (`docs/plan/msteams-bots-plan.md`) loses its manual Azure steps where Microsoft allows it | Azure Bot endpoint and Teams package still manual (Microsoft has no API for consent), but the Entra consent link and the secret hand-off are on the page |

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Axle Pulse admin | Four tabs (status, requests, audit, actions); `integration.enable` and `secrets.manage` listed as pending actions; `integration` is an accepted request kind | `services/pulse/app/admin/admin-panel.tsx`, `lib/control-api-types.ts` (`PENDING_ACTIONS`, `REQUEST_KINDS`) |
| Pulse auth and boundary | NextAuth + Keycloak (`client-<slug>` realm, `pulse` client, groups `pulse-admins`/`pulse-viewers`); calls the Control API with `CONTROL_API_URL` + `CONTROL_API_TOKEN` (tenant token from `tenant--<slug>--CONTROL_API_TOKEN`); performs no Kubernetes or Secret Manager writes | `services/pulse/lib/{auth,config,control-api}.ts`, `docs/prd/axle-platform-prd.md` 22.1, `docs/runbooks/pulse-tenant-content.md` |
| Control API | Principals `hub` (single token) and `tenant` (`axt_<slug>_...`); routes `/api/tenants/:slug/{requests,audit,telemetry,mcp-token,tokens,...}`; request kinds `persona, integration, channel, budget, module-optin, policy, skill-promotion, support`; `integration` has no apply path (`FLEET_KINDS` = budget/module-optin/policy, `OVERLAY_KINDS` = persona); the only Secret Manager writes are token mints under `tenant--`/`platform--`; no `int--` anywhere | `services/control-api/src/{app,auth,requests,gcp,tokens}.js`, `openapi.yaml`, `README.md` |
| Integration credentials | `int--<server>--<slug>--<KEY>` (server-first; IAM prefix condition per MCP server GSA); one ExternalSecret per (tenant, key) in the hub chart, optional projected mount, read at request time; created by hand with `gcloud` (agents' seat denied) or by `tools/migrate/secrets-copy.sh` | `docs/prd/axle-platform-prd.md` 15, `charts/axle-hub/templates/mcp/servers.yaml`, `services/mcp/*/tools.yaml` (`spec.credentials`), fleet `docs/migration/casey-actions.md` |
| Microsoft servers | `ms-teams`, `sharepoint`, `outlook`: client credentials to Graph (`https://graph.microsoft.com/.default`), keys `TENANT_ID, CLIENT_ID, CLIENT_SECRET`; per-server write flags and quotas in fleet `hub/values.yaml`; tenants enabled by list. Legacy used one Entra application per tenant for all three (and, on tenant-c, for the Teams bot too); PRD 15 asks for one application per capability bundle. No Graph permission list is declared in the repo; `outlook` has no `_status` tool | `services/mcp/{ms-teams,sharepoint,outlook}/{tools.yaml,src/graph.ts,src/tenants.ts}`, fleet `hub/values.yaml`, `docs/runbooks/mcp-server-porting.md`, `docs/plan/msteams-bots-plan.md` 2 |
| Google | No Google MCP server, no `int--google*` secret; the office skill family is blocked on `mcp-google-workspace`; PRD 15 says per-tenant service account with domain-wide delegation; the legacy Pulse "Mode D" used per-user OAuth (drive.file, calendar readonly, gmail.send) through a hub OAuth broker | `docs/status/2026-09-21-phase4-packs.md`, `docs/plan/skill-triage-2026-09-20.md`, `docs/prd/axle-platform-prd.md` 15; legacy `pulse` repo branch `feat/plugins-msft-org-creds` (read-only) |
| Mailgun | Platform SMTP relay, `platform--mail--SMTP_*`, per-tenant `SMTP_FROM` override and a hand-off Secret for module charts; not an MCP server and not a tenant credential | `docs/runbooks/platform-mail.md`, `charts/axle-hub/values.yaml` (`mail`) |
| Cloudflare, AWS | MCP servers with `int--cloudflare--<slug>--{CLOUDFLARE_API_TOKEN,...}` and `int--aws--<slug>--{AWS_ACCESS_KEY_ID,AWS_SECRET_ACCESS_KEY,...}`; API tokens pasted by the customer, no OAuth | `services/mcp/{cloudflare,aws}/tools.yaml` |
| Keycloak | One realm per tenant, local users, no identity providers configured (no Google/Microsoft brokering anywhere in the realm bootstrap) | `charts/axle-hub/templates/keycloak/realm-bootstrap-configmap.yaml`, fleet `hub/values.yaml` (`tenantRealms`) |
| Legacy prior art | Pulse "Plugins" tab (legacy repo, unmerged branch): Google per-user OAuth popup via a signed start URL and a hub broker; Microsoft 365 paste card writing `tenant--<slug>--MSFT_*` straight to Secret Manager from the Pulse pod; `MSFT_*` denylist in the generic secrets UI; status = secret existence. Pinned live to two tenants; stomped once by an unrelated image roll | legacy `pulse` repo `app/admin/plugins-tab.tsx`, `app/api/plugins/**`, `lib/plugins/**` (read-only); hub workspace PRD/TDD for `pulse-plugins-msft-org-creds` |
| Teams bot | Separate credential lane (`tenant--<slug>--TENANT_MSTEAMS_*`, spoke gateway); Azure Bot endpoint and Teams app package are portal-only steps | `docs/plan/msteams-bots-plan.md` |

## 3. P0 preliminary research

### 3.1 Questions this PRD depends on

| # | Question | Answer (with source) | Status |
|---|---|---|---|
| Q1 | Can Pulse write integration credentials itself, as legacy did? | No. PRD 22.1 and 12.3: Pulse performs no Secret Manager writes; the Control API "writes no Secrets or Deployments" (12.3). The PRD therefore proposes a narrow, audited exception in the Control API for `int--<server>--<slug>--*` only (D1), which amends 12.3 and needs Casey's approval | answered, decision D1 for Casey |
| Q2 | Microsoft: OAuth admin-consent flow or paste credentials? | Both are needed. Entra's admin-consent endpoint (`/adminconsent`) grants an application's permissions in the customer tenant and redirects back with `tenant` and `admin_consent=True`, but the *client secret* is never returned by any consent flow: with a Brightwire-owned multi-tenant application the secret is Brightwire's (one per bundle, platform-held) and the page only needs consent; with a customer-owned application (today's tenants) the admin pastes tenant id, client id, secret. D2 keeps both paths | answered |
| Q3 | Google: per-user OAuth (legacy Mode D) or per-tenant service account with domain-wide delegation (PRD 15)? | PRD 15 chooses DWD for agents acting for the tenant; DWD needs a Workspace super-admin to register the service account's client id and scopes in the Admin console (no API), plus a `mcp-google-workspace` server that does not exist. Per-user OAuth remains right for "act as me" personal capabilities. D3: DWD for the tenant-level connect (step-by-step with the client id shown), per-user OAuth deferred to a later PRD | answered |
| Q4 | Where do OAuth redirects land? | On the Control API (hub, one public callback route), never on Pulse or the gateway: the callback carries codes/tokens, the Control API holds the platform OAuth client secret and writes the resulting credential to Secret Manager under the tenant's `int--` prefix. Pulse only opens the signed start URL. Reuses the legacy signed-start-URL contract (HMAC over the JSON payload, 10-minute TTL, nonce) | answered |
| Q5 | How does a tile know "consented" and "healthy"? | Consented: the admin-consent callback (`admin_consent=True`) or, for pasted apps, a Graph call that succeeds with the application token (`teams_status` / `sharepoint_status`-style smoke). Healthy: the MCP server's `<name>_status` tool through the governed gateway with the tenant token (outlook lacks one; add). Expiry: Entra secret `endDateTime` via Graph `applications` requires `Application.Read.All`; otherwise the date the admin typed at paste time | answered |
| Q6 | Does Keycloak identity brokering belong here? | No, different concern: brokering is *user* sign-in (Sign in with Microsoft/Google into `client-<slug>`), realm-side, no identity providers exist yet; the Integrations page is *app-level* credentials for agents. They share the Entra application only if Casey wants one application per tenant for both, which PRD 15 argues against. Section 6 D5 keeps them separate and lists brokering as a sibling item | answered |
| Q7 | Which servers can the tenant's profile enable? | `governedGateway.tenants.<slug>.servers` and `mcp.servers.<name>.tenants` in fleet `hub/values.yaml`, edited by fleet PR; the page must show "available to your plan / not enabled / enabled" and the request for a new server stays a fleet PR (PRD 15: "every integration onboarding is a fleet PR plus a tenant request") | answered |

### 3.2 What was read

- `services/pulse/app/admin/{page.tsx,admin-panel.tsx}`, `app/api/admin/**`, `lib/{auth,config,control-api,control-api-types,nav}.ts` — the console, the pending actions, the Control API client.
- `services/control-api/src/{app,auth,requests,gcp,tokens,audit}.js`, `openapi.yaml`, `README.md` — request kinds, principals, the only Secret Manager writes.
- `charts/axle-hub/templates/mcp/servers.yaml`, `services/mcp/*/tools.yaml`, `docs/runbooks/mcp-server-porting.md` — credential mount, keys per server, status tools.
- `docs/prd/axle-platform-prd.md` 12, 15, 22, 22.1 — boundaries this PRD must respect or amend.
- `docs/runbooks/platform-mail.md`, `charts/axle-hub/values.yaml` (`mail`) — Mailgun is platform SMTP.
- `charts/axle-hub/templates/keycloak/realm-bootstrap-configmap.yaml`, fleet `hub/values.yaml` — no identity providers.
- `docs/plan/msteams-bots-plan.md` — the Teams bot lane and what stays manual.
- Legacy (read-only): `pulse` repo branch `feat/plugins-msft-org-creds` (`app/admin/plugins-tab.tsx`, `app/api/plugins/{google,microsoft}/**`, `lib/plugins/**`, `lib/secrets-denylist.ts`), hub workspace `pulse-plugins-msft-org-creds-{prd,tdd-plan}.md`, `runbooks/pulse-plugins-msft-entra-setup.md` (P0 Graph application permission list, paste-field mapping), `m365-mcp-product-surface.md`, `gcp-admin-docs/docs/runbooks/{mcp-ms-teams-transcript-access,outlook-org-read-enable}.md`; `~/docs/hub-audit-2026-09-19.md` finding 6 (secret duplicated into the spoke) and the live-vs-git drift of tenant credentials.
- Microsoft identity platform: admin consent endpoint semantics (`/adminconsent`, returned `tenant`, `admin_consent`); Google Workspace: domain-wide delegation registration is Admin-console only.

### 3.3 Exit

prd_revise after Casey's answers to section 10 (D1 amendment to PRD 12.3, D2 application ownership, D3 Google model); then `plan_ok`. The current-state rows are verified; the design is a proposal.

## 4. Users and scenarios

- **Spoke admin (customer)**, `pulse-admins`: opens Pulse -> Admin -> Integrations; sees tiles for Microsoft 365, Google Workspace, Cloudflare, AWS, Mailgun (sending identity), and the Teams bot; clicks *Connect* on Microsoft 365, is sent to Entra admin consent (or pastes the three values her IT admin gave her), returns to a tile that says *consented, healthy, secret expires 2027-03*; clicks *Test* and sees `teams_list_teams` answer with her teams' names. Nothing she typed is visible again.
- **Customer IT admin**: receives from the page a consent link and a one-page "what you are consenting to" (permission bundle, why, how to revoke); for Google, the service-account client id and the exact scopes to register under domain-wide delegation.
- **Spoke persona (agent)**: unchanged; its MCP calls start succeeding once the credential lands (servers read credentials per request; no restart).
- **Hub admin (Casey)**: approves `integration` requests that fall outside the tenant's plan (new server for the tenant = fleet PR); reads the audit stream (`integration.credential.written`, `integration.consented`, `integration.tested`); never touches `gcloud` for a tenant credential again.
- **Hub personas (Carlos, Sonya)**: answer "is Tenant D's Microsoft integration healthy?" from the Control API read model instead of from Secret Manager.

## 5. Requirements

| # | Requirement | Priority (must / should / could) | Acceptance |
|---|---|---|---|
| F1 | Pulse `/admin?tab=integrations` (nav group `console`) lists the integrations the tenant's profile permits with a status tile each: `not configured / configured / consented / healthy / error`, last check time, secret expiry (when known), and the servers it feeds | must | Tiles render from `GET /api/tenants/:slug/integrations`; a viewer sees tiles read-only; an admin sees actions |
| F2 | Microsoft 365 *Connect*: (a) admin-consent flow for the Brightwire application of the chosen bundle (`teams`, `sharepoint`, `mail-read`, `mail-send`), landing on the Control API callback which records `consented` and, for Brightwire-owned applications, needs no secret from the customer; (b) *Use your own application*: paste Tenant ID, Client ID, Client Secret (Value), optional expiry date, posted to the Control API, which writes `int--<server>--<slug>--*` for every server in the bundle | must | Secret never appears in a Pulse log, response body or Secret Manager name; audit event with actor, tenant, servers, no value |
| F3 | Google Workspace *Connect*: shows the tenant's service account client id (`int--google-workspace--<slug>--*` prepared by the Control API) and the scopes to register under domain-wide delegation; *I have registered it* triggers a test call; per-user OAuth out of scope (X1) | should (blocked on `mcp-google-workspace`) | Test passes once DWD is registered; the page never asks for a service-account key |
| F4 | Cloudflare and AWS: paste API token / access key pair (+ optional account, zone, region, hosted zone), written to `int--cloudflare--<slug>--*` / `int--aws--<slug>--*` by the Control API | must | Same audit and never-echo rules |
| F5 | Mailgun tile: read-only "sending identity" showing the tenant `SMTP_FROM` and the platform relay status; *Request a change* files a `support` request (Mailgun is platform SMTP, not a tenant credential) | could | Tile shows the from address from the Control API tenant record |
| F6 | Teams bot tile: reads `docs/plan/msteams-bots-plan.md` state through the Control API (`tenant--<slug>--TENANT_MSTEAMS_*` present, edge probe result, HealthCheckPolicy present, last inbound turn) and shows the messaging endpoint to paste in Azure; no write (Azure has no API for the Teams channel consent) | should | Tile matches `tools/migrate/teams-verify.sh <slug>` |
| F7 | *Test* per tile: the Control API calls the server's `<name>_status` tool through the governed gateway with the tenant's token and returns pass/fail and a redacted detail | must | `outlook_status` added so every Microsoft server has one |
| F8 | *Disconnect*: the Control API disables the secret versions (not destroy; 30-day undo) and records the event; tiles go back to `not configured` | must | Secret versions `DISABLED`; audit event |
| F9 | Integration requests outside the plan (server not in `governedGateway.tenants.<slug>.servers`) create a `requests` item of kind `integration` whose approval opens the fleet PR that adds the server to the tenant lists (`mcp.servers.<name>.tenants`, `governedGateway.tenants.<slug>.servers`) | must | Existing request UI; `integration` gains an apply path in `FLEET_KINDS` |
| F10 | Consent one-pager per bundle: generated from `services/mcp/<name>/tools.yaml` `spec.credentials` plus a new `spec.permissions` list (Graph application permissions per bundle), rendered as a PDF/HTML link on the tile | should | The list in the repo equals what the Entra application requests |
| N1 | Security: only the Control API writes `int--*`; its GSA gets an IAM condition on `int--` prefix write (Terraform, human-applied); every write, consent, test and disconnect is an audit event; tenant token scope `integrations:write` required (12.2 scoping introduced for this route); the OAuth callback validates `state` (HMAC, nonce, TTL 10 min, tenant bound); PKCE where the provider supports it; no secret value in any response, log or PR | must | Threat review by the reviewer persona + Casey; tests for state tampering, cross-tenant slug, replay |
| N2 | Layering law: Pulse framework image carries no tenant material; the page is enabled by `pulse.config.featureFlags.integrations` in `spokes/<slug>/pulse-values.yaml` (exact boolean; the legacy `"1"` bug) | must | Flag off: route 404 |
| N3 | Credentials land server-first (`int--<server>--<slug>--<KEY>`) so existing IAM conditions and ExternalSecrets keep working; the Control API fans one paste out to every server of the bundle | must | `charts/axle-hub` unchanged for the mount |
| N4 | Availability: a credential written at 10:00 is usable by the agents by 10:01 (ExternalSecret refresh interval) without a pod restart | should | `mcp.refreshInterval` documented; test |
| N5 | Cost: no new always-on workload; the callback and the read model live in the existing Control API | must | Section 9 |
| N6 | Auditability for the hub: `GET /api/tenants/:slug/integrations` readable by hub personas (read scope) so Carlos/Sonya answer status questions without Secret Manager | should | Hub pack tool allowlist |
| X1 | out of scope: per-user "act as me" Google/Microsoft OAuth (legacy Mode D); a later PRD | — | — |
| X2 | out of scope: Keycloak identity brokering (Sign in with Microsoft/Google for humans); sibling item, see D5 | — | — |
| X3 | out of scope: creating the Azure Bot or Google DWD registration by API (no Microsoft/Google API exists for these admin actions); the page guides and verifies. Amended 2026-09-30: the page **builds and serves the Teams app package** (`docs/plan/pulse-teams-package-plan.md`, Microsoft Teams tile); only the upload to the Teams admin center stays manual | — | — |
| X4 | out of scope: hub Pulse; the page is spoke-only (the hub roll-up is `docs/plan/hub-pulse-plan.md` page 8, P2, over a fan-out of this page's read model) | — | — |

## 6. Decisions and alternatives

| Decision | Chosen | Alternatives rejected and why |
|---|---|---|
| D1 Who writes `int--*` | **Approved by Casey 2026-10-09 ("Integrations + placeholders").** The Control API, through one route family, with an IAM condition limiting its GSA to `int--` prefix writes and a mandatory audit event. As built: `POST /api/secrets/:name/value` (people only: a hub admin, or a spoke admin for its own tenant; never agents), after a one-use confirmation bound to the person, the action and the name; it accepts (a) human placeholders (`axle-kind=placeholder`) under `tenant--`/`platform--`/`int--` and (b) declared integration credentials `int--<server>--<slug>--<KEY>` (key from the server manifest), creating the container when absent; never `admin--`, protected names or generated secrets. The value is write-only (answer `{name, version, createdAt}`; audit `secret.value.set` without the value). PRD 12.3 now reads "nothing except human-entered values for placeholders and tenant integration credentials (`int--`), through one audited, confirmed route; never agents". The `/api/tenants/:slug/integrations/*` read model and OAuth flows (F1, F2a, D4) remain to build | Pulse writes Secret Manager (legacy; breaks 22.1, puts a broad IAM grant in every spoke). Fleet PR carrying an encrypted blob (KMS-sealed secrets in git: reviewable but a second secret path and a human merge per credential, i.e. not "a few clicks"). Human `gcloud` (today; the problem statement) |
| D2 Microsoft application ownership | Two paths on the same tile: Brightwire-owned multi-tenant application **per capability bundle** (PRD 15) consented by the customer admin (no customer secret; Brightwire rotates); *or* customer-owned application with pasted credentials (today's three tenants). Both land in `int--<server>--<slug>--*`. The Teams *bot* stays a single-tenant application per spoke in the customer tenant (Microsoft deprecated new multi-tenant bots) | One fat application per tenant for everything (legacy; contradicts PRD 15, one consent grants all; audit finding 6). Only Brightwire-owned (blocks tenants whose IT policy forbids third-party multi-tenant apps). Only paste (no "few clicks") |
| D3 Google model | Per-tenant service account with domain-wide delegation, minimum scopes, guided registration (PRD 15); the page shows client id and scopes and verifies | Per-user OAuth as the tenant integration (legacy Mode D): personal, non-CASA scopes only, does not let the agents act for the tenant; kept for X1 |
| D4 Where OAuth callbacks land | Control API (hub), one public callback per provider; Pulse mints nothing and only opens the signed start URL the Control API returns | Pulse callback (secret in the spoke pod); gateway callback (never: the gateway is the agent) |
| D5 Relation to Keycloak brokering | Separate: brokering is a `tenantRealms[].identityProviders[]` feature for human sign-in; the Integrations page is app credentials. The Entra application for brokering is a separate registration (delegated `openid profile email`) | Reusing the bundle application for user sign-in (mixes delegated and application permissions in one consent; a revoke of one breaks the other) |
| D6 Status model | `not configured -> configured -> consented -> healthy` with `error` as an overlay; consented comes from the callback or a successful Graph app-token call; healthy from the server's `_status` tool | Secret existence only (legacy): green tiles with dead credentials |
| D7 Server availability | Tiles show servers permitted by the tenant's profile; a new server is a `requests` item of kind `integration` that opens the fleet PR (PRD 15) | Self-service editing of `hub/values.yaml` (core path; ADR-006 hard limit) |
| D8 Disconnect semantics | Disable versions, 30-day undo, event | Destroy (legacy): no undo, and the ExternalSecret errors until the next paste |

## 7. Risks and guardrails

- **Tenancy**: the callback and every write take the slug from the tenant token (or from the signed `state`), never from a request body; cross-tenant slug tests; server-first names keep the per-server IAM prefix conditions intact.
- **Secret handling**: values move browser -> Pulse route (TLS, in memory) -> Control API -> Secret Manager; Pulse never logs bodies; the Control API redacts; responses carry names, states and dates only. A `MSFT_*`/`int--` denylist in any generic secrets view (legacy lesson).
- **Blast radius of shared MCP pods**: per-server write flags and daily quotas are process-global today; enabling a tenant changes nobody else's credentials but shares the quota. Documented on the tile; per-tenant quotas are a server change, not this PRD.
- **Consent drift**: the permission list in the repo (`spec.permissions`) must equal the application's manifest; a CI check compares them (Brightwire-owned applications) and the consent one-pager is generated from the same list.
- **Image stomping** (legacy: an unrelated image roll removed the tab): the page ships in the framework image behind a flag; the flag lives in fleet values, so a roll cannot drop it silently.
- **ADR-006 hard limits**: the IAM condition for the Control API GSA and the amendment of PRD 12.3 are human-approved, human-applied (needs-apply PR); hub personas get read access only.
- **Rollback**: flag off per spoke (fleet PR) hides the page; disabling a credential version restores "not configured"; the Control API route family is additive.

## 8. Rollout and verification

1. **P0 close** (this PRD): Casey answers section 10; PRD revised; plan written (`docs/plan/pulse-integrations-page-plan.md`).
2. **Phase 1, canary**: Control API read model + `Test` + paste path for Cloudflare/AWS (no OAuth, no IAM change beyond the `int--` write condition); Pulse page behind the flag on the canary; hub personas read the model. Proof: canary tile goes `not configured -> configured -> healthy` through the UI; audit events present; `teams-verify.sh`-equivalent tile for the Teams bot matches the script.
3. **Phase 2, Microsoft**: paste path for the three Microsoft servers (fan-out to the bundle), `outlook_status`, expiry; then the admin-consent path with the first Brightwire-owned bundle application (`teams`), consented on Brightwire's own tenant first. Proof: tenant-d connects Microsoft 365 through the page instead of `casey-actions.md` 9c-style items; the consent one-pager equals the application manifest.
4. **Phase 3, Google**: after `mcp-google-workspace` exists; DWD guided flow on the canary Workspace.
5. **Phase 4, fleet**: flag on for the migrated tenants in roster order; legacy Plugins tab retired.
Approvers per ADR-006 (4): docs and plan by the reviewer persona, Casey merges; Control API auth/scopes and Terraform by Casey; fleet flags by the routine path.

## 9. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development (LLM spend, runner minutes, human hours) | ~2,400 USD LLM (Control API route family + read model + tests ~900; Pulse page + tiles + tests ~700; Microsoft consent path + one-pager generator ~500; Google guided flow ~300) · ~40 runner hours · ~6 human hours (Casey: decisions, IAM/Terraform apply, Brightwire application registration, two consents) | Comparable Axle units (Control API tenant tokens, Pulse admin panel) landed at 300-600 USD each; six units | 1.5 x |
| Run cost (monthly: compute, storage, egress, third-party) | ~0-15 USD: no new workload; Secret Manager versions (~0.06 USD/version/month, tens of versions); Graph/Google API calls within free quotas; Azure application registrations free | GCP Secret Manager pricing; existing Control API deployment | — |
| Cost avoided or removed | Per tenant onboarding: ~1 h of Casey and ~0.5 h of coordinator time per integration (today's `casey-actions.md` items 5b, 9c, 11); the legacy Pulse Secret Manager IAM grant per spoke; one audit finding (secret duplicated into spoke namespaces) | fleet `docs/migration/casey-actions.md` | — |

## 10. Open questions for a human

1. **D1** (approved by Casey 2026-10-09, "Integrations + placeholders"): may the Control API write `int--<server>--<slug>--*` (audited, IAM prefix-conditioned), amending PRD 12.3? Yes, and human placeholders too; see the D1 row in section 6.
2. **D2**: register Brightwire-owned multi-tenant Entra applications per bundle (Brightwire holds the secrets, customers consent) in addition to the paste path? Which bundles first (`teams`, `sharepoint`, `mail-read`, `mail-send`)?
3. **D3**: confirm domain-wide delegation as the Google model for tenant-level agents, per-user OAuth deferred.
4. Should the three in-flight tenants move from their one-application-per-tenant setup to bundle applications during their cutovers, or after (rotation and re-consent for the customer)?

## 11. Sources

- `brightwire-ai/axle:services/pulse/app/admin/admin-panel.tsx`, `lib/control-api-types.ts`, `lib/control-api.ts`, `lib/auth.ts`, `lib/config.ts`, `lib/nav.ts` — current console, pending actions, auth, flags.
- `brightwire-ai/axle:services/control-api/src/{app,auth,requests,gcp,tokens}.js`, `openapi.yaml`, `README.md` — principals, request kinds, the only Secret Manager writes.
- `brightwire-ai/axle:charts/axle-hub/templates/mcp/servers.yaml`; `services/mcp/{ms-teams,sharepoint,outlook,cloudflare,aws}/tools.yaml`; `services/mcp/*/src/{graph,tenants}.ts` — credential names, mount, auth flow.
- `brightwire-ai/axle:docs/prd/axle-platform-prd.md` 12.2, 12.3, 15, 22, 22.1 — boundaries; `docs/runbooks/{mcp-server-porting,platform-mail,pulse-tenant-content}.md`.
- `brightwire-ai/axle:charts/axle-hub/templates/keycloak/realm-bootstrap-configmap.yaml`; `your-org/fleet-repo:hub/values.yaml` — realms, no identity providers; server tenant lists.
- `brightwire-ai/axle:docs/plan/msteams-bots-plan.md` — the Teams bot lane; `brightwire-ai/axle#178`, `#181`.
- `your-org/fleet-repo:docs/migration/casey-actions.md` — the manual steps this page removes.
- `brightwire-ai/axle:docs/status/2026-09-21-phase4-packs.md`, `docs/plan/skill-triage-2026-09-20.md` — Google server gap.
- `ADR-006` — operating model (approvals, hard limits).
- Legacy, read-only: `pulse` repo branch `feat/plugins-msft-org-creds` (`app/admin/plugins-tab.tsx`, `app/api/plugins/**`, `lib/plugins/**`, `lib/secrets-denylist.ts`); hub workspace `docs/pulse-plugins-msft-org-creds-{prd,tdd-plan}.md`, `docs/runbooks/pulse-plugins-msft-entra-setup.md`, `docs/m365-mcp-product-surface.md`; `gcp-admin-docs/docs/runbooks/{mcp-ms-teams-transcript-access,outlook-org-read-enable}.md`; `~/docs/hub-audit-2026-09-19.md` (finding 6, drift).
- Microsoft identity platform documentation: admin consent endpoint; Google Workspace Admin help: domain-wide delegation.

## 12. Changelog

- 2026-09-22 — v0.1 draft (P0 research phase), PR: this document.
- 2026-10-09 — F2(b) spoke side built (D1): Pulse Admin -> Integrations -> *Use your own credentials*, one form per tenant server of the Control API catalog (Microsoft 365: outlook, sharepoint, ms-teams; Google: gmail, gdrive; akaunting, crm, fireflies, mercury, serpapi), keys exactly as declared. `POST /api/admin/integrations/credentials` (spoke only, `pulse-admin` plus `spoke-admins`) writes each `int--<server>--<slug>--<KEY>` through `POST /api/secrets/:name/value` as the person, one confirmation per name. Pulse keeps the person's tenant realm token for Pulse admins and spoke admins only (`lib/auth.ts`, `lib/human/`). Not built: the bundle fan-out (one paste for all three Microsoft servers) and the optional expiry date, which needs `secretmanager.secrets.update` on `int--` for a label and is left for a decision. Fleet prerequisites per spoke: Control API `controlApi.operator.realms` entry `binding: tenant:<slug>`; tenant realm `pulse` client `audiences: [control-api]` plus a `control-api` client in that realm (the audience mapper needs the client to exist; the chart now passes `audiences` through for tenant clients).

## Appendix A. Design mockup (text)

```
Pulse > Admin > Integrations                                  [Viewer sees tiles, no buttons]

  These connections let your agents act for <Tenant>. Credentials are stored by the platform,
  never shown again, and every change is recorded in the audit log.  [How this works]

  +-----------------------------------+  +-----------------------------------+
  | Microsoft 365                     |  | Google Workspace                  |
  | Teams . SharePoint . Calendar     |  | Drive . Docs . Sheets . Calendar  |
  | * Consented . Healthy             |  | o Not configured                  |
  | Secret expires 2027-03-14         |  | Service account: <client id>      |
  | Last test 09:41 (teams_status ok) |  | Scopes to register: 4  [Copy]     |
  | [Test] [Consent one-pager] [Disconnect] |  | [Connect]  [Guide for your admin] |
  +-----------------------------------+  +-----------------------------------+
  +-----------------------------------+  +-----------------------------------+
  | Cloudflare                        |  | AWS (Route 53)                    |
  | * Configured . Healthy            |  | ! Error: token rejected (10:02)   |
  | Zone: <zone>                      |  | [Replace credentials] [Test]      |
  | [Test] [Disconnect]               |  |                                   |
  +-----------------------------------+  +-----------------------------------+
  +-----------------------------------+  +-----------------------------------+
  | Email sending (platform relay)    |  | Microsoft Teams bot               |
  | From: noreply@<tenant domain>     |  | * Credentials present . Route 401 |
  | Relay healthy                     |  | Endpoint to set in Azure:         |
  | [Request a change]                |  |   https://<host>/api/messages [Copy] |
  +-----------------------------------+  | Last inbound turn: 2 h ago        |
                                         | [Verify]  [Admin guide]           |
                                         +-----------------------------------+

  Connect Microsoft 365 (modal)
    ( ) Consent with your Microsoft admin account   -> opens Entra admin consent in a popup;
        bundle: Teams (list of application permissions, why each)  returns to this page
    ( ) Use an application your IT team registered
        Directory (tenant) ID [__________]  Application (client) ID [__________]
        Client secret Value    [**********]  Expires on [yyyy-mm-dd]
        [Save]  Nothing here is shown again after saving.
```

Not permitted by the plan: a greyed tile with "Not enabled for this workspace. [Request]" (files an `integration` request).
