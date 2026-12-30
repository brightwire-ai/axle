import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { loadApprovals } from '@/lib/hub/approvals';
import { getHumanAccess } from '@/lib/hub/human-token';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';
const NO_STORE = { 'Cache-Control': 'no-store' };

export async function GET() {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  const access = await getHumanAccess();
  if (!access.token && access.state === 'retry') {
    return NextResponse.json(
      { error: 'Your hub sign-in could not be refreshed just now.' },
      { status: 503, headers: NO_STORE },
    );
  }
  const model = await loadApprovals({ humanToken: access.token });
  return NextResponse.json(model, { headers: NO_STORE });
}
