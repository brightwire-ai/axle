import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import { controlApi } from '@/lib/control-api';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { readMercuryAnswer } from '@/lib/integrations/mercury';
import { probeFailure } from '@/lib/integrations/mercury-failure';
import { isFeatureEnabled, pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * Test Mercury (PULSE-MERCURY-1). Spoke only, pulse-admin, same-origin JSON.
 * Runs mercury_status through the Control API as the tenant. The browser body is ignored.
 * The answer is pass/fail plus a scrubbed detail; no credential field is copied through.
 */
export async function POST(req: Request) {
  if (pulseMode() === 'hub' || !isFeatureEnabled('integrations'))
    return new NextResponse(null, { status: 404 });
  const cfg = getConfig();
  const csrf = sameOriginJson(req, cfg.tenant.publicUrl ?? process.env.AUTH_URL);
  if (csrf)
    return NextResponse.json({ error: `Forbidden: ${csrf}` }, { status: 403, headers: NO_STORE });
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  try {
    const view = readMercuryAnswer(await controlApi().testMercuryIntegration());
    return NextResponse.json(
      {
        pass: view.pass,
        status: view.status,
        detail: view.detail,
        checkedAt: view.checkedAt,
      },
      { headers: NO_STORE },
    );
  } catch (e) {
    return probeFailure(e);
  }
}
