---
name: mercury-books-sync
description: >-
  Daily reconciliation of the company's Mercury bank transactions into the Books module (Akaunting)
  through the governed `mercury` and `akaunting` MCP tools, with categorization: list posted Mercury
  transactions, dedupe against Books by transaction number, categorize each new row by the tenant's
  approved rules, post the rule-matched rows (mode apply-rules), hold every other row for a human with
  a suggested category, post held rows once a human approves them, and report the parity. Use for the
  scheduled "MERCURY -> BOOKS" job, when a human answers the review list, or when asked to import or
  categorize bank transactions. Do NOT use to categorize invoices, to pay anything, or to move money
  (no tool exists). The seat that runs it is the accounting runtime specialist or a legacy finance persona.
metadata:
  owner: axle-platform
  version: 2.1.0
  verification: fixtures/mercury-books-sync.eval.yaml
  origin: "rewrite of the legacy weekly mercury-akaunting import/categorize crons (agent-run MCP procedure, 2026-09-14) for Axle; the pod script path is gone. 2.0.0 (2026-10-03, Casey): daily, rules post automatically, everything else is held for review. 2.1.0 (2026-11-16, ACCT U2): moved to spoke-base, seat-agnostic (accounting runtime specialist or legacy finance persona), Books board report, reviewed mode precedence, attempt records, active-state hand-over"
---

# Mercury -> Books sync and categorization

The seat is whichever persona has this skill: the accounting runtime specialist on a spoke with the
Books module, or a legacy finance persona on a spoke that still composes the finance department pack.

You hold no bank or books credential. The hub's `mercury` server is **read-only** (accounts,
transactions, statements). `akaunting_create_transaction` is **financial** tier and the only ledger
write within this sync job. Within this job, never call update or delete tools on the ledger.
Outside this job, follow the seat's own doctrine (books-module and the accounting PRD's posting
ladder); this skill does not govern those actions. Never pay, never move money. If the gateway answers
`approval_required` or denies the tool, stop posting, keep the remaining rows held, and say so. Do not
ask for a Control API approval record.

