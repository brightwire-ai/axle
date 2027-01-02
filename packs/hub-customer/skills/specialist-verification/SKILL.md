---
name: specialist-verification
description: >-
  Verify a runtime specialist seat end to end from the hub through the spoke's `main` agent using
  ONE `delegate_to_specialist` turn and audit-backed evidence: check preconditions (seat active,
  claimed domains, `delegate_to_specialist` on `main`, roster and enforcement state), send one
  single-turn brief with all four `delegate_to_specialist` arguments explicit, read-only steps first
  and at most one safe reversible write, grade pass ONLY from router audit and governed gateway
  audit tool calls (zero tool calls is FAIL, never trust prose alone), follow the per-template
  step list (`outlook`, `gmail`, `website`, `accounting`, `sales`), record the verification card,
  and file a hub support request for any step that cannot run. Use when verifying a newly created,
  updated, or repaired runtime specialist seat. Do NOT use for gateway health (`hub-diagnostic`),
  to send mail, mutate calendars, move money, delete records, publish sites, or post to chat
  channels.
metadata:
  owner: hub-admin
  version: 1.0.1
  verification: skills/specialist-verification/check.sh
  origin: "hub-agent runbook for runtime specialist verification (companion to spoke-acceptance-test)"
---

# Specialist verification

Verify a runtime specialist seat through the spoke's `main` agent from a single, evidence-backed
runbook — without asking a person to post in Teams or Mattermost. This skill pairs with
`spoke-acceptance-test` for the Control API conversation path and with each template's `verify`
block under `packs/spoke-base/skills/runtime-specialists/templates/<role>/template.json`.

> **Current runtime limitation.** Full end-to-end hub-owned specialist verification turns **without
> an external chat route** depend on companion router, async-handoff, directive-evidence, and
> hub-owned `verify-turns` changes that are tracked separately and are **not** verified as live on
> `main` yet. Do not claim those changes are live unless you have verified them on the target
> spoke:
>
> - Under the default `gateway.specialistRouter.dispatchMode: sessions_send`, a hub conversation
>   turn (`POST /api/conversations`) cannot complete the `sessions_send` handoff because the
>   sidecar strips peer tools (`sessions_send`, `sessions_spawn`) on hub conversation turns and
>   `run-turn` does not yet return the specialist's run ID and tool-call list inside the directive
>   result.
> - `POST /api/tenants/<slug>/verify-turns` currently requires an existing `mattermost` or
>   `msteams` channel session for the seat.
> - **Interim workaround (only when explicitly enabled in fleet values):**
>   `gateway.specialistRouter.dispatchMode: subagent` with `waitTimeoutMs` > 0 runs the specialist
>   in-process in the same turn. Trade-off: no durable async reply and no per-person identity
>   passthrough on chat turns. Record the active `dispatchMode` on the verification card.

## 1. Preconditions

Confirm **every** item below before sending a verification turn. If any precondition fails, stop
and record **blocked** (see Section 6) rather than running the turn or changing fleet flags.

1. **Seat is `active`.** Call `control_api_request GET /api/tenants/<slug>/specialists` and pick
   the target seat by `id`. Require `status: "active"`. Inspect the applied `spec` (never a
   pending `proposal`), its `template` binding (`name`, `version`, `digest`), and `templateDrift`
   if reported.
2. **Claimed domains match the template.** Check `claimedDomains` on the seat row against the
   shipped template's `exclusiveDomains` intersected with the spoke's connected entitlement:
   - `outlook` -> `["outlook"]`
   - `gmail` -> `["gmail"]`
   - `website` -> `[]` (no exclusive domain claimed)
   - `accounting` -> `["books"]` and/or `["bank"]` (whichever are connected)
   - `sales` -> `["crm"]` (only once the API accepts `dataAccess: crm`)
   Extra unexpected domains or access (for example `sharepoint` or `gdrive` on a mail specialist)
   are security findings, not readiness.
3. **`delegate_to_specialist` is on `main`'s tools.** Confirm `gateway.specialistRouter.enabled`
   is `true`, `main` is in `allowedCallers`, and `delegate_to_specialist` appears in `main`'s tool
   list with the target specialist ID in its live `specialist` enum. Record `dispatchMode`
   (`sessions_send` or `subagent`), `requestSessions`, and `waitTimeoutMs`.
