#!/usr/bin/env python3
"""Bypass the managed egress proxy for the configured Mattermost host only.

openclaw@2026.9.5 `applyProxyEnv` (startProxy) sets no_proxy and NO_PROXY to "".
`ensureInheritedManagedProxyRoutingActive` runs when OPENCLAW_PROXY_ACTIVE=1
and installs @openclaw/proxyline in managed mode, which does not consult
NO_PROXY. Mattermost's WebSocket uses the `ws` package, which calls
http.request; proxyline replaces that with the managed agent, so the chart's
NO_PROXY entry never reaches Squid's bypass and the upgrade gets HTTP 403.

Both install sites gain one bypassPolicy: HTTP(S) and WS(S) to
AXLE_MATTERMOST_DIRECT_HOST only. The same function reference is passed to
both so proxyline's reuse-compatible check still matches. Other private hosts
stay proxied. NO_PROXY is still blanked, so a suffix entry cannot leak through
a client that honors the environment.
"""
import os
import shutil
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _lib import die, find_one, parse_args  # noqa: E402

MARKER = "/* axle mattermost-proxy-bypass */"
HERE = os.path.dirname(os.path.abspath(__file__))
MODULE = "axle-mattermost-proxy-bypass.mjs"

OLD_IMPORT = 'const NO_PROXY_ENV_KEYS = ["no_proxy", "NO_PROXY"];\n'
NEW_IMPORT = (
    'import { mattermostManagedProxyBypass as axleMattermostManagedProxyBypass } from "./axle-mattermost-proxy-bypass.mjs"; '
    + MARKER
    + "\n"
    + "function axleCombinedBypassPolicy(req) { return axleMattermostManagedProxyBypass(req) || managedLoopbackBypassPolicy(req); }\n"
    + OLD_IMPORT
)

OLD_INHERITED = """\tproxylineHandle = loadProxyline().installGlobalProxy({
\t\tmode: "managed",
\t\tproxyUrl,
\t\t...proxyTls ? { proxyTls } : {},
\t\tifActive: "reuse-compatible",
\t\tbypassPolicy: managedLoopbackBypassPolicy,
\t\tundici: MANAGED_PROXY_UNDICI_OPTIONS
\t});
"""
NEW_INHERITED = """\tproxylineHandle = loadProxyline().installGlobalProxy({
\t\tmode: "managed",
\t\tproxyUrl,
\t\t...proxyTls ? { proxyTls } : {},
\t\tifActive: "reuse-compatible",
\t\tbypassPolicy: axleCombinedBypassPolicy,
\t\tundici: MANAGED_PROXY_UNDICI_OPTIONS
\t});
"""

OLD_START = """\t\tproxylineHandle = loadProxyline().installGlobalProxy({
\t\t\tmode: "managed",
\t\t\tproxyUrl,
\t\t\t...proxyTls ? { proxyTls } : {},
\t\t\tifActive: "replace",
\t\t\tbypassPolicy: managedLoopbackBypassPolicy,
\t\t\tundici: MANAGED_PROXY_UNDICI_OPTIONS
\t\t});
"""
NEW_START = """\t\tproxylineHandle = loadProxyline().installGlobalProxy({
\t\t\tmode: "managed",
\t\t\tproxyUrl,
\t\t\t...proxyTls ? { proxyTls } : {},
\t\t\tifActive: "replace",
\t\t\tbypassPolicy: axleCombinedBypassPolicy,
\t\t\tundici: MANAGED_PROXY_UNDICI_OPTIONS
\t\t});
"""

OLD_EXPORT = (
    "export { stopProxy as a, startProxy as i, "
    "registerManagedProxyBrowserCdpBypass as n, "
    "registerManagedProxyGatewayLoopbackBypass as r, "
    "ensureInheritedManagedProxyRoutingActive as t };\n"
)
NEW_EXPORT = """function explainManagedProxyRoute(url, surface) {
\tif (!proxylineHandle?.explain) return null;
\treturn proxylineHandle.explain(url, surface ? { surface } : void 0);
}
""" + OLD_EXPORT.replace(
    "registerManagedProxyGatewayLoopbackBypass as r, ensureInheritedManagedProxyRoutingActive as t",
    "registerManagedProxyGatewayLoopbackBypass as r, explainManagedProxyRoute as s, ensureInheritedManagedProxyRoutingActive as t",
)


def main() -> None:
    args = parse_args("bypass the managed proxy for the configured Mattermost host")
    module_src = os.path.join(HERE, MODULE)
    if not os.path.isfile(module_src):
        die(f"missing {module_src}")
    path = find_one(
        args.dist,
        "proxy-lifecycle-*.js",
        must_contain='const NO_PROXY_ENV_KEYS = ["no_proxy", "NO_PROXY"];',
    )
    name = os.path.basename(path)
    with open(path, encoding="utf-8") as handle:
        src = handle.read()
    if MARKER not in src:
        for label, old in (
            ("import", OLD_IMPORT),
            ("inherited install", OLD_INHERITED),
            ("startProxy install", OLD_START),
            ("export", OLD_EXPORT),
        ):
            count = src.count(old)
            if count != 1:
                die(f"{label} anchor count {count} in {name}")
        if args.mode == "check":
            print(f"  anchor ok: {name}")
        else:
            src = (
                src.replace(OLD_IMPORT, NEW_IMPORT, 1)
                .replace(OLD_INHERITED, NEW_INHERITED, 1)
                .replace(OLD_START, NEW_START, 1)
                .replace(OLD_EXPORT, NEW_EXPORT, 1)
            )
            if src.count("bypassPolicy: axleCombinedBypassPolicy") != 2:
                die(f"bypassPolicy was not applied twice in {name}")
            with open(path, "w", encoding="utf-8") as handle:
                handle.write(src)
            print(f"  patched: {name}")
    else:
        print(f"  already applied: {name}")
    if args.mode == "apply":
        dest = os.path.join(args.dist, MODULE)
        shutil.copyfile(module_src, dest)
        print(f"  installed: {MODULE}")


if __name__ == "__main__":
    main()
