# Release and deploy

A merge to `axle` `main` publishes artifacts. It does not change a running spoke. The fleet pull request is the step that names a digest or a chart version, and Argo CD is what rolls the pod. Rollback is a revert of that fleet pull request.

```mermaid
flowchart LR
  merge["Axle merge to main"] --> images["Image workflow publishes a digest"]
  merge --> charts["Chart workflow publishes a version"]
  images --> manifest["Signed releases:main manifest"]
  charts --> manifest
  manifest --> tenant-a["Tenant A testbed adopts and verifies"]
  tenant-a --> tag["Tagged vX.Y.Z release"]
  tag --> fleet["Customer fleet adopt-release PR"]
  fleet --> argo["Argo CD sync"]
```

## Release promotion and verification

Axle promotes **immutable signed manifests** from `main` rather than maintaining a separate `dev` branch, so customer installations import the exact SHA-256 digests and cosign attestations that passed live verification ([ADR-017](../adr/ADR-017-tenant-a-is-the-feature-testbed.md), amended 2026-12-08):

1. **Publish on `main` (`releases:main`).** Merges to `main` build, sign, and record digest-pinned artifacts into `<dist>/releases:main`. Merging does not push updates directly to customer hubs.
2. **Primary testbed verification in Tenant A.** Tenant A is Brightwire's own non-customer demo environment matching the Azure hub/spoke Terraform template. It adopts `<dist>/releases:main` automatically, runs conformance/acceptance verification, and serves as the sole required pre-tag release gate for Azure and platform-shared changes.
3. **Scoped GCP soak.** When a candidate release delta since the previous `v*` tag touches GCP-specific paths or features excluded from Azure, the build also soaks on Brightwire GCP's `brightwire` spoke before release promotion. Brightwire GCP continues to pin `brightwire` first as its own intra-fleet canary without blocking non-GCP customer releases.
4. **Customer adoption on signed tags (`vX.Y.Z`).** Only verified manifest digests are promoted to a `v*` tag, and customer installations adopt signed `v*` tags through reviewed fleet pull requests (`adopt-release`). For risky pull requests that need live Azure/AKS verification before merging to `main`, maintainers can also trigger the ephemeral sandbox check (`test:tenant-a`).

## axle merge

`axle-merge` is the hub admin's squash-merge protocol. The script is `~/bin/axle-merge` on the operator machine. It is not a file in this repo. `tools/pr-sweep.sh` calls it and records the steps: update the branch when it is behind, wait until GitHub reports the pull request clean, squash-merge, delete the branch. Failing checks refuse the merge.

Who may merge is the approval table in [ADR-006](../adr/ADR-006-operating-model.md). Docs on the routine path can be reviewer-approved and still wait for a human merge, except the two auto-merge classes the Control API owns: product-wiki pages in the docs repo, and the tenant routine paths on a content repo. Core paths, Terraform, IAM, and admission policy stay a human merge. Personas do not hold a GitHub credential. The reviewer posts a verdict. The person merges.

A docs-only merge publishes neither an image nor a chart. The path filters on the two workflows below do not include `docs/**`.

## Images

`.github/workflows/build-images.yml` runs on a push to `main` that touches `services/**`, the build manifest, or the workflow itself, and on `workflow_dispatch`.

The publish job runs only on `main`, only when it is not a pull request, and only when the repository variable `AXLE_PUBLISH_ENABLED` is `true`. It pushes the image, reads the repo digest, signs it with cosign (`AXLE_COSIGN_KEY`), and attests SLSA provenance. The summary line is `name@sha256:…`. The tag `dev-<short sha>` is not what the cluster runs. Admission wants the digest.

With `AXLE_DIST_REGISTRY` set, the same job attests an SPDX SBOM generated from the image already loaded on the runner (`syft` source `docker:`), pushes that local image to the distribution registry, and signs and attests the copy with the same key. The destination tag's digest must equal the digest just pushed to `AXLE_REGISTRY`. The step summary line `AXLE_REGISTRY_FULL_IMAGE_PULLS=0` is that path. See [Two registries](#two-registries-and-the-customer-import) and [Confirm one image build did not pull the image back](#confirm-one-image-build-did-not-pull-the-image-back).

