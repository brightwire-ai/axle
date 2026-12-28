import { getConfig } from '@/lib/config';
import { controlApi } from '@/lib/control-api';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { cancelSpokeModelAuth, respondSpokeModelAuth, spokeJson } from '@/lib/model-auth-spoke';
import { pulseMode } from '@/lib/modules';
import { requireRole } from '../../../../_guard';

export const dynamic = 'force-dynamic';

/** Cancel a running model sign-in of this tenant (the dialog's Cancel, MS04b). Same gate as starting one. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (pulseMode() === 'hub') return spokeJson(404, 'Not found');
  const csrf = sameOriginJson(req, getConfig().tenant.publicUrl ?? process.env.AUTH_URL);
  if (csrf) return spokeJson(403, `Forbidden: ${csrf}`);
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  const { id } = await params;
  return respondSpokeModelAuth(await cancelSpokeModelAuth(controlApi(), id, gate.user));
}
