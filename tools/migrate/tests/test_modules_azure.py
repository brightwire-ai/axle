"""export-modules.sh --source axle and import-modules.sh --provider azure (plan unit A12) against stubs."""

import gzip
import hashlib
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import yaml

sys.path.insert(0, str(Path(__file__).parent))
from migrate_stubs import Harness, write_yaml  # noqa: E402


class ExportModulesAxleSource(unittest.TestCase):
    def setUp(self):
        h = self.h = Harness(self)
        write_yaml(
            h.source_fleet / "spokes/alpha/modules.yaml",
            {
                "modules": [
                    {"name": "planka", "enabled": True},
                    {"name": "rag-api", "values": {"database": {"name": "alpha_rag"}}},
                    {"name": "akaunting"},
                    {"name": "open-webui", "enabled": False},
                    {"name": "site"},
                ]
            },
        )
        write_yaml(
            h.source_fleet / "spokes/alpha/values.yaml",
            {"sidecar": {"backupBucket": "src-proj-alpha-backups"}},
        )
        write_yaml(
            h.source_fleet / "spokes/alpha/pulse-values.yaml",
            {"pulse": {"config": {"docsBucket": "src-proj-alpha-docs"}}},
        )
        write_yaml(
            h.fleet / "spokes/alpha/values.yaml",
            {"sidecar": {"backupBucket": "az://stax1/alpha-backups"}},
        )
        write_yaml(
            h.fleet / "spokes/alpha/pulse-values.yaml",
            {"pulse": {"config": {"docsBucket": "az://stax1/alpha-docs"}}},
        )
        for c in ("alpha-backups", "alpha-docs"):
            h.blob("stax1", c).mkdir(parents=True)
        bk = h.gcs("src-proj-alpha-backups", "alpha/modules/planka")
        bk.mkdir(parents=True)
        (bk / "pre-upgrade-20261020T000000Z.sql.gz").write_bytes(
            gzip.compress(b"CREATE TABLE public.old (id int);\n")
        )
        (bk / "pre-upgrade-20261022T000000Z.sql.gz").write_bytes(
            gzip.compress(b"CREATE TABLE public.boards (id int);\n")
        )
        docs = h.gcs("src-proj-alpha-docs", "documents/wiki")
        docs.mkdir(parents=True)
        (docs / "home.md").write_text("# home")
        (h.gcs("src-proj-alpha-docs") / "site.json").write_text("{}")
        ns = "spoke-alpha"
        h.add_pod(
            "source",
            ns,
            name="planka-0",
            labels={"axle.dev/module": "planka"},
            containers=["planka"],
            env={"DATABASE_URL": "postgres://x"},
        )
        h.add_pod(
            "source",
            ns,
            name="module-planka-backup-x",
            labels={"axle.dev/module": "planka", "axle.dev/module-hook": "true"},
            tools=["pg_dump"],
            env={"PGHOST": "db"},
        )
        h.add_pod(
            "source",
            ns,
            name="rag-api-0",
            labels={"axle.dev/module": "rag-api"},
            containers=["rag-api"],
            tools=["pg_dump"],
            env={"PGHOST": "db"},
        )
        h.add_pod(
            "source",
            ns,
            name="akaunting-0",
            labels={"axle.dev/module": "akaunting"},
            containers=["akaunting"],
            tools=["mysqldump"],
            env={
                "DB_HOST": "mysql",
                "DB_DATABASE": "akaunting_alpha",
                "DB_USERNAME": "akaunting_alpha",
                "DB_PASSWORD": "pw",
            },
        )
        kroot = h.tmp / "pods/keycloak"
        kroot.mkdir(parents=True)
        h.add_pod(
            "source",
            "platform",
            name="keycloak-0",
            labels={"app.kubernetes.io/name": "keycloak"},
            tools=["kcadm"],
            root=str(kroot),
            rewrite={"/opt/keycloak/bin/kcadm.sh": "kcadm"},
            env={
                "KC_BOOTSTRAP_ADMIN_USERNAME": "admin",
                "KC_BOOTSTRAP_ADMIN_PASSWORD": "pw",
            },
        )

    def test_dumps_buckets_realm(self):
        h = self.h
        r = h.run(
            "export-modules.sh",
            "alpha",
            "--source",
            "axle",
            "--execute",
            "--buckets",
            "--realm",
            "--domain-map",
            ".src.example=.tgt.example",
        )
        self.assertEqual(r.returncode, 0, r.stderr[-5000:])
        out = h.tmp / "migrate/alpha/modules/20261023T120000Z"
        # planka: no source pod with pg_dump outside the hook -> the newest module backup object
        self.assertEqual(
            gzip.decompress((out / "planka.sql.gz").read_bytes()),
            b"CREATE TABLE public.boards (id int);\n",
        )
        self.assertEqual(
            (out / "planka.source-object").read_text().strip(),
            "gs://src-proj-alpha-backups/alpha/modules/planka/pre-upgrade-20261022T000000Z.sql.gz",
        )
        # rag-api: pg_dump over exec with the pod's libpq env; akaunting: mysqldump with MYSQL_PWD
        self.assertIn(
            b"CREATE TABLE public.items",
            gzip.decompress((out / "rag.sql.gz").read_bytes()),
        )
        self.assertIn(
            b"et1_migrations", gzip.decompress((out / "akaunting.sql.gz").read_bytes())
        )
        self.assertFalse((out / "open-webui.sql.gz").exists())
        for mod, dump in (
            ("rag-api", "rag"),
            ("planka", "planka"),
            ("akaunting", "akaunting"),
        ):
            b = h.blob(
                "stax1",
                "alpha-backups",
                f"alpha/modules/{mod}/source-20261023T120000Z.sql.gz",
            )
            self.assertEqual(b.read_bytes(), (out / f"{dump}.sql.gz").read_bytes())
            self.assertTrue(
                h.blob(
                    "stax1",
                    "alpha-backups",
                    f"alpha/modules/{mod}/source-20261023T120000Z.sql.gz.sha256",
                )
                .read_text()
                .startswith((out / f"{dump}.sql.gz.sha256").read_text().strip())
            )
        calls = h.calls()
        self.assertIn("pg_dump dsn=env host=db", calls)
        self.assertNotIn("exec module-planka-backup-x", calls)
        self.assertIn("mysqldump pw=set", calls)
        # buckets: staged with the source profile, azcopy sync --put-md5, names + MD5 compared
        self.assertTrue(
            h.blob("stax1", "alpha-docs", "documents/wiki/home.md").is_file()
        )
        rep = json.loads((out / "buckets/docs/verify.json").read_text())
        self.assertTrue(rep["ok"], rep)
        self.assertEqual(rep["localFiles"], 2)
        self.assertIn("gcloud cfg=gcloud-source storage rsync", calls)
        self.assertIn("azcopy sync", calls)
        self.assertIn("put-md5=True", calls)
        self.assertNotIn("gcloud cfg=gcloud-axle", calls)
        self.assertNotIn("ctx=target", calls)
        # realm -> tenantRealms[] entry
        entry = yaml.safe_load((out / "realm-values.yaml").read_text())[0]
        self.assertEqual(entry["slug"], "alpha")
        self.assertEqual([c["clientId"] for c in entry["clients"]], ["planka", "pulse"])
        self.assertEqual(
            entry["clients"][0]["redirectUris"],
            ["https://alpha-boards.tgt.example/oidc-callback"],
        )
        self.assertEqual(
            entry["groupMembers"], {"pulse-admins": ["owner@example.test"]}
        )
        self.assertEqual(entry["groups"], ["finance"])
        self.assertEqual(
            entry["users"],
            [{"username": "owner", "email": "owner@example.test", "firstName": "Ow"}],
        )
        self.assertNotIn("secret", (out / "realm-values.yaml").read_text())
        self.assertIn("kcadm get realms/client-alpha", calls)

    def test_final_delta_from_sql_exports(self):
        h = self.h
        ex = h.gcs("legacy-exports", "sql-exports/20261101T020000Z/alpha")
        (ex / "pg").mkdir(parents=True)
        (ex / "mysql").mkdir(parents=True)
        (ex / "pg/planka_alpha.sql.gz").write_bytes(gzip.compress(b"-- delta planka\n"))
        (ex / "pg/alpha_rag.sql.gz").write_bytes(gzip.compress(b"-- delta rag\n"))
        (ex / "mysql/akaunting_alpha.sql.gz").write_bytes(
            gzip.compress(b"-- delta books\n")
        )
        r = h.run(
            "export-modules.sh",
            "alpha",
            "--source",
            "axle",
            "--execute",
            "--no-upload",
            "--from-exports",
            "gs://legacy-exports/sql-exports/20261101T020000Z",
        )
        self.assertEqual(r.returncode, 0, r.stderr[-4000:])
        out = h.tmp / "migrate/alpha/modules/20261023T120000Z"
        self.assertEqual(
            gzip.decompress((out / "planka.sql.gz").read_bytes()), b"-- delta planka\n"
        )
        self.assertEqual(
            gzip.decompress((out / "rag.sql.gz").read_bytes()), b"-- delta rag\n"
        )
        self.assertEqual(
            gzip.decompress((out / "akaunting.sql.gz").read_bytes()),
            b"-- delta books\n",
        )
        self.assertNotIn(" exec ", h.calls(), "no exec route with the final delta")
        self.assertFalse(
            list(h.blob("stax1", "alpha-backups").rglob("*.sql.gz")), "--no-upload"
        )

    def test_failed_bucket_verification_fails_the_run(self):
        h = self.h
        # azcopy without --put-md5 leaves no MD5 on the blobs: the comparison cannot pass
        stub = (
            (h.bin / "azcopy")
            .read_text()
            .replace("md5 = '--put-md5' in a", "md5 = False")
        )
        (h.bin / "azcopy").write_text(stub)
        r = h.run(
            "export-modules.sh",
            "alpha",
            "--source",
            "axle",
            "--execute",
            "--buckets",
            "--only",
            "docs",
        )
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("failed the name/MD5 comparison", r.stderr)
        rep = json.loads(
            (
                h.tmp
                / "migrate/alpha/modules/20261023T120000Z/buckets/docs/verify.json"
            ).read_text()
        )
        self.assertEqual(len(rep["remoteWithoutMd5"]), 2)

    def test_buckets_are_never_synced_back_into_the_source(self):
        # target fleet values naming the source bucket (no target yet, or the canary): stage only, write nothing
        h = self.h
        write_yaml(
            h.fleet / "spokes/alpha/pulse-values.yaml",
            {"pulse": {"config": {"docsBucket": "src-proj-alpha-docs"}}},
        )
        r = h.run(
            "export-modules.sh",
            "alpha",
            "--source",
            "axle",
            "--execute",
            "--buckets",
            "--only",
            "docs",
            "--no-upload",
        )
        self.assertEqual(r.returncode, 0, r.stderr[-4000:])
        self.assertIn("is the source bucket itself", r.stderr)
        self.assertEqual(
            (h.tmp / "migrate/alpha/buckets/docs/documents/wiki/home.md").read_text(),
            "# home",
        )
        rsyncs = [c for c in h.calls().splitlines() if "storage rsync" in c]
        self.assertEqual(len(rsyncs), 1, rsyncs)
        self.assertTrue(
            rsyncs[0].split("storage rsync", 1)[1].split()[-2].startswith("gs://"),
            "the only rsync reads the source",
        )

    def test_an_unaskable_source_bucket_stops_the_run(self):
        r = self.h.run(
            "export-modules.sh",
            "alpha",
            "--source",
            "axle",
            "--execute",
            "--buckets",
            "--only",
            "docs",
            env={"GCS_LS_FAIL": "1"},
        )
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("cannot ask whether the source bucket", r.stderr)


