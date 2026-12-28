# Opt-In `gmail_delete_draft` for `mcp-gmail`: product requirements

<!--
Template: docs/templates/prd-template.md.
Split out from #2063 per critic review as a small, standalone feature PRD with zero
dependency on ADR-020 (Mail & Calendar specialist seat) or the Cohort Engine PRD (#2063).
-->

| Field | Value |
|---|---|
| Status | draft v0.1 (standalone feature PRD; ready for review) |
| Author | Architecture research session, for Core Owner review |
| Critic | Pending — independent reviewer from a second model family |
| Plan | Small single-PR or two-PR feature (`services/mcp/gmail/` + hub schema + optional specialist flag) |
| Companion docs | `docs/prd/specialist-cohort-architecture-prd.md` (`#2063`); `docs/adr/ADR-020-mail-calendar-specialist-seat.md` (`#2069`) |
| Date | 2026-12-10 |
| Cost estimate | dev: ~\$60–\$90 LLM + 0.5–1 engineer-day · run: \$0 (no new service or Google OAuth scope) |

---

## 1. Problem and goals

`services/mcp/gmail/` (`v0.3.1`) supports creating and updating Gmail drafts (`gmail_create_draft`, `gmail_update_draft`) behind the opt-in tenant policy `mailDrafts: true` (`brightwire-ai/axle#797`), but has **no way to remove a superseded, duplicate, or unwanted unsent draft**. When an agent or user abandons a draft or creates a cleaner replacement, stale drafts accumulate in the mailbox and must be deleted manually in the Gmail UI.

At the same time, Axle's Gmail boundary strictly forbids sending mail (`tenant-mail-prd.md` D-E) and deleting, trashing, or modifying sent/received messages (`workspace-agent-capabilities-prd.md` §9, `ADR-014`).

This PRD defines a narrow, **opt-in, draft-only `gmail_delete_draft` tool** with four defense-in-depth guardrails and **zero new Google Workspace Admin DWD OAuth scopes**, plus optional `allowedDraftRecipientDomains` for `mcp-outlook` parity.

| Goal | Evidence of success |
|---|---|
| **G1 Draft-only deletion with zero new Google scopes** | `gmail_delete_draft` deletes strictly via `DELETE /gmail/v1/users/me/drafts/{id}` using the existing `gmail.compose` token (`DRAFT_ALLOWED_SCOPES`), never touching `/messages`, `/threads`, or `/send`. |
| **G2 Fail-closed 4-layer opt-in** | Disabled by default across every tenant and persona; requires (1) hub `tenantPolicy.mailDrafts: true` **and** `mailDraftDeletes: true`, (2) `tools.yaml` `tier: destructive` (default 403 at `governed-gateway`), (3) explicit persona allowlist (`personaOverrides` or admin-approved `spec.gmailDraftDeletes: true`), and (4) pre-delete `GET /users/me/drafts/{id}?format=metadata` verification. |
| **G3 Structural impossibility of send / inbox delete preserved** | Static and runtime assertions in `services/mcp/gmail/src/test/draft-only.test.ts` continue to prove zero `/send`, `/trash`, `/modify`, `/batchDelete`, or non-`GET` `/messages` calls anywhere in the service. |
| **G4 Recipient-domain policy parity with `mcp-outlook`** | Optional `allowedDraftRecipientDomains` in `mcp-gmail` `tenantPolicy` (unset = unrestricted as today) blocks drafts targeting disallowed domains before any Google call. |

---

## 2. Current state (verified)

Verified against `brightwire-ai/axle` `main` on 2026-12-10.

| Area | Today | Source |
|---|---|---|
| **`mcp-gmail` manifest & version** | `VERSION = '0.3.1'`; 10 tools (`gmail_status`, `gmail_list_mailboxes`, `gmail_search`, `gmail_get_message`, `gmail_get_thread`, `gmail_get_profile`, `gcal_list_events`, `gcal_get_event` at `tier: read`; `gmail_create_draft`, `gmail_update_draft` at `tier: write`). Identical copy in hub chart. | `brightwire-ai/axle:services/mcp/gmail/tools.yaml`, `brightwire-ai/axle:charts/axle-hub/files/mcp/gmail/tools.yaml`, `brightwire-ai/axle:services/mcp/gmail/src/server.ts:58-70` |
| **Draft scopes & HTTP methods** | `DRAFT_ALLOWED_SCOPES` is strictly `['https://www.googleapis.com/auth/gmail.compose']`. `draftsCall()` accepts only `method: 'POST' \| 'PUT'`. Google's `gmail.compose` scope already authorizes `DELETE /gmail/v1/users/me/drafts/{id}` and cannot delete or trash sent/received messages. | `brightwire-ai/axle:services/mcp/gmail/src/policy.ts:42,116-133`, `brightwire-ai/axle:services/mcp/gmail/src/drafts.ts:287-295` |
| **`tenantPolicy` & hub schema** | `TENANT_POLICY_KEYS = ['mailDrafts', 'draftMailboxes']`; unknown keys fail closed. Hub schema `$defs.gmailTenantPolicy` uses `additionalProperties: false`. No recipient domain restriction exists yet (unlike `services/mcp/outlook/src/tenant-policy.ts:64-98`). | `brightwire-ai/axle:services/mcp/gmail/src/tenant-policy.ts:24,40-67,124-147`, `brightwire-ai/axle:charts/axle-hub/values.schema.json:808-830` |
| **`draft-only.test.ts` invariants** | Static scan rejects `/\/(send\|import\|insert\|modify\|batchModify\|batchDelete\|trash\|untrash\|labels)\b/` and `method:\s*"(DELETE\|PATCH)"`; manifest check rejects any tool matching `/send\|reply\|forward\|modify\|label\|trash\|delete/i` and asserts non-read tools equal `['gmail_create_draft', 'gmail_update_draft']`; runtime check asserts HTTP methods are strictly `GET`, `POST`, `PUT`. | `brightwire-ai/axle:services/mcp/gmail/src/test/draft-only.test.ts:61-65,781-825,975-989` |
| **Gateway `destructive` tier** | Default policy sets `destructive: require-approval` (403 in v1 unless explicitly overridden via `personaOverrides.<persona>.tiers.destructive`, as in `accounting-specialist-prd.md` A11). | `brightwire-ai/axle:services/governed-gateway/src/policy.ts:68-85` |

---

## 3. P0 preliminary research

### 3.1 Questions this PRD depends on

| # | Question | Answer (with source) | Status |
|---|---|---|---|
| **Q1** | Does `users.drafts.delete` need a new Google Workspace DWD scope? | No. `https://www.googleapis.com/auth/gmail.compose` (already in `policy.ts:42`) covers `users.drafts.delete` and cannot delete sent/inbox messages. | answered |
| **Q2** | Can a malformed `draftId` be abused to call `DELETE /users/me/messages/...` or traverse paths? | Prevented by strict regex validation (`DRAFT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/`), `encodeURIComponent(draftId)`, URL prefix pinned strictly to `/gmail/v1/users/me/drafts/`, and pre-delete `GET /users/me/drafts/{id}?format=metadata`. | answered |
| **Q3** | Does this feature depend on `ADR-020` (Mail & Calendar specialist seat) or `#2063` (Cohort Engine)? | No. It ships cleanly in `services/mcp/gmail/` + `charts/axle-hub/` first; any persona explicitly granted `personaOverrides.<persona>.tiers.destructive` for `gmail` (or, once `#2063` / `ADR-020` land, an admin-approved `spec.gmailDraftDeletes: true` on the `gmail`/`mail` specialist) can opt in. | answered |

### 3.2 What was read

- `brightwire-ai/axle:services/mcp/gmail/{tools.yaml,src/server.ts,src/drafts.ts,src/policy.ts,src/tenant-policy.ts,src/test/draft-only.test.ts,src/test/manifest.test.ts}` — Current draft-only implementation and invariant tests.
- `brightwire-ai/axle:charts/axle-hub/{files/mcp/gmail/tools.yaml,values.schema.json,tests/test_mcp.sh}` — Hub manifest parity and `gmailTenantPolicy` schema.
- `brightwire-ai/axle:services/mcp/outlook/src/tenant-policy.ts` — `allowedRecipientDomains` precedent.
- `brightwire-ai/axle:docs/prd/{tenant-mail-prd.md,workspace-agent-capabilities-prd.md,accounting-specialist-prd.md}` & `docs/adr/ADR-014-google-workspace-spoke-baseline.md` — Mail safety boundaries and destructive-tier opt-in precedent.

### 3.3 Exit

**`plan_ok`** — All P0 questions answered; ready for review and direct implementation as a small, focused Red-tier PR (TCB: `services/mcp/gmail/` policy/tools + hub chart manifest/schema).

---

## 4. Users and scenarios

### Scenario 1: Cleaning up an obsolete draft on an opt-in spoke
A user asks their spoke assistant (or Mail specialist under `ADR-020`) to replace an earlier draft reply and delete the superseded draft.
- The tenant has opted into `mailDrafts: true` and `mailDraftDeletes: true` in `mcp.servers.gmail.tenantPolicy.<slug>`, and the calling persona is authorized for `gmail` `destructive` tier.
- The agent calls `gmail_delete_draft({ mailbox, draft_id })`.
- `mcp-gmail` validates `draft_id`, checks `mailbox ∈ MAILBOXES ∩ draftMailboxes`, fetches `GET /users/me/drafts/{id}?format=metadata` to confirm it is an existing draft and capture audit metadata (`subject`, `to`, `threadId`), issues `DELETE /users/me/drafts/{id}` on the `gmail.compose` token, and returns `{ deleted: true, mailbox, draftId, subject, to, threadId }`.

### Scenario 2: Default-off safety on every other spoke
On any spoke where `mailDraftDeletes` is unset or `false` (or where the persona lacks a `destructive` override):
- `governed-gateway` returns HTTP 403 before reaching `mcp-gmail`; even if called directly in tests, `mcp-gmail` refuses with `PolicyDeniedError` before minting a `gmail.compose` token or calling Google.

---

## 5. Requirements

| # | Requirement | Priority | Acceptance |
|---|---|---|---|
| **F1** | **New `gmail_delete_draft` tool (`tier: destructive`):** Add `gmail_delete_draft` to `services/mcp/gmail/tools.yaml` and identically to `charts/axle-hub/files/mcp/gmail/tools.yaml` with `tier: destructive`. Inputs: `{ mailbox: string, draft_id: string }`. | must | `manifest.test.ts` and `charts/axle-hub/tests/test_mcp.sh` assert byte-identical manifests and `tier: destructive` on `gmail_delete_draft`. |
| **F2** | **Server-side tenant policy gate (`mailDraftDeletes`, default `false`):** Add optional `mailDraftDeletes: boolean` (default `false`) to `TENANT_POLICY_KEYS` in `services/mcp/gmail/src/tenant-policy.ts` and `$defs.gmailTenantPolicy` in `charts/axle-hub/values.schema.json`. `draftDeleteGate()` MUST require policy `'loaded'`, `mailDrafts === true`, `mailDraftDeletes === true`, and `mailbox` passing `MAILBOXES` and (when set) `draftMailboxes`. | must | Unit tests prove missing policy, `mailDrafts: false`, `mailDraftDeletes: false`/omitted, or unlisted `draftMailboxes` all fail closed with `PolicyDeniedError` before any token mint or Google API call. |
| **F3** | **Strict draft-ID validation, pre-delete verification, and audit receipt:** Validate `draft_id` against `/^[A-Za-z0-9_-]{1,128}$/` (no slashes, dots, or query characters). Before `DELETE`, execute `GET /gmail/v1/users/me/drafts/${id}?format=metadata` on the `gmail.compose` token to verify the target exists as a draft (404 returns a clean not-found error without issuing `DELETE`), then execute `DELETE /gmail/v1/users/me/drafts/${id}`. Return `{ deleted: true, mailbox, draftId, threadId, subject, to }` for audit logging (never returning draft body text). | must | Tests verify path-traversal/malformed IDs are rejected with 400; 404 on `GET` aborts without `DELETE`; valid draft triggers exact `GET` then `DELETE` on `/users/me/drafts/<id>` and returns metadata receipt without body content. |
| **F4** | **Preserve and tighten `draft-only.test.ts` invariants:** Update `services/mcp/gmail/src/test/draft-only.test.ts` so: (a) static scan still forbids `/send`, `/import`, `/insert`, `/modify`, `/batchModify`, `/batchDelete`, `/trash`, `/untrash`, `/labels`, `drafts.send`, `messages.send`, and `PATCH`; (b) static scan verifies `DELETE` appears ONLY in `deleteDraft()` targeting `/drafts/`; (c) manifest check verifies non-read tools are strictly `gmail_create_draft` (`write`), `gmail_update_draft` (`write`), and `gmail_delete_draft` (`destructive`); (d) runtime test verifies `DELETE` is only ever issued to `/users/me/drafts/<id>` and never to `/messages` or `/threads`. | must | `cd services/mcp/gmail && npm test` passes 100%, including new failing-first tests for all forbidden endpoints and `mailDraftDeletes: false`. |
| **F5** | **Optional `allowedDraftRecipientDomains` in `tenantPolicy`:** Add optional `allowedDraftRecipientDomains: string[]` (lowercase hostnames, non-empty when present) to `tenant-policy.ts` and `charts/axle-hub/values.schema.json`. When configured, `gmail_create_draft` and `gmail_update_draft` refuse any `to`/`cc`/`bcc` address outside those domains before calling Google. | should | Unit + hub chart schema tests prove unset allows any valid address (unchanged default), while configured domains block external recipients with `PolicyDeniedError`. |
| **F6** | **Specialist opt-in hook (when Cohort Engine / `ADR-020` lands):** When projected onto a runtime specialist, `gmail_delete_draft` is omitted by default unless `spec.gmailDraftDeletes === true` (boolean, default `false`, spoke-admin/hub-admin approval required, audited), and `extraTools` cannot bypass it (`gmail/gmail_delete_draft`, `gmail/*`, `gmail-*/*` blocked when `false`). | should | Covered in the Cohort Engine projector follow-up once `gmail` joins `DATA_DOMAINS`. |
| **N1** | **Zero new Google OAuth scopes:** `DRAFT_ALLOWED_SCOPES` stays `['https://www.googleapis.com/auth/gmail.compose']`; `assertReadOnlyScopes()` and `ADR-014` remain unchanged. | must | Existing startup scope-rejection tests pass unchanged. |
| **N2** | **No autonomous/cron deletion by default:** When per-person `actorAcl` lands (`SS53`), `gmail_delete_draft` MUST remain refused on no-actor (cron/card) turns unless explicitly opted in. | must | Documented as a required invariant for `SS53`. |
| **N3** | **Layering law & default-off safety:** Zero tenant slugs in code/docs/tests; zero behavior change for existing tenants with unchanged `tenantPolicy`. | must | `make lint test` green; all existing `mcp-gmail` and `axle-hub` tests pass unchanged. |
| **X1** | out of scope: Sending mail (`gmail.send`), trashing/deleting inbox or sent messages (`gmail.modify`), or adding `outlook_delete_draft` (tracked separately if needed for M365). | must | No changes to `mcp-outlook` or send paths. |

---

## 6. Decisions and alternatives

| Decision | Chosen | Alternatives rejected and why |
|---|---|---|
| **Risk tier of `gmail_delete_draft`** | `tier: destructive` (default 403 at `governed-gateway`) + hub `mailDraftDeletes: true` + persona override / admin-approved `spec.gmailDraftDeletes: true`. | **`tier: write` bundled into `mailDrafts: true`:** Silently enables permanent draft deletion on every existing `mailDrafts: true` spoke without operator consent. |
| **Pre-delete check** | `GET /users/me/drafts/{id}?format=metadata` before `DELETE`. | **Blind `DELETE`:** Cannot confirm the ID is a real draft or log meaningful audit metadata (`subject`, `to`) of what was removed. |
| **Dependency on `ADR-020` / `#2063`** | Decoupled standalone feature in `mcp-gmail` + `axle-hub`. | **Bundle into Cohort Engine PRD:** Unnecessarily blocks a clean, low-risk `mcp-gmail` improvement behind the `ADR-009` Decision 8 review. |

---

## 7. Risks and guardrails

- **Accidental deletion of a human-written draft:** Mitigated by 4-layer opt-in (default off), pre-delete metadata verification, audit receipt, and agent prompt guidance requiring confirmation before deleting drafts not created in the current session.
- **Regression of no-send / no-message-delete guarantee:** Mitigated by keeping `gmail.compose`-only token scoping, strict `DRAFT_ID_RE`, and tightened static + runtime assertions in `draft-only.test.ts`.
- **Rollback:** Set `mailDraftDeletes: false` in hub values (or remove the persona override) to disable immediately with zero schema rollback or data migration.

---

## 8. Rollout and verification

1. **PR 1 (`services/mcp/gmail/` + `charts/axle-hub/` — Red/Yellow per tier rules):** Implement `gmail_delete_draft`, `mailDraftDeletes`, `allowedDraftRecipientDomains`, schema validation, and updated `draft-only.test.ts` + `test_mcp.sh` (repro/failing tests first).
2. **Canary soak:** Enable `mailDraftDeletes: true` on one Google Workspace canary spoke, verify 403 without persona override, enable override for the authorized persona, verify draft create → metadata pre-check → delete → audit receipt, and verify `/messages` delete remains impossible.
3. **Follow-up (optional, after `#2063` / `ADR-020`):** Wire `spec.gmailDraftDeletes` (default `false`, admin approval required) into the `DATA_DOMAINS` projector.

---

## 9. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| **Development** | ~\$75 LLM + 0.5–1 engineer-day | Small localized change in `services/mcp/gmail/` + hub chart schema & tests (similar to `#797`). | 1.5x (~\$115 LLM) |
| **Run cost (monthly)** | **\$0** | Uses existing `mcp-gmail` pod and existing `gmail.compose` DWD token. | \$0 |
| **Cost avoided** | Zero new OAuth client or Google Admin DWD reconfiguration across spokes. | Reuses `gmail.compose`. | — |

---

## 10. Open questions for a human

None blocking. Confirm whether `allowedDraftRecipientDomains` (`F5`) should land in the same PR as `gmail_delete_draft` (recommended — low cost, optional/default-unset) or as a separate tiny PR.

---

## 11. Sources

- `brightwire-ai/axle:services/mcp/gmail/{tools.yaml,src/drafts.ts,src/policy.ts,src/tenant-policy.ts,src/test/draft-only.test.ts}` — Current `mcp-gmail` v0.3.1 draft-only implementation and invariant tests.
- `brightwire-ai/axle:charts/axle-hub/{files/mcp/gmail/tools.yaml,values.schema.json,tests/test_mcp.sh}` — Hub manifest parity and `gmailTenantPolicy` schema.
- `brightwire-ai/axle:services/mcp/outlook/src/tenant-policy.ts` — `allowedRecipientDomains` precedent.
- `brightwire-ai/axle#797` — `mcp-gmail` 0.3.0 draft-only tools behind `mailDrafts`.
- `brightwire-ai/axle:docs/prd/tenant-mail-prd.md` — D-E no-send boundary on `mcp-gmail`.
- `brightwire-ai/axle:docs/adr/ADR-014-google-workspace-spoke-baseline.md` — Google Workspace DWD scope baseline.

---

## 12. Changelog

- 2026-12-10 — v0.1 draft (split out from `#2063` per critic review as a standalone feature PRD).
