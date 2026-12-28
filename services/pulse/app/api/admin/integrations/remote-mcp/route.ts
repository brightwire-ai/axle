import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { humanAccessFor } from '@/lib/human/token';
import type { RemoteMcpConnector } from '@/lib/integrations/remote-mcp';
import { forwardRemoteMcpToControlApi } from '@/lib/integrations/remote-mcp-server';
import { isFeatureEnabled, pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const MAX_BODY_BYTES = 64 * 1024;

const err = (status: number, error: string) =>
  NextResponse.json({ error }, { status, headers: NO_STORE });

/**
 * Spoke Pulse Remote MCP connectors list & create (docs/plan/remote-mcp-integrations-plan.md, U5).
 * GET: viewer or admin may read connector metadata (never secrets).
 * POST: spoke-admin + same-origin JSON + human token creates a connector; bearer token is
 *       forwarded directly to Control API (Secret Manager) and never logged or stored in Pulse.
 */
export async function GET() {
  if (pulseMode() === 'hub' || !isFeatureEnabled('integrations')) {
    return new NextResponse(null, { status: 404 });
  }
  const gate = await requireRole('viewer');
  if ('response' in gate) return gate.response;
  const cfg = getConfig();
  const access = await humanAccessFor('spoke').catch(() => ({ token: null, state: 'missing' }));
  const token = access.token || process.env.CONTROL_API_TOKEN || null;
  const out = await forwardRemoteMcpToControlApi<
    RemoteMcpConnector[] | { connectors?: RemoteMcpConnector[] }
  >({
    method: 'GET',
    slug: cfg.tenant.slug,
    token,
  });
  if (out.disabled) {
    return NextResponse.json({ enabled: false, connectors: [] }, { headers: NO_STORE });
  }
  if (!out.ok) {
    return err(out.status === 401 ? 401 : out.status, out.error ?? 'Failed to load connectors.');
  }
  const connectors = Array.isArray(out.data)
    ? out.data
    : Array.isArray(out.data?.connectors)
      ? out.data.connectors
      : [];
  return NextResponse.json({ enabled: true, connectors }, { headers: NO_STORE });
}

export async function POST(req: Request) {
  if (pulseMode() === 'hub' || !isFeatureEnabled('integrations')) {
    return new NextResponse(null, { status: 404 });
  }
  const cfg = getConfig();
  const csrf = sameOriginJson(req, cfg.tenant.publicUrl ?? process.env.AUTH_URL);
  if (csrf) return err(403, `Forbidden: ${csrf}`);
  if (new URL(req.url).search) {
    return err(400, 'Send connector settings in the request body, never in the address.');
  }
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
    return err(access.state === 'retry' ? 503 : 401, 'Sign in again to add a Remote MCP server.');
  }
  const out = await forwardRemoteMcpToControlApi<RemoteMcpConnector>({
    method: 'POST',
    slug: cfg.tenant.slug,
    token: access.token,
    body: body as Record<string, unknown>,
  });
  if (!out.ok) {
    return err(out.status, out.error ?? 'Could not connect Remote MCP server.');
  }
  return NextResponse.json({ connector: out.data }, { status: 201, headers: NO_STORE });
}
