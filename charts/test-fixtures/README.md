# Chart test fixtures

These files keep the chart test suites off the network. Chart tests read them
directly. They are not installed by the charts.

## Argo CD CRDs

`argocd/v3.6.7/` holds the Argo CD CustomResourceDefinitions pinned by
`charts/axle-argocd-bootstrap/tests/test_spoke_appprojects.sh`:

- `application-crd.yaml`
- `applicationset-crd.yaml`
- `appproject-crd.yaml`

The pin matches the Argo CD version that test already used (`v3.6.7`). Refresh
only when that test's pin changes.

## kubeconform schemas

`kubeconform/kubernetes/v1.31.0-standalone-strict/` is the Kubernetes JSON
schema subset for the version chart tests pass to kubeconform (`1.31.0`,
`-strict`). `kubeconform/crd-catalog/` is the CRD schema subset those tests
need when a render includes External Secrets, Gateway API, or other CRDs that
were previously validated.

Chart tests call `kubeconform_validate` in `charts/tests/kubeconform.sh`. That
helper points `-schema-location` at these local copies only. There is no
remote fallback. Pass `-schema-location crd-catalog` when a test previously
used the CRDs-catalog URL. `-strict` and `-ignore-missing-schemas` stay as
each test already set them.

Before kubeconform runs, `charts/tests/kubeconform_schema_guard.py` fails if a
rendered kind has no vendored schema. A CRD may still be skipped only when it
is listed in `kubeconform/missing-schema-allowlist.txt`. That allowlist is
only for CRDs that already had no schema on the path a test used.

## Refresh

`charts/tests/refresh-kubeconform-fixtures.sh` downloads the pinned files.
Update these together when a pin changes:

- `ARGOCD_TAG` in the refresh script, currently `v3.6.7`
- `crd_tag` in `charts/axle-argocd-bootstrap/tests/test_spoke_appprojects.sh`
- the directory name `charts/test-fixtures/argocd/v3.6.7/`
- `K8S_VERSION` in the refresh script, currently `1.31.0`
- `-kubernetes-version 1.31.0` in the chart tests
- the directory name `charts/test-fixtures/kubeconform/kubernetes/v1.31.0-standalone-strict/`

```
bash charts/tests/refresh-kubeconform-fixtures.sh
```

If a new kind needs a schema, add its filename to the lists in the refresh
script, run the script, and commit the new files. If a CRD previously had no
schema and should stay skipped, add it to the allowlist instead.
