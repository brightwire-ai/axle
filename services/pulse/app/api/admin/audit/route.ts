import { type NextRequest, NextResponse } from 'next/server';
import { controlApi } from '@/lib/control-api';
import { controlApiFailure, requireRole } from '../_guard';

export const dynamic = 'force-dynamic';

/** Tenant audit stream (GET /api/tenants/:slug/audit). Admins only: it names actors. */
export async function GET(req: NextRequest) {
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
    return NextResponse.json({ events });
  } catch (e) {
    return controlApiFailure(e);
  }
}
