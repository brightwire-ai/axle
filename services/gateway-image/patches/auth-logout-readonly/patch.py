#!/usr/bin/env python3
"""Read-only auth logout, and auth order lists that omit profiles (openclaw@2026.9.5).

Gateways run with OPENCLAW_CONFIG_READONLY=1. `models.authLogout` and
`openclaw models auth logout` always call updateConfig, and that write throws
ConfigReadOnlyError before the auth-store credential is removed, even when
openclaw.json has no auth.profiles entry, order pin, or apiKey equal to the
profile id.

This patch skips that write only inside removeModelAuthCredentials (the
function both the RPC and the CLI use) when the process is config-read-only
(OPENCLAW_CONFIG_READONLY=1 or OPENCLAW_NIX_MODE=1) AND none of the removed
profile ids are referenced in config. The auth-store removal still runs.
When a profile is referenced, or the logout is an API-key removal that may
strip a literal models.providers.*.apiKey, updateConfig runs unchanged and
still throws ConfigReadOnlyError. No other config write is touched.

`models.authOrderSet` refuses an order whose length is not the full set of
saved profiles for the provider. An explicit store order already tries only
the ids it lists, so omitting a profile means it is not tried. This patch
allows a non-empty subset. An empty list clears the store order (every
profile is tried again), so an empty list stays refused when profiles exist.
Orders that name an unknown profile, or a provider whose order is pinned in
config, are still refused. The method writes the auth store, not openclaw.json.
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _lib import find_one, parse_args  # noqa: E402

LOGOUT_MARKER = "/* axle auth-logout-readonly */"
ORDER_MARKER = "/* axle auth-order-omit */"

OLD_LOGOUT_FN = (
    "/** Clears selected config references before deleting the credentials they name. */\n"
    "async function removeModelAuthCredentials(params) {"
)
NEW_LOGOUT_FN = (
    "function axleAuthLogoutSkipsConfigWrite(env, cfg, profileIds, apiKeyProvider) "
    + LOGOUT_MARKER
    + "\n"
    "{\n"
    "\tif (!env || (env.OPENCLAW_CONFIG_READONLY !== \"1\" && env.OPENCLAW_NIX_MODE !== \"1\")) return false;\n"
    "\tif (apiKeyProvider !== void 0) return false;\n"
    "\tif (!cfg || typeof cfg !== \"object\" || !Array.isArray(profileIds) || profileIds.length === 0) return false;\n"
    "\tconst referenced = (id) => Boolean(cfg.auth?.profiles?.[id]) || Object.values(cfg.auth?.order ?? {}).some((order) => Array.isArray(order) && order.includes(id)) || Object.values(cfg.models?.providers ?? {}).some((provider) => provider?.apiKey === id);\n"
    "\treturn profileIds.every((id) => !referenced(id));\n"
    "}\n"
    "/** Clears selected config references before deleting the credentials they name. */\n"
    "async function removeModelAuthCredentials(params) {"
)

OLD_BEFORE = (
    "\tconst beforeRemove = async (profileIds, scopes = []) => {\n"
    "\t\tawait updateConfig(async (current, { runtimeConfig }) => {"
)
NEW_BEFORE = (
    "\tconst beforeRemove = async (profileIds, scopes = []) => {\n"
    "\t\tif (axleAuthLogoutSkipsConfigWrite(process.env, params.cfg, profileIds, apiKeyProvider)) return;\n"
    "\t\tawait updateConfig(async (current, { runtimeConfig }) => {"
)

OLD_ORDER_FN = 'const modelsAuthOrderHandlers = { "models.authOrderSet":'
NEW_ORDER_FN = (
    "function axleAuthOrderOmissionError(profileIds, availableCount) "
    + ORDER_MARKER
    + "\n"
    "{\n"
    "\tif (profileIds && profileIds.length === 0 && availableCount !== 0) return \"profileIds must name the profiles to try\";\n"
    "\treturn null;\n"
    "}\n"
    'const modelsAuthOrderHandlers = { "models.authOrderSet":'
)

OLD_ORDER_CHECK = (
    "\t\tif (profileIds && profileIds.length !== availableProfileIds.length) {\n"
    "\t\t\trejectInvalidOrder(`profileIds must include every available profile for provider ${provider}`);\n"
    "\t\t\treturn;\n"
    "\t\t}"
)
NEW_ORDER_CHECK = (
    "\t\tconst omission = axleAuthOrderOmissionError(profileIds, availableProfileIds.length);\n"
    "\t\tif (omission) {\n"
    "\t\t\trejectInvalidOrder(`profileIds must name the profiles to try for provider ${provider}`);\n"
    "\t\t\treturn;\n"
    "\t\t}"
)


def patch_one(path: str, marker: str, hunks: list[tuple[str, str]], mode: str) -> None:
    src = open(path, encoding="utf-8").read()
    name = os.path.basename(path)
    if marker in src:
        print(f"  already applied: {name}")
        return
    for old, _new in hunks:
        n = src.count(old)
        if n != 1:
            print(f"ERROR: anchor count {n} in {name}: {old[:70]!r}", file=sys.stderr)
            sys.exit(1)
    if mode == "check":
        print(f"  anchor ok: {name}")
        return
    for old, new in hunks:
        src = src.replace(old, new, 1)
    open(path, "w", encoding="utf-8").write(src)
    print(f"  patched: {name}")


def main() -> None:
    args = parse_args("read-only auth logout skips a no-op openclaw.json write; auth order may omit profiles")
    logout = find_one(args.dist, "auth-logout-*.js", must_contain="async function removeModelAuthCredentials(params)")
    order = find_one(args.dist, "models-auth-order-*.js", must_contain='const modelsAuthOrderHandlers = { "models.authOrderSet":')
    patch_one(logout, LOGOUT_MARKER, [(OLD_LOGOUT_FN, NEW_LOGOUT_FN), (OLD_BEFORE, NEW_BEFORE)], args.mode)
    patch_one(order, ORDER_MARKER, [(OLD_ORDER_FN, NEW_ORDER_FN), (OLD_ORDER_CHECK, NEW_ORDER_CHECK)], args.mode)


if __name__ == "__main__":
    main()
