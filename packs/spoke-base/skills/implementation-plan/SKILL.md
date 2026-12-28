---
name: implementation-plan
description: "Planning card P3 of the spoke project workflow: run the bounded P0 research phase first, then write the implementation plan from the plan template (work breakdown with per-card acceptance criteria and exclusive OWNS, development cost table per card, run cost of the deliverable, topology from the four-shape catalogue, human edges, rollback), stamp the EPIC state block and hand it to critical-review in plan mode. Use when the PRD is approved and P3 is yours. Do NOT use to write the PRD (prd-draft), to cut cards (cards-from-plan), for a plan a human asks for in chat outside a project board (hub skill plan-document), or to review a plan (critical-review)."
metadata:
  owner: axle-platform
  version: 1.1.0
  verification: fixtures/implementation-plan.eval.yaml
  origin: "new (spoke project workflow PRD v0.2 5.2 P3, 5.7, 5.8, 8, D5; plan C02); replaces the plan half of the legacy project-planning skill and the T0-T8 stamps of work-topology"
---

# implementation-plan (planning card P3)

The plan says **how** the deliverable is built and proved, in units a cold reader can execute, with
the money it costs to build and to run. It is written **after** a bounded research phase and
**revised** when the research changes it. It is a document in the document system
(`documents.provider` in `ENVIRONMENT.md`), linked from the EPIC; no PR (D12) with Drive or
SharePoint. With `repo` the plan is the file `<folder>/plan/<project-slug>-plan.md` written,
revised and marked ready exactly as the PRD is (`prd-draft`, section "Repository documents"; title
`docs(plan): <Project title>`, ticket `<project-slug>-plan`, P3 as the card). Names of lists,
fields, shapes and tools are in `board-conventions`; the template is the platform's
`docs/templates/plan-template.md`, whose headings are repeated below.

## Procedure

1. **Start.** `planka_get_card` the EPIC (block, `prd` link, human answers) and open the approved
   PRD. Move P3 to `In Progress`; set the EPIC block to `status: plan` (`planka_update_card`).
2. **P0 research first (mandatory, bounded).** Bounds: **max rounds** 2, **max spend** from
   `## BUDGET` on P3 (default one fifth of the EPIC estimate), at most 40 tool calls. Fill the
   template's section 3:
   - 3.1 **Questions the plan depends on**: one row each, why it matters, the answer **with
     source**, status `open | answered | blocked-human`;
   - 3.2 **What was read**: one line per document, board, CRM object, wiki page or memory note,
     with what it established. **Never from memory alone**: read the thing;
   - 3.3 **Findings that change the plan**: bullets naming the section each changes;
   - 3.4 **Exit**: `plan_ok` (write the plan as first imagined), `plan_revise` (write it changed;
     status `draft (revised after P0)`), `prd_revise` (the PRD is wrong: `## REPORT question` on
     P3 to the owner, P1 reopens), or `blocked-human` (one decision-blocking question on the
     EPIC by mention, `human-gate`).
   The plan below section 3 is **written after** it.
3. **Target design** (section 4): what exists afterwards, in the users' terms; layering law
   (agents act through their tools; nothing infrastructural).
4. **Work breakdown** (section 5), one row per self-contained unit: number, unit, owner type
   (`persona`, `coder`, `human`), depends on, **acceptance criteria** (each machine-checkable or an
   openable artefact), exclusive **`## OWNS`** write set (paths, documents, pages, records;
   two units never share one), tier (`budget` or `premium`), hours, estimate. Include the
   **closeout** unit and the **retro** card. Order rows so dependencies come first; **fan-out at
   or under 5** concurrent units.
5. **Topology** (PRD 5.7), one of four, stamped on the EPIC and matched by the breakdown:
   `single` (owner executes and self-checks; R0, one unit); `owner+reviewer` (default for R1 and
   anything customer-facing); `owner+contributors+merge` (parallel units with disjoint OWNS plus a
   **merge card** owned by the owner); `pipeline` (units with real input dependencies, one active
   at a time).
