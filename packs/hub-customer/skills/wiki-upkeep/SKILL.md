---
name: wiki-upkeep
description: >-
  The front door's (`main`) daily product-wiki upkeep (ADR-006, Fleet Operations Guide section 13): read what merged
  across the platform, fleet and packs repositories and what the Control API did in the last 24 hours
  (`GET /api/digest`), read the current product wiki pages through the docs proxy
  (`GET /api/docs/list`, `GET /api/docs`), decide which pages a FUNCTIONAL change affects (new or
  changed capability, module, policy, product behaviour), put short source excerpts on the card, and
  open coding-runner PRs against the docs repository (`wiki/**`) whose runner writes the pages from
  those excerpts, for the reviewer seat's review and the Control API's auto-merge. Use on the
  `hub-wiki-upkeep` cron (13:00 UTC), when a human asks "update the wiki" or "what changed for
  customers", or after a busy day. Do NOT use it to post a chat digest, to review code, to edit the
  Fleet Operations Guide or runbooks (hub-docs-authoring), or to change anything but wiki pages.
metadata:
  owner: hub-admin
  version: 2.1.1
  verification: fixtures/wiki-upkeep.eval.yaml
  origin: "replaces daily-digest (hub pack 0.1.2): the wiki, not a chat post, is the daily output (Casey, 2026-09-21); hub-customer 0.1.0: three role seats (main, engineering, reviewer), no persona names"
---

# Wiki upkeep (keep the product wiki true)

The product wiki (the docs repository, named `{DOCS_REPO}` in your MEMORY.md; directory `wiki/`) is the functional, customer-facing
source of truth for what the platform is and does: humans use it for blogs, learning-hub pages,
diagrams, product and sales work; the spoke agents read it through the Docs site and the RAG index. It
stays current because you rewrite the affected pages every day from what actually merged. The Control
API computes the facts (the digest); you supply the judgment and the prose. Nothing here needs a shell,
a GitHub credential or cluster access. You never merge: the `reviewer` seat reviews, and the Control API merges an
approved wiki PR after CI (the only merge it ever makes).

## Tool

`control_api_request {method, path, body?}` (hub pack plugin `control-api`): calls the Control API
with **your** token (`hub-agent:main` on the `hub-wiki-upkeep` cron). Scopes used: `digest:read` (or `telemetry:read`),
`tenants:read` (docs proxy), `repos:read`, `runners:create`, `runners:read`.

## Style guide (the page contract; the full text is `wiki/README.md`)

- One page per capability. Every page: YAML front matter (`title`, `summary`, `changed: YYYY-MM-DD`),
  an H1 title, one italic summary sentence, then exactly these H2 sections in order: **What it is**,
  **Who it's for**, **What it does**, **How to use it**, **Limits**, **Changed on**. `whats-new.md`
  and `README.md` are the only exceptions.
- Plain language, present tense, non-technical reader first. No code blocks, no shell commands, no
  API paths (name a route in words), no internal hostnames, IP addresses, bucket or project names,
  image digests, secret names or token values. Persona names and tenant display names are fine.
- Technical depth is a link, written as a repository path (`axle: docs/runbooks/<name>.md`).
- Anything not built yet is labelled "planned"; never describe planned things as live.
- "Changed on" is a dated list, newest first, each line naming its source
  (`- 2026-09-21 — <what changed> (an earlier platform change / ADR-006 / status note <file>)`).
- Rewrite the WHOLE page (the runner replaces the file from the cited sources); keep every fact that is still true,
  keep the existing "Changed on" lines, add yours on top. Aim for 2 to 6 KB. The hard limit is **12,288 UTF-8 bytes per capability page**,
  including front matter and all retained history. `whats-new.md` is exempt from the size cap.
  Condense repeated current-state prose before adding facts; never delete existing history to fit.

## Procedure

1. **Read the digest.** `control_api_request GET /api/digest` (default window: the last 24 h). For a
   custom window add `?since=<iso>&until=<iso>` (max 14 days); when a human says "the last 6 hours",
   compute `since` from the current time and pass it. Note per PR: `repo`, `number`, `title`,
   `mergedAt`, `changedPaths.groups`; `practiceChanges[]` (kind, path, section); `events.byResource`
   (a `breakglass.*` or `token.*` event a human did not announce is worth a line in
   `hub-agents-and-governance.md` only if it changed a rule; otherwise it is not wiki material);
   `errors[]` (a repository the API could not list: say so in the PR body).
