import { type NextRequest, NextResponse } from 'next/server';
import { type ControlApiRequest, controlApi } from '@/lib/control-api';
import { humanAccessFor } from '@/lib/human/token';
import { controlApiFailure, websiteGate } from '../_guard';
import { clearStepup, readStepup } from '../_stepup';

/**
 * Step 4 (approve, reject, withdraw or cancel): forward the decision once, with either evidence:
 *   - the step-up ID token (the cookie carries it after the Keycloak round trip), or
 *   - the signed-in publisher's session access token plus the confirmation nonce from the sealed cookie
 *     (2026-10-29: a spoke-admin or hub-admin session confirms without a second Keycloak login; the token
 *     is refreshed server-side and never reaches the browser).
 * The cookie is cleared on every answer, success or not, so the evidence is never reused.
 */
export async function decide(
  req: NextRequest,
  action: 'approve' | 'reject' | 'withdraw' | 'cancel',
): Promise<NextResponse> {
  const gate = await websiteGate();
  if ('response' in gate) return gate.response;
  let body: { confirmationId?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'invalid JSON' }, { status: 400 });
  }
  const c = readStepup(req, gate.user);
  if (
    !c ||
    c.purpose === 'site-setup' ||
    typeof body.confirmationId !== 'string' ||
    c.confirmationId !== body.confirmationId ||
    c.action !== action
  ) {
    return clearStepup(
      NextResponse.json(
        {
          error:
            'This confirmation expired or belongs to another tab. Start again from the Website page.',
        },
        { status: 409 },
      ),
    );
  }
  if (!c.idToken) {
    // Session path: the publisher's own Keycloak token, kept in the encrypted session and refreshed as needed.
    const access = await humanAccessFor('spoke');
    if (!access.token) {
      return NextResponse.json(
        { error: 'Sign in again to confirm this decision.' },
        { status: 409 },
      );
    }
    return answer(action, c, { accessToken: access.token, nonce: c.nonce });
  }
  return answer(action, c, { idToken: c.idToken });
}

async function answer(
  action: 'approve' | 'reject' | 'withdraw' | 'cancel',
  c: { requestId: string; confirmationId: string; note: string | null },
  evidence: { idToken: string } | { accessToken: string; nonce: string },
): Promise<NextResponse> {
  try {
    let request: ControlApiRequest;
    if (action === 'approve')
      request = await controlApi().publisherApprove(c.requestId, {
        confirmationId: c.confirmationId,
        ...evidence,
      });
    else if (action === 'withdraw')
      request = await controlApi().publisherWithdraw(c.requestId, {
        confirmationId: c.confirmationId,
        ...evidence,
        note: c.note ?? undefined,
      });
    else if (action === 'cancel')
      request = await controlApi().publisherCancel(c.requestId, {
        confirmationId: c.confirmationId,
        ...evidence,
        reason: c.note ?? '',
      });
    else
      request = await controlApi().publisherReject(c.requestId, {
        confirmationId: c.confirmationId,
        ...evidence,
        note: c.note ?? '',
      });
    return clearStepup(
      NextResponse.json({
        request: { id: request?.id ?? c.requestId, status: request?.status ?? null },
      }),
    );
  } catch (e) {
    return clearStepup(controlApiFailure(e));
  }
}
