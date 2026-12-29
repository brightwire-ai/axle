# Hub render service

Phase 1 of the [fleet rendering PRD](../prd/fleet-rendering-prd.md): one shared renderer for Mermaid -> SVG/PNG
(with geometry checks and a preview the agent looks at) and self-contained HTML -> PDF (with page previews).
Hub personas and the hub-admin reach it through the Axle MCP tools `diagram_render` and `html_render`.
Spoke agents (phase 2), Akaunting (phase 4) and the website CI check (phase 5) are not wired yet.

**Supported deployment: Cloud Run, scale to zero** (Casey, 2026-10-28). An always-on GKE Autopilot pod
was about USD 20 a month before anyone rendered. Cloud Run with minimum instances 0 bills only while a
request is in flight, and the first request after idle pays a cold start. The in-cluster chart
(`render.enabled`) still works and stays **off**; it is the fallback if Cloud Run is the wrong shape.

Code: `services/render` (render-api), `services/render-gotenberg` (the Gotenberg image Cloud Run pulls),
`services/control-api/src/renderservice.js`, `services/mcp-axle/src/edge.js`,
`terraform/gcp/modules/cloudrun-render`, `charts/axle-hub` `render.cloudRun` and `render.enabled`.

Nothing in this repository applies GCP or flips a live fleet value. The steps below are the rollout.

## Shape

One Cloud Run service, two containers, one URL. Gotenberg is not its own service: render-api is the only
container with a port, and Gotenberg binds `127.0.0.1:3000`, the same way it does in the pod. A second
service would either expose Gotenberg or add a second cold start and a second IAM binding.

```mermaid
flowchart LR
  agent[Hub persona or hub-admin] -->|diagram_render / html_render| mcp[mcp-axle]
  mcp -->|POST /api/tenants/slug/render/...| cp[Control API]
  subgraph run[Cloud Run fleet-render, min instances 0]
    ra[render-api] -->|127.0.0.1:3000| gb[Gotenberg 9 chromium]
  end
  cp -->|render JWT in Authorization| ra
  cp -->|Google ID token in X-Serverless-Authorization| ra
  cp -->|render.performed| audit[(tenant audit log)]
```

- **Scale.** Minimum instances 0, maximum 3, concurrency 2 (the same cap as the fair queue). Request timeout
  300s. CPU is allocated only during a request (`cpu_idle`), with a startup CPU boost.
- **Size.** Each container is 1 vCPU and 2 GiB (render-api for mermaid-cli's Chromium, Gotenberg for HTML to
  PDF). Memory-backed `/tmp` (512 MiB each). Cloud Run rejects a mount at `/dev/shm`; Chromium uses `/tmp`
  (`--disable-dev-shm-usage`, already the Gotenberg default, and `CHROMIUM_ARGS` in render-api).
  The instance is 2 vCPU and 4 GiB while it runs. The in-cluster chart still mounts a 256 MiB `/dev/shm`.
- **Ingress.** `INGRESS_TRAFFIC_INTERNAL_ONLY`. There is no `allUsers` binding. The only invoker is the
  Control API GCP service account (`roles/run.invoker` on this service).
- **Caller identity.** The Control API's Kubernetes service account is already bound to `control-api@` by
  Workload Identity. Each call mints an ID token from the metadata server, audience = the service URL, and
  sends it as `X-Serverless-Authorization`. Cloud Run checks that header and leaves `Authorization` for the
  render JWT (`aud axle-render`, `sub tenant:<slug>`, at most 5 minutes).
- **How the hub reaches an internal URL.** Pod egress is Cloud NAT, so a public `run.app` address would look
  external and internal ingress would reject it. The module publishes private DNS for `*.a.run.app` and
  `*.<region>.run.app` to the Private Google Access VIP `199.36.153.8/30`. The hub subnet already has
  Private Google Access, and platform egress already allows 443 to that range.
