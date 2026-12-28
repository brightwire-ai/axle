#!/usr/bin/env python3
"""twenty-auth guard: Twenty CRM sign-in settings sit under the Twenty module, and Microsoft spokes carry them.

Twenty's "Continue with Microsoft" reads `twenty.auth.microsoft` from the `twenty` entry of
spokes/<slug>/modules.yaml (axle modules/twenty/README.md "Sign-in methods"). A fleet first put that block
under the planka entry: Argo synced it, nothing failed, and the spoke had no Microsoft button until it
was moved. This check reads the whole tree (not a diff) and fails when:

1. a module other than `twenty` carries Twenty sign-in settings: an `auth.microsoft` / `auth.google` block, a
   `TWENTY_*` secret key name, or an `AUTH_MICROSOFT_*` / `AUTH_GOOGLE_*` env entry;
2. the `twenty` entry has them outside `values.twenty` (`values.auth.*`, or `AUTH_*` env in `values.extraEnv`):
   the chart reads `twenty.auth` and `twenty.extraEnv` only;
3. a Microsoft spoke enables Twenty without `twenty.auth.microsoft.enabled: true`. A Microsoft spoke is one
   whose realm in hub/values.yaml (`keycloak.realmBootstrap.tenantRealms[slug]`) has an enabled identity
   provider with `providerId: microsoft`. An explicit `twenty.auth.microsoft.enabled: false` is a recorded
   opt-out and passes;
4. Microsoft is on but `AUTH_MICROSOFT_APIS_CALLBACK_URL` is missing from `twenty.extraEnv`, or it, or an explicit
   `callbackUrl`, does not point at the module hostname (Twenty v2.15 refuses to boot without the APIs callback;
   module-twenty releases before axle's default render it only through extraEnv).

Only PyYAML is required. Run from the repository root: python3 ci/twenty_auth_guard.py [--root .]
"""

from __future__ import annotations

import argparse
import sys
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import yaml

TWENTY = "twenty"
PROVIDERS = ("microsoft", "google")
ENV_PREFIXES = ("AUTH_MICROSOFT_", "AUTH_GOOGLE_")
README = 'axle modules/twenty/README.md "Sign-in methods"'


def walk(node: Any, path: str = "") -> Iterator[tuple[str, Any, Any]]:
    """Yield (path, key, value) for every mapping entry and list item below node."""
    if isinstance(node, dict):
        for k, v in node.items():
            p = f"{path}.{k}" if path else str(k)
            yield p, k, v
            yield from walk(v, p)
    elif isinstance(node, list):
        for i, v in enumerate(node):
            p = f"{path}[{i}]"
            yield p, i, v
            yield from walk(v, p)


def twenty_markers(values: Any) -> list[str]:
    """Paths inside a module's values that look like Twenty sign-in settings."""
    found = []
    for path, key, value in walk(values):
        if (
            key == "auth"
            and isinstance(value, dict)
            and any(p in value for p in PROVIDERS)
        ):
            found.append(f"{path}.{{{','.join(p for p in PROVIDERS if p in value)}}}")
        elif isinstance(value, str) and value.startswith("TWENTY_"):
            found.append(f"{path}: {value}")
        elif (
            key == "name" and isinstance(value, str) and value.startswith(ENV_PREFIXES)
        ):
            found.append(f"{path}: {value}")
    return found


def microsoft_slugs(hub: Any) -> set[str]:
    realms = (((hub or {}).get("keycloak") or {}).get("realmBootstrap") or {}).get(
        "tenantRealms"
    ) or []
    out = set()
    for realm in realms:
        if not isinstance(realm, dict):
            continue
        for idp in realm.get("identityProviders") or []:
            if (
                isinstance(idp, dict)
                and idp.get("providerId") == "microsoft"
                and idp.get("enabled", True) is not False
            ):
                out.add(str(realm.get("slug")))
    return out


def env_value(env: Any, name: str) -> tuple[bool, Any]:
    for e in env or []:
        if isinstance(e, dict) and e.get("name") == name:
            return True, e.get("value")
    return False, None


