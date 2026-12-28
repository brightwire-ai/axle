import { type NextRequest, NextResponse } from 'next/server';
import { ControlApiClient, PENDING_ACTIONS, type PendingAction } from '@/lib/control-api';
import { requireRole } from '../../_guard';

export const dynamic = 'force-dynamic';

/**
 * Former in-cluster admin actions (model change, secrets, restart, integration
 * enablement). None of them writes anything from Pulse any more; until the
 * Control API exposes a tenant route for each, this answers with a clear
 * "coming via the Control API" message (HTTP 501).
 */
export async function POST(_req: NextRequest, { params }: { params: Promise<{ action: string }> }) {
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  const { action } = await params;
  if (!(action in PENDING_ACTIONS))
    return NextResponse.json({ error: 'unknown action' }, { status: 404 });
  return NextResponse.json(ControlApiClient.pending(action as PendingAction), { status: 501 });
}
