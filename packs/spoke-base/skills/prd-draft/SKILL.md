---
name: prd-draft
description: "Planning card P1 of the spoke project workflow: write the project's PRD (problem, goal, non-goals, actors, success metrics, constraints, risk class, alternatives) in the document system ENVIRONMENT.md names (a Drive or SharePoint document, or with documents provider repo a markdown file opened as a runner PR), link it from the EPIC state block, report on P1 and hand P2 to critical-review in prd mode on a different model family. Use when the EPIC is scoped and P1 is yours. Do NOT use for the implementation plan (implementation-plan), for a PRD a human asks for in chat outside a project board (hub skill plan-document), or to review a PRD (critical-review)."
metadata:
  owner: axle-platform
  version: 1.2.0
  verification: fixtures/prd-draft.eval.yaml
  origin: "new (spoke project workflow PRD v0.2 5.2 P1 and P2, 5.8, 7.4 D16; plan C02); replaces the PRD half of the legacy project-planning skill; 1.2.0 repository documents use a lane:coder child card and card-only dispatch"
---

# prd-draft (planning card P1)

A PRD says **what and why**; the plan says how. The PRD is a document in the **document system**
`ENVIRONMENT.md` names; the EPIC **links** it. With a Drive or SharePoint provider (a spoke)
**planning documents need no PR** (D12). With the `repo` provider (the hub) the document is a
markdown file in a repository and every version is a runner PR, reviewed on the card first and
merged by the platform reviewer after (section "Repository documents"). Names of lists, fields,
shapes and tools are in `board-conventions`.

## Procedure

1. **Read the EPIC** (`planka_get_card`): the state block, scope note, the questions and any
   human answers on the card. Move P1 to `In Progress` (`planka_move_card`) and set the EPIC
   block to `status: prd` (`planka_update_card`).
2. **Where to write.** `ENVIRONMENT.md` names `documents.provider` and its location.
   - `gdrive` or `sharepoint`: use that provider's document skill and tools; create
     `<Project title> — PRD` in the project's folder.
   - `repo`: the location is a folder URL `https://github.com/<owner>/<repo>/tree/<base>/<folder>`;
     the PRD is the file `<folder>/prd/<project-slug>-prd.md` in `<owner>/<repo>`, written through
     one coding runner (section "Repository documents"). Check the name is free first
     (`repo_tree {repo, path: "<folder>/prd"}`); a taken name gets a distinct suffix.
   - `none` or no line: stop. `## REPORT blocked` on P1 naming the missing configuration and file a
     `support` request (`spoke-fleet-comms` on a spoke; on the hub, a Planka card to the
     coordinator seat on `Hub operations`); do not write the PRD into a chat message or a card.
3. **Write from the template shape** (`prd-template`: the platform's `docs/templates/prd-template.md`,
   mirrored here as headings): status line and author; **problem** and goals with evidence of
   success; current state (verified, one source per row); P0 questions this PRD depends on;
   users and scenarios; requirements (functional, non-functional, out of scope as explicit
   **non-goals**); **success metrics**; decisions and **alternatives** rejected and why; **risk
   class** with the reason; risks and guardrails; rollout and verification; a **Seat plan** (below);
   open questions for the human. Keep the archetype's default definition of done in mind (dashboard: dataset manifest,
   dashboard validation, three reconciled values; memo: claims and legal pass, send record;
   website: live after the human publish review, preview and production match).
   **Seat plan** (gateway templates PRD F11, ADR-009 3): which department pack and which of its
   personas the project needs, one line per seat with the reason, or `none: the triad covers it`.
   A seat earns a place only when the work needs its accumulated memory, standing credentials or
   accountability (`delegation-tiers`, persistent specialist); one bounded deliverable is a
   harnessed ephemeral or a bare worker, not a seat. Never create a persona yourself.
4. **Do not invent** facts or numbers. Every claim about the current state names its source
   (a CRM record, a board, a wiki page, a document, a person asked on a date). A number you do
   not have is written as `<value> (needs confirmation)` with who can confirm it, or the PRD
   exits `blocked-human` on that question, asked once on the EPIC by mention (`project-intake`
   already asked the first round; add only what the writing surfaced).
5. **Link and report.** `planka_update_card` the EPIC block: `"prd": "<document link>"` (with
   `repo`, the reference `<owner>/<repo>:<folder>/prd/<project-slug>-prd.md`, valid before and
   after the merge). On P1:
   `planka_create_comment` a `## REPORT qa` (outcome: the document link, and with `repo` the PR
   link, its branch and the runner id; acceptance: sections
   present, sources named, risk class stated, non-goals explicit; spend), then `planka_move_card`
   P1 to `QA`.
6. **Hand to the reviewer (P2).** `planka_assign_member` P2 to the reviewer named on the EPIC (a
   persona on a **different model family** than you, never yourself), move P2 to `In Progress`,
   and `sessions_send` the reviewer: card P2 link, document link, "critical-review prd mode".
   The reviewer runs `critical-review` in **prd mode** and posts `## REVIEW approve | changes |
   escalate` on P2. You never approve your own PRD.
