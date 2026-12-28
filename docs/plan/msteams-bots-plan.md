# Microsoft Teams bots on Axle spokes: implementation plan

| Field | Value |
|---|---|
| Status | draft (revised after P0) |
| Author | your-org-agent (Claude Fable 5.1, coordinator seat), read-only research pass 2026-09-22 |
| Reviewer(s) | Gabriela (reviewer persona, routine `docs/**`); Casey marks ready and merges |
| PRD | `docs/prd/axle-platform-prd.md` 15 (integration plane), 22 (self-service); `docs/prd/pulse-integrations-page.md` (the admin surface that later replaces the manual steps below) |
| Date | 2026-09-22 |
| Cost estimate | dev: ~180 USD LLM + ~3 runner hours + ~4 Casey hours · run: 0 USD/month added (section 7) |

## 1. Summary

Two migrated tenants (tenant-c, tenant-a-energy) ran a Microsoft Teams bot on the legacy platform and one
(tenant-d) never had a channel. On Axle the bot is the bundled `@openclaw/msteams` plugin inside the
spoke gateway, reached through one exact-path HTTPRoute rule on the tenant hostname; the pieces landed in three
separate changes (an earlier change, fleet spoke values) with no single process, and the first end-to-end probe
(2026-09-22) found the edge answering `503 no healthy upstream` on both Teams tenants. This plan fixes that
(an earlier change), writes down the standard per-spoke process (Entra app, Azure Bot, secrets, manifest, overlay,
cutover, rollback, verification, customer consent), applies it to the three spokes, and hands the manual Azure
steps to Casey as one-line items. It replaces the legacy per-tenant nginx proxy and the ad-hoc "Teams proxy" notes
in the migration docs.

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Plugin | `@openclaw/msteams` 2026.9.5 baked into the gateway image under OpenClaw's bundled extensions root (origin `bundled`; a path-loaded copy connects and cannot receive). Single account: the channel schema has `appId/appPassword/tenantId` and the policies at `channels.msteams.*`, `additionalProperties: false`, `required: [dmPolicy, groupPolicy]`; an `accounts.default` wrapper exits the gateway with 78 | `services/gateway-image/Dockerfile`, `docs/runbooks/channels.md` 1-3, npm `@openclaw/msteams@2026.9.5` `openclaw.plugin.json`, `tools/migrate/convert-overlay.py` |
| Chart route | `gateway.channels.msteams.{enabled, webhook.port=3978, webhook.path=/api/messages}`: container + Service port, HTTPRoute rule `Exact /api/messages` ahead of the catch-all, edge NetworkPolicy admits the port, base config renders `channels.msteams.{enabled, webhook}` and `plugins.allow/entries` | `charts/axle-spoke/values.yaml`, `templates/{service,deployment-gateway,networkpolicies,configmaps}.yaml`; `brightwire-ai/axle#99`, `#119` (path-only match: GKE Gateway rejects `method`) |
| Edge health | Both Teams tenants: HTTPRoute Accepted, plugin logs `[msteams] starting provider (port 3978)`, but `POST /api/messages` from outside answers `503 no healthy upstream`. The LB's default check is `GET /` on the serving port; the plugin answers 401 to every unauthenticated request on its port (GET, POST, OPTIONS, `/healthz`), so the 3978 backend never turns healthy | live probe 2026-09-22 (`curl`, `gcloud compute health-checks describe`, port-forward to 3978); fix `brightwire-ai/axle#178` (HealthCheckPolicy on the gateway Service probing `gateway.port` `/healthz`), `docs/runbooks/channels.md` 5b |
| Credentials (bot) | `tenant--<slug>--TENANT_MSTEAMS_{APP_ID,APP_PASSWORD,TENANT_ID}` in Secret Manager, synced by `secrets.extra` into `gateway-tokens`, exposed to the container only through a hand-written `gateway.extraEnv` block (the chart exports platform tokens only), referenced as `${TENANT_MSTEAMS_*}` from the overlay `accounts.local.json5` | `charts/axle-spoke/templates/secrets.yaml`, `templates/deployment-gateway.yaml`; fleet `spokes/{tenant-c,tenant-a-energy}/values.yaml` |
| Credentials (Graph) | The hub MCP servers `ms-teams`, `sharepoint`, `outlook` use client-credentials against Graph with `int--<server>--<slug>--{TENANT_ID,CLIENT_ID,CLIENT_SECRET}`, mounted only in the platform namespace, read at request time. On tenant-c the Graph app **is** the bot app (same client id, verified by hash) | `services/mcp/{ms-teams,sharepoint,outlook}/{tools.yaml,src/graph.ts,src/tenants.ts}`, `docs/runbooks/mcp-server-porting.md`; `tools/migrate/teams-verify.sh tenant-c` 2026-09-22 |
| Legacy shape | One Azure Bot / Entra app per spoke; persona fan-out entirely inside OpenClaw by `bindings.local.json5` route rules on the Teams channel (conversation) id; tenant-c 7 of 9 personas over 10 channel routes plus a catch-all to `main`; tenant-a-energy no routes (everything to `main`); tenant-d no channel. tenant-c reached the gateway through a per-tenant nginx deployment on a dedicated hostname (`/api/messages` prefix, no auth, forwarded the `Authorization` header); tenant-a-energy's GKE spoke had **no inbound route at all** (its Teams traffic likely lands on a separate Azure-hosted hub) | fleet `docs/migration/{README,inventory-tenant-c,inventory-tenant-a-energy,inventory-tenant-d}.md`, `~/axle-migrate/<slug>/converted/overlay/*`, legacy `infra-config` (read-only) |
| Legacy incident | 2026-09-14: green Teams presence, `channels.status: running`, no replies. The plugin's JWT validator fetches the Bot Framework JWKS with raw Node `https`; under default-deny egress it needs `.botframework.com`, `.microsoftonline.com`, `smba.trafficmanager.net` on the proxy allowlist and the proxy env in the gateway. Forbidden "done" signals: ingress 200, unauthenticated 401, `channels.status`, presence checkmark | legacy `infra-config/docs/microsoft-spoke-stack.md` (read-only) |
| Axle egress | Gateway env carries `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY` to the tenant egress proxy; the two Teams tenants' allowlists carry a `microsoft-teams` host class; tenant-d's did not until an earlier change. `NODE_USE_ENV_PROXY` is not set by the chart (open question Q4) | `charts/axle-spoke/templates/configmaps.yaml` (gateway-env), fleet `spokes/*/egress-allowlist.yaml`, `your-org/fleet-repo#221` |
| Spoke status | tenant-c: channel on, secrets and env wired, overlay account flat, 11 routes; tenant-a-energy: same minus routes (overlay account flat after the 2026-09-21 re-import; pack seed still nested until agent-packs #28); tenant-d: channel off, no bot secrets on Axle (legacy holds an unverified `MSTEAMS_*` triple), Teams staged in fleet values and pack seed | fleet `spokes/*/values.yaml`, `your-org/packs-repo#28`, `teams-verify.sh` runs 2026-09-22 |
| Tooling | `tools/migrate/teams-verify.sh <slug>`: fleet wiring, Secret Manager names and GUID shape, Entra app reuse by hash, edge probe (401 / 503 / 403 classification), HTTPRoute, Service port, HealthCheckPolicy, env names, ExternalSecret, plugin start line; prints the Azure endpoint | `brightwire-ai/axle#181` |
| Pack seeds | `tenants/{tenant-c,tenant-a-energy}/defaults/accounts.local.json5` carried the nested shape (exit 78 on a fresh PVC); flattened in agent-packs #28, which also stages the tenant-d account and routes as comments | `your-org/packs-repo#28` |

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| Q1 | Does the Axle route already work end to end? | Cutover step 3 depends on it | No: `503 no healthy upstream` on both tenants; LB probes `GET /` on 3978, plugin answers 401. Fixed by a HealthCheckPolicy on the gateway Service (an earlier change; chart test) | answered |
| Q2 | One bot per persona or one bot per spoke with routing? | Number of Entra apps, consents, manifests | One bot per spoke. Legacy did exactly this (bindings on channel ids); the 2026.9.5 plugin is single-account (`additionalProperties: false`), so N bots in one gateway is not possible anyway; N spokes would multiply consent | answered |
| Q3 | Single-tenant or multi-tenant Azure Bot? | Entra registration type; whether `tenantId` is required | Single tenant. Microsoft deprecated new multi-tenant bots after 2025-07-31; the plugin's `tenantId` is required for JWT validation of a single-tenant app (OpenClaw `docs/channels/msteams.md`). Existing bots keep their type | answered |
| Q4 | Does JWT validation reach the Bot Framework JWKS through the Axle egress proxy? | The 2026-09-14 silent-bot mode | Unknown on Axle: the gateway has `HTTPS_PROXY` but not `NODE_USE_ENV_PROXY`; Node's raw `https` ignores proxy env unless the flag is set (legacy RCA). Not observable from outside; decided by the first real Teams turn after #178 (unit 6) | open |
| Q5 | Where does tenant-a-energy's bot point today? | Whether the spoke channel is live config or dead config | Legacy GKE spoke exposes 3978 but has no ingress; an Azure-hosted hub serves `/api/messages` for that customer. Only the Azure portal shows the current messaging endpoint | blocked-human (casey-actions 9b) |
| Q6 | Is the tenant-d legacy `MSTEAMS_*` triple a live Azure Bot? | Copy the secrets vs register a new bot | Provisioned on legacy Secret Manager, never wired; the overnight status flagged the Entra app as unconfirmed | blocked-human (casey-actions 9c) |
| Q7 | Can the channel be enabled on a spoke before its secrets exist? | Whether tenant-d prep could flip the route now | No: the ExternalSecret fails on a missing entry (blocks the whole `gateway-tokens` refresh), a `secretKeyRef` on a missing key blocks the container, OpenClaw throws on an unresolved `${VAR}`, and an enabled channel without an account is untested. Hence the STAGED blocks (an earlier change) | answered |
| Q8 | Does the Teams app package need to change at cutover? | Customer-side work | No. The package carries `botId` and RSC permissions, not the endpoint; the endpoint lives on the Azure Bot resource. Manifest changes (RSC) need remove + re-add per team | answered |

### 3.2 What was read

- `charts/axle-spoke/{values.yaml,values.schema.json,templates/service.yaml,templates/configmaps.yaml,templates/deployment-gateway.yaml,templates/networkpolicies.yaml,templates/secrets.yaml,tests/test_msteams_webhook.sh}` — the route, the port, the env export gap, the test.
- `brightwire-ai/axle#99`, `#119` — route added; `method` match removed (GWCER104).
- `docs/runbooks/channels.md`, `services/gateway-image/{Dockerfile,README.md}` — bundled-origin rule, binding/`AgentSelectionRequiredError`, DM policy.
- `services/mcp/{ms-teams,sharepoint,outlook}/tools.yaml`, `src/graph.ts`, `src/tenants.ts`; `docs/runbooks/mcp-server-porting.md`; `charts/axle-hub/templates/mcp/servers.yaml` — Graph side: client credentials, `int--` names, per-request credential read.
- `services/control-api/src/{app,requests,gcp,tokens}.js`, `openapi.yaml` — no `int--` write path; `integration` is a request kind without an apply path.
- npm `@openclaw/msteams@2026.9.5` (`openclaw.plugin.json`), OpenClaw `docs/channels/msteams.md` and `docs/gateway/configuration.md` — schema, Azure steps, RSC list, manifest fields, env substitution rules.
- fleet `docs/migration/{README,inventory-*,cutover-*,casey-actions}.md`, `spokes/{tenant-c,tenant-a-energy,tenant-d}/{values,egress-allowlist}.yaml`, `hub/values.yaml` (mcp.servers.ms-teams) — legacy shape, current wiring, tenant lists.
- `~/axle-migrate/<slug>/converted/{overlay/*,values-fragment.yaml,secrets-map.tsv,report.md}` — converted accounts, bindings, secret map.
- legacy `infra-config` (read-only): `k8s/tenant-c/{ingress,openclaw-gateway}.yaml`, the `openclaw-teams-proxy` nginx ConfigMap, `docs/microsoft-spoke-stack.md`, `docs/deploy-module-templates/packs/msteams.json` — proxy pattern, the 2026-09-14 RCA, the legacy 11-card deploy pack.
- legacy hub docs (`gcp-admin-docs/docs/runbooks/msteams-ambient-listening-enable.md`, `mcp-ms-teams-transcript-access.md`, `outlook-org-read-enable.md`) and the hub workspace runbook for the Entra permission bundle — consent gates, RSC per-install behaviour.
- Live, read-only: edge probes on the three hostnames, HTTPRoute status, Service ports, gateway logs (`[msteams]` lines), `gcloud compute backend-services / health-checks describe`, port-forward to the plugin port, Secret Manager names.

### 3.3 Findings that change the plan

- The route is not usable today (Q1): section 5 starts with the chart fix and its pin, before any Azure step.
- One bot per spoke, persona routing in the overlay (Q2): section 4 fixes this as the standard; per-persona Teams *app packages* (display name and icon per persona, same `botId`) remain an optional presentation choice, not separate bots.
- tenant-d cannot flip before its secrets exist (Q7): its unit is human-first (casey-actions 9c), then one fleet PR.
- tenant-a-energy may not need the spoke bot at all (Q5): its unit has a decision gate before any endpoint change.
- The Graph app and the bot app are the same registration on tenant-c: rotation and consent are one operation there; the standard keeps this explicit (section 4.3) and defers the split-app question to the PRD.

### 3.4 Exit

plan_ok for units 1-5 and 7-9; units 6 and 10 (tenant-a-energy, tenant-d enablement) are blocked-human on casey-actions 9b and 9c.

## 4. Target design

### 4.1 Shape

```mermaid
flowchart LR
  T[Teams client] --> BF[Bot Framework]
  BF -- "POST https://<tenant.hostname>/api/messages (JWT)" --> Edge[Axle edge Gateway]
  Edge -- "HTTPRoute Exact /api/messages -> Service gateway:3978" --> P[@openclaw/msteams in the spoke gateway]
  P -- "JWKS + token" --> Proxy[tenant egress proxy] --> MS[login.botframework.com / login.microsoftonline.com / smba.trafficmanager.net]
  P -- "bindings.local.json5: channel id -> persona" --> A[personas]
  Edge -. "HealthCheckPolicy: GET gateway:3737/healthz" .-> GW[OpenClaw port]
```

One Azure Bot (single-tenant Entra application in the **customer's** tenant, or Brightwire's for Brightwire-run
tenants) per spoke. The bot's messaging endpoint is `https://<tenant.hostname><webhook.path>` (fleet
`tenant.hostname`, chart default `/api/messages`). Persona fan-out is `bindings.local.json5`: one `route` rule per
Teams channel id to a persona, a catch-all `{channel: msteams}` to `main` last. The Graph MCP servers keep their own
credential lane (`int--<server>--<slug>--*`) and may share the Entra application with the bot; the plan records
which (teams-verify.sh prints it).

