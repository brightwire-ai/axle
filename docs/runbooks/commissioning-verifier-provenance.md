# Commissioning verifier provenance

This runbook is the evidence contract for hub-admin assistant commissioning
gates A1 and section B. It builds on the external-verifier limitation
documented in pull request #116: those gates depend on verifiers the
deployment operates, and a self-reported name, version, and output do not
prove which verifier ran.

Issue #207 records the decision: enforced provenance is required. Evidence
must be signed, bound to a pinned approved verifier revision or digest, and
carry a UTC timestamp. Evidence that fails the check cannot satisfy A1 or
section B.

This repository does not distribute a commissioning signing key. Key
generation, custody, and rotation stay with the operator.

## Record

Each A1 or section B run produces one JSON record,
`commissioning-evidence.v1`, as specified in
[`tools/commissioning-evidence/README.md`](../../tools/commissioning-evidence/README.md).
The record names the gate, the verifier, the pinned revision or digest, a
UTC timestamp, the verifier exit code, and non-secret output. Tokens and
secret values stay out of the record.

## Check

The operator verifies the detached signature with a trusted public key and
the approved pin:

```bash
python3 tools/commissioning-evidence/verify.py \
  --record evidence.json \
  --signature evidence.sig \
  --trusted-key /path/to/operator.pub.pem \
  --pin-revision <approved-revision> \
  --gate A1
```

Use `--gate B` for the MCP verifier. `--pin-digest sha256:<hex>` may replace
or accompany `--pin-revision`. The command exits 0 only when every check
passes.

A1 or section B may treat the evidence as passing only when:

1. the external verifier itself met the gate's existing pass rules; and
2. `verify.py` exited 0 for that gate's record.

A tampered record, a signature from an untrusted key, an unpinned revision
or digest, a missing timestamp, or a non-zero verifier exit fails the check.
Failed evidence cannot satisfy A1 or section B.

## Rollout

Provenance enforcement is opt-in. Existing commissioning does not yet
require a signed record, and this repository does not ship a trusted key.
Until the operator supplies `--trusted-key` and a pin, unsigned records stay
`unverified` and the previous self-reported evidence rules still apply.

When the operator turns enforcement on for a commissioning run, A1 and
section B require `verify.py` to exit 0. Records collected before that
point stay flagged `unverified` and do not become verified by age.

Turning enforcement on by default would block commissioning for every
deployment that has not yet created and pinned an operator key. That key
distribution is an operator decision, so the default stays opt-in.
