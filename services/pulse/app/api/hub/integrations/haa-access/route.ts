import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { hubSlug } from '@/lib/hub/admin';
import { hubClient } from '@/lib/hub/control-api';
import { getHumanAccess } from '@/lib/hub/human-token';
import { readHaaAccessAnswer } from '@/lib/integrations/haa-access';
import { isFeatureEnabled, pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * Hub Admin Assistant access template, live diff, and Cloud Shell script (#2199).
 * Hub mode reads GET /api/tenants/:slug/integrations/haa-access as the signed-in hub admin.
 */
export async function GET() {
  if (pulseMode() !== 'hub' || !isFeatureEnabled('integrations'))
    return new NextResponse(null, { status: 404 });
  const gate = await requireRole('viewer');
  if ('response' in gate) return gate.response;
  const access = await getHumanAccess();
  const slug = hubSlug();
  if (!/^[a-z][a-z0-9-]{0,40}$/.test(slug)) return new NextResponse(null, { status: 404 });

  const path = `/api/tenants/${slug}/integrations/haa-access`;
  const read = await hubClient({ humanToken: access.token, timeoutMs: 30_000 }).read<unknown>(path);
  if (!read.ok) {
    const status = read.status >= 400 && read.status < 600 ? read.status : 502;
    return NextResponse.json(
      { error: 'haa_access', message: read.notice },
      { status, headers: NO_STORE },
    );
  }
  const card = readHaaAccessAnswer(read.data);
  if (!card) {
    return NextResponse.json(
      {
        error: 'bad_response',
        message: 'The hub returned an invalid Hub Admin Assistant access response.',
      },
      { status: 502, headers: NO_STORE },
    );
  }
  return NextResponse.json({ access: card }, { headers: NO_STORE });
}
