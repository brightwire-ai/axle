# axle-platform

Cluster-scoped policy for an Axle hub cluster. Installed once per cluster by
Argo CD from the fleet repo (`bootstrap/axle-platform.yaml`), before any spoke.

The chart knows no tenants. Every selector is label-based: a tenant namespace
is any namespace carrying `axle.dev/tenant`, and the slug used in policy is
read from that label on the namespace object (`namespaceObject.metadata.labels`),
never from the object being admitted.

## What it renders

### Admission (ValidatingAdmissionPolicy + Binding, action `Deny`)

| Policy | Rule | PRD |
|---|---|---|
| `<prefix>-image-digest-pinned` | Every container, init container and ephemeral container image matches `@sha256:<64 hex>$`; `:latest` and `REPLACE_TAG` are called out by name; with `admission.imageDigest.allowedRegistries` set (host[/path] prefixes), the image must also come from one of them | Plan 3.4; A6 allowlist |
| `<prefix>-no-sa-token-automount` | `spec.automountServiceAccountToken: false` on every pod. A projected `serviceAccountToken` volume is allowed only when the pod is annotated `axle.dev/needs-k8s-api: "true"`, runs as the `sidecar` ServiceAccount, and only the `sidecar` container mounts it | T3 |
| `<prefix>-no-sensitive-write-roles` | A Role granting `create/update/patch/delete/deletecollection/*` on `secrets`, `deployments` or `externalsecrets` must be named `sidecar` | 3.4, ADR-002 |
| `<prefix>-rolebinding-subjects` | The `sidecar` Role may bind only `ServiceAccount/sidecar` of the same namespace; RoleBindings may reference ClusterRoles only from `allowedClusterRoles` (default `view`); no cross-namespace ServiceAccount subjects | 3.4 |
| `<prefix>-externalsecret-prefix` | `spec.data[].remoteRef.key`, `dataFrom[].extract.key` start with `tenant--<slug>--` or `platform--<slug>--`; `dataFrom[].find` must use `name.regexp` anchored `^<prefix>`; `ClusterSecretStore` refs are rejected | T5 |
| `<prefix>-resource-limits` | Every container and init container sets `resources.limits.cpu` and `.memory` | 3.4 |
| `<prefix>-no-host-access` | No `hostPath`, `privileged`, `allowPrivilegeEscalation`, `hostNetwork`, `hostPID`, `hostIPC` (Autopilot blocks these too; kept for portability) | 3.4 |
| `<prefix>-tenant-namespace-labels` | A namespace named `spoke-*` or labelled `axle.dev/tenant` must carry `axle.dev/tenant=<slug>` with name `spoke-<slug>`, `axle.dev/profile` in `{lite,standard,regulated}`, and `axle.dev/managed-by=argo` | T1 |

Workload policies match bare Pods and the pod templates of Deployments,
StatefulSets, DaemonSets, ReplicaSets, Jobs and CronJobs so the rejection is
returned to whoever applied the Deployment (Argo CD), with a readable message.

Admission cannot dereference a RoleBinding's `roleRef`, which is why (c) is
split into a Role rule and a RoleBinding rule that meet on the Role name.

All bindings select namespaces where `axle.dev/tenant` exists. GKE Autopilot
mutates the selector to also exclude `kube-system`; that is expected. The
namespace-labels binding has no selector on purpose: it must see a namespace
that is missing its label.

### Platform namespace network baseline

Default-deny ingress and egress on `platform`, then explicit allows:

- egress: kube-dns, same namespace, internet on `:443` excluding RFC1918 /
  link-local / CGNAT, plus `extraCidrs` (Cloud SQL private IP from Terraform
  output `sql_private_ip`) and `toTenantNamespaces` for MCP servers that call
  back into a tenant's application;
- ingress per service from `platformNetwork.services`: governed-gateway,
  llm-proxy and control-api from any tenant namespace and from `hub`;
  `mcp-*` (pods labelled `axle.dev/component=mcp-server`) only from the
  governed gateway; egress-proxy from tenant namespaces.

Tenant-namespace baselines are rendered by the spoke chart, including the
load-balancer proxy / health-check ranges that must reach a tenant's gateway
pod (`edge.healthCheckCidrs` in the spoke values, set from the fleet repo).
A platform service exposed on the edge lists the same ranges under
`from: [{cidrs: [...]}]`.

### External Secrets namespace network (opt-in)

`externalSecretsNetwork.enabled: true` (default `false`) renders default-deny
ingress and egress in the `external-secrets` namespace, then explicit allows
for DNS, the Kubernetes API server (`apiServerCidrs`, required when enabled),
cloud secret-store HTTPS (public `:443` excluding private ranges, plus
`secretStoreCidrs` for private endpoints such as Azure Key Vault), same-namespace
traffic among the controller, webhook, and cert-controller, and webhook
admission on `webhookPort` (default `10250`) from the API server CIDRs. On GCP
the controller also reaches the Workload Identity metadata server. Existing
renders stay unchanged while the flag is off.

Enable on a testbed before any other fleet:

1. Set `externalSecretsNetwork.enabled: true` and the cluster
   `apiServerCidrs` (and `secretStoreCidrs` when the vault uses a private
   endpoint).
2. Confirm every ExternalSecret stays Ready and continues to refresh.
3. Confirm webhook admission still accepts ExternalSecret and SecretStore
   objects.
4. Leave the flag off on fleets that have not completed that check.

### Shared edge (Gateway API)

`edge.enabled: true` renders `Gateway/<edge.name>` in `edge.namespace`
(`gke-l7-global-external-managed`), pinned to the reserved global address
(`edge.addressName`, `spec.addresses NamedAddress`) and terminating TLS with a
Google Certificate Manager map (`edge.certMapName`, annotation
`networking.gke.io/certmap`; both are Terraform outputs of
`terraform/gcp/modules/edge`). Listeners:

