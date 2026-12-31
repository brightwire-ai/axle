# axle-hub

Hub control-plane glue for an Axle hub cluster (plan Phase 3). The chart is
neutral: every hostname, project and tenant name comes from the fleet repo's
`hub/values.yaml`, delivered by the `hub` Application that
`axle-argocd-bootstrap` renders.

| Component | Objects | Off switch |
|---|---|---|
| `platformSecrets` | `ClusterSecretStore/axle-platform` (GCP Secret Manager, Workload Identity as the ESO KSA, `conditions` limit it to the platform namespace) and one `ExternalSecret` per entry in `platformSecrets.secrets` | `platformSecrets.enabled` |
| `llmProxy` | `ServiceAccount/llm-proxy` (Workload Identity annotation from `llmProxy.serviceAccount.gsaEmail`, no API token); the upstream LiteLLM chart runs with `serviceAccount.create: false` so its PreSync migration hook finds the SA | `llmProxy.serviceAccount.create` |
| `keycloak` | Ingress `NetworkPolicy` (edge LB ranges + same namespace, ports 8080/9000), GKE `HealthCheckPolicy` on `/health/ready`, realm bootstrap `Job` (Argo PostSync hook) with its ServiceAccount/Role/ConfigMap; one `ExternalSecret` per bootstrap user with an `initialPasswordRemoteKey` | `keycloak.enabled`, `keycloak.network.enabled`, `keycloak.healthCheckPolicy.enabled`, `keycloak.realmBootstrap.enabled` |
| `chat` | Glue for the hub chat server in `chat.namespace` (Phase 3 item 11): `ExternalSecret`s for the database DSN and boot keys, namespace default-deny with allows (DNS, Cloud SQL, Keycloak via the edge, ingress from the edge), `HTTPRoute` `chat.<domain>`, `HealthCheckPolicy` on `/api/v4/system/ping`, data `PersistentVolumeClaim`, token-less `default` ServiceAccount | `chat.enabled` and the per-object switches under `chat.*` |
| `governedGateway` | `Deployment/governed-gateway` (KSA `governed-gateway`, WI), `Service`, ConfigMap `governed-gateway-policy` (`policy.json`: servers with tool risk tiers from `files/mcp/<server>/tools.yaml`, `policySets`, `tenants`), with signing on, the public half for every MCP server: ConfigMap `governed-gateway-public-key` (`signing.publicKey`) or ExternalSecret `governed-gateway-public-key` (`signing.publicKeyFromStore`, ← `platform--governed-gateway--PUBLIC_KEY`) | `governedGateway.enabled` |
| `runners` | Coding runners (PRD 9.3): in `runners.namespace` the `ServiceAccount/runner` (WI, no token), the Control API's `Role`/`RoleBinding` `<namePrefix>-control-api-runners`, default-deny plus DNS / platform / internet:443 egress `NetworkPolicy`s; in the platform namespace `ConfigMap/control-api-runner-job` (`job.json`, the Job template) mounted into the Control API | `runners.enabled` |
| `controlApi.secretProvision`, `controlApi.releases` | Provision plan (axle `docs/plan/control-api-provision-plan.md`): `SECRET_PROVISION_POLICY` (allowlisted secret provision for the hub personas, metadata only) and the release catalog env (`RELEASES_SUBSCRIPTION` Pub/Sub pull on the `cloud-builds` topic, `RELEASES_SOURCES`, `RELEASES_TRIGGERS`, `RELEASE_TARGETS` for `image-pin`); no new objects, no new IAM in the chart (the subscription and the `int--` grants are Terraform `cloudbuild-events` / `identities`) | `controlApi.secretProvision.enabled`, `controlApi.releases.subscription` |
| `controlApi.reviewer` | `ExternalSecret/control-api-reviewer-llm` (`REVIEWER_LLM_KEY` <- `platform--control-api--REVIEWER_LLM_KEY`) and the reviewer env on the Control API | `controlApi.reviewer.enabled` |
| `chat.network.agentIngress` | `NetworkPolicy/<namePrefix>-ingress-<chat.service.name>-agents`: hub agent gateway pods -> chat server | `chat.network.agentIngress.enabled` |
| `chat.network.databaseReadonlyJobs` | `NetworkPolicy/<namePrefix>-egress-<chat.service.name>-database-readonly-jobs`: pods labeled `podLabels` (default `app=ca0-psql`) may reach the chat database on the same CIDRs and port as the Mattermost server. DNS stays the namespace-wide allow | `chat.network.databaseReadonlyJobs.enabled` (default false; needs `chat.enabled` and `chat.network.enabled`) |
| `chat.backup` | `CronJob/<chat.service.name>-backup` in `chat.namespace` (03:30 UTC, `concurrencyPolicy: Forbid`, 30 min deadline): read-only `pg_dump` of the chat database into `gs://<bucket>/chat/<hubSlug>/<timestamp>.sql.gz` plus a `.sha256` sidecar (the format `chat.restore.fromObject` / `files/chat/restore.sh` reads); the Job's GSA holds objectCreator only, so the script verifies the dump (non-empty gzip, the pg_dump header and completion footer, the same checks restore.sh applies) before uploading; the datasource is Secret `<chat.database.secretName>` key `MM_CONFIG` through `secretKeyRef` only. With it: `ServiceAccount/<chat.backup.serviceAccountName>` (Workload Identity annotation from `chat.backup.gsaEmail`), the script `ConfigMap`, and `NetworkPolicy/<namePrefix>-egress-<chat.service.name>-backup` (chat database CIDRs/port, the metadata server and the Google APIs; DNS stays the namespace-wide allow). Runbook: `docs/runbooks/chat-module.md` | `chat.backup.enabled` (default false; needs `chat.enabled`, `chat.backup.bucket` and `chat.backup.serviceAccountName`) |
| `mcp` | Per entry in `mcp.servers`: KSA `mcp-<name>` (WI), `SecretStore/mcp-<name>` authenticated as that KSA (reads `int--<name>--*` only), `ExternalSecret/mcp-<name>-tenant-creds` (`int--<name>--<slug>--<KEY>` per listed tenant, mounted as files), `Deployment` labelled `axle.dev/component=mcp-server`, `Service`, ingress `NetworkPolicy` from governed-gateway pods only; `ConfigMap/mcp-<name>-tenant-policy` (`<slug>.json` per tenant, mounted at `mcp.tenantPolicyMountPath`, env `MCP_TENANT_POLICY_DIR`) when `mcp.servers.<name>.tenantPolicy` is set | `mcp.servers.<name>.enabled` |

