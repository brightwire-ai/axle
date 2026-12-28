import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { loadFleet } from '@/lib/hub/fleet';
import { hubReadOptions } from '@/lib/hub/human-token';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

/** Fleet page model as JSON; sections the token cannot read carry a notice instead of failing the call. */
export async function GET() {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const gate = await requireRole('viewer');
  if ('response' in gate) return gate.response;
  return NextResponse.json(await loadFleet(await hubReadOptions()), {
    headers: { 'Cache-Control': 'no-store' },
  });
}
