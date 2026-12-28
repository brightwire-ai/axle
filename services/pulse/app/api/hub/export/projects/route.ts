import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { csvFileName, csvResponse, projectsCsv } from '@/lib/hub/csv';
import { hubReadOptions } from '@/lib/hub/human-token';
import { sectionNotice } from '@/lib/hub/notices';
import { loadProjects } from '@/lib/hub/projects';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

/** Fleet projects as CSV (HP18): board metrics only, the Projects page's own read. Viewer role. */
export async function GET() {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const gate = await requireRole('viewer');
  if ('response' in gate) return gate.response;
  const model = await loadProjects(await hubReadOptions());
  if (!model.ok)
    return NextResponse.json(
      { error: sectionNotice('Projects', model.notice).text },
      { status: 502, headers: { 'Cache-Control': 'no-store' } },
    );
  return csvResponse(projectsCsv(model.data), csvFileName('projects'));
}
