# Simple SLOs and agent-run on-call: implementation plan

| Field | Value |
|---|---|
| Status | draft (P0 research) |
| Author | Carlos — Chief of Staff |
| Reviewer(s) | Gabriela — Reviewer; Casey marks the PR ready and merges |
| PRD | none: reliability operating change approved as option 3 on 2026-10-04 |
| Date | 2026-10-04 |
| Cost estimate | dev: 900 USD, 4 human hours · run: 0–35 USD/month planning range, validate after the seven-day baseline (section 7) |

## 1. Summary

Replace overnight discovery of reliability failures with three small, explicit SLOs and an agent-run on-call loop. The first scope covers gateway availability, agent-turn success, and Argo CD sync duration; it adds deterministic evaluation, posts deduplicated alerts to a dedicated hub alerts channel, wakes the reliability seat only for actionable alerts, and opens evidence-backed fix cards. It deliberately does not introduce a full Prometheus/Grafana/Alertmanager stack or a human rotation. New-customer onboarding pauses until one week of baseline data is collected, the alert path is tested, and resource requests and limits are set from observed usage.

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Gateway health | Sidecars post tenant telemetry with health, drift, pack version, backup freshness and directive state; current hub samples arrive about every five minutes. This supports a coarse availability SLI but not request-level availability. | `brightwire-ai/axle:services/sidecar/README.md`; Control API `GET /api/tenants/<slug>/telemetry?history=20`, read 2026-10-04 |
| Diagnostics | Hub reliability personas can read pod readiness/restarts, capped redacted logs, events, and current Argo Application operation timestamps through the Control API. No shell or direct cluster credential is required. | `brightwire-ai/axle:services/control-api/README.md`; `brightwire-ai/axle:docs/operations/fleet-operations-guide.md` |
| Control API health | The deployment has `/healthz` and `/readyz` probes. Chart defaults were 256Mi request and 512Mi limit; after a JavaScript heap OOM, fleet a pull request raised the hub override to 512Mi request and 1Gi limit. This was a reactive value, not a value derived from a usage series. | `brightwire-ai/axle:charts/axle-hub/values.yaml`; `brightwire-ai/axle:charts/axle-hub/templates/control-api/deployment.yaml`; `your-org/fleet-repo#752`; `your-org/fleet-repo:hub/values.yaml` |
| SharePoint RAG source | Tenant telemetry already carries document-source state. On 2026-10-04 one spoke reported `sharepoint_list_sites: Graph token request failed HTTP 400`; its previous successful source run was the prior day. The signal existed but did not generate an alert. | Control API `GET /api/tenants/<slug>/telemetry?history=20`, read 2026-10-04; `brightwire-ai/axle:docs/plan/rag-platform-plan.md` |
| Argo sync duration | The diagnostics read model exposes `operation.startedAt` and `operation.finishedAt`. A live spoke sync observed on 2026-10-04 took 5m16s, while a hub operation completed in 1s; historical percentiles are not retained by the current read model. | Control API `GET /api/diagnostics/argocd/applications`, read 2026-10-04; `brightwire-ai/axle:services/control-api/README.md` |
| Agent-turn outcomes | Bounded `run-turn`, conversation, runner and sweep paths record typed results and audit events, but there is no single fleet-wide count of every fronted chat turn and its terminal delivery outcome. The requested SLI therefore has an instrumentation gap. | `brightwire-ai/axle:services/control-api/README.md`; `brightwire-ai/axle:services/control-api/src/conversations.js`; `brightwire-ai/axle:services/sidecar/src/handlers.js` |
| Alert destination | Hub Mattermost access and assistant channel membership reconciliation exist, but the current operator surface does not create channels. Creating the dedicated alerts channel is a human administration step. | `brightwire-ai/axle:charts/axle-hub/README.md`; `brightwire-ai/axle:charts/axle-hub/values.yaml` |
| Reconciliation | Fleet is configuration-only and Argo CD reconciles desired state with prune and self-heal. Sync retry backoff is already defined, including up to ten minutes for spoke retries. | `your-org/fleet-repo:README.md`; `brightwire-ai/axle:charts/axle-argocd-bootstrap/values.yaml` |

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| Q1 | Can the first availability SLI be computed without a new observability stack? | Keeps option 3 lightweight. | Yes. Retained five-minute telemetry plus gateway pod readiness/restarts is enough for a coarse service-minute SLI. It must mark missing/stale telemetry as bad rather than silently excluding it. `brightwire-ai/axle:services/sidecar/README.md`; `brightwire-ai/axle:services/control-api/README.md` | answered |
| Q2 | Is every requested SLI measurable now? | Prevents false precision. | No. Agent-turn outcomes are fragmented, and Argo diagnostics return only the current/latest operation. Both need small event-retention additions before enforcement. `brightwire-ai/axle:services/control-api/README.md` | answered |
| Q3 | Can alert delivery reuse existing hub communications? | Avoids another notification service. | Yes after a human creates the channel. The Control API already posts hub notifications and the assistant account is reconciled into new channels, but no channel-create operator route exists. `brightwire-ai/axle:charts/axle-hub/README.md`; `brightwire-ai/axle:services/control-api/README.md` | answered |
| Q4 | Should the initial sync target be two minutes? | A target below current hook time would page continuously. | No. A live spoke operation took 5m16s and retry configuration permits multi-minute backoff. Start with p95 <= 10m and a hard single-operation ceiling of 15m, then tighten after root-causing hooks. `brightwire-ai/axle:charts/axle-argocd-bootstrap/values.yaml`; live diagnostics read 2026-10-04 | answered |
| Q5 | Should onboarding wait? | This was the remaining business tradeoff in the decision. | Recommendation: yes, for one week, limited to starting additional customer onboarding. Existing customer work and remediation continue. Exit requires working alerts, initial SLO report, and observed resource settings. | blocked-human only if Casey rejects the recommendation |

