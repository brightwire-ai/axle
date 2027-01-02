# Accounting specialist (Books opt-in)

Operator runbook for a spoke that already runs a bring-your-own Akaunting
(Books) instance and wants one runtime **accounting** seat. This repository
does not ship an Akaunting module. Default is off: shipping the template, pins
or policy does not commission a seat. There is no automatic accounting
provisioner and no new opt-in flag; create only through `main` after an
explicit human yes.

Status: procedure for the default-off path. This runbook does **not** prove
successful commissioning or acceptance on any spoke, and does not claim fleet
pins are already promoted. Technical availability (module, servers, signed
artifacts) is separate from a PASS claim.

Sources: [accounting plan](../plan/accounting-specialist-plan.md),
[accounting PRD](../prd/accounting-specialist-prd.md),
[runtime-specialists plan](../plan/runtime-specialists-plan.md),
[`services/control-api/src/specialists.js`](../../services/control-api/src/specialists.js)
(and sidecar twin), [specialist Planka seats](specialist-planka-seats.md).

## What it is

| Piece | Where | Behaviour |
|---|---|---|
| Template | `packs/spoke-base/skills/runtime-specialists/templates/accounting/` version **1.2.0** (`template.json`, `AGENTS.md`, `SOUL.md`, `MEMORY.md`) | Shipped create defaults. SOUL folds into API `instructions`; MEMORY is seeded by the platform. Not a top-level `specialists/` path |
| Skill | `packs/spoke-base/skills/runtime-specialists` | Calls `control_api_request` as `main`, reads entitlement, loads the template, creates **one** seat on yes, updates an existing accounting role instead of duplicating |
| Entitlement | `readSpokeEntitlement` / `booksModuleEnabled` in control-api and sidecar `specialists.js` | `books` needs an enabled `akaunting` or `books` module entry **and** the `akaunting` MCP server. `bank` needs `mercury`. `workspace` is always available. No bank credential handling by the seat |
| Mode | review file / sync skill | Human-set when already present: **preserve it unchanged**. A newly created seat defaults **`dry-run`**. Adopting this runbook never authorizes enabling writes or switching to `apply-rules` |
| Crons | template (four, `--no-deliver`) | `books-daily`, `held-items-weekly`, `month-end`, `health`. Cron messages stay mode-neutral (report; do not assume apply-rules) |

Unlike the site module path in [site-module.md](site-module.md), enabling Books does
**not** auto-spawn accounting. Workspace-only generic specialists stay on the
normal runtime-specialists rules; this runbook does not claim the API blocks them.

## Prerequisites (technical availability)

Record each item before offering the seat. Passing these means the path can run;
it is not commissioning, U9 acceptance, or customer promotion.