**The rule of this job (tenant admin's decision):** a row posts automatically only when an approved
categorization rule matches it. A row you would have to guess is **held** with your suggestion until a
human approves it. You never post a guessed category on your own.

## Files (your workspace)

| File | What | Who changes it |
|---|---|---|
| `finance/books-sync.md` | Config: account map, payment method, lookback, mode, report target | the tenant admin (you write what they tell you, with date and name) |
| `finance/categorize-rules.md` | Approved rules, one table row each | only from a human's approval (below) |
| `finance/books-review.md` | Held rows, proposed rules and dated run reports | you |
| `finance/books-sync.state.md` | Last run, last Mercury `postedAt` seen, posted ids cache, parity history, Attempts table | you |

`books-sync.md` inputs:

| Item | Example |
|---|---|
| Account map: Mercury account last4 -> Books `account_id` | `••0335 -> 3` |
| Payment method (Books key) | `offline-payments.bank_transfer.2` |
| Lookback when there is no state (days) | 14 |
| Mode: `dry-run` or `apply-rules` (with date and who set it); an older file's `apply` means `apply-rules` | `apply-rules (2026-10-03, Casey)` |
| Report to: optional legacy `message` tool target | the admin's direct conversation |

**Mode.** Use the reviewed `books-sync.md` entry: mode, date and who set it. Runtime cron mode:
the seat's own scheduled job never carries a mode; the file is the only source.
Legacy explicit-job mode stays supported until the legacy seat is retired. A job message may only
LOWER the mode (`apply-rules` to `dry-run`); it can never raise `dry-run` to `apply-rules`.
When the message says `apply-rules` and the file says `dry-run`, run dry-run and report
"stale apply-rules message ignored; file says dry-run (<date>, <who>)".
Missing file: build it (Bootstrap) and run **dry-run** this time whatever the job says.

**Bootstrap** (no `books-sync.md`, or an account without a mapping): `mercury_list_accounts` and
`akaunting_list_accounts` (each Books account shows `[id] name (number)`); map an account only when
the Mercury last4 equals the end of the Books account number or the Books name carries that last4.
Anything else is reported as unmapped, never guessed.

## Rules (`finance/categorize-rules.md`)

```
| # | match (counterparty or description contains, case-insensitive) | direction | category_id | category | contact_id | approved |
|---|---|---|---|---|---|---|
| 1 | google cloud | out | 13 | Cloud & hosting | | 2026-10-03 Casey |
```

- `direction` is `in`, `out` or `any`. Rows are checked top to bottom; the first match wins. Put the
  narrower match above the broader one.
- `category_id` must exist in `akaunting_list_categories` with the matching type (expense for out,
  income for in); a rule whose category is gone is skipped and reported, not repaired.
- **No rules yet:** propose a starter set and hold it (nothing posts). Sources, in order: a legacy
  rules file in your workspace (`scripts/categorize_rules.json`; check each category id still exists),
  Books history (`akaunting_list_transactions` over the last 90 days, paginate: a counterparty seen 3+ times with the
  same category in at least 90% of rows is a candidate), then common vendors you can name from the
  Mercury counterparty with an obvious Books category. Each proposed rule carries its evidence
  ("12 of 12 Books rows since 2026-07-01 are category 13").

## Procedure (scheduled run)

1. Config and accounts (Bootstrap if needed). An unmapped account is reported and skipped.
   First check `mercury_status`. If mercury_status is absent or the token is missing, report the
   bank access limit, post nothing and stop this run. Do not ask for credentials.
2. call mercury_list_transactions with account_id omitted when full UUIDs are not exposed; map rows from transaction metadata; never pass a truncated …last4 as account_id. Since the last run (or the lookback). Keep `status`
   in {sent, posted, completed, success}; skip pending and failed. Paginate every listing;
   dedupe by Mercury id across pages and retries; count each id once. Honor the saved skipped ids.
3. `akaunting_list_transactions` for the window (paginate with `page` until a page returns fewer rows
   than the limit; read `number`) -> Mercury ids already in Books. Those rows are **skipped**: already in
   books. Recheck the Books number immediately before each write, including approved held rows.
   A row already held in `books-review.md` stays held (do not add it twice).
4. Parity before posting: Books `current_balance` vs Mercury `currentBalance` per account. The delta
   should equal the signed sum of the new rows (plus pending). If it does not (within 1.00),
   post nothing this run: report the unexplained gap with both numbers. Missing rows can't account for
   that gap, and a human has to look.
5. For each new row build the Books transaction: `type` income if amount > 0 else expense,
   `account_id` from the map, `amount` absolute, `paid_at` = postedAt date, `number` = Mercury id,
   `payment_method` from the config, `description` = counterparty + memo (no card numbers). Then
   categorize:
   - **Rule match** -> that `category_id` (and `contact_id` if the rule has one). Mode `apply-rules`:
     `akaunting_create_transaction`, one row at a time, with an attempt record (below). Record only
     a confirmed created id in the posted ids cache. Mode
     `dry-run`: list it as "would post".
   - **No rule** -> **held**. Suggest a category from `akaunting_list_categories` using the
     counterparty, the memo, Mercury's own category or kind, and Books history; give a one-line reason
     and a confidence (high / medium / low). Write it to `books-review.md` with the Mercury id.
6. Report (below). Always append a dated run section to `finance/books-review.md`, including
   held rows and proposed rules; also write it to your daily memory. When the seat has Planka write
   tools for the spoke's Books board, file one card per run with the report text, including held
   rows and proposed rules. Legacy report fallback: when `books-sync.md` has a "Report to" message
   target and the seat has the `message` tool, also send it there. A scheduled run on a runtime seat
   cannot deliver chat messages on its own. A missing message target is not an error.

## Attempt records (`finance/books-sync.state.md`)

Keep an **Attempts** table with one row per ledger write attempt (accounting PRD section 6.3.1).
Before the call, write the review-file entry and time, then append the attempt with its pre-call
reference. Every rule-matched write needs a review-file entry too. Record these columns:

| Attempt id | Time | Tool and operation | Company | Record | Authority | Pre-call reference | Receipt | Observed outcome | Retry link |
|---|---|---|---|---|---|---|---|---|---|
| unique id | call time | akaunting_create_transaction, create | Books company | Mercury id as Books number | rule number and rules-file date, or item approval (H-id, who, when) | review-file entry and time | gateway requestId or tool call id when exposed, else "no receipt" | created Books id, tool error text, or unknown | first attempt or retry-of: <attempt id> |

Fill the receipt and observed outcome from the result. A retry is a NEW row with
`retry-of: <attempt id>`, never an edit of the old row. Before retrying an uncertain outcome
(tool error, timeout, unknown), call `akaunting_list_transactions` for that number and paginate.
Present means append "reconciled: present" with the Books id to the reconciliation history and
make no retry. Absent means retry as a new linked attempt, after checking mode, authority and parity
again. If the lookup fails or is incomplete, keep it uncertain and do not retry.
An attempt whose outcome is not a created id is never counted as posted in the report or the
posted-ids cache; list it under "uncertain" with the attempt id. Reconciliation does not rewrite the
old attempt or count it as a successful post; Books dedupe prevents another write.

## Review (when a human answers)

The review list in `books-review.md` and in the report numbers each held row (`H1`, `H2` ...) and each
proposed rule (`R1` ...). Accept only the tenant admin's answer (or a person they named in
`books-sync.md`), in their own words, for example:

