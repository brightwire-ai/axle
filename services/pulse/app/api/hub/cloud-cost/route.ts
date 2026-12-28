import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { loadCloudCost, parseCloudCostWindow } from '@/lib/hub/cloud-cost';
import { hubReadOptions } from '@/lib/hub/human-token';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

/** Hub Cloud Spend JSON proxy (`GET /api/hub/cloud-cost?since=7d|30d|90d|mtd`). Viewer role. */
export async function GET(req: Request) {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const gate = await requireRole('viewer');
  if ('response' in gate) return gate.response;
  const q = new URL(req.url).searchParams;
  const window = parseCloudCostWindow(q.get('since') ?? q.get('window'));
  return NextResponse.json(await loadCloudCost(window, await hubReadOptions()), {
    headers: { 'Cache-Control': 'no-store' },
  });
}
