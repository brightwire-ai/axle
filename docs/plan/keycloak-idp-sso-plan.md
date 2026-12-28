# Keycloak IdP SSO — Control API identity-provider surface

| Field | Value |
|---|---|
| Status | draft v0.4 — product surface; agents configure IdPs via Control API only (axle docs stay tenant-name free) |
| Author | hub-agent:main |
| Date | 2026-09-24 |
| Prior | an earlier change; plan v0.2–v0.3 on this branch |

## 1. Decision: keep Keycloak

**Do not replace Keycloak** unless a later spike proves the admin REST API cannot support IdP lifecycle under platform constraints.

Why keep it:

- Spoke SSO backbone (PRD): one realm per tenant, module OIDC clients, oauth2-proxy / native OIDC.
- Realm-bootstrap Job already authenticates as Keycloak admin and converges realms, clients, users, and SMTP without humans pasting secrets into the Admin UI.
- Open-source; Google and Microsoft brokers are first-class.
- Replacing the IdP would re-home every module client and migration path for no gain if the gap is only **who drives configuration**.

What failed product-wise was treating the **human Keycloak Admin UI** as the steady-state IdP path — not Keycloak itself. Module-native OAuth (e.g. CRM Google) already uses the correct pattern: Secret Manager → ExternalSecret → process env; humans only register redirect URIs on the platform OAuth client when required.

## 2. Product rule

| Actor | May |
|---|---|
| Hub agent | Call Control API to list/enable/disable IdPs per tenant slug; open fleet desired state; never see client secrets; never use Keycloak Admin |
| Control API + realm-bootstrap | Hold Keycloak admin (existing platform secret); upsert IdP config; read platform IdP client credentials from Kubernetes Secret / ESO only |
| Human operator | Once: platform Google (and later Microsoft) OAuth application + Secret Manager `platform--keycloak--*_IDP_*`; optional redirect-URI batch; break-glass only |
| Spoke end users / customers | Nothing for the default platform-owned Google login path |

## 3. Architecture

```text
Hub agent
  → Control API  GET|POST /api/tenants/:slug/identity-providers
                 (and/or request kind idp-enable)
  → desired state in fleet hub/values.yaml
       keycloak.realmBootstrap.tenantRealms[].identityProviders[]
  → Argo sync hub → realm-bootstrap Job ensure_idp
  → Keycloak admin REST (Job already authenticated)
  → realm client-<slug> offers Google | Microsoft

Platform secrets (never in agent context):
  platform--keycloak--GOOGLE_IDP_CLIENT_{ID,SECRET}
  → ESO → Secret keycloak-google-idp → Job / API env
```

**Fast path (existing tenants):** Control API may upsert the IdP on Keycloak inline after writing fleet desired state (`apply: immediate` or equivalent), still without returning secret bytes. Fleet remains source of truth so the next Job reconcile cannot drift.

### 3.1 Control API contract (agent-facing)

**Scopes:** `identity:read` (hub roles that triage tenants); `identity:write` (support, deployment, admin — bound roles only).

```http
GET  /api/tenants/:slug/identity-providers
POST /api/tenants/:slug/identity-providers
```

POST body:

```json
{
  "provider": "google",
  "enabled": true,
  "hostedDomain": "example.com",
  "trustEmail": true,
  "ticket": "…",
  "reason": "Enable platform Google IdP on tenant realm"
}
```

Response (metadata only):

```json
{
  "slug": "<slug>",
  "realm": "client-<slug>",
  "provider": "google",
  "alias": "google",
  "enabled": true,
  "hostedDomain": "example.com",
  "brokerRedirectUri": "https://auth.<hub-domain>/realms/client-<slug>/broker/google/endpoint",
  "fleetPr": "https://github.com/<org>/<fleet>/pull/N",
  "keycloak": { "converged": true, "alias": "google" }
}
```

**Never** return clientId, clientSecret, or admin password.