### 3.2 What was read

- `brightwire-ai/axle:README.md` — repository boundaries and layering law.
- `your-org/fleet-repo:README.md` — GitOps reconciliation, canary and configuration-only fleet contract.
- `brightwire-ai/axle:docs/templates/plan-template.md` — required plan shape.
- `brightwire-ai/axle:docs/operations/fleet-operations-guide.md` — diagnostics, incident and delegation surfaces.
- `brightwire-ai/axle:services/control-api/README.md` — telemetry, diagnostics, audit, Mattermost and runner capabilities.
- `brightwire-ai/axle:services/sidecar/README.md` — five-minute health telemetry and bounded turn execution.
- `brightwire-ai/axle:charts/axle-hub/values.yaml` — resource defaults and existing control-plane switches.
- `brightwire-ai/axle:charts/axle-hub/templates/control-api/deployment.yaml` — health probes and rendered resource contract.
- `brightwire-ai/axle:charts/axle-hub/README.md` — hub chat and channel auto-join behavior.
- `brightwire-ai/axle:charts/axle-argocd-bootstrap/values.yaml` — Argo sync and retry configuration.
- `your-org/fleet-repo:hub/values.yaml` — live hub overrides, including the post-OOM control-api memory override.
- `your-org/fleet-repo#752` — reactive memory increase after the control-api OOM.
- `brightwire-ai/axle:docs/plan/rag-platform-plan.md` — RAG source-state contract.
- Control API diagnostics and telemetry reads on 2026-10-04 — live gateway health, the RAG source error, and example Argo operation durations.
- Mateo — Reliability P0 report, 2026-10-04 — confirmed measurement gaps and recommended a one-week onboarding gate.

### 3.3 Findings that change the plan

