# modules/postgres

Creates the platform PostgreSQL Flexible Server (PRD D11) and any `extra_servers`.

- `psql-<prefix>-platform-<suffix>`: version 16, `sku_name` (default `GP_Standard_D2ds_v5`), `storage_mb`
  (default 128 GiB, auto-grow), zone-redundant HA when `ha_enabled`, `backup_retention_days`,
  optional geo-redundant backups.
- VNet-integrated: delegated subnet + `privatelink.postgres.database.azure.com` zone; no public access.
- Server parameters: `azure.extensions = VECTOR,PG_TRGM,UUID-OSSP,POSTGRES_FDW,UNACCENT,PGCRYPTO` (allow-list of
  every extension a module needs; the Control API, module migrations or `tools/migrate/gen-sql-prepare.py
  --provider azure` still run `CREATE EXTENSION`), `require_secure_transport = on`.
- Administrator `axleadmin` with a generated password written to the platform vault as
  `platform--postgres--ADMIN-PASSWORD` (`platform--postgres-<key>--ADMIN-PASSWORD` for extra servers).
  The password is also in Terraform state.
- `platform_server_name` (env `postgres_platform_server_name`, default null) adopts a server under another name as
  the platform server, e.g. a point-in-time restore that replaced a broken original: `terraform state rm` the original
  server, its configurations and databases, then `terraform import` the restored ones at the same addresses. The
  restore keeps the administrator password, so the state's generated password still matches. Changing the value
  later forces replacement.
- `extra_servers` (map keyed by a short name, e.g. `sor` for a customer's system of record) inherits any
  unset field from the platform server.
- Platform databases (plan unit A9, `platform_databases_enabled`, default on): `keycloak`, `litellm`,
  `control_api` and `planka_hub` (the hub boards, fleet `bootstrap/hub-boards.yaml`; plan unit A1b) on the platform
  server (UTF8, `prevent_destroy`), and generated passwords in the platform vault under the names.js in-vault
  names, tagged `axle-name` with the logical name: `platform--keycloak--DB-PASSWORD`,
  `platform--llm-proxy--DB-PASSWORD`, `platform--control-api--DB-PASSWORD`, `platform--hub-boards--PLANKA-DB-PASSWORD`
  (the role passwords the hub chart's `keycloak-db`, `llm-proxy-db`, `control-api-db` Secrets and the hub boards'
  `module-planka-db` read) and `platform--keycloak--ADMIN-PASSWORD` (Keycloak's bootstrap admin, Secret
  `keycloak-admin`). The roles `keycloak`, `litellm`, `control_api`, `planka_hub` and their grants are not Terraform: the Flexible Server API creates
  databases only, so `tools/migrate/gen-sql-prepare.py --platform --provider azure` renders the one-off Job that
  creates them as the server administrator (docs/runbooks/azure-foundation.md "Platform databases"). An
  installation that already minted these secrets by hand imports them (`terraform import
  'module.postgres.azurerm_key_vault_secret.platform["platform--keycloak--DB_PASSWORD"]' <secret id>`) or the
  apply fails on the existing name.

- Tenant module databases (plan unit A16d, `tenant_databases_enabled`, default on): per slug in `tenant_slugs`,
  each database-backed module of `tenant_module_names` gets its database on the platform server (UTF8,
  `prevent_destroy`) under the names `tools/migrate/mint-tenant-secrets.sh` used (slug with underscores: `planka_<slug>`,
  `twenty_<slug>`, `mattermost_<slug>`, `openwebui_<slug>`, `<slug>_rag`), and a generated role password in that
  tenant's vault (`tenant_key_vault_ids`) as `tenant--<slug>--<MODULE>_DB_PASSWORD` (in-vault
  `tenant--<MODULE>-DB-PASSWORD`, tagged `axle-name`, `axle-tenant`, `axle-module`). The roles (`planka_<slug>`, ...,
  `rag_<slug>`) and the hardening come from `tools/migrate/gen-sql-prepare.py <slug> <modules> --provider azure
  --roles`, which the fleet install's tenants step runs. A tenant whose passwords were minted by hand imports them
  (`terraform import 'module.postgres.azurerm_key_vault_secret.tenant["<slug>/planka"]' <secret id>`, the database
  likewise) or the apply fails on the existing name.

- `files/ca-bundle.pem`: DigiCert Global Root G2 followed by Microsoft RSA Root Certificate Authority 2017,
  the roots Microsoft publishes for Flexible Server TLS (fetched from cacerts.digicert.com and
  www.microsoft.com/pkiops; SHA-256 `CB:3C:CB:B7:...:CB:5F` and `C7:41:F7:0F:...:73:E0`, matching the OS root
  stores). DigiCert comes first: Prisma's `sslcert` reads only the first certificate of a file.

Outputs: `fqdn`, `name`, `id`, `admin_login`, `admin_password_secret_name`, `servers` (all servers),
`subnet_cidr` (the `delegated_subnet_cidr` input), `ca_bundle` (the PEM bundle above), `platform_databases`
(database -> role, password logical and in-vault name), `platform_secret_names`, `tenant_databases`
(`<slug>/<module>` -> database, role, password logical and in-vault name). The env exposes them as
`postgres_fqdn`, `postgres_subnet_cidr`, `postgres_ca_bundle`, `postgres_platform_databases`,
`postgres_platform_secret_names` for the fleet's chart values (`database.host`, `network.database.cidrs`,
`database.sslCa`, Keycloak's `database.hostname` and `keycloak.database.sslCa`).