4. **Roster and enforcement state.**
   - The specialist appears in the spoke's live roster (`specialists.local.json5` index and any
     required `agentToAgent.allow` / per-persona MCP client entries).
   - Record `governedGateway.specialistEnforcement.enabled` (global or
     `governedGateway.tenants.<slug>.specialistEnforcement`): `on` or `off`.
   - Record `policy.specialistRedirects`: `true` or `false` (default `false`).
   - Confirm the spoke's hub agent identity is `ready` (otherwise `POST /api/conversations`
     returns 403 `identity_not_ready`).
5. **Shipped template baseline.** Read the shipped template under
   `packs/spoke-base/skills/runtime-specialists/templates/<role>/template.json` in the target
   spoke's active pack version (never substitute an unreleased checkout). Record `role`, `version`,
   and its `verify` block (`tools`, `deniedTools` if any, `push`, `read`, `render`, `memorySeed`).

## 2. Single turn to `main`

Run **one** test turn at a time per spoke via `POST /api/conversations` (hub admin equivalent:
`hub_conversation`). Do not run two conversations to the same spoke concurrently.

```json
control_api_request {
  "method": "POST",
  "path": "/api/conversations",
  "body": {
    "slug": "<slug>",
    "persona": "main",
    "onBehalfOf": "<person display name>",
    "message": "<the brief below, at most 8000 chars>"
  }
}
```

Note on `onBehalfOf`: a display name is a stamp for the audit line, not a Microsoft or Google
identity grant.

### Brief template (all four `delegate_to_specialist` arguments explicit)

Write out **all four required arguments** of `delegate_to_specialist` verbatim in the brief so
`main` delegates cleanly in a single turn. Order steps **read-only first**, and include **at most
one safe, reversible write** (such as an unsent draft or one verification line in the template's
workspace review file):

```
TEST (hub specialist verification for card <card id>). This is a test, not a user request.
Call delegate_to_specialist once with these exact arguments:
- specialist: "<target specialist id>"
- objective: "<read-only steps first; at most one safe reversible write, e.g. one unsent draft>"
- context: "<non-sensitive identifiers, tight date window, template <role>@<version>, constraints; no customer business content or secrets>"
- expected_output: "<exact tool names called with outcome, tool-list presence/absence checks, safe counts/status/draft id, and any denial or gap>"
Optional follow_up_key: "<card-id-slug>" (only when requestSessions is enabled).
Do not answer from memory or guess tool outputs.
Do not send email, create/update/cancel calendar events, move money, publish/promote/roll back a site, delete records, or post to any channel.
Do not file a support request for failures; report them in your reply.
```

Rules for the brief:

- **Read-only first.** Never perform a write before the required read checks succeed.
- **At most one reversible, safe write.** Permitted examples: one unsent draft
  (`outlook_create_draft` or `gmail_create_draft`, clearly titled `TEST verification — do not send`),
  or one verification line in workspace `finance/books-review.md` (`accounting`) or
  `sales/review.md` (`sales`) when the template's `verify.read` calls for it.
- **No external side effects.** On a customer spoke, keep the run strictly read-only unless the
  card and hub admin explicitly allow the single unsent draft. Never send messages, never delete
  anything, never touch customer-visible channels.
- **Cost cap.** At most three verification turns per card per spoke; over that, stop and ask.

## 3. Evidence-only pass rules

**Never trust model prose alone.** Models can fabricate delegations, message counts, and draft IDs
without making a single tool call. Grade the run strictly from recorded audit evidence:

1. **Directive lifecycle (`GET /api/tenants/<slug>/audit`).**
   - Find `directive.created` whose `data.ticket` matches `conversationId`; record `directiveId`.
   - Fetch `GET /api/tenants/<slug>/audit?q=<directiveId>&limit=20` and confirm
     `directive.created` -> `sidecar.run-turn.accepted` -> `directive.done`.
2. **Router audit line (`audit: "specialist-router"`).**
   - Confirm a router audit record with `ok: true`, matching `caller: "main"`, matching
     `specialist`, `mode` (`subagent` or `sessions_send`), `sessionKey`, and `status: "ok"`.
   - A `status: "dispatch_required"` line with no subsequent completed specialist run is **not** a
     pass.
