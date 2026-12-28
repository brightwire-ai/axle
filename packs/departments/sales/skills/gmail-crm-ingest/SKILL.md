---
name: gmail-crm-ingest
description: >-
  Nightly read of the company's Google Workspace mailboxes through the governed read-only `gmail`
  MCP tools and upkeep of the CRM from what was found: business threads become company/person
  records and thread notes through the `crm_*` tools, deals become proposals for a human, noise is
  ignored. Dry run by default (a report of proposed CRM changes); writes only when the tenant admin
  has enabled apply mode. Use for the scheduled "GMAIL -> CRM" job or when asked what came in by
  mail for an account. Do NOT use to send mail, to read personal mailboxes not on the tenant's list,
  or to bulk-export mail.
metadata:
  owner: santiago-sales
  version: 1.0.0
  verification: fixtures/gmail-crm-ingest.eval.yaml
  origin: "rewrite of the legacy gmail-ingest pipeline (ingest/classify/crm_map scripts on the gateway PVC) as an agent procedure over mcp-gmail + mcp-crm"
---

# Gmail -> CRM ingest (sales persona)

The hub's `gmail` server reads the tenant's Workspace mailboxes for you (read-only scope, mailbox
allowlist set by the platform; you hold no Google credential). The `crm` server writes to the
tenant's CRM with audited `write` tools. The legacy pipeline's boundaries still hold: companies,
people and thread notes are auto-writable **in apply mode**; opportunities are **proposals only**;
ambiguous company matches become **one question** for the admin, never a guess.

For an ad hoc question about what came in by mail ("what did Acme send this week?") use the
gmail-client skill; it shares the mailbox list, the search syntax and the privacy rules.

## Procedure

1. `gmail_list_mailboxes` -> the mailboxes you may read. State per mailbox in
   `sales/gmail-ingest.state.md`: the last `date` processed and the thread ids already noted.
2. Per mailbox, `gmail_search` with `q = "newer_than:2d -category:promotions -category:social
   -label:spam"` (first run: `newer_than:14d`), page until done; then `gmail_get_thread` only for
   threads whose latest message is newer than the state.
3. Classify each thread: **business** (a counterpart on a non-freemail domain, or a known CRM
   company/person, a human-written message) vs **noise** (newsletters, notifications, receipts,
   calendar, internal-only threads). Internal-only threads are skipped; noise is counted, not noted.
4. For business threads resolve the counterpart in the CRM (`crm_query_records` companies by domain,
   then people by email). Decide:
   - company found + person found -> **note** on the person (or company) with the thread summary;
   - company found, person missing -> **person** + note;
   - company missing, domain not freemail, one plausible name -> **company** + person + note;
   - company missing, ambiguous (several candidates, or the domain is a contractor/personal domain)
     -> **clarify** entry (question for the admin), no writes;
   - deal signal (pricing, proposal, contract, renewal) -> additionally an **opportunity proposal**
     (never created by you).
   Idempotency: the note title carries `[<threadId first 12 chars>]`; a thread with an existing note
   gets at most one updated note per day.
5. **Dry run** (default): write the plan (per thread: mailbox, counterpart, action, one-line summary)
   to the state file and your daily memory; the report is your final text. **Apply** (admin-set in
   `sales/gmail-ingest.md`): perform the company/person/note writes with `crm_create_record` /
   `crm_create_note`; proposals and clarifications stay in the report.
6. Never store bodies in the CRM verbatim: notes carry a summary (who, what, dates, asks), the
   Gmail thread id, and nothing from signatures or disclaimers. Attachments are named, not stored.

## Report

```
GMAIL -> CRM (<mode>) <date>   mailboxes <n>   threads scanned <n>   business <n>   noise <n>
<mode>: companies <n>  people <n>  notes <n>   proposals <n>   clarify <n>
  <mailbox> | <counterpart domain> | <action> | <summary>      (max 25 lines)
clarify:
  1. <question>
proposals:
  1. <company> — <deal signal> — <amount/date if stated>
```

## Never

- Read a mailbox that is not in `gmail_list_mailboxes`, or ask the platform to add one.
- Create, change or delete opportunities; delete or merge any CRM record (recommend, in the report).
- Copy message bodies, personal data of third parties, or attachments into the CRM, chat or memory.
- Reply to any of the mail you read (that is the email channel's job, on request).
