#!/usr/bin/env python3
"""Unit and contract tests for .github/scripts/cosign_retry.sh (#2262, #2643)."""

from __future__ import annotations

import os
import re
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
HELPER = ROOT / ".github" / "scripts" / "cosign_retry.sh"
BUILD_IMAGES_YML = ROOT / ".github" / "workflows" / "build-images.yml"
PUBLISH_CHARTS_YML = ROOT / ".github" / "workflows" / "publish-charts.yml"
DISTRIBUTE_SH = ROOT / ".github" / "scripts" / "distribute.sh"
RELEASE_PUBLISH_SH = ROOT / ".github" / "scripts" / "release_publish.sh"

TEST_DIGEST = "sha256:" + ("a" * 64)
TEST_REF = f"ghcr.io/example-org/axle/control-api@{TEST_DIGEST}"
TEST_KEY = "gcpkms://projects/example/locations/global/keyRings/axle/cryptoKeys/signing/cryptoKeyVersions/1"

REKOR_409_ERR = (
    "[POST /api/v1/log/entries][409] createLogEntryConflict "
    '{"code":409,"message":"an equivalent entry already exists in the transparency log '
    'with uuid deadbeef"}'
)
REKOR_UPLOAD_ERR = (
    'Error: uploading to rekor: Post "https://rekor.sigstore.dev/api/v1/log/entries": '
    "dial tcp: i/o timeout giving up after 2 attempt(s)"
)


def _write_exe(path: Path, content: str) -> None:
    path.write_text(content, encoding="utf-8")
    path.chmod(path.stat().st_mode | stat.S_IXUSR)


class CosignRetryTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.bin_dir = self.tmp / "bin"
        self.bin_dir.mkdir()
        self.log_file = self.tmp / "cosign.log"
        self.sleep_log = self.tmp / "sleep.log"
        self.count_file = self.tmp / "sign_count"
        self.verify_count_file = self.tmp / "verify_count"
        self.predicate = self.tmp / "predicate.json"
        self.predicate.write_text(
            '{"_type":"https://in-toto.io/Statement/v1"}\n', encoding="utf-8"
        )

        # Stub sleep so backoff timing is deterministic and fast while still
        # recording the exact sleep schedule.
        _write_exe(
            self.bin_dir / "sleep",
            f'#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "{self.sleep_log}"\nexit 0\n',
        )

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _install_fake_cosign(self, body: str) -> None:
        script = "\n".join(
            [
                "#!/usr/bin/env bash",
                "set -euo pipefail",
                f'printf "%s\\n" "$*" >> "{self.log_file}"',
                body,
            ]
        )
        _write_exe(self.bin_dir / "cosign", script + "\n")

    def _run(
        self,
        args: list[str],
        *,
        env_extra: dict[str, str] | None = None,
        use_defaults: bool = False,
    ) -> subprocess.CompletedProcess[str]:
        env = os.environ.copy()
        env["PATH"] = f"{self.bin_dir}:{env.get('PATH', '')}"
        env.pop("COSIGN_VERIFY_FLAGS", None)
        env.pop("VERIFY_KEY", None)
        if use_defaults:
            for var in (
                "COSIGN_RETRY_ATTEMPTS",
                "COSIGN_RETRY_DELAY",
                "COSIGN_RETRY_MAX_DELAY",
                "COSIGN_VERIFY_ATTEMPTS",
                "COSIGN_VERIFY_DELAY",
            ):
                env.pop(var, None)
        else:
            env.pop("COSIGN_RETRY_MAX_DELAY", None)
            env["COSIGN_RETRY_ATTEMPTS"] = "4"
            env["COSIGN_RETRY_DELAY"] = "2"
            env["COSIGN_VERIFY_ATTEMPTS"] = "2"
            env["COSIGN_VERIFY_DELAY"] = "1"
        if env_extra:
            env.update(env_extra)
        return subprocess.run(
            ["bash", str(HELPER), *args],
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )

    def _logged_calls(self) -> list[str]:
        if not self.log_file.exists():
            return []
        return self.log_file.read_text(encoding="utf-8").splitlines()

    def _logged_sleeps(self) -> list[str]:
        if not self.sleep_log.exists():
            return []
        return self.sleep_log.read_text(encoding="utf-8").splitlines()

    def test_sign_clean_first_try_success(self) -> None:
        self._install_fake_cosign('echo "Pushed signature to registry" >&2; exit 0')
        res = self._run(
            [
                "sign",
                "--yes",
                "--key",
                TEST_KEY,
                "-a",
                "repo=example-org/axle",
                "-a",
                "commit=1111111111111111111111111111111111111111",
                TEST_REF,
            ]
        )
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        calls = self._logged_calls()
        self.assertEqual(len(calls), 1, calls)
        self.assertEqual(
            calls[0],
            f"sign --yes --key {TEST_KEY} -a repo=example-org/axle "
            f"-a commit=1111111111111111111111111111111111111111 {TEST_REF}",
        )
        self.assertNotIn("--tlog-upload=false", calls[0])
        self.assertEqual(self._logged_sleeps(), [])

    def test_attest_clean_first_try_success(self) -> None:
        self._install_fake_cosign('echo "Pushed attestation to registry" >&2; exit 0')
        res = self._run(
            [
                "attest",
                "--yes",
                "--key",
                TEST_KEY,
                "--type",
                "slsaprovenance1",
                "--predicate",
                str(self.predicate),
                TEST_REF,
            ]
        )
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        calls = self._logged_calls()
        self.assertEqual(len(calls), 1, calls)
        self.assertEqual(
            calls[0],
            f"attest --yes --key {TEST_KEY} --type slsaprovenance1 --predicate {self.predicate} {TEST_REF}",
        )
        self.assertEqual(self._logged_sleeps(), [])

    def test_sign_transient_rekor_error_recovers_with_backoff(self) -> None:
        self._install_fake_cosign(
            f"""
count=0
[ -f "{self.count_file}" ] && count=$(cat "{self.count_file}")
count=$((count + 1))
printf '%s' "$count" > "{self.count_file}"
if [ "$count" -lt 3 ]; then
  echo '{REKOR_UPLOAD_ERR}' >&2
  exit 1
fi
exit 0
"""
        )
        res = self._run(["sign", "--yes", "--key", TEST_KEY, TEST_REF])
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertEqual(len(self._logged_calls()), 3)
        self.assertEqual(self._logged_sleeps(), ["2", "4"])

    def test_attest_transient_5xx_error_recovers_with_backoff(self) -> None:
        self._install_fake_cosign(
            f"""
count=0
[ -f "{self.count_file}" ] && count=$(cat "{self.count_file}")
count=$((count + 1))
printf '%s' "$count" > "{self.count_file}"
if [ "$count" -eq 1 ]; then
  echo 'Error: status code 503 Service Unavailable' >&2
  exit 1
fi
if [ "$count" -eq 2 ]; then
  echo 'Error: read tcp: connection reset by peer' >&2
  exit 1
fi
exit 0
"""
        )
        res = self._run(
            [
                "attest",
                "--yes",
                "--key",
                TEST_KEY,
                "--type",
                "spdxjson",
                "--predicate",
                str(self.predicate),
                TEST_REF,
            ]
        )
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertEqual(len(self._logged_calls()), 3)
        self.assertEqual(self._logged_sleeps(), ["2", "4"])

    def test_sign_exhausted_retries_fails_closed(self) -> None:
        self._install_fake_cosign(f"echo '{REKOR_UPLOAD_ERR}' >&2\nexit 1")
        res = self._run(
            ["sign", "--yes", "--key", TEST_KEY, TEST_REF],
            env_extra={"COSIGN_RETRY_ATTEMPTS": "3"},
        )
        self.assertNotEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertEqual(len(self._logged_calls()), 3)
        self.assertEqual(self._logged_sleeps(), ["2", "4"])

    def test_attest_exhausted_retries_fails_closed(self) -> None:
        self._install_fake_cosign('echo "Error: HTTP/2 502 Bad Gateway" >&2\nexit 1')
        res = self._run(
            [
                "attest",
                "--yes",
                "--key",
                TEST_KEY,
                "--type",
                "slsaprovenance1",
                "--predicate",
                str(self.predicate),
                TEST_REF,
            ],
            env_extra={"COSIGN_RETRY_ATTEMPTS": "3"},
        )
        self.assertNotEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertEqual(len(self._logged_calls()), 3)
        self.assertEqual(self._logged_sleeps(), ["2", "4"])

    def test_permanent_error_fails_fast_even_when_digest_contains_status_digits(
        self,
    ) -> None:
        digest_with_codes = "sha256:503409502429" + ("b" * 52)
        ref = f"ghcr.io/example-org/axle/control-api@{digest_with_codes}"
        self._install_fake_cosign(
            f'echo "Error: UNAUTHORIZED: authentication required for {ref}" >&2\nexit 1'
        )
        res = self._run(["sign", "--yes", "--key", TEST_KEY, ref])
        self.assertNotEqual(res.returncode, 0)
        self.assertEqual(len(self._logged_calls()), 1, self._logged_calls())
        self.assertEqual(self._logged_sleeps(), [])

    def test_sign_409_conflict_succeeds_when_verify_passes_on_digest(self) -> None:
        self._install_fake_cosign(
            f"""
case "$1" in
  sign)
    echo '{REKOR_409_ERR}' >&2
    exit 1
    ;;
  verify)
    echo "Verified OK" >&2
    exit 0
    ;;
  *)
    echo "unexpected subcommand $1" >&2
    exit 2
    ;;
esac
"""
        )
        res = self._run(
            [
                "sign",
                "--yes",
                "--key",
                TEST_KEY,
                "-a",
                "repo=example-org/axle",
                TEST_REF,
            ]
        )
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        calls = self._logged_calls()
        self.assertEqual(len(calls), 2, calls)
        self.assertTrue(calls[0].startswith("sign "))
        self.assertEqual(calls[1], f"verify --key {TEST_KEY} {TEST_REF}")

    def test_attest_409_conflict_succeeds_when_verify_attestation_passes_on_digest(
        self,
    ) -> None:
        self._install_fake_cosign(
            f"""
case "$1" in
  attest)
    echo '{REKOR_409_ERR}' >&2
    exit 1
    ;;
  verify-attestation)
    echo "Verified attestation OK" >&2
    exit 0
    ;;
  *)
    echo "unexpected subcommand $1" >&2
    exit 2
    ;;
esac
"""
        )
        res = self._run(
            [
                "attest",
                "--yes",
                "--key",
                TEST_KEY,
                "--type",
                "slsaprovenance1",
                "--predicate",
                str(self.predicate),
                TEST_REF,
            ]
        )
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        calls = self._logged_calls()
        self.assertEqual(len(calls), 2, calls)
        self.assertTrue(calls[0].startswith("attest "))
        self.assertEqual(
            calls[1],
            f"verify-attestation --key {TEST_KEY} --type slsaprovenance1 {TEST_REF}",
        )

    def test_sign_409_conflict_fails_closed_when_verify_fails(self) -> None:
        self._install_fake_cosign(
            f"""
case "$1" in
  sign)
    echo '{REKOR_409_ERR}' >&2
    exit 1
    ;;
  verify)
    echo "Error: no signatures found" >&2
    exit 1
    ;;
  *)
    exit 2
    ;;
esac
"""
        )
        res = self._run(
            ["sign", "--yes", "--key", TEST_KEY, TEST_REF],
            env_extra={"COSIGN_RETRY_ATTEMPTS": "2", "COSIGN_VERIFY_ATTEMPTS": "1"},
        )
        self.assertNotEqual(res.returncode, 0, res.stdout + res.stderr)
        calls = self._logged_calls()
        self.assertIn(f"verify --key {TEST_KEY} {TEST_REF}", calls)

    def test_attest_409_conflict_fails_closed_when_verify_attestation_fails(
        self,
    ) -> None:
        self._install_fake_cosign(
            f"""
case "$1" in
  attest)
    echo '{REKOR_409_ERR}' >&2
    exit 1
    ;;
  verify-attestation)
    echo "Error: no attestations found" >&2
    exit 1
    ;;
  *)
    exit 2
    ;;
esac
"""
        )
        res = self._run(
            [
                "attest",
                "--yes",
                "--key",
                TEST_KEY,
                "--type",
                "spdxjson",
                "--predicate",
                str(self.predicate),
                TEST_REF,
            ],
            env_extra={"COSIGN_RETRY_ATTEMPTS": "2", "COSIGN_VERIFY_ATTEMPTS": "1"},
        )
        self.assertNotEqual(res.returncode, 0, res.stdout + res.stderr)
        calls = self._logged_calls()
        self.assertIn(
            f"verify-attestation --key {TEST_KEY} --type spdxjson {TEST_REF}",
            calls,
        )

    def test_sign_409_without_registry_bundle_recovers_on_fresh_retry(self) -> None:
        # Models cosign's internal HTTP retry hitting Rekor 409 before the OCI
        # referrer was pushed: verify fails on attempt 1, then a fresh sign
        # invocation with a new ECDSA nonce succeeds on attempt 2.
        self._install_fake_cosign(
            f"""
case "$1" in
  sign)
    count=0
    [ -f "{self.count_file}" ] && count=$(cat "{self.count_file}")
    count=$((count + 1))
    printf '%s' "$count" > "{self.count_file}"
    if [ "$count" -eq 1 ]; then
      echo '{REKOR_409_ERR}' >&2
      exit 1
    fi
    exit 0
    ;;
  verify)
    echo "Error: no signatures found" >&2
    exit 1
    ;;
  *)
    exit 2
    ;;
esac
"""
        )
        res = self._run(
            ["sign", "--yes", "--key", TEST_KEY, TEST_REF],
            env_extra={"COSIGN_RETRY_ATTEMPTS": "3", "COSIGN_VERIFY_ATTEMPTS": "1"},
        )
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        calls = self._logged_calls()
        self.assertEqual(
            [c.split()[0] for c in calls],
            ["sign", "verify", "sign"],
            calls,
        )

    def test_409_uses_verify_key_override_and_verify_flags(self) -> None:
        priv_key = str(self.tmp / "release.key")
        pub_key = str(self.tmp / "release.pub")
        self._install_fake_cosign(
            f"""
case "$1" in
  sign)
    echo '{REKOR_409_ERR}' >&2
    exit 1
    ;;
  verify)
    exit 0
    ;;
  *)
    exit 2
    ;;
esac
"""
        )
        res = self._run(
            [
                "sign",
                "--yes",
                "--signing-config",
                "/tmp/sc.json",
                "--key",
                priv_key,
                TEST_REF,
            ],
            env_extra={
                "VERIFY_KEY": pub_key,
                "COSIGN_VERIFY_FLAGS": "--allow-http-registry --insecure-ignore-tlog",
            },
        )
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        calls = self._logged_calls()
        self.assertEqual(
            calls[1],
            f"verify --allow-http-registry --insecure-ignore-tlog --key {pub_key} {TEST_REF}",
        )

    def test_409_fails_closed_for_non_digest_reference(self) -> None:
        self._install_fake_cosign(
            f"""
case "$1" in
  sign)
    echo '{REKOR_409_ERR}' >&2
    exit 1
    ;;
  verify)
    exit 0
    ;;
esac
"""
        )
        res = self._run(
            [
                "sign",
                "--yes",
                "--key",
                TEST_KEY,
                "ghcr.io/example-org/axle/control-api:latest",
            ]
        )
        self.assertNotEqual(res.returncode, 0, res.stdout + res.stderr)
        # Never call verify on an unpinned tag to accept a 409 conflict.
        self.assertEqual(len(self._logged_calls()), 1, self._logged_calls())

    def test_409_attest_without_type_fails_closed(self) -> None:
        self._install_fake_cosign(
            f"""
case "$1" in
  attest)
    echo '{REKOR_409_ERR}' >&2
    exit 1
    ;;
  verify-attestation)
    exit 0
    ;;
esac
"""
        )
        res = self._run(
            [
                "attest",
                "--yes",
                "--key",
                TEST_KEY,
                "--predicate",
                str(self.predicate),
                TEST_REF,
            ]
        )
        self.assertNotEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertEqual(len(self._logged_calls()), 1, self._logged_calls())

    def test_409_without_key_or_identity_fails_closed(self) -> None:
        self._install_fake_cosign(
            f"""
case "$1" in
  sign)
    echo '{REKOR_409_ERR}' >&2
    exit 1
    ;;
  verify)
    exit 0
    ;;
esac
"""
        )
        res = self._run(["sign", "--yes", TEST_REF])
        self.assertNotEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertEqual(len(self._logged_calls()), 1, self._logged_calls())

    def test_409_keyless_with_identity_and_issuer_flags_verifies(self) -> None:
        self._install_fake_cosign(
            f"""
case "$1" in
  sign)
    echo '{REKOR_409_ERR}' >&2
    exit 1
    ;;
  verify)
    exit 0
    ;;
esac
"""
        )
        res = self._run(
            ["sign", "--yes", TEST_REF],
            env_extra={
                "COSIGN_VERIFY_FLAGS": (
                    "--certificate-identity=https://github.com/example-org/axle/.github/workflows/build-images.yml@refs/heads/main "
                    "--certificate-oidc-issuer=https://token.actions.githubusercontent.com"
                ),
            },
        )
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        calls = self._logged_calls()
        self.assertEqual(
            calls[1],
            "verify "
            "--certificate-identity=https://github.com/example-org/axle/.github/workflows/build-images.yml@refs/heads/main "
            "--certificate-oidc-issuer=https://token.actions.githubusercontent.com "
            f"{TEST_REF}",
        )

    def test_409_equals_form_flags_and_verify_eventual_consistency(self) -> None:
        self._install_fake_cosign(
            f"""
case "$1" in
  attest)
    echo '{REKOR_409_ERR}' >&2
    exit 1
    ;;
  verify-attestation)
    vcount=0
    [ -f "{self.verify_count_file}" ] && vcount=$(cat "{self.verify_count_file}")
    vcount=$((vcount + 1))
    printf '%s' "$vcount" > "{self.verify_count_file}"
    if [ "$vcount" -lt 2 ]; then
      echo "no attestations found yet" >&2
      exit 1
    fi
    exit 0
    ;;
  *)
    exit 2
    ;;
esac
"""
        )
        res = self._run(
            [
                "attest",
                "--yes",
                f"--key={TEST_KEY}",
                "--type=slsaprovenance1",
                f"--predicate={self.predicate}",
                TEST_REF,
            ],
            env_extra={"COSIGN_VERIFY_ATTEMPTS": "2", "COSIGN_VERIFY_DELAY": "1"},
        )
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        calls = self._logged_calls()
        self.assertEqual(
            [c.split()[0] for c in calls],
            ["attest", "verify-attestation", "verify-attestation"],
            calls,
        )
        self.assertEqual(
            calls[1],
            f"verify-attestation --key {TEST_KEY} --type slsaprovenance1 {TEST_REF}",
        )
        self.assertEqual(self._logged_sleeps(), ["1"])

    def test_rejects_unknown_mode_and_invalid_retry_config(self) -> None:
        self._install_fake_cosign("exit 0")
        res = self._run(["verify", "--key", TEST_KEY, TEST_REF])
        self.assertNotEqual(res.returncode, 0)
        self.assertEqual(self._logged_calls(), [])

        res_bad_attempts = self._run(
            ["sign", "--yes", "--key", TEST_KEY, TEST_REF],
            env_extra={"COSIGN_RETRY_ATTEMPTS": "0"},
        )
        self.assertNotEqual(res_bad_attempts.returncode, 0)
        self.assertEqual(self._logged_calls(), [])

    def test_default_budget_recovers_from_extended_rekor_outage(self) -> None:
        self._install_fake_cosign(
            f"""
count=0
[ -f "{self.count_file}" ] && count=$(cat "{self.count_file}")
count=$((count + 1))
printf '%s' "$count" > "{self.count_file}"
if [ "$count" -lt 6 ]; then
  echo '{REKOR_UPLOAD_ERR}' >&2
  exit 1
fi
exit 0
"""
        )
        res = self._run(
            ["sign", "--yes", "--key", TEST_KEY, TEST_REF],
            use_defaults=True,
        )
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertEqual(len(self._logged_calls()), 6)
        self.assertEqual(self._logged_sleeps(), ["5", "10", "20", "40", "60"])

    def test_default_budget_bounded_exhaustion_fails_closed(self) -> None:
        self._install_fake_cosign(
            "echo 'Error: Post \"https://rekor.example.test/api/v2/log/entries\": 503' >&2\nexit 1"
        )
        res = self._run(
            ["sign", "--yes", "--key", TEST_KEY, TEST_REF],
            use_defaults=True,
        )
        self.assertNotEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertEqual(len(self._logged_calls()), 8)
        self.assertEqual(
            self._logged_sleeps(), ["5", "10", "20", "40", "60", "60", "60"]
        )
        self.assertIn("failed after 8 attempts", res.stderr)

    def test_default_budget_permanent_and_non_transient_errors_fail_fast(self) -> None:
        errors = (
            "Error: PermissionDenied: caller lacks KMS sign permission",
            "Error: MANIFEST_UNKNOWN: manifest unknown",
            "Error: unknown flag: --bogus",
            "Error: signing payload: invalid KMS key version",
        )
        for err in errors:
            with self.subTest(err=err):
                self.log_file.unlink(missing_ok=True)
                self.sleep_log.unlink(missing_ok=True)
                self._install_fake_cosign(f'echo "{err}" >&2\nexit 1')
                res = self._run(
                    ["sign", "--yes", "--key", TEST_KEY, TEST_REF],
                    use_defaults=True,
                )
                self.assertNotEqual(res.returncode, 0)
                self.assertEqual(len(self._logged_calls()), 1, self._logged_calls())
                self.assertEqual(self._logged_sleeps(), [])

    def test_rekor_v2_custom_url_transient_error_retries(self) -> None:
        self._install_fake_cosign(
            f"""
count=0
[ -f "{self.count_file}" ] && count=$(cat "{self.count_file}")
count=$((count + 1))
printf '%s' "$count" > "{self.count_file}"
if [ "$count" -eq 1 ]; then
  echo 'Error: Post "https://log.example.test/api/v2/log/entries": upstream failure' >&2
  exit 1
fi
exit 0
"""
        )
        res = self._run(
            [
                "sign",
                "--yes",
                "--key",
                TEST_KEY,
                "--rekor-url",
                "https://log.example.test",
                TEST_REF,
            ]
        )
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertEqual(len(self._logged_calls()), 2)
        self.assertEqual(self._logged_sleeps(), ["2"])

    def test_rekor_permanent_4xx_fails_fast_with_default_budget(self) -> None:
        errors = (
            "Error: [POST /api/v2/log/entries][400] bad request: invalid signature",
            "Error: [POST /api/v1/log/entries][400] createLogEntryBadRequest",
            "Error: signing: uploading to rekor: [POST /api/v2/log/entries][422] "
            "unprocessable entry in transparency log",
            "Error: Post https://rekor.example.test/api/v2/log/entries: "
            "status code 403 giving up after 1 attempt(s)",
            "Error: Post https://rekor.example.test/api/v2/log/entries: 400 Bad Request",
        )
        for err in errors:
            with self.subTest(err=err):
                self.log_file.unlink(missing_ok=True)
                self.sleep_log.unlink(missing_ok=True)
                self._install_fake_cosign(f"echo '{err}' >&2\nexit 1")
                res = self._run(
                    ["sign", "--yes", "--key", TEST_KEY, TEST_REF],
                    use_defaults=True,
                )
                self.assertNotEqual(res.returncode, 0, res.stdout + res.stderr)
                self.assertEqual(len(self._logged_calls()), 1, self._logged_calls())
                self.assertEqual(self._logged_sleeps(), [])
                self.assertNotIn("(transient)", res.stderr)

    def test_rekor_v2_409_without_conflict_phrase_enters_verification(self) -> None:
        self._install_fake_cosign(
            """
if [ "$1" = "sign" ]; then
  echo 'Error: [POST /api/v2/log/entries][409] conflict' >&2
  exit 1
fi
if [ "$1" = "verify" ]; then
  exit 0
fi
exit 2
"""
        )
        res = self._run(
            ["sign", "--yes", "--key", TEST_KEY, TEST_REF],
            use_defaults=True,
        )
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        calls = self._logged_calls()
        self.assertEqual(len(calls), 2, calls)
        self.assertTrue(calls[0].startswith("sign "), calls)
        self.assertEqual(calls[1], f"verify --key {TEST_KEY} {TEST_REF}")
        self.assertEqual(self._logged_sleeps(), [])
        self.assertIn("hit Rekor 409 conflict", res.stderr)
        self.assertNotIn("(transient)", res.stderr)

    def test_rekor_v2_409_fails_closed_when_verify_fails(self) -> None:
        self._install_fake_cosign(
            """
if [ "$1" = "sign" ]; then
  echo 'Error: [POST /api/v2/log/entries][409] conflict' >&2
  exit 1
fi
echo 'Error: no matching signatures' >&2
exit 1
"""
        )
        res = self._run(["sign", "--yes", "--key", TEST_KEY, TEST_REF])
        self.assertNotEqual(res.returncode, 0, res.stdout + res.stderr)
        calls = self._logged_calls()
        self.assertEqual(sum(c.startswith("sign ") for c in calls), 4, calls)
        self.assertEqual(sum(c.startswith("verify ") for c in calls), 8, calls)
        self.assertIn("409 conflict unverified", res.stderr)
        self.assertNotIn("(transient)", res.stderr)

    def test_rekor_v2_transient_statuses_and_network_errors_still_retry(self) -> None:
        errors = (
            "Error: [POST /api/v2/log/entries][503] service unavailable",
            "Error: [POST /api/v2/log/entries][500] internal error",
            "Error: [POST /api/v2/log/entries][429] too many requests",
            "Error: [POST /api/v2/log/entries][408] request timeout",
            "Error: Post https://rekor.example.test/api/v2/log/entries: "
            "dial tcp: i/o timeout",
            "Error: Post https://rekor.example.test/api/v2/log/entries: "
            "read: connection reset by peer",
            "Error: Post https://rekor.example.test/api/v2/log/entries: "
            "status code 503",
        )
        for err in errors:
            with self.subTest(err=err):
                self.log_file.unlink(missing_ok=True)
                self.sleep_log.unlink(missing_ok=True)
                self.count_file.unlink(missing_ok=True)
                self._install_fake_cosign(
                    f"""
count=0
[ -f "{self.count_file}" ] && count=$(cat "{self.count_file}")
count=$((count + 1))
printf '%s' "$count" > "{self.count_file}"
if [ "$count" -lt 3 ]; then
  echo '{err}' >&2
  exit 1
fi
exit 0
"""
                )
                res = self._run(
                    ["sign", "--yes", "--key", TEST_KEY, TEST_REF],
                    use_defaults=True,
                )
                self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
                self.assertEqual(len(self._logged_calls()), 3, self._logged_calls())
                self.assertEqual(self._logged_sleeps(), ["5", "10"])

    def test_help_documents_default_retry_budget(self) -> None:
        res = self._run(["--help"], use_defaults=True)
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertIn("default: 8", res.stdout)
        self.assertIn("default: 5", res.stdout)
        self.assertIn("default: 60", res.stdout)
        self.assertIn("COSIGN_VERIFY_FLAGS", res.stdout)


