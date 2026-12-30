#!/usr/bin/env python3
"""Isolation guard for spokes/<slug>/hub-registration.yaml.

A class-b registration may only join the non-business MCP allowlist and the
default gateway policy set. Business servers, a custom policy set, secrets,
network, and admission keys are rejected here. The chart enforces the same
allowlist at render time (charts/axle-hub/files/hub-registration.v1.json).

The one-time fleet migration wires this script from .github/workflows/ci.yml.
Until that workflow line exists, this file is the source the migration copies.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
ALLOW_PATH = Path(__file__).resolve().parent / "hub-registration.v1.json"
REG_RE = re.compile(r"^spokes/([a-z][a-z0-9-]{1,30}[a-z0-9])/hub-registration\.yaml$")
SPOKE_VALUES_RE = re.compile(r"^spokes/([a-z][a-z0-9-]{1,30}[a-z0-9])/values\.yaml$")
AGGREGATE = "hub/spoke-registrations.yaml"


# Spoke chart constraints (charts/axle-spoke/values.schema.json). A registration that
# passes the looser registration allowlist can still fail the spoke render.
SPOKE_PROFILES = frozenset({"lite", "standard", "regulated"})
SPOKE_PACK_VERSION = re.compile(r"^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$")
SPOKE_MODEL_REF = re.compile(r"^[a-z0-9][a-z0-9._-]*/[A-Za-z0-9][A-Za-z0-9._:-]*$")


def load_allowlist(path: Path | None = None) -> dict:
    data = json.loads((path or ALLOW_PATH).read_text())
    if not isinstance(data, dict):
        raise ValueError("hub-registration allowlist must be a JSON object")
    return data


def _rx(allow: dict, name: str) -> re.Pattern[str]:
    return re.compile(allow[name])


def _glob_to_re(glob: str) -> re.Pattern[str]:
    parts: list[str] = ["^"]
    i = 0
    n = len(glob)
    while i < n:
        c = glob[i]
        if c == "*" and i + 1 < n and glob[i + 1] == "*":
            if i + 2 < n and glob[i + 2] == "/":
                parts.append("(?:.*/)?")
                i += 3
            else:
                parts.append(".*")
                i += 2
        elif c == "*":
            parts.append("[^/]*")
            i += 1
        else:
            parts.append(re.escape(c))
            i += 1
    parts.append("$")
    return re.compile("".join(parts))


def _paths_allow_wiki(paths: object) -> bool:
    if not isinstance(paths, list):
        return False
    for item in paths:
        if not isinstance(item, str) or not item:
            continue
        if item == "wiki/**" or item.startswith("wiki/"):
            return True
        if _glob_to_re(item).match("wiki/index.md") is not None:
            return True
    return False


def _keys(obj: dict, allowed: list, where: str, errors: list[str]) -> None:
    unknown = sorted(set(obj) - set(allowed))
    for key in unknown:
        errors.append(f"{where}: unknown key {key}")


def _forbidden(obj, allow: dict, where: str, errors: list[str]) -> None:
    banned = set(allow["forbiddenKeys"])
    if isinstance(obj, dict):
        for key, value in obj.items():
            if key in banned:
                errors.append(
                    f"{where}: key {key} is not allowed on a spoke registration"
                )
            _forbidden(value, allow, f"{where}.{key}", errors)
    elif isinstance(obj, list):
        for i, value in enumerate(obj):
            _forbidden(value, allow, f"{where}[{i}]", errors)


def validate(doc: object, allow: dict | None = None) -> list[str]:
    """Structural errors. Empty means the document may be aggregated."""
    allow = allow or load_allowlist()
    errors: list[str] = []
    if not isinstance(doc, dict):
        return ["registration must be a mapping"]
    _forbidden(doc, allow, "registration", errors)
    _keys(doc, allow["rootKeys"], "registration", errors)
    slug = doc.get("slug")
    if not isinstance(slug, str) or _rx(allow, "slug").fullmatch(slug) is None:
        errors.append("registration.slug must be a tenant slug")
    elif slug in set(allow["reservedSlugs"]):
        errors.append(f"registration.slug {slug} is reserved")
    display = doc.get("displayName")
    if display is not None and (
        not isinstance(display, str) or not display.strip() or len(display) > 80
    ):
        errors.append("registration.displayName must be a short string")
    profile = doc.get("profile")
    if profile is not None and (
        not isinstance(profile, str)
        or _rx(allow, "profile").fullmatch(profile) is None
        or profile not in SPOKE_PROFILES
    ):
        errors.append("registration.profile must be a profile name")
    pack = doc.get("pack")
    if pack is not None:
        if not isinstance(pack, dict):
            errors.append("registration.pack must be a mapping")
        else:
            _keys(pack, allow["packKeys"], "registration.pack", errors)
            if "name" in pack and (
                not isinstance(pack["name"], str)
                or _rx(allow, "packName").fullmatch(pack["name"]) is None
            ):
                errors.append("registration.pack.name must be a pack name")
            if "version" in pack and (
                not isinstance(pack["version"], str)
                or _rx(allow, "packVersion").fullmatch(pack["version"]) is None
                or SPOKE_PACK_VERSION.fullmatch(pack["version"]) is None
            ):
                errors.append("registration.pack.version must be a version")
    gateway = doc.get("gateway")
    if gateway is not None:
        if not isinstance(gateway, dict):
            errors.append("registration.gateway must be a mapping")
        else:
            _keys(gateway, allow["gatewayKeys"], "registration.gateway", errors)
            if gateway.get("policySet") != allow["policySet"]:
                errors.append(
                    f"registration.gateway.policySet must be {allow['policySet']} "
                    "(a custom policy set stays on the core path)"
                )
            servers = gateway.get("servers")
            if not isinstance(servers, list) or not servers:
                errors.append("registration.gateway.servers must be a non-empty list")
            else:
                allowed = set(allow["servers"])
                for server in servers:
                    if server not in allowed:
                        errors.append(
                            f"registration.gateway.servers: {server} is not on the "
                            "non-business allowlist"
                        )
            personas = gateway.get("personas", [])
            if not isinstance(personas, list):
                errors.append("registration.gateway.personas must be a list")
            else:
                for persona in personas:
                    if (
                        not isinstance(persona, str)
                        or _rx(allow, "persona").fullmatch(persona) is None
                    ):
                        errors.append(
                            f"registration.gateway.personas: {persona!r} is not a persona id"
                        )
            rate = gateway.get("rateLimitPerMinute")
            if rate is not None and (
                isinstance(rate, bool)
                or not isinstance(rate, int)
                or rate < allow["rateMin"]
                or rate > allow["rateMax"]
            ):
                errors.append(
                    "registration.gateway.rateLimitPerMinute must be "
                    f"{allow['rateMin']}-{allow['rateMax']}"
                )
    realm = doc.get("realm")
    if realm is not None:
        if not isinstance(realm, dict):
            errors.append("registration.realm must be a mapping")
        else:
            _keys(realm, allow["realmKeys"], "registration.realm", errors)
            clients = realm.get("clients", [])
            if not isinstance(clients, list):
                errors.append("registration.realm.clients must be a list")
            else:
                allowed_clients = set(allow["clients"])
                https = _rx(allow, "httpsUrl")
                for client in clients:
                    if not isinstance(client, dict):
                        errors.append(
                            "registration.realm.clients entries must be mappings"
                        )
                        continue
                    _keys(
                        client,
                        allow["clientKeys"],
                        "registration.realm.clients",
                        errors,
                    )
                    cid = client.get("clientId")
                    if cid not in allowed_clients:
                        errors.append(
                            f"registration.realm.clients: {cid} is not on the client allowlist"
                        )
                    for field in ("redirectUris", "webOrigins"):
                        values = client.get(field, [])
                        if not isinstance(values, list):
                            errors.append(
                                f"registration.realm.clients.{field} must be a list"
                            )
                            continue
                        for uri in values:
                            if not isinstance(uri, str) or https.fullmatch(uri) is None:
                                errors.append(
                                    f"registration.realm.clients.{field} must be https"
                                )
                    audiences = client.get("audiences", [])
                    if not isinstance(audiences, list) or not all(
                        isinstance(item, str) for item in audiences
                    ):
                        errors.append(
                            "registration.realm.clients.audiences must be a list of strings"
                        )
            idps = realm.get("identityProviders", [])
            if not isinstance(idps, list):
                errors.append("registration.realm.identityProviders must be a list")
            else:
                for idp in idps:
                    if not isinstance(idp, dict):
                        errors.append(
                            "registration.realm.identityProviders entries must be mappings"
                        )
                        continue
                    _keys(
                        idp,
                        allow["idpKeys"],
                        "registration.realm.identityProviders",
                        errors,
                    )
            groups = realm.get("groupMembers", {})
            if not isinstance(groups, dict):
                errors.append("registration.realm.groupMembers must be a mapping")
            else:
                email = _rx(allow, "email")
                for group, members in groups.items():
                    if not isinstance(members, list):
                        errors.append(
                            f"registration.realm.groupMembers.{group} must be a list"
                        )
                        continue
                    for member in members:
                        if (
                            not isinstance(member, str)
                            or email.fullmatch(member) is None
                        ):
                            errors.append(
                                f"registration.realm.groupMembers.{group} has a bad address"
                            )
    repos = doc.get("contentRepos")
    if repos is not None:
        if not isinstance(repos, list):
            errors.append("registration.contentRepos must be a list")
        else:
            ops_ok = set(allow["contentOps"])
            repo_rx = _rx(allow, "repo")
            for entry in repos:
                if not isinstance(entry, dict):
                    errors.append("registration.contentRepos entries must be mappings")
                    continue
                _keys(entry, allow["contentKeys"], "registration.contentRepos", errors)
                repo = entry.get("repo")
                if not isinstance(repo, str) or repo_rx.fullmatch(repo) is None:
                    errors.append("registration.contentRepos.repo must be owner/name")
                paths = entry.get("paths")
                if (
                    not isinstance(paths, list)
                    or not paths
                    or not all(isinstance(item, str) and item for item in paths)
                ):
                    errors.append(
                        "registration.contentRepos.paths must be a list of strings"
                    )
                ops = entry.get("ops")
                if (
                    not isinstance(ops, list)
                    or not ops
                    or any(op not in ops_ok for op in ops)
                ):
                    errors.append(
                        "registration.contentRepos.ops is outside the allowlist"
                    )
                if "wikiReviewer" in entry:
                    wr = entry.get("wikiReviewer")
                    if (
                        not isinstance(wr, str)
                        or _rx(allow, "persona").fullmatch(wr) is None
                    ):
                        errors.append(
                            f"registration.contentRepos.wikiReviewer: {wr!r} is not a persona id"
                        )
                    elif not _paths_allow_wiki(paths):
                        errors.append(
                            "registration.contentRepos.wikiReviewer requires paths to allow wiki/**"
                        )
    agents = doc.get("agents")
    if agents is not None:
        _validate_agents(agents, allow, errors)
    return errors


def _validate_agents(agents: object, allow: dict, errors: list[str]) -> None:
    if not isinstance(agents, list) or not agents:
        errors.append("registration.agents must be a non-empty list")
        return
    persona_rx = _rx(allow, "persona")
    seen: set[str] = set()
    for entry in agents:
        if not isinstance(entry, dict):
            errors.append("registration.agents entries must be mappings")
            continue
        _keys(entry, allow["agentKeys"], "registration.agents", errors)
        aid = entry.get("id")
        if not isinstance(aid, str) or persona_rx.fullmatch(aid) is None:
            errors.append("registration.agents.id must be a persona id")
        elif aid in seen:
            errors.append(f"registration.agents: duplicate id {aid}")
        else:
            seen.add(aid)
        role = entry.get("role")
        if not isinstance(role, str) or not role.strip() or len(role) > 120:
            errors.append("registration.agents.role must be a short string")
        tools = entry.get("tools")
        if tools is not None:
            if isinstance(tools, list):
                if not all(isinstance(t, str) and t for t in tools):
                    errors.append("registration.agents.tools must be a list of strings")
            elif isinstance(tools, dict):
                unknown = set(tools) - {"allow", "deny"}
                if unknown:
                    errors.append(
                        f"registration.agents.tools: unknown keys {', '.join(sorted(unknown))}"
                    )
                for key in ("allow", "deny"):
                    if key in tools and (
                        not isinstance(tools[key], list)
                        or not all(isinstance(t, str) and t for t in tools[key])
                    ):
                        errors.append(
                            f"registration.agents.tools.{key} must be a list of strings"
                        )
            else:
                errors.append("registration.agents.tools must be a list or mapping")
        model = entry.get("model")
        if model is not None:
            if isinstance(model, str):
                if not model.strip():
                    errors.append("registration.agents.model must be non-empty")
                elif SPOKE_MODEL_REF.fullmatch(model) is None:
                    errors.append(
                        "registration.agents.model must be a provider/model reference"
                    )
            elif isinstance(model, dict):
                primary = model.get("primary")
                if not isinstance(primary, str) or not primary.strip():
                    errors.append("registration.agents.model.primary must be a string")
                elif SPOKE_MODEL_REF.fullmatch(primary) is None:
                    errors.append(
                        "registration.agents.model.primary must be a provider/model reference"
                    )
                unknown = set(model) - {"primary", "fallbacks"}
                if unknown:
                    errors.append(
                        f"registration.agents.model: unknown keys {', '.join(sorted(unknown))}"
                    )
                if "fallbacks" in model and (
                    not isinstance(model["fallbacks"], list)
                    or not all(isinstance(f, str) and f for f in model["fallbacks"])
                ):
                    errors.append(
                        "registration.agents.model.fallbacks must be a list of strings"
                    )
                elif "fallbacks" in model and any(
                    SPOKE_MODEL_REF.fullmatch(f) is None for f in model["fallbacks"]
                ):
                    errors.append(
                        "registration.agents.model.fallbacks must be provider/model references"
                    )
            else:
                errors.append("registration.agents.model must be a string or mapping")
        skills = entry.get("skills")
        if skills is not None and (
            not isinstance(skills, list)
            or not all(isinstance(s, str) and s for s in skills)
        ):
            errors.append("registration.agents.skills must be a list of strings")


def check_path(path: str, doc: object, allow: dict | None = None) -> list[str]:
    allow = allow or load_allowlist()
    match = REG_RE.fullmatch(path)
    errors = validate(doc, allow)
    if match is None:
        return [f"{path} is not spokes/<slug>/hub-registration.yaml", *errors]
    if isinstance(doc, dict) and doc.get("slug") not in (None, match.group(1)):
        errors.append(f"{path}: slug {doc.get('slug')!r} does not match the directory")
    return [f"{path}: {item}" if not item.startswith(path) else item for item in errors]


def changed_registration_files(base: str, head: str) -> list[str]:
    out = subprocess.check_output(
        ["git", "diff", "--name-only", "--diff-filter=AM", base, head],
        text=True,
    )
    return [line for line in out.splitlines() if REG_RE.fullmatch(line)]


def file_at(rev: str, path: str) -> object:
    raw = subprocess.check_output(["git", "show", f"{rev}:{path}"], text=True)
    return yaml.safe_load(raw)


def consistency(files: dict[str, object]) -> list[str]:
    """Per-slug files must match hub/spoke-registrations.yaml and not conflict with spoke pack.roster.

    The hub Application lists that one class-b file. A pull request that edits a
    spoke file and forgets the aggregate would render the old spoke. The spoke
    ApplicationSet feeds `spokes/<slug>/hub-registration.yaml` before `values.yaml`
    so omitting `pack.roster` automatically inherits registration `agents`; if
    `values.yaml` explicitly sets `pack.roster`, it must match `agents` fail-closed.
    """
    errors: list[str] = []
    if AGGREGATE in files:
        raw = files[AGGREGATE]
        if not isinstance(raw, dict):
            return [f"{AGGREGATE} must be a mapping"]
        docs = ((raw.get("hubRegistration") or {}).get("documents")) or {}
        if not isinstance(docs, dict):
            return [f"{AGGREGATE} hubRegistration.documents must be a mapping"]
        seen: set[str] = set()
        for path, doc in files.items():
            match = REG_RE.fullmatch(path)
            if match is None:
                continue
            slug = match.group(1)
            seen.add(slug)
            if docs.get(slug) != doc:
                errors.append(f"{path} does not match {AGGREGATE} documents.{slug}")
        for slug in docs:
            if slug not in seen:
                errors.append(
                    f"{AGGREGATE} documents.{slug} has no spokes/{slug}/hub-registration.yaml"
                )
    for path, doc in files.items():
        match = REG_RE.fullmatch(path)
        if match is None or not isinstance(doc, dict) or not doc.get("agents"):
            continue
        slug = match.group(1)
        values_path = f"spokes/{slug}/values.yaml"
        if values_path not in files:
            continue
        spoke_values = files[values_path]
        if not isinstance(spoke_values, dict):
            continue
        pack = spoke_values.get("pack")
        if pack is not None and not isinstance(pack, dict):
            errors.append(f"{values_path} pack must be a mapping")
            continue
        if isinstance(pack, dict) and "roster" in pack and pack["roster"] is not None:
            if pack["roster"] != doc["agents"]:
                errors.append(
                    f"{values_path} pack.roster conflicts with {path} agents "
                    "(omit pack.roster to inherit registration agents or keep them identical)"
                )
    return errors


def check_range(base: str, head: str, allow: dict | None = None) -> list[str]:
    allow = allow or load_allowlist()
    errors: list[str] = []
    for path in changed_registration_files(base, head):
        try:
            doc = file_at(head, path)
        except subprocess.CalledProcessError as exc:
            errors.append(f"{path}: unreadable at {head} ({exc.returncode})")
            continue
        errors.extend(check_path(path, doc, allow))
    errors.extend(consistency(registration_tree(head)))
    return errors


def registration_tree(rev: str) -> dict[str, object]:
    names = subprocess.check_output(
        ["git", "ls-tree", "-r", "--name-only", rev], text=True
    ).splitlines()
    files: dict[str, object] = {}
    reg_slugs: set[str] = set()
    values_paths: dict[str, str] = {}
    for path in names:
        if path == AGGREGATE:
            files[path] = file_at(rev, path)
            continue
        reg_match = REG_RE.fullmatch(path)
        if reg_match is not None:
            files[path] = file_at(rev, path)
            reg_slugs.add(reg_match.group(1))
            continue
        val_match = SPOKE_VALUES_RE.fullmatch(path)
        if val_match is not None:
            values_paths[val_match.group(1)] = path
    for slug in sorted(reg_slugs):
        if slug in values_paths:
            files[values_paths[slug]] = file_at(rev, values_paths[slug])
    return files


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", required=True)
    parser.add_argument("--head", required=True)
    args = parser.parse_args(argv)
    errors = check_range(args.base, args.head)
    if errors:
        for item in errors:
            print(item, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
