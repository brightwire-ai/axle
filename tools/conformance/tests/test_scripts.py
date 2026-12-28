"""The module hook changes the suite relies on, run under bash with stubs: restore.sh --verify-only (no database
contact, sidecar required, plain and custom dumps) and backup.sh writing <object>.sha256; every copy byte-identical;
test-spoke.sh --report."""

import gzip
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
from conformance.probes import REPO  # noqa: E402

GNU = [
    p
    for p in (
        "/opt/homebrew/opt/coreutils/libexec/gnubin",
        "/opt/homebrew/opt/gnu-sed/libexec/gnubin",
        "/opt/homebrew/opt/grep/libexec/gnubin",
    )
    if os.path.isdir(p)
]
RESTORE_COPIES = [
    f"modules/{m}/{d}/restore.sh"
    for m in ("planka", "mattermost", "rag-api")
    for d in ("migrations", "chart/files")
]
BACKUP_COPIES = [
    f"modules/{m}/{d}/backup.sh"
    for m in ("planka", "mattermost", "open-webui", "documenso", "twenty")
    for d in ("migrations", "chart/files")
]

# axle_objects backed by a directory: the object key's basename is the file name.
FAKE_OBJECTS = r"""
axle_objects() {
  case "$1" in
    get) [ -f "$FAKE_STORE/${2##*/}" ] || { echo "objects: 404" >&2; return 1; }; cp "$FAKE_STORE/${2##*/}" "$3" ;;
    stat) [ -f "$FAKE_STORE/${2##*/}" ] && echo 7 || true ;;
    put) cp "$3" "$FAKE_STORE/${2##*/}"; echo "$2 $4" >> "$FAKE_STORE/puts.log"; echo 42 ;;
  esac
}
axle_objects_join() { printf '%s/%s' "${1%/}" "$2"; }
"""


def read(path, mode="r"):
    with open(path, mode) as fh:
        return fh.read()


STUB = '#!/usr/bin/env bash\necho "$(basename "$0") $*" >> "$STUB_LOG"\n'


