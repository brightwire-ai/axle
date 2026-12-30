# Placeholder: office-document-accept plugin

The `office-document-accept` plugin source belongs in
`plugins/office-document-accept` and is staged into this directory at image
build time by `services/gateway-image/build.yaml` and
`services/gateway-image/cloudbuild.yaml`.

The spoke chart loads it from `/axle/plugins-builtin/office-document-accept`
whenever `pack.plugins` includes `office-documents`, inheriting `allowedAgents`
from `pack.pluginConfig.office-documents` and targeting the sidecar's loopback
`/mcp/sharepoint` proxy.
