"""lib/realm-to-values.py, rag-reindex.sh and the module restore hooks' sha256 check (plan unit A12)."""

import gzip
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import yaml

sys.path.insert(0, str(Path(__file__).parent))
from migrate_stubs import GNU, MIGRATE, REPO, Harness  # noqa: E402

sys.path.insert(0, str(MIGRATE / "lib"))
realm = __import__("realm-to-values")


class RealmToValues(unittest.TestCase):
    EXPORT = {
        "realm": {"realm": "client-alpha", "displayName": "Alpha"},
        "clients": [
            {"clientId": "realm-management"},
            {
                "clientId": "twenty",
                "redirectUris": ["https://alpha-crm.old.example/oauth2/callback"],
                "webOrigins": ["https://alpha-crm.old.example"],
                "attributes": {"k": "<redacted>"},
            },
            {
                "clientId": "cli",
                "publicClient": True,
                "redirectUris": ["http://127.0.0.1/*"],
            },
            {"clientId": "api", "bearerOnly": True},
        ],
        "groups": [
            {"name": "spoke-admins"},
            {"name": "sales", "subGroups": [{"name": "emea"}]},
        ],
        "users": [
            {
                "username": "a",
                "email": "A@x.test",
                "lastName": "Bee",
                "groups": ["/sales"],
            },
            {"username": "service-account-twenty"},
        ],
    }

    def test_entry_shape(self):
        e = realm.convert(self.EXPORT, "alpha", [(".old.example", ".new.example")])
        self.assertNotIn("name", e, "client-<slug> is the default realm name")
        self.assertEqual([c["clientId"] for c in e["clients"]], ["cli", "twenty"])
        self.assertEqual(
            e["clients"][1],
            {
                "clientId": "twenty",
                "redirectUris": ["https://alpha-crm.new.example/oauth2/callback"],
                "webOrigins": ["https://alpha-crm.new.example"],
            },
        )
        self.assertTrue(e["clients"][0]["publicClient"])
        self.assertEqual(e["groups"], ["sales"])
        self.assertEqual(
            e["groupMembers"],
            {"sales": ["a@x.test"]},
            "user groups when no group_members were exported",
        )
        self.assertEqual(
            e["users"], [{"username": "a", "email": "a@x.test", "lastName": "Bee"}]
        )

    def test_drop_client_and_email_map(self):
        # Azure: modules the target does not run lose their clients; people move to the customer's own accounts
        export = {
            **self.EXPORT,
            "group_members": {
                "spoke-admins": [
                    {"username": "a", "email": "A@x.test"},
                    {"email": "b@x.test"},
                ]
            },
            "users": [
                {"username": "a@x.test", "email": "A@x.test"},
                {"username": "b", "email": "b@x.test"},
            ],
        }
        e = realm.convert(
            export, "alpha", [], {"twenty"}, {"a@x.test": "a@customer.example"}
        )
        self.assertEqual([c["clientId"] for c in e["clients"]], ["cli"])
        self.assertEqual(
            e["groupMembers"], {"spoke-admins": ["a@customer.example", "b@x.test"]}
        )
        self.assertEqual(
            e["users"],
            [
                {"username": "a@customer.example", "email": "a@customer.example"},
                {"username": "b", "email": "b@x.test"},
            ],
        )
        with tempfile.TemporaryDirectory() as d:
            src = Path(d) / "realm-export.json"
            src.write_text(json.dumps(export))
            r = subprocess.run(
                [
                    "python3",
                    str(MIGRATE / "lib/realm-to-values.py"),
                    str(src),
                    "--slug",
                    "alpha",
                    "--drop-client",
                    "twenty",
                    "--email-map",
                    "A@x.test=a@customer.example",
                    "--out",
                    f"{d}/v.yaml",
                ],
                capture_output=True,
                text=True,
            )
            self.assertEqual(r.returncode, 0, r.stderr)
            entry = yaml.safe_load(Path(f"{d}/v.yaml").read_text())[0]
            self.assertEqual(
                entry["groupMembers"]["spoke-admins"],
                ["a@customer.example", "b@x.test"],
            )
            self.assertNotIn("twenty", [c["clientId"] for c in entry["clients"]])
            r = subprocess.run(
                [
                    "python3",
                    str(MIGRATE / "lib/realm-to-values.py"),
                    str(src),
                    "--slug",
                    "alpha",
                    "--email-map",
                    "nobody",
                ],
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(r.returncode, 0)

    def test_cli(self):
        with tempfile.TemporaryDirectory() as d:
            src = Path(d) / "realm-export.json"
            src.write_text(
                json.dumps({**self.EXPORT, "realm": {"realm": "acme-realm"}})
            )
            r = subprocess.run(
                [
                    "python3",
                    str(MIGRATE / "lib/realm-to-values.py"),
                    str(src),
                    "--slug",
                    "alpha",
                    "--out",
                    f"{d}/v.yaml",
                ],
                capture_output=True,
                text=True,
            )
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertEqual(
                yaml.safe_load(Path(f"{d}/v.yaml").read_text())[0]["name"], "acme-realm"
            )
            src.write_text('{"error": "login failed"}')
            r = subprocess.run(
                [
                    "python3",
                    str(MIGRATE / "lib/realm-to-values.py"),
                    str(src),
                    "--slug",
                    "alpha",
                ],
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(r.returncode, 0)
            self.assertIn("login failed", r.stderr)


MODULES = """modules:
  # rag-api: corpus from SharePoint and the docs container
  - name: rag-api
    enabled: true
    values:
      embedding:
        model: text-embedding-005
        dimensions: 768
      indexer:
        forceReindex: false
        schedule: "0 * * * *"
"""


class RagReindex(unittest.TestCase):
    def setUp(self):
        h = self.h = Harness(self)
        (h.fleet / "spokes/alpha").mkdir(parents=True)
        (h.fleet / "spokes/alpha/modules.yaml").write_text(MODULES)
        (h.fleet / "spokes/alpha/values.yaml").write_text(
            "# alpha\ngateway:\n  memory:\n    search:\n      model: text-embedding-005  # LiteLLM name\n"
        )
        for args in (
            ["init", "-q", "-b", "main"],
            ["add", "-A"],
            [
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@example.test",
                "commit",
                "-q",
                "-m",
                "f",
            ],
        ):
            subprocess.run(["git", *args], cwd=h.fleet, check=True, capture_output=True)
        h.add_pod(
            "target",
            "spoke-alpha",
            name="rag-api-0",
            labels={"axle.dev/module": "rag-api"},
            containers=["rag-api"],
            pythonReply='{"dropped": true, "previousVector": 768, "targetVector": 1536}',
        )

    def test_render_drop_unset(self):
        h = self.h
        r = h.run("rag-reindex.sh", "alpha", "--provider", "azure", "--pr")
        self.assertEqual(r.returncode, 0, r.stderr[-3000:])
        m = yaml.safe_load((h.fleet / "spokes/alpha/modules.yaml").read_text())[
            "modules"
        ][0]["values"]
        self.assertEqual(
            m["embedding"],
            {
                "model": "text-embedding-3-large",
                "dimensions": 1536,
                "sendDimensions": True,
            },
        )
        self.assertEqual(m["indexer"], {"forceReindex": True, "schedule": "0 * * * *"})
        vals = (h.fleet / "spokes/alpha/values.yaml").read_text()
        self.assertIn("      model: text-embedding-3-large  # LiteLLM name", vals)
        self.assertIn(
            "# rag-api: corpus from SharePoint",
            (h.fleet / "spokes/alpha/modules.yaml").read_text(),
        )
        log = subprocess.run(
            [
                "git",
                "log",
                "--format=%s",
                "-1",
                "migrate/alpha-rag-render-20261023T120000Z",
            ],
            cwd=h.fleet,
            capture_output=True,
            text=True,
        ).stdout
        self.assertIn("embeddings on text-embedding-3-large at 1536 dimensions", log)
        # --drop needs a confirmation, then runs as the module role inside the rag-api pod
        r = h.run("rag-reindex.sh", "alpha", "--drop")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("not confirmed", r.stderr)
        r = h.run("rag-reindex.sh", "alpha", "--drop", "--yes")
        self.assertEqual(r.returncode, 0, r.stderr[-3000:])
        self.assertIn('"previousVector": 768', r.stderr)
        prog = (h.tmp / "pod-python.log").read_text()
        self.assertIn("cur.execute('DROP TABLE IF EXISTS chunks'); conn.commit()", prog)
        self.assertIn("config.database_dsn()", prog)
        self.assertIn(
            "kubectl ctx=target -n spoke-alpha exec -i rag-api-0 -c rag-api", h.calls()
        )
        r = h.run("rag-reindex.sh", "alpha", "--unset")
        self.assertEqual(r.returncode, 0, r.stderr[-3000:])
        m = yaml.safe_load((h.fleet / "spokes/alpha/modules.yaml").read_text())[
            "modules"
        ][0]["values"]
        self.assertFalse(m["indexer"]["forceReindex"])

    def test_refuses_hnsw_incompatible_dimensions(self):
        r = self.h.run("rag-reindex.sh", "alpha", "--dimensions", "3072")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("over the pgvector HNSW limit", r.stderr)


SERVE = r"""import { createServer } from 'node:http';
const { fakeStorage } = await import(process.argv[2]);
const s = await fakeStorage({ token: 'restore-token' });
const md = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ access_token: 'restore-token', expires_in: 3599 }));
});
await new Promise((r) => md.listen(0, '127.0.0.1', r));
console.log(`${s.gcsEndpoint} ${s.blobEndpoint} http://127.0.0.1:${md.address().port}/token`);
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
"""


@unittest.skipUnless(
    shutil.which("node")
    or os.path.exists("/opt/homebrew/Cellar/node/26.10.0_1/bin/node"),
    "node not installed",
)
class RestoreHookSha256(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, True)
        node = shutil.which("node") or "/opt/homebrew/Cellar/node/26.10.0_1/bin/node"
        (self.tmp / "serve.mjs").write_text(SERVE)
        self.srv = subprocess.Popen(
            [
                node,
                str(self.tmp / "serve.mjs"),
                str(REPO / "tools/objects/node/fake-storage.js"),
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
        )
        self.addCleanup(
            lambda: (self.srv.stdin.close(), self.srv.wait(10), self.srv.stdout.close())
        )
        gcs, blob, md = self.srv.stdout.readline().split()
        bin_ = self.tmp / "bin"
        bin_.mkdir()
        (bin_ / "psql").write_text(
            '#!/usr/bin/env bash\n{ printf "ARGS %s\\n" "$*"; [ -t 0 ] || sed "s/^/STDIN /"; } >> "$PSQL_LOG"\n'
            'case "$*" in *information_schema*) echo 3 ;; *_prisma_migrations*) echo x ;; *json_build_object*) echo "{}" ;; esac\n'
        )
        (bin_ / "psql").chmod(0o755)
        self.env = {
            **os.environ,
            "PATH": ":".join(
                [str(bin_)]
                + [p for p in GNU if os.path.isdir(p)]
                + [os.path.dirname(node)]
                + os.environ["PATH"].split(":")
            ),
            "AXLE_GCS_ENDPOINT": gcs,
            "AZURE_BLOB_ENDPOINT": blob,
            "AXLE_METADATA_TOKEN_URL": md,
            "AXLE_CLOUD_PROVIDER": "gcp",
            "PSQL_LOG": str(self.tmp / "psql.log"),
            "TMPDIR": str(self.tmp),
            "PGHOST": "db",
            "PGPORT": "5432",
            "PGDATABASE": "d",
            "PGUSER": "u",
            "PGPASSWORD": "p",
        }
        lib = self.tmp / "lib"
        lib.mkdir()
        shutil.copy(REPO / "tools/objects/axle-objects.sh", lib)
        shutil.copy(REPO / "tools/identity/identity-token.sh", lib)
        # test-only: TEST_STAT_FAIL=1 makes `stat` answer like a store error (HTTP 503) to exercise the hooks' failure path
        with open(lib / "axle-objects.sh", "a") as f:
            f.write(
                'if [ -n "${TEST_STAT_FAIL:-}" ]; then eval "orig_$(declare -f axle_objects)"\n'
                '  axle_objects() { if [ "$1" = stat ]; then echo "objects: stat $2 -> HTTP 503" >&2; return 1; fi; orig_axle_objects "$@"; }; fi\n'
            )
        self.dump = self.tmp / "clean.sql.gz"
        # Completeness checks require a pg_dump header and completion footer.
        self.dump.write_bytes(
            gzip.compress(
                b"--\n-- PostgreSQL database dump\n--\n"
                b'CREATE TABLE public."User" (id int);\n'
                b"--\n-- PostgreSQL database dump complete\n--\n"
            )
        )

    def put(self, url, data):
        f = self.tmp / "upload"
        f.write_bytes(data)
        subprocess.run(
            [
                "bash",
                "-c",
                f'. "{self.tmp}/lib/axle-objects.sh"; axle_objects put "$1" "$2" >/dev/null',
                "x",
                url,
                str(f),
            ],
            env=self.env,
            check=True,
            capture_output=True,
        )

    def restore(self, module, url, **env):
        hook = self.tmp / "lib" / f"{module}-restore.sh"
        shutil.copy(REPO / f"modules/{module}/migrations/restore.sh", hook)
        (self.tmp / "psql.log").write_text("")
        try:
            return subprocess.run(
                ["bash", str(hook)],
                env={**self.env, "RESTORE_OBJECT": url, **env},
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                timeout=60,
            )
        finally:
            if module != "documenso":
                for f in ("/tmp/restore.sql.gz", "/tmp/restore.sql.gz.sha256"):
                    if os.path.exists(f):
                        os.unlink(f)

    def test_planka_and_documenso_verify_the_sidecar(self):
        good = hashlib.sha256(self.dump.read_bytes()).hexdigest()
        for module in ("planka", "documenso"):
            url = f"az://stax1/alpha-backups/alpha/modules/{module}/legacy-1.sql.gz"
            self.put(url, self.dump.read_bytes())
            self.put(url + ".sha256", f"{good}  legacy-1.sql.gz\n".encode())
            r = self.restore(module, url)
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
            self.assertIn(f"sha256 verified against {url}.sha256", r.stdout)
            self.put(url + ".sha256", f"{'0' * 64}  legacy-1.sql.gz\n".encode())
            r = self.restore(module, url)
            self.assertNotEqual(r.returncode, 0)
            self.assertIn("its .sha256 says 000000", r.stdout)
            self.assertNotIn(
                "DROP",
                (self.tmp / "psql.log").read_text(),
                "nothing is dropped for a refused dump",
            )

    def test_missing_sidecar_warns_unless_required_and_store_errors_fail(self):
        for module, url in (
            (
                "planka",
                "gs://example-alpha-backups/alpha/modules/planka/pre-upgrade-1.sql.gz",
            ),
            (
                "documenso",
                "az://stax1/alpha-backups/alpha/modules/documenso/pre-upgrade-1.sql.gz",
            ),
        ):
            self.put(url, self.dump.read_bytes())
            # a backup from before the tooling wrote sidecars (or a module PreSync backup): restored, with a warning
            r = self.restore(module, url)
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
            self.assertIn(f"WARNING: no {url}.sha256 beside the dump", r.stdout)
            self.assertNotIn("sha256 verified", r.stdout)
            self.assertIn("DROP", (self.tmp / "psql.log").read_text())
            # opt-in: a missing sidecar is an error, nothing dropped
            r = self.restore(module, url, RESTORE_REQUIRE_SHA256="true")
            self.assertNotEqual(r.returncode, 0)
            self.assertIn("RESTORE_REQUIRE_SHA256=true", r.stdout)
            self.assertNotIn("DROP", (self.tmp / "psql.log").read_text())
            # the store cannot be asked: never mistaken for a missing sidecar
            r = self.restore(module, url, TEST_STAT_FAIL="1")
            self.assertNotEqual(r.returncode, 0)
            self.assertIn(f"ERROR: cannot stat {url}.sha256", r.stdout)
            self.assertNotIn("DROP", (self.tmp / "psql.log").read_text())


if __name__ == "__main__":
    unittest.main()