7. **On `## REVIEW changes`** (`planka_list_comments` on P2): revise the document in place (with
   `repo`: edit the child card, add `pr:` under SCOPE, dispatch again so the one PR updates), bump
   `fix_cycle` on P1's block, post a new `## REPORT qa` naming what changed, move P1 back to `QA`
   and P2 back to `In Progress` for re-review. **Max 2** cycles; the third `changes`, or an
   `escalate`, moves the EPIC to `Admin Review` through `human-gate`. On `approve`, P1 and P2 are
   moved to `Done` by the reviewer; with `repo` you then mark the PR ready (section "Repository
   documents", step 3); `implementation-plan` starts. If the approved Seat plan names seats, hand it
   (`sessions_send`, a packet naming the EPIC card) to the seat that holds Control API duties
   (`engineering` on a spoke; the chief of staff never calls `control_api_request` itself), which
   files **one `seat-activation` request per department** on the tenant's requests path:
   `{kind: "seat-activation", summary, payload: {department, personas: [...], card: "<EPIC link>"}}`.
   The hub's deployment seat lands the pack and pin PRs; the new seats arrive after one restart.

## Repository documents (`documents.provider: repo`)

The same steps for any repository-backed document of the planning cards (the PRD here, the plan in
`implementation-plan`). The platform's runner policy decides what you may write; the
repository's merge rules decide who merges (planning documents under `docs/**` are merge class
`a` on the hub: the platform reviewer's approve plus green checks, no human).

1. **Write one version = one `lane:coder` child card of P1** that you own. Title the BRIEF
   `docs(prd): {Project title}`. Put `Source:` lines, then the whole document inside a
   four-backtick fence. The Control API matches section headings in any letter case, so no
   line of the fenced document may be a one-word heading `## Brief`, `## Scope`, `## Verify`,
   `## Budget` or `## Owns` in any letter case; rename it (for example `## Scope and limits`).
   The placeholder rule covers the fenced document too: write `{slug}` style placeholders,
   never an angle-bracket word next to a `/`. The whole BRIEF stays under 64 KiB. Example:
   `````
   ## BRIEF
   docs(prd): Example Project

   Source: example-org/example-app:docs/projects/example/scope.md
   Source: example-org/example-app#42
   Class: a. Reviewer merges on approve plus green checks.

   ````
   # Example Project — PRD

   ## Problem
   …

   ## Goals
   …

   ## Scope and limits
   …
   ````

   ## SCOPE
   repo: example-org/example-app
   base: main
   owns:
   - docs/prd/example-project-prd.md

   ## VERIFY
   Document opens from the path
   Sources named in the PRD

   ## BUDGET
   budget_usd: 2
   timeout_seconds: 600
   tier: budget
   runner: coding
   `````
   Then `control_api_request POST /api/tenants/<slug>/runners` with `{"cardId": "<id>"}` (on the
   hub, the runners route). The BRIEF **cites its sources** (a brief without any is refused).
   Follow the runner (`GET .../runners/<id>`) to `succeeded` and its `pr.url`; a `failed`
   runner: read its log, fix the card, dispatch again once, then `## REPORT blocked`.
2. **Revise** by editing that same child card: update the fenced document, add
   `pr: <number>` under its SCOPE, and dispatch `{"cardId": "<id>"}` again. The PR updates and
   stays a **draft** (the working copy).
3. **After the card's `## REVIEW approve`**: `control_api_request POST /api/runners/<latest runner
   id>/ready`. The platform marks the draft ready and requests its PR review; the approve merges it.
   A 403 or 404 means the repository (or this platform) needs a human to mark it ready: say so on P1,
   one line, and continue.
   Check once on a later turn (`GET /api/reviews?limit=5`); a `request_changes` there is fixed like a
   card `changes` (step 2, then `ready` again).
4. Never paste a secret, hostname, address, digest or tenant content into the document or the card.

## `## STATE` fields this skill writes

| Card | Field | Value |
|---|---|---|
| EPIC | `status` | `prd` while P1 and P2 run |
| EPIC | `prd` | the document link |
| P1 | `status`, `fix_cycle` | `in-progress` -> `qa`; incremented per `changes` cycle |

## Tools this skill calls

`planka_get_card`, `planka_update_card`, `planka_move_card`, `planka_create_comment`,
`planka_assign_member`, `planka_list_comments`, `sessions_send` (also the Seat plan hand-off);
the document provider's tools
named by `ENVIRONMENT.md` (with `repo`: `control_api_request` for `POST /api/runners`,
`GET /api/runners/<id>`, `POST /api/runners/<id>/ready`, and `repo_tree` / `repo_read`).

## Rules

- **No PR** for a PRD in a Drive or SharePoint document system; the document system holds it and
  the EPIC links it. With `repo` the PR **is** the document's history: one PR per document, drafts
  while the card review runs, you never merge it. (A PRD a human asks for in chat, off the boards,
  is `plan-document`.)
- No hostname, credential, secret, message transcript or other tenant's data in the PRD.
- The PRD is reviewed by someone else, on another model family, before any plan is written.
- Under 25 KB; a longer PRD is two projects.

## Verification

- EPIC block has `prd` set and validates; P1 has a `## REPORT qa` with the document link.
- P2 is assigned to a persona different from the P1 author and carries a `## REVIEW` verdict.
- The document opens from the EPIC link and has every section of the template shape.
- With `repo`: one PR for the document, its body cites sources, and after the card approve the
  runner's `ready` call is on record (or a 403 / 404 is noted on P1).
