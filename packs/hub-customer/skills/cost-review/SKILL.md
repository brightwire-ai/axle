---
name: cost-review
description: >-
  Weekly platform cost review for the Axle fleet from the cost module views: LLM spend per
  tenant against budgets, waste candidates (parked spokes still paying for storage, oversized
  profiles, idle modules, orphaned buckets), and security-relevant spend anomalies; outputs a
  report and fleet PRs for the levers that are configuration. Use on the weekly cron or when
  a budget alert fires. Do NOT query billing exports directly, change IAM or resize anything
  in place.
metadata:
  owner: main
  version: 1.0.1
  verification: fixtures/cost-review.eval.yaml
  origin: "hub bq-billing-cost-attribution + cloud-waste-scan + gcp-cost-security; triage REWRITE (merged into one cost-review on the cost module, PRD 18); hub-customer 0.1.0: three role seats (main, engineering, reviewer), no persona names"
---

# Cost review (merged)

## Sources

- **Cost module** (PRD 18): LiteLLM spend per tenant and persona, reconciled to the proxy;
  infrastructure cost per tenant namespace from the platform exporters; budget state.
- **LiteLLM control view**: `GET /api/llm-proxy/keys` through `control_api_request`
  gives alias, spend, budget and allowlist drift without returning any key token;
  `GET /api/llm-proxy/health` separates proxy outages from spend changes.
- **Fleet repository**: profiles, replicas, module opt-ins per spoke (what should be running).
- **Read-only Kubernetes**: what is running (replicas, PVC sizes, module workloads).

The hub agent never reads the raw billing export or holds cloud IAM; the exporters do.

## Checklist

| Area | Question | Lever |
|---|---|---|
| LLM spend | Which tenants trend toward soft alert? Which personas or crons drive it? | Tenant notice; `cron-job-authoring`; `model-perf-audit` packet |
| Attribution | What share is `agent:unknown`? | Plugin or chart fix by PR |
| Waste: parked spokes | Storage still paid for a parked tenant beyond policy? | Tenant decision, then a human uninstall |
| Waste: profiles | Profile larger than usage for a month? | Fleet PR to a smaller profile with the tenant's consent |
| Waste: modules | Module opted in but never used (no tool calls, no logins)? | Tenant notice; `module-optin` disable request |
| Waste: platform | Idle runners namespace, unused images in the registry beyond retention | Platform PR (retention policy) |
| Security-relevant | Spend from an unexpected service or region | `reviewer` seat finding; SEV per `incident-commander` if unexplained |

## Output

A report to `main` (and the `reviewer` seat for the security rows): table per tenant, findings,
PRs opened, tenant notices sent. Numbers cite the cost module view and period.

## Rules

- Never propose a cut that breaks a tenant's data contract or SLO to save money without
  the tenant's consent recorded.
- Budget increases are tenant `budget` requests; you do not raise budgets from this review.
- If model drift appears on a managed key, Model Ops dry-runs
  `POST /api/llm-proxy/reconcile {"dryRun":true}` and applies it only within
  `llmproxy:reconcile` scope. See `docs/runbooks/llm-proxy.md`.

## Verification

- Report produced weekly with period, sources and PR links.
- Every recommended lever names its owner and path.
