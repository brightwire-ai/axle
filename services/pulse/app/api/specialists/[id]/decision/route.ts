import { NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { hasRole, type PulseUser } from '@/lib/auth-types';
import { getConfig } from '@/lib/config';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { humanAccessFor } from '@/lib/human/token';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

/** Spoke admin approves or rejects a specialist proposal, as that person. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (pulseMode() !== 'spoke') return new NextResponse(null, { status: 404, headers: NO_STORE });
  const csrf = sameOriginJson(req, getConfig().tenant.publicUrl ?? process.env.AUTH_URL);
  if (csrf)
    return NextResponse.json({ error: `Forbidden: ${csrf}` }, { status: 403, headers: NO_STORE });
  const user = (await auth())?.user as PulseUser | undefined;
  if (!user)
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: NO_STORE });
  if (!hasRole(user, 'spoke-admin'))
    return NextResponse.json(
      { error: 'A spoke admin approves this proposal.' },
      { status: 403, headers: NO_STORE },
    );
  const { id } = await params;
  if (!/^[a-z][a-z0-9-]{0,30}$/.test(id))
    return NextResponse.json({ error: 'Unknown specialist.' }, { status: 404, headers: NO_STORE });
  const body = (await req.json().catch(() => null)) as { decision?: unknown } | null;
  if (body?.decision !== 'approve' && body?.decision !== 'reject') {
    return NextResponse.json(
      { error: 'decision must be approve or reject' },
      { status: 400, headers: NO_STORE },
    );
  }
  const access = await humanAccessFor('spoke');
  if (!access.token)
    return NextResponse.json(
      { error: 'Sign in again to approve this proposal.' },
      { status: 401, headers: NO_STORE },
    );
  const cfg = getConfig();
  const url = `${cfg.controlApi.url.replace(/\/+$/, '')}/api/tenants/${encodeURIComponent(cfg.tenant.slug)}/specialists/${encodeURIComponent(id)}/decision`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${access.token}`,
      accept: 'application/json',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ decision: body.decision }),
    cache: 'no-store',
  }).catch(() => null);
  if (!res)
    return NextResponse.json(
      { error: 'The Control API did not answer.' },
      { status: 502, headers: NO_STORE },
    );
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    const error =
      parsed &&
      typeof parsed === 'object' &&
      'error' in parsed &&
      typeof (parsed as { error: unknown }).error === 'string'
        ? (parsed as { error: string }).error.slice(0, 300)
        : `The Control API returned ${res.status}.`;
    return NextResponse.json({ error }, { status: res.status, headers: NO_STORE });
  }
  return NextResponse.json(parsed ?? { ok: true }, { headers: NO_STORE });
}