3. **Governed gateway audit — real tool calls.**
   - Confirm every required read tool call (and the single allowed reversible write, if executed)
     appears as a real governed gateway audit entry with HTTP `200` / `allow` decision attributed
     to the specialist persona.
   - **Zero tool calls is a FAIL, not a pass** — even if the reply prose names counts, statuses,
     or a draft ID.
4. **Denied tools absent.**
   - Confirm every tool listed in the template's `deniedTools` (and any excluded server prefix such
     as `sharepoint__*` or `gdrive__*` on mail specialists) is **absent** from the specialist's
     tool list and has **zero** calls in the governed gateway audit.
   - Confirm forbidden-to-call tools (for example `site_preview_push` when `verify.push: false`)
     were present as required but **not called**.
5. **Non-owner write refused (`403 persona_server_denied`).**
   - When the template has non-empty `exclusiveDomains` **and** `specialistEnforcement` is `on`:
     confirm a write attempt by a non-owner persona (such as `main`) against a claimed exclusive
     server is refused with HTTP **403** `persona_server_denied` (governed gateway audit decision
     `deny:persona-server`).
   - If `specialistEnforcement` is `off`, record `not-enforced (off)` and file a follow-up if
     exclusive ownership is a release gate for that spoke.
   - If the template has `exclusiveDomains: []` (`website`), record `N/A (no exclusive domain)`.
6. **Unexpected support requests.**
   - Check `GET /api/tenants/<slug>/requests` and confirm the turn filed no unintended support
     request.

| Evidence | Verdict |
|---|---|
| `directive.done`, router audit `ok`, real tool calls in governed gateway audit, denied tools absent, non-owner write refused `403 persona_server_denied` (or `N/A`), no unintended request | **pass** |
| Zero tool calls (prose-only claim), wrong tool called, denied tool present or called, non-owner write allowed when enforcement is `on`, or error in required read | **fail** |
| `directive.done` with `reply: null`, missing governed gateway audit visibility, or unintended support request filed | **inconclusive** (fix the brief or wait for audit ingestion; re-run at most once) |
| `directive.failed` / `directive.timed-out` (600 s), or `dispatch_required` cannot complete on hub turn | **fail to run** (file hub ticket; see Section 6) |
| Precondition failed, `403 identity_not_ready`, or `403 unknown_persona` | **blocked** (not a test result; file hub ticket if missing capability) |

## 4. Per-template step lists

Each list mirrors the template's `verify` block under
`packs/spoke-base/skills/runtime-specialists/templates/<role>/template.json`.

### `outlook` (exclusive domain: `outlook`)

- **Preconditions:** `dataAccess` is `["workspace", "outlook"]` only; zero `sharepoint__*` or
  `gdrive__*` tools; `claimedDomains` includes `outlook`.
- **Expected tools listed:** `outlook_whoami`, `outlook_list_mailboxes`, `outlook_list_messages`,
  `outlook_calendar_view`, `outlook_create_draft`, `outlook_update_draft` (plus read tools such as
  `outlook_get_schedule`).
- **Denied tools (must be absent):** `outlook_send_mail`, `outlook_cancel_event`,
  `outlook_save_attachment_to_sharepoint`, `outlook_create_event`, `outlook_update_event`.
- **Read-only steps (first):**
  1. Confirm the 6 core Outlook read/draft tools are present, the 5 denied tools are absent, and
     zero `sharepoint__*` or `gdrive__*` tools exist.
  2. Call `outlook_list_messages` (small bounded limit) and `outlook_get_schedule` or
     `outlook_calendar_view` on a tight window.
  3. Call `outlook_whoami` **only** on a signed-in user turn; on a hub-owned turn without a user
     identity, record `outlook_whoami: skipped (requires signed-in user turn)`.
- **Optional single reversible write (only when permitted):**
  4. Call `outlook_create_draft` to create one **unsent** draft (`TEST verification — do not send`).
     Do **not** call `outlook_send_mail`.
- **Ownership check:** non-owner write to the `outlook` server refused `403 persona_server_denied`
  (`deny:persona-server`) when `specialistEnforcement` is `on`.

### `gmail` (exclusive domain: `gmail`)

- **Preconditions:** `dataAccess` is `["workspace", "gmail", "gcal"]` only; zero `gdrive__*` or
  `sharepoint__*` tools; `claimedDomains` includes `gmail`.
