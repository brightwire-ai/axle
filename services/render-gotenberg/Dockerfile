# Mirror of upstream Gotenberg 8.39.0-chromium (no LibreOffice), the same digest the in-cluster
# chart pins. build-images publishes it as render-gotenberg so Cloud Run pulls from Artifact
# Registry rather than Docker Hub. The digest of the published image is not this digest: the
# pipeline adds labels. Cloud Run must use the published digest.
FROM docker.io/gotenberg/gotenberg@sha256:558943677cf9092df83ff654c2645856dcb9ddf777f359243789688e74f3bcdd
LABEL org.opencontainers.image.licenses="MIT"
