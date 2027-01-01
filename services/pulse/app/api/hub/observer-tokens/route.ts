import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import { getHumanAccess } from '@/lib/hub/human-token';
import { listObserverTokens, mintObserverToken } from '@/lib/hub/observer-tokens';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { pulseMode } from '@/lib/modules';
import { readHubMutationJson } from '@/lib/request-body-limit';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const RETRY_NOTICE = 'Your hub sign-in could not be refreshed right now. Try again shortly.';

/**
 * List and mint read-only observer MCP tokens (`axo_...`) for Hub Pulse Admin -> Integrations.
 * Hub mode only (spoke mode returns 404), `pulse-admin` role, same-origin JSON on POST,
 * and strictly the signed-in hub admin's own token.
 */
export async function GET() {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  const access = await getHumanAccess();
  if (!access.token && access.state === 'retry') {
    return NextResponse.json({ error: RETRY_NOTICE }, { status: 503, headers: NO_STORE });
  }
  const r = await listObserverTokens({ humanToken: access.token });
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
  return NextResponse.json(
    {
      enabled: r.enabled,
      handoffEnabled: r.handoffEnabled,
      deploymentTier: r.deploymentTier,
      testbedVerifyEnabled: r.testbedVerifyEnabled,
      allowWorkflowDispatch: r.allowWorkflowDispatch,
      allowRepoWrites: r.allowRepoWrites,
      tokens: r.tokens,
    },
    { headers: NO_STORE },
  );
}

export async function POST(req: Request) {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const csrf = sameOriginJson(req, getConfig().tenant.publicUrl ?? process.env.AUTH_URL);
  if (csrf) {
    return NextResponse.json({ error: `Forbidden: ${csrf}` }, { status: 403, headers: NO_STORE });
  }
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  const parsedBody = await readHubMutationJson(req);
  if (!parsedBody.ok && parsedBody.status === 413)
    return NextResponse.json({ error: 'Request body too large' }, { status: 413 });
  const body = (parsedBody.ok ? parsedBody.value : null) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400, headers: NO_STORE });
  }
  const access = await getHumanAccess();
  if (!access.token && access.state === 'retry') {
    return NextResponse.json({ error: RETRY_NOTICE }, { status: 503, headers: NO_STORE });
  }
  const r = await mintObserverToken(
    { humanToken: access.token },
    {
      label: body.label,
      expiresInDays: body.expiresInDays,
      scopes: body.scopes,
    },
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
  return NextResponse.json(r.data, { status: 201, headers: NO_STORE });
}
