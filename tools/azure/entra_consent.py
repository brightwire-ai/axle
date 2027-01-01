#!/usr/bin/env python3
"""Entra permissions manifest for an Azure hub deployment.

Generates one versioned manifest and a checklist from the same feature flags
the Azure Hub Agent template already uses. Verifies effective grants afterwards.

This program never grants admin consent and never assigns an app role. generate
and verify are pure. fetch issues HTTPS GET requests only.

  python3 tools/azure/entra_consent.py generate \\
    --selection selection.json \\
    --manifest entra-consent-manifest.json \\
    --checklist entra-consent-checklist.md
  python3 tools/azure/entra_consent.py preview --manifest entra-consent-manifest.json
  python3 tools/azure/entra_consent.py verify \\
    --manifest entra-consent-manifest.json --grants effective.json
  ENTRA_CONSENT_READ_TOKEN=<read-only token> \\
    python3 tools/azure/entra_consent.py fetch --principals principals.json --out effective.json

The read token is an environment variable. It is not an argument and it is not printed.
"""

from __future__ import annotations

import argparse
import http.client
import json
import os
import re
import shlex
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

CATALOG_PATH = Path(__file__).resolve().parent / "entra_consent_catalog.json"
GRAPH_APP_ID = "00000003-0000-0000-c000-000000000000"
SCHEMA_VERSION = 1
PROFILES = frozenset({"small", "standard", "ci-ephemeral"})
SITE_ROLES = frozenset({"read", "write", "manage", "fullcontrol"})
GRAPH_HOSTS = frozenset(
    {"graph.microsoft.com", "graph.microsoft.us", "graph.microsoft.de"}
)
GUID = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
)
SLUG = re.compile(r"^[a-z][a-z0-9-]{1,30}[a-z0-9]$")
RELEASE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$")
READ_PATHS = (
    re.compile(r"^/v1\.0/servicePrincipals/[0-9a-fA-F-]{36}$"),
    re.compile(r"^/v1\.0/servicePrincipals/[0-9a-fA-F-]{36}/appRoleAssignments$"),
    re.compile(r"^/v1\.0/oauth2PermissionGrants$"),
)
READ_QUERY = frozenset({"$filter", "$select", "$skiptoken", "$top"})
SELECTION_KEYS = frozenset(
    {
        "release",
        "profile",
        "hub_teams_bot_enabled",
        "hub_teams_channel_admin",
        "hub_sharepoint_enabled",
        "hub_sharepoint_sites",
        "rag_item_acl_enabled",
        "meeting_transcripts_enabled",
        "tenants",
    }
)
TENANT_KEYS = frozenset(
    {
        "hostname",
        "graph",
        "graph_roles",
        "realm_broker",
        "teams_bot",
        "twenty",
        "mail",
        "mail_mailboxes",
        "graph_mailboxes",
        "rag_item_acl_enabled",
        "bot_files_read_all_enabled",
        "bot_chat_read_all_enabled",
        "sharepoint_sites",
    }
)
FORBIDDEN_KEYS = frozenset(
    {
        "tenant_id",
        "tenantid",
        "client_id",
        "client_secret",
        "clientsecret",
        "password",
        "token",
        "secret",
        "app_password",
        "private_key",
    }
)
ROW_FIELDS = (
    "adminConsent",
    "api",
    "feature",
    "identity",
    "identityClass",
    "name",
    "permissionId",
    "purpose",
    "requestedConsent",
    "resourceAppId",
    "scope",
    "type",
)


class SelectionError(ValueError):
    """The selection or the catalog cannot be turned into a manifest."""


class ReadOnlyError(RuntimeError):
    """A read was refused, or a Graph read failed. Nothing was granted."""


def load_catalog(path=None):
    raw = json.loads((path or CATALOG_PATH).read_text(encoding="utf-8"))
    if raw.get("schemaVersion") != SCHEMA_VERSION:
        raise SelectionError("catalog schemaVersion is not supported")
    if raw.get("graph", {}).get("appId") != GRAPH_APP_ID:
        raise SelectionError("catalog Graph app id is not Microsoft Graph")
    seen = {}
    for key, spec in raw["permissions"].items():
        if spec["type"] not in {"application", "delegated"}:
            raise SelectionError(f"{key} has an unknown type")
        if not GUID.fullmatch(spec["permissionId"]):
            raise SelectionError(f"{key} permission id is not a GUID")
        if key != f"{spec['type']}:{spec['name']}":
            raise SelectionError(f"{key} does not match its name and type")
        previous = seen.get(spec["permissionId"].lower())
        if previous and previous != key:
            raise SelectionError(f"{key} reuses the permission id of {previous}")
        seen[spec["permissionId"].lower()] = key
    for identity in raw["identities"].values():
        for feature in identity.get("features", []):
            _require_rows(raw, feature.get("rows", []))
        _require_rows(raw, identity.get("rows", []))
    for template in raw["tenantIdentities"].values():
        _require_rows(raw, template.get("rows", []))
        for feature in template.get("features", []):
            _require_rows(raw, feature.get("rows", []))
        for follow in _follow_entries(template):
            if follow["permission"] not in raw["permissions"]:
                raise SelectionError("follow-up permission is not in the catalog")
            if not follow.get("purpose", "").strip():
                raise SelectionError("a follow-up has no purpose")
    return raw


def _require_rows(catalog, rows):
    for row in rows:
        if row["permission"] not in catalog["permissions"]:
            raise SelectionError(f"unknown permission {row['permission']}")
        if not row.get("purpose", "").strip():
            raise SelectionError(f"{row['permission']} has no purpose")