def check_spoke(slug: str, modules_doc: Any, is_microsoft: bool) -> list[str]:
    errs: list[str] = []
    where = f"spokes/{slug}/modules.yaml"
    entries = (modules_doc or {}).get("modules") or []
    if not isinstance(entries, list):
        return errs
    twenty_entry = None
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        name = entry.get("name")
        values = entry.get("values") or {}
        if name == TWENTY:
            twenty_entry = entry
            continue
        for marker in twenty_markers(values):
            errs.append(
                f"{where}: module {name!r} carries Twenty sign-in settings at values.{marker}; they belong "
                f"under the twenty entry as values.twenty.auth / values.twenty.extraEnv ({README})"
            )
    if twenty_entry is None:
        return errs
    values = twenty_entry.get("values") or {}
    outside = {k: v for k, v in values.items() if k != TWENTY}
    for marker in twenty_markers(outside):
        errs.append(
            f"{where}: twenty entry has sign-in settings at values.{marker}; the chart reads values.twenty.auth "
            f"and values.twenty.extraEnv only ({README})"
        )
    t = values.get(TWENTY) or {}
    auth = (t.get("auth") or {}) if isinstance(t, dict) else {}
    ms = auth.get("microsoft") if isinstance(auth, dict) else None
    ms = ms if isinstance(ms, dict) else {}
    enabled = twenty_entry.get("enabled", True) is not False
    if is_microsoft and enabled and "enabled" not in ms:
        errs.append(
            f"{where}: {slug} signs in with Microsoft (hub/values.yaml tenantRealms identityProviders) and enables "
            f"Twenty, but values.twenty.auth.microsoft.enabled is not set. Add the Microsoft block ({README}), or "
            f"set it to false to record an opt-out"
        )
    if ms.get("enabled") is True:
        host = ((values.get("module") or {}).get("hostname") or "").strip()
        if not host:
            errs.append(
                f"{where}: twenty has Microsoft sign-in on but no values.module.hostname to derive its callbacks from"
            )
            return errs
        want_cb = f"https://{host}/auth/microsoft/redirect"
        if ms.get("callbackUrl") and ms["callbackUrl"] != want_cb:
            errs.append(
                f"{where}: values.twenty.auth.microsoft.callbackUrl is {ms['callbackUrl']!r}, expected {want_cb!r} "
                f"(or leave it empty for the chart default)"
            )
        want_apis = f"https://{host}/auth/microsoft-apis/get-access-token"
        present, value = env_value(
            t.get("extraEnv"), "AUTH_MICROSOFT_APIS_CALLBACK_URL"
        )
        if not present:
            errs.append(
                f"{where}: Microsoft sign-in on but values.twenty.extraEnv lacks AUTH_MICROSOFT_APIS_CALLBACK_URL "
                f"(value {want_apis}); Twenty v2.15 refuses to boot without it"
            )
        elif value != want_apis:
            errs.append(
                f"{where}: values.twenty.extraEnv AUTH_MICROSOFT_APIS_CALLBACK_URL is {value!r}, expected {want_apis!r}"
            )
    return errs


def check_tree(root: Path) -> list[str]:
    hub_path = root / "hub" / "values.yaml"
    hub = yaml.safe_load(hub_path.read_text()) if hub_path.exists() else {}
    ms = microsoft_slugs(hub)
    errs: list[str] = []
    for f in sorted((root / "spokes").glob("*/modules.yaml")):
        slug = f.parent.name
        errs += check_spoke(slug, yaml.safe_load(f.read_text()), slug in ms)
    return errs


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    ap.add_argument("--root", default=".", help="fleet repository root")
    args = ap.parse_args(argv)
    errs = check_tree(Path(args.root))
    for e in errs:
        print(f"::error::{e}")
    if errs:
        return 1
    print("twenty auth ok")
    return 0


if __name__ == "__main__":
    sys.exit(main())
