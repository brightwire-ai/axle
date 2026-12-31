"""Canonical commissioning evidence records and offline signature checks.

The signed payload is the canonical JSON of the record with any `signature`
field removed. Operators supply trusted public keys and pinned verifier
revisions or digests. This module does not load a repository signing key.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import tempfile
from typing import Any

SCHEMA = "commissioning-evidence.v1"
GATES = frozenset({"A1", "B"})
TIMESTAMP_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$")
REVISION_RE = re.compile(r"^[0-9a-f]{7,64}$")
DIGEST_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
REQUIRED_FIELDS = (
    "schema",
    "gate",
    "verifier_name",
    "timestamp_utc",
    "exit_code",
)


class EvidenceError(Exception):
    """A record failed a provenance or integrity check."""


def canonical_bytes(record: dict[str, Any]) -> bytes:
    payload = {key: value for key, value in record.items() if key != "signature"}
    return json.dumps(
        payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False
    ).encode("utf-8")


def load_record(path: str) -> dict[str, Any]:
    try:
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
    except FileNotFoundError as exc:
        raise EvidenceError(f"record not found: {path}") from exc
    except json.JSONDecodeError as exc:
        raise EvidenceError(f"record is not valid JSON: {exc}") from exc
    if not isinstance(data, dict):
        raise EvidenceError("record must be a JSON object")
    return data


def _require_openssl() -> None:
    try:
        subprocess.run(
            ["openssl", "version"],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
    except (FileNotFoundError, subprocess.CalledProcessError) as exc:
        raise EvidenceError(
            "openssl is required to verify evidence signatures"
        ) from exc


def verify_signature(public_key: str, payload: bytes, signature_path: str) -> bool:
    _require_openssl()
    if not os.path.isfile(public_key):
        raise EvidenceError(f"trusted key not found: {public_key}")
    if not os.path.isfile(signature_path):
        raise EvidenceError(f"signature not found: {signature_path}")
    with tempfile.TemporaryDirectory(prefix="commissioning-evidence-") as tmp:
        payload_path = os.path.join(tmp, "payload.bin")
        with open(payload_path, "wb") as fh:
            fh.write(payload)
        result = subprocess.run(
            [
                "openssl",
                "pkeyutl",
                "-verify",
                "-pubin",
                "-inkey",
                public_key,
                "-rawin",
                "-in",
                payload_path,
                "-sigfile",
                signature_path,
            ],
            capture_output=True,
            text=True,
        )
    return result.returncode == 0


def sign_payload(private_key: str, payload: bytes, signature_path: str) -> None:
    _require_openssl()
    if not os.path.isfile(private_key):
        raise EvidenceError(f"signing key not found: {private_key}")
    with tempfile.TemporaryDirectory(prefix="commissioning-evidence-") as tmp:
        payload_path = os.path.join(tmp, "payload.bin")
        with open(payload_path, "wb") as fh:
            fh.write(payload)
        result = subprocess.run(
            [
                "openssl",
                "pkeyutl",
                "-sign",
                "-inkey",
                private_key,
                "-rawin",
                "-in",
                payload_path,
                "-out",
                signature_path,
            ],
            capture_output=True,
            text=True,
        )
    if result.returncode != 0:
        raise EvidenceError("failed to sign evidence record")


def check_record_shape(record: dict[str, Any], expected_gate: str | None) -> None:
    missing = [field for field in REQUIRED_FIELDS if field not in record]
    if "timestamp_utc" in missing or not str(record.get("timestamp_utc", "")).strip():
        raise EvidenceError("missing timestamp_utc")
    if missing:
        raise EvidenceError("missing fields: " + ", ".join(missing))
    if record["schema"] != SCHEMA:
        raise EvidenceError(f"unsupported schema: {record['schema']}")
    gate = record["gate"]
    if gate not in GATES:
        raise EvidenceError(f"gate must be A1 or B, got {gate!r}")
    if expected_gate is not None and gate != expected_gate:
        raise EvidenceError(f"gate {gate} does not match expected {expected_gate}")
    if not TIMESTAMP_RE.match(str(record["timestamp_utc"])):
        raise EvidenceError(
            "timestamp_utc must be UTC in the form YYYY-MM-DDTHH:MM:SSZ"
        )
    if not str(record.get("verifier_name", "")).strip():
        raise EvidenceError("missing verifier_name")
    revision = record.get("verifier_revision")
    digest = record.get("verifier_digest")
    if not revision and not digest:
        raise EvidenceError("record must include verifier_revision or verifier_digest")
    if revision is not None and not REVISION_RE.match(str(revision)):
        raise EvidenceError("verifier_revision must be a lowercase hex revision")
    if digest is not None and not DIGEST_RE.match(str(digest)):
        raise EvidenceError(
            "verifier_digest must be sha256: plus 64 lowercase hex characters"
        )
    exit_code = record["exit_code"]
    if type(exit_code) is not int or exit_code != 0:
        raise EvidenceError("exit_code must be the integer 0")


def check_pins(
    record: dict[str, Any],
    pin_revisions: list[str],
    pin_digests: list[str],
) -> None:
    if not pin_revisions and not pin_digests:
        raise EvidenceError("at least one --pin-revision or --pin-digest is required")
    if pin_revisions:
        revision = record.get("verifier_revision")
        if revision not in pin_revisions:
            raise EvidenceError(
                "verifier_revision is not in the pinned approved revisions"
            )
    if pin_digests:
        digest = record.get("verifier_digest")
        if digest not in pin_digests:
            raise EvidenceError("verifier_digest is not in the pinned approved digests")


def verify_record(
    record_path: str,
    signature_path: str,
    trusted_keys: list[str],
    pin_revisions: list[str],
    pin_digests: list[str],
    expected_gate: str | None = None,
) -> dict[str, Any]:
    if not trusted_keys:
        raise EvidenceError("at least one --trusted-key is required")
    record = load_record(record_path)
    check_record_shape(record, expected_gate)
    check_pins(record, pin_revisions, pin_digests)
    payload = canonical_bytes(record)
    if not any(verify_signature(key, payload, signature_path) for key in trusted_keys):
        raise EvidenceError("signature verification failed")
    return record
