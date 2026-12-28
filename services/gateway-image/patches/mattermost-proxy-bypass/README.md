# mattermost-proxy-bypass

**Status: on** (`enabled.txt`). Anchors were read off openclaw@2026.9.5
`dist/proxy-lifecycle-COM_wtWC.mjs` (`src/infra/net/proxy/proxy-lifecycle.ts`).

## What the runtime does

`startProxy` calls `applyProxyEnv`, which sets `no_proxy` and `NO_PROXY` to `""`
and installs `@openclaw/proxyline@0.3.12` in managed mode. A process that
already has `OPENCLAW_PROXY_ACTIVE=1` takes
`ensureInheritedManagedProxyRoutingActive` instead, which installs the same
managed proxy and does not consult `NO_PROXY`. Managed mode's only direct
routes are `bypassPolicy`, `registerBypass`, and `withBypass`.

Mattermost's event stream is `ws` (`defaultMattermostWebSocketFactory` in
`@openclaw/mattermost`), and `ws` performs the upgrade with `http.request`.
Proxyline replaces that method, so the chart `NO_PROXY` host never applies and
Squid returns HTTP 403 (WebSocket close 1006). REST posting uses the plugin's
own client and already goes direct.

The worker bundle and `native-hook-relay` each inline a second copy of
`ensureInheritedManagedProxyRoutingActive`. The channel monitor runs in the
gateway process, which loads `proxy-lifecycle-COM_wtWC.mjs` through the CLI
and the gateway client. This patch targets that module.

## The bypass

Both `installGlobalProxy` calls pass one shared `bypassPolicy`. It returns
true only for `http:`, `https:`, `ws:`, and `wss:` whose hostname is exactly
`AXLE_MATTERMOST_DIRECT_HOST`. The chart sets that to the
`channels.mattermost.baseUrl` host while the channel is on. A leading dot, a
wildcard, a comma-separated list, or `host:port` is ignored, so the value
cannot become a suffix or a second host. `NO_PROXY` is still cleared.
`api.x.ai`, `api.openai.com`, `clawhub.ai`, metadata, and every other private
host stay on the proxy.

## Verify

```sh
OPENCLAW_DIST=<extracted openclaw@2026.9.5 dist> \
  node --test services/gateway-image/patches/mattermost-proxy-bypass/bypass.test.mjs
```

The runtime cases copy the dist, apply this patch, and call
`ensureInheritedManagedProxyRoutingActive` with `OPENCLAW_PROXY_ACTIVE=1` and
a blank `NO_PROXY`, then `startProxy` (the path that clears `NO_PROXY`). They
need `@openclaw/proxyline@0.3.12` installed next to that dist (the test
installs it into its copy).
