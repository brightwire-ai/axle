"""gen-sql-prepare.py renders the hardening Job for Cloud SQL (gcp) and Flexible Server (azure, plan unit A5)."""

import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import yaml

TOOLS = Path(__file__).parents[1]
GEN = TOOLS / "gen-sql-prepare.py"
CA = TOOLS.parents[1] / "terraform/azure/modules/postgres/files/ca-bundle.pem"


class GenSqlPrepare(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.env = {k: v for k, v in os.environ.items() if not k.startswith("AXLE_")}
        self.env["MIGRATE_HOME"] = str(self.tmp)

    def render(self, *args, ok=True):
        out = self.tmp / "out.yaml"
        r = subprocess.run(
            [
                sys.executable,
                str(GEN),
                "alpha-one",
                "twenty,planka,rag-api",
                "--out",
                str(out),
                *args,
            ],
            env=self.env,
            capture_output=True,
            text=True,
        )
        if not ok:
            return r
        self.assertEqual(r.returncode, 0, r.stderr)
        docs = [d for d in yaml.safe_load_all(out.read_text()) if d]
        by = {(d["kind"], d["metadata"]["name"]): d for d in docs}
        sql = by[("ConfigMap", "sql-prepare-alpha-one")]["data"]["harden.sql"]
        job = by[("Job", "sql-prepare-alpha-one")]["spec"]["template"]["spec"]
        env = {e["name"]: e.get("value") for e in job["containers"][0]["env"]}
        return by, sql, job, env

    def test_azure_runs_as_the_flexible_server_admin_with_verified_tls(self):
        by, sql, job, env = self.render(
            "--provider",
            "azure",
            "--host",
            "psql-ax1-platform-0a1b2c3d.postgres.database.azure.com",
            "--admin",
            "axleadmin",
            "--ca-file",
            str(CA),
        )
        self.assertNotIn("cloudsqlsuperuser", sql)
        self.assertNotIn(
            "postgres;",
            sql.replace("\\connect postgres", ""),
            "no statement names the Cloud SQL postgres user",
        )
        self.assertEqual(env["PGUSER"], "axleadmin")
        self.assertEqual(
            env["PGHOST"], "psql-ax1-platform-0a1b2c3d.postgres.database.azure.com"
        )
        self.assertEqual(env["PGSSLMODE"], "verify-full")
        self.assertEqual(env["PGSSLROOTCERT"], "/etc/axle/db-ca/ca.crt")
        # The CA bundle travels in its own ConfigMap, mounted where PGSSLROOTCERT points.
        ca = by[("ConfigMap", "sql-prepare-alpha-one-ca")]["data"]["ca.crt"]
        self.assertEqual(ca.count("-----BEGIN CERTIFICATE-----"), 2)
        self.assertIn(
            {"name": "db-ca", "mountPath": "/etc/axle/db-ca", "readOnly": True},
            job["containers"][0]["volumeMounts"],
        )
        self.assertIn(
            {"name": "db-ca", "configMap": {"name": "sql-prepare-alpha-one-ca"}},
            job["volumes"],
        )
        # Administrator password from the platform vault under its Key Vault name.
        es = by[("ExternalSecret", "sql-prepare-alpha-one-postgres")]
        self.assertEqual(
            es["spec"]["data"][0]["remoteRef"]["key"],
            "platform--postgres--ADMIN-PASSWORD",
        )
        # Same hardening bracket as on Cloud SQL, with the administrator in place of postgres.
        for line in [
            "REVOKE CONNECT ON DATABASE %I FROM PUBLIC;",
            "GRANT %I TO axleadmin;",
            "ALTER DATABASE %I OWNER TO %I;",
            "REVOKE %I FROM axleadmin;",
            "ALTER ROLE %I NOCREATEROLE NOCREATEDB NOINHERIT;",
            "REVOKE azure_pg_admin FROM %I;",
        ]:
            self.assertIn(line, sql)
        order = [
            sql.index(s)
            for s in [
                "GRANT twenty_alpha_one TO axleadmin;",
                "\\connect twenty_alpha_one",
                'CREATE EXTENSION IF NOT EXISTS "postgres_fdw";',
                "REVOKE twenty_alpha_one FROM axleadmin;",
            ]
        ]
        self.assertEqual(
            order, sorted(order), "extensions inside the owner-role bracket"
        )
        self.assertIn("GRANT rag_alpha_one TO axleadmin;", sql)
        # Azure: every database hands its public schema to the owner role inside the bracket (U17), planka included.
        self.assertIn(
            "GRANT planka_alpha_one TO axleadmin;\n\\connect planka_alpha_one\nALTER SCHEMA public OWNER TO planka_alpha_one;\n",
            sql,
        )
        self.assertIn("ALTER SCHEMA public OWNER TO rag_alpha_one;\n", sql)
        self.assertLess(
            sql.index("REVOKE %I FROM axleadmin;"),
            sql.index("GRANT twenty_alpha_one TO axleadmin;"),
            "hardening first",
        )

    def test_azure_defaults_from_environment_and_refusals(self):
        self.env.update(
            AXLE_CLOUD_PROVIDER="azure",
            AXLE_PG_HOST="db.example.test",
            AXLE_DB_CA=str(CA),
        )
        _, _, _, env = self.render()
        self.assertEqual(
            (env["PGHOST"], env["PGUSER"], env["PGSSLMODE"]),
            ("db.example.test", "axleadmin", "verify-full"),
        )
        del self.env["AXLE_DB_CA"]
        r = self.render(ok=False)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("--ca-file", r.stderr)
        r = self.render("--ca-file", str(CA), "--admin", "Bad-Admin", ok=False)
        self.assertNotEqual(r.returncode, 0)

    def test_gcp_keeps_the_cloud_sql_rendering(self):
        by, sql, job, env = self.render("--host", "10.0.0.5")
        self.assertIn("REVOKE cloudsqlsuperuser FROM %I;", sql)
        self.assertIn("GRANT twenty_alpha_one TO postgres;", sql)
        self.assertNotIn("azure_pg_admin", sql)
        self.assertEqual((env["PGUSER"], env["PGSSLMODE"]), ("postgres", "require"))
        self.assertNotIn("PGSSLROOTCERT", env)
        self.assertNotIn(("ConfigMap", "sql-prepare-alpha-one-ca"), by)
        self.assertEqual(
            by[("ExternalSecret", "sql-prepare-alpha-one-postgres")]["spec"]["data"][0][
                "remoteRef"
            ]["key"],
            "platform--sql--POSTGRES_PASSWORD",
        )

    def test_rejects_an_invalid_slug(self):
        for i, slug in enumerate(
            ("../escape", "Alpha", "-lead", "has_under", "a" * 64, "a/b", "")
        ):
            with self.subTest(slug=slug):
                out = self.tmp / f"bad-{i}.yaml"
                proc = subprocess.run(
                    [
                        sys.executable,
                        str(GEN),
                        slug,
                        "planka",
                        "--host",
                        "10.0.0.5",
                        "--out",
                        str(out),
                    ],
                    env=self.env,
                    capture_output=True,
                    text=True,
                )
                self.assertNotEqual(proc.returncode, 0, slug)
                self.assertFalse(out.exists(), slug)

    def test_default_output_stays_inside_the_migration_folder(self):
        home = self.tmp / "migrate-home"
        home.mkdir()
        self.env["MIGRATE_HOME"] = str(home)
        proc = subprocess.run(
            [
                sys.executable,
                str(GEN),
                "alpha-one",
                "planka",
                "--host",
                "10.0.0.5",
            ],
            env=self.env,
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertTrue((home / "alpha-one" / "sql-prepare-alpha-one.yaml").is_file())

    def test_explicit_out_path_is_honored_outside_the_migration_folder(self):
        home = self.tmp / "migrate-home"
        home.mkdir()
        self.env["MIGRATE_HOME"] = str(home)
        outside = self.tmp / "outside.yaml"
        proc = subprocess.run(
            [
                sys.executable,
                str(GEN),
                "alpha-one",
                "planka",
                "--host",
                "10.0.0.5",
                "--out",
                str(outside),
            ],
            env=self.env,
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertTrue(outside.is_file())

    def test_explicit_out_refuses_a_symlink_or_missing_parent(self):
        home = self.tmp / "migrate-home"
        home.mkdir()
        self.env["MIGRATE_HOME"] = str(home)
        target = self.tmp / "real.yaml"
        target.write_text("keep\n")
        link = self.tmp / "link.yaml"
        link.symlink_to(target)
        proc = subprocess.run(
            [
                sys.executable,
                str(GEN),
                "alpha-one",
                "planka",
                "--host",
                "10.0.0.5",
                "--out",
                str(link),
            ],
            env=self.env,
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(proc.returncode, 0)
        self.assertEqual(target.read_text(), "keep\n")
        missing_parent = self.tmp / "no-such-dir" / "out.yaml"
        proc = subprocess.run(
            [
                sys.executable,
                str(GEN),
                "alpha-one",
                "planka",
                "--host",
                "10.0.0.5",
                "--out",
                str(missing_parent),
            ],
            env=self.env,
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(proc.returncode, 0)
        self.assertFalse(missing_parent.exists())


class GenSqlPreparePlatform(unittest.TestCase):
    """--platform (plan unit A9): roles and grants of the Terraform-created platform databases on Flexible Server."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.env = {k: v for k, v in os.environ.items() if not k.startswith("AXLE_")}
        self.env["MIGRATE_HOME"] = str(self.tmp)

    def run_gen(self, *args):
        out = self.tmp / "out.yaml"
        r = subprocess.run(
            [sys.executable, str(GEN), *args, "--out", str(out)],
            env=self.env,
            capture_output=True,
            text=True,
        )
        return r, out

    def test_platform_creates_the_roles_from_vault_passwords_and_hardens(self):
        r, out = self.run_gen(
            "--platform",
            "--provider",
            "azure",
            "--host",
            "psql-ax1-platform-0a1b2c3d.postgres.database.azure.com",
            "--ca-file",
            str(CA),
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        docs = [d for d in yaml.safe_load_all(out.read_text()) if d]
        by = {(d["kind"], d["metadata"]["name"]): d for d in docs}
        es = by[("ExternalSecret", "sql-prepare-platform-postgres")]["spec"]["data"]
        self.assertEqual(
            {d["secretKey"]: d["remoteRef"]["key"] for d in es},
            {
                "PGPASSWORD": "platform--postgres--ADMIN-PASSWORD",
                "KEYCLOAK_DB_PASSWORD": "platform--keycloak--DB-PASSWORD",
                "LITELLM_DB_PASSWORD": "platform--llm-proxy--DB-PASSWORD",
                "CONTROL_API_DB_PASSWORD": "platform--control-api--DB-PASSWORD",
                "PLANKA_HUB_DB_PASSWORD": "platform--hub-boards--PLANKA-DB-PASSWORD",
            },
        )
        job = by[("Job", "sql-prepare-platform")]["spec"]["template"]["spec"]
        env = {e["name"]: e for e in job["containers"][0]["env"]}
        self.assertEqual(
            (
                env["PGUSER"]["value"],
                env["PGSSLMODE"]["value"],
                env["PGSSLROOTCERT"]["value"],
            ),
            ("axleadmin", "verify-full", "/etc/axle/db-ca/ca.crt"),
        )
        for k in (
            "KEYCLOAK_DB_PASSWORD",
            "LITELLM_DB_PASSWORD",
            "CONTROL_API_DB_PASSWORD",
            "PLANKA_HUB_DB_PASSWORD",
        ):
            self.assertEqual(
                env[k]["valueFrom"]["secretKeyRef"],
                {"name": "sql-prepare-platform-postgres", "key": k},
            )
        self.assertIn(("ConfigMap", "sql-prepare-platform-ca"), by)
        sql = by[("ConfigMap", "sql-prepare-platform")]["data"]["harden.sql"]
        # Databases must already exist (Terraform); roles created only when missing; passwords from psql variables.
        self.assertIn("RAISE EXCEPTION 'platform databases missing", sql)
        self.assertIn(
            "SELECT format('CREATE ROLE %I LOGIN', r) FROM (VALUES ('keycloak'), ('litellm'), ('control_api'), ('planka_hub'))",
            sql,
        )
        self.assertIn(
            "WHERE datname IN ('keycloak','litellm','control_api','planka_hub')) <> 4",
            sql,
        )
        for role, var in (
            ("keycloak", "keycloak_db_password"),
            ("litellm", "litellm_db_password"),
            ("control_api", "control_api_db_password"),
            ("planka_hub", "planka_hub_db_password"),
        ):
            self.assertIn(
                f"\\getenv {var} {var.upper()}\n    ALTER ROLE {role} WITH LOGIN PASSWORD :'{var}';".replace(
                    "\n    ", "\n"
                ),
                sql,
            )
        self.assertIn("\\set VERBOSITY terse", sql)
        # The tenant hardening, on the platform databases.
        for line in [
            "REVOKE CONNECT ON DATABASE %I FROM PUBLIC;",
            "GRANT %I TO axleadmin;",
            "REVOKE azure_pg_admin FROM %I;",
            "('keycloak','keycloak'), ('litellm','litellm'), ('control_api','control_api'), ('planka_hub','planka_hub')",
            "ALTER ROLE %I NOCREATEROLE NOCREATEDB NOINHERIT;",
        ]:
            self.assertIn(line, sql)
        order = [
            sql.index(x)
            for x in [
                "RAISE EXCEPTION",
                "CREATE ROLE %I LOGIN",
                "ALTER ROLE planka_hub WITH LOGIN PASSWORD",
                "GRANT %I TO axleadmin;",
                "ALTER DATABASE %I OWNER TO %I;",
                "REVOKE %I FROM axleadmin;",
            ]
        ]
        self.assertEqual(
            order, sorted(order), "check, roles, passwords, then the owner bracket"
        )
        self.assertNotIn("cloudsqlsuperuser", sql)
        self.assertNotIn("PASSWORD '", sql, "no password literal in the SQL")
        self.assertTrue(str(out).endswith("out.yaml"))

    def test_platform_refusals(self):
        for args, msg in (
            (["--platform", "--provider", "gcp", "--host", "10.0.0.5"], "azure only"),
            (
                [
                    "--platform",
                    "alpha",
                    "planka",
                    "--provider",
                    "azure",
                    "--host",
                    "h",
                    "--ca-file",
                    str(CA),
                ],
                "no slug",
            ),
            (
                ["--provider", "azure", "--host", "h", "--ca-file", str(CA)],
                "or --platform",
            ),
        ):
            r, _ = self.run_gen(*args)
            self.assertNotEqual(r.returncode, 0, args)
            self.assertIn(msg, r.stderr, args)

    def test_platform_default_output_path(self):
        self.env["MIGRATE_HOME"] = str(self.tmp / "home")
        r = subprocess.run(
            [
                sys.executable,
                str(GEN),
                "--platform",
                "--provider",
                "azure",
                "--host",
                "h",
                "--ca-file",
                str(CA),
            ],
            env=self.env,
            capture_output=True,
            text=True,
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue(
            (self.tmp / "home/platform/sql-prepare-platform.yaml").is_file()
        )


class GenSqlPrepareRoles(unittest.TestCase):
    """--roles (plan unit A16d): a tenant's login roles from the Terraform-generated tenant vault passwords."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.env = {k: v for k, v in os.environ.items() if not k.startswith("AXLE_")}
        self.env["MIGRATE_HOME"] = str(self.tmp)

    def run_gen(self, modules, *args):
        out = self.tmp / "out.yaml"
        r = subprocess.run(
            [
                sys.executable,
                str(GEN),
                "alpha-one",
                modules,
                "--provider",
                "azure",
                "--roles",
                "--host",
                "psql-ax1-platform-0a1b2c3d.postgres.database.azure.com",
                "--ca-file",
                str(CA),
                "--out",
                str(out),
                *args,
            ],
            env=self.env,
            capture_output=True,
            text=True,
        )
        if r.returncode:
            return r, None
        docs = [d for d in yaml.safe_load_all(out.read_text()) if d]
        return r, {(d["kind"], d["metadata"]["name"]): d for d in docs}

    def test_roles_from_the_callers_secret_then_the_hardening(self):
        r, by = self.run_gen("planka,rag-api,docs")
        self.assertEqual(r.returncode, 0, r.stderr)
        job = by[("Job", "sql-prepare-alpha-one")]["spec"]["template"]["spec"]
        self.assertEqual([c["name"] for c in job["containers"]], ["psql"])
        env = {e["name"]: e for e in job["containers"][0]["env"]}
        for k in ("PLANKA_DB_PASSWORD", "RAG_DB_PASSWORD"):
            self.assertEqual(
                env[k]["valueFrom"]["secretKeyRef"],
                {"name": "sql-prepare-alpha-one-roles", "key": k},
            )
        self.assertEqual(
            env["PGPASSWORD"]["valueFrom"]["secretKeyRef"]["name"],
            "sql-prepare-alpha-one-postgres",
        )
        # Only the administrator password comes through the platform store; tenant passwords never do (PRD T5).
        es = by[("ExternalSecret", "sql-prepare-alpha-one-postgres")]["spec"]
        self.assertEqual(
            es["secretStoreRef"],
            {"kind": "ClusterSecretStore", "name": "axle-platform"},
        )
        self.assertEqual(
            [d["remoteRef"]["key"] for d in es["data"]],
            ["platform--postgres--ADMIN-PASSWORD"],
        )
        sql = by[("ConfigMap", "sql-prepare-alpha-one")]["data"]["harden.sql"]
        self.assertIn(
            "WHERE datname IN ('planka_alpha_one','alpha_one_rag')) <> 2 THEN RAISE EXCEPTION 'tenant databases missing",
            sql,
        )
        self.assertIn(
            "SELECT format('CREATE ROLE %I LOGIN', r) FROM (VALUES ('planka_alpha_one'), ('rag_alpha_one'))",
            sql,
        )
        self.assertIn(
            "\\getenv rag_db_password RAG_DB_PASSWORD\nALTER ROLE rag_alpha_one WITH LOGIN PASSWORD :'rag_db_password';",
            sql,
        )
        order = [
            sql.index(x)
            for x in [
                "RAISE EXCEPTION",
                "CREATE ROLE %I LOGIN",
                "ALTER ROLE rag_alpha_one WITH LOGIN PASSWORD",
                "REVOKE CONNECT ON DATABASE",
                "ALTER DATABASE %I OWNER TO %I;",
                "REVOKE azure_pg_admin FROM %I;",
                "GRANT rag_alpha_one TO axleadmin;",
                'CREATE EXTENSION IF NOT EXISTS "vector";',
            ]
        ]
        self.assertEqual(
            order,
            sorted(order),
            "check, roles, passwords, hardening, then the extension bracket",
        )
        self.assertNotIn("PASSWORD '", sql, "no password literal in the SQL")
        self.assertNotIn("mysql.sh", by[("ConfigMap", "sql-prepare-alpha-one")]["data"])
        self.assertIn(
            "Secret sql-prepare-alpha-one-roles carries them",
            (self.tmp / "out.yaml").read_text(),
        )

    def test_akaunting_adds_the_mysql_user_container(self):
        r, by = self.run_gen(
            "planka,akaunting",
            "--mysql-host",
            "mysql-ax1-0a1b2c3d.mysql.database.azure.com",
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        job = by[("Job", "sql-prepare-alpha-one")]["spec"]["template"]["spec"]
        self.assertEqual([c["name"] for c in job["containers"]], ["psql", "mysql"])
        my = job["containers"][1]
        self.assertRegex(
            my["image"], r"^docker\.io/library/mysql:8\.4@sha256:[0-9a-f]{64}$"
        )
        env = {e["name"]: e for e in my["env"]}
        self.assertEqual(
            env["MYSQL_HOST"]["value"], "mysql-ax1-0a1b2c3d.mysql.database.azure.com"
        )
        self.assertEqual(
            env["AKAUNTING_DB_PASSWORD"]["valueFrom"]["secretKeyRef"],
            {"name": "sql-prepare-alpha-one-roles", "key": "AKAUNTING_DB_PASSWORD"},
        )
        self.assertEqual(
            env["MYSQL_ADMIN_PASSWORD"]["valueFrom"]["secretKeyRef"]["key"],
            "MYSQL_ADMIN_PASSWORD",
        )
        self.assertTrue(my["securityContext"]["readOnlyRootFilesystem"])
        es = by[("ExternalSecret", "sql-prepare-alpha-one-postgres")]["spec"]["data"]
        self.assertIn(
            {
                "secretKey": "MYSQL_ADMIN_PASSWORD",
                "remoteRef": {"key": "platform--mysql--ADMIN-PASSWORD"},
            },
            es,
        )
        script = by[("ConfigMap", "sql-prepare-alpha-one")]["data"]["mysql.sh"]
        self.assertIn("ssl-mode=VERIFY_IDENTITY", script)
        self.assertIn("SELECT @@require_secure_transport", script)
        self.assertIn(
            "CREATE USER IF NOT EXISTS '%s'@'%%' IDENTIFIED BY '%s' REQUIRE SSL;",
            script,
        )
        self.assertIn("GRANT ALL PRIVILEGES ON \\`%s\\`.* TO '%s'@'%%';", script)
        self.assertIn('"$AKAUNTING_DB_PASSWORD"', script)
        self.assertNotIn("MYSQL_PWD", script)
        # The script is valid shell.
        sh = self.tmp / "mysql.sh"
        sh.write_text(script)
        self.assertEqual(subprocess.run(["bash", "-n", str(sh)]).returncode, 0)

    def test_akaunting_only_has_no_psql_container(self):
        r, by = self.run_gen("akaunting,docs", "--mysql-host", "mysql.example.test")
        self.assertEqual(r.returncode, 0, r.stderr)
        job = by[("Job", "sql-prepare-alpha-one")]["spec"]["template"]["spec"]
        self.assertEqual([c["name"] for c in job["containers"]], ["mysql"])
        self.assertEqual(
            list(by[("ConfigMap", "sql-prepare-alpha-one")]["data"]), ["mysql.sh"]
        )

    def test_roles_refusals(self):
        for args, msg in (
            (["planka", "--mysql-host", "h"], None),
            (["docs"], "has a database"),
            (["akaunting"], "--mysql-host"),
            (["akaunting", "--mysql-host", "bad host;"], "not a host name"),
        ):
            r, _ = self.run_gen(*args)
            if msg is None:
                self.assertEqual(r.returncode, 0, r.stderr)
                continue
            self.assertNotEqual(r.returncode, 0, args)
            self.assertIn(msg, r.stderr, args)
        out = self.tmp / "x.yaml"
        for args, msg in (
            (["alpha", "planka", "--roles", "--host", "10.0.0.5"], "azure only"),
            (
                [
                    "--platform",
                    "--roles",
                    "--provider",
                    "azure",
                    "--host",
                    "h",
                    "--ca-file",
                    str(CA),
                ],
                "for a tenant",
            ),
            (
                [
                    "abcdefghij-klmnopqrstuv",
                    "akaunting",
                    "--provider",
                    "azure",
                    "--roles",
                    "--host",
                    "h",
                    "--ca-file",
                    str(CA),
                    "--mysql-host",
                    "mysql.example.test",
                ],
                "32-character",
            ),
        ):
            r = subprocess.run(
                [sys.executable, str(GEN), *args, "--out", str(out)],
                env=self.env,
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(r.returncode, 0, args)
            self.assertIn(msg, r.stderr, args)


class SanitizeDump(unittest.TestCase):
    def test_flexible_server_grants_are_stripped(self):
        import gzip

        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, True)
        src, dst = tmp / "in.sql.gz", tmp / "out.sql.gz"
        with gzip.open(src, "wt") as f:
            f.write(
                "CREATE TABLE public.t (id int);\nGRANT ALL ON SCHEMA public TO azure_pg_admin;\n"
                "GRANT ALL ON SCHEMA public TO cloudsqlsuperuser;\nREVOKE USAGE ON SCHEMA public FROM PUBLIC;\n"
                "COPY public.t (id) FROM stdin;\n1\n\\.\n"
            )
        r = subprocess.run(
            [
                sys.executable,
                str(TOOLS / "lib/sanitize-dump.py"),
                "--in",
                str(src),
                "--out",
                str(dst),
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        out = gzip.open(dst, "rt").read()
        self.assertNotIn("azure_pg_admin", out)
        self.assertNotIn("cloudsqlsuperuser", out)
        self.assertIn("CREATE TABLE public.t", out)
        self.assertIn("COPY public.t (id) FROM stdin;\n1\n", out)


if __name__ == "__main__":
    unittest.main()
