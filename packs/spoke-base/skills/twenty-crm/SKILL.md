---
name: twenty-crm
description: >-
  Neutral Twenty CRM doctrine through the governed crm tools. Discover the
  schema, then read or write records. Field shapes, query limits, partial links,
  and write modes live here. A runtime sales seat also follows crm-module.
metadata:
  owner: axle-platform
  version: 1.0.0
  verification: fixtures/twenty-crm.eval.yaml
  origin: "1.0.0 (2026-11-20, SALES U1): tenant-neutral move of the Twenty field and tool doctrine. The department pack keeps its own twenty-crm entry for its personas."
---

# Twenty CRM

Work this spoke's Twenty CRM through the hub-served `crm_*` tools. You do not
hold a Twenty API key and you do not call Twenty's HTTP or GraphQL API
yourself. The hub server holds the tenant key and scopes the call to this
spoke. If you see `twenty.sh` or `TWENTY_API_KEY`, ignore them and use the
tools below.

A runtime sales seat also loads `crm-module`. That skill is narrower: four
reads by default, four named writes only after approval, and `crm_delete_record`
excluded. When both are loaded, `crm-module` decides what the sales seat may
do. This file is the server reference. A department pack persona follows its
own copy of this skill and its own grants.

## Tools

| Tool | Purpose |
|---|---|
| `crm_status` | Configuration and write mode. It does not call upstream. |
| `crm_list_objects` | Start here. Every object type and its fields, including custom ones. |
| `crm_query_records` | List, search, or filter. Args: `object` (plural), `search`, `filter`, `limit`, `depth`. |
| `crm_get_record` | One record by `object` and `id`. `depth` includes related records. |
| `crm_create_record` | Create. Args: `object`, `data`. |
| `crm_update_record` | Partial update. Args: `object`, `id`, `data` (changed fields only). |
| `crm_delete_record` | Delete by `object` and `id`. Irreversible. Server write mode must be `full`. The sales template does not include it. |
| `crm_create_note` | Note helper. `bodyV2` markdown, optional `companyId` or `personId` link. |
| `crm_create_task` | Task helper. Title, body, status, `dueAt`, optional company or person link. |

## How to work

1. Discover the schema first. Call `crm_list_objects`. Object names are plural
   (`companies`, `people`, `opportunities`, `tasks`, `notes`, plus custom
   objects). People are contacts. There is no separate contacts tool.
2. Read with `crm_query_records` and `crm_get_record`.
3. Write only with a tool your grant actually includes.

## Limits

`crm_query_records` `limit` is 1 to 100, default 20, with no cursor or offset.
Output is clipped at 12,000 characters. Query accepts `depth`.
`crm_list_objects` hardcodes depth 1. Never call a bounded or clipped result a
complete set, and never report a partial scan as empty. Do not fabricate a
total.

`crm_create_note` and `crm_create_task` can return "created, link failed".
Read the relation records. Do not recreate the parent to repair the link.
Note dedupe via a trailing thread key lasts 24 hours and is not general
idempotency. The server may retry 429 and 5xx on writes. A non-idempotent
create can duplicate. Reconcile an unknown result by reading before any retry.

## Field conventions

Confirm these against `crm_list_objects`. Do not guess.

- Names are composite for people: `{"name":{"firstName":"Jane","lastName":"Doe"}}`.
  Company `name` is a plain string.
- Emails and phones: `{"emails":{"primaryEmail":"jane@acme.com"}}`,
  `{"phones":{"primaryPhoneNumber":"+1..."}}`.
- Domains: `{"domainName":{"primaryLinkUrl":"acme.com"}}`.
- Currency is micros: `{"amount":{"amountMicros":50000000000,"currencyCode":"USD"}}`
  is 50000 in that currency.
- Note and task body is `bodyV2` markdown, not `body`. Sending `body` is an
  HTTP 400. The note and task helpers set `bodyV2` for you.
- Link a note or task with `companyId` or `personId` on the helper. Other
  relations are `*Id` fields on create or update.
- `crm_create_task` does not take assignee or opportunity. Discover those
  fields for a generic record call.

## Write modes

The hub sets `MCP_CRM_WRITE_MODE` for the whole tenant:

- `none` — read-only.
- `safe` — create and update. Delete denied. Safe is tenant-wide, not "this
  approved item only."
- `full` — create, update, and delete.

A result of "Denied: ... requires a higher write mode" means this tenant is
below the level that action needs. That denial is final for the attempt. Do not work around it with another persona, a direct HTTP call, or a credential.
Do not treat a mode increase as a side effect of one record. Mutations are
audit-logged hub-side (slug, tool, object, id, field keys), not the field
values.

## When the tools are missing

Tools absent from the session means the CRM server is not on this gateway, or
the allow list does not include them. Say so. Connection and timeout failures
are a hub-side fault (the CRM server, this spoke's Twenty backend, or policy).
Report the error. Do not chase a public CRM URL. The server uses the in-cluster
API, not the public ingress.
