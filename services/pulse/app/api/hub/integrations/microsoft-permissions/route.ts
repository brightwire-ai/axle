import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { hubSlug } from '@/lib/hub/admin';
import { hubClient } from '@/lib/hub/control-api';
import { getHumanAccess } from '@/lib/hub/human-token';
import { readMicrosoftPermissionsAnswer } from '@/lib/integrations/microsoft-permissions';
import { isFeatureEnabled, pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * Hub Microsoft Graph permissions status + copy-paste Cloud Shell script (#1644, #1716).
 * Hub mode 404s /api/admin/*, so HubPulse Admin > Integrations reads through /api/hub
 * as the signed-in hub admin (GET /api/tenants/:slug/integrations/microsoft-permissions).
 */
export async function GET() {
  if (pulseMode() !== 'hub' || !isFeatureEnabled('integrations'))
    return new NextResponse(null, { status: 404 });
  const gate = await requireRole('viewer');
  if ('response' in gate) return gate.response;
  const access = await getHumanAccess();
  const slug = hubSlug();
  if (!/^[a-z][a-z0-9-]{0,40}$/.test(slug)) return new NextResponse(null, { status: 404 });

  const path = `/api/tenants/${slug}/integrations/microsoft-permissions`;
  const read = await hubClient({ humanToken: access.token, timeoutMs: 30_000 }).read<unknown>(path);
  if (!read.ok) {
    const status = read.status >= 400 && read.status < 600 ? read.status : 502;
    return NextResponse.json(
      { error: 'hub_permissions', message: read.notice },
      { status, headers: NO_STORE },
    );
  }
  const permissions = readMicrosoftPermissionsAnswer(read.data);
  if (!permissions) {
    return NextResponse.json(
      {
        error: 'bad_response',
        message: 'The hub returned an invalid Microsoft permissions response.',
      },
      { status: 502, headers: NO_STORE },
    );
  }
  return NextResponse.json({ permissions }, { headers: NO_STORE });
}
