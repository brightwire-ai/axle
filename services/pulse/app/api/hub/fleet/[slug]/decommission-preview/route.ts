import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { HUMAN_REQUIRED, SLUG_RE } from '@/lib/hub/control-api';
import { loadDecommissionPreview } from '@/lib/hub/decommission-preview';
import { getHumanAccess } from '@/lib/hub/human-token';
import { isSpokeDecommissionPreviewEnabled, pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

/** Read-only decommission preview JSON. Hub mode, admin role, feature flag. Never writes. */
export async function GET(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  if (pulseMode() !== 'hub' || !isSpokeDecommissionPreviewEnabled())
    return new NextResponse(null, { status: 404 });
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  const { slug } = await params;
  if (typeof slug !== 'string' || !SLUG_RE.test(slug))
    return NextResponse.json({ error: 'unknown spoke' }, { status: 404, headers: NO_STORE });
  const access = await getHumanAccess();
  if (!access.token) {
    return NextResponse.json(
      { error: HUMAN_REQUIRED, reauth: true },
      { status: 401, headers: NO_STORE },
    );
  }
  const url = new URL(request.url);
  const result = await loadDecommissionPreview(
    slug,
    { humanToken: access.token },
    {
      destinationHub: url.searchParams.get('destinationHub') ?? undefined,
      backupScope: url.searchParams.get('backupScope') ?? undefined,
      retentionDays: url.searchParams.get('retentionDays') ?? undefined,
    },
  );
  if (!result.ok)
    return NextResponse.json(
      { error: result.notice },
      { status: result.status || 502, headers: NO_STORE },
    );
  return NextResponse.json(result.data, { headers: NO_STORE });
}