def generate(selection, catalog=None):
    """Build the manifest. Does not read or write Entra."""
    catalog = catalog or load_catalog()
    selection = _selection(selection)
    permissions = []
    identities = []
    follow_ups = []
    site_grants = []
    notes = [
        "This manifest does not grant or consent.",
        "Re-running generate, preview, fetch, or verify does not add grants.",
        "The sizing profile is recorded and does not add Entra permissions.",
    ]

    for key, spec in catalog["identities"].items():
        enabled_rows = []
        if spec.get("always"):
            enabled_rows.extend(_rows(catalog, spec["rows"], key, spec, "hub-broker"))
        for feature in spec.get("features", []):
            if not _enabled(selection, feature["feature"], feature["default"]):
                continue
            requires = feature.get("requires")
            if requires and not _enabled(
                selection,
                requires,
                _feature_default(catalog, key, requires),
            ):
                raise SelectionError(f"{feature['feature']} requires {requires}")
            enabled_rows.extend(
                _rows(catalog, feature["rows"], key, spec, feature["feature"])
            )
            if feature.get("inTemplate") is False:
                notes.append(
                    f"{spec['displayName']} ({key}) keeps {feature['feature']} "
                    "outside the entra module's role list. A person consents those "
                    "rows; this tool does not."
                )
        if spec.get("inTemplate") is False and enabled_rows:
            notes.append(
                f"{spec['displayName']} ({key}) is not created by the entra module. "
                "A person creates that app and consents its rows. This tool does not."
            )
        if spec.get("terraformConsents") is False and enabled_rows:
            notes.append(
                f"{spec['displayName']} ({key}) is created by the entra module "
                "and is not consented by Terraform. A person reviews the printed "
                "commands and consents these rows. This tool does not."
            )
        if enabled_rows:
            permissions.extend(enabled_rows)
            identities.append(_identity(key, spec))

    for slug, tenant in selection["tenants"].items():
        for template in catalog["tenantIdentities"].values():
            if not _tenant_flag(tenant, template):
                if template["flag"] == "graph" and tenant.get("sharepoint_sites"):
                    raise SelectionError(
                        f"{slug} lists sharepoint_sites while graph is disabled"
                    )
                if template["flag"] == "teams_bot" and (
                    tenant.get("bot_files_read_all_enabled")
                    or tenant.get("bot_chat_read_all_enabled")
                ):
                    raise SelectionError(
                        f"{slug} bot file or chat read requires teams_bot"
                    )
                continue
            tagged = [(row, template["flag"]) for row in template.get("rows", [])]
            for feature in template.get("features", []):
                if _feature_on(tenant, selection, feature):
                    tagged.extend((row, feature["feature"]) for row in feature["rows"])
            follows = _follow_entries(template)
            follow_names = {
                catalog["permissions"][item["permission"]]["name"]: item
                for item in follows
            }
            override = (
                tenant.get(template["override"]) if template.get("override") else None
            )
            if override is not None:
                by_permission = {item[0]["permission"]: item for item in tagged}
                virtual = [
                    {"permission": item["permission"], "purpose": item["purpose"]}
                    for item in follows
                ]
                chosen = _narrow(
                    template,
                    override,
                    [row for row, _feature in tagged] + virtual,
                )
                tagged = []
                follows = []
                for row in chosen:
                    name = row["permission"].split(":", 1)[1]
                    if name in follow_names:
                        follows.append(follow_names[name])
                    else:
                        tagged.append(by_permission[row["permission"]])
            identity_key = template["key"].format(slug=slug)
            for row, feature in tagged:
                permissions.extend(
                    _rows(catalog, [row], identity_key, template, feature)
                )
            identities.append(_identity(identity_key, template, slug))
            if template.get("terraformConsents") is False and tagged:
                notes.append(
                    f"{template['displayName']} ({identity_key}) is created by "
                    "the entra module and is not consented by Terraform. "
                    "A person reviews the printed commands and consents these "
                    "rows. This tool does not."
                )
            for follow in follows:
                spec = catalog["permissions"][follow["permission"]]
                follow_ups.append(
                    _follow(
                        identity_key,
                        follow["kind"],
                        spec,
                        follow["purpose"],
                        "Exchange",
                        "named-mailboxes",
                        template["flag"],
                    )
                )
            if template["flag"] == "graph":
                site_grants.extend(
                    _sites(
                        template["key"].format(slug=slug),
                        tenant.get("sharepoint_sites") or [],
                        template["flag"],
                    )
                )
                if selection["meeting_transcripts_enabled"]:
                    spec = catalog["permissions"][
                        "application:OnlineMeetingTranscript.Read.All"
                    ]
                    follow_ups.append(
                        _follow(
                            template["key"].format(slug=slug),
                            "teams-application-access-policy",
                            spec,
                            "Limits transcript reads to the meeting-transcript group. "
                            "Not a second Graph consent. Omitted when meeting transcripts "
                            "are disabled.",
                            "Teams",
                            "organizer-group",
                            "meeting_transcripts_enabled",
                        )
                    )

    if selection["hub_sharepoint_enabled"]:
        site_grants.extend(
            _sites(
                "hub-sharepoint",
                selection["hub_sharepoint_sites"],
                "hub_sharepoint_enabled",
            )
        )
        if not selection["hub_sharepoint_sites"]:
            notes.append(
                "Hub SharePoint is enabled and no site grant is listed. "
                "Admin consent of Sites.Selected does not grant a site."
            )
    elif selection["hub_sharepoint_sites"]:
        raise SelectionError(
            "hub_sharepoint_sites is set while hub_sharepoint_enabled is false"
        )

    rag_spokes = [
        slug
        for slug, tenant in selection["tenants"].items()
        if tenant.get("rag_item_acl_enabled")
    ]
    if rag_spokes and selection["hub_sharepoint_enabled"]:
        notes.append(
            "Each spoke RAG verifier's Files.Read.All and GroupMember.Read.All "
            "are tenant-wide and independent of the hub SharePoint reader's "
            "Sites.Selected role and of that reader's site grant."
        )
    if rag_spokes:
        notes.append(
            "Each spoke has its own RAG verifier app. Terraform does not delete "
            "a shared rag-item-acl registration from an earlier plan. After every "
            "spoke uses its own secret, a person revokes that shared app's grants "
            "and deletes the registration."
        )

    permissions = sorted(permissions, key=_row_key)
    site_grants = sorted(
        site_grants, key=lambda row: (row["identity"], row["site"], row["role"])
    )
    follow_ups = sorted(
        follow_ups, key=lambda row: (row["identity"], row["kind"], row["permission"])
    )
    identities = sorted(identities, key=lambda row: row["key"])
    return {
        "schemaVersion": SCHEMA_VERSION,
        "catalogVersion": catalog["catalogVersion"],
        "kind": "entra-consent-manifest",
        "release": selection["release"],
        "profile": selection["profile"],
        "grantPolicy": {
            "thisToolGrants": False,
            "thisToolConsents": False,
            "rerunAddsGrants": False,
            "verifier": "read-only",
        },
        "graphResourceAppId": GRAPH_APP_ID,
        "identities": identities,
        "permissions": permissions,
        "siteGrants": site_grants,
        "followUps": follow_ups,
        "operator": [dict(row) for row in catalog["operator"]],
        "notes": notes,
    }


