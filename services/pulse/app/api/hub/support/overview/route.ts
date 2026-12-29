import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { HUMAN_REQUIRED } from '@/lib/hub/control-api';
import { getHumanAccess } from '@/lib/hub/human-token';
import { loadSupportOverview, SUPPORT_TICKETS_LIMIT } from '@/lib/hub/support';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const RETRY_NOTICE =
  'Your hub sign-in could not be refreshed just now (the sign-in service did not answer). Try again in a moment.';
const SUPPORT_SIGN_IN = '/auth/signin?callbackUrl=%2Fsupport';

/**
 * Hub Pulse Support dashboard overview API (#95).
 * Hub mode only (404 on spokes), Pulse admin role only, signed-in human hub-admin token only.
 * Never falls back to the service token and never returns tokens or raw customer ticket bodies.
 */
export async function GET(req?: Request) {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;

  const access = await getHumanAccess();
  if (!access.token && access.state === 'retry') {
    return NextResponse.json({ error: RETRY_NOTICE }, { status: 503, headers: NO_STORE });
  }
  if (!access.token) {
    return NextResponse.json(
      { error: HUMAN_REQUIRED, reauth: true, signInPath: SUPPORT_SIGN_IN },
      { status: 401, headers: NO_STORE },
    );
  }

  let limit = SUPPORT_TICKETS_LIMIT;
  if (req) {
    try {
      const raw = new URL(req.url).searchParams.get('limit');
      if (raw !== null) {
        const parsed = Number.parseInt(raw, 10);
        if (Number.isFinite(parsed) && parsed > 0) {
          limit = Math.min(SUPPORT_TICKETS_LIMIT, parsed);
        }
      }
    } catch {
      // ignore malformed URL; use default limit
    }
  }

  const model = await loadSupportOverview({ humanToken: access.token, limit });
  if (!model.overview.ok) {
    const status = [400, 401, 403, 404, 409, 503].includes(model.overview.status)
      ? model.overview.status
      : 502;
    return NextResponse.json(
      {
        error: model.overview.notice,
        ...(status === 401 ? { reauth: true, signInPath: SUPPORT_SIGN_IN } : {}),
      },
      { status, headers: NO_STORE },
    );
  }

  return NextResponse.json(model, { headers: NO_STORE });
}
