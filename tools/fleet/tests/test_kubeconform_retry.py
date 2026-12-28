"""kubeconform_retry.sh: a schema download failure is retried, a validation failure is not.

A fake `kubeconform` first on PATH plays a scripted run per attempt (exit status and output) and counts its calls.
The messages are the ones kubeconform v0.6.7 prints.
"""

import os
import pathlib
import subprocess
import tempfile
import textwrap
import unittest

HELPER = pathlib.Path(__file__).resolve().parent / "kubeconform_retry.sh"

DOWNLOAD = (
    "bootstrap/root.yaml - Application root failed validation: failed downloading schema at "
    'https://schemas.example.com/application_v1alpha1.json: Get "https://schemas.example.com/application_v1alpha1.json": '
    "dial tcp: connection refused\n"
    "Summary: 1 resource found in 1 file - Valid: 0, Invalid: 0, Errors: 1, Skipped: 0\n"
)
# A 429 or 5xx answer: kubeconform's HTTP client retries it, then reports only that it gave up.
HTTP_503 = (
    "bootstrap/root.yaml - Application root failed validation: failed downloading schema at "
    'https://schemas.example.com/application_v1alpha1.json: Get "https://schemas.example.com/application_v1alpha1.json": '
    "GET https://schemas.example.com/application_v1alpha1.json giving up after 3 attempt(s)\n"
    "Summary: 1 resource found in 1 file - Valid: 0, Invalid: 0, Errors: 1, Skipped: 0\n"
)
INVALID = (
    "bootstrap/cm.yaml - ConfigMap x is invalid: problem validating schema. Check JSON formatting: jsonschema: "
    "'/data' does not validate: expected object or null, but got number\n"
    "Summary: 1 resource found in 1 file - Valid: 0, Invalid: 1, Errors: 0, Skipped: 0\n"
)
NO_SCHEMA = (
    "bootstrap/root.yaml - Application root failed validation: could not find schema for Application\n"
    "Summary: 1 resource found in 1 file - Valid: 0, Invalid: 0, Errors: 1, Skipped: 0\n"
)
PASS = "Summary: 1 resource found in 1 file - Valid: 1, Invalid: 0, Errors: 0, Skipped: 0\n"

SHIM = textwrap.dedent(
    """\
    #!/usr/bin/env bash
    # Fake kubeconform: attempt N prints $SHIM_DIR/N.out and exits with $SHIM_DIR/N.rc. The last script repeats.
    n=$(($(cat "$SHIM_DIR/calls" 2> /dev/null || echo 0) + 1))
    echo "$n" > "$SHIM_DIR/calls"
    printf '%s\\n' "$@" > "$SHIM_DIR/args"
    while [ ! -f "$SHIM_DIR/$n.rc" ]; do n=$((n - 1)); done
    cat "$SHIM_DIR/$n.out"
    exit "$(cat "$SHIM_DIR/$n.rc")"
    """
)


class KubeconformRetry(unittest.TestCase):
    def run_helper(self, *attempts):
        """attempts: (exit status, output) per call; the last repeats. Returns (completed process, call count)."""
        with tempfile.TemporaryDirectory() as tmp:
            tmp = pathlib.Path(tmp)
            shim = tmp / "bin" / "kubeconform"
            shim.parent.mkdir()
            shim.write_text(SHIM)
            shim.chmod(0o755)
            for i, (rc, output) in enumerate(attempts, 1):
                (tmp / f"{i}.rc").write_text(str(rc))
                (tmp / f"{i}.out").write_text(output)
            env = dict(
                os.environ,
                PATH=f"{shim.parent}{os.pathsep}{os.environ['PATH']}",
                SHIM_DIR=str(tmp),
                KUBECONFORM_RETRY_BACKOFF="0",
            )
            proc = subprocess.run(
                [
                    "bash",
                    "-euo",
                    "pipefail",
                    "-c",
                    '. "$1"; kubeconform_retry "$2" -strict -summary manifests.yaml',
                    "sh",
                    str(HELPER),
                    str(tmp / "work"),
                ],
                env=env,
                capture_output=True,
                text=True,
                timeout=60,
            )
            calls = int((tmp / "calls").read_text())
            args = (tmp / "args").read_text().splitlines()
            self.assertEqual(
                args,
                [
                    "-cache",
                    str(tmp / "work" / "cache"),
                    "-strict",
                    "-summary",
                    "manifests.yaml",
                ],
            )
            self.assertTrue((tmp / "work" / "cache").is_dir())
            return proc, calls

    def test_pass_runs_once_and_prints_nothing(self):
        proc, calls = self.run_helper((0, PASS))
        self.assertEqual(
            (proc.returncode, calls, proc.stdout, proc.stderr), (0, 1, "", "")
        )

    def test_download_failure_then_pass_is_a_pass(self):
        proc, calls = self.run_helper((1, DOWNLOAD), (0, PASS))
        self.assertEqual((proc.returncode, calls, proc.stdout), (0, 2, ""))
        self.assertIn("attempt 1 of 3 failed on a schema download", proc.stderr)

    def test_http_503_and_empty_output_are_retried(self):
        proc, calls = self.run_helper((1, HTTP_503), (1, ""), (0, PASS))
        self.assertEqual((proc.returncode, calls), (0, 3))

    def test_persistent_download_failure_fails_after_three_attempts_with_the_output(
        self,
    ):
        proc, calls = self.run_helper((1, DOWNLOAD))
        self.assertEqual((proc.returncode, calls, proc.stdout), (1, 3, ""))
        self.assertIn("still failing after 3 attempts", proc.stderr)
        self.assertIn(
            "failed downloading schema at https://schemas.example.com/", proc.stderr
        )

    def test_persistent_empty_output_fails_after_three_attempts_with_its_exit_status(
        self,
    ):
        proc, calls = self.run_helper((7, ""))
        self.assertEqual((proc.returncode, calls), (7, 3))
        self.assertIn("(kubeconform printed no output)", proc.stderr)

    def test_invalid_resource_fails_on_the_first_attempt_with_the_output(self):
        proc, calls = self.run_helper((1, INVALID), (0, PASS))
        self.assertEqual((proc.returncode, calls, proc.stdout), (1, 1, ""))
        self.assertIn("ConfigMap x is invalid", proc.stderr)
        self.assertIn("not retried", proc.stderr)

    def test_invalid_resource_beside_a_download_failure_is_not_retried(self):
        proc, calls = self.run_helper((1, DOWNLOAD + INVALID), (0, PASS))
        self.assertEqual((proc.returncode, calls), (1, 1))
        self.assertIn("ConfigMap x is invalid", proc.stderr)

    def test_missing_schema_is_not_a_download_failure(self):
        proc, calls = self.run_helper((1, NO_SCHEMA), (0, PASS))
        self.assertEqual((proc.returncode, calls), (1, 1))
        self.assertIn("could not find schema for Application", proc.stderr)


if __name__ == "__main__":
    unittest.main()