def checklist(manifest):
    """Human-readable list. Same rows as the manifest."""
    labels = {row["key"]: row["displayName"] for row in manifest["identities"]}

    def label(key):
        name = labels.get(key)
        if not name or key in {"terraform", "consent-verifier"}:
            return key
        return f"{name} ({key})"

    lines = [
        "# Entra permissions and admin consent",
        "",
        (
            f"Release `{manifest['release']}`, profile `{manifest['profile']}`, "
            + f"manifest schema {manifest['schemaVersion']}, "
            + f"catalog {manifest['catalogVersion']}."
        ),
        "",
        (
            "This checklist does not grant consent. No command that prints it grants "
            + "admin consent. `commands` prints az lines for a person to review and "
            + "run; it does not execute them. Re-running it does not add grants. "
            + "Disabled features are absent."
        ),
        "",
        "Sizing profile does not add a permission. Each runtime identity has its own credential.",
        "",
        "## Runtime Graph permissions",
        "",
        _table(
            [
                "Identity",
                "API",
                "Permission",
                "ID",
                "Type",
                "Purpose",
                "Scope",
                "Admin consent",
                "Feature",
            ],
            [
                [
                    label(row["identity"]),
                    row["api"],
                    row["name"],
                    row["permissionId"],
                    row["type"],
                    row["purpose"],
                    row["scope"],
                    "yes" if row["adminConsent"] else "no",
                    row["feature"],
                ]
                for row in manifest["permissions"]
            ],
        ),
        "",
        "## Site-specific grants",
        "",
        (
            "These are SharePoint site roles. They are not Graph application roles. "
            + "Admin consent of Sites.Selected does not create them."
        ),
        "",
        _table(
            [
                "Identity",
                "API",
                "Site",
                "Role",
                "Purpose",
                "Scope",
                "Admin consent",
                "Feature",
            ],
            [
                [
                    label(row["identity"]),
                    row["api"],
                    row["site"],
                    row["role"],
                    row["purpose"],
                    row["scope"],
                    "yes" if row["adminConsent"] else "no",
                    row["feature"],
                ]
                for row in manifest["siteGrants"]
            ]
            or [["(none)", "", "", "", "No site grant is requested.", "", "", ""]],
        ),
        "",
        "## Resource-specific follow-ups",
        "",
        "Not Graph admin consent. A person applies these in Exchange or Teams, or leaves them off.",
        "",
        _table(
            [
                "Identity",
                "API",
                "Permission",
                "ID",
                "Kind",
                "Purpose",
                "Scope",
                "Feature",
            ],
            [
                [
                    label(row["identity"]),
                    row["api"],
                    row["permission"],
                    row["permissionId"],
                    row["kind"],
                    row["purpose"],
                    row["scope"],
                    row["feature"],
                ]
                for row in manifest["followUps"]
            ]
            or [["(none)", "", "", "", "", "No follow-up is requested.", "", ""]],
        ),
        "",
        "## Bootstrap and operator",
        "",
        "Not runtime identities. This tool does not assign these roles and does not consent them.",
        "",
        _table(
            [
                "Identity",
                "API",
                "Permission",
                "ID",
                "Type",
                "Purpose",
                "Scope",
                "Admin consent",
                "Feature",
            ],
            [
                [
                    row["identity"],
                    row["api"],
                    row["name"],
                    row["permissionId"],
                    row["type"],
                    row["purpose"],
                    row["scope"],
                    "yes" if row["adminConsent"] else "no",
                    row["feature"],
                ]
                for row in manifest["operator"]
            ],
        ),
        "",
        "## Notes",
        "",
    ]
    lines.extend(f"- {note}" for note in manifest["notes"])
    lines.append("")
    return "\n".join(lines)


