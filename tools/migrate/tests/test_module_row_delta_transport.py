"""Runtime transport for module-row-delta.

Planka uses the node pg driver. Books uses PHP PDO against a cached Laravel
config file or DB_* environment. Remote kubectl argv must not copy or write
on the source pod. Attachment bytes are not covered.
"""

from __future__ import annotations

import json
import os
import shutil
import socket
import subprocess
import tempfile
import unittest
from pathlib import Path

from tools.migrate.tests.test_module_row_delta import (
    CARD_NEW,
    NODE,
    SCHEMA,
    SHELL,
    TS,
    helper,
)

ROOT = Path(__file__).resolve().parents[1]
PG_RUNNER = ROOT / "lib" / "module-row-pg-runner.cjs"
PHP_RUNNER = ROOT / "lib" / "module-row-books-runner.php"
BOOKS_SQL = Path(__file__).resolve().parent / "fixtures" / "module-row-delta-books.sql"
SOCK = os.environ.get(
    "MRD_DOCKER_SOCK",
    "unix:///Users/carlos/.colima/tenant-d-eng-fixture-20261119/docker.sock",
)
CONTAINER = "mrd-books-transport-fixture"
PASSWORD = "fixture_only_not_a_secret"
DB = "mrd_transport_books"
SNOW = "1902616395129029962"


def _free_port() -> int:
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    return port


def _psql(env: dict, sql: str, db: str | None = None) -> subprocess.CompletedProcess:
    e = os.environ.copy()
    e.update(env)
    if db:
        e["PGDATABASE"] = db
    return subprocess.run(
        ["psql", "-X", "-v", "ON_ERROR_STOP=1", "-q"],
        input=sql,
        capture_output=True,
        text=True,
        env=e,
        check=False,
    )


def _docker(
    args: list[str], check: bool = True, input: str | None = None
) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["docker", "--host", SOCK, *args],
        input=input,
        capture_output=True,
        text=True,
        check=check,
    )


def _docker_ok() -> bool:
    if not shutil.which("docker"):
        return False
    return _docker(["version"], check=False).returncode == 0


class TransportStaticTests(unittest.TestCase):
    def test_shell_and_runners_do_not_write_the_source_pod(self):
        shell = SHELL.read_text()
        self.assertNotIn("mktemp", shell)
        self.assertNotIn("rm -rf", shell)
        self.assertNotIn(" cp ", shell)
        self.assertNotIn("kubectl cp", shell)
        php = PHP_RUNNER.read_text()
        for banned in (
            "file_put_contents",
            "mkdir(",
            "unlink(",
            "artisan",
            "bootstrap/app.php",
        ):
            self.assertNotIn(banned, php)
        node = PG_RUNNER.read_text()
        self.assertNotIn("writeFile", node)
        self.assertNotIn("mkdir", node)
        self.assertNotIn(
            "CREATE EXTENSION pgcrypto",
            (ROOT / "lib" / "module-row-delta.mjs").read_text(),
        )

    def test_remote_kubectl_argv_is_exec_stdin_only(self):
        with tempfile.TemporaryDirectory(prefix="mrd-kc-") as tmp:
            root = Path(tmp)
            log = root / "kubectl.log"
            fake_dir = root / "bin"
            fake_dir.mkdir()
            fake = fake_dir / "kubectl"
            fake.write_text(
                "#!/bin/bash\n"
                "i=0\n"
                'for arg in "$@"; do\n'
                "  i=$((i+1))\n"
                '  if [ "$i" -le 12 ]; then printf \'%s\\n\' "$arg" >> "$MRD_KUBECTL_LOG"; fi\n'
                "done\n"
                "printf '\\n---\\n' >> \"$MRD_KUBECTL_LOG\"\n"
                "exit 1\n"
            )
            fake.chmod(0o755)
            env = os.environ.copy()
            env["PATH"] = f"{fake_dir}{os.pathsep}{env.get('PATH', '')}"
            env["MRD_KUBECTL_LOG"] = str(log)
            out = root / "out"
            common = [
                "--module",
                "planka",
                "--namespace",
                "spoke-test",
                "--kubeconfig",
                str(root / "kubeconfig"),
                "--out",
                str(out),
            ]
            exported = subprocess.run(
                [str(SHELL), "export", *common, "--role", "source"],
                capture_output=True,
                text=True,
                env=env,
                check=False,
            )
            self.assertNotEqual(exported.returncode, 0)
            args = log.read_text().splitlines()
            for banned in (
                "cp",
                "mkdir",
                "rm",
                "mktemp",
                "sh",
                "bash",
                "psql",
                "mysql",
            ):
                self.assertNotIn(banned, args)
            self.assertIn("exec", args)
            self.assertIn("-i", args)
            self.assertNotIn("-t", args)
            self.assertIn("node", args)
            self.assertNotIn(PASSWORD, log.read_text())
            log.write_text("")
            books = subprocess.run(
                [
                    str(SHELL),
                    "export",
                    "--module",
                    "books",
                    "--role",
                    "source",
                    "--namespace",
                    "spoke-test",
                    "--kubeconfig",
                    str(root / "kubeconfig"),
                    "--out",
                    str(out),
                ],
                capture_output=True,
                text=True,
                env=env,
                check=False,
            )
            self.assertNotEqual(books.returncode, 0)
            books_args = log.read_text().splitlines()
            self.assertIn("php", books_args)
            self.assertNotIn("mysql", books_args)
            self.assertNotIn("node", books_args)
            log.write_text("")
            refused = subprocess.run(
                [
                    str(SHELL),
                    "apply",
                    "--module",
                    "planka",
                    "--role",
                    "source",
                    "--namespace",
                    "spoke-test",
                    "--kubeconfig",
                    str(root / "kubeconfig"),
                    "--source",
                    str(root),
                    "--target",
                    str(root),
                    "--plan",
                    str(root / "p.json"),
                ],
                capture_output=True,
                text=True,
                env=env,
                check=False,
            )
            self.assertNotEqual(refused.returncode, 0)
            self.assertIn("source_write_refused", refused.stderr)
            self.assertEqual(log.read_text(), "")
            self.assertFalse((out / "manifest.json").exists())


