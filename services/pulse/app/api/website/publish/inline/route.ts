import { type NextRequest, NextResponse } from 'next/server';
import { getConfig } from '@/lib/config';
import { controlApi } from '@/lib/control-api';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { humanAccessFor } from '@/lib/human/token';
import { canCancelPublishRole } from '@/lib/website/publish-roles';
import { siteReleaseDecision } from '@/lib/website/publish-status';
import { controlApiFailure, websiteGate } from '../../_guard';

export const dynamic = 'force-dynamic';

const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

/**
 * Single-POST same-origin handler for inline Cancel / Request-changes actions on `/website`.
 * Reuses the publisher's existing Keycloak session access token and creates/consumes the
 * one-use Control API confirmation inside this request (no redirect to /website/publish/confirm).
 */
export async function POST(req: NextRequest) {
  const gate = await websiteGate();
  if ('response' in gate) return gate.response;
  const originError = sameOriginJson(req, getConfig().tenant.publicUrl);
  if (originError)
    return NextResponse.json(
      { error: 'This action has to be sent from this Pulse site.' },
      { status: 403 },
    );

  let body: { requestId?: unknown; action?: unknown; note?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'invalid JSON' }, { status: 400 });
  }

  const requestId =
    typeof body.requestId === 'string' && ID_RE.test(body.requestId) ? body.requestId : null;
  const action = body.action === 'cancel' ? 'cancel' : body.action === 'reject' ? 'reject' : null;
  const note = typeof body.note === 'string' ? body.note.trim().slice(0, 1000) : '';

  if (!requestId || !action) {
    return NextResponse.json(
      { error: 'requestId and action (cancel | reject) are required' },
      { status: 400 },
    );
  }
  if (action === 'cancel' && note.length < 1) {
    return NextResponse.json({ error: 'Say why this request is cancelled.' }, { status: 400 });
  }
  if (action === 'reject' && note.length < 3) {
    return NextResponse.json(
      { error: 'Please share a short note (at least 3 characters) describing what should change.' },
      { status: 400 },
    );
  }

  try {
    const api = controlApi();
    const status = await api.getSiteReviewStatus();
    const canApprove =
      siteReleaseDecision(gate.user.roles, gate.user.email, status.publishers) === 'approve';
    const canCancel = canCancelPublishRole(gate.user.roles) || canApprove;

    if (action === 'cancel' && !canCancel) {
      return NextResponse.json(
        { error: 'Only a spoke-admin or hub-admin can cancel a publish request.' },
        { status: 403 },
      );
    }
    if (action === 'reject' && !canApprove) {
      return NextResponse.json(
        { error: 'Only a spoke-admin or hub-admin can request changes on a publish.' },
        { status: 403 },
      );
    }

    const access = await humanAccessFor('spoke');
    if (!access.token) {
      return NextResponse.json(
        {
          error: 'Sign in again to confirm this decision.',
          needSignIn: true,
          signInUrl: '/auth/signin?callbackUrl=%2Fwebsite',
        },
        { status: 409 },
      );
    }

    if (action === 'cancel') {
      const confirmation = await api.preparePublisherCancelConfirmation(requestId);
      if ((confirmation as { alreadyCancelled?: boolean }).alreadyCancelled) {
        return NextResponse.json({ request: { id: requestId, status: 'cancelled' } });
      }
      const request = await api.publisherCancel(requestId, {
        confirmationId: confirmation.confirmationId,
        nonce: confirmation.nonce,
        accessToken: access.token,
        reason: note,
      });
      return NextResponse.json({ request });
    }

    const confirmation = await api.preparePublisherConfirmation(requestId);
    const request = await api.publisherReject(requestId, {
      confirmationId: confirmation.confirmationId,
      nonce: confirmation.nonce,
      accessToken: access.token,
      note,
    });
    return NextResponse.json({ request });
  } catch (e) {
    return controlApiFailure(e);
  }
}
