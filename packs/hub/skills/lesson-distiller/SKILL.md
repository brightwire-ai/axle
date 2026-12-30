---
name: lesson-distiller
description: >-
  Weekly DRY RUN over the Control API lessons queue: read open lessons, cluster them by
  dedupeKey, and for each eligible cluster open at most one draft runner PR that fixes one
  artefact and adds one eval fixture case, then move every lesson in the cluster to
  `proposed`. Use on the hub-lesson-distiller cron or when asked to distil the lesson
  backlog. Do NOT use to merge anything, to bump a pack version, to regenerate `files:`,
  or to act on a single one-off lesson that no other spoke has seen.
metadata:
  owner: engineering
  version: 1.1.1
  verification: fixtures/lesson-distiller.eval.yaml
  origin: "new in fleet self-improvement F5 (the fleet self-improvement PRD); the proposal half of the lessons loop whose intake is support-triage (F3c)"
---

# Lesson distiller (weekly dry run)

This is a **dry run**: every proposal leaves the fleet as a `draft` PR for a human to read. It
proposes; it never lands anything. The run is capped and it is allowed to do nothing.

## Inputs

- `control_api_request GET /api/lessons?status=new` and `GET /api/lessons?status=clustered` —
  the open backlog. Each row: `id`, `slug`, `source`, `dedupeKey`, `recurrence`, `spokesSeen`,
  `labels`, `summary`, `artefact`, `status`.
- `control_api_request GET /api/lessons/stats?days=7` — the header of the run note (lessons
  filed, by source, by status over the window).
- `repo_read` / `repo_search` on the packs repository for the artefact a cluster names: you
  verify the claim against the real file before you propose a change to it.

Read only these. A lesson whose claim the file does not confirm is **skipped with that
evidence**, never proposed.

## Cluster by dedupeKey

Group every open lesson by `dedupeKey`. The cluster carries the highest `recurrence` and the
union of `spokesSeen` and `labels` of its members. Then classify:

| Class | Test | Action |
|---|---|---|
| **eligible** | `recurrence >= 2`, **or** `spokesSeen >= 2`, **or** any lesson in the cluster carries the label `promote` | Propose: one draft PR, then decide every member `proposed` |
| **not yet** | One lesson, one spoke, no `promote` label | Leave it `new` / `clustered`. It waits for a second sighting; list it in the run note under "not yet" |
| **skip** | The cluster's `dedupeKey` already has a lesson in status `rejected`, the artefact does not confirm the claim, the fix is a policy, secret or cluster change, or the cap is reached | No PR, no decide. Name the reason in the run note |

