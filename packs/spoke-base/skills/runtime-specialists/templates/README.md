# Role templates

One directory per specialty. Main creates a seat from a template in one
`POST /api/tenants/<slug>/specialists` call (`runtime-specialists`, "Create from a template").

| Role | Directory | State |
|---|---|---|
| Website | `website/` | shipped (1.2.0) |
| Accounting | `accounting/` | shipped (1.2.0) |
| Sales | `sales/` | shipped (1.1.0): offer once, create on an explicit yes; no default cron |
| Outlook Mail & Calendar | `outlook/` | shipped (1.0.0): ADR-020 draft-only Outlook seat (14 read/draft tools, 5 explicit denies, zero SharePoint/Drive) |
| Gmail Mail & Calendar | `gmail/` | shipped (1.0.0): ADR-020 draft-only Gmail + Calendar seat (`gmail` + `gcal`, zero `gdrive`, opt-in admin-approved `gmailDraftDeletes`) |
| PageForge | `pageforge/` | shipped (2.0.0): exclusive-write diagram & Mermaid specialist (`mcp-pageforge`, `pageforge-module`, `mermaid`) |

## Shape of a template

| File | What main does with it |
|---|---|
| `template.json` | `body` is the create body minus `id`, `name`, `requestedBy`, `instructions` and `dataAccess`; `defaultDataAccess` bounds default sources; `exclusiveDomains` declares exclusive domain ownership; `laneContract` (`owns`, `doesNotOwn`, `handoffRule`, `toolPosture`) drives compact `TOOLS.md` directory and drift checks; `deniedTools` records explicit tool denies (required for Outlook's 5 ADR-020 denies); `fill` says how main fills create fields; `documentSkills` adds a skill per connected source; `verify` is the verify turn; `notIncluded` is what the seat does not get and why |
| `AGENTS.md` | the seat's instructions. Main sends `instructions` = `AGENTS.md`, one blank line, then `SOUL.md` |
| `SOUL.md` | the seat's voice, sent inside `instructions` (the Control API renders the seat's own SOUL.md from platform layers plus `delegate`; it takes no SOUL field) |
| `MEMORY.md` | the seed. Main sends it in the verify brief; the seat writes it into its own `MEMORY.md` |

`canSpawnRule: "roster"` (optional, top level of `template.json`) means the written triad in
`body.canSpawn` is the default only when this spoke's roster holds those seats; otherwise main
sends the spoke's own review/QA and build seats (`runtime-specialists`, spawn rights).

## Adding a role (accounting, sales, outlook, gmail, any other)

1. Copy `website/` to `<role>/`. Keep `body.skills` a superset of the baseline in
   `runtime-specialists` (C1) and `body.canSpawn` `engineering` and `reviewer`.
2. Declare `defaultDataAccess`, optional `exclusiveDomains`, and `laneContract` (`owns`, `doesNotOwn`,
   `handoffRule`, `toolPosture`).
3. Write `description` with "send" and "do not" (at most 500 characters) and `delegate` (at most 400).
4. `AGENTS.md` names the role's loop and its main tools, and points at the role's skill for craft.
5. Name the role's main tool in `verify.tools` (accounting: the ledger tools; sales: the CRM tools;
   outlook/gmail: the mail and calendar tools).
6. Add a row to the table above, a case to `fixtures/runtime-specialists.eval.yaml`, and run
   `python3 packs/tools/check-specialist-templates.py` from the repository root. Run it by hand: no CI
   job, lint script or Makefile target runs it. The checker enforces the baseline,
   `defaultDataAccess`, `exclusiveDomains`, `laneContract`, Outlook's 5-tool deny list, the routing
   words, the field caps and the non-main bootstrap budget. All six shipped templates pass.
