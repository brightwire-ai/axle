# Standard Remote MCP Server Integrations & Spoke-Level Platform Improvement Opt-In: product requirements

<!--
Template: docs/templates/prd-template.md. A PRD says what and why; the implementation plan
(docs/templates/plan-template.md) says how. Every factual claim about the current state carries
a source. Planned things are labelled planned. No secret values, hostnames, addresses, bucket
or project names, digests, or tenant business content.
-->

| Field | Value |
|---|---|
| Status | approved v0.2 (owner approved recommended decisions + `deploymentTier: testbed` verification on 2026-12-15) |
| Author | Antigravity, for Hub Admin / Core Owner |
| Critic | Pending independent cross-model review |
| Plan | [Remote MCP Integrations & Spoke Opt-In implementation plan](../plan/remote-mcp-integrations-plan.md) |
| Parent | `brightwire-ai/axle#2122` (opt-in read-only observer MCP tokens); `docs/prd/observer-mcp-handoff-prd.md` (`#2263`/`#2274`); `docs/prd/hub-mediated-spoke-handoff-prd.md` (`#2266`/`#2270`); `docs/prd/pulse-integrations-page.md`; `docs/prd/software-factory-module-prd.md`; `brightwire-ai/axle#2285` (`roles.md`); `brightwire-ai/axle#2303` (Hub Pulse `/admin/secrets` refactor) |
| Date | 2026-12-15 |
| Cost estimate | dev: USD 430 (cap USD 645), ~4h human review · run: USD 0/month incremental (reuses `governed-gateway`, `control-api`, and `pulse`; section 9) |

## 1. Problem and goals

Axle already gives spoke and hub admins a standard **Admin → Integrations** workflow in Pulse for built-in SaaS integrations (Microsoft Teams, Outlook, SharePoint, Gmail, Mercury), where credentials stay in Secret Manager and every tool call passes through `governed-gateway` with per-tenant isolation, rate limits, and audit logs.

Connecting a spoke to an external **remote MCP server** (`streamable-http`), however, has no first-class integration path today. Whether a spoke needs read-only access to **another Axle Hub's observer MCP** (`https://mcp.example.com/mcp`) or a **third-party MCP server** (GitHub, Linear, Notion, Sentry, PostHog, etc.), an operator must manually edit `spokes/<slug>/values.yaml` (`secrets.extra`, `gateway.extraEnv`, `gateway.baseConfigOverrides.mcp.servers`), edit `egress-allowlist.yaml`, and provision secrets out of band.

At the same time, two complementary gaps surfaced while rolling out `#2122` and `#2274`:

1. **No ChatGPT/Claude-style browser connect flow without leaking full `hub-admin` privileges:** `mcp-axle` already supports RFC 9728 OAuth 2.1, but signing in via browser OAuth as a `hub-admins` human exchanges for a full `hub-admin` session (including merges, approvals, and secrets). Giving a spoke (or local CLI coding agent) an owner's interactive OAuth session breaks isolation and blurs the owner-approval boundary documented in `brightwire-ai/axle#2285` (`roles.md`).
2. **No spoke-level "Help improve Axle" telemetry opt-in:** Observer tokens (`axo_...`) are currently hub-wide. On a multi-tenant hub, enabling an observer token exposes all spokes on that hub equally rather than letting individual spokes opt in (or stay completely invisible) to sharing platform diagnostics and redacted runtime logs so certified maintainers can proactively identify bugs and platform improvements.

