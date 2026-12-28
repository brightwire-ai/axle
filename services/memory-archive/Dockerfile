# Axle memory archive (MemPalace plan unit MP19, PRD docs/prd/mempalace-memory-prd.md):
# the hub-chat exporter — read-only Mattermost Postgres in, redacted Pi-format
# convo JSONL out. Python 3.12.
#
# MP19.1 calls for the gateway image as the base so `openclaw` and `mempalace`
# are present (the follow-up cards mine the staged files into a palace and
# forget them again). The build job of .github/workflows/build-images.yml holds
# no registry credential (ADR-008 (3)), so the published gateway image cannot be
# a FROM; the same pinned OpenClaw and MemPalace versions as
# services/gateway-image/build.yaml are installed here instead, and those pins
# move together (bumps are reviewed like OpenClaw bumps).
ARG NODE_IMAGE=node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
ARG PY_IMAGE=python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64
ARG OPENCLAW_VERSION=2026.9.5
ARG MEMPALACE_VERSION=3.11.0
# Same tag the repo's own CI secrets job runs (docs: .github/workflows/ci.yml).
ARG GITLEAKS_IMAGE=ghcr.io/gitleaks/gitleaks:v8.24.3@sha256:e1b35e12a8c6fa8901f060459cfb6b2fc4c484d3afbe3b029733a3bbfab07055

# COPY --from does not expand build args, so the two images copied from by
# reference get named stages here.
FROM ${NODE_IMAGE} AS node
FROM ${GITLEAKS_IMAGE} AS gitleaks

# ---------------------------------------------------------------------------
# Stage 1: OpenClaw (pinned like the gateway image; needed by the follow-up
# archive cards, kept off the exporter's own path).
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS openclaw
ARG OPENCLAW_VERSION
ENV NPM_CONFIG_CACHE=/tmp/npm-cache \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false
RUN mkdir -p /opt/openclaw \
 && npm install -g --prefix /opt/openclaw "openclaw@${OPENCLAW_VERSION}" \
 && test -x /opt/openclaw/bin/openclaw \
 && rm -rf /tmp/npm-cache

# ---------------------------------------------------------------------------
# Stage 2: MemPalace venv. Same python as the runtime stage (3.12, not the
# gateway image's 3.11) so the venv's symlinks and C extensions match.
# ---------------------------------------------------------------------------
FROM ${PY_IMAGE} AS mempalace
ARG MEMPALACE_VERSION
ENV PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1
# tokenizers 1.0.0 (2026-12-15) dropped Tokenizer.enable_truncation, which chromadb
# 1.5.9's ONNXMiniLM_L6_V2 calls, so the model check below fails. Keep 0.x
# (matching services/gateway-image/Dockerfile) until chromadb supports 1.x.
RUN python -m venv /opt/mempalace \
 && /opt/mempalace/bin/pip install --no-cache-dir "mempalace==${MEMPALACE_VERSION}" "tokenizers<1" \
 && test -x /opt/mempalace/bin/mempalace-mcp \
 && test -x /opt/mempalace/bin/mempalace
# The all-MiniLM-L6-v2 ONNX embedding model chromadb would otherwise download
# on first use is fetched here, at build time: the pod has no route to S3
# (egress proxy allowlist) and a read-only root. Same steps as the gateway
# image's mempalace stage.
RUN mkdir -p /opt/mempalace/home \
 && HOME=/opt/mempalace/home ANONYMIZED_TELEMETRY=False /opt/mempalace/bin/python -c '\
from chromadb.utils.embedding_functions import ONNXMiniLM_L6_V2; \
ef = ONNXMiniLM_L6_V2(preferred_providers=["CPUExecutionProvider"]); \
v = ef(["axle memory archive image build"]); \
assert len(v[0]) == 384, len(v[0]); print("onnx model ok", len(v[0]))' \
 && rm -f /opt/mempalace/home/.cache/chroma/onnx_models/all-MiniLM-L6-v2/onnx.tar.gz \
 && rm -rf /opt/mempalace/home/.cache/Microsoft \
 && test -f /opt/mempalace/home/.cache/chroma/onnx_models/all-MiniLM-L6-v2/onnx/model.onnx \
 && find /opt/mempalace -name __pycache__ -type d -prune -exec rm -rf {} + \
 && chmod -R a-w,a+rX /opt/mempalace