class WorkflowCosignRetryWiringTest(unittest.TestCase):
    """Ensure every signing/attestation call in publish workflows/scripts uses cosign_retry.sh."""

    FILES = (
        BUILD_IMAGES_YML,
        PUBLISH_CHARTS_YML,
        DISTRIBUTE_SH,
        RELEASE_PUBLISH_SH,
    )

    def test_no_unwrapped_cosign_sign_or_attest_invocations(self) -> None:
        raw_call = re.compile(r"(^|[^\w./-])cosign\s+(sign|attest)\b")
        for path in self.FILES:
            with self.subTest(path=str(path.relative_to(ROOT))):
                hits: list[str] = []
                for lineno, line in enumerate(
                    path.read_text(encoding="utf-8").splitlines(), 1
                ):
                    stripped = line.lstrip()
                    if stripped.startswith("#"):
                        continue
                    if stripped.startswith("- name:"):
                        continue
                    if raw_call.search(line):
                        hits.append(f"{lineno}: {line.strip()}")
                self.assertEqual(
                    hits, [], f"unwrapped cosign sign/attest in {path}: {hits}"
                )

    def test_helper_is_invoked_and_rekor_upload_not_disabled(self) -> None:
        for path in self.FILES:
            text = path.read_text(encoding="utf-8")
            with self.subTest(path=str(path.relative_to(ROOT))):
                self.assertIn("cosign_retry.sh", text)
                self.assertNotIn("--tlog-upload=false", text)

    def test_release_publish_recovers_from_rekor_409_via_helper(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            stub_bin = tmp / "bin"
            stub_bin.mkdir()
            frags = tmp / "frags"
            frags.mkdir()
            key_file = tmp / "release.key"
            pub_file = tmp / "release.pub"
            key_file.write_text("dummy-priv\n", encoding="utf-8")
            pub_file.write_text("dummy-pub\n", encoding="utf-8")
            cosign_log = tmp / "cosign.log"
            (frags / "image-gateway.json").write_text(
                '{"kind":"images","entry":{"name":"gateway","service":"gateway-image",'
                f'"repository":"ghcr.io/example/axle/gateway","digest":"{TEST_DIGEST}",'
                '"tag":"dev-1111111","commit":"'
                + ("1" * 40)
                + f'","signature":"ghcr.io/example/axle/gateway@{TEST_DIGEST}",'
                f'"provenance":{{"ref":"ghcr.io/example/axle/gateway@{TEST_DIGEST}","predicateType":"https://slsa.dev/provenance/v1"}},'
                f'"sbom":{{"ref":"ghcr.io/example/axle/gateway@{TEST_DIGEST}","predicateType":"https://spdx.dev/Document"}}}}}}\n',
                encoding="utf-8",
            )
            _write_exe(
                stub_bin / "crane",
                "\n".join(
                    [
                        "#!/usr/bin/env bash",
                        "set -euo pipefail",
                        'case "${1:-}" in',
                        "  digest)",
                        '    case "${2:-}" in',
                        '      *:main) echo "NAME_UNKNOWN: not found" >&2; exit 1 ;;',
                        f'      *) printf "%s\\n" "{TEST_DIGEST}" ;;',
                        "    esac ;;",
                        "  tag) exit 0 ;;",
                        '  *) echo "unexpected crane: $*" >&2; exit 2 ;;',
                        "esac",
                    ]
                )
                + "\n",
            )
            _write_exe(
                stub_bin / "oras",
                '#!/usr/bin/env bash\nset -euo pipefail\n[ "${1:-}" = "push" ] || exit 2\nexit 0\n',
            )
            _write_exe(
                stub_bin / "cosign",
                "\n".join(
                    [
                        "#!/usr/bin/env bash",
                        "set -euo pipefail",
                        f'printf "%s\\n" "$*" >> "{cosign_log}"',
                        'case "${1:-}" in',
                        f"  sign) echo '{REKOR_409_ERR}' >&2; exit 1 ;;",
                        "  verify) exit 0 ;;",
                        "  *) exit 2 ;;",
                        "esac",
                    ]
                )
                + "\n",
            )
            env = os.environ.copy()
            env["PATH"] = f"{stub_bin}:{env.get('PATH', '')}"
            env.update(
                {
                    "DIST": "ghcr.io/example/axle",
                    "KEY": str(key_file),
                    "VERIFY_KEY": str(pub_file),
                    "VERSION": "0.0.0-dev.20261219000000",
                    "RELEASE_SCOPE": "private",
                    "RUNNER_TEMP": str(tmp),
                    "VERIFY_ATTEMPTS": "1",
                    "VERIFY_DELAY": "0",
                    "COSIGN_RETRY_DELAY": "0",
                    "COSIGN_VERIFY_DELAY": "0",
                    "GITHUB_SHA": "1" * 40,
                    "GITHUB_REF": "refs/heads/main",
                    "GITHUB_EVENT_NAME": "push",
                    "GITHUB_REPOSITORY": "example-org/axle",
                    "GITHUB_SERVER_URL": "https://github.com",
                    "GITHUB_RUN_ID": "42",
                    "GITHUB_RUN_ATTEMPT": "1",
                    "GITHUB_WORKFLOW_REF": "example-org/axle/.github/workflows/build-images.yml@refs/heads/main",
                    "GITHUB_STEP_SUMMARY": str(tmp / "summary.txt"),
                }
            )
            env.pop("GH_TOKEN", None)
            res = subprocess.run(
                ["bash", str(RELEASE_PUBLISH_SH), str(frags)],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
            calls = cosign_log.read_text(encoding="utf-8").splitlines()
            self.assertTrue(calls[0].startswith("sign "), calls)
            self.assertIn(f"--key {pub_file}", calls[1], calls)
            self.assertTrue(calls[1].startswith("verify "), calls)


if __name__ == "__main__":
    unittest.main()
