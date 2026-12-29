import 'server-only';
import {
  APPROVAL_CONFIRMATION_ID_RE,
  type ApprovalDecisionAction,
  type ApprovalDecisionOutcome,
  type ApprovalDetail,
  type ApprovalPreviewData,
  type ApprovalSurface,
  isApprovalExpired,
  isValidApprovalId,
  isValidApprovalSurface,
  isValidPayloadHash,
  normalizeApprovalDetail,
  normalizeApprovalOutcome,
  normalizePendingApproval,
  type PendingApprovalItem,
  requiresTwoStepConfirmation,
} from './approvals-model';
import {
  HUMAN_REQUIRED,
  type HubClientOptions,
  type HubResult,
  hubClient,
  hubWrite,
} from './control-api';

export * from './approvals-model';

/**
 * Server-only client for Hub Pulse verified approvals (#95 Support one-click & #70 HAA in-chat).
 *
 * All reads and writes go exclusively through `human-only` Control API routes carrying the signed-in
 * hub admin's OIDC access token. Never falls back to the Pulse service token, never accepts chat
 * text as approval authority, and enforces two-step `ConfirmationStore` confirmation for `high` and
 * `human-only` (or unknown) risk tiers.
 */

export interface ApprovalOptions {
  humanToken: string | null | undefined;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export type ApprovalActionResult<T> =
  | { ok: true; data: T }
  | {
      ok: false;
      status: number;
      notice: string;
      code?: string;
      reauth?: boolean;
    };

const VALID_LIST_STATUSES = new Set(['pending', 'approved', 'rejected', 'expired', 'all']);

function errorCodeFrom(details?: Record<string, unknown>): string | undefined {
  return typeof details?.code === 'string' && details.code.trim()
    ? details.code.trim().slice(0, 64)
    : undefined;
}

function conflictOrExpiryNotice(
  status: number,
  code: string | undefined,
  fallback: string,
): string {
  if (status === 410 || code === 'approval_expired') {
    return 'This approval has expired and was not executed.';
  }
  if (status === 409) {
    if (code === 'payload_hash_mismatch') {
      return 'This approval changed after it was loaded. Refresh and review the latest details before deciding.';
    }
    if (code === 'duplicate_approval' || code === 'already_decided') {
      return 'This approval was already decided. No duplicate action was taken.';
    }
    return fallback;
  }
  return fallback;
}

/** List pending (or filtered) approvals for Hub Pulse `/assistant` and `/support`. */
export async function loadPendingApprovals(
  opts: HubClientOptions & { status?: string; limit?: number } = {},
): Promise<HubResult<PendingApprovalItem[]>> {
  const status =
    typeof opts.status === 'string' && VALID_LIST_STATUSES.has(opts.status.trim().toLowerCase())
      ? opts.status.trim().toLowerCase()
      : 'pending';
  const rawLimit = typeof opts.limit === 'number' && Number.isFinite(opts.limit) ? opts.limit : 50;
  const limit = Math.max(1, Math.min(200, Math.floor(rawLimit)));

  const client = hubClient(opts);
  const res = await client.read<unknown>(
    `/api/hub/approvals?status=${encodeURIComponent(status)}&limit=${limit}`,
    { includeErrorDetails: true },
  );
  if (!res.ok) return res;

  const list = Array.isArray(res.data)
    ? res.data
    : res.data &&
        typeof res.data === 'object' &&
        Array.isArray((res.data as { approvals?: unknown }).approvals)
      ? (res.data as { approvals: unknown[] }).approvals
      : null;

  if (!list) {
    return {
      ok: false,
      status: 502,
      notice: 'Not available: the Control API approvals list response was malformed.',
    };
  }

  const seen = new Set<string>();
  const normalized: PendingApprovalItem[] = [];
  for (const item of list) {
    const clean = normalizePendingApproval(item);
    if (!clean || seen.has(clean.approvalId)) continue;
    seen.add(clean.approvalId);
    normalized.push(clean);
  }
  return { ok: true, data: normalized };
}

/** Read one approval with full context for `/assistant/approvals/[id]` and confirmation previews. */
export async function loadApprovalById(
  opts: HubClientOptions,
  id: string,
): Promise<HubResult<ApprovalDetail>> {
  if (!isValidApprovalId(id)) {
    return { ok: false, status: 400, notice: 'Invalid approval id.' };
  }
  const client = hubClient(opts);
  const res = await client.read<unknown>(`/api/hub/approvals/${encodeURIComponent(id)}`, {
    includeErrorDetails: true,
  });
  if (!res.ok) return res;
  const detail = normalizeApprovalDetail(res.data);
  if (!detail) {
    return {
      ok: false,
      status: 502,
      notice: 'Not available: the Control API approval detail response was malformed.',
    };
  }
  return { ok: true, data: detail };
}

/**
 * Step 1 for `high` and `human-only` (or explicitly confirmation-gated) approvals:
 * reads the live approval state and opens a one-use ConfirmationStore confirmation bound to the
 * signed-in hub admin.
 */
export async function previewApprovalDecision(
  opts: ApprovalOptions,
  input: {
    id: string;
    action: ApprovalDecisionAction;
    payloadHash?: string | null;
    now?: number;
  },
): Promise<ApprovalActionResult<ApprovalPreviewData>> {
  if (!isValidApprovalId(input.id)) {
    return { ok: false, status: 400, notice: 'Invalid approval id.' };
  }
  if (!opts.humanToken?.trim()) {
    return { ok: false, status: 401, notice: HUMAN_REQUIRED, reauth: true };
  }
  if (
    input.payloadHash !== undefined &&
    input.payloadHash !== null &&
    !isValidPayloadHash(input.payloadHash)
  ) {
    return { ok: false, status: 400, notice: 'Invalid payloadHash.' };
  }

  const read = await loadApprovalById(
    {
      baseUrl: opts.baseUrl,
      fetchImpl: opts.fetchImpl,
      timeoutMs: opts.timeoutMs,
      humanToken: opts.humanToken,
    },
    input.id,
  );
  if (!read.ok) {
    const code = errorCodeFrom(read.details);
    return {
      ok: false,
      status: read.status,
      notice: conflictOrExpiryNotice(read.status, code, read.notice),
      ...(code ? { code } : {}),
      ...(read.status === 401 ? { reauth: true } : {}),
    };
  }

  const detail = read.data;
  const now = input.now ?? Date.now();
  if (detail.status === 'approved' || detail.status === 'rejected') {
    return {
      ok: false,
      status: 409,
      code: 'already_decided',
      notice: 'This approval was already decided. No duplicate action was taken.',
    };
  }
  if (detail.status === 'expired' || isApprovalExpired(detail.expiresAt, now)) {
    return {
      ok: false,
      status: 410,
      code: 'approval_expired',
      notice: 'This approval has expired and was not executed.',
    };
  }
  if (input.payloadHash && input.payloadHash !== detail.payloadHash) {
    return {
      ok: false,
      status: 409,
      code: 'payload_hash_mismatch',
      notice:
        'This approval changed after it was loaded. Refresh and review the latest details before deciding.',
    };
  }

  const confirmBody: Record<string, unknown> = detail.requestId
    ? {
        action: input.action === 'approve' ? 'request.approve' : 'request.reject',
        requestId: detail.requestId,
        approvalId: detail.approvalId,
      }
    : detail.planId
      ? {
          action: input.action === 'approve' ? 'plan.approve' : 'approval.reject',
          planId: detail.planId,
          approvalId: detail.approvalId,
        }
      : {
          action: input.action === 'approve' ? 'approval.approve' : 'approval.reject',
          approvalId: detail.approvalId,
        };

  const cnf = await hubWrite<{ id?: unknown; expiresAt?: unknown }>(
    opts,
    '/api/confirmations',
    confirmBody,
  );
  if (!cnf.ok) {
    const code = errorCodeFrom(cnf.details);
    return {
      ok: false,
      status: cnf.status,
      notice: conflictOrExpiryNotice(cnf.status, code, cnf.notice),
      ...(code ? { code } : {}),
      ...(cnf.status === 401 ? { reauth: true } : {}),
    };
  }

  const confirmationId = typeof cnf.data.id === 'string' ? cnf.data.id : '';
  if (!APPROVAL_CONFIRMATION_ID_RE.test(confirmationId)) {
    return {
      ok: false,
      status: 502,
      notice: 'The Control API answered without a valid confirmation id.',
    };
  }

  return {
    ok: true,
    data: {
      approvalId: detail.approvalId,
      action: input.action,
      actionName: detail.action,
      riskTier: detail.riskTier,
      tierCode: detail.tierCode,
      scope: detail.scope,
      summary: detail.summary,
      effect: detail.effect,
      rollback: detail.rollback,
      payloadHash: detail.payloadHash,
      confirmationId,
      expiresAt:
        typeof cnf.data.expiresAt === 'number' ? cnf.data.expiresAt : Date.now() + 5 * 60_000,
    },
  };
}

/**
 * Execute an approval or rejection as the verified hub admin:
 * - For `low`/`medium` tiers (`requiresConfirmationStep === false`): 1-click decision via `payloadHash`.
 * - For `high`/`human-only`/unknown tiers (or `requiresConfirmationStep === true`): enforces a valid
 *   one-use `confirmationId`, accepts it via `POST /api/confirmations/:cid/accept`, then calls
 *   `POST /api/hub/approvals/:id/approve|reject`.
 * - Cleanly reports `409` duplicate/drift and `410` expired without retrying or mutating.
 */
export async function executeApprovalDecision(
  opts: ApprovalOptions,
  input: {
    id: string;
    action: ApprovalDecisionAction;
    surface: ApprovalSurface;
    payloadHash: string;
    confirmationId?: string | null;
    note?: string | null;
    idempotencyKey?: string | null;
    now?: number;
  },
): Promise<ApprovalActionResult<ApprovalDecisionOutcome>> {
  if (!isValidApprovalId(input.id)) {
    return { ok: false, status: 400, notice: 'Invalid approval id.' };
  }
  if (!isValidApprovalSurface(input.surface)) {
    return { ok: false, status: 400, notice: 'Invalid approval surface.' };
  }
  if (!isValidPayloadHash(input.payloadHash)) {
    return { ok: false, status: 400, notice: 'Valid payloadHash is required.' };
  }
  if (!opts.humanToken?.trim()) {
    return { ok: false, status: 401, notice: HUMAN_REQUIRED, reauth: true };
  }

  // Always verify the live approval tier & state server-side before deciding so a client cannot
  // bypass two-step confirmation on high-risk / human-only / unknown tiers.
  const read = await loadApprovalById(
    {
      baseUrl: opts.baseUrl,
      fetchImpl: opts.fetchImpl,
      timeoutMs: opts.timeoutMs,
      humanToken: opts.humanToken,
    },
    input.id,
  );
  if (!read.ok) {
    const code = errorCodeFrom(read.details);
    return {
      ok: false,
      status: read.status,
      notice: conflictOrExpiryNotice(read.status, code, read.notice),
      ...(code ? { code } : {}),
      ...(read.status === 401 ? { reauth: true } : {}),
    };
  }

  const detail = read.data;
  const now = input.now ?? Date.now();
  if (detail.status === 'approved' || detail.status === 'rejected') {
    return {
      ok: false,
      status: 409,
      code: 'already_decided',
      notice: 'This approval was already decided. No duplicate action was taken.',
    };
  }
  if (detail.status === 'expired' || isApprovalExpired(detail.expiresAt, now)) {
    return {
      ok: false,
      status: 410,
      code: 'approval_expired',
      notice: 'This approval has expired and was not executed.',
    };
  }
  if (detail.payloadHash !== input.payloadHash) {
    return {
      ok: false,
      status: 409,
      code: 'payload_hash_mismatch',
      notice:
        'This approval changed after it was loaded. Refresh and review the latest details before deciding.',
    };
  }

  const needsConfirmation =
    input.action === 'approve' &&
    requiresTwoStepConfirmation(detail.riskTier, detail.requiresConfirmationStep);

  const confirmationId =
    typeof input.confirmationId === 'string' && input.confirmationId.trim()
      ? input.confirmationId.trim()
      : null;

  if (needsConfirmation) {
    if (!confirmationId || !APPROVAL_CONFIRMATION_ID_RE.test(confirmationId)) {
      return {
        ok: false,
        status: 403,
        code: 'confirmation_required',
        notice: 'High-risk and human-only approvals require an explicit two-step confirmation.',
      };
    }
  } else if (confirmationId && !APPROVAL_CONFIRMATION_ID_RE.test(confirmationId)) {
    return {
      ok: false,
      status: 400,
      notice: 'The confirmation id is malformed. Start again to confirm.',
    };
  }

  if (confirmationId) {
    const accepted = await hubWrite(
      opts,
      `/api/confirmations/${encodeURIComponent(confirmationId)}/accept`,
      {},
    );
    if (!accepted.ok) {
      const code = errorCodeFrom(accepted.details);
      return {
        ok: false,
        status: accepted.status,
        notice: conflictOrExpiryNotice(accepted.status, code, accepted.notice),
        ...(code ? { code } : {}),
        ...(accepted.status === 401 ? { reauth: true } : {}),
      };
    }
  }

  const body: Record<string, unknown> = {
    surface: input.surface,
    payloadHash: input.payloadHash,
  };
  if (confirmationId) body.confirmationId = confirmationId;
  const trimmedNote = typeof input.note === 'string' ? input.note.trim().slice(0, 1000) : '';
  if (trimmedNote) body.note = trimmedNote;
  const trimmedKey =
    typeof input.idempotencyKey === 'string' &&
    /^[A-Za-z0-9._:-]{8,128}$/.test(input.idempotencyKey.trim())
      ? input.idempotencyKey.trim()
      : '';
  if (trimmedKey) body.idempotencyKey = trimmedKey;

  const decided = await hubWrite<unknown>(
    opts,
    `/api/hub/approvals/${encodeURIComponent(input.id)}/${input.action}`,
    body,
  );
  if (!decided.ok) {
    const code = errorCodeFrom(decided.details);
    return {
      ok: false,
      status: decided.status,
      notice: conflictOrExpiryNotice(decided.status, code, decided.notice),
      ...(code ? { code } : {}),
      ...(decided.status === 401 ? { reauth: true } : {}),
    };
  }

  const outcome = normalizeApprovalOutcome(decided.data, input.surface);
  if (!outcome) {
    return {
      ok: false,
      status: 502,
      notice: 'The Control API returned an unexpected approval decision payload.',
    };
  }
  return { ok: true, data: outcome };
}
