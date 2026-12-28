import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import { sameOriginJson } from '@/lib/hub/same-origin';
import { humanAccessFor } from '@/lib/human/token';
import type { RemoteMcpDiscoverResult } from '@/lib/integrations/remote-mcp';
import { forwardRemoteMcpToControlApi } from '@/lib/integrations/remote-mcp-server';
import { isFeatureEnabled, pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };
const MAX_BODY_BYTES = 32 * 1024;

const err = (status: number, error: string) =>
  NextResponse.json({ error }, { status, headers: NO_STORE });

/**
 * Spoke Pulse Remote MCP server discovery probe (docs/plan/remote-mcp-integrations-plan.md, U5).
 * Forwards `{ url, bearerToken? }` to Control API's SSRF-protected `/discover` route.
 */
export async function POST(req: Request) {
  if (pulseMode() === 'hub' || !isFeatureEnabled('integrations')) {
    return new NextResponse(null, { status: 404 });
  }
  const cfg = getConfig();
  const csrf = sameOriginJson(req, cfg.tenant.publicUrl ?? process.env.AUTH_URL);
  if (csrf) return err(403, `Forbidden: ${csrf}`);
  if (new URL(req.url).search) {
    return err(400, 'Send discovery parameters in the request body, never in the address.');
  }
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  if (!gate.user.roles?.includes('spoke-admin')) {
    return err(403, 'Forbidden: testing Remote MCP servers requires the spoke-admins group.');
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
    return err(access.state === 'retry' ? 503 : 401, 'Sign in again to test a Remote MCP server.');
  }
  const out = await forwardRemoteMcpToControlApi<RemoteMcpDiscoverResult>({
    method: 'POST',
    slug: cfg.tenant.slug,
    subpath: 'discover',
    token: access.token,
    body: body as Record<string, unknown>,
  });
  if (!out.ok) {
    return err(out.status, out.error ?? 'Could not discover Remote MCP server tools.');
  }
  return NextResponse.json(out.data, { headers: NO_STORE });
}
