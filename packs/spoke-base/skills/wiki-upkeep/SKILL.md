---
name: wiki-upkeep
description: >-
  Keep the spoke wiki (the tenant content repository's `wiki/**`, the current state of the
  company) true, once a day. The scribe persona gathers the last 24 hours from the sources it
  legitimately holds (its own and the other personas' daily memory notes and MEMORY.md, its
  memory_search over yesterday's sessions, Boards and CRM through their MCP tools, the Docs/RAG
  index for the pages as published), decides which pages the changes affect, writes one Wiki
  workflow-board card in the one card shape, and dispatches ONE runner through the tenant-scoped
  Control API (`control_api_request POST /api/tenants/<slug>/runners` with `{"cardId": "<id>"}`).
  The reviewer persona reads the diff (`GET .../reviews/<id>/diff`) and decides
  (`POST .../reviews/<id>/decision`); an approved wiki PR is merged and published by the Control
  API. No chat posts. Use on the `wiki-upkeep` cron (daily 12:00 UTC), when a human asks to update
  the wiki, or when asked to review a wiki PR. Do NOT use it to summarise chat, to write
  transcripts, or to edit anything outside `wiki/**`.
metadata:
  owner: axle-platform
  version: 1.2.2
  verification: fixtures/wiki-upkeep.eval.yaml
  origin: "new: per-spoke wiki with automatic upkeep (axle docs/runbooks/spoke-wiki.md); 1.2.0 card-only dispatch and the one card shape; 1.2.1 the card asks timeout_seconds 1200"
---

# Wiki upkeep (state of the spoke, kept true daily)

The wiki is the map of where the company stands: strategy, customers, marketing, product and
delivery, operations, people, tools. It is not a changelog and never a transcript. Every page is
rewritten whole when it changes; dated one-liners go to `what-changed.md`. Style guide and page
map: `wiki/README.md` in the content repository (template: axle `docs/templates/spoke-wiki`).

Two roles, set by the platform in `ENVIRONMENT.md` (lines `Wiki: ... scribe <id>, reviewer <id>`):

| Role | Persona | Does |
|---|---|---|
| scribe | `WIKI_SCRIBE` | gathers, decides which pages changed, rewrites them, opens one runner PR |
| reviewer | `WIKI_REVIEWER` | reads the diff, checks the style guide, approves or requests changes |

If `ENVIRONMENT.md` says the wiki is `off`, or you are neither persona, do nothing and say so.
Never post about the wiki in Threads or Chat; the PR and the audit trail are the record.

## The cron (pack-declared)

spoke-base declares the job (`crons[]`, key `axle.spoke.wiki-upkeep`, daily 12:00 UTC, isolated,
light context, 20-minute timeout); the chart's pack-crons applier puts it on every gateway whose
tenant pack inherits it. It runs on `main`, because one declaration serves every spoke and a cron
cannot read the fleet's wiki values. Light context loads no bootstrap files, so the run reads
`ENVIRONMENT.md` itself, then:

| Wiki line | You (`main`) |
|---|---|
| `off` | stop at once: no runner, no request, no hand-off; reply `NO_REPLY` |
| on, scribe `main` | run the scribe procedure below |
| on, scribe another seat | hand the run to that seat (`sessions_send`, or a card with `BRIEF`, `BUDGET` `runner: subagent` and `budget_usd`, and `SCOPE` `agent: <scribe>` dispatched via `control_api_request POST /api/tenants/<slug>/runners {"cardId": "<id>"}`) with "Run the wiki-upkeep skill as the scribe for the last 24 hours." and stop |

Nobody creates or edits this job by hand; a change is a spoke-base version. A tenant pack that
must never carry it sets `inherit.crons: none`.

## Tool

`control_api_request {method, path, body?}` (spoke-base plugin `control-api`). On a spoke the
call goes through the sidecar's loopback proxy with the tenant token you never see; only this
tenant's own tree answers: `/api/tenants/<slug>/runners`, `/api/tenants/<slug>/reviews`,
`/api/tenants/<slug>/requests`. `<slug>` is `TENANT_SLUG` in `ENVIRONMENT.md`. Everything else is
403; nothing here needs a shell, a GitHub credential, cluster access or a bucket.

## Scribe procedure (daily)

