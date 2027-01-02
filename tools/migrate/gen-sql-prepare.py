#!/usr/bin/env python3
r"""gen-sql-prepare.py <slug> <module,...> [--provider gcp|azure] [--host <host>] [--admin <login>] [--ca-file <pem>] [--out <file>]
   gen-sql-prepare.py --platform --provider azure [--host <fqdn>] [--admin <login>] [--ca-file <pem>] [--out <file>]
   gen-sql-prepare.py <slug> <module,...> --provider azure --roles [--host <fqdn>] [--mysql-host <fqdn>] [--admin <login>] [--ca-file <pem>] [--out <file>]

Render the one-off database hardening Job of docs/runbooks/sql-hardening.md (module-authoring 5) for one
migrated tenant after mint-tenant-secrets.sh created its roles and databases: REVOKE CONNECT FROM PUBLIC,
owner = module role, NOCREATEROLE NOCREATEDB for the module roles, and the extensions Twenty / rag-api need,
created as the administrator. Apply in the platform namespace as an operator, wait, read the logs, delete (the
runbook's four commands).

gcp (default): Cloud SQL, as `postgres` (cloudsqlsuperuser, not a superuser), TLS without verification on the
private IP; the module roles also lose cloudsqlsuperuser, which the Cloud SQL API grants.
azure (plan unit A5): Flexible Server, as the server administrator (--admin, Terraform output
postgres_admin_login; a member of azure_pg_admin with CREATEROLE, no superuser), PGSSLMODE=verify-full against
the CA bundle (--ca-file, Terraform output postgres_ca_bundle) rendered into a ConfigMap; no cloudsqlsuperuser
lines; the module roles are checked for (and lose) azure_pg_admin instead. The extensions must be on the
server's azure.extensions allow-list (Terraform modules/postgres).

Ordering matters on both: the administrator is not a superuser. Once PUBLIC has lost CONNECT and the module role
owns the database, the administrator can only `\connect` as a member of the owner role, so the extensions are
created inside a GRANT <role> TO <admin> / REVOKE <role> FROM <admin> bracket after the hardening (the first
wave-2 rendering ran CREATE EXTENSION after the REVOKE without the bracket and failed with "permission denied for
database"). Output: ${MIGRATE_HOME:-~/axle-migrate}/<slug>/sql-prepare-<slug>.yaml.

--platform (plan units A9, A1b; azure): the platform databases keycloak, litellm, control_api and planka_hub (the hub
boards) that Terraform modules/postgres created (owned by the administrator, CONNECT for PUBLIC) get their login roles
keycloak, litellm, control_api, planka_hub with the passwords Terraform generated into the platform vault
(platform--keycloak--DB_PASSWORD, platform--llm-proxy--DB_PASSWORD, platform--control-api--DB_PASSWORD,
platform--hub-boards--PLANKA_DB_PASSWORD, read through ExternalSecret into psql
variables, never into the SQL text), then the same hardening as a tenant: owner = role inside the GRANT/REVOKE
bracket, REVOKE CONNECT FROM PUBLIC, NOCREATEROLE NOCREATEDB NOINHERIT, azure_pg_admin dropped. Idempotent: a
re-run re-applies the passwords (rotation = new Terraform secret, then this Job). Output:
${MIGRATE_HOME:-~/axle-migrate}/platform/sql-prepare-platform.yaml.

--roles (plan unit A16d; azure): a tenant's module databases that Terraform modules/postgres (and modules/mysql for
akaunting) created get their login roles with the passwords Terraform generated into the TENANT vault
(tenant--<slug>--<MODULE>_DB_PASSWORD), then the same hardening (and extensions) as above. The platform
ClusterSecretStore cannot read a tenant vault (PRD T5), so the role passwords come from Secret
sql-prepare-<slug>-roles in the platform namespace (keys <MODULE>_DB_PASSWORD, e.g. PLANKA_DB_PASSWORD), which the
caller creates from the tenant vault before applying and deletes afterwards (fleet tools/install/tenants.sh); the
administrator passwords still come through the ExternalSecret. Into psql variables (\getenv), never into the SQL text.
akaunting adds a mysql container: '<role>'@'%' REQUIRE SSL with the vault password, ALL on akaunting_<slug> only,
as the MySQL administrator (--mysql-host, default $AXLE_MYSQL_HOST; same --admin and CA bundle), after checking
require_secure_transport. Idempotent: a re-run re-applies the passwords.
"""