The build identity is the workflow on `main`, via Workload Identity Federation (`AXLE_WIF_PROVIDER`, `AXLE_PUBLISHER_SA`). A persona does not run `docker push`. [ADR-008](../adr/ADR-008-hub-ticket-escalation.md) (3) is the rule: agents change files, the workflow checks and publishes.

### Confirm one image build did not pull the image back

`AXLE_REGISTRY_FULL_IMAGE_PULLS=0` in the publish job summary means that matrix leg scanned the local image and pushed it. It is the code path. Artifact Registry does not publish a sent-bytes metric. The data-plane signal for a layer download is `Docker-ServeBlob` (a read). Signing can still `Docker-HeadManifest` or `Docker-GetManifest`; those responses are the manifest, not the layers.

Over the run's start and end (UTC), list blob downloads for the image repository. In-cluster pulls in the same window are included, so a quiet window (or a `workflow_dispatch` of one service while nothing is rolling) is the one-run check. No points, or a count of 0, means the registry served no layers:

```bash
gcloud monitoring time-series list \
  --project=<project> \
  --filter='metric.type="artifactregistry.googleapis.com/repository/request_count" AND metric.labels.type="READ" AND metric.labels.method="Docker-ServeBlob" AND resource.labels.repository_id="<repository>"' \
  --interval-start-time=<UTC start> \
  --interval-end-time=<UTC end>
```

Internet egress is billed, not metered. The next day's billing export is the byte check: the SKU `Artifact Registry Network Internet Egress North America to North America` for that day should not include this run's image bytes. A full pull is about the image size, twice (SBOM scan and copy) on the old path.

The same proof runs in CI without a cloud project: `tools/release/tests/test_publish_dist.sh` pushes an image to a local source registry, stops that registry, then runs `.github/scripts/push_local_dist.sh`. The destination digest still matches, and syft was invoked as `docker:`.

## Charts

`.github/workflows/publish-charts.yml` runs on a push to `main` that touches `charts/**`, `modules/*/chart/**`, or the publish scripts. Same `AXLE_PUBLISH_ENABLED` gate.

The version is `0.0.0-dev.` plus a UTC timestamp (`date -u +%Y%m%d%H%M%S` in the workflow). `ci/push-dev.sh` pushes the chart as an OCI artifact to `AXLE_CHARTS_REGISTRY`, or to the sibling `axle-charts` repository when that variable is empty. The workflow does not open a fleet pull request. With `AXLE_DIST_REGISTRY` set it signs each chart digest and copies it to the distribution registry. Source: `docs/runbooks/chart-publishing.md`.

## Two registries and the customer import

PRD decision D4 (Azure enterprise deployment): Brightwire keeps building and signing on this pipeline, publishes each release to a distribution registry, and a customer imports it by digest into its own registry. The customer's Argo CD and nodes pull only from that registry.

```mermaid
flowchart LR
  local["Runner: image just built"] --> ar["Artifact Registry"]
  local -->|"push local image, same digest"| dist["Distribution registry (GHCR)"]
  dist --> manifest["releases:&lt;version&gt; manifest"]
  manifest --> imp["import-release.sh"]
  imp -->|"oras cp -r, cosign verify"| acr["Customer ACR"]
  acr --> argo["Customer Argo CD and nodes"]
```

Service images take the path above: the runner pushes the image it just built, and does not download it again. Chart publishes still copy with `crane copy`. Packs and images this workflow did not build are still copied from the source registry by `distribute.sh` on `workflow_dispatch`, because that job has no local image.

