# Placeholder: office-pptx-duplicate plugin

The `office-pptx-duplicate` plugin source belongs in
`plugins/office-pptx-duplicate` and is staged into this directory at image
build time by `services/gateway-image/build.yaml` and
`services/gateway-image/cloudbuild.yaml`.

The spoke chart loads it from `/axle/plugins-builtin/office-pptx-duplicate`
whenever `pack.plugins` includes `office-documents`, inheriting `allowedAgents`
from `pack.pluginConfig.office-documents`. The tool stages a PPTX from this
conversation's inbound media or an artifact handle and returns a new handle.