import argparse
import os
import re
import sys

ap = argparse.ArgumentParser(description=__doc__.strip().splitlines()[0])
ap.add_argument("slug", nargs="?")
ap.add_argument("modules", nargs="?", help="comma-separated opted-in modules")
ap.add_argument(
    "--platform",
    action="store_true",
    help="azure: roles and grants of the platform databases keycloak, litellm, control_api, planka_hub",
)
ap.add_argument(
    "--roles",
    action="store_true",
    help="azure: also create the tenant module roles from Secret sql-prepare-<slug>-roles (Terraform-generated passwords)",
)
ap.add_argument(
    "--mysql-host",
    help="azure --roles with akaunting: MySQL Flexible Server FQDN (default $AXLE_MYSQL_HOST)",
)
ap.add_argument(
    "--provider",
    choices=["gcp", "azure"],
    default=os.environ.get("AXLE_CLOUD_PROVIDER") or "gcp",
    help="gcp (Cloud SQL) or azure (Flexible Server); default $AXLE_CLOUD_PROVIDER, else gcp",
)
ap.add_argument(
    "--host",
    help="Cloud SQL private IP (gcp, default $AXLE_SQL_PRIVATE_IP) or Flexible Server FQDN (azure, default $AXLE_PG_HOST)",
)
ap.add_argument(
    "--admin",
    help="azure: Flexible Server administrator login (default $AXLE_PG_ADMIN, else axleadmin)",
)
ap.add_argument(
    "--ca-file",
    help="azure: PEM CA bundle (terraform output -raw postgres_ca_bundle; default $AXLE_DB_CA)",
)
ap.add_argument(
    "--out",
    help="output file (default ${MIGRATE_HOME:-~/axle-migrate}/<slug>/sql-prepare-<slug>.yaml)",
)
a = ap.parse_args()
if a.platform:
    (a.slug or a.modules) and sys.exit("--platform takes no slug or modules")
    a.provider == "azure" or sys.exit(
        "--platform is azure only (Terraform modules/postgres creates the platform databases there)"
    )
    a.slug, a.modules = "platform", ""
elif not (a.slug and a.modules):
    ap.error("need <slug> <module,...> (or --platform)")
if a.roles:
    a.platform and sys.exit("--roles is for a tenant; --platform creates its own roles")
    a.provider == "azure" or sys.exit(
        "--roles is azure only (Terraform modules/postgres creates the tenant databases there)"
    )
slug, mods, azure = a.slug, a.modules.split(","), a.provider == "azure"
re.fullmatch(r"[a-z0-9][a-z0-9-]{0,62}", slug or "") or sys.exit(
    f"slug {slug!r} is not a tenant slug (^[a-z0-9][a-z0-9-]{{0,62}}$)"
)
if azure:
    host = a.host or os.environ.get("AXLE_PG_HOST")
    host or sys.exit(
        "need --host or AXLE_PG_HOST (Flexible Server FQDN, Terraform output postgres_fqdn)"
    )
    admin = a.admin or os.environ.get("AXLE_PG_ADMIN") or "axleadmin"
    re.fullmatch(r"[a-z][a-z0-9_]{2,62}", admin) or sys.exit(
        f"--admin {admin!r} is not a Flexible Server login"
    )
    ca_file = a.ca_file or os.environ.get("AXLE_DB_CA")
    ca_file or sys.exit(
        "need --ca-file or AXLE_DB_CA (terraform output -raw postgres_ca_bundle > ca.pem)"
    )
    with open(ca_file) as f:
        ca = f.read().strip()
    "-----BEGIN CERTIFICATE-----" in ca or sys.exit(
        f"{ca_file} holds no PEM certificate"
    )
else:
    host = a.host or os.environ.get("AXLE_SQL_PRIVATE_IP")
    host or sys.exit("need --host or AXLE_SQL_PRIVATE_IP (Cloud SQL private IP)")
    admin = "postgres"
