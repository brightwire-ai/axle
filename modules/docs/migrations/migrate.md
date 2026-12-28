# docs: content build instead of a schema migration

The docs module owns no database. Its "migration" step is the site build: the
Sync hook `module-docs-build` (wave -1, `modules/docs/image` `docs-builder`)
renders the tenant's published documents (`gs://<docs bucket>/documents/`,
written by the content repo CI) into `gs://<docs bucket>/site/` with a
`.manifest.json` recording the source hash. The Deployment's init container
waits for that manifest and mirrors the tree; the refresher sidecar swaps in
new generations, and the `docs-build` CronJob rebuilds when documents change
(no-op otherwise). `public.enabled` does the same for `documents-public/` ->
`site-public/`.

Reversibility: the built site is a derived cache (`data-contract.yaml`
class `derived-cache`). A bad build never replaces the served tree: the sync
refuses a generation without `index.html`, and the previous chart version
rebuilds from the same documents. Nothing here needs a backup; the documents
live in the content repository and the bucket (versioned by Terraform).

Versioning: the build toolchain is the `docs-builder` image digest pinned in
`chart/values.yaml` (`builder.image`), recorded in `module.yaml` `spec.images`.
