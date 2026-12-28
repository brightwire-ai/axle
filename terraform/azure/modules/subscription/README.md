# modules/subscription

Creates the four plane resource groups and the monthly budget.

| Resource | Name |
|---|---|
| Resource groups | `rg-<prefix>-network`, `rg-<prefix>-platform`, `rg-<prefix>-data`, `rg-<prefix>-tenants` (tag `axle-plane`) |
| Budget | `budget-<prefix>-monthly` on the subscription: actual-spend alerts at `budget_actual_thresholds` %, one forecast alert |

Inputs that matter: `budget_amount` (null skips the budget), `budget_emails` (empty alerts the
subscription Owner role), `budget_start_date` (defaults to the current month; changes are ignored
after creation).

Outputs: `resource_group_names`, `resource_group_ids`, `budget_id`.

Not here: a subscription policy assignment (documented TODO in `main.tf`; the customer's landing
zone usually owns it). Budgets warn, they never stop resources.
