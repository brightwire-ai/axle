# module-tools

Hook image for Axle modules (`modules/<name>/chart` PreSync backup, restore and
PostSync verify Jobs). Alpine 3.22 with `pg_dump`/`psql` (PostgreSQL 16 client),
`curl`, `jq`, `bash`, `gzip`. Runs as uid 1000 with a read-only root filesystem;
`/tmp` is the only writable path the scripts use.

The scripts themselves ship inside each module package (`migrations/`, `verify/`,
copied into `chart/files/`), not in this image, so a module release never needs
an image rebuild for a script change. Identity comes from the module's
Kubernetes ServiceAccount (`module-<name>`, Workload Identity to the tenant GSA)
through the GKE metadata server; the image holds no credential.

Build: `services/module-tools/cloudbuild.yaml` (digest-pinned base, cosign
signed with the platform KMS key). The fleet pins the digest under
`tools.image` in each module's values.