2. **List the wiki.** `control_api_request GET /api/docs/list?repo=<docs repo>&path=wiki` gives the
   current page set (`entries[].name`). Read `wiki/README.md` once (the style guide and page list).
3. **Decide: functional or not.** For each merged PR ask: does a customer, a sales colleague or a
   spoke agent now experience the platform differently? **Functional** (wiki work): a new or changed
   module or module behaviour, a new or changed persona/pack capability, a new tier, budget rule,
   allowlist or routing policy, a new request kind or delegation bound, a governance or security
   rule, a new console surface (Pulse, Chat, Docs), a migration or onboarding step customers notice,
   a decision (ADR) that changes what the product is. **Not functional** (ignore): refactors, image
   or chart pin bumps, CI and test changes, internal tooling, dependency updates, status notes and
   runbooks that only describe how operators do something already documented, fixes that restore
   documented behaviour. When unsure, read the PR's changed-path groups again; if still unsure, it
   is not functional. A digest with no functional change means **no PR today**: record that and stop.
4. **Map changes to pages.** Each functional change touches one capability page (modules ->
   `modules.md` plus the module's own page; cost or model tiers -> `cost-management.md`; requests,
   reviewer, audit, stages -> `hub-agents-and-governance.md`; memory planes -> `memory.md`; Pulse
   -> `pulse.md`; migration and cutover -> `migration-and-onboarding.md`; security rules ->
   `security-and-data-boundaries.md`; packs and personas -> `personas-and-packs.md`; a brand-new
   capability -> a new page in kebab-case, listed in `README.md`) and always `whats-new.md`.
   Cap: at most **5 capability pages** plus `whats-new.md` per day; if more are affected, take the
   most customer-visible five today and list the rest under "Deferred to tomorrow".
5. **Read sources, then brief the rewrite.** `control_api_request GET /api/docs?repo=<docs repo>&path=wiki/<page>.md`
   for every page you will change (never write from memory). The coding runner checks out only the
   docs repository. It can read the existing wiki pages and `wiki/README.md`. It cannot read PRs,
   ADRs or status notes in the platform, fleet or packs repositories. For each cited source, read
   it yourself (`repo_read`, `repo_pulls`, or `GET /api/docs`) and put a short, bounded excerpt of
   the user-visible facts into the card BRIEF, keeping the citation. Measure the BRIEF against the
   **7,500-byte** ceiling. Source excerpts copied into the BRIEF become part of a public pull
   request: do not quote private content, hostnames, secrets, or other non-public text. If the
   excerpts do not fit, split the work into several cards, each with its own BRIEF under that
   ceiling. Dispatch those cards one after another: the next card goes out only after the previous
   pull request has merged. Only the final card updates `wiki/whats-new.md`. Earlier briefs say
   not to touch that file, and earlier cards do not own it. Full page content does not travel in
   the request: the BRIEF ceiling is smaller than one page's 12,288-byte budget. Tell the runner
   to read the existing pages and `wiki/README.md`, follow that style guide, preserve still-true
   facts and every "Changed on" line, mark planned work, and keep each capability page within
   12,288 UTF-8 bytes.
   The runner writes the full page from the excerpts: fold the change into the section it belongs
   to, update `changed:` in the front matter and add the "Changed on" line with the source. On the
   final card only, in `whats-new.md` add (or extend) the H2 for today's date, newest first, one
   bullet per change with its source in parentheses; keep older dates untouched.
   A VERIFY command the runner actually runs is only `npm ci`, `npm test`, or a Python test step.
   `node scripts/wiki-validate.mjs wiki` and `node scripts/wiki-index.mjs wiki <output-dir>` are
   refused as VERIFY commands, a prose VERIFY line is not run, and this seat has no shell. The
   docs repository `validate` check is what runs those two commands. The pull request stays a
   draft until that check on the pull request head SHA has concluded `success`.
   The docs repository `RUNNER_REPO_POLICIES` entry must set `draft: true` and `readyPaths`
   covering `wiki/**`. `task.draft === true` comes from `draft: true`. `POST /api/runners/<id>/ready`
   returns 403 when `readyPaths` is missing or does not cover every changed file.
   If a page cannot fit while preserving facts and history, defer it and report the blocker;
   do not submit another oversized rewrite or raise the validator limit.
