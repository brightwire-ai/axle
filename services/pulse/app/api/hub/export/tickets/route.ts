import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import type { ControlApiRequest } from '@/lib/control-api-types';
import { hubClient } from '@/lib/hub/control-api';
import { csvFileName, csvResponse, ticketsCsv } from '@/lib/hub/csv';
import { hubReadOptions } from '@/lib/hub/human-token';
import { sectionNotice } from '@/lib/hub/notices';
import { TICKETS_READ, ticketRows } from '@/lib/hub/queue';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

/**
 * Queue tickets as CSV (HP18): the Tickets tab's read (`support` requests, newest 500) through ticketRows, so only
 * id, tenant, category, severity, status and age leave Pulse; never the summary or evidence. Viewer role.
 */
export async function GET() {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const gate = await requireRole('viewer');
  if ('response' in gate) return gate.response;
  const read = await hubClient(await hubReadOptions()).read<ControlApiRequest[]>(TICKETS_READ, {
    scope: 'requests:read',
  });
  if (!read.ok)
    return NextResponse.json(
      { error: sectionNotice('Tickets', read.notice).text },
      { status: 502, headers: { 'Cache-Control': 'no-store' } },
    );
  return csvResponse(
    ticketsCsv(ticketRows(Array.isArray(read.data) ? read.data : []).rows),
    csvFileName('tickets'),
  );
}
