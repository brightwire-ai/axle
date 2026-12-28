import { NextResponse } from 'next/server';
import { controlApi } from '@/lib/control-api';
import { pulseMode } from '@/lib/modules';
import { csvFileName, csvResponse, spokeRequestsCsv } from '@/lib/shared/csv';
import { controlApiFailure, requireRole } from '../../_guard';

export const dynamic = 'force-dynamic';

/**
 * Spoke Admin Requests CSV export (#2299): same viewer auth guard and Control API read as
 * /api/admin/requests, exporting visible columns only (never request `payload`).
 */
export async function GET() {
  if (pulseMode() === 'hub') return new NextResponse(null, { status: 404 });
  const gate = await requireRole('viewer');
  if ('response' in gate) return gate.response;

  try {
    const requests = await controlApi().listRequests();
    if (!Array.isArray(requests)) {
      return NextResponse.json(
        { error: 'Control API returned an unexpected requests payload' },
        { status: 502, headers: { 'Cache-Control': 'no-store' } },
      );
    }
    return csvResponse(spokeRequestsCsv(requests), csvFileName('requests'));
  } catch (e) {
    const res = controlApiFailure(e);
    res.headers.set('Cache-Control', 'no-store');
    return res;
  }
}
