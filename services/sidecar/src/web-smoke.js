// Spoke-path Firecrawl smoke. The sidecar POSTs one fixed public URL through
// its own loopback control proxy, which attaches the tenant token and forwards
// to the hub. A hub admin starts it with tenants_diagnostic_run checks
// ["web-scrape"] and reads result.webScrape. The URL is not caller-chosen.

export const WEB_SMOKE_URL = 'https://example.com/';

function scrub(text) {
  return String(text || '')
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .slice(0, 200);
}

export async function probeWebScrape({ controlProxy, slug }) {
  const host = 'example.com';
  if (!controlProxy?.enabled) {
    return {
      ok: false,
      status: 503,
      host,
      cached: false,
      private: false,
      pages: 0,
      markdownBytes: 0,
      error: 'control api proxy disabled',
    };
  }
  if (!controlProxy.resources?.includes('web')) {
    return {
      ok: false,
      status: 403,
      host,
      cached: false,
      private: false,
      pages: 0,
      markdownBytes: 0,
      error: 'web is not on the control proxy allowlist',
    };
  }
  const req = {
    method: 'POST',
    socket: { remoteAddress: '127.0.0.1' },
    headers: { 'x-axle-persona': 'main' },
  };
  const url = new URL(`http://127.0.0.1/control-api/api/tenants/${slug}/web/scrape`);
  const out = await controlProxy.handle(req, url, async () =>
    JSON.stringify({ url: WEB_SMOKE_URL, timeoutMs: 15000 }),
  );
  const body = out.body && typeof out.body === 'object' ? out.body : {};
  const markdown = typeof body.markdown === 'string' ? body.markdown : '';
  const hasContent = markdown.trim().length > 0;
  const shapeOk = body.slug === slug && body.tool === 'web_scrape' && body.private !== true;
  const ok = out.status === 200 && shapeOk && hasContent;
  const error = ok
    ? null
    : out.status !== 200
      ? scrub(body.error || `status ${out.status}`)
      : !shapeOk
        ? 'unexpected web_scrape response shape'
        : 'web_scrape returned empty content';
  const code =
    !ok && typeof body.code === 'string' && /^[a-z0-9_.-]{1,64}$/i.test(body.code)
      ? body.code
      : null;
  return {
    ok,
    status: out.status,
    host: typeof body.host === 'string' && body.host ? body.host : host,
    cached: Boolean(body.cached),
    private: Boolean(body.private),
    pages: Number(body.pages) || 0,
    markdownBytes: Buffer.byteLength(markdown, 'utf8'),
    ...(code ? { code } : {}),
    error,
  };
}
