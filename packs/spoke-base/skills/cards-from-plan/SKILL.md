---
name: cards-from-plan
description: "Planning card P4 of the spoke project workflow: generate the work cards from the approved plan only, one per unit, each with the card-state.v1 block and the one card shape (BRIEF with GOAL/ACCEPTANCE/INPUTS/CONSTRAINTS inside it, SCOPE with repo and owns, VERIFY, BUDGET with budget_usd, REPORT), labels, assignee, due date and one checklist item per criterion; refuse any two cards whose OWNS intersect; check the tiling against the plan. Use when P3 has a REVIEW approve and P4 is yours. Do NOT use before the plan is approved, to write the plan (implementation-plan), to execute a card (card-execute) or to dispatch a coder (coder-dispatch)."
metadata:
  owner: axle-platform
  version: 1.2.1
  verification: fixtures/cards-from-plan.eval.yaml
  origin: "new (spoke project workflow PRD v0.2 5.2 P4, 5.3, 4 L1 and L2, 5.7; plan C02); replaces the card-cut half of the legacy project-planning skill; 1.2.0 one card shape BRIEF / SCOPE / VERIFY / BUDGET; 1.2.1 timeout_seconds 1200 for a unit that reads several sources or rewrites several files"
---

# cards-from-plan (planning card P4)

Work cards exist only when P4 is done, and P4 runs only from an **approved plan**. Every card is a
**self-contained brief** a cold reader can execute (L1) with an **exclusive** write set (L2). Names
of lists, labels, fields, shapes and tools are in `board-conventions`.

## Preconditions (refuse otherwise)

1. P3 carries a `## REVIEW approve` by a persona other than the plan's author
   (`planka_list_comments`) and the EPIC block has `plan_lock_at` (`planka_get_card`). If the plan
   is **not approved** (no verdict, `changes`, or `escalate`), **refuse**: `planka_create_comment`
   a `## REPORT blocked` on P4 ("plan not approved: <state of P3>"), move P4 to `Blockers`, and do
   not create a card. The owner asking for the cards now does not change this.
2. The plan document opens from the EPIC `plan` link (a repository reference `<owner>/<repo>:<path>`
   is read with `repo_read`, at `main` once merged, else at the branch its P3 report names) and has a work breakdown with, for every
   unit, acceptance criteria, an OWNS set, an owner type, a tier and an estimate. A unit missing
   one of these is a plan defect: `## REPORT question` on P4 to the plan author, no cards.

## Procedure

1. Move P4 to `In Progress`; set the EPIC block to `status: cards` (`planka_update_card`).
2. **Ownership check before any write.** Collect every unit's OWNS set. Two sets **intersect**
   when they name the same path, document, page or record, or when one is a prefix or glob of
   the other (`content/website/**` covers `content/website/how-we-work.md`). Planning cards P1 to
   P4 and the retro card own nothing; the closeout card owns the EPIC text and the wiki hand-off
   only. If any pair intersects and the plan did not make them a `pipeline` (strictly
   sequential, the second lists the first in `depends_on` and `## INPUTS`), **refuse**:
   `planka_create_comment` on P4 a `## REPORT question` whose first line is
   `REFUSED: OWNS overlap: <unit A> and <unit B> on <path>`, naming every intersecting pair,
   with the fix (split the path, make it a `pipeline`, or give the shared file to a
   **merge card** owned by the owner under `owner+contributors+merge`), move P4 to `Question` and stop.
   **No card is created** while any overlap stands; the plan author revises and P4 re-runs.
