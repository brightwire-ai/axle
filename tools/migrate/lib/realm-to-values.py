#!/usr/bin/env python3
"""realm-export.json (export-modules.sh --realm) -> one hub `keycloak.realmBootstrap.tenantRealms[]` entry.

    realm-to-values.py <realm-export.json> --slug <slug> [--domain-map <old>=<new> ...] [--drop-client <clientId> ...]
                       [--email-map <old>=<new> ...] [--out <file>]

The entry is what the target fleet PR adds to hub/values.yaml (plan unit A12): the realm name when it is not
client-<slug>, displayName, the module OIDC clients (clientId, redirectUris, webOrigins, publicClient, with the
host names rewritten by --domain-map), the realm's extra groups, `groupMembers` by e-mail (add-only on the
chart side; the four Pulse/spoke groups always exist) and the realm's people as declared `users` without any
credential (username, e-mail, names). Keycloak's built-in clients, service-account users and disabled users
are left out. --drop-client leaves out the clients of modules the target does not run (Azure: mattermost,
open-webui); --email-map rewrites people to the target's accounts (groupMembers, users' e-mail, a username equal to
the old e-mail), e.g. a GKE admin address to the customer's Entra account. Identity providers are not carried: the target installation brokers its own Entra tenant, which
the target fleet declares (charts/axle-hub values tenantRealms[].identityProviders).

Client secrets were stripped by export-modules.sh; nothing here reads or writes a credential.
"""

import argparse
import json
import sys

import yaml

BUILTIN_CLIENTS = {
    "account",
    "account-console",
    "admin-cli",
    "broker",
    "realm-management",
    "security-admin-console",
}
CHART_GROUPS = {"pulse-admins", "pulse-viewers", "spoke-admins", "spoke-users"}


def remap(value, pairs):
    for old, new in pairs:
        value = value.replace(old, new)
    return value


def group_names(groups, prefix=""):
    for g in groups or []:
        name = g.get("name")
        if name:
            yield prefix + name
        yield from group_names(g.get("subGroups"), prefix + (name or "") + "/")


def convert(export, slug, pairs, drop_clients=(), emails=None):
    emails = {k.lower(): v.lower() for k, v in (emails or {}).items()}
    realm = export.get("realm") or {}
    name = realm.get("realm") or f"client-{slug}"
    entry = {"slug": slug}
    if name != f"client-{slug}":
        entry["name"] = name
    if realm.get("displayName"):
        entry["displayName"] = realm["displayName"]

    clients = []
    for c in export.get("clients") or []:
        cid = c.get("clientId") or ""
        if (
            not cid
            or cid in BUILTIN_CLIENTS
            or c.get("bearerOnly")
            or cid in drop_clients
        ):
            continue
        out = {"clientId": cid}
        uris = sorted({remap(u, pairs) for u in c.get("redirectUris") or []})
        origins = sorted({remap(u, pairs) for u in c.get("webOrigins") or []})
        if uris:
            out["redirectUris"] = uris
        if origins:
            out["webOrigins"] = origins
        if c.get("publicClient"):
            out["publicClient"] = True
        clients.append(out)
    clients.sort(key=lambda x: x["clientId"])

    names = sorted(set(group_names(export.get("groups"))))
    extra_groups = [g for g in names if g not in CHART_GROUPS and "/" not in g]

    members = {}
    for group, people in (export.get("group_members") or {}).items():
        mails = sorted(
            {
                emails.get(p["email"].lower(), p["email"].lower())
                for p in people or []
                if p.get("email")
            }
        )
        if mails:
            members[group] = mails
    if not members:  # older exports: user representations may carry their group names
        for u in export.get("users") or []:
            for g in u.get("groups") or []:
                if u.get("email"):
                    members.setdefault(g.strip("/"), set()).add(
                        emails.get(u["email"].lower(), u["email"].lower())
                    )
        members = {g: sorted(v) for g, v in members.items()}

    users = []
    for u in export.get("users") or []:
        username = u.get("username") or ""
        if (
            not username
            or username.startswith("service-account-")
            or u.get("enabled") is False
        ):
            continue
        d = {"username": emails.get(username.lower(), username)}
        for k in ("email", "firstName", "lastName"):
            if u.get(k):
                d[k] = emails.get(u[k].lower(), u[k].lower()) if k == "email" else u[k]
        users.append(d)
    users.sort(key=lambda x: x["username"])

    if extra_groups:
        entry["groups"] = extra_groups
    if members:
        entry["groupMembers"] = {g: members[g] for g in sorted(members)}
    if clients:
        entry["clients"] = clients
    if users:
        entry["users"] = users
    return entry


class Dumper(yaml.SafeDumper):
    def increase_indent(self, flow=False, indentless=False):
        return super().increase_indent(flow, False)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("export")
    ap.add_argument("--slug", required=True)
    ap.add_argument(
        "--domain-map",
        action="append",
        default=[],
        metavar="OLD=NEW",
        help="substring rewrite for redirect URIs and web origins (repeatable)",
    )
    ap.add_argument(
        "--drop-client",
        action="append",
        default=[],
        metavar="CLIENT_ID",
        help="leave out this client (a module the target does not run; repeatable)",
    )
    ap.add_argument(
        "--email-map",
        action="append",
        default=[],
        metavar="OLD=NEW",
        help="exact e-mail rewrite for groupMembers and users (repeatable)",
    )
    ap.add_argument("--out")
    a = ap.parse_args(argv)
    emails = {}
    for m in a.email_map:
        old, sep, new = m.partition("=")
        if not sep or "@" not in old or "@" not in new:
            ap.error(f"--email-map {m!r} is not OLD=NEW with two e-mail addresses")
        emails[old] = new
    pairs = []
    for m in a.domain_map:
        if "=" not in m:
            ap.error(f"--domain-map {m!r} is not OLD=NEW")
        old, new = m.split("=", 1)
        pairs.append((old, new))
    with open(a.export) as f:
        export = json.load(f)
    if export.get("error"):
        sys.exit(f"realm export failed: {export['error']}")
    entry = convert(export, a.slug, pairs, set(a.drop_client), emails)
    head = (
        f"# hub/values.yaml keycloak.realmBootstrap.tenantRealms[] entry for {a.slug}, rendered by\n"
        "# tools/migrate/lib/realm-to-values.py from the source realm export (no credentials). Add the target's\n"
        "# identityProviders (its own Entra tenant) before the PR. `users` are declared without credentials:\n"
        "# they sign in through the broker (linked by e-mail) or get a temporary password from the Control API.\n"
    )
    text = head + yaml.dump(
        [entry], Dumper=Dumper, sort_keys=False, width=110, allow_unicode=True
    )
    if a.out:
        with open(a.out, "w") as f:
            f.write(text)
    else:
        sys.stdout.write(text)
    print(
        json.dumps(
            {
                "clients": len(entry.get("clients", [])),
                "groupMembers": sum(
                    len(v) for v in entry.get("groupMembers", {}).values()
                ),
                "users": len(entry.get("users", [])),
            }
        ),
        file=sys.stderr,
    )


if __name__ == "__main__":
    main()