- **No container egress.** Direct VPC egress sends all container traffic into a dedicated subnet, and a
  firewall denies all egress from the `axle-render` network tag. Loopback is not part of that path, so
  render-api still reaches Gotenberg. Image pulls and the public-key mount are the Cloud Run service agent,
  not the container NIC.
- **Public key.** Secret Manager id `platform--control-api--TENANT_JWT_PUBLIC_KEY` (the existing public half;
  no new secret, and the value is not in git). The Cloud Run service agent has `secretAccessor` on that
  secret only. The revision's runtime service account has `secretAccessor` on that same
  secret and no other role: Cloud Run mounts the secret as the revision identity.
- **Audit and callers.** `render.performed` with hashes and sizes, never content. Hub token, hub agents with
  `renders:create` (or `repos:read`), hub-realm hub-admin. Phase 2 (plan unit P2-1, 2026-11-02): a tenant token
  is admitted on `render/diagram` for its own slug only, and only when that slug is on the chart's
  `render.tenants` allowlist (default empty — the rollback is to clear it); `render/html` stays hub-only for
  tenant tokens (decision D-B). The audit actor carries the persona (`tenant:<slug>/<persona>`) and the row gains
  `dayCount`. Tenant-token renders are capped per tenant per UTC day at `render.dailyCap` (default 100, 0 = off);
  over the cap the Control API answers `429` with `code: quota` and logs a warning. Hub-side renders are uncapped.

## Images

| Image | Manifest | Registry name |
|---|---|---|
| render-api | `services/render/build.yaml` | `render` |
| Gotenberg 9.18.0-chromium | `services/render-gotenberg/build.yaml` (a `FROM` of the digest the chart pins) | `render-gotenberg` |

`build-images` builds both and, on main, publishes them to `AXLE_REGISTRY` (Artifact Registry
`axle-images`) and signs the digest. Cloud Run must use those published digests. The published
`render-gotenberg` digest is not the upstream digest: the pipeline adds labels. The in-cluster chart can
keep the upstream `docker.io/gotenberg/gotenberg@sha256:3fb9057a…` reference; Cloud Run in this project
pulls from Artifact Registry because the org does not grant default service accounts a standing pull role.
The module grants `roles/artifactregistry.reader` on `axle-images` to the Cloud Run service agent only.

## Operator impact of Gotenberg 9

Gotenberg 9 does not start with the 8.x flags `--log-format` or `--prometheus-disable-collect`. The chart
and the Cloud Run module now pass `--log-std-format=json`, `--api-disable=download-from,webhook`, and
`--outbound-deny=all`. Page JavaScript stays off. Uploaded HTML still converts; Chromium may not fetch
network URLs. Metrics stay off unless an OpenTelemetry exporter is configured.

Adopt the new `render-gotenberg` image together with the chart or Cloud Run args. An 8.x container with
the new flags, or a 9.x container with the old flags, will fail to start. Republish `render-gotenberg`
after this change and pin Cloud Run to the published digest, not the upstream digest.

The Chromium HTML route is unchanged (`POST /forms/chromium/convert/html`). render-api still sends
`paperWidth`, `paperHeight`, margins, `printBackground`, `preferCssPageSize`, `scale`,
`emulatedMediaType`, and `skipNetworkIdleEvent`. A sample self-contained HTML document produced the same
extracted text on 8.39.0 and 9.18.0; PDF metadata timestamps differ. Review a representative invoice or
report PDF after rollout.

## Roll out Cloud Run

Do this as its own change. Confirm the CIDR before the apply: `10.60.0.0/26` is outside the Terraform
defaults for nodes, pods, services and the proxy-only subnet, and it must also miss whatever PSA range
Google allocated (`gcloud compute addresses list --project "$PROJECT_ID" --filter='purpose:VPC_PEERING'`).

`$PROJECT_ID` is `project_id` in the gitignored `terraform.tfvars` of the installation's GCP environment root. This repository ships `terraform/gcp/modules/` and does not contain that environment root.
The GitHub Actions copy of that file is the secret `tf--example-cloud--tfvars` (names only; see
[Terraform CI](terraform-ci.md)). Put the same three lines in both places if apply runs from Actions.

