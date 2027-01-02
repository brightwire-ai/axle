# Runbook: chat channels on Axle (Mattermost, Teams)

Email is not a channel plugin: the standard spoke email channel (`agents@<slug>.<zone>`) enters through
the gateway's core `hooks` endpoint from the hub receiver; see `docs/prd/spoke-email-channel.md` and
`platform-mail.md` "Inbound".

Channel plugins (`@openclaw/mattermost`, `@openclaw/msteams`) are the inbound path from a tenant's
Threads module (or Microsoft Teams) into the gateway. This runbook records how OpenClaw 2026.9.5
decided whether a channel plugin may receive messages at all, the 2026-09-21 canary finding, and
the fix. The current spoke chart pins OpenClaw 2026.10.35 (`charts/axle-spoke/Chart.yaml` `appVersion`).
On that pin, `openclaw@2026.10.35` `docs/plugins/sdk-runtime/state-and-system.md` says
`openChannelIngressQueue` is available to every loaded plugin, including `plugins.load.paths`, and
the registry proxy in `dist/registry-*.mjs` opens the queue with no origin check. The 2026.9.5
refusal string is absent from that dist. Channel admission in the same registry still requires
`origin === "bundled"` or `trustedOfficialInstall` before the host wraps inbound delivery, so a
path-loaded channel plugin is still not the supported receive path. The chart keeps baking the
channel plugins into the bundled root. Memory planes are in `agent-memory.md`; the Mattermost
module itself in `module-authoring.md`.

## 1. Finding (canary, 2026-09-21)

Gateway image `gateway@sha256:511fc0df...` (OpenClaw 2026.9.5, `@openclaw/mattermost@2026.9.5`
baked at `/axle/plugins-builtin/mattermost` and listed in `plugins.load.paths`). The plugin connected
as `@axle-agent` and exited on every attempt:

```
[mattermost] connected as @axle-agent
[mattermost] [default] channel exited: Channel ingress queue is unavailable: openChannelIngressQueue is
only available for trusted plugins in this release. Plugin "mattermost" loaded with origin "config";
reason=record-missing; registryPath="/home/node/.openclaw/runtime/state/openclaw.sqlite"; origin="config";
installSource=null; installSpec=null. Compare this registryPath with openclaw plugins inspect ...
```

`openclaw plugins inspect mattermost --json` in the pod agreed: `origin: "config"`,
`trust: {reason: "record-missing"}`.

## 2. Mechanism (OpenClaw 2026.9.5 source, `/opt/openclaw/lib/node_modules/openclaw/dist`)

Trust for the channel ingress queue is not a configuration key. There is no `plugins.entries.<id>.trusted`,
no `plugins.trusted`, and `plugins.allow` / `plugins.load.paths` only govern eligibility to load. The
predicate (`server-plugins-*.mjs`, `loader-runtime-load-*.mjs`, `telemetry-*.mjs`) is

```
record.origin === "bundled" || record.trustedOfficialInstall === true
```

and each half is decided by the loader, not by `openclaw.json`:

| Route | How it is granted | Applicable to Axle? |
|---|---|---|
| `origin: "bundled"` | The plugin directory's realpath is inside the OpenClaw package's bundled root, `<package>/dist/extensions` (`isHostBundledPluginRoot` -> `resolveBundledPluginsDir`). A `plugins.load.paths` entry pointing there is promoted to bundled; anywhere else stays `config`. Symlinks do not count (realpath). `OPENCLAW_BUNDLED_PLUGINS_DIR` is honoured only when it is itself inside the package (`resolveTrustedExistingOverride`), except under the vitest-only `OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR`. | Yes: bake the plugin into `dist/extensions/<id>` in the image. |
| `trustedOfficialInstall: true` | `resolvePluginTrust` finds an install record for the plugin in the persisted registry (`$OPENCLAW_STATE_DIR/state/openclaw.sqlite`, written by `openclaw plugins install`) whose `installPath` matches the loaded directory and whose source is the official npm package or ClawHub listing with provenance (`isTrustedOfficialPluginInstallRecord`). `source: "path"` records, archives and inconsistent records are refused. | No: the registry lives on the tenant PVC, the pod has no npm egress and a read-only root, and forging a record would defeat the control. |

The legacy 2026.6.8 spoke never met this check because `mattermost` shipped inside OpenClaw's bundled
extensions then: its `plugins.load.paths` listed only the four workspace plugins (`mm-thread-context`,
`litellm-end-user`, `deployment-profile`, `outbound-identity-guard`) and `plugins.entries` had no
`mattermost` entry at all. 2026.9.5 moved Mattermost and Teams out to `@openclaw/<id>` npm packages, so
a plain `npm pack` + `plugins.load.paths` bake lands on the untrusted `config` origin.

Pack plugins (`/axle/plugins/*`, origin `config`) are hook and tool plugins; they use no trusted-only
API and stay as they are. The policy-engine plugin at `/axle/plugins-builtin/policy-engine` likewise.

