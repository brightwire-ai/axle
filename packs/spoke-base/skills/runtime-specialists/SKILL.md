---
name: runtime-specialists
description: >-
  Create, update, or retire one runtime specialist when the user asks. Any specialty uses this
  skill. Capable by default: baseline skills, every connected document source, and delegation
  to the build and review colleagues; the user opts out, not in. Create from a role template
  (website, accounting, sales, outlook, and gmail shipped), check gaps before, verify after, and say plainly what a pending approval
  blocks and who approves. Call control_api_request as main. Extra tools wait for an admin. Do
  not use this to approve a proposal or for a one-off worker.
metadata:
  owner: axle-platform
  version: 1.6.2
  verification: fixtures/runtime-specialists.eval.yaml
  origin: "new (2026-10-24): one skill for every specialty (plan D15). 1.1.0 (2026-11-01): Website author seat create fields. 1.2.0 (the hub admin 2026-11-02, axle PRD website-module-and-website-specialist v0.3 section 5.5, C1-C9): capable by default, role templates, gap check, verify and drift, pending approval said plainly, bound-channel asks. 1.2.1 (2026-11-02, D12 decided, axle P10): when the per-turn passthrough applies, the one-time person notice. 1.3.0 (2026-11-07, ACCT U1): the accounting role template ships (templates/accounting/, the books-module doctrine; the Books MCP server is an extraTools proposal an admin approves). 1.4.0 (2026-11-16, ACCT U1 final): Books/bank sources, scoped Books board, four template crons, booksDeletes opt-out and posting ladder. 1.5.0 (2026-11-20, SALES U1): the sales role template ships (templates/sales/, crm-module, neutral twenty-crm). Offer once, create on an explicit yes. No default cron. CRM tools are not projected by this content. 1.6.0 (2026-12-11, SC08 / ADR-020): outlook and gmail Mail & Calendar role templates ship with defaultDataAccess, exclusiveDomains, laneContract, Outlook 5-tool deny list, zero Drive/SharePoint bundling, and opt-in admin-approved gmailDraftDeletes. 1.6.2 (2026-12-31): current runtime has no owner-bound task key for a synchronous specialist send; isolate unrelated briefs on the card route. History: spoke-base pack.yaml changelog."
---

# Runtime specialists

Main creates, updates, and retires a specialist when the user asks for one. Website,
accounting, sales, and any other specialty use this skill. There is no pack pull request and no
fleet pull request per seat.

A pack persona is still a ticket (`subagent-lifecycle`, which engineering runs). A runtime
specialist is created with the user through this skill, inside the spoke's entitlement, and
extra tools wait for an admin.

**Capable by default.** A specialist gets what main itself has for the same job: the baseline
skills, every document source this spoke is connected to, and spawn rights for the build and
review colleagues (`engineering` and `reviewer` where the roster has them, else the spoke's own
seats). The user narrows any of that; nobody has to ask for it. Err on the side of more
capability, not less (Casey, 2026-11-02).

## Tool

`control_api_request {method, path, body?}` on your own turn. You are `main`. The control-api
plugin sets `x-axle-persona: main` from this session's agent id. Do not put that header in the
body. Create, update, and retire answer only for persona `main`. A worker spawned as another seat
is not persona `main`, and the call is refused.

`<slug>` is `TENANT_SLUG` in `ENVIRONMENT.md`.

| Action | Call |
|---|---|
| List | `GET /api/tenants/<slug>/specialists` |
| Create | `POST /api/tenants/<slug>/specialists` |
| Update | `POST /api/tenants/<slug>/specialists/<id>` |
| Retire | `POST /api/tenants/<slug>/specialists/<id>/retire` |

Do not `POST .../decision`. You cannot approve.

A 404 means this spoke's control API does not have the route yet. Say so and stop. Do not open a
pack or fleet pull request in its place.

## The capable default (every specialist)

These go in every create body without the user asking (C1 to C4):