**Rejected keys.** Never re-propose a cluster whose `dedupeKey` already has a lesson in status
`rejected` — the fleet has already answered that question. The one exception is **new
evidence**: a lesson in the cluster filed *after* the rejection (compare its `createdAt` with
the rejected lesson's decision). Say "new evidence since <rejected lesson id>" in the PR body
when you use the exception.

## Propose, in descending recurrence order

Rank the eligible clusters by `recurrence`, highest first, then work that ranked list in order:

1. Open **at most ONE** runner PR for the cluster at the top of the remaining list (body below).
2. Decide every lesson in that cluster `proposed` before you move on to the next cluster.
3. **STOP after the fifth** PR of this run. Do not open a sixth, however many eligible clusters
   are left: list each one in the run note under "deferred (cap)" with its `recurrence`, leave it
   untouched — no decide, no partial PR — and it is first in line next week.

The cap counts PRs opened in this run, not lessons: one PR carrying four lessons spends one of
the five.

Create a card for the cluster, then dispatch it:

```
## BRIEF
<skill>: <the symptom in one line>
Source: <owner/repo#N, ADR-00N or docs/status/<date>-<note>.md>
Class: b — a human reads the draft
Playbook: feature
<what the lessons report, and what this changes>

Evidence: recurrence <n>, spokes <slugs>, lessons <ids>.

Dry run (fleet self-improvement F5): draft until a human reads it.

lesson: <id>,<id>

## SCOPE
repo: <packs repo>
ticket: lesson-<dedupeKey>
owns:
- <one artefact>
- <one eval fixture>

## BUDGET
runner: coding
budget_usd: <n>
timeout_seconds: 1200
```

`control_api_request POST /api/runners {"cardId": "<id>"}`. The rules the card must satisfy:

- **One proposal.** The card owns one artefact path and one eval fixture path. The artefact
  is one skill file, one fixture, or one doc. When the artefact is that fixture, `owns:`
  lists the fixture once. The runner changes only the owned paths: it fixes the artefact
  and adds one eval case to the owned fixture, so the next regression fails the eval
  instead of reaching a spoke. Not a second artefact, not a refactor, not a rename across
  the pack.
- **Cites a source**: `owner/repo#N`, an ADR, or a `docs/status/*.md` note. An unsourced
  proposal is refused by the reviewer by rule.
- **Ends with the trailer** `lesson: <comma-separated lesson ids>` as the last line of the
  BRIEF — that trailer is how the Control API ties the PR back to the lessons it answers.
- **Draft is owned by the packs repo's runner policy** (`draft: true` in its
  `RUNNER_REPO_POLICIES` entry, which the Control API applies as `task.draft`). The dispatch
  body cannot set it. If the packs repository runner policy is readable, confirm that entry
  has `draft: true` before dispatch. After dispatch, read `GET /api/runners/<id>` and continue
  only when `task.draft === true`. A missing `task.draft` field, a non-200 response, or a read
  error all count as not-draft. The returned `body` text is not the draft flag. On not-draft,
  cancel the job if this token can (`POST /api/runners/<id>/cancel` is hub-principal only; a
  hub-agent token cannot), post `## REPORT blocked` on the dispatched card naming the runner
  id and the packs-repo runner policy, do **not** move the cluster's lessons to `proposed`,
  and stop dispatching further clusters in that run. Recheck `task.draft === true` before
  deciding the lessons as `proposed`.

Then, for **every** lesson in that cluster:

```
control_api_request POST /api/lessons/<id>/decide  {"status":"proposed","proposalPr":"owner/repo#N"}
```

Decide only after the runner returned a PR link. A cluster with a PR but undecided lessons is
the one failure mode that makes the next run propose the same thing twice.

## Cap: 5 proposals per run

At most **5** proposals in one run (PRD D4). Work down the eligible clusters in descending
recurrence order and stop when the fifth PR is open; every eligible cluster below the line is
listed in the run note as "deferred (cap)" with its recurrence, and is untouched — no decide,
no partial PR. Say in the run note that the cap was reached.

## Red lines (until P2 lands)

Draft PRs only until the programme's P2 (yellow promotion) lands. From this skill you never:
merge anything, mark a PR ready, bump a pack `version:`, regenerate the `files:` section, write
a secret or a token, write to a cluster, or touch a lesson that is not in a cluster you just
proposed. Reviews and merges belong to the reviewer seat and a human.

## Run note

One comment on the programme board card **F5** (card `1882037239223944680`,
`planka_create_comment`), with:

- the header from `GET /api/lessons/stats?days=7` (window, lessons filed, by source);
- **clusters seen**: `dedupeKey`, recurrence, spokes, class;
- **proposals opened**: PR link + the lesson ids it carries, one line each;
- **skipped clusters**: one line each with the reason (rejected key, unconfirmed claim, cap);
- **spend**: tokens and requests for the run.

Nothing eligible: post the note anyway (it is the evidence the run happened) and reply
`NO_REPLY`.

## Verification

- Every PR this skill opened is a draft (`task.draft === true` on `GET /api/runners/<id>`),
  owns one artefact path and one eval fixture path (the same path when the artefact is the
  fixture), changes only those owned paths, adds one eval case, and ends with a `lesson:`
  trailer.
- Every lesson in a proposed cluster reads back `proposed` with the same `proposalPr`.
- No run opened more than 5 proposals, and no rejected `dedupeKey` was re-proposed without new
  evidence.

## Changelog

- 2026-12-29 — Card-only dispatch: SCOPE, BUDGET and BRIEF live on the card; draft comes from
  the packs-repo runner policy; after dispatch, continue only when `task.draft === true`.
- 2026-10-21 — Dry run procedure stops after the fifth proposal (PRD D4).
- 2026-10-18 — New skill: the weekly dry run of the lessons loop (fleet self-improvement PRD
  F5); intake stays in `support-triage` (F3c). Draft proposals only, cap 5, run note on card F5.
