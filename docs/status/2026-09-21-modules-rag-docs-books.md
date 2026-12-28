# Status: rag-api, docs and akaunting modules (2026-09-21)

Three more modules for tenant parity before migration (PRD 14.2), built in the
`modules/planka` / `modules/twenty` pattern. Runbook additions:
`docs/runbooks/module-authoring.md` 9.

## Live on the canary

| Module | Application | Hostnames | Result |
|---|---|---|---|
| `rag-api` | `spoke-canary-rag-api` Synced/Healthy (hooks backup, migrate, verify green) | none: in-namespace `rag-api.spoke-canary.svc:8100`, bearer `tenant--canary--RAG_API_TOKEN` | verify hook: `/health` 200 (text-embedding-005, 768 dims, auth bearer), `/search` 401 without / 403 with a wrong token, probe ingest -> top hit (score 1.0) -> delete. Manual indexer run over `gs://example-project-b-canary-docs/documents/`: 4 documents indexed, 1 skipped (`_category_.json`, under the 50-character floor). Skill-shaped search from inside the namespace, "when does the canary close its books each month" -> `operations/runbook.md` 0.70, `index.md` 0.51, `getting-started/overview.md` 0.39 |
| `docs` | `spoke-canary-docs` Synced/Healthy (hooks build, build-public, verify green) | `canary-docs.axle.example.com` (oauth2-proxy, realm client `docs`), `canary-docs-public.axle.example.com` (ungated) | build Job: 5 documents -> 81 files to `site/` (and `site-public/`); verify: nginx `/healthz` and `/` 200, gate 302 to `https://auth.axle.example.com/realms/client-canary/protocol/openid-connect/auth`, public 200. From the internet: `canary-docs` 302 to Keycloak (client `docs`), `canary-docs-public` 200 |
| `akaunting` | `spoke-canary-akaunting` created (chart `0.0.0-dev.20260921063515`), sync **Failed at the install hook**; backup hook green | `canary-books.axle.example.com` (oauth2-proxy + Socialite, realm client `akaunting`; HTTPRoute renders once the sync completes) | two image fixes found on the first install: the install hook's exit-code handling (#86, merged) and a root-owned `.env` that `php artisan install` must rewrite (#93, **open**: GitHub Actions for the org stopped running jobs at ~06:50 UTC, so its required checks cannot pass until billing is fixed). After #93: `make push-dev module-akaunting`, fleet pin PR, then the sync completes and verify runs (health, gate 302, Socialite 302) |

Images (Cloud Build, cosign-signed with `axle/cosign`):

| Image | Digest |
|---|---|
| `axle-images/rag-api` | `sha256:3af88a8379d2cc26be928fe42a4dee6456aa034c63fd308ce451c06eb65ae83b` |
| `axle-images/rag-indexer` | `sha256:6e0d507a6438aa7b45813b74403c20cdc606103867dda5f2dd54e85377a8db89` |
| `axle-images/docs-builder` | `sha256:9d228a837382efa361b2e05b833b064901e6e6070f5b59c4ee6cf0e26e5ead5e` |
| `axle-images/akaunting` | `sha256:74d7a66b1ea5a6c6d101e89dd24cb552c463d1808482cba463b4e406f2599949` |
| `axle-images/mcp-akaunting` | `sha256:f14eaa894a2cca3e8c6ff4b081d9ba8689bc5a420ef487908180ddca58fd14c4` |
| `axle-images/module-tools` (+ MariaDB client) | `sha256:b20e2ff728e9775a7ad262de92489b759befdb86846835222eccdc49cee52bef` |

## Data contracts (summary)

- rag-api: Postgres `canary_rag` owned by `rag_canary` (per-tenant role, audit
  finding 8 closed for this module; `vector` extension created by the
  provisioning Job as `postgres`; CONNECT revoked from PUBLIC), docs bucket
  `documents/` read-only, Secret Manager `tenant--canary--RAG_DB_PASSWORD`,
  `RAG_API_TOKEN`, shared `LLM_PROXY_KEY` (allowlist now includes
  `text-embedding-005`). Backup: `pg_dump` to
  `gs://example-project-b-canary-backups/canary/modules/rag-api/`.
- docs: docs bucket `documents/` + `documents-public/` (tenant content, from
  the content repo CI), `site/` + `site-public/` (derived cache, rebuilt by
  the Sync hook and a 15-minute CronJob), `tenant--canary--DOCS_OAUTH2_COOKIE_SECRET`,
  hub hand-off `tenant--canary--keycloak-client-docs`. No database, no PVC.
