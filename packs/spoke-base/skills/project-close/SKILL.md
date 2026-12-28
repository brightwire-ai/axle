---
name: project-close
description: "Stage 8 of the spoke project workflow: run the closeout card (whole-project acceptance green, residuals filed as forked cards or accepted, retro card with stalls, review rounds, rework by tier, human interventions and cost variance, run cost handed to the wiki scribe by a `## REPORT` it reads), post the one completion mention of the requester on the EPIC, set the EPIC to done and archive the board. Use when every work card is Done and the closeout card is yours, or the sweep's NEAR_DONE finding wakes you. Do NOT use on workflow boards (they never close), before the work cards are Done, or to archive a board whose EPIC is not done."
metadata:
  owner: axle-platform
  version: 1.0.0
  verification: fixtures/project-close.eval.yaml
  origin: "new (spoke project workflow PRD v0.2 5.2 phase 8, 5.9, 7.3, 8, D6, D14; plan C03); replaces the legacy closeout checklist and topology scorecard"
---

# project-close (stage 8)

A project is not complete when the last work card is Done. Closeout is its own card, cut by the
plan, so it cannot be left for later. Names of lists, fields, shapes and tools are in
`board-conventions`.

## Preconditions

`planka_board_summary`: every work card in `Done` with a `## REVIEW approve` by someone other than
its implementer; the **closeout card** assigned to you (the driving persona); the EPIC block at
`status: executing`. If a work card is not Done, closeout waits and says so in one comment; the
sweep's `NEAR_DONE` rule is what normally wakes this skill.

## Closeout checklist (the closeout card's `## ACCEPTANCE`)

1. **Whole-project acceptance**: the plan's whole-project criteria, one by one, each opened and
   ticked on the closeout card's checklist by the reviewer after your `## REPORT qa`; archetype
   defaults apply (dashboard: manifest published with `publicSafe` set correctly, dashboard
   validates and renders, three values reconciled against the source; memo: claims and legal pass
   recorded, send recorded on the card; website: live in production after the human publish
   review, preview and production snapshots match, link and performance checks pass).
2. **Residuals**: anything left undone or discovered is filed as a **forked** card (`residual`
   label, `fork_reason: residual`, parent = the card it came from, brief cold-readable) on this
   board before archive, or explicitly listed as accepted in the closeout report with the reason.
   Nothing is silently dropped.
3. **Retro card** (label `retro`, `planka_create_card` in `Done` after filling): **stalls by rule**
   and duration (from the `## SWEEP` comments), **review rounds** and their **reason tags**,
   **rework by tier** (reopened cards, fix cycles, follow-up cards per `budget` and `premium`),
   **human interventions** and why (every `## DECISION NEEDED` and its wait), **cost variance**
   (**window spend** `window_spend_usd` vs `estimate_usd` and `cap_usd`; `run_cost_monthly_usd` planned vs
   observed if measurable), **concurrent projects** in the window (so the variance can be read),
   and **one proposed process change** (a rule, threshold, template or skill change) for the
   monthly process review. Numbers come from the board and the `projects` dataset, not from
   recollection. File that process change once with `lesson_file` (source `retro`, symptom = the stall
   or rework it answers in one sentence, target = the skill, rule, threshold or template it changes,
   proposedChange = the change itself, scope `tenant`, evidence = the retro card link and the EPIC id),
   and note the returned lesson id on the retro card; a retro with no proposed change files no lesson.
4. **Wiki hand-off**: the shipped deliverable and its **run cost** reach the wiki through the
   **wiki scribe** persona of `wiki-upkeep`, never by your hand: post a `## REPORT qa` on the closeout
   card with lines the scribe reads (`shipped:` what and where; `run_cost_monthly_usd:`;
   `owner:`; `runbook or page:`; `retro:` link) and `sessions_send` the scribe the card link. The
   scribe writes `projects.md`, the cost line on `tools.md` or `operations.md`, and the
   `what-changed.md` line in its daily run; the reviewer approves. You never write wiki pages.
5. **EPIC**: `planka_update_card` the block to `status: done` (keep every other field; the
   sweep's last `window_spend_usd` stays as the record), rewrite `## STATUS` (closed on date,
   variance, residual cards, retro link), tick `## Definition of done`.
6. **Completion mention**: one `planka_create_comment` on the EPIC mentioning the requester and
   the named human with links (deliverable, retro, residuals) and one **completion line** in the
   origin thread. This is the second and last line the thread receives.
7. **Archive** (D14): `planka_archive_board`. The tool **refuses** unless the EPIC block reads
   `status: done` and you are the board owner; archived boards **stay readable** (history, retro,
   residual cards). Archive is the last act; a closeout card still in `QA` means the board is not
   yet archivable, and a request to archive early gets "not yet" with the missing item.

## Tools this skill calls

`planka_board_summary`, `planka_get_card`, `planka_list_comments`, `planka_create_card`,
`planka_add_label`, `planka_update_card`, `planka_set_checklist_item` (the reviewer, not you),
`planka_create_comment`, `planka_move_card`, `planka_archive_board`, `sessions_send` (the wiki
scribe, the reviewer), `lesson_file` (the retro's proposed process change).

## `## STATE` fields this skill writes

| Card | Field | Value |
|---|---|---|
| EPIC | `status` | `closeout` while the checklist runs; `done` before archive |
| residual cards | `card`, `parent`, `fork_reason: residual`, the copied fields | at filing |

## Rules

- Closeout is reviewed like any card: your `## REPORT qa`, the reviewer's `## REVIEW approve`,
  then `Done`; you do not tick the whole-project criteria yourself.
- The run cost is a number with a basis, on the retro and in the hand-off; "unknown" is written as
  such with who can measure it.
- One completion mention, one completion line; no summary post elsewhere.
- Never delete cards or comments at closeout; archive preserves them.

## Verification

- Board archived; EPIC block `status: done`; retro card present with every section; residual cards
  carry `residual` and a parent; the closeout card has `## REPORT qa` and `## REVIEW approve`.
- The wiki `projects.md` shows the project as completed with cycle time and cost variance after
  the scribe's next run.