1. **Window.** The last 24 hours (or the window a human names). Note it for the PR body.
2. **Gather** from the sources you legitimately hold, in this order, and keep a source list:
   - your own `memory/<yesterday>.md`, `memory/<today>.md` and `MEMORY.md`;
   - the other personas' daily notes and `MEMORY.md` where the workspace lets you read them
     (`workspace/<persona>/memory/<date>.md`); a persona whose notes are marked private
     (coaching, personal advisory) is **never** a source. When a persona's notes are not
     readable, ask it with `sessions_send` for a five-line "what changed since yesterday
     that the wiki should know" and cite the answer as `<persona> (asked <date>)`;
   - `memory_search` over yesterday's sessions for decisions, new customers, stage changes,
     brand or strategy calls ("decided", "approved", "GO", "new customer", "stage", "pricing",
     "brand", "campaign", "hire"); Threads activity reaches you this way (channel names and
     the fact of a decision, never the conversation);
   - Boards through the `planka/*` tools: projects and boards touched in the window, cards
     moved to done or blocked (names and states, not card bodies);
   - CRM through the `twenty/*` or `crm/*` tools: companies, people, opportunities created or
     moved in the window; counts by stage;
   - the wiki as it stands: `rag_search` / `rag_list_documents` for `wiki/` pages, so you know
     the current text of every page you may rewrite (you need the whole page to rewrite it).
3. **Decide.** Map each finding to a page of the page map. Drop what is not a change of state
   (chatter, progress notes, anything already on the page). Drop what breaks the style guide:
   secrets, credentials, PII beyond CRM business contacts, customer-confidential content,
   private-lane notes, infrastructure detail. No findings -> no PR; write one line in
   `memory/<date>.md` ("wiki: nothing to change") and stop.
4. **Write the changes** for each affected page; the coder rewrites the page in full from them
   (step 5). Each rewrite keeps the same front matter (`title`, `sidebar_position`),
   stable headings, bullets, links to the tool that holds the detail, a `Sources` section naming
   memory files, channel names, board names, CRM object names and dates. Mark one-source facts
   `(needs confirmation)`. Prepend one line per change to `what-changed.md`
   (`- YYYY-MM-DD — page — what — source`) and trim entries older than 90 days.
5. **One Wiki card, then dispatch.** On first use, create a standing `Wiki` workflow board in
   the `Cross-department` project from the template (board-conventions placement rules). Create
   one card per day in list `This Week`, title `wiki: <YYYY-MM-DD> — <pages touched>`,
   description in the one card shape. Move it to `Review` when the pull request opens, and to
   `Published` when it merges (workflow-board lists in board-conventions). The coder sees only
   the BRIEF and the repository: it cannot read memory, boards, chat or the CRM. So the BRIEF
   must carry, for each page, the actual changes and facts with their sources, plus the style
   rules. Page text in the BRIEF must not contain a `/` next to an angle-bracket word. There
   are no `write` ops in a runner body. Example:
   `````
   ## STATE
   ```json
   {"card": "wiki-2026-12-03", "status": "ready", "owner_type": "coder", "risk_class": "R0",
    "tier": "budget", "estimate_usd": 2, "cap_usd": 3, "depends_on": [], "fix_cycle": 0,
    "owner": "reviewer"}
   ```

   ## BRIEF
   wiki: 2026-12-03 — customers, what-changed

   Source: example-org/example-content:wiki/README.md
   Class: a. Reviewer merges on approve plus green checks.

   ## GOAL
   Rewrite the owned wiki pages in full. Style: wiki/README.md (stable headings, Sources
   section, no transcripts or secrets). Reviewer: the WIKI_REVIEWER persona.

   - wiki/customers.md: add Acme Corp as a customer at stage Proposal, owner Sam (source:
     CRM opportunity updated 2026-12-02; also memory/2026-12-02.md). Keep existing rows.
   - wiki/what-changed.md: prepend "- 2026-12-03 — customers — Acme Corp to Proposal — CRM
     2026-12-02". Trim entries older than 90 days.

   ## SCOPE
   repo: example-org/example-content
   base: main
   owns:
   - wiki/customers.md
   - wiki/what-changed.md

   ## VERIFY
   Only wiki pages changed
   Sources section present on each page
   No transcript or secret

   ## BUDGET
   budget_usd: 2
   timeout_seconds: 1200
   tier: budget
   runner: coding
   `````
   The card asks `timeout_seconds: 1200` because the run reads several sources and rewrites
   several pages; at 600 the runner's no-work stop (60% of the coding time, about 5 minutes)
   ends it before its first write.
   Use `repo:` from `WIKI_REPO` in `ENVIRONMENT.md` and own the exact `wiki/` pages. Then
   `control_api_request POST /api/tenants/<slug>/runners` with `{"cardId": "<id>"}`. One PR per
   day; if the pages exceed the brief budget (64 KiB), keep the pages that changed most and note
   the rest in `what-changed.md` for tomorrow. A 403 naming the repo or a path means the
   platform does not allow that target: file a `support` request (`POST
   /api/tenants/<slug>/requests {kind: support, category: configuration, summary: "wiki: ..."}`),
   do not retry with another path.
