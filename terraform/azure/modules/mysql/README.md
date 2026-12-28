# modules/mysql

Creates the MySQL Flexible Server for Books (PRD D11).

- `mysql-<prefix>-<suffix>`: MySQL 8.0 (`8.0.21`), `B_Standard_B1ms`, 20 GiB with auto-grow, 7-day backups.
- VNet-integrated: delegated subnet + `privatelink.mysql.database.azure.com` zone; no public access.
- `require_secure_transport = ON`.
- `sql_generate_invisible_primary_key = OFF` (the Azure default ON refuses Akaunting's primary-key migrations; Cloud SQL leaves it off).
- Administrator `axleadmin` with a generated password in the platform vault as
  `platform--mysql--ADMIN-PASSWORD` (also in Terraform state).

- Tenant Books databases (plan unit A16d, `tenant_databases_enabled`, default on): when `tenant_module_names` has
  `akaunting`, each slug of `tenant_slugs` gets `akaunting_<slug>` (utf8mb4, `prevent_destroy`) and a generated
  role password in its tenant vault as `tenant--<slug>--AKAUNTING_DB_PASSWORD` (in-vault
  `tenant--AKAUNTING-DB-PASSWORD`, tagged `axle-name`). The user `'akaunting_<slug>'@'%' REQUIRE SSL` and its grant on
  that database only come from `tools/migrate/gen-sql-prepare.py <slug> akaunting --provider azure --roles` (the fleet
  install's tenants step). MySQL user names have at most 32 characters, so a tenant with akaunting has a slug of at
  most 22; a precondition stops the plan otherwise.

- `files/ca-bundle.pem`: DigiCert Global Root G2 followed by Microsoft RSA Root Certificate Authority 2017
  (same bundle and provenance as `modules/postgres`); the akaunting module verifies the server certificate
  with it on azure (`database.sslCa`, `sslVerifyServerCert` true).

Outputs: `fqdn`, `name`, `id`, `admin_login`, `admin_password_secret_name`, `subnet_cidr` (the
`delegated_subnet_cidr` input), `ca_bundle`, `tenant_databases` (slug -> database, role, password names). The env exposes `mysql_fqdn`, `mysql_subnet_cidr`, `mysql_ca_bundle`.