## 3. Fix (axle PR "fix(gateway-image,spoke): bundle the channel plugins")

Image (`services/gateway-image/Dockerfile`, `cloudbuild.yaml`): the `channel-plugins` stage is unchanged
(`npm pack @openclaw/<id>@OPENCLAW_VERSION`, prod deps only); the runtime stage now copies each plugin into
`/opt/openclaw/lib/node_modules/openclaw/dist/extensions/<id>` instead of `/axle/plugins-builtin/<id>`.
The smoke step asserts `openclaw plugins inspect <id> --json` reports `"origin": "bundled"` for both.

Chart (`charts/axle-spoke/templates/configmaps.yaml`): for `gateway.channels.<id>.enabled` the base
config renders only `plugins.allow: [..., <id>]` and `plugins.entries.<id>: {enabled: true}`; the
`/axle/plugins-builtin/<id>` load path is gone. Bundled plugins are discovered without a path. The
`channels.<id>` block is unchanged. Test: `charts/axle-spoke/tests/test_channels.sh`.

Rollout: build the image (Cloud Build on tag), publish the chart with `make push-dev CHARTS=axle-spoke`,
then in the fleet pin `images.gateway` (new digest) and the chart version together for the canary.
Chart-first with the old image is safe but useless: the loader logs
`Failed to install missing configured plugin mattermost` and the channel stays off until the image lands.

## 4. Verification

Render with the tenant's fleet values and check the plugin wiring:

```
helm template canary charts/axle-spoke -f ../your-org-fleet/spokes/canary/values.yaml \
  | python3 -c 'import sys,yaml,json; d=[x for x in yaml.safe_load_all(sys.stdin) if x and x["kind"]=="ConfigMap" and x["metadata"]["name"]=="openclaw-base"][0]; c=json.loads(d["data"]["openclaw.json"]); print(json.dumps(c["plugins"],indent=1))'
```

Expect `load.paths` without any channel plugin, `allow` and `entries` with the enabled channel ids.

Dry check inside the gateway container without touching the live config or state (copy the rendered
`openclaw.json` to `/tmp/dry/openclaw.json` first; `openclaw config validate` and `openclaw plugins
inspect` take the config from `OPENCLAW_CONFIG_PATH`, there is no `--config` flag):

```
export OPENCLAW_CONFIG_PATH=/tmp/dry/openclaw.json OPENCLAW_STATE_DIR=/tmp/dry/state
openclaw config validate
openclaw plugins inspect mattermost --json | grep -E '"(origin|reason|status|enabled)"'
```

On an image with the plugins in the bundled root this prints `origin: bundled`, `reason: bundled`.
On the 2026-09-21 image it prints `origin: config`, `reason: record-missing`; the same command with
a copy of `dist/extensions` plus the two plugins in `/tmp/dry/bundled` and
`VITEST=1 OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR=1 OPENCLAW_BUNDLED_PLUGINS_DIR=/tmp/dry/bundled`
reproduces the fixed image's answer (`bundled`/`bundled`), which is how the fix was confirmed before
the image was rebuilt.

Live: after the rollout the gateway log shows `[mattermost] connected as @axle-agent` with no
`channel exited` line, and a mention of the bot in a bound channel gets a reply.

## 5. Routing: the default account needs an explicit owner (Brightwire, 2026-09-21)

`channels.mattermost.botToken` in the base is the channel's **default account** (`accountId: default`);
the overlay's `channels.mattermost.accounts.<id>` are the persona bots. Routing is `bindings` (overlay
`bindings.local.json5`, `{type: route, agentId, match: {channel, accountId}}`, same shape as the hub's
operator-owned `gateway.channels.mattermost.bindings`). With `agents.ownership=explicit` and more than one
agent, an account without a binding is not routed to `main` by default: every inbound message to it fails
in the debounce flush with

```
[mattermost] debounce flush failed: AgentSelectionRequiredError: Multiple agents are configured, but mattermost
account default routing has no explicit owner. Add a channel-wide binding for mattermost:default: ...
```

and is dropped (the legacy `list` roster with one `default: true` agent resolved this implicitly, so
converted tenants had bindings for every persona account and none for `default`). `openclaw agents list`
shows it as `Routing rules: 0` on `main`. Fix: the `default -> main` route (now emitted by
`tools/migrate/convert-overlay.py`, checked by `test-spoke.sh` "mattermost route bindings"); bindings are
applied on restart only (the hybrid reload logs the change but applies `dmPolicy` edits alone), so issue the
`restart` directive after the edit. `apply-overlay-patch` on `bindings.local.json5` keys a route by channel, account
and `match.peer`, so a peer route sits beside the account-wide route instead of replacing it. Runtime specialist peer
routes (`agentId` a registry id, with `match.peer`) are written and removed by the sidecar's `reconcile-specialists`
from the approved registry; do not hand-edit them (`docs/plan/runtime-specialists-plan.md`, Bound channel).

