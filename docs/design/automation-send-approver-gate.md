# Scheduled automation send/delete approver gate

Design note for Spoke Build Lane Phase 4 units `L404` and `L405` (`docs/prd/spoke-build-lane-prd.md` section 5.1 target 3, F10, section 7.1, and section 8 phase 4; `docs/plan/software-factory-and-build-lane-units.json`).

## Problem

Scheduled automations (cron jobs) execute unattended with no interactive user in the loop. Previously:

- Tool policy in `services/governed-gateway` evaluated only risk tier and static allow/deny lists; an audited `write` tool that sends external mail (`outlook_send_mail`, `mail_send`, `mail_send_reply`, `outlook_create_event`) or deletes items (`sharepoint_delete_item`), or a `destructive` tool allowed by a tenant policy set or persona override, could run unattended on a cron turn without any recorded tenant approver, cap, or expiry.
- Cron declarations in `services/control-api/src/specialists.js` (`cleanCrons`) and pack template catalogs in `services/sidecar/src/templates.js` and `services/control-api/src/specialist-templates.js` (`normalizeTemplateCrons`) validated schedule syntax and message length, but did not enforce a side-effect class, tenant approver identity, action cap, or expiry.

PRD F10 and section 7.1 require that a scheduled automation that sends or deletes is refused unless a tenant approver approved it with a cap and an expiry.

## Enforcing components

Enforcement is layered at two boundaries: declaration time (Control API and sidecar template catalog) and runtime (governed MCP gateway).

### 1. Runtime gate — `services/governed-gateway`

- **Source files:**
  - `services/governed-gateway/src/guards.ts`: `parseCronTurn`, `classifyAutomationTool`, `decideAutomationGate`
  - `services/governed-gateway/src/server.ts`: invokes `parseCronTurn` and `decideAutomationGate` on `POST /mcp/<server>` `tools/call` batches, tracks per-run cap usage across requests for the same `(tenant, turn)`, refuses violating calls before proxying upstream, and writes the audit record
  - `services/governed-gateway/src/types.ts`: `AutomationSideEffect`, `AutomationAuditFact`, `AuditRecord.automation`
- **Tests:**
  - `services/governed-gateway/src/test/automation-gate.test.ts` (unit tests for header parsing, tool classification, pure gate decisions, and end-to-end HTTP handler tests with a fake upstream)
  - `services/governed-gateway/src/test/gateway.test.ts` (existing interactive, passthrough, guard, and tier tests remain green)

#### Runtime rules

1. **Scheduled turn detection (`x-axle-turn`):**
   - A request is a scheduled automation turn when `x-axle-turn` carries `v1;...;via=cron...`.
   - Interactive turns (absent `x-axle-turn`, `via=channel`, or `via=delegated`) are unaffected.
   - `passthrough.ts` remains unchanged: `via=cron` never receives interactive Teams actor passthrough.
   - Duplicate keys, malformed segments, oversized headers (> 600 chars), or multi-value `x-axle-turn` headers containing `via=cron` fail closed when a send/delete tool is invoked.

2. **Send/delete tool classification (`classifyAutomationTool`):**
   - Risk tier `destructive` or `delete` classifies as `delete`.
   - Risk tier `send` or `external_send` classifies as `send`.
   - Risk tier `read` is never classified as `send` or `delete`.
   - Tool names matching `send` or `delete` word/segment boundaries (covering snake_case, kebab-case, and camelCase such as `outlook_send_mail`, `gmail_send`, `outlook_send`, `email_send`, `mail_send`, `mail_send_reply`, `send_email`, `sharepoint_delete_item`, `planka_delete_card`, `delete_record`, etc.) classify as `send` or `delete`.
   - Non-read tools whose manifest `effects` declare `recipients` (e.g., `outlook_create_event`) classify as `send`.
   - Read-only tools and in-tenant non-send/non-delete write tools (e.g., `planka_list_projects`, `planka_create_card`, `outlook_create_draft`, `sharepoint_upload_file`) classify as `null` and pass the automation gate unchanged.