Keycloak and LiteLLM servers are **not** rendered here. They are upstream
charts pinned in the fleet repo (`bootstrap/keycloak.yaml` with
codecentric/keycloakx, `bootstrap/llm-proxy.yaml` with berriai/litellm-helm)
and consume the Secrets this chart syncs:

| Secret (platform) | Keys | Secret Manager |
|---|---|---|
| `keycloak-db` | `username` (literal), `password` | `platform--keycloak--DB_PASSWORD` |
| `keycloak-admin` | `username` (literal), `password` | `platform--keycloak--ADMIN_PASSWORD` |
| `llm-proxy-db` | `username` (literal), `password` | `platform--llm-proxy--DB_PASSWORD` |
| `llm-proxy-keys` | `LITELLM_MASTER_KEY`, `LITELLM_SALT_KEY` | `platform--llm-proxy--MASTER_KEY`, `platform--llm-proxy--SALT_KEY` |
| `llm-proxy-providers` | `XAI_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `FIREWORKS_API_KEY` | `platform--llm-proxy--<KEY>` (provider keys for the LiteLLM catalog; only the proxy holds them) |
| `keycloak-user-<username>` | `password` (temporary; read once by the realm bootstrap) | `platform--keycloak--<initialPasswordRemoteKey>` |

And, when `chat.enabled`, in `chat.namespace` (the ClusterSecretStore's
`conditions` then list that namespace too; never a tenant namespace):

| Secret (chat namespace) | Keys | Secret Manager |
|---|---|---|
| `hub-chat-db` | `MM_CONFIG`: `postgres://<user>:<password>@<host>:<port>/<db>?sslmode=<mode>&connect_timeout=10[&sslrootcert=<chat.database.sslRootCertPath>]`, assembled by the ESO template (`chat.database.*` are non-secret coordinates; mode `require` on gcp, `verify-full` on azure, where `chat.database.sslCa` renders ConfigMap `chat.database.caConfigMap` that the fleet mounts into the upstream server at that path); `password`: the bare password for the data hooks' `PGPASSWORD` | `platform--hub-chat--DB_PASSWORD` |
| `hub-chat-keys` | `MM_SQLSETTINGS_ATRESTENCRYPTKEY`, `MM_FILESETTINGS_PUBLICLINKSALT` | `platform--hub-chat--AT_REST_ENCRYPT_KEY`, `platform--hub-chat--PUBLIC_LINK_SALT` |
| `keycloak-client-mattermost` | `clientId`, `clientSecret`, `issuer` (written by the realm bootstrap Job, `hubRealm.clients[].namespace`) | — (Keycloak is the source) |
| `platform-mail`, `tenant--<slug>--mail` | `SMTP_HOST`, `SMTP_PORT`, `SMTP_USERNAME`, `SMTP_PASSWORD`, `SMTP_FROM` (`mail.enabled`; the tenant copy per `tenantRealms[]` slug) | `platform--mail--<KEY>` |

## Realm bootstrap

`keycloak.realmBootstrap` converges, through the admin REST API and on every
sync of the `hub` Application:

- realm `hubRealm.name` (default `hub`): user self-registration closed
  (`registrationAllowed: false`), brute-force protection, `sslRequired: external`;
  SSO session idle 43200s (12h) and max 86400s (24h), access tokens 300s; group
  `admin.groups[0]` (`hub-admins`); when `admin.mfaRequired`, the `CONFIGURE_TOTP`
  required action is enabled as a default action so every user sets up OTP at
  first login;
- anonymous OIDC client registration on the hub realm, when
  `hubRealm.dynamicClientRegistration.enabled` (the default): public clients
  only, authorization code + PKCE S256, no client secret, redirect hosts and
  paths allowlisted, consent required, no client-supplied protocol mappers,
  and no jwks/logo/sector-identifier URL. Client scope `axle-mcp` adds audience
  `audienceClientId` (default `mcp-axle`) for those new clients and is detached
  from every `hubRealm.clients[]` entry. Tenant realms are not opened.
  `enabled: false` restores Keycloak's locked Trusted Hosts policy. See
  `docs/runbooks/axle-mcp-oauth.md`;
- client scope `groups` (group-membership mapper, claim `groups`) as a realm
  default scope, so Argo CD and Pulse receive group claims;
- one confidential OIDC client per `hubRealm.clients[]` (authorization code
  flow only; redirect URIs and web origins from the fleet). The client secret
  is written to `Secret/<secretName>` in the platform namespace with keys
  `clientId`, `clientSecret`, `issuer`. The Job never rotates an existing
  secret; rotation is `DELETE client` + re-sync, or the Control API;
- one confidential client may target another namespace with `namespace:`
  (the chat server's OpenID client lands in `chat.namespace`); a Role and
  RoleBinding for the Job's ServiceAccount are rendered in that namespace;
- bootstrap users `hubRealm.users[]` (hub admins before the Control API owns
  identities): created once with `enabled`, `emailVerified`, the listed
  `requiredActions` (for example `UPDATE_PASSWORD`, `CONFIGURE_TOTP`) and a
  temporary password read from `Secret/keycloak-user-<username>` (synced from
  Secret Manager `platform--keycloak--<initialPasswordRemoteKey>`); on
  re-runs only group membership is converged, credentials are never reset;
- one realm per `tenantRealms[]` entry (realm per tenant, PRD 7.2). A string
  entry is an empty realm; an object entry `{slug, clients: [...], identityProviders?: [...]}` also
  converges the tenant's **module OIDC clients** (PRD 14.2 M1: `planka`,
  `twenty`, ...) and optional **identity providers** (Google or Microsoft via
  `ensure_idp`; see "Identity providers" below). Module client secrets go to
  `Secret/tenant--<slug>--keycloak-client-<clientId>` in the platform
  namespace. A `Role/tenant-client-secrets-<slug>` lets only
  `spoke-<slug>/external-secrets` read exactly those Secrets; the module chart
  pulls them into the tenant namespace through a kubernetes-provider
  SecretStore. No Keycloak credential ever enters a tenant namespace, and no
  Role granting secret writes is created there (axle-platform forbids it).

