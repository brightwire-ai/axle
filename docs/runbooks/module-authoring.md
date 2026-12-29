# Runbook: authoring, installing and operating an Axle module

PRD 14.2 (M1-M12), ADR-004. A module is a tenant-scoped application packaged
in `modules/<name>/` and installed per spoke by opt-in in the fleet repo.
Modules today: `modules/planka` (Boards), `modules/twenty` (CRM),
`modules/open-webui` (Chat) and `modules/mattermost` (Threads); the Pulse
console's primary menu is exactly those four, in that order (`services/pulse/lib/nav.ts`,
URLs from the fleet `pulse.config.serviceUrls`).

## 1. Package layout

```
modules/<name>/
  module.yaml           manifest: chart, digest-pinned images, hostname prefix, SSO, agent tool
                        surface, lifecycle hooks, verification checks, compatibility, profiles
                        (schemas/module.schema.json)
  data-contract.yaml    every stateful resource the module owns: databases, PVCs, buckets, secrets,
                        with class, backup/restore method, onDisable/onUninstall
                        (schemas/data-contract.schema.json)
  chart/                Helm chart `module-<name>`; values follow the axle-spoke key contract so the
                        fleet's spokes/<slug>/values.yaml is loaded unchanged; chart/files/ holds
                        identical copies of the scripts below (chart test enforces it)
  migrations/           backup.sh, restore.sh, migrate.md (how the schema moves and whether it is
                        reversible; a module whose server migrates itself at start ships no
                        migrate hook and declares lifecycle.upgrade.migration.kind: none)
  verify/verify.sh      the verification suite run by the PostSync hook (health, SSO, tool surface)
```

`modules/<name>/chart/tests/run.sh` (helm + python3-jsonschema) validates the
manifest and contract against the schemas, checks image pins agree between
`module.yaml` and `values.yaml`, renders active / disabled / uninstall
states, and asserts the admission contracts (digest images, limits, no SA
token, non-root, read-only hooks).

## 2. Composition: how a module reaches a spoke

`charts/axle-argocd-bootstrap` renders a second ApplicationSet,
`spoke-modules`: a matrix of the git files generator over
`spokes/*/modules.yaml` and a list generator fed from that file's `modules:`
list (`elementsYaml`). Each entry becomes `Application/spoke-<slug>-<name>`
in project `spoke-<slug>`, destination `spoke-<slug>`, sources:

1. chart `module-<name>` from the chart registry at the entry's `version`,
   else `moduleApplicationSet.versions.<name>` (bootstrap values, mirrored
   from the fleet `versions.yaml` `modules:` map);
2. the fleet repo (`ref: fleet`) for `spokes/<slug>/values.yaml` plus the
   entry's inline `values` (hostname, database host, network) and the
   parameters `tenant.slug`, `module.enabled`, `module.state`,
   `module.retainDataUntil`.

```yaml
# spokes/<slug>/modules.yaml
modules:
  - name: planka
    enabled: true
    # version: 0.1.0            # candidate pin; default is versions.<name>
    values:
      module: { hostname: boards.<tenant hostname> }
      database: { host: <Cloud SQL private IP> }
      network: { keycloak: { cidrs: [<edge address>/32] } }
```

The spoke Application (chart `axle-spoke`) is untouched by module changes:
modules are separate Applications, so a module upgrade never re-renders the
gateway and each module's hooks run in its own sync. The spoke chart still
accepts `modules.yaml` as a values file (list or legacy map) for NOTES.