su = slug.replace("-", "_")
# module -> (database, role, extensions created as the administrator)
spec = {
    "planka": (f"planka_{su}", f"planka_{su}", []),
    "twenty": (
        f"twenty_{su}",
        f"twenty_{su}",
        ["uuid-ossp", "pg_trgm", "vector", "postgres_fdw", "unaccent"],
    ),
    "mattermost": (f"mattermost_{su}", f"mattermost_{su}", []),
    "open-webui": (f"openwebui_{su}", f"openwebui_{su}", []),
    "rag-api": (f"{su}_rag", f"rag_{su}", ["vector"]),
}
# --platform: database -> (role, logical name of its password, psql variable / env name). Terraform created the
# databases and the secrets (modules/postgres platform_databases); this Job creates the roles and hands them over.
platform = {
    "keycloak": ("keycloak", "platform--keycloak--DB_PASSWORD", "KEYCLOAK_DB_PASSWORD"),
    "litellm": ("litellm", "platform--llm-proxy--DB_PASSWORD", "LITELLM_DB_PASSWORD"),
    "control_api": (
        "control_api",
        "platform--control-api--DB_PASSWORD",
        "CONTROL_API_DB_PASSWORD",
    ),
    # The hub boards (module-planka with slug hub: planka_<slug> database and role, platform--hub-boards-- prefix).
    "planka_hub": (
        "planka_hub",
        "platform--hub-boards--PLANKA_DB_PASSWORD",
        "PLANKA_HUB_DB_PASSWORD",
    ),
}
# --roles: module -> KEY of tenant--<slug>--<KEY>_DB_PASSWORD (Terraform modules/postgres tenant_db_modules).
role_keys = {
    "planka": "PLANKA",
    "twenty": "TWENTY",
    "mattermost": "MATTERMOST",
    "open-webui": "OPENWEBUI",
    "rag-api": "RAG",
}
mysql_db = a.roles and "akaunting" in mods
mysql_host = None
rows = (
    [(d, r, []) for d, (r, _, _) in platform.items()]
    if a.platform
    else [spec[m] for m in mods if m in spec]
)
if a.roles and not (rows or mysql_db):
    sys.exit(
        f"--roles: none of {a.modules} has a database (planka, twenty, mattermost, open-webui, rag-api, akaunting)"
    )
if mysql_db:
    mysql_host = a.mysql_host or os.environ.get("AXLE_MYSQL_HOST")
    mysql_host or sys.exit(
        "akaunting needs --mysql-host or AXLE_MYSQL_HOST (Terraform output mysql_fqdn)"
    )
    re.fullmatch(r"[a-z0-9.-]+", mysql_host) or sys.exit(
        f"--mysql-host {mysql_host!r} is not a host name"
    )
    len(f"akaunting_{su}") <= 32 or sys.exit(
        f"akaunting_{su} exceeds MySQL's 32-character user names (with akaunting a slug has at most 22 characters)"
    )
dbs = ",".join(f"'{d}'" for d, _, _ in rows)
roles = ",".join(f"'{r}'" for _, r, _ in rows)
owner_pairs = " ".join(f"('{d}','{r}')," for d, r, _ in rows).rstrip(",")
ext_lines = []
for d, r, exts in rows:
    # Azure Flexible Server creates each database's public schema owned by azure_pg_admin, not pg_database_owner, so
    # owning the database does not give the role CREATE there on PostgreSQL 15+ (U17: keycloak, litellm and the
    # Control API all failed "permission denied for schema public"). Hand the schema to the owner role too.
    if not exts and not azure:
        continue
    # The administrator (not a superuser on either cloud) may only connect to the hardened database as a member of its owner role.
    ext_lines.append(f"    GRANT {r} TO {admin};\n    \\connect {d}")
    if azure:
        ext_lines.append(
            f"    ALTER SCHEMA public OWNER TO {r};\n    SELECT nspname, pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname = 'public';"
        )
    ext_lines += [f'    CREATE EXTENSION IF NOT EXISTS "{e}";' for e in exts]
    if exts:
        ext_lines.append(
            f"    SELECT extname, extversion FROM pg_extension WHERE extname IN ({', '.join(repr(e) for e in exts)}) ORDER BY 1;"
        )
    ext_lines.append(f"    \\connect postgres\n    REVOKE {r} FROM {admin};")
