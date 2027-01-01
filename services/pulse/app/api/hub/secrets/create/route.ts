import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import { getHumanAccess } from '@/lib/hub/human-token';
import { sameOriginJson } from '@/lib/hub/same-origin';
import {
  createHubSecret,
  SECRET_ENTRY_MAX_BYTES,
  type SecretEntryResult,
} from '@/lib/hub/secret-entry';
import { pulseMode } from '@/lib/modules';
import { isRequestBodyTooLarge, readRequestTextLimited } from '@/lib/request-body-limit';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const RETRY_NOTICE =
  'Your hub sign-in could not be refreshed just now (the sign-in service did not answer). Nothing was saved; try again in a moment.';
const BODY_MAX_BYTES = SECRET_ENTRY_MAX_BYTES * 6 + 4096;

function respond<T>(r: SecretEntryResult<T>): NextResponse {
  if (r.ok) return NextResponse.json(r.data, { status: 201, headers: NO_STORE });
  const status = [400, 401, 403, 404, 409, 413, 429].includes(r.status) ? r.status : 502;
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
 * Create a new secret + version 1 atomically from Hub Pulse `/admin/secrets` (#2303).
 * Hub mode only, same-origin JSON only, Pulse admin role only, no query string, Cache-Control: no-store.
 */
export async function POST(req: Request) {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const csrf = sameOriginJson(req, getConfig().tenant.publicUrl ?? process.env.AUTH_URL);
  if (csrf)
    return NextResponse.json({ error: `Forbidden: ${csrf}` }, { status: 403, headers: NO_STORE });
  if (new URL(req.url).search)
    return NextResponse.json(
      { error: 'Send the secret in the request body, never in the address.' },
      { status: 400, headers: NO_STORE },
    );
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  const declared = Number(req.headers.get('content-length') ?? '0');
  if (declared > BODY_MAX_BYTES)
    return NextResponse.json(
      { error: 'The value is larger than 16 KiB.' },
      { status: 413, headers: NO_STORE },
    );
  let text = '';
  try {
    text = await readRequestTextLimited(req, BODY_MAX_BYTES);
  } catch (e) {
    if (isRequestBodyTooLarge(e))
      return NextResponse.json(
        { error: 'Request body too large' },
        { status: 413, headers: NO_STORE },
      );
    text = '';
  }
  if (text.length > BODY_MAX_BYTES)
    return NextResponse.json(
      { error: 'The value is larger than 16 KiB.' },
      { status: 413, headers: NO_STORE },
    );
  let body: Record<string, unknown> | null = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body))
    return NextResponse.json(
      { error: 'The request was not understood.' },
      { status: 400, headers: NO_STORE },
    );
  const access = await getHumanAccess();
  if (!access.token && access.state === 'retry')
    return NextResponse.json({ error: RETRY_NOTICE }, { status: 503, headers: NO_STORE });
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const generate = body.generate === true;
  const value = typeof body.value === 'string' ? body.value : undefined;
  const encoding = typeof body.encoding === 'string' ? body.encoding : undefined;
  const bytes = typeof body.bytes === 'number' ? body.bytes : undefined;
  const note = typeof body.note === 'string' ? body.note : '';
  return respond(
    await createHubSecret(
      { humanToken: access.token },
      { name, value, generate, bytes, encoding, note },
    ),
  );
}

export async function GET() {
  return NextResponse.json(
    { error: 'Method not allowed' },
    { status: 405, headers: { ...NO_STORE, Allow: 'POST' } },
  );
}