**Identity providers.** `tenantRealms[].identityProviders[]` brokers a
platform-owned social login into the tenant realm (plan
`docs/plan/keycloak-idp-sso-plan.md`). The platform OAuth credentials come from
Secret Manager through an ExternalSecret into the Job (environment variables,
or a read-only mount for a dedicated Microsoft app), never into `realms.json`,
and the Job fails closed when they are missing:

| `providerId` | Credentials (ExternalSecret ← Secret Manager) | Per-realm restriction |
|---|---|---|
| `google` | `identityProviderCredentials.google.secretName` (`keycloak-google-idp`) ← `platform--keycloak--GOOGLE_IDP_CLIENT_{ID,SECRET}`; rendered whenever the secret name is set | `hostedDomain` (optional): Google account domain |
| `microsoft` | Shared: `identityProviderCredentials.microsoft.secretName` (`keycloak-microsoft-idp`) ← `platform--keycloak--MICROSOFT_IDP_CLIENT_{ID,SECRET}`, Job env `MICROSOFT_IDP_CLIENT_*`; rendered only while some realm lists `microsoft` without `dedicatedApp`. Dedicated (`dedicatedApp: true`): `keycloak-microsoft-idp-<slug>` ← `platform--keycloak--<slug>--MICROSOFT_IDP_CLIENT_{ID,SECRET}`, mounted read-only at `/idp/keycloak-microsoft-idp-<slug>/` | `tenantId` (**required**, Entra tenant GUID) |

`microsoft` is Keycloak's built-in Microsoft provider. By default one
multi-tenant Entra app serves every realm; `tenantId` (Keycloak config
`tenantId`) switches the provider from the `common` endpoints to
`login.microsoftonline.com/<tenantId>/oauth2/v2.0/*`, so only accounts of that
tenant can sign in. The render and the schema refuse a `microsoft` entry
without a GUID `tenantId` (`common`, `organizations` and domain names
included), a `hostedDomain` on it, and a `tenantId` on `google`. The profile comes from Microsoft Graph `/me` (scope `User.Read`):
the Keycloak username is `mail`, else the `userPrincipalName` (UPN); the
e-mail is always the UPN (IdP mapper `email-from-upn`, below).

A tenant realm may set `dedicatedApp: true` on its `microsoft` entry to use
its own single-tenant Entra app instead of the shared one. The chart renders
one ExternalSecret `keycloak-microsoft-idp-<slug>` per such realm (same
ClusterSecretStore, sync wave -6) and the Job mounts that Secret read-only at
`/idp/keycloak-microsoft-idp-<slug>/`. `ensure_idp` reads `clientId` and
`clientSecret` from those files and fails if either is missing or empty; it
does not use `MICROSOFT_IDP_CLIENT_*` for that realm. Realms that omit
`dedicatedApp` keep the shared app and its environment variables. The shared
ExternalSecret and environment render only while some realm lists `microsoft`
without `dedicatedApp`, so a deployment whose every microsoft realm is
dedicated does not need the shared secret. An IdP that already exists is
updated in place (the same PUT), including when a realm moves from the shared
app onto its own. `dedicatedApp` is valid only for `providerId: microsoft` on
a tenant realm or the hub realm (below); the schema rejects it on any other
provider. Register the broker redirect URI on that realm's own app, and create
`platform--keycloak--<slug>--MICROSOFT_IDP_CLIENT_{ID,SECRET}` before the realm
sets `dedicatedApp`. Hub External Secrets can read only `platform--*` names.

`tenantId` pins the tenant, not who in it may sign in: every member and every
B2B guest of the tenant gets a verified realm user at first sign-in. The
customer limits that in its own tenant; steps 1 and 2 come before the realm
lists the provider:

1. Consent. A Global Administrator opens
   `https://login.microsoftonline.com/<tenantId>/adminconsent?client_id=<platform app id>`
   and accepts; this also creates the app's Enterprise application in the
   tenant. Entra then returns to the app's reply URL, the Keycloak broker
   endpoint, which shows an error page because the request carries no
   Keycloak state. That page is expected: the consent is recorded (Enterprise
   applications > the app > Permissions).
2. Enterprise applications > the app > Properties > Assignment required =
   Yes, then assign only the groups that should sign in (staff, no guests).
   Entra refuses everyone else (`AADSTS50105`).
3. Once the Job has converged the realm, verify: an assigned user signs in;
   an unassigned member and a guest are refused.

Register the broker redirect URI on the provider app for every realm that
enables it: `https://<keycloak host>/realms/<realm>/broker/<alias>/endpoint`
(the Control API returns it as `brokerRedirectUri`). Create the Secret Manager
entries before the first realm lists the provider: the ExternalSecret is part
of the same sync, and a missing entry fails it.

`google` with an empty `hostedDomain` admits every Google account the platform
OAuth client accepts (every Google account when its consent screen is
External); set `hostedDomain` unless the realm means that.

To revoke a provider, set `enabled: false` and keep the entry until the Job
has run; remove it after that. The Job converges only listed entries: a
removed entry leaves the realm's IdP as it was (enabled, with the last
credentials). Without any shared `microsoft` entry (one that omits
`dedicatedApp`) the Job no longer gets the shared Microsoft environment, and
without a realm's `dedicatedApp` entry it no longer mounts that realm's
Secret. The e-mail lock stays in place.

Brokered users and the modules:

- Keycloak creates a brokered user whose username is an e-mail address.
  Planka rejects `@` in usernames; module-planka's `sso.ignoreUsername`
  (default `true`, `OIDC_IGNORE_USERNAME`) is needed, so a spoke must run a
  module-planka version that has it before its realm gets a provider.
- Keep `trustEmail: true`. The oauth2-proxy gated modules (docs, site dev,
  books, crm gate) refuse an unverified `email`; with `trustEmail` the
  brokered user is `emailVerified`.
- The oauth2-proxy gates key users by verified e-mail. Open WebUI
  (`OAUTH_MERGE_ACCOUNTS_BY_EMAIL`) and Planka match an existing module
  account by e-mail alone, without `email_verified`, so the address must be
  one the user cannot choose. For a realm with a `microsoft` entry the Job
  makes the realm user-profile `email` attribute admin-only before the IdP
  signs anyone in: the first-broker-login Review Profile form (shown when the
  directory has no given name or surname, or on "Review profile info") and
  the account console cannot change it. Twenty's own sign-in is separate
  from the realm.