Related: a multi-agent roster also needs `agents.defaults.systemAgent.agentId` for agent-less work (cron jobs
without `--agent`, the ambient heartbeat, memory-core's dreaming reconcile: "Agent-less cron job has no
resolvable owner", "no ambient heartbeat owner"); the chart renders it from `gateway.agents.systemAgentId`
(default `main`).

DM policy: a persona account with `dmPolicy: pairing` answers a DM only after a pairing approval, which no
operator path grants on Axle; Brightwire runs `open` on its persona accounts (hub parity), customer tenants
keep the converted policy until the cutover decision (`tenant-migration.md` checklist 1c).
A brand-new Teams spoke is generated with `dmPolicy` and `groupPolicy` `open` and `allowFrom` /
`groupAllowFrom` `["*"]`. `*` on a SingleTenant bot admits every user in that bot's Entra directory, not
just one spoke's users, so it matches the hub policy. Re-rendering an existing spoke does not add those
defaults. Tighten with `msteams.accounts.default` in overlay `accounts.local.json5` (`allowlist` plus the
allowed Entra object ids). Flat overlay keys cannot tighten once the generated base defaults are present.

## 5b. Teams webhook: the edge health check (2026-09-22)

With `gateway.channels.msteams.enabled`, the Service gets a second port (`webhook.port`, 3978) and the
HTTPRoute sends exactly `webhook.path` (`/api/messages`) there. The GKE Gateway derives one backend
service per Service port and health-checks each with its default probe, `GET /` on the serving port. The
`@openclaw/msteams` plugin answers every unauthenticated request on its port with `401 {"error":"Unauthorized"}`
(GET, POST, OPTIONS, `/healthz` alike), so the 3978 backend never turned healthy and the edge answered
`503 no healthy upstream` for `/api/messages` on both Teams tenants while the plugin itself logged
`[msteams] starting provider (port 3978)`. Fix: the chart renders one `HealthCheckPolicy` for the gateway
Service whenever `tenant.hostname` is set (`gateway.healthCheckPolicy`, since the trustedProxies release
no longer channel-specific), probing `/health` on `gateway.port`; a HealthCheckPolicy applies to every port
of its Service, so the OpenClaw port keeps its health and the webhook port inherits it. `/health` answers 200
whatever the forwarded headers say; `GET /` does not once `gateway.trustedProxies` names the prober's ranges
(canary 503 on every route, 2026-09-22). Verification from outside:
`curl -s -o /dev/null -w '%{http_code}' -X POST https://<tenant.hostname>/api/messages -d '{}'` answers
`401` (plugin reached, JWT missing), never `503` (backend unhealthy) or `403 proxy_attribution_required`
(fell through to the OpenClaw port: the channel is off). `tools/migrate/teams-verify.sh <slug>` runs this
and the surrounding checks.

## 6. Rules

- Channel plugins are bundled in the image, at the gateway's OpenClaw version. Never put one under
  `plugins.load.paths`, in a pack, or in the tenant overlay. On OpenClaw 2026.10.35 the ingress
  queue itself is available to a path-loaded plugin, but channel admission still requires bundled
  origin or a trusted official install, so a path-loaded channel is not the supported receive path.
- Do not work around the trust check by writing install records into the tenant's plugin registry or by
  pointing `OPENCLAW_BUNDLED_PLUGINS_DIR` elsewhere; the check exists so tenant-writable paths cannot
  become message ingress.
- An OpenClaw bump re-runs the smoke assertion above; if upstream moves a channel back into the bundled
  set, the `channel-plugins` stage for that id becomes redundant and is removed, not doubled.

## 7. New root from a thread-bound session

Omitting `replyTo` and `threadId` does not start a new root. On OpenClaw 2026.10.35 the gateway
runner writes the session message id and thread onto a same-channel `message(action=send)` when
`replyToMode` is `all`, and Teams then follows the stored conversation reference. The receipt
stamp is `sourceReplyRoute=current-source`.

```
message(action=send, channel=mattermost|msteams, target=…, newRoot=true, message=…)
```

`newRoot=true` clears that inject for the one send. Leave it off for an ack or a status update in
the current thread. Do not set `replyToMode=off`, and do not turn on the `mm-rootid` patch.

The Mattermost receipt must show `root_id=""` and `replyToId=""`. The Teams result must show the
same empty parent fields. `ok: true` is not proof. On Teams, `newRoot` starts a new topic in the
current channel. It does not open a new 1:1 chat.

A subagent that has to post that root is spawned with `sessions_spawn` `channelPost=true`. That
grants `message` for the child task only. Other subagents still have no `message` tool. The pack
skills `mattermost-comms` and `msteams-comms` under `packs/spoke-base/skills/` must match this contract.
