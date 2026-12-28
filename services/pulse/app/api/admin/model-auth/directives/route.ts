import { getConfig } from '@/lib/config';
import { controlApi } from '@/lib/control-api';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { respondSpokeModelAuth, spokeJson, startSpokeModelAuth } from '@/lib/model-auth-spoke';
import { pulseMode } from '@/lib/modules';
import { requireRole } from '../../_guard';

export const dynamic = 'force-dynamic';

/**
 * Spoke Admin -> Status "Model subscriptions" (MS04b): the spoke's own pulse-admin connects, disconnects or
 * refreshes the tenant's own subscription. Body `{type, provider?}` (model-auth-login | -logout | -refresh); Pulse
 * picks the agent, builds the params and the reason, and sends `actor` from the session user. Spoke mode,
 * same-origin JSON, pulse-admin role, tenant token (the Control API admits only its own slug). Hub Pulse uses
 * /api/hub/model-auth instead.
 */
export async function POST(req: Request) {
  if (pulseMode() === 'hub') return spokeJson(404, 'Not found');
  const csrf = sameOriginJson(req, getConfig().tenant.publicUrl ?? process.env.AUTH_URL);
  if (csrf) return spokeJson(403, `Forbidden: ${csrf}`);
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  return respondSpokeModelAuth(await startSpokeModelAuth(controlApi(), body, gate.user));
}