| Piece | Where | What |
|---|---|---|
| Distribution registry | `AXLE_DIST_REGISTRY`, e.g. `ghcr.io/<org>/axle` | Images at `<dist>/<image>`, charts at `<dist>/charts/<chart>`, packs at `<dist>/packs/<pack>`. Same digests as Artifact Registry |
| Packs and Cloud Build images | `build-images.yml` `workflow_dispatch` with `refs` (job `distribute`, `.github/scripts/distribute.sh`) | Agent packs and the axle images built by `gcloud builds submit` are not built by this workflow. Their Artifact Registry digests are verified with the release key, copied, signed and attested the same way, with the commit from the image's revision label ([chart publishing](../runbooks/chart-publishing.md#packs-and-cloud-build-images)) |
| Signatures | cosign v3 sigstore bundles, attached as OCI referrers | A signature, SLSA provenance and an SPDX SBOM per image; a signature per chart; all with `AXLE_COSIGN_KEY` |
| Public key | `keys/brightwire-release.pub` | What customers verify with. Refresh: `keys/README.md` |
| Private release manifest | `<dist>/releases:<version>`, schema `schemas/release-manifest.v1.json` | Cumulative manifest for installs that already hold a registry credential. It can name tenant packs and images that are not public. Signed. `releases:main` is the newest. This package stays private |
| Public release manifest | `<dist>/public-releases:<version>` | The same schema, limited to the paths in `tools/release/public-allowlist.txt`: platform images, platform charts, and the generic packs `packs/hub` and `packs/spoke-base`. A separate package, so its visibility can be public while `releases` stays private. `release_publish.sh` with `RELEASE_SCOPE=both` (the image and chart release jobs) writes it as the allowlisted projection of the private manifest and refuses to put anything else in it |
| Per-deployment manifest | `<dist>/deployments/<id>/releases:<version>` | Private. Allowlisted platform artifacts plus the tenant packs for that deployment's tenant slugs. One deployment id per manifest, so a manifest does not list another deployment's tenants |
| Tagged release | `.github/workflows/release.yml` on `v*` | `<dist>/releases:<tag>` names the private manifest digest. When `<dist>/public-releases:<source>` exists, the same tag is applied there. `release.json` on the GitHub Release is the public manifest when one was published |
| Import | `tools/release/import-release.sh <version> <registry>` | Verifies the manifest, copies each digest with its referrers into `<registry>/axle/…`, verifies there, writes the pins. `--public` reads `public-releases` with no registry login. `--deployment <id>` reads that deployment's private manifest |
| Admission | `axle-platform` `admission.imageDigest.allowedRegistries` | On a customer fleet: only images under its registry are admitted |

### Public manifest and private per-deployment packs

`releases:main` is the private cumulative manifest. It is not a public artifact: it can name tenant packs (`packs/tenants/<slug>`) and images that have no public decision. Making that package public would publish those names. The public manifest is a different package, `<dist>/public-releases`.

What may be named there is the explicit list in `tools/release/public-allowlist.txt`. `tools/release/public_release_policy.py` refuses everything else:

- `packs/tenants/*`
- the distribution exclusion list (`akaunting`, `mcp-akaunting`, `*/akaunting`, `twenty`, `documenso`, `open-webui`, `planka`, `mattermost`, and the charts of those images)
- images with no public decision (`mcp-aws`, `mcp-cloudflare`, `mcp-crm`, `mcp-fireflies`, `mcp-mail`, `mcp-mercury`, `mcp-serpapi`, `mail-inbound`, `module-tools`)
- any other path that is not on the allowlist

`RELEASE_SCOPE=public` exits before a push when a fragment would put one of those paths into `public-releases`. `RELEASE_SCOPE=both` keeps the private manifest unchanged and omits those paths from `public-releases`. The publish log records counts by category (`tenant packs: 3`) and does not name a tenant slug, a deployment id, or an excluded module. The names stay in the private manifest and in `private-omitted.txt` on the runner, which is not a release asset and is not attached to the public package. A check runs on the public document before it is pushed.

