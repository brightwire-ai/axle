---
name: wiki-upkeep
description: >-
  The front door's (`main`) daily product-wiki upkeep (ADR-006, Fleet Operations Guide section 13): read what merged
  across the platform, fleet and packs repositories and what the Control API did in the last 24 hours
  (`GET /api/digest`), read the current product wiki pages through the docs proxy
  (`GET /api/docs/list`, `GET /api/docs`), decide which pages a FUNCTIONAL change affects (new or
  changed capability, module, policy, product behaviour), put the rewrite brief on a card in the one
  card shape, and dispatch ONE coding runner against the docs repository
  (`POST /api/runners {"cardId": "<id>"}`) with the sources listed per page, for the reviewer seat's
  review and the Control API's auto-merge. Use on the
  `hub-wiki-upkeep` cron (13:00 UTC), when a human asks "update the wiki" or "what changed for
  customers", or after a busy day. Do NOT use it to post a chat digest, to review code, to edit the
  Fleet Operations Guide or runbooks (hub-docs-authoring), or to change anything but wiki pages.
metadata:
  owner: hub-admin
  version: 2.1.0
  verification: fixtures/wiki-upkeep.eval.yaml
  origin: "replaces daily-digest (hub pack 0.1.2): the wiki, not a chat post, is the daily output (Casey, 2026-09-21); hub-customer 0.1.0: three role seats (main, engineering, reviewer), no persona names"
---

# Wiki upkeep (keep the product wiki true)

The product wiki (the docs repository, named `{DOCS_REPO}` in your MEMORY.md; directory `wiki/`) is the functional, customer-facing
source of truth for what the platform is and does: humans use it for blogs, learning-hub pages,
diagrams, product and sales work; the spoke agents read it through the Docs site and the RAG index. It
stays current because you rewrite the affected pages every day from what actually merged. The Control
API computes the facts (the digest); you supply the judgment and the prose. Nothing here needs a shell,
a GitHub credential or cluster access. You never merge: the `reviewer` seat reviews, and the Control API
auto-merge applies to an approved wiki PR after CI (the only merge it ever makes).

## Tool

`control_api_request {method, path, body?}` (hub pack plugin `control-api`): calls the Control API
with **your** token (`hub-agent:main` on the `hub-wiki-upkeep` cron). Scopes used: `digest:read` (or `telemetry:read`),
`tenants:read` (docs proxy), `runners:create`, `runners:read`.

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
- Rewrite the WHOLE page (the runner replaces the file); keep every fact that is still true,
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
   Cap: at most **5 capability pages** plus `whats-new.md` per day (SCOPE `owns:` at most 20
   paths); if more are affected, take the most customer-visible five today and list the
   rest in the BRIEF under "Deferred to tomorrow".
5. **Read, then brief the rewrite.** `control_api_request GET /api/docs?repo=<docs repo>&path=wiki/<page>.md`
   for every page you will change (never write from memory). Put the rewrite on the card in the
   style guide: fold the change into the section it belongs to, mark "planned" where the PR only
   prepares something, update `changed:` in the front matter and add the "Changed on" line with the source.
   In `whats-new.md` add (or extend) the H2 for today's date, newest first, one bullet per change with
   its source in parentheses; keep older dates untouched.
   Before briefing, measure the complete UTF-8 payload for every capability page against
   **12,288 bytes**. Include that exact byte budget in the runner brief. Require the runner to
   run `node scripts/wiki-validate.mjs wiki` and `node scripts/wiki-index.mjs wiki <output-dir>`
   on the resulting checkout before calling the PR ready. A byte count alone is not validation.
   If a page cannot fit while preserving facts and history, defer it and report the blocker;
   do not submit another oversized rewrite or raise the validator limit.
