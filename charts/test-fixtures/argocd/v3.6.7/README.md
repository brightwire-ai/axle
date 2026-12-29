# Argo CD CRDs v3.6.7

Pinned CustomResourceDefinitions for `charts/axle-argocd-bootstrap` chart tests.

When the pin changes, update all of these together, then refresh:

- `crd_tag` in `charts/axle-argocd-bootstrap/tests/test_spoke_appprojects.sh`
- `ARGOCD_TAG` in `charts/tests/refresh-kubeconform-fixtures.sh`
- this directory name

```
bash charts/tests/refresh-kubeconform-fixtures.sh
```

See `charts/test-fixtures/README.md`.
