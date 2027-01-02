# gateway-image

The OpenClaw gateway container used by every Axle spoke and by the hub
(PRD 10.1, 11). Upstream OpenClaw at a pinned version on a slim Debian Node
base; non-root uid 1000; read-only friendly; python3 for init-container and
skill tooling; the policy-engine, user-cron and artifact-outbox plugins baked in; build-time patches only.

```
services/gateway-image/
  Dockerfile              two-stage build: install + patch, then runtime
  cloudbuild.yaml         build, smoke, push by digest, cosign sign (KMS)
  patches/
    README.md             rules and the per-patch assessment table
    enabled.txt           the only switch for openclaw-tarball patches; xai-usage-failover, session-pin-fallback, preflight-compaction-fallback, and channel-new-root are on
    msteams-private-channel/  applied by the Dockerfile (the plugin is not in the openclaw tarball)
    channel-new-root/     core via enabled.txt; plugin half applied by the Dockerfile after the channel copy
    apply.sh              applies enabled patches; hard-fails on missing anchors
    _lib.py               shared anchor helpers
    <name>/README.md      what / why / assessment against 2026.10.35
    <name>/patch.py       the patch (or a fail-fast stub when not ported)
  plugins-builtin/
    policy-engine/        staged by cloudbuild from plugins/policy-engine (placeholder in git)
    user-cron/            staged by cloudbuild from plugins/user-cron (placeholder in git; chart loads it only when gateway.userCron.enabled)
    artifact-outbox/      staged by cloudbuild from plugins/artifact-outbox (placeholder in git; chart always loads it)
    specialist-router/    staged by cloudbuild from plugins/specialist-router (placeholder in git; chart loads it only when gateway.specialistRouter.enabled)
    office-document-accept/ staged by cloudbuild from plugins/office-document-accept (placeholder in git; chart loads it when pack.plugins includes office-documents)
    office-pptx-duplicate/ staged by cloudbuild from plugins/office-pptx-duplicate (placeholder in git; chart loads it when pack.plugins includes office-documents)
  tools/
    rag-mcp.py            stdio MCP shim over the tenant rag-api module (baked at /axle/bin/rag-mcp)
```

## Runtime contract

