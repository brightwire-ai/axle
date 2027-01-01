import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import { hubWrite } from '@/lib/hub/control-api';
import { getHumanAccess } from '@/lib/hub/human-token';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { pulseMode } from '@/lib/modules';
import { readHubMutationJson } from '@/lib/request-body-limit';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * Target Hub Pulse Observer Consent approval route (PRD remote-mcp-integrations, U7).
 * Hub-mode only, pulse-admin + same-origin JSON CSRF + signed-in hub admin human token.
 * Calls Control API POST /api/observer-tokens/consent-approve to mint a 60s one-time code
 * (never an axo_... token in any URL).
 */
export async function POST(req: Request) {
  if (pulseMode() !== 'hub') return new NextResponse(null, { status: 404 });
  const csrf = sameOriginJson(req, getConfig().tenant.publicUrl ?? process.env.AUTH_URL);
  if (csrf) {
    return NextResponse.json({ error: `Forbidden: ${csrf}` }, { status: 403, headers: NO_STORE });
  }
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  const parsedBody = await readHubMutationJson(req);
  if (!parsedBody.ok && parsedBody.status === 413)
    return NextResponse.json({ error: 'Request body too large' }, { status: 413 });
  const body = (parsedBody.ok ? parsedBody.value : null) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400, headers: NO_STORE });
  }
  const access = await getHumanAccess();
  if (!access.token) {
    return NextResponse.json(
      { error: 'Sign in again to approve observer access.' },
      { status: access.state === 'retry' ? 503 : 401, headers: NO_STORE },
    );
  }
  const r = await hubWrite<{
    code: string;
    expiresAt: string;
    redirectUrl: string;
    deploymentTier: string;
    scopes: string[];
  }>({ humanToken: access.token }, '/api/observer-tokens/consent-approve', {
    label: body.label,
    scopes: body.scopes,
    expiresInDays: body.expiresInDays,
    consumerCallback: body.consumerCallback,
    state: body.state,
  });
  if (!r.ok) {
    return NextResponse.json({ error: r.notice }, { status: r.status || 502, headers: NO_STORE });
  }
  return NextResponse.json(r.data, { status: 201, headers: NO_STORE });
}
