# browser-image

Headless Chromium for the gateway's OpenClaw `browser` tool. It runs as the `browser` container in
the gateway pod (chart `axle-spoke`, `gateway.browser`, `images.browser`). OpenClaw attaches to it over
CDP on `127.0.0.1:9222` with an attach-only `openclaw` profile. The gateway image carries no browser, so
OpenClaw never launches one itself.

What the agent gets: open, navigate, snapshot, click, type, full-page screenshots and PDFs of any
public website. It works for research, checking a published site, and visual QA of a tenant's own
pages.

## Network path

```
OpenClaw browser tool --CDP 127.0.0.1:9222--> Chromium --HTTP(S) proxy--> egress-proxy:3129 (browse) --> internet
```

- OpenClaw checks every navigation first (strict SSRF policy). Private, loopback and link-local
  targets are refused before Chromium loads anything.
- Chromium sends all page traffic, loopback included, to the tenant egress proxy's `browse` port.
  The pod has no other route out.
- The Squid `browse` port admits `egress.allowlist` when `gateway.browser.webAccess=allowlist`,
  the chart default, plus the tenant's Pulse host when that is set and any exact host in
  `gateway.browser.browseAllowlist` (browse port only). `webAccess=open` is an explicit opt-in:
  any process in the gateway pod can reach the open web through 3129, so isolated spokes must not
  use it. Private ranges are refused either way (`egress.proxy.deniedCidrs`).
- The proxy is a NetworkPolicy peer of the whole gateway pod, so the gateway container could reach
  the browse port too. Spoke personas have no exec, and OpenClaw's own HTTP clients use the
  allowlisted port (`HTTP(S)_PROXY`).

## Why a separate container

- OpenClaw's managed browser ignores `HTTP(S)_PROXY`. Its documented proxy route (`--proxy-server`
  through `browser.extraArgs`) is refused under the strict SSRF policy unless private-network access
  is enabled.
- A separate container puts Chromium behind the proxy without weakening that policy.
- It also gives Chromium its own memory limit. A heavy page OOM-kills this container, not the gateway,
  and the kubelet restarts only this container.

## Runtime contract

| Env | Meaning |
|---|---|
| `BROWSER_PROXY_SERVER` | Required. `http://egress-proxy.<ns>.svc.cluster.local:3129`. Without it the entrypoint exits 64. |
| `BROWSER_CDP_PORT` | DevTools port, default 9222 (loopback only). |
| `BROWSER_EXTRA_ARGS` | Extra Chromium flags. |

- Runs as uid 1000 on a read-only root.
- `/tmp` (profile, cookies, cache) is an emptyDir, and `/dev/shm` is a memory emptyDir.
- Browser state is gone when the pod is replaced.
- There is no Chromium sandbox (`--no-sandbox`) because Autopilot grants neither user namespaces nor
  SYS_ADMIN. The container boundary (non-root, no capabilities, RuntimeDefault seccomp) is the
  isolation.

## Build

- `build.yaml` is the pipeline manifest (`.github/workflows/build-images.yml`).
- `cloudbuild.yaml` is the break-glass hand build. See its header for the command.
- Chromium comes from Debian bookworm (debian-security). Rebuild to pick up browser security fixes,
  then pin the new digest in the fleet.
