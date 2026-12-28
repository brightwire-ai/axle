import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getHumanAccess } from '@/lib/hub/human-token';
import { loadHubPlatformCapabilities } from '@/lib/hub/platform-capabilities';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const RETRY_NOTICE =
  'Your hub sign-in could not be refreshed just now (the sign-in service did not answer). Try again in a moment.';

/**
 * #2506 Owner-gated live Platform Capabilities read route on Hub Pulse (`/api/hub/github/capabilities`).
 * Hub mode only, Pulse admin role only, human token only.
 */
export async function GET() {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;

  const access = await getHumanAccess();
  if (!access.token && access.state === 'retry') {
    return NextResponse.json({ error: RETRY_NOTICE }, { status: 503, headers: NO_STORE });
  }
  if (!access.token) {
    return NextResponse.json(
      { error: 'Human hub-admin sign-in is required to read platform capabilities.' },
      { status: 401, headers: NO_STORE },
    );
  }

  const result = await loadHubPlatformCapabilities({ humanToken: access.token });
  if (result.ok) {
    return NextResponse.json(result.data, { headers: NO_STORE });
  }
  const status = [400, 401, 403, 404, 503].includes(result.status) ? result.status : 502;
  return NextResponse.json({ error: result.notice }, { status, headers: NO_STORE });
}
