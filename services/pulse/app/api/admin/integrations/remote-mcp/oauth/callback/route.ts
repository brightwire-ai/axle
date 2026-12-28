import { NextResponse } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { getConfig } from '@/lib/config';
import { humanAccessFor } from '@/lib/human/token';
import { forwardRemoteMcpToControlApi } from '@/lib/integrations/remote-mcp-server';
import { isFeatureEnabled, pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';

/**
 * Browser OAuth 2.1 callback target on Spoke Pulse (U6).
 * Exchanges the authorization `code` + single-use `state` server-to-server via Control API
 * (storing tokens directly in Secret Manager) and redirects back to Admin -> Integrations
 * with NO token in the redirect URL.
 */
export async function GET(req: Request) {
  if (pulseMode() === 'hub' || !isFeatureEnabled('integrations')) {
    return new NextResponse(null, { status: 404 });
  }
  const gate = await requireRole('admin');
  if ('response' in gate) return gate.response;
  const cfg = getConfig();
  const publicBase = (cfg.tenant.publicUrl ?? process.env.AUTH_URL ?? '').replace(/\/+$/, '');
  const reqUrl = new URL(req.url);
  const state = reqUrl.searchParams.get('state') ?? '';
  const code = reqUrl.searchParams.get('code') ?? '';
  const oauthError = reqUrl.searchParams.get('error') ?? '';
  const errorDescription = reqUrl.searchParams.get('error_description') ?? '';

  const fallbackDest = (params: Record<string, string>) => {
    const dest = new URL('/admin', publicBase || reqUrl.origin);
    dest.searchParams.set('tab', 'integrations');
    for (const [k, v] of Object.entries(params)) dest.searchParams.set(k, v);
    const res = NextResponse.redirect(dest.toString(), 302);
    res.headers.set('Cache-Control', 'no-store');
    return res;
  };

  if (!gate.user.roles?.includes('spoke-admin')) {
    return fallbackDest({ remote_mcp_error: 'spoke_admin_required' });
  }
  const access = await humanAccessFor('spoke').catch(() => ({ token: null, state: 'missing' }));
  const token = access.token || process.env.CONTROL_API_TOKEN || null;

  const out = await forwardRemoteMcpToControlApi<{
    connector?: { name?: string; status?: string };
    returnTo?: string;
  }>({
    method: 'POST',
    slug: cfg.tenant.slug,
    subpath: 'oauth/callback',
    token,
    body: { state, code, error: oauthError, errorDescription },
  });
  if (!out.ok) {
    return fallbackDest({
      remote_mcp_error: (out.error ?? 'oauth_failed').slice(0, 120),
    });
  }
  const safeReturn =
    typeof out.data?.returnTo === 'string' && out.data.returnTo.startsWith('/')
      ? out.data.returnTo
      : '/admin?tab=integrations';
  const dest = new URL(safeReturn, publicBase || reqUrl.origin);
  dest.searchParams.set('remote_mcp', 'connected');
  if (out.data?.connector?.name) {
    dest.searchParams.set('connector', out.data.connector.name);
  }
  const res = NextResponse.redirect(dest.toString(), 302);
  res.headers.set('Cache-Control', 'no-store');
  return res;
}