6. **Human edges** only where the workflow allows: the project will **cost more than estimated**,
   a **customer-facing** step (publish, send, deploy to production), or a blocker
   **only a human can clear**. Coding agents and personas run **unattended**, overnight included, within budget.
   A plan that adds a human approval per card is wrong; a dev-site preview is not a gate.
7. **Cost estimate** (section 7, PRD 8): the **development cost table**, **one row per card**
   with **tier** and estimated USD (model spend, runner minutes, human hours), **summed** to
   `estimate_usd`; `cap_usd` = **1.5 x** the estimate unless the tenant sets another multiplier;
   the **run cost** of the deliverable per **month** once shipped (model, infrastructure,
   **licence**) as `run_cost_monthly_usd`; each number with its **basis**. Note concurrent
   projects so the window comparison can be read.
8. **Risks, rollback, open questions** (section 8): each risk with likelihood, impact and a
   **rollback**; decision-blocking questions for the human listed once. **Sources** (section 9)
   repeat every citation.
9. **Stamp and report.** `planka_update_card` the EPIC block: `plan`, `topology`, `estimate_usd`,
   `cap_usd`, `run_cost_monthly_usd`, and `risk_class` if the research raised it (with `repo`,
   `plan` is `<owner>/<repo>:<folder>/plan/<project-slug>-plan.md`). On P3:
   `planka_create_comment` a `## REPORT qa` (outcome: document link, with `repo` the PR link, its
   branch and the runner id, P0 exit, card count,
   estimate and cap, run cost; acceptance: every unit has criteria and OWNS, cost tables present,
   topology stamped; spend), then `planka_move_card` P3 to `QA`.
10. **Hand to the reviewer.** `planka_assign_member` P3's review to the reviewer on the EPIC (a
    persona on a **different model family**, never yourself) and `sessions_send` "critical-review
    plan mode, P3". The reviewer checks tiling (no gap, no OWNS overlap), checkable criteria,
    plausible cost tables, topology match, human edges per the rule above, rollback. On
    `## REVIEW approve` the reviewer sets `plan_lock_at` on the EPIC and moves P3 to `Done`;
    with `repo` you then mark the plan's PR ready (`POST /api/runners/<latest runner id>/ready`);
    `cards-from-plan` may then run. On `changes` revise in place (max 2 cycles, `fix_cycle` on
    P3; with `repo` a new runner on the same branch); on `escalate` or the third `changes`,
    `human-gate`.

## `## STATE` fields this skill writes

| Card | Field | Value |
|---|---|---|
| EPIC | `status` | `plan` while P3 runs |
| EPIC | `plan` | document link |
| EPIC | `topology` | `single`, `owner+reviewer`, `owner+contributors+merge` or `pipeline` |
| EPIC | `estimate_usd`, `cap_usd`, `run_cost_monthly_usd` | from the cost tables |
| EPIC | `risk_class` | raised if P0 found reason; never lowered without the reviewer |
| P3 | `status`, `fix_cycle` | `in-progress` -> `qa`; incremented per `changes` cycle |

`plan_lock_at` is written by the **reviewer** on approve, not by this skill.

## Tools this skill calls

`planka_get_card`, `planka_update_card`, `planka_move_card`, `planka_create_comment`,
`planka_assign_member`, `planka_list_comments`, `sessions_send`; the document provider's tools
(with `repo`: `control_api_request` for the runner calls, `repo_tree` / `repo_read`);
`planka_board_summary` and the CRM, wiki and memory tools during P0 as sources.

## Rules

- No plan without its P0 section; no P0 without sources. A request to omit the research is refused
  with one sentence and the bounded research runs anyway.
- No card without acceptance criteria and an OWNS set; no plan without both cost tables.
- The plan is reviewed by someone else, on another model family, before any card is cut.
- No hostname, credential, transcript or other tenant's data; under 25 KB.

## Verification

- EPIC block validates with `plan`, `topology`, `estimate_usd`, `cap_usd`, `run_cost_monthly_usd`.
- The document has sections 1 to 9 of the template with section 3 filled and an exit named.
- Sum of the per-card estimates equals `estimate_usd`; `cap_usd` is at least the estimate.
- P3 has a `## REVIEW approve` by a different persona and `plan_lock_at` is set before any work
  card exists.