FLEET_MODULES = """# Module opt-ins for spoke alpha (comments survive the edits)
modules:
  - name: planka
    enabled: true
    values:
      module:
        hostname: alpha-boards.tgt.example
  - name: rag-api
    enabled: true
    values:
      embedding:
        model: text-embedding-005
        dimensions: 768
      indexer:
        forceReindex: false
  - name: akaunting
    enabled: true
"""


def git(*a, cwd):
    subprocess.run(["git", *a], cwd=cwd, check=True, capture_output=True)


class ImportModulesAzure(unittest.TestCase):
    def setUp(self):
        h = self.h = Harness(self)
        write_yaml(
            h.fleet / "spokes/alpha/values.yaml",
            {"sidecar": {"backupBucket": "az://stax1/alpha-backups"}},
        )
        (h.fleet / "spokes/alpha/modules.yaml").write_text(FLEET_MODULES)
        origin = h.tmp / "origin.git"
        git("init", "-q", "--bare", str(origin), cwd=h.tmp)
        git("init", "-q", "-b", "main", cwd=h.fleet)
        git(
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@example.test",
            "commit",
            "-q",
            "--allow-empty",
            "-m",
            "init",
            cwd=h.fleet,
        )
        git("add", "-A", cwd=h.fleet)
        git(
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@example.test",
            "commit",
            "-q",
            "-m",
            "fleet",
            cwd=h.fleet,
        )
        git("remote", "add", "origin", str(origin), cwd=h.fleet)
        self.mods = h.tmp / "migrate/alpha/modules/20261022T000000Z"
        self.mods.mkdir(parents=True)
        (self.mods / "planka.sql.gz").write_bytes(
            gzip.compress(
                b"\\restrict k\nCREATE TABLE public.boards (id int);\nGRANT ALL ON SCHEMA public TO azure_pg_admin;\n"
            )
        )
        (self.mods / "rag.sql.gz").write_bytes(
            gzip.compress(
                b"CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;\n"
                b"CREATE TABLE public.chunks (id int, embedding public.vector(768));\n"
            )
        )
        (self.mods / "akaunting.sql.gz").write_bytes(
            gzip.compress(b"CREATE TABLE `et1_migrations` (id int);\n")
        )

    def test_restore_objects_on_blob_and_fleet_pr(self):
        h = self.h
        r = h.run(
            "import-modules.sh",
            "alpha",
            "--provider",
            "azure",
            "--modules",
            str(self.mods),
            "--pr",
            "--repo",
            "example/alpha-fleet",
            "--fleet-dir",
            str(h.fleet),
        )
        self.assertEqual(r.returncode, 0, r.stderr[-5000:])
        mods = {
            m["name"]: m
            for m in yaml.safe_load(
                (h.fleet / "spokes/alpha/modules.yaml").read_text()
            )["modules"]
        }
        obj = "az://stax1/alpha-backups/alpha/modules/planka/legacy-20261022T000000Z.sql.gz"
        self.assertEqual(mods["planka"]["values"]["restore"]["fromObject"], obj)
        self.assertEqual(mods["akaunting"]["values"]["database"]["prefix"], "et1_")
        self.assertTrue(
            mods["rag-api"]["values"]["restore"]["fromObject"].startswith(
                "az://stax1/alpha-backups/alpha/modules/rag-api/"
            )
        )
        rag = gzip.decompress(
            h.blob(
                "stax1",
                "alpha-backups",
                mods["rag-api"]["values"]["restore"]["fromObject"].split("/", 4)[4],
            ).read_bytes()
        )
        self.assertNotIn(
            b"CREATE EXTENSION", rag
        )  # admin-only on Azure Flexible Server; provisioned already
        self.assertIn(b"CREATE TABLE public.chunks", rag)
        self.assertIn(
            "# Module opt-ins for spoke alpha (comments survive the edits)",
            (h.fleet / "spokes/alpha/modules.yaml").read_text(),
        )
        clean = h.blob(
            "stax1",
            "alpha-backups",
            "alpha/modules/planka/legacy-20261022T000000Z.sql.gz",
        ).read_bytes()
        text = gzip.decompress(clean)
        self.assertNotIn(b"\\restrict", text)
        self.assertNotIn(b"azure_pg_admin", text)
        side = h.blob(
            "stax1",
            "alpha-backups",
            "alpha/modules/planka/legacy-20261022T000000Z.sql.gz.sha256",
        ).read_text()
        self.assertEqual(side.split()[0], hashlib.sha256(clean).hexdigest())
        calls = h.calls()
        self.assertIn("put-md5=True", calls)
        self.assertIn(
            "gh pr create --repo example/alpha-fleet --head migrate/alpha-restore-set-20261023T120000Z",
            calls,
        )
        self.assertNotIn("gcloud", calls)
        branches = subprocess.run(
            ["git", "branch", "--list"],
            cwd=h.tmp / "origin.git",
            capture_output=True,
            text=True,
        ).stdout
        self.assertIn("migrate/alpha-restore-set-20261023T120000Z", branches)
        # second run: the restore objects are known; --unset removes them
        r = h.run(
            "import-modules.sh",
            "alpha",
            "--provider",
            "azure",
            "--modules",
            str(self.mods),
            "--unset",
            "--fleet-dir",
            str(h.fleet),
        )
        self.assertEqual(r.returncode, 0, r.stderr[-3000:])
        mods = {
            m["name"]: m
            for m in yaml.safe_load(
                (h.fleet / "spokes/alpha/modules.yaml").read_text()
            )["modules"]
        }
        self.assertNotIn("restore", mods["planka"]["values"])

    def test_fleet_pr_branches_from_origin_main(self):
        # the checkout sits on an earlier tool branch with a commit main never got: the PR carries only this run's edit
        h = self.h
        git("push", "-q", "origin", "main", cwd=h.fleet)
        git("checkout", "-q", "-b", "rerender/old", cwd=h.fleet)
        (h.fleet / "stray.txt").write_text("stray")
        git("add", "stray.txt", cwd=h.fleet)
        git(
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@example.test",
            "commit",
            "-q",
            "-m",
            "stray",
            cwd=h.fleet,
        )
        r = h.run(
            "import-modules.sh",
            "alpha",
            "--provider",
            "azure",
            "--modules",
            str(self.mods),
            "--only",
            "planka",
            "--pr",
            "--repo",
            "example/alpha-fleet",
            "--fleet-dir",
            str(h.fleet),
        )
        self.assertEqual(r.returncode, 0, r.stderr[-5000:])
        br = "migrate/alpha-restore-set-20261023T120000Z"
        files = subprocess.run(
            ["git", "diff", "--name-only", f"main..{br}"],
            cwd=h.tmp / "origin.git",
            capture_output=True,
            text=True,
            check=True,
        ).stdout.split()
        self.assertEqual(files, ["spokes/alpha/modules.yaml"])

    def test_refuses_a_gs_restore_object_on_azure(self):
        h = self.h
        write_yaml(
            h.fleet / "spokes/alpha/values.yaml",
            {"sidecar": {"backupBucket": "axle-proj-alpha-backups"}},
        )
        r = h.run(
            "import-modules.sh",
            "alpha",
            "--provider",
            "azure",
            "--modules",
            str(self.mods),
            "--only",
            "planka",
        )
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("is not az://", r.stderr)

    RAG_DUMP = (
        b"CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;\n"
        b"CREATE TABLE public.chunks (\n    id bigint NOT NULL,\n    content text NOT NULL,\n    embedding public.vector(768),\n"
        b"    tsv tsvector\n);\n"
        b"COPY public.chunks (id, content, embedding) FROM stdin;\n1\tvector(768) is plain text here\t[0.1,0.2]\n\\.\n"
        b"CREATE INDEX chunks_embedding_idx ON public.chunks USING hnsw (embedding public.vector_cosine_ops);\n"
    )

    def test_rag_chunks_declared_at_the_target_dimension(self):
        # the target embeds at 1,536 (Azure): a restored vector(768) table would make the rag-api schema hook refuse
        # the restoring sync, so the nulled column is declared at the target's dimension
        h = self.h
        fleet = h.fleet / "spokes/alpha/modules.yaml"
        fleet.write_text(
            fleet.read_text().replace(
                "model: text-embedding-005\n        dimensions: 768",
                "model: text-embedding-3-large\n        dimensions: 1536",
            )
        )
        (self.mods / "rag.sql.gz").write_bytes(gzip.compress(self.RAG_DUMP))
        r = h.run(
            "import-modules.sh",
            "alpha",
            "--provider",
            "azure",
            "--modules",
            str(self.mods),
            "--only",
            "rag-api",
            "--fleet-dir",
            str(h.fleet),
        )
        self.assertEqual(r.returncode, 0, r.stderr[-4000:])
        self.assertIn("vector(768) in the dump, vector(1536) on the target", r.stderr)
        obj = yaml.safe_load(fleet.read_text())["modules"][1]["values"]["restore"][
            "fromObject"
        ]
        text = gzip.decompress(
            h.blob(
                "stax1", "alpha-backups", obj.split("alpha-backups/", 1)[1]
            ).read_bytes()
        ).decode()
        self.assertIn("    embedding public.vector(1536),\n", text)
        self.assertIn(
            "1\tvector(768) is plain text here\t\\N\n",
            text,
            "data untouched except the nulled vector",
        )
        self.assertIn("USING hnsw (embedding public.vector_cosine_ops)", text)

    def test_rag_dimension_kept_when_the_target_matches(self):
        h = self.h
        (self.mods / "rag.sql.gz").write_bytes(gzip.compress(self.RAG_DUMP))
        r = h.run(
            "import-modules.sh",
            "alpha",
            "--provider",
            "azure",
            "--modules",
            str(self.mods),
            "--only",
            "rag-api",
            "--fleet-dir",
            str(h.fleet),
        )
        self.assertEqual(r.returncode, 0, r.stderr[-4000:])
        self.assertNotIn("retargeted", r.stderr)
        obj = yaml.safe_load((h.fleet / "spokes/alpha/modules.yaml").read_text())[
            "modules"
        ][1]["values"]["restore"]["fromObject"]
        self.assertIn(
            "embedding public.vector(768),",
            gzip.decompress(
                h.blob(
                    "stax1", "alpha-backups", obj.split("alpha-backups/", 1)[1]
                ).read_bytes()
            ).decode(),
        )


