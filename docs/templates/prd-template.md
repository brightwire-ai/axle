# <Title>: product requirements

<!--
Template: docs/templates/prd-template.md (hub skill `plan-document`, spoke skill `project-planning`;
docs/prd/spoke-project-workflow-prd.md decisions D4 and D5). Copy to docs/prd/<topic>-prd.md. A PRD says
what and why; the implementation plan (docs/templates/plan-template.md) says how. Write the PRD first when
the change is more than one card; the critic reviewing it is a different model family and session.
Every factual claim about the current state carries a source (`owner/repo:path`, `owner/repo#N`,
`ADR-00N`, `docs/status/<file>.md`). Planned things are labelled planned. No secret values, hostnames,
addresses, bucket or project names, digests or tenant business content.
-->

| Field | Value |
|---|---|
| Status | draft v0.1 / reviewed / approved by <human> on YYYY-MM-DD / superseded |
| Author | <persona or human> |
| Critic | <reviewer persona or human, different model family> |
| Plan | `docs/plan/<topic>-plan.md` (written after this PRD's P0 research) |
| Date | YYYY-MM-DD |
| Cost estimate | dev: <USD, hours> · run: <USD/month> (section 9) |

## 1. Problem and goals

<!-- The problem in the users' terms; measurable goals (G1..Gn) with the evidence that would show each is met. -->

| Goal | Evidence of success |
|---|---|
| G1 | |

## 2. Current state (verified)

<!-- What exists today and what stalls, with a source per row. Read the code and the docs; do not recall them. -->

| Area | Today | Source |
|---|---|---|
| | | `owner/repo:path` |

## 3. P0 preliminary research

<!-- Mandatory first phase (workflow PRD D5), bounded by rounds and spend. Sections 4-9 are written after it and revised when it changes them. -->

### 3.1 Questions this PRD depends on

| # | Question | Answer (with source) | Status |
|---|---|---|---|
| Q1 | | | open / answered / blocked-human |

### 3.2 What was read

<!-- One line per file, PR, ADR, wiki page or memory note: `owner/repo:path`; what it established. -->

### 3.3 Exit

<!-- plan_ok / prd_revise / blocked-human, with the reason. -->

## 4. Users and scenarios

<!-- Who (customer, spoke persona, hub persona, human operator) and the scenarios, as short narratives. -->

## 5. Requirements

<!-- Numbered, testable. Functional (F1..), non-functional (N1..: security, cost, latency, layering law, audit), out of scope (X1..). -->

| # | Requirement | Priority (must / should / could) | Acceptance |
|---|---|---|---|
| F1 | | | |
| N1 | | | |
| X1 | out of scope: | | |

## 6. Decisions and alternatives

| Decision | Chosen | Alternatives rejected and why |
|---|---|---|

## 7. Risks and guardrails

<!-- Security and tenancy boundaries, policy hard limits (ADR-006 (3)), data handling, rollback. -->

## 8. Rollout and verification

<!-- Phases, canary first; what proves each phase; who approves (ADR-006 (4) table). -->

## 9. Cost estimate

<!-- Workflow PRD D5: estimate here, actuals compared by the loop; cap defaults to 1.5 x estimate. -->

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development (LLM spend, runner minutes, human hours) | | | 1.5 x |
| Run cost (monthly: compute, storage, egress, third-party) | | | |
| Cost avoided or removed | | | |

## 10. Open questions for a human

<!-- Decision-blocking only; asked once, in the origin thread. -->

## 11. Sources

- `owner/repo:path` — what it established
- `owner/repo#N` — title
- `ADR-00N` — title

## 12. Changelog

- YYYY-MM-DD — v0.1 draft (P0 research phase), PR <link>
