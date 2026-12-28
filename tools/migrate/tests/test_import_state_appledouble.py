"""import-state.sh must never ship macOS AppleDouble ._* files onto state PVCs (#1264)."""

import hashlib
import io
import json
import shutil
import stat
import subprocess
import sys
import tarfile
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from migrate_stubs import Harness, write_yaml  # noqa: E402

IMAGE = "registry.example.com/axle/module-tools@sha256:" + "a" * 64
NODE = "aks-user-12345678-vmss000001"
GNU_TAR = Path("/opt/homebrew/opt/gnu-tar/libexec/gnubin/tar")
SYS_TAR = Path("/usr/bin/tar")


def tree(root, files):
    for rel, body in files.items():
        p = root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(body if isinstance(body, bytes) else body.encode())


def tar_gz(files):
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        for rel, body in files.items():
            info = tarfile.TarInfo(rel)
            data = body if isinstance(body, bytes) else body.encode()
            info.size = len(data)
            info.mtime = int(time.time())
            tf.addfile(info, io.BytesIO(data))
    return buf.getvalue()


def set_xattr(path, name="com.apple.test", value=b"meta"):
    if sys.platform == "darwin" and shutil.which("xattr"):
        subprocess.run(
            ["xattr", "-w", name, value.decode(), str(path)],
            check=True,
        )


def install_tar_recorder(h, real_tar):
    """Wrap tar in h.bin so every call records COPYFILE_DISABLE and any -czf archive members."""
    records = h.tmp / "tar-records.jsonl"
    wrapper = h.bin / "tar"
    wrapper.write_text(
        f"""#!/usr/bin/env python3
import json, os, subprocess, sys, tarfile

real_tar = {str(real_tar)!r}
records = {str(records)!r}
args = sys.argv[1:]
rc = subprocess.call([real_tar] + args)
entry = {{
    "copyfile_disable": os.environ.get("COPYFILE_DISABLE"),
    "args": args,
    "rc": rc,
    "members": None,
}}
if rc == 0 and "-czf" in args:
    idx = args.index("-czf")
    if idx + 1 < len(args):
        arch = args[idx + 1]
        if os.path.isfile(arch):
            with tarfile.open(arch, "r:gz") as tf:
                entry["members"] = [m.name for m in tf.getmembers()]
with open(records, "a") as f:
    f.write(json.dumps(entry) + "\\n")
sys.exit(rc)
"""
    )
    wrapper.chmod(stat.S_IRWXU)
    return records


def load_records(records_path):
    if not records_path.exists():
        return []
    return [json.loads(line) for line in records_path.read_text().splitlines() if line]


def appledouble_paths(names):
    return [n for n in names if Path(n).name.startswith("._")]


