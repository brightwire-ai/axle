"""Aggregate spokes/<slug>/hub-registration.yaml into hub values.

The chart applies the same rules at render time. With no documents, or with
hubRegistration.enabled false, callers keep the values they already have.
"""

from __future__ import annotations

import copy
import sys
from pathlib import Path

_CI = Path(__file__).resolve().parents[3] / "fleet-template" / "ci"
if str(_CI) not in sys.path:
    sys.path.insert(0, str(_CI))

import hub_registration_guard as guard  # noqa: E402


class RegistrationError(ValueError):
    """The document cannot be aggregated, or it collides with inline values."""


def allowlist() -> dict:
    return guard.load_allowlist()


def validate(doc: object) -> list[str]:
    return guard.validate(doc)


def _roster(values: dict) -> list:
    return ((values.get("controlApi") or {}).get("tenants")) or []


def _gateway(values: dict) -> dict:
    return ((values.get("governedGateway") or {}).get("tenants")) or {}


def _realms(values: dict) -> list:
    keycloak = values.get("keycloak") or {}
    bootstrap = keycloak.get("realmBootstrap") or {}
    return bootstrap.get("tenantRealms") or []


def _repos(values: dict) -> dict:
    return ((values.get("runners") or {}).get("tenantContentRepos")) or {}


def _servers(values: dict) -> dict:
    return ((values.get("mcp") or {}).get("servers")) or {}


def _memberships(values: dict, slug: str) -> list[str]:
    found = []
    for name, server in _servers(values).items():
        if not isinstance(server, dict):
            continue
        tenants = server.get("tenants") or []
        if slug in tenants:
            found.append(name)
    return found


def assert_applicable(values: dict, doc: dict) -> None:
    errors = validate(doc)
    if errors:
        raise RegistrationError("; ".join(errors))
    slug = doc["slug"]
    if any(
        isinstance(item, dict) and item.get("slug") == slug for item in _roster(values)
    ):
        raise RegistrationError(f"controlApi.tenants already lists {slug}")
    if slug in _gateway(values):
        raise RegistrationError(f"governedGateway.tenants.{slug} is already set")
    for realm in _realms(values):
        if isinstance(realm, dict) and realm.get("slug") == slug:
            raise RegistrationError(f"tenantRealms already lists {slug}")
    if slug in _repos(values):
        raise RegistrationError(f"runners.tenantContentRepos.{slug} is already set")
    for name in (doc.get("gateway") or {}).get("servers") or []:
        if slug in ((_servers(values).get(name) or {}).get("tenants") or []):
            raise RegistrationError(f"mcp.servers.{name}.tenants already lists {slug}")


def apply_documents(values: dict, docs: list[dict]) -> dict:
    """Return a new values document with docs merged. `values` is not modified."""
    out = copy.deepcopy(values)
    ordered = sorted(docs, key=lambda doc: str(doc.get("slug") or ""))
    for doc in ordered:
        if not isinstance(doc, dict):
            raise RegistrationError("registration must be a mapping")
        assert_applicable(out, doc)
        _apply_one(out, doc)
    return out


def roster_from_registration(doc: dict) -> list[dict]:
    """Map a registration's declared core agent roster to spoke `pack.roster` shape.

    Returns an empty list when the registration omits `agents`, keeping existing
    spokes unchanged.
    """
    if not isinstance(doc, dict) or doc.get("agents") is None:
        return []
    errors: list[str] = []
    guard._validate_agents(doc["agents"], allowlist(), errors)
    if errors:
        raise RegistrationError("; ".join(errors))
    roster: list[dict] = []
    for agent in doc["agents"]:
        entry: dict = {"id": agent["id"], "role": agent["role"]}
        if "tools" in agent and agent["tools"] is not None:
            entry["tools"] = copy.deepcopy(agent["tools"])
        if "model" in agent and agent["model"] is not None:
            entry["model"] = copy.deepcopy(agent["model"])
        if "skills" in agent and agent["skills"] is not None:
            entry["skills"] = copy.deepcopy(agent["skills"])
        roster.append(entry)
    return roster


def apply_spoke_roster(spoke_values: dict | None, doc: dict) -> dict:
    """Return a copy of spoke values with `pack.roster` populated from `doc.agents`.

    Leaves `spoke_values` unchanged when `doc` omits `agents`.
    """
    out = copy.deepcopy(spoke_values or {})
    roster = roster_from_registration(doc)
    if roster:
        pack = out.setdefault("pack", {})
        if not isinstance(pack, dict):
            raise RegistrationError("spoke values pack must be a mapping")
        pack["roster"] = roster
    return out


def _apply_one(out: dict, doc: dict) -> None:
    slug = doc["slug"]
    control = out.setdefault("controlApi", {})
    roster = control.setdefault("tenants", [])
    entry: dict = {"slug": slug}
    if "displayName" in doc:
        entry["displayName"] = doc["displayName"]
    if "profile" in doc:
        entry["profile"] = doc["profile"]
    pack = doc.get("pack") or {}
    if "name" in pack:
        entry["packName"] = pack["name"]
    if "version" in pack:
        entry["packVersion"] = pack["version"]
    if "agents" in doc and doc["agents"] is not None:
        entry["agents"] = copy.deepcopy(doc["agents"])
    roster.append(entry)

    gateway = doc.get("gateway")
    if gateway:
        tenants = out.setdefault("governedGateway", {}).setdefault("tenants", {})
        block = {}
        for key in ("policySet", "servers", "personas", "rateLimitPerMinute"):
            if key in gateway:
                block[key] = copy.deepcopy(gateway[key])
        if block.get("personas") is None and doc.get("agents"):
            block["personas"] = [agent["id"] for agent in doc["agents"]]
        tenants[slug] = block
        servers = out.setdefault("mcp", {}).setdefault("servers", {})
        for name in gateway.get("servers") or []:
            server = servers.get(name)
            if not isinstance(server, dict) or not server.get("enabled"):
                raise RegistrationError(f"mcp.servers.{name} is not an enabled server")
            listed = server.setdefault("tenants", [])
            listed.append(slug)

    realm = doc.get("realm")
    if realm is not None:
        realms = (
            out.setdefault("keycloak", {})
            .setdefault("realmBootstrap", {})
            .setdefault("tenantRealms", [])
        )
        block = {"slug": slug}
        for key in ("displayName", "groupMembers", "identityProviders", "clients"):
            if key in realm:
                block[key] = copy.deepcopy(realm[key])
        realms.append(block)

    if "contentRepos" in doc:
        repos = out.setdefault("runners", {}).setdefault("tenantContentRepos", {})
        repos[slug] = copy.deepcopy(doc["contentRepos"])


