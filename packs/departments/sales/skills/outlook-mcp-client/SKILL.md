---
name: outlook-mcp-client
description: Outlook calendar + policy-gated mail send via hub mcp-outlook (Graph app-only). Calendar any-user; mail send allowlisted from only. Mail READ stays outlook-client.
metadata:
  owner: santiago-sales
  version: 1.0.0
  verification: fixtures/outlook-mcp-client.eval.yaml
  origin: "seed spoke tier; triage KEEP (web search moved here per triage Q3)"
---

# Outlook MCP Client (hub MCP calendar)

On-demand **Microsoft Outlook calendar** access through hub multi-tenant MCP
`mcp-outlook`. Graph credentials live **only on the hub**. This skill is usage
policy for spoke agents — it does not hold secrets or call Graph directly.

**Not this skill:** mail **read** (`outlook-client` spoke-local Graph CLI), mail
**ingest** (`outlook-ingest`), Teams structure/history (`ms-teams-client`),
SharePoint files (`sharepoint-client`).

## Prerequisites

- Spoke `mcp.local.json5` includes server `outlook` →
  the governed gateway entry for `outlook` that the sidecar writes (loopback proxy, tenant JWT rotated hourly); you never see a token
  `tenant--<slug>--MCP_TOKEN` (same token family as sharepoint / ms-teams / aws)
- Spoke NetworkPolicy allows egress to platform `app=mcp-outlook` (port 8080)
- Hub `platform/mcp-outlook` has that tenant’s `MSFT_*` creds + calendar consent

Tenant C pilot (2026-07-28): wired — MCP server + `mcp.servers.outlook`
on the pilot spoke; calendar writes require hub `OUTLOOK_CALENDAR_WRITES_ENABLED=true`.

## When to use

- Resolve a user (UPN / email / name) before calendar ops
- List calendars or a **calendar view** window (busy/free grounding)
- Get one event by id
- Create / update / cancel calendar events (when hub writes flag is on)
- Schedule with optional attendees / Teams online meeting flag on the event

## When NOT to use

- **Mail send** — only via `outlook_send_mail` when hub `OUTLOOK_MAIL_WRITES_ENABLED=true` and `from` is on `OUTLOOK_MAIL_SEND_ALLOWLIST`. Draft/reply still out of scope.
- **Mail READ** — still `outlook-client` (not this MCP) unless promoted later.
- **Mail READ** (pull message/thread/search) — use `outlook-client` (spoke-local
  Graph app-only CLI), not this skill
- **Closed-loop mail ingest** — `outlook-ingest`
- Teams channel history / team structure — `ms-teams-client`
- SharePoint files — `sharepoint-client`
- Cross-tenant calendar — impossible; token → one slug → one tenant
- Dumping multi-week calendars into context — keep windows tight; summarize

## App-only semantics (read this)

- Auth is **application** (client credentials), not delegated user sign-in.
- **Agent must pass the target user** (UPN or AAD object id) on every mailbox
  tool. There is no “signed-in me”.
- **Product policy: any-user** in the tenant the app can access (not a
  hard-coded mailbox allowlist in S1). Treat as privileged: only touch
  mailboxes the task needs; prefer non-customer-facing probe mailboxes for tests.
- Writes are **hub-gated**: `OUTLOOK_CALENDAR_WRITES_ENABLED` on `mcp-outlook`.
  If `outlook_whoami` shows writes disabled, do not promise creates.
- Daily quotas (hub process-local): event creates / updates per day.
- Never ask the user for Graph client secrets. Fail-closed → escalate to hub.

## Tools (MCP)

Args are **snake_case** at the tool boundary (`time_zone`, `event_id`,
`is_online_meeting`, `body_content_type`).

### Read

| Tool | Notes |
|---|---|
| `outlook_whoami` | Slug, Graph app client id (**not** secret), write flag, quotas/caps |
| `outlook_resolve_user` | `query` = UPN, email, or displayName fragment |
| `outlook_list_calendars` | `user` required — ids + default flag |
| `outlook_calendar_view` | `user`, `start`, `end` (ISO-8601) required; optional `top` (clamped) |
| `outlook_get_event` | `user`, `event_id` |

### Write (hub flag `OUTLOOK_CALENDAR_WRITES_ENABLED`)