# ---------------------------------------------------------------------------
# Stage 3: the exporter package in its own venv.
# ---------------------------------------------------------------------------
FROM ${PY_IMAGE} AS service
ENV PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1
COPY services/memory-archive/requirements.txt /tmp/pkg/requirements.txt
COPY services/memory-archive/pyproject.toml /tmp/pkg/pyproject.toml
COPY services/memory-archive/memory_archive /tmp/pkg/memory_archive
RUN python -m venv /opt/py \
 && /opt/py/bin/pip install -r /tmp/pkg/requirements.txt \
 && /opt/py/bin/pip install --no-deps /tmp/pkg \
 && test -x /opt/py/bin/memory-archive \
 && find /opt/py -name __pycache__ -type d -prune -exec rm -rf {} + \
 && chmod -R a-w,a+rX /opt/py

# ---------------------------------------------------------------------------
# Stage 4: runtime. python:3.12-slim-bookworm carries Python 3.12; Node 24 is
# merged in from the node image (its /usr/local holds node/npm, no overlap with
# the python tree) for the OpenClaw install above.
# ---------------------------------------------------------------------------
FROM ${PY_IMAGE} AS runtime
ARG NODE_IMAGE
ARG GITLEAKS_IMAGE
ARG OPENCLAW_VERSION
ARG MEMPALACE_VERSION

LABEL org.opencontainers.image.title="axle-memory-archive" \
      org.opencontainers.image.description="Axle memory archive: read-only chat exporters writing redacted Pi-format convo JSONL" \
      org.opencontainers.image.source="https://github.com/brightwire-ai/axle/tree/main/services/memory-archive" \
      dev.axle.openclaw.version="${OPENCLAW_VERSION}" \
      dev.axle.mempalace.version="${MEMPALACE_VERSION}" \
      org.opencontainers.image.licenses="Apache-2.0 AND MIT"

# tini: PID 1 signal handling. ca-certificates: the Postgres DSN may require
# sslmode. libgomp1: onnxruntime (MemPalace embeddings) links OpenMP.
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini ca-certificates libgomp1 \
 && rm -rf /var/lib/apt/lists/*

COPY --from=node /usr/local /usr/local
COPY --from=openclaw /opt/openclaw /opt/openclaw
COPY --from=mempalace /opt/mempalace /opt/mempalace
COPY --from=service /opt/py /opt/py
# gitleaks is a static Go binary in the publisher's image.
COPY --from=gitleaks /usr/bin/gitleaks /usr/local/bin/gitleaks

# The redaction pass and its gitleaks rules run from the image, not from a
# checkout: the exporter scans the run directory before anything is committed.
COPY tools/migrate/lib/redact.py tools/migrate/lib/gitleaks-sweep.toml /opt/memory-archive/

RUN ln -s /opt/openclaw/bin/openclaw /usr/local/bin/openclaw \
 && ln -s /opt/mempalace/bin/mempalace /usr/local/bin/mempalace \
 && ln -s /opt/mempalace/bin/mempalace-mcp /usr/local/bin/mempalace-mcp \
 && chmod 0755 /usr/local/bin/gitleaks \
 && chmod -R a-w,a+rX /opt/memory-archive /opt/openclaw \
 && gitleaks version \
 && openclaw --version \
 && /opt/py/bin/python /opt/memory-archive/redact.py </dev/null \
 && /opt/py/bin/memory-archive --help >/dev/null \
 && mkdir -p /home/node \
 && chown -R 1000:1000 /home/node \
 && chmod 0750 /home/node

# Read-only friendly layout: the CronJob mounts the staging volume and /tmp.
USER 1000:1000
WORKDIR /home/node
ENV HOME=/home/node \
    TMPDIR=/tmp

# docker run <image> hub-chat export --dsn-env MM_DSN --out DIR_OR_GS_PREFIX ...
ENTRYPOINT ["/usr/bin/tini", "-s", "--", "/opt/py/bin/memory-archive"]
CMD ["--help"]