@unittest.skipUnless(
    shutil.which("bash") and shutil.which("gzip"), "bash and gzip are required"
)
class RestoreVerifyOnlyTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="conformance-restore-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.store = os.path.join(self.tmp, "store")
        self.bin = os.path.join(self.tmp, "bin")
        self.hooks = os.path.join(self.tmp, "hooks")
        for d in (self.store, self.bin, self.hooks):
            os.makedirs(d)
        shutil.copy(
            os.path.join(REPO, "modules/planka/migrations/restore.sh"), self.hooks
        )
        with open(os.path.join(self.hooks, "axle-objects.sh"), "w") as fh:
            fh.write(FAKE_OBJECTS)
        for tool, body in (
            ("psql", STUB + "exit 99\n"),
            (
                "pg_restore",
                STUB
                + 'printf ";\\n; Archive\\n1; 1 TABLE public a\\n2; 2 TABLE public b\\n3; 3 INDEX public i\\n"\n',
            ),
        ):
            p = os.path.join(self.bin, tool)
            with open(p, "w") as fh:
                fh.write(body)
            os.chmod(p, 0o755)
        self.log = os.path.join(self.tmp, "stub.log")

    def dump(self, body, name="pre-upgrade-x.sql.gz", sidecar=True, wrong_sum=False):
        data = gzip.compress(body)
        with open(os.path.join(self.store, name), "wb") as fh:
            fh.write(data)
        if sidecar:
            s = hashlib.sha256(data if not wrong_sum else b"other").hexdigest()
            with open(os.path.join(self.store, name + ".sha256"), "w") as fh:
                fh.write(f"{s}  {name}\n")
        return f"gs://bucket/tenant/modules/planka/{name}", hashlib.sha256(
            data
        ).hexdigest()

    def run_restore(self, *args, extra_env=None):
        env = {
            "PATH": os.pathsep.join(GNU + [self.bin, "/usr/bin", "/bin"]),
            "FAKE_STORE": self.store,
            "STUB_LOG": self.log,
            "HOME": self.tmp,
            "TMPDIR": self.tmp,
        }
        env.update(extra_env or {})
        return subprocess.run(
            ["bash", os.path.join(self.hooks, "restore.sh"), *args],
            capture_output=True,
            text=True,
            env=env,
            timeout=60,
        )

    PLAIN = b"--\n-- PostgreSQL database dump\n--\nCREATE TABLE public.a (id int);\nCOPY public.a (id) FROM stdin;\n1\n\\.\nALTER TABLE ONLY public.a ADD CONSTRAINT a_pkey PRIMARY KEY (id);\n--\n-- PostgreSQL database dump complete\n--\n"

    def test_plain_dump_verified_without_a_database(self):
        url, sha = self.dump(self.PLAIN)
        r = self.run_restore("--verify-only", extra_env={"RESTORE_OBJECT": url})
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        out = json.loads(r.stdout.strip().splitlines()[-1])
        self.assertEqual(
            out,
            {
                "object": url,
                "verified": True,
                "format": "plain",
                "entries": 3,
                "bytes": out["bytes"],
                "sha256": sha,
            },
        )
        self.assertEqual(
            out["bytes"],
            os.path.getsize(os.path.join(self.store, "pre-upgrade-x.sql.gz")),
        )
        self.assertIn("nothing restored (--verify-only)", r.stdout)
        self.assertFalse(
            os.path.exists(self.log) and "psql" in read(self.log), "psql must not run"
        )

    def test_custom_dump_listed_with_pg_restore(self):
        url, _ = self.dump(b"PGDMP\x01\x0e\x00binary-archive")
        r = self.run_restore("--verify-only", extra_env={"RESTORE_OBJECT": url})
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        out = json.loads(r.stdout.strip().splitlines()[-1])
        self.assertEqual((out["format"], out["entries"]), ("custom", 3))
        with open(self.log) as fh:
            self.assertIn("pg_restore --list", fh.read())

    def test_sidecar_is_required_and_must_match(self):
        url, _ = self.dump(self.PLAIN, sidecar=False)
        r = self.run_restore(
            "--verify-only",
            extra_env={"RESTORE_OBJECT": url, "RESTORE_REQUIRE_SHA256": "false"},
        )
        self.assertEqual(r.returncode, 1)
        self.assertIn("RESTORE_REQUIRE_SHA256=true", r.stdout)
        url, _ = self.dump(self.PLAIN, name="b.sql.gz", wrong_sum=True)
        r = self.run_restore("--verify-only", extra_env={"RESTORE_OBJECT": url})
        self.assertEqual(r.returncode, 1)
        self.assertIn("its .sha256 says", r.stdout)

    def test_truncated_and_foreign_dumps_fail(self):
        url, _ = self.dump(self.PLAIN.split(b"-- PostgreSQL database dump complete")[0])
        r = self.run_restore("--verify-only", extra_env={"RESTORE_OBJECT": url})
        self.assertEqual(r.returncode, 1)
        self.assertIn("truncated", r.stdout)
        url, _ = self.dump(b"not a dump\n", name="c.sql.gz")
        r = self.run_restore("--verify-only", extra_env={"RESTORE_OBJECT": url})
        self.assertIn("no pg_dump header", r.stdout)
        with open(os.path.join(self.store, "d.sql.gz"), "wb") as fh:
            fh.write(b"not gzip")
        with open(os.path.join(self.store, "d.sql.gz.sha256"), "w") as fh:
            fh.write(hashlib.sha256(b"not gzip").hexdigest() + "  d.sql.gz\n")
        r = self.run_restore(
            "--verify-only", extra_env={"RESTORE_OBJECT": "gs://bucket/d.sql.gz"}
        )
        self.assertIn("not a valid gzip stream", r.stdout)

    def test_arguments_and_the_full_restore_contract(self):
        r = self.run_restore(
            "--restore-everything", extra_env={"RESTORE_OBJECT": "gs://b/x"}
        )
        self.assertEqual(r.returncode, 2)
        r = self.run_restore(extra_env={"RESTORE_OBJECT": "gs://b/x"})
        self.assertNotEqual(r.returncode, 0)
        self.assertIn(
            "PGHOST", r.stderr
        )  # a full restore still needs the database environment

    def test_copies_are_byte_identical(self):
        first = read(os.path.join(REPO, RESTORE_COPIES[0]), "rb")
        for c in RESTORE_COPIES[1:]:
            self.assertEqual(read(os.path.join(REPO, c), "rb"), first, c)


