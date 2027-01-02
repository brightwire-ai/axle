"""import-state.sh refuses archive members that would escape the staging directory."""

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


def tar_gz_members(members):
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        for info, data in members:
            tf.addfile(info, io.BytesIO(data) if data is not None else None)
    return buf.getvalue()


def file_member(name, body=b"payload"):
    info = tarfile.TarInfo(name)
    info.size = len(body)
    info.mtime = int(time.time())
    return info, body


class ImportStateUnsafeArchive(unittest.TestCase):
    def setUp(self):
        h = self.h = Harness(self)
        self.pvc = h.tmp / "pods/tgt-pvc"
        (self.pvc / "state/overlay").mkdir(parents=True)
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

    def place(self, data):
        base = self.h.blob("stax1", "alpha-backups", "alpha")
        base.mkdir(parents=True, exist_ok=True)
        name = "state-2026-10-22T06-00-00-000Z"
        (base / f"{name}.tar.gz").write_bytes(data)
        (base / f"{name}.manifest.json").write_text(
            json.dumps(
                {
                    "slug": "alpha",
                    "bytes": len(data),
                    "sha256": hashlib.sha256(data).hexdigest(),
                    "trees": ["workspace"],
                }
            )
        )
        return f"az://stax1/alpha-backups/alpha/{name}.tar.gz"

    def run_import(self, url):
        return self.h.run(
            "import-state.sh",
            "alpha",
            "--provider",
            "azure",
            "--from-backup",
            url,
            "--image",
            IMAGE,
            "--dry-run",
        )

    def test_refuses_parent_path_member(self):
        url = self.place(tar_gz_members([file_member("../escape.txt")]))
        r = self.run_import(url)
        self.assertNotEqual(r.returncode, 0, r.stderr[-4000:])
        self.assertFalse((self.h.tmp / "escape.txt").exists())

    def test_refuses_absolute_path_member(self):
        url = self.place(tar_gz_members([file_member("/tmp/axle-escape.txt")]))
        r = self.run_import(url)
        self.assertNotEqual(r.returncode, 0, r.stderr[-4000:])

    def test_refuses_absolute_symlink_member(self):
        info = tarfile.TarInfo("workspace/link")
        info.type = tarfile.SYMTYPE
        info.linkname = "/etc/passwd"
        info.mtime = int(time.time())
        url = self.place(tar_gz_members([(info, None)]))
        r = self.run_import(url)
        self.assertNotEqual(r.returncode, 0, r.stderr[-4000:])

    def test_refuses_escaping_relative_symlink_member(self):
        info = tarfile.TarInfo("workspace/link")
        info.type = tarfile.SYMTYPE
        info.linkname = "../../outside"
        info.mtime = int(time.time())
        url = self.place(tar_gz_members([(info, None)]))
        r = self.run_import(url)
        self.assertNotEqual(r.returncode, 0, r.stderr[-4000:])

    def test_accepts_relative_in_tree_symlink(self):
        target, body = file_member("workspace/MEMORY.md", b"ok")
        link = tarfile.TarInfo("workspace/skills/alias")
        link.type = tarfile.SYMTYPE
        link.linkname = "../MEMORY.md"
        link.mtime = int(time.time())
        url = self.place(tar_gz_members([(target, body), (link, None)]))
        r = self.run_import(url)
        self.assertEqual(r.returncode, 0, r.stderr[-4000:])
        staged = next(
            (self.h.tmp / "migrate/alpha/import").glob("*/workspace/skills/alias")
        )
        self.assertTrue(staged.is_symlink())
        self.assertEqual(staged.read_text(), "ok")

    def test_accepts_dangling_relative_in_tree_symlink(self):
        link = tarfile.TarInfo("workspace/skills/dangling")
        link.type = tarfile.SYMTYPE
        link.linkname = "../missing.md"
        link.mtime = int(time.time())
        url = self.place(tar_gz_members([(link, None)]))
        r = self.run_import(url)
        self.assertEqual(r.returncode, 0, r.stderr[-4000:])
        staged = next(
            (self.h.tmp / "migrate/alpha/import").glob("*/workspace/skills/dangling")
        )
        self.assertTrue(staged.is_symlink())
        self.assertFalse(staged.exists())

    def test_refuses_hard_link_pointing_outside(self):
        link = tarfile.TarInfo("workspace/alias")
        link.type = tarfile.LNKTYPE
        link.linkname = "../outside"
        link.mtime = int(time.time())
        url = self.place(tar_gz_members([(link, None)]))
        r = self.run_import(url)
        self.assertNotEqual(r.returncode, 0, r.stderr[-4000:])

    def test_accepts_in_tree_hard_link(self):
        target, body = file_member("workspace/MEMORY.md", b"ok")
        link = tarfile.TarInfo("workspace/alias")
        link.type = tarfile.LNKTYPE
        link.linkname = "workspace/MEMORY.md"
        link.mtime = int(time.time())
        url = self.place(tar_gz_members([(target, body), (link, None)]))
        r = self.run_import(url)
        self.assertEqual(r.returncode, 0, r.stderr[-4000:])

    def test_refuses_write_through_extracted_symlink(self):
        target, body = file_member("workspace/real/keep.txt", b"keep")
        link = tarfile.TarInfo("workspace/alias")
        link.type = tarfile.SYMTYPE
        link.linkname = "real"
        link.mtime = int(time.time())
        sneaky, sneaky_body = file_member("workspace/alias/pwned.txt", b"pwned")
        url = self.place(
            tar_gz_members([(target, body), (link, None), (sneaky, sneaky_body)])
        )
        r = self.run_import(url)
        self.assertNotEqual(r.returncode, 0, r.stderr[-4000:])
        stage_roots = list((self.h.tmp / "migrate/alpha/import").glob("*"))
        for root in stage_roots:
            self.assertFalse((root / "workspace/real/pwned.txt").exists())

    def test_accepts_a_plain_archive(self):
        url = self.place(tar_gz_members([file_member("workspace/MEMORY.md", b"ok")]))
        r = self.run_import(url)
        self.assertEqual(r.returncode, 0, r.stderr[-4000:])


if __name__ == "__main__":
    unittest.main()
