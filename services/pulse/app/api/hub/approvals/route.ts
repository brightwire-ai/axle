import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { loadPendingApprovals } from '@/lib/hub/approvals';
import { HUMAN_REQUIRED } from '@/lib/hub/control-api';
import { getHumanAccess } from '@/lib/hub/human-token';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const RETRY_NOTICE =
  'Your hub sign-in could not be refreshed just now (the sign-in service did not answer). Try again in a moment.';
const ASSISTANT_SIGN_IN = '/auth/signin?callbackUrl=%2Fassistant';

/**
 * Hub Pulse pending approvals feed (#95, #70).
 * Hub mode only (404 on spokes), Pulse admin role only, verified human hub-admin token only.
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
      { error: HUMAN_REQUIRED, reauth: true, signInPath: ASSISTANT_SIGN_IN },
      { status: 401, headers: NO_STORE },
    );
  }

  let statusFilter = 'pending';
  let limit = 50;
  if (req) {
    try {
      const sp = new URL(req.url).searchParams;
      const s = sp.get('status');
      if (s) statusFilter = s;
      const rawLimit = sp.get('limit');
      if (rawLimit !== null) {
        const parsed = Number.parseInt(rawLimit, 10);
        if (Number.isFinite(parsed) && parsed > 0) limit = Math.min(200, parsed);
      }
    } catch {
      // use defaults
    }
  }

  const res = await loadPendingApprovals({
    humanToken: access.token,
    status: statusFilter,
    limit,
  });
  if (!res.ok) {
    const status = [400, 401, 403, 404, 409, 503].includes(res.status) ? res.status : 502;
    return NextResponse.json(
      {
        error: res.notice,
        ...(status === 401 ? { reauth: true, signInPath: ASSISTANT_SIGN_IN } : {}),
      },
      { status, headers: NO_STORE },
    );
  }

  return NextResponse.json({ approvals: res.data }, { headers: NO_STORE });
}
