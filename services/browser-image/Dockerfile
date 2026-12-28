# Axle gateway browser: headless Chromium that the gateway's OpenClaw browser tool
# drives over CDP on 127.0.0.1 (a container in the gateway pod, charts/axle-spoke
# gateway.browser). Debian's chromium package (security-updated through
# debian-security) on the same bookworm base as the gateway image; fonts so page
# screenshots render real text. No tenant material, no credentials.
#
# Build context is this directory.
ARG DEBIAN_IMAGE=debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c

FROM ${DEBIAN_IMAGE}
LABEL org.opencontainers.image.title="axle-browser" \
      org.opencontainers.image.description="Headless Chromium for the Axle gateway browser tool" \
      org.opencontainers.image.source="https://github.com/brightwire-ai/axle/tree/main/services/browser-image" \
      org.opencontainers.image.licenses="Apache-2.0"

# chromium: the browser. fonts-*: Latin/Greek/Cyrillic (Liberation = metric-compatible
# Arial/Times/Courier, DejaVu), Noto core + colour emoji so common sites render without
# tofu. tini: PID 1 reaps Chromium's zygote/renderer children.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      chromium ca-certificates tini \
      fonts-liberation2 fonts-dejavu-core fonts-noto-core fonts-noto-color-emoji \
 && rm -rf /var/lib/apt/lists/* \
 && chromium --version

COPY entrypoint.sh /usr/local/bin/axle-browser
RUN chmod 0755 /usr/local/bin/axle-browser

# Read-only root: the only writable paths at runtime are /tmp (profile, crash dumps)
# and /dev/shm, both emptyDirs in the pod.
USER 1000:1000
WORKDIR /tmp
ENV HOME=/tmp \
    XDG_CONFIG_HOME=/tmp/.config \
    XDG_CACHE_HOME=/tmp/.cache

EXPOSE 9222
ENTRYPOINT ["/usr/bin/tini", "-s", "--", "/usr/local/bin/axle-browser"]
