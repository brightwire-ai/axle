import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import {
  APPROVAL_CONFIRMATION_ID_RE,
  type ApprovalActionResult,
  type ApprovalDecisionAction,
  type ApprovalSurface,
  executeApprovalDecision,
  isValidApprovalId,
  isValidApprovalSurface,
  isValidPayloadHash,
  previewApprovalDecision,
} from '@/lib/hub/approvals';
import { HUMAN_REQUIRED } from '@/lib/hub/control-api';
import { getHumanAccess } from '@/lib/hub/human-token';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const STEPS = ['preview', 'confirm', 'approve', 'reject'] as const;
const ACTIONS: readonly ApprovalDecisionAction[] = ['approve', 'reject'];
const RETRY_NOTICE =
  'Your hub sign-in could not be refreshed just now (the sign-in service did not answer). Nothing was decided; try again in a moment.';

function signInPathFor(surface: ApprovalSurface, id: string): string {
  if (surface === 'pulse-support') return '/auth/signin?callbackUrl=%2Fsupport';
  if (surface === 'pulse-chat' && isValidApprovalId(id)) {
    return `/auth/signin?callbackUrl=${encodeURIComponent(`/assistant/approvals/${id}`)}`;
  }
  return '/auth/signin?callbackUrl=%2Fassistant';
}

function respond<T>(r: ApprovalActionResult<T>, signInPath: string): NextResponse {
  if (r.ok) return NextResponse.json(r.data, { headers: NO_STORE });
  const status = [400, 401, 403, 404, 409, 410, 503].includes(r.status) ? r.status : 502;
  return NextResponse.json(
    {
      error: r.notice,
      ...(r.code ? { code: r.code } : {}),
      ...(r.reauth || status === 401 ? { reauth: true, signInPath } : {}),
    },
    { status, headers: NO_STORE },
  );
}

/**
 * Verified approval decision BFF route (#95 one-click & #70 in-chat verified approvals).
 * Hub mode only (404 on spokes), same-origin JSON only (CSRF), Pulse admin role only,
 * verified human hub-admin OIDC token only (never falls back to the service token).
 *
 * Body:
 *   { step: 'preview', action: 'approve'|'reject', surface, payloadHash? }
 *   { step: 'confirm', action: 'approve'|'reject', surface, payloadHash, confirmationId, note?, idempotencyKey? }
 *   { step: 'approve'|'reject', action?, surface, payloadHash, note?, idempotencyKey? }
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const csrf = sameOriginJson(req, getConfig().tenant.publicUrl ?? process.env.AUTH_URL);
  if (csrf) {
    return NextResponse.json({ error: `Forbidden: ${csrf}` }, { status: 403, headers: NO_STORE });
  }
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;

  const { id } = await params;
  if (!isValidApprovalId(id)) {
    return NextResponse.json({ error: 'Invalid approval id' }, { status: 400, headers: NO_STORE });
  }

  const body = (await req.json().catch(() => null)) as {
    step?: unknown;
    action?: unknown;
    surface?: unknown;
    payloadHash?: unknown;
    confirmationId?: unknown;
    note?: unknown;
    idempotencyKey?: unknown;
  } | null;

  const step =
    typeof body?.step === 'string' && (STEPS as readonly string[]).includes(body.step)
      ? (body.step as (typeof STEPS)[number])
      : null;
  if (!step) {
    return NextResponse.json(
      { error: 'step must be preview, confirm, approve, or reject' },
      { status: 400, headers: NO_STORE },
    );
  }

  let action: ApprovalDecisionAction | null = null;
  if (step === 'approve' || step === 'reject') {
    if (body?.action !== undefined && body.action !== step) {
      return NextResponse.json(
        { error: `action must match step (${step})` },
        { status: 400, headers: NO_STORE },
      );
    }
    action = step;
  } else {
    action = ACTIONS.find((a) => a === body?.action) ?? null;
    if (!action) {
      return NextResponse.json(
        { error: 'action must be approve or reject' },
        { status: 400, headers: NO_STORE },
      );
    }
  }

  if (!isValidApprovalSurface(body?.surface)) {
    return NextResponse.json(
      { error: 'surface must be pulse-support, pulse-assistant, or pulse-chat' },
      { status: 400, headers: NO_STORE },
    );
  }
  const surface = body.surface;
  const signInPath = signInPathFor(surface, id);

  const access = await getHumanAccess();
  if (!access.token && access.state === 'retry') {
    return NextResponse.json({ error: RETRY_NOTICE }, { status: 503, headers: NO_STORE });
  }
  if (!access.token) {
    return NextResponse.json(
      { error: HUMAN_REQUIRED, reauth: true, signInPath },
      { status: 401, headers: NO_STORE },
    );
  }

  if (step === 'preview') {
    const payloadHash = body?.payloadHash;
    if (payloadHash !== undefined && payloadHash !== null && !isValidPayloadHash(payloadHash)) {
      return NextResponse.json(
        { error: 'payloadHash is malformed' },
        { status: 400, headers: NO_STORE },
      );
    }
    return respond(
      await previewApprovalDecision(
        { humanToken: access.token },
        {
          id,
          action,
          payloadHash: typeof payloadHash === 'string' ? payloadHash : undefined,
        },
      ),
      signInPath,
    );
  }

  if (!isValidPayloadHash(body?.payloadHash)) {
    return NextResponse.json(
      { error: 'payloadHash is required' },
      { status: 400, headers: NO_STORE },
    );
  }

  let confirmationId: string | undefined;
  if (step === 'confirm') {
    if (
      typeof body?.confirmationId !== 'string' ||
      !APPROVAL_CONFIRMATION_ID_RE.test(body.confirmationId)
    ) {
      return NextResponse.json(
        { error: 'Valid confirmationId is required for confirm step' },
        { status: 400, headers: NO_STORE },
      );
    }
    confirmationId = body.confirmationId;
  }

  const note = typeof body?.note === 'string' ? body.note : undefined;
  const idempotencyKey = typeof body?.idempotencyKey === 'string' ? body.idempotencyKey : undefined;

  return respond(
    await executeApprovalDecision(
      { humanToken: access.token },
      {
        id,
        action,
        surface,
        payloadHash: body.payloadHash,
        confirmationId,
        note,
        idempotencyKey,
      },
    ),
    signInPath,
  );
}
