"""Provenance checks for commissioning evidence records.

  python3 -m unittest discover -s tools/commissioning-evidence/tests -p 'test_*.py'

Keys are generated in a temporary directory for each test. Nothing is read
from the repository key store.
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
TOOL_DIR = os.path.dirname(HERE)
VERIFY = os.path.join(TOOL_DIR, "verify.py")
sys.path.insert(0, TOOL_DIR)

import evidence  # noqa: E402


def _openssl(args: list[str]) -> None:
    subprocess.run(
        ["openssl", *args],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )


class EvidenceVerifyTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp(prefix="commissioning-evidence-")
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.priv = os.path.join(self.tmp, "trusted.pem")
        self.pub = os.path.join(self.tmp, "trusted.pub.pem")
        self.other_priv = os.path.join(self.tmp, "other.pem")
        self.other_pub = os.path.join(self.tmp, "other.pub.pem")
        self._make_key(self.priv, self.pub)
        self._make_key(self.other_priv, self.other_pub)
        self.revision = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        self.digest = "sha256:" + ("ab" * 32)
        self.record = {
            "schema": "commissioning-evidence.v1",
            "gate": "A1",
            "verifier_name": "runtime-isolation",
            "verifier_revision": self.revision,
            "verifier_digest": self.digest,
            "timestamp_utc": "2026-12-31T17:00:00Z",
            "exit_code": 0,
            "output": "isolation check passed",
        }

    def _make_key(self, priv: str, pub: str) -> None:
        _openssl(["genpkey", "-algorithm", "ED25519", "-out", priv])
        _openssl(["pkey", "-in", priv, "-pubout", "-out", pub])

    def _write_record(self, record: dict, name: str = "record.json") -> str:
        path = os.path.join(self.tmp, name)
        with open(path, "w", encoding="utf-8") as fh:
            json.dump(record, fh, indent=2)
            fh.write("\n")
        return path

    def _sign(self, record_path: str, priv: str, name: str = "record.sig") -> str:
        sig_path = os.path.join(self.tmp, name)
        payload_path = os.path.join(self.tmp, "payload.bin")
        with open(record_path, encoding="utf-8") as fh:
            record = json.load(fh)
        with open(payload_path, "wb") as fh:
            fh.write(evidence.canonical_bytes(record))
        _openssl(
            [
                "pkeyutl",
                "-sign",
                "-inkey",
                priv,
                "-rawin",
                "-in",
                payload_path,
                "-out",
                sig_path,
            ]
        )
        return sig_path

    def _verify(
        self,
        record_path: str,
        sig_path: str,
        pub: str | None = None,
        pin_revision: str | None = None,
        pin_digest: str | None = None,
        gate: str | None = "A1",
    ) -> subprocess.CompletedProcess[str]:
        cmd = [
            sys.executable,
            VERIFY,
            "--record",
            record_path,
            "--signature",
            sig_path,
            "--trusted-key",
            pub or self.pub,
        ]
        if pin_revision is not None:
            cmd.extend(["--pin-revision", pin_revision])
        if pin_digest is not None:
            cmd.extend(["--pin-digest", pin_digest])
        if gate is not None:
            cmd.extend(["--gate", gate])
        return subprocess.run(cmd, capture_output=True, text=True)

    def test_valid_signed_record_passes(self) -> None:
        record_path = self._write_record(self.record)
        sig_path = self._sign(record_path, self.priv)
        result = self._verify(
            record_path,
            sig_path,
            pin_revision=self.revision,
            pin_digest=self.digest,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("ok", result.stdout)

    def test_tampered_record_fails(self) -> None:
        record_path = self._write_record(self.record)
        sig_path = self._sign(record_path, self.priv)
        tampered = dict(self.record)
        tampered["output"] = "isolation check passed (edited)"
        tampered_path = self._write_record(tampered, "tampered.json")
        result = self._verify(
            tampered_path,
            sig_path,
            pin_revision=self.revision,
            pin_digest=self.digest,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("signature", result.stderr.lower())

    def test_wrong_key_fails(self) -> None:
        record_path = self._write_record(self.record)
        sig_path = self._sign(record_path, self.other_priv)
        result = self._verify(
            record_path,
            sig_path,
            pub=self.pub,
            pin_revision=self.revision,
            pin_digest=self.digest,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("signature", result.stderr.lower())

    def test_unpinned_revision_fails(self) -> None:
        record_path = self._write_record(self.record)
        sig_path = self._sign(record_path, self.priv)
        result = self._verify(
            record_path,
            sig_path,
            pin_revision="bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            pin_digest=self.digest,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("revision", result.stderr.lower())

    def test_missing_timestamp_fails(self) -> None:
        record = dict(self.record)
        del record["timestamp_utc"]
        record_path = self._write_record(record)
        # Sign whatever canonical form the incomplete record produces so the
        # failure is the missing timestamp, not a signature mismatch.
        sig_path = self._sign(record_path, self.priv)
        result = self._verify(
            record_path,
            sig_path,
            pin_revision=self.revision,
            pin_digest=self.digest,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("timestamp", result.stderr.lower())

    def test_failed_exit_code_cannot_pass(self) -> None:
        record = dict(self.record)
        record["exit_code"] = 1
        record_path = self._write_record(record)
        sig_path = self._sign(record_path, self.priv)
        result = self._verify(
            record_path,
            sig_path,
            pin_revision=self.revision,
            pin_digest=self.digest,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("exit_code", result.stderr.lower())

    def _assert_exit_code_rejected(self, exit_code: object, name: str) -> None:
        record = dict(self.record)
        record["exit_code"] = exit_code
        record_path = self._write_record(record, name)
        sig_path = self._sign(record_path, self.priv, name.replace(".json", ".sig"))
        result = self._verify(
            record_path,
            sig_path,
            pin_revision=self.revision,
            pin_digest=self.digest,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("exit_code", result.stderr.lower())

    def test_exit_code_false_fails(self) -> None:
        self._assert_exit_code_rejected(False, "exit-false.json")

    def test_exit_code_float_zero_fails(self) -> None:
        self._assert_exit_code_rejected(0.0, "exit-float.json")

    def test_exit_code_string_zero_fails(self) -> None:
        self._assert_exit_code_rejected("0", "exit-string.json")

    def test_exit_code_none_fails(self) -> None:
        self._assert_exit_code_rejected(None, "exit-none.json")

    def test_exit_code_integer_zero_passes(self) -> None:
        record = dict(self.record)
        record["exit_code"] = 0
        record_path = self._write_record(record, "exit-zero.json")
        sig_path = self._sign(record_path, self.priv, "exit-zero.sig")
        result = self._verify(
            record_path,
            sig_path,
            pin_revision=self.revision,
            pin_digest=self.digest,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("ok", result.stdout)

    def test_missing_pin_fails_closed(self) -> None:
        record_path = self._write_record(self.record)
        sig_path = self._sign(record_path, self.priv)
        result = self._verify(record_path, sig_path)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("pin", result.stderr.lower())
