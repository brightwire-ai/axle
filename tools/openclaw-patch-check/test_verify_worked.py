"""Unit tests for tree_manifest.py CLI and content-manifest checks in verify-worked.sh.

  python3 -m unittest discover -s tools/openclaw-patch-check -p 'test_*.py'

No network and no fetched OpenClaw package.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import tree_manifest as tm  # noqa: E402

MANIFEST_TOOL = os.path.join(HERE, "tree_manifest.py")
VERIFY_WORKED = os.path.join(HERE, "verify-worked.sh")


class TreeManifestCliTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp(prefix="tree-manifest-cli-")
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.root = os.path.join(self.tmp, "pkg")
        os.makedirs(os.path.join(self.root, "dist", "node_modules", "dep"))
        self._write("package.json", '{"version":"0.0.1"}\n')
        self._write("dist/keep.mjs", "export const k = 1;\n")
        self._write("dist/edit.js", "export const a = 1;\n")
        self._write("dist/remove.cjs", "module.exports = 1;\n")
        self._write("dist/data.txt", "aaa\n")
        self._write("dist/node_modules/dep/index.js", "export const d = 1;\n")
        os.symlink("keep.mjs", os.path.join(self.root, "dist", "alias.mjs"))

    def _write(self, rel: str, text: str) -> str:
        path = os.path.join(self.root, rel)
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(text)
        return path

    def _cli(self, *args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, MANIFEST_TOOL, *args],
            text=True,
            capture_output=True,
        )

    def test_snapshot_diff_detects_timestamp_preserving_mode_and_link_changes(
        self,
    ) -> None:
        before_json = os.path.join(self.tmp, "before.json")
        same_json = os.path.join(self.tmp, "same.json")
        after_json = os.path.join(self.tmp, "after.json")

        self.assertEqual(self._cli("snapshot", self.root, before_json).returncode, 0)
        self.assertEqual(self._cli("snapshot", self.root, same_json).returncode, 0)
        clean = self._cli("diff", before_json, same_json)
        self.assertEqual(clean.returncode, 0)
        self.assertEqual(clean.stdout, "")

        # Same-size, same-mtime edit.
        edit_path = os.path.join(self.root, "dist", "edit.js")
        st = os.stat(edit_path)
        self._write("dist/edit.js", "export const a = 2;\n")
        os.utime(edit_path, ns=(st.st_atime_ns, st.st_mtime_ns))

        # Mode change outside dist/.
        os.chmod(os.path.join(self.root, "package.json"), 0o755)

        # Symlink target change.
        link_path = os.path.join(self.root, "dist", "alias.mjs")
        os.remove(link_path)
        os.symlink("edit.js", link_path)

        # Added file.
        self._write("dist/added.cjs", "module.exports = 2;\n")

        self.assertEqual(self._cli("snapshot", self.root, after_json).returncode, 0)
        diff = self._cli("diff", before_json, after_json)
        self.assertEqual(diff.returncode, 1)
        self.assertEqual(
            diff.stdout.splitlines(),
            [
                "added: dist/added.cjs",
                "changed: dist/alias.mjs",
                "changed: dist/edit.js",
                "changed: package.json",
            ],
        )

    def test_changed_modules_filters_to_added_or_changed_dist_js_files(self) -> None:
        before_json = os.path.join(self.tmp, "before.json")
        after_json = os.path.join(self.tmp, "after.json")
        self.assertEqual(self._cli("snapshot", self.root, before_json).returncode, 0)

        self._write("package.json", '{"version":"0.0.2"}\n')
        self._write("outside.js", "export const o = 1;\n")
        self._write("dist/edit.js", "export const a = 2;\n")
        self._write("dist/added.mjs", "export const n = 1;\n")
        self._write("dist/data.txt", "bbb\n")
        self._write("dist/node_modules/dep/index.js", "export const d = 2;\n")
        os.remove(os.path.join(self.root, "dist", "remove.cjs"))
        link_path = os.path.join(self.root, "dist", "alias.mjs")
        os.remove(link_path)
        os.symlink("edit.js", link_path)

        self.assertEqual(self._cli("snapshot", self.root, after_json).returncode, 0)

        lines = self._cli("changed-modules", before_json, after_json)
        self.assertEqual(lines.returncode, 0)
        self.assertEqual(lines.stdout.splitlines(), ["dist/added.mjs", "dist/edit.js"])

        nul = self._cli("changed-modules", "--null", before_json, after_json)
        self.assertEqual(nul.returncode, 0)
        self.assertEqual(nul.stdout, "dist/added.mjs\0dist/edit.js\0")

    def test_read_write_manifest_roundtrip_and_unreadable_error(self) -> None:
        out = os.path.join(self.tmp, "m.json")
        written = tm.write_manifest(self.root, out)
        loaded = tm.read_manifest(out)
        self.assertEqual(written, loaded)
        self.assertEqual(loaded["dist/alias.mjs"], ("link", "keep.mjs"))

        bad_json = os.path.join(self.tmp, "bad.json")
        with open(bad_json, "w", encoding="utf-8") as fh:
            json.dump({"dist/x.mjs": ["error", "PermissionError: denied"]}, fh)
        res = self._cli("diff", out, bad_json)
        self.assertEqual(res.returncode, 2)
        self.assertIn("scan error", res.stderr)


class VerifyWorkedTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp(prefix="verify-worked-test-")
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.pkg = os.path.join(self.tmp, "package")
        self.dist = os.path.join(self.pkg, "dist")
        self.worked = os.path.join(self.tmp, "worked")
        self.scratch = os.path.join(self.tmp, "scratch")
        os.makedirs(self.dist)
        self._write(self.pkg, "package.json", '{"name":"fixture","version":"1.2.3"}\n')
        self._write(self.pkg, "extra.txt", "ok\n")
        self._write(self.dist, "target.mjs", "export const value = 1;\n")
        os.symlink("extra.txt", os.path.join(self.pkg, "link.txt"))

    def _write(self, base: str, rel: str, text: str) -> str:
        path = os.path.join(base, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(text)
        return path

    def _install_fake_patch(self, name: str, script: str) -> None:
        self._write(os.path.join(self.worked, name), "patch.mjs", script)

    def _run_verify(self, names: str = "fake") -> subprocess.CompletedProcess[str]:
        env = os.environ.copy()
        env["WORKED_DIR"] = self.worked
        env["WORKED_NAMES"] = names
        return subprocess.run(
            ["bash", VERIFY_WORKED, self.pkg, self.scratch],
            env=env,
            text=True,
            capture_output=True,
        )

    def test_detects_timestamp_preserving_rewrite_in_dist_during_check_mode(
        self,
    ) -> None:
        self._install_fake_patch(
            "fake",
            """
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const dist = args[args.indexOf('--dist') + 1];
const mode = args[args.indexOf('--mode') + 1];
if (mode === 'check') {
  const file = path.join(dist, 'target.mjs');
  const st = fs.statSync(file);
  const src = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, src.replace('= 1;', '= 7;'));
  fs.utimesSync(file, st.atime, st.mtime);
}
""",
        )
        before = tm.tree_manifest(self.pkg)
        res = self._run_verify()
        self.assertEqual(res.returncode, 1)
        self.assertIn("check mode modified package copy", res.stderr)
        self.assertIn("changed: dist/target.mjs", res.stderr)
        self.assertEqual(tm.manifest_changes(before, tm.tree_manifest(self.pkg)), [])

    def test_detects_timestamp_preserving_write_outside_dist_during_check_mode(
        self,
    ) -> None:
        self._install_fake_patch(
            "fake",
            """
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const root = args[args.indexOf('--root') + 1];
const mode = args[args.indexOf('--mode') + 1];
if (mode === 'check') {
  const file = path.join(root, 'package.json');
  const st = fs.statSync(file);
  const src = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, src.replace('1.2.3', '1.2.4'));
  fs.utimesSync(file, st.atime, st.mtime);
}
""",
        )
        res = self._run_verify()
        self.assertEqual(res.returncode, 1)
        self.assertIn("check mode modified package copy", res.stderr)
        self.assertIn("changed: package.json", res.stderr)

    def test_detects_mode_and_symlink_changes_during_check_mode(self) -> None:
        self._install_fake_patch(
            "fake",
            """
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const root = args[args.indexOf('--root') + 1];
const mode = args[args.indexOf('--mode') + 1];
if (mode === 'check') {
  fs.chmodSync(path.join(root, 'extra.txt'), 0o755);
  const link = path.join(root, 'link.txt');
  fs.unlinkSync(link);
  fs.symlinkSync('package.json', link);
}
""",
        )
        res = self._run_verify()
        self.assertEqual(res.returncode, 1)
        self.assertIn("check mode modified package copy", res.stderr)
        self.assertIn("changed: extra.txt", res.stderr)
        self.assertIn("changed: link.txt", res.stderr)

    def test_future_mtime_not_flagged_and_past_mtime_apply_checked(self) -> None:
        future_path = self._write(self.dist, "future.mjs", "const = ;\n")
        future = 4102444800  # 2100-01-01T00:00:00Z
        os.utime(future_path, (future, future))

        self._install_fake_patch(
            "fake",
            """
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const dist = args[args.indexOf('--dist') + 1];
const mode = args[args.indexOf('--mode') + 1];
if (mode === 'apply') {
  const file = path.join(dist, 'target.mjs');
  const src = fs.readFileSync(file, 'utf8');
  if (src.includes('= 1;')) {
    fs.writeFileSync(file, src.replace('= 1;', '= 2;'));
    const past = 946684800; // 2000-01-01T00:00:00Z
    fs.utimesSync(file, past, past);
  }
}
""",
        )
        res = self._run_verify()
        self.assertEqual(res.returncode, 1)
        self.assertIn("[verify] check mode wrote nothing", res.stdout)
        self.assertIn("[verify] node --check ok: target.mjs", res.stdout)
        self.assertNotIn("future.mjs", res.stdout + res.stderr)
        self.assertIn("[verify] expected 7 changed modules, found 1", res.stderr)

    def test_detects_non_idempotent_second_apply(self) -> None:
        self._install_fake_patch(
            "fake",
            """
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const dist = args[args.indexOf('--dist') + 1];
const mode = args[args.indexOf('--mode') + 1];
if (mode === 'apply') {
  const file = path.join(dist, 'target.mjs');
  const st = fs.statSync(file);
  const src = fs.readFileSync(file, 'utf8');
  const next = src.includes('= 1;') ? src.replace('= 1;', '= 2;') : src.replace('= 2;', '= 3;');
  fs.writeFileSync(file, next);
  fs.utimesSync(file, st.atime, st.mtime);
}
""",
        )
        res = self._run_verify()
        self.assertEqual(res.returncode, 1)
        self.assertIn("second apply modified package copy", res.stderr)
        self.assertIn("changed: dist/target.mjs", res.stderr)

    def test_fails_closed_when_sandbox_unavailable(self) -> None:
        before = tm.tree_manifest(self.pkg)
        for bad_unshare in ("/nonexistent/unshare", "/bin/false"):
            with self.subTest(unshare=bad_unshare):
                env = os.environ.copy()
                env["WORKED_DIR"] = self.worked
                env["WORKED_NAMES"] = "fake"
                env["SANDBOX_UNSHARE"] = bad_unshare
                res = subprocess.run(
                    ["bash", VERIFY_WORKED, self.pkg, self.scratch],
                    env=env,
                    text=True,
                    capture_output=True,
                )
                self.assertEqual(res.returncode, 2)
                self.assertIn("sandbox unavailable", res.stderr)
                self.assertEqual(
                    tm.manifest_changes(before, tm.tree_manifest(self.pkg)), []
                )


if __name__ == "__main__":
    unittest.main()
