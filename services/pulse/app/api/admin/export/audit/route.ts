import { type NextRequest, NextResponse } from 'next/server';
import { controlApi } from '@/lib/control-api';
import { pulseMode } from '@/lib/modules';
import { csvFileName, csvResponse, spokeAuditCsv } from '@/lib/shared/csv';
import { controlApiFailure, requireRole } from '../../_guard';

export const dynamic = 'force-dynamic';

/**
 * Spoke Admin Audit CSV export (#2299): same auth guard (pulse-admin only; operator sessions refused) and
 * Control API read as /api/admin/audit, exporting visible columns only (never raw audit `data`).
 */
export async function GET(req: NextRequest) {
  if (pulseMode() === 'hub') return new NextResponse(null, { status: 404 });
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;

  const limitRaw = Number(req.nextUrl.searchParams.get('limit') ?? '50');
  const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(1, Math.floor(limitRaw)), 200) : 50;
  const event = req.nextUrl.searchParams.get('event') ?? undefined;
  try {
    const events = await controlApi().listAudit({
      limit,
      event: event && /^[a-z0-9.-]{1,64}$/.test(event) ? event : undefined,
    });
    if (!Array.isArray(events)) {
      return NextResponse.json(
        { error: 'Control API returned an unexpected audit payload' },
        { status: 502, headers: { 'Cache-Control': 'no-store' } },
      );
    }
    return csvResponse(spokeAuditCsv(events), csvFileName('audit'));
  } catch (e) {
    const res = controlApiFailure(e);
    res.headers.set('Cache-Control', 'no-store');
    return res;
  }
}
