# Hub Admin Approvals, Support Control Plane, and `Admin Review` Migration

This architecture note defines the unified risk-tier model, concrete escalation policy, Auto mode guardrails, verified approval surfaces, event-driven auto-resume loop, and zero-downtime `Admin Review` / `Needs Admin` migration for Axle hubs (issues #70, #84, #95).

## 1. Unified Risk-Tier Model (`approval-tiers.js`)

Every action proposed or requested on a hub maps to a single authoritative risk tier in `services/control-api/src/approval-tiers.js`:

| Tier | UI Risk Tier | Meaning & Examples | Auto Mode ON | Approval & AuthZ Requirement |
|---|---|---|---|---|
| `T0` | `low` | Read-only inspection, diagnostics, triage comments, drafting plans/PRs | Allowed (always) | Standard read/triage scope |
| `T1` | `low` | Routine, low-risk, reversible hub/support handling (e.g. routine `Admin Review` / `Needs Admin` card or support disposition, `argocd-hard-refresh`, `update-branch` on non-protected PRs, evidence-backed support close/applied) | **Unlocked when opt-in Auto mode is ON** | Routine assistant or 1-click verified hub-admin approval when Auto mode is OFF |
| `T2` | `medium` | Medium-risk scoped writes (e.g. `aks-rollout-restart`, class-B merges, scoped support resolution requiring explicit admin sign-off) | **Never auto-run** | 1-click verified hub-admin approval (OIDC `hub-admin` human session or enrolled Planka/chat binding) |
| `T3_VERIFIED` | `high` or `human-only` | High-risk, governance, security, cost-increasing, core-path, `policy`, `channel`, `integration`, `secret-rotate`, `seat-activation`, `hard-limit`, `site-publish`, or **any unknown / unclassified / malformed action** | **Never auto-run** | **Fail-closed**: verified hub-admin human session with 2-step preview-confirm (`ConfirmationStore` + `confirmationId`) and `payloadHash` binding |
| `T3_ATTENDED` | `human-only` | Out-of-band destructive or root operations (e.g. `terraform-apply`, tenant/data deletes, production secret value writes) | **Never auto-run** | Refused on assistant and automated approval routes (`403` audited); requires attended out-of-band operator execution |

### Fail-Closed Invariants

- **Unknown actions default to `T3_VERIFIED` (`human-only`).** Missing, malformed, or unrecognized kinds/actions never degrade to `T1` or `T2`.
- **Verified approver identity only.** Only a hub-realm human principal with `role === 'hub-admin'`, `binding === 'hub'`, MFA (when enforced), and NOT in `assistantAccounts` may approve or reject. Free chat text (e.g. typing `"approve"` in chat), `assistant`, `service-account`, `hub-agent`, `tenant`, `observer`, and `spoke-*` principals are ALWAYS refused (`403`) and durably audited (`approval.denied`).
- **Immutability, idempotency, and expiry.** Approval decisions bind to `payloadHash` / `planHash`, `surface`, and optional `idempotencyKey`:
  - Duplicate or already-decided approvals return `409` (`duplicate_approval` / `already_decided` / `payload_hash_mismatch`) and write a durable `approval.duplicate_refused` audit event.
  - Expired approvals return `410` (`approval_expired`) and write `approval.expired_refused`. Expiry is re-checked before execution/resume (`approval.resume_refused_expired`).

## 2. Concrete Escalation Policy & Auto Mode Guardrails (#95)

### Default-OFF Opt-In Auto Mode

- Auto mode is **OFF by default** on every deployment.
- Hub admins toggle Auto mode on Hub Pulse (`/support` or `/admin/hub-admin-assistant`) via `PUT /api/hub/admin/assistant/settings` with an explicit validated `surface` (`pulse-support` or `pulse-admin`). Every change records `updatedBy`, `updatedAt`, and `data.surface` in the `assistant.settings.updated` audit log.
- Turning Auto mode **ON** unlocks **ONLY `T1` routine handling** for routine `Needs Admin` / `Admin Review` items.

### Protected Categories Never Weakened by Auto Mode

Even when Auto mode is ON, the following categories remain strictly gated (`human-only` / `T2` / `T3_VERIFIED` / `T3_ATTENDED`):

1. **Card gated labels (`CARD_GATED_LABELS`)**: `human-only`, `protected`, `core-approval`, `hard-limit`, `no-auto`, `site-publish`, `image-pin`, `secret-rotate`, `policy`, `budget`.
2. **Explicit human-only card markers**: `owner_type: "human"` or `approval: "human-only"` in `card-state.v1`.
3. **Human-only & protected request kinds**: `site-publish`, `policy`, `channel`, `integration`, `secret-rotate`, `seat-activation`, `module-optin` outside delegation, `budget` over cap, and any request with `coreApprovalRequired`.
4. **Hard-limit park reasons (`HARD_LIMIT_PARK_REASONS`)**: `secret`, `spend`, `delete`, `publish`, `tenant-scope`, `policy`, `shell`, `iam`, `data-write`, `paid-api`, `unclassified`.
5. **Protected repository paths (`ASSISTANT_PROTECTED_PATHS`)**, C72 fleet-topology directives, and deployment-configured `ticketExclude*` filters.

## 3. Verified Approval Surfaces & Hub Pulse Support (#70, #95)

All approval and support-overview endpoints are strictly `auth: 'human-only'` (hub-admin human OIDC session; never service tokens, never assistant sessions, never spoke callers):

| Surface | Endpoints / Controls | Behavior |
|---|---|---|
| **Hub Pulse Support (`/support`)** | `GET /api/hub/support/overview`, `GET /api/hub/approvals`, `POST /api/hub/approvals/:id/{approve,reject}`, `PUT /api/hub/admin/assistant/settings` | Strictly fail-closed hub-admin gate (zero Control API reads for non-admins). Displays live KPIs (open, awaiting admin approval, TTFR, TTR, auto vs admin resolution volume, escalation rate), 5 queue views (`open`, `in-progress`, `needs-admin` with legacy `?filter=needs-human` alias, `resolved`, `escalated`, plus `all`), G3-safe ticket rows (zero raw customer bodies/prompts), Auto mode panel, and verified 1-click (`low`/`medium`) or 2-step (`high`/`human-only`) approval cards. |
| **Hub Admin Assistant In-Chat (`/assistant` & `/assistant/approvals/[id]`)** | Same verified `/api/hub/approvals*` endpoints (`surface: 'pulse-assistant'` or `'pulse-chat'`) | Renders a "Pending Approvals (Verified Session)" panel in the assistant view and provides deep-link approval pages for chat links. Chat text never grants approval authority; decisions execute strictly through the verified browser session. |
| **Planka & Mattermost Verified Commands** | `## APPROVE PLAN N` on Planka (verified enrolled hub-admin Planka user binding) and `requireHubAdmin` rules in Mattermost | Verified against enrolled hub-admin identity binding; unverified or non-admin commenters are refused and audited. |

## 4. Event-Driven Auto-Resume Loop

When a verified approval succeeds on either a plan (`plan:<id>`) or a support request (`req:<id>`):

1. Control API records the durable decision (`auditId`, `decidedBy`, `decidedAt`, `surface`, `riskTier`, `tierCode`).
2. Control API enqueues a textless, structured `approval.resumed` work event on `mention_queue` (zero free text; `mintSession` admits `approval.resumed` even when Auto mode is OFF) and schedules an immediate outbox drain (`setImmediate(() => this.drainOutbox())`).
3. Before executing the resumed work, the runtime re-checks approval expiry; if expired, execution halts fail-closed and writes `approval.resume_refused_expired`.
4. For support tickets, Control API also schedules Hub tickets Planka mirror reconciliation so the board stays aligned without manual polling.

## 5. `Admin Review` & `Needs Admin` Migration (#84)

### Naming Contract & Dual-Name Compatibility

| Surface | Canonical | Legacy Alias (Accepted During Migration) | Notes |
|---|---|---|---|
| Project board review list | `Admin Review` | `Human Review` | Resolved via `review-list-compat.js` (`resolveReviewLists`, `collectReviewCards`); cards deduplicated by `cardId` across mixed boards. |
| Hub tickets decision list | `Needs Admin` | `Needs Human`, `Human Review`, `Admin Review` | Resolved by stable list ID first (`hub-tickets-board.js`); never creates a duplicate decision list. |
| Planka queue label | `needs-admin` (`pumpkin-orange`) | `needs-human` (`pumpkin-orange`) | Dual-recognized by `review-list-compat.js`, `review-hold.js`, `sweep.js`, `hub-planka-contract.js`, `stale-drafts.js`, `mcp-planka`, and `modules/planka/chart/scripts/identities.sh`. |
| `card-state.v1` `status` | `admin-review`, `needs-admin` | `human-review`, `needs-human` | All accepted in `packs/schemas/card-state.v1.json` and runtime helpers. |
| Control API & MCP request aliases | `GET /api/requests?status=needs-admin`, `POST /api/requests/:id/needs-admin`, `requests_needs_admin` | `status=needs-human`, `POST /api/requests/:id/needs-human`, `requests_needs_human` | Wire/DB status remains `'needs-human'` (no destructive DB enum migration). |
| Axle MCP review queue tool | `planka_list_admin_review` | `planka_list_human_review` | Identical read-only behavior, deduplicated by `cardId`, returning `listId`, `list`, `listKind`, `hold`, and additive `reviewTarget` (`human` \| `admin` \| `return`). |

### Zero-Downtime Upgrade Sequence

1. **Upgrade runtime first**: deploy updated `control-api`, `mcp-axle`, `mcp-planka`, `pulse`, and `modules/planka` chart. Existing `Human Review` + `needs-human` boards continue working with zero card loss, zero `nonStandard` skips, and zero duplicate lists/labels on re-sync.
2. **Dry-run the migration CLI**: run `node tools/migrate/migrate-planka-admin-review.mjs --dry-run` (zero writes) to inspect legacy, canonical, mixed, and archived boards.
3. **Apply in-place renames**: run `node tools/migrate/migrate-planka-admin-review.mjs --apply` (add `--include-hub-tickets` to rename legacy Hub tickets decision lists to `Needs Admin`). In-place `PATCH /api/lists/:id` and `PATCH /api/labels/:id` preserve all Planka IDs, card positions, history, attachments, and active `mention_queue` claims.
4. **Reconcile mixed boards manually**: boards with both `Admin Review` and `Human Review` hold without destructive auto-merges. After moving remaining cards to `Admin Review`, archive the empty legacy list with `planka_archive_list`.
5. **Confirm idempotency**: re-run with `--apply` and verify `writesCount: 0`. See [tools/migrate/README.md](../../tools/migrate/README.md) and [axle-mcp-hub-planka.md](../runbooks/axle-mcp-hub-planka.md).
