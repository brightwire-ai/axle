---
name: plan-document
description: >-
  Write a plan or a PRD for a change to the platform, a module, a site or a workflow, and hand it
  over as a DRAFT pull request against the platform repository (`docs/plan/**`, `docs/prd/**`;
  status drafts `docs/status/**`) through a coding runner, with every section's sources cited.
  Research first with the repository tools (`repo_list`, `repo_tree`, `repo_search`, `repo_read`,
  `repo_pulls`), your memory (`memory_search`, MemPalace) and the product wiki (`GET /api/docs`),
  write from `docs/templates/plan-template.md` or `prd-template.md` (P0 research phase, work
  breakdown, dev and run cost estimate), brief ONE runner, and answer in chat with the PR link.
  Use when a human asks "draft a plan", "write a PRD", "plan how we would…", "propose a design for…".
  Do NOT use it to change code, charts, fleet values or policies (those are the coordinator seat's or
  a Stage-3 matter), to edit the Fleet Operations Guide or runbooks (`hub-docs-authoring`), for the
  product wiki (`wiki-upkeep`), or to merge anything: a human marks the draft ready and merges.
metadata:
  owner: hub-admin
  version: 1.4.3
  verification: fixtures/plan-document.eval.yaml
  origin: "new in hub pack 0.1.4 (ADR-006 Stage 1 planning work from hub chat; Casey, 2026-09-21); 1.1.0 Spoke check per work-breakdown row (Casey 2026-10-19); 1.2.0 the chat line uses the color and, when a human must act, the two handles; 1.3.0 AP1 mentions human @<hub admin> only, never @hub-admin-assistant"
---

# Plan document (research, write, draft PR)

A plan says how a change would be made and proved; a PRD says what and why. Both are documents in
the platform repository (`{AXLE_REPO}`: `docs/plan/<topic>-plan.md`, `docs/prd/<topic>-prd.md`), so
they are reviewed like code, versioned, and readable by every seat. You research from what is
actually in the repositories, never from memory alone; the runner writes the document whole from the
template and the BRIEF; a coding runner opens it as a **draft** PR; Gabriela reviews it against the sources you
cite; a **human** marks it ready and merges. You never merge, never push, never touch code paths.

## Tools

| Tool | Use |
|---|---|
| `repo_list` | the repositories you may read (Control API allowlist); call once per task |
| `repo_tree {repo, path?, ref?}` | find the files worth reading (directories first) |
| `repo_search {repo, q}` | locate code or text by words or GitHub qualifiers (`path:`, `language:`); one line, no `repo:`; ten searches a minute for the whole hub, so search to locate, then read |
| `repo_read {repo, path, ref?}` | one text file (<= 256 KiB; secret-shaped strings arrive as `[redacted:<rule>]`); the header tells you how to cite it: `owner/repo:path` |
| `repo_pulls {repo, state?}` | what is already open or recently merged, so the plan does not duplicate work |
| `control_api_request GET /api/docs?repo=&path=` | the Fleet Operations Guide, runbooks, fleet files, wiki pages (`GET /api/docs/list?repo={DOCS_REPO}&path=wiki`) |
| `memory_search`, `mempalace_*` | what this team already decided or learned; a `legacy-hub/` or `mempalace-legacy` hit is history, labelled as such |
| `control_api_request POST /api/runners` | the one write: the draft PR |

Scopes used: `repos:read`, `tenants:read`, `runners:create`, `runners:read`.

## Procedure

1. **Scope the ask in one paragraph.** Restate the change, who it is for, what it replaces, and the
   constraints the human gave ("cover blog, newsletter and human preview"). If a decision-blocking
   question exists, ask it once in the thread and continue with the stated assumption.