- Section 4 uses retained service-minute samples, not a new metrics stack, for the first gateway SLI.
- Section 4 treats stale telemetry as downtime; otherwise the component that stops reporting would look healthy.
- Section 4 sets the initial sync target at ten minutes rather than two because current hook-bearing operations already exceed five minutes.
- Section 5 adds instrumentation before enforcement for agent-turn success and Argo history.
- Section 5 keeps deterministic evaluation separate from model judgment: the evaluator opens or updates an alert record; the reliability agent is invoked only for actionable alerts.
- Section 5 makes the alerts channel and onboarding gate explicit human edges.

### 3.4 Exit

`plan_ok`: the architecture can reuse the Control API, sidecar telemetry, Argo read access, Mattermost notification path and Planka workflow. Implementation must first close the two measurement gaps; no full observability stack is needed.

## 4. Target design

### 4.1 Initial SLOs

The first 30 days are calibration, but failures still alert. Targets change only by reviewed PR.

| SLO | SLI and denominator | Initial target | Fast alert |
|---|---|---|---|
| Gateway availability | Good service-minutes / eligible service-minutes per gateway over rolling 30 days. A minute is good when telemetry is fresh (latest sample no more than 10 minutes old), `health=ok`, gateway pod is Ready, and no restart/termination makes it unavailable. Planned customer-visible restarts remain in the denominator; a tenant explicitly hibernated or paused is excluded. | >= 99.9% per gateway. During the first seven-day baseline: no unplanned outage longer than 10 minutes. | Telemetry stale or gateway not Ready for 10 minutes; any crash-loop, OOM termination or two restarts in 15 minutes. |
| Agent-turn success | Successful terminal and delivered eligible turns / all eligible turns over rolling 7 days. Eligible includes fronted chat turns and bounded agent turns. Success requires a terminal success and, for fronted turns, delivery. User cancellation and explicit human/policy gates are excluded; model, tool, timeout and delivery failures count as bad. | >= 98.0% initially; review raising to 99.0% after 30 days. Low-volume guard: do not evaluate the percentage below 20 eligible turns; alert instead on three platform failures in 30 minutes. | Three platform failures in 30 minutes, or <98% over 1 hour with at least 20 turns. |
| Argo sync time | Successful sync operations completed within 10 minutes / all completed sync operations over rolling 7 days. Failed/error/degraded operations are bad regardless of duration. No-operation periods are not synthesized. | >= 95% within 10 minutes; 100% within 15 minutes. | Any failed sync; an operation running >15 minutes; two operations >10 minutes for the same Application in 6 hours. |

These are service SLOs, not contractual customer SLAs. RAG source freshness and resource headroom are supporting alerts and onboarding gates, not a fourth SLO in this phase.

### 4.2 Lightweight data path

```mermaid
flowchart LR
  G[Gateway / sidecar turn + health events] --> C[Control API reliability store]
  A[Argo Application operation state] --> C
  K[Kubernetes pod readiness + usage samples] --> C
  C --> E[Deterministic SLO evaluator every 5 min]
  E --> R[(alert records: fingerprint, severity, state)]
  R --> M[#hub-alerts]
  R --> O[Mateo on-call turn]
  O --> P[Hub Operations fix card]
  O --> D[diagnostic or permitted restart directive]
```

Add a small Control API/Postgres reliability module: `reliability_samples` (minute buckets), `reliability_operations` (deduplicated turn and Argo outcomes), and `reliability_alerts` (fingerprint, severity, state, evidence, card and notification root). Expose bounded SLO/alert reads and a test evaluation route. Store counts, durations, reason classes and ids only—never prompts, message text, tenant document content or secret-bearing logs. Retain raw samples 35 days and daily aggregates 13 months.

### 4.3 Instrumentation