**Providers allowlist (v1):** `google`, `microsoft` — templates in code; credentials always from fixed platform Secret Manager names (not agent-supplied). `microsoft` takes a required `tenantId` (the customer's Entra tenant GUID; see 3.2) and no `hostedDomain`; `google` takes no `tenantId`.

**Audit:** `identity.idp_enabled` | `identity.idp_disabled` | `identity.idp_denied` with slug, provider, actor, ticket — no secrets.

**Request kind (GitOps twin):** `idp-enable` / `idp-disable` on fleet kinds edits only:

`hub/values.yaml` → `keycloak.realmBootstrap.tenantRealms[<i>].identityProviders`

Same apply-on-merge poller pattern as other fleet request kinds. Class B human merge until soak; then consider `agentApprovable` for default Google with optional hosted domain.

### 3.2 Realm-bootstrap `ensure_idp`

Extend `bootstrap.sh` (existing admin token flow):

- For each realm `identityProviders[]` entry:
  - GET `/admin/realms/{realm}/identity-provider/instances/{alias}`
  - POST or PUT: `providerId`, `enabled`, trust-email, `config.clientId` / `clientSecret` from **env** (not `realms.json`), default scopes `openid profile email`, hosted domain when set
  - `microsoft`: Keycloak's built-in Microsoft provider with `config.tenantId` = the entry's `tenantId`, which moves it from the multi-tenant `common` endpoints to `login.microsoftonline.com/<tenant>/oauth2/v2.0/*`; profile from Graph `/me` (scope `User.Read`). One platform multi-tenant Entra app serves every realm, so a `microsoft` entry without a GUID `tenantId` is refused by the schema, the template and the Job
  - `microsoft`, before the IdP signs anyone in: the realm user-profile `email` attribute is made admin-only (the first-broker-login Review Profile form cannot change the address that e-mail-keyed module accounts are matched on), and IdP mapper `email-from-upn` (`microsoft-user-attribute-mapper`, syncMode `IMPORT`) sets the e-mail from `userPrincipalName`, not the admin-settable Graph `mail`. A new IdP is created disabled and enabled only after both
  - Idempotent; missing credential env → fail closed (no partial IdP)
- Mount provider credential Secrets on the Job via ExternalSecret
- **Do not** embed secrets in ConfigMap `realms.json`

### 3.3 Fleet schema

```yaml
keycloak:
  realmBootstrap:
    identityProviderCredentials:
      google:
        secretName: keycloak-google-idp   # keys clientId, clientSecret
      microsoft:
        secretName: keycloak-microsoft-idp   # rendered only while a realm lists microsoft
    tenantRealms:
      - slug: <slug>
        identityProviders:
          - alias: google
            providerId: google
            enabled: true
            trustEmail: true
            hostedDomain: ""    # optional
          - alias: microsoft
            providerId: microsoft
            tenantId: <Entra tenant GUID>   # required
            enabled: true
            trustEmail: true
```

**New tenants:** provision / realm template includes the default IdP entry so Google-first spokes need no separate human IdP step after platform OAuth + SM exist.

### 3.4 Human residual (CRM-shaped)

| Once | Ongoing |
|---|---|
| Platform OAuth web client in the hub GCP project | Add broker redirect URI when a **new** realm is first enabled (or automate later) |
| SM `platform--keycloak--GOOGLE_IDP_*` and `platform--keycloak--MICROSOFT_IDP_*` (one multi-tenant Entra app) | Approve class-B fleet PRs until `idp-enable` is agent-approvable; Microsoft: the customer's admin consents to the platform app when its tenant restricts user consent |

Broker redirect URI pattern (also returned as `brokerRedirectUri`):

`https://auth.<hub-domain>/realms/client-<slug>/broker/<alias>/endpoint`

If Keycloak converges but the external IdP returns `redirect_uri_mismatch`, API status may set `oauthRedirectMissing: true` and Support pages the operator with that exact URI only — same class of click as module OAuth redirect registration.

## 4. Work breakdown

| # | Unit | Owner | Definition of done |
|---|---|---|---|
| K0 | This plan merged | human | Product lock: keep Keycloak; Control API surface |
| K1 | Runner path policy includes hub Keycloak chart paths | fleet + live control-api | Chart PRs accepted by runners |
| K2 | ESO + values for platform Google IdP secret | chart + fleet | Secret present in platform namespace |
| K3 | `ensure_idp` + realmsJson + chart tests | chart | Tests green; Job converges IdP from values |
| K4 | Control API routes, scopes, audit, openapi | control-api | Tests: no secret material in responses; slug isolation |
| K5 | Request kind `idp-enable` / `idp-disable` | control-api + fleet | Fleet PR touches only IdP desired state |
| K6 | Hub skill: enable IdP via `control_api_request` | packs | No Admin UI; no gcloud in skill body |
| K7 | Prove enable path on two existing tenants via API | hub agent | Login page shows provider; no Admin UI |
| K8 | New-tenant template includes default IdP | fleet / provision | Future spokes OOB for platform Google |
| K9 | Microsoft provider twin | chart + control-api | `ensure_idp` `microsoft` with required `tenantId`; ESO `keycloak-microsoft-idp`; idp requests carry `tenantId` |

## 5. Explicitly rejected

| Idea | Why |
|---|---|
| Hub-agent kubectl or Keycloak Admin login | PRD hub-agent permissions; injection risk |
| Agent-supplied client secrets | Credentials stay platform Secret Manager |
| Per-customer cloud OAuth client as default | Platform-owned broker model |
| Replace Keycloak in v1 | Cost; admin API is sufficient |
| Human Admin UI as steady-state IdP config | Product veto |

## 6. Rollout notes

- Tenants that already have a manual IdP stay working; K3+ makes desired state declarative and re-convergent.
- Tenants without an IdP get the provider only through K3–K7 (API / Job) — not through operator Admin UI instructions.
- Axle docs and PRs stay **product-generic** (no customer or spoke names). Tenant apply lists live in fleet values and hub coordination surfaces.

## 7. Success criteria

1. Hub agent enables Google on a tenant with one Control API call; module login shows Google; no Admin UI.
2. Idempotent re-POST on an already-enabled IdP.
3. Responses and audit contain zero secret material (automated greps).
4. Fleet desired state matches live Keycloak after Job (no drift).
5. New-tenant path includes IdP without a human Keycloak step.
6. Isolation: hub gateway still has no Keycloak admin; only bootstrap Job and the designed control-api path.

## 8. Sources

- brightwire-ai/axle:docs/prd/axle-platform-prd.md
- brightwire-ai/axle:docs/plan/control-api-provision-plan.md
- brightwire-ai/axle:charts/axle-hub/templates/keycloak/realm-bootstrap-configmap.yaml
- brightwire-ai/axle:charts/axle-hub/templates/keycloak/realm-bootstrap-job.yaml
- brightwire-ai/axle:modules/twenty/README.md
- brightwire-ai/axle#243

## Implementation status

- 2026-09-24 — Platform Google OAuth + SM pattern proved for realm broker login on a pilot tenant
- 2026-09-24 — Fleet runner path widened for hub Keycloak chart paths
- 2026-09-24 — v0.4: Control API agent surface; keep Keycloak; ban Admin UI steady state; axle docs product-generic
- 2026-09-26 — K9 in code: axle-hub `ensure_idp` `microsoft` (Keycloak 26.7 built-in provider, `config.tenantId`), credentials `keycloak-microsoft-idp` ← `platform--keycloak--MICROSOFT_IDP_CLIENT_{ID,SECRET}`, rendered only while a realm lists it; Control API idp requests carry `tenantId`. Also fixed: `enabled: false` / `trustEmail: false` now reach Keycloak (jq `//` had replaced them with true). Review: microsoft realms lock the user-profile e-mail to admins and take the e-mail from the UPN (IdP created disabled until both converge); idp requests refuse non-string provider/tenantId and a microsoft hostedDomain
