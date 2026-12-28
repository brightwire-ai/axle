import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { hubReadOptions } from '@/lib/hub/human-token';
import { loadQueue } from '@/lib/hub/queue';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

/** Queue page model as JSON (reads as the signed-in hub admin when Pulse holds their token; decisions are POST .../requests/:id/decision). */
export async function GET() {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const gate = await requireRole('viewer');
  if ('response' in gate) return gate.response;
  return NextResponse.json(await loadQueue(await hubReadOptions()), {
    headers: { 'Cache-Control': 'no-store' },
  });
}