1. **Gateway and turn events.** Extend sidecar/gateway reporting with one redacted terminal event per eligible turn: tenant, persona, turn id, start/end, channel class, outcome class, delivery status and error class. Never include prompt, response, attachment, recipient or document text. Reuse existing audit/event transport where possible.
2. **Argo operations.** The Control API already reads Application status. Sample every five minutes and persist a new operation when its stable tuple changes; calculate duration from `startedAt`/`finishedAt`. Preserve Application name but not manifest content.
3. **Availability.** Bucket existing telemetry and diagnostics into service-minutes. A missing sample is bad after the ten-minute freshness allowance.
4. **Resource usage.** P0-probe the Kubernetes Metrics API through the existing Control API service account. If available, add read-only pod metrics for selected components and retain five-minute CPU/memory samples. If unavailable without a new cluster permission, fall back to cgroup usage emitted by the service/sidecar and leave node-wide metrics out. No Prometheus deployment in this phase.
5. **Supporting source freshness.** Convert telemetry `documents.sources.*.{error,last_ok_at,last_run_at}` into a P2 alert when an enabled source fails two consecutive runs or has no success for 24 hours. This catches the observed Graph failure without promoting it to a new SLO.

### 4.4 Alerts and agent-run on-call

The evaluator is deterministic and emits at most one open alert per fingerprint. It posts the first alert, material severity change and recovery. Duplicate evaluations update `lastSeen` but do not repost for 60 minutes.

Alerts carry severity, component, condition, first seen, current value, target, redacted evidence ids and fix-card link—no tenant business content or log text.

Severity:

- **P1:** gateway unavailable for 10 minutes; control-plane OOM/crash-loop; failed Argo sync with customer impact; broad agent-turn failure across two or more gateways.
- **P2:** SLO burn or threshold breach without current broad outage; persistent RAG source failure; resource headroom below the sizing rule.
- **P3:** trend or calibration finding for the weekly report; no immediate wake.

On P1/P2, the Control API wakes Mateo with the alert id and a bounded read-first packet. Mateo:

1. reads the alert, telemetry, pods/events, Argo Application state and capped redacted logs;
2. acknowledges with an evidence summary;
3. applies only an existing reliability runbook action already delegated to the seat (for example a justified idle-gated restart or an Argo hard refresh for stale comparison);
4. creates or updates one Hub Operations fix card when code/config/root-cause work remains, with acceptance criteria and evidence ids;
5. links the card back to the alert;
6. marks recovered only when the deterministic evaluator has observed recovery.

Mention a human in `#hub-alerts` for P1, security/secret/IAM/Terraform needs, customer-facing action, or alerts open after 60 minutes. No DMs, human rotation, merges or out-of-band cluster changes.

### 4.5 Resource sizing and onboarding gate

Collect seven days of five-minute CPU/memory samples for control-api, each gateway and RAG jobs. For each workload:

- request = max(p95 usage, current request), rounded to the platform unit;
- limit = max(1.5 x p99 usage, 1.25 x observed peak), with at least 25% headroom;
- a prior OOM requires the new limit to exceed the pre-OOM peak or, if the peak is unavailable, remain at the emergency limit until another seven-day clean series exists;
- CPU throttling or memory above 80% of limit for 15 minutes is a P2; above 90% for 5 minutes is P1 for control-plane services.

Recommendation: pause starting additional customer onboarding until all of the following are true:

- seven full days of SLI and resource samples exist;
- no open P1 and no unresolved SLO breach;
- a test alert reached `#hub-alerts`, woke Mateo, created a test card and recovered without duplicate spam;
- control-api, gateway and RAG resource requests/limits have an evidence table and reviewed fleet PRs where changes are needed;
- the Graph 400 and slow-hook root causes have active or completed fix cards.

This gate does not freeze support, remediation or approved deployments.

## 5. Work breakdown