class ImportStateAppleDouble(unittest.TestCase):
    def setUp(self):
        h = self.h = Harness(self)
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

    def _assert_clean_import(self, records_path):
        h = self.h
        records = load_records(records_path)
        self.assertTrue(records, "expected at least one tar invocation")
        for rec in records:
            self.assertEqual(
                rec["copyfile_disable"],
                "1",
                f"COPYFILE_DISABLE=1 missing on tar call: {rec['args']}",
            )
        archives = [r for r in records if r["members"] is not None]
        self.assertTrue(archives, "expected at least one -czf archive creation")
        for rec in archives:
            bad = appledouble_paths(rec["members"])
            self.assertEqual(bad, [], f"AppleDouble entries leaked into archive: {bad}")
        pvc_state = self.pvc / "state"
        pvc_bad = sorted(
            str(p.relative_to(pvc_state))
            for p in pvc_state.rglob("*")
            if p.name.startswith("._")
        )
        self.assertEqual(pvc_bad, [], f"AppleDouble files landed on PVC: {pvc_bad}")
        manifest = h.tmp / "migrate/alpha/import/manifest.sha256"
        self.assertTrue(manifest.is_file(), "manifest.sha256 missing")
        manifest_bad = [
            line
            for line in manifest.read_text().splitlines()
            if "/._" in line or Path(line.split()[-1]).name.startswith("._")
        ]
        self.assertEqual(
            manifest_bad, [], f"AppleDouble entries in manifest: {manifest_bad}"
        )

    def test_legacy_snapshot_excludes_appledouble_and_sets_copyfile_disable(self):
        h = self.h
        real_tar = SYS_TAR if SYS_TAR.exists() else shutil.which("tar")
        records = install_tar_recorder(h, real_tar)
        snap = h.tmp / "snap"
        tree(
            snap / "tree",
            {
                "workspace/MEMORY.md": "clean memory\n",
                "workspace/._x": "appledouble",
                "workspace/sub/._y": "appledouble",
                "agents/main/workspace/SOUL.md": "soul\n",
                "agents/main/workspace/._z": "appledouble",
                "workspace/skills/my-skill/SKILL.md": "# skill\n",
                "workspace/skills/my-skill/._s": "appledouble",
                "mempalace/palace/chroma.sqlite3": b"chroma",
                "mempalace/palace/._p": "appledouble",
                "mempalace/README.md": "readme\n",
                "mempalace/._README.md": "appledouble",
                "state/gmail-ingest/cursor.json": "{}",
                "state/gmail-ingest/._g": "appledouble",
            },
        )
        (snap / "tenant-skills.txt").write_text("my-skill\n")
        (snap / "manifest.json").write_text(json.dumps({"source": "legacy"}))
        set_xattr(snap / "tree/workspace/MEMORY.md")
        set_xattr(snap / "tree/mempalace/README.md")

        conv = h.tmp / "conv"
        tree(
            conv,
            {
                "overlay/agents.local.json5": "{entries: {main: {}}}",
                "overlay/._agents.local.json5": "appledouble",
            },
        )
        r = h.run(
            "import-state.sh",
            "alpha",
            "--provider",
            "azure",
            "--state",
            str(snap),
            "--converted",
            str(conv),
            "--image",
            IMAGE,
        )
        self.assertEqual(r.returncode, 0, r.stderr[-4000:])
        self._assert_clean_import(records)
        s = self.pvc / "state"
        self.assertEqual((s / "workspace/MEMORY.md").read_text(), "clean memory\n")
        self.assertEqual((s / "workspace/personas/main/SOUL.md").read_text(), "soul\n")
        self.assertEqual(
            (s / "tenant-skills/my-skill/SKILL.md").read_text(), "# skill\n"
        )
        self.assertEqual(
            (s / "mempalace/palace-legacy/chroma.sqlite3").read_bytes(), b"chroma"
        )
        self.assertEqual(
            (s / "runtime/state/gmail-ingest/cursor.json").read_text(), "{}"
        )
        self.assertEqual(
            (s / "overlay/agents.local.json5").read_text(), "{entries: {main: {}}}"
        )

    def test_axle_snapshot_excludes_appledouble_and_sets_copyfile_disable(self):
        h = self.h
        real_tar = GNU_TAR if GNU_TAR.exists() else shutil.which("tar")
        records = install_tar_recorder(h, real_tar)
        snap = h.tmp / "snap-axle"
        tree(
            snap / "tree",
            {
                "agents.local.json5": "{entries: {main: {}}}",
                "._agents.local.json5": "appledouble",
                "workspace/MEMORY.md": "axle memory\n",
                "workspace/._x": "appledouble",
                "mempalace/palace/chroma.sqlite3": b"live",
                "mempalace/palace/._p": "appledouble",
                "runtime/cron/jobs.json": '{"jobs": []}',
                "runtime/cron/._c": "appledouble",
                "memory/note.md": "note\n",
                "memory/._n": "appledouble",
            },
        )
        (snap / "manifest.json").write_text(json.dumps({"source": "axle"}))
        r = h.run(
            "import-state.sh",
            "alpha",
            "--provider",
            "azure",
            "--state",
            str(snap),
            "--image",
            IMAGE,
        )
        self.assertEqual(r.returncode, 0, r.stderr[-4000:])
        self._assert_clean_import(records)
        s = self.pvc / "state"
        self.assertEqual((s / "workspace/MEMORY.md").read_text(), "axle memory\n")
        self.assertEqual((s / "mempalace/palace/chroma.sqlite3").read_bytes(), b"live")
        self.assertEqual((s / "runtime/cron/jobs.json").read_text(), '{"jobs": []}')
        self.assertEqual((s / "memory/note.md").read_text(), "note\n")

    def test_from_backup_excludes_appledouble_and_sets_copyfile_disable(self):
        h = self.h
        real_tar = SYS_TAR if SYS_TAR.exists() else shutil.which("tar")
        records = install_tar_recorder(h, real_tar)
        data = tar_gz(
            {
                "workspace/MEMORY.md": "from backup\n",
                "workspace/._from_backup": "appledouble",
                "overlay/agents.local.json5": "{backup: 1}",
                "overlay/._agents.local.json5": "appledouble",
            }
        )
        base = h.blob("stax1", "alpha-backups", "alpha")
        base.mkdir(parents=True, exist_ok=True)
        name = "state-2026-10-22T06-00-00-000Z"
        (base / f"{name}.tar.gz").write_bytes(data)
        (base / f"{name}.manifest.json").write_text(
            json.dumps(
                {
                    "slug": "alpha",
                    "bytes": len(data),
                    "sha256": hashlib.sha256(data).hexdigest(),
                    "trees": ["overlay", "workspace"],
                }
            )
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
        self._assert_clean_import(records)
        s = self.pvc / "state"
        self.assertEqual((s / "workspace/MEMORY.md").read_text(), "from backup\n")
        self.assertEqual((s / "overlay/agents.local.json5").read_text(), "{backup: 1}")


if __name__ == "__main__":
    unittest.main()