| Tool | Notes |
|---|---|
| `outlook_create_event` | **Required:** `user`, `subject`, `start`, `end`, **`time_zone`**. Optional: `body`, `body_content_type` (`text`\|`html`), `location`, `attendees[]`, `is_online_meeting` |
| `outlook_update_event` | `user`, `event_id` + patch fields; include `time_zone` when changing start/end |
| `outlook_cancel_event` | `user`, `event_id` — P1 path **DELETE** event (idempotent on 404) |

### Mail write (hub flag `OUTLOOK_MAIL_WRITES_ENABLED` + allowlist)

| Tool | Notes |
|---|---|
| `outlook_send_mail` | **Required:** `from` (allowlisted UPN), `to[]`, `subject`, `body`. Optional cc/bcc, `body_content_type` text\|html, `save_to_sent_items` default true. Probe subject prefix **`[mcp-outlook-mail-probe]`**. Fail closed if flag off, allowlist empty, or from not listed. |

### Explicitly out of scope

- draft / reply / forward — still out of scope (send is allowlisted-only)
- Mail search/get — `outlook-client` skill
- Subscriptions / delta webhooks

## Mail send rules (B2)

1. Check `outlook_whoami` for `mailWritesEnabled` and allowlist count — **separate** from calendarWrites.
2. Only send from allowlisted mailboxes (CI: carlos@, contact@). Never invent from addresses.
3. Prefer internal recipients for tests; subject prefix `[mcp-outlook-mail-probe]`.
4. Do not retry blindly on success (double-send risk).
5. Mail **read** remains `outlook-client` skill.

## Operating rules

1. Start with `outlook_whoami`. Confirm slug + whether calendar writes are enabled.
2. Resolve ambiguous people with `outlook_resolve_user` before create.
3. **View then create:** `outlook_calendar_view` on a tight window before
   `outlook_create_event`. No free/busy optimizer in S1.
4. Always pass **`time_zone`** on create (IANA or Windows, e.g. `America/Chicago`
   or `UTC`). Do not omit or invent “local”.
5. Prefer small attendee lists; hub caps body size and attendee count.
6. **Probe / test events** must use subject prefix **`[mcp-outlook-probe]`** and
   must be cancelled/deleted when done (leave zero junk).
7. Online meeting on an event (`is_online_meeting=true`) is still **Outlook
   calendar** surface — not a substitute for Teams channel/transcript tools.
8. Do not use this MCP for mail. If the user asks to send email, refuse path
   here and use outlook_send_mail only when mailWritesEnabled and from is allowlisted.

## Example agent path (E2E)

```text
1. outlook_whoami
2. outlook_resolve_user  query=<upn or name>
3. outlook_calendar_view user=<upn> start=<iso> end=<iso>
4. outlook_create_event  user=... subject="[mcp-outlook-probe] ..."
                         start=... end=... time_zone=America/Chicago
                         attendees=[...]  # optional
5. outlook_get_event / calendar_view confirms
6. outlook_cancel_event  user=... event_id=...   # cleanup probes
```

## Enable on a spoke

1. Hub: `mcp-outlook` healthy; tenant `MSFT__<SLUG>__*` + token in `SPOKE_TOKENS`.
2. Spoke NetworkPolicy egress → platform `app=mcp-outlook` port 8080.
3. `mcp.local.json5` server key **`outlook`** (see CI pilot).
4. Opt-in seed: `SEED_EXTRA_SKILLS=...,spoke/outlook-mcp-client` on the gateway
   skill-seed initContainer (same pattern as `spoke/ms-teams-client`), **or**
   copy this skill onto the PVC under
   `/home/node/.openclaw/skills/outlook-mcp-client/` for a one-off.
5. Smoke: agent → `outlook_whoami` + `outlook_calendar_view` on a known user.

## Verification

```bash
# from hub or in-cluster
(Health is the hub's job: if the tool is missing from your tool list, file a Control API `support` request.)
# expect ok, calendarWrites true|false, tenantsConfigured >= 1
# spoke: agent turn → outlook_whoami + resolve + view
```

## Related

- Plan: hub `docs/mcp-outlook-tdd-plan.md`
- Server: `infra-config/services/mcp-outlook`
- Product surface: `docs/m365-mcp-product-surface.md`
- Sibling: `outlook-client` (mail read), `outlook-ingest`, `ms-teams-client`,
  `sharepoint-client`
- Hub index: `docs/hub-served-mcps.md` (P6 may add full row)