ext_sql = "\n".join(ext_lines) if ext_lines else "    \\echo (no extensions needed)"
name = f"sql-prepare-{slug}"
es_data, role_env, role_sql = "", "", ""
if a.roles and rows:
    # Role passwords from the caller's Secret <name>-roles (the tenant vault values), one psql variable each.
    pg_roles = [(spec[m][1], f"{role_keys[m]}_DB_PASSWORD") for m in mods if m in spec]
    role_env = "".join(
        f"\n            - name: {env}\n              valueFrom: {{secretKeyRef: {{name: {name}-roles, key: {env}}}}}"
        for _, env in pg_roles
    )
    names = ",".join(f"'{d}'" for d, _, _ in rows)
    role_sql = (
        "\n".join(
            [
                "    \\set VERBOSITY terse",
                "    \\echo == tenant databases (Terraform modules/postgres tenant_databases) must exist",
                f"    DO $$ BEGIN IF (SELECT count(*) FROM pg_database WHERE datname IN ({names})) <> {len(rows)} THEN RAISE EXCEPTION 'tenant databases missing: apply terraform modules/postgres with {slug} in tenant_slugs and its modules in tenant_module_names first'; END IF; END $$;",
                "    \\echo == login roles with the Terraform-generated passwords (psql variables from the environment, not in this file)",
                f"    SELECT format('CREATE ROLE %I LOGIN', r) FROM (VALUES {', '.join(f'({chr(39)}{r}{chr(39)})' for r, _ in pg_roles)}) AS t(r) WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) \\gexec",
            ]
            + [
                f"    \\getenv {env.lower()} {env}\n    ALTER ROLE {r} WITH LOGIN PASSWORD :'{env.lower()}';"
                for r, env in pg_roles
            ]
        )
        + "\n"
    )
if a.platform:
    # Key Vault names (names.js): the KEY with dashes.
    es_data = "".join(
        f"\n    - secretKey: {env}\n      remoteRef: {{key: {logical.replace('_', '-')}}}"
        for _, logical, env in platform.values()
    )
    role_env = "".join(
        f"\n            - name: {env}\n              valueFrom: {{secretKeyRef: {{name: {name}-postgres, key: {env}}}}}"
        for _, _, env in platform.values()
    )
    names = ",".join(f"'{d}'" for d in platform)
    role_sql = (
        "\n".join(
            [
                "    \\set VERBOSITY terse",
                "    \\echo == platform databases (Terraform modules/postgres) must exist",
                f"    DO $$ BEGIN IF (SELECT count(*) FROM pg_database WHERE datname IN ({names})) <> {len(platform)} THEN RAISE EXCEPTION 'platform databases missing: apply terraform modules/postgres first'; END IF; END $$;",
                "    \\echo == login roles with the Terraform-generated passwords (psql variables from the environment, not in this file)",
                f"    SELECT format('CREATE ROLE %I LOGIN', r) FROM (VALUES {', '.join(f'({chr(39)}{r}{chr(39)})' for r, _, _ in platform.values())}) AS t(r) WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) \\gexec",
            ]
            + [
                f"    \\getenv {env.lower()} {env}\n    ALTER ROLE {r} WITH LOGIN PASSWORD :'{env.lower()}';"
                for r, _, env in platform.values()
            ]
        )
        + "\n"
    )