6. **Brief the runner** against the docs repository. Use the non-final template for every
   card except the last card of the run. Use the final template for the last card, including
   a run that needs only one card.

   Non-final card:
   ```
   ## BRIEF
   wiki: <YYYY-MM-DD> — <n> pages from <m> merged changes
   Source: the cited pull requests in this brief
   Class: a — Control API merges after CI
   Playbook: feature
   Product wiki upkeep for <since>..<until> (skill wiki-upkeep, Fleet Operations Guide section 13).
   Read the existing pages and wiki/README.md. Follow that style guide. Preserve every still-true
   fact and every existing Changed on line. Mark planned work as planned. Keep each capability
   page within 12,288 UTF-8 bytes, including front matter and retained history. Write each listed
   page from the excerpts below. Full page content is not in this brief.
   Do not touch wiki/whats-new.md.

   Pages, citations and excerpts
   - wiki/<page>.md: <owner/repo>#<n> <title>
     Excerpt: <short user-visible facts from that source>

   Not wiki material (ignored)
   <one line: pins, CI, refactors, count>

   Deferred to tomorrow
   <pages, or none>

   Reviewer: governance (routine path wiki/**; checks each page against the sources above).
   Auto-merge: Control API after CI.

   ## SCOPE
   repo: <docs repo>
   ticket: wiki-<YYYY-MM-DD>-<card n>
   owns:
   - wiki/<page>.md

   ## VERIFY
   - the docs repository validate check on the pull request head SHA runs node scripts/wiki-validate.mjs wiki
   - the docs repository validate check on the pull request head SHA runs node scripts/wiki-index.mjs wiki

   ## BUDGET
   runner: coding
   budget_usd: <n>
   timeout_seconds: 1200
   ```

   Final card:
   ```
   ## BRIEF
   wiki: <YYYY-MM-DD> — <n> pages from <m> merged changes
   Source: the cited pull requests in this brief
   Class: a — Control API merges after CI
   Playbook: feature
   Product wiki upkeep for <since>..<until> (skill wiki-upkeep, Fleet Operations Guide section 13).
   Read the existing pages and wiki/README.md. Follow that style guide. Preserve every still-true
   fact and every existing Changed on line. Mark planned work as planned. Keep each capability
   page within 12,288 UTF-8 bytes, including front matter and retained history. Write each listed
   page from the excerpts below. Full page content is not in this brief.
   whats-new.md lists every functional pull request from this run, including changes written by earlier cards.

   Pages, citations and excerpts
   - wiki/<page>.md: <owner/repo>#<n> <title>
     Excerpt: <short user-visible facts from that source>
   - wiki/whats-new.md: <owner/repo>#<n> <title>
     Excerpt: <one line per change>

   Not wiki material (ignored)
   <one line: pins, CI, refactors, count>

   Deferred to tomorrow
   <pages, or none>

   Reviewer: governance (routine path wiki/**; checks each page against the sources above).
   Auto-merge: Control API after CI.

   ## SCOPE
   repo: <docs repo>
   ticket: wiki-<YYYY-MM-DD>-<card n>
   owns:
   - wiki/<page>.md
   - wiki/whats-new.md

   ## VERIFY
   - the docs repository validate check on the pull request head SHA runs node scripts/wiki-validate.mjs wiki
   - the docs repository validate check on the pull request head SHA runs node scripts/wiki-index.mjs wiki

   ## BUDGET
   runner: coding
   budget_usd: <n>
   timeout_seconds: 1200
   ```
   `control_api_request POST /api/runners {"cardId": "<id>"}`; keep the runner id. The BRIEF MUST cite at least one source (`owner/repo#N`, `ADR-00N` or a
   `docs/status/*.md` note) per page and include a short excerpt of that source: an unsourced wiki
   PR is refused by the reviewer by rule. The runner writes only the `owns:` paths under `wiki/**`
   for this repository.
   After dispatch, read `GET /api/runners/<id>` and continue only when `task.draft === true`. A
   missing `task.draft` field, a non-200 response, or a read error all count as not-draft. On
   not-draft, post `## REPORT blocked` on the dispatched card with the runner id, and do not
   report done.
