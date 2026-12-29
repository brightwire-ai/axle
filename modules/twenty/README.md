# modules/twenty (CRM)

Tenant Twenty CRM behind an oauth2-proxy gate on the tenant realm (`module.yaml` `sso.mode: oauth2-proxy`,
`chart/values.yaml`). Lifecycle: `docs/runbooks/module-authoring.md`; chart tests `chart/tests/run.sh`.

## Worker

The Twenty worker (`yarn worker:prod`) runs as a **container in the server pod**, not its own Deployment
(TW-COLOC). Both need the tenant data claim `twenty-local-storage` (data contract `local-storage`:
attachments and workspace files, `STORAGE_TYPE=local`), and that claim is `ReadWriteOnce` with a
bind-on-first-consumer storage class (`standard-rwo`): it attaches on a single node, so a separate worker
Deployment can be scheduled onto another node and stay `Pending` on Multi-Attach forever — which is what
the fleet saw (tenant-c, 2026-10-30: `twenty-worker` Pending since 04:04 while the Ready server pod)
held the claim on another node).

Colocation is the fix that does not depend on scheduler luck:

- One Deployment `twenty`: containers `twenty` (server), `worker`, and the `oauth2-proxy` gate. The claim
  is mounted once at `twenty.storage.mountPath` in both Twenty containers (`STORAGE_LOCAL_PATH`).
- `twenty.worker.enabled: false` drops the worker container; the server keeps the claim. There is no
  `twenty.worker.replicas` any more — the worker scales with `twenty.replicas`.
- The worker container carries no probes: readiness, liveness and startup probes stay on the server
  container, so a worker crash restarts that container only and the pod stays in the Service endpoints.
  The trade-off to know: the worker now shares the server's fate at pod level (node drain, OOM-kill of the
  pod, rollout), and its worker-profile resources (`profiles.<p>.worker`) are summed onto the same node.
- Rejected alternatives: required affinity on either side (a stuck pod can swap nodes on recreate and
  deadlock again; mutual required affinity deadlocks a first install, when neither pod exists yet — the
  Akaunting migrate hook uses preferred affinity for exactly that reason). ReadWriteMany would move the
  claim off the tenant-data storage class. NetworkPolicy needs no selector change: the worker's egress
  (Redis, IdPs, mail relay) is the server pod's egress, and the Redis ingress already names the module
  pods.

Tests: `chart/tests/test_render.sh` (colocated pod, single PVC mount, redis without the claim, worker
toggle, no affinity).

## Sign-in methods

The gate authenticates the browser against Keycloak, but Twenty community has no OIDC of its own: past the
gate the user still signs in to Twenty. `twenty.auth` chooses which of Twenty's methods are offered
(`GET /client-config` -> `authProviders`); the legacy instances offered Google next to e-mail/password.

```yaml
twenty:
  signUpDisabled: false          # IS_SIGN_UP_DISABLED
  auth:
    password:
      enabled: true              # AUTH_PASSWORD_ENABLED (default on)
    google:
      enabled: true              # AUTH_GOOGLE_ENABLED
      clientIdKey: TWENTY_GOOGLE_CLIENT_ID
      clientSecretKey: TWENTY_GOOGLE_CLIENT_SECRET
      callbackUrl: ""            # default https://<module hostname>/auth/google/redirect
    microsoft:
      enabled: false             # AUTH_MICROSOFT_ENABLED
      clientIdKey: TWENTY_MICROSOFT_CLIENT_ID
      clientSecretKey: TWENTY_MICROSOFT_CLIENT_SECRET
      callbackUrl: ""            # default https://<module hostname>/auth/microsoft/redirect
      apisCallbackUrl: ""        # AUTH_MICROSOFT_APIS_CALLBACK_URL, default https://<module hostname>/auth/microsoft-apis/get-access-token
```

| Object | Purpose |
|---|---|
| env `AUTH_*` on server, worker and the migration hook | rendered from `twenty.auth`; environment values take precedence over Twenty's admin-panel config store |
| ExternalSecret `module-twenty-auth` (wave -6, `deletionPolicy: Delete`) | only while a provider is on; syncs `tenant--<slug>--<clientIdKey>` and `tenant--<slug>--<clientSecretKey>` from the tenant SecretStore, only for the providers that are on, so a tenant without an OAuth client renders no reference to the keys |
| NetworkPolicy `module-twenty-server-egress` | Google on: `network.googleApis.cidrs` (the Private Google Access VIP; `www.googleapis.com` token and userinfo calls resolve there inside the VPC). Microsoft on: `network.microsoftIdentity.cidrs` (Entra `login.microsoftonline.com`, `graph.microsoft.com`). The browser reaches `accounts.google.com` / `login.microsoftonline.com` on its own |