# Provider-specific pieces; the GRANT/REVOKE bracket and the statements around it are shared.
admin_group = "azure_pg_admin" if azure else "cloudsqlsuperuser"
if azure:
    head = f"""# One-off Flexible Server hardening for the migrated tenant {slug} (axle docs/runbooks/sql-hardening.md, Azure;
# module-authoring 5). Databases/roles were created by tools/migrate/mint-tenant-secrets.sh --provider azure as the
# server administrator {admin} (CONNECT for PUBLIC, owner {admin}). Apply in the platform namespace as an operator,
# wait, read the logs, delete. Databases: {", ".join(d for d, _, _ in rows)}."""
    if a.roles:
        head = f"""# One-off Flexible Server roles and hardening for the tenant {slug} (plan unit A16d; fleet tools/install/tenants.sh).
# Terraform modules/postgres (modules/mysql for akaunting) created the databases (owner {admin}, CONNECT for PUBLIC) and
# the role passwords in the tenant vault; Secret {name}-roles carries them here (created from the vault by the caller,
# deleted after the Job). As the server administrator {admin}: login roles with those passwords, then each database to
# its role. Re-run after rotating a password. Databases: {", ".join([d for d, _, _ in rows] + ([f"akaunting_{su} (MySQL)"] if mysql_db else []))}."""
    elif a.platform:
        head = f"""# One-off Flexible Server roles and hardening for the platform databases (plan units A9, A1b; axle
# docs/runbooks/azure-foundation.md "Platform databases"). Terraform modules/postgres created the databases (owner
# {admin}, CONNECT for PUBLIC) and the role passwords in the platform vault; this Job, as the server administrator
# {admin}, creates the login roles with those passwords and hands each database to its role. Apply in the platform
# namespace as an operator, wait, read the logs, delete. Re-run after rotating a password. Databases: {", ".join(d for d, _, _ in rows)}."""
    password_key = "platform--postgres--ADMIN-PASSWORD"
    ssl_env = """            - {name: PGSSLMODE, value: verify-full}
            - {name: PGSSLROOTCERT, value: /etc/axle/db-ca/ca.crt}"""
    ca_mount = (
        "\n            - {name: db-ca, mountPath: /etc/axle/db-ca, readOnly: true}"
    )
    ca_volume = f"\n        - name: db-ca\n          configMap: {{name: {name}-ca}}"
    ca_doc = (
        f"""---
# Flexible Server CA bundle (public certificates; Terraform output postgres_ca_bundle).
apiVersion: v1
kind: ConfigMap
metadata:
  name: {name}-ca
  namespace: platform
data:
  ca.crt: |
"""
        + "\n".join(f"    {line}" for line in ca.splitlines())
        + "\n"
    )
else:
    head = f"""# One-off Cloud SQL hardening for the migrated tenant {slug} (axle docs/runbooks/sql-hardening.md adapted;
# module-authoring 5). Databases/roles were created by tools/migrate/mint-tenant-secrets.sh with the Cloud SQL API
# defaults (cloudsqlsuperuser, CONNECT for PUBLIC). Apply in the platform namespace as an operator, wait, read the
# logs, delete. Databases: {", ".join(d for d, _, _ in rows)}."""
    password_key = "platform--sql--POSTGRES_PASSWORD"
    ssl_env = "            - {name: PGSSLMODE, value: require}"
    ca_mount = ca_volume = ca_doc = ""
if mysql_db:
    es_data += "\n    - secretKey: MYSQL_ADMIN_PASSWORD\n      remoteRef: {key: platform--mysql--ADMIN-PASSWORD}"
