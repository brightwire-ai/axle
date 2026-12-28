#!/usr/bin/env python3
"""Generate a deterministic, non-secret Phase-1 enrollment plan. Never calls a provider.

No generated plan is a readiness attestation. Native grants, resource boundaries,
restricted-memory authorization and exclusion handling need separate live evidence.
"""

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path

CAPABILITIES = {
    "documents.read",
    "organization.mail.ingest",
    "organization.calendar.ingest",
}
ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._,:@/-]{0,255}$")
DOMAIN = re.compile(r"^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$")
GOOGLE = "https://www.googleapis.com/auth/"


def require(ok, message):
    if not ok:
        raise ValueError(message)


def closed(value, fields, label):
    require(
        isinstance(value, dict) and set(value) == set(fields), f"invalid {label} fields"
    )


def strings(value, label, pattern=ID):
    require(
        isinstance(value, list)
        and all(isinstance(v, str) and pattern.fullmatch(v) for v in value),
        f"invalid {label}",
    )
    require(len(set(value)) == len(value), f"duplicate {label}")
    return sorted(value)


def validate(raw):
    closed(
        raw,
        [
            "version",
            "spoke",
            "provider",
            "providerTenantId",
            "domains",
            "capabilities",
            "roots",
            "employees",
        ],
        "enrollment",
    )
    require(
        type(raw["version"]) is int and raw["version"] == 1,
        "unsupported enrollment version",
    )
    require(
        isinstance(raw["spoke"], str)
        and re.fullmatch(r"[a-z][a-z0-9-]{1,22}", raw["spoke"]),
        "invalid spoke",
    )
    require(raw["provider"] in ("google", "microsoft"), "unsupported provider")
    tenant = raw["providerTenantId"]
    pattern = (
        r"C[a-zA-Z0-9]+"
        if raw["provider"] == "google"
        else r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
    )
    require(
        isinstance(tenant, str) and re.fullmatch(pattern, tenant),
        "providerTenantId must be the immutable customer/tenant ID",
    )
    domains = strings(raw["domains"], "domains", DOMAIN)
    require(bool(domains), "verified domains required")
    caps = strings(raw["capabilities"], "capabilities")
    require(
        bool(caps) and set(caps) <= CAPABILITIES,
        "unsupported capability; v1 plans read/ingestion only",
    )
    require(isinstance(raw["roots"], list), "roots must be a list")
    roots = []
    for root in raw["roots"]:
        closed(root, ["kind", "id"], "root")
        expected = "shared-drive" if raw["provider"] == "google" else "sharepoint-site"
        require(
            root["kind"] == expected
            and isinstance(root["id"], str)
            and ID.fullmatch(root["id"]),
            "invalid provider root",
        )
        roots.append(dict(root))
    require(len({r["id"] for r in roots}) == len(roots), "duplicate root")
    require(
        bool(roots) == ("documents.read" in caps),
        "document capability requires explicit roots; unused roots are forbidden",
    )
    employees = raw["employees"]
    if any(c.startswith("organization.") for c in caps):
        closed(
            employees,
            [
                "selection",
                "includedSubjects",
                "excludedSubjects",
                "exclusionRationale",
                "retentionDays",
            ],
            "employees",
        )
        require(
            employees["selection"] in ("selected", "all-active-humans"),
            "explicit employee selection required",
        )
        included = strings(employees["includedSubjects"], "included subjects")
        excluded = strings(employees["excludedSubjects"], "excluded subjects")
        require(
            bool(included) == (employees["selection"] == "selected"),
            "selected mode needs subjects; all-active mode must not supply them",
        )
        require(
            not set(included).intersection(excluded),
            "included/excluded subjects overlap",
        )
        require(
            isinstance(employees["exclusionRationale"], str)
            and 12 <= len(employees["exclusionRationale"].strip()) <= 500,
            "record the reviewed privacy exclusions, even if none",
        )
        require(
            type(employees["retentionDays"]) is int
            and 1 <= employees["retentionDays"] <= 3650,
            "retentionDays must be 1..3650",
        )
        employees = {
            **employees,
            "includedSubjects": included,
            "excludedSubjects": excluded,
            "exclusionRationale": employees["exclusionRationale"].strip(),
        }
    else:
        require(
            employees is None, "employees must be null for documents-only enrollment"
        )
    return {
        **raw,
        "domains": domains,
        "capabilities": caps,
        "roots": sorted(roots, key=lambda r: r["id"]),
        "employees": employees,
    }


