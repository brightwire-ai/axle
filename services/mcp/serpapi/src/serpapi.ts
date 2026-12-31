/**
 * SerpApi client bound to ONE tenant's key plus pure result formatters.
 *
 * The key always comes from TenantCreds (resolved slug); callers never supply it and
 * it is never logged or echoed (error text is scrubbed of `api_key=`). 429/5xx retry
 * with backoff as in the legacy hub server.
 */
import type { TenantCreds } from './tenants.js';

export const SERPAPI_BASE = 'https://serpapi.com/search.json';
const TIMEOUT_MS = 20_000;

export type Fetch = typeof fetch;

export function scrub(text: string, apiKey?: string): string {
  let out = text.replace(/api_key=[^&\s"']*/gi, 'api_key=[REDACTED]');
  if (apiKey) out = out.split(apiKey).join('[REDACTED]');
  return out.replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]');
}

export async function serpapi(
  creds: TenantCreds,
  params: Record<string, string | undefined>,
  fetchImpl: Fetch = fetch,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  const u = new URL(SERPAPI_BASE);
  for (const [k, v] of Object.entries(params)) if (v != null && v !== '') u.searchParams.set(k, v);
  u.searchParams.set('api_key', creds.apiKey);
  let attempt = 0;
  const maxAttempts = 4;
  for (;;) {
    attempt++;
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetchImpl(u, { method: 'GET', signal: ctrl.signal });
    } finally {
      clearTimeout(t);
    }
    if (res.status === 429 || res.status >= 500) {
      if (attempt >= maxAttempts)
        throw new Error(`SerpApi ${res.status} after ${attempt} attempts`);
      const retryAfter = parseInt(res.headers.get('retry-after') ?? '0', 10);
      const waitMs =
        retryAfter > 0
          ? Math.min(15_000, retryAfter * 1000)
          : Math.min(8000, 500 * 2 ** (attempt - 1));
      console.warn(
        JSON.stringify({
          type: 'mcp.upstream-retry',
          server: 'serpapi',
          tenant: creds.slug,
          status: res.status,
          waitMs,
          attempt,
        }),
      );
      await new Promise((r) => setTimeout(r, waitMs));
      continue;
    }
    if (!res.ok)
      throw new Error(
        `SerpApi HTTP ${res.status}: ${scrub((await res.text()).slice(0, 300), creds.apiKey)}`,
      );
    return res.json();
  }
}

// ---- formatters (pure; unit-tested) ----------------------------------------

export const TBS: Record<string, string> = {
  day: 'qdr:d',
  week: 'qdr:w',
  month: 'qdr:m',
  year: 'qdr:y',
};

// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export function fmtAiMode(d: any): string {
  const md = d?.reconstructed_markdown ?? '(no answer)';
  const refs = (d?.references ?? [])
    .slice(0, 8)
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    .map((r: any, i: number) => `[${i + 1}] ${r?.title ?? ''} — ${r?.link ?? ''}`);
  return `${md}\n\nSources:\n${refs.join('\n')}`;
}

// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export function fmtLinks(d: any, num: number): string {
  const rows = (d?.organic_results ?? d?.news_results ?? [])
    .slice(0, num)
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    .map((r: any) => `• ${r?.title ?? ''}\n  ${r?.link ?? ''}\n  ${r?.snippet ?? ''}`);
  return rows.join('\n\n') || '(no results)';
}

// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export function fmtShopping(d: any, num: number): string {
  const items = (d?.shopping_results ?? []).slice(0, num).map(
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    (r: any) =>
      `• ${r?.title ?? ''} — ${r?.price ?? '?'}\n  ${r?.source ?? ''}  rating:${r?.rating ?? '?'} (${r?.reviews ?? 0})\n  ${r?.link ?? r?.product_link ?? ''}`,
  );
  return items.join('\n\n') || '(no products)';
}

// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export function fmtMaps(d: any): string {
  const out: string[] = [];
  const pr = d?.place_results;
  if (pr) {
    out.push(
      `${pr.title ?? ''}${pr.address ? ` — ${pr.address}` : ''}` +
        `${pr.rating ? `  rating ${pr.rating} (${pr.reviews ?? 0} reviews)` : ''}` +
        `${pr.type ? `  type: ${pr.type}` : ''}` +
        `${pr.phone ? `  phone: ${pr.phone}` : ''}` +
        `${(pr.hours ?? []).length ? `  hours: ${(pr.hours ?? []).join(', ')}` : ''}` +
        `${d?.search_metadata?.gps_coordinates ? `  GPS: ${d.search_metadata.gps_coordinates.latitude}, ${d.search_metadata.gps_coordinates.longitude}` : ''}` +
        `${pr.link ? `  ${pr.link}` : ''}`,
    );
  }
  for (const r of (d?.local_results ?? []).slice(0, 8)) {
    out.push(
      `• ${r?.title ?? ''}${r?.address ? ` — ${r.address}` : ''}` +
        `${r?.rating ? `  rating ${r.rating} (${r.reviews ?? 0})` : ''}` +
        `${r?.type ? `  ${r.type}` : ''}` +
        `${r?.phone ? `  phone ${r.phone}` : ''}` +
        `${r?.hours ? `  hours: ${r.hours}` : ''}` +
        `${r?.gps_coordinates ? `  GPS: ${r.gps_coordinates.latitude}, ${r.gps_coordinates.longitude}` : r?.link ? `  ${r.link}` : ''}`,
    );
  }
  return out.join('\n\n') || '(no results)';
}

// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export function fmtScholar(d: any, num: number): string {
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const rows = (d?.organic_results ?? []).slice(0, num).map((r: any) => {
    const pub = r?.publication_info?.summary ?? '';
    const cited = r?.inline_links?.cited_by?.total ?? 0;
    return `• ${r?.title ?? ''}${pub ? `\n  ${pub}` : ''}\n  ${r?.snippet ?? ''}${cited ? `  cited by: ${cited}` : ''}\n  ${r?.link ?? ''}`;
  });
  return rows.join('\n\n') || '(no results)';
}

// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export function fmtNews(d: any, num: number): string {
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const rows = (d?.news_results ?? []).slice(0, num).map((r: any) => {
    const src =
      typeof r?.source === 'object' ? (r.source?.name ?? r.source?.title ?? '') : (r?.source ?? '');
    return `• ${r?.title ?? ''}${src ? `  (${src})` : ''}\n  ${r?.date ?? ''}  ${r?.link ?? ''}\n  ${r?.snippet ?? ''}`;
  });
  return rows.join('\n\n') || '(no results)';
}

// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export function fmtLocal(d: any): string {
  const rows = (d?.local_results ?? []).slice(0, 8).map(
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    (r: any) =>
      `• ${r?.title ?? ''}${r?.address ? ` — ${r.address}` : ''}` +
      `${r?.rating ? `  rating ${r.rating} (${r.reviews ?? 0})` : ''}` +
      `${r?.type ? `  ${r.type}` : ''}` +
      `${r?.phone ? `  phone ${r.phone}` : ''}`,
  );
  return rows.join('\n\n') || '(no results)';
}

// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export function fmtImages(d: any, num: number): string {
  const rows = (d?.images_results ?? []).slice(0, num).map(
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    (r: any) =>
      `• ${r?.title ?? ''}\n  ${r?.source ?? r?.link ?? ''}\n  thumbnail: ${r?.thumbnail ?? ''}  original: ${r?.original ?? ''}`,
  );
  return rows.join('\n\n') || '(no results)';
}
