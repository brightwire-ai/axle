import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import { getHumanAccess } from '@/lib/hub/human-token';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { forceReleaseTestbedLease } from '@/lib/hub/testbed-leases';
import { pulseMode } from '@/lib/modules';
import { readHubMutationJson } from '@/lib/request-body-limit';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const RETRY_NOTICE = 'Your hub sign-in could not be refreshed right now. Try again shortly.';

/**
 * Force-release an active testbed verification lease by id (#2529).
 * Hub mode only (spoke mode returns 404), same-origin JSON, `pulse-admin` role,
 * signed-in hub admin human token only.
 */
export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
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
  const parsedBody = await readHubMutationJson(req);
  if (!parsedBody.ok && parsedBody.status === 413)
    return NextResponse.json({ error: 'Request body too large' }, { status: 413 });
  const body = (
    parsedBody.ok && parsedBody.value && typeof parsedBody.value === 'object'
      ? parsedBody.value
      : {}
  ) as Record<string, unknown> | null;
  const reason = typeof body?.reason === 'string' ? body.reason : '';
  const r = await forceReleaseTestbedLease(
    { humanToken: access.token },
    typeof id === 'string' ? id : '',
    reason,
  );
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
