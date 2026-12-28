"""Unit tests for patch_anchor_report.py against a small fake patch set and dist.

  python3 -m unittest discover -s tools/openclaw-patch-check -p 'test_*.py'

No network and no OpenClaw package: the fake patches use the real
services/gateway-image/patches/_lib.py, so the pass/fail and first-missing-anchor
behavior under test is the behavior of the real helpers.
"""

from __future__ import annotations

import contextlib
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import patch_anchor_report as report  # noqa: E402
from tree_manifest import manifest_changes, tree_manifest  # noqa: E402

REAL_LIB = os.path.join(report.DEFAULT_PATCHES, "_lib.py")

PATCH = """import os, sys
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _lib import find_one, parse_args, replace_once  # noqa: E402
args = parse_args("fake")
f = find_one(args.dist, "{glob}", "{must}")
replace_once(f, "{old1}", "x", "/* m */", args.mode)
replace_once(f, "{old2}", "x", "/* m */", args.mode)
"""

# A script that breaks the check-mode contract: it rewrites its anchor file in
# place, same size, and puts the file's timestamps back. With "census" set it
# does so only when it runs under the census driver's stand-in _lib.
SNEAKY = """import os, sys
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import _lib  # noqa: E402
args = _lib.parse_args("sneaky")
f = _lib.find_one(args.dist, "chunk-*.mjs", "function alpha")
if not {census_only} or not hasattr(_lib, "__file__"):
    st = os.stat(f)
    with open(f, encoding="utf-8") as fh:
        src = fh.read()
    with open(f, "w", encoding="utf-8") as fh:
        fh.write(src.replace("return 1;", "return 7;"))
    os.utime(f, ns=(st.st_atime_ns, st.st_mtime_ns))
    assert os.stat(f).st_mtime_ns == st.st_mtime_ns and os.stat(f).st_size == st.st_size
"""


class ReportTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp(prefix="patch-anchor-report-")
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.patches = os.path.join(self.tmp, "patches")
        self.root = os.path.join(self.tmp, "package")
        self.dist = os.path.join(self.root, "dist")
        os.makedirs(self.patches)
        os.makedirs(self.dist)
        shutil.copy(REAL_LIB, os.path.join(self.patches, "_lib.py"))
        with open(
            os.path.join(self.dist, "chunk-AbC.mjs"), "w", encoding="utf-8"
        ) as fh:
            fh.write(
                "function alpha() {\n\treturn 1;\n}\nfunction beta() {\n\treturn 2;\n}\n"
            )
        self._patch("good", "chunk-*.mjs", "function alpha", "return 1;", "return 2;")
        self._patch("half", "chunk-*.mjs", "function alpha", "return 9;", "return 2;")
        self._patch("nofile", "gone-*.mjs", "function alpha", "return 1;", "return 2;")
        self._patch("plug", "chunk-*.mjs", "function beta", "return 1;", "return 2;")
        self._patch("off", "chunk-*.mjs", "function alpha", "return 1;", "return 2;")
        with open(
            os.path.join(self.patches, "enabled.txt"), "w", encoding="utf-8"
        ) as fh:
            fh.write("# comment\n#off\nnofile \ngood\n\nhalf\ngood\n")

    def _patch(self, name: str, glob: str, must: str, old1: str, old2: str) -> None:
        os.makedirs(os.path.join(self.patches, name))
        with open(
            os.path.join(self.patches, name, "patch.py"), "w", encoding="utf-8"
        ) as fh:
            fh.write(PATCH.format(glob=glob, must=must, old1=old1, old2=old2))

    def _sneaky(self, name: str, census_only: bool = False) -> None:
        os.makedirs(os.path.join(self.patches, name))
        with open(
            os.path.join(self.patches, name, "patch.py"), "w", encoding="utf-8"
        ) as fh:
            fh.write(SNEAKY.format(census_only=census_only))
        with open(
            os.path.join(self.patches, "enabled.txt"), "w", encoding="utf-8"
        ) as fh:
            fh.write(f"good\n{name}\n")

    def _run_err(self, *extra: str) -> tuple[int, str, str]:
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            rc, text = self._run(*extra)
        return rc, text, err.getvalue()

    def _chunk(self) -> str:
        with open(os.path.join(self.dist, "chunk-AbC.mjs"), encoding="utf-8") as fh:
            return fh.read()

    def _run(self, *extra: str) -> tuple[int, str]:
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            rc = report.main(
                [
                    "report",
                    "--package",
                    self.root,
                    "--patches-dir",
                    self.patches,
                    "--plugin-only",
                    "plug",
                    *extra,
                ]
            )
        return rc, out.getvalue()

    def test_enabled_names_match_apply_sh(self) -> None:
        self.assertEqual(report.enabled_names(self.patches), ["good", "half", "nofile"])

    def test_table_reports_pass_or_first_missing_anchor(self) -> None:
        rc, text = self._run()
        self.assertEqual(rc, 1)
        rows = [ln for ln in text.splitlines() if ln.startswith("| ") and "`" in ln]
        self.assertEqual(len(rows), 4)
        self.assertIn("| 1 | `good` | enabled.txt | pass |", text)
        self.assertRegex(
            text,
            r"\| 2 \| `half` \| enabled.txt \| FAIL: anchor not found in chunk-AbC.mjs: 'return 9;' \|",
        )
        self.assertRegex(
            text,
            r"\| 3 \| `nofile` \| enabled.txt \| FAIL: no file matching \['gone-\*.mjs'\]",
        )
        self.assertIn("| 4 | `plug` | plugin-only | pass |", text)
        self.assertIn("enabled.txt scripts: 1 of 3 pass", text)
        self.assertIn("plugin-only scripts: 1 of 1 pass", text)
        self.assertNotIn(
            self.tmp, text, "the local extraction path stays out of the table"
        )

    def test_no_fail_exits_zero(self) -> None:
        self.assertEqual(self._run("--no-fail")[0], 0)

    def test_census_counts_past_the_first_miss_and_writes_nothing(self) -> None:
        before = self._chunk()
        _, text = self._run("--census")
        self.assertRegex(text, r"`good` \| enabled.txt \| pass \| 1/1 \| 2/2 \|")
        # half: the first text anchor misses, the second is still counted.
        self.assertRegex(text, r"`half` \| enabled.txt \| FAIL: [^|]* \| 1/1 \| 1/2 \|")
        # nofile: the file anchor misses, so neither text anchor can match.
        self.assertRegex(
            text, r"`nofile` \| enabled.txt \| FAIL: [^|]* \| 0/1 \| 0/2 \|"
        )
        self.assertNotIn("UNEXPECTED", text)
        self.assertEqual(self._chunk(), before)

    def test_census_leaves_no_temporary_directory(self) -> None:
        scratch = os.path.join(self.tmp, "scratch")
        os.makedirs(scratch)
        saved = os.environ.get("TMPDIR")
        os.environ["TMPDIR"] = scratch
        tempfile.tempdir = None
        try:
            self._run("--census")
        finally:
            if saved is None:
                os.environ.pop("TMPDIR", None)
            else:
                os.environ["TMPDIR"] = saved
            tempfile.tempdir = None
        self.assertEqual(os.listdir(scratch), [])

    def test_timestamp_preserving_write_in_check_mode_is_reported(self) -> None:
        # "aaa-sneaky" sorts first, so `good` runs after the write.
        self._sneaky("aaa-sneaky")
        before = tree_manifest(self.root)
        mtime = os.stat(os.path.join(self.dist, "chunk-AbC.mjs")).st_mtime_ns
        rc, text, err = self._run_err("--no-fail")
        self.assertEqual(rc, report.EXIT_WROTE, "a write fails even with --no-fail")
        self.assertIn(
            "| 1 | `aaa-sneaky` | enabled.txt | pass; UNEXPECTED: 1 path(s) changed in check mode |",
            text,
        )
        self.assertIn("UNEXPECTED: `aaa-sneaky` in check mode changed 1 path(s)", text)
        self.assertIn("changed: dist/chunk-AbC.mjs", err)
        # The copy is replaced after a write: the next script sees pristine text.
        self.assertIn("| 2 | `good` | enabled.txt | pass |", text)
        self.assertNotIn(self.tmp, text + err)
        # The package itself is untouched, by content and by timestamp.
        self.assertEqual(manifest_changes(before, tree_manifest(self.root)), [])
        self.assertEqual(
            os.stat(os.path.join(self.dist, "chunk-AbC.mjs")).st_mtime_ns, mtime
        )

    def test_write_in_the_census_run_is_reported(self) -> None:
        self._sneaky("zzz-sneaky", census_only=True)
        before = tree_manifest(self.root)
        rc, text, _ = self._run_err("--census")
        self.assertEqual(rc, report.EXIT_WROTE)
        self.assertRegex(
            text,
            r"`zzz-sneaky` \| enabled.txt \| pass \| 1/1 \| 0/0 \| UNEXPECTED: 1 path\(s\) changed in check mode \|",
        )
        self.assertIn(
            "UNEXPECTED: `zzz-sneaky` in the census run changed 1 path(s)", text
        )
        self.assertNotIn("`zzz-sneaky` in check mode changed", text)
        self.assertEqual(manifest_changes(before, tree_manifest(self.root)), [])

    def test_census_driver_alone_counts_a_timestamp_preserving_write(self) -> None:
        # Run directly, the driver works on the tree it is given. Its own
        # count must not depend on timestamps either.
        self._sneaky("aaa-sneaky")
        out = os.path.join(self.tmp, "census.json")
        subprocess.run(
            [
                sys.executable,
                report.CENSUS_DRIVER,
                self.patches,
                "aaa-sneaky",
                self.dist,
                self.root,
                out,
            ],
            check=True,
            capture_output=True,
        )
        with open(out, encoding="utf-8") as fh:
            self.assertEqual(json.load(fh)["modified"], 1)
        self.assertIn("return 7;", self._chunk())

    def test_apply_sh_check_runs_on_the_copy(self) -> None:
        with open(os.path.join(self.patches, "apply.sh"), "w", encoding="utf-8") as fh:
            fh.write('echo x > "$OPENCLAW_DIST/written-by-apply-sh"\n')
        with open(
            os.path.join(self.patches, "enabled.txt"), "w", encoding="utf-8"
        ) as fh:
            fh.write("good\n")
        rc, text, err = self._run_err("--apply-sh")
        self.assertEqual(rc, report.EXIT_WROTE)
        self.assertIn("UNEXPECTED: apply.sh --check changed 1 path(s)", text)
        self.assertIn("added: dist/written-by-apply-sh", err)
        self.assertEqual(os.listdir(self.dist), ["chunk-AbC.mjs"])

    def test_apply_sh_nonzero_fails_report_and_counts_stdout_failures(self) -> None:
        with open(os.path.join(self.patches, "apply.sh"), "w", encoding="utf-8") as fh:
            fh.write("echo '[patches] good: FAILED (ordered check)'\nexit 1\n")
        with open(
            os.path.join(self.patches, "enabled.txt"), "w", encoding="utf-8"
        ) as fh:
            fh.write("good\n")
        rc, text = self._run("--apply-sh")
        self.assertEqual(rc, 1)
        self.assertIn("enabled.txt scripts: 1 of 1 pass", text)
        self.assertIn("plugin-only scripts: 1 of 1 pass", text)
        self.assertIn("apply.sh --check: exit 1, 1 of 1 FAILED", text)
        rc_no_fail, text_no_fail = self._run("--apply-sh", "--no-fail")
        self.assertEqual(rc_no_fail, 0)
        self.assertIn("apply.sh --check: exit 1, 1 of 1 FAILED", text_no_fail)

    def test_apply_sh_nonzero_reports_stdout_error_when_no_failed_marker(self) -> None:
        with open(os.path.join(self.patches, "apply.sh"), "w", encoding="utf-8") as fh:
            fh.write("echo 'apply.sh aborted on stdout'\nexit 1\n")
        with open(
            os.path.join(self.patches, "enabled.txt"), "w", encoding="utf-8"
        ) as fh:
            fh.write("good\n")
        rc, text = self._run("--apply-sh")
        self.assertEqual(rc, 1)
        self.assertIn(
            "apply.sh --check: exit 1, 0 of 1 FAILED (apply.sh aborted on stdout)",
            text,
        )
        rc_no_fail, _ = self._run("--apply-sh", "--no-fail")
        self.assertEqual(rc_no_fail, 0)

    def test_apply_sh_counts_missing_enabled_script_as_failed_and_scrubs_path(
        self,
    ) -> None:
        with open(os.path.join(self.patches, "apply.sh"), "w", encoding="utf-8") as fh:
            fh.write(
                f"echo '[patches] missing: enabled but {self.patches}/missing/patch.py does not exist' >&2\nexit 1\n"
            )
        with open(
            os.path.join(self.patches, "enabled.txt"), "w", encoding="utf-8"
        ) as fh:
            fh.write("good\nmissing\n")
        rc, text = self._run("--apply-sh")
        self.assertEqual(rc, 1)
        self.assertIn("apply.sh --check: exit 1, 1 of 2 FAILED", text)
        self.assertNotIn(self.patches, text)
        self.assertNotIn(self.tmp, text)

    def test_apply_sh_scrubs_patches_dir_when_no_failed_marker(self) -> None:
        with open(os.path.join(self.patches, "apply.sh"), "w", encoding="utf-8") as fh:
            fh.write(
                f"echo 'ERROR: failed reading {self.patches}/enabled.txt' >&2\nexit 1\n"
            )
        with open(
            os.path.join(self.patches, "enabled.txt"), "w", encoding="utf-8"
        ) as fh:
            fh.write("good\n")
        rc, text = self._run("--apply-sh")
        self.assertEqual(rc, 1)
        self.assertIn(
            "apply.sh --check: exit 1, 0 of 1 FAILED (failed reading enabled.txt)",
            text,
        )
        self.assertNotIn(self.tmp, text)

    def test_apply_sh_combined_output_keeps_stdout_error_over_stderr_noise(
        self,
    ) -> None:
        with open(os.path.join(self.patches, "apply.sh"), "w", encoding="utf-8") as fh:
            fh.write(
                "echo 'ERROR: stdout failure detail'\n"
                "echo 'warning: noisy stderr line' >&2\n"
                "exit 1\n"
            )
        with open(
            os.path.join(self.patches, "enabled.txt"), "w", encoding="utf-8"
        ) as fh:
            fh.write("good\n")
        rc, text = self._run("--apply-sh")
        self.assertEqual(rc, 1)
        self.assertIn(
            "apply.sh --check: exit 1, 0 of 1 FAILED (stdout failure detail)",
            text,
        )

    def test_apply_sh_write_takes_precedence_over_nonzero_and_no_fail(self) -> None:
        with open(os.path.join(self.patches, "apply.sh"), "w", encoding="utf-8") as fh:
            fh.write('echo x > "$OPENCLAW_DIST/written-by-apply-sh"\nexit 1\n')
        with open(
            os.path.join(self.patches, "enabled.txt"), "w", encoding="utf-8"
        ) as fh:
            fh.write("good\n")
        rc, text, err = self._run_err("--apply-sh", "--no-fail")
        self.assertEqual(rc, report.EXIT_WROTE)
        self.assertIn("UNEXPECTED: apply.sh --check changed 1 path(s)", text)
        self.assertIn("added: dist/written-by-apply-sh", err)
        self.assertEqual(os.listdir(self.dist), ["chunk-AbC.mjs"])

    def test_all_pass_exits_zero(self) -> None:
        with open(
            os.path.join(self.patches, "enabled.txt"), "w", encoding="utf-8"
        ) as fh:
            fh.write("good\n")
        rc, text = self._run()
        self.assertEqual(rc, 0)
        self.assertIn("enabled.txt scripts: 1 of 1 pass", text)


class TreeManifestTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp(prefix="tree-manifest-")
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        os.makedirs(os.path.join(self.tmp, "sub"))
        self._write("sub/a.txt", "one")
        self._write("b.txt", "two")
        os.symlink("b.txt", os.path.join(self.tmp, "link"))
        self.before = tree_manifest(self.tmp)

    def _write(self, rel: str, text: str) -> None:
        with open(os.path.join(self.tmp, rel), "w", encoding="utf-8") as fh:
            fh.write(text)

    def _changes(self) -> list[str]:
        return manifest_changes(self.before, tree_manifest(self.tmp))

    def test_unchanged_tree_has_no_changes(self) -> None:
        self.assertEqual(self._changes(), [])
        self.assertEqual(self.before["link"], ("link", "b.txt"))
        self.assertEqual(self.before["sub/a.txt"][0], "file")

    def test_same_size_same_mtime_content_change(self) -> None:
        path = os.path.join(self.tmp, "sub", "a.txt")
        st = os.stat(path)
        self._write("sub/a.txt", "eno")
        os.utime(path, ns=(st.st_atime_ns, st.st_mtime_ns))
        self.assertEqual(self._changes(), ["changed: sub/a.txt"])

    def test_future_timestamp_alone_is_not_a_change(self) -> None:
        future = 4102444800  # 2100-01-01
        os.utime(os.path.join(self.tmp, "b.txt"), (future, future))
        self.assertEqual(self._changes(), [])

    def test_added_removed_and_retargeted_paths(self) -> None:
        self._write("sub/new.txt", "")
        os.remove(os.path.join(self.tmp, "b.txt"))
        os.remove(os.path.join(self.tmp, "link"))
        os.symlink("sub/a.txt", os.path.join(self.tmp, "link"))
        os.makedirs(os.path.join(self.tmp, "emptydir"))
        self.assertEqual(
            self._changes(),
            [
                "removed: b.txt",
                "added: emptydir",
                "changed: link",
                "added: sub/new.txt",
            ],
        )

    def test_file_replaced_by_symlink_and_mode_change(self) -> None:
        os.remove(os.path.join(self.tmp, "sub", "a.txt"))
        os.symlink("../b.txt", os.path.join(self.tmp, "sub", "a.txt"))
        os.chmod(os.path.join(self.tmp, "b.txt"), 0o755)
        self.assertEqual(self._changes(), ["changed: b.txt", "changed: sub/a.txt"])


if __name__ == "__main__":
    unittest.main()
