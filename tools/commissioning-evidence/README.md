# Commissioning evidence verification

Offline check that a hub-admin commissioning evidence record is signed, bound
to a pinned verifier revision or digest, and timestamped. The A1 runtime
isolation gate and the section B MCP gate in
[hub-admin-assistant-commissioning.md](../../docs/runbooks/hub-admin-assistant-commissioning.md)
use this check when the operator turns provenance enforcement on.

This repository does not ship a commissioning signing key. The operator
generates a key pair, keeps the private half outside the repository, and
passes the public half as `--trusted-key`.

## Record

JSON object, schema `commissioning-evidence.v1`:

```json
{
  "schema": "commissioning-evidence.v1",
  "gate": "A1",
  "verifier_name": "runtime-isolation",
  "verifier_revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "verifier_digest": "sha256:abababababababababababababababababababababababababababababababab",
  "timestamp_utc": "2026-12-31T17:00:00Z",
  "exit_code": 0,
  "output": "isolation check passed"
}
```

`gate` is `A1` or `B`. `timestamp_utc` is UTC `YYYY-MM-DDTHH:MM:SSZ`. The
record must carry `verifier_revision`, `verifier_digest`, or both. The signed
payload is the canonical JSON of the record (sorted keys, no extra
whitespace) with any `signature` field removed.

## Commands

Sign with an operator private key that never enters this repository:

```bash
python3 tools/commissioning-evidence/verify.py sign \
  --record evidence.json \
  --signing-key /path/to/operator.pem \
  --signature evidence.sig
```

Verify against an operator public key and a pinned revision or digest:

```bash
python3 tools/commissioning-evidence/verify.py \
  --record evidence.json \
  --signature evidence.sig \
  --trusted-key /path/to/operator.pub.pem \
  --pin-revision aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa \
  --gate A1
```

Exit 0 prints `ok`. A tampered record, a signature from another key, an
unpinned revision or digest, a missing timestamp, or a non-zero `exit_code`
exits non-zero.

## Tests

```bash
python3 -m unittest discover -s tools/commissioning-evidence/tests -p 'test_*.py'
```

The tests generate synthetic Ed25519 keys in a temporary directory.
