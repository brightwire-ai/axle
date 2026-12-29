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
only when that test's pin changes:

```
bash charts/tests/refresh-kubeconform-fixtures.sh
```

The refresh script downloads the three CRD files from
`argoproj/argo-cd` at the tag above.

## kubeconform schemas

`kubeconform/kubernetes/v1.31.0-standalone-strict/` is the Kubernetes JSON
schema subset for the version chart tests pass to kubeconform (`1.31.0`,
`-strict`). `kubeconform/crd-catalog/` is the CRD schema subset those tests
need when a render includes External Secrets, Gateway API, or other CRDs.

Chart tests call `kubeconform_validate` in `charts/tests/kubeconform.sh`. That
helper points `-schema-location` at these local copies first. Pass
`-schema-location crd-catalog` when a test previously used the CRDs-catalog
URL. A remaining download is retried with backoff. `-strict` and
`-ignore-missing-schemas` stay as each test already set them.

Refresh the schema subset with the same script when the kubeconform
Kubernetes version changes, or when a chart starts rendering a kind whose
schema is not in this directory:

```
bash charts/tests/refresh-kubeconform-fixtures.sh
```

If a new kind needs a schema, add its filename to the lists in the refresh
script, run the script, and commit the new files.
