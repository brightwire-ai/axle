# Placeholder: office-word-review plugin

The `office-word-review` plugin source belongs in
`plugins/office-word-review` and is staged into this directory at image
build time by `services/gateway-image/build.yaml` and
`services/gateway-image/cloudbuild.yaml`.

The spoke chart loads it from `/axle/plugins-builtin/office-word-review`
whenever `pack.plugins` includes `office-documents`, inheriting `allowedAgents`
from `pack.pluginConfig.office-documents` and targeting the sidecar's loopback
`/mcp/sharepoint` proxy.