6. **Brief ONE runner** against the docs repository. Full page text does not travel in the
   dispatch: the BRIEF ceiling is 7,500 bytes, below one capability page's 12,288-byte budget, so
   the runner writes each page from the cited sources. Put this card shape on the card, then
   `control_api_request POST /api/runners {"cardId": "<id>"}`; keep the runner id.
   ```
   ## BRIEF
   wiki: <YYYY-MM-DD> — <n> pages from <m> merged changes

   Source: <owner/repo>#<n>
   Class: a. Reviewer merges on approve plus green checks.

   Product wiki upkeep for <since>..<until> (skill wiki-upkeep, Fleet Operations Guide section 13).
   Rewrite each owned page in full from the cited sources. Style: wiki/README.md.
   Each capability page stays at most 12,288 UTF-8 bytes, including front matter and history.
   Run wiki-validate and wiki-index on the resulting checkout before calling the PR ready.

   ## Pages and sources
   - wiki/<page>.md: <owner/repo>#<n> <title>; ADR-00N
   - wiki/whats-new.md: <the same PRs>

   ## Not wiki material (ignored)
   <one line: pins, CI, refactors, count>

   ## Deferred to tomorrow
   <pages, or none>

   ## SCOPE
   repo: <docs repo>
   base: main
   ticket: wiki-<YYYY-MM-DD>
   owns:
   - wiki/<page>.md
   - wiki/whats-new.md

   ## VERIFY
   Only wiki pages changed
   Each rewritten page cites at least one source
   Capability pages stay within the byte budget
   wiki-validate and wiki-index pass on the checkout

   ## BUDGET
   budget_usd: 2
   timeout_seconds: 1200
   runner: coding
   ```
   The BRIEF MUST cite at least one source (`owner/repo#N`, `ADR-00N` or a `docs/status/*.md` note)
   per page: an unsourced wiki PR is refused by the reviewer by rule. The Control API refuses a
   card whose OWNS leave `wiki/**` for this repository.
7. **Follow once per later turn.** `GET /api/runners/<id>`: `pr.url` when the runner succeeded;
   `GET /api/reviews?limit=5`: the reviewer seat's `verdict`; on `approve` the review record's `merge` field
   shows `merged` (or `skipped` with a reason) once CI has passed. `request_changes`: read the
   findings, fix the pages (read them again first), brief one corrected runner with the same
   `ticket`; do not argue in the PR. A `failed` runner: read `result.log`, fix the brief, resubmit
   once, then escalate (a `support` request on tenant `hub`).
8. **Record.** In `memory/<date>.md`: the window, the PRs judged functional and the pages they
   touched, the PRs ignored (count and kinds), the runner id and PR link, the review verdict and the
   merge state. Nothing else: the wiki is the curated layer; your notes only point at it.

## Rules

- One PR per run; a re-run for the same window without new merged PRs is a no-op (say so).
- Accuracy over volume: a claim you cannot trace to a merged PR, an ADR or a status note does not go
  on a page. Quote numbers and names from the sources; never guess dates or PR numbers.
- The wiki is customer-facing: never a secret value, a token, a hostname, an address, a bucket or
  project name, tenant business content, or an incident narrative with blame.
- The Fleet Operations Guide is not yours here: guide amendments come from `practiceChanges` /
  `guideProposal.ops` as a separate runner PR against the platform repo (`hub-docs-authoring`),
  human-merged.
- Do not post the digest to chat (`POST /api/digest/post` is ad-hoc, on a human's request only).
- If `GET /api/digest` or `GET /api/docs/list` answers 503, the Control API is not configured for
  it: file a `support` request for the coordinator seat and stop; no PR.

## Verification

- A digest with functional changes ends with exactly one runner record (`repo` = the docs repo,
  OWNS under `wiki/`) whose `pr.url` exists, a review record with the reviewer seat's verdict, and
  on approve `merge.status: merged` plus `review.merged` in `GET /api/tenants/hub/audit`.
- A digest without functional changes ends with a memory note and no runner.
- Every rewritten page still has the six sections in order, front matter with today's `changed:`,
  and a "Changed on" line naming a source that appears in the PR body.

- Before ready: complete capability pages are at most 12,288 UTF-8 bytes, retained history is intact,
  and the runner reports both wiki-validate and wiki-index passing on the resulting checkout.

## Related

`github-agent-lifecycle` (runner briefs and follow-up), `hub-docs-authoring` (guide and runbook PRs),
`cron-job-authoring` (the `hub-wiki-upkeep` cron shape: agent turn, `lightContext`, isolated session,
15-minute timeout).