- `https` :443 admits HTTPRoutes from namespaces labelled
  `edge.routeNamespaceLabel` (`axle.dev/edge=true`). `platform` and `hub` get
  the label from `namespaces[]`; tenant namespaces get it from the
  ApplicationSet's `managedNamespaceMetadata` (axle-argocd-bootstrap). The
  spoke chart's HTTPRoute references `axle-edge/https` by `sectionName`.
- `http` :80 admits routes from `platform` only; the chart renders one
  HTTPRoute with a `RequestRedirect` to https (301).

On azure (`edge.flavor` `agc` or `ngf`, plan unit A4) the same Gateway is
class `azure-alb-external` (annotation `alb.networking.azure.io/alb-id`,
address `alb.networking.azure.io/alb-frontend`) or `nginx` (Service
annotations under `spec.infrastructure`), with one HTTPS listener per hostname
(`edge.domain`, `*.<domain>` named `https`, `*.<slug>.<domain>` per
`edge.tenantSlugs` entry, `edge.externalHostnames`, `edge.siteCustomDomains`),
each terminating TLS with a Secret that cert-manager issues
(`cert-manager.io/cluster-issuer` on the Gateway). The chart also renders the
`ClusterIssuer` (`edge.certManager`: Let's Encrypt, DNS-01 in the zone with
Azure DNS and workload identity, HTTP-01 elsewhere) and NetworkPolicies for the
ACME solver pods and, on ngf, the nginx data plane that NGF runs in this
namespace. Values and limits: `docs/runbooks/azure-foundation.md` ("Edge on
AKS").

Split-horizon DNS (plan unit A9, azure only): `edge.splitHorizon.hosts`
(`[{name: auth.<domain>, target: keycloak-http.platform.svc.cluster.local}]`)
renders key `axle-split-horizon.override` of `kube-system/coredns-custom`, one
exact CoreDNS rewrite per entry, so every pod resolves that public name to the
in-cluster Service while browsers keep using the edge. Keycloak serves a
certificate for its public name on that Service (axle-hub `keycloak.tls`), so
OIDC clients keep their public issuer URL. Restart CoreDNS after a change
(`docs/runbooks/azure-foundation.md`, "Keycloak on AKS").

### Namespaces

`platform`, `hub`, `runners`, `external-secrets` are created with
`axle.dev/managed-by=argo` and Pod Security baseline labels; `platform` and
`hub` also carry `axle.dev/edge=true` so their HTTPRoutes may attach to the
shared Gateway. `argocd` is listed
with `create: false` because Argo CD manages its own namespace; flip it in the
fleet values if you want this chart to own it. The `external-secrets`
namespace can take an opt-in default-deny NetworkPolicy baseline
(`externalSecretsNetwork`, default off).

### Publish runner (opt-in, Azure VNet-attached content publishing)

`publishRunner.enabled: true` (default `false`) renders isolated `arc-systems`
and `arc-runners` namespaces (the runner namespace enforces Pod Security
`restricted`) plus default-deny NetworkPolicies that allow ephemeral GitHub
Actions publish pods to reach only DNS, the explicit Azure Blob Private Endpoint
CIDRs (`publishRunner.network.storagePrivateEndpointCidrs` on TCP 443), and
public internet 443 excluding IMDS (`169.254.0.0/16`) and RFC1918 ranges
(`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`). The chart
fails closed when `publishRunner.network.apiServerCidrs` is empty, namespaces
collide or use the tenant prefix, or IMDS / `10.0.0.0/8` are omitted from
`internetExceptCidrs`. See `docs/runbooks/azure-publish-runner.md`.

### PriorityClasses

`priorityClasses.enabled: true` (default) renders cluster-scoped
`scheduling.k8s.io/v1` `PriorityClass` objects in sync-wave `-10`. By default
it ships `<prefix>-gateway` (`axle-gateway`, value `100000`,
`preemptionPolicy: PreemptLowerPriority`, `globalDefault: false`), which sits
above default priority (`0`) and well below Kubernetes `system-cluster-critical`
(`2000000000`) and `system-node-critical` (`2000001000`). This allows
kube-scheduler to preempt lower-priority workloads (such as Pulse or build jobs)
during a cold start or node replacement on tight worker pools so agent gateway
pods do not remain `Pending`, while never preempting system pods.

**Safe adoption order:** sync `axle-platform` first so `PriorityClass/axle-gateway`
exists on the cluster, then set `gateway.priorityClassName: axle-gateway` in
fleet values (`hub/agents-values.yaml`, `spokes/<slug>/values.yaml`). Kubernetes
rejects Pod creation if a referenced `PriorityClass` does not yet exist.

## Values the fleet repo is expected to set

```yaml
platformNetwork:
  egress:
    extraCidrs:
      - cidr: <sql_private_ip>/32
        ports: [5432, 3307]
```

Everything else has a working default. See `values.yaml` for the full contract.

## Tests

```
tests/run.sh            # runs every tests/test_*.sh
HELM=/path/to/helm tests/run.sh
```

Tests that need `helm` print `SKIP` with the reason when it is not on PATH.
`tests/test_static.sh` runs without helm: layering-law grep and template
brace balance.

## Notes for operators

- Set `admission.validationActions: [Audit, Warn]` on a fleet override to dry
  run a new policy version before switching back to `[Deny]`.
- `admission.failurePolicy: Ignore` is for diagnosing an apiserver-side CEL
  compile error only; the default is `Fail`.
- The chart targets Kubernetes >= 1.30 (VAP GA).