def consent_commands(manifest, principals=None):
    """Print az commands for a person to review. Does not run them or call Graph."""
    if manifest.get("grantPolicy", {}).get("thisToolGrants") is not False:
        raise SelectionError("manifest grant policy is not read-only")
    if manifest.get("grantPolicy", {}).get("thisToolConsents") is not False:
        raise SelectionError("manifest grant policy is not read-only")
    resolved = {}
    if principals is not None:
        if not isinstance(principals, dict):
            raise SelectionError("principals must be an object")
        for key, value in principals.items():
            if not isinstance(key, str) or not isinstance(value, str):
                raise SelectionError("principals map identity keys to object ids")
            if not GUID.fullmatch(value):
                raise SelectionError(f"{key} is not a service principal object id")
            resolved[key] = value
    lines = [
        "# Reviewed Graph consent commands for a person to run.",
        "# entra_consent.py does not execute this output and does not grant consent.",
        "# Confirm the signed-in tenant, then run only the lines you accept.",
        "# Do not use the portal Grant admin consent button on the spoke Graph app:",
        "# that would consent Mail.ReadWrite and Calendars.ReadWrite for every mailbox.",
        "# Those two, Mail.Send, site grants, and the Teams access policy are follow-ups.",
        "# Apply follow-ups with tools/azure/m365-post-consent.ps1, not with these lines.",
        "# <graph-service-principal-object-id> is Microsoft Graph in this tenant.",
        "az account show --query tenantId --output tsv",
        "",
    ]
    grouped = {}
    for row in manifest["permissions"]:
        if row.get("requestedConsent") is not True:
            continue
        grouped.setdefault(row["identity"], []).append(row)
    if not grouped:
        lines.append("# No runtime Graph consent is requested.")
        lines.append("")
        return "\n".join(lines)
    graph_sp = "<graph-service-principal-object-id>"
    for identity in sorted(grouped):
        rows = sorted(grouped[identity], key=_row_key)
        sp = resolved.get(identity, "<service-principal-object-id>")
        lines.append(f"# Identity {identity}")
        application = [row for row in rows if row["type"] == "application"]
        delegated = [row for row in rows if row["type"] == "delegated"]
        for row in application:
            body = json.dumps(
                {
                    "principalId": sp,
                    "resourceId": graph_sp,
                    "appRoleId": row["permissionId"],
                },
                separators=(",", ":"),
            )
            lines.append(
                "az rest --method POST --url "
                + shlex.quote(
                    "https://graph.microsoft.com/v1.0/servicePrincipals/"
                    + f"{sp}/appRoleAssignments"
                )
                + " --body "
                + shlex.quote(body)
                + f"  # {row['name']}"
            )
        if delegated:
            body = json.dumps(
                {
                    "clientId": sp,
                    "consentType": "AllPrincipals",
                    "resourceId": graph_sp,
                    "scope": " ".join(row["name"] for row in delegated),
                },
                separators=(",", ":"),
            )
            lines.append(
                "az rest --method POST --url "
                + shlex.quote("https://graph.microsoft.com/v1.0/oauth2PermissionGrants")
                + " --body "
                + shlex.quote(body)
            )
        lines.append("")
    return "\n".join(lines)


def compare(manifest, grants):
    """Report missing and unexpected grants. Does not modify `grants` or Entra."""
    if not isinstance(grants, dict):
        raise SelectionError("grants must be an object")
    identities = grants.get("identities", {})
    if not isinstance(identities, dict):
        raise SelectionError("grants.identities must be an object")
    expected = {}
    for row in manifest["permissions"]:
        expected.setdefault(row["identity"], []).append(row)
    would_add = {}
    unexpected = {}
    matched = {}
    known = {
        row["permissionId"].lower(): row["name"]
        for row in manifest["permissions"]
        if row["type"] == "application"
    }
    for identity, rows in expected.items():
        actual = identities.get(identity)
        if not isinstance(actual, dict):
            would_add[identity] = [_public_row(row) for row in rows]
            matched[identity] = 0
            continue
        role_ids = []
        for item in list(actual.get("appRoleAssignments") or []):
            resource_raw = item.get("resourceAppId")
            role_id = str(item.get("appRoleId") or "").lower()
            if (
                not isinstance(resource_raw, str)
                or resource_raw.lower() != GRAPH_APP_ID
            ):
                unexpected.setdefault(identity, []).append(
                    {
                        "kind": "application",
                        "resourceAppId": resource_raw,
                        "permissionId": item.get("appRoleId"),
                    }
                )
                continue
            role_ids.append(role_id)
        scopes, flagged = _delegated_view(actual)
        if flagged:
            unexpected.setdefault(identity, []).extend(flagged)
        identity_add = []
        identity_match = 0
        expected_roles = set()
        expected_scopes = set()
        for row in rows:
            if row["type"] == "application":
                expected_roles.add(row["permissionId"].lower())
                if row["permissionId"].lower() not in role_ids:
                    identity_add.append(_public_row(row))
                else:
                    identity_match += 1
            elif row["type"] == "delegated":
                expected_scopes.add(row["name"])
                if row["name"] not in scopes:
                    identity_add.append(_public_row(row))
                else:
                    identity_match += 1
        if identity_add:
            would_add[identity] = identity_add
        matched[identity] = identity_match
        extra_roles = [role for role in role_ids if role not in expected_roles]
        extra_scopes = sorted(scopes - expected_scopes)
        extras = unexpected.get(identity, [])
        for role in extra_roles:
            extras.append(
                {
                    "kind": "application",
                    "resourceAppId": GRAPH_APP_ID,
                    "permissionId": role,
                    "name": known.get(role),
                }
            )
        for scope in extra_scopes:
            extras.append({"kind": "delegated", "name": scope})
        if extras:
            unexpected[identity] = extras
    known_identities = {row["key"] for row in manifest.get("identities", [])}
    for identity in identities:
        if identity in expected:
            continue
        actual = identities[identity]
        extras = []
        if identity not in known_identities:
            extras.append({"kind": "identity", "name": identity})
        if isinstance(actual, dict):
            for item in list(actual.get("appRoleAssignments") or []):
                extras.append(
                    {
                        "kind": "application",
                        "resourceAppId": item.get("resourceAppId"),
                        "permissionId": item.get("appRoleId"),
                    }
                )
            if isinstance(actual.get("delegatedGrants"), list):
                for item in list(actual.get("delegatedGrants") or []):
                    extras.append(
                        {
                            "kind": "delegated",
                            "resourceAppId": item.get("resourceAppId"),
                            "consentType": item.get("consentType"),
                            "scopes": list(item.get("scopes") or []),
                        }
                    )
            else:
                for scope in list(actual.get("delegatedScopes") or []):
                    extras.append({"kind": "delegated", "name": scope})
        if extras:
            unexpected[identity] = extras
    site_report, site_unchecked = _compare_sites(manifest, grants)
    drift = bool(
        would_add or unexpected or site_report["wouldAdd"] or site_report["unexpected"]
    )
    if site_unchecked:
        drift = True
    return {
        "schemaVersion": SCHEMA_VERSION,
        "drift": drift,
        "wouldAdd": would_add,
        "unexpected": unexpected,
        "matched": matched,
        "siteGrants": site_report,
        "notChecked": ["followUps", "operator"]
        + (["siteGrants"] if site_unchecked else []),
        "rerunAddsGrants": False,
    }


