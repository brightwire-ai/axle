# Runbook: hub Pulse (`pulse.profile: hub`)

The hub's web console runs on the same `pulse-spoke` image as every spoke, switched to the hub profile. Plan:
`docs/plan/hub-pulse-plan.md`; Planka board "Hub Pulse implementation". Live at `https://hub-pulse.axle.example.com/`
(first deployed 2026-10-07).

## Layers

| Layer | Lives in | Changed by |
|---|---|---|
| Image | `axle/services/pulse` -> `pulse-spoke@sha256:...` (same image as spokes) | axle PR; fleet `hub/pulse-values.yaml` `images.pulse` pins the digest |
| Chart | `axle-spoke`, release `hub-agents` (the hub gateway's Application) | fleet `bootstrap/hub-agents.yaml` `targetRevision`; Pulse values are the second value file |
| Runtime config | fleet `hub/pulse-values.yaml` -> ConfigMap `pulse-config` (`PULSE_MODE=hub`, `PULSE_MODULES`, groups, link-outs) | fleet PR; Argo syncs `hub-agents` |
| Secrets | `platform--hub-agents--PULSE_AUTH_SECRET`, `--PULSE_OIDC_CLIENT_SECRET`, `--CONTROL_API_TOKEN_PULSE` -> ExternalSecret `pulse-secrets` | human (secret values never in git) |
| Sign-in | hub realm client `pulse` (fleet `hub/values.yaml` `keycloak.realms.hub.clients`); groups `hub-admins` (admin), `hub-viewers` (viewer) | fleet PR on `axle-hub` (identity change: human decision) |
| Data | Control API only: as the signed-in hub admin where the human principal may read (HP02, below), else through the `pulse` token: `/api/tenants`, telemetry, `/api/fleet/{status,spend,projects}`, `/api/llm/keys`, requests, reviews, runners; Admin adds `/api/tenants/hub/audit`, `/api/releases`, `/api/diagnostics/{namespaces/:ns/pods,argocd/applications}`; Admin › Secrets adds `/api/secrets?view=metadata` (names and metadata only, as the admin) | axle `services/control-api` (HP03, #717) |
| Hub dashboards | `hub-content` repo -> `example-project-b-hub-{dashboards,datasets}` (GSA `hub-pulse@`) | content PRs; producers in `hub/pulse-values.yaml` `datasets` (HP05) |

The boundary: Pulse holds no Kubernetes, Secret Manager, Argo, Keycloak-admin or LiteLLM credential. The `layering`
step in `services/pulse/cloudbuild.yaml` fails the build if such a client returns. Spokes 404 every hub path
(`lib/modules.ts` `isGatedPath`) before auth.

## HP02 human principal

Pulse calls the Control API as the signed-in hub admin, so reads and decisions are audited as that person
(`human:<email> via pulse`), not as the `pulse` token.

**How it works.**

1. Sign-in (hub realm, client `pulse`). The client's audience mapper adds `control-api` to the access token
. Pulse keeps the access token, its expiry and the refresh token in the encrypted Auth.js session
   cookie. They are never in `/api/auth/session` or in page props: the browser sees only
   `humanPrincipal: active | retry | reauth | none`. Spokes keep none.
2. Refresh. Within 60 s of expiry, Pulse refreshes through the realm token endpoint with the `pulse` client
   secret (`PULSE_OIDC_CLIENT_SECRET`). If the refresh is refused (400 `invalid_grant`: the Keycloak SSO session
   ended, the token was revoked; 401; or a 200 without a token), Pulse drops the tokens, decisions are disabled,
   and the Queue shows "Sign in again". A transient failure (network, timeout, 5xx) keeps the refresh token: that
   request reads with the `pulse` token, decisions say "try again", and the next request refreshes again.
3. Routing. `services/pulse/lib/hub/control-api.ts` `HUB_ROUTES` is the one table. A route on the Control API's
   `HUMAN_ROUTES` that the `hub-admin` scopes allow uses the admin's token when Pulse has one, and the `pulse`
   token otherwise. `/api/tenants`, `/api/tenants/:slug/{breakglass,audit,requests}`, `/api/requests[/:id]`,
   `/api/fleet/{status,spend,projects}`, `/api/llm/keys`, `/api/releases`, `/api/diagnostics/namespaces/:ns/pods` and
   `/api/diagnostics/argocd/applications` are such routes. Telemetry, reviews and runners always
   use the `pulse` token. Only Pulse admins (`hub-admins`) read with their own token. Viewers read with the
   `pulse` token, because the Control API refuses a token without a hub-admin group. A route not in the table is
   never called.
4. Decisions (Queue, needs-human rows). These are approve and reject. The `hubWrite()` helper sends only the
   admin's token, never the `pulse` token. The steps:
   - Preview: Pulse reads the request, then `POST /api/confirmations {action, requestId}`. The Control API opens a
     one-use, five-minute confirmation bound to the person, the action and a hash of the request. The preview
     shows the effect, the audit event (`request.approved` / `request.rejected` on the request's tenant stream)
     and any PR.
   - Confirm: Pulse calls `POST /api/confirmations/:id/accept` and then `POST /api/requests/:id/approve|reject
     {confirmationId}`. If the request changed after the preview, or the person or action differs, the Control
     API answers 403 and nothing is decided.
   - Result: the new state and the audit id, read from `GET /api/tenants/:slug/audit`.

   The Pulse route (`POST /api/hub/requests/:id/decision`) takes same-origin JSON only (CSRF) and the Pulse admin
   role. The Control API checks the group, scope and confirmation again. "Needs-human" is not a Pulse action:
   the Control API keeps `POST .../needs-human` for hub agents and the hub token.

**MCP channel (2026-10-08).** A human hub-admin signed in to Axle MCP can decide the same request without
opening this page. The assistant calls `requests_preview`, then `requests_approve`, `requests_reject`, or `requests_close` with
the preview's `payloadHash` and `updatedAt`. The Control API does not use the browser confirmation for that
call. The person's verified access token (exchanged to audience `control-api`) is the person. There is no
separate ID-token nonce on this channel: the OIDC verifier accepts access tokens (`typ: Bearer`) and refuses
an ID token. The audit event is `request.approved`, `request.rejected`, or `request.closed` with `channel: mcp` and
`decidedBy: hub-admin:<email>`. `requests_close` sets status `closed` (not a refusal) and requires `closeReason`. A changed revision is 409. `site-publish` is refused here and stays on the
Pulse publisher path. A `policy` change, and any other row the merge-class policy marks core, still requires `coreApproval` on the server, including when the status is needs-human. A hub agent
is offered `requests_preview` and `requests_close` and may close kind `support` only; the audit actor is then `hub-agent:<persona>`. Approve, reject, and applied stay this human session. A spoke-agent
token is not offered the tools. Pulse itself is unchanged: the Queue still confirms in the
browser. Recipe: `docs/skills/hub-admin/request-decisions/SKILL.md`.

**Request comments (follow-up for Pulse).** `requests_comment` appends a note on the Control API request. Hub Pulse has no ticket detail page. The Queue and tenant tables show identifiers, kind, and status. Support summaries stay off those tables. Cross-tenant pages do not show comment bodies. Comments are not rendered here until a ticket detail view exists.

**What the human needs.** Membership of the hub realm group `hub-admins`. MFA is not required for the hub
(`controlApi.operator.mfa.required: false` in fleet `hub/values.yaml`; the hub signs in with Google SSO only, and
Keycloak emits no `amr`). If the hub ever sets `required: true`, a Pulse token without an `amr` second factor gets
a 403 "needs multi-factor authentication".

**Keycloak note.** Pulse may refresh with the same refresh token twice: once when rendering a page, where the
cookie cannot be rewritten, and once in a route handler. Keep "Revoke Refresh Token" off on the hub realm, or
admins are asked to sign in again more often.

## Keycloak hub console access (Identity admin)

The `serviceUrls.identity` link-out (`IDENTITY_URL`) points to `https://auth.axle.example.com/admin/hub/console/`.
Opening that view authenticates against Keycloak's `security-admin-console` client in realm `hub`, and Keycloak's
`AdminConsole.whoAmI` endpoint returns **HTTP 403** unless the signed-in human holds at least one effective client
role on the `hub` realm's `realm-management` client.

### Why `hub-admins` must never receive console roles

- `charts/axle-hub/templates/keycloak/realm-bootstrap-configmap.yaml` (`ensure_responder_client`) adds automated
  mention-responder service accounts to the `hub-admins` group.
- **Never grant `realm-management` client roles to `hub-admins`.** A group-wide grant would hand Keycloak console and
  directory administration roles to automated responders.
- `realm-bootstrap` grants `realm-management` `view-users` only to the dedicated `control-api-directory` service
  account (`ensure_directory_client`), stripping all other `realm-management` roles from it. No human user receives
  `realm-management` roles automatically from `realm-bootstrap`.

### Least-privilege human operator permission path

Assign `realm-management` client roles in realm `hub` **only** to named human operators or to a dedicated
**human-only** Keycloak group (for example `hub-identity-viewers` or `hub-identity-operators`) that never contains
service accounts or responders:

| Operator need | `realm-management` client roles (realm `hub`) | Scope |
|---|---|---|
| Read-only inspection (recommended default for viewing users, groups, and realm state) | `view-users`, `query-users`, `query-groups`, `view-realm` (add `view-clients`, `query-clients` if client inspection is needed) | Inspect users, group memberships, and realm settings without write access |
| User and group administration (named human operators only) | Above roles plus `manage-users` | Create/edit users, group memberships, and required actions |
| Break-glass realm administration | `realm-admin` (or `manage-realm`) | Full `hub` realm administration; reserve for break-glass Keycloak administrators |

### Verify the browser SSO account and effective roles

Before granting any role, confirm which Keycloak user record the human's browser SSO session maps to, verify their
effective `realm-management` roles (including inherited group roles), and confirm `hub-admins` carries zero console
roles. Run from a machine that can reach `keycloak-http.platform.svc.cluster.local:80` (or via
`kubectl -n platform port-forward svc/keycloak-http 8080:80` with `KC_URL=http://127.0.0.1:8080`). Never print the
admin password or token.

```bash
NS=platform
KC_URL=http://keycloak-http.${NS}.svc.cluster.local:80
OPERATOR_EMAIL=operator@example.com
USER=$(kubectl -n "$NS" get secret keycloak-admin -o jsonpath='{.data.username}' | base64 -d)
PASS=$(kubectl -n "$NS" get secret keycloak-admin -o jsonpath='{.data.password}' | base64 -d)
TOKEN=$(curl -fsS -X POST "$KC_URL/realms/master/protocol/openid-connect/token" \
  -d grant_type=password -d client_id=admin-cli \
  --data-urlencode "username=$USER" --data-urlencode "password=$PASS" \
  | jq -r '.access_token // empty')
[ -n "$TOKEN" ]

# 1. Resolve the hub realm-management client id and the named human user.
RM_ID=$(curl -fsS -H "Authorization: Bearer $TOKEN" \
  "$KC_URL/admin/realms/hub/clients?clientId=realm-management" | jq -r '.[0].id')
UID_HEX=$(curl -fsS -H "Authorization: Bearer $TOKEN" \
  "$KC_URL/admin/realms/hub/users?email=$(jq -rn --arg e "$OPERATOR_EMAIL" '$e|@uri')&exact=true" \
  | jq -r '.[0].id')
[ -n "$RM_ID" ] && [ -n "$UID_HEX" ]

# 2. Check federated identity links and active sessions to confirm the browser SSO account matches.
curl -fsS -H "Authorization: Bearer $TOKEN" "$KC_URL/admin/realms/hub/users/$UID_HEX/federated-identity" \
  | jq '[.[] | {identityProvider, userName}]'
curl -fsS -H "Authorization: Bearer $TOKEN" "$KC_URL/admin/realms/hub/users/$UID_HEX/sessions" \
  | jq '[.[] | {id, start, lastAccess, clients}]'

# 3. Inspect effective (direct + inherited) realm-management client roles for the human.
curl -fsS -H "Authorization: Bearer $TOKEN" \
  "$KC_URL/admin/realms/hub/users/$UID_HEX/role-mappings/clients/$RM_ID/composite" \
  | jq '[.[].name] | sort'

# 4. Confirm hub-admins holds ZERO realm-management roles (must output []).
HUB_ADMINS_GID=$(curl -fsS -H "Authorization: Bearer $TOKEN" \
  "$KC_URL/admin/realms/hub/groups?search=hub-admins&exact=true" \
  | jq -r '.[] | select(.name=="hub-admins") | .id')
curl -fsS -H "Authorization: Bearer $TOKEN" \
  "$KC_URL/admin/realms/hub/groups/$HUB_ADMINS_GID/role-mappings/clients/$RM_ID" \
  | jq '[.[].name]'

unset PASS TOKEN
```

### Grant least-privilege read-only console roles to a named human operator

Using the same `$KC_URL`, `$TOKEN`, `$RM_ID`, and `$UID_HEX` (or a dedicated human-only group id instead of
`$UID_HEX`), assign the read-only role set and re-check effective roles:

```bash
ROLES_JSON=$(
  for role in view-users query-users query-groups view-realm; do
    curl -fsS -H "Authorization: Bearer $TOKEN" \
      "$KC_URL/admin/realms/hub/clients/$RM_ID/roles/$role" \
      | jq -c '{id, name}'
  done | jq -sc '.'
)
curl -fsS -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  "$KC_URL/admin/realms/hub/users/$UID_HEX/role-mappings/clients/$RM_ID" \
  -d "$ROLES_JSON"
```

After the grant:

1. Ask the human operator to sign out of Pulse and Keycloak and sign in again so the fresh token carries
   `resource_access["realm-management"].roles`.
2. Confirm the operator can open `https://auth.axle.example.com/admin/hub/console/` and view users/groups.
3. Confirm ordinary `hub-viewers`, non-granted `hub-admins`, and automated responder service accounts (`service-account-*`)
   hold zero `realm-management` roles (`[]`) and cannot open the console.

### How Hub Pulse gates the Identity admin link

- **Non-admins / viewers** (`hub-viewers`, operator sessions, `viewerOnly` sessions): Pulse omits `serviceUrls.identity`
  from browser state (`window.__PULSE`) and never renders the **Identity admin** link in navigation or on `/admin`.
- **Hub admins with verified console access:** Pulse checks `resource_access["realm-management"].roles` on the signed-in
  human's Keycloak token (server-side; service-account tokens are rejected). When the hub's `pulse` client disables
  full scope, an operator may optionally configure `PULSE_IDENTITY_ADMIN_GROUP` to a dedicated human-only Keycloak group
  (defaults to unset; broad groups including `hub-admins`, `operators`, `hub-viewers`, `pulse-admins`, and
  `pulse-viewers` are always rejected). Only valid `https://` URLs (`safeHref`) are rendered.
- **Hub admins without console access:** Pulse hides the **Identity admin** entry from the top **Other** menu and
  replaces the link under **Admin → Identity and tools** with a status notice explaining why `hub-admins` does not grant
  Keycloak console access and which `realm-management` roles are required.

## Conventions

- `serviceUrls` ids render as `<ID>_URL` env vars. Never use an id that collides with a Pulse setting
  (`keycloak`, `control_api`, `auth`, `pulse_public`): `keycloak` once replaced `KEYCLOAK_URL` and broke readiness
. The Keycloak console link-out is `identity`.
- The `pulse` Control API token is read-only and never writes. Pages show an inline "token lacks `<scope>`" notice
  on 403 instead of failing; widening scopes is a token re-mint (human). Writes run as the signed-in hub admin
  (HP02 below).
- Cross-tenant pages show counts, states, spend and identifiers, never card titles, comments or ticket bodies.

## Change the image or chart

1. Image: take the `dev-<sha>` digest that `build-images` published for the axle main commit
   (`gcloud artifacts docker images list .../axle-images/pulse-spoke --include-tags --project example-project-b`) and pin it
   in `hub/pulse-values.yaml`.
2. Chart: render `hub-agents` at the old and new `axle-spoke` version with both value files and diff before moving
   `bootstrap/hub-agents.yaml`. The chart move also restarts the hub gateway, so check that no agent turn is active
   (`kubectl -n hub logs deploy/gateway -c gateway --since=10m`).
3. After Argo syncs: `curl -s https://hub-pulse.axle.example.com/api/readyz` answers 200.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `/api/readyz` 503 `pulse config invalid: auth.keycloakUrl ...` | a `serviceUrls` id rendered over `KEYCLOAK_URL` | rename the id (Conventions) |
| `/api/readyz` 503 other `pulse config invalid` | a value in `hub/pulse-values.yaml` fails `schemas/pulse-config.json` | read the message from `kubectl -n hub exec deploy/pulse -- node -e 'fetch("http://127.0.0.1:3000/api/readyz").then(async r=>console.log(await r.text()))'` |
| Keycloak shows `Invalid parameter: redirect_uri` | hub realm client `pulse` lacks `https://hub-pulse.axle.example.com/*` | human: add the redirect URI and web origin in fleet `hub/values.yaml`, sync `axle-hub` |
| Signed in, page says forbidden | user not in `hub-admins` or `hub-viewers` in the hub realm | add the user to the group (human) |
| Section shows "token lacks `fleet:read`" | the `pulse` token has `tenants:read`, `telemetry:read` only | human: re-mint `CONTROL_API_TOKEN_PULSE` with the scopes the pages list (HP04 report). Then restart Pulse after the token re-mint: the pod reads `pulse-secrets` through `envFrom` at start only, and the chart cannot see a Secret Manager version change (no render-time signal), so nothing rolls it. Wait for the ExternalSecret to sync (`kubectl -n hub get externalsecret pulse-secrets`; up to `secrets.refreshInterval`), then `kubectl -n hub rollout restart deploy/pulse` (or delete the pod: `kubectl -n hub delete pod -l axle.dev/component=pulse`) |
| Fleet hub strip or Argo columns empty, `unavailable.argo` | Control API diagnostics disabled or Argo unreadable | Control API `DIAG_ENABLED`, `DIAG_ARGOCD_NAMESPACE` |
| Spend section 503 | neither LiteLLM daily aggregates (`LITELLM_ADMIN_KEY`, `/user/daily/activity`) nor the spend-log fallback (`LITELLM_SPEND_KEY`) answered; the reason names both | Control API env; `docs/runbooks/tenant-spend.md` (fleet spend section) |
| Spend slow (~25 s), "truncated", `unavailable.aggregate` | the daily-aggregate read failed, so the answer came from the spend-log walk (`source: spend-logs`) | read the reason in `unavailable.aggregate`; check the llm-proxy and `LITELLM_ADMIN_KEY` |
| Spend by persona shows only `unattributed` with "persona: ..." | the daily aggregates carry no `end_user` (`source: aggregate`); expected for `24h`, `7d` and `30d` | the gateway seat table (hub and spokes) is `GET /api/fleet/spend?since=48h` (spend logs). One tenant, including its chat key, is `GET /api/tenants/{slug}/spend` |
| Projects section 503 | `SWEEP_TENANTS` unset on the Control API | Control API env |
| Admin menu item disabled, or Admin says "needs the hub-admins group" | `hub-admin` missing from `PULSE_MODULES` (fleet `hub/pulse-values.yaml`), or the user is not in `hub-admins` | add the module id (fleet PR); add the user to the group (human). Admin is read-only: audit (`hub` stream; a prefix chip asks the Control API for the newest 200 matching events with `?prefix=`; the default view reads the newest 500 and hides llm-proxy `budget.spend` ticks and the `fleet.read` / `spend.read` / `llm.read` page-view audits, "Show all" keeps them), tenants, open break-glass, releases and adopts, `hub`/`platform` pods and Argo apps |
| Identity admin link hidden, Admin says "access not granted for this account", or `/admin/hub/console/` returns 403 | `hub-admins` does not carry Keycloak `realm-management` client roles (and must never receive them because automated responders belong to `hub-admins`), or the browser SSO session signed into a different account | follow [Keycloak hub console access (Identity admin)](#keycloak-hub-console-access-identity-admin) to verify the browser SSO account and effective roles, grant least-privilege `realm-management` roles (`view-users`, `query-users`, `query-groups`, `view-realm`, plus `manage-users` only when edits are required) to the named human operator or a dedicated human-only group, then sign out and in again |
| Admin › Secrets (`/admin/secrets`) says "for hub admins", "sign in again", or "the hub refused this for your account" | the page is the Pulse admin role only and reads `GET /api/secrets?view=metadata` as the signed-in admin (never with the `pulse` service token, so the `secrets.list` audit record always names the person); the Control API needs `secrets:read-meta` in the hub-admin scopes and the route on `HUMAN_ROUTES` (PULSE-SECRETS) | add the user to `hub-admins` (human), or sign in again. The page shows names and metadata only (scope, tenant, allowlisted `axle-*` labels plus `migrated-from`/`migration`, version count, latest version state, created, last rotated, a "No enabled version" flag, the ExternalSecrets that read each name under Used by, and a Missing list of names an open `secret-rotate` request or an ExternalSecret expects but Secret Manager lacks or has no enabled version for; PULSE-SECRETS.1); no value is read, cached or shown. Filter by migration with the Migration tabs or `?migration=<label value>`. "The hub cannot read which workloads use each secret" means the Control API answered `unavailable.externalSecrets`: it could not `list` `externalsecrets.external-secrets.io`, so Used by shows "Unknown" and only request-named secrets are checked. The `axle-hub` chart grants `get`/`list` on ExternalSecrets (names and remote keys, never values) in the diagnostics ClusterRole, bound cluster-wide to the `control-api` ServiceAccount; Used by and the ExternalSecret half of Missing work once the hub's `axle-hub` Application pins a chart with that rule and `controlApi.diagnostics.enabled` is on (the default). If it still shows, check the pin (`kubectl auth can-i list externalsecrets.external-secrets.io --as=system:serviceaccount:platform:control-api -A`). Request links open a prepared request on the same page: Pulse files nothing (a person cannot file requests on the Control API), so hand the text to a hub agent; the request then waits in the Queue for approval. Only Control API generated names (`axle-managed-by=control-api`, `axle-kind=generate`) can be rotated by a `secret-rotate` request; placeholders and protected names need a person in Secret Manager. A version count of "Unknown" means `versions.list` was refused for that name (Control API GSA `control-api@` has list/metadata on `tenant--`, `platform--`, `int--` only; `admin--` names are never listed). Every view is in the hub audit stream as `secrets.list` (filter and counts only) |
| Admin › Releases warns that release adoption dispatch is unavailable | no `FLEET_REPO`, GitHub App / `REPOS_ALLOWLIST` missing, or `controlApi.repos.releaseAdoptImplicit` is false and `adopt-release.yml` is not on `workflowAllowlist` | configure the fleet repo and App; leave the implicit permit on, or add an explicit `adopt-release.yml` allowlist entry. Saving auto-update still needs MFA and confirmation. Sweeps stay off until a hub admin saves a non-off mode |
| Admin › Releases asks to re-confirm auto-update | a `tagged` or `main` policy was saved before dispatch consent existed, or while adopt-release dispatch was not permitted | a hub admin re-confirms the current policy with MFA and confirmation. Sweeps stay idle until that re-confirm. The save records the dispatch permit version and whether dispatch was permitted at save time |
| Admin › Secrets **Enter value** refused, or the form says the value cannot be set | Placeholders, names with no enabled version and missing integration credentials (`int--<server>--<slug>--<KEY>` with a key the server declares) show **Enter value** for a Pulse admin: preview, then Confirm, then the value is sent once to `POST /api/secrets/:name/value` as the admin (needs `secrets:write-value` in the hub-admin scopes); the answer is the version and time only, audited `secret.value.set` without the value. Values are write-only: nobody can view them in Pulse after saving. Generated names are refused (rotate them). A version count of "Unknown" means `versions.list` was refused for that name (Control API GSA `control-api@` has list/metadata on `tenant--`, `platform--`, `int--` only; `admin--` names are never listed). Every view is in the hub audit stream as `secrets.list` (filter and counts only) | see the Control API `secret entry` row; generated secrets rotate through `secret-rotate`, `admin--` and protected names are refused |
| ExternalSecret `pulse-secrets` not synced | one of the three `platform--hub-agents--*` secrets missing | recreate it (human); `kubectl -n hub get externalsecret pulse-secrets` |
| Queue says "Your hub sign-in was not accepted by the Control API (401 ... audience not accepted)" | the access token's `aud` lacks `control-api` (client `pulse` audience mapper missing), or the realm is not in `OIDC_ISSUERS` | human: check `keycloak.realms.hub.clients[pulse].audiences` in fleet `hub/values.yaml` and `controlApi.operator.realms`; then sign out and in |
| Queue says "refused this for your account (403: human principal is in no hub-admin group)" | the user is not in `hub-admins`, or the token has no `groups` claim | add the user to `hub-admins` (human); sign out and in so the token carries the group |
| Decision buttons disabled with "your hub sign-in has expired" | the refresh token was refused (Keycloak SSO session idle or max reached, or revoked), or the session predates HP02 | sign in again; frequent repeats: check the hub realm SSO session timeouts and "Revoke Refresh Token" (off) |
| Decision buttons disabled with "could not be refreshed just now" | Keycloak did not answer the token refresh (network, timeout, 5xx); the session keeps the refresh token | reload after a few seconds; Pulse retries the refresh on the next request (5 s back-off). Persistent: check the hub Keycloak pods |
| Spend shows "Unknown" with a reason | the Control API could not read the tenant's LiteLLM team (`unavailable.team`) or the budget policy (`unavailable.budgets`), so the soft alert and hard stop are not known | check the llm-proxy (`docs/runbooks/tenant-spend.md`); the state returns on the next read (60 s cache) |
| Fleet shows the basic tenant list with "did not answer" | `GET /api/fleet/status` timed out or failed at the network level, so Pulse fell back to tenants + telemetry | the llm-proxy probe has its own 3 s deadline (`unavailable.llmProxy`) and the answer is cached 30 s; check the Control API logs for the slow source |
| Queue says "Only the newest 500 needs-human requests were returned" | more than 500 requests wait on a human (the Control API caps `limit` at 500, newest first) | decide or reject the backlog and reload; the oldest are the ones not listed |
| Confirm answers "confirmation does not match this action" or "expired" | the request changed after the preview, or more than 5 minutes passed | reload the queue and preview again |
| Hostname or ConfigMap change did not restart Pulse | `envFrom` is read at start only, and charts before this change hashed only `pulse.config` into `checksum/config` | delete the pulse pod (`kubectl -n hub delete pod -l axle.dev/component=pulse`). The chart now hashes the rendered `pulse-config`, so this is needed only on an older `axle-spoke` version |
