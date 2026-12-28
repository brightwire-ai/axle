import { NextResponse } from 'next/server';
import { controlApi } from '@/lib/control-api';
import { controlApiFailure, requireRole } from '../_guard';

export const dynamic = 'force-dynamic';

/** Tenant read model from the Control API (GET /api/tenants/:slug). */
export async function GET() {
  const gate = await requireRole('viewer');
  if ('response' in gate) return gate.response;
  try {
    const tenant = await controlApi().getTenant();
    return NextResponse.json({ tenant });
  } catch (e) {
    return controlApiFailure(e);
  }
}
