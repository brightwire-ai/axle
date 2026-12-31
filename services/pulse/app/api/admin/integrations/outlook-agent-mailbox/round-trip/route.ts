import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { humanAccessFor } from '@/lib/human/token';
import {
  findForbiddenCredentialField,
  readOutlookAgentMailboxAnswer,
} from '@/lib/integrations/outlook-agent-mailbox';
import { forwardOutlookAgentMailboxToControlApi } from '@/lib/integrations/outlook-agent-mailbox-server';
import { isFeatureEnabled, pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const MAX_BODY_BYTES = 32 * 1024;
const err = (status: number, error: string) =>
  NextResponse.json({ error }, { status, headers: NO_STORE });

/**
 * Trigger the server-verified live synthetic round-trip check for this spoke's mailbox.
 * Client-supplied evidence booleans are rejected with 400; Ready cannot be self-attested.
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
    return err(403, 'Forbidden: running the live round-trip check requires the spoke-admin role.');
  }
  const text = await req.text().catch(() => '');
  if (Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) {
    return err(413, 'Request body is too large.');
  }
  if (text.trim() !== '') {
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {
      return err(400, 'Request body must be an empty JSON object.');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return err(400, 'Request body must be an empty JSON object.');
    }
    const obj = body as Record<string, unknown>;
    const forbidden = findForbiddenCredentialField(obj);
    if (forbidden) {
      return err(400, `Credential-like field "${forbidden}" is not accepted.`);
    }
    if (Object.keys(obj).length > 0) {
      return err(
        400,
        'Client-supplied round-trip evidence is not accepted; live round-trip checks run server-side.',
      );
    }
  }

  const access = await humanAccessFor('spoke');
  if (!access.token) {
    return err(
      access.state === 'retry' ? 503 : 401,
      'Sign in again to run the live round-trip check.',
    );
  }
  const out = await forwardOutlookAgentMailboxToControlApi({
    method: 'POST',
    slug: cfg.tenant.slug,
    subpath: 'round-trip',
    token: access.token,
    body: {},
  });
  if (!out.ok) {
    return err(out.status, out.error ?? 'Could not run the live round-trip check.');
  }
  const normalized = readOutlookAgentMailboxAnswer(out.data);
  if (!normalized) {
    return err(502, 'Invalid Outlook agent email response from Control API.');
  }
  return NextResponse.json({ enabled: true, mailbox: normalized }, { headers: NO_STORE });
}
