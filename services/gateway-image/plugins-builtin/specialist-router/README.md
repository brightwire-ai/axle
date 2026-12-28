# Placeholder: specialist-router plugin

The `specialist-router` plugin source belongs in `axle/plugins/specialist-router`
and is staged into this directory at image build time by
`services/gateway-image/build.yaml` and `services/gateway-image/cloudbuild.yaml`.

The chart loads it from `/axle/plugins-builtin/specialist-router` only when
`gateway.specialistRouter.enabled` is true (default off).