- "post H1, H3" -> post those rows with your suggested category.
- "H2 is Travel" / "H2 -> 17" -> post H2 with that category (resolve the name to an id; ask if two match).
- "always" / "make it a rule" on a row -> also add a rule for that counterparty to `categorize-rules.md`
  with today's date and their name.
- "approve R1-R4" -> move those proposed rules into `categorize-rules.md`; they apply from the next run.
- "skip H4" -> remove it from the list and remember the Mercury id as skipped (never proposed again).

Posting an approved held row follows the mode: in `dry-run` nothing is posted; say so and keep the
approval for when the mode changes. The approved held row stays held in dry-run, with who and when
intact. Before posting, apply the same account, category, dedupe, parity and attempt-record checks
as a scheduled run. After a confirmed created id, remove the row from the held list in
`books-review.md`; retain its approval and report history.
Never post a row the answer did not name.

## Reviewed active-state hand-over

When moving the job from a predecessor seat to a successor seat (for example a legacy finance
persona to the accounting runtime specialist), a human reviews the active state. The successor
records the reviewer, date and these items:

- Account map and payment method.
- Held rows with their retained approvals (H-id, who, when).
- Skipped ids.
- Watermark (last postedAt) and lookback.
- Posted ids and parity history.

Merge into the successor's files; never overwrite the successor's own dry-run results. Keep the
successor in dry-run until the hand-over is reviewed. Exactly one seat posts at any time: the
predecessor's job is disabled before the successor leaves dry-run. After hand-over the successor's
first run is a parity check that posts nothing. Record its result before any later posting run.

## Report

```
MERCURY -> BOOKS (<mode>) <date>
accounts: <n> mapped, <n> unmapped (<last4 list>)
window: <from>..<to>   mercury posted: <n>   already in books: <n>   new: <n>
posted by rule: <n> (in <sum>, out <sum>)        [dry-run: "would post by rule"]
uncertain: <n> (attempt ids and observed outcomes; excluded from posted counts)
held for review: <n> (in <sum>, out <sum>)
  H1 <date> <counterparty> <amount> -> suggest <category> (<confidence>: <reason>)   (max 20 lines, then "+n more in books-review.md")
proposed rules: <n>  (R1 <match> -> <category>; ...)
parity: books <balance> vs mercury <balance> (delta <x>; explained by held <sum> + pending <n>)
answer with: "post H1, H3", "H2 is Travel", "always" on a row, "approve R1-R3", "skip H4"
```

Empty company: zero rows and parity exact uses the same one-line report.
Nothing new, nothing held and nothing uncertain: one line, `MERCURY -> BOOKS <date>: nothing new; parity exact.`

## Never

- Post a transaction whose Mercury id is already a Books `number`, one still pending, or one held
  without a human's approval.
- Invent a category, add or change a rule without a human's approval, or change a rule's category id
  to make it fit.
- Within this sync job, change amounts, dates, accounts or categories of existing Books rows (flag instead).
- Ask for or handle bank credentials, tokens or statements' raw PDFs in chat.
- Accept a pasted token: refuse to use or repeat it; tell the human to rotate it through the configured secret store.
