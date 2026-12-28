# Runbook: Cloud SQL database hardening (REVOKE CONNECT FROM PUBLIC, owners, cloudsqlsuperuser)

Follow-up from the Phase 3 hub bootstrap (plan 4.3: per-service databases
and roles). Cloud SQL Postgres creates databases with `CONNECT` granted to
`PUBLIC` and gives every built-in user created through the API the
`cloudsqlsuperuser` role. This runbook runs a one-off Job in the `platform`
namespace that, as the Cloud SQL `postgres` user over TLS:

1. `REVOKE CONNECT ON DATABASE <db> FROM PUBLIC` for every service database
   that exists (`keycloak`, `litellm`, `mattermost`, `control_api`);
2. makes each service user the owner of its database;
3. `REVOKE cloudsqlsuperuser FROM <user>` and `NOCREATEROLE NOCREATEDB` for the
   service users (API-created users get both attributes);
4. prints the resulting ACLs and role memberships for the record.

No secret value appears anywhere: the `postgres` password is set with
`gcloud sql users set-password` from a 0600 temp file that is deleted, stored
only in Secret Manager `platform--sql--POSTGRES_PASSWORD`, and reaches the
Job through an `ExternalSecret` on the platform ClusterSecretStore. The Job
mounts no ServiceAccount token, runs a digest-pinned `postgres` client image
as non-root with a read-only root filesystem, and is deleted together with
its Secret afterwards. Egress to the instance's private IP on 5432 is the
platform namespace's `extraCidrs` rule (axle-platform).

```bash
export CLOUDSDK_CONFIG=$HOME/.config/gcloud-axle KUBECONFIG=$HOME/.kube/axle-config
umask 077; T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
openssl rand -base64 48 | tr -dc 'A-Za-z0-9' | head -c 40 > "$T/pg"
gcloud secrets create platform--sql--POSTGRES_PASSWORD --replication-policy=automatic --data-file="$T/pg" \
  --labels=axle-managed-by=bootstrap,axle-prefix=platform   # or `versions add` on rotation
gcloud sql users set-password postgres --instance axle-pg --password "$(cat "$T/pg")"
```

`sql-hardening.yaml` (apply, wait, read logs, delete):

