import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { hubReadOptions } from '@/lib/hub/human-token';
import { loadProjects } from '@/lib/hub/projects';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

/** Fleet projects model as JSON: board metrics only, never card titles. */
export async function GET() {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const gate = await requireRole('viewer');
  if ('response' in gate) return gate.response;
  return NextResponse.json(await loadProjects(await hubReadOptions()), {
    headers: { 'Cache-Control': 'no-store' },
  });
}