`fleetTemplate` is copied onto the public manifest when its repository is `<dist>/charts/axle-fleet-template`. It is not a chart on the allowlist. `import-release.sh --public` writes that verified manifest to `$RUN/release.manifest.json`, which is what adopt-release reads. A tag packs the fleet template from the public manifest when that file exists, so the archive pins do not name a tenant pack. The GitHub Release asset `release.json` is the public manifest when one was published.

Tenant packs are published per deployment, not on the shared public manifest:

```bash
RELEASE_SCOPE=deployment DEPLOYMENT=example-deployment TENANTS=example-tenant \
  DIST=<dist> KEY=<cosign key> VERSION=<version> \
  .github/scripts/release_publish.sh <fragments dir>
```

`<fragments dir>` holds release fragments for allowlisted artifacts and for `packs/tenants/example-tenant` only. A fragment for any other tenant, an excluded path, or a path that is not allowlisted refuses the run. The manifest is `<dist>/deployments/example-deployment/releases:<version>`, tagged `main`. The deployment id and the tenant slugs are inputs. This repository does not name a deployment.

An install that needs only the platform reads the public manifest with no registry login. `--dry-run` verifies the signature and prints the pin diff; it does not copy:

```bash
tools/release/import-release.sh --public --dry-run main <registry>
```

An install that also needs its tenant packs reads the public manifest anonymously and the private deployment manifest with `SOURCE_USERNAME` and `SOURCE_PASSWORD`. `--tenants` still drops a tenant pack the installation did not declare:

```bash
SOURCE_USERNAME=<user> SOURCE_PASSWORD=<token> \
  tools/release/import-release.sh --public --deployment example-deployment \
  --tenants example-tenant main <registry>
```

Package visibility is not changed from this repository. The private `releases` package stays private. After a publish has written `public-releases` and the allowlisted image, chart, and pack packages, each of those packages is made public on its own. The credential-less `--dry-run` above is the check that the public package is anonymously readable.

The release manifest is the contract with the Control API release ingest (plan unit A7). Image refs in it, and everywhere the Control API parses one (`parseImageRef`), are `<host>/<path>@sha256:<64 hex>`; Artifact Registry's four-segment shape is one case of that.

### Release catalog intake

The intake is the implemented ADR-008 (3) target, not a description of a future one (plan unit A7). After `release_publish.sh` pushes the manifest, the release job of `build-images.yml` and of `publish-charts.yml` posts `release.json` to `POST /api/releases/intake` (`.github/scripts/release_intake.sh`, gated on the repository variable `AXLE_RELEASES_INTAKE_URL`; empty means no post). With `RELEASE_SCOPE=both`, `release.json` is still the private manifest. The public projection is written beside it as `public-release.json` and is not posted. The job authenticates with its GitHub Actions OIDC token (audience `AXLE_RELEASES_AUDIENCE`, default `axle-releases`). There is no shared secret.

The hub verifies the token against GitHub's JWKS. It then checks `repository` against `RELEASES_SOURCES`, `job_workflow_ref` against `RELEASES_GITHUB_WORKFLOWS`, and `ref`, and requires the manifest to be that run's (repository, run id, ref, commit). It records one `releases` row per image, chart and pack, graded `workflow-main` (`refs/heads/main`) or `workflow-tag` (a `v*` tag), with `build_id` set to the run id. The manifest is cumulative, so a digest the hub already holds from an earlier run is counted as present and not recorded again.

`controlApi.releases.ingest` picks the path per hub:

| `ingest` | Build events from | Where |
|---|---|---|
| `pubsub` (default) | Cloud Build through the Pub/Sub pull subscription (`trigger-main`, `manual-submit`) | The GCP hub, until the fleet flips it |
| `both` | Both. During the transition the same digest can have one row per path, because the Cloud Build id and the run id differ | The GCP hub, transition |
| `github` | The workflow intake only. No GCP identity is needed | Azure hubs |

