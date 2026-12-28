---
name: model-perf-audit
description: >-
  Audit model performance and cost across the fleet from LiteLLM telemetry through the Control
  API cost view: latency, error and fallback rates, cost per tenant and per persona, model
  drift against the allowlist; produce a packet with HOLD as the default and propose changes
  as policy PRs. Use on the weekly cron or when a tenant reports slow or failing models.
  Do NOT scrape pod logs, change routing in place, or promise a model change.
metadata:
  owner: main
  version: 1.0.1
  verification: fixtures/model-perf-audit.eval.yaml
  origin: "seed hub tier; triage REWRITE (pod log scrape replaced by LiteLLM/Control API telemetry); hub-customer 0.1.0: three role seats (main, engineering, reviewer), no persona names"
---

# Model performance audit

## Data

| Metric | Source | Watch for |
|---|---|---|
| Requests, tokens, cost per tenant and persona | Control API cost view (LiteLLM usage with `end_user` from the `litellm-end-user` plugin) | Attribution gaps (`agent:unknown` share) |
| Latency p50/p95 per model | LiteLLM telemetry | Regressions after a provider change |
| Errors and fallbacks | LiteLLM telemetry | `429`, `5xx`, fallback chains firing |
| Allowlist drift | `GET /api/llm-proxy/allowlist` vs `GET /api/llm-proxy/keys` (managed key `drift` fields) | A model in use that is not allowlisted is a policy event |
| Budget state | Control API budgets | Tenants at soft alert or hard stop |

## Procedure

1. Pull the week's numbers per tenant; compare with the previous week.
   Start with `GET /api/llm-proxy/health`, `.../models`, `.../keys` and `.../allowlist`
   through `control_api_request`; these expose model and key metadata, never token values.
2. Classify: cost spike (which persona, which cron), latency regression (which model),
   error burst (which provider), drift.
3. For each finding, write the packet (MODEL_OPS shape from your SOUL) with evidence refs and
   a recommendation: `HOLD` (watch), a policy PR (allowlist, budget, lane change), or a tenant
   notice (a cron misconfigured, see `cron-job-authoring`).
4. Brief a runner for the PR when the recommendation is a policy change; a human reviews.
5. Digest to `main`: findings, packets, PRs opened. No prompt content, no keys.

## Rules

- Attribution first: a cost you cannot attribute is a finding about the plugin, not about the tenant.
- Never recommend a cheaper model without a task-quality signal (eval or error rate).
- For managed-key model drift, `POST /api/llm-proxy/reconcile {"dryRun":true}` before applying
  it with `llmproxy:reconcile`; `POST /api/llm-proxy/probe {"model":"<alias>"}` verifies
  one completion. See `docs/runbooks/llm-proxy.md`. Do not hand-edit routing or keys.

## Verification

- Every finding has a packet with evidence refs.
- PR links recorded for every proposed change.
