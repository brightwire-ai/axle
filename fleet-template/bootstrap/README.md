# bootstrap/

Argo CD Applications the `root` Application syncs (app of apps, axle `charts/axle-argocd-bootstrap`). Each file is
one Application; its `sources` block is generated from the release pins (`versions.yaml`), so a release is adopted
by the pins PR of `.github/workflows/adopt-release.yml`, never by hand. `values/` holds the value files the
Applications read through the `$fleet` source.

Sync waves: `axle-argocd-bootstrap` (-20: projects, edge controllers and the Gateway API CRDs first), `axle-platform`
(0), `external-secrets` (1), `hub` (2, rendered by the bootstrap chart), `keycloak`, `llm-proxy` and
`hub-sidecar-egress` (3), `hub-agents`, `hub-boards` and `hub-chat` (5, `hub-chat` is opt-in; see
`docs/runbooks/hub-chat.md`), spokes (10) and modules (20).
