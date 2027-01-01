# mcp-akaunting (MCP server package)

Akaunting books (invoices, bills, contacts, accounts, transactions, settings) for
spoke agents through the governed gateway, with the tenant's own Akaunting API
user. Package contract: `tools.yaml` (PRD 14). Do not change tool tiers here.

- Identity: the gateway sets `X-Axle-Tenant` (signed when the public key is
  mounted); the slug selects the tenant's Akaunting credentials (`credsFor()`).
- Credentials: `int--akaunting--<slug>--{EMAIL,PASS,COMPANY}`.
- `akaunting_status` (read) answers without an upstream call.

## Write gates

All three gates default off.

| Gate | Env | What it allows |
| --- | --- | --- |
| Writes | `MCP_AKAUNTING_ALLOW_WRITES` | Documents, contacts, accounts, and categories |
| Ledger writes | `MCP_AKAUNTING_ALLOW_LEDGER_WRITES` | Transactions, payments, and the money-affecting fields below |
| Settings | `MCP_AKAUNTING_ALLOW_SETTINGS` | Company and invoice settings |

Money-affecting fields:

| Tool | Field or action | Gate |
| --- | --- | --- |
| `akaunting_create_account` | `opening_balance` omitted or `0` | Writes |
| `akaunting_create_account` | non-zero `opening_balance` | Writes and ledger writes |
| `akaunting_update_account` | `opening_balance` supplied (including `0`) | Writes and ledger writes |
| `akaunting_update_account` | name, number, currency, bank name | Writes |
| `akaunting_update_invoice` | `status` `draft`, `sent`, or `cancelled`; omit to keep the stored status | Writes |
| `akaunting_update_bill` | `status` `draft`, `received`, or `cancelled`; omit to keep the stored status | Writes |
| `akaunting_delete_invoice` / `akaunting_delete_bill` | document with no linked payments and not paid/partial | Writes |
| `akaunting_delete_invoice` / `akaunting_delete_bill` | paid/partial, or any linked transaction/payment | Writes and ledger writes |
| `akaunting_create_transaction`, `akaunting_record_payment`, `akaunting_update_transaction`, `akaunting_delete_transaction`, `akaunting_delete_payment` | ledger movement | Ledger writes |

Invoice and bill updates refuse `paid`, `partial`, and any other status outside
the allowlist. Deleting a document that still has linked payments also removes
those payments, so that delete stays behind the ledger gate.

```bash
npm ci && npm run build && npm test
```
