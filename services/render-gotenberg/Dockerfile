# Mirror of upstream Gotenberg 9.18.0-chromium (no LibreOffice), the same digest the in-cluster
# chart pins. build-images publishes it as render-gotenberg so Cloud Run pulls from Artifact
# Registry rather than Docker Hub. The digest of the published image is not this digest: the
# pipeline adds labels. Cloud Run must use the published digest.
FROM docker.io/gotenberg/gotenberg@sha256:3fb9057a3d7ffb54cfdaa61ae8f8e822fe70feabdb5ae8d85b5df7e463a4dddb
LABEL org.opencontainers.image.licenses="MIT"
