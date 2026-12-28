# <Title>: implementation plan

<!--
Template: docs/templates/plan-template.md (hub skill `plan-document`, spoke skill `project-planning`;
docs/prd/spoke-project-workflow-prd.md decisions D4 and D5). Copy to docs/plan/<topic>-plan.md. Keep the
headings; delete the guidance comments. Every factual claim carries a source in the "Sources" column or
list: a file you read (`owner/repo:path`), a merged PR (`owner/repo#N`), an ADR (`ADR-00N`) or a status
note (`docs/status/<file>.md`). Nothing not built is described as live. No secret values, hostnames,
addresses, bucket or project names, digests or tenant business content.
-->

| Field | Value |
|---|---|
| Status | draft (P0 research) / draft (revised after P0) / locked / superseded |
| Author | <persona or human> |
| Reviewer(s) | <reviewer persona (routine `docs/**`); the human who marks the PR ready> |
| PRD | `docs/prd/<topic>-prd.md` (or "none: single-card change") |
| Date | YYYY-MM-DD |
| Cost estimate | dev: <USD, hours> · run: <USD/month> (section 7) |

## 1. Summary

<!-- Three to five sentences: what changes, for whom, why now, what it replaces. -->

## 2. Current state (verified)

<!-- What exists today, with a source per row. Read the code, do not recall it. -->

| Area | Today | Source |
|---|---|---|
| | | `owner/repo:path` |

## 3. P0 preliminary research

<!--
Mandatory first phase (workflow PRD D5). Bounded: max rounds, max spend. The plan below is written
*after* this section and revised when the research changes it (status: draft (revised after P0)).
-->

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| Q1 | | | | open / answered / blocked-human |

### 3.2 What was read

<!-- One line per file, PR, ADR, wiki page or memory note consulted: `owner/repo:path` (ref if not main); a sentence on what it established. -->

### 3.3 Findings that change the plan

<!-- Bullets. Each names the section of this plan it changes. -->

### 3.4 Exit

<!-- One of: plan_ok / plan_revise / prd_revise / blocked-human, with the reason. -->

## 4. Target design

<!-- Architecture and behaviour after the change. Diagrams as Mermaid when they help. Layering law: core knows no tenants; agents act through the Control API and PRs. -->

## 5. Work breakdown

<!-- One row per self-contained unit (a card, a runner brief, a human step). Definition of done per unit (D4).
Spoke check: the spoke, the test message and the expected reply that prove the unit on a spoke before Done.
The hub agent runs it (pack skill `spoke-verification`, `POST /api/tenants/{slug}/verify-turns`, canary first).
A check no sanctioned tool can run is a hub `support` request naming the missing capability, not a person
running the test. "none: <why>" when no spoke sees the change. -->

| # | Unit | Owner (persona / runner / human) | Depends on | Definition of done (machine-checkable where possible) | Spoke check (spoke, test message, expected result) | Estimate |
|---|---|---|---|---|---|---|
| 1 | | | | | | |

## 6. Verification and acceptance

<!-- Commands, checks or openable artefacts that prove the whole; what a reviewer opens. -->

## 7. Cost estimate

<!-- Workflow PRD D5: the plan estimates, the loop compares actuals (LiteLLM spend tagged per project) and escalates on overrun; cap defaults to 1.5 x estimate. -->

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development (LLM spend, runner minutes, human hours) | | | 1.5 x |
| Run cost (monthly: compute, storage, egress, third-party) | | | |
| Cost avoided or removed | | | |

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|

Open questions for a human: <!-- decision-blocking only, asked once -->

## 9. Sources

<!-- Every citation used above, one per line, so the reviewer can check the text against them. -->

- `owner/repo:path` — what it established
- `owner/repo#N` — title
- `ADR-00N` — title

## Implementation status

<!-- Appended, never rewritten: dated lines as units land (PR links). -->

- YYYY-MM-DD — plan drafted (P0 research phase), PR <link>
