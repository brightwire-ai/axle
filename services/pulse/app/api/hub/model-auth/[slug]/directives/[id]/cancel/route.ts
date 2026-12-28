import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import { getHumanAccess } from '@/lib/hub/human-token';
import {
  cancelModelAuthDirective,
  MODEL_AUTH_RETRY_NOTICE,
  respondModelAuth,
} from '@/lib/hub/model-auth-http';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * Cancel a running model sign-in (the dialog's Cancel). Same gate as starting one: hub mode, same-origin JSON,
 * pulse-admin, the admin's own token. The Control API cancels model-auth directives only (404 for other types).
 */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ slug: string; id: string }> },
) {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const csrf = sameOriginJson(req, getConfig().tenant.publicUrl ?? process.env.AUTH_URL);
  if (csrf)
    return NextResponse.json({ error: `Forbidden: ${csrf}` }, { status: 403, headers: NO_STORE });
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  const { slug, id } = await params;
  const access = await getHumanAccess();
  if (!access.token && access.state === 'retry')
    return NextResponse.json(
      { error: MODEL_AUTH_RETRY_NOTICE },
      { status: 503, headers: NO_STORE },
    );
  return respondModelAuth(await cancelModelAuthDirective({ humanToken: access.token }, slug, id));
}
