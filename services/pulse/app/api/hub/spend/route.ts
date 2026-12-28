import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { hubReadOptions } from '@/lib/hub/human-token';
import { loadSpend, parseSpendWindow } from '@/lib/hub/spend';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

/** Spend page model as JSON for `?since=24h|7d|30d` (default 24h). */
export async function GET(req: Request) {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const gate = await requireRole('viewer');
  if ('response' in gate) return gate.response;
  const window = parseSpendWindow(new URL(req.url).searchParams.get('since'));
  return NextResponse.json(await loadSpend(window, await hubReadOptions()), {
    headers: { 'Cache-Control': 'no-store' },
  });
}
