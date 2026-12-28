"""lib/common.sh provider helpers and lib/objects.sh against stub az/azcopy/gcloud (plan unit A12)."""

import base64
import hashlib
import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from migrate_stubs import Harness, write_yaml  # noqa: E402


class ObjectsAzure(unittest.TestCase):
    def setUp(self):
        self.h = Harness(self)
        write_yaml(
            self.h.fleet / "spokes/alpha/values.yaml",
            {"sidecar": {"backupBucket": "az://stax1/alpha-backups"}},
        )
        write_yaml(
            self.h.fleet / "spokes/alpha/pulse-values.yaml",
            {"pulse": {"config": {"docsBucket": "az://stax1/alpha-docs"}}},
        )
        write_yaml(
            self.h.source_fleet / "spokes/alpha/values.yaml",
            {"sidecar": {"backupBucket": "src-proj-alpha-backups"}},
        )

    def sh(self, snippet, **env):
        r = self.h.bash(snippet, env=env)
        self.assertEqual(r.returncode, 0, r.stderr[-3000:])
        return r.stdout

    def test_tenant_object_url_reads_fleet_values(self):
        out = self.sh(
            'for p in backups docs dashboards filemanager; do tenant_object_url alpha "$p"; done; '
            'for p in backups docs filemanager; do source_object_url "$p"; done',
            AXLE_CLOUD_PROVIDER="azure",
        ).split()
        self.assertEqual(
            out,
            [
                "az://stax1/alpha-backups",
                "az://stax1/alpha-docs",
                "az://stax1/alpha-dashboards",
                "az://stax1/alpha-filemanager",
                "gs://src-proj-alpha-backups",
                "gs://src-proj-alpha-docs",
                "gs://src-proj-alpha-filemanager",
            ],
        )
        # azure never composes <project>-<slug>-<purpose>; gcp keeps the old composition as the fallback
        r = self.h.bash(
            "tenant_object_url beta backups", env={"AXLE_CLOUD_PROVIDER": "azure"}
        )
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("no backups object URL for beta", r.stderr)
        self.assertEqual(
            self.sh("tenant_object_url beta backups").strip(),
            "gs://axle-proj-beta-backups",
        )

    def test_kv_locate_int_names(self):
        vault = self.h.tenant_vault()
        out = self.sh(
            'kv_locate int--planka--alpha--API_KEY; echo "$KV_VAULT $KV_NAME"; kv_locate int--ms-teams--hub--CLIENT_ID; echo "$KV_VAULT $KV_NAME"; '
            'kv_locate tenant--alpha--TENANT_MSTEAMS_APP_ID; echo "$KV_VAULT $KV_NAME"'
        ).splitlines()
        self.assertEqual(
            out,
            [
                f"{vault} int--planka--API-KEY",
                "kv-ax1-platform int--ms-teams--hub--CLIENT-ID",
                f"{vault} tenant--TENANT-MSTEAMS-APP-ID",
            ],
        )

    def test_put_get_sync_verify_on_blob(self):
        d = self.h.tmp / "stage"
        (d / "sub").mkdir(parents=True)
        (d / "a.json").write_text('{"a":1}')
        (d / "sub" / "b c.txt").write_text("bee")
        f = self.h.tmp / "dump.sql.gz"
        f.write_bytes(b"\x1f\x8bdump")
        self.sh(
            f'obj_put "{f}" az://stax1/alpha-backups/alpha/modules/planka/legacy-1.sql.gz'
        )
        blob = self.h.blob(
            "stax1", "alpha-backups", "alpha/modules/planka/legacy-1.sql.gz"
        )
        self.assertEqual(blob.read_bytes(), b"\x1f\x8bdump")
        side = self.h.blob(
            "stax1", "alpha-backups", "alpha/modules/planka/legacy-1.sql.gz.sha256"
        ).read_text()
        want = hashlib.sha256(b"\x1f\x8bdump").hexdigest()
        self.assertEqual(side, f"{want}  legacy-1.sql.gz\n")
        self.assertIn("put-md5=True login=AZCLI", self.h.calls())
        # get verifies the sidecar; a tampered object is refused
        self.sh(
            f'obj_get az://stax1/alpha-backups/alpha/modules/planka/legacy-1.sql.gz "{self.h.tmp}/back"'
        )
        blob.write_bytes(b"tampered")
        r = self.h.bash(
            f'obj_get az://stax1/alpha-backups/alpha/modules/planka/legacy-1.sql.gz "{self.h.tmp}/back2"'
        )
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("its .sha256 says", r.stderr)
        # sync + verify: names and MD5s match; keys with spaces survive the https URL
        self.h.blob("stax1", "alpha-docs").mkdir(parents=True)
        self.sh(f'obj_sync "{d}" az://stax1/alpha-docs/documents')
        self.assertTrue(
            self.h.blob("stax1", "alpha-docs", "documents/sub/b c.txt").is_file()
        )
        out = self.sh(
            f'obj_verify "{d}" az://stax1/alpha-docs/documents "{self.h.tmp}/verify.json"; obj_ls az://stax1/alpha-docs/documents'
        )
        rep = json.loads((self.h.tmp / "verify.json").read_text())
        self.assertTrue(rep["ok"], rep)
        self.assertEqual((rep["localFiles"], rep["remoteFiles"]), (2, 2))
        self.assertIn("a.json\nsub/b c.txt", out)
        # a different remote object and a missing one fail the comparison
        (self.h.tmp / "blob/.md5/stax1/alpha-docs/documents/a.json").write_text(
            base64.b64encode(b"0" * 16).decode()
        )
        (d / "new.txt").write_text("n")
        r = self.h.bash(
            f'obj_verify "{d}" az://stax1/alpha-docs/documents "{self.h.tmp}/verify2.json"'
        )
        self.assertNotEqual(r.returncode, 0)
        rep = json.loads((self.h.tmp / "verify2.json").read_text())
        self.assertEqual((rep["missing"], rep["mismatched"]), (["new.txt"], ["a.json"]))
        self.assertNotIn("gcloud", self.h.calls())

    def test_protect_prefixes_keep_target_builder_output(self):
        d = self.h.tmp / "docs"
        (d / "website" / "dev").mkdir(parents=True)
        (d / "website" / "source").mkdir()
        (d / "wiki").mkdir()
        (d / "website" / "dev" / "old.html").write_text("gke page")
        (d / "website" / "source" / "page.md").write_text("source")
        (d / "wiki" / "page.md").write_text("wiki")
        built = self.h.blob("stax1", "alpha-docs", "documents/website/dev/index.html")
        built.parent.mkdir(parents=True)
        built.write_text("aks page")
        env = {"OBJECTS_PROTECT_PREFIXES": "website/dev/,website/prod/,site/"}
        self.sh(f'obj_sync "{d}" az://stax1/alpha-docs/documents', **env)
        self.assertEqual(built.read_text(), "aks page")
        self.assertFalse(
            self.h.blob(
                "stax1", "alpha-docs", "documents/website/dev/old.html"
            ).exists()
        )
        self.assertEqual(
            self.h.blob(
                "stax1", "alpha-docs", "documents/website/source/page.md"
            ).read_text(),
            "source",
        )
        self.assertEqual(
            self.h.blob("stax1", "alpha-docs", "documents/wiki/page.md").read_text(),
            "wiki",
        )
        self.sh(
            f'obj_verify "{d}" az://stax1/alpha-docs/documents "{self.h.tmp}/protect.json"',
            **env,
        )
        rep = json.loads((self.h.tmp / "protect.json").read_text())
        self.assertTrue(rep["ok"], rep)
        self.assertNotIn("website/dev/index.html", rep["extraRemote"])
        self.assertNotIn("website/dev/old.html", rep["missing"])
        (d / "wiki" / "page.md").write_text("changed")
        r = self.h.bash(
            f'obj_verify "{d}" az://stax1/alpha-docs/documents "{self.h.tmp}/protect2.json"',
            env=env,
        )
        self.assertNotEqual(r.returncode, 0)
        rep = json.loads((self.h.tmp / "protect2.json").read_text())
        self.assertEqual(rep["mismatched"], ["wiki/page.md"])

    def test_get_without_sidecar_and_with_a_lookup_error(self):
        f = self.h.tmp / "plain"
        f.write_text("no sidecar")
        for url in (
            "az://stax1/alpha-backups/alpha/plain.txt",
            "gs://axle-proj-alpha-backups/alpha/plain.txt",
        ):
            self.sh(
                f'obj_cp "{f}" {url}; obj_get {url} "{self.h.tmp}/got"; rc=0; obj_exists {url}.sha256 || rc=$?; echo "absent=$rc"'
            )
            self.assertEqual((self.h.tmp / "got").read_text(), "no sidecar")
        out = self.sh(
            'rc=0; obj_exists az://stax1/alpha-backups/alpha/plain.txt.sha256 || rc=$?; echo "rc=$rc"'
        )
        self.assertEqual(out.strip(), "rc=1")
        # a store that cannot be asked is not a missing sidecar: the download fails instead of skipping the check
        for url, env in (
            ("az://stax1/alpha-backups/alpha/plain.txt", {"AZ_EXISTS_FAIL": "1"}),
            ("gs://axle-proj-alpha-backups/alpha/plain.txt", {"GCS_LS_FAIL": "1"}),
        ):
            r = self.h.bash(f'obj_get {url} "{self.h.tmp}/got2"', env=env)
            self.assertNotEqual(r.returncode, 0, url)
            self.assertIn("objects: cannot stat", r.stderr)

    def test_list_fails_closed_when_the_store_cannot_be_asked(self):
        # an empty prefix lists as []; a refused listing returns 2 with the store's last line, never an empty list
        self.assertEqual(
            self.sh("obj_list_json az://stax1/alpha-backups/alpha").strip(), "[]"
        )
        self.assertEqual(
            self.sh("obj_list_json gs://axle-proj-alpha-backups/alpha").strip(), "[]"
        )
        for url, env in (
            ("az://stax1/alpha-backups/alpha", {"AZ_LIST_FAIL": "1"}),
            ("gs://axle-proj-alpha-backups/alpha", {"GCS_LIST_FAIL": "1"}),
        ):
            r = self.h.bash(
                f'rc=0; obj_list_json {url} || rc=$?; echo "rc=$rc"', env=env
            )
            self.assertEqual(r.stdout.strip(), "rc=2", url)
            self.assertIn("objects: cannot list", r.stderr)
            self.assertNotIn("[]", r.stdout)

    def test_azcopy_refusal_names_the_role(self):
        # a 403 from Blob reaches the caller as a failure with the missing role, never as a silent success
        f = self.h.tmp / "x.sql.gz"
        f.write_bytes(b"x")
        r = self.h.bash(
            f'obj_put "{f}" az://stax1/alpha-backups/alpha/x.sql.gz',
            env={"AZCOPY_FAIL": "403"},
        )
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("Storage Blob Data Contributor", r.stderr)
        self.assertFalse(
            self.h.blob("stax1", "alpha-backups", "alpha/x.sql.gz").exists()
        )

    def test_gs_paths_use_the_profile(self):
        self.h.gcs("src-proj-alpha-docs").mkdir(parents=True)
        (self.h.gcs("src-proj-alpha-docs") / "x.json").write_text("{}")
        d = self.h.tmp / "down"
        out = self.sh(
            f'obj_src obj_sync_down gs://src-proj-alpha-docs "{d}"; obj_src obj_ls gs://src-proj-alpha-docs; obj_bucket_exists gs://src-proj-alpha-docs && echo exists'
        )
        self.assertEqual((d / "x.json").read_text(), "{}")
        self.assertIn("x.json\nexists", out)
        self.assertIn("gcloud cfg=gcloud-source storage rsync", self.h.calls())
        self.assertNotIn("azcopy", self.h.calls())

    def test_bucket_exists_tells_absent_from_unaskable(self):
        # 0 exists, 1 absent, 2 the store could not be asked: an expired login is never "not provisioned"
        self.h.gcs("src-proj-alpha-docs").mkdir(parents=True)
        self.h.blob("stax1", "alpha-docs").mkdir(parents=True)
        probe = 'rc=0; obj_bucket_exists {} || rc=$?; echo "rc=$rc"'
        for url, env, want in (
            ("gs://src-proj-alpha-docs/x", {}, "rc=0"),
            ("gs://src-proj-alpha-nope/x", {}, "rc=1"),
            ("gs://src-proj-alpha-docs/x", {"GCS_LS_FAIL": "1"}, "rc=2"),
            ("az://stax1/alpha-docs/x", {}, "rc=0"),
            ("az://stax1/alpha-nope/x", {}, "rc=1"),
            ("az://stax1/alpha-docs/x", {"AZ_CONTAINER_FAIL": "1"}, "rc=2"),
        ):
            r = self.h.bash(probe.format(url), env=env)
            self.assertEqual(r.stdout.strip(), want, (url, env, r.stderr[-500:]))
            if want == "rc=2":
                self.assertIn("objects: cannot ask", r.stderr)

    def test_gs_listing_keeps_live_generations_with_hashes(self):
        # tenant buckets are versioned and CMEK-encrypted: the listing must drop noncurrent generations and fetch
        # the MD5s, or obj_ls repeats names and obj_verify sees objects without an MD5
        b = self.h.gcs("src-proj-alpha-docs")
        (b / "site").mkdir(parents=True)
        (b / "site/index.html").write_text("<h1>live</h1>")
        (b / "home.md").write_text("# home")
        env = {"GCS_CMEK": "1", "GCS_NONCURRENT": "1"}
        r = self.h.bash("obj_src obj_ls gs://src-proj-alpha-docs", env=env)
        self.assertEqual(
            r.stdout.split(), ["home.md", "site/index.html"], r.stderr[-500:]
        )
        r = self.h.bash("obj_src obj_list_json gs://src-proj-alpha-docs", env=env)
        got = {o["name"]: o["md5"] for o in json.loads(r.stdout)}
        self.assertEqual(
            got["home.md"], base64.b64encode(hashlib.md5(b"# home").digest()).decode()
        )
        r = self.h.bash(
            f'obj_src obj_verify "{b}" gs://src-proj-alpha-docs "{self.h.tmp}/v.json"',
            env=env,
        )
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr[-500:])
        rep = json.loads((self.h.tmp / "v.json").read_text())
        self.assertEqual(
            (rep["remoteFiles"], rep["remoteWithoutMd5"], rep["ok"]), (2, [], True)
        )


if __name__ == "__main__":
    unittest.main()