7. **Follow once per later turn.** Read `GET /api/runners/<id>`. Continue only when
   `task.draft === true`. When the runner succeeded, take `pr.number` and `pr.url` from that
   record. Then read the pull request. The `:repo` path segment matches one segment only, so an
   unencoded `owner/name` returns 404. Use the short repository name in `REPOS_ORG`, or the
   URL-encoded form `<owner>%2F<name>`: `GET /api/repos/<owner>%2F<name>/pulls/<pr.number>`.
   Use `headSha` from that response, not `main`. In `checks.outcomes`, find the entry whose
   `name` is `validate`. Continue only when that entry exists and `state` is `success`. Read each
   changed page with `repo_read {repo: <docs repo>, path: wiki/<page>.md, ref: <headSha>}` (or
   `GET /api/docs?repo=<docs repo>&path=wiki/<page>.md&ref=<headSha>`). `pending` may be re-read
   on a later turn, at most two later turns. A non-200 pull read, `checks.unavailable`, or a
   missing, skipped, neutral, failed, or still pending `validate` entry after that bounded wait:
   do not mark the pull request ready, do not report done, and post `## REPORT blocked` on the
   dispatched card with `pr.url`. Only after `validate` is `success` on that `headSha`, mark the
   draft ready with `POST /api/runners/<id>/ready`. If that call is refused, post
   `## REPORT blocked` on the dispatched card and ask a human to mark the pull request ready.
   Do not leave the draft for review: drafts are skipped by review and auto-merge. Do not
   dispatch the next split card. After a successful ready call, read `GET /api/reviews?limit=20`.
   Use the review row whose `createdAt` is after that ready call, whose `prNumber` is this
   pull request, and whose `headSha` equals the current head. Ignore the earlier draft review row. If no such row
   exists yet, read again on a later turn. The reviewer seat's `verdict` is on that row; on `approve` the
   review record's `merge` field shows `merged` (or `skipped` with a reason) once CI has passed.
   `request_changes`: read the findings, read the pages again at `headSha`, brief one corrected
   runner with the same `ticket`; do not argue in the PR. A `failed` runner: read `result.log`,
   fix the brief, resubmit once, then escalate (a `support` request on tenant `hub`). Dispatch the
   next split card only after this pull request has merged.
8. **Record.** In `memory/<date>.md`: the window, the PRs judged functional and the pages they
   touched, the PRs ignored (count and kinds), the runner id and PR link, the review verdict and the
   merge state. Nothing else: the wiki is the curated layer; your notes only point at it.

## Rules

- One PR per card; a re-run for the same window without new merged PRs is a no-op (say so). Split
  into several cards only when the BRIEF excerpts would exceed 7,500 bytes. Dispatch the next card
  only after the previous pull request has merged. Only the final card updates `wiki/whats-new.md`.
- Accuracy over volume: a claim you cannot trace to a merged PR, an ADR or a status note does not go
  on a page. Quote numbers and names from the sources; never guess dates or PR numbers. Source
  excerpts copied into the BRIEF become part of a public pull request: do not quote private content.
- The wiki is customer-facing: never a secret value, a token, a hostname, an address, a bucket or
  project name, tenant business content, or an incident narrative with blame.
- The Fleet Operations Guide is not yours here: guide amendments come from `practiceChanges` /
  `guideProposal.ops` as a separate runner PR against the platform repo (`hub-docs-authoring`),
  human-merged.
- Do not post the digest to chat (`POST /api/digest/post` is ad-hoc, on a human's request only).
- If `GET /api/digest` or `GET /api/docs/list` answers 503, the Control API is not configured for
  it: file a `support` request for the coordinator seat and stop; no PR.

## Verification

- A digest with functional changes ends with one runner record per card (`repo` = the docs repo,
  owns paths under `wiki/`, `task.draft === true`) whose `pr.url` exists, a `validate` check on
  that pull request's `headSha` with `state` `success`, a review record with the reviewer seat's verdict,
  and on approve `merge.status: merged` plus `review.merged` in `GET /api/tenants/hub/audit`.
- A digest without functional changes ends with a memory note and no runner.
- Every rewritten page still has the six sections in order, front matter with today's `changed:`,
  and a "Changed on" line naming a source that appears in the PR body.

- Before marking ready or reporting done: complete capability pages are at most 12,288 UTF-8 bytes,
  retained history is intact, and `GET /api/repos/<owner>%2F<name>/pulls/<number>` (or the short
  repository name) shows a `checks.outcomes` entry named `validate` with `state` `success` for
  that `headSha`. That check runs `node scripts/wiki-validate.mjs wiki` and
  `node scripts/wiki-index.mjs wiki`. The docs repository policy has `draft: true` and
  `readyPaths` covering `wiki/**`.

## Related

`github-agent-lifecycle` (runner briefs and follow-up), `hub-docs-authoring` (guide and runbook PRs),
`cron-job-authoring` (the `hub-wiki-upkeep` cron shape: agent turn, `lightContext`, isolated session,
15-minute timeout).