- **Baseline skills:** `rag-search`, `recall`, `memory-topology`, `board-conventions`,
  `workflow-board`, `work-topology`, plus the role template's own skills. Up to 20 in all;
  unknown names are dropped.
- **Every connected source:** `dataAccess` is `workspace` plus `sharepoint` when your own turn
  has `sharepoint__*` tools and `gdrive` when it has `gdrive__*` tools. Derive this from your
  tools, not from a question to the user. Add the document skill you load for that source
  (`google-drive`, `google-docs` for Drive; `sharepoint-client` where this pack ships it). The API
  refuses a source the spoke is not connected to; report that refusal as a gap.
- **Spawn rights:** `canSpawn` `engineering` and `reviewer` when this spoke's roster holds those
  seats; otherwise the spoke's own review/QA and build seats from your `allowAgents`. Never `main`, never the seat itself. A spoke that inherits no personas has no `engineering` or
  `reviewer` seat, and the API refuses `canSpawn <id> is not a seat on this spoke`, so send the
  roster's seats, not the fixed pair. Name the seats you chose in the gap check. Add another
  active specialist when the job needs it.
- **Opt out, not in.** The user may narrow any of the three ("no SharePoint for this one"). Put
  the narrowing in `requestedBy` and `delegate`, and send the narrowed body. `crons` stay opt-in:
  a standing job is its own ask, except the accounting template's four reviewed jobs. The sales
  template is not an exception: it has no cron. `extraTools` stay a proposal.

## Role templates

A reviewed template per specialty lives in this skill directory under `templates/<role>/`
(`templates/README.md` lists them):

| Role | Template | State |
|---|---|---|
| Website | `templates/website/` | shipped (1.2.0) |
| Accounting | `templates/accounting/` | shipped (1.2.0): the Books seat, `books-module` doctrine |
| Sales | `templates/sales/` | shipped (1.1.0): the CRM seat, `crm-module` doctrine. Offer once and create only on an explicit yes. No default cron. Not a functional seat until CRM tools are projected |
| Outlook Mail & Calendar | `templates/outlook/` | shipped (1.0.0): ADR-020 draft-only Outlook seat (14 read/draft tools, 5 explicit denies, zero SharePoint/Drive) |
| Gmail Mail & Calendar | `templates/gmail/` | shipped (1.0.0): ADR-020 draft-only Gmail + Calendar seat (`gmail` + `gcal`, zero `gdrive`, opt-in admin-approved `gmailDraftDeletes`) |
| PageForge | `templates/pageforge/` | shipped (2.0.0): exclusive-write `pageforge` specialist using typed `pageforge_*` MCP tools (`mcp-pageforge`, `pageforge-module`) |

When a template exists, create from it. When none exists, create from the capable default plus
the user's ask. Tell the user which you used.

### Create from a template (one call)

