# Placeholder: artifact-outbox plugin

The artifact-outbox plugin source belongs in `axle/plugins/artifact-outbox` and is staged
into this directory by the `stage-plugins` step in `cloudbuild.yaml` and
`build.yaml`. Nothing is committed here except this note. The Dockerfile fails
the build if `dist/index.js` is absent so an unstaged image cannot advertise
the plugin path.

The chart loads it from `/axle/plugins-builtin/artifact-outbox` on every spoke.
