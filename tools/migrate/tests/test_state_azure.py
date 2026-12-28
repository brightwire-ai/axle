"""export-state.sh --source axle and import-state.sh --provider azure (plan unit A12) against stub clusters.

The source gateway pod's sidecar and the target import Job read and write local directories standing in for the
state PVC; az, azcopy and curl are stubs and gcloud is never needed.
"""

import hashlib
import io
import json
import sys
import tarfile
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from migrate_stubs import Harness, write_yaml  # noqa: E402

IMAGE = "registry.example.com/axle/module-tools@sha256:" + "a" * 64
NODE = "aks-user-12345678-vmss000001"


def tree(root, files):
    for rel, body in files.items():
        p = root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(body if isinstance(body, bytes) else body.encode())


class StateAzure(unittest.TestCase):
    def setUp(self):
        h = self.h = Harness(self)
        self.src = h.tmp / "pods/src-gw"
        tree(
            self.src / "state",
            {
                "overlay/agents.local.json5": "{entries: {main: {}}}",
                "overlay/mcp.local.json5": "{}",
                "workspace/AGENTS.md": "# agents",
                "workspace/MEMORY.md": "The quarterly review moved to Thursdays.\n",
                "workspace/personas/main/SOUL.md": "soul",
                "workspace/personas/main/memory/2026-10-01.md": "note",
                "memory/main.sqlite": "index",
                "memory/main.sqlite-wal": "wal",
                "mempalace/palace/chroma.sqlite3": b"chroma",
                "mempalace/palace/0f8e2a6c-1111-2222-3333-444455556666/data_level0.bin": b"hnsw",
                "mempalace/palace-legacy/chroma.sqlite3": b"old",
                "mempalace/config.json": "{}",
                "runtime/cron/jobs.json": '{"jobs": [{"name": "remind-me"}]}',
                "runtime/cron/runs/remind-me.jsonl": "{}",
                "runtime/logs/gateway.log": "log",
                "runtime/identity/device.json": "{}",
                "sessions/s1.jsonl": "session",
                "tenant-skills/my-skill/SKILL.md": "# skill",
            },
        )
        h.add_pod(
            "source",
            "spoke-alpha",
            name="gateway-src-0",
            labels={"axle.dev/component": "gateway"},
            containers=["gateway", "sidecar"],
            root=str(self.src),
        )
        h.namespace("source", "spoke-alpha")["configmaps"] = {
            "openclaw-base": {"openclaw.json": '{"agents": {}}'}
        }
        self.pvc = h.tmp / "pods/tgt-pvc"
        (self.pvc / "state/overlay").mkdir(parents=True)
        (self.pvc / "state/overlay/agents.local.json5").write_text("{seeded: true}")
        h.add_pod(
            "target",
            "spoke-alpha",
            name="gateway-tgt-0",
            labels={"axle.dev/component": "gateway"},
            containers=["gateway", "sidecar"],
            node=NODE,
            volumes=[
                {
                    "name": "state",
                    "persistentVolumeClaim": {"claimName": "openclaw-state"},
                }
            ],
            root=str(self.pvc),
        )
        h.fixture["clusters"]["target"].update(jobRoot=str(self.pvc), jobNode=NODE)
        write_yaml(
            h.fleet / "spokes/alpha/values.yaml",
            {"sidecar": {"backupBucket": "az://stax1/alpha-backups"}},
        )
        write_yaml(
            h.fleet / "spokes/alpha/modules.yaml",
            {"modules": [{"name": "planka", "values": {"tools": {"image": IMAGE}}}]},
        )
        h.kv_put("kv-ax1-platform", "platform--control-api--HUB-TOKEN", "hub-secret")
        routes = h.tmp / "routes.json"
        routes.write_text(
            json.dumps(
                [
                    {
                        "match": "/directives",
                        "method": "POST",
                        "code": 201,
                        "body": {"id": "d1", "status": "queued"},
                    }
                ]
            )
        )
        h.env["CURL_ROUTES"] = str(routes)

    def test_export_axle_source_then_import_on_aks(self):
        h = self.h
        r = h.run(
            "export-state.sh",
            "alpha",
            "--source",
            "axle",
            "--to",
            "az://stax1/alpha-backups/migrate/run1",
        )
        self.assertEqual(r.returncode, 0, r.stderr[-4000:])
        snap = h.tmp / "migrate/alpha/state/20261023T120000Z"
        t = snap / "tree"
        for rel in (
            "agents.local.json5",
            "mcp.local.json5",
            "openclaw.json",
            "workspace/MEMORY.md",
            "agents/main/workspace/SOUL.md",
            "agents/main/workspace/memory/2026-10-01.md",
            "mempalace/palace/chroma.sqlite3",
            "mempalace/palace/0f8e2a6c-1111-2222-3333-444455556666/data_level0.bin",
            "mempalace/palace-legacy/chroma.sqlite3",
            "runtime/cron/jobs.json",
            "workspace/skills/my-skill/SKILL.md",
        ):
            self.assertTrue((t / rel).is_file(), rel)
        for rel in (
            "memory/main.sqlite",
            "memory/main.sqlite-wal",
            "runtime/cron/runs",
            "runtime/logs",
            "runtime/identity",
            "sessions",
        ):
            self.assertFalse((t / rel).exists(), rel)
        man = json.loads((snap / "manifest.json").read_text())
        self.assertEqual(man["source"], "axle")
        self.assertIn("mempalace", man["trees"])
        self.assertIn("runtime/cron", man["trees"])
        for name in ("state-classes.tar.gz", "manifest.json", "manifest.sha256"):
            b = h.blob("stax1", "alpha-backups", f"migrate/run1/{name}")
            self.assertTrue(b.is_file(), name)
            self.assertTrue(
                h.blob("stax1", "alpha-backups", f"migrate/run1/{name}.sha256")
                .read_text()
                .startswith(hashlib.sha256(b.read_bytes()).hexdigest())
            )
        calls = h.calls()
        self.assertIn(
            "kubectl ctx=source -n spoke-alpha exec gateway-src-0 -c sidecar", calls
        )
        self.assertNotIn("ctx=target", calls)
        self.assertNotIn("gcloud", calls)

        h.log.write_text("")
        r = h.run(
            "import-state.sh",
            "alpha",
            "--provider",
            "azure",
            "--restart",
            "--fleet-dir",
            str(h.fleet),
        )
        self.assertEqual(r.returncode, 0, r.stderr[-4000:])
        s = self.pvc / "state"
        self.assertEqual(
            (s / "mempalace/palace/chroma.sqlite3").read_bytes(),
            b"chroma",
            "the live palace stays live",
        )
        self.assertEqual(
            (s / "mempalace/palace-legacy/chroma.sqlite3").read_bytes(), b"old"
        )
        self.assertTrue(
            (
                s
                / "mempalace/palace/0f8e2a6c-1111-2222-3333-444455556666/data_level0.bin"
            ).is_file()
        )
        self.assertEqual(
            json.loads((s / "runtime/cron/jobs.json").read_text())["jobs"][0]["name"],
            "remind-me",
        )
        self.assertTrue((s / "workspace/personas/main/memory/2026-10-01.md").is_file())
        self.assertTrue((s / "tenant-skills/my-skill/SKILL.md").is_file())
        self.assertEqual(
            (s / "overlay/agents.local.json5").read_text(),
            "{entries: {main: {}}}",
            "the snapshot overlay without convert-overlay.py",
        )
        self.assertEqual(
            (s / "overlay/.agents.local.json5.legacy-import-prev").read_text(),
            "{seeded: true}",
        )
        self.assertFalse((s / "sessions").exists())
        job = next((h.tmp / "applied").glob("*.yaml")).read_text()
        self.assertIn("nodeAffinity:", job)
        self.assertIn(f'values: ["{NODE}"]', job)
        self.assertNotIn("podAffinity", job)
        self.assertIn(f"image: {IMAGE}", job)
        last = json.loads((h.tmp / "migrate/alpha/import/last-import.json").read_text())
        self.assertEqual(
            (last["provider"], last["sourceKind"], last["verified"]),
            ("azure", "axle", True),
        )
        calls = h.calls()
        self.assertIn(
            "az keyvault secret show vault=kv-ax1-platform name=platform--control-api--HUB-TOKEN",
            calls,
        )
        self.assertIn(
            f"/api/tenants/alpha/directives auth={hashlib.sha256(b'hub-secret').hexdigest()[:12]}",
            calls,
        )
        self.assertNotIn("gcloud", calls)
        self.assertNotIn("ctx=source", calls)

    def test_copy_latest_source_backup_then_restore_it(self):
        h = self.h
        write_yaml(
            h.source_fleet / "spokes/alpha/values.yaml",
            {"sidecar": {"backupBucket": "src-proj-alpha-backups"}},
        )
        data = self.tar_gz({"workspace/MEMORY.md": "from the GKE backup"})
        src = h.gcs("src-proj-alpha-backups", "alpha")
        src.mkdir(parents=True)
        (src / "state-2026-10-20T00-00-00-000Z.tar.gz").write_bytes(b"old")
        (src / "state-2026-10-22T06-00-00-000Z.tar.gz").write_bytes(data)
        (src / "state-2026-10-22T06-00-00-000Z.manifest.json").write_text(
            json.dumps({"sha256": hashlib.sha256(data).hexdigest(), "bytes": len(data)})
        )
        h.blob("stax1", "alpha-backups").mkdir(parents=True)
        r = h.run(
            "export-state.sh",
            "alpha",
            "--source",
            "axle",
            "--no-upload",
            "--copy-latest-backup",
        )
        self.assertEqual(r.returncode, 0, r.stderr[-4000:])
        self.assertEqual(
            h.blob(
                "stax1", "alpha-backups", "alpha/state-2026-10-22T06-00-00-000Z.tar.gz"
            ).read_bytes(),
            data,
        )
        self.assertTrue(
            h.blob(
                "stax1",
                "alpha-backups",
                "alpha/state-2026-10-22T06-00-00-000Z.manifest.json",
            ).is_file()
        )
        self.assertIn(
            "gcloud cfg=gcloud-source storage cp gs://src-proj-alpha-backups/alpha/state-2026-10-22T06-00-00-000Z.tar.gz",
            h.calls(),
        )
        r = h.run(
            "import-state.sh",
            "alpha",
            "--provider",
            "azure",
            "--from-backup",
            "latest",
            "--image",
            IMAGE,
        )
        self.assertEqual(r.returncode, 0, r.stderr[-4000:])
        self.assertEqual(
            (self.pvc / "state/workspace/MEMORY.md").read_text(), "from the GKE backup"
        )

    def test_gcp_paths_keep_gcs_pod_affinity_and_secret_manager(self):
        h = self.h
        write_yaml(
            h.fleet / "spokes/alpha/values.yaml",
            {"sidecar": {"backupBucket": "axle-proj-alpha-backups"}},
        )
        h.gcs("axle-proj-alpha-backups").mkdir(parents=True)
        h.sm_put("axle-proj", "platform--control-api--HUB_TOKEN", "gcp-hub")
        r = h.run("export-state.sh", "alpha", "--source", "axle")
        self.assertEqual(r.returncode, 0, r.stderr[-4000:])
        for name in ("state-classes.tar.gz", "manifest.json", "manifest.sha256"):
            self.assertTrue(
                h.gcs(
                    "axle-proj-alpha-backups", f"migrate/20261023T120000Z/{name}"
                ).is_file(),
                name,
            )
            self.assertTrue(
                h.gcs(
                    "axle-proj-alpha-backups", f"migrate/20261023T120000Z/{name}.sha256"
                ).is_file(),
                name,
            )
        h.log.write_text("")
        r = h.run("import-state.sh", "alpha", "--restart")
        self.assertEqual(r.returncode, 0, r.stderr[-4000:])
        job = next((h.tmp / "applied").glob("*.yaml")).read_text()
        self.assertIn("podAffinity:", job)
        self.assertNotIn("nodeAffinity", job)
        calls = h.calls()
        self.assertIn(
            "gcloud cfg=gcloud-axle secrets versions access latest --secret platform--control-api--HUB_TOKEN",
            calls,
        )
        self.assertIn(f"auth={hashlib.sha256(b'gcp-hub').hexdigest()[:12]}", calls)
        self.assertNotIn("az ", calls)
        self.assertEqual(
            (self.pvc / "state/mempalace/palace/chroma.sqlite3").read_bytes(), b"chroma"
        )

    def test_upload_store_errors_fail_closed_and_an_absent_bucket_keeps_the_archive(
        self,
    ):
        h = self.h
        # the target container does not exist yet: nothing uploaded, the archive is the export and stays local
        r = h.run("export-state.sh", "alpha", "--source", "axle")
        self.assertEqual(r.returncode, 0, r.stderr[-4000:])
        self.assertIn("archives stay local", r.stderr)
        snap = h.tmp / "migrate/alpha/state/20261023T120000Z"
        self.assertTrue(
            (snap / "state-classes.tar.gz").is_file(),
            "archive kept when nothing was uploaded",
        )
        self.assertFalse((snap / "uploaded-to").exists())
        # an expired login is not "not provisioned": the run stops instead of reporting a missing bucket
        h.blob("stax1", "alpha-backups").mkdir(parents=True)
        r = h.run(
            "export-state.sh",
            "alpha",
            "--source",
            "axle",
            env={"AZ_CONTAINER_FAIL": "1", "TS": "20261023T130000Z"},
        )
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("cannot ask whether the backup bucket", r.stderr)
        self.assertFalse(list(h.blob("stax1", "alpha-backups").rglob("*")))
        # the container exists: uploaded, then the local copy goes
        r = h.run(
            "export-state.sh",
            "alpha",
            "--source",
            "axle",
            env={"TS": "20261023T140000Z"},
        )
        self.assertEqual(r.returncode, 0, r.stderr[-4000:])
        self.assertTrue(
            h.blob(
                "stax1",
                "alpha-backups",
                "migrate/20261023T140000Z/state-classes.tar.gz",
            ).is_file()
        )
        self.assertFalse(
            (
                h.tmp / "migrate/alpha/state/20261023T140000Z/state-classes.tar.gz"
            ).exists()
        )

    def test_copy_latest_backup_never_writes_into_the_source_prefix(self):
        # FLEET_DIR still names the source fleet (no target installation yet): the copy would rewrite the source's
        # own backup objects and add .sha256 sidecars beside them
        h = self.h
        for fleet in (h.source_fleet, h.fleet):
            write_yaml(
                fleet / "spokes/alpha/values.yaml",
                {"sidecar": {"backupBucket": "src-proj-alpha-backups"}},
            )
        data = self.tar_gz({"workspace/MEMORY.md": "from the GKE backup"})
        src = h.gcs("src-proj-alpha-backups", "alpha")
        src.mkdir(parents=True)
        (src / "state-2026-10-22T06-00-00-000Z.tar.gz").write_bytes(data)
        (src / "state-2026-10-22T06-00-00-000Z.manifest.json").write_text(
            json.dumps({"sha256": hashlib.sha256(data).hexdigest(), "bytes": len(data)})
        )
        before = sorted(p.name for p in src.iterdir())
        r = h.run(
            "export-state.sh",
            "alpha",
            "--source",
            "axle",
            "--no-upload",
            "--copy-latest-backup",
        )
        self.assertEqual(r.returncode, 0, r.stderr[-4000:])
        self.assertIn("is the source's own prefix", r.stderr)
        self.assertEqual(sorted(p.name for p in src.iterdir()), before)
        self.assertNotIn("storage cp /", h.calls())

    @staticmethod
    def tar_gz(files):
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w:gz") as tf:
            for rel, body in files.items():
                info = tarfile.TarInfo(rel)
                data = body.encode()
                info.size = len(data)
                info.mtime = int(time.time())
                tf.addfile(info, io.BytesIO(data))
        return buf.getvalue()

    def archive(self, name, files, manifest_sha=None):
        data = self.tar_gz(files)
        base = self.h.blob("stax1", "alpha-backups", "alpha")
        base.mkdir(parents=True, exist_ok=True)
        (base / f"{name}.tar.gz").write_bytes(data)
        (base / f"{name}.manifest.json").write_text(
            json.dumps(
                {
                    "slug": "alpha",
                    "bytes": len(data),
                    "sha256": manifest_sha or hashlib.sha256(data).hexdigest(),
                    "trees": sorted({k.split("/")[0] for k in files}),
                }
            )
        )

    def test_from_backup_restores_the_newest_verified_archive(self):
        h = self.h
        self.archive("state-2026-10-21T00-00-00-000Z", {"workspace/MEMORY.md": "older"})
        self.archive(
            "state-2026-10-22T06-00-00-000Z",
            {
                "workspace/MEMORY.md": "newest",
                "overlay/agents.local.json5": "{backup: 1}",
                "mempalace/palace/chroma.sqlite3": "pal",
                "tenant-skills/s/SKILL.md": "x",
            },
        )
        r = h.run(
            "import-state.sh",
            "alpha",
            "--provider",
            "azure",
            "--from-backup",
            "latest",
            "--image",
            IMAGE,
            env={"IMPORT_AFFINITY": "pod"},
        )
        self.assertEqual(r.returncode, 0, r.stderr[-4000:])
        s = self.pvc / "state"
        self.assertEqual((s / "workspace/MEMORY.md").read_text(), "newest")
        self.assertEqual((s / "overlay/agents.local.json5").read_text(), "{backup: 1}")
        self.assertEqual((s / "mempalace/palace/chroma.sqlite3").read_text(), "pal")
        self.assertIn(
            "backup verified: az://stax1/alpha-backups/alpha/state-2026-10-22T06-00-00-000Z.tar.gz",
            r.stderr,
        )
        job = next((h.tmp / "applied").glob("*.yaml")).read_text()
        self.assertIn(
            "podAffinity:", job, "IMPORT_AFFINITY=pod keeps the pod-affinity form"
        )
        last = json.loads((h.tmp / "migrate/alpha/import/last-import.json").read_text())
        self.assertEqual(last["sourceKind"], "backup")

    def test_from_backup_refuses_a_sha256_mismatch(self):
        h = self.h
        self.archive(
            "state-2026-10-22T06-00-00-000Z",
            {"workspace/MEMORY.md": "x"},
            manifest_sha="0" * 64,
        )
        r = h.run(
            "import-state.sh",
            "alpha",
            "--provider",
            "azure",
            "--from-backup",
            "az://stax1/alpha-backups/alpha/state-2026-10-22T06-00-00-000Z.tar.gz",
            "--image",
            IMAGE,
        )
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("does not match its manifest", r.stderr)
        self.assertFalse(
            (h.tmp / "applied").exists(), "no Job before the archive is verified"
        )
        self.assertFalse((self.pvc / "state/workspace").exists())


if __name__ == "__main__":
    unittest.main()