def format_report(report):
    lines = ["Effective grants", ""]
    if report["wouldAdd"]:
        lines.append("Would add:")
        for identity, rows in report["wouldAdd"].items():
            lines.append(f"- {identity}")
            for row in rows:
                lines.append(f"  - {row['type']} {row['name']} ({row['permissionId']})")
    else:
        lines.append("Would add: nothing")
    if report["unexpected"]:
        lines.append("Unexpected (left in place, not removed):")
        for identity, rows in report["unexpected"].items():
            lines.append(f"- {identity}: {json.dumps(rows, sort_keys=True)}")
    else:
        lines.append("Unexpected: nothing")
    sites = report["siteGrants"]
    if sites.get("status") == "not-checked":
        lines.append("Site grants: not checked. This read does not query SharePoint.")
    else:
        lines.append(
            "Site grants would add: "
            + (
                ", ".join(
                    f"{row['identity']} {row['role']} {row['site']}"
                    for row in sites["wouldAdd"]
                )
                or "nothing"
            )
        )
        if sites["unexpected"]:
            lines.append(
                "Unexpected site grants (left in place): "
                + json.dumps(sites["unexpected"], sort_keys=True)
            )
    lines.append("Not checked: " + ", ".join(report["notChecked"]))
    lines.append("Drift: " + ("yes" if report["drift"] else "no"))
    lines.append("This check did not grant or consent.")
    lines.append("")
    return "\n".join(lines)


class GraphReadClient:
    """HTTPS GET against Microsoft Graph read paths. No other method exists."""

    def __init__(self, transport, host="graph.microsoft.com"):
        if host not in GRAPH_HOSTS:
            raise ReadOnlyError("graph host is not allowed")
        self._transport = transport
        self.host = host

    def get_json(self, url):
        _assert_read_url(url, self.host)
        body = self._transport(url)
        if not isinstance(body, dict):
            raise ReadOnlyError("Graph read returned a non-object")
        return body

    def get_paged(self, url):
        values = []
        for _ in range(10):
            body = self.get_json(url)
            values.extend(body.get("value") or [])
            url = body.get("@odata.nextLink")
            if not url:
                return values
        raise ReadOnlyError("Graph read exceeded the page cap")


def _delegated_view(actual):
    """Tenant-wide Microsoft Graph scopes, and every other delegated grant."""
    grants = actual.get("delegatedGrants")
    if not isinstance(grants, list):
        return {str(scope) for scope in list(actual.get("delegatedScopes") or [])}, []
    effective = set()
    flagged = []
    for item in grants:
        if not isinstance(item, dict):
            raise SelectionError("a delegated grant must be an object")
        resource_raw = item.get("resourceAppId")
        scopes = [str(part) for part in list(item.get("scopes") or []) if str(part)]
        graph = isinstance(resource_raw, str) and resource_raw.lower() == GRAPH_APP_ID
        if graph and item.get("consentType") == "AllPrincipals":
            effective.update(scopes)
            continue
        flagged.append(
            {
                "kind": "delegated",
                "resourceAppId": resource_raw,
                "consentType": item.get("consentType"),
                "scopes": scopes,
            }
        )
    return effective, flagged


def _graph_url(host, path, query):
    return f"https://{host}{path}?{urllib.parse.urlencode(query)}"


