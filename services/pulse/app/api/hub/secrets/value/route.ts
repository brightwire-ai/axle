import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import { getHumanAccess } from '@/lib/hub/human-token';
import { sameOriginJson } from '@/lib/hub/same-origin';
import {
  confirmSecretEntry,
  previewSecretEntry,
  SECRET_ENTRY_MAX_BYTES,
  type SecretEntryResult,
} from '@/lib/hub/secret-entry';
import { pulseMode } from '@/lib/modules';
import { isRequestBodyTooLarge, readRequestTextLimited } from '@/lib/request-body-limit';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const RETRY_NOTICE =
  'Your hub sign-in could not be refreshed just now (the sign-in service did not answer). Nothing was saved; try again in a moment.';
/** The JSON body: the value (at most 16 KiB, JSON-escaped up to 6x for control characters) plus small fields. */
const BODY_MAX_BYTES = SECRET_ENTRY_MAX_BYTES * 6 + 4096;

function respond<T>(r: SecretEntryResult<T>): NextResponse {
  if (r.ok) return NextResponse.json(r.data, { headers: NO_STORE });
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
 * Secret entry as the signed-in hub admin (Casey, 2026-10-09). Two steps, both POST JSON:
 *   {step: "preview", name}                                    -> what happens, the audit event, a confirmationId
 *   {step: "confirm", name, confirmationId, value, note?}      -> accepts the confirmation, sends the value once,
 *                                                                returns {name, version, createdAt}
 * Hub mode only, same-origin JSON only (CSRF), Pulse admin role only, no query string at all (the value can never
 * ride in a URL). The Control API call carries the admin's own token; the Control API enforces the person, the scope,
 * the name rules and the confirmation again. Nothing here logs the body or returns the value.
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
  let body: {
    step?: unknown;
    name?: unknown;
    confirmationId?: unknown;
    value?: unknown;
    note?: unknown;
  } | null = null;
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
  const name = typeof body.name === 'string' ? body.name : '';
  const access = await getHumanAccess();
  if (!access.token && access.state === 'retry')
    return NextResponse.json({ error: RETRY_NOTICE }, { status: 503, headers: NO_STORE });
  const opts = { humanToken: access.token };
  if (body.step === 'preview') return respond(await previewSecretEntry(opts, name));
  if (body.step === 'confirm') {
    const value = typeof body.value === 'string' ? body.value : '';
    const note = typeof body.note === 'string' ? body.note : '';
    return respond(
      await confirmSecretEntry(
        opts,
        name,
        typeof body.confirmationId === 'string' ? body.confirmationId : '',
        value,
        note,
      ),
    );
  }
  return NextResponse.json(
    { error: 'step must be preview or confirm' },
    { status: 400, headers: NO_STORE },
  );
}

/** Only POST: a GET (or a link, a prefetch, a form with method=get) is refused and never reaches the Control API. */
export async function GET() {
  return NextResponse.json(
    { error: 'Method not allowed' },
    { status: 405, headers: { ...NO_STORE, Allow: 'POST' } },
  );
}
