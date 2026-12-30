import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { HUMAN_REQUIRED } from '@/lib/hub/control-api';
import { getHumanAccess } from '@/lib/hub/human-token';
import { loadSupportOverview } from '@/lib/hub/support';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const SUPPORT_SIGN_IN = '/auth/signin?callbackUrl=%2Fsupport';

export async function GET() {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;

  const access = await getHumanAccess();
  if (!access.token && access.state === 'retry') {
    return NextResponse.json(
      {
        error:
          'Your hub sign-in could not be refreshed just now (the sign-in service did not answer). Support did not load; try again in a moment.',
      },
      { status: 503, headers: NO_STORE },
    );
  }
  if (!access.token) {
    return NextResponse.json(
      { error: HUMAN_REQUIRED, reauth: true, signInPath: SUPPORT_SIGN_IN },
      { status: 401, headers: NO_STORE },
    );
  }

  const model = await loadSupportOverview({ humanToken: access.token });
  if (!model.overview.ok) {
    const status = [400, 401, 403, 404, 503].includes(model.overview.status)
      ? model.overview.status
      : 502;
    return NextResponse.json({ error: model.overview.notice }, { status, headers: NO_STORE });
  }
  return NextResponse.json(model, { headers: NO_STORE });
}
