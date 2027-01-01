import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import { hubClient, hubWrite, SLUG_RE } from '@/lib/hub/control-api';
import { getHumanAccess } from '@/lib/hub/human-token';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { pulseMode } from '@/lib/modules';
import { readHubMutationJson } from '@/lib/request-body-limit';

export const dynamic = 'force-dynamic';
const NO_STORE = { 'Cache-Control': 'no-store' };
const LEVELS = new Set(['off', 'config', 'logs', 'handoff']);

/** Hub Pulse GET /api/hub/tenants/[slug]/telemetry-opt-in: read a spoke's opt-in state. */
export async function GET(_req: Request, context: { params: Promise<{ slug: string }> }) {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  const { slug } = await context.params;
  if (!SLUG_RE.test(slug))
    return NextResponse.json({ error: 'Invalid tenant slug.' }, { status: 400, headers: NO_STORE });
  const access = await getHumanAccess();
  if (!access.token)
    return NextResponse.json(
      { error: 'Sign in again to view this setting.' },
      { status: 401, headers: NO_STORE },
    );
  const r = await hubClient({ humanToken: access.token, token: '' }).read(
    `/api/tenants/${encodeURIComponent(slug)}/telemetry-opt-in`,
  );
  if (!r.ok)
    return NextResponse.json({ error: r.notice }, { status: r.status || 502, headers: NO_STORE });
  return NextResponse.json(r.data, { headers: NO_STORE });
}

/** Hub Pulse PATCH /api/hub/tenants/[slug]/telemetry-opt-in: hub admin updates a spoke's opt-in level. */
export async function PATCH(req: Request, context: { params: Promise<{ slug: string }> }) {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const csrf = sameOriginJson(req, getConfig().tenant.publicUrl ?? process.env.AUTH_URL);
  if (csrf)
    return NextResponse.json({ error: `Forbidden: ${csrf}` }, { status: 403, headers: NO_STORE });
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  const { slug } = await context.params;
  if (!SLUG_RE.test(slug))
    return NextResponse.json({ error: 'Invalid tenant slug.' }, { status: 400, headers: NO_STORE });
  const parsedBody = await readHubMutationJson(req);
  if (!parsedBody.ok && parsedBody.status === 413)
    return NextResponse.json({ error: 'Request body too large' }, { status: 413 });
  const body = (parsedBody.ok ? parsedBody.value : null) as {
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
  const r = await hubWrite(
    { humanToken: access.token, method: 'PATCH' },
    `/api/tenants/${encodeURIComponent(slug)}/telemetry-opt-in`,
    { level: raw },
  );
  if (!r.ok)
    return NextResponse.json({ error: r.notice }, { status: r.status || 502, headers: NO_STORE });
  return NextResponse.json(r.data, { headers: NO_STORE });
}