3. **Approval record verification (`decideAutomationGate`):**
   - For a `via=cron` turn invoking any `send` or `delete` tool, even when the tenant's policy set or persona override allows that tool/tier:
     - `approver` must be present and a valid non-empty tenant approver identity (`^[A-Za-z0-9._:@+-]{1,128}$`).
     - `expiresAt`, when present, must be a valid strict ISO-8601 timestamp with explicit timezone (`Z` or `[+-]HH:MM`, real calendar date) strictly in the future (`Date.parse(expiresAt) > nowMs`).
     - `cap`, when present, must be a positive integer (`>= 1`), and `usedCount + batchSendDeleteCount <= cap` (enforced both within a JSON-RPC batch and across requests sharing `(tenant, turn)`).
   - Hard tool-policy denials (`policy_denied` for unauthorized server, untiered tool, explicit deny, or `exec` tier) still return `policy_denied`.
   - Passing the automation gate does not bypass existing gateway tier checks (`approval_required` for `destructive` unless allowed by policy) or argument guards (`guard_denied`).

4. **Refusal response and audit:**
   - Refusals return HTTP `403`, JSON-RPC error code `-32014`, `error.data.type: "automation_approver_required"`, `sideEffectClass`, `code`, `tool`, `server`, `tenant`, and `requestId`.
   - Upstream is never called on refusal (including for a JSON-RPC batch containing both read and send/delete calls).
   - Every cron send/delete decision writes `rec.automation` on the `axle.audit` record (`decision: "deny:automation-approver-required"` on refusal; `rec.automation.decision: "allow"` with `approver` and cap/expiry metadata when permitted).

### 2. Declaration-time gate — `services/control-api` and `services/sidecar`

- **Source files:**
  - `services/control-api/src/specialists.js`: `cleanCrons`, `CRON_SIDE_EFFECT_CLASSES`
  - `services/control-api/src/specialist-templates.js`: `normalizeTemplateCrons`, `CRON_SIDE_EFFECT_CLASSES`
  - `services/sidecar/src/templates.js`: `normalizeTemplateCrons`, `CRON_SIDE_EFFECT_CLASSES` (kept identical to `services/control-api/src/specialist-templates.js` so template conformance digests match on both sides)
- **Tests:**
  - `services/control-api/test/cron_approver_gate.test.js`
  - `services/control-api/test/specialists.test.js`
  - `services/control-api/test/specialist-templates.test.js`
  - `services/sidecar/test/templates.test.js`

#### Declaration-time rules

- Valid values of `sideEffectClass`: `read`, `internal_write`, `send`, `delete`. Any other non-nullish value is rejected fail-closed.
- When `sideEffectClass` is omitted (`undefined` or `null`), legacy read/in-tenant crons stay 100% backward compatible and omit the new fields from their normalized object and digest.
- When `sideEffectClass` is `send` or `delete`, the cron declaration **must** include:
  - `approver`: non-empty plain-text string (1-120 characters, no control characters) identifying the tenant approver; otherwise rejected naming `cron.approver`.
  - `cap`: positive safe integer (`>= 1`, max actions per run/period); otherwise rejected naming `cron.cap`.
  - `expiresAt`: valid strict ISO-8601 timestamp with explicit timezone (`Z` or `[+-]HH:MM`, real calendar date, e.g., `2026-12-31T23:59:59Z`); otherwise rejected naming `cron.expiresAt`.
- When `approver`, `cap`, or `expiresAt` is supplied on a `read` or `internal_write` cron, it is still type- and format-validated fail-closed and preserved in normalized output/digests.
- `services/control-api/src/specialists.js` raises `HttpError(400, ...)` naming the missing or invalid field; `services/sidecar/src/templates.js` and `services/control-api/src/specialist-templates.js` raise `Error(...)` naming the same field (which marks a pack template catalog `invalid` fail-closed).

## Rollback and blast radius

- Legacy crons without `sideEffectClass`, interactive MCP tool calls, and cron calls to read or non-send/non-delete tools have unchanged behavior and unchanged template digests.
- No new workload, database table, or secret is introduced (PRD N4).
- Reverting the gateway and declaration-time commits restores prior behavior with no schema migration.
