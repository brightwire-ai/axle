import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { loadCloudCost, parseCloudCostWindow } from '@/lib/hub/cloud-cost';
import { cloudCostCsv, csvFileName, csvResponse, parseCloudCostTable } from '@/lib/hub/csv';
import { hubReadOptions } from '@/lib/hub/human-token';
import { sectionNotice } from '@/lib/hub/notices';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

/** Cloud Spend CSV export: `?window=7d|30d|90d|mtd&table=daily|services|namespaces|skus|other`. Viewer role. */
export async function GET(req: Request) {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const gate = await requireRole('viewer');
  if ('response' in gate) return gate.response;
  const q = new URL(req.url).searchParams;
  const table = parseCloudCostTable(q.get('table'));
  if (!table)
    return NextResponse.json(
      { error: 'table must be daily, services, namespaces, skus or other' },
      { status: 400, headers: { 'Cache-Control': 'no-store' } },
    );
  const window = parseCloudCostWindow(q.get('window'));
  const model = await loadCloudCost(window, await hubReadOptions());
  if (!model.report.ok)
    return NextResponse.json(
      { error: sectionNotice('Cloud spend', model.report.notice).text },
      { status: 502, headers: { 'Cache-Control': 'no-store' } },
    );
  return csvResponse(
    cloudCostCsv(model.report.data, window, table),
    csvFileName(`cloud-spend-${model.report.data.provider}-${window}-${table}`),
  );
}
