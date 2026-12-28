# Standard Remote MCP Server Integrations & Spoke-Level Platform Improvement Opt-In: implementation plan

| Field | Value |
|---|---|
| Status | locked (owner approved recommended decisions on 2026-12-15) |
| Author | Antigravity, for Hub Admin / Core Owner |
| Reviewer(s) | Core Owner |
| PRD | `docs/prd/remote-mcp-integrations-prd.md` (`brightwire-ai/axle#2305`) |
| Date | 2026-12-15 |
| Cost estimate | dev: USD 430 (cap USD 645), ~4h review · run: USD 0/month incremental (section 7) |

## 1. Summary

This plan implements first-class **Remote MCP Server Integrations** in Pulse Admin → Integrations (through `governed-gateway` with Secret Manager credentials, read-only defaults, SSRF protection, Bearer / OAuth 2.1 PKCE / 1-click Axle Observer Consent), **spoke-level "Help improve Axle" telemetry opt-in** (`telemetryOptIn`), and **non-production testbed verification** (`deploymentTier: testbed` + `testbed-verifier` seat), sequenced cleanly with Hub Pulse `/admin/secrets` refactor (`brightwire-ai/axle#2303`) and `brightwire-ai/axle#2285` (`roles.md`). It replaces manual Helm `baseConfigOverrides` / `egress-allowlist.yaml` / CLI secret steps for connecting spokes to external `streamable-http` MCP servers.

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Observer MCP tokens & async handoffs | `axo_...` observer tokens (`#2122`), `observer:handoff` (`#2274`), and hub-mediated `spokeHandoffs` (`#2270`) are merged in `main`. Observer reads currently span all tenants on a hub (no per-spoke opt-in filter). | `brightwire-ai/axle:services/control-api/src/scopes.js`; `services/control-api/src/maintainer-handoffs.js`; `services/control-api/src/spoke-handoffs.js` |
| Hub Pulse `/admin/secrets` | Metadata-only + write-only for existing `axle-kind=placeholder` and declared `int--*` keys. Refactor tracked in `#2303` to support direct create, update, and audited view/copy. | `brightwire-ai/axle:services/control-api/src/secrets.js`; `brightwire-ai/axle#2303` |
| Governed Gateway MCP proxy | Proxies static built-in MCP servers (`/mcp/<server>`) with tenant JWT auth, per-persona `policy.ts`, rate limiting, and structured audit events. No generic `/mcp/remote/:connectorId` route exists yet. | `brightwire-ai/axle:services/governed-gateway/src/server.ts`; `services/governed-gateway/src/policy.ts`; `services/governed-gateway/src/passthrough.ts` |
| Pulse Admin → Integrations | `IntegrationsPanel` renders Teams, Mercury, Microsoft permissions, and `IntegrationCredentials`. Hub Admin additionally renders `ObserverTokensTile`. | `brightwire-ai/axle:services/pulse/components/integrations-panel.tsx`; `services/pulse/app/admin/hub-admin-page.tsx` |
| `mcp-axle` OAuth metadata | Serves `/.well-known/oauth-protected-resource` for human `hub-admin` Keycloak OAuth; no `axle_observer_consent_url` advertisement or `/admin/observer-consent` page exists yet. | `brightwire-ai/axle:services/mcp-axle/src/server.js`; `services/mcp-axle/src/exchange.js` |

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| Q1 | Does Control API already hold Secret Manager write permissions on `tenant--*` and `int--*`? | Determines whether Phase U1 (`#2303`) and U3 (Remote MCP Bearer save) require Terraform IAM edits. | Control API GSA holds `secretmanager.admin` conditioned on `tenant--*` and `platform--*`, and `secretVersionAdder` + metadata viewer on `int--*` (`brightwire-ai/axle:terraform/gcp/modules/identities/main.tf`). Creating new `int--remote-*` containers or reading secret versions for `#2303` requires verifying/widening Control API's condition on `int--*` and `secretAccessor` on non-protected prefixes. | answered |
| Q2 | How does `governed-gateway` read tenant secrets at runtime? | Determines how `/mcp/remote/:id` loads connector tokens without pod restarts. | Built-in servers receive env secrets via ESO; for dynamic Remote MCP connectors, `governed-gateway` can read the connector's resolved bearer/access token from a short-TTL Control API internal broker route (authenticated by `governed-gateway`'s service token, never reachable by spokes) so zero spoke pod or gateway restarts are needed. | answered |
| Q3 | Can a spoke's OpenClaw gateway discover newly connected Remote MCP servers without a Helm PR? | Core requirement for zero-restart "paste URL → Connect" UX. | Yes: the spoke sidecar exposes a local loopback proxy (`http://127.0.0.1:8090/mcp/remote/<id>`) or aggregates enabled remote connectors under one loopback MCP bridge (`remote-mcp`) that forwards to `governed-gateway` and dynamically refreshes `tools/list` on connector changes. | answered |
| Q4 | How do we prevent a spoke connector from accidentally doing full `hub-admin` OAuth against another Axle hub? | Preserves `#2285` zero-owner-impersonation invariant. | `mcp-axle` includes `axle_observer_consent_url` in `/.well-known/oauth-protected-resource`. Control API's OAuth discovery refuses generic OAuth when `axle_observer_consent_url` is present and instructs Pulse to launch the Observer Consent flow instead. | answered |

