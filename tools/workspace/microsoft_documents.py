#!/usr/bin/env python3
"""Enroll an isolated Sites.Selected reader. No customer content or credentials are output.

Uses the operator's Azure CLI profile for app administration. A separate, existing
Sites.FullControl.All bootstrap token arrives on stdin for site assignments only.
Google service account provisioning is deliberately separate from customer consent.
Reruns reconcile the owned app and reject unexpected credentials/grants; never delete
an existing app or silently adopt an untagged app with the same display name.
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

GRAPH = "https://graph.microsoft.com/v1.0"
GRAPH_APP = "00000003-0000-0000-c000-000000000000"
TAG = "axle:workspace:document-reader:v1"


def graph(token, path, method="GET", body=None):
    require(
        path.startswith("/") and not path.startswith("//"),
        "relative Graph path required",
    )
    request = urllib.request.Request(
        GRAPH + path,
        method=method,
        headers={
            "Authorization": "Bearer " + token,
            "Content-Type": "application/json",
        },
        data=json.dumps(body).encode() if body is not None else None,
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            data = response.read()
            return json.loads(data) if data else {}
    except urllib.error.HTTPError as error:
        # Do not expose error bodies: identity endpoints may echo credentials.
        raise RuntimeError(f"Graph {method} failed HTTP {error.code}") from None


def collection(token, path):
    result = graph(token, path)
    require(
        "@odata.nextLink" not in result,
        "unexpected pagination; narrow the inventory query",
    )
    return result["value"]


def enroll(config, admin, sites_admin, subject):
    manifest = plan(config)
    require(
        config["provider"] == "microsoft"
        and config["capabilities"] == ["documents.read"],
        "documents-only Microsoft manifest required",
    )
    require(
        re.fullmatch(r"[0-9]{10,30}", subject),
        "Google service-account numeric unique ID required",
    )
    name = "axle-" + config["spoke"] + "-document-reader"
    query = urllib.parse.urlencode({"$filter": "displayName eq '" + name + "'"})
    apps = collection(admin, "/applications?" + query)
    require(len(apps) <= 1, "ambiguous reader app name")
    graph_sp = collection(
        admin,
        "/servicePrincipals?"
        + urllib.parse.urlencode({"$filter": "appId eq '" + GRAPH_APP + "'"}),
    )[0]
    role = next(
        r["id"]
        for r in graph_sp["appRoles"]
        if r["value"] == "Sites.Selected" and "Application" in r["allowedMemberTypes"]
    )
    access = [
        {"resourceAppId": GRAPH_APP, "resourceAccess": [{"id": role, "type": "Role"}]}
    ]
    if apps:
        app = apps[0]
        require(
            TAG in app.get("tags", [])
            and manifest["configFingerprint"] in app.get("tags", []),
            "refusing to adopt unowned app",
        )
        require(
            not app.get("passwordCredentials") and not app.get("keyCredentials"),
            "reader has unexpected stored credentials",
        )
        require(
            app.get("requiredResourceAccess") == access,
            "reader has unexpected requested permissions",
        )
    else:
        app = graph(
            admin,
            "/applications",
            "POST",
            {
                "displayName": name,
                "signInAudience": "AzureADMyOrg",
                "tags": [TAG, manifest["configFingerprint"]],
                "requiredResourceAccess": access,
            },
        )
    # Emit recoverable identity metadata immediately, including on a partial failure.
    print(
        json.dumps(
            {"appId": app["appId"], "appObjectId": app["id"], "stage": "application"}
        ),
        file=sys.stderr,
        flush=True,
    )
    sps = collection(
        admin,
        "/servicePrincipals?"
        + urllib.parse.urlencode({"$filter": "appId eq '" + app["appId"] + "'"}),
    )
    require(len(sps) <= 1, "ambiguous reader service principal")
    sp = (
        sps[0]
        if sps
        else graph(
            admin, "/servicePrincipals", "POST", {"appId": app["appId"], "tags": [TAG]}
        )
    )
    grants = collection(admin, f"/servicePrincipals/{sp['id']}/appRoleAssignments")
    require(
        all(
            g["resourceId"] == graph_sp["id"] and g["appRoleId"] == role for g in grants
        ),
        "unexpected additive application grant",
    )
    require(
        not collection(admin, f"/servicePrincipals/{sp['id']}/oauth2PermissionGrants"),
        "unexpected delegated grants",
    )
    if not grants:
        graph(
            admin,
            f"/servicePrincipals/{sp['id']}/appRoleAssignments",
            "POST",
            {"principalId": sp["id"], "resourceId": graph_sp["id"], "appRoleId": role},
        )
    federation = {
        "name": "axle-google-workload",
        "issuer": "https://accounts.google.com",
        "subject": subject,
        "audiences": ["api://AzureADTokenExchange"],
    }
    trusts = collection(
        admin, f"/applications/{app['id']}/federatedIdentityCredentials"
    )
    require(
        len(trusts) <= 1
        and all(all(t.get(k) == v for k, v in federation.items()) for t in trusts),
        "unexpected federation trust",
    )
    if not trusts:
        graph(
            admin,
            f"/applications/{app['id']}/federatedIdentityCredentials",
            "POST",
            federation,
        )
    bindings = []
    for root in manifest["configuration"]["roots"]:
        site = graph(
            sites_admin, "/sites/" + urllib.parse.quote(root["id"], safe=":/,")
        )
        path = f"/sites/{site['id']}/permissions"
        permissions = collection(sites_admin, path)
        matches = [
            p
            for p in permissions
            if any(
                i.get("application", {}).get("id") == app["appId"]
                for i in p.get(
                    "grantedToIdentitiesV2", p.get("grantedToIdentities", [])
                )
            )
        ]
        require(
            len(matches) <= 1 and all(p["roles"] == ["read"] for p in matches),
            "unexpected reader site permission",
        )
        permission = (
            matches[0]
            if matches
            else graph(
                sites_admin,
                path,
                "POST",
                {
                    "roles": ["read"],
                    "grantedToIdentities": [
                        {"application": {"id": app["appId"], "displayName": name}}
                    ],
                },
            )
        )
        bindings.append(
            {
                "root": root["id"],
                "siteId": site["id"],
                "permissionId": permission["id"],
                "roles": permission["roles"],
            }
        )
    return {
        "version": 1,
        "spoke": config["spoke"],
        "providerTenantId": config["providerTenantId"],
        "appId": app["appId"],
        "appObjectId": app["id"],
        "servicePrincipalId": sp["id"],
        "googleSubject": subject,
        "nativeRoles": ["Sites.Selected"],
        "sites": bindings,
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
    parser.add_argument("--google-subject", required=True)
    parser.add_argument("--az", default="az")
    args = parser.parse_args()
    config = json.loads(args.manifest.read_text())
    plan(config)  # Validate before requesting tokens or mutating anything.
    profile = json.loads(
        subprocess.check_output(
            [args.az, "account", "show", "-o", "json"], stderr=subprocess.DEVNULL
        )
    )
    require(
        profile["tenantId"] == config["providerTenantId"],
        "Azure CLI tenant differs from manifest",
    )
    admin = (
        subprocess.check_output(
            [
                args.az,
                "account",
                "get-access-token",
                "--resource",
                "https://graph.microsoft.com",
                "--query",
                "accessToken",
                "-o",
                "tsv",
            ],
            stderr=subprocess.DEVNULL,
        )
        .decode()
        .strip()
    )
    sites_admin = sys.stdin.read().strip()
    require(bool(sites_admin), "separate site-bootstrap token required on stdin")
    # Ensure the site bootstrap belongs to the same provider tenant before using it.
    org = collection(sites_admin, "/organization?$select=id")
    require(
        len(org) == 1 and org[0]["id"] == config["providerTenantId"],
        "site bootstrap tenant differs from manifest",
    )
    print(json.dumps(enroll(config, admin, sites_admin, args.google_subject), indent=2))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, RuntimeError, subprocess.CalledProcessError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
