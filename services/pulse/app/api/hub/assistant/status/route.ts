import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { loadHubAssistant } from '@/lib/hub/assistant';
import { getHumanAccess } from '@/lib/hub/human-token';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * Hub Admin Assistant status summary (HAA phase 4d): hub mode only, pulse-admin role only.
 * Reads responder availability, active/recent turn metadata, and subscription health using
 * the signed-in admin's hub-realm token on the server. Never returns tokens or prompt text.
 */
export async function GET() {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  const access = await getHumanAccess();
  if (!access.token && access.state === 'retry') {
    return NextResponse.json(
      { error: 'Your hub sign-in could not be refreshed just now. Try again in a moment.' },
      { status: 503, headers: NO_STORE },
    );
  }
  const model = await loadHubAssistant({
    humanToken: access.token,
    includeEmail: true,
  });
  return NextResponse.json(model, { headers: NO_STORE });
}