| Goal | Evidence of success |
|---|---|
| G1 Remote MCP servers are first-class spoke integrations | A spoke admin or hub admin opens **Pulse → Admin → Integrations → Remote MCP Servers**, adds a server by URL (or preset), tests and discovers its tools, selects read-only tools, and connects—with zero Helm edits, zero `gcloud` commands, and zero pod restarts. |
| G2 Credentials never enter spoke pods | Remote MCP credentials (Bearer tokens, API keys, `axo_...` observer tokens, OAuth 2.1 refresh tokens) live only in Secret Manager (`int--remote-<id>--<slug>--*`) and are injected by `governed-gateway` at call time. |
| G3 Safe 1-click browser auth without owner impersonation | Third-party RFC 9728 / OAuth 2.1 servers connect via server-side PKCE + DCR. Pasting an Axle Hub `mcp-axle` URL automatically routes to **Axle Observer Consent** (minting a scoped, revocable `axo_...` token), never a full `hub-admin` Keycloak OAuth session. |
| G4 Read-only by default with hard hub enforcement | `governed-gateway` enforces `mode: read-only` by default (using MCP `annotations.readOnlyHint` + an explicit `allowedTools` list), audits every tool call, and gates non-read-only tools or non-allowlisted hosts behind Hub Admin approval. |
| G5 Spoke-level "Help improve Axle" opt-in | Each spoke has an explicit default-off opt-in control (`telemetryOptIn`: `off` \| `config` \| `logs` \| `handoff`) enforced by Control API so observer tokens can inspect opted-in spokes while non-consenting spokes remain completely hidden on shared hubs. |
| G6 Clean alignment with `#2285` and Software Factory | Maintainer coordination stays strictly on GitHub Issues and the maintenance spoke's own Planka board (never a deployment's Hub Planka), using the Software Factory card contract (`## BRIEF` / `## SCOPE` / `## VERIFY`, `sf-evidence`) across both cloud runners and `#2285` local CLI coding lanes. |

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Built-in spoke integrations UI | Pulse Admin → Integrations (`IntegrationsPanel`) renders dedicated tiles (Teams, Mercury, Microsoft permissions) plus write-only credential entry (`IntegrationCredentials`) backed by `POST /api/secrets/:name/value` for keys declared in `INTEGRATION_KEYS`. | `brightwire-ai/axle:services/pulse/components/integrations-panel.tsx`; `brightwire-ai/axle:services/control-api/src/integration-keys.js` |
| Hub-governed MCP proxy | `governed-gateway` proxies spoke loopback calls (`http://127.0.0.1:8090/mcp/<server>`) using tenant JWT + `X-Axle-Persona`, enforcing per-persona tool policy (`policy.ts`), rate limits (`ratelimit.ts`), and audit logs (`audit.ts`), with credentials mounted server-side. Only static built-in servers in `services/mcp/*` are routed today. | `brightwire-ai/axle:services/governed-gateway/src/server.ts`; `brightwire-ai/axle:services/governed-gateway/src/policy.ts` |
| Direct spoke `streamable-http` MCP | `charts/axle-spoke/templates/configmaps.yaml` supports `mcp.servers.<name>` with `transport: streamable-http` and `headers: { Authorization: "Bearer ${ENV}" }` via `gateway.baseConfigOverrides`, plus `secrets.extra` and `gateway.extraEnv`. Requires manual fleet PRs and mounts the token in the spoke pod env. | `brightwire-ai/axle:charts/axle-spoke/templates/configmaps.yaml`; `brightwire-ai/axle:charts/axle-spoke/values.yaml` |
| `mcp-axle` OAuth 2.1 vs observer tokens | `mcp-axle` serves `/.well-known/oauth-protected-resource` (RFC 9728) for human `hub-admin` OAuth sessions (`exchange.js`), and separately verifies scoped `axo_...` observer tokens online via `GET /api/observer-tokens/self` (`#2122`, `#2274`). No browser consent flow exists to mint `axo_...` on redirect. | `brightwire-ai/axle:services/mcp-axle/src/server.js`; `brightwire-ai/axle:services/mcp-axle/src/exchange.js` |
| Observer token scope granularity | `axo_...` tokens scope by API capability (`OBSERVER_CONFIG_REPOS_SCOPES`, `OBSERVER_DEFAULT_SCOPES`, `observer:logs`, `secrets:read-meta`, `observer:handoff`), but apply to all tenants on the hub (`GET /api/tenants`, `GET /api/fleet/model-auth/overview`, `GET /api/tenants/:slug/*`). No per-spoke opt-in filter exists yet. | `brightwire-ai/axle:services/control-api/src/scopes.js`; `brightwire-ai/axle:services/control-api/src/app.js` |
| Hub Pulse `/admin/secrets` | Metadata-only + write-only for existing `axle-kind=placeholder` and declared `int--*` names. Issue `#2303` tracks refactoring `/admin/secrets` for direct create, update, and audited view/copy. | `brightwire-ai/axle:services/control-api/src/secrets.js`; `brightwire-ai/axle#2303` |
| Maintainer lanes and Software Factory | PR `#2285` defines `roles.md` (primary maintainers, hub admin bots, coding agents, independent auditor) and proposes local CLI tools connecting through `mcp-axle` with dedicated Keycloak service clients and `agent_profile`. The Software Factory PRD defines the card contract (`## BRIEF`, `## SCOPE`, `## VERIFY`) and `sf-evidence` gates. | `brightwire-ai/axle#2285`; `brightwire-ai/axle:docs/prd/software-factory-module-prd.md` |