def plan(raw):
    config = validate(raw)
    identities = []
    google = config["provider"] == "google"
    caps = config["capabilities"]
    if "documents.read" in caps:
        identities.append(
            {
                "role": "document-reader",
                "credential": "google-service-account"
                if google
                else "entra-application",
                "scopes": [GOOGLE + "drive.readonly"] if google else ["Sites.Selected"],
                "resourceBindings": [
                    {**r, "role": "reader" if google else "read"}
                    for r in config["roots"]
                ],
                "delegation": "none",
                "nativeBoundary": "shared-drive membership"
                if google
                else "selected site permission assignments",
            }
        )
    if any(c.startswith("organization.") for c in caps):
        identities.append(
            {
                "role": "directory-reader",
                "credential": "google-dwd-service-account"
                if google
                else "entra-application",
                "scopes": [GOOGLE + "admin.directory.user.readonly"]
                if google
                else ["User.Read.All"],
                "resourceBindings": [],
                "delegation": "dedicated directory admin subject" if google else "none",
                "nativeBoundary": "directory metadata; not a content permission",
            }
        )
    for capability, role, scope, exchange_role in [
        (
            "organization.mail.ingest",
            "mail-ingestor",
            "gmail.readonly",
            "Application Mail.Read",
        ),
        (
            "organization.calendar.ingest",
            "calendar-ingestor",
            "calendar.readonly",
            "Application Calendars.Read",
        ),
    ]:
        if capability not in caps:
            continue
        identities.append(
            {
                "role": role,
                "credential": "google-dwd-service-account"
                if google
                else "entra-application",
                "scopes": [GOOGLE + scope] if google else [],
                "exchangeRoles": [] if google else [exchange_role],
                "resourceBindings": [
                    {"kind": "employee-selection", "selection": config["employees"]}
                ],
                "delegation": "broker-selected eligible human subject"
                if google
                else "none",
                "nativeBoundary": "DWD scopes do not restrict impersonated subjects; broker enforcement required"
                if google
                else "Exchange Application RBAC resource scope; no additive unscoped Entra mail/calendar permissions",
            }
        )
    fingerprint = hashlib.sha256(
        json.dumps(config, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()
    prerequisites = [
        "verify-provider-tenant-and-domains",
        "inventory-existing-grants-and-shared-dependencies",
        "provision-isolated-credentials",
        "verify-positive-and-negative-resource-access",
        "enable-resource-aware-adapter",
        "verify-revocation",
    ]
    if "documents.read" in caps:
        prerequisites += [
            "verify-document-audiences-and-inherited-membership",
            "verify-acl-search-fetch-citation-cache-denials",
        ]
    if config["employees"]:
        prerequisites += [
            "verify-active-human-roster-and-exclusions",
            "verify-restricted-memory-and-retention",
            "verify-no-interactive-cross-employee-mail",
            "configure-crm-publication-separately",
        ]
    steps = [
        "Create isolated keyless service accounts in Axle's provider project."
        if google
        else "Create separate Entra applications for the listed roles; preserve any legacy Teams dependency."
    ]
    if "documents.read" in caps:
        steps.append(
            "Grant reader membership at the approved Shared Drive roots to the document identity or its managed group; no Drive DWD."
            if google
            else "Consent Sites.Selected and assign read only on the selected sites."
        )
    if config["employees"]:
        steps += (
            [
                "Authorize only the listed DWD scopes per client ID, with a separate directory-reader identity.",
                "Enforce subject eligibility in the credential broker before activating ingestion.",
            ]
            if google
            else [
                "Consent only the separate directory-reader permission for roster discovery.",
                "Register mail/calendar service principals in Exchange and assign the listed scoped Application RBAC roles; these identities must not have additive unscoped Entra mail/calendar grants.",
            ]
        )
    return {
        "version": 1,
        "configFingerprint": fingerprint,
        "state": "planned",
        "ready": False,
        "configuration": config,
        "identities": identities,
        "unmetPrerequisites": prerequisites,
        "reset": {
            "automaticDeletion": False,
            "preserveCustomerData": True,
            "retirementRequires": [
                "exact-resource-inventory",
                "replacement-verified",
                "shared-dependency-check",
                "rollback-record",
            ],
        },
        "providerSteps": steps,
        "sources": (
            [
                "https://developers.google.com/identity/protocols/oauth2/service-account",
                "https://developers.google.com/workspace/gmail/api/auth/scopes",
                "https://developers.google.com/workspace/drive/api/guides/manage-sharing",
            ]
            if google
            else [
                "https://learn.microsoft.com/en-us/exchange/permissions-exo/application-rbac",
                "https://learn.microsoft.com/en-us/graph/permissions-selected-overview",
            ]
        ),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", type=Path)
    args = parser.parse_args()
    try:
        result = plan(json.loads(args.input.read_text()))
    except (ValueError, OSError, TypeError):
        # Do not echo raw input, paths or parser excerpts: an operator may have supplied secrets accidentally.
        print(
            "Invalid enrollment input; see the v1 example and required fields in tools/workspace/README.md.",
            file=sys.stderr,
        )
        return 2
    print(json.dumps(result, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