2. **P0 research (bounded: at most 25 tool calls, 3 searches per repository).** `repo_list`; for each
   relevant repository `repo_tree` at the root, then `repo_read` the README, the manifest or config
   that names the capabilities, and the two or three files the change hinges on; `repo_pulls
   {state: "all"}` on the target repository for in-flight or recent related work; `memory_search`
   for prior decisions; the wiki page of the capability (`GET /api/docs`). Keep a running list of
   what you read as `owner/repo:path`, one line each with what it established. Write the questions
   the plan depends on and answer them from what you read; an unanswered one is `blocked-human`,
   named in the document, never guessed.
3. **Read the template.** `GET /api/docs?repo={AXLE_REPO}&path=docs/templates/plan-template.md`
   (or `prd-template.md`). Keep every heading; delete the guidance comments; the P0 section is
   filled from step 2 and the plan below it is written after the research.
4. **Prepare the brief** (the finished document is 5–25 KB, above the 7,500-byte BRIEF ceiling).
   The runner writes the document whole from the BRIEF and the cited platform paths. Rules: every factual claim about the current state has
   a source in its row or paragraph (`owner/repo:path`, `owner/repo#N`, `ADR-00N`,
   `docs/status/<file>.md`); nothing not yet built is described as live; the work breakdown has one
   row per self-contained unit with a definition of done a reviewer can check and a **Spoke check**
   (spoke, test message, expected result, run with `spoke-acceptance-test`; or `human: <who> —
   <why>` when the effect needs a signed-in person or a channel post; or `none: <why>` for a change
   no spoke sees); the **cost estimate**
   has a development line (LLM spend, runner minutes, human hours) and a monthly **run cost** line
   with the basis for each number and the cap (1.5 x); risks name a rollback; open questions for a
   human are listed once. Use `<slug>`, `<project>`, `<org>` in examples; never a hostname, address,
   bucket or project name, image digest, secret name or value, or tenant business content.
   Status line: `draft (P0 research)`; the "Sources" section repeats every citation.
5. **Brief ONE runner** against the platform repository. The document is 5–25 KB, above the
   7,500-byte BRIEF ceiling, so the BRIEF carries the outline, the required headings, and short
   excerpts of sources the runner cannot read. The runner checks out the platform repository and
   writes the file from that BRIEF and the cited platform paths. Create a card whose description is:
   ```
   ## BRIEF
   docs(plan): <topic> — draft plan
   Source: the cited platform paths in this brief
   Class: b — a human marks ready and merges
   Playbook: feature
   Draft plan for <change>, requested by <human> on <date> (skill plan-document, ADR-006 Stage 1).
   Read docs/templates/plan-template.md (or prd-template.md). Keep every heading. Write the whole
   document. Every current-state claim cites a source. Nothing unbuilt is described as live.

   Summary
   <three lines>

   Sources per section
   - 2 Current state: owner/repo:path
     Excerpt: <short facts>
   - 3 P0 research: owner/repo:path, owner/repo#N
   - 4 Target design: ADR-00N, owner/repo:path
   - 7 Cost estimate: owner/repo:path (basis)

   Open questions for a human
   <list or none>

   Reviewer: governance (routine docs/**). Draft PR: a human marks it ready and merges; the Control API never merges it.

   ## SCOPE
   repo: <platform repo>
   ticket: plan-<YYYY-MM-DD>-<topic>
   owns:
   - docs/plan/<topic>-plan.md

   ## BUDGET
   runner: coding
   budget_usd: <n>
   timeout_seconds: 1200
   ```
   `timeout_seconds: 1200` is the coder-dispatch budget for a run that reads several sources.
   A named-file change that reads one file stays at 600.
   Before the POST, read the fleet repository `hub/values.yaml` with `repo_read` or
   `GET /api/docs`, and find the platform repository entry under `runners.repoPolicies`.
   That file is the readable source of `RUNNER_REPO_POLICIES`. The dispatch body cannot set
   draft. If that entry is readable and does not set `draft: true`, post `## REPORT blocked`
   on the card naming the platform-repo runner policy, and do not POST. If `hub/values.yaml`
   cannot be read, continue to the POST.
   `control_api_request POST /api/runners {"cardId": "<id>"}`. The BRIEF MUST cite at least one
   source. The runner writes only the `owns:` path under `docs/plan/**`, `docs/prd/**` or
   `docs/status/**`. Measure the BRIEF against 7,500 bytes. Keep the runner id.
   After dispatch, read `GET /api/runners/<id>` and continue only when `task.draft === true`. A
   missing `task.draft` field, a non-200 response, or a read error all count as not-draft. On
   not-draft, post `## REPORT blocked` on the dispatched card with the runner id, and do not report the plan as opened.
