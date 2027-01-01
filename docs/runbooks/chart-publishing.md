# Runbook: chart publishing (dev channel)

## Problem this solves

Until the release train exists, every chart was pushed as `0.0.0-dev`. Three live
findings on 2026-09-20 (status doc 14, 17, 21): concurrent publishers replaced each
other's `0.0.0-dev` within minutes and broke the hub render twice; Argo's repo-server
caches a chart version for its lifetime, so a re-pushed `0.0.0-dev` also needed a
`rollout restart deploy/argocd-repo-server` plus a hard refresh to be seen at all.

## Scheme

`make push-dev` publishes each chart once as **`0.0.0-dev.<UTC timestamp>`**
(`0.0.0-dev.20260921003015`) and pins the fleet to that exact version by PR.

- Semver prerelease with a numeric identifier: valid for Helm, sorts monotonically,
  and is a valid OCI tag (no `+`).
- Unique per run: two publishers can never clobber each other, and Argo never has to
  re-pull a tag it has cached. Rollback is a revert of the fleet PR.
- **Argo uses exact versions only.** Nothing in the fleet may pin a range or a
  floating tag; the fleet PR is the single place that decides which dev build is live.
- Charts a fleet does not consume are still pushed (they get no pin).

## Usage

```bash
# from merged main (the script refuses a dirty tree or another branch)
make push-dev REGISTRY=oci://<region>-docker.pkg.dev/<project>/<charts-repo> FLEET_DIR=../<org>-fleet
make push-dev CHARTS="axle-hub axle-spoke" FLEET_DIR=../<org>-fleet        # registry from versions.yaml
make push-dev CHARTS=axle-hub DRY_RUN=1                                     # plan only, nothing pushed
ALLOW_UNMERGED=1 make push-dev CHARTS=axle-spoke ...                        # branch build for a soak (unique version, so safe)
ALLOW_RELEASED_PIN=1 make push-dev CHARTS=axle-hub FLEET_DIR=../<org>-fleet  # rewrite a released pin
```

The fleet checkout must be clean, including untracked files. `ci/push-dev.sh` refuses to continue when that checkout has changes it did not make, stages only the pin files it writes, and signs the pin commit off.

A pin moves only when it already holds a `0.0.0-dev` version. A released pin stays unchanged unless `ALLOW_RELEASED_PIN=1`.

Prerequisites: `helm` logged in to the registry (`gcloud auth print-access-token |
helm registry login -u oauth2accesstoken --password-stdin <region>-docker.pkg.dev`), a
fleet checkout with push rights, `gh` authenticated (the your-org-agent App token
works). On macOS, install Homebrew `coreutils` and `grep`; the publisher automatically
adds their keg-only `gnubin` directories while running chart tests. Chart tests
(`charts/<c>/tests/run.sh`) run before packaging and gate the push.

## GitHub Actions

`.github/workflows/publish-charts.yml` publishes through `ci/push-dev.sh` as one `0.0.0-dev.<UTC YYYYMMDDhhmmss>` and does not open a fleet pin PR. After a successful push the job summary lists chart, version, and digest. Nothing in a fleet moves until a pin PR names that version.

A push to `main` runs the workflow when the commit touches a chart directory the publisher packages, this workflow, or the shared publisher:

| Path | What a change publishes |
|---|---|
| `charts/**` | that chart (`charts/<name>`) |
| `modules/*/chart/**` | that module chart (`module-<name>` from `modules/<name>/chart`) |
| `.github/workflows/publish-charts.yml` | every chart |
| `ci/push-dev.sh` | every chart |
| `ci/chart_publish_plan.py` | every chart |

The job diffs `github.event.before..github.sha` and publishes only the charts whose directories changed. It publishes every chart when that diff includes the workflow file or the shared tooling above, when `before` is all zeros (a new branch has no parent), or when the diff cannot be computed. Overlapping runs share the concurrency group `publish-charts`. The run that is already publishing finishes; it is not cancelled. GitHub keeps that run and the newest run that is still waiting.

`workflow_dispatch` on `main` is unchanged. Input `charts` (default `all`) is a space-separated list of `charts/<name>` or `module-<name>`, or `all`.