- Pulse admin features (`/admin`, shared dashboards, public links, the Teams
  package download) need the groups `pulse-admins` / `pulse-viewers`. Every
  tenant realm gets both; `tenantRealms[].groupMembers` (group -> e-mail
  addresses) adds existing users, add-only. A brokered user appears after
  their first sign-in, so the Job skips an address until then; removing a
  member is manual (Keycloak admin console).
- `trustEmail` marks the provider's e-mail verified. For `microsoft` that
  is the UPN, which the tenant can set only within its verified domains
  (a guest's is its `#EXT#` UPN). Graph `mail` is not used as the e-mail: a
  directory admin can set it to any address, including domains the tenant
  does not own. The mapper runs with syncMode `IMPORT`: it sets the e-mail
  when Keycloak creates the user, and an existing realm user who links a
  Microsoft account keeps its own. Where a tenant's UPNs differ from its
  mail addresses, users present the UPN and e-mail-keyed grants must use it.
- An existing realm user with the same e-mail or username is not taken
  over: the default `first broker login` flow links it only after the
  verification e-mail to that user or a sign-in with its password. Module
  accounts are another matter: before a realm lists a provider, review the
  module accounts (restored data included) whose address has no realm user.
  The first directory account with that address gets the account (Planka
  also reactivates a deactivated one); delete or rename those that must not
  be reachable.

**Hub realm sign-in.** `hubRealm.identityProviders[]` takes the same entries
(same shared credentials, redirect URI
`https://<keycloak host>/realms/<hubRealm.name>/broker/<alias>/endpoint`).
On the hub realm `dedicatedApp: true` reads the same shared
`platform--keycloak--MICROSOFT_IDP_*` entries (on azure they hold the
installation's single-tenant hub-broker app, see "Entra hub realm"); a hub-realm
`microsoft` entry, with or without it, renders the shared ExternalSecret and Job
environment. Two per-provider options, valid on tenant realms too, keep the hub closed:

- `firstBrokerLogin: existing-users-only` binds the provider to the flow
  `broker-existing-users-only` (Detect existing broker user, then
  Automatically set existing user, both required): a brokered identity is
  linked to the realm user with the same e-mail and any other identity is
  refused, so `hubRealm.users[]` is the allowlist. The default creates a
  realm user for every accepted identity, as on tenant realms. The linked
  user keeps its username, so the Planka `@` caveat above does not apply.
- `postBrokerLogin: otp` binds the flow `broker-otp` (a required OTP form)
  after every brokered login; a user without an OTP credential sets one up.
  With `mfaRequired` the hub keeps its second factor behind Google's.
- `postBrokerLogin: mfa` binds the flow `broker-mfa` instead. Its sub-flow
  `broker-mfa-verify` (CONDITIONAL on the user having a second factor) accepts
  a passkey or security key (`amr` `hwk`), an authenticator-app code or a
  recovery code (`amr` `otp`). Its sub-flow `broker-mfa-enroll` (CONDITIONAL on
  verify not having run) is a required OTP form, so a user with nothing
  enrolled sets up an authenticator app and then saves recovery codes. Before
  binding, the Job enables the Configure OTP, Recovery Authentication Codes and
  WebAuthn Register required actions, sets Configure OTP to chain recovery
  codes, names the WebAuthn relying party after the realm's display name
  (unless one is already set), and gives every enabled user with OTP or a
  passkey but no recovery codes the Recovery Authentication Codes required
  action. Users add passkeys, move to a new phone and regenerate codes in the
  account console. The Job also creates confidential client `control-api-mfa`
  (realm role `manage-users`, not a hub admin) for the Control API reset,
  factor list, and invite routes. `manage-users` can also create a user and
  change group membership; the Control API calls the client only for those
  routes. Runbook: `docs/runbooks/hub-admin-mfa.md`.
- `hubRealm.passkeyRequired: true` (opt-in, default `false`) requires every
  enabled human member of `hubRealm.adminGroup` to register a passkey
  (`webauthn-register`). Enroll sub-flows stay OTP-only, so non-admin hub
  users are not forced to register a passkey at first sign-in. OTP and
  recovery codes remain as fallbacks in the verify sub-flows. The Job
  assigns `webauthn-register` when it runs; an admin added later, or one
  who deletes their passkey, can still sign in OTP-only until the next
  sync. Setting it back to `false` does not clear pending
  `webauthn-register` actions.
- `hubRealm.inviteEmail: true` (opt-in, default `false`; requires
  `mail.enabled: true`) sends one Keycloak `execute-actions-email` onboarding
  invite when `ensure_user` creates a new `hubRealm.users[]` account (after
  group assignment). Mail failures log a warning, do not fail bootstrap, and
  set user attribute `axle.inviteEmailFailed` so the next Job run retries.
  Existing users without that attribute are not re-emailed.
- Clients with `requireOtp: true` use `operator-otp`, which now shares the
  same verify/enroll sub-flow shape as `broker-mfa` after username/password
  (`operator-otp-verify`: passkey, OTP, or recovery code;
  `operator-otp-enroll`: OTP). The Job converges those sub-flows first and
  disables any legacy top-level `auth-otp-form` execution last. Binding a
  password-mode realm to `operator-otp` is an upgrade effect even when
  `passkeyRequired` and `inviteEmail` stay `false`: the Job enables the
  Recovery Authentication Codes and WebAuthn Register required actions and
  backfills recovery codes for users who already have OTP or a passkey.
  That backfill runs once per realm and pages the user list.

`hubRealm.browserLogin.mode` is `password` (Keycloak's built-in browser flow:
password form, conditional OTP, provider buttons) or `sso-only`, which binds
the realm to `browser-sso-only` (cookie, then an unconditional redirect to
`browserLogin.identityProvider`): no password form is rendered and no realm
password signs anyone in. The render refuses `sso-only` unless that alias is
an enabled `hubRealm.identityProviders[]` entry, and the Job refuses it unless
the provider exists and is enabled in Keycloak. The Job cannot tell a missing
broker redirect URI from a working provider, so register the URI and prove a
brokered sign-in in `password` mode first; `password` binds the built-in flow
back. The master realm admin (the Job's own credential, Keycloak admin
console) never uses the hub browser flow and stays the break-glass path.

`hubRealm.exclusiveUsers: true` disables every human account of the hub realm
that `users[]` does not declare, on every run (never deleted; declaring it
again re-enables it) and enables the declared ones; clients' service-account
users are skipped. With `existing-users-only` and `sso-only` this makes
`users[]` the complete list of who can sign in to the hub. The render refuses
it next to an `auto-create` provider (it would disable every user that
provider signs up).

**Entra hub realm (plan unit A9, azure).** An Azure installation signs in to
the hub with its own Entra tenant and takes hub-admin from an Entra group, not
from `users[]`:

```yaml
identityProviderCredentials: {google: null}     # no Google broker
hubRealm:
  groups: [hub-admins]
  identityProviders:
    - alias: microsoft
      providerId: microsoft
      tenantId: <Entra tenant id>
      dedicatedApp: true
      firstBrokerLogin: auto-create
      groupClaim: {claim: groups, value: <axle-hub-admins object id>, group: hub-admins}
  browserLogin: {mode: sso-only, identityProvider: microsoft}
  exclusiveUsers: false
```

- `firstBrokerLogin: auto-create` (hub realm only) binds `broker-auto-create`
  (Create User If Unique, else Automatically set existing user, both
  alternatives): a new identity gets a realm user with no form, an identity
  whose e-mail matches an existing realm user is linked to it. Who may sign in
  at all is Entra's decision: the hub-broker app requires assignment and only
  `axle-hub-admins` is assigned (terraform `modules/entra`).
- `groupClaim` (hub realm, `microsoft` only) needs a token claim, and
  Keycloak's Microsoft provider never reads the ID token (it builds the
  identity from Graph `/me`, which has no groups). An entry with `groupClaim`
  is therefore converged as Keycloak's generic OpenID Connect broker against
  `https://login.microsoftonline.com/<tenantId>/v2.0` (authorize, token, JWKS;
  issuer and signature checked, PKCE S256, client_secret_post, scope
  `openid profile email`, no userinfo call), with two IdP mappers: e-mail from
  `preferred_username` (`email-from-preferred-username`, syncMode IMPORT, the
  member's UPN; never the directory-editable `email` claim), and
  `group-from-claim` (Advanced Claim to Group, syncMode FORCE): `claim`
  (default `groups`) containing `value` puts the user in `group` on every
  sign-in and a token without it takes the user out. `group` must be
  `adminGroup` or a `groups[]` entry. An IdP of the same alias that already
  exists as Keycloak's Microsoft provider is refused (delete it, then re-run).
  The A14 hub-broker app emits security-group ids (`group_membership_claims`)
  and the `given_name`/`family_name` ID-token claims Keycloak's user profile
  asks for; Entra caps the claim at 200 groups, and a member of more gets an
  overage marker and no `hub-admins`.
- `controlApi.operator.groupRoles` (`hub-admins=hub-admin`) is unchanged: the
  group now comes from Entra. MFA is Entra Conditional Access; the tokens carry
  no `amr` the Control API could check, so `controlApi.operator.mfa.required`
  stays false on this hub.
- These bootstrap pieces render into `bootstrap.sh` only when a hub-realm
  entry uses `auto-create` or `groupClaim`, so other hubs keep the script byte
  for byte.

**In-cluster TLS back-channel (plan unit A9, azure).** `keycloak.tls` (default
on azure) renders a cert-manager `Certificate` for the public hostname into
`Secret/keycloak-tls` in the platform namespace (issuer `keycloak.tls.issuerRef`,
the shared edge's `axle-letsencrypt` ClusterIssuer); the keycloakx values serve
it on `keycloak.httpsContainerPort` (8443) behind Service port 443
(`docs/templates/fleet/bootstrap/values/keycloak-azure.yaml`). With the
platform chart's split-horizon DNS (`edge.splitHorizon.hosts`) the public
hostname resolves to that Service inside the cluster, so every OIDC client
keeps its public issuer URL and verifies a certificate for that name while its
back-channel never leaves the cluster: the Control API issuers and in-cluster
JWKS URL, Pulse's `KEYCLOAK_URL` and the oauth2-proxy issuers render the same
as on gcp (`tests/test_keycloak_azure.sh`). `keycloak.database.sslCa` renders
`ConfigMap/keycloak-db-ca` for Keycloak's `verify-full` database connection.

**SSO session length.** `hubRealm.ssoSessionIdleTimeout` (43200),
`ssoSessionMaxLifespan` (86400) and `accessTokenLifespan` (300) are sent on
every bootstrap run. Keycloak's own defaults are 1800 / 36000 / 300; the chart
used to leave the first two unset, so an MCP refresh token died after 30
minutes idle. A work day needs the longer SSO session. Access tokens stay
short and clients refresh them. Tenant realms get these fields only when that
`tenantRealms[]` entry sets them. Cursor `needsGrant` is a separate product
prompt. How to read the live realm back: `docs/runbooks/keycloak-sso-session.md`.
Anonymous MCP client registration (Claude Desktop and loopback CLIs) is
`hubRealm.dynamicClientRegistration`; the connection and cleanup steps are
`docs/runbooks/axle-mcp-oauth.md`.

**Mention-responder clients.** `hubRealm.responderClients` (default `[]`) is a confidential client-credentials client per pull harness. The service account joins `group` (default `hub-admins`). The access token's audience is `audiences` (default `mcp-axle`) so the MCP edge can exchange it. Browser login is off. The Job writes Secret `secretName` (default `keycloak-client-<clientId>`) in the platform namespace with keys `clientId`, `clientSecret`, and `issuer`, and the log line names the Secret without the value. The value is not written to Secret Manager. Fetch it with `kubectl` after the Job, then into the workstation Keychain (`tools/axle-assistant/guides/claude-code.md`). Admit the client on the mention queue with `mentionRouter.queue.callers` kind `service-account` only after this chart and the control-api image are pinned.

**Ownership.** These Kubernetes Secrets are a Phase 3 item 5 bridge. From
Phase 3 item 8 the Control API owns realm and client provisioning per tenant
and mints client credentials into Secret Manager (`tenant--<slug>--*`), with
ExternalSecrets in the consuming namespaces. Argo CD's `oidc.keycloak.clientSecret`
lives in the `argocd` namespace; copying `keycloak-client-argocd` there is an
operator step until then (the platform ClusterSecretStore deliberately cannot
serve `argocd`).

## Mail (platform relay)

`mail.enabled` wires outbound mail for the hub (runbook
`docs/runbooks/platform-mail.md`). Secret Manager
`platform--mail--{SMTP_HOST,SMTP_PORT,SMTP_USERNAME,SMTP_PASSWORD,SMTP_FROM}`
syncs to `Secret/platform-mail`; the realm bootstrap Job reads it from its
environment and sets `smtpServer` (auth on, `mail.starttls`/`mail.ssl`, from
`SMTP_FROM` or the realm's `smtpFrom`, display name `mail.fromDisplayName`),
`resetPasswordAllowed` ("Forgot password", `mail.keycloak.resetPasswordAllowed`)
and `verifyEmail` on the hub realm and every tenant realm. For each
`tenantRealms[]` slug a copy `Secret/tenant--<slug>--mail` is rendered and added
to `Role/tenant-client-secrets-<slug>`, so a module chart reads it through its
hub hand-off SecretStore like the OIDC client secret (`mail.enabled` in the
module values). `NetworkPolicy/<prefix>-egress-keycloak-mail` opens the relay
address(es) `mail.relay.cidrs` on `mail.relay.port` for the Keycloak pods; the
platform baseline allows the internet on 443 only, so an empty list fails closed.

## Chat (Mattermost)

The server is the upstream `mattermost/mattermost` chart (fleet
`bootstrap/hub-chat.yaml`), which consumes the two Secrets above through
`existingDatabaseSecret` and `envFrom`, reads the OpenID client secret from
`keycloak-client-mattermost`, mounts `chat.storage.pvcName` at
`/mattermost/data`, and gets every hardening setting as `MM_*` environment
variables (PRD S7: closed signup, domain restriction, email verification,
MFA enforced; no marketplace, no telemetry). Gaps the upstream chart cannot
close, documented rather than hidden: no container-level `securityContext`
(pod-level `runAsNonRoot`/`fsGroup`/seccomp only), the pod runs as the
namespace `default` ServiceAccount (hence `chat.serviceAccount.patchDefaultAutomount`),
local file store on a PVC (GCS via S3 interop is a follow-up).

### Data hooks: restore and OpenID link

The Mattermost module chart restores a legacy dump and links restored accounts
to OpenID identities with two Sync hooks (`restore.fromObject`, `authLink`;
axle `docs/runbooks/tenant-migration.md`). The hub chat server is the upstream
chart, so `templates/chat/hooks.yaml` renders the equivalent in `chat.namespace`
when `chat.restore.fromObject` or `chat.authLink.enabled` is set: a ConfigMap with
byte-identical copies of the module's `restore.sh` and `authlink.sh`
(`files/chat`, checked by the chart test), a hook-only egress NetworkPolicy
(database, metadata server, Google APIs), `Job/<chat.service.name>-restore`
(wave -2, image `chat.hooks.image` = module-tools, as `chat.hooks.serviceAccountName`
whose Workload Identity reads the object's bucket) and
`Job/<chat.service.name>-authlink` (wave -1). Database identity: `chat.database.*`
plus the `password` key of `hub-chat-db`. The restore runs through
`files/chat/restore-once.sh`: the database records the object it was restored
from (Mattermost's `systems` table, key `axle.restore.fromObject`), so a later
sync with the same value is a no-op rather than a second wipe; a different
object restores again. Nothing here restarts the server (the upstream chart's
pod has no hook and no shell): after the restore the operator runs
`kubectl -n <chat.namespace> rollout restart deploy/<chat.service.name>`, and the
server migrates the restored schema on start. Uploads (the local file store)
are copied into `chat.storage.pvcName` by a co-located one-off Job, outside
this chart (fleet `docs/migration/hub-chat-migration.md`).

### Channel auto-join

`hubMattermost.channelAutoJoin` (default off) is a CronJob in `chat.namespace`
that adds each configured user to every non-archived channel on every team.
Private channels are included when `includePrivate` is true. Direct and group
messages are skipped, archived channels are skipped, and members are never
removed. Mattermost only applies its default-channel list when a user joins
the team, so this is what covers channels created later.

`hubMattermost.personaAccounts` (default empty) names hub personas that post
`hub_conversation` replies as their own hub Mattermost account. Each entry
syncs an existing Secret Manager key into `Secret/control-api-mm-<persona>`
and mounts it on control-api as `HUB_PERSONA_MM_TOKEN_<PERSONA>`. The chart
does not create the Secret Manager key. When this CronJob is enabled, each
entry's `username` is added to the user list. A persona that is not listed,
and every spoke persona, is an attributed relay by the Hub Admin Assistant.
See `docs/runbooks/axle-mcp-hub-mattermost.md`.

When `mentionRouter.enabled` and `mentionRouter.listener.enabled` are on,
`mentionRouter.listener.botUsername` is added to that user list. The mention
listener only receives channels the bot has joined, and a bot cannot add
itself to a private channel.

The job runs `mmctl --local` in the Mattermost container via `kubectl exec`.
The image is `keycloak.realmBootstrap.image` (digest-pinned `alpine/k8s`).
Local mode is the socket the server already exposes. The control-api bot
(`MATTERMOST_BOT_TOKEN`) and the assistant PAT are not used: joining a private
channel the caller is not in requires `system_admin`, and this chart does not
grant that role. The CronJob ServiceAccount may `get` and `list` pods and
`create` `pods/exec` in `chat.namespace` only. Core RBAC cannot bind
`pods/exec` to a label or to a Deployment pod name, so the script selects
`chat.podLabels`. `channelAutoJoin.network.apiServerCidrs` is required when
the flag is on, because the namespace is default-deny.

## Network

The platform namespace is default-deny (`axle-platform`). Keycloak needs:

- ingress from the shared edge: `keycloak.network.edgeCidrs` (GCP global
  external ALB proxies and health checks: `130.211.0.0/22`, `35.191.0.0/16`);
- ingress from same-namespace pods (bootstrap Job, oauth2-proxy);
- with `keycloak.tls` (azure): ingress on `keycloak.httpsContainerPort` (8443)
  from the platform namespace and every namespace labelled
  `keycloak.network.httpsFromNamespaceLabels` (`axle.dev/edge: "true"`: hub,
  argocd, the spokes), the split-horizon back-channel;
- the realm bootstrap pod alone: egress to the Kubernetes API
  (`keycloak.realmBootstrap.network.apiServerCidrs`, the cluster's control-plane
  range; AKS: `<aks_api_server_service_ip>/32`, see the Cilium caveat in
  `docs/runbooks/azure-foundation.md`) to write the client Secrets;
- egress to Cloud SQL: the namespace-wide `platformNetwork.egress.extraCidrs`
  rule in `axle-platform` (fleet supplies the instance's private IP).

The chat namespace is default-deny from this chart (`chat.network`):
every pod may resolve DNS; pods carrying `chat.podLabels` may reach the
database (`chat.database.cidrs`, else `chat.database.host`/32, on `chat.database.port`; a hostname host such
as a Flexible Server FQDN needs the CIDRs) and Keycloak at
its public hostname (`chat.network.keycloakCidrs`, the edge's static
address, on 443; on azure `chat.network.keycloakInCluster` replaces it with the
Keycloak pods on 8443), and accept ingress from `chat.network.edgeCidrs` on
`chat.containerPort`; hook pods (`axle.dev/component: chat-hook`) may reach
the database, the metadata server and Google APIs (`chat.hooks.network`).
When `hubMattermost.channelAutoJoin.enabled`, the reconciler pod
(`axle.dev/component: mattermost-channel-autojoin`) may also reach the
Kubernetes API at `channelAutoJoin.network.apiServerCidrs` on
`apiServerPort`. It does not connect to the Mattermost pod. When
`chat.network.databaseReadonlyJobs.enabled` (default false), pods labeled
`chat.network.databaseReadonlyJobs.podLabels` (default `app=ca0-psql`) may
reach the chat database on the same CIDRs and port as the Mattermost server.
That selector is only those labels. The namespace-wide DNS allow already
covers those pods, so the policy does not open port 53. Nothing else,
in either direction.

## Coding runners (Phase 6)

PRD 9.3: a runner is a `batch/v1 Job` in the `runners` namespace (created and
labelled `axle.dev/plane: runners` by axle-platform) with egress to GitHub,
package registries, the LLM proxy and the Control API only, and no cluster API
access. The Control API spawns and monitors it on behalf of a hub or spoke
agent; the output is a PR. `runners.image` and `runners.allowedRepos` are hub
policy (fleet `hub/values.yaml`); an empty `allowedRepos` falls back to
`controlApi.fleet.repo`.

**Job template contract.** `ConfigMap/control-api-runner-job` (platform
namespace) carries `job.json`, a complete Job the chart renders from
`runners.*` and the Control API mounts at `/config/runners/job.json`
(`RUNNER_JOB_TEMPLATE_PATH`). Per run the API clones it, sets `metadata.name`
(`runner-<id>`) and the job labels, and appends the env `AXLE_CONTROL_API_URL`,
`RUNNER_JOB_ID`, `RUNNER_BOOTSTRAP_TOKEN` and `RUNNER_REPO` to the `runner`
container. It never changes the image (digest-pinned; a tag fails the render),
the ServiceAccount (`runner`, `automountServiceAccountToken: false`,
`axle.dev/needs-k8s-api: "false"`,
`cluster-autoscaler.kubernetes.io/safe-to-evict: "false"` so a node
scale-down does not delete the Job), the security contexts (non-root uid 1000,
read-only root, no capabilities, no privilege escalation, RuntimeDefault
seccomp), the `emptyDir` volumes (`/work`, `/tmp` with `sizeLimit`s), the
resources, `restartPolicy: Never`, `backoffLimit`, `activeDeadlineSeconds` or
`ttlSecondsAfterFinished`. A template change rolls the API
(`checksum/runner-job`). The API also receives `RUNNER_NAMESPACE`,
`RUNNER_ALLOWED_REPOS`, `RUNNER_TIMEOUT_SECONDS` (queued/running runners are
marked timed-out after it), `HUB_TENANT_SLUG` (`controlApi.hubTenantSlug`) and
`CONTROL_API_INTERNAL_URL` (the in-cluster URL runners report to).

**The sanctioned cross-namespace RoleBinding.** PRD 9.4 limits the Control
API's Kubernetes rights to the directive annotation, "create Jobs in
`runners`", and reads. `Role/<namePrefix>-control-api-runners` in the runners
namespace grants `batch/jobs` create/get/list/watch/delete, `pods`
get/list/watch and `pods/log` get; its RoleBinding subject is
`platform/<controlApi.serviceAccount.name>`. This is the one place the hub
binds a ServiceAccount from another namespace, and it is allowed because the
runners namespace is not a tenant namespace (axle-platform rejects the same
shape in `spoke-*`), the Role names no secrets, deployments, configmaps or
exec/attach, and the grant is bounded to the runner Job lifecycle.

**Network.** The runners namespace is default-deny in both directions; runner
pods get no ingress. Egress: DNS (kube-dns and `runners.network.dnsResolverIps`
as /32s), platform `control-api` pods on `controlApi.port` and `llm-proxy` pods
on 4000 (pod- and namespace-selected; switch off with `runners.network.controlApi`
/ `runners.network.llmProxy`), and `runners.network.internetCidrs` on 443 minus
`runners.network.internetExcept` (private, link-local and CGNAT ranges; every
except entry must lie within each CIDR). FQDN pinning through an egress proxy is
a follow-up. The platform side must admit the runners namespace: add `runners`
to the `from.namespaces` of the axle-platform `control-api` and `llm-proxy`
ingress allows in the fleet.

**Roster.** `controlApi.tenants[]` entries may carry `namespace`; the hub's own
agent gateway (axle-spoke hub mode) registers as tenant `controlApi.hubTenantSlug`
(`hub`) in `chat.namespace`.

## Hub seats

`controlApi.hubSeats` names the hub seats the Control API addresses by role.
`triage` (`HUB_TRIAGE_PERSONA`, default `sonya-support`) receives the
run-turn wake for a new ticket, a ticket comment and a blocker filing.
`deployment` (`HUB_DEPLOYMENT_PERSONA`, default `diego-deployment`) is the
executor a seat-activation request is handed to. The defaults are the
Brightwire hub's seats on the `hub` pack. A customer hub on the
`hub-customer` pack (`main`, `engineering`, `reviewer`) sets both to `main`.
At wake time the Control API checks the seat against the hub's unrevoked
hub-agent tokens: when they are minted and do not include the seat, the role
goes to `main`. When no hub-agent token is minted yet, the configured seat is
used.

## Reviewer (Phase 6)

`controlApi.reviewer` gives fleet PRs a second opinion from a distinct persona
and a distinct model family. When enabled the chart syncs
`Secret/control-api-reviewer-llm` (`REVIEWER_LLM_KEY` <-
`platform--control-api--REVIEWER_LLM_KEY`, a LiteLLM virtual key with alias
`reviewer` whose model alias maps `reviewer` -> the second-family model,
gemini-2.5-pro on Vertex today) and sets `REVIEWER_LLM_KEY`, `REVIEWER_MODEL`,
`REVIEWER_PERSONA`, `REVIEWER_DISPLAY`, `LLM_PROXY_URL` (default
`http://llm-proxy.<platform.namespace>.svc.cluster.local:4000`),
`REVIEW_ROUTINE_PATHS` (`controlApi.reviewer.routinePaths`, comma-joined; PRs
touching only these are routine) and `REVIEWER_AUTO=true`. Reviewer identity:
GitHub refuses `APPROVE`/`REQUEST_CHANGES` from the PR's own author, and runner
PRs are authored by the fleet App, so the verdict is posted as a comment until
`controlApi.reviewer.githubApp.enabled=true` syncs
`Secret/control-api-reviewer-github` (`REVIEWER_GITHUB_APP_{ID,INSTALL_ID,PRIVATE_KEY}`
<- `platform--control-api--REVIEWER_GITHUB_APP_*`, the `axle-reviewer` App) and the
Control API posts reviews as that App (`docs/runbooks/hub-agents.md`). No NetworkPolicy is
rendered: control-api -> llm-proxy is the platform same-namespace allow
(`axle-egress-same-namespace`).

## Hub agent gateway ingress (Phase 6)

`chat.network.agentIngress` admits the hub agent gateway pods
(`chat.network.agentIngress.podLabels`, default `axle.dev/component: gateway`,
same namespace) to the chat server on `chat.containerPort`. Nothing else in
`chat.namespace` gains ingress; the rule is a pod selector, never a namespace
selector or CIDR.

## Tests

`tests/run.sh` (needs `helm`; `kubeconform` optional). Static checks enforce
the layering law (no tenant, hostname or project literals) and digest pinning.
`test_realm_idp.sh` and `test_hub_login.sh` run the rendered realm-bootstrap
functions against a stub admin API. `test_realm_session.sh` checks the hub
SSO timeouts and that tenant realms omit them unless set.

## Governed gateway and MCP server packages

`files/mcp/<server>/tools.yaml` is a byte-identical copy of
`services/mcp/<server>/tools.yaml` (test_static.sh enforces it). The gateway
policy is rendered as JSON from those manifests plus `governedGateway.policySets`
(fleet `policies/tool-policies/*.yaml`, fed through
`hubApplication.extraValueFiles`) and `governedGateway.tenants` (fleet
`hub/values.yaml`). Adding a server: copy its manifest into `files/mcp/`, add
`mcp.servers.<name>` with the image digest and GSA in the fleet, list the tenants
whose `int--<name>--<slug>--*` secrets exist, and add the server to each tenant's
`governedGateway.tenants.<slug>.servers`. Secrets: `governed-gateway-tenant-tokens`
(`tokens.json` ← `platform--governed-gateway--TENANT_TOKENS`) and
`governed-gateway-signing-key` (`signing-key.pem` ← `platform--governed-gateway--signing-key`). With
`governedGateway.signing.enabled` every MCP server gets `AXLE_TENANT_PUBLIC_KEY_FILE` and refuses unsigned
`X-Axle-Tenant` / `X-Axle-Persona` / `X-Axle-Actor` headers (`/healthz` `verifyingGatewaySignature: true`); the public
half is `signing.publicKey` (PEM) or `signing.publicKeyFromStore: true` (the Azure install mints
`platform--governed-gateway--PUBLIC_KEY` next to the private key). Signing on with neither is refused at render time.
See `services/governed-gateway/README.md`.

Per-tenant server policy: `mcp.servers.<name>.tenantPolicy.<slug>` (non-secret, reviewed in
the fleet PR) becomes `<slug>.json` in `ConfigMap/mcp-<name>-tenant-policy`, mounted read-only
without `subPath` so the server's per-request reads see a merged change within about a minute,
no restart. Every slug must be in `mcp.servers.<name>.tenants` (render fails otherwise). The
schema checks the mcp-outlook keys strictly (`$defs.outlookTenantPolicy`: `mailRead`,
`mailWrites`, `mailDrafts`, `draftMailboxes`, `calendarWrites`, `allowExternalAttendees`, `calendarMailboxes`,
`sendAs`, `allowedRecipientDomains`, `mailReadMailboxes`) and the
mcp-gmail keys (`$defs.gmailTenantPolicy`: `mailDrafts`, `draftMailboxes`, `mailDraftDeletes`,
`allowedDraftRecipientDomains`, and opt-in `mailSend: { persona, mailbox, allowedRecipients }`); other servers take a free-form object. No `tenantPolicy` renders nothing extra. For mcp-outlook, once any tenant has
an entry every write and mail read is a per-tenant opt-in (a listed tenant without an entry gets
none), so turning an env write flag on for one tenant does not open the others.

Argument guards (D7): a manifest tool may declare `effects` (the arguments carrying
`recipients`, `principals`, `from`, `sharingScope`); the chart copies them into
`servers.<name>.effects` and fails the render on any other shape. A policy set may add
`guards: {mode: shadow|enforce, rules: [{id, type, mode?, message?}]}`; a tenant adds
`orgDomains` and time-limited `guardExceptions`. The render fails when an exception names a
guard its set does not have or ends more than 30 days after the render, or when a set repeats
a guard id. A domain guard without `orgDomains` renders: the gateway refuses every address for
that tenant and says why, so one tenant's gap never fails the whole hub render. Fleet CI does
not render this chart, so these failures surface at Argo sync; a fleet job that runs
`helm template` with the fleet values would catch them at PR time. test_static.sh holds the
table of people-reaching tools and the exact arguments each declares (mail send, invites,
member adds, sharing links), forbids `recipients` on `outlook_create_draft` (a draft reaches
no one), and forbids ms-teams chat tools and chat endpoints or permissions in the ms-teams
source. Nothing configured: `policy.json` differs from before only by the `effects` maps,
which the gateway ignores without guards.
