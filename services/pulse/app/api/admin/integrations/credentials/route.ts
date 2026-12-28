import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { humanAccessFor } from '@/lib/human/token';
import {
  CREDENTIAL_VALUE_MAX_BYTES,
  confirmCredentials,
  previewCredentials,
  type Result,
} from '@/lib/integrations/credential-entry';
import { isFeatureEnabled, pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const SIGN_IN = '/auth/signin?callbackUrl=%2Fadmin';
const RETRY_NOTICE =
  'Your sign-in could not be refreshed just now (the sign-in service did not answer). Nothing was saved; try again in a moment.';
/** Up to six keys of 16 KiB each, JSON-escaped up to 6x, plus small fields. */
const BODY_MAX_BYTES = 6 * CREDENTIAL_VALUE_MAX_BYTES * 6 + 8192;

const err = (status: number, error: string, extra: Record<string, unknown> = {}) =>
  NextResponse.json({ error, ...extra }, { status, headers: NO_STORE });

function respond<T>(r: Result<T>): NextResponse {
  if (r.ok) return NextResponse.json(r.data, { headers: NO_STORE });
  const status = [400, 401, 403, 404, 409, 413, 429, 503].includes(r.status) ? r.status : 502;
  return err(status, r.notice, r.reauth ? { reauth: true, signInPath: SIGN_IN } : {});
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/**
 * Spoke secret entry (Casey, 2026-10-09; Integrations PRD D1). A spoke admin enters this workspace's credentials for
 * one integration server, written write-only through the Control API as that person. Two steps, both POST JSON:
 *   {step: "preview", server, keys?: [KEY]}                     -> per key: what happens and a confirmationId
 *        (`values` is accepted instead of `keys` for the key names only; its values are ignored)
 *   {step: "confirm", server, values: {KEY: value}, confirmationIds: {KEY: cnf_...}}
 *                                                               -> per key: {name, version, createdAt}
 * Spoke mode only (hub: 404, and the middleware 404s /api/admin/* there too), FEATURE_INTEGRATIONS only (as the tab),
 * same-origin JSON only (CSRF), no query string at all (a value can never ride in a URL), POST only, Pulse admin
 * role plus the tenant realm `spoke-admins` group (the only tenant group the Control API maps to a person who may
 * set values). The call carries the person's own token (lib/human/token.ts); the Control API enforces the person,
 * the slug, the declared key, the catalog and the confirmation again. Nothing here logs the body or returns a value.
 */
export async function POST(req: Request) {
  if (pulseMode() === 'hub' || !isFeatureEnabled('integrations'))
    return new NextResponse(null, { status: 404 });
  const cfg = getConfig();
  const csrf = sameOriginJson(req, cfg.tenant.publicUrl ?? process.env.AUTH_URL);
  if (csrf) return err(403, `Forbidden: ${csrf}`);
  if (new URL(req.url).search)
    return err(400, 'Send credentials in the request body, never in the address.');
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  if (!gate.user.roles?.includes('spoke-admin'))
    return err(
      403,
      'Forbidden: entering credentials needs the spoke-admins group in this workspace.',
    );
  const declared = Number(req.headers.get('content-length') ?? '0');
  if (declared > BODY_MAX_BYTES) return err(413, 'The request is too large.');
  const text = await req.text().catch(() => '');
  if (text.length > BODY_MAX_BYTES) return err(413, 'The request is too large.');
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  if (!isObject(body)) return err(400, 'The request was not understood.');
  const server = typeof body.server === 'string' ? body.server : '';
  const access = await humanAccessFor('spoke');
  if (!access.token && access.state === 'retry') return err(503, RETRY_NOTICE);
  const opts = { humanToken: access.token, slug: cfg.tenant.slug };
  if (body.step === 'preview') {
    const keys = Array.isArray(body.keys)
      ? body.keys
      : isObject(body.values)
        ? Object.keys(body.values)
        : [];
    if (!keys.every((k) => typeof k === 'string')) return err(400, 'keys must be key names.');
    return respond(await previewCredentials(opts, server, keys as string[]));
  }
  if (body.step === 'confirm') {
    if (!isObject(body.values)) return err(400, 'values must be an object of KEY: value.');
    return respond(
      await confirmCredentials(
        opts,
        server,
        body.values,
        isObject(body.confirmationIds) ? body.confirmationIds : {},
      ),
    );
  }
  return err(400, 'step must be preview or confirm');
}

/** Only POST: a GET (a link, a prefetch, a form with method=get) is refused and never reaches the Control API. */
export async function GET() {
  return NextResponse.json(
    { error: 'Method not allowed' },
    { status: 405, headers: { ...NO_STORE, Allow: 'POST' } },
  );
}
export const PUT = GET;
export const PATCH = GET;
export const DELETE = GET;
