---
name: critical-review
description: "Independent review of a PRD (prd mode), an implementation plan (plan mode) or a coder's PR or a persona's technical artefact (code mode) by a persona or isolated session on a different model family than the author; one verdict comment `## REVIEW approve | changes | escalate` with reason tags and evidence; the reviewer never edits. Use when a card in QA or a planning card P2/P3 is assigned to you for review, or a tenant review is pending in the Control API. Do NOT use to implement, to review your own work, to merge, or as a blanket second look at R0 cards nobody asked you to review. Folds the shipped cross-review skill."
metadata:
  owner: axle-platform
  version: 1.2.0
  verification: fixtures/critical-review.eval.yaml
  origin: "new (spoke project workflow PRD v0.2 5.8, 5.2 phases 2 to 6, 6.1 C6; plan C03); folds cross-review (seed shared) and the adversarial passes of project-planning"
---

# critical-review (prd, plan, code)

One skill, three modes, one verdict shape, so humans read one verdict format everywhere (the same
shape the platform's PR reviewer posts). Names of lists, fields and shapes are in
`board-conventions`.

## Independence

- The reviewer runs on a **different model family** than the author and as a **different persona or isolated session** (the review lane of the pack's
  model matrix). The reviewer is **never the author** of what it reviews; a persona holding both roles on a card reviews nothing and says so
  in a `## REPORT question` to the owner.
- You receive the artefact and the acceptance criteria; you do not inherit the author's transcript
  or working notes. Read the artefact whole.
- The reviewer **never edits** what it reviews. Findings go in the verdict; the author fixes.
- If no different model family is available to you, say so on the card and move it to
  `Admin Review` through `human-gate`; a review is never faked.

## Procedure

1. **Open the card** (`planka_get_card`, `planka_list_comments`): the `## ACCEPTANCE` list (or the
   planning card's exit criteria), the latest `## REPORT`, the `fix_cycle`. Move the card to
   `In Progress` if it is a planning card assigned to you; QA cards stay in `QA` while reviewed.
2. **Open the evidence yourself**: every pointer in the report's `acceptance:` lines (document,
   PR diff, dashboard, page, record). A criterion whose evidence you could not open is
   `missing-evidence`, not `pass`. A **repository document** (documents provider `repo`: the EPIC
   link is `<owner>/<repo>:<path>`, the report names the PR and its branch) is read whole with
   `repo_read {repo, path, ref: <the PR branch>}` while its PR is a draft (or at `main` once merged).
3. **Run the mode checklist** (below). Deterministic gates first where they exist (tests, lint,
   validation results in the report); a red gate is `verify-fail` without further reading.
4. **Tick the checklist** (`planka_set_checklist_item`) for the criteria that pass; leave the rest.
5. **Post one verdict** (`planka_create_comment`), then **move** (`planka_move_card`):

   ```
   ## REVIEW <approve | changes | escalate> [reason tag]
   criteria: one line per acceptance criterion, pass | fail, what was opened
   reasons: blocking findings with evidence (file and line, link, quote), then non-blocking
   next: Done | back to In Progress (fix_cycle N of max) | Admin Review
   ```

   - `approve`: every criterion passes on evidence you opened -> `Done`. In plan mode also set
     `plan_lock_at` on the EPIC block (`planka_update_card`); in code mode `Done` needs the PR
     **merged** and re-checked (below).
   - `changes` with a reason tag: `verify-fail` (a criterion fails), `missing-evidence`,
     `constraint-breach` (outside `## OWNS`, brand or legal rule broken, budget exceeded),
     `unsafe` (secret, policy loosening, destructive step, customer data), `scope-creep`
     -> back to `In Progress`; the author's `fix_cycle` goes up by one. `changes` loops
     **at most twice**; the third would-be `changes`, or any `unsafe` you cannot see fixed by
     the author alone, is `escalate`.
   - `escalate` -> `Admin Review` through `human-gate` with the verdict as the decision text.

## Mode checklists

**prd mode** (planning card P2, the P1 document): the **right problem** in the users' terms;
explicit **non-goals**; **measurable success** metrics with evidence; **risk class** stated with a
reason; **alternatives** considered and rejected with reasons; **no invented facts** (every current-
state claim has a source or is marked needing confirmation); actors and constraints present;
nothing customer-confidential or infrastructural in the document.

In prd and plan mode the verdict lives **on the card only**: a repository document's draft PR gets no
review decision from you; its author marks it ready after your `approve` and the platform reviewer
merges it (`prd-draft`, section "Repository documents").

**plan mode** (planning card P3, the plan document): the P0 section is filled with sources and an
exit; the cards **tile** the deliverable with **no gap** and no **ownership overlap** (pairwise
disjoint `## OWNS`, or ordered under `pipeline`); **each acceptance criterion checkable** (a
command, a validation, an openable artefact); **cost tables** present and plausible (per-card rows
with tier summed to the estimate, cap at least the estimate, a monthly run cost with a basis); the
**topology matches** the breakdown (a merge card under `owner+contributors+merge`, one active
card under `pipeline`, fan-out at or under 5); **human edges** only for over-estimate,
customer-facing steps or human-only blockers; **rollback** per risk; closeout and retro units exist.

**code mode** (a `lane:coder` card's PR through the Control API, or a persona's technical
artefact): `control_api_request GET /api/tenants/<slug>/reviews?status=pending` to find the review
bound to the card's runner, `GET /api/tenants/<slug>/reviews/<id>/diff` to read the **whole diff**;
check **correctness against acceptance criteria** (each criterion against the diff and the
report's evidence), **scope creep** (files outside the card's `## OWNS`, unrelated changes),
**leaked secrets** (keys, tokens, hostnames, credentials in code, config or tests), **policy
loosening** (admission, network, tool allowlists, repository allowlists, review or merge rules),
**tests** (written first per the plan, present and green in the PR checks). Decide with
`control_api_request POST /api/tenants/<slug>/reviews/<id>/decision {event: "approve" |
"request_changes" | "comment", body: "<the verdict text>"}` and post the same `## REVIEW` on
the card. The Control API merges routine paths on approve plus green checks; anything else a
human merges. A card is **never done because a PR exists**: `Done` requires the PR merged and the
acceptance criteria re-checked on the merged result, so `approve` in code mode moves the card to
`Done` only after the merge is recorded; until then it stays in `QA` with the verdict.

### Lesson PRs (code mode, body carries a `lesson:` trailer)

A **lesson PR** teaches the fleet what a run learned: its body ends with a `lesson:` trailer. It is
`approve` only when all five checks hold; otherwise `request_changes` naming the check that failed.

1. **Lessons cited**: the body cites at least two lesson ids, or one lesson labelled `promote`. Read
   each one yourself (`control_api_request GET /api/lessons/<id>`); an id you could not open is
   `missing-evidence`.
2. **Fixtures only grow**: the diff only adds eval fixture assertions or cases. It **never removes
   or weakens** one; a removed assertion is `request_changes` regardless of anything else (PRD D11).
3. **One artefact**: the diff touches **one artefact** — one SKILL.md, one persona file, one wiki
   page or one guide section — plus its fixture. More than one is `scope-creep`.
4. **No tenant content**: no tenant names, hostnames, ids, e-mail addresses or business facts.
   Procedures only; anything else is `unsafe`.
5. **The fixture encodes the symptom** the lessons describe: a reader can see which failure the
   added assertion would catch. A case that restates the doctrine without the symptom fails here.

## Tools this skill calls

`planka_get_card`, `planka_list_comments`, `planka_set_checklist_item`, `planka_create_comment`,
`planka_move_card`, `planka_update_card` (`plan_lock_at`, the author's `fix_cycle`);
`control_api_request` (tenant reviews: list, diff, decision); the document provider's read tools
(`repo_read` for a repository document).

## `## STATE` fields this skill writes

| Card | Field | When |
|---|---|---|
| EPIC | `plan_lock_at` | plan mode `approve` |
| reviewed card | `fix_cycle` | +1 on each `changes` |
| reviewed card | `status` | `done`, `in-progress` or `human-review` with the move |

## Rules

- One verdict per review round, always with evidence you opened; "looks fine" is not a verdict.
- Review is per card and per artefact; no blanket second review of R0 cards.
- Never edit, never merge, never push. Never approve what you cannot open.
- The verdict names only what the acceptance criteria and the mode checklist cover; taste is
  non-blocking and labelled so.
- A lesson PR that passes the five checks on a routine path is approved like any routine PR; the
  merge stays with the control plane.

## Verification

- The reviewed card has exactly one `## REVIEW` per round, by a persona other than the author, and
  its checklist ticks match the `criteria:` lines.
- A `changes` verdict carries a reason tag; no card has more than two `changes` rounds without a
  `Admin Review` move.
- In code mode the Control API review record shows the same verdict as the card comment.

## The reviewer seat

Every Axle gateway carries a standard `reviewer` persona on the review model lane (spoke-base
0.3.0). It is the default critic for plan and prd mode and the default QA reviewer for code mode
unless the EPIC names another persona on a different model family. A runner PR review reaches the
seat as a Control API wake; the verdict goes back through `POST .../reviews/<id>/decision` and the
`## REVIEW` comment on the card. The seat never implements; `engineering` (or the department
persona) fixes.

## Changed on

- 2026-10-18 — Lesson PR checklist (fleet self-improvement F6, D11).