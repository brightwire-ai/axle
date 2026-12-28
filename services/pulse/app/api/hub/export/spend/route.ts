import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { csvFileName, csvResponse, parseSpendTable, spendCsv } from '@/lib/hub/csv';
import { hubReadOptions } from '@/lib/hub/human-token';
import { sectionNotice } from '@/lib/hub/notices';
import { loadSpend, parseSpendWindow } from '@/lib/hub/spend';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

/** Spend as CSV (HP18): `?window=24h|7d|30d&table=tenants|models|keys|personas|users`, the Spend page's own read. Viewer role. */
export async function GET(req: Request) {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const gate = await requireRole('viewer');
  if ('response' in gate) return gate.response;
  const q = new URL(req.url).searchParams;
  const table = parseSpendTable(q.get('table'));
  if (!table)
    return NextResponse.json(
      { error: 'table must be tenants, models, keys, personas or users' },
      { status: 400, headers: { 'Cache-Control': 'no-store' } },
    );
  const window = parseSpendWindow(q.get('window'));
  const model = await loadSpend(window, await hubReadOptions());
  if (!model.spend.ok)
    return NextResponse.json(
      { error: sectionNotice('Spend', model.spend.notice).text },
      { status: 502, headers: { 'Cache-Control': 'no-store' } },
    );
  return csvResponse(
    spendCsv(model.spend.data, window, table),
    csvFileName(`spend-${window}-${table}`),
  );
}
