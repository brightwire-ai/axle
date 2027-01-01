"""Docs and site sync.sh: mirror a published tree, refuse a bad generation, keep the served site."""

import os
import shutil
import subprocess
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
PREFIX = "published/"
MODULES = (
    ("docs", "modules/docs/sync/sync.sh", True),
    ("site", "modules/site/sync/sync.sh", False),
)
BUCKETS = (
    "example-bucket",
    "gs://example-bucket",
    "gs://example-bucket/",
    "az://acctdemo/site",
    "az://acctdemo/site/",
)
TREE = {
    f"{PREFIX}index.html": "home\n",
    f"{PREFIX}nested/page.html": "nested\n",
}

FAKE_OBJECTS = r"""
axle_objects_join() {
  local base=${1%/} key=${2#/}
  case "$base" in *://*) ;; *) base="gs://$base" ;; esac
  printf '%s/%s' "$base" "$key"
}
_fake_key() {
  local u=$1
  case "$u" in
    gs://*) u=${u#gs://}; printf '%s' "${u#*/}" ;;
    az://*) u=${u#az://}; u=${u#*/}; printf '%s' "${u#*/}" ;;
    *) printf '%s' "${u#*/}" ;;
  esac
}
axle_objects() {
  local cmd=$1 url=${2:-} dest=${3:-} key n appear after
  printf '%s %s\n' "$cmd" "$url" >> "$FAKE_LOG"
  key=$(_fake_key "$url")
  case "$cmd" in
    stat)
      if [ -f "$FAKE_STORE/fail-stat" ]; then echo "objects: stat failed" >&2; return 1; fi
      n=0; [ -f "$FAKE_STORE/stat-count" ] && n=$(cat "$FAKE_STORE/stat-count")
      n=$((n + 1)); echo "$n" > "$FAKE_STORE/stat-count"
      appear=0; [ -f "$FAKE_STORE/appear-after" ] && appear=$(cat "$FAKE_STORE/appear-after")
      [ "$n" -le "$appear" ] && return 0
      [ -f "$FAKE_STORE/generation" ] && cat "$FAKE_STORE/generation"
      ;;
    list)
      if [ -f "$FAKE_STORE/fail-list" ]; then echo "objects: list failed" >&2; return 1; fi
      [ -f "$FAKE_STORE/listing" ] && cat "$FAKE_STORE/listing"
      ;;
    get)
      n=0; [ -f "$FAKE_STORE/get-count" ] && n=$(cat "$FAKE_STORE/get-count")
      n=$((n + 1)); echo "$n" > "$FAKE_STORE/get-count"
      if [ -f "$FAKE_STORE/fail-get-after" ]; then
        after=$(cat "$FAKE_STORE/fail-get-after")
        if [ "$n" -gt "$after" ]; then echo "objects: get failed" >&2; return 1; fi
      fi
      [ -f "$FAKE_STORE/objects/$key" ] || { echo "objects: 404" >&2; return 1; }
      mkdir -p "$(dirname "$dest")"
      cp "$FAKE_STORE/objects/$key" "$dest"
      ;;
    *) echo "objects: unsupported $cmd" >&2; return 2 ;;
  esac
}
"""

SLEEP_STUB = """#!/usr/bin/env bash
printf '%s\\n' "${1:-}" >> "${SLEEP_LOG:?}"
n=$(wc -l < "$SLEEP_LOG" | tr -d ' ')
if [ -n "${SLEEP_HOOK:-}" ] && [ -x "$SLEEP_HOOK" ]; then
  "$SLEEP_HOOK" "$n" "${1:-}"
fi
if [ -n "${SLEEP_LIMIT:-}" ] && [ "$n" -ge "$SLEEP_LIMIT" ]; then
  kill -TERM "$PPID" 2>/dev/null || true
fi
exit 0
"""


def read(path, mode="r"):
    with open(path, mode) as fh:
        return fh.read()