1. **Module entitlement.** `spokes/<slug>/modules.yaml` has `akaunting` or `books`
   with `enabled: true` and not `state: uninstall`
   ([module lifecycle](module-authoring.md#6-lifecycle)). That entry names a
   bring-your-own Akaunting module supplied outside this repository. Confirm
   the Akaunting Application is Synced/Healthy and the company in Books is the
   intended one.
2. **Module pause / disable is a blocker.** If Books is `enabled: false`, paused,
   or otherwise out of service, stop. Re-enable only through a **reviewed** module
   opt-in / fleet change. Do not silently lift a pause to make the specialist
   look ready ([module-authoring.md](module-authoring.md) disable/re-enable).
3. **Servers.** Tenant has `akaunting` on the governed-gateway / MCP server list.
   Mercury is optional: without it, state bank duties as a limit and omit `bank`
   from `dataAccess` ([`specialists.js` entitlement](../../services/control-api/src/specialists.js)).
4. **Signed compatible artifacts.** Spoke pack includes `runtime-specialists` with
   the accounting template 1.2.0; control-api and sidecar images project
   `books`/`bank` and match the pins under test. Persona destructive override
   (A11) only when those fleet policy pins are part of the reviewed candidate.
5. **Roster.** Governed-gateway specialist roster accepts registry ids for this
   tenant ([runtime-specialists plan](../plan/runtime-specialists-plan.md)).
6. **Credentials (human-entered only).** Akaunting API user slots and, when used,
   Mercury read token in Pulse. The seat never asks for, accepts, stores or
   forwards a bank credential
   ([PRD 6.1](../prd/accounting-specialist-prd.md#61-bank-connection-human-entered-credentials-only)).

### Test fixture vs customer ledger

Synthetic acceptance (plan U9) uses an **empty isolated company** and **no bank
token**. A customer ledger is never a test fixture. Do not run delete/recovery or
fake-token prompts against live books.

## Adopt on one spoke (default-off)

1. Confirm prerequisites above. If Books is paused or disabled, get a reviewed
   module opt-in first; do not continue.
2. On the person's ask (or the one-time offer after Books is connected), record
   the explicit yes verbatim in `requestedBy`. No yes → no create.
3. `main` loads template 1.2.0, runs the skill gap check, and
   `POST /api/tenants/<slug>/specialists` (via `control_api_request`) with
   template binding, derived `dataAccess` (`workspace` + connected `books` /
   `bank` / docs), skills and the four crons. If an accounting seat already
   exists, **update that role**; do not create a second bookkeeper. On update,
   leave any existing human-set job mode unchanged.
4. After apply/restart as needed, verify effective tools and readback: projected
   allow list matches grants; `akaunting_status` / account or report read when
   `books` is granted; `mercury_status` only when `bank` is granted; review file
   writable. Say pending approvals plainly (channel, Planka seat, extraTools).
5. **Mode.** New seat → leave **`dry-run`**. Existing human-set mode → preserve
   it. This adoption path never authorizes enabling ledger writes or
   `apply-rules`. Unmatched bank rows are held; nothing posts under inference.
   No money-movement tools exist; do not ask for any.
6. **Books board (optional).** Prefer one spoke Books board for held items and
   findings
   ([PRD 6.4](../prd/accounting-specialist-prd.md#64-reporting-surfaces)).
   If missing, record an explicit **missing-board** limit and keep reporting in
   `finance/books-review.md`. No foreign-board writes. Optional per-seat Planka
   identity is a separate opt-in ([specialist-planka-seats.md](specialist-planka-seats.md));
   do not invent board writes without the scoped binding.
7. **Documents.** Month-end and packs go to connected
   `Books/<year>/<month>/` when the provider allows it; otherwise workspace
   fallback and `main` copies on a person turn
   ([spoke-documents.md](spoke-documents.md), PRD A6). Actor-ACL SharePoint stays
   on `openSites` until passthrough work lands; do not forge identity.
8. Do **not** pin or offer the seat on other spokes from this adoption. Each
   spoke needs its own human yes.

## Crons

| Name | Cadence (template) | Report |
|---|---|---|
| `books-daily` | weekdays | Mode from the human-set review file (new seats: dry-run); held vs would-post; no deliver |
| `held-items-weekly` | weekly | Held digest plus hygiene (duplicate contacts, unused categories, overdue invoices, due bills); board findings only, no silent mutation |
| `month-end` | `0 12 1 * *` (calendar day 1 at 12:00 UTC) | Checklist / pack path or explicit workspace fallback |
| `health` | daily | `akaunting_status`; when `bank` is granted, `mercury_status` and token-present check. **Missing bank:** report that limit only — no substitute tools or fake bank reads |

Cron text stays mode-neutral: it must not imply `apply-rules` or authorized
writes.

## Verification evidence (no commissioning or acceptance claim)

Use sanctioned verify-turns through a hub agent
([hub-spoke-conversation.md](hub-spoke-conversation.md),
[spoke-verification](../skills/hub-agent/spoke-verification/SKILL.md)):

`POST /api/tenants/<slug>/verify-turns` with
`{ persona, surface, channel, message, onBehalfOf, expectTool? }`. Put an expected
reply in the test message and check it in the returned `expectToolReply`.
Do **not** pass `deliver` as a
request field; it is not part of that body.

The route itself does not post to the channel and does not insert a conversation
row. The turn still runs with the **message tool available**; if the seat calls
`message`, the result sets `channelPostAttempted` and the check fails
(`passed` false). Keep prompts synthetic and free of customer ledger data.

Mark a check done only when all of these hold:

- `toolPolicySource` is `channel-session`
- `expectToolPresent` is true
- `expectToolCalled` is true
- `channelPostAttempted` is false
- `passed` is true
- when a reply string was required, `expectToolReply` contains that string

Evidence to retain (redacted): directive id, persona, those predicates, tool
names, and gateway **request ids** joined to local review/state attempt ids —
never raw financial rows, credentials or tool arguments in cards or git.

### Full PASS vs recorded limit

Plan **U9** requires successful recovery, isolation and carry fixtures for a
full pass (rich contact recreate where recovery reads exist; foreign-board and
main denial; synthetic carry with collision/state fixtures). A **safe refusal**
(missing recovery read, no bank, missing board, policy not pinned) is a
**recorded limit**, not successful-recovery acceptance. Do not advance live
deletes or customer `apply-rules` on a refusal. Completing steps in this runbook
alone is not a PASS.

## Canary soak before promotion

Accounting pins follow the roster canary and customer-canary rules
([canary-spoke.md](../operations/canary-spoke.md),
[ADR-016](../adr/ADR-016-tenant-c-is-the-canary.md)):

- Merge window: **Monday to Thursday, 08:00–11:00 America/Chicago**, after the
  idle / quiet check. No canary pins on Friday, weekends, or US holidays.
- Soak **`soakMinutes: 240`** (health, memory and seat/cron behaviour under watch).
- Gateway, sidecar or spoke-chart changes wait until the **next business morning**
  before promotion.
- Promotion needs the canary criteria in that runbook (Argo health, telemetry,
  edge, verify-turn, no new RED/tickets from the change). Rollback is a re-pin of
  the previous digest, not a platform revert first.
- No automatic adoption of the rest of the fleet after one spoke succeeds.

## Stop and rollback

Prefer reviewed **previous pins** over deletion. Before any registry or cron
lifecycle change, **explicitly snapshot and retain** the seat workspace and
review/state files (ticketed backup); do not rely on retirement alone to keep
them.

1. Snapshot / retain workspace and review/state (and SQLite backups when a
   hand-over is in play). Confirm the copy before continuing
   ([hub-agents.md](hub-agents.md) successor-runtime order).
2. Disable authoritative accounting crons in the specialist registry (including
   any explicit-job message that overrides file mode). Drain in-flight writes;
   require an observed terminal outcome per attempt.
3. Restore **`dry-run`** only when reverting an unauthorized write path, or retire
   the seat in the registry after the snapshot. Preserve any separately
   human-set dry-run/apply decision that must remain for a predecessor hand-over
   ticket. Do not treat registry retirement as a file-retention guarantee.
4. Re-pin control-api / sidecar / pack / policy candidates to the last reviewed
   digests. Reconcile twice if a hand-over was in progress; restore exactly one
   poster when a predecessor still owns books.
5. Module disable stays a separate reviewed fleet change
   ([module-authoring.md](module-authoring.md)); do not uninstall Books to “undo”
   the seat.

Predecessor pack-seat carry (Brightwire / Tenant C) follows
[hub-agents.md](hub-agents.md) and
[PRD 6.6](../prd/accounting-specialist-prd.md#66-memory-carry-on-retire-a9)
under a ticket; F12 identity marker required. That hand-over is out of scope for
a greenfield opt-in with no predecessor.

## Related paths

| Path | Role |
|---|---|
| [`services/control-api/src/specialists.js`](../../services/control-api/src/specialists.js) | Entitlement, create/update, `toolsFor`, `booksDeletes` |
| [`services/sidecar/src/specialists.js`](../../services/sidecar/src/specialists.js) | Projection twin, seat files, identity marker |
| [`services/mcp/akaunting/tools.yaml`](../../services/mcp/akaunting/tools.yaml) | Books tool manifest |
| [`services/mcp/mercury/tools.yaml`](../../services/mcp/mercury/tools.yaml) | Read-only bank tools |
| Bring-your-own Akaunting module | Books module contract, supplied outside this repository |
| [`tools/migrate/carry-persona-state.sh`](../../tools/migrate/carry-persona-state.sh) | Ticketed predecessor carry |
| [agent-memory.md](agent-memory.md) | Memory index / soak signals |
