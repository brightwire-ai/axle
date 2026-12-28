# site: content build instead of a schema migration

The site module owns no database. Its "migration" step is the site build: the
Sync hooks `module-site-build-dev` and `module-site-build-prod` (wave -1,
`services/site-builder`) render the tenant's published `site/` overlay
(`gs://<docs bucket>/website/src/main/` for dev, `website/src/release/<tag>/` for
prod, both written by the content repo CI) with the platform Astro kit into
`website/dev/` and `website/prod/`, each with a `.manifest.json` recording the source
hash, target and release. The Deployments' init containers wait for that manifest and
mirror the tree; the refresher sidecars swap in new generations. Deployments
`site-build-dev` / `site-build-prod` stat the publish marker (`website/src/main/.published`,
`website/release.published`) and rebuild when its generation changes; a full check
on `site.build.fullCheckSeconds` (default 15 minutes) is the backstop. Set
`site.build.watchSeconds` to 0 to keep the CronJobs instead. Before the first `site-publish`, the prod builder
publishes a noindex placeholder so the pod is healthy.

Reversibility: the built trees are a derived cache (`data-contract.yaml` class
`derived-cache`). A bad build never replaces the served tree: the sync refuses a
generation without `index.html`, and the previous chart version rebuilds from the same
sources. Rollback of a publish is a new `site-publish` for the previous sha (re-tag).
Nothing here needs a backup; the sources live in the content repository and the bucket
(versioned by Terraform).

Versioning: the build toolchain is the `site-builder` image digest pinned in
`chart/values.yaml` (`builder.image`), recorded in `module.yaml` `spec.images`.
