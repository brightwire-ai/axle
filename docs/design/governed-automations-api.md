# Governed self-service automations API

Design note for scoped persona job management in `services/control-api` (issue `#2404`).

## Scope

This capability adds a policy-controlled, default-off HTTP surface under `/api/tenants/:slug/automations` so verified hub personas (`hub-agent`) and spoke personas (`tenant` token with `x-axle-persona`) can list, create, inspect, pause, resume, update, and remove their own scheduled jobs within their tenant scope.

- **Capability only:** `AUTOMATIONS_SELF_SERVICE_ENABLED` (`controlApi.automations.enabled`) defaults to `false`. Enabling the image does not create any jobs or widen access on any existing deployment.
- **Separate from `#2369`:** Existing response schemas on other endpoints are unchanged.
- **Complements declaration-time & runtime gates:** Preserves the send/delete approver gate described in [automation-send-approver-gate.md](automation-send-approver-gate.md) and existing spending/budget gates.

## Routes

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/tenants/:slug/automations/capabilities` | Probe effective capabilities, policy limits, gate state, usage, and machine-readable `denialReason` (works even when disabled). |
| `GET` | `/api/tenants/:slug/automations` | List caller-owned jobs within `:slug` (or all jobs in `:slug` read-only for `hub`, hub-bound `hub-admin`, and own-tenant `spoke-admin`). |
| `POST` | `/api/tenants/:slug/automations` | Create a job owned by the calling persona, or evaluate a non-mutating preview (`dryRun: true` / `preview: true` / `?preview=true`). |
| `GET` | `/api/tenants/:slug/automations/:jobId` | Inspect one job (ownership and tenant scope enforced). |
| `PATCH` | `/api/tenants/:slug/automations/:jobId` | Update schedule, message, timezone, timeout, risk class, spend estimate, or status; supports non-mutating preview. |
| `POST` | `/api/tenants/:slug/automations/:jobId/pause` | Pause an active job (owner, or governed `hub` token with `adminOverride: true` and `reason`); supports non-mutating preview. |
| `POST` | `/api/tenants/:slug/automations/:jobId/resume` | Resume a paused job after re-evaluating spending, approval expiry, and destructive gates; supports non-mutating preview. |
| `DELETE` | `/api/tenants/:slug/automations/:jobId` | Soft-remove a job (owner, or governed `hub` token with `adminOverride: true` and `reason`); supports `?preview=true` / `?dryRun=true`. |

## Security invariants & gates

1. **Fail-closed policy gating:** Disabled by default (`denialReason: "automations_disabled"`). Optional `AUTOMATIONS_ALLOWED_TENANTS` restricts activation to named tenant slugs (`denialReason: "tenant_not_enabled"`).
2. **Cross-tenant isolation:**
   - A `tenant` principal bound to tenant A calling `/api/tenants/tenant-b/automations*` is always refused (`403`, `denialReason: "cross_tenant_denied"`).
   - A `hub-agent` principal is bound to the hub tenant (`HUB_TENANT_SLUG`, default `hub`) and refused on spoke slugs (`403`, `denialReason: "cross_tenant_denied"`).
3. **Strict ownership:**
   - `ownerPersona` is always derived from the verified principal (`principal.persona`), never from the request body.
   - Attempting to spoof `owner` / `ownerPersona` / `persona` in the body is refused (`403`, `denialReason: "owner_override_denied"`).
   - A second persona in the same tenant cannot inspect, update, pause, resume, or remove another persona's job (`403`, `denialReason: "not_owner"`).
4. **Spending, approval, and destructive gates:**
   - Reuses `cleanCrons` validation rules (`name`, 5-field `cron` or `every`, `tz`, `timeoutSeconds`, `message`, `sideEffectClass`).
   - Minimum interval floor (`AUTOMATIONS_MIN_INTERVAL_SECONDS`, default `300`) prevents high-frequency loops (`schedule_interval_too_frequent`).
   - `sideEffectClass: "delete"` (or declared delete tools) is blocked unless `AUTOMATIONS_ALLOW_DESTRUCTIVE=true` (`destructive_action_gate`).
   - `sideEffectClass: "send"` (or declared send tools) is blocked unless `AUTOMATIONS_ALLOW_EXTERNAL_SEND=true` (`approval_required`).
   - Both `send` and `delete` always require a non-self human `approver`, positive integer `cap`, and strictly future ISO-8601 `expiresAt` (`approval_required`, `self_approval_denied`, `approval_expired`). Resume re-checks expiry and spend.
   - `PATCH` enforces a monotonic `sideEffectClass` floor (`read < internal_write < send < delete`), refuses clearing approval fields on `send`/`delete` jobs, and requires fresh explicit approval fields (`approver`, `cap`, `expiresAt`) whenever a `send`/`delete` job's `message`, schedule, `sideEffectClass`, `cap`, or `expiresAt` is widened.
   - Active estimated monthly spend is enforced against `min(AUTOMATIONS_MAX_ESTIMATED_MONTHLY_USD, tenant.budgets.automationsMonthlyUsd, tenant.budgets.monthlyUsd)` and budget exhaustion/hard-stop flags (`spend_gate_exceeded`).
5. **Duplicate scheduling protection:**
   - Active and paused jobs enforce uniqueness per `(slug, owner_persona)` on job `name`, normalized `scheduleFingerprint` (`cron`/`every`, `tz`, normalized `message`), and optional `idempotencyKey`, backed by partial unique indexes on `persona_automations` (`409`, `denialReason: "duplicate_schedule"`, returning `existingJobId`).
6. **Non-mutating previews:**
   - Passing `dryRun: true` / `preview: true` (or `?dryRun=true` / `?preview=true`) evaluates schema validation, policy gates, spending caps, and duplicate checks with zero database writes while still enforcing cross-tenant and ownership boundaries.
7. **Audit attribution:**
   - Every mutation (`automation.created`, `automation.updated`, `automation.paused`, `automation.resumed`, `automation.removed`) and every policy/auth denial (`automation.denied`) appends an immutable `audit_events` record with verified `actor`, `persona`, `tenantSlug`, `action`, `jobId`, and `outcome`.

## Configuration

| Env var | Helm value (`controlApi.automations.*`) | Default |
| --- | --- | --- |
| `AUTOMATIONS_SELF_SERVICE_ENABLED` | `enabled` | `false` |
| `AUTOMATIONS_ALLOWED_TENANTS` | `allowedTenants` | `[]` |
| `AUTOMATIONS_MAX_JOBS_PER_PERSONA` | `maxJobsPerPersona` | `5` |
| `AUTOMATIONS_MAX_JOBS_PER_TENANT` | `maxJobsPerTenant` | `25` |
| `AUTOMATIONS_ALLOW_EXTERNAL_SEND` | `allowExternalSend` | `false` |
| `AUTOMATIONS_ALLOW_DESTRUCTIVE` | `allowDestructive` | `false` |
| `AUTOMATIONS_MAX_ESTIMATED_MONTHLY_USD` | `maxEstimatedMonthlyUsd` | `25` |
| `AUTOMATIONS_MIN_INTERVAL_SECONDS` | `minIntervalSeconds` | `300` |