### 3.2 What was read

- `brightwire-ai/axle:services/control-api/src/secrets.js` — `authorizeValueWrite`, `BUILTIN_DENY`, `SECRET_KINDS`, `setValue`, `listMetadata`.
- `brightwire-ai/axle:services/control-api/src/app.js` — `OBSERVER_ALLOWED_ROUTES`, `requireObserverRoute`, `requireHumanRoute`.
- `brightwire-ai/axle:services/governed-gateway/src/server.ts`, `policy.ts`, `passthrough.ts`, `audit.ts` — MCP JSON-RPC routing, policy filtering, and audit format.
- `brightwire-ai/axle:services/mcp-axle/src/server.js`, `exchange.js`, `allowed-tools.js` — RFC 9728 metadata, online `axo_...` introspection, and tool gating.
- `brightwire-ai/axle:services/pulse/components/integrations-panel.tsx`, `components/hub/secrets-view.tsx`, `components/hub/secret-entry-control.tsx` — existing Pulse Admin UI patterns.
- `brightwire-ai/axle:terraform/gcp/modules/identities/main.tf` — Control API Secret Manager IAM conditions.
- `brightwire-ai/axle:docs/prd/remote-mcp-integrations-prd.md` — accepted requirements and decisions.

### 3.3 Findings that change the plan

