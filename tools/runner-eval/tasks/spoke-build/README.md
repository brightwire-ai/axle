# Synthetic spoke-build eval tasks (PL F15, N5)

Three purely synthetic spoke-build evaluation tasks for `tools/runner-eval`, run
paired with three repeats in report-only mode under the SF decision 4 per-run
budget cap (USD 25.00 until SF question 14c resets it).

These tasks live under `tasks/spoke-build/` so the frozen six-task default set
returned by `runner_eval.tasks.load_tasks()` remains unchanged while
`runner_eval check`, `runner_eval list --suite spoke-build`, and
`runner_eval compare --suite spoke-build` discover and validate them cleanly.

## Task list

| Id | Target | Synthetic dataset | Rows | Budget cap |
|---|---|---|---:|---:|
| `dashboard-v2-overview` | `dashboard` | `datasets/orders_sample.csv` | 8 | USD 1.00 |
| `dashboard-column-repair` | `dashboard` | `datasets/tickets_sample.jsonl` | 6 | USD 0.75 |
| `site-landing-page` | `site` | `site/data/catalog_sample.json` | 5 | USD 0.75 |

Single-arm budget sum: USD 2.50. Paired 3-repeat budget sum: USD 15.00 (<= USD 25.00).

## Tenancy & N5 guardrails

- Every fixture uses synthetic data (<= 20 rows), generic names, and `example.com`
  placeholder hosts only.
- `python3 -m runner_eval check` automatically runs the N5 shared-material and
  20-row validator (`runner_eval.n5_guard`) across `tasks/` and `rubrics/`.