| # | Unit | Owner (persona / runner / human) | Depends on | Definition of done (machine-checkable where possible) | Estimate |
|---|---|---|---|---|---|
| R0 | Measurement probe and schema | Mateo + Engineering runner | plan approval | Probe documents whether Metrics API is available; migrations create reliability tables; no content fields; retention job tested. | 1.0 day |
| R1 | Gateway and agent-turn terminal events | Engineering runner | R0 | Tests cover success, model/tool/timeout/delivery failure, user cancel and human/policy gate exclusions; emitted event contains only allowed metadata. | 1.5 days |
| R2 | Argo and availability collectors | Engineering runner | R0 | Fixture operations produce correct durations; stale telemetry counts bad; duplicate Argo status does not duplicate an operation; 30-day availability query is deterministic. | 1.5 days |
| R3 | SLO evaluator and alert state machine | Engineering runner | R1, R2 | Unit tests cover targets, low-volume guard, 60-minute dedupe, severity changes and recovery; canary evaluation writes one alert record. | 1.5 days |
| R4 | Mattermost alert delivery and on-call wake | Engineering + Mateo | R3, H1 | Test alert posts once to the configured channel, records its root id, wakes Mateo with the alert id, and posts recovery in the same root. | 1.0 day |
| R5 | Fix-card integration and on-call runbook | Mateo + Engineering runner | R4 | One test alert creates one Hub Operations card with acceptance checklist and backlink; rerun updates rather than duplicates; only delegated actions are available. | 1.0 day |
| R6 | Resource sampling and sizing report | Mateo + Engineering runner | R0 | Seven-day report shows p50/p95/p99/peak and recommended requests/limits for selected workloads; no invented value when data is missing. | 0.75 day plus 7-day wait |
| R7 | First incident cards | Mateo | R5 | Separate cards exist for SharePoint Graph 400 and slow Argo hooks, each with owner, acceptance criteria and current evidence. | 0.25 day |
| R8 | Canary and rollout | Diego + Mateo | R3–R7 | Hub canary runs seven days; SLO report generated; one synthetic alert/recovery drill passes; reviewer approves code/config PRs; rollback tested. | 7-day soak |
| H1 | Create dedicated hub alerts channel and add the assistant | Casey / hub chat administrator | plan approval | Channel exists, assistant is a member, and a test post/reply succeeds. | 15 min |
| H2 | Confirm onboarding gate | Casey | plan review | Decision recorded: pause new starts until R8 acceptance, or explicitly accept the residual risk. | 5 min |

Implementation cards must preserve these non-overlapping ownership boundaries.

## 6. Verification and acceptance

- Unit tests prove SLI math at window boundaries, stale-sample treatment, denominator exclusions, low-volume behavior, dedupe, recovery and retention.
- Redaction tests reject prompts, response bodies, message text, recipient ids, document titles and secret-shaped strings from reliability rows and alerts.
- A fixture with 99.9%/98%/95% exact boundaries returns pass; one unit below each returns breach.
- A simulated stale gateway opens one P1 after ten minutes, posts once, wakes Mateo once and posts one recovery to the same alert root.
- A simulated failed Argo operation is P1 immediately; a 10m01s successful operation contributes bad to the SLO; a 15m in-progress operation is P1.
- A simulated Graph-source error on two runs opens P2 and links one card; a successful source run recovers it.
- Live canary: seven days of samples with no unexplained gaps, one synthetic alert drill, and an exported report with the three SLOs plus resource percentiles.
- The Control API remains Ready and the alert evaluator continues across a control-api rollout.
- Reviewer checks every PR; core/hub/fleet changes retain human approval.
- Rollback: disable evaluator and wake flags first; retain read-only collection, then revert pins if collection causes load.

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development (LLM spend, runner minutes, human hours) | 900 USD; about 8.5 engineering/reliability seat-days, 12 runner-hours, 4 human review/admin hours | Seven bounded units using existing Control API, sidecar, Mattermost and Planka surfaces; no new monitoring product. This is an early estimate, not a quote. | 1,350 USD (1.5 x) |
| Run cost (monthly: compute, storage, egress, third-party) | 0–35 USD/month planning range; not yet measured | Lower bound assumes spare capacity in existing services and negligible storage for about 0.25M small samples/month. Upper bound assumes up to 15 USD/month incremental compute/storage plus 20 USD/month of model-assisted triage. These are scenario assumptions, not billing evidence; replace them with measured incremental cost after the seven-day baseline. | No cap until the baseline establishes a measured run rate |
| Cost avoided or removed | Avoids a full observability stack and a human on-call rotation in this phase. | Option 3 decision; exact savings are not claimed. | n/a |

