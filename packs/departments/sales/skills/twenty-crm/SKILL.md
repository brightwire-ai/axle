---
name: twenty-crm
description: "Work with this spoke's Twenty CRM via the hub-served mcp-crm tools. Use when: creating, updating, querying, or deleting companies, people, opportunities, tasks, notes — or any object — in the CRM. Agent-first full CRUD: discover the schema, then read/write any record."
metadata:
  owner: santiago-sales
  version: 1.1.0
  verification: fixtures/twenty-crm.eval.yaml
  origin: "seed spoke tier; triage KEEP (web search moved here per triage Q3). 1.1.0 (2026-11-20, SALES U1): keep this department entry, including delete under write mode full, beside the spoke-base twenty-crm move."
---

# Twenty CRM — Agent Skill (hub-served MCP)

This department entry stays the pack-persona path. The tenant-neutral server
reference also lives in spoke-base `twenty-crm`. A runtime sales seat follows
`crm-module`, which is narrower (four reads, four opt-in writes, delete
excluded). Do not narrow this file to that default. Delete remains available
here only when write mode is `full`.

Full CRUD against this spoke's Twenty CRM through the **hub-served `mcp-crm`
tools**. You do NOT hold a Twenty API key and you do NOT call Twenty's
HTTP/GraphQL API directly — the hub `mcp-crm` server holds this tenant's key and
exposes a tool surface scoped to THIS spoke only. Just call the `crm_*` tools.

> Superseded: older versions of this skill used a local `TWENTY_API_KEY` +
> `scripts/twenty.sh` hitting `twenty-crm-api:3000`. That path is GONE — the key
> no longer lives on the spoke. If you see references to `twenty.sh` or
> `TWENTY_API_KEY`, ignore them and use the MCP tools below.

## Tools

| Tool | Purpose |
|---|---|
| `crm_list_objects` | **Start here.** Lists every object type + its fields (incl. custom objects/fields). Use it to learn the schema before querying or writing. |
| `crm_query_records` | List/search/filter records of any object. Args: `object` (plural, e.g. `companies`), `search`, `filter`, `limit`, `depth`. |
| `crm_get_record` | Fetch one record by `object` + `id` (with related records via `depth`). |
| `crm_create_record` | Create on any object. Args: `object`, `data` (field map). |
| `crm_update_record` | Partial update. Args: `object`, `id`, `data` (only changed fields). |
| `crm_delete_record` | Delete by `object` + `id`. Irreversible. Requires the tenant's write mode to be `full`. |
| `crm_create_note` | Ergonomic note create (handles Twenty's `bodyV2` markdown + optional link to `companyId`/`personId`). |
| `crm_create_task` | Ergonomic task create (status, `dueAt`, optional company/person link). |

## How to work

1. **Discover first.** Call `crm_list_objects` to see object names (plural) and
   their fields. Object names are what you pass as `object` (e.g. `companies`,
   `people`, `opportunities`, `tasks`, `notes`, plus any custom objects).
2. **Read** with `crm_query_records` / `crm_get_record`.
3. **Write** with `crm_create_record` / `crm_update_record` / `crm_delete_record`,
   or the note/task wrappers.

## Field conventions (Twenty quirks)

These bite if you guess. Confirm against `crm_list_objects` output.

- **Names** are composite: `{"name":{"firstName":"Jane","lastName":"Doe"}}` (people)
  vs a plain string `name` (companies).
- **Emails / phones**: `{"emails":{"primaryEmail":"jane@acme.com"}}`,
  `{"phones":{"primaryPhoneNumber":"+1..."}}`.
- **Domains**: `{"domainName":{"primaryLinkUrl":"acme.com"}}`.
- **Currency / amounts**: micros — `{"amount":{"amountMicros":50000000000,"currencyCode":"USD"}}`
  = $50,000.
- **Note/Task body**: rich text lives in `bodyV2:{markdown:"..."}`, NOT `body`.
  Sending `body` returns HTTP 400. (The `crm_create_note`/`crm_create_task`
  wrappers handle this for you.)
- **Linking** a note/task to a company/person: use the `companyId`/`personId`
  args on `crm_create_note`/`crm_create_task` (they create the note/task target
  for you). For other relations, set the `*Id` foreign-key field on create/update.

## Examples (tool calls)

```
crm_list_objects {}
crm_query_records {"object":"companies","search":"energy","limit":10}
crm_get_record {"object":"companies","id":"<uuid>","depth":1}
crm_create_record {"object":"companies","data":{"name":"Acme Energy","domainName":{"primaryLinkUrl":"acme-energy.com"}}}
crm_create_record {"object":"people","data":{"name":{"firstName":"Jane","lastName":"Doe"},"jobTitle":"VP Ops","companyId":"<uuid>","emails":{"primaryEmail":"jane@acme.com"}}}
crm_update_record {"object":"companies","id":"<uuid>","data":{"employees":500}}
crm_create_record {"object":"opportunities","data":{"name":"Acme AI","stage":"NEW","companyId":"<uuid>","amount":{"amountMicros":50000000000,"currencyCode":"USD"}}}
crm_create_note {"title":"Call notes","body":"Discussed pilot.","companyId":"<uuid>"}
crm_delete_record {"object":"companies","id":"<uuid>"}
```

## Write modes (why a write might be denied)

The hub governs writes per tenant via `MCP_CRM_WRITE_MODE`:
- `none` — read-only.
- `safe` — create + update; delete denied.
- `full` — create + update + delete.

If a write returns "Denied: ... requires a higher write mode", this tenant is
configured below the level that action needs. That is a hub policy decision — ask
the hub (a Control API `support` request) to raise the tenant's write mode; do not try to work around
it. Every mutation you make is audit-logged hub-side (slug, tool, object, id,
field keys).

## Limits

`crm_query_records` `limit` is 1 to 100, default 20, with no cursor or offset.
Output is clipped at 12,000 characters. Never call a bounded result a complete
set. `crm_create_note` and `crm_create_task` can return "created, link failed".
Read the relation records and do not recreate the parent to repair the link.
A trailing thread key dedupes a note for 24 hours only. The server may retry
writes, so reconcile an unknown result by reading before another create.

## If the CRM tools are missing or failing

- Tools absent from your toolset → the `crm` MCP server isn't wired into this
  gateway's config, or its `toolFilter.include` is stale. Hub action.
- Tool calls error with connection/timeout → hub-side issue (mcp-crm pod, the
  spoke's Twenty backend, or a NetworkPolicy). Report to the hub (Control API `support` request); the hub
  `spoke-crm` skill has the troubleshooting decision tree. Do NOT chase the
  public `*-crm.the tenant.ai` URL — the MCP uses the in-cluster API service,
  not the public oauth2-proxy ingress.
