import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { humanAccessFor } from '@/lib/human/token';
import { CONNECTOR_ID_RE, type RemoteMcpConnector } from '@/lib/integrations/remote-mcp';
import { forwardRemoteMcpToControlApi } from '@/lib/integrations/remote-mcp-server';
import { isFeatureEnabled, pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const MAX_BODY_BYTES = 32 * 1024;

const err = (status: number, error: string) =>
  NextResponse.json({ error }, { status, headers: NO_STORE });

/**
 * Spoke Pulse Remote MCP update (tool/persona selection) and disconnect routes (U5).
 */
export async function PATCH(req: Request, context: { params: Promise<{ id: string }> }) {
  if (pulseMode() === 'hub' || !isFeatureEnabled('integrations')) {
    return new NextResponse(null, { status: 404 });
  }
  const { id } = await context.params;
  if (!CONNECTOR_ID_RE.test(id)) return err(400, 'Invalid connector id.');
  const cfg = getConfig();
  const csrf = sameOriginJson(req, cfg.tenant.publicUrl ?? process.env.AUTH_URL);
  if (csrf) return err(403, `Forbidden: ${csrf}`);
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  if (!gate.user.roles?.includes('spoke-admin')) {
    return err(403, 'Forbidden: updating Remote MCP servers requires the spoke-admins group.');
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
    return err(access.state === 'retry' ? 503 : 401, 'Sign in again to update this connector.');
  }
  const out = await forwardRemoteMcpToControlApi<RemoteMcpConnector>({
    method: 'PATCH',
    slug: cfg.tenant.slug,
    subpath: id,
    token: access.token,
    body: body as Record<string, unknown>,
  });
  if (!out.ok) {
    return err(out.status, out.error ?? 'Could not update Remote MCP connector.');
  }
  return NextResponse.json({ connector: out.data }, { headers: NO_STORE });
}

export async function DELETE(req: Request, context: { params: Promise<{ id: string }> }) {
  if (pulseMode() === 'hub' || !isFeatureEnabled('integrations')) {
    return new NextResponse(null, { status: 404 });
  }
  const { id } = await context.params;
  if (!CONNECTOR_ID_RE.test(id)) return err(400, 'Invalid connector id.');
  const cfg = getConfig();
  const csrf = sameOriginJson(req, cfg.tenant.publicUrl ?? process.env.AUTH_URL);
  if (csrf) return err(403, `Forbidden: ${csrf}`);
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  if (!gate.user.roles?.includes('spoke-admin')) {
    return err(403, 'Forbidden: disconnecting Remote MCP servers requires the spoke-admins group.');
  }
  const access = await humanAccessFor('spoke');
  if (!access.token) {
    return err(access.state === 'retry' ? 503 : 401, 'Sign in again to disconnect this server.');
  }
  const out = await forwardRemoteMcpToControlApi<{ id: string; deleted: boolean }>({
    method: 'DELETE',
    slug: cfg.tenant.slug,
    subpath: id,
    token: access.token,
  });
  if (!out.ok) {
    return err(out.status, out.error ?? 'Could not disconnect Remote MCP connector.');
  }
  return NextResponse.json(out.data ?? { id, deleted: true }, { headers: NO_STORE });
}