def write(path, body, mode="w"):
    parent = os.path.dirname(path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    with open(path, mode) as fh:
        fh.write(body)


@unittest.skipUnless(shutil.which("bash"), "bash is required")
class ModuleSyncTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="conformance-sync-")
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def prepare(self, module, bucket="example-bucket"):
        name, rel, refuse = module
        self.module, self.refuse = name, refuse
        self.bucket = bucket
        self.hooks = os.path.join(self.tmp, name, "hooks")
        self.store = os.path.join(self.tmp, name, "store")
        self.bin = os.path.join(self.tmp, name, "bin")
        self.site = os.path.join(self.tmp, name, "site")
        self.log = os.path.join(self.tmp, name, "objects.log")
        self.sleep_log = os.path.join(self.tmp, name, "sleep.log")
        self.objects_txt = os.path.join(self.tmp, name, "objects.txt")
        for d in (self.hooks, self.store, self.bin, self.site):
            os.makedirs(d, exist_ok=True)
        src = read(os.path.join(REPO, rel))
        self.assertIn("/tmp/objects.txt", src)
        rewritten = src.replace("/tmp/objects.txt", self.objects_txt)
        self.assertNotIn("/tmp/objects.txt", rewritten)
        self.assertIn(self.objects_txt, rewritten)
        write(os.path.join(self.hooks, "sync.sh"), rewritten)
        write(os.path.join(self.hooks, "axle-objects.sh"), FAKE_OBJECTS)
        stub = os.path.join(self.bin, "sleep")
        write(stub, SLEEP_STUB)
        os.chmod(stub, 0o755)
        write(self.log, "")
        write(self.sleep_log, "")

    def publish(self, gen, files, listing=None):
        objects = os.path.join(self.store, "objects")
        if os.path.isdir(objects):
            shutil.rmtree(objects)
        os.makedirs(objects)
        for key, body in files.items():
            write(os.path.join(objects, key), body)
        write(os.path.join(self.store, "generation"), f"{gen}\n")
        lines = listing if listing is not None else list(files)
        write(
            os.path.join(self.store, "listing"), "".join(f"{line}\n" for line in lines)
        )
        for flag in ("fail-stat", "fail-list", "fail-get-after", "appear-after"):
            path = os.path.join(self.store, flag)
            if os.path.exists(path):
                os.remove(path)

    def flag(self, name, value=""):
        write(os.path.join(self.store, name), value)

    def run_sync(self, *args, extra_env=None, drop=(), timeout=10):
        env = {
            "PATH": os.pathsep.join([self.bin, "/usr/bin", "/bin"]),
            "HOME": self.tmp,
            "TMPDIR": self.tmp,
            "FAKE_STORE": self.store,
            "FAKE_LOG": self.log,
            "SLEEP_LOG": self.sleep_log,
            "SITE_BUCKET": self.bucket,
            "SITE_PREFIX": PREFIX,
            "SITE_ROOT": self.site,
            "WAIT_FOR_MANIFEST_SECONDS": "0",
        }
        env.update(extra_env or {})
        for key in drop:
            env.pop(key, None)
        return subprocess.run(
            ["bash", os.path.join(self.hooks, "sync.sh"), *args],
            capture_output=True,
            text=True,
            env=env,
            timeout=timeout,
        )

    def calls(self, cmd):
        return [ln for ln in read(self.log).splitlines() if ln.startswith(cmd + " ")]

    def generation(self):
        path = os.path.join(self.site, ".generation")
        return read(path).strip() if os.path.exists(path) else ""

    def current_target(self):
        current = os.path.join(self.site, "current")
        return os.path.realpath(current) if os.path.islink(current) else ""

    def served(self, rel):
        return os.path.join(self.site, "current", rel)

    def seed(self, gen="g1", files=None):
        files = TREE if files is None else files
        self.publish(gen, files)
        r = self.run_sync()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        write(self.log, "")
        write(self.sleep_log, "")
        for name in ("stat-count", "get-count"):
            path = os.path.join(self.store, name)
            if os.path.exists(path):
                os.remove(path)

    def snapshot(self):
        current = os.path.join(self.site, "current")
        files = {}
        if os.path.isdir(self.current_target()):
            for root, _, names in os.walk(self.current_target()):
                for name in names:
                    path = os.path.join(root, name)
                    files[os.path.relpath(path, self.current_target())] = read(path)
        return {
            "link": os.readlink(current) if os.path.islink(current) else None,
            "generation": self.generation(),
            "files": files,
        }

    def test_syncs_published_tree_for_each_bucket_form(self):
        for module in MODULES:
            for bucket in BUCKETS:
                with self.subTest(module=module[0], bucket=bucket):
                    self.prepare(module, bucket)
                    self.publish("g1", TREE)
                    r = self.run_sync()
                    self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
                    self.assertTrue(os.path.islink(os.path.join(self.site, "current")))
                    self.assertEqual(
                        self.current_target(),
                        os.path.realpath(os.path.join(self.site, "rel-g1")),
                    )
                    self.assertEqual(self.generation(), "g1")
                    self.assertEqual(read(self.served("index.html")), "home\n")
                    self.assertEqual(read(self.served("nested/page.html")), "nested\n")

    def test_required_variables_and_unknown_mode(self):
        for module in MODULES:
            with self.subTest(module=module[0]):
                self.prepare(module)
                self.publish("g1", TREE)
                for var in ("SITE_BUCKET", "SITE_PREFIX", "SITE_ROOT"):
                    r = self.run_sync(drop=(var,))
                    self.assertNotEqual(r.returncode, 0, var)
                    self.assertEqual(
                        self.calls("stat") + self.calls("list") + self.calls("get"),
                        [],
                    )
                r = self.run_sync("refresh")
                self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
                self.assertIn("once|loop", r.stdout)

    def test_same_generation_skips_list_and_download(self):
        for module in MODULES:
            with self.subTest(module=module[0]):
                self.prepare(module)
                self.seed()
                r = self.run_sync()
                self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
                self.assertEqual(self.calls("list"), [])
                self.assertEqual(self.calls("get"), [])
                self.assertEqual(self.generation(), "g1")

    def test_new_generation_replaces_omitted_files_and_old_release(self):
        for module in MODULES:
            with self.subTest(module=module[0]):
                self.prepare(module)
                first = dict(TREE)
                first[f"{PREFIX}extra.html"] = "extra\n"
                self.seed(files=first)
                self.publish("g2", TREE)
                r = self.run_sync()
                self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
                self.assertEqual(
                    self.current_target(),
                    os.path.realpath(os.path.join(self.site, "rel-g2")),
                )
                self.assertFalse(os.path.exists(self.served("extra.html")))
                self.assertEqual(read(self.served("index.html")), "home\n")
                rels = sorted(n for n in os.listdir(self.site) if n.startswith("rel-"))
                self.assertEqual(rels, ["rel-g2"])
                self.assertEqual(self.generation(), "g2")

    def test_skips_unsafe_listing_entries_and_keeps_spaces(self):
        for module in MODULES:
            with self.subTest(module=module[0]):
                self.prepare(module)
                files = dict(TREE)
                files[f"{PREFIX}notes and more.html"] = "spaced\n"
                listing = [
                    "",
                    f"{PREFIX}",
                    f"{PREFIX}nested/",
                    f"{PREFIX}../outside.html",
                    f"{PREFIX}nested/../../outside.html",
                    f"{PREFIX}/abs.html",
                    f"{PREFIX}notes and more.html",
                    f"{PREFIX}index.html",
                    f"{PREFIX}nested/page.html",
                ]
                self.publish("g1", files, listing=listing)
                r = self.run_sync()
                self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
                self.assertEqual(read(self.served("notes and more.html")), "spaced\n")
                downloaded = " ".join(self.calls("get"))
                self.assertNotIn("outside.html", downloaded)
                self.assertNotIn("abs.html", downloaded)
                leaked = []
                site = os.path.abspath(self.site)
                store = os.path.abspath(self.store)
                module_root = os.path.join(self.tmp, self.module)
                for root, _, names in os.walk(module_root):
                    here = os.path.abspath(root)
                    if here.startswith(site) or here.startswith(store):
                        continue
                    leaked.extend(
                        os.path.join(root, n) for n in names if n.endswith(".html")
                    )
                self.assertEqual(leaked, [])
                self.assertFalse(
                    os.path.exists(os.path.join(self.tmp, self.module, "outside.html"))
                )
                self.assertFalse(os.path.exists(os.path.join(self.site, "abs.html")))

    def test_refuses_generation_without_index_and_keeps_current(self):
        for module in MODULES:
            with self.subTest(module=module[0]):
                self.prepare(module)
                self.seed()
                before = self.snapshot()
                self.publish("g2", {f"{PREFIX}about.html": "about\n"})
                r = self.run_sync()
                self.assertNotEqual(r.returncode, 0, r.stdout + r.stderr)
                self.assertEqual(self.snapshot(), before)
                self.assertFalse(os.path.exists(os.path.join(self.site, "rel-g2.tmp")))
                self.assertFalse(os.path.exists(os.path.join(self.site, "rel-g2")))
                event = '{"type":"docs.sync.refuse","reason":"no-index-html"'
                if self.refuse:
                    self.assertIn(event, r.stdout)
                else:
                    self.assertNotIn("docs.sync.refuse", r.stdout)

    def test_storage_failure_keeps_current_then_recovers(self):
        for module in MODULES:
            with self.subTest(module=module[0]):
                self.prepare(module)
                self.seed()
                before = self.snapshot()
                self.publish("g2", TREE)
                self.flag("fail-list")
                r = self.run_sync()
                self.assertNotEqual(r.returncode, 0, r.stdout + r.stderr)
                self.assertEqual(self.snapshot(), before)
                os.remove(os.path.join(self.store, "fail-list"))
                self.flag("fail-get-after", "1\n")
                r = self.run_sync()
                self.assertNotEqual(r.returncode, 0, r.stdout + r.stderr)
                self.assertEqual(self.snapshot(), before)
                os.remove(os.path.join(self.store, "fail-get-after"))
                r = self.run_sync()
                self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
                self.assertEqual(self.generation(), "g2")
                self.assertEqual(read(self.served("index.html")), "home\n")

    def test_waits_for_manifest_in_ten_second_steps(self):
        for module in MODULES:
            with self.subTest(module=module[0]):
                self.prepare(module)
                self.publish("g1", TREE)
                self.flag("appear-after", "2\n")
                r = self.run_sync(extra_env={"WAIT_FOR_MANIFEST_SECONDS": "30"})
                self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
                self.assertEqual(read(self.sleep_log).splitlines(), ["10", "10"])
                waits = [ln for ln in r.stdout.splitlines() if "waiting for" in ln]
                self.assertEqual(len(waits), 1)
                self.assertEqual(self.generation(), "g1")

    def test_missing_manifest_fails_without_changing_content(self):
        for module in MODULES:
            with self.subTest(module=module[0]):
                self.prepare(module)
                self.seed()
                before = self.snapshot()
                os.remove(os.path.join(self.store, "generation"))
                r = self.run_sync(extra_env={"WAIT_FOR_MANIFEST_SECONDS": "0"})
                self.assertNotEqual(r.returncode, 0, r.stdout + r.stderr)
                self.assertEqual(read(self.sleep_log), "")
                self.assertEqual(self.snapshot(), before)
                r = self.run_sync(extra_env={"WAIT_FOR_MANIFEST_SECONDS": "20"})
                self.assertNotEqual(r.returncode, 0, r.stdout + r.stderr)
                self.assertEqual(read(self.sleep_log).splitlines(), ["10", "10"])
                self.assertEqual(self.snapshot(), before)
                write(self.sleep_log, "")
                self.flag("fail-stat")
                r = self.run_sync(extra_env={"WAIT_FOR_MANIFEST_SECONDS": "0"})
                self.assertNotEqual(r.returncode, 0, r.stdout + r.stderr)
                self.assertEqual(self.snapshot(), before)
                r = self.run_sync(extra_env={"WAIT_FOR_MANIFEST_SECONDS": "20"})
                self.assertNotEqual(r.returncode, 0, r.stdout + r.stderr)
                self.assertEqual(self.snapshot(), before)

    def test_loop_retries_then_skips_unchanged_generation(self):
        for module in MODULES:
            with self.subTest(module=module[0]):
                self.prepare(module)
                self.seed()
                self.publish("g2", {f"{PREFIX}about.html": "about\n"})
                hook = os.path.join(self.tmp, self.module, "sleep-hook.sh")
                gets_log = os.path.join(self.tmp, self.module, "gets.log")
                write(
                    hook,
                    "#!/usr/bin/env bash\n"
                    'if [ "$1" = 1 ]; then\n'
                    f"  printf 'g2\\n' > \"{self.store}/generation\"\n"
                    f'  printf \'%s\\n\' "{PREFIX}index.html" "{PREFIX}nested/page.html"'
                    f' > "{self.store}/listing"\n'
                    f'  mkdir -p "{self.store}/objects/{PREFIX}nested"\n'
                    f"  printf 'home\\n' > \"{self.store}/objects/{PREFIX}index.html\"\n"
                    f"  printf 'nested\\n' > \"{self.store}/objects/{PREFIX}nested/page.html\"\n"
                    "fi\n"
                    f'printf \'%s %s\\n\' "$1" "$(grep -c \'^get \' "{self.log}" || true)"'
                    f' >> "{gets_log}"\n',
                )
                os.chmod(hook, 0o755)
                r = self.run_sync(
                    "loop",
                    extra_env={
                        "SYNC_INTERVAL_SECONDS": "7",
                        "SLEEP_HOOK": hook,
                        "SLEEP_LIMIT": "3",
                        "WAIT_FOR_MANIFEST_SECONDS": "0",
                    },
                )
                self.assertIn(r.returncode, (-15, 143), r.stdout + r.stderr)
                self.assertIn("sync failed; retrying in 7s", r.stdout)
                self.assertEqual(read(self.sleep_log).splitlines(), ["7", "7", "7"])
                self.assertEqual(self.generation(), "g2")
                self.assertEqual(read(self.served("index.html")), "home\n")
                gets = [tuple(ln.split()) for ln in read(gets_log).splitlines()]
                self.assertEqual(gets[0][0], "1")
                self.assertGreater(int(gets[1][1]), int(gets[0][1]))
                self.assertEqual(gets[2][1], gets[1][1])


if __name__ == "__main__":
    unittest.main()