Any estimate overrun requires a Human Review decision before more work. The weekly report includes actual runner/model spend and sample volume.

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| Telemetry sampling overstates availability between five-minute reports. | medium / medium | Treat stale telemetry as bad; add pod readiness; document that this is service-minute rather than request-level availability. Tighten later if request metrics become necessary. |
| Agent-turn denominator is gamed by exclusions. | medium / high | Closed outcome taxonomy; only user cancel and explicit human/policy gates excluded; publish counts by outcome and require reviewer tests. |
| Alert loop creates noise or recursive agent failures. | medium / high | Deterministic evaluator, one fingerprint, 60-minute dedupe, no model for detection, one bounded on-call turn, cooldown and human escalation. Disable wake independently of collection. |
| Ten-minute sync SLO normalizes slow hooks. | medium / medium | Hard 15-minute ceiling and first fix card for hook root cause; review target after seven and 30 days. |
| Resource metrics require new cluster access. | medium / medium | Probe first; grant read-only metrics only by reviewed chart/fleet PR. Fallback to cgroup self-report. No general cluster or cloud credential. |
| Control API becomes the monitor for itself. | medium / high | Health probes and Kubernetes/Argo state remain independent signals; Mattermost delivery failures are audited; later add an external synthetic only if this design misses a failure. |
| Onboarding pause delays revenue/work. | medium / medium | Limit pause to starting additional customer onboarding; seven-day fixed exit criteria; existing work continues. Human may accept residual risk explicitly. |

Open questions for a human:

1. Confirm the recommended onboarding pause until the seven-day exit criteria pass. If not, name the maximum number of concurrent new onboardings accepted during calibration.
2. Create `#hub-alerts` and add the hub assistant. Channel administration is not exposed to the agent surface.

## 9. Sources

- `brightwire-ai/axle:README.md` — repository boundaries and layering law.
- `your-org/fleet-repo:README.md` — fleet reconciliation contract.
- `brightwire-ai/axle:docs/templates/plan-template.md` — plan document contract.
- `brightwire-ai/axle:docs/operations/fleet-operations-guide.md` — diagnostics and incident operating model.
- `brightwire-ai/axle:services/control-api/README.md` — telemetry, diagnostics, audit, alert-capable chat and runner surfaces.
- `brightwire-ai/axle:services/control-api/src/conversations.js` — typed conversation turn failure audit.
- `brightwire-ai/axle:services/sidecar/README.md` — telemetry interval and sidecar responsibilities.
- `brightwire-ai/axle:services/sidecar/src/handlers.js` — bounded turn terminal outcomes.
- `brightwire-ai/axle:charts/axle-hub/values.yaml` — neutral resources and configuration contract.
- `brightwire-ai/axle:charts/axle-hub/templates/control-api/deployment.yaml` — probes and resource rendering.
- `brightwire-ai/axle:charts/axle-hub/README.md` — hub chat and channel membership behavior.
- `brightwire-ai/axle:charts/axle-argocd-bootstrap/values.yaml` — Argo retry behavior.
- `your-org/fleet-repo:hub/values.yaml` — current hub override after the OOM.
- `your-org/fleet-repo#752` — control-api memory increase after OOM.
- `brightwire-ai/axle:docs/plan/rag-platform-plan.md` — RAG source-state design.
- Control API telemetry and diagnostics reads, 2026-10-04 — current health, source error and sync-duration evidence.

## Implementation status

- 2026-10-04 — plan drafted (P0 research phase); Casey approved option 3 in `#hub-ops`; PR pending.
