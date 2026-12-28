# Hub datasets

> **No public data producer yet.** The public repository does not ship a dataset producer. Until one ships, nothing
> writes the `fleet-health`, `fleet-spend` and `fleet-projects` datasets (or a spoke's `projects` dataset) on a public
> install, so the hub fleet dashboards (`ops/fleet-health`, `finance/cost-command`, `ops/project-command`) and the
> project dashboards render empty panels. The documents and manifests here are the contract a producer must meet.

The hub Pulse reads three `pulse.dataset.v1` datasets from `gs://example-project-b-hub-datasets/datasets/<name>/`.
Hourly CronJobs in the `hub` namespace produce them. They are configured in `your-org-fleet`
`hub/pulse-values.yaml` under `datasets.producers`. This repository does not publish them.

| Dataset | Source (Control API, Pulse hub token) | Schedule | Manifest |
|---|---|---|---|
| `fleet-health` | `GET /api/fleet/status?shape=rows` | `22 * * * *` | axle `docs/templates/datasets/fleet-health/manifest.json` |
| `fleet-spend` | `GET /api/fleet/spend?since=30d&shape=rows` | `27 * * * *` | axle `docs/templates/datasets/fleet-spend/manifest.json` |
| `fleet-projects` | `GET /api/fleet/projects?shape=rows` | `32 * * * *` | axle `docs/templates/datasets/fleet-projects/manifest.json` |

The axle manifests are the contract. Their columns equal the Control API row shapes, and
`services/pulse/lib/datasets/__tests__/fleet-manifests.test.ts` pins them to `openapi.yaml`. The fleet
producers embed the same columns inline. If a column changes, change the axle manifest, the fleet values
and the documents together.

All three are `publicSafe: false`. They cover every tenant, so no public dashboard may bind them.

A reference copy of a manifest may be committed here as `datasets/<name>/manifest.json`. CI validates it
against `pulse-dataset.v1`. Data objects (`.parquet`, `.csv`) are refused.

Later datasets (`model-routing` from auto-router AR12, `cloud-cost` from HP15) follow the same path.
They get a producer in fleet, a manifest in axle and a document here.