def split_spoke(values: dict, slug: str) -> tuple[dict, dict]:
    """Move one qualifying spoke out of inline hub values into a registration.

    A spoke on a business MCP server, a custom policy set, or any forbidden
    gateway key stays inline: this raises RegistrationError.
    """
    allow = allowlist()
    allowed_servers = set(allow["servers"])
    gateway_tenants = _gateway(values)
    block = gateway_tenants.get(slug)
    if block is not None:
        extra = set(block) - set(allow["gatewayTenantKeys"])
        if extra:
            raise RegistrationError(
                f"governedGateway.tenants.{slug} has {sorted(extra)}; those stay inline"
            )
        if block.get("policySet") != allow["policySet"]:
            raise RegistrationError(
                f"governedGateway.tenants.{slug}.policySet is not {allow['policySet']}"
            )
        servers = list(block.get("servers") or [])
        if any(name not in allowed_servers for name in servers):
            raise RegistrationError(
                f"governedGateway.tenants.{slug} names a server outside the allowlist"
            )
    joined = _memberships(values, slug)
    if any(name not in allowed_servers for name in joined):
        raise RegistrationError(f"{slug} is a member of a business MCP server")
    if block is not None:
        missing = sorted(set(block.get("servers") or []) - set(joined))
        extra_join = sorted(set(joined) - set(block.get("servers") or []))
        if missing or extra_join:
            raise RegistrationError(
                f"{slug} gateway servers {missing or []} and mcp membership {extra_join or []} differ"
            )

    roster_entry = next(
        (
            item
            for item in _roster(values)
            if isinstance(item, dict) and item.get("slug") == slug
        ),
        None,
    )
    realm_entry = next(
        (
            item
            for item in _realms(values)
            if isinstance(item, dict) and item.get("slug") == slug
        ),
        None,
    )
    repos = _repos(values).get(slug)
    if roster_entry is None and block is None and realm_entry is None and repos is None:
        raise RegistrationError(f"{slug} has no inline hub entry to move")

    doc: dict = {"slug": slug}
    if roster_entry:
        if "displayName" in roster_entry:
            doc["displayName"] = roster_entry["displayName"]
        if "profile" in roster_entry:
            doc["profile"] = roster_entry["profile"]
        pack = {}
        if "packName" in roster_entry:
            pack["name"] = roster_entry["packName"]
        if "packVersion" in roster_entry:
            pack["version"] = roster_entry["packVersion"]
        if pack:
            doc["pack"] = pack
        if "agents" in roster_entry and roster_entry["agents"] is not None:
            doc["agents"] = copy.deepcopy(roster_entry["agents"])
        unknown = set(roster_entry) - set(allow["rosterKeys"])
        if unknown:
            raise RegistrationError(f"controlApi.tenants {slug} has {sorted(unknown)}")
    if block is not None:
        gateway = {}
        for key in ("policySet", "servers", "personas", "rateLimitPerMinute"):
            if key in block:
                gateway[key] = copy.deepcopy(block[key])
        doc["gateway"] = gateway
    if realm_entry is not None:
        realm = {}
        for key in ("displayName", "groupMembers", "identityProviders", "clients"):
            if key in realm_entry:
                realm[key] = copy.deepcopy(realm_entry[key])
        unknown = set(realm_entry) - {"slug", *allow["realmKeys"]}
        if unknown:
            raise RegistrationError(f"tenantRealms {slug} has {sorted(unknown)}")
        doc["realm"] = realm
    if repos is not None:
        doc["contentRepos"] = copy.deepcopy(repos)
    errors = validate(doc)
    if errors:
        raise RegistrationError("; ".join(errors))

    stripped = copy.deepcopy(values)
    roster = stripped.get("controlApi", {}).get("tenants")
    if isinstance(roster, list):
        stripped["controlApi"]["tenants"] = [
            item
            for item in roster
            if not (isinstance(item, dict) and item.get("slug") == slug)
        ]
    gw = stripped.get("governedGateway", {}).get("tenants")
    if isinstance(gw, dict):
        gw.pop(slug, None)
    realms = stripped.get("keycloak", {}).get("realmBootstrap", {}).get("tenantRealms")
    if isinstance(realms, list):
        stripped["keycloak"]["realmBootstrap"]["tenantRealms"] = [
            item
            for item in realms
            if not (isinstance(item, dict) and item.get("slug") == slug)
        ]
    content = stripped.get("runners", {}).get("tenantContentRepos")
    if isinstance(content, dict):
        content.pop(slug, None)
    for name in joined:
        listed = stripped["mcp"]["servers"][name].get("tenants") or []
        stripped["mcp"]["servers"][name]["tenants"] = [
            item for item in listed if item != slug
        ]
    return stripped, doc