class SanitizeRetargetVector(unittest.TestCase):
    def run_sanitize(self, *extra):
        d = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, d)
        (d / "in.sql.gz").write_bytes(gzip.compress(ImportModulesAzure.RAG_DUMP))
        r = subprocess.run(
            [
                sys.executable,
                str(Path(__file__).resolve().parents[1] / "lib/sanitize-dump.py"),
                "--in",
                str(d / "in.sql.gz"),
                "--out",
                str(d / "out.sql.gz"),
                *extra,
            ],
            capture_output=True,
            text=True,
        )
        return r, (
            gzip.decompress((d / "out.sql.gz").read_bytes()).decode()
            if (d / "out.sql.gz").exists()
            else ""
        )

    def test_create_extension_kept_unless_asked(self):
        r, text = self.run_sanitize()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("CREATE EXTENSION IF NOT EXISTS vector", text)
        r, text = self.run_sanitize("--drop-create-extension")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotIn("CREATE EXTENSION", text)
        self.assertIn('"create_extension": 1', r.stderr)
        self.assertIn("USING hnsw (embedding public.vector_cosine_ops)", text)

    def test_needs_the_column_nulled(self):
        r, _ = self.run_sanitize("--retarget-vector", "public.chunks:embedding:1536")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("needs --null-column public.chunks:embedding", r.stderr)

    def test_retargets_only_the_named_column_definition(self):
        r, text = self.run_sanitize(
            "--null-column",
            "public.chunks:embedding",
            "--retarget-vector",
            "public.chunks:embedding:1536",
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(
            json.loads(r.stderr.strip().splitlines()[-1])["retargeted"],
            ["embedding:768->1536"],
        )
        self.assertEqual(text.count("vector(1536)"), 1)
        self.assertIn(
            "vector(768) is plain text here", text, "COPY data is never rewritten"
        )

    def test_fails_when_the_column_is_not_found(self):
        r, _ = self.run_sanitize(
            "--null-column",
            "public.other:embedding",
            "--retarget-vector",
            "public.other:embedding:1536",
        )
        self.assertEqual(r.returncode, 3)
        self.assertIn("matched 0 column definition", r.stderr)


if __name__ == "__main__":
    unittest.main()