my_role = f"akaunting_{su}"
# The administrator's and the role's passwords reach mysql through an option file in /tmp and printf (a shell
# builtin) on stdin, never an argv; the user is '<role>'@'%' REQUIRE SSL and holds ALL on its own database only.
my_script = f"""set -eu
    umask 077
    printf '[client]\\nuser=%s\\npassword=%s\\nhost=%s\\nssl-mode=VERIFY_IDENTITY\\nssl-ca=/etc/axle/db-ca/ca.crt\\nconnect-timeout=10\\n' "$MYSQL_ADMIN" "$MYSQL_ADMIN_PASSWORD" "$MYSQL_HOST" > /tmp/my.cnf
    m() {{ mysql --defaults-extra-file=/tmp/my.cnf -N -B "$@"; }}
    [ "$(m -e 'SELECT @@require_secure_transport')" = 1 ] || {{ echo "require_secure_transport is not ON (Terraform modules/mysql sets it)"; exit 1; }}
    [ -n "$(m -e "SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = '{my_role}'")" ] || {{ echo "database {my_role} missing: apply terraform modules/mysql with {slug} in tenant_slugs and akaunting in tenant_module_names first"; exit 1; }}
    printf "CREATE USER IF NOT EXISTS '%s'@'%%' IDENTIFIED BY '%s' REQUIRE SSL;\\nALTER USER '%s'@'%%' IDENTIFIED BY '%s' REQUIRE SSL;\\nGRANT ALL PRIVILEGES ON \\`%s\\`.* TO '%s'@'%%';\\n" \\
      {my_role} "$AKAUNTING_DB_PASSWORD" {my_role} "$AKAUNTING_DB_PASSWORD" {my_role} {my_role} | m
    echo "== {my_role}: grants"
    m -e "SHOW GRANTS FOR '{my_role}'@'%'"
    rm -f /tmp/my.cnf
"""
pg_container = (
    f"""        - name: psql
          image: docker.io/library/postgres:16-alpine@sha256:3c5c8892d184f738f4fe282d14ddaa613a38f00f4189d2d94725ebe6f2909ddb
          command: [psql, -v, ON_ERROR_STOP=1, -f, /sql/harden.sql]
          env:
            - {{name: PGHOST, value: "{host}"}}
            - {{name: PGPORT, value: "5432"}}
            - {{name: PGUSER, value: {admin}}}
            - {{name: PGDATABASE, value: postgres}}
{ssl_env}
            - {{name: PGCONNECT_TIMEOUT, value: "10"}}
            - {{name: HOME, value: /tmp}}
            - name: PGPASSWORD
              valueFrom: {{secretKeyRef: {{name: {name}-postgres, key: PGPASSWORD}}}}{role_env}
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities: {{drop: [ALL]}}
          resources:
            requests: {{cpu: 50m, memory: 64Mi}}
            limits: {{cpu: 250m, memory: 128Mi}}
          volumeMounts:
            - {{name: sql, mountPath: /sql, readOnly: true}}
            - {{name: tmp, mountPath: /tmp}}{ca_mount}
"""
    if rows
    else ""
)
my_container = (
    f"""        - name: mysql
          image: docker.io/library/mysql:8.4@sha256:76f0358884cb92d9a086d24e5671c38048d3fef40f2588703d73eb55392d6b69
          command: [bash, /sql/mysql.sh]
          env:
            - {{name: MYSQL_HOST, value: "{mysql_host}"}}
            - {{name: MYSQL_ADMIN, value: {admin}}}
            - {{name: HOME, value: /tmp}}
            - name: MYSQL_ADMIN_PASSWORD
              valueFrom: {{secretKeyRef: {{name: {name}-postgres, key: MYSQL_ADMIN_PASSWORD}}}}
            - name: AKAUNTING_DB_PASSWORD
              valueFrom: {{secretKeyRef: {{name: {name}-roles, key: AKAUNTING_DB_PASSWORD}}}}
          securityContext:
            runAsUser: 999
            runAsGroup: 999
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities: {{drop: [ALL]}}
          resources:
            requests: {{cpu: 50m, memory: 64Mi}}
            limits: {{cpu: 250m, memory: 256Mi}}
          volumeMounts:
            - {{name: sql, mountPath: /sql, readOnly: true}}
            - {{name: tmp, mountPath: /tmp}}{ca_mount}
"""
    if mysql_db
    else ""
)
my_data = f"  mysql.sh: |\n    {my_script}" if mysql_db else ""
yaml = f"""{head}
apiVersion: external-secrets.io/v1
kind: ExternalSecret
metadata:
  name: {name}-postgres
  namespace: platform
spec:
  refreshInterval: 1h
  secretStoreRef: {{kind: ClusterSecretStore, name: axle-platform}}
  target: {{name: {name}-postgres, creationPolicy: Owner, deletionPolicy: Delete}}
  data:
    - secretKey: PGPASSWORD
      remoteRef: {{key: {password_key}}}{es_data}
{ca_doc}---
apiVersion: v1
kind: ConfigMap
metadata:
  name: {name}
  namespace: platform
data:
{my_data}  harden.sql: |
    \\set ON_ERROR_STOP on
{role_sql}    \\echo == databases before
    SELECT datname, pg_get_userbyid(datdba) AS owner, datacl::text FROM pg_database WHERE datname IN ({dbs}) ORDER BY 1;
    \\echo == revoke connect from public / set owners
    SELECT format('REVOKE CONNECT ON DATABASE %I FROM PUBLIC;', datname) FROM pg_database WHERE datname IN ({dbs}) \\gexec
    SELECT format('GRANT %I TO {admin};', rolname) FROM pg_roles WHERE rolname IN ({roles}) \\gexec
    SELECT format('ALTER DATABASE %I OWNER TO %I;', d, r) FROM (VALUES {owner_pairs}) AS t(d, r) WHERE EXISTS (SELECT 1 FROM pg_database WHERE datname = d) AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) \\gexec
    SELECT format('REVOKE %I FROM {admin};', rolname) FROM pg_roles WHERE rolname IN ({roles}) \\gexec
    \\echo == drop {admin_group} and the CREATEROLE/CREATEDB attributes from the module roles
    SELECT format('REVOKE {admin_group} FROM %I;', r.rolname) FROM pg_roles r WHERE r.rolname IN ({roles}) AND pg_has_role(r.rolname, '{admin_group}', 'member') \\gexec
    SELECT format('ALTER ROLE %I NOCREATEROLE NOCREATEDB NOINHERIT;', rolname) FROM pg_roles WHERE rolname IN ({roles}) \\gexec
    \\echo == extensions created as {admin} inside a GRANT/REVOKE owner-role bracket (module roles never need superuser)
{ext_sql}
    \\echo == databases after (no "=Tc/" or "=c/" entry means PUBLIC has no CONNECT)
    SELECT datname, pg_get_userbyid(datdba) AS owner, datacl::text, has_database_privilege('public', datname, 'CONNECT') AS public_can_connect FROM pg_database WHERE datname IN ({dbs}) ORDER BY 1;
    \\echo == module roles after
    SELECT rolname, rolsuper, rolcreaterole, rolcreatedb, pg_has_role(rolname, '{admin_group}', 'member') AS {admin_group} FROM pg_roles WHERE rolname IN ({roles}) ORDER BY 1;
---
apiVersion: batch/v1
kind: Job
metadata:
  name: {name}
  namespace: platform
spec:
  backoffLimit: 0
  ttlSecondsAfterFinished: 3600
  template:
    metadata:
      labels: {{app.kubernetes.io/name: {name}}}
    spec:
      restartPolicy: Never
      automountServiceAccountToken: false
      securityContext:
        runAsNonRoot: true
        runAsUser: 70
        runAsGroup: 70
        seccompProfile: {{type: RuntimeDefault}}
      containers:
{pg_container}{my_container}      volumes:
        - name: sql
          configMap: {{name: {name}}}
        - name: tmp
          emptyDir: {{sizeLimit: 16Mi}}{ca_volume}
"""
if (
    not rows
):  # akaunting only: no Postgres database, no psql container, no hardening SQL
    yaml = re.sub(r"  harden\.sql: \|\n(?:    .*\n|\n)*", "", yaml)