## 3. P0 preliminary research

### 3.1 Questions this PRD depends on

| # | Question | Answer (with source) | Status |
|---|---|---|---|
| Q1 | Why not connect spokes directly to `mcp-axle` via its existing RFC 9728 browser OAuth flow? | `services/mcp-axle/src/exchange.js` exchanges a `hub-admins` human OAuth login into a full `hub-admin` session (merges, approvals, secrets). Giving that token or refresh token to a spoke violates spoke isolation and `#2285`'s no-owner-impersonation rule. Axle-to-Axle browser connect must instead mint a scoped `axo_...` observer token via a dedicated Observer Consent screen. | answered |
| Q2 | Can `governed-gateway` proxy arbitrary approved remote `streamable-http` MCP servers without per-server container builds? | Yes. `services/governed-gateway/src/passthrough.ts` and `server.ts` already proxy JSON-RPC MCP traffic with JWT auth, policy filtering, and audit logging. A generic `remote-mcp` adapter can route `/mcp/remote/:connectorId` using connector metadata from Control API and credentials from Secret Manager. | answered |
| Q3 | Can a spoke add a read-only remote MCP server without a Helm PR or gateway pod restart? | Yes, if the spoke sidecar refreshes the list of enabled remote MCP connectors from Control API (or proxies a unified `/mcp/remote/:id` route through `governed-gateway`), matching how dynamic capabilities already work without baking credentials into `values.yaml`. | answered |
| Q4 | How can a shared multi-tenant hub let one spoke opt in to "Help improve Axle" without exposing other spokes on the same hub? | Store a per-tenant `telemetry_opt_in` level (`off` default) on the tenant record (or fleet value) and filter all `observer`-principal reads (`GET /api/tenants`, `GET /api/tenants/:slug/*`, `GET /api/fleet/model-auth/overview`, pod logs) in Control API so non-opted-in tenants are omitted (`404` on direct slug read). | answered |
| Q5 | Does a maintenance spoke need access to a deployment's Hub Planka board to coordinate local CLI agents? | No. Deployment Hub Planka boards stay strictly Hub Admin + Hub Admin Assistant only. Maintenance coordination uses GitHub Issues and the maintenance spoke's own Planka board, aligned with `#2285` and the Software Factory card contract. | answered |

### 3.2 What was read

- `brightwire-ai/axle:services/pulse/components/integrations-panel.tsx` and `integration-credentials.tsx`
- `brightwire-ai/axle:services/control-api/src/integration-keys.js` and `secrets.js`
- `brightwire-ai/axle:services/governed-gateway/src/server.ts`, `policy.ts`, `passthrough.ts`, and `audit.ts`
- `brightwire-ai/axle:services/mcp-axle/src/server.js`, `exchange.js`, and `allowed-tools.js`
- `brightwire-ai/axle:charts/axle-spoke/templates/configmaps.yaml` and `deployment-gateway.yaml`
- `brightwire-ai/axle:docs/prd/observer-mcp-handoff-prd.md` (`#2263`/`#2274`) and `hub-mediated-spoke-handoff-prd.md` (`#2266`/`#2270`)
- `brightwire-ai/axle:docs/prd/software-factory-module-prd.md`
- `brightwire-ai/axle#2285` (`roles.md` and `#issuecomment-7756237824`)
- `brightwire-ai/axle#2303` (Hub Pulse `/admin/secrets` refactor)

### 3.3 Exit

`plan_ok`. All owner decisions in Section 10 (plus `deploymentTier: testbed` verification) were approved at their recommended picks on 2026-12-15.

## 4. Users and scenarios

