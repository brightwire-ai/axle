#!/usr/bin/env python3
"""Verify or sign a commissioning evidence record.

  python3 tools/commissioning-evidence/verify.py \\
      --record evidence.json --signature evidence.sig \\
      --trusted-key operator.pub.pem \\
      --pin-revision <hex> [--pin-digest sha256:<hex>] [--gate A1|B]

  python3 tools/commissioning-evidence/verify.py sign \\
      --record evidence.json --signing-key operator.pem --signature evidence.sig

Exit 0 only when the record is well formed, signed by a trusted key, bound to
a pinned verifier revision or digest, timestamped, and reports exit_code 0.
Any other result exits non-zero. Trusted keys and pins are operator-supplied.
"""

from __future__ import annotations

import argparse
import sys

from evidence import (
    EvidenceError,
    canonical_bytes,
    load_record,
    sign_payload,
    verify_record,
)


def _verify_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Verify a signed commissioning evidence record."
    )
    parser.add_argument("--record", required=True, help="path to the evidence JSON")
    parser.add_argument(
        "--signature", required=True, help="path to the detached signature"
    )
    parser.add_argument(
        "--trusted-key",
        action="append",
        default=[],
        dest="trusted_keys",
        help="operator-supplied public key PEM (repeatable)",
    )
    parser.add_argument(
        "--pin-revision",
        action="append",
        default=[],
        dest="pin_revisions",
        help="approved verifier revision (repeatable)",
    )
    parser.add_argument(
        "--pin-digest",
        action="append",
        default=[],
        dest="pin_digests",
        help="approved verifier digest sha256:<hex> (repeatable)",
    )
    parser.add_argument(
        "--gate", choices=("A1", "B"), help="expected commissioning gate"
    )
    return parser


def _sign_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Sign a commissioning evidence record with an operator key."
    )
    parser.add_argument("--record", required=True)
    parser.add_argument("--signing-key", required=True)
    parser.add_argument("--signature", required=True)
    return parser


def main(argv: list[str] | None = None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    try:
        if argv and argv[0] == "sign":
            args = _sign_parser().parse_args(argv[1:])
            record = load_record(args.record)
            sign_payload(args.signing_key, canonical_bytes(record), args.signature)
            print(f"signed {args.record}")
            return 0
        args = _verify_parser().parse_args(argv)
        verify_record(
            args.record,
            args.signature,
            args.trusted_keys,
            args.pin_revisions,
            args.pin_digests,
            args.gate,
        )
        print("ok")
        return 0
    except EvidenceError as exc:
        print(str(exc), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