migrate_home = os.path.realpath(
    os.environ.get("MIGRATE_HOME", os.path.expanduser("~/axle-migrate"))
)
if a.out:
    abs_out = os.path.abspath(a.out)
    if os.path.lexists(abs_out) and os.path.islink(abs_out):
        sys.exit("output path must not be a symlink")
    parent = os.path.dirname(abs_out) or os.curdir
    if not os.path.isdir(parent):
        sys.exit("output parent directory does not exist")
    out_real = os.path.join(os.path.realpath(parent), os.path.basename(abs_out))
    if os.path.lexists(out_real) and os.path.islink(out_real):
        sys.exit("output path must not be a symlink")
else:
    out_real = os.path.join(migrate_home, slug, f"sql-prepare-{slug}.yaml")
    out_real = os.path.realpath(out_real)
    if out_real != migrate_home and not out_real.startswith(migrate_home + os.sep):
        sys.exit("output path must stay inside the migration folder")
    os.makedirs(os.path.dirname(out_real), exist_ok=True)
if os.path.isdir(out_real):
    sys.exit("output path must be a file")
with open(out_real, "w") as f:
    f.write(yaml)
out = out_real
print(
    out,
    "| provider:",
    a.provider,
    "| databases:",
    [d for d, _, _ in rows] + ([f"akaunting_{su} (mysql)"] if mysql_db else []),
    "| extensions:",
    {d: e for d, _, e in rows if e},
)
