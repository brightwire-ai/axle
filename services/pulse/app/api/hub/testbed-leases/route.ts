import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getHumanAccess } from '@/lib/hub/human-token';
import { loadTestbedLeases } from '@/lib/hub/testbed-leases';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const RETRY_NOTICE = 'Your hub sign-in could not be refreshed right now. Try again shortly.';

/**
 * Read active testbed verification leases (#2529).
 * Hub mode only (spoke mode returns 404), `pulse-admin` role, signed-in hub admin human token only.
 */
export async function GET() {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  const access = await getHumanAccess();
  if (!access.token && access.state === 'retry') {
    return NextResponse.json({ error: RETRY_NOTICE }, { status: 503, headers: NO_STORE });
  }
  const r = await loadTestbedLeases({ humanToken: access.token });
  if (!r.ok) {
    return NextResponse.json(
      {
        error: r.notice,
        ...(r.status === 401
          ? { signInPath: `/auth/signin?callbackUrl=${encodeURIComponent('/admin/releases')}` }
          : {}),
      },
      { status: r.status || 502, headers: NO_STORE },
    );
  }
  return NextResponse.json(r.data, { headers: NO_STORE });
}