- **Spoke Admin (customer or internal workspace):** Opens **Pulse → Admin → Integrations → Remote MCP Servers**, pastes the URL of an external MCP server (e.g., Linear, Notion, Sentry, GitHub), clicks **Authenticate** (OAuth 2.1) or enters an API key, reviews the discovered read-only tools, and clicks **Enable**. Separately, may toggle **"Help improve Axle"** (off by default) to opt their spoke's platform diagnostics and redacted runtime logs in so certified maintainers can spot platform bugs and enhancements.
- **Hub Admin (deployment owner / operator):** Controls hub-level policy (`remoteMcp.enabled`, `remoteMcp.allowedHosts`, `remoteMcp.allowWriteTools`), approves requests for new hosts or write tools in the Hub Queue, and approves **Axle Observer Consent** requests in one click when connecting a remote maintenance spoke to their hub.
- **Maintenance Spoke `main` Agent (Owner's single point of contact):** Inspects opted-in hubs and spokes via its read-only Remote MCP observer connectors (zero customer business data, zero Hub Planka access, zero deployment mutations), synthesizes recurring issues and improvement ideas into GitHub Issues and Software Factory cards on the maintenance spoke's own board, delegates builds to cloud runners or `#2285` local CLI coding agents (`Claude Code`, `Antigravity`), and rolls up status and `tier:red` escalations to the owner in one place.

## 5. Requirements

| # | Requirement | Priority | Acceptance |
|---|---|---|---|
| F1 | **Remote MCP connector registry in Control API:** Add `remote_mcp_connectors` table (`id`, `slug`, `name`, `url`, `auth_mode`, `mode`, `allowed_tools`, `allowed_personas`, `status`, `created_by`, `updated_at`) and authenticated human routes (`GET/POST/DELETE /api/tenants/:slug/remote-mcp`). Gated behind `remoteMcp.enabled` (chart default `false`). | must | Control API unit tests verify default-off `404`, tenant isolation, and schema validation. |
| F2 | **SSRF-safe server-side tool discovery (`POST /api/tenants/:slug/remote-mcp/discover`):** Probes the remote MCP server (`tools/list`) from Control API/gateway, rejecting non-HTTPS URLs, private/loopback/link-local/metadata IPs, and private-IP redirects. Returns tool names, descriptions, and read-only classification (`annotations.readOnlyHint` + read-verb heuristic). | must | SSRF test matrix blocks `http://`, `127.0.0.1`, `169.254.169.254`, `10.0.0.0/8`, `*.svc.cluster.local`, and redirect-to-private-IP. |
| F3 | **Hub-governed Remote MCP proxy in `governed-gateway`:** Add generic `/mcp/remote/:connectorId` route that validates tenant JWT + `X-Axle-Persona`, loads connector policy, injects the Secret Manager credential (`tenant--<slug>--REMOTE_MCP_<ID>`) at call time, filters `tools/list`, enforces `allowed_tools` + `mode: read-only` on `tools/call` (fail closed `403`), rate-limits per spoke, and emits metadata-only audit events. | must | `governed-gateway` tests prove cross-tenant denial, read-only tool blocking, credential non-leakage, and audit recording. |
| F4 | **First-class Pulse UI (`RemoteMcpTile` in Admin → Integrations):** Add a **Remote MCP Servers** tile alongside Gmail/Outlook/SharePoint/Mercury supporting **Add MCP Server** (Name, URL, Auth mode, Test & Discover Tools, read-only tool checklist), status badges (`Connected`, `Needs re-auth`, `Disabled`), **Manage tools**, and **Disconnect** (immediate revoke + secret delete). | must | Pulse component and BFF route tests verify no secrets in SSR/HTML/logs and end-to-end bearer connect flow. |
| F5 | **Auth mode 1 — Static Bearer / API Key (write-only):** Direct atomic Secret Manager create+write (`tenant--<slug>--REMOTE_MCP_<ID>`) from Pulse without `gcloud` or manual placeholder creation (reusing `#2303` write path). | must | Control API + Pulse integration test stores and uses token without returning plaintext. |
| F6 | **Auth mode 2 — OAuth 2.1 + PKCE ("ChatGPT/Claude" flow):** Server-side RFC 9728 / RFC 8414 discovery, RFC 7591 Dynamic Client Registration (with static client fallback), PKCE `state` + `code_verifier` stored in Postgres, `/api/remote-mcp/oauth/callback` exchanging and storing `{ accessToken, refreshToken, expiresAt }` in Secret Manager (`tenant--<slug>--REMOTE_MCP_<ID>`), and automatic token refresh with `needs_reauth` status on refresh failure. | must | OAuth flow unit tests cover PKCE mismatch rejection, state expiry, token refresh, and zero token leakage in URLs or logs. |
| F7 | **Auth mode 3 — Safe 1-click Axle Observer Consent:** `mcp-axle` advertises `axle_observer_consent_url` in `/.well-known/oauth-protected-resource`. When an admin pastes an Axle Hub MCP URL, Pulse detects it and refuses generic `hub-admin` OAuth, redirecting instead to the target hub's `/admin/observer-consent` page where the target `hub-admin` approves a scoped `axo_...` token (**Config & repos only** default + optional `observer:handoff` + TTL) delivered via one-time server-to-server exchange code (never in a query string). | must | Consent flow tests verify full `hub-admin` OAuth is refused for spoke connectors and one-time exchange codes cannot be replayed. |
| F8 | **Spoke-level "Help improve Axle" opt-in (`telemetryOptIn`):** Add per-spoke opt-in setting (`off` default \| `config` \| `logs` \| `handoff`) manageable by spoke admin / hub admin in Pulse. Control API filters all `observer` (`axo_...`) tenant-scoped reads (`GET /api/tenants`, `GET /api/tenants/:slug/*`, `GET /api/fleet/model-auth/overview`, pod logs) so spokes with `telemetryOptIn: off` are completely invisible to observer tokens (`404` on direct read). | must | Control API observer isolation test proves `off` spoke is omitted from list/overview and returns `404` on direct pod/log read while opted-in spoke succeeds according to its level. |
| F9 | **Curated read-only starter presets & host governance:** Provide starter presets (Axle Hub Observer, GitHub, Linear, Notion, Sentry, PostHog, Custom URL) and hub-level policy knobs (`remoteMcp.allowedHosts`, `remoteMcp.allowWriteTools` default `false`, `remoteMcp.requireHubApprovalForNewHosts` default `true`). | should | Chart schema tests and policy enforcement tests cover allowlist and write-tool gating. |
| F10 | **Non-production testbed verification (`deploymentTier: testbed` + `testbed-verifier` seat):** Add `hub.deploymentTier` (`production` default \| `testbed`) and `observerTokens.testbedAutoVerify` (default `false`). Only on a `testbed` hub: (a) the hub's HAA (whether workstation-hosted via `observer:handoff` or spoke-hosted via `spokeHandoffs`) may auto-apply signed `verify_build` / `fleet_action_proposal` handoffs while still refusing `secrets:write-value`, IAM, cluster deletes, and unsigned digests; and (b) a Remote MCP connector may opt in to a bounded verification toolset (`tenants_diagnostic_run`, `tenants_pulse_render`, `tenants_site_render`, draft fleet PRs) restricted exclusively to `allowed_personas: ['testbed-verifier']` (never `main` or public-issue-reading seats). | must | Control API and `mcp-axle` tests verify `production` hubs refuse `testbed:verify` (`403`) and `main` persona is denied (`403`). |
| N1 | **Default-off and fail-closed:** `remoteMcp.enabled` defaults `false` in `charts/axle-hub/values.yaml`; `telemetryOptIn` defaults `off` on every spoke; write tools default `false`. | must | Chart and Control API tests confirm zero behavioral change when flags are unset. |
| N2 | **Zero owner-account impersonation (`#2285` invariant):** No spoke connector or CLI agent ever receives or refreshes a human `hub-admin` OAuth session. | must | Security regression test in `mcp-axle` and `control-api`. |
| N3 | **Zero customer business data in observer telemetry:** `telemetryOptIn` exposes only platform config, health, releases, and (when `logs` opted in) redacted gateway/sidecar runtime logs—never business MCP data (Gmail, Outlook, SharePoint, Drive, CRM, Books, chat transcripts) and never secret values. | must | Route-matrix and redaction tests confirm business data endpoints remain `403` for `observer` tokens. |
| N4 | **Layering law:** Core code, charts, schemas, and docs contain zero tenant slugs, hostnames, or customer project IDs. | must | `bash ci/lint.sh layering` exits `0`. |
| X1 | out of scope: Exposing a deployment's Hub Planka board to maintenance spokes or external coding lanes | — | Hub Planka remains strictly Hub Admin + Hub Admin Assistant only; maintenance coordination stays on GitHub Issues and the maintenance spoke's own board (`#2285`). |
| X2 | out of scope: Unbounded autonomous writes to external SaaS MCP servers without Hub Admin approval | — | Read-only default; write tools require explicit opt-in and approval. |
| X3 | out of scope: Replacing built-in governed MCP servers (`services/mcp/gmail`, `sharepoint`, `outlook`, etc.) | — | Built-in servers retain domain-specific guards (DWD, attachment scanning, folder allowlists); Remote MCP complements them for any external `streamable-http` MCP server. |

## 6. Decisions and alternatives

| Decision | Chosen | Alternatives rejected and why |
|---|---|---|
| Execution path | Hub-governed proxy via `governed-gateway` (`/mcp/remote/:id`) as the default | Direct token mount in every spoke pod (`secrets.extra` + `gateway.extraEnv`): exposes credentials inside spoke pods, requires per-spoke `egress-allowlist.yaml` edits, and bypasses hub tool policy and audit. |
| Axle-to-Axle browser connect | Dedicated **Axle Observer Consent** (`/admin/observer-consent`) minting a scoped `axo_...` token via one-time exchange code | Standard Keycloak `hub-admin` OAuth: grants full hub-admin privileges (`repos_pull_merge`, `requests_approve`, `secrets:*`) to spoke agents, violating isolation and `#2285`. |
| Spoke opt-in granularity | Per-spoke `telemetryOptIn` (`off` \| `config` \| `logs` \| `handoff`) enforced in Control API | Hub-only `observerTokens.enabled`: forces all spokes on a multi-tenant hub to share the same visibility posture, preventing selective customer opt-in. |
| Default tool posture | `mode: read-only` with discovered tool checklist | Allow all remote tools by default: unsafe because many 3rd-party MCP servers bundle destructive write/delete tools behind broad OAuth scopes. |
| Maintainer coordination | Single POC (`main` on the maintenance spoke) dispatching via Software Factory cards on GitHub Issues + the maintenance spoke's own Planka board | Sharing a deployment's Hub Planka board with maintainers: mixes platform development with deployment operations and leaks customer hub tickets. |

## 7. Risks and guardrails

- **SSRF against internal cluster or cloud metadata:** Mitigated by strict HTTPS-only validation, DNS resolution check refusing RFC1918/loopback/link-local/metadata CIDRs on both initial requests and redirects, and hub-level host allowlists.
- **Mislabelled write tools on third-party MCP servers:** Mitigated by requiring explicit tool allowlisting (`allowedTools` populated from `discover`) rather than blindly trusting `readOnlyHint` alone, plus hub audit logs and per-spoke rate limits.
- **OAuth token exfiltration or CSRF during browser connect:** Mitigated by server-side PKCE (`S256`), single-use short-lived `state` bound to `(user, tenant, connectorId)`, Secret Manager storage only, and zero tokens in URL query strings or browser storage.
- **Accidental exposure of non-consenting spokes on a shared hub:** Mitigated by failing closed (`telemetryOptIn: off` default) in Control API observer filters so any spoke without explicit opt-in is omitted from every observer response.
- **Rollback:** Setting `remoteMcp.enabled: false` disables all remote MCP proxy routes immediately; disconnecting a connector destroys its Secret Manager credential immediately; setting a spoke's `telemetryOptIn: off` hides it from observer tokens immediately.

## 8. Rollout and verification

1. **Phase 0 (Live today):** Manual direct wiring of `axle-hub-observer` on the maintenance spoke via `axo_...` (`#2122`, `#2274`) proves the read-only + `observer:handoff` workflow end to end.
2. **Phase 1 — Spoke-level "Help improve Axle" opt-in (`telemetryOptIn`):** Control API per-spoke observer filtering + Spoke Pulse opt-in toggle (`off` default). Small, independent, high-trust win.
3. **Phase 2 — Hub-governed Remote MCP adapter + Static Bearer Tile:** `remote_mcp_connectors` table, SSRF-safe `/discover`, `governed-gateway` `/mcp/remote/:id` proxy, dynamic spoke registration, and Pulse `RemoteMcpTile` (sharing `#2303`'s atomic Secret Manager write path).
4. **Phase 3 — 1-click Browser OAuth 2.1 + PKCE:** Control API OAuth broker (RFC 9728 / RFC 8414 / RFC 7591) + token refresh + Pulse **Authenticate** button.
5. **Phase 4 — 1-click Axle Observer Consent & Starter Presets:** Target Hub Pulse `/admin/observer-consent` one-time exchange flow + curated read-only presets (Axle Hub Observer, GitHub, Linear, Notion, Sentry, PostHog).

**Merge class:** Phases 1–4 touch Control API auth/secrets, `governed-gateway` proxy/policy, and `mcp-axle` OAuth metadata (`tier:red` / `merge-red-held`, Core Owner merge). This PRD is docs-only.

## 9. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development (LLM spend, runner minutes, human hours) | USD 350 across 4 phases (~10–12 coding units, ~4h human review) | Reuses `governed-gateway` passthrough/policy/audit, Control API `secrets.js`, and Pulse `IntegrationsPanel` | USD 525 |
| Run cost (monthly) | USD 0/month incremental | Runs inside existing `control-api`, `governed-gateway`, and `pulse` pods; Secret Manager storage negligible | USD 0/month |
| Cost avoided or removed | Eliminates per-connector custom MCP containers, manual fleet Helm PRs, manual `gcloud` secret provisioning, and copy-paste triage | Operational time saved per new MCP integration and per opted-in spoke | — |

## 10. Open questions for a human

All blocking questions were decided at their recommended picks by the Core Owner on 2026-12-15:

1. **Spoke-admin self-service vs. Hub-admin-only connector creation (Decided — Option A):** Spoke admins can self-connect **read-only** remote MCP servers on hub-allowlisted hosts (plus Axle hubs via Observer Consent); unknown hosts or any **write tool** route to the Hub Approval Queue.
2. **Dynamic registration vs. GitOps PR for spoke gateway wiring (Decided — Option A):** Dynamic registration via Control API + `governed-gateway` (`/mcp/remote/:id`) — zero Helm PR or gateway pod restart needed to add a read-only MCP server.
3. **Sequencing with `#2303` and `#2285` (Decided — Recommended):** Ship `#2303` (`/admin/secrets` refactor) and Phase 1 (`telemetryOptIn`) first, then Phase 2 (`remote_mcp_connectors` + `governed-gateway` proxy + Pulse `RemoteMcpTile`), then Phase 3 (OAuth 2.1 + PKCE) and Phase 4 (1-click Axle Observer Consent + `deploymentTier: testbed` verification).
4. **Non-production testbed verification (Decided — F10):** Support both autonomous testbed HAA (`observer:handoff` / `spokeHandoffs`) and persona-scoped `testbed-verifier` diagnostics behind `hub.deploymentTier: testbed` (default `production`).

## 11. Sources

- `brightwire-ai/axle#2122` — opt-in read-only observer MCP tokens (`axo_...`)
- `brightwire-ai/axle#2263` / `#2274` — `docs/prd/observer-mcp-handoff-prd.md` (`observer:handoff` async handoff lane & scope presets)
- `brightwire-ai/axle#2266` / `#2270` — `docs/prd/hub-mediated-spoke-handoff-prd.md` (hub-mediated cross-spoke handoff broker)
- `brightwire-ai/axle#2285` — `docs/maintainers/roles.md` and `#issuecomment-7756237824` (per-lane MCP clients & `agent_profile`)
- `brightwire-ai/axle#2303` — Hub Pulse `/admin/secrets` refactor (direct add, update, audited view/copy)
- `brightwire-ai/axle:docs/plan/remote-mcp-integrations-plan.md` — locked 7-unit implementation plan
- `brightwire-ai/axle:docs/prd/software-factory-module-prd.md` — Software Factory card contract and `sf-evidence`
- `brightwire-ai/axle:docs/prd/pulse-integrations-page.md` — Pulse Admin → Integrations architecture
- `brightwire-ai/axle:services/pulse/components/integrations-panel.tsx` and `integration-credentials.tsx`
- `brightwire-ai/axle:services/governed-gateway/src/server.ts`, `policy.ts`, and `passthrough.ts`
- `brightwire-ai/axle:services/mcp-axle/src/server.js` and `exchange.js`
- `brightwire-ai/axle:services/control-api/src/secrets.js`, `scopes.js`, and `integration-keys.js`

## 12. Changelog

- 2026-12-15 — v0.1 initial draft combining standard Remote MCP Server Integrations (Bearer, OAuth 2.1 + PKCE, 1-click Axle Observer Consent), spoke-level "Help improve Axle" telemetry opt-in, and alignment with `#2285`, `#2303`, and the Software Factory contract.
- 2026-12-15 — v0.2 approved: recorded Core Owner decisions for Section 10, added F10 (`hub.deploymentTier: testbed` + `testbed-verifier` seat), aligned Secret Manager key naming (`tenant--<slug>--REMOTE_MCP_<ID>`), and linked locked implementation plan `docs/plan/remote-mcp-integrations-plan.md`.