6. **Follow once per later turn.** `GET /api/runners/<id>`: continue only when `task.draft === true`;
   `pr.url` when it succeeded (a `failed` runner: read `result.log`, fix the brief, resubmit once,
   then escalate). `GET /api/reviews?limit=5`: Gabriela's `verdict` and findings. On
   `request_changes`, revise the brief (re-read the sources she names), brief one corrected runner
   with the same `ticket` and `branch:` under `## SCOPE` equal to the first PR's branch so the PR
   updates; do not argue in the PR.
7. **Report in chat**, short: the PR link, one line on what the plan proposes, the cost estimate,
   the open questions for the human, and the color (`mattermost-comms`: red, yellow, or green, never
   a class name). Leave the pull request a draft. A human marks it ready and merges. When a human must merge
   it or a question blocks the work, the same post is the `hub-operating-reference` notice (mention
   the human hub admin `maintainers` / `@<hub admin>`, never the hub admin assistant, and the one ask).
   Long content stays in the PR (`mattermost-comms`).
8. **Record** in `memory/<date>.md`: topic, PR link, runner and review ids, the sources list, the
   open questions. Nothing else; the document is the curated layer.

## Rules

- One document, one PR, one card per run; a second document (a PRD next to a plan) is a second
  run and a second PR.
- The file name is what the human asked for; when a sibling document exists on the same topic
  (`repo_tree {repo: "{AXLE_REPO}", path: "docs/plan"}` or an open PR from `repo_pulls`), pick a
  distinct name (`<topic>-plan-hub.md`) and say so in the body so the two can be compared.
- Accuracy over volume: a claim you cannot cite does not go in; an estimate without a basis is
  labelled a guess.
- Never paste a token, a secret, a hostname, an address, a digest or tenant content; a `repo_read`
  answer with `redacted` in its header is telling you the file held something you must not repeat.
- Do not brief a runner against any other repository or path from this skill; do not `replace` or
  `append-line` an existing plan (that is `hub-docs-authoring`, human-merged).
- If `repo_list` answers 503 or a `repo_*` tool answers 403 for a repository you need, say which and
  file a `support` request on tenant `hub` for the coordinator seat; write the plan from what you
  could read and mark the gap.

## Verification

- Before the POST, the fleet `hub/values.yaml` `runners.repoPolicies` entry for the platform
  repository is read when that file is readable. A readable entry that does not set
  `draft: true` posts `## REPORT blocked` on the card and does not POST. If the file cannot
  be read, the post-dispatch `task.draft === true` check is the draft gate.
- The run ends with one runner record (`repo` = the platform repo, owns path under
  `docs/plan/` or `docs/prd/`) whose `pr.url` exists and whose PR is a draft; a review record with
  Gabriela's verdict; and a chat message carrying the PR link.
- Every work-breakdown row has a Spoke check (spoke, test message, expected result), or names a
  human verifier and why, or says `none` and why.
- The document keeps the template's headings, has a filled P0 research section, a cost estimate with
  a development and a run line, a Sources section, and every current-state row cites a source that
  also appears in the PR body.

## Related

`github-agent-lifecycle` (runner briefs and follow-up), `hub-docs-authoring` (guide, runbooks, status
notes by PR), `project-planning` (the PRD-first, critic-reviewed pipeline the spoke teams use),
`wiki-upkeep` (the product wiki), `mattermost-comms` (short message, long document),
`spoke-acceptance-test` (runs each row's spoke check before Done).