```yaml
apiVersion: external-secrets.io/v1
kind: ExternalSecret
metadata:
  name: sql-hardening-postgres
  namespace: platform
spec:
  refreshInterval: 1h
  secretStoreRef: {kind: ClusterSecretStore, name: axle-platform}
  target: {name: sql-hardening-postgres, creationPolicy: Owner, deletionPolicy: Delete}
  data:
    - secretKey: PGPASSWORD
      remoteRef: {key: platform--sql--POSTGRES_PASSWORD}
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: sql-hardening
  namespace: platform
data:
  harden.sql: |
    \set ON_ERROR_STOP on
    \echo == databases before
    SELECT datname, pg_get_userbyid(datdba) AS owner, datacl::text FROM pg_database WHERE datname NOT IN ('template0','template1','cloudsqladmin') ORDER BY 1;
    \echo == revoke connect from public / set owners (existing databases only)
    SELECT format('REVOKE CONNECT ON DATABASE %I FROM PUBLIC;', datname) FROM pg_database WHERE datname IN ('keycloak','litellm','mattermost','control_api') \gexec
    SELECT format('GRANT %I TO postgres;', rolname) FROM pg_roles WHERE rolname IN ('keycloak','litellm','mattermost') \gexec
    SELECT format('ALTER DATABASE %I OWNER TO %I;', d.datname, d.datname) FROM pg_database d JOIN pg_roles r ON r.rolname = d.datname WHERE d.datname IN ('keycloak','litellm','mattermost') \gexec
    SELECT format('REVOKE %I FROM postgres;', rolname) FROM pg_roles WHERE rolname IN ('keycloak','litellm','mattermost') \gexec
    \echo == drop cloudsqlsuperuser and the CREATEROLE/CREATEDB attributes from service users
    SELECT format('REVOKE cloudsqlsuperuser FROM %I;', r.rolname) FROM pg_roles r WHERE r.rolname IN ('keycloak','litellm','mattermost') AND pg_has_role(r.rolname, 'cloudsqlsuperuser', 'member') \gexec
    SELECT format('ALTER ROLE %I NOCREATEROLE NOCREATEDB NOINHERIT;', rolname) FROM pg_roles WHERE rolname IN ('keycloak','litellm','mattermost') \gexec
    \echo == databases after (no "=Tc/" or "=c/" entry means PUBLIC has no CONNECT)
    SELECT datname, pg_get_userbyid(datdba) AS owner, datacl::text, has_database_privilege('public', datname, 'CONNECT') AS public_can_connect FROM pg_database WHERE datname NOT IN ('template0','template1','cloudsqladmin') ORDER BY 1;
    \echo == service roles after
    SELECT rolname, rolsuper, rolcreaterole, rolcreatedb, pg_has_role(rolname, 'cloudsqlsuperuser', 'member') AS cloudsqlsuperuser FROM pg_roles WHERE rolname IN ('postgres','keycloak','litellm','mattermost') ORDER BY 1;
---
apiVersion: batch/v1
kind: Job
metadata:
  name: sql-hardening
  namespace: platform
spec:
  backoffLimit: 0
  ttlSecondsAfterFinished: 3600
  template:
    metadata:
      labels: {app.kubernetes.io/name: sql-hardening}
    spec:
      restartPolicy: Never
      automountServiceAccountToken: false
      securityContext:
        runAsNonRoot: true
        runAsUser: 70
        runAsGroup: 70
        seccompProfile: {type: RuntimeDefault}
      containers:
        - name: psql
          image: docker.io/library/postgres:16-alpine@sha256:3c5c8892d184f738f4fe282d14ddaa613a38f00f4189d2d94725ebe6f2909ddb
          command: [psql, -v, ON_ERROR_STOP=1, -f, /sql/harden.sql]
          env:
            - {name: PGHOST, value: "10.117.48.2"}
            - {name: PGPORT, value: "5432"}
            - {name: PGUSER, value: postgres}
            - {name: PGDATABASE, value: postgres}
            - {name: PGSSLMODE, value: require}
            - {name: PGCONNECT_TIMEOUT, value: "10"}
            - {name: HOME, value: /tmp}
            - name: PGPASSWORD
              valueFrom: {secretKeyRef: {name: sql-hardening-postgres, key: PGPASSWORD}}
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities: {drop: [ALL]}
          resources:
            requests: {cpu: 50m, memory: 64Mi}
            limits: {cpu: 250m, memory: 128Mi}
          volumeMounts:
            - {name: sql, mountPath: /sql, readOnly: true}
            - {name: tmp, mountPath: /tmp}
      volumes:
        - name: sql
          configMap: {name: sql-hardening}
        - name: tmp
          emptyDir: {sizeLimit: 16Mi}
```

```bash
kubectl apply -f sql-hardening.yaml
kubectl -n platform wait --for=condition=Ready externalsecret/sql-hardening-postgres --timeout=120s
kubectl -n platform wait --for=condition=complete job/sql-hardening --timeout=300s
kubectl -n platform logs job/sql-hardening
kubectl delete -f sql-hardening.yaml   # removes the Job, ConfigMap, ExternalSecret and (deletionPolicy Delete) the Secret
```

Notes:

- `ALTER DATABASE ... OWNER TO` requires the executing role to be a member of
  the new owner; the script grants and revokes that membership around the
  change. `postgres` on Cloud SQL is `cloudsqlsuperuser`, not a real
  superuser, which is why the `GRANT`/`REVOKE` dance is needed.
- New service users created through `gcloud sql users create` get
  `cloudsqlsuperuser` again; re-run this Job after adding one.
- Extensions a module needs (`module-authoring.md` 5: Twenty `uuid-ossp`,
  `pg_trgm`, `vector`, `postgres_fdw`, `unaccent`; rag-api `vector`) are created in the
  same Job as `postgres`, but **after the hardening only inside an owner-role
  bracket**: once PUBLIC has lost CONNECT and the module role owns the
  database, `postgres` (cloudsqlsuperuser, not a superuser) can `\connect`
  only as a member of the owner, so run `GRANT <role> TO postgres;`,
  `\connect <db>`, `CREATE EXTENSION IF NOT EXISTS ...;`, `\connect postgres`,
  `REVOKE <role> FROM postgres;`. A plain `\connect` after the REVOKE fails with
  `permission denied for database` (seen on the wave-2 tenants, 2026-09-21).
  `tools/migrate/gen-sql-prepare.py <slug> <module,...>` renders this Job for a
  migrated tenant's module databases with the bracket in place. The Control
  API provisioning job (plan 4.3) is the long-term owner of database and
  role creation and should create roles with `NOINHERIT` privileges only.
- IAM database users (`control-api@`, `tenant-<slug>@`) are not touched.

