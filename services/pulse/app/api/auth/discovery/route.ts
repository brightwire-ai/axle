import { getConfig, issuerUrl } from '@/lib/config';

export const dynamic = 'force-dynamic';

/**
 * Proxies the tenant realm's OIDC discovery document with one override:
 * authorization_response_iss_parameter_supported=false. openid-client v6
 * (Auth.js v5) enforces RFC 9207 when advertised; Keycloak 26 advertises it
 * but does not always send `iss` on the authorization response. Cached 1h.
 */
let cached: { data: Record<string, unknown>; expiresAt: number } | null = null;
const CACHE_TTL_MS = 60 * 60 * 1000;

export async function GET() {
  const issuer = issuerUrl(getConfig());
  const now = Date.now();
  if (cached && now < cached.expiresAt) {
    return Response.json(cached.data, { headers: { 'Cache-Control': 'public, max-age=3600' } });
  }
  try {
    const resp = await fetch(`${issuer}/.well-known/openid-configuration`, { cache: 'no-store' });
    if (!resp.ok)
      return Response.json({ error: `Upstream discovery failed: ${resp.status}` }, { status: 502 });
    const metadata = (await resp.json()) as Record<string, unknown>;
    metadata.authorization_response_iss_parameter_supported = false;
    cached = { data: metadata, expiresAt: now + CACHE_TTL_MS };
    return Response.json(metadata, { headers: { 'Cache-Control': 'public, max-age=3600' } });
  } catch (err) {
    if (cached)
      return Response.json(cached.data, { headers: { 'Cache-Control': 'public, max-age=60' } });
    return Response.json({ error: 'Discovery fetch failed', detail: String(err) }, { status: 502 });
  }
}
