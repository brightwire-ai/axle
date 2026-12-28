import { NextResponse } from 'next/server';
import { ControlApiError, controlApi } from '@/lib/control-api';
import { readMicrosoftPermissionsAnswer } from '@/lib/integrations/microsoft-permissions';
import { isFeatureEnabled } from '@/lib/modules';
import { controlApiFailure, requireRole } from '../../_guard';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * Spoke Microsoft Graph permissions status + copy-paste Cloud Shell script (#1644, #1716).
 * Read-only: never grants consent or returns credentials.
 */
export async function GET() {
  if (!isFeatureEnabled('integrations')) return new NextResponse(null, { status: 404 });
  const gate = await requireRole('viewer');
  if ('response' in gate) return gate.response;

  try {
    const raw = await controlApi().getMicrosoftPermissions();
    const permissions = readMicrosoftPermissionsAnswer(raw);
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
  } catch (e) {
    if (e instanceof ControlApiError && e.status === 503) {
      return NextResponse.json(
        {
          error: 'hub_not_configured',
          message: 'Microsoft permissions status is not configured on this hub yet.',
        },
        { status: 503, headers: NO_STORE },
      );
    }
    return controlApiFailure(e);
  }
}
