import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import { releaseAssistantTurn } from '@/lib/hub/assistant';
import { TURN_ID_RE } from '@/lib/hub/assistant-model';
import { getHumanAccess } from '@/lib/hub/human-token';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const RETRY_NOTICE =
  'Your hub sign-in could not be refreshed just now (the sign-in service did not answer). Nothing was changed; try again in a moment.';

/**
 * Admin-only release control for a stuck/claimed assistant turn (HAA phase 4d).
 * Hub mode only, same-origin JSON CSRF check, pulse-admin role, signed-in admin's human token only.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const csrf = sameOriginJson(req, getConfig().tenant.publicUrl ?? process.env.AUTH_URL);
  if (csrf)
    return NextResponse.json({ error: `Forbidden: ${csrf}` }, { status: 403, headers: NO_STORE });
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  const { id } = await params;
  if (typeof id !== 'string' || !TURN_ID_RE.test(id)) {
    return NextResponse.json({ error: 'Invalid turn id.' }, { status: 400, headers: NO_STORE });
  }
  const access = await getHumanAccess();
  if (!access.token && access.state === 'retry') {
    return NextResponse.json({ error: RETRY_NOTICE }, { status: 503, headers: NO_STORE });
  }
  const result = await releaseAssistantTurn({ humanToken: access.token }, id);
  if (result.ok) {
    return NextResponse.json(result.data, { headers: NO_STORE });
  }
  const status = [400, 401, 403, 404, 409].includes(result.status) ? result.status : 502;
  return NextResponse.json(
    {
      error: result.notice,
      ...(result.status === 401
        ? { reauth: true, signInPath: '/auth/signin?callbackUrl=%2Fassistant' }
        : {}),
    },
    { status, headers: NO_STORE },
  );
}