class NativeTransportTests(unittest.TestCase):
    pg = None
    container = None

    @classmethod
    def setUpClass(cls):
        require = os.environ.get("MODULE_DELTA_REQUIRE_NATIVE") == "1"
        cls.tmp = tempfile.TemporaryDirectory(prefix="mrd-transport-")
        root = Path(cls.tmp.name)
        if shutil.which("npm") is None or shutil.which("node") is None:
            if require:
                raise AssertionError("unsupported_runtime:pg")
            raise unittest.SkipTest("node and npm are required")
        prefix = root / "pgmod"
        installed = subprocess.run(
            ["npm", "install", "--prefix", str(prefix), "pg@8", "--silent"],
            capture_output=True,
            text=True,
            check=False,
        )
        if installed.returncode != 0:
            if require:
                raise AssertionError("unsupported_runtime:pg")
            raise unittest.SkipTest(installed.stderr[-500:])
        cls.pg_prefix = prefix
        php = subprocess.run(["php", "-m"], capture_output=True, text=True, check=False)
        if php.returncode != 0 or "pdo_mysql" not in php.stdout:
            if require:
                raise AssertionError("unsupported_runtime:php-pdo_mysql")
            raise unittest.SkipTest("unsupported_runtime:php-pdo_mysql")
        if (
            not shutil.which("initdb")
            or not shutil.which("pg_ctl")
            or not shutil.which("psql")
        ):
            if require:
                raise AssertionError("PostgreSQL 16 client tools are required")
            raise unittest.SkipTest("PostgreSQL 16 client tools are not installed")
        data = root / "pg"
        port = _free_port()
        init = subprocess.run(
            [
                "initdb",
                "-D",
                str(data),
                "--username=mrd",
                "--auth=trust",
                "--encoding=UTF8",
                "--locale=C",
                "--no-sync",
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        if init.returncode != 0:
            raise AssertionError(init.stderr[-1500:])
        log = root / "pg.log"
        start = subprocess.run(
            [
                "pg_ctl",
                "-D",
                str(data),
                "-l",
                str(log),
                "-w",
                "-o",
                f"-k {root} -p {port} -c listen_addresses=127.0.0.1",
                "start",
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        if start.returncode != 0:
            raise AssertionError(start.stderr[-1500:])
        cls.pg = {"data": data, "port": port}
        cls.pg_env = {
            "PGHOST": "127.0.0.1",
            "PGPORT": str(port),
            "PGUSER": "mrd",
            "PGDATABASE": "mrd_transport_db",
        }
        made = _psql(cls.pg_env, "CREATE DATABASE mrd_transport_db;", db="postgres")
        if made.returncode != 0:
            raise AssertionError(made.stderr[-1500:])
        try:
            cls._start_mysql()
        except Exception:
            subprocess.run(
                ["pg_ctl", "-D", str(data), "-w", "-m", "fast", "stop"],
                capture_output=True,
            )
            raise

    @classmethod
    def _start_mysql(cls):
        url = os.environ.get("BOOKS_DATABASE_URL")
        if url:
            if shutil.which("mysql") is None:
                raise AssertionError(
                    "mysql client is required when BOOKS_DATABASE_URL is set"
                )
            from urllib.parse import urlparse

            parsed = urlparse(url)
            cls.mysql_url = url
            cls.mysql_owned = False
            cls.mysql_host = parsed.hostname or "127.0.0.1"
            cls.mysql_port = str(parsed.port or 3306)
            cls.mysql_user = parsed.username or "root"
            cls.mysql_password = parsed.password or ""
            cls.mysql_db = (parsed.path or "/mrd_books").lstrip("/") or "mrd_books"
            cls.mysql_exec = None
            return
        if not _docker_ok():
            if os.environ.get("MODULE_DELTA_REQUIRE_NATIVE") == "1":
                raise AssertionError("MySQL 8 fixture socket is not ready")
            raise unittest.SkipTest("MySQL 8 fixture socket is not available")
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
            ],
            check=False,
        )
        if run.returncode != 0:
            raise AssertionError(run.stderr[-1500:])
        cls.container = CONTAINER
        cls.mysql_owned = True
        for _ in range(60):
            ping = _docker(
                [
                    "exec",
                    "-e",
                    f"MYSQL_PWD={PASSWORD}",
                    CONTAINER,
                    "mysqladmin",
                    "ping",
                    "-uroot",
                    "--silent",
                ],
                check=False,
            )
            if ping.returncode == 0:
                break
            subprocess.run(["sleep", "1"], check=False)
        else:
            raise AssertionError("MySQL 8 transport fixture did not become ready")
        cls.mysql_host = "127.0.0.1"
        cls.mysql_port = str(port)
        cls.mysql_user = "root"
        cls.mysql_password = PASSWORD
        cls.mysql_db = DB
        cls.mysql_url = f"mysql://root:{PASSWORD}@127.0.0.1:{port}/{DB}"
        cls.mysql_exec = True

    @classmethod
    def tearDownClass(cls):
        if cls.pg:
            subprocess.run(
                ["pg_ctl", "-D", str(cls.pg["data"]), "-w", "-m", "fast", "stop"],
                capture_output=True,
            )
        if getattr(cls, "mysql_owned", False):
            _docker(["rm", "-f", CONTAINER], check=False)
        if getattr(cls, "tmp", None):
            cls.tmp.cleanup()

    def _pg_url(self) -> str:
        return f"postgresql://mrd@127.0.0.1:{self.pg['port']}/mrd_transport_db"

    def _pg_sql(self, sql: str) -> str:
        r = subprocess.run(
            ["psql", "-X", "-q", "-tA", "-v", "ON_ERROR_STOP=1"],
            input=sql,
            capture_output=True,
            text=True,
            env={**os.environ, **self.pg_env},
            check=False,
        )
        if r.returncode != 0:
            raise AssertionError(r.stderr[-1500:])
        return r.stdout.strip()

    def _reset_pg(self):
        sql = (
            "DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;\n"
            + SCHEMA.read_text()
        )
        made = _psql(self.pg_env, sql)
        if made.returncode != 0:
            raise AssertionError(made.stderr[-2000:])

    def _mysql(self, sql: str) -> str:
        if self.mysql_owned:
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
                    self.mysql_db,
                ],
                check=False,
                input=sql,
            )
        else:
            r = subprocess.run(
                [
                    "mysql",
                    "--protocol=TCP",
                    "--batch",
                    "--raw",
                    "--skip-column-names",
                    "--default-character-set=utf8mb4",
                    "-h",
                    self.mysql_host,
                    "-P",
                    self.mysql_port,
                    "-u",
                    self.mysql_user,
                    self.mysql_db,
                ],
                input=sql,
                capture_output=True,
                text=True,
                check=False,
                env={**os.environ, "MYSQL_PWD": self.mysql_password},
            )
        if r.returncode != 0:
            raise AssertionError((r.stderr or r.stdout)[-2000:])
        return (r.stdout or "").strip()

    def _reset_mysql(self):
        drops = self._mysql(
            "SELECT CONCAT('DROP TABLE IF EXISTS `', table_name, '`;') FROM information_schema.tables "
            f"WHERE table_schema = '{self.mysql_db}';"
        )
        if drops:
            self._mysql(
                "SET FOREIGN_KEY_CHECKS=0;\n" + drops + "\nSET FOREIGN_KEY_CHECKS=1;"
            )
        self._mysql(BOOKS_SQL.read_text())

    def _runner_env(self, **extra) -> dict:
        env = {
            "DATABASE_URL": self._pg_url(),
            "MRD_PG_PREFIX": str(self.pg_prefix),
            "BOOKS_DATABASE_URL": self.mysql_url,
        }
        env.update(extra)
        return env

    def _book_env(self, cache: Path | None = None) -> dict:
        env = self._runner_env()
        if cache is None:
            env.update(
                {
                    "DB_HOST": self.mysql_host,
                    "DB_PORT": self.mysql_port,
                    "DB_NAME": self.mysql_db,
                    "DB_USERNAME": self.mysql_user,
                    "DB_PASSWORD": self.mysql_password,
                }
            )
        else:
            env["MRD_CONFIG_CACHE"] = str(cache)
            env["DB_HOST"] = ""
            env["DB_PASSWORD"] = "wrong-password-not-used"
        return env

    def _row(self, directory: Path, table: str, row_id: str) -> dict:
        for line in (directory / f"{table}.jsonl").read_text().splitlines():
            row = json.loads(line)
            if row["id"] == row_id:
                return row
        self.fail(f"missing {table} {row_id}")
        return {}

    def test_partial_payload_is_rejected(self):
        work = Path(self.tmp.name) / "partial"
        work.mkdir()
        fake = work / "fake-runner.py"
        fake.write_text(
            "import sys\nsys.stdout.write('MRD_READY\\n')\nsys.stdout.flush()\n"
        )
        out = work / "out"
        r = helper(
            "remote-export",
            "--module",
            "planka",
            "--role",
            "source",
            "--runner",
            "local",
            "--out",
            str(out),
            env={
                **self._runner_env(),
                "MRD_TRANSPORT_ARGV": json.dumps(
                    [shutil.which("python3") or "python3", str(fake)]
                ),
            },
        )
        self.assertNotEqual(r.returncode, 0, r.stdout)
        self.assertIn("partial_payload", r.stderr)
        self.assertFalse((out / "manifest.json").exists())

    def test_planka_transport_preserves_bytes_and_refuses_source_writes(self):
        self._reset_pg()
        self._pg_sql(f"""
INSERT INTO user_account (id, email, name, password, created_at, updated_at)
VALUES (100, 'ada@example.com', 'Ada', 'target-secret-hash', '{TS}', '{TS}');
INSERT INTO project (id, name, created_at, updated_at) VALUES (10, 'Matters', '{TS}', '{TS}');
INSERT INTO board (id, project_id, position, name, created_at, updated_at)
VALUES (100, 10, 1, 'Board', '{TS}', '{TS}');
INSERT INTO list (id, board_id, position, name, created_at, updated_at)
VALUES (1000, 100, 1, 'Doing', '{TS}', '{TS}');
INSERT INTO card (id, board_id, list_id, creator_user_id, position, name, description, created_at, updated_at)
VALUES ({CARD_NEW}, 100, 1000, 100, 1, 'Ada "café"', 'null', '{TS}', '{TS}');
CREATE SEQUENCE mrd_probe_seq;
""")
        self.assertEqual(
            self._pg_sql(
                "SELECT count(*) FROM pg_extension WHERE extname = 'pgcrypto'"
            ),
            "0",
        )
        work = Path(self.tmp.name) / "planka"
        local = work / "local"
        remote = work / "remote"
        env = self._runner_env()
        local_run = helper(
            "export",
            "--module",
            "planka",
            "--role",
            "source",
            "--out",
            str(local),
            env=env,
        )
        self.assertEqual(local_run.returncode, 0, local_run.stderr)
        remote_run = helper(
            "remote-export",
            "--module",
            "planka",
            "--role",
            "source",
            "--runner",
            "local",
            "--out",
            str(remote),
            env=env,
        )
        self.assertEqual(remote_run.returncode, 0, remote_run.stderr)
        body = json.loads(remote_run.stdout)
        self.assertEqual(body["digest_alg"], "sha256")
        self.assertEqual(body["transport"], "runtime")
        got = self._row(remote, "card", CARD_NEW)
        base = self._row(local, "card", CARD_NEW)
        self.assertEqual(got["row_text"], base["row_text"])
        self.assertEqual(got["full_digest"], base["full_digest"])
        self.assertIn(CARD_NEW, got["row_text"])
        self.assertNotIn(
            "target-secret-hash", (remote / "user_account.jsonl").read_text()
        )
        proc = subprocess.run(
            [NODE, "-e", PG_RUNNER.read_text()],
            input=(
                "MRD1\tsource\texport\tpostgres\n"
                "STMT\t" + str(len(b"SHOW transaction_read_only")) + "\n"
                "SHOW transaction_read_only"
                "FINISH\n"
            ).encode(),
            capture_output=True,
            env={**os.environ, **env},
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr.decode())
        self.assertIn(b"on", proc.stdout)
        before = self._pg_sql("SELECT last_value FROM mrd_probe_seq")
        denied = subprocess.run(
            [NODE, "-e", PG_RUNNER.read_text()],
            input=b"MRD1\tsource\texport\tpostgres\n"
            + self._stmt(b"SELECT setval('mrd_probe_seq', 9)"),
            capture_output=True,
            env={**os.environ, **env},
            check=False,
        )
        self.assertNotEqual(denied.returncode, 0)
        self.assertIn(b"read_only_violation", denied.stdout + denied.stderr)
        self.assertNotIn(b"target-secret-hash", denied.stdout + denied.stderr)
        self.assertEqual(self._pg_sql("SELECT last_value FROM mrd_probe_seq"), before)
        insert = (
            b"INSERT INTO card (id, board_id, list_id, creator_user_id, position, name, created_at, updated_at) VALUES (7, 100, 1000, 100, 1, 'no', '"
            + TS.encode()
            + b"', '"
            + TS.encode()
            + b"')"
        )
        refused = subprocess.run(
            [NODE, "-e", PG_RUNNER.read_text()],
            input=b"MRD1\tsource\texport\tpostgres\n" + self._stmt(insert),
            capture_output=True,
            env={**os.environ, **env},
            check=False,
        )
        self.assertIn(b"source_write_refused", refused.stdout + refused.stderr)
        self.assertEqual(self._pg_sql("SELECT count(*) FROM card WHERE id = 7"), "0")
        source_role = subprocess.run(
            [NODE, "-e", PG_RUNNER.read_text()],
            input=b"MRD1\tsource\tapply\tpostgres\n",
            capture_output=True,
            env={**os.environ, **env},
            check=False,
        )
        self.assertIn(b"source_write_refused", source_role.stdout + source_role.stderr)

    def test_planka_remote_apply_parses_proof(self):
        self._reset_pg()
        parents = f"""
INSERT INTO user_account (id, email, name, password, created_at, updated_at)
VALUES (100, 'ada@example.com', 'Ada', 'target-secret-hash', '{TS}', '{TS}');
INSERT INTO project (id, name, created_at, updated_at) VALUES (10, 'Matters', '{TS}', '{TS}');
INSERT INTO board (id, project_id, position, name, created_at, updated_at)
VALUES (100, 10, 1, 'Board', '{TS}', '{TS}');
INSERT INTO list (id, board_id, position, name, created_at, updated_at)
VALUES (1000, 100, 1, 'Doing', '{TS}', '{TS}');
INSERT INTO card (id, board_id, list_id, creator_user_id, position, name, description, created_at, updated_at)
VALUES (42, 100, 1000, 100, 1, 'Same', 'same', '{TS}', '{TS}');
"""
        self._pg_sql(parents)
        work = Path(self.tmp.name) / "apply"
        target = work / "target"
        env = self._runner_env()
        self.assertEqual(
            helper(
                "export",
                "--module",
                "planka",
                "--role",
                "target",
                "--out",
                str(target),
                env=env,
            ).returncode,
            0,
        )
        self._pg_sql(
            f"INSERT INTO card (id, board_id, list_id, creator_user_id, position, name, description, created_at, updated_at) "
            f"VALUES ({CARD_NEW}, 100, 1000, 100, 1, 'New', 'new', '{TS}', '{TS}');"
        )
        source = work / "source"
        exported = helper(
            "remote-export",
            "--module",
            "planka",
            "--role",
            "source",
            "--runner",
            "local",
            "--out",
            str(source),
            env=env,
        )
        self.assertEqual(exported.returncode, 0, exported.stderr)
        self._reset_pg()
        self._pg_sql(parents)
        plan = work / "plan.json"
        planned = helper(
            "plan",
            "--module",
            "planka",
            "--source",
            str(source),
            "--target",
            str(target),
            "--out",
            str(plan),
        )
        self.assertEqual(planned.returncode, 0, planned.stderr)
        sql_path = work / "apply.sql"
        emitted = helper(
            "emit-apply",
            "--module",
            "planka",
            "--role",
            "target",
            "--source",
            str(source),
            "--target",
            str(target),
            "--plan",
            str(plan),
            "--out",
            str(sql_path),
        )
        self.assertEqual(emitted.returncode, 0, emitted.stderr)
        sql = sql_path.read_text()
        self.assertIn("sha256(convert_to", sql)
        self.assertNotIn("CREATE EXTENSION", sql)
        self.assertNotIn("target-secret-hash", sql)
        dry = helper(
            "remote-apply",
            "--module",
            "planka",
            "--role",
            "target",
            "--runner",
            "local",
            "--source",
            str(source),
            "--target",
            str(target),
            "--plan",
            str(plan),
            env=env,
        )
        self.assertEqual(dry.returncode, 0, dry.stderr)
        dry_body = json.loads(dry.stdout)
        self.assertTrue(dry_body["dry_run"])
        self.assertTrue(dry_body["preservation_ok"])
        self.assertEqual(
            self._pg_sql(f"SELECT count(*) FROM card WHERE id = {CARD_NEW}"), "0"
        )
        live = helper(
            "remote-apply",
            "--module",
            "planka",
            "--role",
            "target",
            "--runner",
            "local",
            "--yes",
            "--source",
            str(source),
            "--target",
            str(target),
            "--plan",
            str(plan),
            env=env,
        )
        self.assertEqual(live.returncode, 0, live.stderr)
        live_body = json.loads(live.stdout)
        self.assertFalse(live_body["dry_run"])
        self.assertTrue(live_body["preservation_ok"])
        self.assertGreater(live_body["counts"]["inserted"], 0)
        self.assertEqual(
            self._pg_sql(f"SELECT id::text FROM card WHERE id = {CARD_NEW}"), CARD_NEW
        )
        self.assertEqual(self._pg_sql("SELECT name FROM card WHERE id = 42"), "Same")
        again = helper(
            "remote-apply",
            "--module",
            "planka",
            "--role",
            "target",
            "--runner",
            "local",
            "--yes",
            "--source",
            str(source),
            "--target",
            str(target),
            "--plan",
            str(plan),
            env=env,
        )
        self.assertEqual(again.returncode, 0, again.stderr)
        replay = json.loads(again.stdout)
        self.assertEqual(replay["counts"]["inserted"], 0)
        self.assertEqual(replay["counts"]["updated"], 0)
        self.assertTrue(replay["zero_insert_replay"])
        self.assertTrue(replay["preservation_ok"])

    def test_books_transport_config_cache_and_apply(self):
        self._reset_mysql()
        self._mysql("""
INSERT INTO ak_companies (id, name, email) VALUES (1, 'Tenant D', 'books@example.com');
INSERT INTO ak_contacts (id, company_id, name, email, note) VALUES
  (1, 1, 'Ada', 'ada@example.com', NULL),
  (2, 1, 'Azure only', 'azure@example.com', 'keep');
INSERT INTO ak_documents (id, company_id, contact_id, document_number, amount) VALUES
  (1, 1, 1, 'INV-1', '10.00'),
  (2, 1, 2, 'INV-2', '20.00');
INSERT INTO ak_sessions (id, payload) VALUES ('sess-target', 'session-secret');
""")
        work = Path(self.tmp.name) / "books"
        target = work / "target"
        env = self._book_env()
        local = helper(
            "export",
            "--module",
            "books",
            "--role",
            "target",
            "--out",
            str(target),
            env={"BOOKS_DATABASE_URL": self.mysql_url, **self._mysql_client_env()},
        )
        self.assertEqual(local.returncode, 0, local.stderr)
        remote = helper(
            "remote-export",
            "--module",
            "books",
            "--role",
            "target",
            "--runner",
            "local",
            "--out",
            str(work / "env"),
            env=env,
        )
        self.assertEqual(remote.returncode, 0, remote.stderr)
        self.assertNotIn(PASSWORD, remote.stdout + remote.stderr)
        self.assertNotIn(
            "session-secret", "\n".join(p.read_text() for p in (work / "env").iterdir())
        )
        cache = work / "config.php"
        cache.write_text(
            "<?php\nreturn array('database'=>array('connections'=>array('mysql'=>array("
            f"'host'=>'{self.mysql_host}','port'=>'{self.mysql_port}','database'=>'{self.mysql_db}',"
            f"'username'=>'{self.mysql_user}','password'=>'{self.mysql_password}'"
            "))));\n"
        )
        cached = helper(
            "remote-export",
            "--module",
            "books",
            "--role",
            "target",
            "--runner",
            "local",
            "--out",
            str(work / "cache"),
            env=self._book_env(cache),
        )
        self.assertEqual(cached.returncode, 0, cached.stderr)
        self.assertNotIn(PASSWORD, cached.stdout + cached.stderr)
        self.assertNotIn("wrong-password-not-used", cached.stdout + cached.stderr)
        self.assertEqual(
            self._row(work / "env", "contacts", "1")["full_digest"],
            self._row(target, "contacts", "1")["full_digest"],
        )
        self.assertEqual(
            self._row(work / "cache", "contacts", "2")["row_text"],
            self._row(target, "contacts", "2")["row_text"],
        )
        self._mysql(
            "DELETE FROM ak_documents WHERE id = 2; DELETE FROM ak_contacts WHERE id = 2;"
        )
        self._mysql(f"""
INSERT INTO ak_contacts (id, company_id, name, email, note) VALUES (8, 1, 'Ada "café"', 'cafe@example.com', 'null');
INSERT INTO ak_documents (id, company_id, contact_id, document_number, amount) VALUES ({SNOW}, 1, 1, 'INV-SNOW', '1.00');
""")
        source = work / "source"
        exported = helper(
            "remote-export",
            "--module",
            "books",
            "--role",
            "source",
            "--runner",
            "local",
            "--out",
            str(source),
            env=env,
        )
        self.assertEqual(exported.returncode, 0, exported.stderr)
        self._reset_mysql()
        self._mysql("""
INSERT INTO ak_companies (id, name, email) VALUES (1, 'Tenant D', 'books@example.com');
INSERT INTO ak_contacts (id, company_id, name, email, note) VALUES
  (1, 1, 'Ada', 'ada@example.com', NULL),
  (2, 1, 'Azure only', 'azure@example.com', 'keep');
INSERT INTO ak_documents (id, company_id, contact_id, document_number, amount) VALUES
  (1, 1, 1, 'INV-1', '10.00'),
  (2, 1, 2, 'INV-2', '20.00');
INSERT INTO ak_sessions (id, payload) VALUES ('sess-target', 'session-secret');
""")
        plan = work / "plan.json"
        planned = helper(
            "plan",
            "--module",
            "books",
            "--source",
            str(source),
            "--target",
            str(target),
            "--out",
            str(plan),
        )
        self.assertEqual(planned.returncode, 0, planned.stderr)
        self.assertTrue(json.loads(planned.stdout)["ok"])
        emitted = helper(
            "emit-apply",
            "--module",
            "books",
            "--role",
            "target",
            "--source",
            str(source),
            "--target",
            str(target),
            "--plan",
            str(plan),
            "--out",
            str(work / "apply.sql"),
        )
        self.assertEqual(emitted.returncode, 0, emitted.stderr)
        sql = (work / "apply.sql").read_text()
        self.assertIn("CHECK (ok = 1)", sql)
        self.assertIn("MRD_PROOF", sql)
        self.assertNotIn("1/0", sql)
        self.assertNotIn(PASSWORD, sql)
        dry = helper(
            "remote-apply",
            "--module",
            "books",
            "--role",
            "target",
            "--runner",
            "local",
            "--source",
            str(source),
            "--target",
            str(target),
            "--plan",
            str(plan),
            env=env,
        )
        self.assertEqual(dry.returncode, 0, dry.stderr)
        self.assertTrue(json.loads(dry.stdout)["preservation_ok"])
        self.assertEqual(
            self._mysql(f"SELECT COUNT(*) FROM ak_documents WHERE id = {SNOW}"), "0"
        )
        live = helper(
            "remote-apply",
            "--module",
            "books",
            "--role",
            "target",
            "--runner",
            "local",
            "--yes",
            "--source",
            str(source),
            "--target",
            str(target),
            "--plan",
            str(plan),
            env=env,
        )
        self.assertEqual(live.returncode, 0, live.stderr)
        body = json.loads(live.stdout)
        self.assertTrue(body["preservation_ok"])
        self.assertGreater(body["counts"]["inserted"], 0)
        self.assertNotIn(PASSWORD, live.stdout + live.stderr)
        self.assertEqual(
            self._mysql(f"SELECT CAST(id AS CHAR) FROM ak_documents WHERE id = {SNOW}"),
            SNOW,
        )
        self.assertEqual(
            self._mysql("SELECT note FROM ak_contacts WHERE id = 8"), "null"
        )
        self.assertEqual(
            self._mysql("SELECT name FROM ak_contacts WHERE id = 2"), "Azure only"
        )
        self.assertEqual(
            self._mysql("SELECT payload FROM ak_sessions WHERE id = 'sess-target'"),
            "session-secret",
        )
        replay = helper(
            "remote-apply",
            "--module",
            "books",
            "--role",
            "target",
            "--runner",
            "local",
            "--yes",
            "--source",
            str(source),
            "--target",
            str(target),
            "--plan",
            str(plan),
            env=env,
        )
        self.assertEqual(replay.returncode, 0, replay.stderr)
        again = json.loads(replay.stdout)
        self.assertEqual(again["counts"]["inserted"], 0)
        self.assertEqual(again["counts"]["updated"], 0)
        self.assertTrue(again["zero_insert_replay"])
        mode = subprocess.run(
            ["php", "-r", PHP_RUNNER.read_text().removeprefix("<?php").lstrip()],
            input=self._frame(
                "source", "export", "mysql", b"SELECT @@transaction_read_only"
            ),
            capture_output=True,
            env={**os.environ, **env},
            check=False,
        )
        self.assertEqual(mode.returncode, 0, mode.stderr.decode())
        self.assertIn(b"\n1\n", mode.stdout)
        self.assertNotIn(PASSWORD.encode(), mode.stdout + mode.stderr)
        refused = subprocess.run(
            ["php", "-r", PHP_RUNNER.read_text().removeprefix("<?php").lstrip()],
            input=self._frame(
                "source",
                "export",
                "mysql",
                b"INSERT INTO ak_companies (id, name, email) VALUES (9, 'x', 'y')",
            ),
            capture_output=True,
            env={**os.environ, **env},
            check=False,
        )
        self.assertIn(b"source_write_refused", refused.stdout + refused.stderr)
        self.assertEqual(
            self._mysql("SELECT COUNT(*) FROM ak_companies WHERE id = 9"), "0"
        )

    def test_runners_report_sqlstate_without_server_text(self):
        self._reset_pg()
        self._reset_mysql()
        proc = subprocess.run(
            [NODE, "-e", PG_RUNNER.read_text()],
            input=self._frame(
                "source", "export", "postgres", b"SELECT t.id FROM migration_lock t"
            ),
            capture_output=True,
            env={**os.environ, **self._runner_env()},
            check=False,
        )
        text = proc.stdout.decode() + proc.stderr.decode()
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("sql_failed:42703", text)
        self.assertNotIn("does not exist", text)
        self.assertNotIn("SELECT t.id", text)
        self.assertNotIn(PASSWORD, text)
        php = subprocess.run(
            ["php", "-r", PHP_RUNNER.read_text().removeprefix("<?php").lstrip()],
            input=self._frame(
                "source", "export", "mysql", b"SELECT no_such_column FROM ak_sessions"
            ),
            capture_output=True,
            env={**os.environ, **self._book_env()},
            check=False,
        )
        php_text = php.stdout.decode() + php.stderr.decode()
        self.assertNotEqual(php.returncode, 0)
        self.assertIn("sql_failed:42S22", php_text)
        self.assertNotIn("Unknown column", php_text)
        self.assertNotIn("no_such_column", php_text)
        self.assertNotIn(PASSWORD, php_text)

    def _mysql_client_env(self) -> dict:
        if not self.mysql_owned:
            return {}
        bindir = Path(self.tmp.name) / "bin"
        bindir.mkdir(exist_ok=True)
        wrapper = bindir / "mysql"
        if not wrapper.exists():
            wrapper.write_text(
                "#!/bin/bash\nset -euo pipefail\n"
                'if [ "${1:-}" = "--version" ]; then echo "mysql  Ver 8.0.40 fixture"; exit 0; fi\n'
                'user=root\ndb=""\nprev=""\n'
                'for arg in "$@"; do\n'
                '  if [ "$prev" = "-u" ]; then user="$arg"; fi\n'
                '  prev="$arg"\n  db="$arg"\n'
                "done\n"
                f'exec docker --host {SOCK} exec -i -e MYSQL_PWD="${{MYSQL_PWD-}}" {CONTAINER} '
                'mysql --protocol=socket --batch --raw --skip-column-names --default-character-set=utf8mb4 -u "$user" "$db"\n'
            )
            wrapper.chmod(0o755)
        return {
            "PATH": f"{bindir}{os.pathsep}{os.environ.get('PATH', '')}",
            "MYSQL_PWD": PASSWORD,
        }

    @staticmethod
    def _stmt(sql: bytes) -> bytes:
        return f"STMT\t{len(sql)}\n".encode() + sql

    def _frame(self, role: str, mode: str, engine: str, sql: bytes) -> bytes:
        return (
            f"MRD1\t{role}\t{mode}\t{engine}\n".encode() + self._stmt(sql) + b"FINISH\n"
        )


if __name__ == "__main__":
    unittest.main()