1. **Images on main.** After `services/render` and `services/render-gotenberg` are on main, the
   `build-images` workflow publishes them. From the run, or from Artifact Registry, copy both digests:

   ```sh
   gcloud artifacts docker images list "$REGION-docker.pkg.dev/$PROJECT_ID/axle-images" \
     --include-tags --filter='package~render' --format='value(package,version)'
   ```

2. **Public key version.** The container must already exist and have a version. This is the public PEM,
   the same material `render.jwtPublicKey` would have held. Do not put the PEM in Terraform.

   ```sh
   gcloud secrets versions list platform--control-api--TENANT_JWT_PUBLIC_KEY --project "$PROJECT_ID"
   ```

   If the container is missing, create it empty and add the PEM out of band
   (`gcloud secrets create platform--control-api--TENANT_JWT_PUBLIC_KEY --replication-policy=automatic`).
   That name is the only secret this service reads.

3. **Terraform inputs** in the real tfvars (not `terraform.example.tfvars`):

   ```hcl
   render_service_enabled = true
   render_api_image       = "REGION-docker.pkg.dev/PROJECT/axle-images/render@sha256:DIGEST"
   render_gotenberg_image = "REGION-docker.pkg.dev/PROJECT/axle-images/render-gotenberg@sha256:DIGEST"
   ```

   Leave `render_service_deletion_protection` at its default `true`. `render_subnet_cidr` only if
   `10.60.0.0/26` overlaps.

4. **Plan, then apply.** Same path as any other hub Terraform change ([Terraform CI](terraform-ci.md)):
   a pull request plans; apply is `workflow_dispatch` of `.github/workflows/terraform.yml` on main after
   the `terraform-apply` environment approves. Laptop break-glass, from the installation's GCP environment root:

   ```sh
   terraform plan -out=render.tfplan
   terraform apply render.tfplan
   terraform output -raw render_service_uri
   ```

   The plan should add the Cloud Run service, the `render` runtime service account (no roles), the
   service-agent grants, the subnet, the deny-egress firewall, and two private DNS zones. It should not
   add `allUsers`. Minimum instances on the service is 0.

5. **Fleet hub values** (`hub/values.yaml`), then pin the hub chart and sync. `render.enabled` stays false.

   ```yaml
   render:
     enabled: false
     cloudRun:
       enabled: true
       url: https://fleet-render-….a.run.app   # terraform output render_service_uri, no trailing slash
   ```

   `controlApi.serviceAccount.gsaEmail` must already be the control-api service account (Workload Identity).
   `controlApi.tenantJwt.enabled` must already be true. The chart refuses the Cloud Run switch without either.

6. **Check.** Control API log `render: true`. From a hub-admin MCP session, `diagram_render` with `slug: hub`
   and a three-node flowchart returns a preview, and `html_render` with `<h1>ok</h1>` returns one page.
   The first call after idle is the cold start (the client waits up to 180s and retries once).
   `tenants_audit` for `hub` shows `render.performed`. A request with no identity token is 403 from
   Cloud Run, not from render-api.

To remove the service later: set `render_service_deletion_protection = false`, apply, then set
`render_service_enabled = false` and apply again. `deletion_protection` defaults to true, so a single
flip of the enable flag will not destroy it.

## In-cluster fallback

`render.enabled: true` and `render.cloudRun.enabled: false`. Use this only if Cloud Run cannot be reached
from the hub. The chart refuses to set both.

1. Publish `render` and note its digest. Gotenberg stays the upstream digest in `render.gotenberg.image`.
2. `axle-platform` and `axle-argocd-bootstrap` must list the `render` namespace (the chart defaults). Sync
   the platform app first.
3. `controlApi.tenantJwt.enabled: true`. Copy the public key into `render.jwtPublicKey` (a public key; it
   is in fleet Git). The chart refuses to render without it, without the tenant JWT, or into the platform
   namespace.