@unittest.skipUnless(
    shutil.which("bash") and shutil.which("gzip"), "bash and gzip are required"
)
class BackupSidecarTest(unittest.TestCase):
    def test_backup_writes_the_sha256_sidecar(self):
        tmp = tempfile.mkdtemp(prefix="conformance-backup-")
        self.addCleanup(shutil.rmtree, tmp, True)
        store, bin_, hooks = (os.path.join(tmp, d) for d in ("store", "bin", "hooks"))
        for d in (store, bin_, hooks):
            os.makedirs(d)
        shutil.copy(os.path.join(REPO, "modules/planka/migrations/backup.sh"), hooks)
        with open(os.path.join(hooks, "axle-objects.sh"), "w") as fh:
            fh.write(FAKE_OBJECTS)
        for tool, body in (
            ("psql", "#!/usr/bin/env bash\necho 12\n"),
            (
                "pg_dump",
                '#!/usr/bin/env bash\nprintf -- "-- PostgreSQL database dump\\n"\n',
            ),
        ):
            p = os.path.join(bin_, tool)
            with open(p, "w") as fh:
                fh.write(body)
            os.chmod(p, 0o755)
        env = {
            "PATH": os.pathsep.join(GNU + [bin_, "/usr/bin", "/bin"]),
            "FAKE_STORE": store,
            "HOME": tmp,
            "PGHOST": "db",
            "PGPORT": "5432",
            "PGDATABASE": "planka",
            "PGUSER": "planka",
            "PGPASSWORD": "x",
            "BACKUP_BUCKET": "gs://bucket",
            "BACKUP_PREFIX": "tenant/modules/planka",
            "MODULE_VERSION": "1.2.3",
        }
        r = subprocess.run(
            ["bash", os.path.join(hooks, "backup.sh")],
            capture_output=True,
            text=True,
            env=env,
            timeout=60,
        )
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        result = json.loads(r.stdout.strip().splitlines()[-1])
        with open(os.path.join(store, "puts.log")) as fh:
            puts = fh.read().split("\n")
        self.assertEqual(puts[1], f"{result['object']}.sha256 text/plain")
        name = result["object"].rsplit("/", 1)[1]
        with open(os.path.join(store, name + ".sha256")) as fh:
            self.assertEqual(fh.read(), f"{result['sha256']}  {name}\n")
        with open(os.path.join(store, name), "rb") as fh:
            self.assertEqual(hashlib.sha256(fh.read()).hexdigest(), result["sha256"])

    def test_copies_are_byte_identical(self):
        first = read(os.path.join(REPO, BACKUP_COPIES[0]), "rb")
        for c in BACKUP_COPIES[1:]:
            self.assertEqual(read(os.path.join(REPO, c), "rb"), first, c)


class TestSpokeReportFlagTest(unittest.TestCase):
    def test_report_flag(self):
        with open(os.path.join(REPO, "tools/migrate/test-spoke.sh")) as fh:
            src = fh.read()
        self.assertIn('--report) REPORT_OUT="$2"; shift 2 ;;', src)
        self.assertIn('cp "$REPORT" "$REPORT_OUT"', src)
        if shutil.which("bash"):
            subprocess.run(
                ["bash", "-n", os.path.join(REPO, "tools/migrate/test-spoke.sh")],
                check=True,
            )


if __name__ == "__main__":
    unittest.main()
