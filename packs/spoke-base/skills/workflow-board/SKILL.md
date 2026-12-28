---
name: workflow-board
description: "Create (once, in the department's Planka project) and run a standing workflow board (content calendar, website changes, collateral): the Monday planning turn that pulls from Backlog into This Week up to the Cadence card's capacity with due dates and assignees, the daily attention to overdue and stalled cards, the publish gate through human-gate for anything customer-facing, and the Friday rollup whose numbers the wiki scribe writes. Use when you are the department lead persona that owns a workflow board and the weekly cron or a human wakes you for it. Do NOT use for project boards (project-intake and the stage skills), to publish without the human gate, or to create an EPIC or archive the board (workflow boards never close)."
metadata:
  owner: axle-platform
  version: 1.2.0
  verification: fixtures/workflow-board.eval.yaml
  origin: "new (spoke project workflow PRD v0.2 5.1 workflow board, 5.9 weekly, 7.3, D8; plan C03). 1.2.0: Website board template for any spoke with the website module (six lists added with planka_create_list, the spoke's own Planka, never the hub)."
---

# workflow-board (standing boards)

A workflow board is a stream, not a project: it **never closes**, has **not an EPIC** but a pinned
**Cadence card**, and is **not archived**; its cards are the lifecycle. The **department lead**
persona owns it (D8). Lists: `Backlog` · `This Week` · `In Progress` · `Review` · `Published`.
Names of lists, labels, fields, shapes and tools are in `board-conventions`.

## Creating the board

A workflow board is created once per recurring stream, in **your department's Planka project**
(`board-conventions` section 0; `Cross-department` for a stream that spans departments, owned by
the spoke admin persona): `planka_create_board_from_template` with `project: "<Department>"`,
kind `workflow`, name the stream (`Content calendar`, `Website changes`). Where the tool does not
take `project` yet, find the id with `planka_list_projects` and pass `projectId`. Personas never
create Planka projects; if the project is **missing**, do not put the board in another project
and do not create one: raise a blocker per `human-gate` naming the missing project (one line in the
origin thread with the `@` mention of the named human) and wait for the platform to provision it.

## The Website board (a spoke with the website module)

Any spoke with the website module runs a second standing board beside its content streams: the
**Website board**, the queue of that spoke's website requests and changes. Its lists are not the
five workflow lists above, and it is not created from the workflow template. Create the board
and add these six lists with `planka_create_list`, in order:

`Requested` · `In dev` · `Ready for review` · `Approved` · `Promoted` · `Blocked`

Create it in that spoke's own Planka: the project of the department that owns the site, else
`Cross-department` (`board-conventions` section 0). Never on the hub, never in `Hub operations`.
If the spoke has no Planka project to hold it, raise the missing-project blocker the same way
as above; do not improvise a hub board.

Each website change is one card on this board (`website-module`, Website workflow): a request
waits in `Requested`, the author seat works it through `In dev` and `Ready for review`, and
`Approved` and `Promoted` follow the human's answer. `Blocked` holds a named cause. The general
workflow lists and the Monday/Friday cadence of the boards above are unchanged, and the
customer-facing publish gate still passes `human-gate`.

## The Cadence card

Pinned first in `Backlog`, label-free, description: `owner:` (you), `capacity:` cards per week
(and by type if the board mixes them), `publish rules:` (who reviews, the human for the publish
gate, channels), `due-date rule:` (default: end of the week pulled), `rollup day:` Friday. Card
titles on the board are typed: `blog:`, `post:`, `newsletter:`, `page:` (`collateral:`,
`campaign:` where the department pack adds them). Change the Cadence card by comment and edit;
capacity changes are a department decision recorded there.

## Monday planning turn

1. `planka_board_summary`: what is in `This Week` and `In Progress` from last week (carry-over
   counts against capacity), what is in `Backlog` by type and requested date, what is overdue.
2. **Pull** from `Backlog` into `This Week` (`planka_move_card`) up to **capacity**, oldest
   requested date first unless the Cadence card's publish rules say otherwise; every pulled card
   gets a **due date** (`planka_set_due_date`, the due-date rule) and an **assignee**
   (`planka_assign_member`, one writer). A card whose brief is not cold-readable is not pulled;
   fix the brief first (title type, audience, channel, length, source material, acceptance).
3. Carry-over beyond capacity goes back to `Backlog` with a comment naming why, not into a second
   `This Week`.
4. One `## REPORT progress` on the Cadence card: pulled, carried, deferred, capacity used.

## During the week

- Writers work cards under `card-execute` rules inside a workflow board's lighter shape: `In
  Progress` -> `Review` with a `## REPORT qa`; `Review` is the reviewer's and the publish gate's
  list; `Published` carries the **live URL** or **send record** on the card.
- A card **past due** in `This Week` or `In Progress` is **stalled** (the sweep's `OVERDUE`
  finding wakes you): **re-plan** it on the card: a new due date with the reason, a new assignee,
  or back to `Backlog`; a due date never moves without a comment.
- **Publish gate**: publishing a page, sending a newsletter or posting to a channel is
  **customer-facing** and passes `human-gate` (`## DECISION NEEDED` with the mention, `Human
  Review` semantics inside `Review`) before the move to `Published`. A dev-site **preview is not**
  a gate and needs no human. Nothing is published without the recorded human answer on the card.

## Friday rollup

1. `planka_board_summary` for the week: **published** vs **planned** (by type), carried over,
   **overdue**, pulled from `Backlog`, cards added.
2. **Process line** for the week (from the `## SWEEP` comments and the `projects` dataset):
   **stalls this week** by rule, **mean time to recover**, human gates opened and answered and
   their wait, **sweep** and bounded-turn spend.
3. Post the **rollup** as `## REPORT progress` on the Cadence card with those numbers and the
   list of `Published` cards with URLs, then `sessions_send` the wiki **scribe** the card link: the
   scribe writes the throughput into `projects.md` and the Friday process line into
   `what-changed.md` in its `wiki-upkeep` run; you never write the wiki yourself. No chat digest.
4. Move `Published` cards older than 30 days to a `Published` archive section only if the Cadence
   card says so; the board itself is never archived.

## Tools this skill calls

`planka_list_projects` and `planka_create_board_from_template` (once, at creation),
`planka_create_list` (once, at Website board creation),
`planka_board_summary`, `planka_list_cards`, `planka_get_card`, `planka_move_card`,
`planka_set_due_date`, `planka_assign_member`, `planka_add_label`, `planka_create_comment`,
`planka_update_card` (Cadence card), `sessions_send` (writers, the scribe).

## `## STATE` fields this skill writes

Workflow-board cards carry no `card-state.v1` block; state is the list, the due date, the assignee
and the typed title. The Cadence card carries the `capacity:` and `publish rules:` lines.

## Rules

- Capacity is the Cadence card's number; exceeding it is a Cadence change, not an exception.
- Due dates are mandatory on `This Week` and `In Progress`; an undated card there is a defect.
- The publish gate is never skipped for speed; previews are free.
- The scribe writes the wiki; the rollup is the source, not the page.

## Verification

- The board sits in the department lead's Planka project (or `Cross-department`).
- Monday: `This Week` holds at most capacity, every card dated and assigned; a `## REPORT
  progress` on the Cadence card names pulled, carried, deferred.
- Friday: the Cadence card has the rollup with published vs planned, overdue and the process
  line; `projects.md` shows the throughput after the scribe's next run.
- No card reached `Published` without a recorded human answer on it.