**Moving a module from a per-entry `version` to a new global pin in one PR is not
atomic**: the `spoke-modules` ApplicationSet reads `modules.yaml` straight from git
but takes `moduleApplicationSet.versions.<name>` from the bootstrap Application's
values, which sync later, so for a few minutes the Application falls back to the
*previous* global version and starts a sync with it (Twenty, 2026-09-21: four
Applications ran the old chart's hook once before moving on). Move the global pin
first and drop the per-entry pins in a second PR, or accept one extra sync.

On a protected branch without auto-merge, use the drill scripts' `fleet_wait_merged`
pattern (poll checks, `gh pr update-branch` when BEHIND, squash-merge when CLEAN).
When a sync is stuck on a hook you have already fixed, end the operation with
`kubectl -n argocd patch application <app> --type merge -p '{"status":{"operationState":{"phase":"Terminating"}}}'`
(what `argocd app terminate-op` does); the next pin then syncs at once.

Prerequisites per spoke, all in `spokes/<slug>/values.yaml`:
`network.cloudSql.cidrs` (the spoke chart renders the Cloud SQL egress allow
for pods labelled `axle.dev/cloudsql-client="true"`), `platform.keycloak.url`
(issuer base), `edge.healthCheckCidrs`, `sidecar.backupBucket`.

## 3. What the chart renders (both modules)

| Object | Notes |
|---|---|
| `ServiceAccount/module-<name>` | Workload Identity to the tenant GSA (Terraform binds `spoke-<slug>/module-<name>`), `automountServiceAccountToken: false` |
| `ExternalSecret/module-<name>-db`, `-secrets` | from the tenant `SecretStore/gcp-secret-manager`; `tenant--<slug>--<KEY>` only |
| `SecretStore/module-<name>-hub` + `ExternalSecret/module-<name>-oidc` | kubernetes-provider store reading `platform/tenant--<slug>--keycloak-client-<clientId>` as the tenant's ESO ServiceAccount (see 4) |
| PVC | `argocd.argoproj.io/sync-options: Prune=false`, `axle.dev/data-class: tenant-data` |
| Deployment(s), Service(s) | pods labelled `axle.dev/cloudsql-client="true"`; Planka read-only root; Twenty server + oauth2-proxy sidecar, worker, private Redis |
| HTTPRoute + HealthCheckPolicy (+ GCPBackendPolicy) | `module.hostname` (default `<prefix>.<tenant.hostname>`) on the shared edge; removed while disabled. Chat and Threads add a `GCPBackendPolicy` with `timeoutSec: 3600` because the ALB default (30 s) cuts streamed completions and WebSockets |
| NetworkPolicies | ingress from the edge and from the module's MCP server pods in `platform`; egress to Keycloak through the edge address; hook pods reach the metadata server, Google APIs, the governed gateway and the module |
| Hooks | Sync wave -3 `-backup` (after identity, scripts and Secrets exist; a PreSync hook cannot run on the first install), optional Sync wave -2 `-restore`, Sync wave -1 `-migrate` (Planka, Twenty; Open WebUI and Mattermost migrate in-process at start under `strategy: Recreate`), PostSync `-verify`. Twenty's `-migrate` runs `migrations/migrate.sh` in the Twenty image (not the entrypoint: downgrade guard, staged-upgrade guard with database completion markers, `command:prod upgrade`, `upgrade:status` must end "Up to date") and a second PostSync Job `-verify-schema` repeats the `upgrade:status` assertion after the rollout |

Hook Jobs run `services/module-tools` (alpine, pg_dump/psql, curl, jq) as
`module-<name>`; the token for the backup bucket comes from the GKE metadata
server through Workload Identity, is held in a shell variable and never
printed.
Hook Jobs never mount a `ReadWriteOnce` PVC: a hook scheduled on another node
than the server waits forever on `Multi-Attach error for volume` (Twenty's
migrate hook did, once a second node joined the pool); schema work gets an
`emptyDir` at the storage path (the chart test asserts no hook Job mounts a PVC).

## 4. SSO wiring (Keycloak realm `client-<slug>`)

The hub realm bootstrap Job (`charts/axle-hub`, Sync-phase hook of the hub
Application, wave 4) converges tenant realms from `keycloak.realmBootstrap.tenantRealms`.
An object entry `{slug, clients: [{clientId, redirectUris, webOrigins}]}`
creates the module clients and writes each secret to
`Secret/tenant--<slug>--keycloak-client-<clientId>` in `platform`;
`Role/tenant-client-secrets-<slug>` grants `spoke-<slug>/external-secrets`
`get` on exactly those Secrets. axle-platform forbids any Role that writes
Secrets in a tenant namespace, so the hand-off is pull (tenant ESO reads the
hub Secret), never push. Redirect URIs: Planka `https://<host>/oidc-callback`,
Twenty (oauth2-proxy) `https://<host>/oauth2/callback`, Open WebUI
`https://<host>/oauth/oidc/callback`, Mattermost `https://<host>/signup/openid/complete`
(the tenant realm's `mattermost` client is distinct from the hub realm's). Future owner: the
Control API (client provisioning into Secret Manager `tenant--<slug>--*`).

The same hand-off carries the platform mail relay: with `mail.enabled` on the hub,
`Secret/tenant--<slug>--mail` (keys `SMTP_HOST`, `SMTP_PORT`, `SMTP_USERNAME`,
`SMTP_PASSWORD`, `SMTP_FROM`) is rendered next to the client secrets and named in the
same Role; a module that sends mail reads it through `SecretStore/module-<name>-hub`
into `Secret/module-<name>-mail` and opens `mail.relay.cidrs:port` in its egress
policy (`docs/runbooks/platform-mail.md`; `modules/mattermost`, `twenty`, `akaunting`,
`planka`; the hub's own Planka has no hand-off and reads `platform--mail--*` directly).

## 5. Data provisioning (until the Control API owns it)

Per tenant per module: database and role `<name>_<slug>` on the shared
instance, password in Secret Manager `tenant--<slug>--<NAME>_DB_PASSWORD`,
plus the module's own secrets (`PLANKA_SECRET_KEY`, `PLANKA_ADMIN_PASSWORD`,
`TWENTY_APP_SECRET`, `TWENTY_OAUTH2_COOKIE_SECRET`, `OPENWEBUI_SECRET_KEY`,
`MATTERMOST_AT_REST_KEY`, `MATTERMOST_PUBLIC_LINK_SALT`). A module name with a
hyphen sets `database.namePrefix` (Open WebUI: `openwebui_<slug>`). Values are
generated into a 0600 temp file and never echoed:

```bash
umask 077; T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
openssl rand -base64 48 | tr -dc 'A-Za-z0-9' | head -c 40 > "$T/pw"
gcloud sql users create planka_<slug> --instance <instance> --password="$(cat "$T/pw")"
gcloud sql databases create planka_<slug> --instance <instance>
gcloud secrets create tenant--<slug>--PLANKA_DB_PASSWORD --replication-policy=automatic --data-file="$T/pw" \
  --labels=axle-managed-by=bootstrap,axle-tenant=<slug>,axle-module=planka
```

Then run the one-off hardening Job from `docs/runbooks/sql-hardening.md`
with the module databases in its lists: `REVOKE CONNECT ... FROM PUBLIC`,
owner = module role, `REVOKE cloudsqlsuperuser`, `NOCREATEROLE NOCREATEDB`.
Twenty needs the `uuid-ossp`, `pg_trgm`, `vector`, `postgres_fdw` and `unaccent`
extensions (its legacy dumps create `unaccent`); create them as `postgres` in the same Job so the module role
never needs superuser.

Open WebUI also needs its **own LiteLLM virtual key** so chat spend is
attributable separately from the agent gateway's `LLM_PROXY_KEY`: mint it
through a `kubectl port-forward svc/llm-proxy` with the master key held in a
shell variable, alias `tenant-<slug>-chat`, `metadata.tenant=<slug>`, the
tenant's model allowlist and a budget (`tags` are LiteLLM Enterprise only),
write `.key` from the JSON response straight into Secret Manager
`tenant--<slug>--OPENWEBUI_LLM_KEY` (`--data-file`), and check `/v1/models`
with it. The verify hook repeats that model-list check on every sync. The bucket for backups is the tenant `backups` bucket
(Terraform); the tenant GSA already holds `objectAdmin` on it.

## 6. Lifecycle

| Action | How | Result |
|---|---|---|
| Install | fleet PR adding the entry | backup (empty dump), migrate, rollout, PostSync verify; `Synced/Healthy` = commissioned (M10) |
| Upgrade | bump `versions.<name>` (stable) or the entry `version` (candidate) | backup -> migrate (new image) -> rollout -> verify. A failed verify leaves the Application `Failed` after `retry.limit`; Argo cannot revert git, so **rollback is the fleet revert PR** (hub agent or Control API), after which Argo syncs the previous version. Set `restore.fromObject` to the PreSync object for one sync when the migration was not reversible (`module.yaml` `migrationsReversible`) |
| Disable | `enabled: false` | Deployments to 0 replicas, HTTPRoute removed, no hooks; PVC, database, ExternalSecrets, Secret Manager entries retained (M6) |
| Re-enable | `enabled: true` | backup, migrate, rollout, verify; data present |
| Uninstall | `state: uninstall` + `retainDataUntil: YYYY-MM-DD` | render fails without the date; with it only PVC, tenant ExternalSecrets and `ConfigMap/module-<name>-retention` remain. Deletion after the date is a platform Job (not implemented) |
| Restore | `restore.fromObject: gs://<bucket>/<slug>/modules/<name>/pre-upgrade-<ts>.sql.gz` | Sync hook wave -2 (after that sync's own backup in wave -3) drops the schema(s) and replays the dump; the pod template annotation `axle.dev/restore-object` (hash of the object) makes the Recreate rollout start the server, and its own start-up migrations, against the restored schema; unset afterwards (one more rollout). Dumps from `gcloud sql export` need `tools/migrate/lib/sanitize-dump.py` first (`\restrict` guards, `GRANT ... TO cloudsqlsuperuser`). **The dump must not be newer than the module image**: Twenty's migrate hook reads `upgrade:status` ("Inferred version") and refuses a database migrated by a newer Twenty, because Twenty cannot downgrade a schema (2026-09-21: v2.15.0 legacy dumps under the v2.12.0 image left `/healthz` green while every `/rest` query failed with `column ... does not exist`). Check the legacy image version before the restore and bump the pin first, canary then tenants. Conversely, restoring an older Twenty dump across documented stage boundaries hits the staged-upgrade guard: step `values.image` through the digests in `modules/twenty/migrations/staged-upgrade-v2.15-to-v2.73.md` or follow the manual one-shot override procedure in that plan |

Drills: `tests/drills/module-upgrade-rollback.sh`, `tests/drills/module-disable-retain.sh`.

## 7. Agent tool surface (M8)

The module's MCP server package (`services/mcp/<server>`) is registered for
the tenant in the fleet `hub/values.yaml` (`governedGateway.tenants.<slug>.servers`,
`mcp.servers.<server>.tenants`); the server reaches the module through
`PLANKA_URL_TEMPLATE`-style per-tenant upstreams (`http://planka.spoke-{slug}.svc:1337/api`),
the platform NetworkPolicy `toTenantNamespaces` and the module chart's
ingress allow from the server's pod labels. The verify hook proves the
surface by calling `tools/list` through the governed gateway with the
tenant's own MCP token. Twenty's `mcp-crm` is not yet ported; the chart
already exposes `twenty-api:3000` for it.

Mattermost (Threads) has no MCP server: the tenant's own OpenClaw gateway joins
as bot `axle-agent` through the Mattermost channel plugin. After the first
install, in the module pod (`mmctl --local`, local mode socket under `/var/tmp`;
`bot create` is refused in local mode, so create a user and convert it):
`mmctl --local user create --email axle-agent@<tenant hostname> --username axle-agent --password <random, discarded>`,
`mmctl --local user convert axle-agent --bot`, `mmctl --local token generate axle-agent gateway --json`
with stdout redirected to a 0600 file; store `.[0].token` as Secret Manager
`tenant--<slug>--MATTERMOST_BOT_TOKEN`, add `MATTERMOST_BOT_TOKEN` to the spoke's
`secrets.extra` (gateway Secret) and set `gateway.channels.mattermost.enabled: true`
(renders the gateway egress rule to the module pods; the module chart admits the
ingress). The channel itself needs the pack to ship `@openclaw/mattermost` under
`/axle/plugins` (`spoke-base` 0.0.0-dev does not yet), and the bot has to be added
to a team before it can post.

Restored Mattermost databases need the OpenID link before anyone can sign in
(`authLink` values -> Sync hook wave -1 `-authlink`, `modules/mattermost/README.md`;
runbook tenant-migration, "Mattermost OpenID linking at cutover").

Planka's integration credential is a **user API key** (`x-api-key`), not an
access token. The tenant-wide key (`int--planka--<slug>--API_KEY`, the local
admin's) is still a hand step after the first install, as the local admin
(login by e-mail; Planka rejects usernames with hyphens at login):
`POST /api/access-tokens` (returns a `pendingToken` until the terms are
accepted), `GET /api/terms` -> `signature`,
`POST /api/access-tokens/accept-terms {pendingToken, signature}` -> access
token, `POST /api/users/<id>/api-key` -> `included.apiKey`; store it as a new
version of the secret (never echo it), force a sync of the mcp-planka
credential ExternalSecret and restart `mcp-planka` (credentials are read at
start).

**Per-persona identities are a module hook** (card C15, PRD 5.5 / D9):
`identities.enabled: true` plus `identities.personas: [<pack persona ids>]` on
the planka entry in `spokes/<slug>/modules.yaml` renders the PostSync Job
`module-planka-identities` (wave 1, after verify; `chart/scripts/identities.sh`,
module-tools image, module KSA). It creates one `boardUser` per persona plus
`coding-agent` (username `-` -> `_`, e-mail `<username>@<module hostname>`,
random discarded password), mints a user API key for each and writes it as a
new version of `int--planka--<slug>--<PERSONA>_API_KEY` (`SOPHIA_MARKETING_API_KEY`,
`CODING_AGENT_API_KEY`) through the Secret Manager REST API with the pod's
Workload Identity token, then seeds the board-conventions lists and fixed
labels as two hidden template boards in project `Axle templates`. Every step
looks before it creates; a key is minted only when its container has no
enabled version (`identities.rotate: true` re-mints all, then set it back);
the Job exits non-zero, naming the persona or the secret, when a user cannot
be created or a container is missing; no key, password or token is printed.
Prerequisite, **needs-apply** (a human applies): the tenant's personas in the
Terraform env `tenant_planka_personas = { "<slug>" = [...] }`, which creates
the containers and grants the tenant GSA `secretmanager.secretVersionAdder` +
`secretmanager.viewer` on the `int--planka--<slug>--` prefix (payload access
stays with the mcp-planka identity). mcp-planka reads the persona keys once
its `credentials.keys` list them (card C13). Test:
`modules/planka/chart/tests/test_identities.sh` runs the script against a fake
Planka + Secret Manager (idempotency, no key in the output, missing persona
or container -> non-zero, terms acceptance, rotate).

Twenty's integration credential is a **workspace API key**. Mint it inside the
module (the Twenty image, module identity; the seat never opens the database):
`kubectl -n spoke-<slug> exec deploy/twenty -c twenty -- sh -c 'cd /app/packages/twenty-server && yarn command:prod workspace:generate-api-key -w <workspaceId> -n <name>'`
with stdout redirected to a 0600 file (the workspace id is in `yarn command:prod upgrade:status`;
the command prints the token, so never run it with the output on a terminal or in a log). Take the
token line (`eyJ...`) into a 0600 file, store it as a new version of `int--crm--<slug>--API_KEY`
(`gcloud secrets versions add ... --data-file=`; create the secret with labels
`axle-managed-by=migration,axle-tenant=<slug>` when the tenant never had one), then
`kubectl -n platform annotate externalsecret mcp-crm-cred-<slug>-api-key force-sync=$(date +%s)`
and delete the `mcp-crm` pod (the Deployment recreates it; credentials are read at start, and a
`rollout restart` would drift the Argo-managed Deployment). Legacy keys copied with the
tenant secrets stop working when the restored database does not contain them (Twenty stores API
keys per workspace; the legacy hub minted them against a different workspace in two tenants), so
re-mint after every restore and prove the key with `curl -H "Authorization: Bearer $KEY"
http://twenty-api.spoke-<slug>.svc:3000/rest/people?limit=1` from inside the namespace.

Chat (Open WebUI) can also expose the spoke's own personas as models next to the
LiteLLM tiers: module `agents.enabled` plus spoke `gateway.openaiCompat.enabled`,
see `docs/runbooks/chat-module.md` (Chat vs Threads, wiring, security notes).

## 8. Adding a module

1. Copy `modules/planka` (native OIDC, migrate hook), `modules/twenty`
   (oauth2-proxy, private Redis), `modules/open-webui` (native OIDC, no
   migrate hook, LiteLLM backend with a dedicated tenant key) or
   `modules/mattermost` (image user other than 1000:
   `module.podSecurityContextAs (dict "uid" 2000)`, config store in the
   database, ingress from the tenant gateway); rename `module.name`, chart
   name, hostname prefix, secrets, ports.
2. Resolve image digests (`docker buildx imagetools inspect <ref>`), record
   them in `module.yaml` and `values.yaml`.
3. Write `data-contract.yaml`; make sure every stateful resource has a
   backup and restore method or an explicit `none` with a note.
4. Write `verify/verify.sh` (health, SSO, tool surface) and
   `migrations/migrate.md`.
5. `bash chart/tests/run.sh`; open the PR; after merge push the chart
   (`helm package modules/<name>/chart && helm push module-<name>-<v>.tgz oci://<registry>`).
6. Fleet: add `versions.yaml` `modules.<name>`, the bootstrap
   `moduleApplicationSet.versions.<name>`, the Keycloak client under
   `hub/values.yaml` `tenantRealms`, the platform `toTenantNamespaces`
   entry for the MCP server, then the spoke entry in `modules.yaml`.

## 9. Worked examples: rag-api, docs, akaunting (2026-09-21)

Three more modules extend the pattern; the differences from Planka/Twenty are
what a new module author most often needs.

| Module | Front door | Data | Identity needs | Distinct hooks |
|---|---|---|---|---|
| `rag-api` | none (in-namespace Service `rag-api:8100`, bearer `tenant--<slug>--RAG_API_TOKEN`; ingress from the gateway pod labels only) | Postgres `<slug>_rag` as role `rag_<slug>` with `vector`, docs bucket `documents/` (read) | backup bucket write, docs bucket read | migrate = `python -m app.migrate` with the module image (dimension guard); verify ingests a probe, searches it with the skill's exact contract, expects the top hit, deletes it |
| `docs` | `<slug>-docs` behind oauth2-proxy (client `docs`); `public.enabled` adds `<slug>-docs-public` ungated | docs bucket: `documents/` in, `site/` (+`site-public/`) out (derived) | docs bucket read/write | "migration" = in-cluster Docusaurus build Job (`docs-builder` image) in wave -1 plus a rebuild CronJob; nginx pods mirror `site/` with module-tools `sync.sh` (init + refresher, atomic generation swap) |
| `akaunting` | `<slug>-books` behind oauth2-proxy (client `akaunting`, shared with the image's Socialite login) | MySQL `akaunting_<slug>` (optional instance, `enable_mysql`), storage PVC | backup bucket write | backup/restore with `mariadb-dump`/`mariadb` (module-tools ships the MariaDB client); migrate = `axle-entrypoint.sh install` (artisan install or migrate) |
| `documenso` (2026-09-29) | `<slug>-sign`, native OIDC (client `documenso`) plus the instance's own e-mail/password accounts; a pre-Axle hostname is an `edge.redirects` 302 | Postgres `documenso_<slug>`; module-owned bucket `<project>-<slug>-documenso` over the S3-compatible XML API with an HMAC key of the storage-only `documenso-<slug>@` (Terraform `tenant_documenso`; key made with gcloud, never in state); no PVC | backup bucket write (hooks); the server itself uses no Google identity | no migrate hook (the image's start script runs `prisma migrate deploy`); PKCS#12 signing certificate mounted as a file; verify checks certificate status, the OIDC authorize URL and an S3 list with the HMAC key (`docs/runbooks/documenso.md`) |

Lessons carried into the charts:

- **Images that are the module release** (rag-api, rag-indexer, docs-builder,
  akaunting) are pinned by digest in `values.yaml` and built by
  `services/<name>/cloudbuild.yaml` or `modules/<name>/image/cloudbuild.yaml`
  (build, smoke as non-root on a read-only root, push, resolve digest, cosign
  with KMS). The repo `.gcloudignore` must not exclude the image context
  (`/docs/` is root-only for that reason).
- **Workload Identity comes from Terraform** (`tenant_module_names`). A new
  module cannot bind its own KSA; until the apply lands, `serviceAccount.create=false`
  with `serviceAccount.name=<already bound KSA>` (same namespace, same tenant
  GSA) is the documented stopgap, and `NOTES.txt` says so.
- **No GitHub egress from the cluster and no tenant bucket rights for
  `cloud-build@`**: content-derived artifacts (the docs site) are built inside
  the spoke from what the content repo CI already publishes to the tenant
  bucket as `content-publisher@`.
- **LiteLLM is the only embedding path.** The model goes into the fleet
  `bootstrap/values/llm-proxy.yaml` catalog (`text-embedding-005`, 768 dims)
  and the tenant virtual key's allowlist (`/key/update`, master key from Secret
  Manager over a port-forward, never printed); rag-api uses the same key the
  gateway uses (`tenant--<slug>--LLM_PROXY_KEY`).
- **Provisioning a Postgres module database** now includes the extension:
  create the role and database with gcloud, then the hardening Job runs, as
  `postgres`, `REVOKE CONNECT ... FROM PUBLIC`, owner change, `REVOKE
  cloudsqlsuperuser`, `GRANT CONNECT ... TO postgres`, `\c <db>`, `CREATE
  EXTENSION IF NOT EXISTS vector`, `ALTER SCHEMA public OWNER TO <role>` (the
  `postgres` user loses CONNECT after the revoke unless granted back).
- **MySQL modules** wait for `enable_mysql` (needs-apply): Akaunting supports
  MySQL/MariaDB only and its image ships `pdo_mysql` without `pdo_pgsql`.
- **Upstream images that assume root** (Akaunting's `chown` at start, Apache
  on 80) are rebuilt: fixed uid, port 8080, runtime dirs under `/tmp`, config
  from the environment, an entrypoint with `serve|install|migrate` so the
  install runs in the migration hook and never on pod start.
- **A restored dump can be newer than the module image.** Twenty pins were
  `v2.12.0` (the brightwire legacy tag) while two legacy tenants ran `v2.15.0`
  (`docker.io/twentycrm/twenty@sha256:0f4ff761...`); their restores succeeded, the
  image entrypoint's `upgrade` failed (`Step "2.15.0_..." not found in upgrade
  sequence`) but printed only a warning, `/healthz` stayed green and the CRM REST
  API was dead. Migrate hooks that wrap an upstream entrypoint should re-implement
  its sequence under `set -e` and compare the database's version with the image
  before running (`modules/twenty/migrations/migrate.sh`); verify hooks should
  exercise the application's own consistency report, not only `/healthz`.
- **MCP ports** follow mcp-planka: `X-Axle-Tenant` from the gateway, creds
  dir `int--<server>--<slug>--<KEY>`, `tools.yaml` with a tier per tool
  mirrored under `charts/axle-hub/files/mcp/<server>/`, registration in
  `hub/values.yaml` only once the `mcp-<server>@` GSA exists (`mcp_servers`).
