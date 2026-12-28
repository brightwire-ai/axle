import { NextResponse } from 'next/server';
import { getConfig } from '@/lib/config';
import { getHumanAccess } from '@/lib/hub/human-token';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { pulseMode } from '@/lib/modules';
import { requireRole } from '../_guard';

export const dynamic = 'force-dynamic';
const NO_STORE = { 'Cache-Control': 'no-store' };
const LEVELS = new Set(['off', 'config', 'logs', 'handoff']);

function controlApiBase(): { baseUrl: string; slug: string; tenantToken: string } | null {
  const cfg = getConfig();
  const baseUrl = (cfg.controlApi.url || process.env.CONTROL_API_URL || '').replace(/\/+$/, '');
  const slug = cfg.tenant.slug;
  const tenantToken = process.env.CONTROL_API_TOKEN || '';
  if (!baseUrl || !slug) return null;
  return { baseUrl, slug, tenantToken };
}

/** Spoke Pulse GET /api/admin/telemetry-opt-in: read this spoke's Help Improve Axle setting. */
export async function GET() {
  if (pulseMode() !== 'spoke') return new NextResponse(null, { status: 404 });
  const gate = await requireRole('viewer');
  if ('response' in gate) return gate.response;
  const target = controlApiBase();
  if (!target)
    return NextResponse.json(
      { error: 'Control API is not configured.' },
      { status: 503, headers: NO_STORE },
    );
  const access = await getHumanAccess();
  const bearer = access.token || target.tenantToken;
  if (!bearer)
    return NextResponse.json(
      { error: 'Sign in again to view this setting.' },
      { status: 401, headers: NO_STORE },
    );
  const res = await fetch(
    `${target.baseUrl}/api/tenants/${encodeURIComponent(target.slug)}/telemetry-opt-in`,
    {
      headers: { authorization: `Bearer ${bearer}`, accept: 'application/json' },
      cache: 'no-store',
    },
  );
  const json = await res.json().catch(() => ({ error: 'Invalid response from Control API.' }));
  return NextResponse.json(json, { status: res.status, headers: NO_STORE });
}

/** Spoke Pulse PATCH /api/admin/telemetry-opt-in: spoke admin updates this spoke's opt-in level. */
export async function PATCH(req: Request) {
  if (pulseMode() !== 'spoke') return new NextResponse(null, { status: 404 });
  const csrf = sameOriginJson(req, getConfig().tenant.publicUrl ?? process.env.AUTH_URL);
  if (csrf)
    return NextResponse.json({ error: `Forbidden: ${csrf}` }, { status: 403, headers: NO_STORE });
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  const target = controlApiBase();
  if (!target)
    return NextResponse.json(
      { error: 'Control API is not configured.' },
      { status: 503, headers: NO_STORE },
    );
  const body = (await req.json().catch(() => null)) as {
    level?: unknown;
    telemetryOptIn?: unknown;
  } | null;
  const raw =
    typeof (body?.level ?? body?.telemetryOptIn) === 'string'
      ? String(body?.level ?? body?.telemetryOptIn)
          .trim()
          .toLowerCase()
      : '';
  if (!LEVELS.has(raw))
    return NextResponse.json(
      { error: 'level must be off, config, logs, or handoff.' },
      { status: 400, headers: NO_STORE },
    );
  const access = await getHumanAccess();
  if (!access.token)
    return NextResponse.json(
      { error: 'Sign in again to update this setting.' },
      { status: 401, headers: NO_STORE },
    );
  const res = await fetch(
    `${target.baseUrl}/api/tenants/${encodeURIComponent(target.slug)}/telemetry-opt-in`,
    {
      method: 'PATCH',
      headers: {
        authorization: `Bearer ${access.token}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({ level: raw }),
      cache: 'no-store',
    },
  );
  const json = await res.json().catch(() => ({ error: 'Invalid response from Control API.' }));
  return NextResponse.json(json, { status: res.status, headers: NO_STORE });
}
