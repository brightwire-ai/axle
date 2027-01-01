import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import { getHumanAccess } from '@/lib/hub/human-token';
import { saveProviderPlugin } from '@/lib/hub/model-auth';
import { MODEL_AUTH_RETRY_NOTICE, respondModelAuth } from '@/lib/hub/model-auth-http';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { pulseMode } from '@/lib/modules';
import { readHubMutationJson } from '@/lib/request-body-limit';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * Approve the scoped fleet change that enables one bundled OpenClaw gateway provider plugin:
 * body `{family: 'openai' | 'xai'}`. The Control API opens one fleet pull request adding only that family to
 * `gateway.bundledProviderPlugins` in the target values file and merges it once checks pass. 200 when merged,
 * 202 while checks are pending. Hub mode, same-origin JSON, pulse-admin role, the admin's own token.
 */
export async function POST(req: Request, { params }: { params: Promise<{ slug: string }> }) {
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
  const r = await saveProviderPlugin(
    { humanToken: access.token },
    typeof slug === 'string' ? slug : '',
    body?.family,
  );
  if (r.ok && !r.data.merged) return NextResponse.json(r.data, { status: 202, headers: NO_STORE });
  return respondModelAuth(r);
}
