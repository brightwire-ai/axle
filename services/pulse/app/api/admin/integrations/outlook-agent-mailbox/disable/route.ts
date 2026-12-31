import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { humanAccessFor } from '@/lib/human/token';
import { readOutlookAgentMailboxAnswer } from '@/lib/integrations/outlook-agent-mailbox';
import { forwardOutlookAgentMailboxToControlApi } from '@/lib/integrations/outlook-agent-mailbox-server';
import { isFeatureEnabled, pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const err = (status: number, error: string) =>
  NextResponse.json({ error }, { status, headers: NO_STORE });

/**
 * Disable Outlook agent email for this spoke only; other spokes in the same org stay unaffected.
 */
export async function POST(req: Request) {
  if (pulseMode() === 'hub' || !isFeatureEnabled('integrations')) {
    return new NextResponse(null, { status: 404 });
  }
  const cfg = getConfig();
  const csrf = sameOriginJson(req, cfg.tenant.publicUrl ?? process.env.AUTH_URL);
  if (csrf) return err(403, `Forbidden: ${csrf}`);
  if (new URL(req.url).search) {
    return err(400, 'Query strings are not accepted on this endpoint.');
  }
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  if (!gate.user.roles?.includes('spoke-admin')) {
    return err(403, 'Forbidden: disabling Outlook agent email requires the spoke-admin role.');
  }
  const access = await humanAccessFor('spoke');
  if (!access.token) {
    return err(
      access.state === 'retry' ? 503 : 401,
      'Sign in again to disable Outlook agent email.',
    );
  }
  const out = await forwardOutlookAgentMailboxToControlApi({
    method: 'POST',
    slug: cfg.tenant.slug,
    subpath: 'disable',
    token: access.token,
    body: {},
  });
  if (!out.ok) {
    return err(out.status, out.error ?? 'Could not disable Outlook agent email.');
  }
  const normalized = readOutlookAgentMailboxAnswer(out.data);
  if (!normalized) {
    return err(502, 'Invalid Outlook agent email response from Control API.');
  }
  return NextResponse.json({ enabled: true, mailbox: normalized }, { headers: NO_STORE });
}
