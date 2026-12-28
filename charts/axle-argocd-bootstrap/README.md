# axle-argocd-bootstrap

Argo CD objects for one Axle hub installation:

| Object | Purpose |
|---|---|
| `AppProject/axle-hub` | Hub-side Applications; destinations `platform`, `hub`, `runners`, `external-secrets`, `argocd`; cluster-scoped kinds allowed |
| `AppProject/spoke-<slug>` (one per `tenants[]` entry) | Sources: the fleet repo and the chart registry only. Destination: the single namespace `spoke-<slug>`. No cluster-scoped kinds unless `tenantProject.allowNamespaceResource` grants `Namespace` |
| `Application/root` | app-of-apps watching `<fleet>/bootstrap/`; the object you apply by hand once |
| `Application/hub` | `axle-hub` chart from the OCI registry with values from `<fleet>/hub/` plus `hubApplication.extraValueFiles` (fleet-root-relative, e.g. `policies/tool-policies/default.yaml` for the governed gateway policy sets); Autopilot resource mutations ignored |
| `ApplicationSet/spokes` | Git files generator over `spokes/*/values.yaml`; one Application per spoke, `automated {prune, selfHeal}`, namespace created with the T1 labels plus `axle.dev/edge=true` (admits the spoke's HTTPRoute to the shared Gateway) |
| `HTTPRoute/argocd-server` + the edge flavour's health check (when `ui.exposeViaEdge`; GKE or AGC `HealthCheckPolicy`, none on ngf) | Argo CD UI/API at `ui.hostname` on the shared Gateway (`ui.gateway`); the `argocd` namespace must carry `axle.dev/edge=true` (axle-platform `namespaces[argocd].labelOnly: true`). Users sign in through Keycloak (`oidc.config`); the client secret is `argocd-secret` key `oidc.keycloak.clientSecret`, copied by an operator from `platform/keycloak-client-argocd` until the Control API owns it |
| `AppProject/axle-edge`, `Application/cert-manager`, `Application/alb-controller` (agc) or `Application/nginx-gateway-fabric` + `Application/gateway-api-crds` (ngf), one repository `Secret` per upstream OCI registry (azure only; plan unit A4) | Upstream edge controllers pinned in `edgeControllers.*` by chart version, with the OCI digest recorded in `digest` and the `axle.dev/chart-digest` annotation (Argo CD's Helm source cannot pin a digest; `tools/azure/verify-edge-charts.sh` compares them with the registry). cert-manager runs with the Gateway API integration and the Terraform identity `cert-manager` (`edgeControllers.certManager.clientId`), the ALB controller with `alb-controller` (`edgeControllers.albController.clientId`). The flavour follows `edge.flavor` (empty: agc). `edgeControllers.enabled: false` leaves them to the operator |
| `CronJob/argocd-registry-refresher` (+ ServiceAccount, Role, RoleBinding) | Every 30 min: Workload Identity token from the metadata server, patched into the `password` of the OCI repository Secret (`registryCredentialRefresher.secretName`). Role is get/patch on that one Secret name. Needs `registryCredentialRefresher.gsaEmail` from the fleet repo (Terraform identity `argocd-registry-refresher`, Artifact Registry reader) |

Spoke AppProjects are Helm `AppProject` manifests from `tenants`. `tenantProject.generateFromSpokes` must stay false. Argo CD v3.6.7 types an ApplicationSet template as an Application and rejects AppProject fields there (`clusterResourceWhitelist`, `namespaceResourceWhitelist`, `roles`, and the rest).

Sync waves: projects `-5`, root `-20`, edge controllers `-15` (Gateway API CRDs `-16`), hub `0`, spokes `10`. The spoke chart
orders its own resources (namespace metadata, identity, secrets, sidecar,
gateway, apps) with waves inside each Application.

## Installing Argo CD itself

Argo CD is not a dependency of this chart. Install it from the upstream chart
at the version pinned in `Chart.yaml` annotations with `argocd-values.yaml`:

- `server.insecure: true`, TLS terminates at the Gateway (Phase 3 item 4);
- Dex disabled; direct Keycloak OIDC with placeholder issuer, admin group
  `hub-admins` mapped to `role:admin`, everyone else `role:readonly`;
- `application.resourceTrackingMethod: annotation`;
- `global.networkPolicy.create: true` (chart `10.0.0+` default): restricts
  `argocd-repo-server` and `argocd-redis` ingress to Argo CD pods; override to
  `false` in `argocd-overrides.yaml` only if custom mesh/CNI policies replace it;
- exec disabled, notifications off, resources set for Autopilot.

```
helm repo add argo https://argoproj.github.io/argo-helm
helm upgrade --install argocd argo/argo-cd --version 10.20.14 \
  --namespace argocd --create-namespace \
  -f argocd-values.yaml -f <fleet>/bootstrap/values/argocd-overrides.yaml
```

Upgrading from `8.x` (`v3.1.0`): chart `10.20.14` (`v3.6.7`) ships CRDs in
`templates/crds/` with `ServerSideApply=true` (if applying CRDs out of band,
use `kubectl apply --server-side --force-conflicts`, as
`applicationsets.argoproj.io` exceeds 262 KiB), creates a headless
`argocd-application-controller` Service (`10.13.0+`), drops `helm.sh/chart`
from pod template labels (one-time pod roll, `10.17.0+`), and updates bundled
Redis to `8.6.4-alpine` (ephemeral cache).

Repository credentials (GitHub App for the fleet repo, token for the OCI
registry) are Secrets labelled `argocd.argoproj.io/secret-type=repository`
created out of band. The registry token is then kept fresh by the
`registryCredentialRefresher` CronJob; run it once by hand after bootstrap
(`kubectl -n argocd create job --from=cronjob/argocd-registry-refresher
refresh-now`). No values file in either repo holds a credential.

## Bootstrap order

See `docs/runbooks/argocd-bootstrap.md`. In short: install Argo CD, create the
repo secrets, render only `templates/application-root.yaml` from this chart
with the fleet's values and apply it. Argo then pulls `bootstrap/` from the
fleet repo, which installs `axle-platform` (policies) and this chart (projects,
hub, spokes). The `root` Application rendered here has the same name and
namespace as the one applied by hand, so the chart adopts it.

## Why a files generator

The task calls for a directory generator over `spokes/*`. A files generator on
`spokes/*/values.yaml` yields the same one-Application-per-directory result and
additionally exposes the spoke's `profile` and an optional `chartVersion`,
which the template writes into `managedNamespaceMetadata` labels and the chart
pin. That lets the ApplicationSet create the namespace with the full T1 label
set, so tenant projects need no cluster-scoped whitelist at all. Set
`tenantProject.allowNamespaceResource: true` if the spoke chart must own the
Namespace object instead.

## Tests

`tests/run.sh` (needs helm; prints `SKIP` otherwise; `tests/test_static.sh`
always runs).
