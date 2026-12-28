import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { humanAccessFor } from '@/lib/human/token';
import { forwardRemoteMcpToControlApi } from '@/lib/integrations/remote-mcp-server';
import { isFeatureEnabled, pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const MAX_BODY_BYTES = 16 * 1024;

const err = (status: number, error: string) =>
  NextResponse.json({ error }, { status, headers: NO_STORE });

/**
 * Start OAuth 2.1 + PKCE S256 browser connect (or detect Axle Observer Consent) for a Remote MCP
 * server (docs/plan/remote-mcp-integrations-plan.md, U6).
 */
export async function POST(req: Request) {
  if (pulseMode() === 'hub' || !isFeatureEnabled('integrations')) {
    return new NextResponse(null, { status: 404 });
  }
  const cfg = getConfig();
  const publicBase = (cfg.tenant.publicUrl ?? process.env.AUTH_URL ?? '').replace(/\/+$/, '');
  const csrf = sameOriginJson(req, publicBase);
  if (csrf) return err(403, `Forbidden: ${csrf}`);
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  if (!gate.user.roles?.includes('spoke-admin')) {
    return err(403, 'Forbidden: connecting Remote MCP servers requires the spoke-admins group.');
  }
  const text = await req.text().catch(() => '');
  if (text.length > MAX_BODY_BYTES) return err(413, 'Request body is too large.');
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return err(400, 'Request body must be a JSON object.');
  }
  const access = await humanAccessFor('spoke');
  if (!access.token) {
    return err(access.state === 'retry' ? 503 : 401, 'Sign in again to authenticate.');
  }
  const callbackUrl = publicBase
    ? `${publicBase}/api/admin/integrations/remote-mcp/oauth/callback`
    : '';
  const out = await forwardRemoteMcpToControlApi({
    method: 'POST',
    slug: cfg.tenant.slug,
    subpath: 'oauth/start',
    token: access.token,
    body: {
      ...(body as Record<string, unknown>),
      callbackUrl,
      returnTo: '/admin?tab=integrations',
    },
  });
  if (!out.ok) {
    return err(out.status, out.error ?? 'Could not start OAuth sign-in.');
  }
  return NextResponse.json(out.data, { headers: NO_STORE });
}