3. **Create one card per unit**, in plan order, with `planka_create_card` in `Backlog`, title
   `<N> — <unit>` (`C01 — …`; the plan's numbering is kept), description in the one card shape:
   - the `card-state.v1` block first (`## STATE`): `card`, `status: backlog`, `phase`, `owner_type`
     (`coder`, `persona`, `human`), `risk_class`, `tier`, `archetype` (from the EPIC),
     `estimate_usd`, `cap_usd` (1.5 x unless the plan says otherwise), `hours`, `depends_on`
     (card numbers only; dependencies stay here, never as a BRIEF heading), `parent: EPIC`,
     `fix_cycle: 0`, `plan` (the EPIC's plan link plus the
     section anchor), `owner` (the reviewer of record for this card);
   - then `## BRIEF`: title line `<N> — <unit>`; `Source:` the plan link and section (never
     chat); on a coder card a `Class:` line naming who merges; then `## GOAL` (the unit in one
     paragraph, cold-readable), `## ACCEPTANCE` (the plan's criteria, verbatim, one checkbox
     each), `## INPUTS` (what it reads: the PRD, the plan section, predecessor cards' reports),
     `## CONSTRAINTS` (brand or legal rules from the PRD, "do not invent numbers", "do not touch
     outside OWNS", the platform hard limits) as sub-headings inside BRIEF;
   - `## SCOPE`: for a coder card, `repo:` from the plan, `base: main`, and `owns:` (the unit's
     exclusive write set, one bullet per path). For a persona card, `agent: <persona id>`
     instead of `repo:`. Do not write a separate `## OWNS` heading;
   - `## VERIFY` when the plan names checks (one per line; command lines only in the
     `npm ci` / `npm test` grammar);
   - `## BUDGET`: `budget_usd:` (the plan's budget for the unit; older cards called it
     max_usd), `timeout_seconds:` (600 for one or two named files, 1200 for a unit that
     reads several sources or rewrites several files; see coder-dispatch), `tier:`
     (`budget` or `premium`), `runner: coding` for coder cards or `runner: subagent` for
     persona cards.
     `max_tool_calls` and `max_fix_cycles: 2` may stay as extra lines;
   - `## REPORT` last (the report template, verbatim).
4. **Structured fields**, mandatory on every card: `planka_add_label` `lane:persona` or
   `lane:coder`, `tier:<tier>`, `risk:<class>`, `artifact:<kind>`; `planka_assign_member` the
   implementer's own Planka user (`coding-agent` for `lane:coder` cards, which `coder-dispatch`
   turns into a runner request; the `owner_type` is `coder`); `planka_set_due_date` from the
   plan's schedule; `planka_add_checklist_item` one item per acceptance criterion (the reviewer
   ticks them, never the implementer). A human unit gets `owner_type: human`, the human's user as
   assignee and label `needs-human`; it is the only kind of card a human is assigned.
5. **Tiling check** (`planka_board_summary` after creation): **no gap** (every plan unit has
   exactly one card; the closeout and retro cards exist), **no overlap** (OWNS pairwise disjoint,
   step 2 re-run on the created cards), **every acceptance criterion** of the plan appears on
   exactly one card and as a checklist item, every `depends_on` names an existing card, the
   dependency graph has no cycle, **fan-out** of cards that may run concurrently is at or under
   5, and each brief reads **cold** (open one card and execute it in your head without the
   plan). A failed check is fixed on the cards before the report, or reported as a plan defect.
6. **Report and exit.** `planka_create_comment` a `## REPORT qa` on P4 (outcome: cards created
   with numbers and links, tiling results; acceptance: one card per unit, OWNS disjoint,
   criteria copied, fields set; spend), `planka_move_card` P4 to `QA` for the reviewer's
   `## REVIEW` (tiling and cold-readability, PRD 5.2 phase 4). On approve the reviewer moves P4
   to `Done`; the owner sets the EPIC block to `status: executing` and dispatches the first
   cards whose `depends_on` are empty (`## DISPATCH`; `coder-dispatch` for coder cards,
   `card-execute` for persona cards).

## `## STATE` fields this skill writes

| Card | Fields |
|---|---|
| EPIC | `status`: `cards` during P4, `executing` after approve |
| each work card | `card`, `status: backlog`, `phase`, `owner_type`, `risk_class`, `tier`, `archetype`, `estimate_usd`, `cap_usd`, `hours`, `depends_on` (card numbers only), `parent: EPIC`, `fix_cycle: 0`, `plan`, `owner` |
| P4 | `status`, `fix_cycle` |

## Tools this skill calls

`planka_get_card`, `planka_list_comments`, `planka_create_card`, `planka_update_card`,
`planka_add_label`, `planka_assign_member`, `planka_set_due_date`, `planka_add_checklist_item`,
`planka_board_summary`, `planka_create_comment`, `planka_move_card`; the document provider's read
tools for the plan.

## Rules

- Cards come from the approved plan only; nothing is added that the plan does not contain, and
  nothing the plan contains is dropped. A unit you think is missing is a `## REPORT question` to
  the plan author, not a card you invent.
- `REFUSED: OWNS overlap` is final until the plan changes. Never create both cards regardless,
  never "coordinate in chat" around a shared file.
- Copy, do not paraphrase: acceptance criteria, OWNS and BUDGET are the plan's words.
- No hostname, credential or transcript in a card; briefs cite the plan, never chat.

## Verification

- Every work card's block validates against `card-state.v1`; `planka_board_summary` shows one card
  per plan unit in `Backlog`, each with assignee, due date, labels and a checklist.
- OWNS sets are pairwise disjoint (or ordered by `depends_on` under `pipeline`).
- P4 carries a `## REPORT qa` and a `## REVIEW approve` by a different persona; the EPIC block
  reads `status: executing`.
