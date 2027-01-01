import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import { getHumanAccess } from '@/lib/hub/human-token';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { revealHubSecret, type SecretEntryResult } from '@/lib/hub/secret-entry';
import { pulseMode } from '@/lib/modules';
import { readHubMutationJson } from '@/lib/request-body-limit';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store', Pragma: 'no-cache' };
const RETRY_NOTICE =
  'Your hub sign-in could not be refreshed just now (the sign-in service did not answer). Try again in a moment.';

function respond<T>(r: SecretEntryResult<T>): NextResponse {
  if (r.ok) return NextResponse.json(r.data, { headers: NO_STORE });
  const status = [400, 401, 403, 404, 429].includes(r.status) ? r.status : 502;
  return NextResponse.json(
    {
      error: r.notice,
      ...(r.reauth
        ? { reauth: true, signInPath: '/auth/signin?callbackUrl=%2Fadmin%2Fsecrets' }
        : {}),
    },
    { status, headers: NO_STORE },
  );
}

/**
 * Audited on-demand secret reveal/copy for Hub Pulse `/admin/secrets` (#2303).
 * Hub mode only, same-origin JSON only, Pulse admin role only, no query string, Cache-Control: no-store.
 */
export async function POST(req: Request) {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const csrf = sameOriginJson(req, getConfig().tenant.publicUrl ?? process.env.AUTH_URL);
  if (csrf)
    return NextResponse.json({ error: `Forbidden: ${csrf}` }, { status: 403, headers: NO_STORE });
  if (new URL(req.url).search)
    return NextResponse.json(
      { error: 'Send the secret name in the request body, never in the address.' },
      { status: 400, headers: NO_STORE },
    );
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  let body: { name?: unknown; mode?: unknown } | null = null;
  {
    const parsedBody = await readHubMutationJson(req);
    if (!parsedBody.ok && parsedBody.status === 413)
      return NextResponse.json({ error: 'Request body too large' }, { status: 413 });
    body = parsedBody.ok ? (parsedBody.value as { name?: unknown; mode?: unknown }) : null;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body))
    return NextResponse.json(
      { error: 'The request was not understood.' },
      { status: 400, headers: NO_STORE },
    );
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const mode = body.mode === 'copy' ? 'copy' : 'view';
  const access = await getHumanAccess();
  if (!access.token && access.state === 'retry')
    return NextResponse.json({ error: RETRY_NOTICE }, { status: 503, headers: NO_STORE });
  return respond(await revealHubSecret({ humanToken: access.token }, name, mode));
}

export async function GET() {
  return NextResponse.json(
    { error: 'Method not allowed' },
    { status: 405, headers: { ...NO_STORE, Allow: 'POST' } },
  );
}
