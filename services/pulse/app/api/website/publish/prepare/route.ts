import { type NextRequest, NextResponse } from 'next/server';
import { controlApi } from '@/lib/control-api';
import { canCancelPublishRole } from '@/lib/website/publish-roles';
import { siteReleaseDecision } from '@/lib/website/publish-status';
import { STEPUP_TTL_MS, SUMMARY_ROUTE_LIMIT } from '@/lib/website/stepup';
import { controlApiFailure, websiteGate } from '../../_guard';
import { stepupSecret, writeStepup } from '../../_stepup';

export const dynamic = 'force-dynamic';

/**
 * Step 1 of a publisher decision (plan 2.3): ask the Control API for a
 * one-use confirmation bound to the reviewed dev build. The nonce stays in the
 * sealed step-up cookie; the browser gets the summary and the confirm URL.
 */
export async function POST(req: NextRequest) {
  const gate = await websiteGate();
  if ('response' in gate) return gate.response;
  if (!stepupSecret())
    return NextResponse.json({ error: 'Pulse session secret is not configured' }, { status: 503 });
  let body: { requestId?: unknown; action?: unknown; note?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'invalid JSON' }, { status: 400 });
  }
  const requestId =
    typeof body.requestId === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(body.requestId)
      ? body.requestId
      : null;
  const action =
    body.action === 'reject'
      ? 'reject'
      : body.action === 'approve'
        ? 'approve'
        : body.action === 'withdraw'
          ? 'withdraw'
          : body.action === 'cancel'
            ? 'cancel'
            : null;
  const note = typeof body.note === 'string' ? body.note.trim().slice(0, 1000) : '';
  if (!requestId || !action)
    return NextResponse.json(
      { error: 'requestId and action (approve | reject | withdraw | cancel) are required' },
      { status: 400 },
    );
  if (action === 'reject' && !note)
    return NextResponse.json({ error: 'say what should change' }, { status: 400 });
  if (action === 'cancel' && !note)
    return NextResponse.json({ error: 'say why this request is cancelled' }, { status: 400 });
  try {
    const api = controlApi();
    const status = await api.getSiteReviewStatus();
    // UX pre-check only: the Control API verifies the person from the step-up ID token.
    if (action === 'cancel') {
      if (!canCancelPublishRole(gate.user.roles))
        return NextResponse.json(
          { error: 'Only a spoke admin or hub admin can cancel a publish request' },
          { status: 403 },
        );
    } else if (
      siteReleaseDecision(gate.user.roles, gate.user.email, status.publishers) !== 'approve'
    ) {
      return NextResponse.json(
        {
          error:
            'Only a spoke-admin of this spoke, or a hub-admin, can approve, request changes or withdraw',
        },
        { status: 403 },
      );
    }
    // Withdraw and cancel bind to the request alone: the Control API skips the dev-build match a stale request can never pass.
    const c =
      action === 'withdraw'
        ? await api.preparePublisherWithdrawConfirmation(requestId)
        : action === 'cancel'
          ? await api.preparePublisherCancelConfirmation(requestId)
          : await api.preparePublisherConfirmation(requestId);
    const expiresAt = c.expiresAt ? Date.parse(c.expiresAt) : NaN;
    const exp = Math.min(
      Date.now() + STEPUP_TTL_MS,
      Number.isNaN(expiresAt) ? Infinity : expiresAt,
    );
    const summary = {
      host: c.summary.host,
      sha: c.summary.sha,
      builtAt: c.summary.builtAt,
      changedRoutes: c.summary.changedRoutes.slice(0, SUMMARY_ROUTE_LIMIT),
      changedRoutesTotal: c.summary.changedRoutes.length,
    };
    const res = NextResponse.json({
      confirmationId: c.confirmationId,
      expiresAt: c.expiresAt,
      summary: c.summary,
      next: `/website/publish/confirm?c=${encodeURIComponent(c.confirmationId)}`,
    });
    return writeStepup(res, {
      v: 1,
      confirmationId: c.confirmationId,
      requestId,
      nonce: c.nonce,
      action,
      note: action === 'approve' ? null : note || null,
      userId: gate.user.id,
      summary,
      exp,
    });
  } catch (e) {
    return controlApiFailure(e);
  }
}
