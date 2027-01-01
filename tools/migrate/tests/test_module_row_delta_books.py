"""Native MySQL 8 coverage for the Books half of module-row-delta.

The fixture is disposable. Set BOOKS_DATABASE_URL to use a server that is already
running (CI does this). Otherwise the test starts mysql:8.0 on the task-only
Colima socket and does not change the default Docker context.
"""

from __future__ import annotations

import json
import os
import socket
import subprocess
import tempfile
import unittest
from pathlib import Path
from shutil import which
from urllib.parse import urlparse

from tools.migrate.tests.test_module_row_delta import BOOKS_SQL, helper

REST_SQL = (
    Path(__file__).resolve().parent
    / "fixtures"
    / "module-row-delta-books-live-rest.sql"
)

ROOT = Path(__file__).resolve().parents[1]
SOCK = os.environ.get(
    "MRD_DOCKER_SOCK",
    "unix:///Users/carlos/.colima/tenant-d-eng-fixture-20261119/docker.sock",
)
CONTAINER = "mrd-books-delta-fixture"
PASSWORD = "fixture_only_not_a_secret"
DB = "mrd_books"
SNOW = "9000000000000001123"


def _free_port() -> int:
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    return port


class NativeMysqlTests(unittest.TestCase):
    container = None

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory(prefix="mrd-mysql8-")
        url = os.environ.get("BOOKS_DATABASE_URL")
        if url:
            if which("mysql") is None:
                raise AssertionError(
                    "mysql client is required when BOOKS_DATABASE_URL is set"
                )
            cls.url = url
            cls.wrapper_env = {}
            cls.owned = False
            return
        if os.environ.get("MODULE_DELTA_REQUIRE_NATIVE") == "1" or _docker_ok():
            if not _docker_ok():
                raise AssertionError("MySQL 8 fixture socket is not ready")
            port = _free_port()
            _docker(["rm", "-f", CONTAINER], check=False)
            run = _docker(
                [
                    "run",
                    "-d",
                    "--name",
                    CONTAINER,
                    "-p",
                    f"127.0.0.1:{port}:3306",
                    "-e",
                    f"MYSQL_ROOT_PASSWORD={PASSWORD}",
                    "-e",
                    f"MYSQL_DATABASE={DB}",
                    "mysql:8.0",
                    "--character-set-server=utf8mb4",
                    "--collation-server=utf8mb4_unicode_ci",
                ]
            )
            if run.returncode != 0:
                raise AssertionError(run.stderr[-2000:])
            cls.container = CONTAINER
            cls.owned = True
            for _ in range(90):
                logs = _docker(["logs", CONTAINER], check=False)
                text = (logs.stdout or "") + (logs.stderr or "")
                probe = _docker(
                    [
                        "exec",
                        "-e",
                        f"MYSQL_PWD={PASSWORD}",
                        CONTAINER,
                        "mysql",
                        "-uroot",
                        "-N",
                        "-e",
                        "SELECT 1",
                    ],
                    check=False,
                )
                # The image starts a temporary server, then the real one. Wait for both.
                if (
                    text.count("ready for connections") >= 2
                    and probe.returncode == 0
                    and (probe.stdout or "").strip() == "1"
                ):
                    break
                subprocess.run(["sleep", "1"], check=False)
            else:
                raise AssertionError("MySQL 8 fixture did not become ready")
            bindir = Path(cls.tmp.name) / "bin"
            bindir.mkdir()
            wrapper = bindir / "mysql"
            wrapper.write_text(
                "#!/bin/bash\n"
                "set -euo pipefail\n"
                'if [ "${1:-}" = "--version" ]; then echo "mysql  Ver 8.0.40 fixture"; exit 0; fi\n'
                "user=root\n"
                'db=""\n'
                'prev=""\n'
                'for arg in "$@"; do\n'
                '  if [ "$prev" = "-u" ]; then user="$arg"; fi\n'
                '  prev="$arg"\n'
                '  db="$arg"\n'
                "done\n"
                f'exec docker --host {SOCK} exec -i -e MYSQL_PWD="${{MYSQL_PWD-}}" {CONTAINER} '
                'mysql --protocol=socket --batch --raw --skip-column-names --default-character-set=utf8mb4 -u "$user" "$db"\n'
            )
            wrapper.chmod(0o755)
            cls.url = f"mysql://root:{PASSWORD}@127.0.0.1:{port}/{DB}"
            cls.wrapper_env = {
                "PATH": f"{bindir}{os.pathsep}{os.environ.get('PATH', '')}"
            }
            return
        raise unittest.SkipTest(
            "MySQL 8 client or task fixture socket is not available"
        )

    @classmethod
    def tearDownClass(cls):
        if getattr(cls, "owned", False):
            _docker(["rm", "-f", CONTAINER], check=False)
        if getattr(cls, "tmp", None):
            cls.tmp.cleanup()

    def _env(self):
        return {"BOOKS_DATABASE_URL": self.url, **self.wrapper_env}

    def _sql(self, sql: str):
        if self.owned:
            r = _docker(
                [
                    "exec",
                    "-i",
                    "-e",
                    f"MYSQL_PWD={PASSWORD}",
                    CONTAINER,
                    "mysql",
                    "--protocol=socket",
                    "--batch",
                    "--raw",
                    "--skip-column-names",
                    "--default-character-set=utf8mb4",
                    "-uroot",
                    DB,
                ],
                input=sql,
            )
        else:
            parsed = urlparse(self.url)
            r = subprocess.run(
                [
                    "mysql",
                    "--protocol=TCP",
                    "--batch",
                    "--raw",
                    "--skip-column-names",
                    "--default-character-set=utf8mb4",
                    "-h",
                    parsed.hostname or "127.0.0.1",
                    "-P",
                    str(parsed.port or 3306),
                    "-u",
                    parsed.username or "root",
                    (parsed.path or "/").lstrip("/"),
                ],
                input=sql,
                capture_output=True,
                text=True,
                check=False,
                env={**os.environ, "MYSQL_PWD": parsed.password or ""},
            )
        if r.returncode != 0:
            raise AssertionError((r.stderr or r.stdout)[-2000:])
        return (r.stdout or "").strip()

    def _reset(self, extra: str = ""):
        self._sql(
            "SET FOREIGN_KEY_CHECKS=0;\n"
            "SELECT CONCAT('DROP TABLE IF EXISTS `', table_name, '`;') FROM information_schema.tables "
            f"WHERE table_schema = '{DB}';\n"
        )
        drops = self._sql(
            "SELECT CONCAT('DROP TABLE IF EXISTS `', table_name, '`;') FROM information_schema.tables "
            f"WHERE table_schema = '{DB}';"
        )
        if drops:
            self._sql(
                "SET FOREIGN_KEY_CHECKS=0;\n" + drops + "\nSET FOREIGN_KEY_CHECKS=1;"
            )
        self._sql(BOOKS_SQL.read_text() + extra)

    def _q(self, sql: str) -> str:
        return self._sql(sql)

    def _export(self, directory: Path, role: str):
        r = helper(
            "export",
            "--module",
            "books",
            "--role",
            role,
            "--out",
            str(directory),
            env=self._env(),
        )
        return r

    def _plan(self, source: Path, target: Path, out: Path, **extra):
        args = [
            "plan",
            "--module",
            "books",
            "--source",
            str(source),
            "--target",
            str(target),
            "--out",
            str(out),
        ]
        for key, value in extra.items():
            args.extend(["--" + key.replace("_", "-"), str(value)])
        r = helper(*args, env=self._env())
        self.assertEqual(r.returncode, 0, r.stderr)
        return json.loads(r.stdout), json.loads(out.read_text())

    def _apply(self, source, target, plan, yes=False, identity_map=None):
        args = [
            "apply",
            "--module",
            "books",
            "--source",
            str(source),
            "--target",
            str(target),
            "--plan",
            str(plan),
        ]
        if identity_map:
            args.extend(["--identity-map", str(identity_map)])
        if yes:
            args.append("--yes")
        return helper(*args, env=self._env())

    def test_preserve_target_only_and_replay_exact_values(self):
        self._reset()
        self._sql("""
INSERT INTO ak_companies (id, name, email) VALUES (1, 'Tenant D', 'books@example.com');
INSERT INTO ak_contacts (id, company_id, name, email, note) VALUES (1, 1, 'Ada', 'ada@example.com', NULL);
INSERT INTO ak_documents (id, company_id, contact_id, document_number, amount) VALUES (1, 1, 1, 'INV-1', '10.00');
INSERT INTO ak_sessions (id, payload) VALUES ('sess-target', 'session-secret');
""")
        work = Path(self.tmp.name) / "parity"
        target = work / "target"
        self._sql("""
INSERT INTO ak_contacts (id, company_id, name, email, note) VALUES (2, 1, 'Azure only', 'azure@example.com', 'keep');
INSERT INTO ak_documents (id, company_id, contact_id, document_number, amount) VALUES (2, 1, 2, 'INV-2', '20.00');
""")
        exported = self._export(target, "target")
        self.assertEqual(exported.returncode, 0, exported.stderr)
        self._sql(
            "DELETE FROM ak_documents WHERE id = 2; DELETE FROM ak_contacts WHERE id = 2;"
        )
        self._sql(f"""
INSERT INTO ak_contacts (id, company_id, name, email, note) VALUES
  (8, 1, 'Ada "café"', 'cafe@example.com', 'null'),
  (9, 1, 'Blank note', 'blank@example.com', NULL);
INSERT INTO ak_documents (id, company_id, contact_id, document_number, amount)
  VALUES ({SNOW}, 1, 1, 'INV-SNOW', '1.00');
INSERT INTO ak_document_items (id, document_id, name, qty) VALUES (9, 1, 'line', 10.50);
INSERT INTO ak_transactions (id, company_id, amount) VALUES (4, 1, '3.00');
UPDATE ak_sessions SET payload = 'session-source-secret' WHERE id = 'sess-target';
""")
        source = work / "source"
        exported = self._export(source, "source")
        self.assertEqual(exported.returncode, 0, exported.stderr)
        blob = "\n".join(p.read_text() for p in source.iterdir())
        self.assertNotIn("session-secret", blob)
        self.assertNotIn("session-source-secret", blob)
        self._reset()
        self._sql("""
INSERT INTO ak_companies (id, name, email) VALUES (1, 'Tenant D', 'books@example.com');
INSERT INTO ak_contacts (id, company_id, name, email, note) VALUES
  (1, 1, 'Ada', 'ada@example.com', NULL),
  (2, 1, 'Azure only', 'azure@example.com', 'keep');
INSERT INTO ak_documents (id, company_id, contact_id, document_number, amount) VALUES
  (1, 1, 1, 'INV-1', '10.00'),
  (2, 1, 2, 'INV-2', '20.00');
INSERT INTO ak_sessions (id, payload) VALUES ('sess-target', 'session-secret');
""")
        summary, plan = self._plan(source, target, work / "plan.json")
        self.assertTrue(summary["ok"], plan["conflicts"])
        self.assertTrue(
            any(
                op["op"] == "preserve" and op["table"] == "contacts" and op["id"] == "2"
                for op in plan["ops"]
            )
        )
        self.assertTrue(
            any(
                op["op"] == "preserve"
                and op["table"] == "documents"
                and op["id"] == "2"
                for op in plan["ops"]
            )
        )
        self.assertTrue(
            any(op["op"] == "insert" and op["id"] == SNOW for op in plan["ops"])
        )
        dry = self._apply(source, target, work / "plan.json", yes=False)
        self.assertEqual(dry.returncode, 0, dry.stderr)
        dry_body = json.loads(dry.stdout)
        self.assertTrue(dry_body["dry_run"])
        self.assertTrue(dry_body["preservation_ok"])
        self.assertGreater(dry_body["counts"]["would_insert"], 0)
        self.assertEqual(
            self._q(f"SELECT COUNT(*) FROM ak_documents WHERE id = {SNOW}"), "0"
        )
        live = self._apply(source, target, work / "plan.json", yes=True)
        self.assertEqual(live.returncode, 0, live.stderr)
        body = json.loads(live.stdout)
        self.assertTrue(body["preservation_ok"])
        self.assertGreater(body["counts"]["inserted"], 0)
        self.assertEqual(
            self._q(f"SELECT CAST(id AS CHAR) FROM ak_documents WHERE id = {SNOW}"),
            SNOW,
        )
        self.assertNotEqual(SNOW, str(int(float(SNOW))))
        self.assertEqual(
            self._q("SELECT note IS NULL FROM ak_contacts WHERE id = 9"), "1"
        )
        self.assertEqual(self._q("SELECT note FROM ak_contacts WHERE id = 8"), "null")
        self.assertEqual(
            self._q("SELECT name FROM ak_contacts WHERE id = 8"), 'Ada "café"'
        )
        self.assertEqual(
            self._q("SELECT CAST(qty AS CHAR) FROM ak_document_items WHERE id = 9"),
            "10.50",
        )
        self.assertEqual(
            self._q("SELECT name FROM ak_contacts WHERE id = 2"), "Azure only"
        )
        self.assertEqual(
            self._q("SELECT document_number FROM ak_documents WHERE id = 2"), "INV-2"
        )
        self.assertEqual(
            self._q("SELECT payload FROM ak_sessions WHERE id = 'sess-target'"),
            "session-secret",
        )
        replay = self._apply(source, target, work / "plan.json", yes=True)
        self.assertEqual(replay.returncode, 0, replay.stderr)
        again = json.loads(replay.stdout)
        self.assertEqual(again["counts"]["inserted"], 0)
        self.assertEqual(again["counts"]["updated"], 0)
        self.assertTrue(again["zero_insert_replay"])
        self.assertTrue(again["preservation_ok"])
        self.assertEqual(
            self._q(f"SELECT COUNT(*) FROM ak_documents WHERE id = {SNOW}"), "1"
        )

    def test_stale_and_concurrent_target_rows_roll_back(self):
        self._reset()
        self._sql("""
INSERT INTO ak_companies (id, name, email) VALUES (1, 'Tenant D', 'books@example.com');
INSERT INTO ak_contacts (id, company_id, name, email) VALUES (1, 1, 'Ada', 'ada@example.com');
INSERT INTO ak_documents (id, company_id, document_number, amount) VALUES (1, 1, 'INV-1', '10.00');
INSERT INTO ak_contacts (id, company_id, name, email, note) VALUES (2, 1, 'Azure only', 'azure@example.com', 'keep');
INSERT INTO ak_documents (id, company_id, contact_id, document_number, amount) VALUES (2, 1, 2, 'INV-2', '20.00');
""")
        work = Path(self.tmp.name) / "stale"
        target = work / "target"
        self.assertEqual(self._export(target, "target").returncode, 0)
        self._sql(
            "DELETE FROM ak_documents WHERE id = 2; DELETE FROM ak_contacts WHERE id = 2;"
        )
        self._sql(
            "INSERT INTO ak_transactions (id, company_id, amount) VALUES (4, 1, '3.00');"
        )
        source = work / "source"
        self.assertEqual(self._export(source, "source").returncode, 0)
        self._reset()
        self._sql("""
INSERT INTO ak_companies (id, name, email) VALUES (1, 'Tenant D', 'books@example.com');
INSERT INTO ak_contacts (id, company_id, name, email) VALUES
  (1, 1, 'Ada', 'ada@example.com'),
  (2, 1, 'Azure only', 'azure@example.com');
INSERT INTO ak_documents (id, company_id, document_number, amount) VALUES (1, 1, 'INV-1', '10.00');
INSERT INTO ak_documents (id, company_id, contact_id, document_number, amount) VALUES (2, 1, 2, 'INV-2', '20.00');
""")
        summary, _ = self._plan(source, target, work / "plan.json")
        self.assertTrue(summary["ok"])
        self._sql("UPDATE ak_contacts SET name = 'concurrent-azure' WHERE id = 2;")
        applied = self._apply(source, target, work / "plan.json", yes=True)
        self.assertNotEqual(applied.returncode, 0)
        self.assertIn("baseline_drift", applied.stderr)
        self.assertEqual(
            self._q("SELECT COUNT(*) FROM ak_transactions WHERE id = 4"), "0"
        )
        self.assertEqual(
            self._q("SELECT name FROM ak_contacts WHERE id = 2"), "concurrent-azure"
        )

    def test_fk_cycle_trigger_unknown_and_binary(self):
        self._reset()
        self._sql("""
INSERT INTO ak_companies (id, name, email) VALUES (1, 'Tenant D', 'books@example.com');
INSERT INTO ak_contacts (id, company_id, name, email) VALUES (1, 1, 'Ada', 'ada@example.com');
INSERT INTO ak_documents (id, company_id, document_number, amount) VALUES (1, 1, 'INV-1', '10.00');
""")
        work = Path(self.tmp.name) / "fk"
        target = work / "target"
        self.assertEqual(self._export(target, "target").returncode, 0)
        self._sql("""
INSERT INTO ak_documents (id, company_id, related_document_id, document_number, amount) VALUES
  (8, 1, NULL, 'INV-8', '8.00'),
  (9, 1, 8, 'INV-9', '9.00');
UPDATE ak_documents SET related_document_id = 9 WHERE id = 8;
""")
        source = work / "source"
        self.assertEqual(self._export(source, "source").returncode, 0)
        summary, plan = self._plan(source, target, work / "cycle.json")
        self.assertTrue(summary["ok"], plan["conflicts"])
        self.assertTrue(any(op["op"] == "defer_update" for op in plan["ops"]))
        self._reset()
        self._sql("""
INSERT INTO ak_companies (id, name, email) VALUES (1, 'Tenant D', 'books@example.com');
INSERT INTO ak_contacts (id, company_id, name, email) VALUES (1, 1, 'Ada', 'ada@example.com');
INSERT INTO ak_documents (id, company_id, document_number, amount) VALUES (1, 1, 'INV-1', '10.00');
""")
        applied = self._apply(source, target, work / "cycle.json", yes=True)
        self.assertEqual(applied.returncode, 0, applied.stderr)
        self.assertEqual(
            self._q("SELECT related_document_id FROM ak_documents WHERE id = 8"), "9"
        )
        self.assertEqual(
            self._q("SELECT related_document_id FROM ak_documents WHERE id = 9"), "8"
        )
        self._reset()
        self._sql("""
INSERT INTO ak_companies (id, name, email) VALUES (1, 'Tenant D', 'books@example.com');
INSERT INTO ak_contacts (id, company_id, name, email) VALUES (1, 1, 'Ada', 'ada@example.com');
INSERT INTO ak_documents (id, company_id, document_number, amount) VALUES (1, 1, 'INV-1', '10.00');
INSERT INTO ak_document_items (id, document_id, name, qty) VALUES (9, 1, 'line', 1.00);
""")
        self.assertEqual(self._export(source, "source").returncode, 0)
        summary, _ = self._plan(source, target, work / "trig.json")
        self.assertTrue(summary["ok"])
        self._sql("DELETE FROM ak_document_items WHERE id = 9;")
        self._sql("""
CREATE TRIGGER mrd_bi BEFORE INSERT ON ak_document_items
FOR EACH ROW SET NEW.name = NEW.name;
""")
        refused = self._apply(source, target, work / "trig.json", yes=True)
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn("trigger_fail_closed", refused.stderr)
        self.assertEqual(
            self._q("SELECT COUNT(*) FROM ak_document_items WHERE id = 9"), "0"
        )
        mystery = work / "mystery"
        self._sql("DROP TRIGGER IF EXISTS mrd_bi;")
        self._sql("CREATE TABLE ak_mystery (id bigint PRIMARY KEY);")
        missed = self._export(mystery, "source")
        self.assertNotEqual(missed.returncode, 0)
        self.assertIn("unclassified_tables", missed.stderr)
        self.assertFalse((mystery / "manifest.json").exists())
        self._sql("DROP TABLE ak_mystery;")
        self._sql("DROP TABLE IF EXISTS ak_mediables; DROP TABLE IF EXISTS ak_media;")
        self._sql("CREATE TABLE ak_media (id bigint PRIMARY KEY, payload blob);")
        binary = self._export(work / "binary", "source")
        self.assertNotEqual(binary.returncode, 0)
        self.assertIn("binary_column_unsupported", binary.stderr)
        self.assertFalse((work / "binary" / "manifest.json").exists())

    def test_privilege_rows_and_unknown_author_are_not_copied(self):
        extra = """
CREATE TABLE ak_users (
  id bigint NOT NULL PRIMARY KEY,
  email varchar(255) NOT NULL,
  password varchar(255) NOT NULL,
  is_admin tinyint NOT NULL
);
CREATE TABLE ak_user_roles (
  id bigint NOT NULL PRIMARY KEY,
  user_id bigint NOT NULL,
  role_name varchar(64) NOT NULL
);
ALTER TABLE ak_documents ADD COLUMN created_by bigint NULL;
ALTER TABLE ak_documents ADD CONSTRAINT ak_documents_author FOREIGN KEY (created_by) REFERENCES ak_users (id);
"""
        self._reset(extra)
        self._sql("""
INSERT INTO ak_companies (id, name, email) VALUES (1, 'Tenant D', 'books@example.com');
INSERT INTO ak_contacts (id, company_id, name, email) VALUES (1, 1, 'Ada', 'ada@example.com');
INSERT INTO ak_users (id, email, password, is_admin) VALUES (1, 'ada@example.com', 'target-secret', 0);
INSERT INTO ak_documents (id, company_id, document_number, amount, created_by) VALUES (1, 1, 'INV-1', '10.00', 1);
""")
        work = Path(self.tmp.name) / "auth"
        target = work / "target"
        self.assertEqual(self._export(target, "target").returncode, 0)
        self._sql("""
INSERT INTO ak_users (id, email, password, is_admin) VALUES (9, 'new@example.com', 'source-secret', 1);
INSERT INTO ak_user_roles (id, user_id, role_name) VALUES (5, 9, 'admin');
UPDATE ak_users SET is_admin = 1, password = 'source-secret' WHERE id = 1;
INSERT INTO ak_documents (id, company_id, document_number, amount, created_by) VALUES (5, 1, 'INV-5', '5.00', 9);
""")
        source = work / "source"
        self.assertEqual(self._export(source, "source").returncode, 0)
        blob = "\n".join(
            p.read_text() for p in list(source.iterdir()) + list(target.iterdir())
        )
        self.assertNotIn("source-secret", blob)
        self.assertNotIn("target-secret", blob)
        self._reset(extra)
        self._sql("""
INSERT INTO ak_companies (id, name, email) VALUES (1, 'Tenant D', 'books@example.com');
INSERT INTO ak_contacts (id, company_id, name, email) VALUES (1, 1, 'Ada', 'ada@example.com');
INSERT INTO ak_users (id, email, password, is_admin) VALUES (1, 'ada@example.com', 'target-secret', 0);
INSERT INTO ak_documents (id, company_id, document_number, amount, created_by) VALUES (1, 1, 'INV-1', '10.00', 1);
""")
        summary, plan = self._plan(source, target, work / "plan.json")
        self.assertFalse(summary["ok"])
        self.assertTrue(any(c["reason"] == "unknown_author" for c in plan["conflicts"]))
        self.assertTrue(
            any(
                op["op"] == "refused" and op["table"] == "users" and op["id"] == "9"
                for op in plan["ops"]
            )
        )
        ident = work / "map.json"
        ident.write_text(
            json.dumps(
                {
                    "tool": "module-row-delta",
                    "mappings": [
                        {"table": "users", "source_id": "9", "target_id": "1"}
                    ],
                }
            )
        )
        mapped, mapped_plan = self._plan(
            source, target, work / "mapped.json", identity_map=ident
        )
        self.assertTrue(mapped["ok"], mapped_plan["conflicts"])
        applied = self._apply(
            source, target, work / "mapped.json", yes=True, identity_map=ident
        )
        self.assertEqual(applied.returncode, 0, applied.stderr)
        body = json.loads(applied.stdout)
        self.assertTrue(body["preservation_ok"])
        self.assertEqual(
            self._q("SELECT created_by FROM ak_documents WHERE id = 5"), "1"
        )
        self.assertEqual(self._q("SELECT COUNT(*) FROM ak_users WHERE id = 9"), "0")
        self.assertEqual(self._q("SELECT COUNT(*) FROM ak_user_roles"), "0")
        self.assertEqual(self._q("SELECT is_admin FROM ak_users WHERE id = 1"), "0")
        self.assertEqual(
            self._q("SELECT password = 'target-secret' FROM ak_users WHERE id = 1"), "1"
        )

    def test_user_companies_and_duplicate_excluded_rows(self):
        shape = """
ALTER TABLE ak_sessions DROP PRIMARY KEY;
ALTER TABLE ak_sessions DROP COLUMN id;
INSERT INTO ak_companies (id, name, email) VALUES (1, 'Tenant D', 'books@example.com');
INSERT INTO ak_contacts (id, company_id, name, email) VALUES (1, 1, 'Ada', 'ada@example.com');
INSERT INTO ak_documents (id, company_id, document_number, amount) VALUES (1, 1, 'INV-1', '10.00');
INSERT INTO ak_sessions (payload) VALUES ('dup-session-secret'), ('dup-session-secret');
INSERT INTO ak_user_companies (user_id, company_id) VALUES (707070, 1);
"""
        self._reset()
        self._sql(shape)
        work = Path(self.tmp.name) / "auth-excl"
        target = work / "target"
        exported = self._export(target, "target")
        self.assertEqual(exported.returncode, 0, exported.stderr)
        self._sql("""
INSERT INTO ak_transactions (id, company_id, amount) VALUES (4, 1, '3.00');
INSERT INTO ak_user_companies (user_id, company_id) VALUES (707071, 1);
""")
        source = work / "source"
        exported = self._export(source, "source")
        self.assertEqual(exported.returncode, 0, exported.stderr)
        blob = "\n".join(
            p.read_text() for p in list(source.iterdir()) + list(target.iterdir())
        )
        self.assertNotIn("dup-session-secret", blob)
        self.assertNotIn("707070", blob)
        self.assertNotIn("707071", blob)
        manifest = json.loads((target / "manifest.json").read_text())
        sessions = manifest["excluded_digests"]["sessions"]
        self.assertEqual(sessions["count"], 2)
        self.assertEqual(
            sessions["row_hashes"],
            [sessions["row_hashes"][0], sessions["row_hashes"][0]],
        )
        membership = manifest["excluded_digests"]["user_companies"]
        self.assertEqual(membership["count"], 1)
        self.assertEqual(membership["reason"], "auth_state_preserved")
        self.assertEqual(membership["limitation"], "full_row_multiset_no_row_identity")
        self.assertFalse(membership["copies_rows"])
        self.assertFalse((target / "user_companies.jsonl").exists())
        summary, plan = self._plan(source, target, work / "plan.json")
        self.assertTrue(summary["ok"], plan.get("conflicts"))
        self.assertFalse(
            any(
                op["table"] == "user_companies" and op["op"] in ("insert", "update")
                for op in plan["ops"]
            )
        )
        self._reset()
        self._sql(shape)
        self._sql(
            "SET SQL_SAFE_UPDATES=0; "
            "UPDATE ak_sessions SET payload = 'changed-session-secret' "
            "WHERE payload = 'dup-session-secret' LIMIT 1;"
        )
        raced = self._apply(source, target, work / "plan.json", yes=True)
        self.assertNotEqual(raced.returncode, 0)
        self.assertIn("baseline_drift", raced.stderr)
        self.assertNotIn("dup-session-secret", raced.stdout + raced.stderr)
        self.assertNotIn("changed-session-secret", raced.stdout + raced.stderr)
        self.assertNotIn("707070", raced.stdout + raced.stderr)
        self.assertEqual(
            self._q("SELECT COUNT(*) FROM ak_transactions WHERE id = 4"), "0"
        )
        self.assertEqual(
            self._q("SELECT COUNT(*) FROM ak_user_companies WHERE user_id = 707071"),
            "0",
        )
        self.assertEqual(self._q("SELECT user_id FROM ak_user_companies"), "707070")
        self.assertEqual(
            self._q(
                "SELECT COUNT(*) FROM ak_sessions WHERE payload = 'changed-session-secret'"
            ),
            "1",
        )
        self.assertEqual(
            self._q(
                "SELECT COUNT(*) FROM ak_sessions WHERE payload = 'dup-session-secret'"
            ),
            "1",
        )
        self._sql(
            "SET SQL_SAFE_UPDATES=0; "
            "UPDATE ak_sessions SET payload = 'dup-session-secret' "
            "WHERE payload = 'changed-session-secret';"
        )
        live = self._apply(source, target, work / "plan.json", yes=True)
        self.assertEqual(live.returncode, 0, live.stderr)
        self.assertTrue(json.loads(live.stdout)["preservation_ok"])
        self.assertEqual(
            self._q(
                "SELECT COUNT(*) FROM ak_sessions WHERE payload = 'dup-session-secret'"
            ),
            "2",
        )
        self.assertEqual(
            self._q("SELECT COUNT(*) FROM ak_transactions WHERE id = 4"), "1"
        )
        self.assertEqual(
            self._q("SELECT COUNT(*) FROM ak_user_companies WHERE user_id = 707071"),
            "0",
        )
        self.assertEqual(self._q("SELECT user_id FROM ak_user_companies"), "707070")
        emitted = helper(
            "emit-apply",
            "--module",
            "books",
            "--yes",
            "--source",
            str(source),
            "--target",
            str(target),
            "--plan",
            str(work / "plan.json"),
            "--out",
            str(work / "apply.sql"),
            env=self._env(),
        )
        self.assertEqual(emitted.returncode, 0, emitted.stderr)
        sql = (work / "apply.sql").read_text()
        self.assertIn("mrd_excl_live (logical_table, opaque, n)", sql)
        self.assertIn("GROUP BY d", sql)
        self.assertNotIn("SELECT DISTINCT", sql)
        self.assertNotIn("DISTINCT ", sql)
        self.assertNotIn("dup-session-secret", sql)
        self.assertNotIn("707070", sql)

    def test_forty_six_tables_keep_azure_extras_and_skip_secrets(self):
        target_sql = """
INSERT INTO ak_companies (id, name, email) VALUES (1, 'Tenant D', 'books@example.com');
INSERT INTO ak_contacts (id, company_id, name, email) VALUES
  (1, 1, 'Ada', 'ada@example.com'),
  (2, 1, 'Azure only', 'azure@example.com');
INSERT INTO ak_documents (id, company_id, contact_id, document_number, amount) VALUES
  (1, 1, 1, 'INV-1', '10.00'),
  (2, 1, 2, 'INV-2', '20.00');
INSERT INTO ak_roles (id, name, display_name) VALUES (1, 'admin', 'Admin');
INSERT INTO ak_permissions (id, name, display_name) VALUES (1, 'read-books', 'Read');
INSERT INTO ak_users (id, name, email, password, enabled) VALUES (1, 'Ada', 'ada@example.com', 'target-user-secret', 1);
INSERT INTO ak_dashboards (id, company_id, name, enabled) VALUES (1, 1, 'azure-dashboard-layout', 1);
INSERT INTO ak_contact_persons (id, company_id, type, contact_id, name) VALUES (2, 1, 'customer', 2, 'Azure Person');
INSERT INTO ak_reports (id, company_id, class, name, description) VALUES (2, 1, 'Profit', 'Azure report', 'keep');
INSERT INTO ak_firewall_ips (id, ip, blocked, created_at) VALUES (1, '203.0.113.50', 1, '2026-01-01 00:00:00');
INSERT INTO ak_firewall_logs (id, ip, level, middleware, request) VALUES (1, '203.0.113.50', 'block', 'auth', 'firewall-request-secret');
INSERT INTO ak_media (id, company_id, disk, directory, filename, extension, mime_type, aggregate_type, size)
  VALUES (1, 1, 'local', 'docs', 'file.pdf', 'pdf', 'application/pdf', 'pdf', 10);
INSERT INTO ak_mediables (media_id, company_id, mediable_type, mediable_id, tag, `order`)
  VALUES (1, 1, 'documents', 2, 'attachment', 1);
INSERT INTO ak_role_permissions (role_id, permission_id) VALUES (1, 1);
INSERT INTO ak_user_companies (user_id, company_id) VALUES (1, 1);
INSERT INTO ak_user_roles (user_id, role_id) VALUES (1, 1);
INSERT INTO ak_user_invitations (id, user_id, token) VALUES (1, 1, 'invite-token-secret');
INSERT INTO ak_password_resets (email, token) VALUES
  ('ada@example.com', 'reset-token-secret'),
  ('ada@example.com', 'reset-token-secret');
"""
        self._reset()
        self._sql(REST_SQL.read_text())
        self._sql(target_sql)
        work = Path(self.tmp.name) / "live46"
        target = work / "target"
        exported = self._export(target, "target")
        self.assertEqual(exported.returncode, 0, exported.stderr)
        self._sql("""
DELETE FROM ak_documents WHERE id = 2;
DELETE FROM ak_contacts WHERE id = 2;
UPDATE ak_dashboards SET name = 'source-dashboard-layout' WHERE id = 1;
INSERT INTO ak_dashboards (id, company_id, name, enabled) VALUES (9, 1, 'source-only-dashboard', 1);
INSERT INTO ak_contact_persons (id, company_id, type, contact_id, name) VALUES (1, 1, 'customer', 1, 'Pat Person');
INSERT INTO ak_reports (id, company_id, class, name, description) VALUES (3, 1, 'Cash', 'Source report', 'new');
INSERT INTO ak_firewall_ips (id, ip, blocked, created_at) VALUES (2, '198.51.100.20', 1, '2026-01-02 00:00:00');
INSERT INTO ak_roles (id, name, display_name) VALUES (2, 'source-admin', 'Source');
INSERT INTO ak_permissions (id, name, display_name) VALUES (2, 'source-write', 'Write');
INSERT INTO ak_role_permissions (role_id, permission_id) VALUES (2, 2);
INSERT INTO ak_users (id, name, email, password, enabled) VALUES (9, 'New', 'new@example.com', 'source-user-secret', 1);
INSERT INTO ak_user_companies (user_id, company_id) VALUES (9, 1);
INSERT INTO ak_user_roles (user_id, role_id) VALUES (9, 1);
INSERT INTO ak_user_invitations (id, user_id, token) VALUES (9, 9, 'invite-token-source');
INSERT INTO ak_mediables (media_id, company_id, mediable_type, mediable_id, tag, `order`)
  VALUES (1, 1, 'documents', 1, 'source-link', 1);
""")
        source = work / "source"
        exported = self._export(source, "source")
        self.assertEqual(exported.returncode, 0, exported.stderr)
        blob = "\n".join(
            p.read_text()
            for p in list(source.iterdir()) + list(target.iterdir())
            if p.is_file()
        )
        for secret in (
            "target-user-secret",
            "source-user-secret",
            "invite-token-secret",
            "invite-token-source",
            "reset-token-secret",
            "firewall-request-secret",
            "203.0.113.50",
            "198.51.100.20",
            "azure-dashboard-layout",
            "source-dashboard-layout",
        ):
            self.assertNotIn(secret, blob)
        manifest = json.loads((target / "manifest.json").read_text())
        self.assertEqual(len(manifest["physical_tables"]), 46)
        self.assertEqual(
            manifest["excluded_digests"]["firewall_ips"]["reason"],
            "security_runtime_not_copied",
        )
        self.assertEqual(
            manifest["excluded_digests"]["firewall_logs"]["reason"],
            "security_runtime_not_copied",
        )
        self.assertEqual(
            manifest["excluded_digests"]["mediables"]["reason"],
            "attachment_refs_not_copied",
        )
        self.assertEqual(
            manifest["excluded_digests"]["role_permissions"]["reason"],
            "auth_state_preserved",
        )
        self.assertEqual(
            manifest["excluded_digests"]["user_invitations"]["reason"],
            "auth_state_preserved",
        )
        self.assertEqual(manifest["excluded_digests"]["password_resets"]["count"], 2)
        self.assertEqual(
            manifest["excluded_digests"]["password_resets"]["limitation"],
            "full_row_multiset_no_row_identity",
        )
        resets = manifest["excluded_digests"]["password_resets"]["row_hashes"]
        self.assertEqual(resets, [resets[0], resets[0]])
        self.assertIn("Pat Person", blob)
        summary, plan = self._plan(source, target, work / "plan.json")
        self.assertTrue(summary["ok"], plan.get("conflicts"))
        self.assertTrue(
            any(
                op["op"] == "preserve" and op["table"] == "contacts" and op["id"] == "2"
                for op in plan["ops"]
            )
        )
        self.assertTrue(
            any(
                op["op"] == "preserve"
                and op["table"] == "documents"
                and op["id"] == "2"
                for op in plan["ops"]
            )
        )
        self.assertTrue(
            any(
                op["op"] == "insert"
                and op["table"] == "contact_persons"
                and op["id"] == "1"
                for op in plan["ops"]
            )
        )
        self.assertTrue(
            any(
                op["op"] == "insert" and op["table"] == "reports" and op["id"] == "3"
                for op in plan["ops"]
            )
        )
        self.assertTrue(
            any(
                op["op"] == "preserve"
                and op["table"] == "dashboards"
                and op["id"] == "1"
                and op["reason"] == "ui_state_preserved"
                for op in plan["ops"]
            )
        )
        self.assertTrue(
            any(
                op["op"] == "refused"
                and op["table"] == "dashboards"
                and op["id"] == "9"
                and op["reason"] == "refusing_ui_state_copy"
                for op in plan["ops"]
            )
        )
        self.assertTrue(
            any(
                op["op"] == "refused" and op["table"] == "users" and op["id"] == "9"
                for op in plan["ops"]
            )
        )
        self._reset()
        self._sql(REST_SQL.read_text())
        self._sql(target_sql)
        self._sql(
            "SET SQL_SAFE_UPDATES=0; "
            "UPDATE ak_password_resets SET email = 'changed@example.com' "
            "WHERE email = 'ada@example.com' LIMIT 1;"
        )
        raced = self._apply(source, target, work / "plan.json", yes=True)
        self.assertNotEqual(raced.returncode, 0)
        self.assertIn("baseline_drift", raced.stderr)
        self.assertNotIn("reset-token-secret", raced.stdout + raced.stderr)
        self.assertEqual(
            self._q("SELECT COUNT(*) FROM ak_contact_persons WHERE id = 1"), "0"
        )
        self.assertEqual(self._q("SELECT COUNT(*) FROM ak_password_resets"), "2")
        self.assertEqual(
            self._q(
                "SELECT COUNT(*) FROM ak_password_resets WHERE email = 'changed@example.com'"
            ),
            "1",
        )
        self._sql(
            "SET SQL_SAFE_UPDATES=0; "
            "UPDATE ak_password_resets SET email = 'ada@example.com' "
            "WHERE email = 'changed@example.com';"
        )
        live = self._apply(source, target, work / "plan.json", yes=True)
        self.assertEqual(live.returncode, 0, live.stderr)
        body = json.loads(live.stdout)
        self.assertTrue(body["preservation_ok"])
        self.assertGreater(body["counts"]["inserted"], 0)
        self.assertEqual(
            self._q("SELECT name FROM ak_contacts WHERE id = 2"), "Azure only"
        )
        self.assertEqual(
            self._q("SELECT document_number FROM ak_documents WHERE id = 2"), "INV-2"
        )
        self.assertEqual(
            self._q("SELECT name FROM ak_contact_persons WHERE id = 1"), "Pat Person"
        )
        self.assertEqual(
            self._q("SELECT name FROM ak_contact_persons WHERE id = 2"), "Azure Person"
        )
        self.assertEqual(
            self._q("SELECT description FROM ak_reports WHERE id = 3"), "new"
        )
        self.assertEqual(
            self._q("SELECT description FROM ak_reports WHERE id = 2"), "keep"
        )
        self.assertEqual(
            self._q("SELECT name FROM ak_dashboards WHERE id = 1"),
            "azure-dashboard-layout",
        )
        self.assertEqual(
            self._q("SELECT COUNT(*) FROM ak_dashboards WHERE id = 9"), "0"
        )
        self.assertEqual(self._q("SELECT COUNT(*) FROM ak_users WHERE id = 9"), "0")
        self.assertEqual(
            self._q(
                "SELECT password = 'target-user-secret' FROM ak_users WHERE id = 1"
            ),
            "1",
        )
        self.assertEqual(self._q("SELECT COUNT(*) FROM ak_firewall_ips"), "1")
        self.assertEqual(self._q("SELECT ip FROM ak_firewall_ips"), "203.0.113.50")
        self.assertEqual(
            self._q("SELECT request FROM ak_firewall_logs"), "firewall-request-secret"
        )
        self.assertEqual(self._q("SELECT COUNT(*) FROM ak_role_permissions"), "1")
        self.assertEqual(
            self._q("SELECT token FROM ak_user_invitations"), "invite-token-secret"
        )
        self.assertEqual(
            self._q("SELECT COUNT(*) FROM ak_user_invitations WHERE id = 9"), "0"
        )
        self.assertEqual(
            self._q("SELECT COUNT(*) FROM ak_user_companies WHERE user_id = 9"), "0"
        )
        self.assertEqual(
            self._q("SELECT COUNT(*) FROM ak_user_roles WHERE user_id = 9"), "0"
        )
        self.assertEqual(self._q("SELECT tag FROM ak_mediables"), "attachment")
        self.assertEqual(self._q("SELECT COUNT(*) FROM ak_password_resets"), "2")
        replay = self._apply(source, target, work / "plan.json", yes=True)
        self.assertEqual(replay.returncode, 0, replay.stderr)
        again = json.loads(replay.stdout)
        self.assertEqual(again["counts"]["inserted"], 0)
        self.assertEqual(again["counts"]["updated"], 0)
        self.assertTrue(again["preservation_ok"])
        self._sql("ALTER TABLE ak_mediables DROP FOREIGN KEY ak_mediables_media;")
        self._sql(
            "ALTER TABLE ak_mediables DROP PRIMARY KEY, ADD PRIMARY KEY (media_id);"
        )
        bad_pk = self._export(work / "badpk", "source")
        self.assertNotEqual(bad_pk.returncode, 0)
        self.assertIn("unsupported_pk", bad_pk.stderr)
        self.assertFalse((work / "badpk" / "manifest.json").exists())
        self._sql("DROP TABLE ak_mediables;")
        self._sql(
            "ALTER TABLE ak_reports ADD COLUMN total_copy int GENERATED ALWAYS AS (1) VIRTUAL;"
        )
        generated = self._export(work / "generated", "source")
        self.assertNotEqual(generated.returncode, 0)
        self.assertIn("generated_column_unsupported", generated.stderr)
        self.assertNotIn("target-user-secret", generated.stdout + generated.stderr)


def _docker_ok() -> bool:
    r = _docker(["info", "--format", "{{.ServerVersion}}"], check=False)
    return r.returncode == 0


def _docker(args, check=True, input=None):
    r = subprocess.run(
        ["docker", "--host", SOCK, *args],
        input=input,
        capture_output=True,
        text=True,
        check=False,
    )
    if check and r.returncode != 0:
        raise AssertionError((r.stderr or r.stdout)[-2000:])
    return r


if __name__ == "__main__":
    unittest.main()
