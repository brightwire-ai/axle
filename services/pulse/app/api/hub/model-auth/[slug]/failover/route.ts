import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import { getHumanAccess } from '@/lib/hub/human-token';
import {
  MODEL_AUTH_RETRY_NOTICE,
  respondModelAuth,
  saveAssistantFailover,
  saveGatewayFailover,
} from '@/lib/hub/model-auth-http';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { isHubAssistantSlug } from '@/lib/model-auth';
import { pulseMode } from '@/lib/modules';
import { readHubMutationJson } from '@/lib/request-body-limit';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * Persist failover priority order for any model-auth target (`hub-assistant`, `hub`, or a tenant spoke)
 * via `PUT /api/hub/model-auth/:slug/failover`. Hub mode, same-origin JSON (CSRF), pulse-admin role,
 * and the signed-in hub admin's own token only.
 */
export async function PUT(req: Request, { params }: { params: Promise<{ slug: string }> }) {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const csrf = sameOriginJson(req, getConfig().tenant.publicUrl ?? process.env.AUTH_URL);
  if (csrf)
    return NextResponse.json({ error: `Forbidden: ${csrf}` }, { status: 403, headers: NO_STORE });
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  const { slug } = await params;
  const parsedBody = await readHubMutationJson(req);
  if (!parsedBody.ok && parsedBody.status === 413)
    return NextResponse.json({ error: 'Request body too large' }, { status: 413 });
  const body = (parsedBody.ok ? parsedBody.value : null) as Record<string, unknown> | null;
  const access = await getHumanAccess();
  if (!access.token && access.state === 'retry')
    return NextResponse.json(
      { error: MODEL_AUTH_RETRY_NOTICE },
      { status: 503, headers: NO_STORE },
    );
  if (isHubAssistantSlug(slug)) {
    return respondModelAuth(
      await saveAssistantFailover({ humanToken: access.token }, body?.failoverOrder),
    );
  }
  return respondModelAuth(
    await saveGatewayFailover({ humanToken: access.token }, slug, body?.failoverOrder),
  );
}