## Azure Database for PostgreSQL Flexible Server (plan unit A5)

The same hardening applies on Azure, with three differences in who runs it and how it connects.

- **Administrator, not `postgres`.** Terraform (`terraform/azure/modules/postgres`) creates the server
  with the administrator `axleadmin` (output `postgres_admin_login`) and writes its generated password
  to the platform vault as `platform--postgres--ADMIN-PASSWORD` (output
  `postgres_admin_password_secret_name`; the password is also in Terraform state). The administrator is
  a member of `azure_pg_admin` with `CREATEROLE` and `CREATEDB`, never a superuser, so the
  `GRANT <role> TO axleadmin` / `REVOKE` bracket around `ALTER DATABASE ... OWNER TO` and around
  `CREATE EXTENSION` is required exactly as on Cloud SQL. There is no `postgres` password to reset and
  no `cloudsqlsuperuser`: roles created with `CREATE ROLE` (by
  `tools/migrate/mint-tenant-secrets.sh --provider azure` or the Control API) carry no extra
  membership, and the Job checks that no module role is in `azure_pg_admin`.
- **TLS verified.** `require_secure_transport` is on, and the server certificate names the FQDN
  (Terraform output `postgres_fqdn`) under a public CA. Every client uses `PGSSLMODE=verify-full` with
  `PGSSLROOTCERT` pointing at the CA bundle from Terraform output `postgres_ca_bundle` (DigiCert Global
  Root G2 and Microsoft RSA Root Certificate Authority 2017; `mysql_ca_bundle` for MySQL). The charts
  take the same bundle as `database.sslCa` (modules), `chat.database.sslCa` and `controlApi.db.sslCa`
  (hub); with `cloud.provider: azure` they default to `verify-full` and refuse to render without it.
- **Extensions are allow-listed on the server.** `CREATE EXTENSION` works only for names in the
  `azure.extensions` server parameter. Terraform sets `VECTOR, PG_TRGM, UUID-OSSP, POSTGRES_FDW,
  UNACCENT, PGCRYPTO` (everything the modules create); add a name there first, then run the Job.

Egress from the `platform` namespace to the delegated Postgres subnet (Terraform output
`postgres_subnet_cidr`, port 5432) is an `axle-platform` `platformNetwork.egress.extraCidrs` entry, as
the Cloud SQL private IP is on GCP. Tenant namespaces get theirs from the spoke's
`network.database.cidrs`.

Render and run the Job for a tenant's module databases:

```bash
terraform -chdir=<fleet env dir> output -raw postgres_ca_bundle > "$T/ca.pem"
tools/migrate/gen-sql-prepare.py <slug> planka,twenty,rag-api --provider azure \
  --host "$(terraform -chdir=<fleet env dir> output -raw postgres_fqdn)" \
  --admin "$(terraform -chdir=<fleet env dir> output -raw postgres_admin_login)" --ca-file "$T/ca.pem"
kubectl apply -f ~/axle-migrate/<slug>/sql-prepare-<slug>.yaml
kubectl -n platform wait --for=condition=Ready externalsecret/sql-prepare-<slug>-postgres --timeout=120s
kubectl -n platform wait --for=condition=complete job/sql-prepare-<slug> --timeout=300s
kubectl -n platform logs job/sql-prepare-<slug>
kubectl delete -f ~/axle-migrate/<slug>/sql-prepare-<slug>.yaml
```

The rendered file holds the ExternalSecret (`platform--postgres--ADMIN-PASSWORD` through the
`axle-platform` ClusterSecretStore, which reads the platform vault on Azure), a ConfigMap with the CA
bundle, the `harden.sql` ConfigMap and the Job (`PGUSER=axleadmin`, `PGSSLMODE=verify-full`,
`PGSSLROOTCERT=/etc/axle/db-ca/ca.crt`). The platform service databases (`keycloak`, `litellm`,
`mattermost`, `control_api`) are hardened with the same statements: take the YAML above, replace
`postgres` with the administrator in the `GRANT`/`REVOKE` lines, drop the `cloudsqlsuperuser` lines
and use the Azure connection settings.

MySQL (Books): Terraform sets `require_secure_transport = ON`; `mint-tenant-secrets.sh --provider
azure` creates `'akaunting_<slug>'@'%' REQUIRE SSL` with privileges on its own database only and stops
if the server parameter is off. The akaunting chart verifies the server certificate on Azure
(`database.sslVerifyServerCert` follows the provider) with `database.sslCa` = `mysql_ca_bundle`.
