#!/usr/bin/env python3
"""Print one Keycloak access token from a client-credentials grant.

The client secret is read from the macOS Keychain (default) or, with
--store secret-service, from the Linux Secret Service (`secret-tool`).
stdout is the access token and nothing else. The secret is not printed, logged, or put on the
token URL.

Example:
  python3 examples/print-client-credentials-token.py \\
    --issuer https://auth.example/realms/hub \\
    --client-id axle-responder-claude-code
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request


class TokenError(Exception):
    pass


def read_keychain(
    service: str, account: str, run=subprocess.run, store: str = "keychain"
) -> str:
    if store == "secret-service":
        argv = ["secret-tool", "lookup", "service", service, "account", account]
    else:
        argv = ["security", "find-generic-password", "-s", service, "-a", account, "-w"]
    proc = run(argv, capture_output=True, text=True)
    if proc.returncode != 0:
        raise TokenError(f"{store} lookup failed")
    raw = proc.stdout or ""
    if raw.endswith("\n"):
        raw = raw[:-1]
    if not raw or "\n" in raw or "\r" in raw:
        raise TokenError("keychain item must be one line")
    return raw


def token_endpoint(issuer: str) -> str:
    parsed = urllib.parse.urlparse(issuer.strip())
    if (
        parsed.scheme not in ("https", "http")
        or parsed.username
        or parsed.password
        or not parsed.netloc
    ):
        raise TokenError("issuer must be an http(s) URL without credentials")
    if parsed.query or parsed.fragment:
        raise TokenError("issuer must not carry a query or fragment")
    return issuer.strip().rstrip("/") + "/protocol/openid-connect/token"


def fetch_access_token(
    issuer: str, client_id: str, client_secret: str, urlopen=urllib.request.urlopen
) -> str:
    body = urllib.parse.urlencode(
        {
            "grant_type": "client_credentials",
            "client_id": client_id,
            "client_secret": client_secret,
        }
    ).encode()
    req = urllib.request.Request(
        token_endpoint(issuer),
        data=body,
        method="POST",
        headers={
            "content-type": "application/x-www-form-urlencoded",
            "accept": "application/json",
        },
    )
    try:
        with urlopen(req, timeout=30) as res:
            raw = res.read()
    except urllib.error.HTTPError as err:
        err.read()
        raise TokenError(f"token endpoint failed ({err.code})") from None
    except (urllib.error.URLError, TimeoutError) as err:
        raise TokenError("token endpoint failed") from err
    try:
        parsed = json.loads(raw.decode())
    except (UnicodeDecodeError, json.JSONDecodeError) as err:
        raise TokenError("token endpoint did not return json") from err
    token = parsed.get("access_token") if isinstance(parsed, dict) else None
    if not isinstance(token, str) or not token or any(ch.isspace() for ch in token):
        raise TokenError("token endpoint did not return an access token")
    return token


def main(
    argv: list[str] | None = None, run=subprocess.run, urlopen=urllib.request.urlopen
) -> int:
    parser = argparse.ArgumentParser(
        description="Print one client-credentials access token."
    )
    parser.add_argument(
        "--issuer",
        required=True,
        help="Hub realm issuer, with no credentials in the URL",
    )
    parser.add_argument("--client-id", required=True)
    parser.add_argument("--keychain-service", default="axle-responder-claude-code")
    parser.add_argument("--keychain-account", default="client-secret")
    parser.add_argument(
        "--store",
        choices=("keychain", "secret-service"),
        default="keychain",
        help="macOS Keychain (security) or Linux Secret Service (secret-tool)",
    )
    args = parser.parse_args(argv)
    try:
        secret = read_keychain(
            args.keychain_service, args.keychain_account, run, args.store
        )
        token = fetch_access_token(args.issuer, args.client_id, secret, urlopen)
    except TokenError as err:
        print(str(err), file=sys.stderr)
        return 1
    sys.stdout.write(token + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
