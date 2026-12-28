import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import { getHumanAccess } from '@/lib/hub/human-token';
import { revokeObserverToken } from '@/lib/hub/observer-tokens';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const RETRY_NOTICE = 'Your hub sign-in could not be refreshed right now. Try again shortly.';

/**
 * Revoke a read-only observer MCP token by id.
 * Hub mode only, same-origin JSON, `pulse-admin` role, and strictly the signed-in hub admin's token.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const csrf = sameOriginJson(req, getConfig().tenant.publicUrl ?? process.env.AUTH_URL);
  if (csrf) {
    return NextResponse.json({ error: `Forbidden: ${csrf}` }, { status: 403, headers: NO_STORE });
  }
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  const { id } = await params;
  const access = await getHumanAccess();
  if (!access.token && access.state === 'retry') {
    return NextResponse.json({ error: RETRY_NOTICE }, { status: 503, headers: NO_STORE });
  }
  const r = await revokeObserverToken(
    { humanToken: access.token },
    typeof id === 'string' ? id : '',
  );
  if (!r.ok) {
    return NextResponse.json(
      {
        error: r.notice,
        ...(r.status === 401
          ? { signInPath: `/auth/signin?callbackUrl=${encodeURIComponent('/admin')}` }
          : {}),
      },
      { status: r.status || 502, headers: NO_STORE },
    );
  }
  return NextResponse.json(r.data, { headers: NO_STORE });
}
