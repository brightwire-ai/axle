import { controlApi } from '@/lib/control-api';
import { readSpokeModelAuth, respondSpokeModelAuth, spokeJson } from '@/lib/model-auth-spoke';
import { pulseMode } from '@/lib/modules';
import { requireRole } from '../../../_guard';

export const dynamic = 'force-dynamic';

/**
 * Poll one model sign-in of this tenant (the dialog polls every 2 s, MS04b). pulse-admin only: while it runs the
 * answer carries the one-time code. Other directive types answer 404.
 */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (pulseMode() === 'hub') return spokeJson(404, 'Not found');
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  const { id } = await params;
  return respondSpokeModelAuth(await readSpokeModelAuth(controlApi(), id));
}
