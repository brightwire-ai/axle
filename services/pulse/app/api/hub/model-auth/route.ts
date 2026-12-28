import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { hubCaller } from '@/lib/hub/human-token';
import { loadFleetModelAuth } from '@/lib/hub/model-auth';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

/** Fleet model sign-in rows (MS03), viewer role. The account email is kept for hub admins only. */
export async function GET() {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const gate = await requireRole('viewer');
  if ('response' in gate) return gate.response;
  const caller = await hubCaller();
  const model = await loadFleetModelAuth({
    ...(caller.humanToken ? { humanToken: caller.humanToken } : {}),
    includeEmail: caller.admin,
  });
  return NextResponse.json(model, { headers: { 'Cache-Control': 'no-store' } });
}