### 4.2 The standard per-spoke process

1. **Entra application and Azure Bot** (customer IT admin or Casey, in the customer's Azure tenant): Azure Bot,
   *Type of App: Single Tenant*, *Create new Microsoft App ID*; Configuration -> Manage Password -> new client
   secret (the **Value**); Channels -> Microsoft Teams -> Configure -> Save. Record: Microsoft App ID, Directory
   (tenant) ID. Multi-tenant is not offered for new bots; existing multi-tenant bots keep working unchanged.
2. **Secrets** (Casey's seat; the agents' seat has no Secret Manager writes): `tenant--<slug>--TENANT_MSTEAMS_APP_ID`,
   `..._APP_PASSWORD`, `..._TENANT_ID` (`gcloud secrets create ... --data-file=-`, values never on a terminal). If the
   same application also serves the Graph MCP servers: `int--ms-teams--<slug>--{TENANT_ID,CLIENT_ID,CLIENT_SECRET}`
   (and `int--sharepoint--`, `int--outlook--` as enabled). Migrations: `tools/migrate/secrets-copy.sh <slug> --execute`
   from the converter's `secrets-map.tsv`.
3. **Fleet values** (`spokes/<slug>/values.yaml`, one PR): `gateway.channels.msteams.enabled: true`; `secrets.extra` with
   the three keys; `gateway.extraEnv` with the three `secretKeyRef`s on `gateway-tokens` (the chart does not export
   `secrets.extra` as env); `egress-allowlist.yaml` with the `microsoft-teams` class (`.microsoft.com`,
   `.microsoftonline.com`, `.windows.net`, `.botframework.com`, `smba.trafficmanager.net`); `versions.yaml` at a chart
   that carries #99, #119 and #178.
4. **Overlay** (tenant PVC; seed in `agent-packs tenants/<slug>/defaults`): `accounts.local.json5` with the flat
   `msteams` account (`dmPolicy`, `groupPolicy`, `allowFrom`, `groupAllowFrom`, `requireMention`, `replyStyle`,
   `appId/appPassword/tenantId` as `${TENANT_MSTEAMS_*}`), `bindings.local.json5` with the channel routes and the
   catch-all to `main`. Applied by `import-state.sh` (migrations) or an overlay edit + `restart` directive (bindings
   take effect on restart only). Default `requireMention: true`; ambient listening is a per-channel exception
   (`teams.<teamId>.channels.<convId>.requireMention: false`) and needs the RSC permissions below.
5. **Teams app package** (customer IT admin): `manifest.json` (`bots[].botId` = `webApplicationInfo.id` = App ID;
   scopes `personal`, `team`, `groupChat`; `supportsFiles: true`; manifest v1.25+ with
   `supportsChannelFeatures: tier1` (without it the bot gets no private or shared channel
   messages; the old `supportedChannelTypes` flag covered tabs only, and a team install does not
   cover a private channel); RSC Application permissions `ChannelMessage.Read.Group`,
   `ChannelMessage.Send.Group`, `ChatMessage.Read.Chat`, `Member.Read.Group`, `Owner.Read.Group`,
   `ChannelSettings.Read.Group`, `TeamMember.Read.Group`, `TeamSettings.Read.Group`, `ChannelMember.Read.Group`) + `color.png` + `outline.png`,
   zipped; uploaded to the org app catalog (Teams admin center -> Manage apps) or sideloaded where the org policy
   allows; installed in each team the personas serve. RSC consent is per install: after a manifest change, remove and
   re-add the app in each team. One package per spoke; per-persona packages (name/icon) are optional and all carry
   the same `botId`.
6. **Verify before Azure**: `tools/migrate/teams-verify.sh <slug>` green (edge answers 401, HealthCheckPolicy present,
   plugin started). Collect the channel ids for the bindings from `mcp-ms-teams teams_list_channels` or from the first
   inbound message in the audit stream.
7. **Cutover** (Casey; `cutover-<slug>.md` step "Teams"): pause the legacy gateway; Azure Bot -> Configuration ->
   *Messaging endpoint* = the value teams-verify.sh printed; post in a routed channel; the reply must come from the
   Axle gateway (audit stream, `test-spoke.sh <slug>`). **Rollback**: set the previous endpoint value (written down in
   step 7 before the change) and scale the legacy gateway back; nothing else changes. The Teams app package is not
   touched by the switch.
8. **Customer IT admin consent, summarised**: (a) approve/upload the Teams app package and install it in the teams;
   (b) if the Graph MCP servers are enabled for the tenant, grant admin consent on the Entra application's
   *Application permissions* for the enabled bundle (PRD 15: one application per capability bundle is the target;
   today one application per tenant); (c) for meeting transcripts additionally the Teams application access policy
   (PowerShell) and the tenant transcript setting; (d) sideloading or custom-app policy if the package is not
   published to the org catalog.

### 4.3 Rules

- The bot's credentials live in the spoke lane (`tenant--<slug>--*`, gateway only); the Graph credentials in the
  integration lane (`int--<server>--<slug>--*`, platform only). Never the reverse (PRD 15).
- Where both lanes hold the same Entra application, rotate the client secret in both places in one step and say so
  in the cutover doc; `teams-verify.sh` prints whether the two match.
- The chart owns `enabled`, `webhook`, the port, the route, the health check and the plugin allow entry; the
  overlay owns the account and the routes; the fleet owns the secret list and the env export. No `plugins.load.paths`
  entry for the channel, ever (`docs/runbooks/channels.md` 6).
- A 401 from `/api/messages` proves reachability only. "Done" is a Teams message answered from the Axle gateway.

## 5. Work breakdown

| # | Unit | Owner (persona / runner / human) | Depends on | Definition of done (machine-checkable where possible) | Estimate |
|---|---|---|---|---|---|
| 1 | Chart: HealthCheckPolicy for the gateway Service while the Teams channel is on | coordinator seat | — | `brightwire-ai/axle#178` merged; `charts/axle-spoke/tests/run.sh` green; `make push-dev CHARTS=axle-spoke` published | done (PR open) |
| 2 | Pin the chart of #178 in fleet `versions.yaml` (canary first, roster soak, then fleet-wide) | coordinator seat (Diego/Carlos runner from Stage 2) | 1 | `teams-verify.sh tenant-c` and `tenant-a-energy` PASS "edge: POST /api/messages" (401) and "cluster: HealthCheckPolicy/gateway" | 0.5 h runner |
| 3 | `tools/migrate/teams-verify.sh` | coordinator seat | — | `brightwire-ai/axle#181` merged; runs green on a Teams tenant after unit 2 | done (PR open) |
| 4 | Pack seeds: flat msteams account for tenant-c and tenant-a-energy; tenant-d account and routes staged | coordinator seat | — | `your-org/packs-repo#28` merged; packs 0.1.1 built, signed, digests pinned in the three spokes (fleet PR) | done (PR open) + 0.5 h |
| 5 | Fleet prep: tenant-d STAGED blocks and Microsoft egress class; chart note on the Teams tenants; casey-actions 9-9d; cutover doc preconditions | coordinator seat | — | `your-org/fleet-repo#221` merged | done |
| 6 | tenant-c cutover step "Teams": endpoint switch, first turn per routed persona, rollback rehearsed on paper | Casey with the coordinator seat | 2, casey-actions 9b, 9d | Reply from the Axle gateway in each of the routed channels (audit stream shows the turn per persona); legacy `openclaw-teams-proxy` scaled to zero; Q4 answered in `docs/status/` | 1 h Casey |
| 7 | tenant-a-energy decision and, if (a), the same cutover step | Casey | 2, casey-actions 9b | Decision recorded in `cutover-tenant-a-energy.md`; either the Axle turn proven or `channels.msteams.enabled: false` merged and the secrets left in place | 0.5 h Casey |
| 8 | Runbook: `docs/runbooks/msteams-bot.md` = section 4.2 as an operator runbook, linked from `tenant-migration.md` and `channels.md`; `convert-overlay.py` emits the catch-all `main` route for msteams and the `microsoft-teams` egress class in `provision-spoke.sh` | Carlos (runner PR, `docs/**`) + coordinator seat (tool change) | 6 | Runbook merged; `convert-overlay.py` test covers the flat account + catch-all route; `provision-spoke.sh` renders the class when `msteams.enabled` | 2 h runner |
| 9 | Gateway env: decide `NODE_USE_ENV_PROXY=1` in `gateway-env` (chart) after Q4 | coordinator seat | 6 | Either a status note "JWKS fetch works through the proxy on 2026.9.5" or a chart PR with the flag and a test | 0.5 h |
| 10 | tenant-d enablement: casey-actions 9c (Entra app confirmed or new Azure Bot; three secrets), one fleet PR flipping the STAGED blocks, overlay account + routes (`import-state.sh` or overlay edit + restart), package upload (9d), `teams-verify.sh`, endpoint set | Casey (Azure, secrets, package) + coordinator seat (fleet PR, overlay) | 2, 4, casey-actions 9c/9d | `teams-verify.sh tenant-d` green; a Teams turn answered by `elena-chief` and one by `main` | 1.5 h Casey + 1 h runner |
| 11 | Retire the legacy Teams hostname and proxy after the 7-day rollback window (DNS record, certificate map entry, deployment) | Casey (DNS) + coordinator seat | 6 | Records gone; `cutover-tenant-c.md` E updated | 0.5 h |

## 6. Verification and acceptance

- `bash charts/axle-spoke/tests/run.sh` green (unit 1); `helm lint` clean.
- `tools/migrate/teams-verify.sh <slug>` (units 2, 6, 7, 10): all PASS; the report in
  `${MIGRATE_HOME}/<slug>/tests/teams-<slug>-<ts>.md` (with `--fleet-doc`, in the fleet migration docs).
- External probe: `curl -s -o /dev/null -w '%{http_code}' -X POST https://<tenant.hostname>/api/messages -d '{}'`
  answers `401` (not `503`, not `403`).
- Cutover proof: a message per routed persona in Teams, the reply from the Axle gateway, the turns in the audit
  stream (`test-spoke.sh <slug>`), LiteLLM spend tagged to the tenant.
- Rollback proof (paper): the previous endpoint value recorded in `cutover-<slug>.md` before the switch.
- Reviewer opens: an earlier change, agent-packs #28, an earlier change, this plan, the runbook of unit 8.

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development (LLM spend, runner minutes, human hours) | ~180 USD LLM (research pass, four PRs, this plan and the PRD already spent ~120 USD; units 8-9 ~60 USD) · ~3 runner hours · ~4 Casey hours (9b 10 min, 9c 30 min, 9d per tenant 20-40 min, cutover turns 1 h, tenant-a decision 30 min, DNS retire 15 min) | four PRs written, 12 files; three Azure/Teams admin sessions | 1.5 x |
| Run cost (monthly: compute, storage, egress, third-party) | 0 USD added: the plugin runs in the existing gateway; Azure Bot Free tier (Standard channels unmetered); one HealthCheckPolicy per Teams spoke; legacy nginx proxy removed (-1 pod on legacy) | chart, Azure pricing page (Free F0 for Teams channel) | — |
| Cost avoided or removed | Legacy `openclaw-teams-proxy` deployment and its managed certificate per Teams tenant; one silent-bot incident class (health check + verify tool) | legacy inventory | — |

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| JWKS fetch does not honour the egress proxy on Axle (Q4): bot reachable, every turn rejected | medium / high (silent bot) | Unit 6 is the first real turn on a paused legacy gateway inside the window; rollback = previous endpoint (seconds). If it fails: unit 9 (`NODE_USE_ENV_PROXY=1`), or allow the JWKS hosts at the network layer; gateway logs show the validator error |
| HealthCheckPolicy semantics differ (policy per Service applies to both ports; if GKE ever scopes it per port the 3978 backend stays unhealthy) | low / high | `teams-verify.sh` distinguishes 503 from 401 before any Azure change; fallback is a dedicated `HealthCheckPolicy` on a second Service for 3978 |
| Bot app == Graph app on tenant-c: one secret rotation breaks two lanes | medium / medium | Rule 4.3; teams-verify.sh prints the match; the PRD's Integrations page later shows consent and expiry per lane |
| Missing binding for a channel routes to `main` silently (or `AgentSelectionRequiredError` with explicit ownership) | medium / low | Catch-all rule last; `convert-overlay.py` emits it (unit 8); `test-spoke.sh` route-binding check extended to msteams |
| Fresh PVC boots the nested pack seed (exit 78) | low until agent-packs #28 is pinned / high | Unit 4 |
| `dmPolicy: open` / `groupPolicy: open` with `allowFrom: ['*']` on a customer tenant | low / medium | Converted from legacy as-is; the customer decides at cutover (checklist 1c in `tenant-migration.md`); RSC scopes the app to the teams it is installed in |
| tenant-a-energy: switching an endpoint that today serves another bot host | medium / high | Decision gate (unit 7, casey-actions 9b) before any change |
| Pin of #178 rolls the gateway on every spoke (HealthCheckPolicy only renders where the channel is on; the chart bump itself restarts nothing unless templates change) | low / low | Canary first, roster soak |

Open questions for a human: casey-actions 9b (current messaging endpoints, tenant-a decision), 9c (tenant-d
Entra app), 9d (consent); and whether Brightwire's own tenant should get a Teams bot (not planned).

## 9. Sources

- `brightwire-ai/axle:charts/axle-spoke/values.yaml`, `templates/service.yaml`, `templates/configmaps.yaml`, `templates/deployment-gateway.yaml`, `templates/networkpolicies.yaml`, `templates/secrets.yaml`, `tests/test_msteams_webhook.sh` — route, port, health check, env export, base config.
- `brightwire-ai/axle#99` — axle-spoke: Teams channel webhook route; `#119` — path-only HTTPRoute match; `#178` — HealthCheckPolicy for the gateway Service; `#181` — `teams-verify.sh`.
- `brightwire-ai/axle:docs/runbooks/channels.md` — bundled-origin rule, bindings, DM policy, 5b health check finding.
- `brightwire-ai/axle:services/gateway-image/Dockerfile`, `README.md` — plugin bake.
- `brightwire-ai/axle:services/mcp/{ms-teams,sharepoint,outlook}/tools.yaml`, `src/graph.ts`, `src/tenants.ts`; `docs/runbooks/mcp-server-porting.md`; `charts/axle-hub/templates/mcp/servers.yaml` — Graph lane.
- `brightwire-ai/axle:services/control-api/src/requests.js`, `src/gcp.js`, `openapi.yaml` — no integration apply path.
- `brightwire-ai/axle:tools/migrate/{convert-overlay.py,secrets-copy.sh,test-spoke.sh,README.md}` — converter shape, secret copy, checks.
- `brightwire-ai/axle:docs/prd/axle-platform-prd.md` 12, 15, 22 — Control API, integration plane, self-service.
- `ADR-006` — operating model (who approves what; hard limits: no IAM, no secrets from the agents' seat).
- `your-org/fleet-repo:spokes/{tenant-c,tenant-a-energy,tenant-d}/{values,egress-allowlist}.yaml`; `hub/values.yaml` — current wiring; `#221` — prep PR.
- `your-org/fleet-repo:docs/migration/{README,inventory-tenant-c,inventory-tenant-a-energy,inventory-tenant-d,cutover-tenant-c,cutover-tenant-a-energy,cutover-tenant-d,casey-actions}.md` — legacy shape, cutover steps, Casey items.
- `your-org/packs-repo#28` — flat msteams seeds; tenant-d staging.
- npm `@openclaw/msteams@2026.9.5` `openclaw.plugin.json` (channel schema); OpenClaw `docs/channels/msteams.md` (Azure Bot steps, single-tenant note, RSC list, manifest fields, 401 note), `docs/gateway/configuration.md` (`${VAR}` rules).
- Legacy (read-only): `infra-config/k8s/tenant-c/{ingress,openclaw-gateway}.yaml`, `openclaw-teams-proxy` nginx config, `infra-config/docs/microsoft-spoke-stack.md` (2026-09-14 RCA), `gcp-admin-docs/docs/runbooks/msteams-ambient-listening-enable.md`, `mcp-ms-teams-transcript-access.md`.
- Live reads 2026-09-22: edge probes, HTTPRoute status, Service ports, gateway logs, LB health-check descriptions, Secret Manager names (`teams-verify.sh` reports under `~/axle-migrate/<slug>/tests/`).

## Implementation status

- 2026-09-22 — plan drafted after P0 research; an earlier change (chart), #181 (teams-verify.sh) and agent-packs #28 opened; an earlier change merged (unit 5 done); tenant-d Teams staged; casey-actions 9-9d written. PR: this document.
