import { type NextRequest, NextResponse } from 'next/server';
import { signIn } from '@/lib/auth';
import { OPERATOR_PROVIDER_ID, operatorProviderEnabled, safeNextPath } from '@/lib/operator';

export const dynamic = 'force-dynamic';

const NO_STORE = {
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-robots-tag': 'noindex, nofollow',
};

/**
 * One-time hub-admin operator sign-in (MS11, lib/operator.ts). The Control API's pulse render loads
 * `/auth/operator?ticket=…&next=<path>` in the tenant gateway's browser; this route signs in with the `axle-operator`
 * Credentials provider (which consumes the ticket on the Control API) and redirects to `next`, a same-origin path only.
 * The redirect is relative so it stays on the origin the browser used. A refused ticket answers 401 with no session.
 */
export async function GET(req: NextRequest) {
  const ticket = req.nextUrl.searchParams.get('ticket') ?? '';
  const next = safeNextPath(req.nextUrl.searchParams.get('next'));
  if (!operatorProviderEnabled())
    return new NextResponse('Operator sign-in is not available on this Pulse.', {
      status: 404,
      headers: NO_STORE,
    });
  if (!ticket)
    return new NextResponse('Operator sign-in needs a ticket.', { status: 400, headers: NO_STORE });
  try {
    await signIn(OPERATOR_PROVIDER_ID, { ticket, redirect: false, redirectTo: next });
  } catch {
    return new NextResponse('Operator sign-in refused: the ticket is unknown, used or expired.', {
      status: 401,
      headers: NO_STORE,
    });
  }
  return new NextResponse(null, { status: 303, headers: { ...NO_STORE, location: next } });
}