- akaunting: MySQL `akaunting_<slug>` (pending instance), PVC
  `akaunting-storage` 2Gi, `tenant--<slug>--AKAUNTING_{DB_PASSWORD,APP_KEY,ADMIN_PASSWORD,OAUTH2_COOKIE_SECRET}`,
  hub hand-off `keycloak-client-akaunting`. Backup: `mariadb-dump`.

## Decisions and findings

- **Akaunting needs MySQL.** Officially MySQL/MariaDB only; the upstream image
  ships `pdo_mysql` and no `pdo_pgsql`. Needs-apply #65 proposes
  `enable_mysql = true`, `tenant_module_names += rag-api, docs, akaunting`
  and `mcp_servers += akaunting`.
- **Workload Identity stopgap, then removed.** Until the Terraform apply the
  canary entries ran rag-api and docs as the already-bound KSA `pulse`
  (`serviceAccount.create=false`); moved them to `module-rag-api` /
  `module-docs` and enabled the open-webui/mattermost backup hooks.
- **Docs are built in the cluster**, not by GitHub Actions or Cloud Build:
  the axle repo is private (a content repo workflow cannot check out the
  scaffold) and `cloud-build@` has no tenant bucket rights. The content repo
  CI already publishes `docs/` to the tenant bucket as `content-publisher@`;
  the `docs-builder` Job renders `documents/` -> `site/` inside the spoke.
- **A fleet pull request rewrote three files from a stale base** (`hub/values.yaml`,
  `versions.yaml`, `bootstrap/values/llm-proxy.yaml`), dropping merged
  changes (#56, #61, #62). Re-added in #65, #69, #71. The live symptoms were
  the docs hub SecretStore denied and rag-api embeddings rejected
  (`Invalid model name`).
- **Autopilot mutates CronJob templates in place**; the spoke-modules
  ApplicationSet now ignores those paths (#73), as it already did for
  Deployments.
- The GKE auth plugin cache `~/.kube/gke_gcloud_auth_plugin_cache` is shared
  with the legacy kubeconfig; a legacy read leaves a carlos-bot token behind
  and every axle `kubectl` call is Forbidden until the file is moved away.

## Akaunting on axle-mysql

Provisioned with gcloud after the apply: `root@%` password set and stored in
`platform--sql--MYSQL_ROOT_PASSWORD`; user and database `akaunting_canary`
(utf8mb4); Secret Manager `tenant--canary--AKAUNTING_{DB_PASSWORD,APP_KEY,ADMIN_PASSWORD,OAUTH2_COOKIE_SECRET}`.
The instance is TLS-only: PDO negotiates TLS only with `MYSQL_ATTR_SSL_CA`, so
the chart carries the public server CA (`database.sslCa`) as a ConfigMap; the
hooks use `mariadb --ssl --ssl-verify-server-cert=0`. The pre-upgrade backup
hook (mariadb-dump to the tenant backups bucket as `module-akaunting`) ran
green on the first sync. **Open:** Cloud SQL's MySQL `root` lacks `CREATE USER`,
so the grant hardening Job (`REVOKE ALL ON *.*`, then `GRANT ALL ON
akaunting_canary.*`) fails with ERROR 1227; the API-created user keeps
instance-wide privileges until an admin user with `CREATE USER` exists (single
tenant on the instance today).

## Blocked at hand-back

GitHub Actions for the org is not starting jobs (billing/spending limit), so every
new PR shows failed required checks without running. Merge order once it is
back: (akaunting `.env` fix) -> `make push-dev module-akaunting` ->
fleet pin PR -> canary akaunting sync/verify; axle docs PR (this document and
the runbook section) is independent.

## Follow-ups

- Gateway pod env for the `rag-search` skill (`RAG_URL`, `RAG_TOKEN` from
  `tenant--<slug>--RAG_API_TOKEN`) in `charts/axle-spoke` / the spoke-base pack;
  the module already admits ingress from the gateway pod labels.
- Pulse "Docs" link (`serviceUrls`), after the docs site is verified.
- Akaunting after the MySQL apply: DB/user, secrets, fleet entry, API user
  for mcp-akaunting (`int--akaunting--<slug>--{EMAIL,PASS,COMPANY}`), hub
  registration (`mcp.servers.akaunting`, `governedGateway.tenants.canary.servers`),
  `platformNetwork.egress.toTenantNamespaces` for port 8080.
- Indexer coverage of PDF/DOCX is text-layer only (no OCR); Drive, Fireflies
  and SharePoint ingestion remain hub-side (PRD 15).
