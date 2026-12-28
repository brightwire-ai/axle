import { NextResponse } from 'next/server';
import { controlApi } from '@/lib/control-api';
import { pulseMode } from '@/lib/modules';
import { controlApiFailure, requireRole } from '../_guard';

export const dynamic = 'force-dynamic';

/** Fixed tenant and metadata projection; never accept a tenant/actor/filter from the browser. */
export async function GET() {
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  if (pulseMode() !== 'spoke') return NextResponse.json({ error: 'Not found' }, { status: 404 });
  try {
    return NextResponse.json(await controlApi().listSpecialistAudit(), {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (e) {
    return controlApiFailure(e);
  }
}