6. **Record.** In `memory/<date>.md`: the window, the runner id, the pages, what you dropped
   and why. Follow the runner on a later turn (`GET /api/tenants/<slug>/runners/<id>`): `pr.url`
   on success. You never review your own PR and you never merge.

## Reviewer procedure

1. `control_api_request GET /api/tenants/<slug>/reviews?status=pending` — pick the wiki review
   (`repo` is the content repository, `routine: true` when every file is under `wiki/`).
2. `GET /api/tenants/<slug>/reviews/<id>/diff` — read the whole diff.
3. Check, in this order: only `wiki/**` changed; no transcript or quoted conversation; no
   secret, credential, bucket or token; no PII beyond CRM business contacts; no
   customer-confidential content; every page keeps its front matter and ends with `Sources`;
   claims match what you know (your own memory, the CRM, the boards); nothing infrastructural.
4. Decide: `POST /api/tenants/<slug>/reviews/<id>/decision {event: "approve" | "request_changes"
   | "comment", body: "<what you checked, what you found>"}`. `approve` only when the checks
   pass and the review is routine; the Control API then merges the PR once its checks pass and
   the content repository publishes `wiki/**` to the tenant's documents store. `request_changes`
   names the lines to fix; the scribe rewrites and briefs a new runner tomorrow (or now, when a
   human asks). You never edit the pages yourself.
5. Record the review id and verdict in `memory/<date>.md`.

## Rules

- `wiki/**` only, one PR per day per spoke; the Control API refuses anything else. The coder
  rewrites whole pages from the BRIEF; there are no inline `write` ops.
- Never a transcript, a quoted message, a secret, a credential, a token, a bucket or host name,
  personal data beyond CRM business contacts, or another tenant's information. When in doubt,
  leave it out and say so in `what-changed.md` ("<topic>: pending human confirmation").
- Private-lane personas are never sources; customer-confidential material stays in its channel
  and CRM record: the wiki says an engagement exists, its stage and owner.
- Scribe and reviewer are different personas; a persona holding both roles reviews nothing.
- No Threads or Chat posts about the wiki. Humans read the PR, the Docs site and the audit trail.
- The wiki never leaves the tenant: private repository, per-tenant documents store and RAG index.

## Verification

- `GET /api/tenants/<slug>/runners?status=succeeded`: today's runner carries `pr.url` on the
  content repository; the PR touches `wiki/**` only.
- `GET /api/tenants/<slug>/reviews?status=approved`: the review shows `verdict: approve` and a
  `merge` record; the Docs site shows the page within its rebuild window and `rag_search
  "<a phrase from the page>"` returns the wiki page with a `wiki/` document name.
- `memory/<date>.md` of the scribe names the window, the runner id and the pages.

## Related

`memory-topology` (where facts live), `recall` and `rag-search` (reading the wiki and the
notes), `card-execute` (`sessions_send` hand-off rules to ask a persona what changed), `spoke-fleet-comms`
(support requests when the platform refuses a target), `cron-job-authoring` (the `wiki-upkeep`
cron shape: agent turn, isolated session, light context, 20-minute timeout, 12:00 UTC).

## Standard reviewer seat

From spoke-base 0.3.0 the platform sets `WIKI_REVIEWER` to the standard `reviewer` persona; a
department persona no longer moonlights as the wiki critic, and a gateway whose scribe and reviewer
are the same id (the canary before the seat landed) reviews nothing until the seat exists.