import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { controlApi } from '@/lib/control-api';
import { readMercuryAnswer } from '@/lib/integrations/mercury';
import { probeFailure } from '@/lib/integrations/mercury-failure';
import { isFeatureEnabled, pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * Mercury tile status (PULSE-MERCURY-1). Spoke Integrations only. A viewer may read it.
 * The Control API answers with names and states; this route keeps permitted, status, the
 * check time, and a scrubbed detail, and drops every other field.
 */
export async function GET() {
  if (pulseMode() === 'hub' || !isFeatureEnabled('integrations'))
    return new NextResponse(null, { status: 404 });
  const gate = await requireRole('viewer');
  if ('response' in gate) return gate.response;
  try {
    const view = readMercuryAnswer(await controlApi().getMercuryIntegration());
    return NextResponse.json(
      {
        permitted: view.permitted,
        status: view.status,
        checkedAt: view.checkedAt,
        detail: view.detail,
        pass: view.pass,
      },
      { headers: NO_STORE },
    );
  } catch (e) {
    return probeFailure(e);
  }
}