def fetch_effective(client, principals):
    """Read app role assignments and delegated grants. Does not write."""
    if not isinstance(principals, dict) or not principals:
        raise SelectionError("principals must map an identity to an object id")
    identities = {}
    cache = {}
    for identity in sorted(principals):
        sp_id = principals[identity]
        if not isinstance(identity, str) or not re.fullmatch(
            r"[a-z0-9][a-z0-9/_-]{0,80}", identity
        ):
            raise SelectionError("identity key is not allowed")
        if not isinstance(sp_id, str) or not GUID.fullmatch(sp_id):
            raise SelectionError("service principal id must be an object id")
        assignments = client.get_paged(
            _graph_url(
                client.host,
                f"/v1.0/servicePrincipals/{sp_id}/appRoleAssignments",
                {"$select": "appRoleId,resourceId"},
            )
        )
        grants = client.get_paged(
            _graph_url(
                client.host,
                "/v1.0/oauth2PermissionGrants",
                {
                    "$filter": f"clientId eq '{sp_id}'",
                    "$select": "consentType,resourceId,scope",
                },
            )
        )
        roles = []
        for item in assignments:
            app_id = _resource_app(client, cache, item.get("resourceId"))
            roles.append({"resourceAppId": app_id, "appRoleId": item.get("appRoleId")})
        delegated = []
        for item in grants:
            app_id = _resource_app(client, cache, item.get("resourceId"))
            delegated.append(
                {
                    "resourceAppId": app_id,
                    "consentType": item.get("consentType"),
                    "scopes": [
                        part for part in str(item.get("scope") or "").split(" ") if part
                    ],
                }
            )
        identities[identity] = {
            "appRoleAssignments": roles,
            "delegatedGrants": delegated,
        }
    return {"identities": identities}


def _origin(url):
    parsed = urllib.parse.urlparse(url)
    scheme = (parsed.scheme or "").lower()
    host = (parsed.hostname or "").lower()
    if parsed.port is not None:
        port = parsed.port
    elif scheme == "https":
        port = 443
    elif scheme == "http":
        port = 80
    else:
        port = parsed.port
    return scheme, host, port


def _strip_authorization(req):
    for attr in ("headers", "unredirected_hdrs"):
        store = getattr(req, attr, None)
        if not store:
            continue
        for key in list(store):
            if key.lower() == "authorization":
                del store[key]


class _StripAuthRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        new_req = super().redirect_request(req, fp, code, msg, headers, newurl)
        if new_req is None:
            return None
        dest = new_req.full_url or urllib.parse.urljoin(req.full_url, newurl)
        if _origin(req.full_url) != _origin(dest):
            _strip_authorization(new_req)
        return new_req


_OPENER = urllib.request.build_opener(_StripAuthRedirectHandler)


def urlopen(request, timeout=30):
    return _OPENER.open(request, timeout=timeout)


def urllib_get(url, token, timeout=30):
    """One HTTPS GET. The token stays in the Authorization header."""
    if any(char.isspace() for char in token):
        raise ReadOnlyError("read token must be a single value")
    request = urllib.request.Request(url, method="GET")
    request.add_header("Authorization", "Bearer " + token)
    request.add_header("Accept", "application/json")
    try:
        with urlopen(request, timeout=timeout) as response:
            raw = response.read(1_000_000)
    except urllib.error.HTTPError as exc:
        detail = exc.read(4000).decode("utf-8", "replace")
        raise ReadOnlyError(
            f"Graph read failed with HTTP {exc.code}: {_redact(detail, token)}"
        ) from None
    except http.client.InvalidURL:
        raise ReadOnlyError("Graph read URL was refused") from None
    return json.loads(raw.decode("utf-8"))


def dumps(document):
    return json.dumps(document, indent=2, sort_keys=True) + "\n"


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="cmd", required=True)
    generate_cmd = commands.add_parser("generate")
    generate_cmd.add_argument("--selection", required=True)
    generate_cmd.add_argument("--manifest", required=True)
    generate_cmd.add_argument("--checklist", required=True)
    preview_cmd = commands.add_parser("preview")
    preview_cmd.add_argument("--manifest", required=True)
    preview_cmd.add_argument("--grants")
    verify_cmd = commands.add_parser("verify")
    verify_cmd.add_argument("--manifest", required=True)
    verify_cmd.add_argument("--grants", required=True)
    fetch_cmd = commands.add_parser("fetch")
    fetch_cmd.add_argument("--principals", required=True)
    fetch_cmd.add_argument("--out", required=True)
    fetch_cmd.add_argument("--graph-host", default="graph.microsoft.com")
    commands_cmd = commands.add_parser("commands")
    commands_cmd.add_argument("--manifest", required=True)
    commands_cmd.add_argument("--principals")
    args = parser.parse_args(argv)
    try:
        if args.cmd == "generate":
            manifest = generate(_read_json(args.selection))
            _write(args.manifest, dumps(manifest))
            _write(args.checklist, checklist(manifest))
            return 0
        if args.cmd == "fetch":
            token = os.environ.get("ENTRA_CONSENT_READ_TOKEN", "")
            if not token:
                raise ReadOnlyError("ENTRA_CONSENT_READ_TOKEN is not set")
            client = GraphReadClient(
                transport=lambda url: urllib_get(url, token),
                host=args.graph_host,
            )
            _write(
                args.out, dumps(fetch_effective(client, _read_json(args.principals)))
            )
            return 0
        manifest = _read_json(args.manifest)
        if manifest.get("grantPolicy", {}).get("thisToolGrants") is not False:
            raise SelectionError("manifest grant policy is not read-only")
        if args.cmd == "preview":
            grants = (
                _read_json(args.grants)
                if args.grants
                else {"identities": {}, "siteGrants": []}
            )
            sys.stdout.write(format_report(compare(manifest, grants)))
            return 0
        if args.cmd == "verify":
            report = compare(manifest, _read_json(args.grants))
            sys.stdout.write(format_report(report))
            return 1 if report["drift"] else 0
        if args.cmd == "commands":
            principals = _read_json(args.principals) if args.principals else None
            sys.stdout.write(consent_commands(manifest, principals))
            return 0
        raise SelectionError(f"unknown command {args.cmd}")
    except (SelectionError, ReadOnlyError, json.JSONDecodeError, OSError) as exc:
        sys.stderr.write(f"{exc.__class__.__name__}: {exc}\n")
        return 2


