---
name: books-module
description: >-
  Keep this spoke's Books module (the accounting ledger) through the governed akaunting
  MCP tools: accounts, categories, transactions, invoices, bills, contacts and reports.
  Follow the posting ladder: L0 reads, L1 drafts, L2 explicit status asks, L3 ledger
  writes under an approved rule or exact-item approval, L4 record-first deletes.
  Parity before posting, receipts per attempt; never move money or handle credentials.
  The accounting seat runs its own mercury-books-sync skill and Books board client.
metadata:
  owner: axle-platform
  version: 1.1.0
  verification: fixtures/books-module.eval.yaml
  origin: "1.1.0 (2026-11-16, ACCT U1 final): the PRD posting ladder L1-L4, recovery reads before deletes, receipts, the seat's own Books board client; mercury-books-sync is the seat's own skill"
---

# books-module

Use this on a spoke with the Books module. Its MCP server is `akaunting`; call its tools
directly, one call at a time. A seat that has not been granted the server says so and stops;
never route a books call through another persona that has it. You hold no books credential:
the server reads its own secret, and you never see, print or ask for a token.
Tools come with the `books` data source and bank tools with `bank`, using per-seat
clients; an unavailable source is a gap, never an extraTools proposal.

Books is the system of record for money. A Sheet, a dashboard or a Doc is a view or a
scratch model. When the ledger and a copy disagree, the ledger wins and the copy gets
fixed, never the reverse. The Mercury bank sync is the accounting seat's own
`mercury-books-sync` skill and its crons; its files and its job message own that
sync's mode and state. This skill is the module doctrine beside it.

## Reads

`akaunting_status`, `akaunting_list_accounts`, `akaunting_list_categories`,
`akaunting_list_contacts`, `akaunting_list_transactions`, `akaunting_list_invoices`,
`akaunting_list_bills`, `akaunting_get_document` and `akaunting_get_report` are reads;
no approval ask. Paginate with `page` until a page returns fewer rows than the limit.
Each Books account shows `[id] name (number)`; each category shows its type (income or
expense). Reports (profit and loss, balance sheet, cash flow) are read as named, never
re-derived by hand from rows when the report exists.

## Posting ladder

- **L0 reads:** always allowed; no approval ask.
- **L1 drafts:** create or update contacts, categories, invoices and bills on a person's
  ask or as part of a job the reviewed `finance/books-sync.md` enables. Show the result
  before calling it done; read it back.
- **L2 status:** mark invoice sent (`akaunting_mark_invoice_sent`) or change settings
  only on an explicit per-item ask. Mark sent follows explicit words only.
- **L3 ledger:** `akaunting_create_transaction`, `akaunting_record_payment` and
  `akaunting_update_transaction` only under an approved rule in `apply-rules` or an
  exact-item approval. Every post names the rule or approval. Account balance/currency
  changes need exact-item approval and before/after evidence.
- **L4 deletes:** `akaunting_delete_*` only on a person's explicit ask or as the stated
  fix for a reconciliation finding the person approved. Before the call, save the full
  record as read that turn, reason and who asked under **Deleted** in
  `finance/books-review.md`, so it can be recreated. Use `akaunting_get_contact`,
  `akaunting_get_account`, `akaunting_get_category`, `akaunting_get_transaction`,
  `akaunting_get_payment`, or `akaunting_get_document` for invoices and bills.
  No bulk delete past 5 per turn without a per-item yes. For a transaction or payment,
  say what the bank row will look like in the next sync (including possible reimport).
  Deletes are listed by default (`booksDeletes: true`); a person can opt out with
  `booksDeletes: false`. Until the hub activates the accounting policy override the
  gateway refuses deletes with `approval_required`: report the refusal and the
  review-file entry already written, never claim a delete succeeded.

## Attempt records

Every L3 and L4 call gets a row in `finance/books-sync.state.md`'s Attempts table.
Before calling, write the review entry and time and append the attempt: attempt id,
time, tool/operation, company, record, authority (rule/date or exact-item who/when),
pre-call reference, receipt, observed outcome and retry link. Every Akaunting result
ends with `receipt: requestId=<id>`; record that requestId per attempt. If absent,
record "no receipt" and the observed error or unknown outcome, never invent success.
Retries are new linked attempts; reconcile uncertain outcomes by reading Books first,
never blindly retry or count an unknown as posted.

If the gateway answers `approval_required` or denies the tool, stop posting and
keep the remaining rows held, and say so. Do not ask for a Control API approval
record and do not retry the refused row in the same run.

## Mode and rules

The mode is the tenant admin's decision, recorded where the spoke keeps it (the sync
config file on a spoke that runs the sync job, else the seat's own notes): `dry-run`
(the default; nothing posts, rows are listed as "would post") or `apply-rules` (with
date and who set it). A job message that names a mode wins over the file; update the
file with the date and the source.

Categorization rules are approved by a human, one table row each, checked top to bottom;
the first match wins, so the narrower match sits above the broader one. A rule whose
`category_id` no longer exists is skipped and reported, never repaired. A row with no
matching rule is **held** with a suggested category, a one-line reason and a confidence
(high, medium or low). Nothing has been approved yet: propose a starter set from Books
history and hold it; nothing posts.

The review list numbers held rows `H1, H2 ...` and proposed rules `R1, R2 ...` so a
human can answer in one line. Accept only the tenant admin, or a person they named, in
their own words: "post H1", "H2 is Travel" (resolve the name to an id; ask when two
match), "always" on a row (also add the rule, with today's date and their name),
"approve R1-R3", "skip H4". Post exactly the rows named and nothing else. A held row
stays held in `dry-run`, with the approval kept for when the mode changes.

## Parity before posting

Before any post, compare the Books balance with the source of money (the bank feed or
the statement the person named) per account. The delta should equal the signed sum of
the new rows plus pending. When it does not (within 1.00), post nothing this run and
report the unexplained gap with both numbers. A human has to look.

## Invoices and bills

L1 permits `akaunting_create_invoice`, `akaunting_create_bill` and `akaunting_update_*`
draft tools on the authority above. Read every document back and check its
total equals the sum of its line items; a doubled or wrong total is reported and
corrected under L1 authority, never called done unchecked. A document stays **draft**
until an explicit L2 ask to mark sent. Never email a customer from the books; delivery
goes through the mail path with its own confirmation rules.

## Books board

Use the seat's own scoped Planka client: `planka_create_card`, `planka_move_card`,
`planka_create_comment`. Reads use the shared client. One card per held batch, rule
proposal, hygiene finding and close pack. If the Books board is absent, report the gap
and keep the work in the workspace review file.

## Never

- Never pay or move money through any bank-side action (there is no tool; Mercury is
  read-only). Recording a payment in Books under an approval is not moving money.
- Never post without a rule or approval; never invent a category. A new transaction
  whose number is already in Books or still pending is not posted.
- Never delete without the saved record and reason.
- Never handle credentials: never ask for, accept or write a credential. A pasted token
  gets a refuse-and-rotate reply and a "credential exposed in chat, rotate" Books board
  card without the value. No card numbers or raw statement PDFs in chat or files.

## Memory

Record decisions, never live figures: mode changes with date and who, the account map,
rule approvals. No balances, account numbers or full ledgers in memory files or the
vector index. A report carries the numbers of that run only.