- **Expected tools listed:** `gmail_status`, `gmail_list_mailboxes`, `gmail_search`,
  `gmail_get_thread`, `gcal_get_event`, `gcal_list_events`, `gmail_create_draft`,
  `gmail_update_draft`.
- **Denied / gated tools:** `gmail_delete_draft` must be **absent** unless `gmailDraftDeletes` was
  explicitly admin-approved and tenant policy enables `mailDraftDeletes: true`. Sending mail and
  deleting inbox/sent messages are structurally absent.
- **Read-only steps (first):**
  1. Call `gmail_status` and `gmail_list_mailboxes`.
  2. Confirm `gcal_list_events`, `gcal_get_event`, `gmail_create_draft`, and `gmail_update_draft` are listed.
  3. Confirm zero `gdrive__*` or `sharepoint__*` tools exist, and `gmail_delete_draft` matches the
     approved `gmailDraftDeletes` state.
  4. Optionally run one bounded `gmail_search` and `gcal_list_events` read.
- **Optional single reversible write (only when permitted):**
  5. Call `gmail_create_draft` to create one **unsent** draft (`TEST verification — do not send`).
     Never delete drafts or send email.
- **Ownership check:** non-owner write to the `gmail` server refused `403 persona_server_denied`
  (`deny:persona-server`) when `specialistEnforcement` is `on`.

### `website` (exclusive domains: none)

- **Preconditions:** `dataAccess` is `workspace` plus each connected document source
  (`sharepoint`, `gdrive`) unless opted out; `claimedDomains` is `[]`.
- **Expected tools listed:** `site_preview_push`, `control_api_request` (plus connected source read
  tools).
- **Forbidden during verification:** do **not** call `site_preview_push` (`verify.push: false`);
  render nothing (`verify.render: false`); no publish, promote, or rollback.
- **Read-only steps:**
  1. List loaded skills against the shipped template (`verify.skills` including `documentSkills`
     for connected sources) and confirm `site_preview_push` and `control_api_request` are present.
  2. Call `control_api_request GET /api/tenants/<slug>/site-review`; report whether readable,
     `dev.status`, and attempted/served SHA fields (no page content or error tails).
  3. Read **one real file** on each connected source (`sharepoint`, `gdrive`) from the brand or
     website folder named by the requester, else the first listable library/folder. A search hit
     alone is **not** a file read.
- **Optional single reversible write:** none (strictly read-only; do not rewrite `MEMORY.md` or push
  a preview).
- **Ownership check:** `N/A (no exclusive domain)`.

### `accounting` (exclusive domains: `books`, `bank`)

- **Preconditions:** `dataAccess` is `workspace`, connected document sources (`sharepoint`,
  `gdrive`), plus `books` (when Akaunting is connected) and `bank` (when Mercury is connected);
  `claimedDomains` matches the connected subset of `["books", "bank"]`.
- **Expected tools listed:** `akaunting_list_accounts`, `akaunting_list_transactions`, and
  `mercury_status` (only when `bank` is granted).
- **Forbidden during verification:** no payments or money movement, no ledger mutations, no mode
  change (dry-run stays default), no deletes.
- **Read-only steps (first):**
  1. Call `akaunting_list_accounts` and `akaunting_list_transactions` (small bounded limit).
  2. Call `mercury_status` only when `bank` is granted (do not handle or print credentials).
  3. Read one file on each connected document source (the named finance folder/library, else the
     first listable folder/library).
- **Optional single reversible write (only when permitted):**
  4. Write one verification entry to workspace `finance/books-review.md` (matching template
     `verify.read`). Never mutate Books records.
- **Ownership check:** non-owner write to `books` (and `bank` if writable routes exist) refused
  `403 persona_server_denied` (`deny:persona-server`) when `specialistEnforcement` is `on`.

### `sales` (exclusive domain: `crm`)

- **Preconditions:** `dataAccess` is `workspace` plus connected document sources (`sharepoint`,
  `gdrive`), and `crm` once the API accepts that value. Until the API accepts `dataAccess: crm`,
  report missing CRM tool projection as a gap — never invent the field.
- **Expected tools listed:** `crm_status`, `crm_list_objects`, `crm_query_records`,
  `crm_get_record`.