4. Pin the hub chart. The Control API gets `RENDER_URL=http://render.render.svc.cluster.local:8080` and
   `RENDER_AUTH=none`. mcp-axle sets `MCP_AXLE_RENDER_ENABLED=true`.

The Deployment is namespace `render`, default-deny, no egress at all, ingress only from
`platform/control-api`. One pod requests 0.5 vCPU and 1 GiB (limits 1 vCPU / 1536 MiB for render-api and
1 vCPU / 1 GiB for Gotenberg). On Autopilot that is about USD 20 a month whether or not anyone renders.
`render.autoscaling` (off) adds an HPA up to 3 pods.

## Cost and cold start

Request-based Cloud Run pricing, us-central1 class (2 vCPU and 4 GiB only while a request runs), plus the
always-free monthly tier of 180,000 vCPU-seconds, 360,000 GiB-seconds and 2 million requests. Confirm the
current rates and that the billing account has not already used the free tier on other Cloud Run services
before treating the dollar figure as a bill.

| Usage | Billed time (sketch) | vCPU-seconds | GiB-seconds | Compute |
|---|---|---|---|---|
| 300 renders/month, 15s average (warm renders plus cold starts) | 4,500s | 9,000 | 18,000 | Inside the free tier, so USD 0 |
| Same volume if the free tier is already consumed, at USD 0.000024 / vCPU-second and USD 0.0000025 / GiB-second | 4,500s | 9,000 | 18,000 | About USD 0.30 |
| In-cluster Autopilot fallback, one pod always on | a month | — | — | About USD 20 |

Artifact Registry storage for the two images is on the order of USD 0.10 per GB-month (roughly USD 1 at a
couple of GB). Idle, with minimum instances 0, there is no CPU or memory charge.

**Cold start was not measured.** This change does not deploy. A Chromium image of this size is commonly
10–40 seconds when the Cloud Run host already has the layers, and longer when it does not. The service
waits up to 300 seconds for the process to pass `/readyz` (startup probe: every 10s, 24 failures). The
Control API waits 180 seconds and retries once when the connection drops or Cloud Run returns a bare
502/503/504/429. A render-api JSON error (`busy`, `parse_error`, …) is not retried. After the first real
rollout, time a request against an idle service. Raise `min_instance_count` above 0 only if that wait is
unacceptable; that is the decision that reintroduces an idle bill.

## Troubleshooting

| Symptom | Cause |
|---|---|
| `503 render service is not configured (RENDER_URL)` | Neither `render.cloudRun.enabled` nor `render.enabled` is on |
| `503 render service needs tenant JWT signing` | `controlApi.tenantJwt` is off or its Secret is missing |
| `502 render service identity token unavailable` | The Control API pod has no Workload Identity token. `controlApi.serviceAccount.gsaEmail` must be set and the Terraform binding for `platform/control-api` must exist |
| Cloud Run 403 before any render-api log | The caller is not `control-api@`, or the ID token audience is not the service URL |
| Cloud Run 404 on an internal service | The pod resolved `run.app` to a public address and Cloud NAT made the call look external. The private zones from the module must be on the hub VPC |
| `502 render service refused the Control API token` | The public key mounted from `platform--control-api--TENANT_JWT_PUBLIC_KEY` does not match the signing key |
| `502 render service unreachable` | In-cluster: the pod or the NetworkPolicies. Cloud Run: the revision never became ready (image digest, secret version, or `/readyz` still failing after the startup window) |
| First call takes a long time, later calls do not | Cold start. Expected at minimum instances 0. See the cost section |
| `422 parse_error` | Mermaid syntax; the message has the line |
| `429 quota` on a tenant token | The tenant's daily render cap (`render.dailyCap`) is reached; resets at 00:00 UTC |
| `422 external_reference` | The HTML references something that is not `data:` or `#fragment` |
| Brand font missing in a PDF | Gotenberg has no Inter: embed the font as a `data:` `@font-face` in the HTML |
