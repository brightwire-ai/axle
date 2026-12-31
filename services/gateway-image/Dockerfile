# Axle spoke/hub gateway image: upstream OpenClaw at a pinned version, built
# from the public npm package on a slim Debian Node base. No tenant material,
# no credentials, no writable operator layer (PRD 11, ADR-002).
#
# Build context is this directory. cloudbuild.yaml stages the policy-engine
# plugin into plugins-builtin/ before `docker build`.
#
# NOTE on the Node major: the task specification named node:22-bookworm-slim.
# openclaw@2026.9.5 declares engines.node ">=24.16.0 <25 || >=26.1.0", so 22
# would be refused by npm (EBADENGINE) and is unsupported upstream. The base
# is therefore Node 24 LTS; NODE_IMAGE is an ARG so the choice is explicit.
ARG NODE_IMAGE=node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
ARG OPENCLAW_VERSION=2026.10.35
# MemPalace (deep memory MCP server, PRD 10.5 memory planes). 3.10.0 carried
# upstream the two fixes the legacy hub kept as hand patches (hnsw sync
# threshold 1000 instead of 50 000; an absent HNSW dimensionality is no longer
# quarantined), verified by a checkpoint-and-restart test in the runbook
# docs/runbooks/agent-memory.md. 3.11.0 (MemPalace memory PRD D13) records the
# embedder identity on every palace and refuses a different embedder, adds
# kg_supersede, check_duplicate, get_drawer(s), delete_drawers, delete_by_source
# and `audit`, and hard-disables chromadb telemetry; `mempalace serve` is the
# HTTP hub the chart runs as the single palace writer (transport: http). The
# default here matches build.yaml. Pin bumps are reviewed like OpenClaw bumps.
ARG MEMPALACE_VERSION=3.12.0

# ---------------------------------------------------------------------------
# Stage 1: install OpenClaw and apply build-time patches.
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS build
ARG OPENCLAW_VERSION
ENV NPM_CONFIG_CACHE=/tmp/npm-cache \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false

RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# Global install to a dedicated prefix so the runtime stage copies one tree.
ENV OPENCLAW_PREFIX=/opt/openclaw
RUN mkdir -p "$OPENCLAW_PREFIX" \
 && npm install -g --prefix "$OPENCLAW_PREFIX" "openclaw@${OPENCLAW_VERSION}" \
 && test -x "$OPENCLAW_PREFIX/bin/openclaw" \
 && rm -rf /tmp/npm-cache

# Build-time patches. Only names listed in patches/enabled.txt are applied;
# a missing anchor fails the build (PRD 11: patched at build, pinned by digest,
# never modified in place). See patches/README.md and patches/<name>/README.md.
COPY patches/ /build/patches/
RUN OPENCLAW_DIST="$OPENCLAW_PREFIX/lib/node_modules/openclaw/dist" \
    OPENCLAW_ROOT="$OPENCLAW_PREFIX/lib/node_modules/openclaw" \
    /build/patches/apply.sh

# ---------------------------------------------------------------------------
# Stage 1a: channel plugins. openclaw@2026.9.5 ships no Mattermost or Teams
# channel in its bundled extensions; they are separate npm packages published
# at the same version. Baked here (not in the pack) so their version is pinned
# with the gateway they are peer-dependent on. The runtime stage places them
# inside OpenClaw's own bundled root (dist/extensions): the 2026.9.5 loader
# grants openChannelIngressQueue only to plugins with origin "bundled" or a
# registry-recorded official npm install, and a plugin loaded from
# plugins.load.paths is origin "config" (docs/runbooks/channels.md). The chart
# enables each plugin entry only while the matching channel is on
# (gateway.channels.<id>.enabled).
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS channel-plugins
ARG OPENCLAW_VERSION
ENV NPM_CONFIG_CACHE=/tmp/npm-cache NPM_CONFIG_UPDATE_NOTIFIER=false NPM_CONFIG_FUND=false
RUN mkdir -p /build/plugins && cd /build \
 && for p in mattermost msteams; do \
      npm pack "@openclaw/$p@${OPENCLAW_VERSION}" >/dev/null \
      && mkdir -p "/build/plugins/$p" \
      && tar xzf "openclaw-$p-${OPENCLAW_VERSION}.tgz" -C "/build/plugins/$p" --strip-components=1 \
      && test -f "/build/plugins/$p/openclaw.plugin.json" \
      && test -f "/build/plugins/$p/package.json" \
      && (cd "/build/plugins/$p" \
          && node -e 'const fs=require("fs");const p=JSON.parse(fs.readFileSync("package.json","utf8"));delete p.devDependencies;delete p.scripts;fs.writeFileSync("package.json",JSON.stringify(p,null,2)+"\n")' \
          && npm install --omit=dev --ignore-scripts --no-audit --no-fund >/dev/null) \
      && rm -f "openclaw-$p-${OPENCLAW_VERSION}.tgz"; \
    done \
 && rm -rf /tmp/npm-cache \
 && find /build/plugins -name "*.map" -delete \
 && chmod -R a-w,a+rX /build/plugins

