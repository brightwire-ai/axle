# Axle coding runner (PRD 9.3). Node 24 + git + gh, non-root, read-only root
# filesystem friendly. No credentials, no tenant material, no cluster access:
# the GitHub token arrives at runtime in the Control API claim and lives only
# in process memory.
#
# Build context: services/runner (paths below are relative to it).
# F5: the base is the digest below, the node 24 bookworm-slim index as of 2026-12-29.
# A tag does not admit the image. Keep build.yaml and cloudbuild.yaml on this digest.
ARG NODE_IMAGE=node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202

# ---- tools: fetch and verify the pinned gh and biome releases (the only build-time
#      downloads besides apt and the npm CLIs below). The runtime stage never has curl.
FROM ${NODE_IMAGE} AS tools
ARG GH_VERSION=2.76.2
# sha256 of gh_${GH_VERSION}_linux_amd64.tar.gz from the release's gh_${GH_VERSION}_checksums.txt.
ARG GH_SHA256=62544b0f3759bbf1155c0ac3d75838b5fe23d66dfb75cf8368f84fff8f82b93e
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/* \
 && curl -fsSL --proto '=https' --tlsv1.2 -o /tmp/gh.tgz \
      "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_amd64.tar.gz" \
 && echo "${GH_SHA256}  /tmp/gh.tgz" | sha256sum -c - \
 && tar -xzf /tmp/gh.tgz -C /tmp "gh_${GH_VERSION}_linux_amd64/bin/gh" \
 && install -m 0755 -D "/tmp/gh_${GH_VERSION}_linux_amd64/bin/gh" /out/usr/local/bin/gh \
 && /out/usr/local/bin/gh --version | grep -F "gh version ${GH_VERSION}" \
 && rm -rf /tmp/gh.tgz "/tmp/gh_${GH_VERSION}_linux_amd64"
# biome, for the runner's format step (SF plan units HS08 and S015). Keep BIOME_VERSION equal to
# the pin in ci/lint-versions.env: the runner skips formatting when the two differ.
ARG BIOME_VERSION=2.6.9
# sha256 of biome-linux-x64 from the @biomejs/biome@${BIOME_VERSION} release. It matches the
# binary in the npm package @biomejs/cli-linux-x64@${BIOME_VERSION}.
ARG BIOME_SHA256=5409e32eb17b47e0d1d9bbf213b749eba1f9c35d8b18fbd2ee55971157918a57
RUN curl -fsSL --proto '=https' --tlsv1.2 -o /tmp/biome \
      "https://github.com/biomejs/biome/releases/download/@biomejs/biome@${BIOME_VERSION}/biome-linux-x64" \
 && echo "${BIOME_SHA256}  /tmp/biome" | sha256sum -c - \
 && install -m 0755 -D /tmp/biome /out/usr/local/bin/biome \
 && /out/usr/local/bin/biome --version | grep -F "${BIOME_VERSION}" \
 && rm -f /tmp/biome

# ---- runtime
FROM ${NODE_IMAGE} AS runtime
LABEL org.opencontainers.image.title="axle-runner" \
      org.opencontainers.image.description="Axle coding runner: node 24 + git + gh + biome, opens PRs from Control API runner jobs" \
      org.opencontainers.image.source="https://github.com/brightwire-ai/axle/tree/main/services/runner" \
      org.opencontainers.image.licenses="Apache-2.0 AND MIT"
# --no-install-recommends keeps openssh-client (a git Recommends) out: the
# runner speaks HTTPS to GitHub only.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git tini \
 && rm -rf /var/lib/apt/lists/* \
 && test ! -e /usr/bin/ssh
COPY --from=tools /out/usr/local/bin/gh /usr/local/bin/gh
COPY --from=tools /out/usr/local/bin/biome /usr/local/bin/biome
# Coder CLI for `llm` runner tasks. The default public image ships OpenClaw (MIT) only;
# CODER_NPM_PACKAGE is an optional empty-by-default build arg for private downstream bridges
# and is never set in the default published artifact. The runtime stage has no npm cache.
ARG CODER_NPM_PACKAGE=""
ARG OPENCLAW_NPM_PACKAGE=openclaw@2026.9.5
RUN npm install -g --no-audit --no-fund "${OPENCLAW_NPM_PACKAGE}" ${CODER_NPM_PACKAGE:+"${CODER_NPM_PACKAGE}"} \
 && command -v openclaw >/dev/null \
 && openclaw --version \
 && if [ -n "${CODER_NPM_PACKAGE}" ]; then command -v claude >/dev/null; fi \
 && npm cache clean --force && rm -rf /root/.npm /tmp/*
WORKDIR /app
COPY package.json ./
COPY src ./src
RUN chown -R root:root /app && chmod -R a-w /app \
 && mkdir -p /work && chown 1000:1000 /work
USER 1000:1000
# /work and /tmp are emptyDir volumes in the Job; the image only provides the mount points.
WORKDIR /work
ENV HOME=/tmp NODE_ENV=production GIT_TERMINAL_PROMPT=0 NPM_CONFIG_UPDATE_NOTIFIER=false
ENTRYPOINT ["/usr/bin/tini", "-s", "--"]
CMD ["node", "/app/src/runner.mjs"]
