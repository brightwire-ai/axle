import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import { SLUG_RE } from '@/lib/hub/control-api';
import { getHumanAccess } from '@/lib/hub/human-token';
import {
  buildModelAuthDirective,
  MODEL_AUTH_RETRY_NOTICE,
  respondModelAuth,
  startModelAuthDirective,
} from '@/lib/hub/model-auth-http';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { pulseMode } from '@/lib/modules';
import { readHubMutationJson } from '@/lib/request-body-limit';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * Start a model sign-in, sign-out or status refresh on one tenant (MS03) as the signed-in hub admin. Body
 * `{type, agentId?, provider?, profileIds?}`; only the three model-auth directive types are accepted (400 otherwise,
 * before any Control API call), and Pulse builds the params and the reason itself. Logout may set `profileIds` and
 * `agentId: "*"`. Hub mode, same-origin JSON, pulse-admin role,
 * the admin's own token (no service-token fallback); the Control API checks the principal and type again.
 */
export async function POST(req: Request, { params }: { params: Promise<{ slug: string }> }) {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const csrf = sameOriginJson(req, getConfig().tenant.publicUrl ?? process.env.AUTH_URL);
  if (csrf)
    return NextResponse.json({ error: `Forbidden: ${csrf}` }, { status: 403, headers: NO_STORE });
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  const { slug } = await params;
  if (typeof slug !== 'string' || !SLUG_RE.test(slug))
    return NextResponse.json({ error: 'Unknown tenant.' }, { status: 404, headers: NO_STORE });
  const parsedBody = await readHubMutationJson(req);
  if (!parsedBody.ok && parsedBody.status === 413)
    return NextResponse.json({ error: 'Request body too large' }, { status: 413 });
  const body = (parsedBody.ok ? parsedBody.value : null) as Record<string, unknown> | null;
  const build = buildModelAuthDirective(body);
  if (!build.ok)
    return NextResponse.json({ error: build.error }, { status: 400, headers: NO_STORE });
  const access = await getHumanAccess();
  if (!access.token && access.state === 'retry')
    return NextResponse.json(
      { error: MODEL_AUTH_RETRY_NOTICE },
      { status: 503, headers: NO_STORE },
    );
  return respondModelAuth(
    await startModelAuthDirective({ humanToken: access.token }, slug, build, gate.user.email),
  );
}