| Path | Mode | Source |
|---|---|---|
| `/opt/openclaw` | read-only | npm `openclaw@<version>`, patched at build |
| `/axle/plugins-builtin/policy-engine` | read-only | this image |
| `/axle/plugins-builtin/user-cron` | read-only | this image (loaded only when `gateway.userCron.enabled`) |
| `/axle/plugins-builtin/artifact-outbox` | read-only | this image (always loaded; persona file handoff) |
| `/axle/plugins-builtin/specialist-router` | read-only | this image (loaded only when `gateway.specialistRouter.enabled`) |
| `/axle/plugins-builtin/office-document-accept` | read-only | this image (loaded when `pack.plugins` includes `office-documents`) |
| `/axle/plugins-builtin/office-pptx-duplicate` | read-only | this image (loaded when `pack.plugins` includes `office-documents`) |
| `/opt/openclaw/lib/node_modules/openclaw/dist/extensions/{mattermost,msteams}` | read-only | this image (`@openclaw/<id>@OPENCLAW_VERSION` inside OpenClaw's bundled root, origin `bundled`; enabled per channel by the chart) |
| `/opt/mempalace` (venv, `bin/mempalace-mcp`, `home/.cache/chroma` ONNX model) | read-only | this image (`MEMPALACE_VERSION`) |
| `/axle/bin/rag-mcp` | read-only | this image (`tools/rag-mcp.py`) |
| `/home/node/.openclaw/mempalace/{palace,config,.cache}` | read-write | PVC (chart); `.cache/chroma` is a symlink to the baked model |
| `/axle/base/openclaw.json`, `/axle/policy/` | read-only | ConfigMaps (chart) |
| `/axle/skills/`, `/axle/plugins/`, `/axle/pack.yaml` | read-only | pack image via emptyDir (chart) |
| `/home/node/.openclaw/{overlay,workspace,memory,sessions,tenant-skills,runtime}` | read-write | PVC (chart) |
| `/tmp` | read-write | emptyDir |

Environment defaults baked in and repeated by the chart:
`OPENCLAW_CONFIG_PATH=/axle/base/openclaw.json`, `OPENCLAW_CONFIG_READONLY=1`,
`OPENCLAW_STATE_DIR=/home/node/.openclaw/runtime`, `OPENCLAW_NO_AUTO_UPDATE=1`,
`XDG_CACHE_HOME=/tmp/cache` (SQLite snapshot staging; `~/.cache` is read-only).
The chart adds `OPENCLAW_INCLUDE_ROOTS` for the overlay and policy directories.
Health: `/healthz` (liveness), `/startupz` (readiness and startup),
`/readyz` for deep channel checks.

Entry point: `tini -s -- openclaw gateway`. No entrypoint shell script: the
legacy image's entrypoint seeded plugins, codex auth and patched packages
into the writable home at every start, all of which ADR-002 removes. Anything
that must happen before the gateway starts is an init container in the chart
(`unpack-pack`, `verify-pack`, `compose-config`).

## Memory MCP servers

Two stdio MCP servers ship in the image and are started by the gateway from the
`mcp.servers` entries the chart renders (`gateway.memory.mempalace`,
`gateway.memory.rag`); the tenant overlay never has to carry them:

- **MemPalace** (`/opt/mempalace/bin/mempalace-mcp --palace
  /home/node/.openclaw/mempalace/palace`): drawers, diary and the temporal
  knowledge graph on the tenant PVC, embedded locally with chromadb's
  all-MiniLM-L6-v2 ONNX model. The model is fetched at build time into
  `/opt/mempalace/home/.cache/chroma`; the pod has no route to the download host
  and a read-only root, so `compose-config` links the PVC `.cache/chroma` to it
  and the entry runs with `HOME=/home/node/.openclaw/mempalace`. Version pin
  `MEMPALACE_VERSION` (3.12.0). The two hand patches the legacy hub carried in
  site-packages (hnsw `sync_threshold` 50 000 to 2 000; absent
  `dimensionality` treated as corruption) are upstream at this version
  (`_HNSW_WRITE_DEFAULTS` 100/1000, `_missing_dimensionality_appears_recoverable`),
  verified by filing 1 150 drawers, restarting the server and searching with no
  `.corrupt-*` segments (runbook `docs/runbooks/agent-memory.md`).
- **rag-mcp** (`/axle/bin/rag-mcp`, v0.2): `rag_search` (hybrid by default; `collection`,
  `modified_after`, `mode`, `rerank`, `per_document`; citations), `rag_fetch_document` and
  `rag_list_documents` over the tenant `rag-api` module (POST `/search`, GET `/documents`,
  GET `/documents/{id}`, GET `/status` for the collection list in the tool description; bearer
  from the environment variable named by `RAG_TOKEN_ENV`). `tools/test_rag_mcp.py` runs against
  a fake rag-api in the image build. Spokes have no exec tool, so
  the legacy `rag-search.sh` cannot run; this is the tool the `rag-search` skill
  doctrine points at. Standard library only, proxies bypassed.

## Not carried over from the legacy image

Chromium/Playwright, ImageMagick, PyMuPDF, cairosvg, the ACP
coding CLIs, openssh-client, and the msteams/diagnostics plugin seeding. Each
was a capability of the old "agent can do anything in its pod" model. Browser
automation and document rendering return, if at all, as MCP servers hub-side
or as an explicitly profiled sandbox (PRD 9.1 shell row); coding goes to
runners (PRD 9.3). Channel plugins (`@openclaw/mattermost`,
`@openclaw/msteams`) are not bundled with `openclaw@2026.10.35`; they are baked
here from npm at the gateway's own version (peer dependency `openclaw >=2026.10.35`)
into OpenClaw's bundled root `dist/extensions/<id>`, and the chart adds the plugin
entry (no load path) only while `gateway.channels.<id>.enabled` is true. The
bundled root is the point: the 2026.10.35 loader grants a channel plugin
`openChannelIngressQueue` only when its origin is `bundled` or it is a
registry-recorded official npm install; a copy under `/axle/plugins-builtin`
loaded through `plugins.load.paths` is origin `config` and the channel connects
and then exits (`docs/runbooks/channels.md`). The `patches/` directory
records why each legacy dist patch is off (see `patches/README.md`).

## Node major

openclaw@2026.10.35 requires Node `>=24.16.0 <25 || >=26.1.0`. The base is
`node:24-bookworm-slim` (ARG `NODE_IMAGE`), not Node 22 as first specified.

## Build

Do not build locally for release; Cloud Build does it on tag and signs the
digest with the KMS key from substitutions. For a local check without
building:

```
npm pack openclaw@2026.10.35 && tar xzf openclaw-2026.10.35.tgz
OPENCLAW_DIST=$PWD/package/dist OPENCLAW_ROOT=$PWD/package patches/apply.sh --check
```

`cosign` is only baked when `COSIGN_SHA256` is supplied (TODO: pin when the
pack signing key is chosen); the chart's `verify-pack` needs it for signature
verification, hash verification works without it.