# ---------------------------------------------------------------------------
# Stage 1b: MemPalace venv. Same Debian base as the runtime so the venv's
# python symlink and C extensions (chromadb rust bindings, onnxruntime) match.
# The all-MiniLM-L6-v2 ONNX embedding model chromadb would otherwise download
# on first use is fetched here, at build time: the pod has no route to S3
# (egress proxy allowlist) and a read-only root.
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS mempalace
ARG MEMPALACE_VERSION
ENV PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-venv ca-certificates \
 && rm -rf /var/lib/apt/lists/*
# tokenizers 1.0.0 (2026-12-15) dropped Tokenizer.enable_truncation, which chromadb
# 1.5.9's ONNXMiniLM_L6_V2 calls, so the model check below fails. Keep 0.x
# (0.23.3 is what the running gateway images carry) until chromadb supports 1.x.
RUN python3 -m venv /opt/mempalace \
 && /opt/mempalace/bin/pip install --no-cache-dir "mempalace==${MEMPALACE_VERSION}" "tokenizers<1" \
 && test -x /opt/mempalace/bin/mempalace-mcp
# Model cache: chromadb looks under $HOME/.cache/chroma/onnx_models; the MCP
# entry runs with HOME on the tenant PVC and compose-config links its
# .cache/chroma to this read-only copy. The archive is dropped once extracted.
RUN mkdir -p /opt/mempalace/home \
 && HOME=/opt/mempalace/home ANONYMIZED_TELEMETRY=False /opt/mempalace/bin/python -c '\
from chromadb.utils.embedding_functions import ONNXMiniLM_L6_V2; \
ef = ONNXMiniLM_L6_V2(preferred_providers=["CPUExecutionProvider"]); \
v = ef(["axle gateway image build"]); \
assert len(v[0]) == 384, len(v[0]); print("onnx model ok", len(v[0]))' \
 && rm -f /opt/mempalace/home/.cache/chroma/onnx_models/all-MiniLM-L6-v2/onnx.tar.gz \
 && rm -rf /opt/mempalace/home/.cache/Microsoft \
 && test -f /opt/mempalace/home/.cache/chroma/onnx_models/all-MiniLM-L6-v2/onnx/model.onnx \
 && find /opt/mempalace -name __pycache__ -type d -prune -exec rm -rf {} + \
 && chmod -R a-w,a+rX /opt/mempalace

# ---------------------------------------------------------------------------
# Stage 2: runtime.
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime
ARG OPENCLAW_VERSION
ARG MEMPALACE_VERSION
ARG COSIGN_VERSION=2.4.1
# TODO(pack-signing): pin the cosign binary checksum once the release used by
# the pack signing pipeline is chosen; until then COSIGN_SHA256 is optional.
ARG COSIGN_SHA256=""

LABEL org.opencontainers.image.title="axle-gateway" \
      org.opencontainers.image.description="OpenClaw gateway for Axle spokes and hub" \
      org.opencontainers.image.source="https://github.com/brightwire-ai/axle/tree/main/services/gateway-image" \
      dev.axle.openclaw.version="${OPENCLAW_VERSION}" \
      dev.axle.mempalace.version="${MEMPALACE_VERSION}" \
      org.opencontainers.image.licenses="Apache-2.0 AND MIT"

# python3: init-container scripts (verify-pack, compose-config) and skill tooling.
# tini: PID 1 signal handling for drain-safe restarts.
# git, ca-certificates: skills that read repositories over HTTPS (no ssh client;
# tenant repos are reached through the egress proxy or MCP tools).
# libgomp1: onnxruntime (MemPalace embeddings) links OpenMP.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 tini ca-certificates git curl libgomp1 \
 && rm -rf /var/lib/apt/lists/* \
 && ( if [ -n "$COSIGN_SHA256" ]; then \
        curl -fsSL -o /usr/local/bin/cosign "https://github.com/sigstore/cosign/releases/download/v${COSIGN_VERSION}/cosign-linux-amd64" \
        && echo "${COSIGN_SHA256}  /usr/local/bin/cosign" | sha256sum -c - \
        && chmod 0755 /usr/local/bin/cosign ; \
      else echo "cosign not baked (COSIGN_SHA256 unset); verify-pack signature step requires it" ; fi ) \
 && apt-get purge -y curl && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*

COPY --from=build /opt/openclaw /opt/openclaw
# Channel plugins live inside OpenClaw's bundled root. isHostBundledPluginRoot
# compares realpaths against <package>/dist/extensions, so only a physical copy
# here (not a symlink, not a plugins.load.paths entry, not an
# OPENCLAW_BUNDLED_PLUGINS_DIR override outside the package) yields origin
# "bundled", which is what lets a channel plugin open its ingress queue.
COPY --from=channel-plugins /build/plugins/mattermost /opt/openclaw/lib/node_modules/openclaw/dist/extensions/mattermost
COPY --from=channel-plugins /build/plugins/msteams /opt/openclaw/lib/node_modules/openclaw/dist/extensions/msteams
# Plugin-tree patches. enabled.txt runs against the openclaw tarball before
# these packages are copied. msteams-private-channel only touches
# @openclaw/msteams. channel-new-root's core half already ran in the build
# stage (markers make this second run a no-op there) and this run patches
# @openclaw/mattermost and @openclaw/msteams. msteams-line-breaks turns newlines in Teams
# bot text into <br> (Teams' default text mode drops them). msteams-table-bullets rewrites
# Markdown pipe tables in Teams bot text as header/value bullets. The trees are copied read-only;
# unlock them for the patch, then the chmod below locks the whole prefix again.
COPY patches/_lib.py /tmp/axle-patches/_lib.py
COPY patches/msteams-private-channel/patch.py /tmp/axle-patches/msteams-private-channel/patch.py
COPY patches/channel-new-root/patch.py /tmp/axle-patches/channel-new-root/patch.py
COPY patches/mattermost-team-channels/patch.py /tmp/axle-patches/mattermost-team-channels/patch.py
COPY patches/msteams-channel-reference/patch.py /tmp/axle-patches/msteams-channel-reference/patch.py
COPY patches/msteams-line-breaks/patch.py /tmp/axle-patches/msteams-line-breaks/patch.py
COPY patches/msteams-table-bullets/patch.py /tmp/axle-patches/msteams-table-bullets/patch.py
RUN chmod -R u+w /opt/openclaw/lib/node_modules/openclaw/dist/extensions/msteams \
      /opt/openclaw/lib/node_modules/openclaw/dist/extensions/mattermost \
 && python3 /tmp/axle-patches/msteams-private-channel/patch.py \
      --dist /opt/openclaw/lib/node_modules/openclaw/dist \
      --root /opt/openclaw/lib/node_modules/openclaw \
      --mode apply \
 && python3 /tmp/axle-patches/channel-new-root/patch.py \
      --dist /opt/openclaw/lib/node_modules/openclaw/dist \
      --root /opt/openclaw/lib/node_modules/openclaw \
      --mode apply \
 && python3 /tmp/axle-patches/mattermost-team-channels/patch.py \
      --dist /opt/openclaw/lib/node_modules/openclaw/dist \
      --root /opt/openclaw/lib/node_modules/openclaw \
      --mode apply \
 && python3 /tmp/axle-patches/msteams-channel-reference/patch.py \
      --dist /opt/openclaw/lib/node_modules/openclaw/dist \
      --root /opt/openclaw/lib/node_modules/openclaw \
      --mode apply \
 && python3 /tmp/axle-patches/msteams-line-breaks/patch.py \
      --dist /opt/openclaw/lib/node_modules/openclaw/dist \
      --root /opt/openclaw/lib/node_modules/openclaw \
      --mode apply \
 && python3 /tmp/axle-patches/msteams-table-bullets/patch.py \
      --dist /opt/openclaw/lib/node_modules/openclaw/dist \
      --root /opt/openclaw/lib/node_modules/openclaw \
      --mode apply \
 && rm -rf /tmp/axle-patches \
 && ln -s /opt/openclaw/bin/openclaw /usr/local/bin/openclaw \
 && test -f /opt/openclaw/lib/node_modules/openclaw/dist/extensions/mattermost/openclaw.plugin.json \
 && test -f /opt/openclaw/lib/node_modules/openclaw/dist/extensions/msteams/openclaw.plugin.json \
 && chmod -R a-w,a+rX /opt/openclaw

# Memory MCP servers (read-only), started by the gateway as stdio children of
# the mcp.servers entries the chart renders (gateway.memory.*):
#   /opt/mempalace/bin/mempalace-mcp   MemPalace (drawers, diary, knowledge graph) over the PVC palace
#   /axle/bin/rag-mcp                  rag_search / rag_fetch_document / rag_list_documents over the tenant rag-api module
# tools/test_rag_mcp.py (fake rag-api, stdlib only) runs here against the shipped file and is not kept.
COPY --from=mempalace /opt/mempalace /opt/mempalace
COPY tools/rag-mcp.py /axle/bin/rag-mcp
COPY tools/test_rag_mcp.py /tmp/test_rag_mcp.py
RUN ln -s /opt/mempalace/bin/mempalace-mcp /usr/local/bin/mempalace-mcp \
 && chmod 0755 /axle/bin/rag-mcp && chmod -R a-w,a+rX /axle/bin \
 && python3 -c 'import ast,sys; ast.parse(open("/axle/bin/rag-mcp").read())' \
 && RAG_MCP_PATH=/axle/bin/rag-mcp python3 -W ignore /tmp/test_rag_mcp.py && rm -f /tmp/test_rag_mcp.py \
 && test -f /opt/mempalace/home/.cache/chroma/onnx_models/all-MiniLM-L6-v2/onnx/model.onnx

# Baked plugins (read-only). The policy-engine plugin is mandatory and loaded
# by the base config from /axle/plugins-builtin/policy-engine (PRD 17); as a
# hook/tool plugin it needs no trusted-only API, so a path load (origin
# "config") is fine. user-cron is staged the same way and stays unloaded until
# the chart sets gateway.userCron.enabled. artifact-outbox is staged the same
# way and the chart always loads it. The channel plugins are not here:
# see the bundled-root COPY above.
COPY plugins-builtin/ /axle/plugins-builtin/
RUN test -f /axle/plugins-builtin/policy-engine/package.json \
 && test -f /axle/plugins-builtin/policy-engine/dist/index.js \
 && test -f /axle/plugins-builtin/user-cron/package.json \
 && test -f /axle/plugins-builtin/user-cron/dist/index.js \
 && test -f /axle/plugins-builtin/artifact-outbox/package.json \
 && test -f /axle/plugins-builtin/artifact-outbox/dist/index.js \
 && test -f /axle/plugins-builtin/specialist-router/package.json \
 && test -f /axle/plugins-builtin/specialist-router/dist/index.js \
 && test -f /axle/plugins-builtin/office-document-accept/package.json \
 && test -f /axle/plugins-builtin/office-document-accept/dist/index.js \
 && test -f /axle/plugins-builtin/office-pptx-duplicate/package.json \
 && test -f /axle/plugins-builtin/office-pptx-duplicate/dist/index.js \
 || { echo "plugins-builtin is a placeholder or lacks dist/; stage the plugins (see cloudbuild.yaml)" >&2; exit 1; } \
 && test ! -e /axle/plugins-builtin/mattermost && test ! -e /axle/plugins-builtin/msteams \
 && chmod -R a-w,a+rX /axle

# Read-only friendly layout. The only writable paths at runtime are the
# mounted state volume (/home/node/.openclaw) and /tmp. XDG_CACHE_HOME moves
# OpenClaw's SQLite snapshot staging (default ~/.cache) onto the /tmp mount;
# without it the gateway exits at preflight on a read-only root.
RUN mkdir -p /home/node/.openclaw /axle/base /axle/policy /axle/skills /axle/plugins /axle/pack \
 && chown -R 1000:1000 /home/node \
 && chmod 0750 /home/node/.openclaw

USER 1000:1000
WORKDIR /home/node
ENV HOME=/home/node \
    TMPDIR=/tmp \
    XDG_CACHE_HOME=/tmp/cache \
    NODE_ENV=production \
    NPM_CONFIG_CACHE=/tmp/npm-cache \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    OPENCLAW_STATE_DIR=/home/node/.openclaw/runtime \
    OPENCLAW_CONFIG_PATH=/axle/base/openclaw.json \
    OPENCLAW_CONFIG_READONLY=1 \
    OPENCLAW_NO_AUTO_UPDATE=1

# Gateway default port; the chart overrides via config.
EXPOSE 3737
HEALTHCHECK NONE

ENTRYPOINT ["/usr/bin/tini", "-s", "--", "openclaw"]
CMD ["gateway"]