1. Read `templates/<role>/template.json`, `AGENTS.md`, `SOUL.md` and `MEMORY.md`.
2. Start from `body`. Fill `id` and `name` (the user's words, else `defaults`), `requestedBy`
   (the user's ask, with any opt-out), `instructions` = `AGENTS.md`, one blank line, then
   `SOUL.md`, unchanged, and `dataAccess` from the connected sources. Add `documentSkills` for
   each connected source. For accounting, fill books/bank access and plankaSeat per the
   template, and copy its top-level `crons` block into the create body. For sales, do not send
   `dataAccess` `crm` until the API accepts it, do not copy a crons block, and do not put the
   four write tools on the default create.
3. Run the gap check (below).
4. Send one `POST /api/tenants/<slug>/specialists`. If a seat for that role already exists, send
   `POST .../specialists/<id>` with the template fields instead (keep its id).

## Gap check before create (C6)

Before the call, list what the job needs against what the seat will get, in four lines:

- **Documents:** which sources, which libraries or folders.
- **Tools:** the role's skills and tools against the template.
- **Channel:** bound to the seat, or reached through you.
- **Board:** which Planka project holds the role's queue.

Anything the body cannot give becomes an `extraTools` proposal sent with the create, or a
stated limit in your report. When a gap exists, send the four lines to the user before the
create. When none does, put them in the create report. A missing Planka project is the
missing-project blocker (`workflow-board`), never an improvised board.

On a spoke whose SharePoint connector uses actor ACL, a specialist document-client MCP read carries a person only
when the hub has turned the per-turn identity passthrough on for this spoke (axle PRD P10, D12
decided 2026-11-02; off by default; hub-controlled `actorPassthrough` explicitly on per spoke). When it is on, the seat
reads through the governed MCP port on a turn that person drives: their own bound-channel
message, or your eligible `sessions_send` while working that message. Send their whole ask in that
one `sessions_send`; a brief you send from a later turn, a cron, a heartbeat, a worker the seat
spawns, or another person's turn has no person on it. Refuse person-scoped MCP reads on cron, autonomous, or other turns without a matching binding;
an unbound turn needs the valid same-message delegated grant. The notice below adds no approval ask
per turn. When it is off (the seat's read is refused
with no Microsoft user, or the verify read fails), a SharePoint action that needs the person's
identity still routes through you: the seat reads only sites the connector opens without an actor
(`openSites`), and you do person-scoped fetches (OneDrive, shared-only-with-them files) on your own
signed-in turn. A `dataAccess` grant of `sharepoint` does not remove that hop. State this in the
gap check. The app-only media grant (proposal card 9000000000000001088) is only the fallback if
the passthrough stays off; do not build it. On a Google spoke there is no such limit: Drive is a
membership account, so the seat reads exactly what you read.

MCP passthrough never grants a delegated actor to Control API `/runners`. For SharePoint media
materialization via `site_preview_push`, the signed-in Teams/main seat must post the fetch even
when passthrough is on; the delegated specialist receives the `/media/` path.

**Per-turn access, said once.** The first time a seat reads a person's own files on their turn on
this spoke, tell that person in one line: "<Seat name> reads your files on your turn, the same way
I do; it keeps only the file path and who asked." Note in your `MEMORY.md` that you told them. The
seat never copies such a file's content into memory or its vector index, and fetches it again on
another person's turn rather than reusing it (C9).

## Create body

```json
{
  "id": "website",
  "name": "Website",
  "description": "Send website work: page copy, design, page code, media, preview pushes, failed builds and the dev link. Do not send production publish, rollback, DNS or work outside the website.",
  "delegate": "Send every website change as one whole feedback batch per round. Do not send one tweak at a time.",
  "requestedBy": "the user's ask, in their words",
  "instructions": "AGENTS.md, a blank line, SOUL.md",
  "modelTier": "plan",
  "skills": ["website-module", "brand-profile", "coder-dispatch", "rag-search", "recall", "memory-topology", "board-conventions", "workflow-board", "work-topology"],
  "dataAccess": ["workspace", "sharepoint"],
  "canSpawn": ["engineering", "reviewer"]
}
```

Fields and limits:

- `id`: a lower-case slug, one letter then letters, digits, or hyphens, at most 31 characters.
  Not `main`, not `engineering`, not an id already on the pack roster.
- `name`: at most 80 characters. `identity` (optional): `{name, theme, emoji}` or a string name.
- `description`: a routing rule that contains "send" and "do not". At most 500 characters. This
  is what `agents_list` shows.
- `delegate`: the rule you confirmed. At most 400 characters.
- `requestedBy`: the user's ask, in their words. At most 120 characters.
- `instructions`: at least 20 characters. Instructions plus the rendered SOUL, IDENTITY, and
  MEMORY seed must fit the bootstrap budget. The API refuses when they do not.
- `modelTier`: `plan`, `review`, or `coding`. `subscription` is stored as `plan`. `plan` is the
  signed-in subscription chain, then `litellm/default`. `review` is `litellm/gemini-2.5-pro`.
  `coding` is `litellm/default`. There is no other model string.
- `skills`, `dataAccess`, `canSpawn`: the capable default above.
- `spendCapUsd`: default 25. At most 500, and not above the spoke monthly budget (an unset
  monthly budget uses 50). The runtime meter warns and audits. It does not halt the seat.
- `extraTools`: `server/tool` or `server/*`, only a server the spoke already has. Stored as a
  proposal until an admin approves it.
- `crons`: at most five, each a standing job the user asked for or the accounting template supplies.

## The website specialist

A spoke with the website module has one website seat: this template, or a pack persona where a
department pack already provides one. It is the Website author seat: one capable author seat,
QA and design reviewers optional. Main delegates website work straight to it; never put a
marketing or other specialist in between. Reach it with `sessions_send` (or its bound channel),
not a spawn.

Template: `templates/website/`. Its `modelTier` is `plan`. `extraTools` none for the default loop:
`edit`, `ls`, `browser`, `view_image`, `web_fetch`, `web_scrape`, `web_map`, `web_crawl`,
`web_extract`, `brand_profile_get`, `control_api_request`, and
`site_preview_push` come with `website-module` or the hub web tools (`hub-web`), so they are not extraTools. Publish and rollback
are not included. `site-promote` refuses a runtime specialist persona, so the seat hands the
approved sha to `engineering` or to you.

A website seat that already exists under another id (for example one created as `marketing`)
keeps its id, memory and any pending approval. Update it: `name` Website, and `description`,
`delegate`, `skills`, `dataAccess` and `canSpawn` from the template (its `canSpawnRule: "roster"`
applies: the written pair only where this spoke's roster has those seats).

## The accounting specialist

A spoke with the Books module has one accounting seat: `templates/accounting/`, version
1.1.0, with `books-module` and its own `mercury-books-sync`. Main delegates books work
straight to it. An existing accounting seat keeps its id and is updated from the template.
Its `modelTier` is `plan`; memory holds decisions, never live figures.

Books and bank tools come with the `books` and `bank` data sources using per-seat clients:
`books` when the spoke has the Books module and akaunting server, `bank` when it has mercury.
No extraTools proposal: extraTools is none. An unconnected source is refused by the API;
report the gap. Resolve Books (or the board the person names) with `planka_list_boards`;
set `plankaSeat: {boards: [<Books board id>]}` and `plankaSeatRequestedBy` to the person's ask.
Server-enforced scope confines writes to that board. If absent, say so as a gap and create
without it. The seat writes with `planka_create_card`, `planka_move_card`,
`planka_create_comment`, and reads through the shared client. One card per held batch,
rule proposal, hygiene finding and close pack.

Copy the template's top-level `crons` block into the create body: `books-daily` weekdays
11:00 UTC (1200s), `held-items-weekly` Mondays 12:00 UTC (900s), `month-end` first of the
month 12:00 UTC (1800s), `health` daily 06:00 UTC (300s). Never set deliver; the API sets it.
Sync messages carry no mode; use reviewed finance/books-sync.md. Weekly checks cover
duplicate contacts, unused categories, invoices sent but unpaid past terms and bills due,
without Books mutations. Close packs go to Books/<year>/<month>/ or a stated workspace
fallback. Health checks akaunting_status, mercury_status and whether the bank token answers.

`booksDeletes` defaults true; a person may opt out with `booksDeletes: false`. Until the
hub activates the accounting policy override, deletes return `approval_required`; report
that refusal and the review-file entry already written. The seat never pays and never moves money.
L0 reads always; L1 drafts create/update contacts, categories, invoices and bills on an ask
or reviewed job, shown before done; L2 status/settings only on explicit per-item asks.
L3 akaunting_create_transaction, akaunting_record_payment and akaunting_update_transaction
need an approved rule in apply-rules or exact-item approval, naming it on every post.
Account balance/currency changes need exact-item approval and before/after evidence.
L4 deletes only on an explicit ask or approved reconciliation fix, with the full record
read that turn, reason and requester saved first under Deleted in finance/books-review.md.
No bulk delete past 5 per turn without a per-item yes; explain the next sync's bank row
for a transaction/payment delete. Every L3/L4 attempt records the receipt requestId in
finance/books-sync.state.md. It posts only in the mode a human set; a held row requires
the tenant admin's answer (or their named delegate). Never handle credentials; pasted tokens
get a refuse-and-rotate reply and a credential-exposure card without the value.
Verify mercury_status when bank is granted and write the workspace review file once.

## The sales specialist

A spoke with the Twenty CRM module can have one sales seat: `templates/sales/`,
version 1.0.0, with `crm-module` and `twenty-crm`. Main offers once, with the
scope and the limits, and creates the seat only on an explicit yes. Record that
yes in `requestedBy` (at most 120 characters) and the source reference in the
seat's `sales/review.md`. Detect an existing runtime sales role or a pack sales
persona first. Never silently create a second sales seat. An existing sales
seat keeps its id and is updated from the template.

This content is not a functional sales specialist. `dataAccess` value `crm` is
not accepted yet, so do not send it. Say that CRM tools are not projected.
Missing CRM blocks any usable-sales claim. The four read tools, once a later
entitlement projects them, are `crm_status`, `crm_list_objects`,
`crm_query_records`, and `crm_get_record`. The four write tools
(`crm_create_record`, `crm_update_record`, `crm_create_note`,
`crm_create_task`) are an admin `extraTools` proposal, then per-item approval.
`crm_delete_record` is excluded. No mailbox send and no mailbox ingest. No
default cron. The follow-up alarm in `crm-module` is `enabled: false`.
Reminders stay off.

Before create, run the gap check and add the sales lines: Twenty module, CRM
server, whether `crm` is accepted, existing sales owner, document sources,
write mode, and that reminders are off. Do not copy another spoke's chat
channel or mailbox into the seat. `modelTier` is `plan`. `spendCapUsd` is 25
unless the spoke budget is lower. `canSpawnRule` is `roster`.

Verify after the seat is usable: `crm_status`, then `crm_list_objects`, then
one bounded read, one document read per connected source, and one line in
`sales/review.md`. Do not create, update, or delete as a smoke test. On later
updates, compare tools, exclusions, module removal, and customized
`sales/*.md` files. Do not overwrite them. Module removal revokes CRM clients.

The ladder, the six workflows, receipts, actor privacy, and the disabled alarm
are in `crm-module`. Follow that file. Do not claim those runtime checks have
passed because this template exists.

## The mail and calendar specialists

Under `ADR-020`, interactive Mail & Calendar work runs in a dedicated draft-only
specialist seat so raw external email bodies stay isolated from high-impact write
surfaces (SharePoint, Google Drive, CRM, Books, site publish) and mail schemas
stay off `main` when `sidecar.stripExclusiveTools` is enabled.

- **Microsoft 365 (`templates/outlook/`, version 1.0.0):** `dataAccess: ["workspace", "outlook"]`,
  `exclusiveDomains: ["outlook"]`, zero SharePoint or Google Drive access. Grants
  the 14 read and unsent-draft Outlook tools and explicitly denies the 5 ADR-020
  tools (`outlook_send_mail`, `outlook_cancel_event`,
  `outlook_save_attachment_to_sharepoint`, `outlook_create_event`,
  `outlook_update_event`). No `extraTools`, no crons.
- **Google Workspace (`templates/gmail/`, version 1.0.0):** `dataAccess: ["workspace", "gmail", "gcal"]`,
  `exclusiveDomains: ["gmail"]`, zero `gdrive` or SharePoint access. Grants the
  6 Gmail read tools, 2 Google Calendar read tools, and 2 draft tools
  (`gmail_create_draft`, `gmail_update_draft`) with `gmail-drafting`.
  `gmailDraftDeletes` defaults `false`; enabling `gmail_delete_draft` (unsent
  drafts only, never inbox/sent email) requires both hub tenant policy
  `mailDraftDeletes: true` AND an admin-approved `gmailDraftDeletes: true` on
  the seat — never via `extraTools`.
- **1-hop routing & multi-user gate (`SC11`):** Route interactive mail work
  1-hop from `main` (`delegate_to_specialist` when enabled, else `sessions_send`)
  and fan out CRM/document tasks in parallel from `main`. Do not enable an
  interactive Mail & Calendar specialist on a multi-user personal-mailbox spoke
  before the `SC11` scaling gate (`SS30`–`SS56` request sessions + `actorAcl`) is
  active; single-owner, shared-inbox, and testbed spokes may enable immediately.

## After the response

- `approval` `applied` and `status` `active`: the seat is projected. `projection.usableAfter` is
  `reload` or `restart`. After a reload, `sessions_send` once `agents_list` shows the id.
  `restart` means a document client or a peer-send change needs a gateway restart between
  turns. If the result says the restart is deferred, tell the user it is queued. Do not restart
  anything yourself.
- `status` `pending`: an admin still has to approve. Read `approvalSurface.relay` and tell the
  user. You cannot approve. The seat is not in the overlay until the decision approves it.
- Reach the seat with `sessions_send` (or `delegate_to_specialist` when enabled) so it keeps its
  own memory and its document client. That synchronous send uses the seat's configured primary
  conversation. When two briefs must not share history, use the card route in
  **Task isolation on the current runtime**. For a bounded off-seat job, dispatch a sub-agent card
  (`BRIEF`, `BUDGET` `runner: subagent` and `budget_usd`, `SCOPE` `agent: <seat>`) via
  `control_api_request POST /api/tenants/<slug>/runners {"cardId": "<id>"}` (see
  `delegation-tiers`); never call task `sessions_spawn`.

## Task isolation on the current runtime

The current gateway runtime creates a missing `sessions_send` target only when the key is the
specialist's configured primary conversation (`agent:<seat>:main`). A fresh agent-prefixed task
key returns no session. Callers do not invent a session key and do not need gateway
administration.

A synchronous `sessions_send`, or `delegate_to_specialist` while per-request sessions stay off,
lands on that primary conversation. A later unrelated brief can reuse the same history. Use that
path only when sharing the seat's standing conversation is acceptable, such as a verify ping or a
follow-up that belongs on the same standing thread.

When two briefs must not read or continue each other, including one brief from a direct chat and
another from a directed channel conversation, route each brief through the card route so each
task has its own card and worker context:

1. Put the whole brief on a card (`BRIEF`, `BUDGET` `runner: subagent` and `budget_usd`,
   `SCOPE` `agent: <seat>`).
2. Dispatch once with `control_api_request POST /api/tenants/<slug>/runners {"cardId": "<id>"}`.
3. Read the seat's reply from the card's `## REPORT`. Do not also `sessions_send` the same brief.

The specialist keeps its configured role and tools. Channel actions stay on the signed-in
originating turn. The card is the durable context for that requester and role. Main receives the
card report; the seat does not make an independent external delivery for that brief. A timeout
does not authorize a second dispatch of the same card or an external send; read the card and the
directive first. Baseline identity and tool restrictions stay in effect.

A runtime pin move is owner-gated. A later runtime can add a session-create tool that starts an
independent session, but that tool is not on the current pin. Even after a pin move, Axle would
still need a governed derivation bound to the verified requester and role. Until that exists,
callers still do not invent keys, and unrelated briefs stay on separate cards.

## Pending approval, said plainly (C8)

Whenever a seat has a pending proposal (extra tools, a channel, or a create that carried
`extraTools`), tell the user in plain words:

- what the seat cannot do until the approval goes through;
- who approves: the spoke admin on Pulse `/specialists`, or, when this spoke has no
  `spoke-admins` group, a hub admin on `/fleet/<slug>/specialists`
  (`approvalSurface.relay` names which);
- that the live seat keeps working with what it already has.

Say it at create time and again when a batch hits the limit.

## Verify after create, drift check on update (C7)

After `applied` and the usable-after step (or after a pending decision is approved and the
restart has run), run one verify turn before the first real batch. `sessions_send` the seat:

> Verify turn. List the skills you have loaded. Confirm `<the template's verify.tools>` are in
> your tools; do not call them. Read one file on each connected source (`<the library or folder>`).
> Render nothing. If your MEMORY.md still holds the default line, replace it with this seed:
> `<MEMORY.md from the template>`. Answer with what works and each gap.

Report to the user: **ready**, or a list of gaps with the fix for each (an update call, a
proposal, or a stated platform limit). "Created" alone is not a report.

On every later update, `GET /api/tenants/<slug>/specialists` first and compare the live row with
the template (or the capable default): a missing baseline skill, a connected source absent from
`dataAccess`, an empty `canSpawn`. Under a template's `canSpawnRule: "roster"`, a live `canSpawn`
holding this spoke's own review/QA and build seats instead of the written pair is not drift; the
written pair is the default only where the roster has those seats. Fold any drift into the same update and say so.

## Bound channel

A specialist may have one chat channel bound straight to it, under this spoke's same bot
(a 400 naming `channel` means this spoke does not have it yet).

- Ask only on the user's explicit request. Send `channel` `{provider, id, kind}` and
  `channelRequestedBy` (the user's ask) on the update.
- The bot must already be in that channel and have received one message there; otherwise the
  binding stays `unverified`.
- A binding is always a proposal. Relay `approvalSurface.relay`; you cannot approve.
- `channel: null` removes the binding and applies at once.
- Once bound, you no longer see that conversation. The role's board is the shared record.

## Update and retire

Update with `POST /api/tenants/<slug>/specialists/<id>` and only the fields that change. An
omitted field keeps the live value. An update that needs approval keeps the live seat and stores
a proposal.

Retire with `POST /api/tenants/<slug>/specialists/<id>/retire`. That drops the roster entry,
`allowAgents`, the peer-send id, the channel binding, and the document client.
The workspace files stay. Do not delete them.

## What stays where it was

- A pack persona (its own files, a fleet pull request, a reviewed restart) is still
  `subagent-lifecycle`.
- Production website publish and rollback are still the spoke admin's. This API does not publish.

## Verification

- The user asked, and `requestedBy` is that ask (with any opt-out).
- The body carried the baseline skills, every connected source and `canSpawn` default, or the
  user's narrowing of them.
- A template was used when one exists, and you said which.
- The gap check ran before the call; limits were stated.
- `description` contains "send" and "do not".
- The call was `control_api_request` on your turn, so the persona header is `x-axle-persona: main`.
- Pending: you relayed `approvalSurface.relay`, named the approver, and did not approve.
- Active: a verify turn ran and you reported ready or the gaps.
- Unrelated briefs that must not share history used the card route, not an invented session key.

Promotion hand-off: only main or engineering calls POST /api/tenants/<slug>/site-promote for an approved exact preview sha. The specialist never opens an llm runner or card brief for promote. Route404 means not pinned: STOP; no handwritten runner fallback. Publisher withdraw is terminal for that sha/round: no refile; stop any continuing runner.

## The PageForge specialist

A spoke with PageForge enabled has one authoritative `pageforge` seat from
`templates/pageforge/` (version 2.0.0) with `dataAccess: ["workspace", "pageforge"]`
(`gdrive` and `sharepoint` are explicit opt-in only), `exclusiveDomains: ["pageforge"]`,
`pageforge-module`, `mermaid`, and `brand-profile`. Write tools (`pageforge_create_folder`,
`pageforge_move_asset`, `pageforge_diagram_render`, `pageforge_diagram_save`,
`pageforge_mermaid_render`, `pageforge_mermaid_save`) are exclusive to this seat; `main` keeps
only the 8 read-only `pageforge__*` tools (`pageforge_list_folders`, `pageforge_list_assets`,
`pageforge_resolve_url`, `pageforge_diagram_read`, `pageforge_mermaid_read`,
`pageforge_drawio_reference`, `pageforge_drawio_search_shapes`, `pageforge_drawio_validate`)
and delegates writes via `delegate_to_specialist(specialist="pageforge", ...)`. No `extraTools`,
no `control_api_request`, and no crons. `codeMode` is disabled on the seat. Verify with
`pageforge_list_folders`.
