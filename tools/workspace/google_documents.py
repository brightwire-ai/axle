#!/usr/bin/env python3
"""Grant an isolated keyless reader membership on explicitly enrolled Shared Drives.

Uses the operator's isolated gcloud profile (Drive OAuth access required). Verifies
the Cloud organization's Workspace customer ID and admin authority over every root
before changing membership. Does not authorize DWD, change sharing policy, grant
IAM roles, send notifications or modify customer content. Provision and audit the
dedicated service account separately; never reuse an existing broad identity.
"""

import argparse
import json
import re
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from enroll import plan, require

BASE = "https://www.googleapis.com/drive/v3"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def drive(token, path, method="GET", body=None):
    require(
        path.startswith("/") and not path.startswith("//"),
        "relative Drive path required",
    )
    request = urllib.request.Request(
        BASE + path,
        method=method,
        headers={
            "Authorization": "Bearer " + token,
            "Content-Type": "application/json",
        },
        data=json.dumps(body).encode() if body is not None else None,
    )
    try:
        with urllib.request.build_opener(NoRedirect).open(
            request, timeout=30
        ) as response:
            data = response.read()
            return json.loads(data) if data else {}
    except urllib.error.HTTPError as error:
        raise RuntimeError(f"Drive {method} failed HTTP {error.code}") from None


def validate_input(config, reader):
    manifest = plan(config)
    require(
        config["provider"] == "google" and config["capabilities"] == ["documents.read"],
        "documents-only Google manifest required",
    )
    require(
        re.fullmatch(
            r"[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z][a-z0-9-]{4,28}[a-z0-9]\.iam\.gserviceaccount\.com",
            reader,
        ),
        "service-account email required",
    )
    return manifest


def enroll(config, admin, reader):
    manifest = validate_input(config, reader)
    roots = manifest["configuration"]["roots"]
    # Preflight ALL roots before mutating any, including existing elevated bindings.
    prepared = []
    for root in roots:
        root_id = urllib.parse.quote(root["id"], safe="")
        shared = drive(
            admin,
            "/drives/"
            + root_id
            + "?useDomainAdminAccess=true&fields=id,capabilities(canManageMembers)",
        )
        require(
            shared.get("id") == root["id"]
            and shared.get("capabilities", {}).get("canManageMembers") is True,
            "root is not an administrable Shared Drive in this tenant",
        )
        path = "/files/" + root_id + "/permissions"
        result = drive(
            admin,
            path
            + "?supportsAllDrives=true&useDomainAdminAccess=true&pageSize=100&fields=nextPageToken,permissions(id,type,role,emailAddress,deleted)",
        )
        require(
            not result.get("nextPageToken"),
            "permission inventory paginated; refuse incomplete preflight",
        )
        matches = [
            p
            for p in result.get("permissions", [])
            if p.get("emailAddress", "").lower() == reader
        ]
        require(
            len(matches) <= 1
            and all(
                p.get("type") == "user"
                and p.get("role") == "reader"
                and not p.get("deleted")
                for p in matches
            ),
            "reader has an unexpected existing binding",
        )
        prepared.append((root, path, matches))
    bindings = []
    for root, path, matches in prepared:
        permission = (
            matches[0]
            if matches
            else drive(
                admin,
                path
                + "?supportsAllDrives=true&useDomainAdminAccess=true&sendNotificationEmail=false&fields=id,type,role,emailAddress",
                "POST",
                {"type": "user", "role": "reader", "emailAddress": reader},
            )
        )
        require(
            permission.get("role") == "reader", "provider did not return a reader grant"
        )
        bindings.append(
            {"root": root["id"], "permissionId": permission["id"], "role": "reader"}
        )
        print(
            json.dumps({"stage": "root-membership", **bindings[-1]}),
            file=sys.stderr,
            flush=True,
        )
    return {
        "version": 1,
        "spoke": config["spoke"],
        "providerTenantId": config["providerTenantId"],
        "configFingerprint": manifest["configFingerprint"],
        "serviceAccount": reader,
        "authProfile": "shared-drive-reader",
        "delegation": "none",
        "scopes": ["https://www.googleapis.com/auth/drive.readonly"],
        "roots": bindings,
        "ready": False,
        "pending": [
            "live permission probes",
            "runtime cutover",
            "user retrieval authorization",
        ],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("--reader", required=True)
    parser.add_argument("--gcloud", default="gcloud")
    args = parser.parse_args()
    config = json.loads(args.manifest.read_text())
    validate_input(config, args.reader)

    def cli(*parts):
        return (
            subprocess.check_output([args.gcloud, *parts], stderr=subprocess.DEVNULL)
            .decode()
            .strip()
        )

    organizations = json.loads(
        cli(
            "organizations",
            "list",
            "--format=json(name,displayName,owner.directoryCustomerId)",
        )
    )
    matches = [
        org
        for org in organizations
        if org.get("owner", {}).get("directoryCustomerId") == config["providerTenantId"]
    ]
    require(
        len(matches) == 1 and matches[0].get("displayName") in config["domains"],
        "gcloud organization differs from manifest customer/domain",
    )
    account = cli("config", "get-value", "account")
    require(
        account.rsplit("@", 1)[-1] in config["domains"],
        "active admin account is outside enrolled domains",
    )
    token = cli("auth", "print-access-token")
    print(json.dumps(enroll(config, token, args.reader), indent=2))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, RuntimeError, subprocess.CalledProcessError):
        # Never echo CLI output, supplied credentials, or provider response bodies.
        print(
            "Google enrollment failed; verify manifest, admin profile, root permissions and sharing policy.",
            file=sys.stderr,
        )
        sys.exit(1)