- **IAM check for `#2303` + `int--remote-*` (Section 5, Units 1 & 3):** `terraform/gcp/modules/identities/main.tf` grants Control API `secretVersionAdder` (not container create / `secretAccessor`) on `int--*`, and `secretmanager.admin` on `tenant--*` / `platform--*`. Unit 1 (`#2303`) and Unit 3 therefore use `tenant--<slug>--REMOTE_MCP_<ID>` (already covered by Control API's `tenant--*` IAM!) or pair a small Terraform IAM addition for `int--remote--*` with the Control API changes. Using `tenant--<slug>--REMOTE_MCP_<ID>` keeps zero Terraform blockers for immediate rollout!
- **Unified loopback bridge on spokes (Section 5, Unit 4):** Exposing dynamic remote connectors through a single loopback MCP bridge on `governed-gateway` (prefixing tools as `<connector>__<tool>`) avoids editing OpenClaw `mcp.servers` config or restarting spoke gateways when a spoke admin connects a new read-only MCP server.

### 3.4 Exit

`plan_ok`. All owner decisions are locked; every unit below is small, independently testable, default-off, and shippable as its own focused PR.

## 4. Target design

```mermaid
flowchart LR
  subgraph Spoke["Spoke (OpenClaw Gateway + Spoke Pulse)"]
    GW["Gateway Seats<br/>(main / testbed-verifier)"]
    SPulse["Spoke Pulse<br/>Admin -> Integrations -> Remote MCP<br/>+ Help improve Axle toggle"]
  end

  subgraph Hub["Axle Hub (Default-Off Flags)"]
    CAPI["Control API<br/>• #2303 Secrets CRUD + audited reveal<br/>• telemetryOptIn observer filter<br/>• remote_mcp_connectors + SSRF discover<br/>• OAuth 2.1 PKCE + Observer Consent"]
    GGW["Governed Gateway<br/>• /mcp/remote/:id proxy<br/>• read-only & allowedTools gate<br/>• allowed_personas (e.g. testbed-verifier)<br/>• rate limit + audit"]
    SM["Secret Manager<br/>tenant--&lt;slug&gt;--REMOTE_MCP_&lt;ID&gt;"]
    MCPAxle["mcp-axle<br/>• axle_observer_consent_url<br/>• deploymentTier: testbed verifier scope"]
  end

  subgraph Remote["External MCP Servers"]
    TargetHub["Target Axle Hub<br/>(Observer Consent -> axo_...)"]
    ThirdParty["3rd-Party MCP<br/>(GitHub, Linear, Notion, Sentry)"]
  end

  SPulse --> CAPI
  CAPI <--> SM
  GW -->|"loopback :8090/mcp/remote/:id"| GGW
  GGW -->|"internal short-TTL token fetch"| CAPI
  GGW -->|"HTTPS (SSRF-checked, host-allowlisted)"| TargetHub
  GGW -->|"HTTPS (SSRF-checked, host-allowlisted)"| ThirdParty
```

## 5. Work breakdown

Each unit ships as **one small, focused PR** with repro/unit tests, `make lint` (`layering=0`, `doc-lint=0`, Biome `2.6.9` 0 errors), and default-off feature flags.

| # | Unit | Owner | Depends on | Definition of done (machine-checkable) | Spoke check | Estimate |
|---|---|---|---|---|---|---|
| U1 | **Hub Pulse `/admin/secrets` refactor (`#2303`):** Control API human `hub-admin` create+write (`POST /api/secrets/create`), update existing `axle-kind=human` values, audited `POST /api/secrets/:name/reveal` (`Cache-Control: no-store`, `BUILTIN_DENY` strictly refused, rate-limited, metadata-only audit `secret.value_read`); Pulse `/admin/secrets` **Add secret** modal, missing-row **Add secret**, and per-row **Copy / View** with auto-mask. | Coding agent (Antigravity / runner) | None | Control API `secrets.test.js` + Pulse `secrets-view.test.tsx` / `secret-entry-control.test.tsx` pass; SSR HTML never contains secret values; `BUILTIN_DENY` returns `403`; `make lint` green. | Hub Pulse `/admin/secrets`: create a test secret, click Copy & View, verify `secret.value_read` audit event, delete/disable. | 1 PR, ~USD 60 |
| U2 | **Spoke-level "Help improve Axle" opt-in (`telemetryOptIn`):** Add `telemetry_opt_in` (`off` \| `config` \| `logs` \| `handoff`, default `off`) to `tenants` table + `PATCH /api/tenants/:slug/telemetry-opt-in` (spoke-admin own tenant / hub-admin any tenant); enforce filter on all `observer` (`axo_...`) tenant-scoped routes (`GET /api/tenants`, `GET /api/tenants/:slug/*`, `GET /api/fleet/model-auth/overview`, pod logs); add opt-in card in Spoke Pulse Admin & Hub Pulse tenant detail. | Coding agent | None | Control API `observer_tokens.test.js` proves `off` spoke is omitted from fleet overview/list and returns `404` on direct read; `config` allows config/health only; `logs` allows redacted pod logs; Pulse tests pass. | Toggle opt-in on testbed spoke, verify observer token sees opted-in spoke and cannot see `off` spoke. | 1 PR, ~USD 50 |
| U3 | **Control API `remote_mcp_connectors` + SSRF-safe `/discover` + Bearer Secret storage:** Add `remote_mcp_connectors` table, `remoteMcp.enabled` chart flag (default `false`), `remoteMcp.allowedHosts` / `allowWriteTools` (default `false`), `GET/POST/DELETE /api/tenants/:slug/remote-mcp`, SSRF-safe `POST .../discover` with `readOnlyHint` + verb classifier, internal service-only credential fetch route for `governed-gateway`, and atomic write to `tenant--<slug>--REMOTE_MCP_<ID>`. | Coding agent | U1 (shared atomic secret write helper) | `remote_mcp.test.js` passes full SSRF matrix (`http://`, RFC1918, `169.254.169.254`, `*.svc.cluster.local`, private redirect), default-off `404`, tenant isolation, and secret non-leakage. | none: backend API only (verified via U4/U5). | 1 PR, ~USD 70 |
| U4 | **`governed-gateway` `/mcp/remote/:id` proxy + spoke dynamic bridge:** Add generic `remote-mcp` upstream handler in `governed-gateway` validating tenant JWT + `X-Axle-Persona`, enforcing `allowed_personas`, `mode: read-only`, and `allowed_tools`, injecting credentials from Control API internal broker, rate limiting, and auditing every call; add chart wiring in `charts/axle-hub` & `charts/axle-spoke`. | Coding agent | U3 | `governed-gateway` unit tests prove cross-tenant denial (`403`), write-tool refusal in read-only mode (`403`), persona restriction (`403`), and audit event emission; `test-charts` passes. | Spoke calls a read-only tool via loopback `:8090/mcp/remote/<id>` and gets `403` on a non-allowlisted tool. | 1 PR, ~USD 70 |
| U5 | **Pulse Admin → Integrations `RemoteMcpTile` (Bearer + Discovery UI):** Add `RemoteMcpTile` to `IntegrationsPanel` (Spoke Admin & Hub Admin → Spoke): **Add MCP Server** modal (presets + Custom URL, Bearer/API Key write-only input, **Test & Discover Tools**, read-only tool checklist), status badges, **Manage tools**, and 1-click **Disconnect**. | Coding agent | U3, U4 | Pulse `remote-mcp-tile.test.tsx` + BFF route tests pass; `npm run typecheck` 0 errors; zero secrets in SSR HTML or client state. | In Spoke Pulse Admin → Integrations, connect a read-only Bearer MCP server and verify tools appear in gateway without pod restart. | 1 PR, ~USD 60 |
| U6 | **OAuth 2.1 + PKCE browser connect ("ChatGPT / Claude" flow):** Add RFC 9728 / RFC 8414 discovery, RFC 7591 DCR (with static fallback), PKCE `remote_mcp_oauth_states` table, `POST .../oauth/start`, `GET /api/remote-mcp/oauth/callback` storing `{ accessToken, refreshToken, expiresAt }` in Secret Manager, single-flight token refresh with `needs_reauth` status, and **Authenticate in browser** UI in `RemoteMcpTile`. Refuses generic OAuth when target advertises `axle_observer_consent_url`. | Coding agent | U3, U5 | `remote_mcp_oauth.test.js` covers PKCE S256 verification, state replay/expiry, token refresh, `needs_reauth` on 401, and refusal of generic OAuth on Axle Hub URLs. | Connect an OAuth 2.1 remote MCP server via browser click and verify auto-discovered read-only tools work. | 1 PR, ~USD 80 |
| U7 | **1-click Axle Observer Consent + `deploymentTier: testbed` verification:** Add `axle_observer_consent_url` to `mcp-axle` RFC 9728 metadata, target Hub Pulse `/admin/observer-consent` page + one-time server-to-server exchange code endpoint (`POST /api/observer-tokens/consent-exchange`), consumer Pulse auto-detection, and opt-in `hub.deploymentTier: testbed` (`default: production`) + `observerTokens.testbedAutoVerify` + bounded `testbed:verify` toolset restricted to `allowed_personas: ['testbed-verifier']`. | Coding agent | U2, U6 | `observer_consent.test.js` + `mcp-axle` tests verify one-time exchange code replay refusal, zero `axo_...` in URLs, `production` hubs refusing `testbed:verify` (`403`), and `main` seat denied `testbed:verify` (`403`). | Connect a maintenance spoke to a testbed hub via 1-click Observer Consent and run a `verify_build` handoff + `testbed-verifier` diagnostic check. | 1 PR, ~USD 70 |

## 6. Verification and acceptance

- Every unit PR passes `brightwire-ai/axle` full CI (`ci required`, `lint` including Biome `2.6.9`, `secrets (gitleaks)`, `layering`, `doc-lint`, `control-api`, `mcp-axle`, `governed-gateway`, `pulse`, `charts`, `build-images`, `kind-smoke`, `dco`).
- End-to-end canary acceptance on an internal testbed deployment after fleet pin rollout:
  1. Hub Pulse `/admin/secrets`: create, copy, view, and update a test secret; confirm `BUILTIN_DENY` secrets stay protected and `secret.value_read` is audited.
  2. Spoke `telemetryOptIn`: toggle `off` → `config` → `logs`; confirm observer token visibility strictly follows the setting.
  3. Pulse Admin → Integrations → Remote MCP: add a read-only MCP server via Bearer, OAuth 2.1, and 1-click Axle Observer Consent with zero Helm edits and zero pod restarts.
  4. Testbed verification: run an automated `verify_build` handoff + `testbed-verifier` smoke diagnostic on the testbed hub while confirming production hubs remain unaffected (`deploymentTier: production`).

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development (LLM spend, runner minutes, human hours) | USD 430 across 7 focused PRs (U1–U7), ~4h review | Reuses existing `secrets.js`, `governed-gateway`, `mcp-axle`, and Pulse `IntegrationsPanel` | USD 645 (1.5x) |
| Run cost (monthly) | USD 0/month incremental | Runs inside existing `control-api`, `governed-gateway`, `mcp-axle`, and `pulse` deployments | USD 0/month |
| Cost avoided or removed | Eliminates manual Helm PRs, `gcloud` CLI secret setup, per-connector custom MCP containers, and manual testbed verification cycles | Operational and engineering hours saved per connector and release | — |

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| SSRF from `/discover` or `/mcp/remote/:id` into cluster/metadata IPs | Medium / High | Enforce HTTPS-only, DNS-resolved CIDR blocklist on requests and redirects, and hub-level `allowedHosts`; rollback via `remoteMcp.enabled: false`. |
| Secret leakage via `#2303` reveal endpoint | Low / High | Human `hub-admin` only, `BUILTIN_DENY` hard block, `Cache-Control: no-store`, never in SSR HTML or logs, mandatory audit `secret.value_read`, rate-limited; rollback via feature flag. |
| Mislabelled write tools on third-party MCP servers | Medium / Medium | Require explicit `allowedTools` allowlist populated during `/discover` rather than trusting `readOnlyHint` alone; hub audit logs every tool call. |
| Prompt injection via untrusted GitHub issues reaching testbed write tools | Low / High | Restrict `testbed:verify` tools to `deploymentTier: testbed` hubs only AND `allowed_personas: ['testbed-verifier']` (never `main`); keep `secrets:*`, IAM, and direct `main` merges hard-denied (`403`). |

Open questions for a human: none — all three PRD decisions were approved at their recommended picks on 2026-12-15.

## 9. Sources

- `brightwire-ai/axle:docs/prd/remote-mcp-integrations-prd.md` — accepted PRD v0.2 (`brightwire-ai/axle#2305`)
- `brightwire-ai/axle#2122` — opt-in read-only observer MCP tokens
- `brightwire-ai/axle#2263` / `#2274` — `observer:handoff` async handoff lane and Hub Pulse scope presets
- `brightwire-ai/axle#2266` / `#2270` — hub-mediated cross-spoke async handoff broker (`spokeHandoffs`)
- `brightwire-ai/axle#2285` — `docs/maintainers/roles.md` and `#issuecomment-7756237824`
- `brightwire-ai/axle#2303` — Hub Pulse `/admin/secrets` refactor issue
- `brightwire-ai/axle:docs/prd/software-factory-module-prd.md` — Software Factory card contract and `sf-evidence`
- `brightwire-ai/axle:services/control-api/src/secrets.js`, `scopes.js`, `app.js`
- `brightwire-ai/axle:services/governed-gateway/src/server.ts`, `policy.ts`, `passthrough.ts`
- `brightwire-ai/axle:services/mcp-axle/src/server.js`, `exchange.js`
- `brightwire-ai/axle:services/pulse/components/integrations-panel.tsx`, `components/hub/secrets-view.tsx`
- `brightwire-ai/axle:terraform/gcp/modules/identities/main.tf`

## Implementation status

- 2026-12-15 — plan drafted and locked alongside PRD v0.2 (`brightwire-ai/axle#2305`).
