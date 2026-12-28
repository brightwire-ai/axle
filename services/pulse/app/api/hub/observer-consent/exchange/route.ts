import { NextResponse } from 'next/server';
import { getConfig } from '@/lib/config';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const CODE_RE = /^axc_[a-f0-9]{64}$/;

/**
 * Server-to-server one-time consent code exchange endpoint on Target Hub Pulse (U7).
 * Secured by the 256-bit single-use 60-second code minted in /api/hub/observer-consent/approve.
 * Forwards to cluster-internal Control API POST /api/observer-tokens/consent-exchange and returns
 * the freshly minted `axo_...` token directly to the Consumer Control API with Cache-Control: no-store.
 */
export async function POST(req: Request) {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const body = (await req.json().catch(() => null)) as { code?: unknown } | null;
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
      return NextResponse.json(
        { error: String(json?.error ?? `Control API returned HTTP ${upstream.status}`) },
        { status: upstream.status, headers: NO_STORE },
      );
    }
    return NextResponse.json(json ?? {}, { status: 200, headers: NO_STORE });
  } catch {
    return NextResponse.json(
      { error: 'Could not reach Control API for consent exchange.' },
      { status: 502, headers: NO_STORE },
    );
  }
}