A customer hub cannot reach Brightwire's build. Its releases arrive by import: `tools/release/import-release.sh --intake <hub url>` posts the imported manifest (refs in the customer registry, same digests, plus what was verified) with the hub token or a token with scope `releases:write`. The rows are graded `imported`, and `source` keeps the upstream version. `/adopt` and the pin requests take `workflow-main`, `workflow-tag`, `imported` and `trigger-main` rows to any spoke. `manual-submit` and `manual-hub` rows stay canary-only.

Every new step in the two publish workflows is gated on `AXLE_DIST_REGISTRY`. While it is empty the pipeline publishes exactly as before.

### Automated testbed verification and release gate

- **Event-driven wake:** After `release_publish.sh` updates `<dist>/releases:main`, `build-images.yml` and `publish-charts.yml` invoke `.github/scripts/release_testbed_wake.sh` (when `AXLE_TESTBED_DISPATCH_REPO` and `secrets.AXLE_TESTBED_DISPATCH_TOKEN` are configured) to wake testbed adoption inside the weekday awake window (`America/Chicago`, Mon 04:30 – Fri 21:00; #1664's weekday cron remains the catch-up fallback).
- **Post-adoption verification and auto-revert:** In testbed fleets (`AXLE_TESTBED=true`), merging an adoption PR (`chore(release): adopt Axle release ...`) triggers `install.yml` in verify-only mode (`wait.sh all`, `conformance.sh`, `testbed-report.sh`) using the existing `install.yml@refs/heads/main` OIDC subject. It posts a redacted `[hub-agent]` `## Report` to the standing testbed issue (#1708) and, on failure, runs `testbed-revert.sh` to open and merge (after fleet CI passes) a revert PR.
- **Fail-closed release tag gate:** Before `.github/workflows/release.yml` tags `<dist>/releases:<tag>`, `.github/scripts/release_gate.py` verifies a trusted `[hub-agent]` `pass` report matching that exact manifest version or digest on the testbed issue, requires GCP soak confirmation (`--gcp-soaked` or a passing GCP report) only when non-docs GCP-specific paths changed since the previous `v*` tag, and allows emergency bypass solely via `break_glass_skip_testbed=true` with a non-empty `break_glass_reason`.

Cloud Build (`services/*/cloudbuild.yaml`) stays Brightwire's break-glass path and signs with `_KMS_KEY`. Its default names key ring `axle-signing`, key `images`; the Terraform-managed key the workflows use, and that operators pass to Cloud Build by hand, is `axle/cosign`. That naming mismatch is a GCP-side cleanup; it is not changed here. Only artifacts signed with the `AXLE_COSIGN_KEY` key verify with `keys/brightwire-release.pub`.

## Fleet pins

`your-org-fleet` holds desired state and no application code ([ADR-005](../adr/ADR-005-repo-layout-and-gitops.md)). A pin is an exact artifact. A range or a floating tag is not a pin.

| Pin | Fleet file | What it selects |
|---|---|---|
| Image digest | `spokes/<slug>/values.yaml` `images.gateway`, `images.sidecar`, `images.pulse` | The containers, each `name@sha256:…` |
| Pack digest | `spokes/<slug>/values.yaml` `pack.image` and `pack.version` | The signed pack that pod unpacks |
| Chart version | `versions.yaml` `axle.charts.axle-spoke`, `axle.charts.axle-hub` | The chart Argo renders for the fleet |
| Canary chart | `spokes/<roster canary>/values.yaml` `chartVersion` | One spoke on a newer chart |
| Hub image | `hub/values.yaml`, for example `controlApi.image` | One hub service |
| Module | `spokes/<slug>/modules.yaml` | Which module chart version that spoke runs |
| Module image | `spokes/<slug>/modules.yaml` entry `values` (`image`, `builder.image`, `indexerImage`, `parseImage`, `tools.image`) | The module's containers. Module charts default to `registry.example.com/axle/…`; the fleet names its registry |

On a customer fleet the same pins come from `import-release.sh`: it writes `axle.registry`, `axle.charts`, `modules`, `images.<name>` and `packs.<name>.image` with the customer registry and the release digests.

A customer fleet (generated from `fleet-template/`, plan unit A16) keeps one source for every pin, and every reference names the customer's ACR:

| Pin | Customer fleet file | Form |
|---|---|---|
| Release and chart versions | `versions.yaml` (generated block `pins`): `release`, `axle.registry`, `axle.charts.<chart>`, `modules.<name>`, `upstream.<chart>` (Argo CD, Keycloak, LiteLLM, ESO, the edge controllers) | `axle.registry: <acr>.azurecr.io/axle/charts`; versions as released |
| Image digests | `versions.yaml` `images.<name>`, copied into the generated blocks of `hub/*.yaml`, `spokes/<slug>/values.yaml`, `spokes/<slug>/modules.yaml` and `bootstrap/values/*.yaml` | `<acr>.azurecr.io/axle/<name>@sha256:…` |
| Packs | `versions.yaml` `packs.<name>.{version,image}` | `<acr>.azurecr.io/axle/packs/<pack>@sha256:…` |
| The imported release, as written by `import-release.sh --pins` | a pins file outside the repository (`release.pins.yaml` in the install and adopt-release workflows' work directory); the conformance suite also reads a `release-pins.yaml` at the fleet root when present | the same keys as above |

`ci/pins_consistent.py` in the fleet fails any drift between `versions.yaml` and the generated blocks; the roster canary may run ahead with candidate pins (ADR-007), except under `--strict`, which the install and adopt-release workflows use together with `--pins <file>` so a fleet whose pins are not the imported release fails. A release is adopted by the fleet's `adopt-release` workflow: import, `apply-pins.py`, the guard, one pins pull request on `release/<version>`; merging it rolls the release out in roster order and reverting it rolls back ([Azure hub install](../runbooks/azure-hub-install.md) section 7).

`versions.yaml` `packs.<name>` records the pack version the fleet has adopted. The digest each spoke runs stays on that spoke's `pack.image`. The Control API reads `roster.yaml` `canary` as the spoke where a pack pin lands first (`services/control-api/src/config.js`). The operations guide names Brightwire Cloud's canary `tenant-a` ([ADR-007](../adr/ADR-007-demo-spoke-is-the-canary.md), [glossary](../glossary.md)). This repo does not contain the fleet file, so the live name is whatever `roster.yaml` says.

New gateway, sidecar, and pulse digests land on that canary first, soak, then move spoke by spoke. A pack follows the same shape from `agent-packs`: merge, signed image, then a fleet pull request on `pack.image`. The canary soaks the tenant pack composed for `tenant-a`, not a raw `spoke-base` pin.

`charts/axle-platform` rejects an image reference that is not `@sha256:` plus 64 hex characters (`templates/admission/vap-image-digest.yaml`). Spoke and module charts fail the render on the same pattern, so a bad pin is caught before Argo applies it. With `admission.imageDigest.allowedRegistries` set, the same policy also rejects an image whose reference does not start with one of those `host[/path]` prefixes; empty (the default) admits any host.

## Argo CD

`charts/axle-argocd-bootstrap` is the app-of-apps. The root Application watches fleet `bootstrap/`. From there:

| Object | What it installs |
|---|---|
| `Application/hub` | Chart `axle-hub` into namespace `platform`, values from `hub/` |
| `ApplicationSet/spokes` | One Application per `spokes/<slug>/values.yaml`, chart `axle-spoke`, namespace `spoke-<slug>` |
| `ApplicationSet` for modules | One Application per enabled entry in `spokes/<slug>/modules.yaml` |
| Hub agents | Fleet `bootstrap/hub-agents.yaml` renders `axle-spoke` with `hub.enabled` into namespace `hub` |

`syncPolicy.automated` sets `prune: true` and `selfHeal: true` (`charts/axle-argocd-bootstrap/values.yaml`). Sync means the cluster is made to match git. A merged pin pull request is what rolls a pod: Argo sees the new digest or chart version and starts the new pod. Synced and Healthy means the objects match git and their health checks pass.

ConfigMap `axle-directives` is runtime state. The spoke Application ignores differences on its annotations and data, so selfHeal does not wipe a directive mid-flight. Source: `charts/axle-spoke/README.md`, "Argo notes".

People sign into the Argo CD UI through Keycloak. Group `hub-admins` maps to Argo `role:admin`. Everyone else is `role:readonly`. Source: `charts/axle-argocd-bootstrap/README.md`.

## Hub Pulse release adoption

Hub Pulse `/admin/releases` can save an opt-in auto-update policy and run one-click adoption. Automated sweeps stay off until a hub admin saves a non-off mode. Saving and dispatch still require a hub-admin MFA session, an explicit confirmation, and an audit event.

When `FLEET_REPO` and the hub GitHub App are configured, Hub Pulse adoption and auto-update sweeps may dispatch that fleet repository's `adopt-release.yml` on `FLEET_BASE_BRANCH` even if `controlApi.repos.workflowAllowlist` is empty. The implicit permit is limited to that repository, that workflow file, and that base branch. Mutable version aliases (`main`, `latest`, `edge`, `HEAD`) stay refused. Production hubs still refuse the testbed-only `main` auto-update channel.

`REPOS_WORKFLOW_ALLOWLIST` stays fail-closed for general workflow dispatch, run listing, and MCP `repos_workflow_dispatch` / `repos_workflow_runs`. An explicit `adopt-release.yml` allowlist entry takes precedence over the implicit permit, including its pinned ref and allowed inputs. Set `controlApi.repos.releaseAdoptImplicit: false` (`REPOS_RELEASE_ADOPT_IMPLICIT=false`) to disable the implicit permit. Malformed fleet repository names, base branches, or flag values fail closed. A fleet base branch must satisfy Git's `check-ref-format` rules. Saving an auto-update policy records dispatch consent only when the GitHub App is present and repos access is enabled.

Hub Pulse shows the adoption warning only when no fleet repository or GitHub App access is configured, or release-adoption dispatch is explicitly disabled.

### Upgrade impact

A hub that saved `tagged` or `main` before this dispatch consent existed, or while adopt-release dispatch was not permitted, stays idle after upgrade. Sweeps skip those policies until a hub admin re-saves or re-confirms them. Re-confirm uses the same MFA session, one-time confirmation, and audit event as any other auto-update change. Hub Pulse shows a notice and a **Re-confirm Auto-update** control for those policies. Sweeps remain off for hubs that never saved a policy, and for hubs whose saved mode is `off`. A later save records `dispatchPermitVersion` and whether dispatch was permitted at save time.

## What does not roll a pod

- A docs merge in this repo.
- An image or chart publish, until a fleet pull request pins it.
- A hand edit in the cluster. The next sync puts it back, which is why a break-glass change has to become a pull request the same day ([ADR-006](../adr/ADR-006-operating-model.md) (5)).
- `POST /api/releases/build`. It dispatches the build workflow at `main` (`RELEASES_WORKFLOWS`, through the hub's GitHub App, which needs Actions write on the source repository). The catalog row arrives later, when that run's release job posts to the intake. It does not edit `versions.yaml`. A hub whose App cannot dispatch there answers 409 (customer hubs import instead). Where only the deprecated `RELEASES_TRIGGERS` is set, it still runs the Cloud Build trigger.

## Read next

- [Glossary](../glossary.md), fleet repo pins and Argo CD sync
- [Chart publishing](../runbooks/chart-publishing.md)
- [Azure foundation](../runbooks/azure-foundation.md), importing a release into the customer ACR
- [Azure hub install](../runbooks/azure-hub-install.md), adopting a release on a customer fleet
- [Fleet operations guide](../operations/fleet-operations-guide.md), section 9, canary then stable
- [Hub and spoke](hub-and-spoke.md)