The OAuth client lives with the tenant, under the tenant secret prefix, because the tenant SecretStore
identity reads `tenant--<slug>--*` only (`int--crm--*` is the mcp-crm identity's; PRD T5). Enabling a
provider for a tenant:

1. Create `tenant--<slug>--TWENTY_GOOGLE_CLIENT_ID` and `tenant--<slug>--TWENTY_GOOGLE_CLIENT_SECRET`
   (or the `TWENTY_MICROSOFT_*` pair) in the fleet project's Secret Manager, piped, never echoed.
2. Register the redirect URIs on the OAuth client (Google Cloud console, "Authorized redirect URIs") or
   the Entra app registration (Web platform redirect URIs): `https://<module hostname>/auth/google/redirect`;
   for Microsoft both `https://<module hostname>/auth/microsoft/redirect` and
   `https://<module hostname>/auth/microsoft-apis/get-access-token`.
3. Set `twenty.auth.<provider>.enabled: true` under the **twenty** entry of `spokes/<slug>/modules.yaml`
   (fleet PR). The server rolls; `GET /client-config` on `twenty-api:3000` shows
   `authProviders.<provider>: true`, and ExternalSecret `module-twenty-auth` reports `SecretSynced`.

### Microsoft spoke checklist

A spoke whose realm brokers Microsoft (`hub/values.yaml` `keycloak.realmBootstrap.tenantRealms[<slug>]`
`identityProviders` with `providerId: microsoft`) gets Twenty's "Continue with Microsoft" as well. The
working shape is the one the first Microsoft spokes run:

```yaml
# spokes/<slug>/modules.yaml, the twenty entry (never another module's values)
  - name: twenty
    enabled: true
    values:
      twenty:
        auth:
          microsoft:
            enabled: true
            clientIdKey: TWENTY_MICROSOFT_CLIENT_ID
            clientSecretKey: TWENTY_MICROSOFT_CLIENT_SECRET
        # Releases before apisCallbackUrl rendered it only through extraEnv; the chart skips its own entry
        # when extraEnv names it, so keeping it here is safe on every release.
        extraEnv:
          - name: AUTH_MICROSOFT_APIS_CALLBACK_URL
            value: https://<slug>-crm.<domain>/auth/microsoft-apis/get-access-token
      module:
        hostname: <slug>-crm.<domain>
```

| Piece | Value | Who |
|---|---|---|
| Entra app (customer tenant) | A **new multi-tenant** app (`AzureADMultipleOrgs`), e.g. "Axle CRM (<slug>)". Twenty hard-codes the `common` endpoint, so the realm's single-tenant Keycloak broker app cannot be reused (AADSTS50194). Delegated Graph `openid`, `email`, `profile`, `offline_access`, `User.Read` with admin consent | Human with the customer's Entra admin |
| Redirect URIs (Web) | `https://<slug>-crm.<domain>/auth/microsoft/redirect` and `https://<slug>-crm.<domain>/auth/microsoft-apis/get-access-token` | same |
| Lock-down | Enterprise app "Assignment required" on; assign each person who should see the button | same |
| Secret Manager (fleet project) | `tenant--<slug>--TWENTY_MICROSOFT_CLIENT_ID`, `tenant--<slug>--TWENTY_MICROSOFT_CLIENT_SECRET` (client secret piped from Entra, never printed; never overwrite an existing pair) | same |
| Fleet | the block above; `provision-spoke.sh --microsoft-sso` (or a realm that already brokers Microsoft) emits it | runner / PR |
| Sync check | `module-twenty-auth` `SecretSynced`; env `AUTH_MICROSOFT_ENABLED=true` with both callback URLs on the module hostname; the sign-in page shows the button | operator |

Merge the fleet PR only once both secrets exist; otherwise `module-twenty-auth` cannot sync and the server
cannot start. your-org-fleet CI `twenty-auth` (`ci/twenty_auth_guard.py`) fails a PR that puts these
settings under another module or outside `values.twenty`, or that enables Twenty on a Microsoft spoke without
them (explicit `twenty.auth.microsoft.enabled: false` records an opt-out). The chart also fails the render on
a top-level `auth.<provider>` and its `values.schema.json` rejects unknown keys under `twenty.auth`.

`twenty.auth.password.enabled: false` removes the password form once a provider is on; sign-up stays
governed by `twenty.signUpDisabled`. Twenty's own Google/Microsoft *APIs* integrations (Gmail, Calendar,
Outlook sync: `MESSAGING_PROVIDER_*`, `CALENDAR_PROVIDER_*`) are not part of this module yet; the chart sets
`AUTH_MICROSOFT_APIS_CALLBACK_URL` only because Twenty (v2.15 through v2.73) refuses to boot without it once Microsoft
sign-in is on. Tests: `chart/tests/test_auth.sh`.

## Upgrades

Fresh installs start on the chart default (`v2.73.0`). Existing spokes still on `v2.15.0` must follow
[`migrations/staged-upgrade-v2.15-to-v2.73.md`](migrations/staged-upgrade-v2.15-to-v2.73.md) instead of jumping
directly to `v2.73.0`: in the same fleet change that adopts the new `module-twenty` chart version, pin
`values.image` on that spoke's `twenty` entry in `spokes/<slug>/modules.yaml` to Stage 1, advance one stage
per fleet change with its pre-upgrade backup and verification gates, and remove the override for Stage 6.

`migrations/migrate.sh` enforces the documented stage boundaries (`2.24.0`, `2.35.0`, `2.45.0`, `2.55.0`,
`2.69.0`) before running `yarn command:prod upgrade` on an existing database that is not already up to date,
refusing any rollout that would skip a boundary, and records completed stages in `axle_migrate.completed_stage`
after the post-upgrade `Up to date` check passes. Fresh databases and already up-to-date re-syncs are exempt
from the staged-upgrade guard; documented single hops and upgrades beyond `v2.73.0` crossing no boundary pass
it without an override. No chart value or environment variable bypasses the guard; an approved one-shot
override runs a manual one-off Job as documented in
[`migrations/staged-upgrade-v2.15-to-v2.73.md`](migrations/staged-upgrade-v2.15-to-v2.73.md#manual-one-shot-override)
(warnings are logged, and the downgrade guard stays enforced).
