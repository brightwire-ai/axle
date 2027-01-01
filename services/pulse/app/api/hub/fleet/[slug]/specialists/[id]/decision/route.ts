import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import { hubWrite, SLUG_RE } from '@/lib/hub/control-api';
import { getHumanAccess } from '@/lib/hub/human-token';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { pulseMode } from '@/lib/modules';
import { readHubMutationJson } from '@/lib/request-body-limit';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

/** Hub admin approves a specialist proposal when the spoke has no spoke-admins group. */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ slug: string; id: string }> },
) {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404, headers: NO_STORE });
  const csrf = sameOriginJson(req, getConfig().tenant.publicUrl ?? process.env.AUTH_URL);
  if (csrf)
    return NextResponse.json({ error: `Forbidden: ${csrf}` }, { status: 403, headers: NO_STORE });
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  const { slug, id } = await params;
  if (!SLUG_RE.test(slug) || !/^[a-z][a-z0-9-]{0,30}$/.test(id)) {
    return NextResponse.json({ error: 'Unknown specialist.' }, { status: 404, headers: NO_STORE });
  }
  const parsedBody = await readHubMutationJson(req);
  if (!parsedBody.ok && parsedBody.status === 413)
    return NextResponse.json({ error: 'Request body too large' }, { status: 413 });
  const body = (parsedBody.ok ? parsedBody.value : null) as { decision?: unknown } | null;
  if (body?.decision !== 'approve' && body?.decision !== 'reject') {
    return NextResponse.json(
      { error: 'decision must be approve or reject' },
      { status: 400, headers: NO_STORE },
    );
  }
  const access = await getHumanAccess();
  const result = await hubWrite(
    { humanToken: access.token },
    `/api/tenants/${slug}/specialists/${id}/decision`,
    { decision: body.decision },
  );
  if (!result.ok)
    return NextResponse.json(
      { error: result.notice },
      { status: result.status || 502, headers: NO_STORE },
    );
  return NextResponse.json(result.data, { headers: NO_STORE });
}
