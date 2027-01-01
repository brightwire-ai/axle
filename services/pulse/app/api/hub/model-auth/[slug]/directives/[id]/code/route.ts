import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import { getHumanAccess } from '@/lib/hub/human-token';
import {
  MODEL_AUTH_RETRY_NOTICE,
  respondModelAuth,
  submitModelAuthCode,
} from '@/lib/hub/model-auth-http';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { pulseMode } from '@/lib/modules';
import { readHubMutationJson } from '@/lib/request-body-limit';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * Submit a one-time OAuth confirmation code for a running `hub-assistant` model-auth directive
 * (Claude Code code-paste flow). Hub mode, same-origin JSON (CSRF), pulse-admin role, and the signed-in
 * hub admin's own token only. The one-time code is forwarded straight to Control API's ephemeral
 * single-read slot and never logged or echoed back.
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
  return respondModelAuth(
    await submitModelAuthCode({ humanToken: access.token }, slug, id, body?.code),
  );
}