def _selection(selection):
    if not isinstance(selection, dict):
        raise SelectionError("selection must be an object")
    _forbid_keys(selection)
    unknown = set(selection) - SELECTION_KEYS
    if unknown:
        raise SelectionError("unknown selection field: " + ", ".join(sorted(unknown)))
    release = selection.get("release")
    if not isinstance(release, str) or not RELEASE.fullmatch(release):
        raise SelectionError("release must be a version token")
    profile = selection.get("profile")
    if profile not in PROFILES:
        raise SelectionError("profile must be small, standard, or ci-ephemeral")
    tenants = selection.get("tenants", {})
    if not isinstance(tenants, dict):
        raise SelectionError("tenants must be an object")
    cleaned = {
        "release": release,
        "profile": profile,
        "hub_teams_bot_enabled": _bool(selection, "hub_teams_bot_enabled", True),
        "hub_teams_channel_admin": _bool(selection, "hub_teams_channel_admin", False),
        "hub_sharepoint_enabled": _bool(selection, "hub_sharepoint_enabled", False),
        "hub_sharepoint_sites": _sites_input(selection.get("hub_sharepoint_sites", [])),
        "rag_item_acl_enabled": _bool(selection, "rag_item_acl_enabled", False),
        "meeting_transcripts_enabled": _bool(
            selection, "meeting_transcripts_enabled", False
        ),
        "tenants": {},
    }
    for slug, tenant in tenants.items():
        if slug == "hub" or "--" in slug or not SLUG.fullmatch(slug):
            raise SelectionError("tenant slug is not allowed")
        if not isinstance(tenant, dict):
            raise SelectionError(f"{slug} must be an object")
        extra = set(tenant) - TENANT_KEYS
        if extra:
            raise SelectionError(
                f"{slug} has an unknown field: " + ", ".join(sorted(extra))
            )
        mailboxes = tenant.get("mail_mailboxes", [])
        if not isinstance(mailboxes, list) or not all(
            isinstance(item, str) for item in mailboxes
        ):
            raise SelectionError("mail_mailboxes must be a list of strings")
        cleaned["tenants"][slug] = {
            "graph": _bool(tenant, "graph", True),
            "graph_roles": tenant.get("graph_roles", None),
            "realm_broker": _bool(tenant, "realm_broker", True),
            "teams_bot": _bool(tenant, "teams_bot", False),
            "twenty": _bool(tenant, "twenty", False),
            "mail": _bool(tenant, "mail", False),
            "bot_files_read_all_enabled": _bool(
                tenant, "bot_files_read_all_enabled", False
            ),
            "bot_chat_read_all_enabled": _bool(
                tenant, "bot_chat_read_all_enabled", False
            ),
            "rag_item_acl_enabled": (
                _bool(tenant, "rag_item_acl_enabled", False)
                if "rag_item_acl_enabled" in tenant
                else cleaned["rag_item_acl_enabled"]
            ),
            "sharepoint_sites": _sites_input(tenant.get("sharepoint_sites", [])),
        }
        _mailbox_list(tenant.get("mail_mailboxes", []), "mail_mailboxes")
        _mailbox_list(tenant.get("graph_mailboxes", []), "graph_mailboxes")
        if tenant.get("graph_mailboxes") and not cleaned["tenants"][slug]["graph"]:
            raise SelectionError(
                f"{slug} lists graph_mailboxes while graph is disabled"
            )
    return cleaned


def _forbid_keys(value):
    if isinstance(value, dict):
        for key, item in value.items():
            if str(key).lower() in FORBIDDEN_KEYS:
                raise SelectionError(f"{key} is not accepted in the selection")
            _forbid_keys(item)
    elif isinstance(value, list):
        for item in value:
            _forbid_keys(item)
    elif isinstance(value, str) and "-----BEGIN" in value:
        raise SelectionError("a credential block is not accepted")


def _bool(source, name, default):
    if name not in source:
        return default
    value = source[name]
    if not isinstance(value, bool):
        raise SelectionError(f"{name} must be a boolean")
    return value


def _mailbox_list(value, name):
    if not isinstance(value, list) or not all(isinstance(item, str) for item in value):
        raise SelectionError(f"{name} must be a list of strings")
    for item in value:
        if "@" not in item or any(char.isspace() for char in item):
            raise SelectionError(f"{name} entries must be mailbox addresses")


def _feature_on(tenant, selection, feature):
    name = feature["feature"]
    if name in tenant:
        return bool(tenant[name])
    return _enabled(selection, name, feature["default"])


def _follow_entries(template):
    entries = list(template.get("followUps") or [])
    single = template.get("followUp")
    if single:
        entries.append(single)
    return entries


def _sites_input(value):
    if not isinstance(value, list):
        raise SelectionError("site grants must be a list")
    sites = []
    for item in value:
        if not isinstance(item, dict):
            raise SelectionError("a site grant must be an object")
        site = item.get("site")
        role = item.get("role", "read")
        if not isinstance(site, str) or not site.strip() or len(site) > 300:
            raise SelectionError("site must be a short path or URL")
        if any(char.isspace() for char in site) or "@" in site:
            raise SelectionError("site must not carry user info or spaces")
        if role not in SITE_ROLES:
            raise SelectionError(
                "site role must be read, write, manage, or fullcontrol"
            )
        sites.append({"site": site, "role": role})
    return sites


def _enabled(selection, feature, default):
    return bool(selection.get(feature, default))


def _feature_default(catalog, identity, feature):
    for item in catalog["identities"][identity].get("features", []):
        if item["feature"] == feature:
            return item["default"]
    raise SelectionError(f"unknown feature {feature}")


def _tenant_flag(tenant, template):
    return bool(tenant[template["flag"]])


