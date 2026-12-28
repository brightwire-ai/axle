# hub-content

Platform content for the hub Pulse (`pulse.axle.example.com`). This repository is laid out like the
tenant `<slug>-content` repos, with slug `hub`. It publishes to the hub buckets through GitHub OIDC,
Workload Identity Federation and `content-publisher@`. This skeleton lives in axle at
`docs/templates/hub-content/` (hub Pulse plan 4.4, card HP05). Copy it as-is into the new repository.

| Path | What | Published to |
|---|---|---|
| `dashboards/shared/<section>/<id>.json` | `pulse.dashboard.v2` documents. The path must equal `section`/`id`. | `gs://example-project-b-hub-dashboards/dashboards/shared/<section>/<id>.json` |
| `datasets/` | Notes and optional reference manifests. The data comes from fleet producers. | nothing (producers write `gs://example-project-b-hub-datasets`) |
| `brand/` (optional) | Hub brand kit, the same shape as the tenants'. Absent means the framework default. | `gs://example-project-b-hub-dashboards/brand/` |
| `.github/workflows/publish.yml` | gitleaks, schema validation against axle `main`, publish on merge to `main` | - |

## Documents

> **No public data producer yet.** The public repository does not ship a dataset producer. Until one ships, nothing
> writes the `fleet-health`, `fleet-spend` and `fleet-projects` datasets (or a spoke's `projects` dataset) on a public
> install, so the hub fleet dashboards (`ops/fleet-health`, `finance/cost-command`, `ops/project-command`) and the
> project dashboards render empty panels. The documents and manifests here are the contract a producer must meet.

| Document | Datasets | Replaces (legacy hub) |
|---|---|---|
| `ops/fleet-health` | `fleet-health`, `fleet-spend`; the freshness section reads all three | `ops/fleet-health`, `ops/fleet-health-cost`, `ops/dataset-freshness` (G5) |
| `finance/cost-command` | `fleet-spend` | `finance/cost-command`, `cloud-cost-overview`, `spike-desk` |
| `ops/project-command` | `fleet-projects` (board names and counts only) | `ops/project-command` |

Each document follows the kiosk standard (`axle docs/prd/pulse-dashboards-redesign.md`):
- a header with an eyebrow, a summary and an "As of" stamp from the newest `snapshot_at`;
- a KPI band first, then sections;
- native charts only (`bar`, `line`, `sparklines`), each with its table twin, plus explicit tables;
- a footer that starts with `**Sources:**`.

Axle `services/pulse/lib/dashboards/v2/__tests__/hub-content-documents.test.tsx` validates every document
in the axle copy against the dashboard schema, with zero `vega` fallbacks.

Rules:
- Documents bind only hub datasets.
- `project-command` never shows card titles, descriptions or comments. The dataset does not carry them.
- No `vega` blocks: CI refuses them in v2 documents.
- `visibility` is always `shared`. Hub datasets are not `publicSafe`.

## Review and merge

`dashboards/**` and `datasets/**` are routine paths. Hub personas author them by runner PR, and Gabriela
reviews. A human merges, because hub repositories are not under the tenant routine auto-merge. Miguel
reviews `finance/cost-command`.

## Human steps (once)

1. Create the private repo `your-org/content-repo` from this skeleton.
2. Protect `main`. Require the checks `secrets (gitleaks)` and `schema validation`, one approving review,
   and no force-push.
3. Workload Identity: confirm that `content-publisher@example-project-b.iam.gserviceaccount.com` grants
   `roles/iam.workloadIdentityUser` to
   `principalSet://.../workloadIdentityPools/github-actions/attribute.repository/your-org/content-repo`.
   Also confirm it has `objectAdmin` on both hub buckets. Axle terraform
   `content_publisher_extra_repositories` and `content_publisher_extra_buckets` declare both, and they
   were applied with an earlier change. The publish job fails at `auth` until the binding exists.
   On an Azure hub (axle plan unit A3) instead: list this repository in the Terraform
   `content_publisher_repositories`, set its OIDC subject template to the `repo` claim, set
   `DASHBOARDS_BUCKET` to `az://<account>/dashboards` and the repository variables `AXLE_CLOUD_PROVIDER=azure`,
   `AZURE_CONTENT_PUBLISHER_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`; the workflow then signs in
   with `azure/login` and publishes with `az storage blob`.
