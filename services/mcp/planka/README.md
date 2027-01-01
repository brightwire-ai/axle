# mcp-planka (MCP server package)

Planka boards for a tenant's Planka module, exposed to spoke agents through the
governed gateway. Package contract: `tools.yaml` (tools with risk tiers; PRD 14).

- Identity: the gateway sets `X-Axle-Tenant` (and an Ed25519
  `X-Axle-Tenant-Signature` when `AXLE_TENANT_PUBLIC_KEY_FILE` is mounted). The
  slug selects the tenant's credentials (`credsFor()`); a tenant without
  credentials fails closed (`isError` result, never another tenant's Planka).
- Credentials: Secret Manager `int--planka--<slug>--API_KEY`, synced by the
  Optional `int--planka--<slug>--URL` overrides `PLANKA_URL_TEMPLATE` for that tenant only (file
  `<slug>__URL`, `src/tenants.ts`); used when a tenant's Planka is not in `spoke-<slug>`, e.g. the
  hub's own boards (`docs/plan/spoke-project-workflow-plan.md` §3.1 (a), card C10).
  per-server SecretStore (KSA `mcp-planka`, IAM prefix `int--planka--`) into
  `/etc/mcp/tenants/<slug>__API_KEY`. Upstream URL from
  `PLANKA_URL_TEMPLATE` (`{slug}`), or a `<slug>__URL` file.
- Per-persona identity (plan C13): when the governed gateway adds `X-Axle-Persona` (a roster
  persona it validated against the tenant's `personas` policy) it signs `v2` over
  tenant + persona + request id + time; `TenantHeader` accepts a persona only with a `v2`
  signature and a `v1` signature only without one. The persona's own key is the file
  `<slug>__<PERSONA>_API_KEY` (from `int--planka--<slug>--<PERSONA>_API_KEY`, `PERSONA` = id
  upper-cased with `-` → `_`); `credsFor(slug, persona)` never falls back to the tenant key, so an
  unknown persona is an `isError` result with no upstream request. `planka_status` reports
  `persona` and `personaConfigured`. Key minting and the ExternalSecrets are card C15.
- Writes are also gated by `MCP_PLANKA_ALLOW_WRITES=true` (coarse kill switch).
- Pending requester membership is gated by `MCP_PLANKA_PENDING_BOARD_MEMBERSHIP=true` and defaults off. Design: [`docs/design/planka-shared-board-membership.md`](../../../docs/design/planka-shared-board-membership.md).
- `planka_status` (read) answers without an upstream call; the canary uses it
  while the Planka module does not exist yet.

## Tools

| Tool | Tier | What it returns |
|---|---|---|
| `planka_status` | read | `tenant`, `configured`, `writesEnabled`, `apiUrl`; no upstream call |
| `planka_list_projects` | read | Projects visible to the caller (`items`: id, name, description, `isHidden`, `isFavorite`, `ownerProjectManagerId`) with `included.boards`, `included.projectManagers` and the managers' names in `included.users`; user settings, memberships and custom fields are dropped |
| `planka_list_boards` | read | Boards of a project |
| `planka_list_cards` | read | Lists and cards of a board (raw), optionally one list |
| `planka_get_card` | read | One card with its included resources |
| `planka_list_lists` | read | Lists of a board in position order with `type` (active lists are the card states of `board-conventions`) |
| `planka_list_labels` | read | Labels of a board: id, name, colour |
| `planka_list_comments` | read | Comments of a card, oldest first, author resolved, `shape` (`REPORT`, `REVIEW`, `DISPATCH`, `DECISION NEEDED`, `SWEEP`) and `kind` (the word after the heading) |
| `planka_board_summary` | read | Compact board state for personas and the sweep: active lists with counts, cards with list, labels, assignees, due date, `overdue`, the parsed `## STATE` block (`card-state.v1`; `stateError` when missing or invalid), the EPIC; `withComments` adds each card's last comment shape. No descriptions or comment texts |
| `planka_search_cards` | read | Cards whose name or description contains a text, on one board or across a project's boards (first 20), optionally one list; id, board, list, `matchedIn` |
| `planka_list_mentions` | read | Notifications of the tenant's API user (default `mentionInComment`), newest first, with card, board, author, `isRead` and an excerpt; `unreadOnly`, `since`, `types` |
| `planka_list_board_members` | read | Board members with editor or viewer role |
| `planka_create_card` | write | Card created in a list |
| `planka_update_card` | write | Card renamed / described / repositioned |
| `planka_move_card` | write | Card moved to a list by **list name** (resolved on the card's board; unknown names refused) or by id |
| `planka_create_comment` | write | Comment added (`POST /cards/:id/comments`) |
| `planka_add_label` | write | Label attached by name; fixed board-conventions labels are created with the template colour when absent, tenant-local ones need a palette `color` |
| `planka_remove_label` | write | Label detached by name |
| `planka_set_due_date` | write | Due date set (ISO), completed, or cleared (`null`) |
| `planka_assign_member` | write | Person assigned or removed by username / display name (never e-mail) |
| `planka_add_checklist_item` | write | Item appended to the card's checklist (default `Acceptance`, created when absent) |
| `planka_set_checklist_item` | write | Checklist item ticked / unticked by task id or card + name |
| `planka_create_board_from_template` | write | Board from the board-conventions template: `project` (7 lists, fixed labels, EPIC with `## STATE`, P1–P4) or `workflow` (5 lists, fixed labels, Cadence card); `members` become board editors, and so do the default editors `main`, `engineering`, `reviewer` and `coding-agent` (`MCP_PLANKA_DEFAULT_BOARD_EDITORS` overrides, empty means none). Users are resolved from the project's included users, then `GET /users`, so `main` is added even when it is not a project manager. A default editor with no user on the instance is skipped and listed in `membersSkipped`; a member already on the board (409) is listed in `membersAlreadyPresent` and does not stop the others. The project is `projectId` or `project` (exact name among the caller's visible projects, e.g. a standing department project); exactly one, and a name matching zero or several projects is refused |
| `planka_rename_board` | write | Board renamed |
| `planka_create_project` | write | Project created (`type` `shared` or `private`) |
| `planka_update_project` | write | Project renamed or described |
| `planka_create_board` | write | Empty board; the same default editors (`main`, `engineering`, `reviewer`, `coding-agent`) are added |
| `planka_create_list` | write | Active list created on a board, after the last list unless `position` is given |
| `planka_update_list` | write | List renamed and/or repositioned (`PATCH /lists/:id` with `name`/`position` only; never `boardId`, so a list cannot leave its board) |
| `planka_archive_list` | write | Refuses while the list holds cards; otherwise sets `type: closed`, prefixes `[ARCHIVED yyyy-mm-dd]` and moves it after the last list. Does not delete; undo with `planka_update_list` |
| `planka_create_label` | write | Label created on a board (palette color) |
| `planka_update_label` | write | Label renamed or recolored, after the label is confirmed on `boardId` |
| `planka_add_board_member` | write | Board member added or role changed (`editor` or `viewer`). Username or display name; email is refused. Planka has no board manager role |
| `planka_remove_board_member` | write | Board member removed |
| `planka_add_project_manager` | write | Project manager added (the manager role). Does not change the user's global Planka role |
| `planka_remove_project_manager` | write | Project manager removed. Does not delete the user |
| `planka_archive_board` | destructive | Refuses unless the EPIC `## STATE` reads `status: done`; renames with `[ARCHIVED yyyy-mm-dd]` (Planka has no board archive), never deletes. Approval record required by the gateway |
| `planka_delete_card` | destructive | Card deleted. Approval record required by the gateway |
| `planka_delete_list` | destructive | List deleted. Approval record required by the gateway. Archiving without deleting is `planka_archive_list` |
| `planka_delete_label` | destructive | Label deleted after it is confirmed on `boardId`. Approval record required by the gateway |
| `planka_delete_board` | destructive | Board deleted. Approval record required by the gateway. The closeout rename is `planka_archive_board` |
| `planka_delete_project` | destructive | Project deleted only when it has no boards; refuses and names `planka_delete_board` while boards remain. Does not cascade. Approval record required by the gateway |

Every write is gated by `MCP_PLANKA_ALLOW_WRITES=true` and audited as one JSON line (ids and field
names, never values). The board template (`src/template.ts`) is the single place that spells the
list names, the closed label set and its colours; `src/test/write-tools.test.ts` compares it with
board-conventions sections 1 and 2 verbatim, and `src/test/pitfalls.test.ts` pins the twelve legacy
cookbook pitfalls (x-api-key auth, label position, palette, comments route, comment bodies, active
lists, no deletes, list ids from board detail, people by name, positions upfront, no
project-managers, one instance per tenant).

Every read tool answers twice: the whole document as MCP `structuredContent` (lossless; what the
Control API sweep and fast path read) and a text rendering for models that is the whole document,
pretty-printed or else compact, and otherwise ends with an explicit `[truncated: ...]` marker (text
limits: 12,000 characters, 40,000 for `planka_list_projects`, `planka_list_comments` and
`planka_list_mentions`, 60,000 for `planka_board_summary`). Until 0.7.0 the text was a silently cut
JSON prefix: Planka 2.1's `GET /projects` for a dozen projects is ~60,000 characters of pretty JSON,
so the sweep saw no projects (`src/test/structured.test.ts`).

Reads are one Planka request per board or card document (`planka_board_summary` with
`withComments` is one per card, the 60 most recently updated cards). The tests (`src/test/read-tools.test.ts`) run
every read tool against a recorded Planka 2.1 fixture (`src/test/fixtures/planka-2.1.json`)
served by a fake that records the `x-api-key` of every request: each tool has a happy path and an
isolation case (another tenant's Planka never sees a request, an unconfigured tenant makes none).

Ported from the legacy hub MCP server; token-based tenant resolution replaced by
the gateway header, `planka_delete_card` (destructive) added; read tools for the spoke
project workflow (`docs/plan/spoke-project-workflow-plan.md`, card C11) added in 0.3.0; write
tools and the board template (card C12) in 0.4.0; per-persona identity (card C13) in 0.5.0; `project` by name on
`planka_create_board_from_template` (standing projects, module `projects` values) in 0.6.0;
lossless read replies (`structuredContent`, compact `planka_list_projects`) in 0.7.0; default board
editors (the triad) and a tolerated 409 on an already-present member in 0.7.1; list tools
(`planka_create_list`, `planka_update_list`, `planka_archive_list`) in 0.8.0; project, board and label
administration, board and project membership, named deletes (tier `destructive`, so the governed
gateway requires an approval record on every tenant, the hub included), and `main` on the default
editors in 0.8.1. Not exposed: changing a user's global Planka role, minting API keys, attachments,
custom fields, webhooks, comment edit or delete, and list clear or sort.

```bash
npm ci && npm run build && npm test
```

Runtime specialist seats may create cards, move cards and comment using their own Planka key. Before each write, the server resolves the card or list to its board and checks the authenticated seat user’s membership there; missing identities, objects or memberships fail closed. A move must keep both ends on the same board and target an active list. Only successful writes emit mutation audits, including the seat persona. Pack personas, humans and tenant-key callers retain their existing behavior.