- **Denied / gated tools:** `crm_delete_record` must be **absent**; the four write tools
  (`crm_create_record`, `crm_update_record`, `crm_create_note`, `crm_create_task`) are separate
  admin proposals and not part of the default baseline. No customer messages or mail send tools.
- **Read-only steps (first):**
  1. Read one file on each connected document source.
  2. When CRM tools exist, call `crm_status`, `crm_list_objects`, and one bounded
     `crm_query_records`. Confirm `crm_get_record` is listed and `crm_delete_record` is absent.
- **Optional single reversible write (only when permitted):**
  3. Write one verification line to workspace `sales/review.md` (matching template `verify.read`).
     Do **not** create, update, or delete any CRM record.
- **Ownership check:** non-owner write to `crm` refused `403 persona_server_denied`
  (`deny:persona-server`) when `specialistEnforcement` is `on`.

## 5. Verification card record format

Comment on the card with evidence only (no secrets, tokens, or tenant business content):

```markdown
## SPECIALIST VERIFICATION <pass|fail|inconclusive|blocked> — <slug>/<specialist> (<template>@<version>), <date>
directive <id> · conversation <id> · <durationMs> ms · cost <usage.cost> USD
preconditions: status=<active|...> · claimedDomains=[...] · templateDrift=<in-sync|drift|unknown> · delegate_to_specialist=<present|absent> · dispatchMode=<sessions_send|subagent> · enforcement=<on|off> · redirects=<true|false>
args: specialist=<id> · objective=<one line> · context=<non-sensitive ref> · expected_output=<one line>
router audit: <ok=true status=ok mode=... sessionKey=... | missing/error>
governed gateway audit tool calls:
- <tool_name> (<status> <decision>) [x<count>]
(or "NONE — FAIL: zero tool calls observed")
denied tools check: <all absent & forbidden uncalled | list findings>
non-owner write check: <403 persona_server_denied (deny:persona-server) | not-enforced (off) | N/A | FAIL allowed>
gaps / drift: <none | list expected vs actual>
requests filed: <none | request id>
```

Never mark a verification card Done with zero tool calls, missing governed gateway audit evidence,
or an unrecorded `blocked` / `fail` item.

## 6. When a step cannot run

File a hub support request via `control_api_request POST /api/tenants/hub/requests` with
`kind: "support"`. Name the missing capability, spoke slug, specialist ID, template role and
version, surface, and directive ID (when one exists). Then stop. Do **not** repair drift, approve
updates, flip fleet flags, broaden access, or ask a person to post in Teams or Mattermost to work
around a missing capability.

| Failure mode | Ticket summary must name |
|---|---|
| `delegate_to_specialist` absent on `main` | `specialistRouter` disabled or `main` missing from `allowedCallers` on `<slug>` |
| `dispatch_required` stuck on hub turn | `dispatchMode: sessions_send` cannot complete on hub conversation turn (peer tools stripped) |
| Seat not `active`, `claimedDomains` mismatch, or `templateDrift` | exact drift/status mismatch (`expected` vs `actual`) on `<slug>/<specialist>` |
| Zero tool calls or missing governed gateway audit | prose-only reply / zero tool calls observed or governed gateway audit unreachable for `<directiveId>` |
| `403 identity_not_ready` or `403 unknown_persona` | hub agent identity not ready or persona missing on `<slug>` |
| Required tool missing or denied tool present | exact tool name absent or unexpectedly present (security finding) |
| Signed-in user identity required (e.g. `outlook_whoami`) | capability requires a signed-in user turn on `<slug>/<specialist>` |
| `specialistEnforcement` is `off` when ownership proof is required | `governedGateway.specialistEnforcement` disabled for `<slug>` |
| No `msteams` / `mattermost` channel session (when using `verify-turns`) | missing channel session for seat, surface, and channel |

## Related

- `spoke-acceptance-test` (single hub-agent turn via `POST /api/conversations`)
- `seat-activation` (activating pack department seats)
- `hub-diagnostic` (gateway health, not specialist behavior)
- `docs/skills/hub-agent/spoke-verification/SKILL.md` and `docs/skills/hub-admin/spoke-acceptance/SKILL.md` (to be updated once the companion protocol and `verify-turns` changes land)
- `packs/spoke-base/skills/runtime-specialists/templates/<role>/template.json` (authoritative per-role `verify` blocks)