def _narrow(template, override, rows):
    if override is None:
        return rows
    if not isinstance(override, list) or not all(
        isinstance(item, str) for item in override
    ):
        raise SelectionError("graph_roles must be a list of permission names")
    if len(set(override)) != len(override):
        raise SelectionError("graph_roles repeats a permission")
    by_name = {}
    for row in rows:
        name = row["permission"].split(":", 1)[1]
        by_name[name] = row
    unknown = [name for name in override if name not in by_name]
    if unknown:
        raise SelectionError(
            "graph_roles can only narrow the template Graph roles: "
            + ", ".join(unknown)
        )
    return [by_name[name] for name in override]


def _rows(catalog, rows, identity, spec, feature):
    built = []
    for row in rows:
        permission = catalog["permissions"][row["permission"]]
        built.append(
            {
                "identity": identity,
                "identityClass": spec["class"],
                "api": catalog["graph"]["api"],
                "resourceAppId": catalog["graph"]["appId"],
                "name": permission["name"],
                "permissionId": permission["permissionId"],
                "type": permission["type"],
                "purpose": row["purpose"],
                "scope": permission["scope"],
                "adminConsent": permission["adminConsent"],
                "feature": feature,
                "requestedConsent": True,
            }
        )
    return built


def _identity(key, spec, slug=None):
    row = {
        "key": key,
        "displayName": spec["displayName"],
        "class": spec["class"],
        "credential": spec["credential"],
        "secretNamePattern": spec["secretNamePattern"],
    }
    if slug:
        row["slug"] = slug
    if spec.get("credentialNote"):
        row["credentialNote"] = spec["credentialNote"]
    return row


def _sites(identity, sites, feature):
    rows = []
    for site in sites:
        purpose = (
            f"SharePoint site role {site['role']} for {identity}. "
            "Not a Graph application role. Admin consent of Sites.Selected does not create this grant."
        )
        if identity == "hub-sharepoint":
            purpose += (
                " Independent of the RAG verifier's tenant-wide Files.Read.All "
                "and GroupMember.Read.All."
            )
        if site["role"] in {"manage", "fullcontrol"}:
            purpose += " This role is broader than read or write."
        rows.append(
            {
                "identity": identity,
                "api": "SharePoint",
                "site": site["site"],
                "role": site["role"],
                "purpose": purpose,
                "scope": "site",
                "adminConsent": True,
                "feature": feature,
                "requestedConsent": True,
            }
        )
    return rows


def _follow(identity, kind, spec, purpose, api, scope, feature):
    return {
        "identity": identity,
        "kind": kind,
        "api": api,
        "permission": spec["name"],
        "permissionId": spec["permissionId"],
        "type": spec["type"],
        "purpose": purpose,
        "scope": scope,
        "adminConsent": False,
        "feature": feature,
        "requestedConsent": False,
    }


def _row_key(row):
    return (row["identity"], row["feature"], row["type"], row["name"])


def _public_row(row):
    return {field: row[field] for field in ROW_FIELDS}


def _compare_sites(manifest, grants):
    if "siteGrants" not in grants:
        if manifest["siteGrants"]:
            return {"status": "not-checked", "wouldAdd": [], "unexpected": []}, True
        return {"status": "none", "wouldAdd": [], "unexpected": []}, False
    actual = grants["siteGrants"]
    if not isinstance(actual, list):
        raise SelectionError("grants.siteGrants must be a list")
    expected = {
        (row["identity"], row["site"], row["role"]) for row in manifest["siteGrants"]
    }
    found = set()
    unexpected = []
    for item in actual:
        if not isinstance(item, dict):
            raise SelectionError("a site grant must be an object")
        key = (item.get("identity"), item.get("site"), item.get("role"))
        if key in expected:
            found.add(key)
        else:
            unexpected.append({"identity": key[0], "site": key[1], "role": key[2]})
    would_add = [
        row
        for row in manifest["siteGrants"]
        if (row["identity"], row["site"], row["role"]) not in found
    ]
    return {"status": "checked", "wouldAdd": would_add, "unexpected": unexpected}, False


def _assert_read_url(url, host):
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme != "https" or parsed.hostname != host:
        raise ReadOnlyError("only the configured Graph host is readable")
    if parsed.username or parsed.password or parsed.fragment:
        raise ReadOnlyError("the Graph URL is not a read")
    if not any(pattern.fullmatch(parsed.path) for pattern in READ_PATHS):
        raise ReadOnlyError("the Graph path is not a read")
    query = urllib.parse.parse_qs(parsed.query, keep_blank_values=True)
    if any(key not in READ_QUERY for key in query):
        raise ReadOnlyError("the Graph query is not a read")


def _resource_app(client, cache, resource_id):
    if not isinstance(resource_id, str) or not GUID.fullmatch(resource_id):
        raise ReadOnlyError("resource id is missing")
    if resource_id not in cache:
        body = client.get_json(
            f"https://{client.host}/v1.0/servicePrincipals/{resource_id}?$select=appId"
        )
        cache[resource_id] = body.get("appId")
    return cache[resource_id]


def _redact(text, token):
    return text.replace(token, "[redacted]") if token and token in text else text


def _table(header, rows):
    def cell(value):
        return str(value).replace("|", "/").replace("\n", " ")

    lines = [
        "| " + " | ".join(header) + " |",
        "| " + " | ".join("---" for _ in header) + " |",
    ]
    for row in rows:
        lines.append("| " + " | ".join(cell(value) for value in row) + " |")
    return "\n".join(lines)


def _read_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def _write(path, text):
    Path(path).write_text(text, encoding="utf-8")


if __name__ == "__main__":
    sys.exit(main())