The job uses only the image publisher (`AXLE_PUBLISH_ENABLED`, `AXLE_REGISTRY`, `AXLE_WIF_PROVIDER`, `AXLE_PUBLISHER_SA`). Workload Identity sets `attribute.image_publisher` to `allowed` when `assertion.ref` is `refs/heads/main` and `assertion.job_workflow_ref` is a file listed in `image_publisher_workflows`, each suffixed with `@refs/heads/main`. The condition does not read `event_name`. A push to `main` carries the same `ref` and `job_workflow_ref` as `workflow_dispatch` on `main` (`brightwire-ai/axle/.github/workflows/publish-charts.yml@refs/heads/main`). The checked-in example lists `build-images.yml` and `publish-charts.yml`. `roles/artifactregistry.writer` for that account includes `axle-charts` (`image_publisher_repositories` in the installation's GCP environment root, which calls `terraform/gcp/modules/`). `AXLE_REGISTRY` is the image repository. The chart registry is `AXLE_CHARTS_REGISTRY` when set (any OCI `<host>/<path>`, never the image repository); when it is empty the workflow helm-pushes to the sibling `axle-charts` path and requires `AXLE_REGISTRY` to end in `/axle-images`, as before.

## Distribution registry (plan unit A6)

With the repository variable `AXLE_DIST_REGISTRY` set (for example `ghcr.io/<org>/axle`), the publish job also, for each chart it pushed:

1. signs the chart digest in the chart registry with `AXLE_COSIGN_KEY` (cosign v3 bundle, attached as an OCI referrer);
2. copies the same digest to `<dist>/charts/<chart>:<version>` with `crane copy` and checks the digest;
3. signs the copy and records a manifest fragment (`.github/scripts/release_manifest.py chart`).

A second job, `release`, merges the fragments onto `<dist>/releases:main` and pushes the signed release manifest `<dist>/releases:<version>` (`.github/scripts/release_publish.sh`). It shares the concurrency group `axle-release-manifest` with the image workflow's release job, so the two never merge at once. Empty `AXLE_DIST_REGISTRY` skips all of this.

The distribution registry is written with the workflow's `GITHUB_TOKEN` (`packages: write`), so it has to be a GHCR path under this repository's owner, and each package must grant this repository write access. Customers read it anonymously when the packages are public, or with a read token. A customer never pulls from it at runtime: `tools/release/import-release.sh` copies a release into the customer's registry ([Azure foundation](azure-foundation.md#import-a-release)), and on Azure Argo CD reads charts from `<acr>.azurecr.io/axle/charts` (`charts.registry` in the bootstrap values).

Check a published chart by hand:

```bash
cosign verify --key keys/brightwire-release.pub ghcr.io/<org>/axle/charts/axle-spoke@sha256:<digest> > /dev/null && echo ok
oras pull ghcr.io/<org>/axle/releases:main && jq '.charts[] | {name, version, digest}' release.json
```

### Packs and Cloud Build images

`build-images.yml` builds only the services with a `services/**/build.yaml`. Agent packs come from Cloud Build in `agent-packs` (`cloudbuild.yaml`), and some axle images are still built with `gcloud builds submit`. Cloud Build signs both with the same KMS key. They reach a release through the `distribute` job of `build-images.yml`, dispatched on `main` with the Artifact Registry refs by digest:

```bash
gh workflow run build-images.yml --repo brightwire-ai/axle -f dry_run=true \
  -f refs="<AXLE_REGISTRY>/packs/hub@sha256:<hex> <AXLE_REGISTRY>/runner@sha256:<hex>"
gh workflow run build-images.yml --repo brightwire-ai/axle \
  -f refs="<AXLE_REGISTRY>/packs/hub@sha256:<hex> <AXLE_REGISTRY>/runner@sha256:<hex>"
```

`.github/scripts/distribute.sh` handles each ref in turn:

1. It refuses a ref outside `AXLE_REGISTRY`, and a ref whose source does not verify with `keys/brightwire-release.pub`.
2. It reads the commit from the `org.opencontainers.image.revision` label. For a pack, the version comes from `org.opencontainers.image.version`. A missing label refuses the ref.
3. It copies the digest to `<dist>/<path>`: packs land at `<dist>/packs/<name>`, other images under their own path.
4. It signs the copy and attests an SPDX SBOM plus a SLSA distribution provenance that names the source ref and revision.
5. It writes a `release_manifest.py pack` or `image --commit` fragment, which the release job merges onto `releases:main`.

A copy already present and verifying is left alone, so a re-dispatch only re-merges the manifest. A failed ref fails the job after the others are done.

The job lives in `build-images.yml` because `image-publisher@` federates only from that file and `publish-charts.yml` at `main` (`image_publisher_workflows`). Run it with the digests the fleet pins: `spokes/*/values.yaml` `pack.image`, `hub/agents-values.yaml` `pack.image`, and image keys in `hub/values.yaml` and `spokes/*/modules.yaml`. Then check:

```bash
oras pull ghcr.io/<org>/axle/releases:main && jq '.packs[] | {name, version, digest}' release.json
tools/release/import-release.sh main <any registry> --dry-run --from ghcr.io/<org>/axle
```

Nothing dispatches it on its own yet: agent-packs Cloud Build and the `gcloud builds submit` images do not call it after a push.

`make push-dev` from a workstation is still how a publish opens the fleet pin PR in the same step.

## What the fleet PR edits

| File | Key |
|---|---|
| `versions.yaml` | `axle.chart`, `axle.charts.<chart>` |
| `bootstrap/values/axle-argocd-bootstrap.yaml` | `charts.hub.version`, `charts.spoke.version` |
| `bootstrap/axle-platform.yaml` | `targetRevision` of the axle-platform Application |
| `bootstrap/axle-argocd-bootstrap.yaml` | `targetRevision` of the bootstrap Application |
| `bootstrap/hub-agents.yaml` | `targetRevision` of the hub-agents Application |
| `bootstrap/hub-boards.yaml` | `targetRevision` of the hub-boards Application (`module-planka`) |
| `spokes/<slug>/values.yaml` | `chartVersion` |

| `versions.yaml` | `modules.<name>` (module charts `module-<name>` from `modules/<name>/chart`) |
| `bootstrap/values/axle-argocd-bootstrap.yaml` | `moduleApplicationSet.versions.<name>` |

A module `version` on an entry in `spokes/<slug>/modules.yaml` is left alone.
A spoke `chartVersion` moves with `axle-spoke` so `ci/pins_consistent.py` stays
clean. To soak a branch build on one spoke, set that spoke's `chartVersion` by
hand after the pin PR, normally the roster's canary spoke (ADR-017; soak check
in the guide section 9).

## Transition

Existing `0.0.0-dev` pins stay until each publisher has moved to this flow (agents
were still pushing `0.0.0-dev` when this landed). Until then the old rule holds for
`0.0.0-dev`: push only from merged `main`, one publisher at a time, then restart the
repo-server and hard-refresh. Timestamped versions need none of that. Registry
hygiene: (needs apply) puts both repositories under Terraform
(`terraform/gcp/modules/registry`) with cleanup policies that prune untagged
manifests and `0.0.0-dev.*` / `drill-*` tags older than 14 days, keep release
and cosign signature tags plus the 5 newest versions, and start in dry-run.
