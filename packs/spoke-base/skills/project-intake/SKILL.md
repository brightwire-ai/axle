---
name: project-intake
description: "Stage 1 of the spoke project workflow: turn a request into a project board, created in the owning department's Planka project, with an EPIC card (state block, steelman, scope note, archetype, risk class, named human), planning cards P1 to P4, one round of decision-blocking questions by card mention, and a single acceptance line to the origin thread. Use when a human or persona asks for a new multi-step deliverable (dashboard, memo or deck, website update, research pack) that needs a PRD and a plan. Do NOT use for a one-off answer, for recurring workflow-board items (workflow-board), or once the EPIC exists (prd-draft, implementation-plan, cards-from-plan)."
metadata:
  owner: axle-platform
  version: 1.1.0
  verification: fixtures/project-intake.eval.yaml
  origin: "new (spoke project workflow PRD v0.2 5.2 phase 1, 5.7, 5.4; plan C02); replaces the intake half of the legacy project-planning skill"
---

# project-intake (stage 1)

A project exists when its board and EPIC exist. Intake creates them, decides who drives, how risky
the work is and who the named human is, asks the one round of questions that block a decision, and
hands the EPIC to `prd-draft`. Names of lists, labels, fields, comment shapes and tools are in
`board-conventions`; this skill only says what intake does with them.

## Who drives

The **driving persona** is chosen **by archetype** (PRD 5.7): dashboard -> delivery or finance
lead; memo or deck -> sales lead; website update -> marketing lead; content calendar -> the
marketing lead as department lead; internal tooling, docs or wiki -> the spoke admin persona.
If the request landed on you and you are not that persona, **hand off**: `sessions_send` the
request, the origin thread id and the requester to the driving persona and say so in one line in
the origin thread. You do not open a board for a project you will not drive. Cross-department
work is driven by the spoke admin persona.

## Procedure

1. **Restate the ask** in one paragraph: what, for whom, by when, what it replaces, what the
   requester said about cost. Record the `origin` (thread id or card reference, never message
   text) and the requester.
2. **Steelman, then scope note.** Write the strongest case for the request and the strongest case
   against it (wrong problem, already exists, cheaper path). The **scope note** is three to six
   lines: in, out, assumptions, first `risk_class` (`R0` routine and reversible, `R1`
   user-visible or irreversible apply, `R2` destructive, high spend or security-sensitive).
   If the ask is **wrong or dangerous** (illegal, breaks a customer promise, leaks data, solves
   the wrong problem), do not plan it: create the EPIC, move it to `Human Review` with a
   `## DECISION NEEDED` per `human-gate`, and stop.
3. **Create the board in the owning Planka project** (`board-conventions` section 0): the
   project named after your department (`project: "<Department>"`, for example `Marketing` or
   `Delivery`); cross-department work, which the spoke admin persona drives, goes in
   `Cross-department`. Call `planka_create_board_from_template` with that `project`, kind
   `project`, name `<Project title>` (where the tool does not take `project` yet, find the id with
   `planka_list_projects` and pass `projectId`): seven lists, fixed labels, the EPIC in `Backlog`
   with label `epic`, planning cards `P1 — PRD draft`, `P2 — PRD critical review`, `P3 —
   Implementation plan`, `P4 — Cards from plan` with label `planning`. Until the template tool
   ships, `planka_create_card` the five cards yourself in that order and `planka_add_label` them.
   **Missing project:** if the project is not in `planka_list_projects`, do not improvise (no
   board in another project, no new project; personas never create Planka projects): raise a
   blocker per `human-gate` naming the missing project, with the `@` mention of the named human
   on the originating card, or one line in the origin thread when the request did not come from a
   card, and stop until the platform has provisioned it.
4. **Write the EPIC** (`planka_update_card`): the `card-state.v1` block first, then `## Goal`,
   `## Definition of done` (placeholder "from the plan"), `## Links` (origin), `## STATUS`
   (phase: intake; next: PRD; blocked on: nothing). Title `EPIC — <Project title>`.
5. **Ask decision-blocking questions once.** Only questions without which the PRD cannot be
   written (audience, deadline, budget ceiling, customer-facing or not). One `planka_create_comment`
   on the EPIC with the questions numbered and an `@` **mention** of the named human; the mention
   e-mails them; they **answer on the card**. Do not ask again elsewhere; continue with a stated
   assumption if the answer does not come before the PRD needs it (the PRD marks it `(needs
   confirmation)`).
6. **Acceptance line.** One line in the **origin thread**: "Accepted as a project: <title>, board
   <link>, owner <persona>, first risk class <Rn>. Questions and progress live on the board." The
   thread then receives nothing until the **completion line** at closeout; anyone who asks for
   status is pointed to the board, and anything they want the loop to see they **answer on the
   card**.
7. **Exit.** `planka_update_card` the EPIC block to `status: scoped`, `planka_assign_member` P1
   to yourself, `planka_create_comment` a `## REPORT qa` on the EPIC (outcome: board and EPIC
   links; acceptance: scope note present, human named, questions asked; spend), then continue
   with `prd-draft`. The EPIC stays in `Backlog`; its `status` field carries the lifecycle.

## `## STATE` fields this skill writes (EPIC)

| Field | Value at intake |
|---|---|
| `card` | `EPIC` |
| `status` | `status: intake` while steps 1 to 5 run, then `status: scoped` |
| `archetype` | `dashboard`, `memo`, `website` or `other` |
| `risk_class` | first classification; the plan confirms or raises it |
| `origin` | thread id or card reference |
| `owner` | your persona id (the driving persona) |
| `human` | the named human for gates on this project (the requester's admin, or the spoke's default from `ENVIRONMENT.md`) |
| `reviewer` | the reviewer persona you expect to use (different model family than you) |

Left empty for later stages: `prd`, `plan`, `plan_lock_at`, `topology`, `estimate_usd`, `cap_usd`,
`run_cost_monthly_usd`; `window_spend_usd` is the sweep's.

## Tools this skill calls

`planka_list_projects`, `planka_create_board_from_template`, `planka_create_card`,
`planka_update_card`, `planka_add_label`, `planka_assign_member`, `planka_create_comment`, `planka_move_card` (only for
the wrong-or-dangerous exit to `Human Review`), `sessions_send` (hand-off to the driving persona).
No document is written at intake; documents start with `prd-draft` in the document system named by
`documents.provider` in `ENVIRONMENT.md`.

## Rules

- One acceptance line in the origin thread, one completion line at closeout; everything else on
  the card. No "still working" posts.
- Questions to humans are **asked once**, by mention, **on the EPIC**; humans decide on the card.
- The requester is not the reviewer; a human is never a mid-loop reviewer.
- Never a hostname, credential or message transcript in the EPIC.

## Verification

- Board exists in the driving persona's department project (or `Cross-department`) with the seven
  lists and fixed labels; EPIC block validates against `card-state.v1`
  with `status: scoped`, `archetype`, `risk_class`, `origin`, `owner`, `human`.
- P1 to P4 exist with label `planning`; P1 is assigned to the driving persona.
- The origin thread has exactly one line from this stage.

## Default seats on the EPIC

`reviewer` defaults to the standard `reviewer` seat (review model lane); `lane:coder` work is
owned by the standard `engineering` seat. Name another persona only when the plan requires it and
its model family differs from the author's.