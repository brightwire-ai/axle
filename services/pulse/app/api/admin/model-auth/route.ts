import { NextResponse } from 'next/server';
import { isAdmin } from '@/lib/auth-types';
import { ControlApiError, controlApi } from '@/lib/control-api';
import { spokeTile } from '@/lib/model-auth';
import { pulseMode } from '@/lib/modules';
import { controlApiFailure, requireRole } from '../_guard';

export const dynamic = 'force-dynamic';

/**
 * Admin -> Status "Model subscriptions" tile (MS04, MS04b): GET /api/tenants/:slug/model-auth with the tenant token,
 * mapped to per-provider lines. Viewers: state text only (no account email, no agent ids, no tokens). The spoke's
 * pulse-admins also get the signed-in account email (the tenant's own account), the not-connected providers and
 * `canManage` (spoke mode only; hub Pulse manages sign-ins on /models). `tile: null` hides the tile (a Control API
 * without the route).
 */
export async function GET() {
  const gate = await requireRole('viewer');
  if ('response' in gate) return gate.response;
  try {
    const status = await controlApi().getModelAuth();
    const admin = isAdmin(gate.user) && pulseMode() !== 'hub';
    return NextResponse.json(
      { tile: spokeTile(status, Date.now(), { admin }) },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (e) {
    if (e instanceof ControlApiError && e.status === 404)
      return NextResponse.json({ tile: null }, { headers: { 'Cache-Control': 'no-store' } });
    return controlApiFailure(e);
  }
}
