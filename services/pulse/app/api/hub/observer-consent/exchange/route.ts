import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { pulseMode } from '@/lib/modules';
import { BODY_LIMITS, isRequestBodyTooLarge, readJsonLimited } from '@/lib/request-body-limit';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const CODE_RE = /^axc_[a-f0-9]{64}$/;

/**
 * One-time consent code exchange on Target Hub Pulse (U7).
 *
 * Intended caller: a signed-in hub admin (`pulse-admin`) on this Hub Pulse.
 * The documented server-to-server exchange remains Control API
 * `POST /api/observer-tokens/consent-exchange`, which requires the hub service
 * token. This Pulse route is the Hub Pulse BFF for that exchange: hub mode
 * only, pulse-admin role required, then the one-time code is forwarded with
 * the cluster-internal Control API service token. The minted `axo_...` token
 * is returned with Cache-Control: no-store.
 */
export async function POST(req: Request) {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const csrf = sameOriginJson(req, getConfig().tenant.publicUrl ?? process.env.AUTH_URL);
  if (csrf) {
    return NextResponse.json({ error: `Forbidden: ${csrf}` }, { status: 403, headers: NO_STORE });
  }
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  let body: { code?: unknown } | null = null;
  try {
    body = (await readJsonLimited(req, BODY_LIMITS.hubMutation)) as { code?: unknown } | null;
  } catch (e) {
    if (isRequestBodyTooLarge(e)) {
      return NextResponse.json(
        { error: 'Request body too large' },
        { status: 413, headers: NO_STORE },
      );
    }
    body = null;
  }
  const code = typeof body?.code === 'string' ? body.code.trim() : '';
  if (!CODE_RE.test(code)) {
    return NextResponse.json(
      { error: 'Invalid consent code.' },
      { status: 400, headers: NO_STORE },
    );
  }
  const baseUrl = getConfig().controlApi.url?.replace(/\/+$/, '');
  const hubToken = process.env.CONTROL_API_TOKEN || '';
  if (!baseUrl || !hubToken) {
    return NextResponse.json(
      { error: 'Hub Control API service auth is not configured.' },
      { status: 503, headers: NO_STORE },
    );
  }
  try {
    const upstream = await fetch(`${baseUrl}/api/observer-tokens/consent-exchange`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: `Bearer ${hubToken}`,
      },
      body: JSON.stringify({ code }),
      cache: 'no-store',
    });
    const json = (await upstream.json().catch(() => null)) as Record<string, unknown> | null;
    if (!upstream.ok) {
      console.error(`observer consent exchange Control API status=${upstream.status}`);
      return NextResponse.json(
        { error: 'Consent exchange failed.' },
        { status: upstream.status, headers: NO_STORE },
      );
    }
    return NextResponse.json(json ?? {}, { status: 200, headers: NO_STORE });
  } catch (e) {
    const detail = e instanceof Error ? e.message : 'consent exchange failed';
    console.error(`observer consent exchange failed: ${detail}`);
    return NextResponse.json(
      { error: 'Could not reach Control API for consent exchange.' },
      { status: 502, headers: NO_STORE },
    );
  }
}
